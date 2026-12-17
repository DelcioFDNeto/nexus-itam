// services/tests/e2e_cloud_vault/f39_resumable_upload.test.js
// =============================================================================
// F-39: Sync Fase 0 — upload retomável em blocos com gravação em streaming
// =============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootE2eCluster } from './helpers/clusterHarness.js';
import { startMockAgentNode } from './helpers/mockAgentNode.js';
import { startNexusStorageNodeAgent } from '../../service-storage/src/agent/nexusStorageNodeServer.js';
import { createUploadSessionStore } from '../../service-storage/src/services/uploadSessions.js';

const MiB = 1024 * 1024;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

describe('F-39: upload retomável em blocos', () => {
  let cluster;
  let node;
  let nodeRoot;
  let ownerToken;
  let otherToken;
  let corpPublicId;
  const hmacToken = `nsn_${crypto.randomBytes(20).toString('hex')}`;

  function listOf(res) {
    if (Array.isArray(res.data)) return res.data;
    return res.data?.items || res.data?.nodes || [];
  }

  async function createSession(token, body, headers = {}) {
    return cluster.apiFetch(token, '/api/v1/storage/upload-sessions', { method: 'POST', body, headers });
  }

  async function sendChunk(token, sessionId, buf, start, total) {
    return cluster.apiFetch(token, `/api/v1/storage/upload-sessions/${sessionId}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'content-range': `bytes ${start}-${start + buf.length - 1}/${total}`,
      },
      body: buf,
    });
  }

  async function uploadAll(token, sessionId, data, chunk = 8 * MiB) {
    for (let start = 0; start < data.length; start += chunk) {
      const res = await sendChunk(token, sessionId, data.subarray(start, start + chunk), start, data.length);
      expect(res.status).toBe(200);
    }
  }

  async function complete(token, sessionId) {
    return cluster.apiFetch(token, `/api/v1/storage/upload-sessions/${sessionId}/complete`, { method: 'POST', body: {} });
  }

  async function connectTo(endpointUrl, token) {
    const res = await cluster.apiFetch(ownerToken, '/api/v1/storage/connection', {
      method: 'PUT',
      body: {
        providerType: 'agent_node',
        endpointUrl,
        rootPath: '/',
        quotaBytes: 200 * MiB,
        credentials: { hmacToken: token },
        hmacToken: token,
      },
    });
    expect(res.status).toBe(200);
  }

  beforeAll(async () => {
    cluster = await bootE2eCluster();
    ownerToken = (await cluster.loginAs('ti@shineraybysabel.com.br', 'Shineray@2026!')).accessToken;
    await cluster.seedUser(ownerToken, {
      name: 'Outro',
      email: 'ru.outro@shineraybysabel.com.br',
      password: 'Password@2026!',
      role: 'operator',
      department: 'Tecnologia',
    });
    otherToken = (await cluster.loginAs('ru.outro@shineraybysabel.com.br', 'Password@2026!')).accessToken;

    nodeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-resumable-'));
    node = await startNexusStorageNodeAgent({ rootDir: nodeRoot, hmacToken, port: 0, host: '127.0.0.1', quotaBytes: 200 * MiB });
    await connectTo(node.url, hmacToken);
    expect((await cluster.apiFetch(ownerToken, '/api/v1/storage/initialize', { method: 'POST', body: {} })).status).toBe(200);
    const all = listOf(await cluster.apiFetch(ownerToken, '/api/v1/storage/nodes'));
    corpPublicId = all.find((n) => (n.virtualPath || n.virtual_path) === '/Corporativo-Publico').id;
  }, 60_000);

  afterAll(async () => {
    try {
      await node?.stop();
    } finally {
      if (cluster) await cluster.stop();
      fs.rmSync(nodeRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('envia em blocos, aceita bloco repetido, recusa lacuna e grava em streaming na VPS', async () => {
    const data = crypto.randomBytes(20 * MiB + 13);
    const created = await createSession(ownerToken, {
      parentId: corpPublicId,
      fileName: 'video-treinamento.bin',
      sizeBytes: data.length,
      sha256: sha256(data),
    });
    expect(created.status).toBe(201);
    const { sessionId, chunkSize } = created.data;
    expect(chunkSize).toBe(8 * MiB);

    const first = await sendChunk(ownerToken, sessionId, data.subarray(0, 8 * MiB), 0, data.length);
    expect(first.data.receivedBytes).toBe(8 * MiB);

    // Queda de rede: o cliente não sabe se o bloco chegou e reenvia
    const again = await sendChunk(ownerToken, sessionId, data.subarray(0, 8 * MiB), 0, data.length);
    expect(again.status).toBe(200);
    expect(again.data.receivedBytes).toBe(8 * MiB);

    // Pular um trecho é recusado com o ponto de onde continuar
    const gap = await sendChunk(ownerToken, sessionId, data.subarray(16 * MiB), 16 * MiB, data.length);
    expect(gap.status).toBe(416);
    expect(gap.data.receivedBytes).toBe(8 * MiB);

    const status = await cluster.apiFetch(ownerToken, `/api/v1/storage/upload-sessions/${sessionId}`);
    expect(status.data.receivedBytes).toBe(8 * MiB);

    // Concluir antes da hora
    const early = await complete(ownerToken, sessionId);
    expect(early.status).toBe(409);

    await sendChunk(ownerToken, sessionId, data.subarray(8 * MiB, 16 * MiB), 8 * MiB, data.length);
    await sendChunk(ownerToken, sessionId, data.subarray(16 * MiB), 16 * MiB, data.length);

    const done = await complete(ownerToken, sessionId);
    expect(done.status).toBe(201);
    const fileNode = done.data.node;
    expect(fileNode.sizeBytes).toBe(data.length);
    expect(fileNode.sha256Hash).toBe(sha256(data));

    const onDisk = fs.readFileSync(path.join(nodeRoot, 'Corporativo-Publico', 'video-treinamento.bin'));
    expect(onDisk.equals(data)).toBe(true);
    const versionDir = path.join(nodeRoot, '.nexus_versions', fileNode.id);
    expect(fs.readdirSync(versionDir)).toHaveLength(1);

    // "complete" repetido (resposta perdida) devolve o mesmo resultado
    const repeated = await complete(ownerToken, sessionId);
    expect(repeated.status).toBe(201);
    expect(repeated.data.node.id).toBe(fileNode.id);

    // Outra pessoa não enxerga a sessão
    expect((await cluster.apiFetch(otherToken, `/api/v1/storage/upload-sessions/${sessionId}`)).status).toBe(404);
  });

  it('acima de 32 MB conclui em segundo plano (202) e o cliente acompanha pelo status', async () => {
    const data = crypto.randomBytes(33 * MiB);
    const created = await createSession(ownerToken, {
      parentId: corpPublicId,
      fileName: 'backup-grande.bin',
      sizeBytes: data.length,
      sha256: sha256(data),
    });
    const { sessionId } = created.data;
    await uploadAll(ownerToken, sessionId, data);
    const accepted = await complete(ownerToken, sessionId);
    expect(accepted.status).toBe(202);

    let final = null;
    for (let i = 0; i < 100 && !final; i += 1) {
      const st = await cluster.apiFetch(ownerToken, `/api/v1/storage/upload-sessions/${sessionId}`);
      if (st.data.status === 'completed') final = st.data;
      else await new Promise((r) => setTimeout(r, 100));
    }
    expect(final).toBeTruthy();
    expect(final.result.node.sizeBytes).toBe(data.length);
    expect(fs.readFileSync(path.join(nodeRoot, 'Corporativo-Publico', 'backup-grande.bin')).equals(data)).toBe(true);
  });

  it('nova versão com If-Match: recusa cedo se o arquivo mudou e grava a versão 2 quando bate', async () => {
    const v1 = Buffer.from('versao-1');
    const s1 = await createSession(ownerToken, { parentId: corpPublicId, fileName: 'contrato.txt', sizeBytes: v1.length });
    await uploadAll(ownerToken, s1.data.sessionId, v1);
    const first = await complete(ownerToken, s1.data.sessionId);
    expect(first.status).toBe(201);

    const stale = await createSession(ownerToken, {
      parentId: corpPublicId,
      fileName: 'contrato.txt',
      sizeBytes: 3,
      ifMatch: '"c0.deadbeef"',
    });
    expect(stale.status).toBe(412);
    expect(stale.data.currentCtag).toBe(first.data.node.ctag);

    const v2 = Buffer.from('versao-2-mais-longa');
    const s2 = await createSession(
      ownerToken,
      { parentId: corpPublicId, fileName: 'contrato.txt', sizeBytes: v2.length, sha256: sha256(v2) },
      { 'if-match': first.data.node.ctag },
    );
    expect(s2.status).toBe(201);
    await uploadAll(ownerToken, s2.data.sessionId, v2);
    const second = await complete(ownerToken, s2.data.sessionId);
    expect(second.status).toBe(200);
    expect(second.data.version).toBe(2);
    expect(fs.readFileSync(path.join(nodeRoot, 'Corporativo-Publico', 'contrato.txt'), 'utf8')).toBe('versao-2-mais-longa');
  });

  it('hash divergente descarta a sessão; executável disfarçado é recusado; cota é checada na criação', async () => {
    const data = Buffer.from('conteudo-que-vai-chegar-diferente');
    const bad = await createSession(ownerToken, {
      parentId: corpPublicId,
      fileName: 'corrompido.txt',
      sizeBytes: data.length,
      sha256: sha256(Buffer.from('outra-coisa')),
    });
    await uploadAll(ownerToken, bad.data.sessionId, data);
    const mismatch = await complete(ownerToken, bad.data.sessionId);
    expect(mismatch.status).toBe(422);
    expect((await cluster.apiFetch(ownerToken, `/api/v1/storage/upload-sessions/${bad.data.sessionId}`)).status).toBe(404);

    const pe = Buffer.alloc(512, 0);
    pe.write('MZ', 0, 'ascii');
    pe.writeUInt32LE(0x80, 0x3c);
    pe.writeUInt32LE(0x00004550, 0x80);
    const disguised = await createSession(ownerToken, { parentId: corpPublicId, fileName: 'nota.pdf', sizeBytes: pe.length });
    await uploadAll(ownerToken, disguised.data.sessionId, pe);
    expect((await complete(ownerToken, disguised.data.sessionId)).status).toBe(415);
    expect(fs.existsSync(path.join(nodeRoot, 'Corporativo-Publico', 'nota.pdf'))).toBe(false);

    const tooBig = await createSession(ownerToken, { parentId: corpPublicId, fileName: 'enorme.bin', sizeBytes: 500 * MiB });
    expect(tooBig.status).toBe(413);

    const blocked = await createSession(ownerToken, { parentId: corpPublicId, fileName: 'instalar.exe', sizeBytes: 10 });
    expect(blocked.status).toBe(415);
  });

  it('as sessões sobrevivem a um reinício do serviço (estado gravado em disco)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-staging-'));
    try {
      const storeA = createUploadSessionStore({ rootDir: dir });
      const meta = await storeA.create({ tenantId: 't', userKey: 'u', sizeBytes: 10, fileName: 'a.txt' });
      await storeA.writeChunk(meta.id, { start: 0, end: 5, total: 10 }, Buffer.from('012345'));

      const storeB = createUploadSessionStore({ rootDir: dir }); // processo novo
      const restored = await storeB.get(meta.id);
      expect(restored.receivedBytes).toBe(6);
      await storeB.writeChunk(meta.id, { start: 6, end: 9, total: 10 }, Buffer.from('6789'));
      expect((await storeB.readAll(meta.id)).toString()).toBe('0123456789');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Storage Node antigo (sem streaming): até 100 MB ainda funciona em buffer', async () => {
    const legacy = await startMockAgentNode({ quotaBytes: 50 * MiB });
    try {
      await connectTo(legacy.url, legacy.hmacToken);
      await cluster.apiFetch(ownerToken, '/api/v1/storage/initialize', { method: 'POST', body: {} });
      const all = listOf(await cluster.apiFetch(ownerToken, '/api/v1/storage/nodes'));
      const parentId = all.find((n) => (n.virtualPath || n.virtual_path) === '/Corporativo-Publico').id;
      const data = crypto.randomBytes(2 * MiB);
      const s = await createSession(ownerToken, { parentId, fileName: 'via-buffer.bin', sizeBytes: data.length });
      await uploadAll(ownerToken, s.data.sessionId, data);
      const done = await complete(ownerToken, s.data.sessionId);
      expect([200, 201]).toContain(done.status);
      const dl = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${done.data.node.id}/download`);
      expect(dl.buffer.equals(data)).toBe(true);
    } finally {
      await connectTo(node.url, hmacToken);
      await legacy.stop();
    }
  });
});
