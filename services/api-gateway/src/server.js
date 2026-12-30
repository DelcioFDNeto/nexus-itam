// services/api-gateway/src/server.js
// =============================================================================
// NEXUS API GATEWAY & EDGE SECURITY (`api-gateway` — Porta 8000)
// =============================================================================
// Responsabilidades:
//  1. Terminação de Segurança: Helmet, CORS restritivo, Rate Limiting anti-abuso
//  2. Autenticação Stateless JWT (HS256) + Verificação de senha com Scrypt
//  3. Injeção de Assinatura Zero-Trust (`X-Gateway-Signature`) para microsserviços
//  4. Roteamento Reverso HTTP para as 4 APIs REST + Bridge WebSocket para API 5
//  5. Healthcheck distribuído (`/health`) e Catálogo OpenAPI 3.1 (`/docs`)
// =============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';

const UPSTREAM_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 128,
  maxFreeSockets: 32,
  scheduling: 'lifo',
  timeout: 65_000,
});

const UPSTREAM_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 128,
  maxFreeSockets: 32,
  scheduling: 'lifo',
  timeout: 65_000,
});

// GET repassado em streaming (downloads grandes): resolve com a resposta do
// microsserviço assim que chegam os cabeçalhos, sem acumular o corpo em memória.
function streamUpstreamGet(targetUrl, { headers = {}, headerTimeoutMs = 60_000, idleTimeoutMs = 120_000 } = {}) {
  const parsed = new URL(targetUrl);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = isHttps ? UPSTREAM_HTTPS_AGENT : UPSTREAM_HTTP_AGENT;

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: { Connection: 'keep-alive', ...headers },
        agent,
      },
      (res) => {
        if (settled) {
          res.resume();
          return;
        }
        settled = true;
        req.setTimeout(idleTimeoutMs, () => {
          const err = new Error('upstream idle timeout');
          err.code = 'ETIMEDOUT';
          req.destroy(err);
          res.destroy(err);
        });
        resolve({ req, res });
      },
    );
    req.setNoDelay(true);
    req.setTimeout(headerTimeoutMs, () => {
      if (settled) return;
      settled = true;
      const err = new Error('timeout');
      err.code = 'ETIMEDOUT';
      req.destroy(err);
      reject(err);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.end();
  });
}

function requestUpstreamKeepAlive(targetUrl, { method = 'GET', headers = {}, body = undefined, timeoutMs = 25_000 } = {}) {
  const parsed = new URL(targetUrl);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = isHttps ? UPSTREAM_HTTPS_AGENT : UPSTREAM_HTTP_AGENT;
  const upperMethod = String(method || 'GET').toUpperCase();
  const bodyBuf =
    body === undefined || body === null || ['GET', 'HEAD'].includes(upperMethod)
      ? null
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(String(body), 'utf8');

  const reqHeaders = {
    Connection: 'keep-alive',
    ...headers,
  };
  if (!['GET', 'HEAD'].includes(upperMethod)) {
    reqHeaders['content-length'] = bodyBuf ? bodyBuf.length : 0;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: upperMethod,
        headers: reqHeaders,
        agent,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const rawHeaders = res.headers || {};
          resolve({
            status: res.statusCode || 500,
            ok: (res.statusCode || 500) >= 200 && (res.statusCode || 500) < 300,
            buffer: Buffer.concat(chunks),
            headers: {
              get(name) {
                const v = rawHeaders[String(name || '').toLowerCase()];
                return Array.isArray(v) ? v.join(', ') : v !== undefined ? String(v) : null;
              },
            },
          });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      },
    );

    req.setNoDelay(true);
    req.setTimeout(timeoutMs, () => {
      if (!settled) {
        settled = true;
        const err = new Error('timeout');
        err.code = 'ETIMEDOUT';
        req.destroy(err);
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      err.reusedSocket = Boolean(req.reusedSocket);
      reject(err);
    });

    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}
import {
  assetsRepo,
  authRepo,
  checkDbHealth,
  initDatabase,
  isAssetAssignedToUser,
  matchTenant,
} from '../../shared/db.js';
import { publishDomainEvent } from '../../shared/eventBus.js';
import {
  fetchFirestoreProfile,
  fetchGoogleSecureTokenKeys,
  verifyFirebaseIdToken,
} from '../../shared/firebaseAuth.js';
import {
  ROLE_HIERARCHY,
  decryptVaultCredentials,
  encryptVaultCredentials,
  requireRoles,
  sanitizeText,
  signGatewayContext,
  signJwt,
  verifyJwt,
  verifyPassword,
} from '../../shared/security.js';
import { buildZipArchive } from '../../service-storage/src/services/zipBuilder.js';
import { buildOpenApiSpec, renderDocsHtml } from './openapiSpec.js';
import { registerSyncDevices } from './syncDevices.js';

const GATEWAY_DIR = path.dirname(fileURLToPath(import.meta.url));
const CURRENT_AGENT_VERSION = '3.12.0';
const COMPUTER_ASSET_TYPES_RE = /note|laptop|comp|desk|serv|workstation|all-in-one|pc/i;

// Gerados por "npm run build:agent"
function loadAgentAsset(fileName, minBytes) {
  const candidates = [
    path.resolve(GATEWAY_DIR, '../../shared/assets', fileName),
    path.resolve(GATEWAY_DIR, '../../../public/downloads', fileName),
    `/app/shared/assets/${fileName}`,
    `/app/downloads/${fileName}`,
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const buf = fs.readFileSync(filePath);
        if (buf.length > minBytes) return buf;
      }
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

const isValidWsCloseCode = (code) =>
  typeof code === 'number' &&
  ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999));

export async function buildApiGateway(opts = {}) {
  await initDatabase();

  const upstreams = {
    assets: opts.assetsUrl || process.env.ASSETS_SERVICE_URL || 'http://127.0.0.1:8001',
    tickets: opts.ticketsUrl || process.env.TICKETS_SERVICE_URL || 'http://127.0.0.1:8002',
    compliance: opts.complianceUrl || process.env.COMPLIANCE_SERVICE_URL || 'http://127.0.0.1:8003',
    nexusdesk: opts.nexusdeskUrl || process.env.NEXUSDESK_SERVICE_URL || 'http://127.0.0.1:8004',
    storage: opts.storageUrl || process.env.STORAGE_SERVICE_URL || 'http://127.0.0.1:8005',
  };

  function isCloudStorageEntitled(contract) {
    if (!contract) return true;
    const planId = String(contract.plan || 'enterprise').toLowerCase().trim();
    const overrides = contract.overrides && typeof contract.overrides === 'object' ? contract.overrides : {};
    const featOverride = overrides.features?.cloud_storage ?? overrides.cloud_storage;
    if (typeof featOverride === 'boolean') return featOverride;

    const customContract =
      contract.customContract && typeof contract.customContract === 'object' ? contract.customContract : {};
    if (customContract.enabled && typeof customContract.features?.cloud_storage === 'boolean') {
      return customContract.features.cloud_storage;
    }

    if (planId === 'pro' || planId === 'enterprise') return true;
    return false;
  }

  const allowedOriginsEnv = (
    process.env.CORS_ALLOWED_ORIGINS ||
    process.env.CORS_ORIGINS ||
    ''
  ).trim();
  const corsOrigin =
    allowedOriginsEnv && allowedOriginsEnv !== '*'
      ? allowedOriginsEnv
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean)
      : true;

  const CONTRACT_CACHE_TTL_MS = 15_000;
  const tenantContractCache = new Map();

  async function getCachedTenantContract(tenantId) {
    const key = String(tenantId || '');
    const now = Date.now();
    const hit = tenantContractCache.get(key);
    if (hit && hit.expiresAt > now) {
      return hit.contract;
    }
    const contract = await authRepo.getTenantContract(tenantId);
    tenantContractCache.set(key, { contract, expiresAt: now + CONTRACT_CACHE_TTL_MS });
    return contract;
  }

  function invalidateTenantContractCache(tenantId) {
    if (tenantId) tenantContractCache.delete(String(tenantId));
  }

  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: 110 * 1024 * 1024,
    // Confia apenas nos proxies reversos nas redes privadas do Docker/loopback
    // (ex.: Traefik em nexus-proxy 10.0.3.0/24), obtendo o IP real do cliente e
    // ignorando qualquer X-Forwarded-For forjado antes do primeiro IP público.
    trustProxy:
      opts.trustProxy ??
      (process.env.NEXUS_TRUST_PROXY || '10.0.0.0/8,172.16.0.0/12,127.0.0.1/8,::1/128'),
    keepAliveTimeout: 65_000,
    forceCloseConnections: 'idle',
  });

  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  // Formulário da página de senha dos links públicos: repassado cru ao storage
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 16 * 1024 },
    (_req, body, done) => {
      done(null, body);
    },
  );

  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });

  await app.register(cors, {
    origin: corsOrigin,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Agent-Token',
      'X-Tenant-Id',
      'X-Request-Id',
      'Range',
      'X-Share-Password',
      'X-Desktop-Session-Token',
    ],
    exposedHeaders: [
      'Content-Disposition',
      'X-Nexus-Agent-Version',
      'X-Nexus-Agent-Patrimony',
      'X-Nexus-Agent-Configured',
    ],
    // A autenticação é por Bearer (sem cookies). Credenciais de navegador só
    // valem com lista explícita de origens; com "*" a origem refletida não as
    // recebe, para nenhum site de terceiros fazer chamadas com credenciais.
    credentials: corsOrigin !== true,
  });

  await app.register(rateLimit, {
    max: Number(process.env.RATE_LIMIT_MAX || 600),
    timeWindow: '1 minute',
    allowList: (req) => {
      const u = (req.url || '').split('?')[0];
      return u === '/health' || u === '/docs' || u === '/openapi.json' || u.startsWith('/ws/');
    },
  });

  await app.register(websocket, {
    options: { maxPayload: 4 * 1024 * 1024 },
  });

  // Correlation ID distribuído em todas as respostas
  app.addHook('onRequest', async (request, reply) => {
    const reqId = sanitizeText(request.headers['x-request-id'] || '', 64) || crypto.randomUUID();
    request.correlationId = reqId;
    reply.header('x-request-id', reqId);
    reply.header('x-powered-by', 'Nexus-ZeroTrust-Gateway/3.0');
  });

  const syncDevices = registerSyncDevices(app);

  // ---------------------------------------------------------------------------
  // Bloqueio imediato de sessões humanas (suspensão, exclusão ou troca de senha)
  // ---------------------------------------------------------------------------
  // Mesmo com JWT de 8h ou 30d ("lembrar de mim"), suspender/excluir/trocar senha
  // derruba o acesso no Gateway imediatamente (cache curto de 10 s invalidado na hora).
  const SESSION_STATE_CACHE_MS = 10_000;
  const userSessionCache = new Map(); // userId -> { exists, active, tenantActive, tokenVersion, expiresAt }

  function invalidateUserSessionCache(userId, email = '') {
    if (userId) userSessionCache.delete(String(userId));
    const cleanEmail = String(email || '').toLowerCase().trim();
    if (cleanEmail) userSessionCache.delete(`email:${cleanEmail}`);
  }

  async function resolveLiveUserState(claims) {
    const key = claims.sub ? String(claims.sub) : `email:${String(claims.email || '').toLowerCase().trim()}`;
    if (!key || key === 'email:') return null;
    const now = Date.now();
    const cached = userSessionCache.get(key);
    if (cached && cached.expiresAt > now) return cached;

    let user = claims.sub ? await authRepo.findUserById(claims.sub) : null;
    if (!user && claims.email) {
      user = await authRepo.findUserByEmail(claims.email);
    }
    const state = user
      ? {
          exists: true,
          active: Boolean(user.active),
          tenantActive: !user.tenant_status || user.tenant_status === 'active',
          tokenVersion: Number(user.token_version ?? 1),
          expiresAt: now + SESSION_STATE_CACHE_MS,
        }
      : {
          exists: false,
          active: false,
          tenantActive: false,
          tokenVersion: 0,
          expiresAt: now + SESSION_STATE_CACHE_MS,
        };
    userSessionCache.set(key, state);
    return state;
  }

  app.addHook('onRequest', async (request, reply) => {
    const auth = request.headers.authorization;
    if (!auth || !/^Bearer\s+/i.test(String(auth))) return undefined;
    let claims;
    try {
      claims = verifyJwt(auth);
    } catch {
      return undefined; // a rota decide (401)
    }
    if (claims.scope === 'cloud-sync') return undefined; // tratado por registerSyncDevices
    if (String(claims.role || '').toLowerCase() === 'superadmin') return undefined;

    let state;
    try {
      state = await resolveLiveUserState(claims);
    } catch (err) {
      request.log.error({ err }, 'Falha ao conferir situação da conta no Gateway');
      return reply.code(503).send({
        error: 'SESSION_CHECK_UNAVAILABLE',
        message: 'Não foi possível verificar o estado da sessão agora. Tente novamente.',
        requestId: request.correlationId,
      });
    }

    const hasVersionClaim = claims.tv !== undefined && claims.tv !== null;
    const revoked =
      (hasVersionClaim && (!state?.exists || !state.active || !state.tenantActive || state.tokenVersion !== Number(claims.tv))) ||
      (!hasVersionClaim && state?.exists && (!state.active || !state.tenantActive));

    if (revoked) {
      return reply.code(401).send({
        error: 'SESSION_REVOKED',
        message: 'Sua sessão foi encerrada porque a conta foi suspensa, removida ou teve a senha alterada.',
        requestId: request.correlationId,
      });
    }
    return undefined;
  });

  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode || (error.validation ? 400 : 500);
    reply.code(status).send({
      error:
        status === 429
          ? 'RATE_LIMIT_EXCEEDED'
          : status >= 500
            ? 'GATEWAY_ERROR'
            : 'AUTH_OR_VALIDATION_ERROR',
      message: error.message || 'Erro no API Gateway.',
      requestId: request.correlationId,
    });
  });

  // ---------------------------------------------------------------------------
  // Documentação OpenAPI 3.1 & Healthcheck Distribuído
  // ---------------------------------------------------------------------------
  app.get('/openapi.json', async (request) => {
    const proto = request.headers['x-forwarded-proto'] || 'http';
    const host = request.headers.host || 'localhost:8000';
    return buildOpenApiSpec(`${proto}://${host}`);
  });

  app.get('/docs', async (_request, reply) => {
    reply.type('text/html; charset=utf-8').send(renderDocsHtml());
  });

  async function probeUpstream(name, baseUrl) {
    const started = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(`${baseUrl}/health`, { signal: controller.signal }).finally(() =>
        clearTimeout(timer),
      );
      const body = await res.json().catch(() => ({}));
      return {
        service: name,
        status: res.ok ? 'healthy' : 'degraded',
        latencyMs: Date.now() - started,
        details: body,
      };
    } catch (err) {
      return {
        service: name,
        status: 'unreachable',
        latencyMs: Date.now() - started,
        error: err.message,
      };
    }
  }

  app.get('/health', async () => {
    const [db, assets, tickets, compliance, nexusdesk, storage] = await Promise.all([
      checkDbHealth(),
      probeUpstream('service-assets', upstreams.assets),
      probeUpstream('service-tickets', upstreams.tickets),
      probeUpstream('service-compliance', upstreams.compliance),
      probeUpstream('service-nexusdesk', upstreams.nexusdesk),
      probeUpstream('service-storage', upstreams.storage),
    ]);

    const services = [assets, tickets, compliance, nexusdesk, storage];
    const allHealthy =
      db.status === 'healthy' && services.every((s) => s.status === 'healthy');

    return {
      gateway: 'nexus-api-gateway',
      version: '3.0.0',
      architecture: 'Microservices + Dual-Frontend (React 19 & Vue 3)',
      overallStatus: allHealthy ? 'healthy' : 'degraded',
      database: db,
      microservices: services,
      timestamp: new Date().toISOString(),
    };
  });

  // ---------------------------------------------------------------------------
  // Autenticação Centralizada & Proteção Anti-Brute-Force
  // ---------------------------------------------------------------------------
  app.post(
    '/api/v1/auth/login',
    {
      config: {
        rateLimit: {
          max: Number(process.env.LOGIN_RATE_LIMIT_MAX || 60),
          timeWindow: '1 minute',
        },
      },
      schema: {
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', minLength: 5, maxLength: 180 },
            password: { type: 'string', minLength: 4, maxLength: 128 },
            rememberMe: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const email = sanitizeText(request.body.email, 180).toLowerCase();
      const rememberMe = Boolean(request.body.rememberMe);
      const user = await authRepo.findUserByEmail(email);

      if (!user || !user.active || !verifyPassword(request.body.password, user.password_hash)) {
        return reply.code(401).send({
          error: 'INVALID_CREDENTIALS',
          message: 'Credenciais inválidas ou conta desativada.',
        });
      }

      if (user.tenant_status !== 'active') {
        return reply.code(403).send({
          error: 'TENANT_SUSPENDED',
          message: 'A assinatura corporativa desta empresa encontra-se suspensa.',
        });
      }

      const ttlSeconds = rememberMe ? 30 * 24 * 3600 : 8 * 3600;
      const accessToken = signJwt(
        {
          sub: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          tenantId: user.tenant_id,
          department: user.department,
          tv: Number(user.token_version || 1),
          rememberMe,
        },
        ttlSeconds,
      );

      return {
        accessToken,
        tokenType: 'Bearer',
        expiresIn: ttlSeconds,
        rememberMe,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          department: user.department,
          jobTitle: user.job_title,
          tenantId: user.tenant_id,
          tenantName: user.tenant_name,
          assetPrefix: user.asset_prefix,
          primaryColor: user.primary_color || null,
          logoUrl: user.logo_url || null,
          plan: user.tenant_plan || 'enterprise',
          overrides: user.tenant_overrides || {},
          customContract: user.tenant_custom_contract || {},
        },
      };
    },
  );

  // ---------------------------------------------------------------------------
  // Sessão do Console via Firebase (substitui a "ponte" com senha do owner no JS)
  // ---------------------------------------------------------------------------
  // O console envia o ID token do Firebase de QUEM está logado. O Gateway:
  //  1. valida a assinatura RS256 do Google e os claims (aud/iss/exp);
  //  2. confirma a empresa e o papel no Firestore (claims ou /users/{uid}, que
  //     ninguém cria sozinho - ver firestore.rules, princípio 4);
  //  3. exige conta ativa no Gateway com o mesmo e-mail e a mesma empresa;
  //  4. emite JWT com o MENOR dos dois papéis (nunca escala privilégio).
  const firebaseProjectId =
    opts.firebaseProjectId || process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || 'itam-nexus';
  const firebaseKeysProvider = opts.firebaseKeysProvider || fetchGoogleSecureTokenKeys;
  const firestoreProfileFetcher = opts.firestoreProfileFetcher || fetchFirestoreProfile;
  const roleRank = (role) => ROLE_HIERARCHY[String(role || '').toLowerCase()] ?? 0;

  app.post(
    '/api/v1/auth/firebase-session',
    {
      config: { rateLimit: { max: Number(process.env.FIREBASE_SESSION_RATE_LIMIT_MAX || 30), timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['idToken'],
          properties: { idToken: { type: 'string', minLength: 20, maxLength: 4096 } },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const deny = (code, error, message) => reply.code(code).send({ error, message, requestId: request.correlationId });
      const idToken = request.body.idToken;

      let fb;
      try {
        fb = await verifyFirebaseIdToken(idToken, { projectId: firebaseProjectId, keysProvider: firebaseKeysProvider });
      } catch (err) {
        return deny(err.statusCode === 401 ? 401 : 503, err.code || 'FIREBASE_UNAVAILABLE', err.message);
      }
      if (fb.firebase?.sign_in_provider === 'anonymous') {
        return deny(403, 'MACHINE_IDENTITY', 'Identidade de máquina não abre sessão no console.');
      }
      const email = String(fb.email || '').toLowerCase().trim();
      if (!email) return deny(403, 'EMAIL_REQUIRED', 'A conta do Firebase precisa de e-mail.');

      let fsTenant = typeof fb.tenantId === 'string' ? fb.tenantId : '';
      let fsRole = typeof fb.role === 'string' ? fb.role : '';
      let fsStatus = 'active';
      try {
        const profile = await firestoreProfileFetcher({ projectId: firebaseProjectId, uid: fb.sub, idToken });
        if (profile) {
          if (!fsTenant) fsTenant = profile.tenantId;
          if (!fsRole) fsRole = profile.role;
          fsStatus = profile.status || 'active';
        }
      } catch (err) {
        return deny(503, 'PROFILE_UNAVAILABLE', err.message);
      }
      if (!fsTenant || !fsRole) {
        return deny(403, 'NO_TENANT_MEMBERSHIP', 'Esta conta não pertence a nenhuma empresa no console.');
      }
      if (['suspended', 'blocked', 'disabled'].includes(String(fsStatus).toLowerCase())) {
        return deny(403, 'MEMBER_BLOCKED', 'Acesso suspenso pela empresa.');
      }
      if (String(fsRole).toLowerCase() === 'superadmin' || fsTenant === 'nexus-master') {
        return deny(403, 'ZERO_KNOWLEDGE_RESTRICTED', 'Superadmin não abre sessão operacional no Gateway.');
      }

      const pgUser = await authRepo.findUserByEmail(email);
      if (!pgUser || !pgUser.active) {
        return deny(
          403,
          'GATEWAY_ACCOUNT_REQUIRED',
          'Sua conta do console ainda não tem acesso ao Gateway. Peça ao owner para criar seu acesso com este e-mail.',
        );
      }
      if (pgUser.tenant_status !== 'active') {
        return deny(403, 'TENANT_SUSPENDED', 'A assinatura corporativa desta empresa encontra-se suspensa.');
      }
      if (!matchTenant(pgUser.tenant_id, fsTenant)) {
        return deny(403, 'TENANT_MISMATCH', 'A conta do Gateway pertence a outra empresa.');
      }
      const effectiveRole = roleRank(fsRole) < roleRank(pgUser.role) ? String(fsRole).toLowerCase() : pgUser.role;
      if (!roleRank(effectiveRole)) {
        return deny(403, 'ROLE_NOT_ALLOWED', 'Papel sem acesso ao Gateway.');
      }

      const ttlSeconds = 8 * 3600;
      const accessToken = signJwt(
        {
          sub: pgUser.id,
          email: pgUser.email,
          name: pgUser.name,
          role: effectiveRole,
          tenantId: pgUser.tenant_id,
          department: pgUser.department,
          tv: Number(pgUser.token_version || 1),
          via: 'firebase',
          fbUid: fb.sub,
        },
        ttlSeconds,
      );
      return {
        accessToken,
        tokenType: 'Bearer',
        expiresIn: ttlSeconds,
        user: {
          id: pgUser.id,
          name: pgUser.name,
          email: pgUser.email,
          role: effectiveRole,
          department: pgUser.department,
          jobTitle: pgUser.job_title,
          tenantId: pgUser.tenant_id,
          tenantName: pgUser.tenant_name,
          assetPrefix: pgUser.asset_prefix,
          primaryColor: pgUser.primary_color || null,
          logoUrl: pgUser.logo_url || null,
          plan: pgUser.tenant_plan || 'enterprise',
          overrides: pgUser.tenant_overrides || {},
          customContract: pgUser.tenant_custom_contract || {},
        },
      };
    },
  );

  app.get('/api/v1/auth/me', async (request, reply) => {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
    }
    const user = await authRepo.findUserById(claims.sub);
    if (!user || !user.active) {
      return reply.code(401).send({ error: 'SESSION_INVALID', message: 'Usuário inativo.' });
    }
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      department: user.department,
      jobTitle: user.job_title,
      tenantId: user.tenant_id,
      tenantName: user.tenant_name,
      assetPrefix: user.asset_prefix,
      primaryColor: user.primary_color || null,
      logoUrl: user.logo_url || null,
      plan: user.tenant_plan || 'enterprise',
      overrides: user.tenant_overrides || {},
      customContract: user.tenant_custom_contract || {},
    };
  });

  app.get('/api/v1/auth/contract', async (request, reply) => {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
    }
    requireRoles(claims, ['owner', 'admin', 'manager']);
    const contract = await authRepo.getTenantContract(claims.tenantId);
    if (!contract) {
      return reply.code(404).send({ error: 'TENANT_NOT_FOUND', message: 'Empresa não encontrada.' });
    }
    return contract;
  });

  app.put(
    '/api/v1/auth/contract',
    {
      schema: {
        body: {
          type: 'object',
          properties: {
            plan: { type: 'string', minLength: 2, maxLength: 32 },
            companyName: { type: ['string', 'null'], maxLength: 160 },
            primaryColor: { type: ['string', 'null'], maxLength: 32 },
            logoUrl: { type: ['string', 'null'], maxLength: 600000 },
            overrides: { type: 'object' },
            customContract: { type: 'object' },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      let claims;
      try {
        claims = verifyJwt(request.headers.authorization || '');
      } catch (err) {
        return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
      }
      requireRoles(claims, ['owner']);
      const updated = await authRepo.updateTenantContract(claims.tenantId, request.body || {});
      invalidateTenantContractCache(claims.tenantId);
      return updated;
    },
  );

  // ---------------------------------------------------------------------------
  // Configuração Criptografada do Agente por Tenant + Pacote ZIP Pré-Configurado
  // ---------------------------------------------------------------------------
  app.put(
    '/api/v1/auth/agent-config',
    {
      schema: {
        body: {
          type: 'object',
          properties: {
            agentToken: { type: 'string', minLength: 8, maxLength: 256 },
            projectId: { type: 'string', minLength: 2, maxLength: 120 },
            apiKey: { type: 'string', minLength: 8, maxLength: 256 },
            relayBase: { type: 'string', maxLength: 256 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      let claims;
      try {
        claims = verifyJwt(request.headers.authorization || '');
      } catch (err) {
        return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
      }
      requireRoles(claims, ['owner', 'admin', 'manager', 'operator']);

      const body = request.body || {};
      const existingRec = await authRepo.getTenantAgentConfig(claims.tenantId);
      let existingCfg = {};
      if (existingRec?.encryptedConfig) {
        try {
          existingCfg = decryptVaultCredentials(existingRec.encryptedConfig) || {};
        } catch {
          existingCfg = {};
        }
      }

      const merged = {
        projectId: sanitizeText(body.projectId || existingCfg.projectId || process.env.VITE_FIREBASE_PROJECT_ID || 'itam-nexus', 120),
        apiKey: sanitizeText(body.apiKey || existingCfg.apiKey || process.env.VITE_FIREBASE_API_KEY || '', 256),
        agentToken: sanitizeText(body.agentToken || existingCfg.agentToken || '', 256),
        relayBase: sanitizeText(
          body.relayBase || existingCfg.relayBase || process.env.VITE_API_GATEWAY_URL || '',
          256,
        ).replace(/\/+$/, ''),
        updatedAt: new Date().toISOString(),
        updatedBy: claims.email,
      };

      const encryptedConfig = encryptVaultCredentials(merged);
      const saved = await authRepo.saveTenantAgentConfig(claims.tenantId, {
        encryptedConfig,
        rawAgentToken: merged.agentToken || undefined,
      });

      return {
        ok: true,
        tenantId: saved.tenantId,
        configured: Boolean(merged.agentToken && merged.projectId),
        hasToken: Boolean(merged.agentToken),
        agentVersion: CURRENT_AGENT_VERSION,
      };
    },
  );

  app.get('/api/v1/auth/agent-config/status', async (request, reply) => {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
    }
    const rec = await authRepo.getTenantAgentConfig(claims.tenantId);
    let cfg = {};
    if (rec?.encryptedConfig) {
      try {
        cfg = decryptVaultCredentials(rec.encryptedConfig) || {};
      } catch {
        cfg = {};
      }
    }
    const proto = String(request.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
    const hostHeader = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim();
    const inferredRelay = hostHeader ? `${proto}://${hostHeader}` : '';
    const relayBase = (
      cfg.relayBase ||
      process.env.VITE_API_GATEWAY_URL ||
      inferredRelay ||
      'https://itam-api-164-152-195-199.sslip.io'
    ).replace(/\/+$/, '');

    return {
      tenantId: claims.tenantId,
      companyName: rec?.companyName || claims.tenantId,
      configured: Boolean(cfg.agentToken),
      hasToken: Boolean(cfg.agentToken),
      hasApiKey: Boolean(cfg.apiKey || process.env.VITE_FIREBASE_API_KEY),
      projectId: cfg.projectId || process.env.VITE_FIREBASE_PROJECT_ID || 'itam-nexus',
      relayBase,
      updatedAt: cfg.updatedAt || null,
      agentVersion: CURRENT_AGENT_VERSION,
    };
  });

  async function resolveTenantAgentBundle(request, claims) {
    const tenantId = claims.tenantId;
    const rec = await authRepo.getTenantAgentConfig(tenantId);
    let storedCfg = {};
    if (rec?.encryptedConfig) {
      try {
        storedCfg = decryptVaultCredentials(rec.encryptedConfig) || {};
      } catch {
        storedCfg = {};
      }
    }

    const reqAssetId = sanitizeText(request.query?.assetId || '', 120);
    const reqPatrimony = sanitizeText(request.query?.patrimony || '', 64).toUpperCase();
    const isColab = claims.role === 'collaborator';

    let resolvedPatrimony = '';
    let resolvedAssetLabel = '';

    const candidateAssets = await assetsRepo.list(tenantId, isColab ? {
      assignedToEmail: claims.email,
      assignedToName: claims.name,
    } : {});

    let matchedAsset = null;
    if (reqAssetId) {
      matchedAsset = candidateAssets.find((a) => String(a.id) === reqAssetId) || null;
      if (!matchedAsset && isColab) {
        const err = new Error('Você só pode gerar a configuração do agente para equipamentos sob sua custódia.');
        err.statusCode = 403;
        err.code = 'ASSET_NOT_IN_CUSTODY';
        throw err;
      }
    }
    if (!matchedAsset && reqPatrimony) {
      matchedAsset =
        candidateAssets.find(
          (a) => String(a.internal_id || '').trim().toUpperCase() === reqPatrimony,
        ) || null;
      if (!matchedAsset && isColab) {
        const err = new Error('O patrimônio informado não pertence à sua custódia ativa.');
        err.statusCode = 403;
        err.code = 'ASSET_NOT_IN_CUSTODY';
        throw err;
      }
    }
    if (!matchedAsset && isColab && candidateAssets.length > 0) {
      matchedAsset =
        candidateAssets.find((a) => COMPUTER_ASSET_TYPES_RE.test(String(a.type || ''))) ||
        candidateAssets[0];
    }

    if (matchedAsset) {
      if (isColab && !isAssetAssignedToUser(matchedAsset, { email: claims.email, name: claims.name })) {
        const err = new Error('Ativo fora da custódia do usuário autenticado.');
        err.statusCode = 403;
        err.code = 'ASSET_NOT_IN_CUSTODY';
        throw err;
      }
      resolvedPatrimony = String(matchedAsset.internal_id || '').trim().toUpperCase();
      resolvedAssetLabel = [matchedAsset.internal_id, matchedAsset.model].filter(Boolean).join(' — ');
    } else if (!isColab && reqPatrimony) {
      resolvedPatrimony = reqPatrimony;
      resolvedAssetLabel = reqPatrimony;
    }

    const proto = String(request.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
    const hostHeader = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim();
    const inferredRelay = hostHeader ? `${proto}://${hostHeader}` : '';

    const projectId = storedCfg.projectId || process.env.VITE_FIREBASE_PROJECT_ID || 'itam-nexus';
    const apiKey = storedCfg.apiKey || process.env.VITE_FIREBASE_API_KEY || '';
    const agentToken = storedCfg.agentToken || '';
    const relayBase = (
      storedCfg.relayBase ||
      process.env.VITE_API_GATEWAY_URL ||
      inferredRelay ||
      'https://itam-api-164-152-195-199.sslip.io'
    ).replace(/\/+$/, '');

    return {
      tenantId,
      companyName: rec?.companyName || tenantId,
      resolvedPatrimony,
      resolvedAssetLabel,
      agentToken,
      relayBase,
      configPayload: {
        projectId,
        apiKey,
        tenantId,
        agentToken,
        patrimony: resolvedPatrimony,
        relayBase,
      },
    };
  }

  app.get('/api/v1/agent/config', async (request, reply) => {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
    }

    let bundle;
    try {
      bundle = await resolveTenantAgentBundle(request, claims);
    } catch (err) {
      return reply.code(err.statusCode || 400).send({
        error: err.code || 'AGENT_CONFIG_ERROR',
        message: err.message,
      });
    }

    const wantDownload = String(request.query?.download || '') === '1';
    reply.header('cache-control', 'no-store, no-cache, must-revalidate');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-nexus-agent-version', CURRENT_AGENT_VERSION);
    reply.header('x-nexus-agent-patrimony', bundle.resolvedPatrimony || '');
    reply.header('x-nexus-agent-configured', bundle.agentToken ? 'true' : 'false');

    if (wantDownload) {
      reply.header('content-type', 'application/octet-stream');
      reply.header('content-disposition', 'attachment; filename="config.json"');
      return reply.send(Buffer.from(JSON.stringify(bundle.configPayload, null, 2), 'utf8'));
    }

    return {
      ok: true,
      agentVersion: CURRENT_AGENT_VERSION,
      companyName: bundle.companyName,
      patrimony: bundle.resolvedPatrimony || '',
      assetLabel: bundle.resolvedAssetLabel || '',
      configured: Boolean(bundle.agentToken),
      config: bundle.configPayload,
    };
  });

  app.get('/api/v1/agent/package', async (request, reply) => {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
    }

    const exeBuf = loadAgentAsset('NexusAgent.exe', 30_000);
    if (!exeBuf) {
      return reply.code(503).send({
        error: 'AGENT_BINARY_UNAVAILABLE',
        message: 'Binário NexusAgent.exe indisponível no servidor no momento.',
      });
    }

    let bundle;
    try {
      bundle = await resolveTenantAgentBundle(request, claims);
    } catch (err) {
      return reply.code(err.statusCode || 400).send({
        error: err.code || 'AGENT_PACKAGE_ERROR',
        message: err.message,
      });
    }

    const { tenantId, companyName, resolvedPatrimony, resolvedAssetLabel, agentToken, relayBase, configPayload } = bundle;

    const readmeLines = [
      `Nexus ITAM — Agente Windows v${CURRENT_AGENT_VERSION} (Pacote Pré-Configurado)`,
      '========================================================================',
      `Empresa (Tenant): ${companyName} (${tenantId})`,
      resolvedAssetLabel
        ? `Equipamento / Patrimônio vinculado: ${resolvedAssetLabel}`
        : 'Equipamento / Patrimônio: Detecção automática pelo hostname/serial',
      `Relay VPS de Baixa Latência: ${relayBase}`,
      '',
      'COMO INSTALAR (1 CLIQUE):',
      '  1. Extraia TODO o conteúdo deste arquivo .ZIP para uma pasta (ex.: Área de Trabalho).',
      '     IMPORTANTE: mantenha o config.json e o NexusVaultSync.exe na MESMA pasta do NexusAgent.exe.',
      '  2. Abra o NexusAgent.exe e clique em "Conectar este computador" (aceite o aviso de Administrador).',
      '  3. Pronto! O computador já entra vinculado à sua empresa e patrimônio, com NexusDesk 60 FPS',
      '     e Nexus Vault ativos.',
      '',
      'NEXUS VAULT NO EXPLORER:',
      '  No portal, em Nexus Vault, clique em "Conectar este computador". Os arquivos do cofre aparecem',
      '  numa pasta comum do Windows e o que você salvar nela vai para o cofre.',
      '',
      agentToken
        ? 'Status da configuração: PRONTO PARA USO (config.json do tenant incluído).'
        : 'Aviso: token de matrícula do tenant ainda não sincronizado pelo administrador de TI.',
    ].join('\r\n');

    const collectorBuf = loadAgentAsset('NexusAgent.ps1', 500);
    const vaultSyncBuf = loadAgentAsset('NexusVaultSync.exe', 30_000);
    const zipEntries = [
      { name: 'NexusAgent.exe', buffer: exeBuf },
      ...(vaultSyncBuf ? [{ name: 'NexusVaultSync.exe', buffer: vaultSyncBuf }] : []),
      ...(collectorBuf ? [{ name: 'NexusAgent.ps1', buffer: collectorBuf }] : []),
      { name: 'config.json', buffer: Buffer.from(JSON.stringify(configPayload, null, 2), 'utf8') },
      { name: 'LEIA-ME.txt', buffer: Buffer.from(`\uFEFF${readmeLines}`, 'utf8') },
    ];
    const zipBuffer = buildZipArchive(zipEntries);

    const safeTag = (resolvedPatrimony || tenantId).replace(/[^A-Za-z0-9._-]+/g, '-');
    const fileName = `NexusAgent-${safeTag}.zip`;

    reply.header('content-type', 'application/zip');
    reply.header('content-disposition', `attachment; filename="${fileName}"`);
    reply.header('cache-control', 'no-store, no-cache, must-revalidate');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-nexus-agent-version', CURRENT_AGENT_VERSION);
    reply.header('x-nexus-agent-patrimony', resolvedPatrimony || '');
    reply.header('x-nexus-agent-configured', agentToken ? 'true' : 'false');
    return reply.send(zipBuffer);
  });

  app.get('/api/v1/auth/users', async (request, reply) => {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
    }
    requireRoles(claims, ['owner', 'admin', 'manager', 'operator']);
    const users = await authRepo.listTenantUsers(claims.tenantId);
    return { tenantId: claims.tenantId, total: users.length, items: users };
  });

  app.post(
    '/api/v1/auth/users',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'email', 'password'],
          properties: {
            name: { type: 'string', minLength: 2, maxLength: 160 },
            email: { type: 'string', minLength: 5, maxLength: 180 },
            password: { type: 'string', minLength: 8, maxLength: 128 },
            role: {
              type: 'string',
              enum: ['owner', 'admin', 'manager', 'operator', 'viewer', 'collaborator'],
            },
            department: { type: 'string', maxLength: 120 },
            jobTitle: { type: 'string', maxLength: 120 },
            active: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      let claims;
      try {
        claims = verifyJwt(request.headers.authorization || '');
      } catch (err) {
        return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
      }
      requireRoles(claims, ['owner', 'admin', 'manager']);
      const body = request.body;
      const targetTenantId = claims.tenantId;

      try {
        const newUser = await authRepo.createUser({
          tenantId: targetTenantId,
          name: sanitizeText(body.name, 160),
          email: sanitizeText(body.email, 180),
          password: body.password,
          role: body.role || 'collaborator',
          department: sanitizeText(body.department || 'Geral', 120),
          jobTitle: sanitizeText(body.jobTitle || 'Colaborador', 120),
          active: body.active !== undefined ? body.active : true,
        });
        return reply.code(201).send({ user: newUser });
      } catch (err) {
        const status = err.statusCode || 400;
        return reply.code(status).send({
          error: 'USER_CREATION_FAILED',
          message: err.message,
        });
      }
    },
  );

  app.patch(
    '/api/v1/auth/users/:id',
    {
      schema: {
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 2, maxLength: 160 },
            department: { type: 'string', maxLength: 120 },
            jobTitle: { type: 'string', maxLength: 120 },
            active: { type: 'boolean' },
            password: { type: 'string', minLength: 8, maxLength: 128 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      let claims;
      try {
        claims = verifyJwt(request.headers.authorization || '');
      } catch (err) {
        return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
      }
      requireRoles(claims, ['owner', 'admin', 'manager']);
      const { id } = request.params;
      const target = await authRepo.findTenantUserById(id, claims.tenantId);
      if (!target) {
        return reply.code(404).send({ error: 'USER_NOT_FOUND', message: 'Usuário não encontrado.' });
      }
      if (target.role === 'owner' && claims.role !== 'owner') {
        return reply.code(403).send({ error: 'FORBIDDEN', message: 'Apenas o proprietário pode alterar o acesso principal.' });
      }
      if (claims.role === 'manager' && target.role !== 'collaborator') {
        return reply.code(403).send({ error: 'FORBIDDEN', message: 'Gestores só podem gerenciar acessos do Portal do Colaborador.' });
      }
      const body = request.body || {};
      const updated = await authRepo.updateUser(id, claims.tenantId, {
        name: body.name !== undefined ? sanitizeText(body.name, 160) : undefined,
        department: body.department !== undefined ? sanitizeText(body.department, 120) : undefined,
        jobTitle: body.jobTitle !== undefined ? sanitizeText(body.jobTitle, 120) : undefined,
        active: body.active,
        password: body.password,
      });
      if (body.active === false || body.password) {
        invalidateUserSessionCache(id, target.email);
        await publishDomainEvent('auth.user.revoked', claims.tenantId, { userId: id, email: target.email });
      }
      if (body.active === false) await syncDevices.disconnectUser(claims.tenantId, target.email, claims);
      return { user: updated };
    },
  );

  app.delete('/api/v1/auth/users/:id', async (request, reply) => {
    let claims;
    try {
      claims = verifyJwt(request.headers.authorization || '');
    } catch (err) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: err.message });
    }
    requireRoles(claims, ['owner', 'admin', 'manager']);
    const { id } = request.params;
    const target = await authRepo.findTenantUserById(id, claims.tenantId);
    if (claims.role === 'manager' && target && target.role !== 'collaborator') {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Gestores só podem revogar contas do Portal do Colaborador.',
      });
    }
    try {
      const deleted = await authRepo.deleteUser(id, claims.tenantId);
      invalidateUserSessionCache(id, deleted.email);
      await publishDomainEvent('auth.user.revoked', claims.tenantId, { userId: id, email: deleted.email });
      await syncDevices.disconnectUser(claims.tenantId, deleted.email, claims);
      return { success: true, deletedUser: deleted };
    } catch (err) {
      const status = err.statusCode || 400;
      return reply.code(status).send({ error: 'USER_DELETION_FAILED', message: err.message });
    }
  });

  // ---------------------------------------------------------------------------
  // Reverse Proxy Zero-Trust HTTP para os 4 Microsserviços
  // ---------------------------------------------------------------------------
  async function forwardToMicroservice(targetBaseUrl, request, reply, options = {}) {
    const urlObj = new URL(request.raw.url, 'http://gateway.internal');
    const targetUrl = `${targetBaseUrl}${urlObj.pathname}${urlObj.search}`;

    const forwardHeaders = {
      // Links públicos podem responder com a página de senha (HTML) ao navegador
      accept: options.allowPublicShare && request.headers.accept
        ? String(request.headers.accept).slice(0, 512)
        : 'application/json',
      'x-request-id': request.correlationId,
      'x-forwarded-for': request.headers['x-forwarded-for'] || request.ip,
      'user-agent': request.headers['user-agent'] || 'NexusGateway/3.0',
    };

    if (request.headers['content-type']) {
      forwardHeaders['content-type'] = request.headers['content-type'];
    }
    if (request.headers.range || request.headers.Range) {
      forwardHeaders.range = request.headers.range || request.headers.Range;
    }
    if (request.headers['x-share-password']) {
      forwardHeaders['x-share-password'] = String(request.headers['x-share-password']);
    }
    // Pré-condições do sync (concorrência otimista) e blocos de upload retomável
    for (const hName of ['if-match', 'if-none-match', 'content-range', 'x-upload-sha256']) {
      if (request.headers[hName]) forwardHeaders[hName] = String(request.headers[hName]).slice(0, 512);
    }

    // Suporte híbrido para M2M X-Agent-Token, rotas públicas de share e Relay de sessão NexusDesk
    if (options.allowPublicShare) {
      // Sem autenticação JWT obrigatória para /api/v1/storage/share/:token
    } else if (options.allowRelaySession && !request.headers.authorization) {
      // Frames do NexusAgent: o relay valida o X-Relay-Token da sessão.
      if (request.headers['x-tenant-id']) {
        forwardHeaders['x-tenant-id'] = String(request.headers['x-tenant-id']);
      }
      if (request.headers['x-relay-token']) {
        forwardHeaders['x-relay-token'] = String(request.headers['x-relay-token']).slice(0, 256);
      }
    } else if (options.allowAgentToken && request.headers['x-agent-token']) {
      forwardHeaders['x-agent-token'] = String(request.headers['x-agent-token']);
      if (request.headers['x-tenant-id']) {
        forwardHeaders['x-tenant-id'] = String(request.headers['x-tenant-id']);
      }
    } else {
      let claims;
      try {
        claims = verifyJwt(request.headers.authorization || '');
      } catch (err) {
        return reply.code(401).send({
          error: 'UNAUTHORIZED',
          message: err.message,
          requestId: request.correlationId,
        });
      }

      if (options.requireFeature === 'cloud_storage') {
        if (String(claims.role || '').toLowerCase() === 'superadmin' || claims.tenantId === 'nexus-master') {
          return reply.code(403).send({
            error: 'ZERO_KNOWLEDGE_RESTRICTED',
            message: 'Superadmin bloqueado por Zero-Knowledge LGPD no módulo Cloud Vault.',
            requestId: request.correlationId,
          });
        }
        const contract = await getCachedTenantContract(claims.tenantId);
        if (contract && !isCloudStorageEntitled(contract)) {
          return reply.code(403).send({
            error: 'FEATURE_NOT_IN_PLAN',
            message: 'O módulo Nexus Cloud Vault & Conector VPS não está habilitado no plano atual desta empresa.',
            requestId: request.correlationId,
          });
        }
      }

      const signedHeaders = signGatewayContext({
        userId: claims.sub,
        email: claims.email,
        name: claims.name,
        role: claims.role,
        tenantId: claims.tenantId,
        department: claims.department || '',
        requestId: request.correlationId,
      });
      Object.assign(forwardHeaders, signedHeaders);
    }

    const hasBody = !['GET', 'HEAD'].includes(request.method) && request.body !== undefined;
    let serializedBody;
    if (hasBody) {
      if (Buffer.isBuffer(request.body)) {
        serializedBody = request.body;
      } else if (typeof request.body === 'string') {
        serializedBody = request.body;
      } else {
        serializedBody = JSON.stringify(request.body);
      }
    }

    let response;
    try {
      try {
        response = await requestUpstreamKeepAlive(targetUrl, {
          method: request.method,
          headers: forwardHeaders,
          body: serializedBody,
          timeoutMs: 25_000,
        });
      } catch (firstErr) {
        if (firstErr?.reusedSocket && ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(firstErr?.code)) {
          response = await requestUpstreamKeepAlive(targetUrl, {
            method: request.method,
            headers: forwardHeaders,
            body: serializedBody,
            timeoutMs: 25_000,
          });
        } else {
          throw firstErr;
        }
      }
    } catch (err) {
      return reply.code(502).send({
        error: 'UPSTREAM_UNAVAILABLE',
        message: `Microsserviço temporariamente indisponível (${err.message || 'timeout'}).`,
        requestId: request.correlationId,
      });
    }

    const rawBuf = response.buffer;
    reply.code(response.status);
    for (const hName of [
      'content-type',
      'content-disposition',
      'content-range',
      'accept-ranges',
      'cache-control',
      'x-content-type-options',
      'content-security-policy',
      'etag',
    ]) {
      const val = response.headers.get(hName);
      if (val) reply.header(hName, val);
    }
    if (!response.headers.get('content-type')) {
      reply.header('content-type', 'application/json');
    }
    return reply.send(rawBuf);
  }

  // Proxy Rotas — API 1 (Assets)
  app.all('/api/v1/assets', (req, rep) => forwardToMicroservice(upstreams.assets, req, rep));
  app.all('/api/v1/assets/*', (req, rep) => forwardToMicroservice(upstreams.assets, req, rep));

  // Proxy Rotas — API 2 (Tickets)
  app.all('/api/v1/tickets', (req, rep) => forwardToMicroservice(upstreams.tickets, req, rep));
  app.all('/api/v1/tickets/*', (req, rep) => forwardToMicroservice(upstreams.tickets, req, rep));

  // Proxy Rotas — API 3 (Compliance & Audit Chain)
  app.all('/api/v1/compliance/*', (req, rep) =>
    forwardToMicroservice(upstreams.compliance, req, rep),
  );

  // Proxy Rotas — API 4 (Telemetry RMM)
  app.all('/api/v1/telemetry/heartbeat', (req, rep) =>
    forwardToMicroservice(upstreams.nexusdesk, req, rep, { allowAgentToken: true }),
  );
  app.all('/api/v1/telemetry/remote-frame', (req, rep) =>
    forwardToMicroservice(upstreams.nexusdesk, req, rep, { allowRelaySession: true }),
  );
  // Controle da sessão remota: só operador autenticado (JWT). Nunca público.
  app.all('/api/v1/telemetry/remote-control', (req, rep) =>
    forwardToMicroservice(upstreams.nexusdesk, req, rep),
  );
  app.all('/api/v1/telemetry/*', (req, rep) =>
    forwardToMicroservice(upstreams.nexusdesk, req, rep),
  );

  // Download nativo (arquivo ou pasta em ZIP): público só com ticket de uso
  // único emitido pelo POST autenticado /api/v1/storage/downloads. Repassa em
  // streaming para o navegador mostrar progresso real e não estourar memória.
  app.get('/api/v1/storage/dl/:token', async (request, reply) => {
    const urlObj = new URL(request.raw.url, 'http://gateway.internal');
    const targetUrl = `${upstreams.storage}${urlObj.pathname}`;
    let upstream;
    try {
      upstream = await streamUpstreamGet(targetUrl, {
        headers: {
          'x-request-id': request.correlationId,
          'x-forwarded-for': request.headers['x-forwarded-for'] || request.ip,
          'user-agent': request.headers['user-agent'] || 'NexusGateway/3.0',
        },
      });
    } catch {
      reply.code(204);
      reply.header('cache-control', 'no-store');
      reply.header('x-nexus-download-error', 'UPSTREAM_UNAVAILABLE');
      return reply.send();
    }

    const { req: upstreamReq, res: upstreamRes } = upstream;
    // Cliente cancelou o download: encerra a leitura na VPS também
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) {
        upstreamReq.destroy();
        upstreamRes.destroy();
      }
    });

    reply.code(upstreamRes.statusCode || 502);
    for (const hName of [
      'content-type',
      'content-length',
      'content-disposition',
      'cache-control',
      'x-content-type-options',
      'x-nexus-download-error',
    ]) {
      const val = upstreamRes.headers[hName];
      if (val) reply.header(hName, Array.isArray(val) ? val.join(', ') : val);
    }
    if (upstreamRes.statusCode === 204) {
      upstreamRes.resume();
      return reply.send();
    }
    return reply.send(upstreamRes);
  });

  // Proxy Rotas — API 6 (Nexus Cloud Vault & Conector VPS)
  app.all('/api/v1/storage/share/:token', (req, rep) =>
    forwardToMicroservice(upstreams.storage, req, rep, { allowPublicShare: true }),
  );
  app.all('/api/v1/storage/desktop-sessions/*', (req, rep) =>
    forwardToMicroservice(upstreams.storage, req, rep, { allowPublicShare: true }),
  );
  app.all('/api/v1/storage', (req, rep) =>
    forwardToMicroservice(upstreams.storage, req, rep, { requireFeature: 'cloud_storage' }),
  );
  app.all('/api/v1/storage/*', (req, rep) =>
    forwardToMicroservice(upstreams.storage, req, rep, { requireFeature: 'cloud_storage' }),
  );

  // ---------------------------------------------------------------------------
  // Bridge WebSocket Bidirecional — API 5 (NÃO-REST `/ws/nexusdesk`)
  // ---------------------------------------------------------------------------
  app.get('/ws/nexusdesk', { websocket: true }, (clientSocket, request) => {
    const urlObj = new URL(request.raw.url, 'http://gateway.internal');
    const wsUpstreamBase = upstreams.nexusdesk.replace(/^http/i, 'ws');
    const upstreamWsUrl = `${wsUpstreamBase}/ws/nexusdesk${urlObj.search}`;

    const upstreamHeaders = {
      'x-forwarded-for': request.headers['x-forwarded-for'] || request.ip,
    };
    if (request.headers.authorization) {
      upstreamHeaders.authorization = request.headers.authorization;
    }
    if (request.headers['x-agent-token']) {
      upstreamHeaders['x-agent-token'] = request.headers['x-agent-token'];
    }
    if (request.headers['x-tenant-id']) {
      upstreamHeaders['x-tenant-id'] = request.headers['x-tenant-id'];
    }
    if (request.headers['x-relay-token']) {
      upstreamHeaders['x-relay-token'] = String(request.headers['x-relay-token']).slice(0, 256);
    }

    clientSocket._socket?.setNoDelay?.(true);

    const pendingMessages = [];
    const upstream = new WebSocket(upstreamWsUrl, {
      headers: upstreamHeaders,
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
    });

    upstream.on('open', () => {
      upstream._socket?.setNoDelay?.(true);
      while (pendingMessages.length > 0 && upstream.readyState === WebSocket.OPEN) {
        upstream.send(pendingMessages.shift());
      }
    });

    upstream.on('message', (data) => {
      if (clientSocket.readyState === 1) {
        clientSocket.send(String(data));
      }
    });

    upstream.on('close', (code, reason) => {
      if (clientSocket.readyState === 1) {
        const safeCode = isValidWsCloseCode(code) ? code : 1000;
        const safeReason = Buffer.from(String(reason || '')).subarray(0, 120).toString('utf8');
        try {
          clientSocket.close(safeCode, safeReason);
        } catch {
          clientSocket.terminate?.();
        }
      }
    });

    upstream.on('error', () => {
      if (clientSocket.readyState === 1) {
        try {
          clientSocket.close(1011, 'Upstream WebSocket unavailable');
        } catch {
          clientSocket.terminate?.();
        }
      }
    });

    clientSocket.on('message', (msg) => {
      const str = String(msg);
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(str);
      } else if (upstream.readyState === WebSocket.CONNECTING && pendingMessages.length < 32) {
        pendingMessages.push(str);
      }
    });

    clientSocket.on('error', () => {
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        try {
          upstream.close();
        } catch {
          upstream.terminate?.();
        }
      }
    });

    clientSocket.on('close', () => {
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        try {
          upstream.close();
        } catch {
          upstream.terminate?.();
        }
      }
    });
  });

  return app;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT || 8000);
  const host = process.env.HOST || '0.0.0.0';
  buildApiGateway({ logger: true }).then((app) =>
    app.listen({ port, host }).then(() => {
      console.log(`[api-gateway] Online em http://${host}:${port} (Docs: /docs)`);
    }),
  );
}
