// services/service-nexusdesk/src/server.js
// =============================================================================
// MICROSSERVIÇO 4 — Telemetria RMM & NexusDesk Realtime (`service-nexusdesk`)
//  - API 4 (REST):     /api/v1/telemetry/*
//  - API 5 (NÃO-REST): WebSocket Bidirecional RFC 6455 `/ws/nexusdesk`
// =============================================================================

import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { pathToFileURL } from 'node:url';
import { authRepo, canonicalTenantId, checkDbHealth, initDatabase, storageRepo, telemetryRepo } from '../../shared/db.js';
import {
  RELAY_DEVICE_KEY_RE,
  RELAY_SESSION_ID_RE,
  isZeroKnowledgeRestricted,
  requireRoles,
  sanitizeText,
  signInternalEvent,
  signRelayToken,
  verifyGatewayOrJwt,
  verifyInternalEvent,
  verifyJwt,
  verifyRelayToken,
} from '../../shared/security.js';

// Papéis que podem ver a tela e comandar sessões NexusDesk (espelha
// /api/v1/telemetry/remote-control). Colaborador, viewer e member não recebem
// frames de tela nem controles de mouse/teclado de nenhuma máquina.
const REMOTE_ROLES = ['owner', 'admin', 'manager', 'operator'];

function relayTokenFrom(request) {
  return String(request.headers['x-relay-token'] || '').trim();
}
import {
  canAccessLevelPerform,
  resolveEffectiveNodeAccess,
} from '../../service-storage/src/services/aclService.js';
import { normalizeWorkbookTabs } from '../../service-storage/src/services/sheetCodec.js';

function canCollaboratorReceiveEvent(peerEmail, envelope) {
  const email = String(peerEmail || '').toLowerCase().trim();
  if (!email) return false;

  const eventName = String(envelope?.event || '');
  const data = envelope?.data || {};

  // Colaboradores nunca recebem frames de telemetria RMM ou controle remoto
  if (eventName.startsWith('telemetry.') || eventName.startsWith('remote.')) {
    return false;
  }

  // Coedição de planilhas em tempo real (Nexus Sheets Live) e Sync Desktop
  if (eventName.startsWith('sheet.')) {
    if (Array.isArray(data.allowedPeerEmails)) {
      return data.allowedPeerEmails.some((e) => String(e || '').toLowerCase().trim() === email);
    }
    return true;
  }
  if (eventName === 'storage.node.synced' || eventName === 'storage.changes') {
    // storage.changes leva só o cursor (sem nomes): o cliente consulta o delta
    return true;
  }

  // Isolamento LGPD por titular nos eventos de domínio
  if (eventName.startsWith('ticket.')) {
    return String(data.requesterEmail || '').toLowerCase().trim() === email;
  }
  if (eventName.startsWith('term.')) {
    return String(data.employeeEmail || '').toLowerCase().trim() === email;
  }
  if (eventName.startsWith('asset.')) {
    return String(data.assignedToEmail || '').toLowerCase().trim() === email;
  }

  return false;
}

export async function buildNexusDeskService(opts = {}) {
  await initDatabase();

  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: 4_194_304,
    keepAliveTimeout: 65_000,
    forceCloseConnections: 'idle',
  });

  // Salas multi-tenant isoladas em memória para streaming WebSocket em tempo real
  // Map<tenantId, Set<{ socket, userEmail, role, clientType, connectedAt }>>
  const tenantRooms = new Map();
  // Salas de coedição de planilhas em tempo real (Nexus Sheets Live)
  // Map<`${tenantId}:${fileId}`, { tenantId, fileId, peers: Set<session>, tabs, rev, dirty, timer, pendingHistory: [], lastActor: null }>
  const sheetRooms = new Map();
  // Relay de sessões remotas em memória (zero latência de banco para frames e inputs)
  // Map<`${canonicalTenantId}_${deviceKey}`, { sessionId, status, mode, quality, viewerSeenAt, inputEvents, updatedAt }>
  const remoteSessions = new Map();

  function buildSheetRoomKey(tenantId, fileId) {
    return `${canonicalTenantId(tenantId)}:${String(fileId || '').trim()}`;
  }

  function broadcastToSheetRoom(room, eventName, dataPayload, excludeSocket = null) {
    if (!room || !room.peers) return 0;
    const allowedPeerEmails = Array.from(room.peers).map((p) => p.userEmail);
    let delivered = 0;
    for (const peer of room.peers) {
      if (excludeSocket && peer.socket === excludeSocket) continue;
      const env = {
        protocol: 'nexusdesk-ws/3.0',
        event: eventName,
        tenantId: room.tenantId,
        timestamp: new Date().toISOString(),
        data: {
          ...dataPayload,
          allowedPeerEmails,
        },
      };
      if (peer.role === 'collaborator' && !canCollaboratorReceiveEvent(peer.userEmail, env)) {
        continue;
      }
      if (peer.socket.readyState === 1) {
        const cleanData = { ...dataPayload };
        peer.socket.send(
          JSON.stringify({
            protocol: 'nexusdesk-ws/3.0',
            event: eventName,
            tenantId: room.tenantId,
            timestamp: env.timestamp,
            data: cleanData,
          }),
        );
        delivered += 1;
      }
    }
    return delivered;
  }

  function broadcastSheetPresence(room) {
    if (!room) return;
    const peersList = Array.from(room.peers).map((p) => ({
      email: p.userEmail,
      userEmail: p.userEmail,
      name: p.userName || p.userEmail,
      role: p.role,
      accessLevel: p.sheetAccessMap?.get(room.fileId) || 'editor',
      clientType: p.clientType,
    }));
    broadcastToSheetRoom(room, 'sheet.presence', {
      fileId: room.fileId,
      peers: peersList,
      rev: room.rev,
    });
  }

  async function flushSheetRoomAutoSave(room) {
    if (!room || !room.dirty) return;
    if (room.timer) {
      clearTimeout(room.timer);
      room.timer = null;
    }
    room.dirty = false;
    const pendingHistory = room.pendingHistory.splice(0, room.pendingHistory.length);
    const actor = room.lastActor || { email: 'ws-autosave@nexus.local', name: 'AutoSave' };

    const storageUrl = process.env.STORAGE_SERVICE_URL || 'http://127.0.0.1:8005';
    const bodyObj = {
      tenantId: room.tenantId,
      fileId: room.fileId,
      rev: room.rev,
      user: actor,
      tabs: room.tabs,
      cellHistoryEntries: pendingHistory,
    };
    const bodyStr = JSON.stringify(bodyObj);

    try {
      const res = await fetch(`${storageUrl}/internal/storage/sheets/autosave`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...signInternalEvent(bodyStr),
        },
        body: bodyStr,
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const saved = await res.json().catch(() => ({}));
        room.rev = Number(saved.rev ?? room.rev);
        broadcastToSheetRoom(room, 'sheet.saved', {
          fileId: room.fileId,
          rev: room.rev,
          version: saved.version,
          savedAt: saved.savedAt || new Date().toISOString(),
        });
        return;
      }
      // A planilha mudou por outro caminho (Excel no PC, upload, restauração)
      // ou está em check-out: recarrega a sala em vez de sobrescrever.
      if (res.status === 409 || res.status === 423) {
        const info = await res.json().catch(() => ({}));
        await reloadSheetRoomFromStore(room, res.status === 423 ? 'locked' : 'conflict', info);
        return;
      }
    } catch {
      /* fallback below */
    }

    // Fallback direto no banco se o storage não respondeu: nunca sobrescreve
    // uma revisão mais nova nem um arquivo em check-out por outra pessoa.
    try {
      const node = await storageRepo.getNodeById(room.tenantId, room.fileId);
      const lockedBy = node?.locked_by_email || null;
      if (!node || (lockedBy && String(lockedBy).toLowerCase() !== String(actor.email || '').toLowerCase())) {
        await reloadSheetRoomFromStore(room, 'locked', { lockedByEmail: lockedBy });
        return;
      }
      const savedSession = await storageRepo.upsertSheetSession(room.tenantId, room.fileId, {
        workbookJson: { sheets: room.tabs, tabs: room.tabs },
        lastSavedByEmail: actor.email,
        expectedRev: room.rev,
      });
      room.rev = Number(savedSession?.rev ?? room.rev);
      if (pendingHistory.length > 0) {
        await storageRepo.appendSheetCellHistory(
          room.tenantId,
          room.fileId,
          pendingHistory.map((h) => ({
            rev: room.rev,
            tabName: h.tabName || 'Planilha1',
            cellRef: h.cellRef,
            oldValue: h.oldValue,
            newValue: h.newValue,
            oldFormula: h.oldFormula,
            newFormula: h.newFormula,
            actorEmail: h.actorEmail,
            actorName: h.actorName,
          })),
        );
      }
      broadcastToSheetRoom(room, 'sheet.saved', {
        fileId: room.fileId,
        rev: room.rev,
        savedAt: savedSession.updated_at || new Date().toISOString(),
      });
    } catch (err) {
      if (err?.code === 'SHEET_REV_CONFLICT' || Number(err?.statusCode) === 409) {
        await reloadSheetRoomFromStore(room, 'conflict', {});
      }
    }
  }

  // Recarrega a sala com o conteúdo gravado e avisa os participantes. As
  // edições ainda não salvas da sala (feitas sobre dados antigos) são
  // descartadas: o arquivo gravado por outro caminho prevalece.
  async function reloadSheetRoomFromStore(room, reason, info = {}) {
    try {
      const dbSession = await storageRepo.getSheetSession(room.tenantId, room.fileId);
      if (dbSession) {
        room.tabs = normalizeWorkbookTabs(dbSession.workbook_json?.sheets || dbSession.workbook_json?.tabs || []);
        room.rev = Number(dbSession.rev ?? dbSession.revision ?? room.rev);
      }
      room.dirty = false;
      room.pendingHistory = [];
      broadcastToSheetRoom(room, 'sheet.snapshot', {
        fileId: room.fileId,
        rev: room.rev,
        tabs: room.tabs,
        reason,
        lockedByEmail: info.lockedByEmail || null,
        message:
          reason === 'locked'
            ? `A planilha está sendo editada no computador por ${info.lockedByEmail || 'outro usuário'}. Suas últimas alterações não foram salvas.`
            : 'A planilha foi alterada em outro lugar (Excel no PC ou upload). O conteúdo foi recarregado.',
      });
    } catch {
      /* sala segue como está; próxima edição tenta de novo */
    }
  }

  function scheduleSheetRoomAutoSave(room) {
    room.dirty = true;
    if (room.timer) {
      clearTimeout(room.timer);
    }
    room.timer = setTimeout(() => {
      flushSheetRoomAutoSave(room);
    }, 1800);
  }

  async function removeSessionFromAllSheetRooms(session) {
    if (!session) return;
    for (const [key, room] of sheetRooms.entries()) {
      if (room.peers.has(session)) {
        room.peers.delete(session);
        if (room.peers.size === 0) {
          if (room.dirty) {
            await flushSheetRoomAutoSave(room);
          }
          if (room.timer) clearTimeout(room.timer);
          sheetRooms.delete(key);
        } else {
          broadcastSheetPresence(room);
        }
      }
    }
  }

  function upsertRemoteControlState(tenantId, payload = {}) {
    const cleanTenant = canonicalTenantId(tenantId);
    const deviceKey = sanitizeText(payload.deviceKey || '', 120);
    if (!cleanTenant || !deviceKey) return null;
    const key = `${cleanTenant}_${deviceKey}`;
    const existing = remoteSessions.get(key) || {
      tenantId: cleanTenant,
      deviceKey,
      sessionId: '',
      status: 'active',
      mode: 'attended',
      quality: 'balanced',
      viewerSeenAt: new Date().toISOString(),
      inputEvents: [],
      updatedAt: Date.now(),
    };

    if (payload.sessionId !== undefined) {
      const nextId = sanitizeText(payload.sessionId, 120);
      if (nextId !== existing.sessionId) {
        existing.inputEvents = [];
      }
      existing.sessionId = nextId;
    }
    if (payload.status) existing.status = sanitizeText(payload.status, 32);
    if (payload.mode) existing.mode = payload.mode === 'unattended' ? 'unattended' : 'attended';
    if (['low', 'balanced', 'high', 'ultra'].includes(payload.quality)) {
      existing.quality = payload.quality;
    }
    if (payload.targetFps) {
      existing.targetFps = Math.max(10, Math.min(60, Number(payload.targetFps) || 45));
    }
    if (payload.monitorIndex !== undefined && payload.monitorIndex !== null) {
      const mIdx = Number(payload.monitorIndex);
      if (Number.isInteger(mIdx) && mIdx >= -1 && mIdx <= 15) {
        existing.monitorIndex = mIdx;
      }
    }
    if (payload.touchMode) {
      existing.touchMode = sanitizeText(payload.touchMode, 32);
    }
    // Viewer que sabe compor deltas por região; pedido de quadro-chave (delta sem base)
    if (payload.deltaFrames !== undefined) existing.deltaFrames = Boolean(payload.deltaFrames);
    if (payload.requestKeyframe) existing.keyframeSeq = (Number(existing.keyframeSeq) || 0) + 1;
    existing.viewerSeenAt = new Date().toISOString();
    existing.updatedAt = Date.now();

    if (Array.isArray(payload.inputEvents)) {
      if (payload.inputEvents.length === 0 && payload.clearInputs) {
        existing.inputEvents = [];
      } else {
        const bySeq = new Map(existing.inputEvents.map((ev) => [Number(ev.seq) || 0, ev]));
        for (const ev of payload.inputEvents) {
          if (ev && typeof ev === 'object' && Number(ev.seq) > 0) {
            bySeq.set(Number(ev.seq), ev);
          }
        }
        existing.inputEvents = Array.from(bySeq.values())
          .sort((a, b) => Number(a.seq) - Number(b.seq))
          .slice(-64);
      }
    }

    if (existing.status === 'closed' || existing.status === 'ended' || !existing.sessionId) {
      existing.inputEvents = [];
    }

    remoteSessions.set(key, existing);
    return existing;
  }

  // Estado que o agente (já autenticado pelo token de relay da sessão) enxerga.
  // Uma sessão mais nova aberta pelo console nunca é sobrescrita por um agente
  // ainda preso à sessão antiga: ele recebe "ended" e encerra.
  function stateForAgentFrame(cleanTenant, deviceKey, sessionId, hints = {}) {
    const current = remoteSessions.get(`${cleanTenant}_${deviceKey}`);
    if (current && current.sessionId === sessionId) return current;
    if (current && current.sessionId && !['closed', 'ended'].includes(current.status)) {
      return { ...current, sessionId, status: 'ended', inputEvents: [] };
    }
    return upsertRemoteControlState(cleanTenant, { deviceKey, sessionId, status: 'active', ...hints });
  }

  function addClientToRoom(tenantId, session) {
    const cleanTenant = canonicalTenantId(tenantId);
    if (!tenantRooms.has(cleanTenant)) {
      tenantRooms.set(cleanTenant, new Set());
    }
    tenantRooms.get(cleanTenant).add(session);
  }

  function removeClientFromRoom(tenantId, session) {
    const cleanTenant = canonicalTenantId(tenantId);
    const room = tenantRooms.get(cleanTenant);
    if (!room) return;
    room.delete(session);
    if (room.size === 0) tenantRooms.delete(cleanTenant);
  }

  function broadcastToTenant(tenantId, envelope, excludeSocket = null) {
    const cleanTenant = canonicalTenantId(tenantId);
    const room = tenantRooms.get(cleanTenant);
    if (!room || room.size === 0) return 0;
    const eventName = String(envelope?.event || '');
    const eventDeviceKey = envelope?.data?.deviceKey || envelope?.data?.targetDevice || '';
    const serialized = JSON.stringify(envelope);
    let delivered = 0;

    const isRemoteEvent = eventName.startsWith('remote.');
    const eventSessionId = String(envelope?.data?.sessionId || '');

    for (const peer of room) {
      if (excludeSocket && peer.socket === excludeSocket) continue;

      // Sandbox estrito das conexões de máquina: o NexusAgent da sessão só recebe
      // remote.control do PRÓPRIO deviceKey e da PRÓPRIA sessão. Scripts com
      // X-Agent-Token não recebem nada do tenant (nem frames, nem eventos de domínio).
      if (peer.role === 'agent') {
        if (peer.clientType !== 'nexusdesk-agent' || eventName !== 'remote.control') continue;
        if (!eventDeviceKey || peer.deviceKey !== eventDeviceKey) continue;
        if (peer.sessionId && eventSessionId !== peer.sessionId) continue;
      } else if (isRemoteEvent) {
        // Tela e controle remoto: só operadores autorizados, e frames só para
        // quem está assistindo exatamente aquela máquina.
        if (!REMOTE_ROLES.includes(peer.role)) continue;
        const isScreenEvent = eventName === 'remote.frame' || eventName === 'remote.cursor';
        if (isScreenEvent && (!peer.watchDeviceKey || peer.watchDeviceKey !== eventDeviceKey)) {
          continue;
        }
      }

      if (peer.scope === 'cloud-sync' && eventName !== 'storage.changes') {
        continue;
      }

      if (
        peer.role === 'collaborator' &&
        !canCollaboratorReceiveEvent(peer.userEmail, envelope)
      ) {
        continue;
      }
      if (peer.socket.readyState === 1) {
        peer.socket.send(serialized);
        delivered += 1;
      }
    }
    return delivered;
  }

  // Computador desconectado no painel: sem a conexão de avisos ele consulta o
  // servidor na hora e recebe a ordem de parar (e de apagar a cópia, se pedida)
  function disconnectSyncDevice(tenantId, deviceId) {
    if (!deviceId) return;
    for (const peer of tenantRooms.get(canonicalTenantId(tenantId)) || []) {
      if (peer.scope === 'cloud-sync' && peer.deviceId === deviceId) peer.socket.close(4001, 'Device revoked');
    }
  }

  // Conta suspensa, excluída ou com senha redefinida: derruba sessões WS ativas na hora
  function disconnectRevokedUser(tenantId, { userId, email } = {}) {
    const cleanEmail = String(email || '').toLowerCase().trim();
    if (!userId && !cleanEmail) return;
    for (const peer of tenantRooms.get(canonicalTenantId(tenantId)) || []) {
      if (peer.role === 'agent') continue;
      const matchesId = userId && peer.userId && String(peer.userId) === String(userId);
      const matchesEmail = cleanEmail && String(peer.userEmail || '').toLowerCase() === cleanEmail;
      if (matchesId || matchesEmail) peer.socket.close(4001, 'Session revoked');
    }
  }

  await app.register(helmet, { global: true, contentSecurityPolicy: false });
  await app.register(cors, { origin: true });
  await app.register(websocket, {
    options: {
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
    },
  });

  // Captura rawBody em /internal/events para verificação HMAC exata
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      const parsed = body ? JSON.parse(body) : {};
      done(null, parsed);
    } catch (err) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    const status = error.statusCode || (error.validation ? 400 : 500);
    reply.code(status).send({
      error: status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_REJECTED',
      message: error.message || 'Erro no microsserviço NexusDesk.',
      service: 'service-nexusdesk',
    });
  });

  app.get('/health', async () => {
    const db = await checkDbHealth();
    let activeSockets = 0;
    for (const room of tenantRooms.values()) activeSockets += room.size;

    return {
      service: 'service-nexusdesk',
      apis: [
        'API 4 (REST) — Ingestão de Telemetria RMM (/api/v1/telemetry)',
        'API 5 (NÃO-REST / WebSocket RFC 6455) — NexusDesk Live Stream (/ws/nexusdesk)',
      ],
      status: 'healthy',
      activeWebSocketConnections: activeSockets,
      database: db,
      timestamp: new Date().toISOString(),
    };
  });

  // ---------------------------------------------------------------------------
  // Barramento interno Zero-Trust para eventos dos demais microsserviços
  // ---------------------------------------------------------------------------
  app.post('/internal/events', async (request, reply) => {
    const raw = JSON.stringify(request.body || {});
    if (!verifyInternalEvent(request.headers, raw)) {
      return reply.code(403).send({
        error: 'ZERO_TRUST_REJECTED',
        message: 'Assinatura interna de barramento inválida.',
      });
    }

    const { event, tenantId, timestamp, data } = request.body;
    if (event === 'sync.device.revoked') disconnectSyncDevice(tenantId, data?.deviceId);
    if (event === 'auth.user.revoked') disconnectRevokedUser(tenantId, data || {});
    const delivered = broadcastToTenant(tenantId, {
      protocol: 'nexusdesk-ws/3.0',
      event,
      tenantId,
      timestamp: timestamp || new Date().toISOString(),
      data,
    });

    return { accepted: true, delivered };
  });

  // ===========================================================================
  // API 4 (REST) — Ingestão de Telemetria RMM & Comandos da Frota
  // ===========================================================================
  app.post(
    '/api/v1/telemetry/heartbeat',
    {
      schema: {
        body: {
          type: 'object',
          required: ['deviceKey', 'hostname', 'cpuPercent', 'ramPercent'],
          properties: {
            tenantId: { type: 'string', maxLength: 64 },
            deviceKey: { type: 'string', minLength: 2, maxLength: 120 },
            hostname: { type: 'string', minLength: 2, maxLength: 120 },
            serialNumber: { type: ['string', 'null'], maxLength: 120 },
            osVersion: { type: 'string', maxLength: 120 },
            agentVersion: { type: 'string', maxLength: 32 },
            ipAddress: { type: 'string', maxLength: 64 },
            loggedUser: { type: 'string', maxLength: 120 },
            cpuPercent: { type: 'number', minimum: 0, maximum: 100 },
            ramPercent: { type: 'number', minimum: 0, maximum: 100 },
            diskPercent: { type: 'number', minimum: 0, maximum: 100 },
            antivirusActive: { type: 'boolean' },
            firewallActive: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      let resolvedTenantId = null;

      // Suporta autenticação M2M por X-Agent-Token (Agente Windows/Linux) OU JWT humano
      const agentToken = request.headers['x-agent-token'];
      if (agentToken) {
        const claimedTenant = sanitizeText(
          request.body.tenantId || request.headers['x-tenant-id'] || '',
          64,
        );
        if (!claimedTenant) {
          return reply.code(400).send({
            error: 'TENANT_REQUIRED',
            message: 'Informe tenantId ao autenticar via X-Agent-Token.',
          });
        }
        const valid = await authRepo.verifyTenantAgentToken(claimedTenant, String(agentToken));
        if (!valid) {
          return reply.code(401).send({
            error: 'INVALID_AGENT_TOKEN',
            message: 'Token de agente inválido ou empresa suspensa.',
          });
        }
        resolvedTenantId = claimedTenant;
      } else {
        const user = verifyGatewayOrJwt(request);
        requireRoles(user, ['owner', 'admin', 'manager', 'operator']);
        resolvedTenantId = user.tenantId;
      }

      const saved = await telemetryRepo.upsertHeartbeat(resolvedTenantId, {
        deviceKey: sanitizeText(request.body.deviceKey, 120),
        hostname: sanitizeText(request.body.hostname, 120),
        serialNumber: request.body.serialNumber
          ? sanitizeText(request.body.serialNumber, 120)
          : null,
        osVersion: request.body.osVersion ? sanitizeText(request.body.osVersion, 120) : undefined,
        agentVersion: request.body.agentVersion
          ? sanitizeText(request.body.agentVersion, 32)
          : undefined,
        ipAddress: request.body.ipAddress
          ? sanitizeText(request.body.ipAddress, 64)
          : request.headers['x-forwarded-for'] || request.ip,
        loggedUser: request.body.loggedUser
          ? sanitizeText(request.body.loggedUser, 120)
          : undefined,
        cpuPercent: request.body.cpuPercent,
        ramPercent: request.body.ramPercent,
        diskPercent: request.body.diskPercent ?? 0,
        antivirusActive: request.body.antivirusActive,
        firewallActive: request.body.firewallActive,
      });

      const delivered = broadcastToTenant(resolvedTenantId, {
        protocol: 'nexusdesk-ws/3.0',
        event: 'telemetry.heartbeat',
        tenantId: resolvedTenantId,
        timestamp: new Date().toISOString(),
        data: saved,
      });

      return reply.code(201).send({
        device: saved,
        streamedToClients: delivered,
      });
    },
  );

  app.get('/api/v1/telemetry/fleet', async (request) => {
    const user = verifyGatewayOrJwt(request);
    requireRoles(user, ['owner', 'admin', 'manager', 'operator', 'viewer']);
    return telemetryRepo.listFleet(user.tenantId);
  });

  app.post(
    '/api/v1/telemetry/commands',
    {
      schema: {
        body: {
          type: 'object',
          required: ['deviceKey', 'commandType'],
          properties: {
            deviceKey: { type: 'string', minLength: 2, maxLength: 120 },
            commandType: {
              type: 'string',
              enum: ['force_inventory', 'flush_dns', 'system_health', 'restart_spooler', 'lock_screen'],
            },
            payload: { type: 'string', maxLength: 1000 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const user = verifyGatewayOrJwt(request);
      requireRoles(user, ['owner', 'admin', 'manager', 'operator']);

      const cmd = await telemetryRepo.queueCommand(
        user.tenantId,
        {
          deviceKey: sanitizeText(request.body.deviceKey, 120),
          commandType: request.body.commandType,
          payload: sanitizeText(request.body.payload || '', 1000),
        },
        user.email,
      );

      const delivered = broadcastToTenant(user.tenantId, {
        protocol: 'nexusdesk-ws/3.0',
        event: 'telemetry.command',
        tenantId: user.tenantId,
        timestamp: new Date().toISOString(),
        data: cmd,
      });

      return reply.code(201).send({ command: cmd, streamedToClients: delivered });
    },
  );

  // ---------------------------------------------------------------------------
  // Relay de Alta Velocidade NexusDesk (Frames + Input/Qualidade em Memória)
  // ---------------------------------------------------------------------------
  // Controle da sessão remota pelo console: SEMPRE com operador autenticado.
  // (Antes aceitava qualquer chamada com tenantId + um sessionId no formato
  // "rem-*": qualquer pessoa na internet injetava mouse/teclado nas máquinas.)
  app.post('/api/v1/telemetry/remote-control', async (request, reply) => {
    const body = request.body || {};
    let user;
    try {
      user = verifyGatewayOrJwt(request);
    } catch (err) {
      return reply.code(401).send({
        error: 'UNAUTHORIZED',
        message: err.message || 'Operador autenticado obrigatório para controlar a sessão remota.',
      });
    }
    requireRoles(user, REMOTE_ROLES);
    const resolvedTenantId = canonicalTenantId(user.tenantId);

    const state = upsertRemoteControlState(resolvedTenantId, body);
    if (!state) {
      return reply.code(400).send({
        error: 'INVALID_REMOTE_CONTROL',
        message: 'Informe deviceKey válido para atualizar a sessão remota.',
      });
    }
    const delivered = broadcastToTenant(resolvedTenantId, {
      protocol: 'nexusdesk-ws/3.0',
      event: 'remote.control',
      tenantId: resolvedTenantId,
      timestamp: new Date().toISOString(),
      data: state,
    });

    // Token de relay da sessão: o console grava em /agentControl e só a máquina
    // matriculada (e a gestão) consegue ler. Sem ele o agente não entra no relay.
    let relayToken;
    const openSession = state.sessionId && !['closed', 'ended'].includes(state.status);
    if (openSession && RELAY_DEVICE_KEY_RE.test(state.deviceKey) && RELAY_SESSION_ID_RE.test(state.sessionId)) {
      relayToken = signRelayToken({
        tenantId: resolvedTenantId,
        deviceKey: state.deviceKey,
        sessionId: state.sessionId,
      });
    }
    return { accepted: true, delivered, control: state, relayToken };
  });

  app.post('/api/v1/telemetry/remote-frame', async (request, reply) => {
    const body = request.body || {};
    const claimedTenant = canonicalTenantId(
      sanitizeText(body.tenantId || request.headers['x-tenant-id'] || '', 64),
    );
    const deviceKey = sanitizeText(body.deviceKey || '', 120);
    const sessionId = sanitizeText(body.sessionId || body.frame?.sessionId || '', 120);

    if (!claimedTenant || !RELAY_DEVICE_KEY_RE.test(deviceKey) || !RELAY_SESSION_ID_RE.test(sessionId)) {
      return reply.code(400).send({
        error: 'INVALID_FRAME_ENVELOPE',
        message: 'tenantId, deviceKey e sessionId ativo são obrigatórios.',
      });
    }
    if (!verifyRelayToken(relayTokenFrom(request), { tenantId: claimedTenant, deviceKey, sessionId })) {
      return reply.code(401).send({
        error: 'RELAY_TOKEN_INVALID',
        message: 'Token de relay ausente, expirado ou de outra sessão.',
      });
    }

    const state = stateForAgentFrame(claimedTenant, deviceKey, sessionId, {
      quality: body.frame?.quality || body.quality || 'balanced',
    });

    const ackSeq = Number(body.ackInputSeq || body.remoteState?.lastInputSeq || 0);
    if (ackSeq > 0 && Array.isArray(state.inputEvents) && state.inputEvents.length > 0) {
      state.inputEvents = state.inputEvents.filter((ev) => Number(ev.seq) > ackSeq);
    }

    const delivered = body.frame && !['closed', 'ended'].includes(state.status)
      ? broadcastToTenant(claimedTenant, {
          protocol: 'nexusdesk-ws/3.0',
          event: 'remote.frame',
          tenantId: claimedTenant,
          timestamp: new Date().toISOString(),
          data: {
            deviceKey,
            sessionId,
            frame: body.frame,
            remoteState: body.remoteState || null,
          },
        })
      : 0;

    return {
      accepted: true,
      delivered,
      control: {
        sessionId: state.sessionId,
        status: state.status,
        mode: state.mode,
        quality: state.quality,
        targetFps: state.targetFps || 45,
        monitorIndex: state.monitorIndex ?? 0,
        deltaFrames: Boolean(state.deltaFrames),
        keyframeSeq: Number(state.keyframeSeq) || 0,
        viewerSeenAt: state.viewerSeenAt,
        inputEvents: state.inputEvents || [],
      },
    };
  });

  // ===========================================================================
  // API 5 (NÃO-REST) — WebSocket Bidirecional Full-Duplex (`/ws/nexusdesk`)
  // ===========================================================================
  app.get('/ws/nexusdesk', { websocket: true }, async (socket, request) => {
    let session = null;
    socket._socket?.setNoDelay?.(true);

    socket.on('error', () => {
      if (session) removeClientFromRoom(session.tenantId, session);
    });

    try {
      const queryToken = request.query?.token;
      const authHeader = request.headers.authorization;
      const agentToken = request.headers['x-agent-token'] || request.query?.agentToken;
      const claimedTenant = request.headers['x-tenant-id'] || request.query?.tenantId;
      const queryDeviceKey = sanitizeText(request.query?.deviceKey || '', 120);
      const querySessionId = sanitizeText(request.query?.sessionId || '', 120);
      const requestedClient = sanitizeText(request.query?.client || '', 40);

      if (requestedClient === 'nexusdesk-agent') {
        // NexusAgent.exe da sessão remota: só entra com o token de relay que o
        // console (operador autenticado) emitiu para ESTA máquina e ESTA sessão.
        const cleanTenant = canonicalTenantId(sanitizeText(String(claimedTenant || ''), 64));
        if (
          !cleanTenant ||
          !verifyRelayToken(relayTokenFrom(request), {
            tenantId: cleanTenant,
            deviceKey: queryDeviceKey,
            sessionId: querySessionId,
          })
        ) {
          throw new Error('Token de relay NexusDesk ausente, expirado ou de outra sessão.');
        }
        session = {
          socket,
          tenantId: cleanTenant,
          userEmail: `agent-${queryDeviceKey}@nexusdesk`,
          role: 'agent',
          clientType: 'nexusdesk-agent',
          deviceKey: queryDeviceKey,
          sessionId: querySessionId,
          connectedAt: new Date().toISOString(),
        };
      } else if (agentToken && claimedTenant) {
        // Scripts de coleta (X-Agent-Token): só telemetria da própria máquina.
        // Antes entravam como 'operator' e podiam comandar qualquer sessão do tenant.
        const ok = await authRepo.verifyTenantAgentToken(String(claimedTenant), String(agentToken));
        if (!ok) {
          socket.send(JSON.stringify({ event: 'error', message: 'Token de agente inválido.' }));
          socket.close(1008, 'Unauthorized agent');
          return;
        }
        session = {
          socket,
          tenantId: canonicalTenantId(String(claimedTenant)),
          userEmail: `agent@${claimedTenant}`,
          role: 'agent',
          clientType: 'agent',
          deviceKey: RELAY_DEVICE_KEY_RE.test(queryDeviceKey) ? queryDeviceKey : null,
          connectedAt: new Date().toISOString(),
        };
      } else {
        // Console e Portal: JWT obrigatório. Não existe mais viewer anônimo.
        const claims = verifyJwt(queryToken || authHeader || '');
        if (claims.scope !== 'cloud-sync' && claims.sub) {
          const liveUser = await authRepo.findUserById(claims.sub);
          const tvMismatch =
            claims.tv !== undefined &&
            (!liveUser || Number(liveUser.token_version || 1) !== Number(claims.tv));
          const blocked =
            (liveUser && (!liveUser.active || (liveUser.tenant_status && liveUser.tenant_status !== 'active'))) ||
            tvMismatch;
          if (blocked) {
            socket.send(
              JSON.stringify({
                protocol: 'nexusdesk-ws/3.0',
                event: 'auth.rejected',
                message: 'Sessão encerrada ou conta suspensa.',
              }),
            );
            socket.close(4001, 'Session revoked');
            return;
          }
        }
        session = {
          socket,
          tenantId: canonicalTenantId(claims.tenantId),
          userId: claims.sub || null,
          userEmail: claims.email,
          userName: claims.name || claims.email,
          role: claims.role,
          department: claims.department || 'Geral',
          clientType: requestedClient && requestedClient !== 'agent' ? requestedClient : 'web-console',
          watchDeviceKey: RELAY_DEVICE_KEY_RE.test(queryDeviceKey) ? queryDeviceKey : null,
          connectedAt: new Date().toISOString(),
          sheetAccessMap: new Map(),
          // Token de computador (cliente de sync): só recebe avisos do cofre
          scope: claims.scope || null,
          deviceId: claims.deviceId || null,
        };
      }
    } catch (err) {
      socket.send(
        JSON.stringify({
          protocol: 'nexusdesk-ws/3.0',
          event: 'auth.rejected',
          message: err.message || 'Falha na autenticação WebSocket.',
        }),
      );
      socket.close(1008, 'Authentication required');
      return;
    }

    addClientToRoom(session.tenantId, session);
    const roomSize = tenantRooms.get(session.tenantId)?.size || 1;

    // Frame inicial de boas-vindas do protocolo Não-REST
    socket.send(
      JSON.stringify({
        protocol: 'nexusdesk-ws/3.0',
        event: 'welcome',
        tenantId: session.tenantId,
        role: session.role,
        connectedPeers: roomSize,
        timestamp: new Date().toISOString(),
      }),
    );

    socket.on('message', async (rawBuffer) => {
      // Cliente de sync só escuta; não envia comandos (chat, planilha, controle remoto)
      if (session.scope === 'cloud-sync') return;
      try {
        const msg = JSON.parse(String(rawBuffer));
        const action = msg?.action || msg?.type;

        if (action === 'ping') {
          socket.send(
            JSON.stringify({
              protocol: 'nexusdesk-ws/3.0',
              event: 'pong',
              echoId: msg.id || null,
              serverTime: new Date().toISOString(),
            }),
          );
          return;
        }

        // Streaming direto de telemetria via WebSocket (sem overhead HTTP REST!)
        if (action === 'telemetry.push') {
          if (session.role === 'collaborator' || session.role === 'viewer') {
            socket.send(
              JSON.stringify({ event: 'error', message: 'Permissão insuficiente para telemetria.' }),
            );
            return;
          }
          const payload = msg.data || {};
          // Máquina só reporta a si mesma (não sobrescreve telemetria de outra).
          const telemetryDeviceKey =
            session.role === 'agent' ? session.deviceKey : sanitizeText(payload.deviceKey || '', 120);
          if (!telemetryDeviceKey || !payload.hostname) return;

          const saved = await telemetryRepo.upsertHeartbeat(session.tenantId, {
            deviceKey: telemetryDeviceKey,
            hostname: sanitizeText(payload.hostname, 120),
            serialNumber: payload.serialNumber ? sanitizeText(payload.serialNumber, 120) : null,
            osVersion: payload.osVersion ? sanitizeText(payload.osVersion, 120) : undefined,
            ipAddress: payload.ipAddress
              ? sanitizeText(payload.ipAddress, 64)
              : request.headers['x-forwarded-for'] || request.ip,
            loggedUser: payload.loggedUser
              ? sanitizeText(payload.loggedUser, 120)
              : session.userEmail,
            cpuPercent: Number(payload.cpuPercent ?? 15),
            ramPercent: Number(payload.ramPercent ?? 45),
            diskPercent: Number(payload.diskPercent ?? 40),
          });

          broadcastToTenant(session.tenantId, {
            protocol: 'nexusdesk-ws/3.0',
            event: 'telemetry.heartbeat',
            tenantId: session.tenantId,
            source: 'websocket-stream',
            timestamp: new Date().toISOString(),
            data: saved,
          });
          return;
        }

        // Streaming direto de frames de tela de alta velocidade via WebSocket (30-60 FPS sem overhead HTTP)
        // Cursor do mouse remoto (mensagem minúscula, sem reenviar a tela inteira)
        if (action === 'remote.cursor') {
          if (session.clientType !== 'nexusdesk-agent') return;
          const payload = msg.data || msg;
          const cx = Number(payload.x);
          const cy = Number(payload.y);
          if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;
          broadcastToTenant(
            session.tenantId,
            {
              protocol: 'nexusdesk-ws/3.0',
              event: 'remote.cursor',
              tenantId: session.tenantId,
              timestamp: new Date().toISOString(),
              data: {
                deviceKey: session.deviceKey,
                sessionId: session.sessionId,
                x: Math.max(0, Math.min(1, cx)),
                y: Math.max(0, Math.min(1, cy)),
                visible: payload.visible !== false,
                shape: sanitizeText(payload.shape || 'arrow', 24),
              },
            },
            socket,
          );
          return;
        }

        if (action === 'remote.frame' || action === 'remote.push_frame') {
          // Só o NexusAgent autenticado pelo token de relay publica a tela, e só
          // da própria máquina/sessão (deviceKey e sessionId vêm do handshake).
          if (session.clientType !== 'nexusdesk-agent') return;
          const payload = msg.data || msg;
          const deviceKey = session.deviceKey;
          const sessionId = session.sessionId;

          const cleanTenant = canonicalTenantId(session.tenantId);
          const state = stateForAgentFrame(cleanTenant, deviceKey, sessionId, {
            quality: payload.frame?.quality || payload.quality || 'balanced',
            targetFps: payload.frame?.targetFps || payload.targetFps || 45,
          });

          const ackSeq = Number(payload.ackInputSeq || payload.remoteState?.lastInputSeq || 0);
          if (ackSeq > 0 && Array.isArray(state.inputEvents) && state.inputEvents.length > 0) {
            state.inputEvents = state.inputEvents.filter((ev) => Number(ev.seq) > ackSeq);
          }

          if (payload.frame && !['closed', 'ended'].includes(state.status)) {
            broadcastToTenant(
              cleanTenant,
              {
                protocol: 'nexusdesk-ws/3.0',
                event: 'remote.frame',
                tenantId: cleanTenant,
                sender: session.userEmail,
                timestamp: new Date().toISOString(),
                data: {
                  deviceKey,
                  sessionId,
                  frame: payload.frame,
                  remoteState: payload.remoteState || state || null,
                },
              },
              socket,
            );
          }

          // Sincroniza de volta ao agente caso existam inputs pendentes ou sessão encerrada
          if (
            socket.readyState === 1 &&
            (state.status === 'closed' ||
              state.status === 'ended' ||
              (Array.isArray(state.inputEvents) && state.inputEvents.length > 0))
          ) {
            socket.send(
              JSON.stringify({
                protocol: 'nexusdesk-ws/3.0',
                event: 'remote.control',
                tenantId: cleanTenant,
                timestamp: new Date().toISOString(),
                data: {
                  sessionId: state.sessionId,
                  status: state.status,
                  mode: state.mode,
                  quality: state.quality,
                  targetFps: state.targetFps || 45,
                  monitorIndex: state.monitorIndex ?? 0,
                  deltaFrames: Boolean(state.deltaFrames),
                  keyframeSeq: Number(state.keyframeSeq) || 0,
                  viewerSeenAt: state.viewerSeenAt,
                  inputEvents: state.inputEvents || [],
                },
              }),
            );
          }
          return;
        }

        // Sandbox: conexões M2M de agente não acessam controle de terceiros, chat ou planilhas
        if (session.role === 'agent') {
          return;
        }

        // Sinalização bidirecional de sessão remota NexusDesk
        if (action === 'remote.signal') {
          if (!REMOTE_ROLES.includes(session.role)) return;
          broadcastToTenant(
            session.tenantId,
            {
              protocol: 'nexusdesk-ws/3.0',
              event: 'remote.signal',
              tenantId: session.tenantId,
              sender: session.userEmail,
              timestamp: new Date().toISOString(),
              data: {
                targetDevice: sanitizeText(msg.targetDevice || '', 120),
                signalType: sanitizeText(msg.signalType || 'session_ping', 64),
                note: sanitizeText(msg.note || '', 240),
              },
            },
            socket,
          );
          return;
        }

        // Controle em tempo real de qualidade e inputs de mouse/teclado via WebSocket
        if (action === 'remote.control') {
          if (!REMOTE_ROLES.includes(session.role)) return;
          const state = upsertRemoteControlState(session.tenantId, msg.data || msg);
          if (!state) return;
          broadcastToTenant(
            session.tenantId,
            {
              protocol: 'nexusdesk-ws/3.0',
              event: 'remote.control',
              tenantId: canonicalTenantId(session.tenantId),
              sender: session.userEmail,
              timestamp: new Date().toISOString(),
              data: state,
            },
            socket,
          );
          return;
        }

        // Indicador "digitando..." em tempo real entre Portal do Colaborador e Console TI
        if (action === 'ticket.typing') {
          const ticketId = sanitizeText(msg.ticketId || msg.data?.ticketId || '', 64);
          if (!ticketId) return;
          const isTyping = Boolean(msg.isTyping ?? msg.data?.isTyping ?? true);
          const safeRequesterEmail =
            session.role === 'collaborator'
              ? String(session.userEmail || '').toLowerCase().trim()
              : sanitizeText(msg.requesterEmail || msg.data?.requesterEmail || '', 180)
                  .toLowerCase()
                  .trim();

          broadcastToTenant(
            session.tenantId,
            {
              protocol: 'nexusdesk-ws/3.0',
              event: 'ticket.typing',
              tenantId: canonicalTenantId(session.tenantId),
              sender: session.userEmail,
              timestamp: new Date().toISOString(),
              data: {
                ticketId,
                requesterEmail: safeRequesterEmail,
                senderEmail: String(session.userEmail || '').toLowerCase(),
                senderName: sanitizeText(session.userName || session.userEmail || '', 160),
                senderRole: session.role,
                isTyping,
              },
            },
            socket,
          );
          return;
        }

        // =====================================================================
        // NEXUS SHEETS LIVE — Coedição Colaborativa em Tempo Real via WebSocket
        // =====================================================================
        if (typeof action === 'string' && action.startsWith('sheet.')) {
          const fileId = sanitizeText(msg.fileId || msg.data?.fileId || '', 64);
          if (!fileId) {
            socket.send(
              JSON.stringify({
                protocol: 'nexusdesk-ws/3.0',
                event: 'sheet.error',
                message: 'fileId obrigatório em eventos sheet.*',
              }),
            );
            return;
          }

          const userCtx = {
            id: session.userEmail,
            email: session.userEmail,
            name: session.userName || session.userEmail,
            role: session.role,
            tenantId: session.tenantId,
            department: session.department || 'Geral',
          };

          if (isZeroKnowledgeRestricted(userCtx)) {
            socket.send(
              JSON.stringify({
                protocol: 'nexusdesk-ws/3.0',
                event: 'sheet.error',
                error: 'ZERO_KNOWLEDGE_RESTRICTED',
                message: 'Superadmin bloqueado por Zero-Knowledge LGPD.',
              }),
            );
            return;
          }

          const node = await storageRepo.getNodeById(session.tenantId, fileId);
          if (!node || node.is_trashed) {
            socket.send(
              JSON.stringify({
                protocol: 'nexusdesk-ws/3.0',
                event: 'sheet.error',
                error: 'SHEET_NOT_FOUND',
                message: 'Planilha não encontrada neste tenant.',
              }),
            );
            return;
          }

          const effectiveAccess = await resolveEffectiveNodeAccess(session.tenantId, userCtx, node);
          if (!canAccessLevelPerform(effectiveAccess, 'preview', { user: userCtx, node })) {
            socket.send(
              JSON.stringify({
                protocol: 'nexusdesk-ws/3.0',
                event: 'sheet.error',
                error: 'FORBIDDEN',
                message: 'Sem permissão para acessar esta planilha.',
              }),
            );
            return;
          }

          const roomKey = buildSheetRoomKey(session.tenantId, fileId);
          let room = sheetRooms.get(roomKey);
          if (!room) {
            const dbSession = await storageRepo.getSheetSession(session.tenantId, fileId);
            const initialTabs = normalizeWorkbookTabs(
              dbSession?.workbook_json?.sheets || dbSession?.workbook_json?.tabs || [],
            );
            room = {
              tenantId: session.tenantId,
              fileId,
              peers: new Set(),
              tabs: initialTabs,
              rev: Number(dbSession?.rev ?? dbSession?.revision ?? 1),
              dirty: false,
              timer: null,
              pendingHistory: [],
              lastActor: userCtx,
            };
            sheetRooms.set(roomKey, room);
          }

          if (!session.sheetAccessMap) session.sheetAccessMap = new Map();
          session.sheetAccessMap.set(fileId, effectiveAccess);

          if (action === 'sheet.join') {
            room.peers.add(session);
            broadcastSheetPresence(room);
            return;
          }

          if (action === 'sheet.leave') {
            room.peers.delete(session);
            if (room.peers.size === 0 && room.dirty) {
              await flushSheetRoomAutoSave(room);
            } else {
              broadcastSheetPresence(room);
            }
            return;
          }

          if (action === 'sheet.cursor') {
            room.peers.add(session);
            const tab = sanitizeText(msg.tab || msg.data?.tab || 'Planilha1', 64);
            const cell = sanitizeText(msg.cell || msg.data?.cell || 'A1', 16).toUpperCase();
            const range = msg.range || msg.data?.range || cell;
            broadcastToSheetRoom(
              room,
              'sheet.cursor',
              {
                fileId,
                tab,
                cell,
                range,
                email: session.userEmail,
                userEmail: session.userEmail,
                userName: session.userName || session.userEmail,
              },
              socket,
            );
            return;
          }

          // Write mutations require editor/full_control + cloud:write + not locked by another user
          if (['sheet.cell.patch', 'sheet.format.patch', 'sheet.tab.add', 'sheet.tab.rename'].includes(action)) {
            if (!canAccessLevelPerform(effectiveAccess, 'write', { user: userCtx, node })) {
              socket.send(
                JSON.stringify({
                  protocol: 'nexusdesk-ws/3.0',
                  event: 'sheet.error',
                  error: 'READ_ONLY_ACCESS',
                  message: 'Permissão somente leitura (viewer_online/reader) nesta planilha.',
                }),
              );
              return;
            }

            const lockedBy = node.locked_by_email || node.lockedByEmail || null;
            if (lockedBy && String(lockedBy).toLowerCase() !== String(session.userEmail || '').toLowerCase()) {
              socket.send(
                JSON.stringify({
                  protocol: 'nexusdesk-ws/3.0',
                  event: 'sheet.error',
                  error: 'NODE_LOCKED',
                  message: `Planilha bloqueada para edição por ${lockedBy}.`,
                }),
              );
              return;
            }

            room.peers.add(session);
            room.lastActor = userCtx;

            if (action === 'sheet.cell.patch') {
              const tabName = sanitizeText(msg.tab || msg.data?.tab || 'Planilha1', 64);
              const cellRef = sanitizeText(msg.cell || msg.data?.cell || '', 16).toUpperCase();
              if (!cellRef || !/^[A-Z]{1,3}\d{1,6}$/.test(cellRef)) {
                socket.send(
                  JSON.stringify({
                    protocol: 'nexusdesk-ws/3.0',
                    event: 'sheet.error',
                    message: 'Referência de célula inválida em sheet.cell.patch.',
                  }),
                );
                return;
              }

              const value = msg.value !== undefined ? msg.value : msg.data?.value;
              const formula = msg.formula !== undefined ? msg.formula : msg.data?.formula;

              let targetTab = room.tabs.find((t) => t.name === tabName);
              if (!targetTab) {
                targetTab = { name: tabName, freezeRow: 0, cells: {} };
                room.tabs.push(targetTab);
              }

              const prevCell = targetTab.cells?.[cellRef] || {};
              const oldVal = prevCell.v !== undefined ? String(prevCell.v ?? '') : null;
              const oldForm = prevCell.f ? String(prevCell.f) : null;

              const nextCell = { ...prevCell };
              if (formula !== undefined && formula !== null && String(formula).trim() !== '') {
                const fStr = String(formula).trim();
                nextCell.f = fStr.startsWith('=') ? fStr : `=${fStr}`;
                nextCell.v = value ?? null;
              } else if (typeof value === 'string' && value.trim().startsWith('=')) {
                nextCell.f = value.trim();
                nextCell.v = null;
              } else {
                delete nextCell.f;
                nextCell.v = value;
              }
              targetTab.cells[cellRef] = nextCell;

              room.tabs = normalizeWorkbookTabs(room.tabs);
              room.rev += 1;

              const evalTab = room.tabs.find((t) => t.name === tabName) || room.tabs[0];
              const evalCell = evalTab?.cells?.[cellRef] || nextCell;

              room.pendingHistory.push({
                tabName,
                cellRef,
                oldValue: oldVal,
                newValue: evalCell.v !== undefined && evalCell.v !== null ? String(evalCell.v) : null,
                oldFormula: oldForm,
                newFormula: evalCell.f || null,
                actorEmail: session.userEmail,
                actorName: session.userName || session.userEmail,
              });

              const savedSess = await storageRepo.upsertSheetSession(session.tenantId, fileId, {
                workbookJson: { sheets: room.tabs, tabs: room.tabs },
                lastSavedByEmail: session.userEmail,
                force: true,
              });
              room.rev = Number(savedSess.rev ?? room.rev);

              broadcastToSheetRoom(room, 'sheet.cell.patch', {
                fileId,
                tab: tabName,
                cell: cellRef,
                value: evalCell.computed !== undefined ? evalCell.computed : evalCell.v,
                formula: evalCell.f || null,
                rev: room.rev,
                actorEmail: session.userEmail,
                actorName: session.userName || session.userEmail,
              });

              scheduleSheetRoomAutoSave(room);
              return;
            }

            if (action === 'sheet.format.patch') {
              const tabName = sanitizeText(msg.tab || msg.data?.tab || 'Planilha1', 64);
              const cellRef = sanitizeText(msg.cell || msg.data?.cell || 'A1', 16).toUpperCase();
              const style = msg.style || msg.data?.style || {};
              const freezeRow = msg.freezeRow ?? msg.data?.freezeRow;

              let targetTab = room.tabs.find((t) => t.name === tabName);
              if (!targetTab) {
                targetTab = { name: tabName, freezeRow: 0, cells: {} };
                room.tabs.push(targetTab);
              }
              if (freezeRow !== undefined) {
                targetTab.freezeRow = Number(freezeRow) || 0;
              }
              if (cellRef && style && typeof style === 'object') {
                const prev = targetTab.cells[cellRef] || { v: '' };
                targetTab.cells[cellRef] = {
                  ...prev,
                  style: { ...(prev.style || {}), ...style },
                };
              }
              const savedSess = await storageRepo.upsertSheetSession(session.tenantId, fileId, {
                workbookJson: { sheets: room.tabs, tabs: room.tabs },
                lastSavedByEmail: session.userEmail,
                force: true,
              });
              room.rev = Number(savedSess.rev ?? room.rev);

              broadcastToSheetRoom(room, 'sheet.format.patch', {
                fileId,
                tab: tabName,
                cell: cellRef,
                style,
                freezeRow: targetTab.freezeRow,
                rev: room.rev,
                actorEmail: session.userEmail,
              });
              scheduleSheetRoomAutoSave(room);
              return;
            }

            if (action === 'sheet.tab.add') {
              const tabName = sanitizeText(msg.tabName || msg.data?.tabName || `Planilha${room.tabs.length + 1}`, 64);
              if (!room.tabs.some((t) => t.name === tabName)) {
                room.tabs.push({ name: tabName, freezeRow: 0, cells: {} });
              }
              const savedSess = await storageRepo.upsertSheetSession(session.tenantId, fileId, {
                workbookJson: { sheets: room.tabs, tabs: room.tabs },
                lastSavedByEmail: session.userEmail,
                force: true,
              });
              room.rev = Number(savedSess.rev ?? room.rev);

              broadcastToSheetRoom(room, 'sheet.tab.add', {
                fileId,
                tabName,
                rev: room.rev,
                actorEmail: session.userEmail,
              });
              scheduleSheetRoomAutoSave(room);
              return;
            }

            if (action === 'sheet.tab.rename') {
              const oldName = sanitizeText(msg.oldName || msg.data?.oldName || '', 64);
              const tabName = sanitizeText(msg.tabName || msg.data?.tabName || '', 64);
              const found = room.tabs.find((t) => t.name === oldName);
              if (found && tabName) {
                found.name = tabName;
              }
              const savedSess = await storageRepo.upsertSheetSession(session.tenantId, fileId, {
                workbookJson: { sheets: room.tabs, tabs: room.tabs },
                lastSavedByEmail: session.userEmail,
                force: true,
              });
              room.rev = Number(savedSess.rev ?? room.rev);

              broadcastToSheetRoom(room, 'sheet.tab.rename', {
                fileId,
                oldName,
                tabName,
                rev: room.rev,
                actorEmail: session.userEmail,
              });
              scheduleSheetRoomAutoSave(room);
              return;
            }
          }
        }
      } catch {
        socket.send(
          JSON.stringify({
            protocol: 'nexusdesk-ws/3.0',
            event: 'error',
            message: 'Frame JSON malformado no canal WebSocket.',
          }),
        );
      }
    });

    socket.on('close', () => {
      if (session) {
        removeClientFromRoom(session.tenantId, session);
        removeSessionFromAllSheetRooms(session);
      }
    });
  });

  return app;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT || 8004);
  const host = process.env.HOST || '0.0.0.0';
  buildNexusDeskService({ logger: true }).then((app) =>
    app.listen({ port, host }).then(() => {
      console.log(`[service-nexusdesk] REST + WebSocket Online em http://${host}:${port}`);
    }),
  );
}
