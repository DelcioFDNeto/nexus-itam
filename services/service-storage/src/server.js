// services/service-storage/src/server.js
// =============================================================================
// MICROSSERVIÇO 6 — Nexus Cloud Vault & Conector VPS (`service-storage` — :8005)
// API 6 (REST): /api/v1/storage
// =============================================================================
// Responsabilidades:
//  - Gestão multitenant de conexões VPS (SFTP/SSH, Agent Node HMAC, S3/MinIO/R2, WebDAV)
//  - Criptografia de credenciais AES-256-GCM at-rest e mascaramento Zero-Leakage
//  - Confinamento lógico de caminhos (Chroot Virtual) contra Path Traversal
//  - Zero-Knowledge LGPD: superadmin (nexus-master) bloqueado (403)
//  - Provisionamento idempotente da estrutura corporativa (/Corporativo-Publico, /Setores, etc.)
//  - Explorador VFS completo: pastas, upload streaming/multipart/raw (100MB), versionamento (10),
//    locks (423), lixeira 30 dias (.nexus_trash/), preview inline seguro + HTTP Range (206/416),
//    links temporários auditados com senha opcional, e motor Nexus Sheets Live (.xlsx/.csv/.nexusheet)
// =============================================================================

import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import { pathToFileURL } from 'node:url';
import { checkDbHealth, initDatabase, storageRepo } from '../../shared/db.js';
import {
  assertZeroKnowledgeAllowed,
  decryptVaultCredentials,
  encryptVaultCredentials,
  hashPassword,
  maskVaultCredentials,
  normalizeVirtualVaultPath,
  resolveSafeVaultPath,
  sanitizeText,
  signInternalEvent,
  verifyGatewayOrJwt,
  verifyInternalEvent,
  verifyPassword,
} from '../../shared/security.js';
import { resolveStorageDriver } from './drivers/driverRegistry.js';
import { closeAllSftpSessions, parseHttpByteRange } from './drivers/sftpDriver.js';
import { buildAgentInstallScript } from './services/installScriptBuilder.js';
import {
  VALID_ACCESS_LEVELS,
  VALID_TARGET_TYPES,
  canAccessLevelPerform,
  canPerformGlobalCapability,
  createAccessResolver,
  resolveEffectiveNodeAccess,
} from './services/aclService.js';
import { recordStorageAudit } from './services/auditClient.js';
import { provisionCorporateVault } from './services/provisioner.js';
import {
  diffWorkbookCells,
  exportTabsToCsvString,
  normalizeWorkbookTabs,
  parseBinaryToWorkbookTabs,
  serializeWorkbookToBinary,
} from './services/sheetCodec.js';
import { createZipStream } from './services/zipStreamWriter.js';
import {
  buildDownloadManifest,
  createDownloadConcurrencyLimiter,
  createDownloadTicketStore,
  pinManifestVersion,
  summarizeManifest,
} from './services/downloadService.js';
import {
  extractArchiveBuffer,
  isSupportedArchiveName,
  stripArchiveExtension,
} from './services/archiveExtractor.js';
import { BLOCKED_EXTENSIONS, BLOCKED_MIMES, isWindowsExecutableBuffer } from './services/fileSafety.js';
import {
  UPLOAD_CHUNK_BYTES,
  UPLOAD_MAX_ACTIVE_PER_USER,
  UPLOAD_MAX_BYTES,
  UPLOAD_MAX_CHUNK_BYTES,
  createUploadSessionStore,
  parseContentRange,
} from './services/uploadSessions.js';
import {
  MAX_SHARE_LINK_MINUTES,
  SHARE_PAGE_CSP,
  clientKeyFromRequest,
  createShareAttemptLimiter,
  parseUrlEncodedBody,
  renderSharePasswordPage,
  wantsHtmlResponse,
} from './services/shareSecurity.js';

const VALID_PROVIDERS = new Set(['sftp', 'agent_node', 's3', 'webdav']);

function isUnsafeSegmentName(rawName) {
  if (rawName === null || rawName === undefined) return true;
  const str = String(rawName);
  if (!str.trim()) return true;
  if (str.includes('\0') || /%00/i.test(str)) return true;
  if (/%2e%2e|%252e|%2f|%5c/i.test(str)) return true;
  let decoded = str;
  try {
    decoded = decodeURIComponent(str);
  } catch {
    /* keep raw */
  }
  if (decoded.includes('\0') || decoded.includes('/') || decoded.includes('\\')) return true;
  if (str.includes('/') || str.includes('\\')) return true;
  if (/^[a-zA-Z]:/.test(str) || /^[a-zA-Z]:/.test(decoded)) return true;
  const trimmed = str.trim();
  if (trimmed === '.' || trimmed === '..') return true;
  if (decoded.trim() === '.' || decoded.trim() === '..') return true;
  return false;
}

function validateSafeSingleName(rawName, label = 'Nome') {
  if (isUnsafeSegmentName(rawName)) {
    const err = new Error(`${label} inválido ou contém tentativa de Path Traversal.`);
    err.code = 'PATH_TRAVERSAL_BLOCKED';
    err.statusCode = 400;
    throw err;
  }
  return String(rawName).trim();
}

function inferMimeType(fileName, providedMime) {
  const ext = path.posix.extname(String(fileName || '')).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.html' || ext === '.htm') return 'text/html';
  if (ext === '.txt' || ext === '.log' || ext === '.md') return 'text/plain; charset=utf-8';
  if (ext === '.csv') return 'text/csv; charset=utf-8';
  if (ext === '.json' || ext === '.nexusheet') return 'application/json; charset=utf-8';
  if (ext === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.mp3') return 'audio/mpeg';
  if (providedMime && providedMime !== 'application/octet-stream') return providedMime;
  return 'application/octet-stream';
}

function assertAllowedFileType(fileName, mimeType, buffer = null) {
  const ext = path.posix.extname(String(fileName || '')).toLowerCase();
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (BLOCKED_EXTENSIONS.has(ext) || BLOCKED_MIMES.has(mime)) {
    const err = new Error(`Extensão ou tipo de arquivo executável bloqueado por segurança (${ext || mime}).`);
    err.code = 'EXECUTABLE_FILE_BLOCKED';
    err.statusCode = 415;
    throw err;
  }
  if (buffer && isWindowsExecutableBuffer(buffer)) {
    const err = new Error('O conteúdo deste arquivo é um programa executável do Windows e foi bloqueado por segurança.');
    err.code = 'EXECUTABLE_FILE_BLOCKED';
    err.statusCode = 415;
    throw err;
  }
}

function serializePublicConnection(conn) {
  if (!conn) return null;
  let maskedCreds = {};
  const cipher = conn.encrypted_credentials || conn.encryptedCredentials;
  if (cipher) {
    try {
      const plain = decryptVaultCredentials(cipher);
      maskedCreds = maskVaultCredentials(plain);
    } catch {
      maskedCreds = {};
    }
  }
  return {
    id: conn.id,
    tenantId: conn.tenant_id || conn.tenantId,
    providerType: conn.provider_type || conn.providerType,
    label: conn.label,
    host: conn.host || null,
    port: conn.port !== null && conn.port !== undefined ? Number(conn.port) : null,
    username: conn.username || null,
    rootPath: conn.root_path || conn.rootPath || '/',
    endpointUrl: conn.endpoint_url || conn.endpointUrl || null,
    bucket: conn.bucket || null,
    region: conn.region || null,
    quotaBytes: Number(conn.quota_bytes ?? conn.quotaBytes ?? 0),
    usedBytes: Number(conn.used_bytes ?? conn.usedBytes ?? 0),
    status: conn.status || 'unconfigured',
    lastCheckAt: conn.last_check_at || conn.last_healthcheck_at || conn.lastHealthcheckAt || null,
    lastHealthcheckAt: conn.last_check_at || conn.last_healthcheck_at || conn.lastHealthcheckAt || null,
    lastLatencyMs: conn.latency_ms ?? conn.last_latency_ms ?? conn.lastLatencyMs ?? null,
    latencyMs: conn.latency_ms ?? conn.last_latency_ms ?? conn.lastLatencyMs ?? null,
    lastError: conn.last_error || conn.lastError || null,
    initializedAt: conn.initialized_at || conn.initializedAt || null,
    credentialsMasked: maskedCreds,
    tlsEnabled: /^https:\/\//i.test(String(conn.endpoint_url || conn.endpointUrl || '')),
    tlsFingerprint: plainTlsFingerprint(cipher),
    updatedAt: conn.updated_at || conn.updatedAt || null,
  };
}

function plainTlsFingerprint(cipher) {
  if (!cipher) return null;
  try {
    return decryptVaultCredentials(cipher)?.tlsFingerprint || null;
  } catch {
    return null;
  }
}

// Impressão digital SHA-256 no formato do Node (AA:BB:...), aceitando também
// a saída do openssl ("sha256 Fingerprint=AA:BB:...") ou hex corrido.
function normalizeFingerprintInput(raw) {
  const hex = String(raw || '')
    .replace(/^.*=/, '')
    .toUpperCase()
    .replace(/[^0-9A-F]/g, '');
  if (hex.length !== 64) return null;
  return hex.match(/.{2}/g).join(':');
}

function serializeNode(node, effectiveAccess = null) {
  if (!node) return null;
  const access = effectiveAccess ?? node.effectiveAccess ?? node.effective_access ?? 'full_control';
  return {
    id: node.id,
    tenantId: node.tenant_id || node.tenantId,
    parentId: node.parent_id ?? node.parentId ?? null,
    parent_id: node.parent_id ?? node.parentId ?? null,
    name: node.name,
    virtualPath: node.virtual_path || node.virtualPath,
    virtual_path: node.virtual_path || node.virtualPath,
    storageKey: node.storage_key || node.storageKey,
    storage_key: node.storage_key || node.storageKey,
    type: node.node_type || node.nodeType || node.type || 'file',
    nodeType: node.node_type || node.nodeType || node.type || 'file',
    node_type: node.node_type || node.nodeType || node.type || 'file',
    mimeType: node.mime_type || node.mimeType || 'application/octet-stream',
    mime_type: node.mime_type || node.mimeType || 'application/octet-stream',
    sizeBytes: Number(node.size_bytes ?? node.sizeBytes ?? 0),
    size_bytes: Number(node.size_bytes ?? node.sizeBytes ?? 0),
    sha256Hash: node.sha256_hash || node.sha256Hash || null,
    sha256_hash: node.sha256_hash || node.sha256Hash || null,
    currentVersion: Number(node.current_version ?? node.currentVersion ?? 1),
    current_version: Number(node.current_version ?? node.currentVersion ?? 1),
    departmentScope: node.department_scope || node.departmentScope || null,
    department_scope: node.department_scope || node.departmentScope || null,
    lockedByEmail: node.locked_by_email || node.lockedByEmail || null,
    locked_by_email: node.locked_by_email || node.lockedByEmail || null,
    lockedAt: node.locked_at || node.lockedAt || null,
    locked_at: node.locked_at || node.lockedAt || null,
    isTrashed: Boolean(node.is_trashed ?? node.isTrashed),
    is_trashed: Boolean(node.is_trashed ?? node.isTrashed),
    trashedAt: node.trashed_at || node.trashedAt || null,
    trashed_at: node.trashed_at || node.trashedAt || null,
    trashedByEmail: node.trashed_by_email || node.trashedByEmail || null,
    trashed_by_email: node.trashed_by_email || node.trashedByEmail || null,
    originalVirtualPath: node.original_virtual_path || node.originalVirtualPath || null,
    original_virtual_path: node.original_virtual_path || node.originalVirtualPath || null,
    createdByEmail: node.created_by_email || node.createdByEmail || null,
    created_by_email: node.created_by_email || node.createdByEmail || null,
    createdAt: node.created_at || node.createdAt || null,
    updatedAt: node.updated_at || node.updatedAt || null,
    effectiveAccess: access,
    effective_access: access,
    accessLevel: access,
    etag: computeNodeEtag(node),
    ctag: computeNodeCtag(node),
  };
}

// ETag: muda com qualquer alteração (nome, pasta, conteúdo, bloqueio).
// cTag: muda só quando o conteúdo muda. O cliente de sync manda um ou outro
// em If-Match para não sobrescrever uma alteração feita em outro lugar.
function computeNodeEtag(node) {
  const basis = [
    node.id,
    node.name,
    node.parent_id ?? node.parentId ?? '',
    node.current_version ?? node.currentVersion ?? 1,
    node.sha256_hash || node.sha256Hash || '',
    node.locked_by_email || node.lockedByEmail || '',
    node.updated_at || node.updatedAt || '',
  ].join('|');
  return `"${crypto.createHash('sha256').update(basis).digest('hex').slice(0, 24)}"`;
}

function computeNodeCtag(node) {
  const version = Number(node.current_version ?? node.currentVersion ?? 1);
  const hash = String(node.sha256_hash || node.sha256Hash || '').slice(0, 16) || '0';
  return `"c${version}.${hash}"`;
}

function parseEtagList(raw) {
  return String(raw || '')
    .split(',')
    .map((t) => t.trim().replace(/^W\//, ''))
    .filter(Boolean);
}

/**
 * Pré-condições HTTP (RFC 9110). Retorna null se tudo bem ou o motivo do 412.
 * - If-Match: o item precisa existir e ter a ETag/cTag informada ("*" = existe).
 * - If-None-Match: * — o item não pode existir (criar sem sobrescrever).
 * - expectedVersion: alternativa numérica à cTag.
 */
function checkNodePreconditions(node, { ifMatch, ifNoneMatch, expectedVersion } = {}) {
  if (ifNoneMatch !== undefined && ifNoneMatch !== null && String(ifNoneMatch).trim() === '*' && node) {
    return 'O item já existe (If-None-Match: *).';
  }
  if (ifMatch !== undefined && ifMatch !== null && String(ifMatch).trim() !== '') {
    if (!node) return 'O item não existe mais no cofre.';
    const tokens = parseEtagList(ifMatch);
    if (!tokens.includes('*')) {
      const current = [computeNodeEtag(node), computeNodeCtag(node)];
      if (!tokens.some((t) => current.includes(t) || current.includes(`"${t.replace(/"/g, '')}"`))) {
        return 'O item foi alterado em outro lugar desde a última sincronização.';
      }
    }
  }
  if (expectedVersion !== undefined && expectedVersion !== null && String(expectedVersion).trim() !== '') {
    if (!node) return 'O item não existe mais no cofre.';
    if (Number(expectedVersion) !== Number(node.current_version ?? node.currentVersion ?? 1)) {
      return `Versão esperada ${expectedVersion}, mas a atual é ${node.current_version ?? node.currentVersion}.`;
    }
  }
  return null;
}

function preconditionFailed(reply, node, message) {
  return reply.code(412).send({
    error: 'PRECONDITION_FAILED',
    message,
    currentEtag: node ? computeNodeEtag(node) : null,
    currentCtag: node ? computeNodeCtag(node) : null,
    currentVersion: node ? Number(node.current_version ?? node.currentVersion ?? 1) : null,
  });
}

function isPotentiallyActiveContent(fileName, mimeType) {
  const lowerMime = String(mimeType || '').toLowerCase();
  const lowerName = String(fileName || '').toLowerCase();
  return (
    lowerMime.includes('text/html') ||
    lowerMime.includes('image/svg') ||
    lowerMime.includes('xml') ||
    lowerMime.includes('javascript') ||
    /\.(html?|svg|xhtml|xml|js|mjs)$/.test(lowerName)
  );
}

// Content-Disposition compatível com todos os navegadores: nome ASCII de
// reserva + nome real em UTF-8 (RFC 6266 / RFC 5987).
function buildContentDisposition(fileName, dispositionType = 'attachment') {
  const name = String(fileName || 'arquivo').replace(/[\r\n]/g, ' ');
  const asciiFallback = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_');
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function openManifestFile(driver, manifest) {
  const keys = manifest.contentKeys || [];
  for (const key of keys.slice(0, -1)) {
    try {
      return await openNodeReadStream(driver, { storage_key: key });
    } catch (err) {
      if (err?.code === 'UPSTREAM_UNAVAILABLE') throw err;
    }
  }
  return openNodeReadStream(driver, keys.length ? { storage_key: keys[keys.length - 1] } : manifest.fileNode);
}

async function openNodeReadStream(driver, node) {
  const key = node.storage_key || node.storageKey || node.virtual_path || node.virtualPath;
  if (typeof driver.createReadStream === 'function') {
    return driver.createReadStream(key);
  }
  const readRes = await driver.readFile(key);
  return [readRes.buffer];
}

async function* countAndVerifyBytes(source, expectedBytes, onProgress) {
  let seen = 0;
  for await (const chunk of source) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    seen += buf.length;
    if (seen > expectedBytes) {
      const err = new Error('O arquivo mudou de tamanho durante o download.');
      err.code = 'DOWNLOAD_SIZE_MISMATCH';
      throw err;
    }
    if (onProgress) onProgress(seen);
    yield buf;
  }
  if (seen !== expectedBytes) {
    const err = new Error(`O arquivo está incompleto na VPS (${seen} de ${expectedBytes} bytes).`);
    err.code = 'DOWNLOAD_SIZE_MISMATCH';
    throw err;
  }
}

function toZipEntries(manifest, driver) {
  return manifest.entries.map((e) => {
    if (e.kind === 'dir') return { name: e.path, isDirectory: true, mtime: e.mtime };
    if (e.kind === 'text') return { name: e.path, size: e.size, mtime: e.mtime, open: async () => [e.buffer] };
    return { name: e.path, size: e.size, mtime: e.mtime, open: () => openNodeReadStream(driver, e.node) };
  });
}

function downloadUserKey(user) {
  return `${user?.tenantId || ''}:${String(user?.email || user?.sub || '').toLowerCase()}`;
}

function parseTzOffsetMinutes(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(n)));
}

function parseMultipartFormBuffer(rawBuffer, contentTypeHeader) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentTypeHeader || ''));
  if (!boundaryMatch) {
    const err = new Error('Boundary multipart/form-data ausente.');
    err.statusCode = 400;
    throw err;
  }
  const boundary = (boundaryMatch[1] || boundaryMatch[2]).trim();
  const delimiter = Buffer.from(`--${boundary}`, 'utf8');
  const fields = {};
  let filePart = null;

  let pos = rawBuffer.indexOf(delimiter);
  while (pos !== -1) {
    const start = pos + delimiter.length;
    if (rawBuffer.subarray(start, start + 2).toString('utf8') === '--') {
      break;
    }
    const nextPos = rawBuffer.indexOf(delimiter, start);
    if (nextPos === -1) break;

    let partBuf = rawBuffer.subarray(start, nextPos);
    if (partBuf.subarray(0, 2).toString('utf8') === '\r\n') {
      partBuf = partBuf.subarray(2);
    } else if (partBuf[0] === 0x0a) {
      partBuf = partBuf.subarray(1);
    }
    if (partBuf.subarray(partBuf.length - 2).toString('utf8') === '\r\n') {
      partBuf = partBuf.subarray(0, partBuf.length - 2);
    } else if (partBuf[partBuf.length - 1] === 0x0a) {
      partBuf = partBuf.subarray(0, partBuf.length - 1);
    }

    let headerEnd = partBuf.indexOf(Buffer.from('\r\n\r\n'));
    let sepLen = 4;
    if (headerEnd === -1) {
      headerEnd = partBuf.indexOf(Buffer.from('\n\n'));
      sepLen = 2;
    }
    if (headerEnd !== -1) {
      const headerStr = partBuf.subarray(0, headerEnd).toString('utf8');
      const bodyBuf = partBuf.subarray(headerEnd + sepLen);
      const nameMatch = /\bname="([^"]+)"/i.exec(headerStr);
      const fileNameMatch = /\bfilename="([^"]*)"/i.exec(headerStr);
      const ctMatch = /content-type:\s*([^\r\n;]+)/i.exec(headerStr);

      const fieldName = nameMatch ? nameMatch[1] : '';
      if (fileNameMatch || fieldName === 'file') {
        filePart = {
          fieldName,
          filename: fileNameMatch ? fileNameMatch[1] : 'upload.bin',
          mimeType: ctMatch ? ctMatch[1].trim() : 'application/octet-stream',
          buffer: Buffer.from(bodyBuf),
        };
      } else if (fieldName) {
        fields[fieldName] = bodyBuf.toString('utf8');
      }
    }

    pos = nextPos;
  }

  return { fields, filePart };
}

export async function buildStorageService(opts = {}) {
  await initDatabase();

  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: 110 * 1024 * 1024, // 110 MB to support 100 MB streaming uploads
    keepAliveTimeout: 65_000,
    forceCloseConnections: 'idle',
  });

  // Cache de instâncias de driver por tenant/assinatura de configuração (evita PBKDF2/AES decrypt por request)
  const driverCache = new Map();

  function getCachedStorageDriver(conn) {
    if (!conn) return null;
    const fingerprint = `${conn.id || conn.tenant_id}:${conn.provider_type}:${conn.endpoint_url || ''}:${conn.host || ''}:${conn.port || ''}:${conn.root_path || ''}:${conn.encrypted_credentials || ''}`;
    const cached = driverCache.get(conn.tenant_id || conn.tenantId);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.driver;
    }
    const driver = resolveStorageDriver(conn);
    driverCache.set(conn.tenant_id || conn.tenantId, { fingerprint, driver });
    return driver;
  }

  await app.register(helmet, { global: true, contentSecurityPolicy: false });
  await app.register(cors, { origin: true });

  const downloadTickets = createDownloadTicketStore();
  const downloadLimiter = createDownloadConcurrencyLimiter();
  const shareAttemptLimiter = createShareAttemptLimiter();
  const uploadSessions = createUploadSessionStore(opts.uploadStagingDir ? { rootDir: opts.uploadStagingDir } : {});

  app.addHook('onClose', async () => {
    driverCache.clear();
    downloadTickets.stop();
    shareAttemptLimiter.stop();
    closeAllSftpSessions();
  });

  // Support multipart/form-data and application/octet-stream as raw Buffer
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  // Formulário HTML da página de senha dos links públicos
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 16 * 1024 },
    (_req, body, done) => {
      done(null, parseUrlEncodedBody(body));
    },
  );

  app.setErrorHandler((error, _request, reply) => {
    const status = error.statusCode || (error.validation ? 400 : 500);
    reply.code(status).send({
      error: error.code || (status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_REJECTED'),
      message: error.message || 'Erro no microsserviço de storage.',
      service: 'service-storage',
    });
  });

  function authenticateStorageUser(request) {
    const user = verifyGatewayOrJwt(request);
    assertZeroKnowledgeAllowed(user, 'Cloud Vault & VPS Storage');
    request.storageTenantId = user.tenantId;
    return user;
  }

  // Aviso em tempo real para clientes de sync: "há mudanças até o cursor N".
  // Agrupa rajadas (ex.: upload de pasta) em um aviso por empresa a cada 400 ms
  // e não leva nomes de arquivos, só o número.
  const pendingChangeNotices = new Map();
  function scheduleChangeNotice(tenantId) {
    if (!tenantId || pendingChangeNotices.has(tenantId)) return;
    const timer = setTimeout(async () => {
      pendingChangeNotices.delete(tenantId);
      try {
        const cursor = await storageRepo.getLatestChangeSeq(tenantId);
        await emitStorageRealtimeEvent(tenantId, 'storage.changes', { cursor: String(cursor) });
      } catch {
        /* aviso é melhor esforço; o cliente também consulta periodicamente */
      }
    }, 400);
    timer.unref?.();
    pendingChangeNotices.set(tenantId, timer);
  }
  app.addHook('onResponse', async (request, reply) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return;
    if (reply.statusCode >= 400 || !request.storageTenantId) return;
    scheduleChangeNotice(request.storageTenantId);
  });
  app.addHook('onClose', async () => {
    for (const timer of pendingChangeNotices.values()) clearTimeout(timer);
    pendingChangeNotices.clear();
  });

  function requireGlobalCapability(user, capability) {
    if (!canPerformGlobalCapability(user, capability)) {
      const err = new Error(`Permissão insuficiente: requer capacidade '${capability}'.`);
      err.code = 'FORBIDDEN';
      err.statusCode = 403;
      throw err;
    }
  }

  async function buildTenantAccessContext(tenantId) {
    const allActive = await storageRepo.listNodes(tenantId, { includeTrash: false });
    const nodesMap = new Map(allActive.map((n) => [n.id, n]));
    const rawAcls = await storageRepo.listAclsForNodes(
      tenantId,
      allActive.map((n) => n.id),
    );
    const aclsByNodeId = new Map();
    if ( rawAcls instanceof Map ) {
      for (const [k, v] of rawAcls.entries()) aclsByNodeId.set(k, v);
    } else if (Array.isArray(rawAcls)) {
      for (const acl of rawAcls) {
        const nid = acl.node_id || acl.nodeId;
        if (!aclsByNodeId.has(nid)) aclsByNodeId.set(nid, []);
        aclsByNodeId.get(nid).push(acl);
      }
    }
    return { allActive, nodesMap, aclsByNodeId };
  }

  // Primeiro contato bem-sucedido com um Storage Node em HTTPS sem impressão
  // digital registrada: registra a observada (TOFU). Dali em diante o driver
  // recusa qualquer outro certificado.
  async function pinObservedTlsFingerprint(conn, observed, actor) {
    if (!observed || (conn?.provider_type || conn?.providerType) !== 'agent_node') return false;
    if (!/^https:\/\//i.test(String(conn.endpoint_url || conn.endpointUrl || ''))) return false;
    let creds = {};
    try {
      creds = decryptVaultCredentials(conn.encrypted_credentials) || {};
    } catch {
      creds = {};
    }
    if (creds.tlsFingerprint) return false;
    const fp = normalizeFingerprintInput(observed);
    if (!fp) return false;
    await storageRepo.upsertConnection(conn.tenant_id || conn.tenantId, {
      providerType: conn.provider_type,
      label: conn.label,
      host: conn.host,
      port: conn.port,
      username: conn.username,
      rootPath: conn.root_path,
      endpointUrl: conn.endpoint_url,
      bucket: conn.bucket,
      region: conn.region,
      quotaBytes: Number(conn.quota_bytes ?? 0),
      encryptedCredentials: encryptVaultCredentials({ ...creds, tlsFingerprint: fp }),
      status: conn.status,
      createdByEmail: conn.created_by_email || actor?.email || null,
    });
    await recordStorageAudit(conn.tenant_id || conn.tenantId, actor || { email: 'sistema@nexus.local', role: 'system' }, {
      action: 'STORAGE_TLS_FINGERPRINT_PINNED',
      resourceType: 'vps_connection',
      resourceId: conn.id,
      payload: { tlsFingerprint: fp },
    }).catch(() => {});
    return true;
  }

  async function getConfiguredDriverOrThrow(tenantId) {
    const conn = await storageRepo.getConnection(tenantId);
    if (!conn) {
      const err = new Error('Conexão VPS não configurada para esta empresa.');
      err.code = 'VPS_NOT_CONFIGURED';
      err.statusCode = 412;
      throw err;
    }
    return { conn, driver: getCachedStorageDriver(conn) };
  }

  // Registra uma versão e apaga do disco as cópias que o banco descartou ao
  // manter só as 10 mais recentes. Antes, as linhas saíam do banco mas os
  // arquivos em /.nexus_versions ficavam para sempre na VPS.
  async function recordVersion(driver, tenantId, nodeId, versionPayload) {
    const before = await storageRepo.listVersions(tenantId, nodeId).catch(() => []);
    const created = await storageRepo.createVersion(tenantId, nodeId, versionPayload);
    if (before.length >= 10) {
      const after = await storageRepo.listVersions(tenantId, nodeId).catch(() => []);
      const keptKeys = new Set(after.map((v) => v.storage_key || v.storageKey).filter(Boolean));
      for (const old of before) {
        const key = old.storage_key || old.storageKey;
        if (key && !keptKeys.has(key) && String(key).startsWith('/.nexus_versions/')) {
          try {
            await driver.remove(key, { recursive: false });
          } catch {
            /* limpeza física é melhor esforço */
          }
        }
      }
    }
    return created;
  }

  // ---------------------------------------------------------------------------
  // Lixeira: cada exclusão é uma "leva" com o mesmo trash_key. A raiz da leva
  // foi movida para /.nexus_trash/<id>_<nome>; os itens de dentro continuam
  // dentro dessa pasta física.
  // ---------------------------------------------------------------------------
  async function findTrashBatchRoot(tenantId, node) {
    const key = node.trash_key || node.trashKey || null;
    if (!key) return node;
    let root = node;
    const seen = new Set([node.id]);
    while (root.parent_id && !seen.has(root.parent_id)) {
      seen.add(root.parent_id);
      const parent = await storageRepo.getNodeById(tenantId, root.parent_id, { includeTrashed: true });
      if (!parent || !parent.is_trashed || (parent.trash_key || parent.trashKey) !== key) break;
      root = parent;
    }
    return root;
  }

  async function resolveTrashPhysicalPath(tenantId, node) {
    const key = node.trash_key || node.trashKey || null;
    if (!key) return `/.nexus_trash/${node.id}_${node.name}`;
    const root = await findTrashBatchRoot(tenantId, node);
    if (root.id === node.id) return key;
    // Item de dentro de uma pasta excluída: mesmo caminho relativo dentro dela
    return `${key}${String(node.virtual_path).slice(String(root.virtual_path).length)}`;
  }

  async function restoreTrashedNode(tenantId, node, { targetParentId, targetVirtualPath } = {}) {
    const physicalFrom = await resolveTrashPhysicalPath(tenantId, node);
    const restored = await storageRepo.restoreNode(tenantId, node.id, { targetParentId, targetVirtualPath });
    try {
      const { driver } = await getConfiguredDriverOrThrow(tenantId);
      await driver.rename(physicalFrom, restored.virtual_path);
    } catch {
      /* o driver pode já ter mantido o caminho original */
    }
    return restored;
  }

  // Exclusão definitiva: remove a cópia na lixeira, as versões em
  // /.nexus_versions e as linhas do banco. O caminho original só é apagado se
  // nada ativo ocupa aquele lugar hoje (antes, um arquivo novo com o mesmo nome
  // era destruído junto).
  async function purgeTrashedNodeCompletely(tenantId, node, driver) {
    const isFolder = (node.node_type || node.nodeType) === 'folder';
    const subtree = [node];
    if (isFolder) {
      // Descendentes reais (pai -> filho), como o purgeNode do banco. Por
      // prefixo de caminho viriam itens de outra exclusão com o mesmo nome.
      const trashed = await storageRepo.listTrash(tenantId).catch(() => []);
      const childrenOf = new Map();
      for (const t of trashed) {
        if (!t.parent_id) continue;
        if (!childrenOf.has(t.parent_id)) childrenOf.set(t.parent_id, []);
        childrenOf.get(t.parent_id).push(t);
      }
      const queue = [node.id];
      const seen = new Set([node.id]);
      while (queue.length > 0) {
        const current = queue.shift();
        for (const child of childrenOf.get(current) || []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          subtree.push(child);
          queue.push(child.id);
        }
      }
    }

    const versionKeys = [];
    for (const n of subtree) {
      const versions = await storageRepo.listVersions(tenantId, n.id).catch(() => []);
      for (const v of versions) {
        const key = v.storage_key || v.storageKey;
        if (key) versionKeys.push(key);
      }
    }

    if (driver) {
      const physical = await resolveTrashPhysicalPath(tenantId, node);
      try {
        await driver.remove(physical, { recursive: true });
      } catch {
        /* melhor esforço */
      }
      // Itens de dentro excluídos antes da pasta têm a própria pasta física
      for (const d of subtree.slice(1)) {
        const dKey = d.trash_key || d.trashKey;
        if (!dKey || dKey === node.trash_key) continue;
        const dRoot = await findTrashBatchRoot(tenantId, d);
        if (dRoot.id === d.id) {
          try {
            await driver.remove(dKey, { recursive: true });
          } catch {
            /* melhor esforço */
          }
        }
      }
      const occupant = await storageRepo.getNodeByPath(tenantId, node.virtual_path).catch(() => null);
      if (!occupant) {
        try {
          await driver.remove(node.storage_key || node.virtual_path, { recursive: true });
        } catch {
          /* melhor esforço */
        }
      }
    }

    const purgeResult = await storageRepo.purgeNode(tenantId, node.id);
    if (purgeResult?.freedBytes > 0) {
      await storageRepo.releaseQuota(tenantId, purgeResult.freedBytes);
    }

    if (driver) {
      for (const key of versionKeys) {
        if (!String(key).startsWith('/.nexus_versions/')) continue;
        try {
          await driver.remove(key, { recursive: false });
        } catch {
          /* melhor esforço */
        }
      }
      for (const n of subtree) {
        try {
          await driver.remove(`/.nexus_versions/${n.id}`, { recursive: true });
        } catch {
          /* melhor esforço */
        }
      }
    }
    return purgeResult;
  }

  // Só as raízes de cada leva entram na varredura (os itens de dentro saem
  // junto com a raiz).
  async function listTrashBatchRoots(tenantId) {
    const trashed = await storageRepo.listTrash(tenantId);
    const byId = new Map(trashed.map((n) => [n.id, n]));
    return trashed.filter((n) => {
      const parent = n.parent_id ? byId.get(n.parent_id) : null;
      return !parent || (parent.trash_key || null) !== (n.trash_key || null);
    });
  }

  async function sweepExpiredTrash(tenantId, retentionDays = 30) {
    const days = Number(retentionDays);
    const cutoffMs = Number.isFinite(days) && days > 0 ? Date.now() - days * 86_400_000 : Infinity;
    let driver = null;
    try {
      ({ driver } = await getConfiguredDriverOrThrow(tenantId));
    } catch {
      driver = null;
    }
    const roots = await listTrashBatchRoots(tenantId);
    const purgedNodes = [];
    let freedBytes = 0;
    for (const root of roots) {
      const trashedAtMs = new Date(root.trashed_at || root.trashedAt || 0).getTime();
      if (Number.isFinite(cutoffMs) && !(trashedAtMs <= cutoffMs)) continue;
      const stillThere = await storageRepo.getNodeById(tenantId, root.id, { includeTrashed: true });
      if (!stillThere || !stillThere.is_trashed) continue;
      const res = await purgeTrashedNodeCompletely(tenantId, stillThere, driver);
      if (res) {
        freedBytes += Number(res.freedBytes || 0);
        purgedNodes.push(res.deletedNode);
      }
    }
    return { purgedCount: purgedNodes.length, purgedNodes, freedBytes };
  }

  // Mantém a sessão do Nexus Sheets igual ao arquivo gravado por outro caminho
  // (Excel no PC, restauração de versão). Incrementa a revisão, o que faz salas
  // abertas com dados antigos receberem conflito em vez de sobrescrever.
  async function syncSheetSessionFromBinary(tenantId, node, buffer, actorEmail) {
    const lowerName = String(node?.name || '').toLowerCase();
    if (!/\.(xlsx|csv|nexusheet)$/.test(lowerName)) return;
    try {
      const tabs = parseBinaryToWorkbookTabs(buffer, node.name);
      await storageRepo.upsertSheetSession(tenantId, node.id, {
        workbookJson: { sheets: tabs, tabs },
        lastSavedByEmail: actorEmail,
        force: true,
      });
    } catch {
      /* planilha que não abre no codec continua válida como arquivo */
    }
  }

  function assertNodeNotLockedByAnother(node, user) {
    const lockedBy = node?.locked_by_email || node?.lockedByEmail || null;
    if (!lockedBy) return;
    if (String(lockedBy).toLowerCase() === String(user?.email || '').toLowerCase()) return;
    const err = new Error(`Arquivo bloqueado para edição por ${lockedBy}.`);
    err.code = 'NODE_LOCKED';
    err.statusCode = 423;
    throw err;
  }

  app.get('/health', async () => {
    const db = await checkDbHealth();
    return {
      service: 'service-storage',
      api: 'API 6 (REST) — Nexus Cloud Vault, Conector Híbrido VPS & Sheets Live',
      status: 'healthy',
      database: db,
      timestamp: new Date().toISOString(),
    };
  });

  // ---------------------------------------------------------------------------
  // 1. CONEXÃO VPS & TELEMETRIA
  // ---------------------------------------------------------------------------
  app.get('/api/v1/storage/connection', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:connect');
    const conn = await storageRepo.getConnection(user.tenantId);
    if (!conn) {
      return {
        configured: false,
        connection: null,
        rootPath: '/',
      };
    }
    return {
      configured: true,
      connection: serializePublicConnection(conn),
      ...serializePublicConnection(conn),
    };
  });

  app.put('/api/v1/storage/connection', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:connect');
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const existing = await storageRepo.getConnection(user.tenantId);

    const providerTypeRaw = body.providerType || body.provider_type || existing?.provider_type || 'sftp';
    const providerType = String(providerTypeRaw).toLowerCase().trim();
    if (!VALID_PROVIDERS.has(providerType)) {
      const err = new Error(`Provider '${providerType}' não suportado. Use sftp, agent_node, s3 ou webdav.`);
      err.code = 'INVALID_PROVIDER_TYPE';
      err.statusCode = 400;
      throw err;
    }

    if (body.quotaBytes !== undefined && body.quotaBytes !== null) {
      const q = Number(body.quotaBytes);
      if (!Number.isFinite(q) || q < 0) {
        const err = new Error('quotaBytes deve ser um número não-negativo.');
        err.code = 'INVALID_QUOTA';
        err.statusCode = 400;
        throw err;
      }
    }

    if (body.port !== undefined && body.port !== null && body.port !== '') {
      const p = Number(body.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535 || typeof body.port === 'boolean') {
        const err = new Error('Porta TCP inválida (deve estar entre 1 e 65535).');
        err.code = 'INVALID_PORT';
        err.statusCode = 400;
        throw err;
      }
    }

    let rootPath = existing?.root_path || '/';
    if (body.rootPath !== undefined && body.rootPath !== null) {
      const rawRoot = String(body.rootPath);
      if (rawRoot.includes('\0') || rawRoot.includes('\\') || /%2e%2e|%2f|%5c|%00/i.test(rawRoot) || rawRoot.includes('..')) {
        const err = new Error('rootPath inválido ou contém tentativa de Path Traversal.');
        err.code = 'PATH_TRAVERSAL_BLOCKED';
        err.statusCode = 400;
        throw err;
      }
      rootPath = normalizeVirtualVaultPath(rawRoot);
    }

    // Validate SFTP specific fields when configuring sftp
    if (providerType === 'sftp') {
      const usernameVal = body.username !== undefined ? body.username : existing?.username;
      if (body.username !== undefined && !String(body.username || '').trim()) {
        const err = new Error('Usuário SFTP obrigatório.');
        err.statusCode = 400;
        throw err;
      }
      const pkCandidate = body.privateKey ?? body.credentials?.privateKey;
      if (pkCandidate !== undefined && pkCandidate !== null && String(pkCandidate).trim() !== '') {
        const pkStr = String(pkCandidate).trim();
        if (!pkStr.includes('BEGIN') || !pkStr.includes('PRIVATE KEY')) {
          const err = new Error('Formato de chave privada SSH inválido (esperado PEM/OpenSSH).');
          err.code = 'INVALID_PRIVATE_KEY';
          err.statusCode = 400;
          throw err;
        }
      }
      if (!existing && !usernameVal) {
        const err = new Error('Usuário SFTP obrigatório.');
        err.statusCode = 400;
        throw err;
      }
    }

    let currentCreds = {};
    if (existing?.encrypted_credentials) {
      try {
        currentCreds = decryptVaultCredentials(existing.encrypted_credentials) || {};
      } catch {
        currentCreds = {};
      }
    }

    const incomingCreds = body.credentials && typeof body.credentials === 'object' ? body.credentials : {};
    const isUnmaskedSecret = (val) =>
      val !== undefined &&
      val !== null &&
      String(val).trim() !== '' &&
      !String(val).includes('••••') &&
      !String(val).includes('***');
    const mergedCreds = {
      ...currentCreds,
    };
    for (const [k, v] of Object.entries(incomingCreds)) {
      if (isUnmaskedSecret(v)) {
        mergedCreds[k] = v;
      }
    }
    for (const secretKey of [
      'password',
      'privateKey',
      'passphrase',
      'hmacToken',
      'token',
      'accessKey',
      'secretKey',
      'bearerToken',
      'authMethod',
    ]) {
      if (isUnmaskedSecret(body[secretKey])) {
        mergedCreds[secretKey] = body[secretKey];
      }
    }

    const rawFingerprint = body.tlsFingerprint ?? body.credentials?.tlsFingerprint;
    if (rawFingerprint !== undefined && rawFingerprint !== null) {
      if (String(rawFingerprint).trim() === '') {
        delete mergedCreds.tlsFingerprint; // volta a registrar no próximo teste
      } else {
        const fp = normalizeFingerprintInput(rawFingerprint);
        if (!fp) {
          const err = new Error('Impressão digital TLS inválida (esperado SHA-256 com 64 dígitos hexadecimais).');
          err.code = 'INVALID_TLS_FINGERPRINT';
          err.statusCode = 400;
          throw err;
        }
        mergedCreds.tlsFingerprint = fp;
      }
    }

    const encryptedCredentials = encryptVaultCredentials(mergedCreds);

    const saved = await storageRepo.upsertConnection(user.tenantId, {
      providerType,
      label: body.label !== undefined ? sanitizeText(body.label, 120) : existing?.label || 'VPS Principal',
      host: body.host !== undefined ? sanitizeText(body.host, 255) : existing?.host || null,
      port: body.port !== undefined && body.port !== null ? Number(body.port) : existing?.port ?? 22,
      username: body.username !== undefined ? sanitizeText(body.username, 120) : existing?.username || null,
      rootPath,
      endpointUrl:
        body.endpointUrl !== undefined ? sanitizeText(body.endpointUrl, 500) : existing?.endpoint_url || null,
      bucket: body.bucket !== undefined ? sanitizeText(body.bucket, 120) : existing?.bucket || null,
      region: body.region !== undefined ? sanitizeText(body.region, 64) : existing?.region || 'us-east-1',
      encryptedCredentials,
      quotaBytes:
        body.quotaBytes !== undefined && body.quotaBytes !== null
          ? Number(body.quotaBytes)
          : Number(existing?.quota_bytes ?? 53_687_091_200),
      status: existing?.status && existing.status !== 'pending' ? existing.status : 'connected',
      createdByEmail: user.email,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_CONNECTION_UPDATED',
      resourceType: 'vps_connection',
      resourceId: saved.id,
      payload: {
        providerType: saved.provider_type,
        label: saved.label,
        rootPath: saved.root_path,
        quotaBytes: Number(saved.quota_bytes),
      },
    });

    const pub = serializePublicConnection(saved);
    return {
      ok: true,
      configured: true,
      connection: pub,
      ...pub,
    };
  });

  app.post('/api/v1/storage/connection/test', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:connect');

    const conn = await storageRepo.getConnection(user.tenantId);
    if (!conn) {
      const err = new Error('Conexão VPS não configurada para esta empresa.');
      err.code = 'VPS_NOT_CONFIGURED';
      err.statusCode = 412;
      throw err;
    }

    const driver = getCachedStorageDriver(conn);
    const result = await driver.testConnection();
    if (result.ok && result.tlsFingerprint) {
      await pinObservedTlsFingerprint(conn, result.tlsFingerprint, user);
    }

    const updated = await storageRepo.updateConnectionStatus(user.tenantId, {
      status: result.ok ? 'connected' : 'error',
      lastCheckAt: new Date().toISOString(),
      latencyMs: result.latencyMs ?? null,
      freeBytes: result.freeBytes ?? undefined,
      totalBytes: result.totalBytes ?? undefined,
      lastError: result.ok ? null : result.error || 'Falha no diagnóstico da conexão.',
    });

    await recordStorageAudit(user.tenantId, user, {
      action: result.ok ? 'STORAGE_CONNECTION_TEST_OK' : 'STORAGE_CONNECTION_TEST_FAILED',
      resourceType: 'vps_connection',
      resourceId: conn.id,
      payload: {
        providerType: conn.provider_type,
        ok: result.ok,
        latencyMs: result.latencyMs,
      },
    });

    return {
      ok: result.ok,
      status: result.ok ? 'connected' : 'error',
      driver: conn.provider_type,
      providerType: conn.provider_type,
      latencyMs: result.latencyMs ?? 0,
      freeBytes: result.freeBytes ?? null,
      totalBytes: result.totalBytes ?? null,
      transportDetails: result.transportDetails || { keepAlive: true },
      error: result.error || null,
      connection: serializePublicConnection(updated),
    };
  });

  app.post('/api/v1/storage/connection/install-script', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:connect');
    const body = request.body && typeof request.body === 'object' ? request.body : {};

    let rootPath = '/srv/nexus-vault';
    if (body.rootPath) {
      const raw = String(body.rootPath);
      if (raw.includes('..') || raw.includes('\\') || raw.includes('\0')) {
        const err = new Error('rootPath inválido.');
        err.statusCode = 400;
        throw err;
      }
      rootPath = normalizeVirtualVaultPath(raw);
    }

    const quotaBytes = Number(body.quotaBytes ?? 53_687_091_200);
    const safeQuota = Number.isFinite(quotaBytes) && quotaBytes > 0 ? Math.trunc(quotaBytes) : 53_687_091_200;
    const port = body.port !== undefined && body.port !== null && body.port !== '' ? Number(body.port) : 9443;
    const rotateToken = body.rotateToken === true;

    const existing = await storageRepo.getConnection(user.tenantId);
    let existingCreds = {};
    if (existing?.encrypted_credentials) {
      try {
        existingCreds = decryptVaultCredentials(existing.encrypted_credentials) || {};
      } catch {
        existingCreds = {};
      }
    }

    const freshToken = `nsn_${crypto.randomBytes(24).toString('hex')}`;
    const hasReusableToken =
      !rotateToken &&
      typeof existingCreds.hmacToken === 'string' &&
      /^[a-zA-Z0-9._-]{12,256}$/.test(existingCreds.hmacToken.trim());
    const activeHmacToken = hasReusableToken ? existingCreds.hmacToken.trim() : freshToken;
    const tokenPrefix = `${activeHmacToken.slice(0, 10)}...`;

    const installCommand = buildAgentInstallScript({
      rootPath,
      quotaBytes: safeQuota,
      hmacToken: activeHmacToken,
      port,
    });

    if (!existing || rotateToken || !existingCreds.hmacToken) {
      await storageRepo.upsertConnection(user.tenantId, {
        providerType: existing && !rotateToken ? existing.provider_type : 'agent_node',
        label: existing?.label || 'Nexus Storage Node 1-Click',
        host: existing?.host || null,
        port: existing?.port ?? port,
        username: existing?.username || null,
        rootPath: existing?.root_path || rootPath,
        endpointUrl: existing?.endpoint_url || null,
        bucket: existing?.bucket || null,
        region: existing?.region || 'us-east-1',
        quotaBytes: existing?.quota_bytes !== undefined ? Number(existing.quota_bytes) : safeQuota,
        encryptedCredentials: encryptVaultCredentials({
          ...existingCreds,
          hmacToken: activeHmacToken,
        }),
        status: existing?.status || 'pending', // falta informar o endereço do servidor
        createdByEmail: user.email,
      });
    }

    return {
      ok: true,
      tokenPrefix,
      rotated: !hasReusableToken && Boolean(existingCreds.hmacToken),
      rootPath,
      quotaBytes: safeQuota,
      port,
      script: installCommand,
      command: installCommand,
      installCommand,
    };
  });

  app.post('/api/v1/storage/initialize', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:connect');
    const { driver } = await getConfiguredDriverOrThrow(user.tenantId);

    const result = await provisionCorporateVault(user.tenantId, user, driver);

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_VAULT_INITIALIZED',
      resourceType: 'vps_connection',
      resourceId: result.connection?.id || user.tenantId,
      payload: {
        provisionedCount: result.provisioned.length,
        provisioned: result.provisioned,
      },
    });

    return reply.code(200).send({
      ok: true,
      provisioned: result.provisioned,
      roots: result.roots,
      connection: serializePublicConnection(result.connection),
    });
  });

  app.get('/api/v1/storage/health', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');
    const conn = await storageRepo.getConnection(user.tenantId);
    if (!conn) {
      return {
        ok: false,
        configured: false,
        status: 'unconfigured',
        latencyMs: 0,
      };
    }

    const driver = getCachedStorageDriver(conn);
    const forceRefresh = String(request.query?.fresh || '') === '1';
    const probe = await driver.testConnection({ forceRefresh });
    if (probe.ok && probe.tlsFingerprint) {
      await pinObservedTlsFingerprint(conn, probe.tlsFingerprint, user);
    }
    const updated = await storageRepo.updateConnectionStatus(user.tenantId, {
      status: probe.ok ? 'connected' : 'error',
      lastCheckAt: new Date().toISOString(),
      latencyMs: probe.latencyMs ?? 0,
      freeBytes: probe.freeBytes ?? undefined,
      totalBytes: probe.totalBytes ?? undefined,
      lastError: probe.ok ? null : probe.error || 'Falha no healthcheck da VPS.',
    });

    return {
      ok: probe.ok,
      configured: true,
      status: probe.ok ? 'connected' : 'error',
      providerType: conn.provider_type,
      driver: conn.provider_type,
      latencyMs: probe.latencyMs ?? 0,
      freeBytes: probe.freeBytes ?? null,
      totalBytes: probe.totalBytes ?? Number(conn.quota_bytes ?? 0),
      transportDetails: probe.transportDetails || { keepAlive: true },
      lastCheckAt: updated.last_check_at || new Date().toISOString(),
      lastHealthcheckAt: updated.last_check_at || new Date().toISOString(),
      lastError: updated.last_error || null,
      error: probe.error || null,
    };
  });

  app.get('/api/v1/storage/quota', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');
    const summary = await storageRepo.getQuotaSummary(user.tenantId);
    return summary;
  });

  // ---------------------------------------------------------------------------
  // 2. EXPLORADOR VFS (PASTAS, NÓS, UPLOAD, DOWNLOAD, PREVIEW, ZIP, VERSÕES, LOCKS)
  // ---------------------------------------------------------------------------
  app.get('/api/v1/storage/nodes', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const { parentId, q } = request.query || {};
    const { allActive, nodesMap, aclsByNodeId } = await buildTenantAccessContext(user.tenantId);

    if (parentId !== undefined && parentId !== null && parentId !== '' && parentId !== 'null') {
      const parentNode = nodesMap.get(String(parentId));
      if (!parentNode) {
        return reply.code(404).send({ error: 'NOT_FOUND', message: 'Pasta pai não encontrada.' });
      }
      const parentAccess = await resolveEffectiveNodeAccess(user.tenantId, user, parentNode, {
        nodesMap,
        aclsByNodeId,
      });
      if (!canAccessLevelPerform(parentAccess, 'view_list', { user, node: parentNode })) {
        return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para listar esta pasta.' });
      }
    }

    let candidates;
    if (q !== undefined && String(q).trim() !== '') {
      const needle = String(q).trim().toLowerCase();
      candidates = allActive.filter(
        (n) =>
          String(n.name || '').toLowerCase().includes(needle) ||
          String(n.virtual_path || '').toLowerCase().includes(needle),
      );
    } else if (parentId !== undefined && parentId !== '' && parentId !== 'null') {
      candidates = allActive.filter((n) => String(n.parent_id || '') === String(parentId));
    } else if (parentId === 'null' || parentId === '') {
      candidates = allActive.filter((n) => !n.parent_id);
    } else {
      // No parentId query param: return all accessible nodes so both root browsers and path finders work
      candidates = allActive;
    }

    // Resolvedor em lote: cada nó herda o acesso já calculado da pasta-mãe
    const resolveAccess = createAccessResolver(user.tenantId, user, { nodesMap, aclsByNodeId });
    const visibleItems = [];
    for (const node of candidates) {
      const eff = await resolveAccess(node);
      if (canAccessLevelPerform(eff, 'view_list', { user, node })) {
        visibleItems.push(serializeNode(node, eff));
      }
    }

    return {
      tenantId: user.tenantId,
      total: visibleItems.length,
      items: visibleItems,
      nodes: visibleItems,
    };
  });

  // ---------------------------------------------------------------------------
  // 2.1 SINCRONIZAÇÃO: "o que mudou desde o cursor N" (base do cliente de sync)
  // ---------------------------------------------------------------------------
  // Sem cursor: retrato completo paginado (snapshotPage) + cursor a usar depois.
  // Com cursor: itens alterados desde então, no estado atual e já filtrados pela
  // permissão de quem pergunta. Item que a pessoa deixou de ver vem como
  // { id, deleted: true }. A árvore é por id/parentId: mover uma pasta não
  // reenvia os filhos.
  const SYNC_SUBTREE_EXPANSION_LIMIT = 5000;
  const SYNC_SNAPSHOT_PAGE_SIZE = 2000;

  function principalTagFor(user) {
    const basis = `${String(user.role || '').toLowerCase()}|${String(user.department || '').toLowerCase()}|${String(user.email || '').toLowerCase()}`;
    return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 16);
  }

  function serializeSyncItem(user, node, access) {
    const s = serializeNode(node, access);
    return {
      id: s.id,
      parentId: s.parentId,
      name: s.name,
      type: s.type,
      mimeType: s.mimeType,
      sizeBytes: s.sizeBytes,
      sha256: s.sha256Hash,
      version: s.currentVersion,
      etag: s.etag,
      ctag: s.ctag,
      virtualPath: s.virtualPath,
      lockedByEmail: s.lockedByEmail,
      effectiveAccess: access,
      // Depende também do papel e de quem criou o item, não só do nível de acesso
      canDelete: canAccessLevelPerform(access, 'delete', { user, node }),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      deleted: false,
    };
  }

  app.get('/api/v1/storage/changes', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');
    const rawCursor = request.query?.cursor;
    const principal = principalTagFor(user);

    if (rawCursor === 'latest') {
      const latest = await storageRepo.getLatestChangeSeq(user.tenantId);
      return { cursor: String(latest), hasMore: false, items: [], principal };
    }

    const { allActive, nodesMap, aclsByNodeId } = await buildTenantAccessContext(user.tenantId);
    const resolveAccess = createAccessResolver(user.tenantId, user, { nodesMap, aclsByNodeId });

    // Retrato completo (primeira sincronização ou depois de um 410)
    if (rawCursor === undefined || rawCursor === null || rawCursor === '') {
      // O cursor é lido ANTES de listar: o que mudar durante a paginação
      // aparece depois no delta, nada se perde.
      const latest =
        request.query?.snapshotCursor !== undefined
          ? Number(request.query.snapshotCursor)
          : await storageRepo.getLatestChangeSeq(user.tenantId);
      const page = Math.max(0, Math.trunc(Number(request.query?.snapshotPage) || 0));
      const ordered = [...allActive].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const slice = ordered.slice(page * SYNC_SNAPSHOT_PAGE_SIZE, (page + 1) * SYNC_SNAPSHOT_PAGE_SIZE);
      const items = [];
      for (const node of slice) {
        const access = await resolveAccess(node);
        if (canAccessLevelPerform(access, 'view_list', { user, node })) items.push(serializeSyncItem(user, node, access));
      }
      const hasMore = (page + 1) * SYNC_SNAPSHOT_PAGE_SIZE < ordered.length;
      return {
        snapshot: true,
        cursor: String(latest),
        hasMore,
        nextSnapshotPage: hasMore ? page + 1 : null,
        items,
        principal,
      };
    }

    const cursor = Number(rawCursor);
    if (!Number.isFinite(cursor) || cursor < 0) {
      return reply.code(400).send({ error: 'INVALID_CURSOR', message: 'Cursor de sincronização inválido.' });
    }
    const prunedThrough = await storageRepo.getChangesPrunedThrough(user.tenantId);
    if (cursor < prunedThrough) {
      return reply.code(410).send({
        error: 'CURSOR_EXPIRED',
        message: 'O cursor é antigo demais; faça a sincronização completa de novo.',
        resync: true,
      });
    }
    // Só acontece se o banco voltou a um backup: as mudanças entre ele e o cursor
    // se perderam aqui, e o cliente pode ter a única cópia de algum arquivo
    if (cursor > (await storageRepo.getLatestChangeSeq(user.tenantId))) {
      return reply.code(410).send({
        error: 'CURSOR_EXPIRED',
        message: 'O cofre voltou a um ponto anterior ao deste cursor; faça a sincronização completa de novo.',
        resync: true,
        rolledBack: true,
      });
    }

    const limit = Math.max(1, Math.min(2000, Math.trunc(Number(request.query?.limit) || 500)));
    const entries = await storageRepo.listChangesSince(user.tenantId, cursor, { limit: limit + 1 });
    const hasMore = entries.length > limit;
    const page = entries.slice(0, limit);
    const nextCursor = page.length > 0 ? page[page.length - 1].seq : cursor;

    // Mesmo nó alterado várias vezes no lote: vale o estado atual (uma vez)
    const touched = new Map();
    for (const e of page) {
      const prev = touched.get(e.node_id);
      touched.set(e.node_id, { kind: e.kind, subtree: Boolean(prev?.subtree || e.subtree) });
    }

    const childrenOf = new Map();
    const needsChildren = [...touched.values()].some((t) => t.subtree);
    if (needsChildren) {
      for (const n of allActive) {
        if (!n.parent_id) continue;
        if (!childrenOf.has(n.parent_id)) childrenOf.set(n.parent_id, []);
        childrenOf.get(n.parent_id).push(n);
      }
    }

    const items = [];
    const emitted = new Set();
    const pushNode = async (node) => {
      if (emitted.has(node.id)) return;
      emitted.add(node.id);
      const access = await resolveAccess(node);
      if (canAccessLevelPerform(access, 'view_list', { user, node })) items.push(serializeSyncItem(user, node, access));
      else items.push({ id: node.id, deleted: true, reason: 'no_access' });
    };

    for (const [nodeId, info] of touched) {
      const node = nodesMap.get(nodeId);
      if (!node) {
        if (!emitted.has(nodeId)) {
          emitted.add(nodeId);
          items.push({ id: nodeId, deleted: true, reason: info.kind === 'purged' ? 'purged' : 'trashed' });
        }
        continue;
      }
      await pushNode(node);
      // Restauração ou mudança de permissão mexe com tudo abaixo da pasta
      if (info.subtree && (node.node_type || node.nodeType) === 'folder') {
        const queue = [node.id];
        let expanded = 0;
        while (queue.length > 0) {
          const current = queue.shift();
          for (const child of childrenOf.get(current) || []) {
            expanded += 1;
            if (expanded > SYNC_SUBTREE_EXPANSION_LIMIT) break;
            await pushNode(child);
            if ((child.node_type || child.nodeType) === 'folder') queue.push(child.id);
          }
          if (expanded > SYNC_SUBTREE_EXPANSION_LIMIT) {
            items.push({ id: node.id, resyncSubtree: true });
            break;
          }
        }
      }
    }

    return { cursor: String(nextCursor), hasMore, items, principal };
  });

  app.post('/api/v1/storage/folders', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const cleanName = validateSafeSingleName(body.name, 'Nome da pasta');
    const parentId = body.parentId || null;

    let parentNode = null;
    if (parentId) {
      parentNode = await storageRepo.getNodeById(user.tenantId, parentId);
      if (!parentNode || parentNode.is_trashed) {
        return reply.code(404).send({ error: 'PARENT_NOT_FOUND', message: 'Pasta pai não encontrada.' });
      }
      if ((parentNode.node_type || parentNode.nodeType) !== 'folder') {
        return reply.code(400).send({ error: 'INVALID_PARENT_TYPE', message: 'O nó pai precisa ser uma pasta.' });
      }
    }

    const parentAccess = await resolveEffectiveNodeAccess(user.tenantId, user, parentNode);
    if (!canAccessLevelPerform(parentAccess, 'create', { user, node: parentNode })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão de escrita nesta pasta.' });
    }

    const parentPath = parentNode ? parentNode.virtual_path : '/';
    const virtualPath = normalizeVirtualVaultPath(
      parentPath === '/' ? `/${cleanName}` : `${parentPath}/${cleanName}`,
    );

    const existingAtPath = await storageRepo.getNodeByPath(user.tenantId, virtualPath);
    if (existingAtPath) {
      const isExistingFolder = (existingAtPath.node_type || existingAtPath.nodeType) === 'folder';
      if (
        isExistingFolder &&
        (Boolean(body.ensure) || parentPath === '/Setores' || parentPath === '/Espaco-Pessoal')
      ) {
        const existingAccess = await resolveEffectiveNodeAccess(user.tenantId, user, existingAtPath);
        if (Boolean(body.ensure) && !canAccessLevelPerform(existingAccess, 'write', { user, node: existingAtPath })) {
          return reply.code(403).send({
            error: 'FORBIDDEN',
            message: `Sem permissão de escrita na pasta existente "${cleanName}".`,
          });
        }
        const serializedExisting = serializeNode(existingAtPath, existingAccess || 'full_control');
        return reply.code(200).send({
          node: serializedExisting,
          folder: serializedExisting,
          existed: true,
          ...serializedExisting,
        });
      }
      return reply.code(409).send({
        error: 'PATH_ALREADY_EXISTS',
        message: `Já existe um item ativo em ${virtualPath}.`,
      });
    }

    const { conn, driver } = await getConfiguredDriverOrThrow(user.tenantId);
    resolveSafeVaultPath(conn.root_path || '/', virtualPath);
    await driver.mkdir(virtualPath);

    const departmentScope =
      body.departmentScope !== undefined
        ? sanitizeText(body.departmentScope, 120)
        : parentNode?.department_scope || (parentPath === '/Setores' ? cleanName : null);

    const created = await storageRepo.createNode(user.tenantId, {
      parentId: parentNode ? parentNode.id : null,
      name: cleanName,
      virtualPath,
      storageKey: virtualPath,
      nodeType: 'folder',
      mimeType: 'inode/directory',
      sizeBytes: 0,
      departmentScope,
      createdByEmail: user.email,
    });

    if (parentPath === '/Setores' && departmentScope) {
      await storageRepo.upsertNodeAcl(user.tenantId, created.id, {
        targetType: 'department',
        targetValue: departmentScope,
        accessLevel: 'editor',
        grantedByEmail: user.email,
      });
    } else if (parentPath === '/Espaco-Pessoal' && cleanName.includes('@')) {
      await storageRepo.upsertNodeAcl(user.tenantId, created.id, {
        targetType: 'user',
        targetValue: cleanName.toLowerCase(),
        accessLevel: 'full_control',
        grantedByEmail: user.email,
      });
    }

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_FOLDER_CREATED',
      resourceType: 'storage_node',
      resourceId: created.id,
      payload: { name: created.name, virtualPath: created.virtual_path },
    });

    const serialized = serializeNode(created, 'full_control');
    return reply.code(201).send({
      node: serialized,
      folder: serialized,
      existed: false,
      ...serialized,
    });
  });

  app.post('/api/v1/storage/upload', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const ct = String(request.headers['content-type'] || '').toLowerCase();
    let parentId = request.query?.parentId || null;
    let fileName = request.query?.fileName || null;
    let conflictPolicy = request.query?.conflictPolicy || 'version';
    let mimeType = request.query?.mimeType || 'application/octet-stream';
    let fileBuffer = null;

    if (ct.includes('multipart/form-data')) {
      const rawBuf = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(String(request.body || ''), 'binary');
      const { fields, filePart } = parseMultipartFormBuffer(rawBuf, request.headers['content-type']);
      if (fields.parentId !== undefined && fields.parentId !== '' && fields.parentId !== 'null') {
        parentId = fields.parentId;
      }
      if (fields.fileName) fileName = fields.fileName;
      if (fields.conflictPolicy) conflictPolicy = fields.conflictPolicy;
      if (!filePart) {
        return reply.code(400).send({ error: 'MISSING_FILE', message: 'Nenhum arquivo enviado no formulário.' });
      }
      if (!fileName) fileName = filePart.filename;
      mimeType = filePart.mimeType || mimeType;
      fileBuffer = filePart.buffer;
    } else if (Buffer.isBuffer(request.body)) {
      fileBuffer = request.body;
    } else if (request.body && typeof request.body === 'object' && request.body.contentBase64) {
      parentId = request.body.parentId ?? parentId;
      fileName = request.body.fileName ?? fileName;
      conflictPolicy = request.body.conflictPolicy ?? conflictPolicy;
      mimeType = request.body.mimeType ?? mimeType;
      fileBuffer = Buffer.from(String(request.body.contentBase64), 'base64');
    } else if (typeof request.body === 'string') {
      fileBuffer = Buffer.from(request.body, 'utf8');
    } else {
      return reply.code(400).send({ error: 'INVALID_UPLOAD_BODY', message: 'Payload de upload inválido.' });
    }

    const cleanFileName = validateSafeSingleName(fileName, 'Nome do arquivo');
    const resolvedMime = inferMimeType(cleanFileName, mimeType);
    assertAllowedFileType(cleanFileName, resolvedMime, fileBuffer);

    let parentNode = null;
    if (parentId && parentId !== 'null' && parentId !== 'undefined') {
      parentNode = await storageRepo.getNodeById(user.tenantId, parentId);
      if (!parentNode || parentNode.is_trashed) {
        return reply.code(404).send({ error: 'PARENT_NOT_FOUND', message: 'Pasta de destino não encontrada.' });
      }
      if ((parentNode.node_type || parentNode.nodeType) !== 'folder') {
        return reply.code(400).send({ error: 'INVALID_PARENT', message: 'O destino precisa ser uma pasta.' });
      }
    }

    const parentAccess = await resolveEffectiveNodeAccess(user.tenantId, user, parentNode);
    if (!canAccessLevelPerform(parentAccess, 'write', { user, node: parentNode })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão de upload nesta pasta.' });
    }

    const { conn, driver } = await getConfiguredDriverOrThrow(user.tenantId);

    const parentPath = parentNode ? parentNode.virtual_path : '/';
    let targetName = cleanFileName;
    let targetVirtualPath = normalizeVirtualVaultPath(
      parentPath === '/' ? `/${targetName}` : `${parentPath}/${targetName}`,
    );
    resolveSafeVaultPath(conn.root_path || '/', targetVirtualPath);

    const sha256Hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    // Consulta indexada por hash (antes carregava todos os nós da empresa)
    const duplicateMatch = await storageRepo
      .findActiveNodeBySha256(user.tenantId, sha256Hash, { excludeVirtualPath: targetVirtualPath })
      .catch(() => null);

    const existingNode = await storageRepo.getNodeByPath(user.tenantId, targetVirtualPath);
    const policy = String(conflictPolicy || 'version').toLowerCase();

    // Concorrência otimista do sync: só grava se o arquivo ainda está como o
    // cliente o viu (If-Match / expectedVersion) ou se ainda não existe (If-None-Match: *)
    const preconditionError = checkNodePreconditions(existingNode, {
      ifMatch: request.headers['if-match'] ?? request.query?.ifMatch,
      ifNoneMatch: request.headers['if-none-match'] ?? request.query?.ifNoneMatch,
      expectedVersion: request.query?.expectedVersion,
    });
    if (preconditionError) {
      return preconditionFailed(reply, existingNode, preconditionError);
    }

    if (existingNode && policy === 'reject') {
      return reply.code(409).send({
        error: 'PATH_ALREADY_EXISTS',
        message: `O arquivo '${cleanFileName}' já existe nesta pasta.`,
      });
    }

    if (existingNode && policy === 'rename') {
      const ext = path.posix.extname(cleanFileName);
      const base = ext ? cleanFileName.slice(0, -ext.length) : cleanFileName;
      let counter = 1;
      while (counter < 1000) {
        const candidateName = `${base} (${counter})${ext}`;
        const candidatePath = normalizeVirtualVaultPath(
          parentPath === '/' ? `/${candidateName}` : `${parentPath}/${candidateName}`,
        );
        const collision = await storageRepo.getNodeByPath(user.tenantId, candidatePath);
        if (!collision) {
          targetName = candidateName;
          targetVirtualPath = candidatePath;
          break;
        }
        counter += 1;
      }
    }

    // Versioning overwrite flow
    if (existingNode && policy === 'version') {
      assertNodeNotLockedByAnother(existingNode, user);
      const oldSize = Number(existingNode.size_bytes ?? 0);
      const deltaBytes = fileBuffer.length - oldSize;
      if (deltaBytes > 0) {
        await storageRepo.reserveQuota(user.tenantId, deltaBytes);
      }

      const nextVer = Number(existingNode.current_version ?? 1) + 1;
      const versionKey = `/.nexus_versions/${existingNode.id}/v${nextVer}_${existingNode.name}`;
      try {
        await driver.writeFile(existingNode.storage_key || existingNode.virtual_path, fileBuffer);
        await driver.writeFile(versionKey, fileBuffer);
      } catch (writeErr) {
        if (deltaBytes > 0) await storageRepo.releaseQuota(user.tenantId, deltaBytes);
        throw writeErr;
      }

      if (deltaBytes < 0) {
        await storageRepo.releaseQuota(user.tenantId, Math.abs(deltaBytes));
      }

      await recordVersion(driver, user.tenantId, existingNode.id, {
        storageKey: versionKey,
        sizeBytes: fileBuffer.length,
        sha256Hash,
        uploadedByEmail: user.email,
      });

      const updatedNode = await storageRepo.updateNode(user.tenantId, existingNode.id, {
        sizeBytes: fileBuffer.length,
        sha256Hash,
        mimeType: resolvedMime,
        currentVersion: nextVer,
      });

      // If spreadsheet, also sync sheet_sessions
      const lowerName = existingNode.name.toLowerCase();
      if (lowerName.endsWith('.xlsx') || lowerName.endsWith('.csv') || lowerName.endsWith('.nexusheet')) {
        try {
          const tabs = parseBinaryToWorkbookTabs(fileBuffer, existingNode.name);
          await storageRepo.upsertSheetSession(user.tenantId, existingNode.id, {
            workbookJson: { sheets: tabs, tabs },
            lastSavedByEmail: user.email,
            force: true,
          });
        } catch {
          /* ignore corrupt sheet on raw binary upload */
        }
      }

      await recordStorageAudit(user.tenantId, user, {
        action: 'STORAGE_FILE_VERSIONED',
        resourceType: 'storage_node',
        resourceId: existingNode.id,
        payload: {
          name: existingNode.name,
          version: nextVer,
          sizeBytes: fileBuffer.length,
          sha256Hash,
        },
      });

      const serialized = serializeNode(updatedNode, 'editor');
      return reply.code(200).send({
        node: serialized,
        file: serialized,
        version: nextVer,
        isDuplicate: Boolean(duplicateMatch),
        duplicateOf: duplicateMatch?.id || null,
        ...serialized,
      });
    }

    // New file creation flow
    await storageRepo.reserveQuota(user.tenantId, fileBuffer.length);
    const nodeType = /\.(xlsx|csv|nexusheet)$/i.test(targetName) ? 'spreadsheet' : 'file';

    try {
      await driver.writeFile(targetVirtualPath, fileBuffer);
    } catch (writeErr) {
      await storageRepo.releaseQuota(user.tenantId, fileBuffer.length);
      throw writeErr;
    }

    let createdNode;
    try {
      createdNode = await storageRepo.createNode(user.tenantId, {
        parentId: parentNode ? parentNode.id : null,
        name: targetName,
        virtualPath: targetVirtualPath,
        storageKey: targetVirtualPath,
        nodeType,
        mimeType: resolvedMime,
        sizeBytes: fileBuffer.length,
        sha256Hash,
        currentVersion: 1,
        departmentScope: parentNode?.department_scope || null,
        createdByEmail: user.email,
      });
    } catch (dbErr) {
      await storageRepo.releaseQuota(user.tenantId, fileBuffer.length);
      throw dbErr;
    }

    const v1Key = `/.nexus_versions/${createdNode.id}/v1_${createdNode.name}`;
    try {
      await driver.writeFile(v1Key, fileBuffer);
    } catch {
      /* optional snapshot copy */
    }
    await recordVersion(driver, user.tenantId, createdNode.id, {
      storageKey: v1Key,
      sizeBytes: fileBuffer.length,
      sha256Hash,
      uploadedByEmail: user.email,
    });

    const lowerCreatedName = createdNode.name.toLowerCase();
    if (
      lowerCreatedName.endsWith('.xlsx') ||
      lowerCreatedName.endsWith('.csv') ||
      lowerCreatedName.endsWith('.nexusheet')
    ) {
      try {
        const tabs = parseBinaryToWorkbookTabs(fileBuffer, createdNode.name);
        await storageRepo.upsertSheetSession(user.tenantId, createdNode.id, {
          workbookJson: { sheets: tabs, tabs },
          lastSavedByEmail: user.email,
          force: true,
        });
      } catch {
        /* corrupt spreadsheet binary will fail on GET /sheets/:id with 422 */
      }
    }

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_FILE_UPLOADED',
      resourceType: 'storage_node',
      resourceId: createdNode.id,
      payload: {
        name: createdNode.name,
        virtualPath: createdNode.virtual_path,
        sizeBytes: fileBuffer.length,
        sha256Hash,
      },
    });

    const serialized = serializeNode(createdNode, 'full_control');
    return reply.code(201).send({
      node: serialized,
      file: serialized,
      version: 1,
      isDuplicate: Boolean(duplicateMatch),
      duplicateOf: duplicateMatch?.id || null,
      ...serialized,
    });
  });

  // ---------------------------------------------------------------------------
  // 2.2 UPLOAD RETOMÁVEL EM BLOCOS (sem o limite de 100 MB)
  // ---------------------------------------------------------------------------
  const LEGACY_BUFFERED_MAX_BYTES = 100 * 1024 * 1024;
  const SYNC_COMPLETE_MAX_BYTES = 32 * 1024 * 1024;

  async function loadOwnedUploadSession(request, reply, user) {
    const meta = await uploadSessions.get(request.params.id);
    if (!meta || meta.tenantId !== user.tenantId || meta.userKey !== downloadUserKey(user)) {
      reply.code(404).send({ error: 'UPLOAD_SESSION_NOT_FOUND', message: 'Sessão de upload não encontrada.' });
      return null;
    }
    if (meta.status === 'uploading' && meta.expiresAtMs <= Date.now()) {
      await uploadSessions.remove(meta.id);
      reply.code(410).send({ error: 'UPLOAD_SESSION_EXPIRED', message: 'A sessão de upload expirou; comece de novo.' });
      return null;
    }
    return meta;
  }

  function publicUploadSession(meta) {
    return {
      sessionId: meta.id,
      uploadPath: `/api/v1/storage/upload-sessions/${meta.id}`,
      fileName: meta.fileName,
      parentId: meta.parentId,
      sizeBytes: meta.sizeBytes,
      receivedBytes: meta.receivedBytes,
      chunkSize: UPLOAD_CHUNK_BYTES,
      maxChunkSize: UPLOAD_MAX_CHUNK_BYTES,
      status: meta.status,
      lastError: meta.lastError || null,
      result: meta.status === 'completed' ? meta.result?.body || null : null,
      expiresAt: new Date(meta.expiresAtMs).toISOString(),
    };
  }

  // Grava o conteúdo preparado na VPS: streaming quando o driver suporta;
  // senão, em buffer até 100 MB (Storage Node antigo).
  async function writeStagedContent(driver, virtualPath, sessionId, { size, sha256 }) {
    if (typeof driver.writeStream === 'function') {
      try {
        await driver.writeStream(virtualPath, () => uploadSessions.openData(sessionId), { size, sha256 });
        return;
      } catch (err) {
        if (err?.code !== 'STREAM_WRITE_UNSUPPORTED') throw err;
      }
    }
    if (size > LEGACY_BUFFERED_MAX_BYTES) {
      const err = new Error(
        'O destino não aceita arquivos acima de 100 MB. Atualize o Nexus Storage Node reinstalando-o com o script atual.',
      );
      err.code = 'STORAGE_NODE_OUTDATED';
      err.statusCode = 413;
      throw err;
    }
    await driver.writeFile(virtualPath, await uploadSessions.readAll(sessionId));
  }

  // Cópia da versão: cópia no próprio servidor quando possível (sem reenviar)
  async function writeStagedVersionCopy(driver, mainKey, versionKey, sessionId, opts) {
    if (driver.providerType !== 'sftp' && typeof driver.copy === 'function') {
      try {
        await driver.copy(mainKey, versionKey);
        return;
      } catch {
        /* cai para o reenvio a partir do preparo */
      }
    }
    await writeStagedContent(driver, versionKey, sessionId, opts);
  }

  async function commitUploadSession(sessionId) {
    const meta = await uploadSessions.get(sessionId);
    const user = meta.userSnapshot;
    const tenantId = meta.tenantId;
    if (meta.receivedBytes !== meta.sizeBytes) {
      return {
        statusCode: 409,
        body: { error: 'UPLOAD_INCOMPLETE', message: 'Ainda faltam blocos.', receivedBytes: meta.receivedBytes },
        retryable: true,
      };
    }
    const sha256Hash = await uploadSessions.hashData(sessionId);
    if (meta.sha256 && meta.sha256 !== sha256Hash) {
      return {
        statusCode: 422,
        body: { error: 'CHECKSUM_MISMATCH', message: 'O arquivo chegou diferente do original (hash não confere). Envie de novo.' },
        discard: true,
      };
    }
    assertAllowedFileType(meta.fileName, meta.mimeType, await uploadSessions.readHead(sessionId, 64 * 1024));

    // A pessoa pode ter perdido acesso durante o envio: confere de novo
    let parentNode = null;
    if (meta.parentId) {
      parentNode = await storageRepo.getNodeById(tenantId, meta.parentId);
      if (!parentNode || parentNode.is_trashed) {
        return { statusCode: 404, body: { error: 'PARENT_NOT_FOUND', message: 'A pasta de destino não existe mais.' } };
      }
    }
    const parentAccess = await resolveEffectiveNodeAccess(tenantId, user, parentNode);
    if (!canAccessLevelPerform(parentAccess, 'write', { user, node: parentNode })) {
      return { statusCode: 403, body: { error: 'FORBIDDEN', message: 'Sem permissão de upload nesta pasta.' } };
    }

    const { conn, driver } = await getConfiguredDriverOrThrow(tenantId);
    const parentPath = parentNode ? parentNode.virtual_path : '/';
    let targetName = meta.fileName;
    let targetVirtualPath = normalizeVirtualVaultPath(parentPath === '/' ? `/${targetName}` : `${parentPath}/${targetName}`);
    resolveSafeVaultPath(conn.root_path || '/', targetVirtualPath);
    const existingNode = await storageRepo.getNodeByPath(tenantId, targetVirtualPath);

    const preconditionError = checkNodePreconditions(existingNode, {
      ifMatch: meta.ifMatch,
      ifNoneMatch: meta.ifNoneMatch,
      expectedVersion: meta.expectedVersion,
    });
    if (preconditionError) {
      return {
        statusCode: 412,
        body: {
          error: 'PRECONDITION_FAILED',
          message: preconditionError,
          currentEtag: existingNode ? computeNodeEtag(existingNode) : null,
          currentCtag: existingNode ? computeNodeCtag(existingNode) : null,
          currentVersion: existingNode ? Number(existingNode.current_version ?? 1) : null,
        },
      };
    }

    const policy = meta.conflictPolicy || 'version';
    if (existingNode && policy === 'reject') {
      return { statusCode: 409, body: { error: 'PATH_ALREADY_EXISTS', message: `O arquivo '${targetName}' já existe nesta pasta.` } };
    }
    if (existingNode && policy === 'rename') {
      const ext = path.posix.extname(meta.fileName);
      const base = ext ? meta.fileName.slice(0, -ext.length) : meta.fileName;
      for (let counter = 1; counter < 1000; counter += 1) {
        const candidateName = `${base} (${counter})${ext}`;
        const candidatePath = normalizeVirtualVaultPath(parentPath === '/' ? `/${candidateName}` : `${parentPath}/${candidateName}`);
        if (!(await storageRepo.getNodeByPath(tenantId, candidatePath))) {
          targetName = candidateName;
          targetVirtualPath = candidatePath;
          break;
        }
      }
    }

    const size = meta.sizeBytes;
    const writeOpts = { size, sha256: sha256Hash };
    const smallEnoughForSheets = size <= 20 * 1024 * 1024;

    if (existingNode && policy === 'version') {
      assertNodeNotLockedByAnother(existingNode, user);
      const oldSize = Number(existingNode.size_bytes ?? 0);
      const delta = size - oldSize;
      if (delta > 0) await storageRepo.reserveQuota(tenantId, delta);
      const nextVer = Number(existingNode.current_version ?? 1) + 1;
      const mainKey = existingNode.storage_key || existingNode.virtual_path;
      const versionKey = `/.nexus_versions/${existingNode.id}/v${nextVer}_${existingNode.name}`;
      try {
        await writeStagedContent(driver, mainKey, sessionId, writeOpts);
        await writeStagedVersionCopy(driver, mainKey, versionKey, sessionId, writeOpts);
      } catch (err) {
        if (delta > 0) await storageRepo.releaseQuota(tenantId, delta);
        throw err;
      }
      if (delta < 0) await storageRepo.releaseQuota(tenantId, Math.abs(delta));
      await recordVersion(driver, tenantId, existingNode.id, {
        storageKey: versionKey,
        sizeBytes: size,
        sha256Hash,
        uploadedByEmail: user.email,
        comment: 'Upload retomável',
      });
      const updatedNode = await storageRepo.updateNode(tenantId, existingNode.id, {
        sizeBytes: size,
        sha256Hash,
        mimeType: meta.mimeType,
        currentVersion: nextVer,
        updatedByEmail: user.email,
      });
      if (smallEnoughForSheets) {
        await syncSheetSessionFromBinary(tenantId, existingNode, await uploadSessions.readAll(sessionId), user.email);
      }
      await recordStorageAudit(tenantId, user, {
        action: 'STORAGE_FILE_VERSIONED',
        resourceType: 'storage_node',
        resourceId: existingNode.id,
        payload: { name: existingNode.name, version: nextVer, sizeBytes: size, sha256Hash, resumable: true },
      }).catch(() => {});
      const serialized = serializeNode(updatedNode, parentAccess);
      return { statusCode: 200, body: { node: serialized, file: serialized, version: nextVer, ...serialized } };
    }

    await storageRepo.reserveQuota(tenantId, size);
    try {
      await writeStagedContent(driver, targetVirtualPath, sessionId, writeOpts);
    } catch (err) {
      await storageRepo.releaseQuota(tenantId, size);
      throw err;
    }
    let createdNode;
    try {
      createdNode = await storageRepo.createNode(tenantId, {
        parentId: parentNode ? parentNode.id : null,
        name: targetName,
        virtualPath: targetVirtualPath,
        storageKey: targetVirtualPath,
        nodeType: /\.(xlsx|csv|nexusheet)$/i.test(targetName) ? 'spreadsheet' : 'file',
        mimeType: meta.mimeType,
        sizeBytes: size,
        sha256Hash,
        currentVersion: 1,
        departmentScope: parentNode?.department_scope || null,
        createdByEmail: user.email,
      });
    } catch (dbErr) {
      await storageRepo.releaseQuota(tenantId, size);
      throw dbErr;
    }
    const v1Key = `/.nexus_versions/${createdNode.id}/v1_${createdNode.name}`;
    try {
      await writeStagedVersionCopy(driver, targetVirtualPath, v1Key, sessionId, writeOpts);
    } catch {
      /* cópia da versão é opcional */
    }
    await recordVersion(driver, tenantId, createdNode.id, {
      storageKey: v1Key,
      sizeBytes: size,
      sha256Hash,
      uploadedByEmail: user.email,
      comment: 'Upload retomável',
    });
    if (smallEnoughForSheets) {
      await syncSheetSessionFromBinary(tenantId, createdNode, await uploadSessions.readAll(sessionId), user.email);
    }
    await recordStorageAudit(tenantId, user, {
      action: 'STORAGE_FILE_UPLOADED',
      resourceType: 'storage_node',
      resourceId: createdNode.id,
      payload: { name: createdNode.name, virtualPath: createdNode.virtual_path, sizeBytes: size, sha256Hash, resumable: true },
    }).catch(() => {});
    const serialized = serializeNode(createdNode, 'full_control');
    return { statusCode: 201, body: { node: serialized, file: serialized, version: 1, ...serialized } };
  }

  // Executa o commit sob o lock da sessão e registra o resultado (ou o erro)
  async function runUploadCommit(sessionId) {
    return uploadSessions.withSessionLock(sessionId, async () => {
      const current = await uploadSessions.get(sessionId);
      if (!current) return { statusCode: 404, body: { error: 'UPLOAD_SESSION_NOT_FOUND', message: 'Sessão não encontrada.' } };
      if (current.status === 'completed') return current.result;
      let outcome;
      try {
        outcome = await commitUploadSession(sessionId);
      } catch (err) {
        outcome = {
          statusCode: err?.statusCode || 500,
          body: { error: err?.code || 'UPLOAD_COMMIT_FAILED', message: err?.message || 'Falha ao gravar na VPS.' },
          retryable: true,
        };
      }
      if (outcome.statusCode < 300) {
        await uploadSessions.markCompleted(sessionId, { statusCode: outcome.statusCode, body: outcome.body });
        notifyCommittedUpload(current.tenantId);
      } else if (outcome.discard) {
        await uploadSessions.remove(sessionId);
      } else {
        await uploadSessions.save({
          ...current,
          status: 'uploading',
          lastError: { statusCode: outcome.statusCode, ...outcome.body },
          updatedAtMs: Date.now(),
        });
      }
      return outcome;
    });
  }

  // Commit em segundo plano também avisa os clientes de sync
  function notifyCommittedUpload(tenantId) {
    scheduleChangeNotice(tenantId);
  }

  app.post('/api/v1/storage/upload-sessions', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');
    const body = request.body && typeof request.body === 'object' ? request.body : {};

    const cleanFileName = validateSafeSingleName(body.fileName, 'Nome do arquivo');
    const size = Number(body.sizeBytes);
    if (!Number.isSafeInteger(size) || size < 0) {
      return reply.code(400).send({ error: 'INVALID_SIZE', message: 'sizeBytes precisa ser um inteiro não negativo.' });
    }
    if (size > UPLOAD_MAX_BYTES) {
      return reply.code(413).send({
        error: 'FILE_TOO_LARGE',
        message: `O limite por arquivo é ${Math.round(UPLOAD_MAX_BYTES / 1024 / 1024 / 1024)} GB.`,
      });
    }
    const declaredSha = body.sha256 ? String(body.sha256).toLowerCase() : null;
    if (declaredSha && !/^[0-9a-f]{64}$/.test(declaredSha)) {
      return reply.code(400).send({ error: 'INVALID_SHA256', message: 'sha256 precisa ter 64 dígitos hexadecimais.' });
    }
    const resolvedMime = inferMimeType(cleanFileName, body.mimeType);
    assertAllowedFileType(cleanFileName, resolvedMime);
    const policy = ['version', 'rename', 'reject'].includes(String(body.conflictPolicy || '').toLowerCase())
      ? String(body.conflictPolicy).toLowerCase()
      : 'version';

    let parentNode = null;
    if (body.parentId) {
      parentNode = await storageRepo.getNodeById(user.tenantId, body.parentId);
      if (!parentNode || parentNode.is_trashed) {
        return reply.code(404).send({ error: 'PARENT_NOT_FOUND', message: 'Pasta de destino não encontrada.' });
      }
      if ((parentNode.node_type || parentNode.nodeType) !== 'folder') {
        return reply.code(400).send({ error: 'INVALID_PARENT', message: 'O destino precisa ser uma pasta.' });
      }
    }
    const parentAccess = await resolveEffectiveNodeAccess(user.tenantId, user, parentNode);
    if (!canAccessLevelPerform(parentAccess, 'write', { user, node: parentNode })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão de upload nesta pasta.' });
    }
    const { conn } = await getConfiguredDriverOrThrow(user.tenantId);

    // Falha cedo (antes de enviar GB) se o arquivo já mudou ou não cabe na cota
    const parentPath = parentNode ? parentNode.virtual_path : '/';
    const targetVirtualPath = normalizeVirtualVaultPath(parentPath === '/' ? `/${cleanFileName}` : `${parentPath}/${cleanFileName}`);
    const existingNode = await storageRepo.getNodeByPath(user.tenantId, targetVirtualPath);
    const ifMatch = request.headers['if-match'] ?? body.ifMatch ?? null;
    const ifNoneMatch = request.headers['if-none-match'] ?? body.ifNoneMatch ?? null;
    const expectedVersion = body.expectedVersion ?? null;
    const preconditionError = checkNodePreconditions(existingNode, { ifMatch, ifNoneMatch, expectedVersion });
    if (preconditionError) return preconditionFailed(reply, existingNode, preconditionError);
    if (existingNode && policy === 'reject') {
      return reply.code(409).send({ error: 'PATH_ALREADY_EXISTS', message: `O arquivo '${cleanFileName}' já existe nesta pasta.` });
    }
    const needed = existingNode && policy === 'version' ? size - Number(existingNode.size_bytes ?? 0) : size;
    if (needed > 0 && Number(conn.used_bytes ?? 0) + needed > Number(conn.quota_bytes ?? 0)) {
      return reply.code(413).send({ error: 'QUOTA_EXCEEDED', message: 'Cota de armazenamento da empresa excedida.' });
    }

    const userKey = downloadUserKey(user);
    if ((await uploadSessions.countActive(userKey)) >= UPLOAD_MAX_ACTIVE_PER_USER) {
      return reply.code(429).send({ error: 'TOO_MANY_UPLOADS', message: 'Muitos envios em andamento; conclua ou cancele alguns.' });
    }

    const meta = await uploadSessions.create({
      tenantId: user.tenantId,
      userKey,
      userSnapshot: { ...user },
      parentId: parentNode ? parentNode.id : null,
      fileName: cleanFileName,
      sizeBytes: size,
      sha256: declaredSha,
      mimeType: resolvedMime,
      conflictPolicy: policy,
      ifMatch,
      ifNoneMatch,
      expectedVersion,
    });
    return reply.code(201).send(publicUploadSession(meta));
  });

  app.put('/api/v1/storage/upload-sessions/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');
    const meta = await loadOwnedUploadSession(request, reply, user);
    if (!meta) return reply;
    const range = parseContentRange(request.headers['content-range']);
    if (!range) {
      return reply.code(400).send({ error: 'INVALID_CONTENT_RANGE', message: 'Envie o cabeçalho Content-Range: bytes início-fim/total.' });
    }
    const chunk = Buffer.isBuffer(request.body) ? request.body : null;
    if (!chunk) {
      return reply.code(400).send({ error: 'INVALID_CHUNK', message: 'Envie o bloco como application/octet-stream.' });
    }
    if (chunk.length > UPLOAD_MAX_CHUNK_BYTES) {
      return reply.code(413).send({ error: 'CHUNK_TOO_LARGE', message: `Blocos de no máximo ${UPLOAD_MAX_CHUNK_BYTES} bytes.` });
    }
    try {
      const updated = await uploadSessions.writeChunk(meta.id, range, chunk);
      return {
        sessionId: updated.id,
        receivedBytes: updated.receivedBytes,
        sizeBytes: updated.sizeBytes,
        complete: updated.receivedBytes === updated.sizeBytes,
      };
    } catch (err) {
      if (err?.statusCode === 416) {
        reply.header('range', `bytes=0-${Math.max(0, err.receivedBytes - 1)}`);
        return reply.code(416).send({ error: err.code, message: err.message, receivedBytes: err.receivedBytes });
      }
      throw err;
    }
  });

  app.get('/api/v1/storage/upload-sessions/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');
    const meta = await loadOwnedUploadSession(request, reply, user);
    if (!meta) return reply;
    return publicUploadSession(meta);
  });

  app.delete('/api/v1/storage/upload-sessions/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');
    const meta = await loadOwnedUploadSession(request, reply, user);
    if (!meta) return reply;
    await uploadSessions.remove(meta.id);
    return { ok: true, sessionId: meta.id };
  });

  app.post('/api/v1/storage/upload-sessions/:id/complete', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');
    const meta = await loadOwnedUploadSession(request, reply, user);
    if (!meta) return reply;
    if (meta.status === 'completed') return reply.code(meta.result.statusCode).send(meta.result.body);
    if (meta.status === 'committing') return reply.code(202).send(publicUploadSession(meta));

    // Arquivos grandes gravam em segundo plano: a resposta não espera minutos
    // de envio para a VPS (o cliente acompanha pelo GET da sessão).
    if (meta.sizeBytes > SYNC_COMPLETE_MAX_BYTES) {
      if (meta.receivedBytes !== meta.sizeBytes) {
        return reply.code(409).send({ error: 'UPLOAD_INCOMPLETE', message: 'Ainda faltam blocos.', receivedBytes: meta.receivedBytes });
      }
      const committing = await uploadSessions.save({ ...meta, status: 'committing', lastError: null, updatedAtMs: Date.now() });
      runUploadCommit(meta.id).catch(() => {});
      return reply.code(202).send(publicUploadSession(committing));
    }

    const outcome = await runUploadCommit(meta.id);
    return reply.code(outcome.statusCode).send(outcome.body);
  });

  app.get('/api/v1/storage/nodes/:id/download', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
    }
    if ((node.node_type || node.nodeType) === 'folder') {
      return reply.code(400).send({ error: 'CANNOT_DOWNLOAD_FOLDER', message: 'Use /download-zip para pastas.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'download', { user, node })) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Seu nível de permissão (viewer_online/none) não permite download local deste arquivo.',
      });
    }

    const { driver } = await getConfiguredDriverOrThrow(user.tenantId);
    const readRes = await driver.readFile(node.storage_key || node.virtual_path);

    reply.code(200);
    reply.header('content-type', node.mime_type || 'application/octet-stream');
    reply.header(
      'content-disposition',
      `attachment; filename="${encodeURIComponent(node.name)}"; filename*=UTF-8''${encodeURIComponent(node.name)}`,
    );
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(readRes.buffer);
  });

  app.get('/api/v1/storage/nodes/:id/preview', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id, { includeTrashed: true });
    if (!node) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
    }
    if (node.is_trashed) {
      return reply.code(410).send({ error: 'NODE_TRASHED', message: 'Arquivo está na lixeira.' });
    }
    if ((node.node_type || node.nodeType) === 'folder') {
      return reply.code(400).send({ error: 'CANNOT_PREVIEW_FOLDER', message: 'Pastas não possuem preview inline.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'preview', { user, node })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar este arquivo.' });
    }

    const { driver } = await getConfiguredDriverOrThrow(user.tenantId);
    const rangeHeader = request.headers.range || request.headers.Range || undefined;
    const readRes = await driver.readFile(node.storage_key || node.virtual_path, { rangeHeader });

    let contentType = node.mime_type || inferMimeType(node.name);
    const lowerMime = String(contentType).toLowerCase();
    const lowerName = String(node.name || '').toLowerCase();
    const isPotentiallyActive =
      lowerMime.includes('text/html') ||
      lowerMime.includes('image/svg') ||
      lowerName.endsWith('.html') ||
      lowerName.endsWith('.htm') ||
      lowerName.endsWith('.svg');

    if (isPotentiallyActive) {
      contentType = 'text/plain; charset=utf-8';
      reply.header('content-security-policy', "sandbox; default-src 'none'; script-src 'none'");
    }

    if (rangeHeader && readRes.status === 200) {
      const parsed = parseHttpByteRange(rangeHeader, readRes.buffer.length);
      if (!parsed.valid) {
        return reply.code(416).send({ error: 'RANGE_NOT_SATISFIABLE', message: 'Intervalo de bytes inválido.' });
      }
      const slice = readRes.buffer.subarray(parsed.start, parsed.end + 1);
      reply.code(206);
      reply.header('content-range', `bytes ${parsed.start}-${parsed.end}/${readRes.buffer.length}`);
      reply.header('accept-ranges', 'bytes');
      reply.header('content-type', contentType);
      reply.header('content-disposition', `inline; filename="${encodeURIComponent(node.name)}"`);
      reply.header('cache-control', 'no-store, no-cache, must-revalidate');
      reply.header('x-content-type-options', 'nosniff');
      return reply.send(slice);
    }

    reply.code(readRes.status || 200);
    if (readRes.contentRange) {
      reply.header('content-range', readRes.contentRange);
    }
    reply.header('accept-ranges', 'bytes');
    reply.header('content-type', contentType);
    reply.header('content-disposition', `inline; filename="${encodeURIComponent(node.name)}"`);
    reply.header('cache-control', 'no-store, no-cache, must-revalidate');
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(readRes.buffer);
  });

  app.post('/api/v1/storage/nodes/download-zip', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    // Rota legada (resposta pelo gateway com buffer). As telas usam o fluxo
    // nativo abaixo (POST /downloads + GET /dl/:token).
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const nodeIds = Array.isArray(body.nodeIds) ? body.nodeIds : [];
    if (nodeIds.length === 0) {
      return reply.code(400).send({ error: 'EMPTY_NODE_LIST', message: 'Informe nodeIds para compactação ZIP.' });
    }

    const ctx = await buildTenantAccessContext(user.tenantId);
    const manifest = await buildDownloadManifest({
      tenantId: user.tenantId,
      user,
      nodeIds,
      ctx,
      layout: 'prefix',
      forceZip: true,
      archiveName: 'nexus-vault-bundle',
    });
    const { driver } = await getConfiguredDriverOrThrow(user.tenantId);
    const { stream, totalBytes } = createZipStream(toZipEntries(manifest, driver), {
      tzOffsetMinutes: parseTzOffsetMinutes(body.tzOffsetMinutes),
    });

    reply.code(200);
    reply.header('content-type', 'application/zip');
    reply.header('content-length', String(totalBytes));
    reply.header('content-disposition', buildContentDisposition(manifest.archiveName));
    reply.header('cache-control', 'no-store');
    return reply.send(stream);
  });

  // ---------------------------------------------------------------------------
  // 4.4 DOWNLOAD NATIVO (ARQUIVO OU PASTA EM ZIP STREAMING, COM PROGRESSO)
  // ---------------------------------------------------------------------------
  app.post('/api/v1/storage/downloads', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const nodeIds = Array.isArray(body.nodeIds) ? body.nodeIds : body.nodeId ? [body.nodeId] : [];
    const forceZip = body.forceZip === true;
    const tzOffsetMinutes = parseTzOffsetMinutes(body.tzOffsetMinutes);

    const ctx = await buildTenantAccessContext(user.tenantId);
    const manifest = await pinManifestVersion(
      await buildDownloadManifest({
        tenantId: user.tenantId,
        user,
        nodeIds,
        ctx,
        archiveName: body.archiveName,
        forceZip,
      }),
      body.version,
      (nodeId, version) => storageRepo.getVersion(user.tenantId, nodeId, version),
    );
    await getConfiguredDriverOrThrow(user.tenantId);

    const userKey = downloadUserKey(user);
    const busyMessage = downloadLimiter.check(user.tenantId, userKey);
    if (busyMessage) {
      return reply.code(429).send({ error: 'DOWNLOAD_BUSY', message: busyMessage });
    }

    const summary = summarizeManifest(manifest);
    const ticket = downloadTickets.create({
      tenantId: user.tenantId,
      userKey,
      userSnapshot: { ...user },
      request: {
        nodeIds: manifest.rootNodeIds,
        archiveName: manifest.mode === 'zip' ? manifest.archiveName : undefined,
        tzOffsetMinutes,
        forceZip,
        version: manifest.version,
      },
      summary,
    });

    return reply.code(201).send({
      ticketId: ticket.id,
      downloadPath: `/api/v1/storage/dl/${ticket.token}`,
      expiresAt: ticket.expiresAt,
      ...summary,
    });
  });

  app.get('/api/v1/storage/downloads/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');
    const rec = downloadTickets.get(request.params.id);
    if (!rec || rec.tenantId !== user.tenantId || rec.userKey !== downloadUserKey(user)) {
      return reply.code(404).send({ error: 'DOWNLOAD_NOT_FOUND', message: 'Download não encontrado.' });
    }
    return {
      ...rec.summary,
      contentBytes: rec.summary?.totalBytes ?? null,
      id: rec.id,
      status: rec.status,
      bytesSent: rec.bytesSent,
      totalBytes: rec.totalBytes,
      error: rec.error,
      createdAt: new Date(rec.createdAtMs).toISOString(),
      startedAt: rec.startedAtMs ? new Date(rec.startedAtMs).toISOString() : null,
      finishedAt: rec.finishedAtMs ? new Date(rec.finishedAtMs).toISOString() : null,
    };
  });

  // Público: o próprio ticket (uso único, 2 min) é a credencial, porque uma
  // navegação do navegador não envia o Bearer. Erros respondem 204: o
  // navegador continua na página e a interface mostra o motivo pelo status.
  app.get('/api/v1/storage/dl/:token', async (request, reply) => {
    const silentFail = (reason) => {
      reply.code(204);
      reply.header('cache-control', 'no-store');
      reply.header('x-nexus-download-error', String(reason || 'FAILED'));
      return reply.send();
    };

    const consumed = downloadTickets.consume(request.params.token);
    if (consumed.error) return silentFail(consumed.error);
    const rec = consumed.record;
    const user = rec.userSnapshot;

    let manifest;
    let driver;
    try {
      const ctx = await buildTenantAccessContext(rec.tenantId);
      manifest = await pinManifestVersion(
        await buildDownloadManifest({
          tenantId: rec.tenantId,
          user,
          nodeIds: rec.request.nodeIds,
          ctx,
          archiveName: rec.request.archiveName,
          forceZip: rec.request.forceZip,
        }),
        rec.request.version,
        (nodeId, version) => storageRepo.getVersion(rec.tenantId, nodeId, version),
      );
      ({ driver } = await getConfiguredDriverOrThrow(rec.tenantId));
    } catch (err) {
      downloadTickets.finish(rec, 'failed', err?.message || 'Não foi possível preparar o download.');
      return silentFail(err?.code || 'FAILED');
    }

    const slot = downloadLimiter.acquire(rec.tenantId, rec.userKey);
    if (!slot.ok) {
      downloadTickets.finish(rec, 'failed', slot.message);
      return silentFail('DOWNLOAD_BUSY');
    }

    const onProgress = (n) => {
      rec.bytesSent = n;
    };
    let body;
    let contentLength;
    let contentType;
    let fileName;
    try {
      if (manifest.mode === 'file') {
        const node = manifest.fileNode;
        const source = await openManifestFile(driver, manifest);
        contentLength = manifest.totalBytes;
        body = Readable.from(countAndVerifyBytes(source, contentLength, onProgress), { objectMode: false });
        const mime = node.mime_type || inferMimeType(node.name);
        contentType = isPotentiallyActiveContent(node.name, mime) ? 'application/octet-stream' : mime;
        fileName = manifest.archiveName;
      } else {
        const zip = createZipStream(toZipEntries(manifest, driver), {
          tzOffsetMinutes: rec.request.tzOffsetMinutes,
          onProgress,
        });
        body = zip.stream;
        contentLength = zip.totalBytes;
        contentType = 'application/zip';
        fileName = manifest.archiveName;
      }
    } catch (err) {
      slot.release();
      downloadTickets.finish(rec, 'failed', err?.message || 'Falha ao ler arquivos da VPS.');
      return silentFail(err?.code || 'READ_FAILED');
    }

    rec.status = 'streaming';
    rec.totalBytes = contentLength;
    rec.summary = { ...rec.summary, ...summarizeManifest(manifest) };

    let finished = false;
    let streamError = null;
    body.once('error', (err) => {
      streamError = err?.message || 'Falha de leitura na VPS.';
    });
    reply.raw.once('finish', () => {
      finished = true;
      slot.release();
      downloadTickets.finish(rec, 'completed');
    });
    reply.raw.once('close', () => {
      slot.release();
      if (!finished) {
        downloadTickets.finish(
          rec,
          'failed',
          streamError || 'O download foi interrompido antes de terminar (conexão encerrada).',
        );
      }
    });

    recordStorageAudit(rec.tenantId, user, {
      action: manifest.mode === 'zip' ? 'STORAGE_FOLDER_ZIP_DOWNLOADED' : 'STORAGE_FILE_DOWNLOADED',
      resourceType: 'storage_node',
      resourceId: manifest.rootNodeIds[0],
      payload: {
        downloadId: rec.id,
        fileName,
        nodeIds: manifest.rootNodeIds.slice(0, 50),
        fileCount: manifest.fileCount,
        folderCount: manifest.folderCount,
        totalBytes: manifest.totalBytes,
        omittedCount: manifest.omitted.length,
        ...(manifest.version ? { version: manifest.version } : {}),
      },
    }).catch(() => {});

    reply.code(200);
    reply.header('content-type', contentType);
    reply.header('content-length', String(contentLength));
    reply.header('content-disposition', buildContentDisposition(fileName));
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(body);
  });

  // ---------------------------------------------------------------------------
  // 4.5 DESCOMPACTAÇÃO SEGURA NA VPS (ZIP, RAR, TAR, TAR.GZ / TGZ)
  // ---------------------------------------------------------------------------
  app.post('/api/v1/storage/nodes/:id/extract', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const archiveNode = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!archiveNode || archiveNode.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo compactado não encontrado.' });
    }
    if ((archiveNode.node_type || archiveNode.nodeType) === 'folder') {
      return reply.code(400).send({ error: 'NOT_AN_ARCHIVE', message: 'Selecione um arquivo compactado (.zip, .rar, .tar, .tar.gz) para descompactar.' });
    }
    if (!isSupportedArchiveName(archiveNode.name)) {
      return reply.code(415).send({
        error: 'UNSUPPORTED_ARCHIVE_FORMAT',
        message: 'Formato não suportado para descompactação. Formatos aceitos: .zip, .rar, .tar, .tar.gz e .tgz.',
      });
    }

    const archiveAccess = await resolveEffectiveNodeAccess(user.tenantId, user, archiveNode);
    if (!canAccessLevelPerform(archiveAccess, 'download', { user, node: archiveNode })) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Sem permissão para ler/descompactar este arquivo.',
      });
    }

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const mode = String(body.mode || 'subfolder').toLowerCase() === 'here' ? 'here' : 'subfolder';
    const conflictPolicy = ['rename', 'version', 'skip'].includes(String(body.conflictPolicy || '').toLowerCase())
      ? String(body.conflictPolicy).toLowerCase()
      : 'rename';
    const password = body.password ? String(body.password) : undefined;

    const baseParentId = body.targetParentId !== undefined ? body.targetParentId || null : archiveNode.parent_id || null;
    let baseParentNode = null;
    if (baseParentId) {
      baseParentNode = await storageRepo.getNodeById(user.tenantId, baseParentId);
      if (!baseParentNode || baseParentNode.is_trashed || (baseParentNode.node_type || baseParentNode.nodeType) !== 'folder') {
        return reply.code(404).send({ error: 'PARENT_NOT_FOUND', message: 'Pasta de destino não encontrada.' });
      }
    }

    const destAccess = await resolveEffectiveNodeAccess(user.tenantId, user, baseParentNode);
    if (!canAccessLevelPerform(destAccess, 'write', { user, node: baseParentNode })) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Sem permissão de escrita na pasta de destino para descompactar arquivos.',
      });
    }

    const { conn, driver } = await getConfiguredDriverOrThrow(user.tenantId);
    const readRes = await driver.readFile(archiveNode.storage_key || archiveNode.virtual_path);
    const extracted = await extractArchiveBuffer(readRes.buffer, archiveNode.name, { password });

    if (extracted.files.length === 0 && extracted.directories.length === 0) {
      return reply.code(400).send({
        error: 'EMPTY_ARCHIVE',
        message:
          extracted.blockedExecutables.length > 0
            ? `Nenhum arquivo seguro encontrado (${extracted.blockedExecutables.length} executável(is) bloqueado(s) por segurança).`
            : 'O arquivo compactado está vazio.',
      });
    }

    const ensureFolderAt = async (parentNodeObj, folderName) => {
      const cleanName = validateSafeSingleName(folderName, 'Nome da pasta');
      const pPath = parentNodeObj ? parentNodeObj.virtual_path : '/';
      const vPath = normalizeVirtualVaultPath(pPath === '/' ? `/${cleanName}` : `${pPath}/${cleanName}`);
      resolveSafeVaultPath(conn.root_path || '/', vPath);

      const existing = await storageRepo.getNodeByPath(user.tenantId, vPath);
      if (existing && (existing.node_type || existing.nodeType) === 'folder') {
        return { node: existing, created: false };
      }

      let finalName = cleanName;
      let finalPath = vPath;
      if (existing) {
        let idx = 1;
        while (idx < 1000) {
          const cand = `${cleanName} (${idx})`;
          const candPath = normalizeVirtualVaultPath(pPath === '/' ? `/${cand}` : `${pPath}/${cand}`);
          const hit = await storageRepo.getNodeByPath(user.tenantId, candPath);
          if (!hit) {
            finalName = cand;
            finalPath = candPath;
            break;
          }
          idx += 1;
        }
      }

      await driver.mkdir(finalPath);
      const created = await storageRepo.createNode(user.tenantId, {
        parentId: parentNodeObj ? parentNodeObj.id : null,
        name: finalName,
        virtualPath: finalPath,
        storageKey: finalPath,
        nodeType: 'folder',
        mimeType: 'inode/directory',
        sizeBytes: 0,
        departmentScope: parentNodeObj?.department_scope || null,
        createdByEmail: user.email,
      });
      return { node: created, created: true };
    };

    let extractionRootNode = baseParentNode;
    let extractedFoldersCount = 0;
    const createdNodes = [];

    if (mode === 'subfolder') {
      const desiredRootName = body.folderName
        ? validateSafeSingleName(body.folderName, 'Nome da pasta de destino')
        : stripArchiveExtension(archiveNode.name);
      const { node: rootFolder, created } = await ensureFolderAt(baseParentNode, desiredRootName);
      extractionRootNode = rootFolder;
      if (created) {
        extractedFoldersCount += 1;
        createdNodes.push(serializeNode(rootFolder, destAccess));
      }
    }

    // Cria hierarquia de subpastas em ordem de profundidade
    const dirMap = new Map();
    dirMap.set('', extractionRootNode);

    for (const relDir of extracted.directories) {
      const segments = relDir.split('/').filter(Boolean);
      let cursorPath = '';
      let cursorNode = extractionRootNode;
      for (const seg of segments) {
        const nextPath = cursorPath ? `${cursorPath}/${seg}` : seg;
        if (dirMap.has(nextPath)) {
          cursorNode = dirMap.get(nextPath);
        } else {
          const { node: subFolder, created } = await ensureFolderAt(cursorNode, seg);
          dirMap.set(nextPath, subFolder);
          cursorNode = subFolder;
          if (created) {
            extractedFoldersCount += 1;
            createdNodes.push(serializeNode(subFolder, destAccess));
          }
        }
        cursorPath = nextPath;
      }
    }

    // Grava os arquivos extraídos na VPS respeitando cota e política de conflito
    let extractedFilesCount = 0;
    const skippedFiles = [...extracted.skipped];

    for (const entry of extracted.files) {
      const parentForFile = dirMap.get(entry.dirPath || '') || extractionRootNode;
      const pPath = parentForFile ? parentForFile.virtual_path : '/';
      const cleanFileName = validateSafeSingleName(entry.fileName, 'Nome do arquivo extraído');
      const resolvedMime = inferMimeType(cleanFileName, 'application/octet-stream');
      // Executável renomeado dentro do pacote: pula e informa, sem abortar o resto
      if (isWindowsExecutableBuffer(entry.buffer)) {
        extracted.blockedExecutables.push(entry.relativePath);
        continue;
      }
      assertAllowedFileType(cleanFileName, resolvedMime);

      let targetName = cleanFileName;
      let targetPath = normalizeVirtualVaultPath(pPath === '/' ? `/${targetName}` : `${pPath}/${targetName}`);
      resolveSafeVaultPath(conn.root_path || '/', targetPath);

      const existing = await storageRepo.getNodeByPath(user.tenantId, targetPath);
      if (existing && conflictPolicy === 'skip') {
        skippedFiles.push(entry.relativePath);
        continue;
      }

      if (existing && conflictPolicy === 'rename') {
        const ext = path.posix.extname(cleanFileName);
        const base = ext ? cleanFileName.slice(0, -ext.length) : cleanFileName;
        let counter = 1;
        while (counter < 1000) {
          const candName = `${base} (${counter})${ext}`;
          const candPath = normalizeVirtualVaultPath(pPath === '/' ? `/${candName}` : `${pPath}/${candName}`);
          const hit = await storageRepo.getNodeByPath(user.tenantId, candPath);
          if (!hit) {
            targetName = candName;
            targetPath = candPath;
            break;
          }
          counter += 1;
        }
      }

      const sha256Hash = crypto.createHash('sha256').update(entry.buffer).digest('hex');

      if (existing && conflictPolicy === 'version' && (existing.node_type || existing.nodeType) !== 'folder') {
        assertNodeNotLockedByAnother(existing, user);
        const oldSize = Number(existing.size_bytes ?? 0);
        const deltaBytes = entry.buffer.length - oldSize;
        if (deltaBytes > 0) await storageRepo.reserveQuota(user.tenantId, deltaBytes);
        const nextVer = Number(existing.current_version ?? 1) + 1;
        const verKey = `/.nexus_versions/${existing.id}/v${nextVer}_${existing.name}`;
        try {
          await driver.writeFile(existing.storage_key || existing.virtual_path, entry.buffer);
          await driver.writeFile(verKey, entry.buffer);
        } catch (err) {
          if (deltaBytes > 0) await storageRepo.releaseQuota(user.tenantId, deltaBytes);
          throw err;
        }
        if (deltaBytes < 0) await storageRepo.releaseQuota(user.tenantId, Math.abs(deltaBytes));
        await recordVersion(driver, user.tenantId, existing.id, {
          storageKey: verKey,
          sizeBytes: entry.buffer.length,
          sha256Hash,
          uploadedByEmail: user.email,
        });
        const updated = await storageRepo.updateNode(user.tenantId, existing.id, {
          sizeBytes: entry.buffer.length,
          sha256Hash,
          mimeType: resolvedMime,
          currentVersion: nextVer,
        });
        createdNodes.push(serializeNode(updated, destAccess));
        extractedFilesCount += 1;
        continue;
      }

      await storageRepo.reserveQuota(user.tenantId, entry.buffer.length);
      const nodeType = /\.(xlsx|csv|nexusheet)$/i.test(targetName) ? 'spreadsheet' : 'file';
      try {
        await driver.writeFile(targetPath, entry.buffer);
      } catch (err) {
        await storageRepo.releaseQuota(user.tenantId, entry.buffer.length);
        throw err;
      }

      let createdFile;
      try {
        createdFile = await storageRepo.createNode(user.tenantId, {
          parentId: parentForFile ? parentForFile.id : null,
          name: targetName,
          virtualPath: targetPath,
          storageKey: targetPath,
          nodeType,
          mimeType: resolvedMime,
          sizeBytes: entry.buffer.length,
          sha256Hash,
          currentVersion: 1,
          departmentScope: parentForFile?.department_scope || null,
          createdByEmail: user.email,
        });
      } catch (dbErr) {
        await storageRepo.releaseQuota(user.tenantId, entry.buffer.length);
        throw dbErr;
      }

      const v1Key = `/.nexus_versions/${createdFile.id}/v1_${createdFile.name}`;
      try {
        await driver.writeFile(v1Key, entry.buffer);
      } catch {
        /* snapshot opcional */
      }
      await recordVersion(driver, user.tenantId, createdFile.id, {
        storageKey: v1Key,
        sizeBytes: entry.buffer.length,
        sha256Hash,
        uploadedByEmail: user.email,
      });

      if (nodeType === 'spreadsheet') {
        try {
          const tabs = parseBinaryToWorkbookTabs(entry.buffer, createdFile.name);
          await storageRepo.upsertSheetSession(user.tenantId, createdFile.id, {
            workbookJson: { sheets: tabs, tabs },
            lastSavedByEmail: user.email,
            force: true,
          });
        } catch {
          /* planilha corrompida ignorada na extração */
        }
      }

      createdNodes.push(serializeNode(createdFile, destAccess));
      extractedFilesCount += 1;
    }

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_ARCHIVE_EXTRACTED',
      resourceType: 'storage_node',
      resourceId: archiveNode.id,
      payload: {
        archiveName: archiveNode.name,
        mode,
        targetFolderId: extractionRootNode?.id || null,
        targetFolderPath: extractionRootNode?.virtual_path || '/',
        extractedFolders: extractedFoldersCount,
        extractedFiles: extractedFilesCount,
        blockedExecutablesCount: extracted.blockedExecutables.length,
      },
    });

    await emitStorageRealtimeEvent(user.tenantId, 'storage.node.synced', {
      action: 'extract',
      nodeId: archiveNode.id,
      targetFolderId: extractionRootNode?.id || null,
    });

    return reply.code(200).send({
      ok: true,
      format: extracted.format || null,
      archiveName: archiveNode.name,
      targetFolderId: extractionRootNode?.id || null,
      targetFolderName: extractionRootNode?.name || 'Raiz do Cofre',
      targetFolderPath: extractionRootNode?.virtual_path || '/',
      destinationFolder: extractionRootNode
        ? {
            id: extractionRootNode.id,
            name: extractionRootNode.name,
            virtualPath: extractionRootNode.virtual_path || '/',
          }
        : null,
      extractedFolders: extractedFoldersCount,
      foldersCreated: extractedFoldersCount,
      extractedFiles: extractedFilesCount,
      filesExtracted: extractedFilesCount,
      skipped: skippedFiles,
      blockedExecutables: extracted.blockedExecutables,
      nodes: createdNodes,
    });
  });

  app.patch('/api/v1/storage/nodes/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Nó não encontrado.' });
    }

    const patchPrecondition = checkNodePreconditions(node, { ifMatch: request.headers['if-match'] });
    if (patchPrecondition) return preconditionFailed(reply, node, patchPrecondition);

    assertNodeNotLockedByAnother(node, user);

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'rename', { user, node })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para alterar este item.' });
    }

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const newName = body.name !== undefined ? validateSafeSingleName(body.name, 'Novo nome') : node.name;
    const newParentId = body.parentId !== undefined ? body.parentId : node.parent_id;

    let targetParent = null;
    if (newParentId) {
      if (String(newParentId) === String(node.id)) {
        return reply.code(400).send({ error: 'CYCLE_DETECTED', message: 'Não é possível mover uma pasta para si mesma.' });
      }
      targetParent = await storageRepo.getNodeById(user.tenantId, newParentId);
      if (!targetParent || targetParent.is_trashed) {
        return reply.code(404).send({ error: 'PARENT_NOT_FOUND', message: 'Pasta de destino não encontrada.' });
      }
      if ((targetParent.node_type || targetParent.nodeType) !== 'folder') {
        return reply.code(400).send({ error: 'INVALID_PARENT', message: 'O destino precisa ser uma pasta.' });
      }
      if ((node.node_type || node.nodeType) === 'folder') {
        const descendants = await storageRepo.listDescendants(user.tenantId, node.virtual_path);
        if (descendants.some((d) => String(d.id) === String(newParentId))) {
          return reply.code(400).send({
            error: 'CYCLE_DETECTED',
            message: 'Não é possível mover uma pasta para dentro de sua própria subpasta.',
          });
        }
      }
    }

    // Mover = tirar da pasta de origem + criar na de destino. Exige permissão
    // de exclusão na origem (mesma regra do "Excluir") e de escrita no destino;
    // sem isso um editor poderia tirar arquivos de uma pasta restrita.
    const isMove = String(targetParent?.id ?? '') !== String(node.parent_id ?? node.parentId ?? '');
    if (isMove) {
      if (!canAccessLevelPerform(access, 'delete', { user, node })) {
        return reply.code(403).send({
          error: 'FORBIDDEN',
          message: 'Sem permissão para tirar este item da pasta atual (editores só movem itens que eles mesmos criaram).',
        });
      }
      const destAccess = await resolveEffectiveNodeAccess(user.tenantId, user, targetParent);
      if (!canAccessLevelPerform(destAccess, 'create', { user, node: targetParent })) {
        return reply.code(403).send({
          error: 'FORBIDDEN',
          message: 'Sem permissão de escrita na pasta de destino.',
        });
      }
    }

    const parentPath = targetParent ? targetParent.virtual_path : '/';
    const newVirtualPath = normalizeVirtualVaultPath(
      parentPath === '/' ? `/${newName}` : `${parentPath}/${newName}`,
    );

    if (newVirtualPath !== node.virtual_path) {
      const conflict = await storageRepo.getNodeByPath(user.tenantId, newVirtualPath);
      if (conflict && String(conflict.id) !== String(node.id)) {
        return reply.code(409).send({
          error: 'PATH_ALREADY_EXISTS',
          message: `Já existe um item em ${newVirtualPath}.`,
        });
      }

      const { conn, driver } = await getConfiguredDriverOrThrow(user.tenantId);
      resolveSafeVaultPath(conn.root_path || '/', newVirtualPath);
      await driver.rename(node.storage_key || node.virtual_path, newVirtualPath);
    }

    const updated = await storageRepo.moveNodeSubtree(user.tenantId, node.id, {
      newParentId: targetParent ? targetParent.id : null,
      newName,
      oldPrefix: node.virtual_path,
      newPrefix: newVirtualPath,
      updatedByEmail: user.email,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_NODE_MOVED_OR_RENAMED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: {
        oldPath: node.virtual_path,
        newPath: newVirtualPath,
        newName,
      },
    });

    const serialized = serializeNode(updated, access);
    return {
      node: serialized,
      ...serialized,
    };
  });

  // Copiar pasta: recria a árvore no banco e copia arquivo por arquivo na VPS.
  // Antes só a pasta vazia entrava no banco enquanto o disco recebia tudo
  // (pasta-fantasma fora da cota). Itens sem permissão de leitura ficam de fora.
  const FOLDER_COPY_MAX_ITEMS = Number(process.env.NEXUS_FOLDER_COPY_MAX_ITEMS || 1000);
  const FOLDER_COPY_MAX_BYTES = Number(process.env.NEXUS_FOLDER_COPY_MAX_BYTES || 1024 * 1024 * 1024);

  async function copyFolderRecursively({ user, reply, srcNode, targetParent, copyName, newVirtualPath, dstAccess }) {
    const tenantId = user.tenantId;
    const srcPath = String(srcNode.virtual_path);
    if (targetParent && (String(targetParent.id) === String(srcNode.id) || String(targetParent.virtual_path).startsWith(`${srcPath}/`))) {
      return reply.code(400).send({
        error: 'CYCLE_DETECTED',
        message: 'Não é possível copiar uma pasta para dentro dela mesma.',
      });
    }

    const { allActive, nodesMap, aclsByNodeId } = await buildTenantAccessContext(tenantId);
    const resolveAccess = createAccessResolver(tenantId, user, { nodesMap, aclsByNodeId });
    const childrenOf = new Map();
    for (const n of allActive) {
      if (!n.parent_id) continue;
      if (!childrenOf.has(n.parent_id)) childrenOf.set(n.parent_id, []);
      childrenOf.get(n.parent_id).push(n);
    }

    // Plano: lista em ordem de criação (pai antes dos filhos)
    const plan = [];
    let totalBytes = 0;
    let skipped = 0;
    const queue = [{ node: srcNode, relPath: '' }];
    while (queue.length > 0) {
      const { node: current, relPath } = queue.shift();
      for (const child of childrenOf.get(current.id) || []) {
        const access = await resolveAccess(child);
        const childRel = relPath ? `${relPath}/${child.name}` : child.name;
        if ((child.node_type || child.nodeType) === 'folder') {
          if (!canAccessLevelPerform(access, 'view_list', { user, node: child })) {
            skipped += 1;
            continue;
          }
          plan.push({ kind: 'folder', src: child, relPath: childRel, parentRel: relPath });
          queue.push({ node: child, relPath: childRel });
        } else if (canAccessLevelPerform(access, 'download', { user, node: child })) {
          plan.push({ kind: 'file', src: child, relPath: childRel, parentRel: relPath });
          totalBytes += Number(child.size_bytes ?? 0);
        } else {
          skipped += 1;
        }
        if (plan.length > FOLDER_COPY_MAX_ITEMS || totalBytes > FOLDER_COPY_MAX_BYTES) {
          return reply.code(413).send({
            error: 'FOLDER_COPY_TOO_LARGE',
            message: `Pastas com mais de ${FOLDER_COPY_MAX_ITEMS} itens ou ${Math.round(FOLDER_COPY_MAX_BYTES / 1024 / 1024)} MB não podem ser copiadas de uma vez. Copie as subpastas separadamente ou mova a pasta.`,
          });
        }
      }
    }

    await storageRepo.reserveQuota(tenantId, totalBytes);
    const { conn, driver } = await getConfiguredDriverOrThrow(tenantId);
    let copiedBytes = 0;
    let copiedFiles = 0;
    let copiedFolders = 0;
    let rootCopy;
    try {
      resolveSafeVaultPath(conn.root_path || '/', newVirtualPath);
      await driver.mkdir(newVirtualPath);
      rootCopy = await storageRepo.createNode(tenantId, {
        parentId: targetParent ? targetParent.id : null,
        name: copyName,
        virtualPath: newVirtualPath,
        storageKey: newVirtualPath,
        nodeType: 'folder',
        mimeType: 'inode/directory',
        sizeBytes: 0,
        departmentScope: targetParent?.department_scope || srcNode.department_scope || null,
        createdByEmail: user.email,
      });
      const createdByRel = new Map([['', rootCopy]]);

      for (const item of plan) {
        const parentCopy = createdByRel.get(item.parentRel);
        if (!parentCopy) continue; // pai pulado
        const vPath = normalizeVirtualVaultPath(`${parentCopy.virtual_path}/${item.src.name}`);
        resolveSafeVaultPath(conn.root_path || '/', vPath);
        if (item.kind === 'folder') {
          await driver.mkdir(vPath);
          const folderCopy = await storageRepo.createNode(tenantId, {
            parentId: parentCopy.id,
            name: item.src.name,
            virtualPath: vPath,
            storageKey: vPath,
            nodeType: 'folder',
            mimeType: 'inode/directory',
            sizeBytes: 0,
            departmentScope: parentCopy.department_scope || null,
            createdByEmail: user.email,
          });
          createdByRel.set(item.relPath, folderCopy);
          copiedFolders += 1;
        } else {
          const size = Number(item.src.size_bytes ?? 0);
          await driver.copy(item.src.storage_key || item.src.virtual_path, vPath);
          await storageRepo.createNode(tenantId, {
            parentId: parentCopy.id,
            name: item.src.name,
            virtualPath: vPath,
            storageKey: vPath,
            nodeType: item.src.node_type || 'file',
            mimeType: item.src.mime_type,
            sizeBytes: size,
            sha256Hash: item.src.sha256_hash,
            currentVersion: 1,
            departmentScope: parentCopy.department_scope || null,
            createdByEmail: user.email,
          });
          copiedBytes += size;
          copiedFiles += 1;
        }
      }
    } catch (err) {
      // Devolve à cota o que não chegou a ser copiado; o que já foi copiado fica
      if (totalBytes - copiedBytes > 0) {
        await storageRepo.releaseQuota(tenantId, totalBytes - copiedBytes).catch(() => {});
      }
      if (!rootCopy) throw err;
      err.message = `Cópia interrompida após ${copiedFiles} arquivo(s): ${err.message}`;
      throw err;
    }

    await recordStorageAudit(tenantId, user, {
      action: 'STORAGE_NODE_COPIED',
      resourceType: 'storage_node',
      resourceId: rootCopy.id,
      payload: { sourceId: srcNode.id, newVirtualPath, copiedFiles, copiedFolders, copiedBytes, skipped },
    });

    const serialized = serializeNode(rootCopy, dstAccess);
    return reply.code(201).send({
      node: serialized,
      copiedFiles,
      copiedFolders,
      copiedBytes,
      skipped,
      ...serialized,
    });
  }

  app.post('/api/v1/storage/nodes/:id/copy', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const srcNode = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!srcNode || srcNode.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Item de origem não encontrado.' });
    }

    const srcAccess = await resolveEffectiveNodeAccess(user.tenantId, user, srcNode);
    if (!canAccessLevelPerform(srcAccess, 'download', { user, node: srcNode })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para copiar este arquivo.' });
    }

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const targetParentId = body.targetParentId !== undefined ? body.targetParentId : srcNode.parent_id;
    const copyName = body.name ? validateSafeSingleName(body.name, 'Nome da cópia') : `Cópia de ${srcNode.name}`;

    let targetParent = null;
    if (targetParentId) {
      targetParent = await storageRepo.getNodeById(user.tenantId, targetParentId);
      if (!targetParent || targetParent.is_trashed) {
        return reply.code(404).send({ error: 'PARENT_NOT_FOUND', message: 'Pasta de destino não encontrada.' });
      }
    }

    const dstAccess = await resolveEffectiveNodeAccess(user.tenantId, user, targetParent);
    if (!canAccessLevelPerform(dstAccess, 'write', { user, node: targetParent })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão de escrita na pasta de destino.' });
    }

    const parentPath = targetParent ? targetParent.virtual_path : '/';
    const newVirtualPath = normalizeVirtualVaultPath(
      parentPath === '/' ? `/${copyName}` : `${parentPath}/${copyName}`,
    );

    const existing = await storageRepo.getNodeByPath(user.tenantId, newVirtualPath);
    if (existing) {
      return reply.code(409).send({ error: 'PATH_ALREADY_EXISTS', message: 'Destino já possui arquivo com este nome.' });
    }

    if ((srcNode.node_type || srcNode.nodeType) === 'folder') {
      return copyFolderRecursively({ user, reply, srcNode, targetParent, copyName, newVirtualPath, dstAccess });
    }

    const sizeBytes = Number(srcNode.size_bytes ?? 0);
    await storageRepo.reserveQuota(user.tenantId, sizeBytes);

    const { conn, driver } = await getConfiguredDriverOrThrow(user.tenantId);
    resolveSafeVaultPath(conn.root_path || '/', newVirtualPath);

    try {
      await driver.copy(srcNode.storage_key || srcNode.virtual_path, newVirtualPath);
    } catch (copyErr) {
      await storageRepo.releaseQuota(user.tenantId, sizeBytes);
      throw copyErr;
    }

    const copiedNode = await storageRepo.createNode(user.tenantId, {
      parentId: targetParent ? targetParent.id : null,
      name: copyName,
      virtualPath: newVirtualPath,
      storageKey: newVirtualPath,
      nodeType: srcNode.node_type || 'file',
      mimeType: srcNode.mime_type,
      sizeBytes,
      sha256Hash: srcNode.sha256_hash,
      currentVersion: 1,
      departmentScope: targetParent?.department_scope || srcNode.department_scope || null,
      createdByEmail: user.email,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_NODE_COPIED',
      resourceType: 'storage_node',
      resourceId: copiedNode.id,
      payload: { sourceId: srcNode.id, newVirtualPath, sizeBytes },
    });

    const serialized = serializeNode(copiedNode, dstAccess);
    return reply.code(201).send({
      node: serialized,
      ...serialized,
    });
  });

  app.delete('/api/v1/storage/nodes/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Item não encontrado.' });
    }

    const deletePrecondition = checkNodePreconditions(node, { ifMatch: request.headers['if-match'] });
    if (deletePrecondition) return preconditionFailed(reply, node, deletePrecondition);

    assertNodeNotLockedByAnother(node, user);

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'delete', { user, node })) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Sem permissão para excluir este item (editores só podem excluir arquivos próprios).',
      });
    }

    const { driver } = await getConfiguredDriverOrThrow(user.tenantId);
    const trashStorageKey = `/.nexus_trash/${node.id}_${node.name}`;
    try {
      await driver.mkdir('/.nexus_trash');
      await driver.rename(node.storage_key || node.virtual_path, trashStorageKey);
    } catch {
      /* keep logical soft-delete even if physical rename is simulated */
    }

    const trashed = await storageRepo.trashNode(user.tenantId, node.id, {
      trashedByEmail: user.email,
      trashKey: trashStorageKey,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_NODE_TRASHED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: { name: node.name, originalVirtualPath: node.virtual_path },
    });

    return {
      ok: true,
      node: serializeNode(trashed, access),
    };
  });

  // ---------------------------------------------------------------------------
  // 3. VERSIONAMENTO & LOCKS
  // ---------------------------------------------------------------------------
  app.get('/api/v1/storage/nodes/:id/versions', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'view_list', { user, node })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para consultar versões.' });
    }

    const versions = await storageRepo.listVersions(user.tenantId, node.id);
    return {
      nodeId: node.id,
      versions,
      items: versions,
    };
  });

  app.post('/api/v1/storage/nodes/:id/versions/:ver/restore', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
    }

    assertNodeNotLockedByAnother(node, user);

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'write', { user, node })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para restaurar versões.' });
    }

    const targetVerNum = Number.parseInt(request.params.ver, 10);
    const targetVer = await storageRepo.getVersion(user.tenantId, node.id, targetVerNum);
    if (!targetVer) {
      return reply.code(404).send({ error: 'VERSION_NOT_FOUND', message: 'Versão solicitada não encontrada.' });
    }

    const { driver } = await getConfiguredDriverOrThrow(user.tenantId);
    const readSnap = await driver.readFile(targetVer.storage_key);
    const snapBuf = readSnap.buffer;

    const oldSize = Number(node.size_bytes ?? 0);
    const delta = snapBuf.length - oldSize;
    if (delta > 0) await storageRepo.reserveQuota(user.tenantId, delta);

    const newVerNum = Number(node.current_version ?? 1) + 1;
    const newVerKey = `/.nexus_versions/${node.id}/v${newVerNum}_${node.name}`;

    await driver.writeFile(node.storage_key || node.virtual_path, snapBuf);
    await driver.writeFile(newVerKey, snapBuf);

    if (delta < 0) await storageRepo.releaseQuota(user.tenantId, Math.abs(delta));

    await recordVersion(driver, user.tenantId, node.id, {
      storageKey: newVerKey,
      sizeBytes: snapBuf.length,
      sha256Hash: targetVer.sha256_hash,
      uploadedByEmail: user.email,
    });

    const updated = await storageRepo.updateNode(user.tenantId, node.id, {
      sizeBytes: snapBuf.length,
      sha256Hash: targetVer.sha256_hash,
      currentVersion: newVerNum,
    });
    await syncSheetSessionFromBinary(user.tenantId, node, snapBuf, user.email);

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_VERSION_RESTORED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: { restoredFromVersion: targetVerNum, newVersion: newVerNum },
    });

    const serialized = serializeNode(updated, access);
    return {
      ok: true,
      restoredFrom: targetVerNum,
      version: newVerNum,
      node: serialized,
      ...serialized,
    };
  });

  app.post('/api/v1/storage/nodes/:id/lock', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'lock', { user, node })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para bloquear este arquivo.' });
    }

    const locked = await storageRepo.lockNode(user.tenantId, node.id, user.email);
    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_NODE_LOCKED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: { lockedByEmail: user.email },
    });

    const serialized = serializeNode(locked, access);
    return {
      ok: true,
      node: serialized,
      ...serialized,
    };
  });

  app.delete('/api/v1/storage/nodes/:id/lock', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
    }

    const isForceAdmin = ['owner', 'admin', 'manager'].includes(String(user.role || '').toLowerCase());
    const unlocked = await storageRepo.unlockNode(user.tenantId, node.id, user.email, {
      force: isForceAdmin,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_NODE_UNLOCKED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: { unlockedByEmail: user.email, forced: isForceAdmin },
    });

    const serialized = serializeNode(unlocked);
    return {
      ok: true,
      node: serialized,
      ...serialized,
    };
  });

  // ---------------------------------------------------------------------------
  // 4. LIXEIRA CORPORATIVA 30 DIAS (.nexus_trash/)
  // ---------------------------------------------------------------------------
  app.get('/api/v1/storage/trash', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:acl');
    const items = await storageRepo.listTrash(user.tenantId);
    const serialized = items.map((n) => serializeNode(n, 'full_control'));
    return {
      tenantId: user.tenantId,
      total: serialized.length,
      items: serialized,
      nodes: serialized,
      trash: serialized,
    };
  });

  app.post('/api/v1/storage/trash/:id/restore', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:acl');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id, { includeTrashed: true });
    if (!node || !node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Item não encontrado na lixeira.' });
    }

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    let targetVirtualPath;
    if (body.targetParentId) {
      const targetParent = await storageRepo.getNodeById(user.tenantId, body.targetParentId);
      if (!targetParent || targetParent.is_trashed) {
        return reply.code(404).send({ error: 'PARENT_NOT_FOUND', message: 'Pasta de destino não encontrada.' });
      }
      targetVirtualPath = normalizeVirtualVaultPath(
        targetParent.virtual_path === '/' ? `/${node.name}` : `${targetParent.virtual_path}/${node.name}`,
      );
    }

    const restored = await restoreTrashedNode(user.tenantId, node, {
      targetParentId: body.targetParentId,
      targetVirtualPath,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_TRASH_RESTORED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: { virtualPath: restored.virtual_path },
    });

    const serialized = serializeNode(restored, 'full_control');
    return {
      ok: true,
      node: serialized,
      ...serialized,
    };
  });

  app.delete('/api/v1/storage/trash/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:acl');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id, { includeTrashed: true });
    if (!node || !node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Item não encontrado na lixeira.' });
    }

    let driver = null;
    try {
      ({ driver } = await getConfiguredDriverOrThrow(user.tenantId));
    } catch {
      driver = null;
    }
    const purgeResult = (await purgeTrashedNodeCompletely(user.tenantId, node, driver)) || { freedBytes: 0 };

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_TRASH_PURGED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: { name: node.name, freedBytes: purgeResult.freedBytes },
    });

    return {
      ok: true,
      ...purgeResult,
    };
  });

  app.post('/api/v1/storage/trash/purge-expired', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:acl');
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const retentionDays = body.retentionDays !== undefined ? Number(body.retentionDays) : 30;

    const sweep = await sweepExpiredTrash(user.tenantId, retentionDays);

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_TRASH_SWEEP',
      resourceType: 'storage_node',
      resourceId: 'trash',
      payload: { retentionDays, purgedCount: sweep.purgedCount, freedBytes: sweep.freedBytes },
    });

    return {
      ok: true,
      ...sweep,
    };
  });

  // ---------------------------------------------------------------------------
  // 4.1 LIXEIRA PESSOAL: cada pessoa vê e restaura o que ela mesma excluiu.
  // Excluir para sempre continua só para gestores (não dá para apagar rastros).
  // ---------------------------------------------------------------------------
  app.get('/api/v1/storage/my-trash', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');
    const email = String(user.email || '').toLowerCase();
    const roots = await listTrashBatchRoots(user.tenantId);
    const mine = roots.filter((n) => String(n.trashed_by_email || '').toLowerCase() === email);
    const items = mine.map((n) => ({
      ...serializeNode(n, 'editor'),
      purgeAt: n.trashed_at ? new Date(new Date(n.trashed_at).getTime() + 30 * 86_400_000).toISOString() : null,
    }));
    return { tenantId: user.tenantId, total: items.length, items, trash: items };
  });

  app.post('/api/v1/storage/my-trash/:id/restore', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id, { includeTrashed: true });
    const email = String(user.email || '').toLowerCase();
    if (!node || !node.is_trashed || String(node.trashed_by_email || '').toLowerCase() !== email) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Item não encontrado na sua lixeira.' });
    }

    // Volta para a pasta de origem, se ela ainda existe e a pessoa pode escrever nela
    const originalParentId = node.original_parent_id ?? node.originalParentId ?? node.parent_id ?? null;
    let parentNode = null;
    if (originalParentId) {
      parentNode = await storageRepo.getNodeById(user.tenantId, originalParentId);
      if (!parentNode || parentNode.is_trashed) {
        return reply.code(409).send({
          error: 'ORIGINAL_FOLDER_GONE',
          message: 'A pasta de origem também foi excluída. Restaure a pasta primeiro ou peça a um gestor.',
        });
      }
    }
    const parentAccess = await resolveEffectiveNodeAccess(user.tenantId, user, parentNode);
    if (!canAccessLevelPerform(parentAccess, 'create', { user, node: parentNode })) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Você não tem mais permissão de escrita na pasta de origem. Peça a um gestor para restaurar.',
      });
    }

    const restored = await restoreTrashedNode(user.tenantId, node, {});
    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_TRASH_RESTORED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: { virtualPath: restored.virtual_path, selfService: true },
    });
    const serialized = serializeNode(restored, parentAccess);
    return { ok: true, node: serialized, ...serialized };
  });

  // ---------------------------------------------------------------------------
  // 4.2 MANUTENÇÃO AUTOMÁTICA: lixeira de 30 dias e bloqueios de sessões de
  // edição no PC que expiraram sem serem encerradas.
  // ---------------------------------------------------------------------------
  async function releaseExpiredDesktopLocks() {
    const expired = await storageRepo.listExpiredOpenDesktopSessions({ limit: 500 });
    let released = 0;
    for (const s of expired) {
      try {
        const node = await storageRepo.getNodeById(s.tenant_id, s.node_id, { includeTrashed: true });
        const lockedBy = String(node?.locked_by_email || '').toLowerCase();
        const stillEditing = await storageRepo.hasActiveDesktopSession(s.tenant_id, s.node_id, s.user_email);
        if (node && !node.is_trashed && !stillEditing && lockedBy && lockedBy === String(s.user_email).toLowerCase()) {
          await storageRepo.unlockNode(s.tenant_id, node.id, s.user_email, { force: true });
          released += 1;
        }
        await storageRepo.updateDesktopEditSession(s.id, { status: 'closed', closedAt: new Date().toISOString() });
        await recordStorageAudit(
          s.tenant_id,
          { email: s.user_email, role: s.user_role, name: s.user_name },
          {
            action: 'STORAGE_DESKTOP_SESSION_EXPIRED',
            resourceType: 'storage_node',
            resourceId: s.node_id,
            payload: { sessionId: s.id, unlocked: Boolean(node && !stillEditing) },
          },
        ).catch(() => {});
      } catch {
        /* segue para a próxima sessão */
      }
    }
    return { expiredSessions: expired.length, released };
  }

  async function runStorageMaintenance({ retentionDays = 30 } = {}) {
    const locks = await releaseExpiredDesktopLocks().catch(() => ({ expiredSessions: 0, released: 0 }));
    await uploadSessions.sweepExpired().catch(() => {});
    const tenants = await storageRepo.listConnectedTenantIds().catch(() => []);
    const trash = [];
    for (const tenantId of tenants) {
      try {
        await storageRepo.pruneChanges(tenantId, { olderThanDays: 90 }).catch(() => {});
        const sweep = await sweepExpiredTrash(tenantId, retentionDays);
        if (sweep.purgedCount > 0) {
          await recordStorageAudit(
            tenantId,
            { email: 'manutencao@nexus.local', role: 'system' },
            {
              action: 'STORAGE_TRASH_AUTO_SWEEP',
              resourceType: 'storage_node',
              resourceId: 'trash',
              payload: { retentionDays, purgedCount: sweep.purgedCount, freedBytes: sweep.freedBytes },
            },
          ).catch(() => {});
        }
        trash.push({ tenantId, purgedCount: sweep.purgedCount, freedBytes: sweep.freedBytes });
      } catch {
        /* empresa com VPS fora do ar: tenta de novo na próxima rodada */
      }
    }
    return { locks, trash };
  }

  app.post('/internal/storage/maintenance', async (request, reply) => {
    const rawBody = JSON.stringify(request.body || {});
    if (!verifyInternalEvent(request.headers, rawBody)) {
      return reply.code(401).send({ error: 'INTERNAL_AUTH_FAILED', message: 'Assinatura M2M inválida.' });
    }
    const retentionDays = Number(request.body?.retentionDays ?? 30);
    return { ok: true, ...(await runStorageMaintenance({ retentionDays })) };
  });

  const maintenanceEnabled = opts.maintenance !== false && process.env.NEXUS_STORAGE_MAINTENANCE !== 'off';
  if (maintenanceEnabled) {
    const intervalMs = Math.max(
      60_000,
      Number(process.env.NEXUS_STORAGE_MAINTENANCE_MS) || 60 * 60 * 1000,
    );
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        await runStorageMaintenance();
      } catch {
        /* próxima rodada */
      } finally {
        running = false;
      }
    };
    const firstRun = setTimeout(tick, 90_000);
    firstRun.unref?.();
    const timer = setInterval(tick, intervalMs);
    timer.unref?.();
    app.addHook('onClose', async () => {
      clearTimeout(firstRun);
      clearInterval(timer);
    });
  }

  // ---------------------------------------------------------------------------
  // 5. MATRIZ ACL GRANULAR (5 NÍVEIS) + HERANÇA VISÍVEL
  // ---------------------------------------------------------------------------
  function describeDefaultPathPolicy(virtualPath) {
    const vPath = String(virtualPath || '/');
    if (vPath === '/Corporativo-Publico' || vPath.startsWith('/Corporativo-Publico/')) {
      return {
        scopeType: 'public_company',
        title: 'Pasta Pública da Empresa',
        summary: 'Todos os colaboradores podem ver e baixar arquivos; administradores e gestores têm controle total.',
        collaboratorDefault: 'reader',
      };
    }
    if (vPath === '/Cofre-TI-Infra' || vPath.startsWith('/Cofre-TI-Infra/')) {
      return {
        scopeType: 'restricted_it',
        title: 'Cofre Restrito de TI & Termos',
        summary: 'Oculto para colaboradores comuns. Apenas Administradores, Gestores e equipe de TI acessam por padrão.',
        collaboratorDefault: 'none',
      };
    }
    if (vPath === '/Chamados' || vPath.startsWith('/Chamados/')) {
      return {
        scopeType: 'restricted_tickets',
        title: 'Arquivo de Chamados TI',
        summary: 'Restrito à equipe técnica, gestores e administradores. Oculto para colaboradores comuns.',
        collaboratorDefault: 'none',
      };
    }
    if (vPath === '/Setores') {
      return {
        scopeType: 'sectors_root',
        title: 'Raiz de Departamentos',
        summary: 'Colaboradores enxergam apenas a pasta do próprio setor dentro deste diretório.',
        collaboratorDefault: 'reader',
      };
    }
    if (vPath.startsWith('/Setores/')) {
      const sectorName = vPath.slice('/Setores/'.length).split('/')[0] || '';
      return {
        scopeType: 'department_folder',
        title: `Pasta do Setor "${sectorName}"`,
        summary: `Apenas colaboradores do setor "${sectorName}" podem editar/enviar arquivos por padrão; outros setores ficam bloqueados.`,
        collaboratorDefault: 'none',
        sectorName,
      };
    }
    if (vPath === '/Espaco-Pessoal') {
      return {
        scopeType: 'personal_root',
        title: 'Espaço Pessoal',
        summary: 'Cada colaborador enxerga apenas a própria subpasta individual.',
        collaboratorDefault: 'reader',
      };
    }
    if (vPath.startsWith('/Espaco-Pessoal/')) {
      const ownerEmail = vPath.slice('/Espaco-Pessoal/'.length).split('/')[0] || '';
      return {
        scopeType: 'personal_folder',
        title: `Pasta Pessoal de ${ownerEmail}`,
        summary: `Somente ${ownerEmail}, administradores e gestores têm acesso a esta pasta por padrão.`,
        collaboratorDefault: 'none',
        ownerEmail,
      };
    }
    return {
      scopeType: 'custom_folder',
      title: 'Pasta Personalizada na Raiz',
      summary: 'Apenas administradores, gestores e operadores acessam por padrão. Adicione regras abaixo para liberar setores ou pessoas.',
      collaboratorDefault: 'none',
    };
  }

  function formatAclRow(r, extra = {}) {
    return {
      id: r.id,
      nodeId: r.node_id || r.nodeId,
      targetType: r.target_type || r.targetType,
      target_type: r.target_type || r.targetType,
      targetValue: r.target_value || r.targetValue,
      target_value: r.target_value || r.targetValue,
      accessLevel: r.access_level || r.accessLevel,
      access_level: r.access_level || r.accessLevel,
      inherited: Boolean(extra.inherited ?? r.inherited),
      createdByEmail: r.created_by_email || r.createdByEmail || r.granted_by_email || null,
      ...extra,
    };
  }

  app.get('/api/v1/storage/nodes/:id/acl', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:acl');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Nó não encontrado.' });
    }

    const rules = await storageRepo.listNodeAcls(user.tenantId, node.id);
    const formatted = rules.map((r) => formatAclRow(r, { inherited: false }));

    // Coleta regras herdadas das pastas superiores para exibir com clareza na UI
    const inheritedRules = [];
    const vPath = String(node.virtual_path || node.virtualPath || '/');
    const isInsideSectorOrPersonal =
      vPath.startsWith('/Setores/') || vPath.startsWith('/Espaco-Pessoal/');
    const visited = new Set([node.id]);
    let cursorParentId = node.parent_id ?? node.parentId ?? null;

    while (cursorParentId && !visited.has(cursorParentId)) {
      visited.add(cursorParentId);
      const ancestor = await storageRepo.getNodeById(user.tenantId, cursorParentId);
      if (!ancestor) break;
      const ancPath = String(ancestor.virtual_path || ancestor.virtualPath || '/');
      if (isInsideSectorOrPersonal && (ancPath === '/Setores' || ancPath === '/Espaco-Pessoal')) {
        break;
      }
      const ancRules = await storageRepo.listNodeAcls(user.tenantId, ancestor.id);
      for (const r of ancRules) {
        inheritedRules.push(
          formatAclRow(r, {
            inherited: true,
            sourceNodeId: ancestor.id,
            sourceName: ancestor.name,
            sourcePath: ancPath,
          }),
        );
      }
      cursorParentId = ancestor.parent_id ?? ancestor.parentId ?? null;
    }

    return {
      nodeId: node.id,
      nodeName: node.name,
      virtualPath: vPath,
      rules: formatted,
      acls: formatted,
      items: formatted,
      inheritedRules,
      defaultPolicy: describeDefaultPathPolicy(vPath),
    };
  });

  app.put('/api/v1/storage/nodes/:id/acl', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:acl');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Nó não encontrado.' });
    }

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const rawRules = Array.isArray(body.rules)
      ? body.rules
      : body.targetType
        ? [body]
        : [];

    if (rawRules.length === 0) {
      return reply.code(400).send({ error: 'INVALID_ACL_RULES', message: 'Informe ao menos uma regra ACL.' });
    }

    const upsertedList = [];
    for (const rule of rawRules) {
      const targetType = String(rule.targetType || rule.target_type || '').toLowerCase().trim();
      const targetValue = String(rule.targetValue || rule.target_value || '').trim();
      const accessLevel = String(rule.accessLevel || rule.access_level || '').toLowerCase().trim();

      if (!VALID_TARGET_TYPES.has(targetType) || !targetValue || !VALID_ACCESS_LEVELS.has(accessLevel)) {
        return reply.code(400).send({
          error: 'INVALID_ACL_RULE',
          message: 'Regra ACL inválida (targetType: user|role|department, accessLevel: none|viewer_online|reader|editor|full_control).',
        });
      }

      const upserted = await storageRepo.upsertNodeAcl(user.tenantId, node.id, {
        targetType,
        targetValue,
        accessLevel,
        grantedByEmail: user.email,
      });
      upsertedList.push(formatAclRow(upserted, { inherited: false }));
    }

    const allCurrentRules = (await storageRepo.listNodeAcls(user.tenantId, node.id)).map((r) =>
      formatAclRow(r, { inherited: false }),
    );

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_ACL_UPDATED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: { rules: upsertedList },
    });

    return {
      ok: true,
      nodeId: node.id,
      rules: allCurrentRules,
      acls: allCurrentRules,
      items: allCurrentRules,
      updatedRules: upsertedList,
    };
  });

  app.delete('/api/v1/storage/nodes/:id/acl/:aclId', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:acl');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Nó não encontrado.' });
    }

    const existingAcls = await storageRepo.listNodeAcls(user.tenantId, node.id);
    const targetAcl = existingAcls.find((a) => String(a.id) === String(request.params.aclId));
    const removed = await storageRepo.deleteNodeAcl(user.tenantId, node.id, request.params.aclId);
    if (!removed) {
      return reply.code(404).send({ error: 'ACL_NOT_FOUND', message: 'Regra ACL não encontrada.' });
    }

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_ACL_DELETED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: {
        aclId: request.params.aclId,
        targetType: targetAcl?.target_type || targetAcl?.targetType || null,
        targetValue: targetAcl?.target_value || targetAcl?.targetValue || null,
        accessLevel: targetAcl?.access_level || targetAcl?.accessLevel || null,
      },
    });

    return { ok: true, deleted: removed };
  });

  // ---------------------------------------------------------------------------
  // 6. LINKS TEMPORÁRIOS AUDITADOS
  // ---------------------------------------------------------------------------
  app.post('/api/v1/storage/links', async (request, reply) => {
    const user = authenticateStorageUser(request);
    if (!['owner', 'admin', 'manager', 'operator', 'member'].includes(String(user.role || '').toLowerCase())) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Apenas operadores ou gestores podem emitir links temporários de compartilhamento.',
      });
    }

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const nodeId = body.nodeId;
    const rawMinutes =
      body.expiresInMinutes !== undefined && body.expiresInMinutes !== null
        ? Number(body.expiresInMinutes)
        : body.expiresInHours !== undefined && body.expiresInHours !== null
          ? Number(body.expiresInHours) * 60
          : 60;
    const expiresInMinutes = rawMinutes;
    if (!nodeId || !Number.isFinite(expiresInMinutes) || expiresInMinutes <= 0) {
      return reply.code(400).send({
        error: 'INVALID_LINK_PARAMS',
        message: 'nodeId e expiresInMinutes (> 0) são obrigatórios.',
      });
    }
    if (expiresInMinutes > MAX_SHARE_LINK_MINUTES) {
      return reply.code(400).send({
        error: 'INVALID_LINK_PARAMS',
        message: 'Links públicos podem durar no máximo 30 dias.',
      });
    }

    const node = await storageRepo.getNodeById(user.tenantId, nodeId);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
    }
    if ((node.node_type || node.nodeType) === 'folder') {
      return reply.code(400).send({
        error: 'LINK_FOLDER_UNSUPPORTED',
        message: 'Links públicos são para arquivos. Para enviar uma pasta, baixe-a em ZIP.',
      });
    }

    // Um link público entrega o arquivo a quem não tem conta: só quem pode
    // baixar o arquivo pode publicá-lo (visualização online não basta).
    const linkAccess = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(linkAccess, 'download', { user, node })) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Você não tem permissão de download neste arquivo, então não pode criar um link público para ele.',
      });
    }

    const rawToken = `nxl_${crypto.randomBytes(24).toString('hex')}`;
    const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
    const passwordHash = body.password ? hashPassword(String(body.password)) : null;
    const expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000).toISOString();

    const created = await storageRepo.createTempLink(user.tenantId, node.id, {
      tokenHash,
      passwordHash,
      allowDownload: body.allowDownload !== undefined ? Boolean(body.allowDownload) : true,
      expiresAt,
      createdByEmail: user.email,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_TEMP_LINK_CREATED',
      resourceType: 'storage_temp_link',
      resourceId: created.id,
      payload: { nodeId: node.id, expiresAt, allowDownload: created.allow_download },
    });

    const sharePath = `/api/v1/storage/share/${rawToken}`;
    const maskedLink = {
      id: created.id,
      tenantId: created.tenant_id,
      nodeId: created.node_id,
      nodeName: node.name,
      nodePath: node.virtual_path || `/${node.name}`,
      sharePath,
      allowDownload: Boolean(created.allow_download),
      allow_download: Boolean(created.allow_download),
      hasPassword: Boolean(created.password_hash),
      accessCount: Number(created.access_count ?? 0),
      access_count: Number(created.access_count ?? 0),
      expiresAt: created.expires_at,
      expires_at: created.expires_at,
      revokedAt: created.revoked_at,
      revoked_at: created.revoked_at,
      createdByEmail: created.created_by_email,
      createdAt: created.created_at,
      token: rawToken,
    };

    return reply.code(201).send({
      token: rawToken,
      sharePath,
      link: maskedLink,
      ...maskedLink,
    });
  });

  app.get('/api/v1/storage/links', async (request) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');
    const nodeIdFilter = request.query?.nodeId ? String(request.query.nodeId) : undefined;
    const [links, allNodes] = await Promise.all([
      storageRepo.listTempLinks(user.tenantId, { nodeId: nodeIdFilter }),
      storageRepo.listNodes(user.tenantId, { includeTrash: true }),
    ]);
    const nodesMap = new Map(allNodes.map((n) => [n.id, n]));
    const nowMs = Date.now();
    // Gestores veem todos os links da empresa; os demais, só os que criaram
    // (a lista expõe nome e caminho de arquivos que eles podem não enxergar).
    const seesAllLinks = canPerformGlobalCapability(user, 'cloud:acl');
    const actorEmail = String(user.email || '').toLowerCase();
    const visibleLinks = seesAllLinks
      ? links
      : links.filter((l) => String(l.created_by_email || '').toLowerCase() === actorEmail);
    const sanitized = visibleLinks.map((l) => {
      const targetNode = nodesMap.get(l.node_id);
      const expMs = new Date(l.expires_at).getTime();
      const isRevoked = Boolean(l.revoked_at);
      const isExpired = !isRevoked && Number.isFinite(expMs) && expMs <= nowMs;
      return {
        id: l.id,
        tenantId: l.tenant_id,
        nodeId: l.node_id,
        nodeName: targetNode?.name || null,
        nodePath: targetNode?.virtual_path || null,
        allowDownload: Boolean(l.allow_download),
        allow_download: Boolean(l.allow_download),
        hasPassword: Boolean(l.password_hash),
        accessCount: Number(l.access_count ?? 0),
        access_count: Number(l.access_count ?? 0),
        expiresAt: l.expires_at,
        expires_at: l.expires_at,
        revokedAt: l.revoked_at,
        revoked_at: l.revoked_at,
        status: isRevoked ? 'revoked' : isExpired ? 'expired' : 'active',
        createdByEmail: l.created_by_email,
        createdAt: l.created_at,
      };
    });
    return {
      tenantId: user.tenantId,
      links: sanitized,
      items: sanitized,
    };
  });

  app.delete('/api/v1/storage/links/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    if (!['owner', 'admin', 'manager', 'operator', 'member'].includes(String(user.role || '').toLowerCase())) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para revogar links.' });
    }

    const purge = String(request.query?.purge || '').toLowerCase() === 'true';
    if (!canPerformGlobalCapability(user, 'cloud:acl')) {
      const tenantLinks = await storageRepo.listTempLinks(user.tenantId, {});
      const target = tenantLinks.find((l) => String(l.id) === String(request.params.id));
      if (!target) {
        return reply.code(404).send({ error: 'LINK_NOT_FOUND', message: 'Link temporário não encontrado.' });
      }
      if (String(target.created_by_email || '').toLowerCase() !== String(user.email || '').toLowerCase()) {
        return reply.code(403).send({
          error: 'FORBIDDEN',
          message: 'Só quem criou o link (ou um gestor) pode revogá-lo.',
        });
      }
    }
    const result = purge
      ? await storageRepo.deleteTempLink(user.tenantId, request.params.id)
      : await storageRepo.revokeTempLink(user.tenantId, request.params.id);
    if (!result) {
      return reply.code(404).send({ error: 'LINK_NOT_FOUND', message: 'Link temporário não encontrado.' });
    }

    await recordStorageAudit(user.tenantId, user, {
      action: purge ? 'STORAGE_TEMP_LINK_DELETED' : 'STORAGE_TEMP_LINK_REVOKED',
      resourceType: 'storage_temp_link',
      resourceId: result.id,
      payload: { nodeId: result.node_id, purged: purge },
    });

    return { ok: true, purged: purge, link: result };
  });

  async function handlePublicShareAccess(request, reply) {
    const rawToken = String(request.params.token || '').trim();
    if (!rawToken || rawToken.includes('..') || rawToken.includes('/') || rawToken.includes('\\')) {
      return reply.code(400).send({ error: 'INVALID_SHARE_TOKEN', message: 'Token inválido.' });
    }

    const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
    const link = await storageRepo.getTempLinkByTokenHash(tokenHash);
    if (!link) {
      return reply.code(404).send({ error: 'LINK_NOT_FOUND', message: 'Link temporário inexistente.' });
    }

    if (link.revoked_at) {
      return reply.code(410).send({ error: 'LINK_REVOKED', message: 'Este link temporário foi revogado.' });
    }

    const expMs = new Date(link.expires_at).getTime();
    if (Number.isNaN(expMs) || expMs <= Date.now()) {
      return reply.code(410).send({ error: 'LINK_EXPIRED', message: 'Este link temporário expirou.' });
    }

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const wantsHtml = wantsHtmlResponse(request);
    if (link.password_hash) {
      const clientKey = clientKeyFromRequest(request);
      if (shareAttemptLimiter.isBlocked(link.id, clientKey)) {
        if (wantsHtml) {
          reply.code(429).header('content-security-policy', SHARE_PAGE_CSP).type('text/html; charset=utf-8');
          return reply.send(
            renderSharePasswordPage({
              errorMessage: 'Muitas tentativas erradas. Aguarde 15 minutos e tente de novo.',
              allowDownload: Boolean(link.allow_download),
            }),
          );
        }
        return reply.code(429).send({
          error: 'TOO_MANY_ATTEMPTS',
          message: 'Muitas tentativas de senha erradas. Aguarde 15 minutos e tente de novo.',
        });
      }
      // A senha vem só no corpo (formulário/JSON) ou em cabeçalho, nunca na URL
      const providedPass = body.password || request.headers['x-share-password'] || '';
      const passwordOk = Boolean(providedPass) && verifyPassword(String(providedPass), link.password_hash);
      if (!passwordOk) {
        if (providedPass) shareAttemptLimiter.recordFailure(link.id, clientKey);
        if (wantsHtml) {
          reply.code(401).header('content-security-policy', SHARE_PAGE_CSP).type('text/html; charset=utf-8');
          return reply.send(
            renderSharePasswordPage({
              errorMessage: providedPass ? 'Senha incorreta.' : '',
              allowDownload: Boolean(link.allow_download),
            }),
          );
        }
        return reply.code(401).send({
          error: 'PASSWORD_REQUIRED',
          message: 'Senha obrigatória ou inválida para acessar este link compartilhado.',
        });
      }
      shareAttemptLimiter.recordSuccess(link.id, clientKey);
    }

    const downloadFlag = String(request.query?.download ?? body.download ?? '').toLowerCase();
    const wantsDownload = downloadFlag === '1' || downloadFlag === 'true';
    if (wantsDownload && !link.allow_download) {
      return reply.code(403).send({
        error: 'DOWNLOAD_DISABLED',
        message: 'Este link permite apenas visualização online (download desativado).',
      });
    }

    const node = await storageRepo.getNodeById(link.tenant_id, link.node_id);
    if (!node || node.is_trashed) {
      return reply.code(410).send({ error: 'FILE_UNAVAILABLE', message: 'O arquivo compartilhado não está mais disponível.' });
    }

    const { driver } = await getConfiguredDriverOrThrow(link.tenant_id);
    const readRes = await driver.readFile(node.storage_key || node.virtual_path);

    await storageRepo.incrementTempLinkAccess(link.id);

    await recordStorageAudit(
      link.tenant_id,
      { email: link.created_by_email || 'public-share@nexus.local', role: 'external' },
      {
        action: 'STORAGE_TEMP_LINK_ACCESSED',
        resourceType: 'storage_temp_link',
        resourceId: link.id,
        payload: { nodeId: node.id, allowDownload: Boolean(link.allow_download) },
      },
    );

    const dispType = wantsDownload && link.allow_download ? 'attachment' : 'inline';
    const storedMime = node.mime_type || inferMimeType(node.name);
    let contentType = storedMime;
    // HTML/SVG/XML/JS nunca são renderizados como página no domínio da API:
    // na visualização viram texto puro num sandbox; no download, binário.
    if (isPotentiallyActiveContent(node.name, storedMime)) {
      if (dispType === 'inline') {
        contentType = 'text/plain; charset=utf-8';
        reply.header('content-security-policy', "sandbox; default-src 'none'");
      } else {
        contentType = 'application/octet-stream';
      }
    }
    reply.code(200);
    reply.header('content-type', contentType);
    reply.header('content-disposition', buildContentDisposition(node.name, dispType));
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'private, no-store');
    reply.header('referrer-policy', 'no-referrer');
    return reply.send(readRes.buffer);
  }

  app.get('/api/v1/storage/share/:token', handlePublicShareAccess);
  app.post('/api/v1/storage/share/:token', handlePublicShareAccess);

  // ---------------------------------------------------------------------------
  // 6.5 SESSÕES DE EDIÇÃO DESKTOP AUTO-SYNC (`nexusvault://` via Agente Windows)
  // ---------------------------------------------------------------------------
  async function emitStorageRealtimeEvent(tenantId, event, data) {
    const nexusDeskUrl = process.env.NEXUSDESK_SERVICE_URL || 'http://127.0.0.1:8004';
    const bodyStr = JSON.stringify({
      event,
      tenantId,
      timestamp: new Date().toISOString(),
      data,
    });
    try {
      await fetch(`${nexusDeskUrl}/internal/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...signInternalEvent(bodyStr),
        },
        body: bodyStr,
        signal: AbortSignal.timeout(2500),
      });
    } catch {
      /* best-effort realtime broadcast */
    }
  }

  async function resolveDesktopSessionOrThrow(rawToken, { allowClosed = false } = {}) {
    const cleanToken = String(rawToken || '').trim();
    if (!cleanToken || !/^nxd_[A-Za-z0-9_-]{24,128}$/.test(cleanToken)) {
      const err = new Error('Token de sessão desktop inválido.');
      err.code = 'INVALID_DESKTOP_SESSION';
      err.statusCode = 400;
      throw err;
    }
    const tokenHash = crypto.createHash('sha256').update(cleanToken, 'utf8').digest('hex');
    const session = await storageRepo.getDesktopEditSessionByTokenHash(tokenHash);
    if (!session) {
      const err = new Error('Sessão de edição desktop não encontrada.');
      err.code = 'DESKTOP_SESSION_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    if (!allowClosed) {
      if (session.closed_at || session.status === 'closed') {
        const err = new Error('Esta sessão de edição desktop já foi encerrada.');
        err.code = 'DESKTOP_SESSION_CLOSED';
        err.statusCode = 410;
        throw err;
      }
      const expMs = new Date(session.expires_at).getTime();
      if (Number.isNaN(expMs) || expMs <= Date.now()) {
        const err = new Error('Esta sessão de edição desktop expirou. Abra o arquivo novamente pelo sistema.');
        err.code = 'DESKTOP_SESSION_EXPIRED';
        err.statusCode = 410;
        throw err;
      }
    }
    const node = await storageRepo.getNodeById(session.tenant_id, session.node_id, { includeTrashed: true });
    if (!node || (!allowClosed && node.is_trashed)) {
      const err = new Error('Arquivo associado à sessão não está mais disponível.');
      err.code = 'FILE_UNAVAILABLE';
      err.statusCode = 410;
      throw err;
    }
    return { session, node };
  }

  app.post('/api/v1/storage/nodes/:id/desktop-session', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Arquivo não encontrado.' });
    }
    if ((node.node_type || node.nodeType) === 'folder') {
      return reply.code(400).send({ error: 'CANNOT_EDIT_FOLDER', message: 'Selecione um arquivo (planilha, documento, etc.) para edição no computador.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'write', { user, node })) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Seu nível de permissão neste arquivo é apenas leitura/visualização. Edição sincronizada requer permissão de editor.',
      });
    }

    assertNodeNotLockedByAnother(node, user);
    await storageRepo.lockNode(user.tenantId, node.id, user.email);

    const rawToken = `nxd_${crypto.randomBytes(28).toString('hex')}`;
    const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
    const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();

    const created = await storageRepo.createDesktopEditSession(user.tenantId, node.id, {
      tokenHash,
      userEmail: user.email,
      userName: user.name || user.email,
      userRole: user.role,
      lastVersion: Number(node.current_version || 1),
      expiresAt,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_DESKTOP_SESSION_CREATED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: {
        sessionId: created.id,
        fileName: node.name,
        virtualPath: node.virtual_path,
        expiresAt,
      },
    });

    return reply.code(201).send({
      sessionId: created.id,
      sessionToken: rawToken,
      nodeId: node.id,
      fileName: node.name,
      virtualPath: node.virtual_path,
      mimeType: node.mime_type || inferMimeType(node.name),
      sizeBytes: Number(node.size_bytes || 0),
      currentVersion: Number(node.current_version || 1),
      status: created.status,
      syncCount: 0,
      lockedByEmail: user.email,
      expiresAt: created.expires_at,
    });
  });

  app.get('/api/v1/storage/desktop-sessions/:token/status', async (request) => {
    const { session, node } = await resolveDesktopSessionOrThrow(request.params.token, { allowClosed: true });
    const expMs = new Date(session.expires_at).getTime();
    const isExpired = !session.closed_at && Number.isFinite(expMs) && expMs <= Date.now();
    return {
      sessionId: session.id,
      nodeId: node.id,
      fileName: node.name,
      virtualPath: node.virtual_path,
      mimeType: node.mime_type || inferMimeType(node.name),
      sizeBytes: Number(node.size_bytes || 0),
      currentVersion: Number(node.current_version || 1),
      sha256Hash: node.sha256_hash || null,
      userEmail: session.user_email,
      userName: session.user_name || session.user_email,
      status: session.closed_at || session.status === 'closed' ? 'closed' : isExpired ? 'expired' : session.status,
      syncCount: Number(session.sync_count || 0),
      lastVersion: Number(session.last_version || node.current_version || 1),
      lastSyncedAt: session.last_synced_at,
      openedAt: session.opened_at,
      expiresAt: session.expires_at,
      closedAt: session.closed_at,
      lockedByEmail: node.locked_by_email || null,
    };
  });

  app.get('/api/v1/storage/desktop-sessions/:token/download', async (request, reply) => {
    const { session, node } = await resolveDesktopSessionOrThrow(request.params.token);
    const { driver } = await getConfiguredDriverOrThrow(session.tenant_id);
    const readRes = await driver.readFile(node.storage_key || node.virtual_path);

    const firstOpen = !session.opened_at;
    await storageRepo.updateDesktopEditSession(session.id, {
      status: 'opened',
      openedAt: session.opened_at || new Date().toISOString(),
    });

    if (firstOpen) {
      await recordStorageAudit(
        session.tenant_id,
        { email: session.user_email, role: session.user_role, name: session.user_name },
        {
          action: 'STORAGE_DESKTOP_SESSION_OPENED',
          resourceType: 'storage_node',
          resourceId: node.id,
          payload: { sessionId: session.id, fileName: node.name, source: 'NexusAgent-DesktopSync' },
        },
      );
    }

    reply.code(200);
    reply.header('content-type', node.mime_type || inferMimeType(node.name));
    reply.header(
      'content-disposition',
      `attachment; filename="${encodeURIComponent(node.name)}"; filename*=UTF-8''${encodeURIComponent(node.name)}`,
    );
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(readRes.buffer);
  });

  app.post('/api/v1/storage/desktop-sessions/:token/upload', async (request, reply) => {
    const { session, node } = await resolveDesktopSessionOrThrow(request.params.token);
    request.storageTenantId = session.tenant_id;
    assertNodeNotLockedByAnother(node, { email: session.user_email });

    let fileBuffer = null;
    if (Buffer.isBuffer(request.body)) {
      const ct = String(request.headers['content-type'] || '').toLowerCase();
      if (ct.includes('multipart/form-data')) {
        const parsed = parseMultipartFormBuffer(request.body, request.headers['content-type']);
        fileBuffer = parsed.filePart?.buffer || null;
      } else {
        fileBuffer = request.body;
      }
    } else if (typeof request.body === 'string') {
      fileBuffer = Buffer.from(request.body, 'utf8');
    }

    if (!fileBuffer || fileBuffer.length === 0) {
      return reply.code(400).send({ error: 'EMPTY_FILE', message: 'Nenhum dado recebido para sincronização.' });
    }
    if (fileBuffer.length > 100 * 1024 * 1024) {
      return reply.code(413).send({ error: 'FILE_TOO_LARGE', message: 'O arquivo excede o limite de 100 MB.' });
    }
    assertAllowedFileType(node.name, node.mime_type || inferMimeType(node.name), fileBuffer);

    const sha256Hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const nowIso = new Date().toISOString();
    if (node.sha256_hash && node.sha256_hash === sha256Hash) {
      const updated = await storageRepo.updateDesktopEditSession(session.id, {
        status: 'opened',
        lastSyncedAt: nowIso,
      });
      return {
        ok: true,
        unchanged: true,
        version: Number(node.current_version || 1),
        sizeBytes: fileBuffer.length,
        sha256Hash,
        syncCount: Number(updated?.sync_count ?? session.sync_count ?? 0),
        syncedAt: nowIso,
      };
    }

    const oldSize = Number(node.size_bytes || 0);
    const deltaBytes = fileBuffer.length - oldSize;
    if (deltaBytes > 0) {
      await storageRepo.reserveQuota(session.tenant_id, deltaBytes);
    }

    const { conn, driver } = await getConfiguredDriverOrThrow(session.tenant_id);
    const targetKey = node.storage_key || node.virtual_path;
    resolveSafeVaultPath(conn.root_path || '/', targetKey);

    try {
      await driver.writeFile(targetKey, fileBuffer);
    } catch (writeErr) {
      if (deltaBytes > 0) {
        await storageRepo.releaseQuota(session.tenant_id, deltaBytes);
      }
      throw writeErr;
    }

    if (deltaBytes < 0) {
      await storageRepo.releaseQuota(session.tenant_id, Math.abs(deltaBytes));
    }

    const nextVersion = Number(node.current_version || 1) + 1;
    const versionKey = `/.nexus_versions/${node.id}/v${nextVersion}_${node.name}`;
    try {
      await driver.writeFile(versionKey, fileBuffer);
    } catch {
      /* ignore snapshot failure */
    }

    await recordVersion(driver, session.tenant_id, node.id, {
      storageKey: versionKey,
      sizeBytes: fileBuffer.length,
      sha256Hash,
      uploadedByEmail: session.user_email,
      comment: 'Sincronização automática Desktop (Agente Nexus)',
    });

    await storageRepo.updateNode(session.tenant_id, node.id, {
      sizeBytes: fileBuffer.length,
      sha256Hash,
      currentVersion: nextVersion,
      updatedByEmail: session.user_email,
    });

    // Planilha editada no Excel: atualiza também a cópia usada pelo editor web,
    // senão o Nexus Sheets mostraria a versão antiga e a sobrescreveria.
    await syncSheetSessionFromBinary(session.tenant_id, node, fileBuffer, session.user_email);

    // Mantém lock e renova expiração da sessão por mais 4h
    await storageRepo.lockNode(session.tenant_id, node.id, session.user_email);
    const nextExpiry = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
    const updatedSession = await storageRepo.updateDesktopEditSession(session.id, {
      status: 'opened',
      incrementSync: true,
      lastVersion: nextVersion,
      lastSyncedAt: nowIso,
      expiresAt: nextExpiry,
    });

    await recordStorageAudit(
      session.tenant_id,
      { email: session.user_email, role: session.user_role, name: session.user_name },
      {
        action: 'STORAGE_DESKTOP_SYNC_SAVED',
        resourceType: 'storage_node',
        resourceId: node.id,
        payload: {
          sessionId: session.id,
          fileName: node.name,
          version: nextVersion,
          sizeBytes: fileBuffer.length,
          sha256Hash,
          source: 'NexusAgent-DesktopSync',
        },
      },
    );

    await emitStorageRealtimeEvent(session.tenant_id, 'storage.node.synced', {
      nodeId: node.id,
      fileName: node.name,
      version: nextVersion,
      sizeBytes: fileBuffer.length,
      syncedByEmail: session.user_email,
      syncedAt: nowIso,
      action: 'saved',
    });

    return {
      ok: true,
      unchanged: false,
      version: nextVersion,
      sizeBytes: fileBuffer.length,
      sha256Hash,
      syncCount: Number(updatedSession?.sync_count ?? 1),
      syncedAt: nowIso,
    };
  });

  app.post('/api/v1/storage/desktop-sessions/:token/heartbeat', async (request) => {
    const { session, node } = await resolveDesktopSessionOrThrow(request.params.token);
    const nextExpiry = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
    await storageRepo.updateDesktopEditSession(session.id, { expiresAt: nextExpiry });
    // Só reaplica o bloqueio se ele caiu (evita gravar no registro de mudanças a cada heartbeat)
    if (!node.locked_by_email) {
      await storageRepo.lockNode(session.tenant_id, node.id, session.user_email);
    }
    return { ok: true, status: session.status, expiresAt: nextExpiry };
  });

  app.post('/api/v1/storage/desktop-sessions/:token/close', async (request) => {
    const { session, node } = await resolveDesktopSessionOrThrow(request.params.token, { allowClosed: true });
    if (session.closed_at || session.status === 'closed') {
      return { ok: true, status: 'closed', alreadyClosed: true, unlocked: false };
    }

    let unlocked = false;
    if (
      node &&
      !node.is_trashed &&
      node.locked_by_email &&
      String(node.locked_by_email).toLowerCase() === String(session.user_email).toLowerCase()
    ) {
      await storageRepo.unlockNode(session.tenant_id, node.id, session.user_email, { force: true });
      unlocked = true;
    }

    const closedAt = new Date().toISOString();
    await storageRepo.updateDesktopEditSession(session.id, {
      status: 'closed',
      closedAt,
    });

    await recordStorageAudit(
      session.tenant_id,
      { email: session.user_email, role: session.user_role, name: session.user_name },
      {
        action: 'STORAGE_DESKTOP_SESSION_CLOSED',
        resourceType: 'storage_node',
        resourceId: session.node_id,
        payload: {
          sessionId: session.id,
          fileName: node?.name || null,
          unlocked,
          syncCount: Number(session.sync_count || 0),
          lastVersion: Number(session.last_version || 1),
        },
      },
    );

    await emitStorageRealtimeEvent(session.tenant_id, 'storage.node.synced', {
      nodeId: session.node_id,
      fileName: node?.name || null,
      version: Number(session.last_version || node?.current_version || 1),
      syncedByEmail: session.user_email,
      syncedAt: closedAt,
      action: 'closed',
    });

    return {
      ok: true,
      status: 'closed',
      unlocked,
      syncCount: Number(session.sync_count || 0),
      lastVersion: Number(session.last_version || 1),
    };
  });

  // ---------------------------------------------------------------------------
  // 7. NEXUS SHEETS LIVE (PLANILHAS COLABORATIVAS EM TEMPO REAL)
  // ---------------------------------------------------------------------------
  app.post('/api/v1/storage/sheets', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const rawName = body.name || 'Nova-Planilha.xlsx';
    const cleanName = validateSafeSingleName(rawName, 'Nome da planilha');
    const parentId = body.parentId || null;

    let parentNode = null;
    if (parentId) {
      parentNode = await storageRepo.getNodeById(user.tenantId, parentId);
      if (!parentNode || parentNode.is_trashed) {
        return reply.code(404).send({ error: 'PARENT_NOT_FOUND', message: 'Pasta pai não encontrada.' });
      }
    }

    const parentAccess = await resolveEffectiveNodeAccess(user.tenantId, user, parentNode);
    if (!canAccessLevelPerform(parentAccess, 'create', { user, node: parentNode })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para criar planilha nesta pasta.' });
    }

    const parentPath = parentNode ? parentNode.virtual_path : '/';
    const virtualPath = normalizeVirtualVaultPath(
      parentPath === '/' ? `/${cleanName}` : `${parentPath}/${cleanName}`,
    );

    const existing = await storageRepo.getNodeByPath(user.tenantId, virtualPath);
    if (existing) {
      return reply.code(409).send({ error: 'PATH_ALREADY_EXISTS', message: 'Já existe uma planilha com este nome.' });
    }

    const tabs = normalizeWorkbookTabs(body.tabs || body.sheets);
    const binaryBuf = serializeWorkbookToBinary(tabs, cleanName);
    const sha256Hash = crypto.createHash('sha256').update(binaryBuf).digest('hex');

    await storageRepo.reserveQuota(user.tenantId, binaryBuf.length);
    const { conn, driver } = await getConfiguredDriverOrThrow(user.tenantId);
    resolveSafeVaultPath(conn.root_path || '/', virtualPath);

    try {
      await driver.writeFile(virtualPath, binaryBuf);
    } catch (writeErr) {
      await storageRepo.releaseQuota(user.tenantId, binaryBuf.length);
      throw writeErr;
    }

    const createdNode = await storageRepo.createNode(user.tenantId, {
      parentId: parentNode ? parentNode.id : null,
      name: cleanName,
      virtualPath,
      storageKey: virtualPath,
      nodeType: 'spreadsheet',
      mimeType: inferMimeType(cleanName),
      sizeBytes: binaryBuf.length,
      sha256Hash,
      currentVersion: 1,
      departmentScope: parentNode?.department_scope || null,
      createdByEmail: user.email,
    });

    const v1Key = `/.nexus_versions/${createdNode.id}/v1_${createdNode.name}`;
    try {
      await driver.writeFile(v1Key, binaryBuf);
    } catch {
      /* ignore */
    }
    await recordVersion(driver, user.tenantId, createdNode.id, {
      storageKey: v1Key,
      sizeBytes: binaryBuf.length,
      sha256Hash,
      uploadedByEmail: user.email,
    });

    await storageRepo.upsertSheetSession(user.tenantId, createdNode.id, {
      workbookJson: { sheets: tabs, tabs },
      lastSavedByEmail: user.email,
      force: true,
    });

    await recordStorageAudit(user.tenantId, user, {
      action: 'STORAGE_SHEET_CREATED',
      resourceType: 'storage_node',
      resourceId: createdNode.id,
      payload: { name: cleanName, virtualPath, sizeBytes: binaryBuf.length },
    });

    const serialized = serializeNode(createdNode, 'full_control');
    return reply.code(201).send({
      id: createdNode.id,
      rev: 1,
      name: createdNode.name,
      sheets: tabs,
      tabs,
      node: serialized,
      sheet: { id: createdNode.id, rev: 1, name: createdNode.name, sheets: tabs, tabs },
    });
  });

  app.get('/api/v1/storage/sheets/:id', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Planilha não encontrada.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'preview', { user, node })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar esta planilha.' });
    }

    let session = await storageRepo.getSheetSession(user.tenantId, node.id);
    let tabs;
    let rev = 1;

    if (session && session.workbook_json) {
      const rawTabs = session.workbook_json.sheets || session.workbook_json.tabs || [];
      tabs = normalizeWorkbookTabs(rawTabs);
      rev = Number(session.rev ?? session.revision ?? 1);
    } else {
      const { driver } = await getConfiguredDriverOrThrow(user.tenantId);
      const readRes = await driver.readFile(node.storage_key || node.virtual_path);
      tabs = parseBinaryToWorkbookTabs(readRes.buffer, node.name);
      session = await storageRepo.upsertSheetSession(user.tenantId, node.id, {
        workbookJson: { sheets: tabs, tabs },
        lastSavedByEmail: user.email,
        force: true,
      });
      rev = Number(session.rev ?? session.revision ?? 1);
    }

    return {
      id: node.id,
      name: node.name,
      virtualPath: node.virtual_path,
      rev,
      revision: rev,
      effectiveAccess: access,
      lockedByEmail: node.locked_by_email || null,
      sheets: tabs,
      tabs,
    };
  });

  async function commitSheetSave({ tenantId, node, user, incomingTabs, expectedRev, isAutoSave = false }) {
    assertNodeNotLockedByAnother(node, user);

    let session = await storageRepo.getSheetSession(tenantId, node.id);
    if (!session) {
      const { driver } = await getConfiguredDriverOrThrow(tenantId);
      const readRes = await driver.readFile(node.storage_key || node.virtual_path);
      const parsedTabs = parseBinaryToWorkbookTabs(readRes.buffer, node.name);
      session = await storageRepo.upsertSheetSession(tenantId, node.id, {
        workbookJson: { sheets: parsedTabs, tabs: parsedTabs },
        lastSavedByEmail: user.email,
        force: true,
      });
    }

    const currentRev = Number(session.rev ?? session.revision ?? 1);
    if (expectedRev !== undefined && expectedRev !== null && Number(expectedRev) !== currentRev) {
      const err = new Error(`Conflito de revisão da planilha (esperado ${expectedRev}, atual ${currentRev}).`);
      err.code = 'SHEET_REV_CONFLICT';
      err.statusCode = 409;
      throw err;
    }

    const oldTabs = session.workbook_json?.sheets || session.workbook_json?.tabs || [];
    const evaluatedTabs = normalizeWorkbookTabs(incomingTabs);
    const cellDiffs = diffWorkbookCells(oldTabs, evaluatedTabs);

    const binaryBuf = serializeWorkbookToBinary(evaluatedTabs, node.name);
    const sha256Hash = crypto.createHash('sha256').update(binaryBuf).digest('hex');

    const oldSize = Number(node.size_bytes ?? 0);
    const delta = binaryBuf.length - oldSize;
    if (delta > 0) await storageRepo.reserveQuota(tenantId, delta);

    const { driver } = await getConfiguredDriverOrThrow(tenantId);
    const nextVer = Number(node.current_version ?? 1) + 1;
    const verKey = `/.nexus_versions/${node.id}/v${nextVer}_${node.name}`;

    try {
      await driver.writeFile(node.storage_key || node.virtual_path, binaryBuf);
      await driver.writeFile(verKey, binaryBuf);
    } catch (writeErr) {
      if (delta > 0) await storageRepo.releaseQuota(tenantId, delta);
      throw writeErr;
    }

    if (delta < 0) await storageRepo.releaseQuota(tenantId, Math.abs(delta));

    await recordVersion(driver, tenantId, node.id, {
      storageKey: verKey,
      sizeBytes: binaryBuf.length,
      sha256Hash,
      uploadedByEmail: user.email,
    });

    await storageRepo.updateNode(tenantId, node.id, {
      sizeBytes: binaryBuf.length,
      sha256Hash,
      currentVersion: nextVer,
    });

    const updatedSession = await storageRepo.upsertSheetSession(tenantId, node.id, {
      workbookJson: { sheets: evaluatedTabs, tabs: evaluatedTabs },
      expectedRev: currentRev,
      lastSavedByEmail: user.email,
      force: true,
    });
    const nextRev = Number(updatedSession.rev ?? currentRev + 1);

    if (cellDiffs.length > 0) {
      await storageRepo.appendSheetCellHistory(
        tenantId,
        node.id,
        cellDiffs.map((diff) => ({
          rev: nextRev,
          tabName: diff.tabName,
          cellRef: diff.cellRef,
          oldValue: diff.oldValue,
          newValue: diff.newValue,
          oldFormula: diff.oldFormula,
          newFormula: diff.newFormula,
          actorEmail: user.email,
          actorName: user.name || user.email,
        })),
      );
    }

    await recordStorageAudit(tenantId, user, {
      action: isAutoSave ? 'STORAGE_SHEET_AUTOSAVED' : 'STORAGE_SHEET_SAVED',
      resourceType: 'storage_node',
      resourceId: node.id,
      payload: {
        rev: nextRev,
        version: nextVer,
        changedCellsCount: cellDiffs.length,
      },
    });

    return {
      id: node.id,
      rev: nextRev,
      revision: nextRev,
      version: nextVer,
      savedAt: updatedSession.updated_at || new Date().toISOString(),
      sheets: evaluatedTabs,
      tabs: evaluatedTabs,
    };
  }

  app.post('/api/v1/storage/sheets/:id/save', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:write');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Planilha não encontrada.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'write', { user, node })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para salvar alterações nesta planilha.' });
    }

    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const incomingTabs = body.tabs || body.sheets || [];
    const saved = await commitSheetSave({
      tenantId: user.tenantId,
      node,
      user,
      incomingTabs,
      expectedRev: body.expectedRev,
      isAutoSave: false,
    });

    return saved;
  });

  app.get('/api/v1/storage/sheets/:id/export', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const format = String(request.query?.format || 'xlsx').toLowerCase().trim();
    if (!['xlsx', 'csv', 'nexusheet'].includes(format)) {
      return reply.code(400).send({
        error: 'INVALID_EXPORT_FORMAT',
        message: "Formato de exportação inválido (use 'xlsx' ou 'csv').",
      });
    }

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Planilha não encontrada.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'download', { user, node })) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Permissão insuficiente para exportar/baixar esta planilha.',
      });
    }

    let session = await storageRepo.getSheetSession(user.tenantId, node.id);
    let tabs;
    if (session?.workbook_json) {
      tabs = normalizeWorkbookTabs(session.workbook_json.sheets || session.workbook_json.tabs);
    } else {
      const { driver } = await getConfiguredDriverOrThrow(user.tenantId);
      const readRes = await driver.readFile(node.storage_key || node.virtual_path);
      tabs = parseBinaryToWorkbookTabs(readRes.buffer, node.name);
    }

    const baseName = node.name.replace(/\.(xlsx|csv|nexusheet)$/i, '');
    if (format === 'csv') {
      const csvText = exportTabsToCsvString(tabs);
      reply.code(200);
      reply.header('content-type', 'text/csv; charset=utf-8');
      reply.header('content-disposition', `attachment; filename="${encodeURIComponent(`${baseName}.csv`)}"`);
      return reply.send(csvText);
    }

    const outBuf = serializeWorkbookToBinary(tabs, `${baseName}.${format}`);
    reply.code(200);
    reply.header(
      'content-type',
      format === 'xlsx'
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'application/json; charset=utf-8',
    );
    reply.header('content-disposition', `attachment; filename="${encodeURIComponent(`${baseName}.${format}`)}"`);
    return reply.send(outBuf);
  });

  app.get('/api/v1/storage/sheets/:id/history', async (request, reply) => {
    const user = authenticateStorageUser(request);
    requireGlobalCapability(user, 'cloud:read');

    const node = await storageRepo.getNodeById(user.tenantId, request.params.id);
    if (!node) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Planilha não encontrada.' });
    }

    const access = await resolveEffectiveNodeAccess(user.tenantId, user, node);
    if (!canAccessLevelPerform(access, 'preview', { user, node })) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Sem permissão para ver histórico desta planilha.' });
    }

    const history = await storageRepo.listSheetCellHistory(user.tenantId, node.id, {
      cellRef: request.query?.cellRef,
      limit: Number(request.query?.limit || 100),
    });

    // Return chronological ascending so latest entry is last, while keeping all fields
    const chronological = [...history].reverse().map((h) => ({
      ...h,
      tabName: h.tab_name || h.tabName,
      cellRef: h.cell_ref || h.cellRef,
      oldValue: h.old_value ?? h.oldValue,
      newValue: h.new_value ?? h.newValue,
      oldFormula: h.old_formula ?? h.oldFormula,
      newFormula: h.new_formula ?? h.newFormula,
      actorEmail: h.actor_email || h.actorEmail,
      actorName: h.actor_name || h.actorName,
      createdAt: h.created_at || h.createdAt,
    }));

    return {
      nodeId: node.id,
      history: chronological,
      items: chronological,
    };
  });

  // ---------------------------------------------------------------------------
  // 8. ROTAS INTERNAS M2M (CHAMADOS, TERMOS E WEBSOCKET SHEETS)
  // ---------------------------------------------------------------------------
  app.post('/internal/storage/archive', async (request, reply) => {
    const rawBody = JSON.stringify(request.body || {});
    const valid = verifyInternalEvent(request.headers, rawBody);
    if (!valid) {
      return reply.code(401).send({ error: 'INTERNAL_AUTH_FAILED', message: 'Assinatura M2M inválida.' });
    }

    const { tenantId, actor, folderSegments = [], files = [] } = request.body || {};
    request.storageTenantId = tenantId;
    if (!tenantId || !actor) {
      return reply.code(400).send({ error: 'INVALID_ARCHIVE_PAYLOAD', message: 'tenantId e actor obrigatórios.' });
    }
    assertZeroKnowledgeAllowed(actor, 'Archive VPS');

    const { conn, driver } = await getConfiguredDriverOrThrow(tenantId);

    // Ensure folder hierarchy exists
    let currentParentId = null;
    let currentPath = '';
    for (const seg of folderSegments) {
      const cleanSeg = validateSafeSingleName(seg, 'Segmento de pasta');
      currentPath = normalizeVirtualVaultPath(`${currentPath}/${cleanSeg}`);
      resolveSafeVaultPath(conn.root_path || '/', currentPath);
      await driver.mkdir(currentPath);

      let folderNode = await storageRepo.getNodeByPath(tenantId, currentPath);
      if (!folderNode) {
        folderNode = await storageRepo.createNode(tenantId, {
          parentId: currentParentId,
          name: cleanSeg,
          virtualPath: currentPath,
          storageKey: currentPath,
          nodeType: 'folder',
          mimeType: 'inode/directory',
          sizeBytes: 0,
          departmentScope: 'TI',
          createdByEmail: actor.email,
        });
        if (currentPath === '/Cofre-TI-Infra' || currentPath === '/Chamados') {
          await storageRepo.upsertNodeAcl(tenantId, folderNode.id, {
            targetType: 'role',
            targetValue: 'collaborator',
            accessLevel: 'none',
            grantedByEmail: actor.email,
          });
        }
      }
      currentParentId = folderNode.id;
    }

    const archivedNodes = [];
    for (const item of files) {
      const cleanFileName = validateSafeSingleName(item.name, 'Arquivo de arquivamento');
      const buf = item.contentBase64
        ? Buffer.from(String(item.contentBase64), 'base64')
        : Buffer.from(String(item.contentText || ''), 'utf8');
      const mimeType = inferMimeType(cleanFileName, item.mimeType);
      const sha256Hash = crypto.createHash('sha256').update(buf).digest('hex');
      const fileVirtualPath = normalizeVirtualVaultPath(`${currentPath}/${cleanFileName}`);

      const existing = await storageRepo.getNodeByPath(tenantId, fileVirtualPath);
      if (existing) {
        const oldSize = Number(existing.size_bytes ?? 0);
        const delta = buf.length - oldSize;
        if (delta > 0) await storageRepo.reserveQuota(tenantId, delta);
        const nextVer = Number(existing.current_version ?? 1) + 1;
        const verKey = `/.nexus_versions/${existing.id}/v${nextVer}_${existing.name}`;
        await driver.writeFile(fileVirtualPath, buf);
        await driver.writeFile(verKey, buf);
        if (delta < 0) await storageRepo.releaseQuota(tenantId, Math.abs(delta));
        await recordVersion(driver, tenantId, existing.id, {
          storageKey: verKey,
          sizeBytes: buf.length,
          sha256Hash,
          uploadedByEmail: actor.email,
        });
        const updated = await storageRepo.updateNode(tenantId, existing.id, {
          sizeBytes: buf.length,
          sha256Hash,
          mimeType,
          currentVersion: nextVer,
        });
        archivedNodes.push(serializeNode(updated, 'full_control'));
      } else {
        await storageRepo.reserveQuota(tenantId, buf.length);
        try {
          await driver.writeFile(fileVirtualPath, buf);
        } catch (wErr) {
          await storageRepo.releaseQuota(tenantId, buf.length);
          throw wErr;
        }
        const created = await storageRepo.createNode(tenantId, {
          parentId: currentParentId,
          name: cleanFileName,
          virtualPath: fileVirtualPath,
          storageKey: fileVirtualPath,
          nodeType: 'file',
          mimeType,
          sizeBytes: buf.length,
          sha256Hash,
          currentVersion: 1,
          departmentScope: 'TI',
          createdByEmail: actor.email,
        });
        const v1Key = `/.nexus_versions/${created.id}/v1_${created.name}`;
        try {
          await driver.writeFile(v1Key, buf);
        } catch {
          /* ignore */
        }
        await recordVersion(driver, tenantId, created.id, {
          storageKey: v1Key,
          sizeBytes: buf.length,
          sha256Hash,
          uploadedByEmail: actor.email,
        });
        archivedNodes.push(serializeNode(created, 'full_control'));
      }
    }

    return {
      ok: true,
      archived: true,
      folderPath: `${currentPath}/`,
      virtualPath: archivedNodes[0]?.virtualPath || `${currentPath}/`,
      nodeId: archivedNodes[0]?.id || null,
      files: archivedNodes.map((n) => n.name),
      nodes: archivedNodes,
    };
  });

  app.post('/internal/storage/sheets/autosave', async (request, reply) => {
    const rawBody = JSON.stringify(request.body || {});
    const valid = verifyInternalEvent(request.headers, rawBody);
    if (!valid) {
      return reply.code(401).send({ error: 'INTERNAL_AUTH_FAILED', message: 'Assinatura M2M inválida.' });
    }

    const { tenantId, fileId, user, tabs, cellHistoryEntries = [] } = request.body || {};
    request.storageTenantId = tenantId;
    const node = await storageRepo.getNodeById(tenantId, fileId);
    if (!node || node.is_trashed) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Planilha não encontrada.' });
    }

    // Arquivo em edição no PC (check-out): a edição web não pode sobrescrever
    const lockedBy = node.locked_by_email || node.lockedByEmail || null;
    if (lockedBy && String(lockedBy).toLowerCase() !== String(user?.email || '').toLowerCase()) {
      return reply.code(423).send({
        error: 'NODE_LOCKED',
        message: `Planilha bloqueada para edição por ${lockedBy}.`,
        lockedByEmail: lockedBy,
      });
    }

    // A sala do editor web parte de uma revisão; se a planilha mudou por
    // outro caminho (Excel no PC, upload, restauração, "Salvar"), a sala está
    // desatualizada e deve recarregar em vez de apagar a mudança.
    const baseRev = Number(request.body?.rev);
    if (Number.isFinite(baseRev) && baseRev > 0) {
      const currentSession = await storageRepo.getSheetSession(tenantId, node.id);
      const currentRev = Number(currentSession?.rev ?? currentSession?.revision ?? 0);
      if (currentSession && currentRev > baseRev) {
        return reply.code(409).send({
          error: 'SHEET_REV_CONFLICT',
          message: 'A planilha foi alterada por outro caminho; recarregue antes de salvar.',
          currentRev,
        });
      }
    }

    // Record explicit per-actor history entries if supplied by WS hub
    if (Array.isArray(cellHistoryEntries) && cellHistoryEntries.length > 0) {
      await storageRepo.appendSheetCellHistory(
        tenantId,
        node.id,
        cellHistoryEntries.map((h) => ({
          rev: Number(request.body?.rev || 1),
          tabName: h.tabName || 'Planilha1',
          cellRef: h.cellRef,
          oldValue: h.oldValue,
          newValue: h.newValue,
          oldFormula: h.oldFormula,
          newFormula: h.newFormula,
          actorEmail: h.actorEmail || user?.email,
          actorName: h.actorName || user?.name || user?.email,
        })),
      );
    }

    const evaluatedTabs = normalizeWorkbookTabs(tabs);
    const binaryBuf = serializeWorkbookToBinary(evaluatedTabs, node.name);
    const sha256Hash = crypto.createHash('sha256').update(binaryBuf).digest('hex');

    const oldSize = Number(node.size_bytes ?? 0);
    const delta = binaryBuf.length - oldSize;
    if (delta > 0) await storageRepo.reserveQuota(tenantId, delta);

    const { driver } = await getConfiguredDriverOrThrow(tenantId);
    const nextVer = Number(node.current_version ?? 1) + 1;
    const verKey = `/.nexus_versions/${node.id}/v${nextVer}_${node.name}`;

    try {
      await driver.writeFile(node.storage_key || node.virtual_path, binaryBuf);
      await driver.writeFile(verKey, binaryBuf);
    } catch (writeErr) {
      if (delta > 0) await storageRepo.releaseQuota(tenantId, delta);
      throw writeErr;
    }

    if (delta < 0) await storageRepo.releaseQuota(tenantId, Math.abs(delta));

    await recordVersion(driver, tenantId, node.id, {
      storageKey: verKey,
      sizeBytes: binaryBuf.length,
      sha256Hash,
      uploadedByEmail: user?.email || 'ws-autosave@nexus.local',
    });

    await storageRepo.updateNode(tenantId, node.id, {
      sizeBytes: binaryBuf.length,
      sha256Hash,
      currentVersion: nextVer,
    });

    const savedSession = await storageRepo.upsertSheetSession(tenantId, node.id, {
      workbookJson: { sheets: evaluatedTabs, tabs: evaluatedTabs },
      lastSavedByEmail: user?.email || 'ws-autosave@nexus.local',
      force: true,
    });

    return {
      ok: true,
      fileId: node.id,
      rev: Number(savedSession.rev ?? 2),
      version: nextVer,
      savedAt: savedSession.updated_at || new Date().toISOString(),
    };
  });

  return app;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT || 8005);
  const host = process.env.HOST || '0.0.0.0';
  buildStorageService({ logger: true }).then((app) =>
    app.listen({ port, host }).then(() => {
      console.log(`[service-storage] Online em http://${host}:${port}`);
    }),
  );
}
