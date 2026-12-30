// portal-colaborador/src/services/nexusApi.js
// =============================================================================
// Cliente HTTP JWT + Canal WebSocket Bidirecional (100% Independente do Firebase)
// =============================================================================

const STORAGE_TOKEN_KEY = 'nexus_portal_jwt_v3';
const STORAGE_USER_KEY = 'nexus_portal_user_v3';
const REMEMBER_PREF_KEY = 'nexus_portal_remember_me_v3';
const REMEMBERED_EMAIL_KEY = 'nexus_portal_saved_email_v3';

function isLocalHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isLocalGatewayUrl(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url);
}

export function resolveGatewayBaseUrl() {
  const rawEnv = String(import.meta.env.VITE_API_GATEWAY_URL || '').trim().replace(/\/$/, '');

  if (typeof window !== 'undefined' && window.location?.hostname) {
    const browserIsLocal = isLocalHostname(window.location.hostname);

    if (rawEnv && (!isLocalGatewayUrl(rawEnv) || browserIsLocal)) {
      if (window.location.protocol === 'https:' && rawEnv.startsWith('http://') && !browserIsLocal) {
        return rawEnv.replace(/^http:\/\//i, 'https://');
      }
      return rawEnv;
    }

    // Em VPS via IP (:3001) ou domínio HTTPS sem build-arg explícito, utiliza o
    // reverse-proxy Nginx embarcado no próprio container (`location /api` e `/ws/`).
    if (!browserIsLocal && window.location.origin && window.location.origin !== 'null') {
      return window.location.origin.replace(/\/$/, '');
    }

    // Docker local na porta 3001 também possui proxy Nginx embarcado
    if (browserIsLocal && window.location.port === '3001') {
      return window.location.origin.replace(/\/$/, '');
    }
  }

  return rawEnv || 'http://localhost:8000';
}

export const GATEWAY_BASE_URL = resolveGatewayBaseUrl();

let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === 'function' ? fn : null;
}

function isJwtExpired(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return false;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    const payload = JSON.parse(atob(b64 + pad));
    if (typeof payload?.exp === 'number' && payload.exp > 0) {
      return Date.now() / 1000 >= payload.exp - 30;
    }
    return false;
  } catch {
    return false;
  }
}

export function getRememberedLoginPref() {
  try {
    const rawPref = localStorage.getItem(REMEMBER_PREF_KEY);
    const rememberMe = rawPref === null ? true : rawPref === '1' || rawPref === 'true';
    const savedEmail = String(localStorage.getItem(REMEMBERED_EMAIL_KEY) || '').trim();
    return { rememberMe, savedEmail };
  } catch {
    return { rememberMe: true, savedEmail: '' };
  }
}

export function saveRememberedLoginPref({ rememberMe = true, email = '' } = {}) {
  try {
    localStorage.setItem(REMEMBER_PREF_KEY, rememberMe ? '1' : '0');
    if (rememberMe && email) {
      localStorage.setItem(REMEMBERED_EMAIL_KEY, String(email).trim());
    } else if (!rememberMe) {
      localStorage.removeItem(REMEMBERED_EMAIL_KEY);
    }
  } catch {
    // ignore storage restrictions
  }
}

function readSessionFromStorage(storage) {
  try {
    if (!storage) return null;
    const token = storage.getItem(STORAGE_TOKEN_KEY);
    const rawUser = storage.getItem(STORAGE_USER_KEY);
    if (!token || !rawUser) return null;
    if (isJwtExpired(token)) {
      storage.removeItem(STORAGE_TOKEN_KEY);
      storage.removeItem(STORAGE_USER_KEY);
      return null;
    }
    return { token, user: JSON.parse(rawUser) };
  } catch {
    return null;
  }
}

export function getStoredSession() {
  const fromSession =
    typeof sessionStorage !== 'undefined' ? readSessionFromStorage(sessionStorage) : null;
  if (fromSession) {
    return { ...fromSession, persistent: false };
  }
  const fromLocal =
    typeof localStorage !== 'undefined' ? readSessionFromStorage(localStorage) : null;
  if (fromLocal) {
    return { ...fromLocal, persistent: true };
  }
  return null;
}

export function saveStoredSession(token, user, options = {}) {
  let persistent = options.rememberMe;
  if (typeof persistent !== 'boolean') {
    const hasLocal =
      typeof localStorage !== 'undefined' && Boolean(localStorage.getItem(STORAGE_TOKEN_KEY));
    const hasSession =
      typeof sessionStorage !== 'undefined' && Boolean(sessionStorage.getItem(STORAGE_TOKEN_KEY));
    persistent = hasLocal && !hasSession;
  }

  try {
    if (persistent && typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_TOKEN_KEY, token);
      localStorage.setItem(STORAGE_USER_KEY, JSON.stringify(user));
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(STORAGE_TOKEN_KEY);
        sessionStorage.removeItem(STORAGE_USER_KEY);
      }
      return;
    }
  } catch {
    // fallback para sessionStorage se localStorage estiver bloqueado
  }

  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.setItem(STORAGE_TOKEN_KEY, token);
    sessionStorage.setItem(STORAGE_USER_KEY, JSON.stringify(user));
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(STORAGE_TOKEN_KEY);
      localStorage.removeItem(STORAGE_USER_KEY);
    }
  } catch {
    // ignore
  }
}

export function clearStoredSession() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(STORAGE_TOKEN_KEY);
      sessionStorage.removeItem(STORAGE_USER_KEY);
    }
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(STORAGE_TOKEN_KEY);
      localStorage.removeItem(STORAGE_USER_KEY);
    }
  } catch {
    // ignore
  }
}

async function request(path, options = {}) {
  const session = getStoredSession();
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers = {
    Accept: 'application/json',
    ...(!isFormData && options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(session?.token ? { Authorization: `Bearer ${session.token}` } : {}),
    ...(options.headers || {}),
  };

  const res = await fetch(`${GATEWAY_BASE_URL}${path}`, {
    ...options,
    headers,
    body: isFormData ? options.body : options.body ? JSON.stringify(options.body) : undefined,
  });

  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  const data = isJson ? await res.json().catch(() => ({})) : {};

  if (res.status === 401 && path !== '/api/v1/auth/login') {
    clearStoredSession();
    unauthorizedHandler?.(data.message || 'Sua sessão expirou. Faça login novamente.');
  }

  if (!res.ok) {
    const err = new Error(data.message || `Falha na requisição (${res.status})`);
    err.status = res.status;
    err.code = data.error || `HTTP_${res.status}`;
    throw err;
  }

  if (!isJson) {
    const arrayBuffer = await res.arrayBuffer();
    return {
      ok: true,
      status: res.status,
      contentType,
      contentDisposition: res.headers.get('content-disposition') || '',
      agentVersion: res.headers.get('x-nexus-agent-version') || '',
      agentPatrimony: res.headers.get('x-nexus-agent-patrimony') || '',
      agentConfigured: res.headers.get('x-nexus-agent-configured') === 'true',
      blob: new Blob([arrayBuffer], { type: contentType || 'application/octet-stream' }),
      arrayBuffer,
    };
  }

  return data;
}

export const portalApi = {
  getHealth: () => request('/health'),

  login: async (email, password, { rememberMe = false } = {}) => {
    const data = await request('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password, rememberMe: Boolean(rememberMe) },
    });
    saveStoredSession(data.accessToken, data.user, { rememberMe: Boolean(rememberMe) });
    saveRememberedLoginPref({ rememberMe: Boolean(rememberMe), email });
    return data;
  },

  getProfile: () => request('/api/v1/auth/me'),

  // API 1 (REST) — Ativos sob Custódia (mine=1 garante escopo individual também para owner/admin)
  listMyAssets: () => request('/api/v1/assets?mine=1'),

  // Configuração do Tenant + Pacote Pré-Configurado do Agente Windows (NexusAgent.exe + config.json + patrimônio)
  getAgentConfigStatus: () => request('/api/v1/auth/agent-config/status'),
  getAgentConfig: ({ assetId = '', patrimony = '' } = {}) => {
    const q = new URLSearchParams();
    if (assetId) q.set('assetId', String(assetId));
    if (patrimony) q.set('patrimony', String(patrimony));
    const qs = q.toString();
    return request(`/api/v1/agent/config${qs ? `?${qs}` : ''}`);
  },
  downloadAgentConfigJson: ({ assetId = '', patrimony = '' } = {}) => {
    const q = new URLSearchParams();
    if (assetId) q.set('assetId', String(assetId));
    if (patrimony) q.set('patrimony', String(patrimony));
    q.set('download', '1');
    return request(`/api/v1/agent/config?${q.toString()}`);
  },
  downloadAgentPackage: ({ assetId = '', patrimony = '' } = {}) => {
    const q = new URLSearchParams();
    if (assetId) q.set('assetId', String(assetId));
    if (patrimony) q.set('patrimony', String(patrimony));
    const qs = q.toString();
    return request(`/api/v1/agent/package${qs ? `?${qs}` : ''}`);
  },

  // Computadores com a pasta do Nexus Vault no Explorer
  listSyncDevices: () => request('/api/v1/auth/sync-devices'),
  createSyncPairing: () => request('/api/v1/auth/sync-devices/pairing', { method: 'POST', body: {} }),
  disconnectSyncDevice: (deviceId, { wipe = false } = {}) =>
    request(`/api/v1/auth/sync-devices/${encodeURIComponent(deviceId)}${wipe ? '?wipe=1' : ''}`, { method: 'DELETE' }),

  // API 2 (REST) — Chamados de Suporte
  listMyTickets: () => request('/api/v1/tickets'),
  getTicketDetail: (id) => request(`/api/v1/tickets/${id}`),
  createTicket: (payload) =>
    request('/api/v1/tickets', {
      method: 'POST',
      body: payload,
    }),
  addTicketComment: (id, messageOrPayload, attachments = []) => {
    const body =
      typeof messageOrPayload === 'object' && messageOrPayload !== null
        ? {
            message: messageOrPayload.message || '',
            attachments: Array.isArray(messageOrPayload.attachments)
              ? messageOrPayload.attachments
              : [],
          }
        : {
            message: messageOrPayload || '',
            attachments: Array.isArray(attachments) ? attachments : [],
          };
    return request(`/api/v1/tickets/${id}/comments`, {
      method: 'POST',
      body,
    });
  },

  // API 3 (REST) — Termos Jurídicos CLT & Verificação Criptográfica
  listMyTerms: () => request('/api/v1/compliance/terms'),
  signTerm: (id) =>
    request(`/api/v1/compliance/terms/${id}/sign`, {
      method: 'POST',
    }),
  verifyTermIntegrity: (id) => request(`/api/v1/compliance/terms/${id}/verify`),

  // API 6 (REST) — Arquivos & Nuvem Corporativa (`service-storage`)
  getStorageHealth: () => request('/api/v1/storage/health'),
  getStorageQuota: () => request('/api/v1/storage/quota'),
  listStorageNodes: (params = {}) => {
    if (!params || typeof params === 'string') {
      const qs =
        params && params !== 'force-401-not-used' ? `?parentId=${encodeURIComponent(params)}` : '';
      return request(`/api/v1/storage/nodes${qs}`);
    }
    const clean = Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''),
    );
    const qs = new URLSearchParams(clean).toString();
    return request(`/api/v1/storage/nodes${qs ? `?${qs}` : ''}`);
  },
  createStorageFolder: (payload) =>
    request('/api/v1/storage/folders', { method: 'POST', body: payload }),
  uploadStorageFile: (fileOrFormData, options = {}) => {
    if (typeof FormData !== 'undefined' && fileOrFormData instanceof FormData) {
      return request('/api/v1/storage/upload', { method: 'POST', body: fileOrFormData });
    }
    const form = new FormData();
    if (options.parentId) form.append('parentId', String(options.parentId));
    if (options.fileName) form.append('fileName', String(options.fileName));
    form.append('conflictPolicy', options.conflictPolicy || 'version');
    if (fileOrFormData instanceof Blob) {
      form.append('file', fileOrFormData, options.fileName || fileOrFormData.name || 'upload.bin');
    } else if (fileOrFormData?.file) {
      if (fileOrFormData.parentId) form.set('parentId', String(fileOrFormData.parentId));
      if (fileOrFormData.fileName) form.set('fileName', String(fileOrFormData.fileName));
      form.append('file', fileOrFormData.file, fileOrFormData.fileName || fileOrFormData.file.name || 'upload.bin');
    }
    return request('/api/v1/storage/upload', { method: 'POST', body: form });
  },
  downloadStorageFile: (nodeId) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}/download`),
  // Lixeira pessoal: restaurar o que a própria pessoa excluiu
  listMyStorageTrash: () => request('/api/v1/storage/my-trash'),
  restoreMyStorageTrash: (nodeId) =>
    request(`/api/v1/storage/my-trash/${encodeURIComponent(nodeId)}/restore`, { method: 'POST', body: {} }),
  listStorageVersions: (nodeId) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}/versions`),
  restoreStorageVersion: (nodeId, version) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}/versions/${Number(version)}/restore`, {
      method: 'POST',
      body: {},
    }),
  // Download nativo (arquivo, uma versão dele ou pasta em ZIP) com ticket de uso único
  prepareStorageDownload: ({ nodeIds = [], archiveName, forceZip = false, version } = {}) =>
    request('/api/v1/storage/downloads', {
      method: 'POST',
      body: {
        nodeIds,
        ...(archiveName ? { archiveName } : {}),
        ...(version ? { version } : {}),
        forceZip: Boolean(forceZip),
        tzOffsetMinutes: new Date().getTimezoneOffset(),
      },
    }),
  getStorageDownloadStatus: (ticketId) =>
    request(`/api/v1/storage/downloads/${encodeURIComponent(ticketId)}`),
  buildStorageDownloadUrl: (downloadPath) => `${GATEWAY_BASE_URL}${downloadPath}`,
  previewStorageFile: (nodeId) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}/preview`),
  deleteStorageNode: (nodeId) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' }),
  renameStorageNode: (nodeId, name) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'PATCH',
      body: { name },
    }),
  updateStorageNode: (nodeId, payload) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'PATCH',
      body: payload,
    }),
  copyStorageNode: (nodeId, payload = {}) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}/copy`, {
      method: 'POST',
      body: payload,
    }),
  extractStorageArchive: (nodeId, payload = {}) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}/extract`, {
      method: 'POST',
      body: payload,
    }),
  createStorageDesktopSession: (nodeId) =>
    request(`/api/v1/storage/nodes/${encodeURIComponent(nodeId)}/desktop-session`, {
      method: 'POST',
      body: {},
    }),
  getStorageDesktopSessionStatus: (sessionToken) =>
    request(`/api/v1/storage/desktop-sessions/${encodeURIComponent(sessionToken)}/status`),
  closeStorageDesktopSession: (sessionToken) =>
    request(`/api/v1/storage/desktop-sessions/${encodeURIComponent(sessionToken)}/close`, {
      method: 'POST',
      body: {},
    }),
  createSheet: (payload) =>
    request('/api/v1/storage/sheets', { method: 'POST', body: payload }),
  getSheet: (sheetId) =>
    request(`/api/v1/storage/sheets/${encodeURIComponent(sheetId)}`),
  saveSheet: (sheetId, payload) =>
    request(`/api/v1/storage/sheets/${encodeURIComponent(sheetId)}/save`, {
      method: 'POST',
      body: payload,
    }),
  exportSheet: (sheetId, format = 'xlsx') =>
    request(`/api/v1/storage/sheets/${encodeURIComponent(sheetId)}/export?format=${encodeURIComponent(format)}`),
  getSheetHistory: (sheetId) =>
    request(`/api/v1/storage/sheets/${encodeURIComponent(sheetId)}/history`),

  // API 5 (NÃO-REST) — Conexão WebSocket Bidirecional Full-Duplex com Backoff & Watchdog
  connectRealtimeStream(token, onFrame, onStatusChange, onReconnected) {
    const wsBase = GATEWAY_BASE_URL.replace(/^http/i, 'ws');
    const url = `${wsBase}/ws/nexusdesk?token=${encodeURIComponent(token)}&client=vue3-portal`;

    let ws = null;
    let closedManually = false;
    let authRejected = false;
    let reconnectTimer = null;
    let pingInterval = null;
    let pongTimeout = null;
    let attempt = 0;
    let hadConnectedBefore = false;

    const clearTimers = () => {
      clearInterval(pingInterval);
      clearTimeout(pongTimeout);
      clearTimeout(reconnectTimer);
    };

    const scheduleReconnect = () => {
      if (closedManually || authRejected) return;
      const baseDelay = Math.min(1500 * 2 ** attempt, 25000);
      const jitter = Math.floor(Math.random() * 600);
      attempt += 1;
      reconnectTimer = setTimeout(connect, baseDelay + jitter);
    };

    const connect = () => {
      if (closedManually || authRejected) return;
      clearTimers();
      onStatusChange?.('connecting');
      ws = new WebSocket(url);

      ws.onopen = () => {
        onStatusChange?.('connected');
        pingInterval = setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ action: 'ping', id: `vue-${Date.now()}` }));
            clearTimeout(pongTimeout);
            pongTimeout = setTimeout(() => {
              if (ws?.readyState === WebSocket.OPEN) {
                ws.close(4000, 'Heartbeat timeout');
              }
            }, 15000);
          }
        }, 25000);
      };

      ws.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(evt.data);
          if (parsed.event === 'auth.rejected') {
            authRejected = true;
            clearStoredSession();
            unauthorizedHandler?.(parsed.message || 'Sessão WebSocket expirada.');
            return;
          }
          if (parsed.event === 'pong') {
            clearTimeout(pongTimeout);
          }
          if (parsed.event === 'welcome') {
            attempt = 0;
            if (hadConnectedBefore) {
              onReconnected?.();
            }
            hadConnectedBefore = true;
          }
          onFrame?.(parsed);
        } catch {
          // ignora frame inválido
        }
      };

      ws.onclose = (evt) => {
        clearInterval(pingInterval);
        clearTimeout(pongTimeout);
        if (evt?.code === 1008) {
          authRejected = true;
          clearStoredSession();
          onStatusChange?.('unauthorized');
          unauthorizedHandler?.('Autenticação recusada pelo canal em tempo real.');
          return;
        }
        onStatusChange?.('disconnected');
        scheduleReconnect();
      };

      ws.onerror = () => {
        onStatusChange?.('error');
      };
    };

    const handleOnline = () => {
      if (!closedManually && !authRejected && (!ws || ws.readyState === WebSocket.CLOSED)) {
        attempt = 0;
        connect();
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
    }

    connect();

    return {
      sendPing() {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ action: 'ping', id: `manual-${Date.now()}` }));
        }
      },
      sendTicketTyping({ ticketId, isTyping = true }) {
        if (ws?.readyState === WebSocket.OPEN && ticketId) {
          ws.send(
            JSON.stringify({
              action: 'ticket.typing',
              ticketId,
              isTyping: Boolean(isTyping),
            }),
          );
          return true;
        }
        return false;
      },
      joinSheet(fileId) {
        if (ws?.readyState === WebSocket.OPEN && fileId) {
          ws.send(JSON.stringify({ action: 'sheet.join', fileId }));
          return true;
        }
        return false;
      },
      leaveSheet(fileId) {
        if (ws?.readyState === WebSocket.OPEN && fileId) {
          ws.send(JSON.stringify({ action: 'sheet.leave', fileId }));
          return true;
        }
        return false;
      },
      sendSheetCursor({ fileId, tab = 'Planilha1', cell = 'A1', range }) {
        if (ws?.readyState === WebSocket.OPEN && fileId) {
          ws.send(JSON.stringify({ action: 'sheet.cursor', fileId, tab, cell, range: range || cell }));
          return true;
        }
        return false;
      },
      sendSheetCellPatch({ fileId, tab = 'Planilha1', cell, value, formula, baseRev }) {
        if (ws?.readyState === WebSocket.OPEN && fileId && cell) {
          ws.send(JSON.stringify({ action: 'sheet.cell.patch', fileId, tab, cell, value, formula, baseRev }));
          return true;
        }
        return false;
      },
      sendSheetFormatPatch({ fileId, tab = 'Planilha1', cell, style, freezeRow }) {
        if (ws?.readyState === WebSocket.OPEN && fileId) {
          ws.send(JSON.stringify({ action: 'sheet.format.patch', fileId, tab, cell, style, freezeRow }));
          return true;
        }
        return false;
      },
      sendSheetTabAdd({ fileId, tabName }) {
        if (ws?.readyState === WebSocket.OPEN && fileId && tabName) {
          ws.send(JSON.stringify({ action: 'sheet.tab.add', fileId, tabName }));
          return true;
        }
        return false;
      },
      sendSheetTabRename({ fileId, oldName, tabName }) {
        if (ws?.readyState === WebSocket.OPEN && fileId && tabName) {
          ws.send(JSON.stringify({ action: 'sheet.tab.rename', fileId, oldName, tabName }));
          return true;
        }
        return false;
      },
      disconnect() {
        closedManually = true;
        clearTimers();
        if (typeof window !== 'undefined') {
          window.removeEventListener('online', handleOnline);
        }
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          ws.close(1000, 'Client logout');
        }
      },
    };
  },
};
