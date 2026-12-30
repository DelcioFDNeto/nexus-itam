// services/service-storage/src/services/downloadService.js
// =============================================================================
// Download nativo de arquivos e pastas (ZIP em streaming) — Nexus Cloud Vault
// =============================================================================
// Fluxo:
//  1. POST /storage/downloads (autenticado): monta o manifesto respeitando a
//     ACL item a item, valida limites e emite um ticket de uso único (2 min).
//  2. GET /storage/dl/:token (público, só com o ticket): o navegador baixa
//     direto pelo gerenciador de downloads nativo, com progresso real.
//  3. GET /storage/downloads/:id (autenticado): a interface acompanha o status.
// =============================================================================

import crypto from 'node:crypto';
import { canAccessLevelPerform, createAccessResolver } from './aclService.js';

export const ZIP_MAX_BYTES = (() => {
  const raw = Number(process.env.NEXUS_ZIP_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : 20 * 1024 * 1024 * 1024; // 20 GiB
})();
export const ZIP_MAX_ENTRIES = (() => {
  const raw = Number(process.env.NEXUS_ZIP_MAX_ENTRIES);
  return Number.isFinite(raw) && raw > 0 ? raw : 50_000;
})();
export const MAX_SELECTED_ROOTS = 1000;
export const OMITTED_README_NAME = 'LEIA-ME - itens nao incluidos.txt';

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function nodeType(node) {
  return node?.node_type || node?.nodeType || node?.type || 'file';
}

function isFolder(node) {
  return nodeType(node) === 'folder';
}

function nodeSize(node) {
  const n = Number(node?.size_bytes ?? node?.sizeBytes ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function nodeMtime(node) {
  return node?.updated_at || node?.updatedAt || node?.created_at || node?.createdAt || null;
}

function byFolderThenName(a, b) {
  const fa = isFolder(a) ? 0 : 1;
  const fb = isFolder(b) ? 0 : 1;
  if (fa !== fb) return fa - fb;
  return String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR', { numeric: true, sensitivity: 'base' });
}

export function formatBytesPtBr(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toLocaleString('pt-BR', { maximumFractionDigits: value >= 100 ? 0 : 1 })} ${units[idx]}`;
}

export function sanitizeArchiveName(rawName, fallback = 'Nexus-Vault') {
  let base = String(rawName || '')
    .replace(/\.zip$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120);
  if (!base) base = fallback;
  return `${base}.zip`;
}

/**
 * Monta o conteúdo do download. Pastas sem permissão de listagem são puladas
 * por inteiro; arquivos visíveis mas sem permissão de download (viewer_online)
 * entram num LEIA-ME para o usuário saber que faltam.
 */
export async function buildDownloadManifest({
  tenantId,
  user,
  nodeIds,
  ctx,
  layout = 'auto',
  archiveName,
  forceZip = false,
  maxBytes = ZIP_MAX_BYTES,
  maxEntries = ZIP_MAX_ENTRIES,
}) {
  const ids = Array.isArray(nodeIds) ? [...new Set(nodeIds.map((id) => String(id || '').trim()).filter(Boolean))] : [];
  if (ids.length === 0) {
    throw httpError(400, 'EMPTY_NODE_LIST', 'Selecione ao menos um arquivo ou pasta para baixar.');
  }
  if (ids.length > MAX_SELECTED_ROOTS) {
    throw httpError(400, 'TOO_MANY_ROOTS', `Selecione no máximo ${MAX_SELECTED_ROOTS} itens por download.`);
  }

  const { allActive, nodesMap, aclsByNodeId } = ctx;
  const accessOf = createAccessResolver(tenantId, user, { nodesMap, aclsByNodeId });

  const roots = [];
  for (const id of ids) {
    const node = nodesMap.get(id);
    if (!node || node.is_trashed) {
      throw httpError(404, 'NOT_FOUND', 'Um dos itens selecionados não existe mais ou está na lixeira.');
    }
    const access = await accessOf(node);
    if (isFolder(node)) {
      if (!canAccessLevelPerform(access, 'view_list', { user, node })) {
        throw httpError(403, 'FORBIDDEN', `Sem permissão para acessar a pasta "${node.name}".`);
      }
    } else if (!canAccessLevelPerform(access, 'download', { user, node })) {
      throw httpError(403, 'FORBIDDEN', `Seu acesso a "${node.name}" é só de visualização online (download bloqueado).`);
    }
    roots.push(node);
  }

  // Um arquivo sozinho vai direto, sem ZIP
  if (roots.length === 1 && !isFolder(roots[0]) && !forceZip) {
    const file = roots[0];
    return {
      mode: 'file',
      fileNode: file,
      archiveName: file.name,
      entries: [],
      omitted: [],
      fileCount: 1,
      folderCount: 0,
      totalBytes: nodeSize(file),
      rootNodeIds: [file.id],
    };
  }

  const childrenByParent = new Map();
  for (const n of allActive) {
    const pid = n.parent_id ?? n.parentId ?? null;
    if (!pid) continue;
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid).push(n);
  }
  for (const list of childrenByParent.values()) list.sort(byFolderThenName);

  const flatten = layout === 'auto' && roots.length === 1 && isFolder(roots[0]);
  const entries = [];
  const omitted = [];
  let fileCount = 0;
  let folderCount = 0;
  let totalBytes = 0;

  const assertWithinLimits = () => {
    if (entries.length > maxEntries) {
      throw httpError(
        413,
        'ZIP_TOO_MANY_ITEMS',
        `A seleção tem mais de ${maxEntries.toLocaleString('pt-BR')} itens. Baixe subpastas separadamente ou use a sincronização com o PC.`,
      );
    }
    if (totalBytes > maxBytes) {
      throw httpError(
        413,
        'ZIP_TOO_LARGE',
        `A seleção passa de ${formatBytesPtBr(maxBytes)}. Baixe subpastas separadamente ou use a sincronização com o PC.`,
      );
    }
  };

  const walkFolder = async (folder, prefix) => {
    const children = childrenByParent.get(folder.id) || [];
    for (const child of children) {
      const childPath = prefix ? `${prefix}/${child.name}` : child.name;
      const access = await accessOf(child);
      if (isFolder(child)) {
        if (!canAccessLevelPerform(access, 'view_list', { user, node: child })) continue;
        entries.push({ kind: 'dir', path: childPath, node: child, size: 0, mtime: nodeMtime(child) });
        folderCount += 1;
        assertWithinLimits();
        await walkFolder(child, childPath);
      } else if (canAccessLevelPerform(access, 'download', { user, node: child })) {
        const size = nodeSize(child);
        entries.push({ kind: 'file', path: childPath, node: child, size, mtime: nodeMtime(child) });
        fileCount += 1;
        totalBytes += size;
        assertWithinLimits();
      } else if (canAccessLevelPerform(access, 'view_list', { user, node: child })) {
        omitted.push(childPath);
      }
    }
  };

  for (const root of roots) {
    if (isFolder(root)) {
      if (flatten) {
        await walkFolder(root, '');
      } else {
        entries.push({ kind: 'dir', path: root.name, node: root, size: 0, mtime: nodeMtime(root) });
        folderCount += 1;
        await walkFolder(root, root.name);
      }
    } else {
      const size = nodeSize(root);
      entries.push({ kind: 'file', path: root.name, node: root, size, mtime: nodeMtime(root) });
      fileCount += 1;
      totalBytes += size;
    }
    assertWithinLimits();
  }

  if (fileCount === 0 && omitted.length > 0) {
    throw httpError(
      403,
      'FORBIDDEN',
      'Seu acesso aos arquivos desta seleção é só de visualização online (download bloqueado).',
    );
  }
  if (entries.length === 0) {
    throw httpError(400, 'EMPTY_SELECTION', 'A pasta está vazia: não há nada para baixar.');
  }

  if (omitted.length > 0) {
    const lines = [
      'Nexus Cloud Vault',
      '',
      'Os itens abaixo existem na pasta, mas seu acesso a eles é só de visualização',
      'online, então não foram incluídos neste ZIP. Peça acesso de leitura ao',
      'responsável pela pasta se precisar deles.',
      '',
      ...omitted.map((p) => `- ${p}`),
      '',
    ];
    const buffer = Buffer.from(lines.join('\r\n'), 'utf8');
    entries.push({ kind: 'text', path: OMITTED_README_NAME, buffer, size: buffer.length, mtime: new Date() });
  }

  const defaultName = flatten
    ? roots[0].name
    : roots.length === 1
      ? roots[0].name
      : `Nexus-Vault-${new Date().toISOString().slice(0, 10)}`;

  return {
    mode: 'zip',
    fileNode: null,
    archiveName: sanitizeArchiveName(archiveName || defaultName),
    entries,
    omitted,
    fileCount,
    folderCount,
    totalBytes,
    rootNodeIds: roots.map((r) => r.id),
  };
}

export function summarizeManifest(manifest) {
  return {
    mode: manifest.mode,
    fileName: manifest.archiveName,
    fileCount: manifest.fileCount,
    folderCount: manifest.folderCount,
    totalBytes: manifest.totalBytes,
    omittedCount: manifest.omitted.length,
    ...(manifest.version ? { version: manifest.version, sha256: manifest.sha256 } : {}),
  };
}

/**
 * Conteúdo exato de uma versão do arquivo. As cópias em /.nexus_versions nunca
 * mudam: quem baixa por versão não recebe metade de uma e metade de outra se
 * alguém salvar durante o download.
 */
export async function pinManifestVersion(manifest, rawVersion, getVersion) {
  if (rawVersion === undefined || rawVersion === null) return manifest;
  const version = Number(rawVersion);
  if (!Number.isInteger(version) || version < 1) {
    throw httpError(400, 'INVALID_VERSION', 'Informe o número da versão.');
  }
  if (manifest.mode !== 'file') {
    throw httpError(400, 'VERSION_NEEDS_SINGLE_FILE', 'Só dá para escolher a versão ao baixar um arquivo de cada vez.');
  }
  const node = manifest.fileNode;
  const isCurrent = version === Number(node.current_version ?? 1);
  const stored = await getVersion(node.id, version);
  if (!stored && !isCurrent) {
    throw httpError(404, 'VERSION_NOT_FOUND', 'Esta versão não está mais guardada no cofre.');
  }
  const dot = node.name.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [node.name.slice(0, dot), node.name.slice(dot)] : [node.name, ''];
  return {
    ...manifest,
    version,
    sha256: stored?.sha256_hash || (isCurrent ? node.sha256_hash : null) || null,
    totalBytes: stored ? nodeSize(stored) : manifest.totalBytes,
    archiveName: isCurrent ? node.name : `${base} (versão ${version})${ext}`,
    // Se a cópia da versão atual sumiu do disco, o arquivo principal tem o mesmo conteúdo
    contentKeys: [stored?.storage_key, isCurrent ? node.storage_key || node.virtual_path : null].filter(Boolean),
  };
}

/**
 * Tickets de uso único guardados em memória (o service-storage roda em um
 * único processo). Só o hash do token fica guardado.
 */
export function createDownloadTicketStore({ ttlMs = 120_000, retainMs = 15 * 60_000 } = {}) {
  const byId = new Map();
  const idByTokenHash = new Map();

  const hashToken = (token) => crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');

  function sweep(now = Date.now()) {
    for (const [id, rec] of byId) {
      const pendingExpired = rec.status === 'pending' && rec.expiresAtMs <= now;
      const finishedLongAgo = rec.finishedAtMs && rec.finishedAtMs + retainMs <= now;
      if ((pendingExpired && rec.expiresAtMs + retainMs <= now) || finishedLongAgo) {
        byId.delete(id);
        idByTokenHash.delete(rec.tokenHash);
      }
    }
  }

  const sweeper = setInterval(sweep, 60_000);
  sweeper.unref?.();

  return {
    create({ tenantId, userKey, userSnapshot, request, summary }) {
      sweep();
      const id = crypto.randomUUID();
      const token = `ndl_${crypto.randomBytes(32).toString('base64url')}`;
      const tokenHash = hashToken(token);
      const now = Date.now();
      const rec = {
        id,
        tokenHash,
        tenantId,
        userKey,
        userSnapshot,
        request,
        summary,
        status: 'pending',
        bytesSent: 0,
        totalBytes: null, // tamanho da transferência, conhecido ao começar o envio
        error: null,
        createdAtMs: now,
        expiresAtMs: now + ttlMs,
        startedAtMs: null,
        finishedAtMs: null,
      };
      byId.set(id, rec);
      idByTokenHash.set(tokenHash, id);
      return { id, token, expiresAt: new Date(rec.expiresAtMs).toISOString() };
    },

    consume(token) {
      const clean = String(token || '').trim();
      if (!/^ndl_[A-Za-z0-9_-]{32,80}$/.test(clean)) return { error: 'INVALID' };
      const id = idByTokenHash.get(hashToken(clean));
      const rec = id ? byId.get(id) : null;
      if (!rec) return { error: 'NOT_FOUND' };
      if (rec.status !== 'pending') return { error: 'USED', record: rec };
      if (rec.expiresAtMs <= Date.now()) {
        rec.status = 'expired';
        rec.error = 'O link de download expirou. Clique em baixar novamente.';
        rec.finishedAtMs = Date.now();
        return { error: 'EXPIRED', record: rec };
      }
      rec.status = 'starting';
      rec.startedAtMs = Date.now();
      return { record: rec };
    },

    get(id) {
      const rec = byId.get(String(id || ''));
      if (!rec) return null;
      if (rec.status === 'pending' && rec.expiresAtMs <= Date.now()) {
        rec.status = 'expired';
        rec.error = 'O download não começou a tempo e o link expirou. Clique em baixar novamente.';
        rec.finishedAtMs = Date.now();
      }
      return rec;
    },

    finish(rec, status, error = null) {
      if (!rec || rec.finishedAtMs) return;
      rec.status = status;
      rec.error = error;
      rec.finishedAtMs = Date.now();
    },

    size() {
      return byId.size;
    },

    stop() {
      clearInterval(sweeper);
    },
  };
}

/**
 * Limita downloads simultâneos por usuário e por empresa (cada ZIP segura uma
 * leitura contínua da VPS do cliente).
 */
export function createDownloadConcurrencyLimiter({
  perUser = Number(process.env.NEXUS_DOWNLOADS_PER_USER || 3),
  perTenant = Number(process.env.NEXUS_DOWNLOADS_PER_TENANT || 8),
} = {}) {
  const byUser = new Map();
  const byTenant = new Map();

  const inc = (map, key, delta) => {
    const next = (map.get(key) || 0) + delta;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  };

  return {
    check(tenantId, userKey) {
      if ((byUser.get(userKey) || 0) >= perUser) {
        return `Você já tem ${perUser} downloads em andamento. Aguarde um terminar para começar outro.`;
      }
      if ((byTenant.get(tenantId) || 0) >= perTenant) {
        return 'A empresa está com muitos downloads simultâneos no momento. Tente de novo em alguns minutos.';
      }
      return null;
    },
    acquire(tenantId, userKey) {
      const blocked = this.check(tenantId, userKey);
      if (blocked) return { ok: false, message: blocked };
      inc(byUser, userKey, 1);
      inc(byTenant, tenantId, 1);
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          inc(byUser, userKey, -1);
          inc(byTenant, tenantId, -1);
        },
      };
    },
  };
}
