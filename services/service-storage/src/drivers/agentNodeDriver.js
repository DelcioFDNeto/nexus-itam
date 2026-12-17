// services/service-storage/src/drivers/agentNodeDriver.js
// =============================================================================
// Driver Híbrido 2 — Nexus Storage Node (HTTP + HMAC-SHA256)
// =============================================================================

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { normalizeVirtualVaultPath } from '../../../shared/security.js';

const KEEP_ALIVE_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  scheduling: 'lifo',
  timeout: 65_000,
});

const KEEP_ALIVE_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  scheduling: 'lifo',
  timeout: 65_000,
});

export function normalizeTlsFingerprint(fp) {
  return String(fp || '').toUpperCase().replace(/[^0-9A-F]/g, '');
}

// HTTPS com certificado autoassinado do Storage Node: a confiança vem da
// impressão digital SHA-256 registrada na conexão (pinning), conferida antes
// de o socket ser liberado para enviar qualquer requisição.
export function createPinnedHttpsAgent({ getPinnedFingerprint, onObservedFingerprint } = {}) {
  const agent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 60_000,
    maxSockets: 64,
    maxFreeSockets: 16,
    scheduling: 'lifo',
    timeout: 65_000,
  });
  agent.createConnection = (options, callback) => {
    let settled = false;
    const finish = (err, socket) => {
      if (settled) return;
      settled = true;
      callback(err, socket);
    };
    const socket = tls.connect({ ...options, rejectUnauthorized: false });
    socket.once('secureConnect', () => {
      const observed = socket.getPeerCertificate()?.fingerprint256 || '';
      onObservedFingerprint?.(observed);
      const pinned = getPinnedFingerprint?.();
      if (pinned && normalizeTlsFingerprint(observed) !== normalizeTlsFingerprint(pinned)) {
        const err = new Error(
          'A impressão digital TLS do Nexus Storage Node não confere com a registrada (certificado trocado ou possível interceptação).',
        );
        err.code = 'TLS_PIN_MISMATCH';
        socket.destroy(err);
        finish(err);
        return;
      }
      finish(null, socket);
    });
    socket.once('error', (err) => finish(err));
    return undefined;
  };
  return agent;
}

function createHeaderAccessor(rawHeaders = {}) {
  return {
    get(name) {
      if (!name) return null;
      const val = rawHeaders[String(name).toLowerCase()];
      if (Array.isArray(val)) return val.join(', ');
      return val !== undefined ? String(val) : null;
    },
  };
}

function sendKeepAliveHttpRequest(urlStr, { method = 'GET', headers = {}, bodyBuffer = null, timeoutMs = 8000, agent: agentOverride = null } = {}) {
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = agentOverride || (isHttps ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT);
  const upperMethod = String(method || 'GET').toUpperCase();
  const hasPayload = !['GET', 'HEAD'].includes(upperMethod) && bodyBuffer && bodyBuffer.length > 0;

  const finalHeaders = {
    Connection: 'keep-alive',
    ...headers,
  };
  if (!['GET', 'HEAD'].includes(upperMethod)) {
    finalHeaders['Content-Length'] = hasPayload ? bodyBuffer.length : 0;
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
        headers: finalHeaders,
        agent,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const buffer = Buffer.concat(chunks);
          const status = res.statusCode || 500;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: createHeaderAccessor(res.headers),
            buffer,
            reusedSocket: Boolean(req.reusedSocket),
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
        const timeoutErr = new Error(`Timeout após ${timeoutMs}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        req.destroy(timeoutErr);
        reject(timeoutErr);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      err.reusedSocket = Boolean(req.reusedSocket);
      reject(err);
    });

    if (hasPayload) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

// GET em streaming: resolve assim que chegam os cabeçalhos e entrega o corpo
// como stream. O timeout é de inatividade (sem bytes por idleTimeoutMs), não
// de duração total, para arquivos grandes em links lentos.
function openKeepAliveStream(urlStr, { headers = {}, headerTimeoutMs = 15_000, idleTimeoutMs = 60_000, agent: agentOverride = null } = {}) {
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = agentOverride || (isHttps ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT);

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
        const status = res.statusCode || 500;
        if (status !== 200) {
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            if (total < 64 * 1024) chunks.push(c);
            total += c.length;
          });
          res.on('end', () => {
            let data = null;
            try {
              data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              data = null;
            }
            const err = new Error(data?.message || `Falha na leitura remota (${status})`);
            err.code = data?.error || 'READ_FAILED';
            err.statusCode = status === 404 ? 404 : status >= 500 ? 502 : status;
            reject(err);
          });
          res.on('error', reject);
          return;
        }
        req.setTimeout(idleTimeoutMs, () => {
          const idleErr = new Error(`Storage Node sem resposta por ${idleTimeoutMs} ms durante a leitura.`);
          idleErr.code = 'ETIMEDOUT';
          req.destroy(idleErr);
          res.destroy(idleErr);
        });
        resolve({ res, reusedSocket: Boolean(req.reusedSocket) });
      },
    );
    req.setNoDelay(true);
    req.setTimeout(headerTimeoutMs, () => {
      if (settled) return;
      settled = true;
      const timeoutErr = new Error(`Timeout após ${headerTimeoutMs}ms`);
      timeoutErr.code = 'ETIMEDOUT';
      req.destroy(timeoutErr);
      reject(timeoutErr);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      err.reusedSocket = Boolean(req.reusedSocket);
      reject(err);
    });
    req.end();
  });
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf || Buffer.alloc(0)).digest('hex');
}

export function signAgentNodeHeaders({ hmacToken, method, pathWithQuery, rawBody = Buffer.alloc(0), ts = Date.now() }) {
  const tsStr = String(ts);
  const m = String(method || 'GET').toUpperCase();
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const bodyHash = sha256Hex(bodyBuf);
  const canonical = `${tsStr}.${m}.${pathWithQuery}.${bodyHash}`;
  const sig = crypto.createHmac('sha256', String(hmacToken || '')).update(canonical, 'utf8').digest('hex');
  return {
    'x-nexus-ts': tsStr,
    'x-nexus-sig': sig,
  };
}

export function createAgentNodeDriver(connection, credentials = {}) {
  const rawEndpoint = String(
    connection.endpoint_url ||
      connection.endpointUrl ||
      credentials.endpointUrl ||
      (connection.host ? `http://${connection.host}:${connection.port || 9443}` : ''),
  )
    .trim()
    .replace(/\/+$/, '');
  const baseUrl =
    rawEndpoint && !/^https?:\/\//i.test(rawEndpoint) && !rawEndpoint.includes('://')
      ? `http://${rawEndpoint}`
      : rawEndpoint;
  const hmacToken = String(credentials.hmacToken || credentials.token || '');
  const pinnedFingerprint = String(credentials.tlsFingerprint || '').trim();
  let observedTlsFingerprint = null;
  let streamingWriteSupport = null;
  const isTlsEndpoint = /^https:\/\//i.test(baseUrl);
  const tlsAgent = isTlsEndpoint
    ? createPinnedHttpsAgent({
        getPinnedFingerprint: () => pinnedFingerprint,
        onObservedFingerprint: (fp) => {
          observedTlsFingerprint = fp || observedTlsFingerprint;
        },
      })
    : null;

  function resolveRemotePath(virtualPath) {
    const vPath = normalizeVirtualVaultPath(virtualPath || '/');
    const rootPath = normalizeVirtualVaultPath(connection.root_path || connection.rootPath || '/');
    if (rootPath === '/') return vPath;
    if (vPath === '/') return rootPath;
    return `${rootPath}${vPath}`;
  }

  async function signedRequest(method, pathWithQuery, { body = null, headers = {}, timeoutMs = 8000 } = {}) {
    if (!baseUrl) {
      const err = new Error('Endpoint do Nexus Storage Node ausente.');
      err.statusCode = 400;
      throw err;
    }
    let rawBody = Buffer.alloc(0);
    const reqHeaders = { ...headers };
    if (body !== null && body !== undefined) {
      if (Buffer.isBuffer(body)) {
        rawBody = body;
        if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/octet-stream';
      } else if (typeof body === 'object') {
        rawBody = Buffer.from(JSON.stringify(body), 'utf8');
        reqHeaders['content-type'] = 'application/json';
      } else {
        rawBody = Buffer.from(String(body), 'utf8');
      }
    }

    const authHeaders = signAgentNodeHeaders({
      hmacToken,
      method,
      pathWithQuery,
      rawBody,
    });
    Object.assign(reqHeaders, authHeaders);

    const targetUrl = `${baseUrl}${pathWithQuery}`;
    let res;
    try {
      try {
        res = await sendKeepAliveHttpRequest(targetUrl, {
          method,
          headers: reqHeaders,
          bodyBuffer: rawBody,
          timeoutMs,
          agent: tlsAgent,
        });
      } catch (firstErr) {
        if (firstErr?.reusedSocket && ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(firstErr?.code)) {
          const freshAuth = signAgentNodeHeaders({
            hmacToken,
            method,
            pathWithQuery,
            rawBody,
          });
          res = await sendKeepAliveHttpRequest(targetUrl, {
            method,
            headers: { ...reqHeaders, ...freshAuth },
            bodyBuffer: rawBody,
            timeoutMs,
            agent: tlsAgent,
          });
        } else {
          throw firstErr;
        }
      }
    } catch (fetchErr) {
      const err = new Error(`Nexus Storage Node inacessível (${fetchErr.message || 'offline'}).`);
      err.code = 'UPSTREAM_UNAVAILABLE';
      err.statusCode = 502;
      throw err;
    }

    const buffer = res.buffer;
    let data = null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      try {
        data = JSON.parse(buffer.toString('utf8'));
      } catch {
        data = null;
      }
    }
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      buffer,
      data,
      reusedSocket: Boolean(res.reusedSocket),
    };
  }

  const HEALTH_DISK_CACHE_TTL_MS = 60_000;
  let cachedDiskTelemetry = null;

  return {
    providerType: 'agent_node',

    async testConnection({ forceRefresh = false } = {}) {
      const coldStart = Date.now();
      try {
        // 1. Sonda ultraleve (GET /stat?path=/): valida HMAC-SHA256 + acesso ao chroot
        //    sem disparar varredura recursiva de disco em nós Storage Node legados.
        let rttMs = null;
        let coldLatencyMs = null;
        let reusedSocket = false;
        let statSupported = false;

        try {
          const statStart = Date.now();
          let statRes = await signedRequest('GET', '/stat?path=%2F', { timeoutMs: 4000 });
          coldLatencyMs = Date.now() - statStart;
          if (statRes.ok) {
            statSupported = true;
            rttMs = coldLatencyMs;
            reusedSocket = Boolean(statRes.reusedSocket);
            if (!reusedSocket) {
              const warmStart = Date.now();
              const warmStat = await signedRequest('GET', '/stat?path=%2F', { timeoutMs: 4000 });
              if (warmStat.ok) {
                rttMs = Date.now() - warmStart;
                reusedSocket = Boolean(warmStat.reusedSocket);
              }
            }
          } else if (statRes.status === 401 || statRes.status === 403) {
            return {
              ok: false,
              status: 'error',
              latencyMs: coldLatencyMs,
              error: statRes.data?.message || statRes.data?.error || `HTTP ${statRes.status}`,
            };
          }
        } catch (statErr) {
          if (statErr?.code === 'UPSTREAM_UNAVAILABLE') {
            throw statErr;
          }
        }

        // 2. Telemetria de espaço em disco (/health) com cache de 60s para evitar
        //    varredura recursiva bloqueante em nós com centenas/milhares de arquivos.
        const now = Date.now();
        const cacheFresh =
          !forceRefresh &&
          cachedDiskTelemetry &&
          now - cachedDiskTelemetry.at < HEALTH_DISK_CACHE_TTL_MS;

        let diskTelemetry = cacheFresh ? cachedDiskTelemetry : null;
        let diskScanMs = cachedDiskTelemetry?.diskScanMs ?? null;

        if (!diskTelemetry) {
          const healthStart = Date.now();
          const res = await signedRequest('GET', '/health');
          diskScanMs = Date.now() - healthStart;
          if (!res.ok) {
            return {
              ok: false,
              status: 'error',
              latencyMs: rttMs ?? diskScanMs,
              error: res.data?.message || res.data?.error || `HTTP ${res.status}`,
            };
          }

          if (!statSupported) {
            coldLatencyMs = diskScanMs;
            rttMs = diskScanMs;
            reusedSocket = Boolean(res.reusedSocket);
            if (!reusedSocket) {
              const warmStart = Date.now();
              try {
                const warmRes = await signedRequest('GET', '/health', { timeoutMs: 4000 });
                if (warmRes.ok) {
                  rttMs = Date.now() - warmStart;
                  reusedSocket = Boolean(warmRes.reusedSocket);
                }
              } catch {
                // Mantém medição inicial
              }
            }
          }

          diskTelemetry = {
            at: Date.now(),
            freeBytes: Number(res.data?.freeBytes ?? 0),
            totalBytes: Number(res.data?.totalBytes ?? res.data?.quotaBytes ?? 0),
            usedBytes: Number(res.data?.usedBytes ?? 0),
            diskScanMs,
            storageNodeOutdated: res.data?.keepAlive !== true && diskScanMs > 120,
          };
          cachedDiskTelemetry = diskTelemetry;
        }

        return {
          ok: true,
          status: 'connected',
          driver: 'agent_node',
          latencyMs: Math.max(1, rttMs ?? diskScanMs ?? 1),
          freeBytes: diskTelemetry.freeBytes,
          totalBytes: diskTelemetry.totalBytes,
          usedBytes: diskTelemetry.usedBytes,
          tlsFingerprint: observedTlsFingerprint,
          transportDetails: {
            keepAlive: true,
            reusedSocket,
            coldLatencyMs: coldLatencyMs ?? rttMs ?? 0,
            diskScanMs: diskTelemetry.diskScanMs,
            storageNodeOutdated: Boolean(diskTelemetry.storageNodeOutdated),
            encrypted: isTlsEndpoint,
            tlsPinned: Boolean(pinnedFingerprint),
          },
        };
      } catch (err) {
        return {
          ok: false,
          status: 'error',
          latencyMs: Date.now() - coldStart,
          error: err.message || 'Falha ao conectar ao Nexus Storage Node.',
          tlsFingerprint: observedTlsFingerprint,
        };
      }
    },

    async statfs() {
      const res = await signedRequest('GET', '/statfs');
      if (!res.ok) {
        const err = new Error(res.data?.message || `Falha em /statfs (${res.status})`);
        err.statusCode = res.status >= 500 ? 502 : res.status;
        throw err;
      }
      return res.data;
    },

    async mkdir(virtualPath) {
      const rPath = resolveRemotePath(virtualPath);
      const res = await signedRequest('POST', '/mkdir', {
        body: { path: rPath, recursive: true },
      });
      if (!res.ok) {
        const err = new Error(res.data?.message || `Falha ao criar pasta (${res.status})`);
        err.code = res.data?.error || 'MKDIR_FAILED';
        err.statusCode = res.status >= 500 ? 502 : res.status;
        throw err;
      }
      return { ok: true, path: rPath };
    },

    async mkdirBatch(virtualPaths = []) {
      const list = Array.isArray(virtualPaths) ? virtualPaths.filter(Boolean) : [];
      if (list.length === 0) return { ok: true, created: [] };
      const remotePaths = list.map((vp) => resolveRemotePath(vp));
      const res = await signedRequest('POST', '/mkdir-batch', {
        body: { paths: remotePaths, recursive: true },
      });
      if (res.ok) {
        return { ok: true, created: remotePaths };
      }
      if (res.status === 404) {
        await Promise.all(list.map((vp) => this.mkdir(vp)));
        return { ok: true, created: remotePaths };
      }
      const err = new Error(res.data?.message || `Falha ao criar pastas em lote (${res.status})`);
      err.code = res.data?.error || 'MKDIR_BATCH_FAILED';
      err.statusCode = res.status >= 500 ? 502 : res.status;
      throw err;
    },

    async writeFile(virtualPath, buffer) {
      const rPath = resolveRemotePath(virtualPath);
      const q = `/files?path=${encodeURIComponent(rPath)}`;
      let res = await signedRequest('PUT', q, {
        body: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || ''),
      });
      if (!res.ok && res.status === 404) {
        const parts = rPath.split('/').filter(Boolean);
        if (parts.length > 1) {
          const parentDir = `/${parts.slice(0, -1).join('/')}`;
          await signedRequest('POST', '/mkdir', {
            body: { path: parentDir, recursive: true },
          });
          res = await signedRequest('PUT', q, {
            body: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || ''),
          });
        }
      }
      if (!res.ok) {
        const err = new Error(res.data?.message || `Falha na escrita remota (${res.status})`);
        err.code = res.data?.error || (res.status === 413 ? 'QUOTA_EXCEEDED' : 'WRITE_FAILED');
        err.statusCode = res.status === 413 ? 413 : res.status >= 500 ? 502 : res.status;
        throw err;
      }
      return res.data || { ok: true, size: buffer.length };
    },

    async readFile(virtualPath, { rangeHeader } = {}) {
      const rPath = resolveRemotePath(virtualPath);
      const q = `/files?path=${encodeURIComponent(rPath)}`;
      const headers = {};
      if (rangeHeader) headers.Range = rangeHeader;
      const res = await signedRequest('GET', q, { headers });
      if (res.status === 416) {
        const err = new Error('Range Not Satisfiable');
        err.code = 'RANGE_NOT_SATISFIABLE';
        err.statusCode = 416;
        throw err;
      }
      if (!res.ok) {
        const err = new Error(res.data?.message || `Arquivo não encontrado no storage (${res.status})`);
        err.code = res.data?.error || 'READ_FAILED';
        err.statusCode = res.status === 404 ? 404 : res.status >= 500 ? 502 : res.status;
        throw err;
      }
      return {
        status: res.status,
        buffer: res.buffer,
        contentRange: res.headers.get('content-range') || null,
        acceptRanges: res.headers.get('accept-ranges') || 'bytes',
      };
    },

    // Storage Node antigo não tem /files/stream: a plataforma cai para a
    // gravação em buffer (até 100 MB) e pede atualização acima disso.
    async supportsStreamingWrite() {
      if (streamingWriteSupport !== null) return streamingWriteSupport;
      try {
        const res = await signedRequest('GET', '/health', { timeoutMs: 6000 });
        streamingWriteSupport = Boolean(res.ok && Array.isArray(res.data?.capabilities) && res.data.capabilities.includes('stream-write'));
      } catch {
        streamingWriteSupport = false;
      }
      return streamingWriteSupport;
    },

    async writeStream(virtualPath, openSource, { size, sha256 } = {}) {
      if (!(await this.supportsStreamingWrite())) {
        const err = new Error('Este Nexus Storage Node não aceita envio em streaming.');
        err.code = 'STREAM_WRITE_UNSUPPORTED';
        err.statusCode = 501;
        throw err;
      }
      const rPath = resolveRemotePath(virtualPath);
      const q = `/files/stream?path=${encodeURIComponent(rPath)}`;
      const ts = String(Date.now());
      const canonical = `${ts}.PUT.${q}.${String(sha256).toLowerCase()}`;
      const sig = crypto.createHmac('sha256', hmacToken).update(canonical, 'utf8').digest('hex');
      const parsed = new URL(`${baseUrl}${q}`);
      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;
      const agent = tlsAgent || (isHttps ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT);

      const result = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, value) => {
          if (settled) return;
          settled = true;
          fn(value);
        };
        const req = transport.request(
          {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: `${parsed.pathname}${parsed.search}`,
            method: 'PUT',
            agent,
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(size),
              'x-nexus-content-sha256': String(sha256).toLowerCase(),
              'x-nexus-ts': ts,
              'x-nexus-sig': sig,
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              let data = null;
              try {
                data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {
                data = null;
              }
              done(resolve, { status: res.statusCode || 500, data });
            });
            res.on('error', (e) => done(reject, e));
          },
        );
        req.setTimeout(120_000, () => req.destroy(new Error('Storage Node sem resposta por 2 min durante o envio.')));
        req.on('error', (e) => done(reject, e));
        const source = openSource();
        source.on('error', (e) => {
          req.destroy(e);
          done(reject, e);
        });
        source.pipe(req);
      });

      if (result.status >= 200 && result.status < 300) return result.data || { ok: true };
      const err = new Error(result.data?.message || `Falha no envio em streaming (${result.status})`);
      err.code = result.data?.error || (result.status === 413 ? 'QUOTA_EXCEEDED' : 'WRITE_FAILED');
      err.statusCode = result.status === 413 ? 413 : result.status >= 500 ? 502 : result.status;
      throw err;
    },

    async createReadStream(virtualPath) {
      if (!baseUrl) {
        const err = new Error('Endpoint do Nexus Storage Node ausente.');
        err.statusCode = 400;
        throw err;
      }
      const rPath = resolveRemotePath(virtualPath);
      const q = `/files?path=${encodeURIComponent(rPath)}`;
      const targetUrl = `${baseUrl}${q}`;
      const sign = () => signAgentNodeHeaders({ hmacToken, method: 'GET', pathWithQuery: q, rawBody: Buffer.alloc(0) });
      try {
        try {
          return (await openKeepAliveStream(targetUrl, { headers: sign(), agent: tlsAgent })).res;
        } catch (firstErr) {
          if (firstErr?.reusedSocket && ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(firstErr?.code)) {
            return (await openKeepAliveStream(targetUrl, { headers: sign(), agent: tlsAgent })).res;
          }
          throw firstErr;
        }
      } catch (err) {
        if (err?.statusCode) throw err;
        const wrapped = new Error(`Nexus Storage Node inacessível (${err?.message || 'offline'}).`);
        wrapped.code = 'UPSTREAM_UNAVAILABLE';
        wrapped.statusCode = 502;
        throw wrapped;
      }
    },

    async rename(fromVirtualPath, toVirtualPath) {
      const fromPath = resolveRemotePath(fromVirtualPath);
      const toPath = resolveRemotePath(toVirtualPath);
      const res = await signedRequest('POST', '/rename', {
        body: { fromPath, toPath },
      });
      if (!res.ok) {
        const err = new Error(res.data?.message || `Falha ao renomear/mover (${res.status})`);
        err.statusCode = res.status >= 500 ? 502 : res.status;
        throw err;
      }
      return { ok: true };
    },

    async copy(fromVirtualPath, toVirtualPath) {
      const fromPath = resolveRemotePath(fromVirtualPath);
      const toPath = resolveRemotePath(toVirtualPath);
      const res = await signedRequest('POST', '/copy', {
        body: { fromPath, toPath },
      });
      if (!res.ok) {
        const err = new Error(res.data?.message || `Falha ao copiar (${res.status})`);
        err.code = res.data?.error || (res.status === 413 ? 'QUOTA_EXCEEDED' : 'COPY_FAILED');
        err.statusCode = res.status === 413 ? 413 : res.status >= 500 ? 502 : res.status;
        throw err;
      }
      return { ok: true };
    },

    async remove(virtualPath, { recursive = true } = {}) {
      const rPath = resolveRemotePath(virtualPath);
      const q = `/files?path=${encodeURIComponent(rPath)}&recursive=${recursive ? 'true' : 'false'}`;
      const res = await signedRequest('DELETE', q);
      if (!res.ok && res.status !== 404) {
        const err = new Error(res.data?.message || `Falha ao excluir (${res.status})`);
        err.statusCode = res.status >= 500 ? 502 : res.status;
        throw err;
      }
      return { ok: true };
    },
  };
}
