// services/tests/e2e_cloud_vault/f38_sync_changes.test.js
// =============================================================================
// F-38: Sync Fase 0 — registro de mudanças, delta por cursor, ETag/If-Match e
//       aviso em tempo real
// =============================================================================

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootE2eCluster } from './helpers/clusterHarness.js';
import { startMockAgentNode } from './helpers/mockAgentNode.js';
import { storageRepo } from '../../shared/db.js';

describe('F-38: Sync Fase 0 — mudanças e concorrência', () => {
  let cluster;
  let agent;
  let ownerToken;
  let collabToken;
  let collabEmail;
  let corpPublicId;
  let finId;
  const TENANT = 'tenant-ap3htf6';
  const PASSWORD = 'Password@2026!';

  function listOf(res) {
    if (Array.isArray(res.data)) return res.data;
    return res.data?.items || res.data?.nodes || [];
  }

  async function upload(token, parentId, fileName, content, headers = {}) {
    const form = new FormData();
    if (parentId) form.append('parentId', parentId);
    form.append('fileName', fileName);
    form.append('conflictPolicy', 'version');
    form.append('file', new Blob([content], { type: 'text/plain' }), fileName);
    return cluster.apiFetch(token, '/api/v1/storage/upload', { method: 'POST', body: form, headers });
  }

  async function folder(token, parentId, name) {
    const res = await cluster.apiFetch(token, '/api/v1/storage/folders', { method: 'POST', body: { parentId, name } });
    expect([200, 201]).toContain(res.status);
    return res.data?.node || res.data;
  }

  async function changes(token, cursor) {
    const qs = cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`;
    return cluster.apiFetch(token, `/api/v1/storage/changes${qs}`);
  }

  // Lê o delta até o fim (hasMore) e devolve itens + cursor final
  async function drain(token, cursor) {
    const items = [];
    let current = cursor;
    for (let i = 0; i < 20; i += 1) {
      const res = await changes(token, current);
      expect(res.status).toBe(200);
      items.push(...res.data.items);
      current = res.data.cursor;
      if (!res.data.hasMore) break;
    }
    return { items, cursor: current };
  }

  beforeAll(async () => {
    cluster = await bootE2eCluster();
    ownerToken = (await cluster.loginAs('ti@shineraybysabel.com.br', 'Shineray@2026!')).accessToken;
    collabEmail = 's0.collab@shineraybysabel.com.br';
    await cluster.seedUser(ownerToken, { name: 'Sync Collab', email: collabEmail, password: PASSWORD, role: 'collaborator', department: 'Financeiro' });
    collabToken = (await cluster.loginAs(collabEmail, PASSWORD)).accessToken;

    agent = await startMockAgentNode({ quotaBytes: 50 * 1024 * 1024 });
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
    expect((await cluster.apiFetch(ownerToken, '/api/v1/storage/initialize', { method: 'POST', body: {} })).status).toBe(200);
    const all = listOf(await cluster.apiFetch(ownerToken, '/api/v1/storage/nodes'));
    corpPublicId = all.find((n) => (n.virtualPath || n.virtual_path) === '/Corporativo-Publico').id;
    finId = all.find((n) => (n.virtualPath || n.virtual_path) === '/Setores/Financeiro').id;
  }, 60_000);

  afterAll(async () => {
    try {
      if (agent) await agent.stop();
    } finally {
      if (cluster) await cluster.stop();
    }
  }, 45_000);

  it('retrato inicial traz os itens visíveis e um cursor para continuar', async () => {
    const snap = await changes(ownerToken);
    expect(snap.status).toBe(200);
    expect(snap.data.snapshot).toBe(true);
    expect(Number(snap.data.cursor)).toBeGreaterThan(0);
    const names = snap.data.items.map((i) => i.name);
    expect(names).toEqual(expect.arrayContaining(['Corporativo-Publico', 'Setores', 'Cofre-TI-Infra']));
    expect(snap.data.items[0].etag).toMatch(/^"[0-9a-f]{24}"$/);
    expect(snap.data.principal).toMatch(/^[0-9a-f]{16}$/);

    // O colaborador não recebe o Cofre-TI no retrato
    const collabSnap = await changes(collabToken);
    expect(collabSnap.data.items.some((i) => i.name === 'Cofre-TI-Infra')).toBe(false);

    const latest = await changes(ownerToken, 'latest');
    expect(latest.data.items).toEqual([]);
    expect(Number(latest.data.cursor)).toBeGreaterThanOrEqual(Number(snap.data.cursor));
  });

  it('delta mostra criação, versões (uma vez só, no estado atual), renomear, lixeira e restauração', async () => {
    const start = (await changes(ownerToken, 'latest')).data.cursor;

    const dir = await folder(ownerToken, corpPublicId, 'Sync-Delta');
    let up;
    for (let i = 1; i <= 3; i += 1) up = await upload(ownerToken, dir.id, 'relatorio.txt', `versao-${i}`);
    const fileId = (up.data.node || up.data).id;

    let delta = await drain(ownerToken, start);
    const fileItem = delta.items.filter((i) => i.id === fileId);
    expect(fileItem).toHaveLength(1);
    expect(fileItem[0].version).toBe(3);
    expect(fileItem[0].parentId).toBe(dir.id);
    expect(delta.items.some((i) => i.id === dir.id && i.type === 'folder')).toBe(true);

    // Sem mudanças novas: delta vazio, cursor igual
    const empty = await changes(ownerToken, delta.cursor);
    expect(empty.data.items).toEqual([]);
    expect(empty.data.cursor).toBe(delta.cursor);

    const renamed = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${dir.id}`, {
      method: 'PATCH',
      body: { name: 'Sync-Delta-Renomeada' },
    });
    expect(renamed.status).toBe(200);
    const afterRename = await drain(ownerToken, delta.cursor);
    expect(afterRename.items.find((i) => i.id === dir.id).name).toBe('Sync-Delta-Renomeada');

    expect((await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${dir.id}`, { method: 'DELETE' })).status).toBe(200);
    const afterTrash = await drain(ownerToken, afterRename.cursor);
    expect(afterTrash.items.find((i) => i.id === dir.id)).toMatchObject({ deleted: true, reason: 'trashed' });

    const restore = await cluster.apiFetch(ownerToken, `/api/v1/storage/trash/${dir.id}/restore`, { method: 'POST', body: {} });
    expect(restore.status).toBe(200);
    const afterRestore = await drain(ownerToken, afterTrash.cursor);
    // A restauração traz a pasta e o que tinha dentro
    expect(afterRestore.items.find((i) => i.id === dir.id)?.deleted).toBe(false);
    expect(afterRestore.items.find((i) => i.id === fileId)?.deleted).toBe(false);
  });

  it('perder acesso a uma pasta aparece como exclusão para quem perdeu (incluindo o conteúdo)', async () => {
    const dir = await folder(ownerToken, finId, 'Planejamento');
    const up = await upload(ownerToken, dir.id, 'metas.txt', 'METAS');
    const fileId = (up.data.node || up.data).id;
    const start = (await changes(collabToken, 'latest')).data.cursor;

    const acl = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${dir.id}/acl`, {
      method: 'PUT',
      body: { rules: [{ targetType: 'user', targetValue: collabEmail, accessLevel: 'none' }] },
    });
    expect(acl.status).toBe(200);

    const delta = await drain(collabToken, start);
    expect(delta.items.find((i) => i.id === dir.id)).toMatchObject({ deleted: true, reason: 'no_access' });
    expect(delta.items.find((i) => i.id === fileId)).toMatchObject({ deleted: true, reason: 'no_access' });
    expect(JSON.stringify(delta.items)).not.toContain('metas.txt');
  });

  it('cursor podado responde 410 pedindo sincronização completa; cursor inválido, 400', async () => {
    expect((await changes(ownerToken, 'abc')).status).toBe(400);

    const realNow = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 200 * 86_400_000);
    try {
      await storageRepo.pruneChanges(TENANT, { olderThanDays: 90 });
    } finally {
      spy.mockRestore();
    }
    const expired = await changes(ownerToken, '1');
    expect(expired.status).toBe(410);
    expect(expired.data.resync).toBe(true);

    // O cursor "latest" continua válido depois da poda
    const latest = await changes(ownerToken, 'latest');
    expect((await changes(ownerToken, latest.data.cursor)).status).toBe(200);
  });

  it('cursor à frente do servidor (backup restaurado) pede o retrato e avisa que voltou no tempo', async () => {
    const latest = await changes(ownerToken, 'latest');
    const ahead = await changes(ownerToken, String(Number(latest.data.cursor) + 50));
    expect(ahead.status).toBe(410);
    expect(ahead.data).toMatchObject({ error: 'CURSOR_EXPIRED', resync: true, rolledBack: true });
  });

  it('diz se a pessoa pode excluir cada item, inclusive o que ela mesma criou', async () => {
    const mine = await upload(collabToken, finId, 'meu-relatorio.txt', 'meu');
    expect(mine.status).toBe(201);
    const theirs = await upload(ownerToken, finId, 'do-gestor.txt', 'dele');
    expect(theirs.status).toBe(201);
    const items = (await changes(collabToken)).data.items;
    const find = (name) => items.find((i) => i.name === name);
    expect(find('meu-relatorio.txt').canDelete).toBe(true);
    expect(find('do-gestor.txt').canDelete).toBe(false);
    expect((await changes(ownerToken)).data.items.every((i) => i.canDelete === true)).toBe(true);
  });

  it('If-Match: upload, renomear e excluir recusam com 412 quando o item mudou', async () => {
    const first = await upload(ownerToken, corpPublicId, 'concorrente.txt', 'A');
    const node = first.data.node || first.data;
    const staleCtag = node.ctag;
    const staleEtag = node.etag;

    // Outra pessoa salva antes
    const other = await upload(ownerToken, corpPublicId, 'concorrente.txt', 'B');
    expect(other.status).toBe(200);
    const current = other.data.node || other.data;

    const conflict = await upload(ownerToken, corpPublicId, 'concorrente.txt', 'C', { 'if-match': staleCtag });
    expect(conflict.status).toBe(412);
    expect(conflict.data.currentCtag).toBe(current.ctag);
    expect(conflict.data.currentVersion).toBe(2);

    const ok = await upload(ownerToken, corpPublicId, 'concorrente.txt', 'C', { 'if-match': current.ctag });
    expect(ok.status).toBe(200);
    expect((ok.data.node || ok.data).currentVersion).toBe(3);

    const createOnly = await upload(ownerToken, corpPublicId, 'concorrente.txt', 'D', { 'if-none-match': '*' });
    expect(createOnly.status).toBe(412);
    const brandNew = await upload(ownerToken, corpPublicId, 'novo-sync.txt', 'N', { 'if-none-match': '*' });
    expect(brandNew.status).toBe(201);

    const staleRename = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { 'if-match': staleEtag },
      body: { name: 'renomeado.txt' },
    });
    expect(staleRename.status).toBe(412);
    const staleDelete = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${node.id}`, {
      method: 'DELETE',
      headers: { 'if-match': staleEtag },
    });
    expect(staleDelete.status).toBe(412);

    const fresh = (ok.data.node || ok.data).etag;
    const goodRename = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${node.id}`, {
      method: 'PATCH',
      headers: { 'if-match': fresh },
      body: { name: 'renomeado.txt' },
    });
    expect(goodRename.status).toBe(200);
  });

  it('avisa em tempo real que há mudanças (só o cursor, sem nomes)', async () => {
    const ws = await cluster.openWsClient(collabToken, 'sync-test');
    try {
      const fromIndex = ws.frames.length;
      const up = await upload(ownerToken, corpPublicId, 'aviso-tempo-real.txt', 'X');
      expect(up.status).toBe(201);
      const frame = await ws.waitForNextEvent('storage.changes', 5000, fromIndex);
      expect(Number(frame.data.cursor)).toBeGreaterThan(0);
      expect(JSON.stringify(frame)).not.toContain('aviso-tempo-real');
    } finally {
      await ws.close();
    }
  });
});
