// services/tests/e2e_cloud_vault/f40_sync_devices.test.js
// =============================================================================
// F-40: Sync Fase 0 — token por computador (registro, troca, escopo, revogação)
// =============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootE2eCluster } from './helpers/clusterHarness.js';
import { startMockAgentNode } from './helpers/mockAgentNode.js';

describe('F-40: dispositivos de sincronização', () => {
  let cluster;
  let agent;
  let ownerToken;
  let opToken;
  let opUser;
  const PASSWORD = 'Password@2026!';
  const OP_EMAIL = 'dev.op@shineraybysabel.com.br';

  async function register(token, name = 'Notebook da Ana') {
    return cluster.apiFetch(token, '/api/v1/auth/sync-devices', { method: 'POST', body: { name, platform: 'windows' } });
  }

  async function exchange(refreshToken) {
    return cluster.apiFetch(null, '/api/v1/auth/sync-devices/token', { method: 'POST', body: { refreshToken } });
  }

  beforeAll(async () => {
    cluster = await bootE2eCluster();
    ownerToken = (await cluster.loginAs('ti@shineraybysabel.com.br', 'Shineray@2026!')).accessToken;
    await cluster.seedUser(ownerToken, { name: 'Op Dev', email: OP_EMAIL, password: PASSWORD, role: 'operator', department: 'Tecnologia' });
    const login = await cluster.loginAs(OP_EMAIL, PASSWORD);
    opToken = login.accessToken;
    opUser = login.user;

    agent = await startMockAgentNode({ quotaBytes: 20 * 1024 * 1024 });
    const parsed = new URL(agent.url);
    await cluster.apiFetch(ownerToken, '/api/v1/storage/connection', {
      method: 'PUT',
      body: {
        providerType: 'agent_node',
        host: parsed.hostname,
        port: Number(parsed.port),
        endpointUrl: agent.url,
        rootPath: '/',
        quotaBytes: agent.quotaBytes,
        credentials: { hmacToken: agent.hmacToken },
        hmacToken: agent.hmacToken,
      },
    });
    await cluster.apiFetch(ownerToken, '/api/v1/storage/initialize', { method: 'POST', body: {} });
  }, 60_000);

  afterAll(async () => {
    try {
      if (agent) await agent.stop();
    } finally {
      if (cluster) await cluster.stop();
    }
  }, 45_000);

  it('registra o computador, troca o token e acessa só o cofre', async () => {
    const reg = await register(opToken);
    expect(reg.status).toBe(201);
    expect(reg.data.refreshToken).toMatch(/^nsd_/);
    expect(reg.data.device.active).toBe(true);
    expect(JSON.stringify(reg.data.device)).not.toContain('hash');

    const tok = await exchange(reg.data.refreshToken);
    expect(tok.status).toBe(200);
    expect(tok.data.scope).toBe('cloud-sync');
    expect(tok.data.expiresIn).toBe(3600);
    const syncToken = tok.data.accessToken;

    expect((await cluster.apiFetch(syncToken, '/api/v1/storage/changes?cursor=latest')).status).toBe(200);
    const assets = await cluster.apiFetch(syncToken, '/api/v1/assets');
    expect(assets.status).toBe(403);
    expect(assets.data.error).toBe('SCOPE_NOT_ALLOWED');
    expect((await cluster.apiFetch(syncToken, '/api/v1/auth/users')).status).toBe(403);
    // Token do computador não registra outros computadores
    expect((await register(syncToken)).status).toBe(403);

    const list = await cluster.apiFetch(opToken, '/api/v1/auth/sync-devices');
    expect(list.data.devices.some((d) => d.id === reg.data.deviceId && d.lastSeenAt)).toBe(true);
  });

  it('o token do computador nunca tem mais poder do que a sessão que o registrou', async () => {
    // Sessão com papel menor que o do cadastro (ex.: papel reduzido no Firebase)
    const reducedSession = cluster.createUserToken({
      sub: opUser.id,
      email: OP_EMAIL,
      role: 'viewer',
      tenantId: opUser.tenantId,
      department: 'Tecnologia',
    });
    const reg = await register(reducedSession, 'PC limitado');
    const tok = await exchange(reg.data.refreshToken);
    const payload = JSON.parse(Buffer.from(tok.data.accessToken.split('.')[1], 'base64url').toString('utf8'));
    expect(payload.role).toBe('viewer');
    expect(payload.deviceId).toBe(reg.data.deviceId);

    // viewer não grava no cofre
    const write = await cluster.apiFetch(tok.data.accessToken, '/api/v1/storage/folders', {
      method: 'POST',
      body: { parentId: null, name: 'nao-pode' },
    });
    expect(write.status).toBe(403);
  });

  it('desconectar o computador derruba na hora o token de acesso e a troca', async () => {
    const reg = await register(opToken, 'PC roubado');
    const tok = await exchange(reg.data.refreshToken);
    const syncToken = tok.data.accessToken;
    expect((await cluster.apiFetch(syncToken, '/api/v1/storage/changes?cursor=latest')).status).toBe(200);

    // Outra pessoa (não gestora) não desconecta o computador alheio
    await cluster.seedUser(ownerToken, {
      name: 'Colab',
      email: 'dev.colab@shineraybysabel.com.br',
      password: PASSWORD,
      role: 'collaborator',
      department: 'Financeiro',
    });
    const colabToken = (await cluster.loginAs('dev.colab@shineraybysabel.com.br', PASSWORD)).accessToken;
    expect((await cluster.apiFetch(colabToken, `/api/v1/auth/sync-devices/${reg.data.deviceId}`, { method: 'DELETE' })).status).toBe(403);

    // O gestor vê todos e desconecta
    const all = await cluster.apiFetch(ownerToken, '/api/v1/auth/sync-devices?all=1');
    expect(all.data.devices.some((d) => d.id === reg.data.deviceId)).toBe(true);
    const revoke = await cluster.apiFetch(ownerToken, `/api/v1/auth/sync-devices/${reg.data.deviceId}`, { method: 'DELETE' });
    expect(revoke.status).toBe(200);
    expect(revoke.data.device.active).toBe(false);

    const after = await cluster.apiFetch(syncToken, '/api/v1/storage/changes?cursor=latest');
    expect(after.status).toBe(401);
    expect(after.data.error).toBe('DEVICE_REVOKED');
    expect((await exchange(reg.data.refreshToken)).status).toBe(401);
    expect((await exchange('nsd_invalido')).status).toBe(401);
  });

  it('WebSocket com token do computador recebe só os avisos do cofre', async () => {
    const reg = await register(opToken, 'PC com aviso');
    const syncToken = (await exchange(reg.data.refreshToken)).data.accessToken;
    const ws = await cluster.openWsClient(syncToken, 'nexus-vault-sync');
    try {
      const from = ws.frames.length;
      const form = new FormData();
      form.append('fileName', 'aviso-computador.txt');
      form.append('file', new Blob(['X'], { type: 'text/plain' }), 'aviso-computador.txt');
      const all = await cluster.apiFetch(ownerToken, '/api/v1/storage/nodes');
      const corp = (all.data.items || []).find((n) => n.name === 'Corporativo-Publico');
      form.append('parentId', corp.id);
      expect((await cluster.apiFetch(ownerToken, '/api/v1/storage/upload', { method: 'POST', body: form })).status).toBe(201);
      const frame = await ws.waitForNextEvent('storage.changes', 5000, from);
      expect(Number(frame.data.cursor)).toBeGreaterThan(0);
      const others = ws.frames.slice(from).filter((f) => f.event && !['storage.changes', 'welcome'].includes(f.event));
      expect(others).toEqual([]);
    } finally {
      await ws.close();
    }
  });
});
