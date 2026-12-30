// services/api-gateway/src/syncDevices.js
// =============================================================================
// Computadores que sincronizam o Nexus Cloud Vault
// =============================================================================
// Cada computador tem um token de longa duração (só o hash fica guardado),
// trocado por tokens de acesso de 1 h que só abrem o cofre. A própria pessoa ou
// um gestor desconecta o computador, com a opção de apagar a cópia local.
//
// Conexão com um clique: a sessão do portal gera um código de uso único que
// chega ao Nexus Agent pelo link nexusvault://connect. O agente mostra de quem
// é a conta, a pessoa confirma e só então o código vira o token do computador.
// =============================================================================

import crypto from 'node:crypto';
import { authRepo, complianceRepo, matchTenant, syncDevicesRepo, syncPairingsRepo } from '../../shared/db.js';
import { publishDomainEvent } from '../../shared/eventBus.js';
import { ROLE_HIERARCHY, sanitizeText, signJwt, verifyJwt } from '../../shared/security.js';

const ACCESS_TTL_SECONDS = 3600;
const PAIRING_TTL_SECONDS = 120;
const MAX_DEVICES_PER_USER = 10;
const STATE_CACHE_MS = 30_000;
const REFRESH_RE = /^nsd_[A-Za-z0-9_-]{40,64}$/;
const PAIRING_RE = /^nsp_[A-Za-z0-9_-]{40,64}$/;
const FLEET_ROLES = ['owner', 'admin', 'manager'];
const REPORTED_STATES = new Set(['up_to_date', 'syncing', 'paused', 'attention', 'folder_missing', 'stopped']);

const hashSecret = (raw) => crypto.createHash('sha256').update(String(raw), 'utf8').digest('hex');
const newSecret = (prefix) => `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
const rankOf = (role) => ROLE_HIERARCHY[String(role || '').toLowerCase()] ?? 0;
const isFleetManager = (claims) => FLEET_ROLES.includes(String(claims.role || '').toLowerCase());
const bodyOf = (request) => (request.body && typeof request.body === 'object' ? request.body : {});
const ipOf = (request) => String(request.ip || '').slice(0, 64) || null;
const perMinute = (max) => ({ config: { rateLimit: { max, timeWindow: '1 minute' } } });

function publicSyncDevice(d) {
  return {
    id: d.id,
    name: d.name,
    platform: d.platform,
    userEmail: d.user_email,
    createdAt: d.created_at,
    lastSeenAt: d.last_seen_at,
    lastIp: d.last_ip,
    status: d.status ? { ...d.status, reportedAt: d.status_at } : null,
    revokedAt: d.revoked_at,
    revokedByEmail: d.revoked_by_email,
    wipeRequestedAt: d.wipe_requested_at,
    wipeRequestedByEmail: d.wipe_requested_by_email,
    wipedAt: d.wiped_at,
    active: !d.revoked_at,
  };
}

// O relatório vem de fora: só passa o que o painel usa, com tamanho limitado.
// Nome de arquivo não faz parte dele de propósito.
function cleanStatus(body) {
  const count = (value) => {
    const n = Math.trunc(Number(value));
    return Number.isFinite(n) && n > 0 ? Math.min(n, 1_000_000_000) : 0;
  };
  const issues = {};
  for (const [kind, value] of Object.entries(body.issues && typeof body.issues === 'object' ? body.issues : {}).slice(0, 20)) {
    if (/^[a-z_]{1,40}$/.test(kind) && count(value) > 0) issues[kind] = count(value);
  }
  const lastSync = Date.parse(body.lastSyncAt || '');
  return {
    state: REPORTED_STATES.has(body.state) ? body.state : 'attention',
    version: /^[0-9A-Za-z.+-]{1,32}$/.test(String(body.version || '')) ? String(body.version) : null,
    items: count(body.items),
    pending: count(body.pending),
    issues,
    lastSyncAt: Number.isFinite(lastSync) ? new Date(lastSync).toISOString() : null,
  };
}

async function audit(tenantId, actor, action, device, extra = {}) {
  try {
    await complianceRepo.appendAuditLog(tenantId, {
      actorEmail: actor.email,
      actorRole: actor.role,
      action,
      resourceType: 'sync_device',
      resourceId: device.id,
      payload: { name: device.name, platform: device.platform, userEmail: device.user_email, ...extra },
    });
  } catch {
    /* auditoria é melhor esforço aqui */
  }
}

export function registerSyncDevices(app) {
  // Consultado a cada chamada do cliente de sync: evita ir ao banco toda hora
  const stateCache = new Map(); // deviceId -> { revoked, expiresAt }

  async function isRevoked(tenantId, deviceId) {
    if (!deviceId) return true;
    const hit = stateCache.get(deviceId);
    if (hit && hit.expiresAt > Date.now()) return hit.revoked;
    const device = await syncDevicesRepo.getById(tenantId, deviceId);
    // Conta bloqueada ou excluída também corta aqui, sem esperar o token de 1 h vencer
    const revoked = !device || Boolean(device.revoked_at) || !(await activeUser(device));
    stateCache.set(deviceId, { revoked, expiresAt: Date.now() + STATE_CACHE_MS });
    return revoked;
  }

  // Encerra o acesso já: o token de 1 h deixa de valer e a conexão de avisos
  // cai, então o computador descobre em segundos, não na próxima consulta.
  async function revokeDevice(device, { byEmail, wipe = false }) {
    const revoked = await syncDevicesRepo.revoke(device.tenant_id, device.id, { revokedByEmail: byEmail, wipe });
    stateCache.set(device.id, { revoked: true, expiresAt: Date.now() + STATE_CACHE_MS });
    await publishDomainEvent('sync.device.revoked', device.tenant_id, { deviceId: device.id });
    return revoked || device;
  }

  /** Conta bloqueada ou excluída no painel: os computadores da pessoa saem agora. */
  async function disconnectUser(tenantId, userEmail, actor) {
    const devices = await syncDevicesRepo.list(tenantId, { userEmail });
    for (const device of devices.filter((d) => !d.revoked_at)) {
      await revokeDevice(device, { byEmail: actor.email });
      await audit(tenantId, actor, 'SYNC_DEVICE_REVOKED', device, { via: 'account' });
    }
  }

  const refuse = (request, reply, status, error, message, extra = {}) =>
    reply.code(status).send({ error, message, ...extra, requestId: request.correlationId });

  // ---------------------------------------------------------------------------
  // O token do computador só abre o cofre, os avisos em tempo real e o próprio
  // relatório de situação. E deixa de valer na hora em que ele é desconectado.
  // ---------------------------------------------------------------------------
  app.addHook('onRequest', async (request, reply) => {
    const auth = request.headers.authorization;
    if (!auth || !/^Bearer\s+/i.test(String(auth))) return undefined;
    let claims;
    try {
      claims = verifyJwt(auth);
    } catch {
      return undefined; // a rota decide (401)
    }
    if (claims.scope !== 'cloud-sync') return undefined;
    const urlPath = String(request.raw.url || '').split('?')[0];
    const allowed =
      urlPath === '/api/v1/storage' ||
      urlPath.startsWith('/api/v1/storage/') ||
      urlPath === '/api/v1/auth/sync-devices/status' ||
      urlPath === '/ws/nexusdesk';
    if (!allowed) {
      return refuse(request, reply, 403, 'SCOPE_NOT_ALLOWED', 'O token do computador só dá acesso aos arquivos do cofre.');
    }
    let revoked;
    try {
      revoked = await isRevoked(claims.tenantId, claims.deviceId);
    } catch (err) {
      // "Desconectado" é definitivo para o computador: uma falha do banco pede para tentar de novo
      request.log.error({ err }, 'Acesso do computador não conferido');
      reply.header('retry-after', '5');
      return refuse(request, reply, 503, 'TEMPORARILY_UNAVAILABLE', 'Não foi possível conferir o acesso deste computador agora. Tente de novo em instantes.');
    }
    if (revoked) {
      return refuse(request, reply, 401, 'DEVICE_REVOKED', 'Este computador foi desconectado da sincronização. Entre de novo para continuar.');
    }
    return undefined;
  });

  function requireHumanClaims(request, reply) {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      refuse(request, reply, 401, 'UNAUTHORIZED', err.message);
      return null;
    }
    if (claims.scope === 'cloud-sync') {
      refuse(request, reply, 403, 'SCOPE_NOT_ALLOWED', 'Use sua sessão normal para gerenciar computadores.');
      return null;
    }
    if (String(claims.role || '').toLowerCase() === 'superadmin' || claims.tenantId === 'nexus-master') {
      refuse(request, reply, 403, 'ZERO_KNOWLEDGE_RESTRICTED', 'Superadmin não sincroniza arquivos de clientes.');
      return null;
    }
    return claims;
  }

  async function hasRoomForAnother(tenantId, userEmail) {
    const mine = await syncDevicesRepo.list(tenantId, { userEmail });
    return mine.filter((d) => !d.revoked_at).length < MAX_DEVICES_PER_USER;
  }

  const TOO_MANY = `Você já tem ${MAX_DEVICES_PER_USER} computadores conectados. Desconecte um para adicionar outro.`;

  async function createDevice({ tenantId, userId, userEmail, roleCeiling, body, via }) {
    const refreshToken = newSecret('nsd_');
    const device = await syncDevicesRepo.create({
      tenantId,
      userId,
      userEmail,
      name: sanitizeText(body.name || 'Computador', 120) || 'Computador',
      platform: sanitizeText(body.platform || 'windows', 40) || 'windows',
      refreshTokenHash: hashSecret(refreshToken),
      roleCeiling,
    });
    await audit(tenantId, { email: userEmail, role: roleCeiling }, 'SYNC_DEVICE_REGISTERED', device, { via });
    // O token aparece uma única vez: o cliente guarda cifrado (DPAPI no Windows)
    return { deviceId: device.id, refreshToken, device: publicSyncDevice(device) };
  }

  /** Dono do computador ou do código, se a conta e a empresa continuam ativas. */
  async function activeUser({ tenant_id: tenantId, user_email: email }) {
    const user = await authRepo.findUserByEmail(email);
    return user && user.active && matchTenant(user.tenant_id, tenantId) ? user : null;
  }

  const isSuspended = (user) => Boolean(user.tenant_status && user.tenant_status !== 'active');

  // ---------------------------------------------------------------------------
  // Conectar
  // ---------------------------------------------------------------------------
  app.post('/api/v1/auth/sync-devices', perMinute(20), async (request, reply) => {
    const claims = requireHumanClaims(request, reply);
    if (!claims) return reply;
    if (!(await hasRoomForAnother(claims.tenantId, claims.email))) return refuse(request, reply, 409, 'TOO_MANY_DEVICES', TOO_MANY);
    const created = await createDevice({
      tenantId: claims.tenantId,
      userId: claims.sub,
      userEmail: claims.email,
      roleCeiling: claims.role,
      body: bodyOf(request),
      via: 'token',
    });
    return reply.code(201).send(created);
  });

  app.post('/api/v1/auth/sync-devices/pairing', perMinute(20), async (request, reply) => {
    const claims = requireHumanClaims(request, reply);
    if (!claims) return reply;
    if (!(await hasRoomForAnother(claims.tenantId, claims.email))) return refuse(request, reply, 409, 'TOO_MANY_DEVICES', TOO_MANY);
    const code = newSecret('nsp_');
    const pairing = await syncPairingsRepo.create({
      codeHash: hashSecret(code),
      tenantId: claims.tenantId,
      userId: claims.sub,
      userEmail: claims.email,
      roleCeiling: claims.role,
      ttlSeconds: PAIRING_TTL_SECONDS,
    });
    return reply.code(201).send({ code, expiresAt: pairing.expires_at, expiresInSeconds: PAIRING_TTL_SECONDS });
  });

  async function resolvePairing(request, reply, take) {
    const code = String(bodyOf(request).code || '').trim();
    const pairing = PAIRING_RE.test(code) ? await take(hashSecret(code)) : null;
    const user = pairing ? await activeUser(pairing) : null;
    if (!user || isSuspended(user)) {
      refuse(request, reply, 404, 'PAIRING_EXPIRED', 'O pedido de conexão expirou ou já foi usado. Clique em "Conectar este computador" de novo.');
      return null;
    }
    return { pairing, account: { name: user.name, email: user.email, company: user.tenant_name, tenantId: user.tenant_id } };
  }

  // O agente mostra de quem é a conta antes de a pessoa confirmar: um link mandado
  // por outra pessoa não conecta este computador ao cofre dela sem que se perceba.
  app.post('/api/v1/auth/sync-devices/pair/preview', perMinute(30), async (request, reply) => {
    const found = await resolvePairing(request, reply, (hash) => syncPairingsRepo.peek(hash));
    return found ? { account: found.account, expiresAt: found.pairing.expires_at } : reply;
  });

  app.post('/api/v1/auth/sync-devices/pair', perMinute(20), async (request, reply) => {
    const found = await resolvePairing(request, reply, (hash) => syncPairingsRepo.consume(hash));
    if (!found) return reply;
    const { pairing, account } = found;
    if (!(await hasRoomForAnother(pairing.tenant_id, pairing.user_email))) return refuse(request, reply, 409, 'TOO_MANY_DEVICES', TOO_MANY);
    const created = await createDevice({
      tenantId: pairing.tenant_id,
      userId: pairing.user_id,
      userEmail: pairing.user_email,
      roleCeiling: pairing.role_ceiling,
      body: bodyOf(request),
      via: 'pairing',
    });
    return reply.code(201).send({ ...created, account });
  });

  // ---------------------------------------------------------------------------
  // O computador fala por si (com o token de longa duração)
  // ---------------------------------------------------------------------------
  async function deviceFromBody(request) {
    const raw = String(bodyOf(request).refreshToken || '').trim();
    return REFRESH_RE.test(raw) ? syncDevicesRepo.getByRefreshHash(hashSecret(raw)) : undefined;
  }

  app.post('/api/v1/auth/sync-devices/token', perMinute(60), async (request, reply) => {
    const device = await deviceFromBody(request);
    if (device === undefined) return refuse(request, reply, 401, 'INVALID_REFRESH_TOKEN', 'Token do computador inválido.');
    if (!device || device.revoked_at) {
      return refuse(request, reply, 401, 'DEVICE_REVOKED', 'Este computador foi desconectado da sincronização. Entre de novo para continuar.', {
        wipe: Boolean(device?.wipe_requested_at && !device.wiped_at),
      });
    }
    const user = await activeUser(device);
    if (!user) {
      await revokeDevice(device, { byEmail: 'sistema@nexus.local' });
      return refuse(request, reply, 401, 'DEVICE_REVOKED', 'A conta deste computador não está mais ativa.', { wipe: false });
    }
    if (isSuspended(user)) {
      return refuse(request, reply, 403, 'TENANT_SUSPENDED', 'A assinatura corporativa desta empresa encontra-se suspensa.');
    }
    // Nunca mais poder do que no registro do computador; se o papel caiu, vale o novo
    const role = rankOf(device.role_ceiling) < rankOf(user.role) ? String(device.role_ceiling).toLowerCase() : user.role;
    if (!rankOf(role) || role === 'superadmin') {
      return refuse(request, reply, 403, 'ROLE_NOT_ALLOWED', 'Papel sem acesso à sincronização.');
    }
    const accessToken = signJwt(
      {
        sub: user.id,
        email: user.email,
        name: user.name,
        role,
        tenantId: user.tenant_id,
        department: user.department,
        scope: 'cloud-sync',
        deviceId: device.id,
        via: 'sync-device',
      },
      ACCESS_TTL_SECONDS,
    );
    await syncDevicesRepo.touch(device.id, { ip: ipOf(request) });
    return { accessToken, tokenType: 'Bearer', expiresIn: ACCESS_TTL_SECONDS, scope: 'cloud-sync', deviceId: device.id };
  });

  // Situação para o painel (o hook acima já barrou computador desconectado)
  app.post('/api/v1/auth/sync-devices/status', perMinute(30), async (request, reply) => {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      return refuse(request, reply, 401, 'UNAUTHORIZED', err.message);
    }
    if (claims.scope !== 'cloud-sync') {
      return refuse(request, reply, 403, 'SCOPE_NOT_ALLOWED', 'Só o próprio computador informa a situação dele.');
    }
    await syncDevicesRepo.reportStatus(claims.tenantId, claims.deviceId, cleanStatus(bodyOf(request)), { ip: ipOf(request) });
    return { ok: true };
  });

  // A pessoa desconectou pelo próprio computador
  app.post('/api/v1/auth/sync-devices/disconnect', perMinute(30), async (request, reply) => {
    const device = await deviceFromBody(request);
    if (!device) return refuse(request, reply, 401, 'INVALID_REFRESH_TOKEN', 'Token do computador inválido.');
    if (!device.revoked_at) {
      await revokeDevice(device, { byEmail: device.user_email });
      await audit(device.tenant_id, { email: device.user_email, role: device.role_ceiling }, 'SYNC_DEVICE_REVOKED', device, { via: 'computer' });
    }
    return { ok: true };
  });

  app.post('/api/v1/auth/sync-devices/wiped', perMinute(30), async (request, reply) => {
    const device = await deviceFromBody(request);
    if (!device) return refuse(request, reply, 401, 'INVALID_REFRESH_TOKEN', 'Token do computador inválido.');
    const wiped = await syncDevicesRepo.confirmWipe(device.id);
    if (wiped) await audit(device.tenant_id, { email: device.user_email, role: device.role_ceiling }, 'SYNC_DEVICE_WIPED', device);
    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // Ver e desconectar
  // ---------------------------------------------------------------------------
  app.get('/api/v1/auth/sync-devices', async (request, reply) => {
    const claims = requireHumanClaims(request, reply);
    if (!claims) return reply;
    const everyone = String(request.query?.all || '') === '1' && isFleetManager(claims);
    const devices = await syncDevicesRepo.list(claims.tenantId, everyone ? {} : { userEmail: claims.email });
    return { devices: devices.map(publicSyncDevice) };
  });

  // ?wipe=1: o computador também apaga a cópia local dos arquivos do cofre
  app.delete('/api/v1/auth/sync-devices/:id', async (request, reply) => {
    const claims = requireHumanClaims(request, reply);
    if (!claims) return reply;
    const device = await syncDevicesRepo.getById(claims.tenantId, request.params.id);
    if (!device) return refuse(request, reply, 404, 'DEVICE_NOT_FOUND', 'Computador não encontrado.');
    const isMine = String(device.user_email).toLowerCase() === String(claims.email || '').toLowerCase();
    if (!isMine && !isFleetManager(claims)) {
      return refuse(request, reply, 403, 'FORBIDDEN', 'Só a própria pessoa ou um gestor desconecta este computador.');
    }
    const wipe = String(request.query?.wipe || '') === '1';
    const revoked = await revokeDevice(device, { byEmail: claims.email, wipe });
    if (!device.revoked_at) await audit(claims.tenantId, claims, 'SYNC_DEVICE_REVOKED', device);
    if (wipe && !device.wipe_requested_at) await audit(claims.tenantId, claims, 'SYNC_DEVICE_WIPE_REQUESTED', device);
    return { ok: true, device: publicSyncDevice(revoked) };
  });

  return { disconnectUser };
}
