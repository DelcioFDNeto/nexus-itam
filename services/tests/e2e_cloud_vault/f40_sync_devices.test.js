// services/tests/e2e_cloud_vault/f40_sync_devices.test.js
// =============================================================================
// F-40: Sync Fase 0 — token por computador (registro, troca, escopo, revogação)
// =============================================================================

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

  it('conecta com um clique: código de uso único, com a conta à vista antes de confirmar', async () => {
    const call = (path, body, token = null) => cluster.apiFetch(token, `/api/v1/auth/sync-devices/${path}`, { method: 'POST', body });
    const pairing = await call('pairing', {}, opToken);
    expect(pairing.status).toBe(201);
    expect(pairing.data.code).toMatch(/^nsp_/);

    const preview = await call('pair/preview', { code: pairing.data.code });
    expect(preview.status).toBe(200);
    expect(preview.data.account).toMatchObject({ name: 'Op Dev', email: OP_EMAIL, tenantId: opUser.tenantId });
    expect(preview.data.account.company).toBeTruthy();

    const pair = await call('pair', { code: pairing.data.code, name: 'NOTE-01', platform: 'windows' });
    expect(pair.status).toBe(201);
    expect(pair.data.account.email).toBe(OP_EMAIL);
    expect(pair.data.device.name).toBe('NOTE-01');
    expect((await exchange(pair.data.refreshToken)).status).toBe(200);

    // Uso único, e um código novo invalida o anterior
    const again = await call('pair', { code: pairing.data.code });
    expect([again.status, again.data.error]).toEqual([404, 'PAIRING_EXPIRED']);
    const first = await call('pairing', {}, opToken);
    const second = await call('pairing', {}, opToken);
    expect((await call('pair/preview', { code: first.data.code })).status).toBe(404);
    expect((await call('pair/preview', { code: second.data.code })).status).toBe(200);
    expect((await call('pair', { code: 'nsp_qualquer' })).status).toBe(404);

    // Nem anônimo nem o token de um computador geram código
    expect((await call('pairing', {})).status).toBe(401);
    const syncToken = (await exchange(pair.data.refreshToken)).data.accessToken;
    expect((await call('pairing', {}, syncToken)).status).toBe(403);
  });

  it('o código de conexão vence em 2 minutos', async () => {
    const { data } = await cluster.apiFetch(opToken, '/api/v1/auth/sync-devices/pairing', { method: 'POST', body: {} });
    const realNow = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 121_000);
    try {
      expect((await cluster.apiFetch(null, '/api/v1/auth/sync-devices/pair', { method: 'POST', body: { code: data.code } })).status).toBe(404);
    } finally {
      spy.mockRestore();
    }
  });

  it('o painel recebe a situação do computador, sem nomes de arquivos', async () => {
    const reg = await register(opToken, 'PC que conta');
    const syncToken = (await exchange(reg.data.refreshToken)).data.accessToken;
    const report = (token, body) => cluster.apiFetch(token, '/api/v1/auth/sync-devices/status', { method: 'POST', body });
    const sent = await report(syncToken, {
      state: 'attention',
      version: '2.0.0',
      items: 1200,
      pending: 3,
      issues: { locked: 2, 'Contrato secreto.docx': 1 },
      lastSyncAt: '2026-12-29T12:00:00Z',
      arquivo: 'Contrato secreto.docx',
    });
    expect(sent.status).toBe(200);
    expect((await report(opToken, { state: 'up_to_date' })).status).toBe(403);

    const list = await cluster.apiFetch(ownerToken, '/api/v1/auth/sync-devices?all=1');
    const device = list.data.devices.find((d) => d.id === reg.data.deviceId);
    expect(device.status).toMatchObject({ state: 'attention', version: '2.0.0', items: 1200, pending: 3, issues: { locked: 2 } });
    expect(device.status.reportedAt).toBeTruthy();
    expect(JSON.stringify(device)).not.toContain('secreto');
  });

  it('desconectar pelo portal derruba a conexão de avisos e leva a ordem de apagar a cópia', async () => {
    const reg = await register(opToken, 'PC perdido');
    const syncToken = (await exchange(reg.data.refreshToken)).data.accessToken;
    const ws = await cluster.openWsClient(syncToken, 'nexus-vault-sync');
    const closed = new Promise((resolve) => ws.ws.once('close', (code) => resolve(code)));

    const revoke = await cluster.apiFetch(ownerToken, `/api/v1/auth/sync-devices/${reg.data.deviceId}?wipe=1`, { method: 'DELETE' });
    expect(revoke.data.device.wipeRequestedAt).toBeTruthy();
    expect(await closed).toBe(4001);

    const denied = await exchange(reg.data.refreshToken);
    expect(denied.status).toBe(401);
    expect(denied.data).toMatchObject({ error: 'DEVICE_REVOKED', wipe: true });

    const confirm = await cluster.apiFetch(null, '/api/v1/auth/sync-devices/wiped', { method: 'POST', body: { refreshToken: reg.data.refreshToken } });
    expect(confirm.status).toBe(200);
    expect((await exchange(reg.data.refreshToken)).data.wipe).toBe(false);
    const list = await cluster.apiFetch(ownerToken, '/api/v1/auth/sync-devices?all=1');
    expect(list.data.devices.find((d) => d.id === reg.data.deviceId).wipedAt).toBeTruthy();
  });

  it('desconectar pelo próprio computador tira ele da lista de conectados', async () => {
    const reg = await register(opToken, 'PC que saiu');
    const bye = await cluster.apiFetch(null, '/api/v1/auth/sync-devices/disconnect', { method: 'POST', body: { refreshToken: reg.data.refreshToken } });
    expect(bye.status).toBe(200);
    const list = await cluster.apiFetch(opToken, '/api/v1/auth/sync-devices');
    const device = list.data.devices.find((d) => d.id === reg.data.deviceId);
    expect(device).toMatchObject({ active: false, revokedByEmail: OP_EMAIL, wipeRequestedAt: null });
    expect((await exchange(reg.data.refreshToken)).data.wipe).toBe(false);
  });

  it('bloquear ou excluir a pessoa no painel derruba os computadores dela na hora', async () => {
    const person = async (email) => {
      const created = await cluster.seedUser(ownerToken, { name: 'De Saída', email, password: PASSWORD, role: 'collaborator', department: 'Financeiro' });
      const { accessToken, user } = await cluster.loginAs(email, PASSWORD);
      const reg = await register(accessToken, `PC de ${email}`);
      const syncToken = (await exchange(reg.data.refreshToken)).data.accessToken;
      expect((await cluster.apiFetch(syncToken, '/api/v1/storage/changes?cursor=latest')).status).toBe(200);
      return { id: created?.id || user.id, reg, syncToken, session: accessToken };
    };
    const refused = async ({ reg, syncToken }) => {
      const after = await cluster.apiFetch(syncToken, '/api/v1/storage/changes?cursor=latest');
      expect([after.status, after.data.error]).toEqual([401, 'DEVICE_REVOKED']);
      expect((await exchange(reg.data.refreshToken)).status).toBe(401);
      const list = await cluster.apiFetch(ownerToken, '/api/v1/auth/sync-devices?all=1');
      expect(list.data.devices.find((d) => d.id === reg.data.deviceId)).toMatchObject({ active: false, revokedByEmail: 'ti@shineraybysabel.com.br' });
    };

    // A sessão do portal que já estava aberta não serve para conectar outro computador
    const noNewComputer = async ({ session }) => {
      const { data } = await cluster.apiFetch(session, '/api/v1/auth/sync-devices/pairing', { method: 'POST', body: {} });
      expect((await cluster.apiFetch(null, '/api/v1/auth/sync-devices/pair', { method: 'POST', body: { code: data.code } })).status).toBe(404);
      const direct = await register(session, 'PC novo');
      expect((await exchange(direct.data.refreshToken)).status).toBe(401);
    };

    const blocked = await person('bloqueada@shineraybysabel.com.br');
    const patch = (body) => cluster.apiFetch(ownerToken, `/api/v1/auth/users/${blocked.id}`, { method: 'PATCH', body });
    expect((await patch({ jobTitle: 'Analista' })).status).toBe(200); // editar o cadastro não desconecta
    expect((await cluster.apiFetch(blocked.syncToken, '/api/v1/storage/changes?cursor=latest')).status).toBe(200);
    expect((await patch({ active: false })).status).toBe(200);
    await refused(blocked);
    await noNewComputer(blocked);
    expect((await patch({ active: true })).status).toBe(200);
    await refused(blocked); // reativar a conta não reconecta sozinho

    const removed = await person('excluida@shineraybysabel.com.br');
    expect((await cluster.apiFetch(ownerToken, `/api/v1/auth/users/${removed.id}`, { method: 'DELETE' })).status).toBe(200);
    await refused(removed);
    await noNewComputer(removed);
  });

  it('conta desativada direto no banco corta o computador em até 30 s', async () => {
    const { authRepo } = await import('../../shared/db.js');
    const email = 'inativa@shineraybysabel.com.br';
    await cluster.seedUser(ownerToken, { name: 'Inativa', email, password: PASSWORD, role: 'collaborator', department: 'Financeiro' });
    const { accessToken, user } = await cluster.loginAs(email, PASSWORD);
    const reg = await register(accessToken, 'PC inativo');
    const syncToken = (await exchange(reg.data.refreshToken)).data.accessToken;
    const call = () => cluster.apiFetch(syncToken, '/api/v1/storage/changes?cursor=latest');
    expect((await call()).status).toBe(200);
    await authRepo.updateUser(user.id, 'tenant-ap3htf6', { active: false });
    const realNow = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 31_000);
    try {
      expect((await call()).data.error).toBe('DEVICE_REVOKED');
    } finally {
      spy.mockRestore();
    }
  });

  it('falha momentânea do banco pede para tentar de novo, sem desconectar ninguém', async () => {
    const { syncDevicesRepo } = await import('../../shared/db.js');
    const reg = await register(opToken, 'PC com azar');
    const syncToken = (await exchange(reg.data.refreshToken)).data.accessToken;
    const spy = vi.spyOn(syncDevicesRepo, 'getById').mockRejectedValueOnce(new Error('banco fora do ar'));
    try {
      const during = await cluster.apiFetch(syncToken, '/api/v1/storage/changes?cursor=latest');
      expect([during.status, during.data.error]).toEqual([503, 'TEMPORARILY_UNAVAILABLE']);
      expect(during.headers.get('retry-after')).toBe('5');
      expect((await cluster.apiFetch(syncToken, '/api/v1/storage/changes?cursor=latest')).status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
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
