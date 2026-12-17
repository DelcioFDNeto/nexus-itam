// services/service-storage/src/services/uploadSessions.js
// =============================================================================
// Upload retomável em blocos (base do cliente de sincronização)
// =============================================================================
// 1. POST   /upload-sessions          cria a sessão (nome, pasta, tamanho, hash)
// 2. PUT    /upload-sessions/:id      envia um bloco com Content-Range
// 3. GET    /upload-sessions/:id      quantos bytes já chegaram (para retomar)
// 4. POST   /upload-sessions/:id/complete  confere o hash e grava na VPS
// 5. DELETE /upload-sessions/:id      desiste
//
// Os blocos ficam num diretório de preparo do service-storage (meta.json +
// data.part por sessão), então uma queda de rede ou um reinício do serviço não
// perde o que já foi enviado. Nada vai para a VPS antes do "complete".
// =============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const UPLOAD_MAX_BYTES = (() => {
  const raw = Number(process.env.NEXUS_UPLOAD_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 1024 * 1024 * 1024; // 10 GiB
})();
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
export const UPLOAD_MAX_CHUNK_BYTES = 32 * 1024 * 1024;
export const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const UPLOAD_MAX_ACTIVE_PER_USER = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/** "bytes 0-8388607/20971520" -> { start, end, total } */
export function parseContentRange(raw) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(raw || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (![start, end, total].every(Number.isSafeInteger) || end < start || end >= total) return null;
  return { start, end, total };
}

export function createUploadSessionStore({
  rootDir = process.env.NEXUS_UPLOAD_STAGING_DIR || path.join(os.tmpdir(), 'nexus-upload-staging'),
} = {}) {
  const cache = new Map(); // id -> meta
  const locks = new Map(); // id -> Promise (fila de escrita por sessão)

  const sessionDir = (id) => path.join(rootDir, id);
  const metaPath = (id) => path.join(sessionDir(id), 'meta.json');
  const dataPath = (id) => path.join(sessionDir(id), 'data.part');

  async function saveMeta(meta) {
    const tmp = `${metaPath(meta.id)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(meta), 'utf8');
    await fsp.rename(tmp, metaPath(meta.id));
    cache.set(meta.id, meta);
    return meta;
  }

  async function withLock(id, fn) {
    const prev = locks.get(id) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    locks.set(id, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(id) === next) locks.delete(id);
    }
  }

  return {
    rootDir,
    dataPath,

    async create(fields) {
      await fsp.mkdir(rootDir, { recursive: true });
      const id = crypto.randomUUID();
      await fsp.mkdir(sessionDir(id), { recursive: true });
      await fsp.writeFile(dataPath(id), Buffer.alloc(0));
      const now = Date.now();
      const meta = {
        ...fields,
        id,
        receivedBytes: 0,
        status: 'uploading',
        createdAtMs: now,
        updatedAtMs: now,
        expiresAtMs: now + UPLOAD_SESSION_TTL_MS,
      };
      return saveMeta(meta);
    },

    async get(id) {
      if (!UUID_RE.test(String(id || ''))) return null;
      if (cache.has(id)) return cache.get(id);
      try {
        const meta = JSON.parse(await fsp.readFile(metaPath(id), 'utf8'));
        cache.set(id, meta);
        return meta;
      } catch {
        return null;
      }
    },

    save: saveMeta,

    /**
     * Grava um bloco. Blocos repetidos (já recebidos) são aceitos sem efeito;
     * pular um trecho responde 416 com quanto já chegou.
     */
    async writeChunk(id, { start, end, total }, buffer) {
      return withLock(id, async () => {
        const meta = await this.get(id);
        if (!meta || meta.status !== 'uploading') {
          throw httpError(404, 'UPLOAD_SESSION_NOT_FOUND', 'Sessão de upload não encontrada ou já concluída.');
        }
        if (total !== meta.sizeBytes) {
          throw httpError(400, 'UPLOAD_SIZE_MISMATCH', `O tamanho total informado (${total}) difere do declarado (${meta.sizeBytes}).`);
        }
        if (buffer.length !== end - start + 1) {
          throw httpError(400, 'UPLOAD_CHUNK_LENGTH', 'O tamanho do bloco não confere com o Content-Range.');
        }
        if (start > meta.receivedBytes) {
          throw httpError(416, 'UPLOAD_GAP', `Faltam bytes antes deste bloco; continue a partir de ${meta.receivedBytes}.`, {
            receivedBytes: meta.receivedBytes,
          });
        }
        if (end < meta.receivedBytes) {
          return meta; // bloco já recebido (reenvio após queda de rede)
        }
        const skip = meta.receivedBytes - start;
        const fresh = skip > 0 ? buffer.subarray(skip) : buffer;
        const fh = await fsp.open(dataPath(id), 'r+');
        try {
          await fh.write(fresh, 0, fresh.length, meta.receivedBytes);
        } finally {
          await fh.close();
        }
        const now = Date.now();
        return saveMeta({
          ...meta,
          receivedBytes: meta.receivedBytes + fresh.length,
          updatedAtMs: now,
          expiresAtMs: now + UPLOAD_SESSION_TTL_MS,
        });
      });
    },

    // Concluir também passa pela fila: nenhum bloco chega no meio da gravação
    async withSessionLock(id, fn) {
      return withLock(id, fn);
    },

    async hashData(id) {
      const hasher = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(dataPath(id))) hasher.update(chunk);
      return hasher.digest('hex');
    },

    async readHead(id, bytes = 4096) {
      const fh = await fsp.open(dataPath(id), 'r');
      try {
        const buf = Buffer.alloc(bytes);
        const { bytesRead } = await fh.read(buf, 0, bytes, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    },

    openData(id) {
      return fs.createReadStream(dataPath(id));
    },

    async readAll(id) {
      return fsp.readFile(dataPath(id));
    },

    // Guarda o resultado para um "complete" repetido (resposta perdida na rede)
    async markCompleted(id, result) {
      const meta = await this.get(id);
      if (!meta) return null;
      await fsp.rm(dataPath(id), { force: true }).catch(() => {});
      const now = Date.now();
      return saveMeta({ ...meta, status: 'completed', result, updatedAtMs: now, expiresAtMs: now + 60 * 60 * 1000 });
    },

    async remove(id) {
      cache.delete(id);
      if (!UUID_RE.test(String(id || ''))) return;
      await fsp.rm(sessionDir(id), { recursive: true, force: true }).catch(() => {});
    },

    async countActive(userKey) {
      let total = 0;
      for (const meta of cache.values()) {
        if (meta.userKey === userKey && meta.status === 'uploading' && meta.expiresAtMs > Date.now()) total += 1;
      }
      return total;
    },

    async sweepExpired() {
      let removed = 0;
      let entries = [];
      try {
        entries = await fsp.readdir(rootDir, { withFileTypes: true });
      } catch {
        return { removed };
      }
      const now = Date.now();
      for (const entry of entries) {
        if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
        const meta = await this.get(entry.name);
        if (!meta || meta.expiresAtMs <= now) {
          await this.remove(entry.name);
          removed += 1;
        }
      }
      return { removed };
    },
  };
}
