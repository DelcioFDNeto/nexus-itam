// services/tests/e2e_cloud_vault/f35_sprint2_trash_versions.test.js
// =============================================================================
// F-35: Sprint 2 — versões no disco, exclusão definitiva segura, lixeira
//       pessoal, manutenção automática e cópia de pastas
// =============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootE2eCluster } from './helpers/clusterHarness.js';
import { startMockAgentNode } from './helpers/mockAgentNode.js';
import { signInternalEvent } from '../../shared/security.js';
import { storageRepo } from '../../shared/db.js';

describe('F-35: Sprint 2 — lixeira, versões e cópia de pastas', () => {
  let cluster;
  let agent;
  let ownerToken;
  let collabToken;
  let collabEmail;
  let otherCollabToken;
  let corpPublicId;
  let finId;

  const TENANT = 'tenant-ap3htf6';
  const PASSWORD = 'Password@2026!';

  function listOf(res) {
    if (Array.isArray(res.data)) return res.data;
    return res.data?.items || res.data?.nodes || [];
  }

  async function upload(token, parentId, fileName, content) {
    const form = new FormData();
    if (parentId) form.append('parentId', parentId);
    form.append('fileName', fileName);
    form.append('conflictPolicy', 'version');
    form.append('file', new Blob([content], { type: 'text/plain' }), fileName);
    const res = await cluster.apiFetch(token, '/api/v1/storage/upload', { method: 'POST', body: form });
    expect([200, 201]).toContain(res.status);
    return res.data?.node || res.data;
  }

  async function folder(token, parentId, name) {
    const res = await cluster.apiFetch(token, '/api/v1/storage/folders', { method: 'POST', body: { parentId, name } });
    expect([200, 201]).toContain(res.status);
    return res.data?.node || res.data;
  }

  async function del(token, id) {
    return cluster.apiFetch(token, `/api/v1/storage/nodes/${id}`, { method: 'DELETE' });
  }

  async function download(token, id) {
    return cluster.apiFetch(token, `/api/v1/storage/nodes/${id}/download`);
  }

  async function maintenance(body = {}) {
    const bodyStr = JSON.stringify(body);
    const res = await fetch(`http://127.0.0.1:${cluster.ports.storage}/internal/storage/maintenance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signInternalEvent(bodyStr) },
      body: bodyStr,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  }

  function physicalVersionFiles(nodeId) {
    const dir = path.join(agent.rootDir, '.nexus_versions', nodeId);
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  }

  beforeAll(async () => {
    cluster = await bootE2eCluster();
    ownerToken = (await cluster.loginAs('ti@shineraybysabel.com.br', 'Shineray@2026!')).accessToken;
    collabEmail = 's2.collab@shineraybysabel.com.br';
    await cluster.seedUser(ownerToken, { name: 'S2 Collab', email: collabEmail, password: PASSWORD, role: 'collaborator', department: 'Financeiro' });
    collabToken = (await cluster.loginAs(collabEmail, PASSWORD)).accessToken;
    await cluster.seedUser(ownerToken, { name: 'S2 Outro', email: 's2.outro@shineraybysabel.com.br', password: PASSWORD, role: 'collaborator', department: 'Financeiro' });
    otherCollabToken = (await cluster.loginAs('s2.outro@shineraybysabel.com.br', PASSWORD)).accessToken;

    agent = await startMockAgentNode({ quotaBytes: 80 * 1024 * 1024 });
    const parsed = new URL(agent.url);
    await cluster.apiFetch(ownerToken, '/api/v1/storage/connection', {
      method: 'PUT',
      body: {
        providerType: 'agent_node',
        label: 'E2E Sprint2 Node',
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

  it('mantém só 10 versões também no disco da VPS', async () => {
    let node;
    for (let i = 1; i <= 13; i += 1) {
      node = await upload(ownerToken, corpPublicId, 'versionado.txt', `conteudo-${i}`);
    }
    const versions = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${node.id}/versions`);
    expect((versions.data.versions || []).length).toBe(10);
    expect(physicalVersionFiles(node.id)).toHaveLength(10);
  });

  it('excluir para sempre não destrói um arquivo novo criado no mesmo lugar e apaga as versões', async () => {
    const old = await upload(ownerToken, corpPublicId, 'relatorio-mensal.txt', 'VERSAO-ANTIGA');
    expect(physicalVersionFiles(old.id).length).toBeGreaterThan(0);
    expect((await del(ownerToken, old.id)).status).toBe(200);
    const fresh = await upload(ownerToken, corpPublicId, 'relatorio-mensal.txt', 'VERSAO-NOVA');
    expect(fresh.id).not.toBe(old.id);

    const purge = await cluster.apiFetch(ownerToken, `/api/v1/storage/trash/${old.id}`, { method: 'DELETE' });
    expect(purge.status).toBe(200);

    const dl = await download(ownerToken, fresh.id);
    expect(dl.status).toBe(200);
    expect(dl.text).toBe('VERSAO-NOVA');
    expect(physicalVersionFiles(old.id)).toHaveLength(0);
  });

  it('excluir para sempre um item de dentro de uma pasta na lixeira não apaga os irmãos', async () => {
    const dir = await folder(ownerToken, corpPublicId, 'Pasta-Com-Irmaos');
    const x = await upload(ownerToken, dir.id, 'x.txt', 'XXX');
    const y = await upload(ownerToken, dir.id, 'y.txt', 'YYY');
    expect((await del(ownerToken, dir.id)).status).toBe(200);

    const purgeX = await cluster.apiFetch(ownerToken, `/api/v1/storage/trash/${x.id}`, { method: 'DELETE' });
    expect(purgeX.status).toBe(200);

    const restore = await cluster.apiFetch(ownerToken, `/api/v1/storage/trash/${dir.id}/restore`, { method: 'POST', body: {} });
    expect(restore.status).toBe(200);
    const dl = await download(ownerToken, y.id);
    expect(dl.status).toBe(200);
    expect(dl.text).toBe('YYY');
  });

  it('lixeira pessoal: quem excluiu vê e restaura; outra pessoa não', async () => {
    const mine = await upload(collabToken, finId, 'meu-relatorio.txt', 'MEU');
    expect((await del(collabToken, mine.id)).status).toBe(200);

    const myTrash = await cluster.apiFetch(collabToken, '/api/v1/storage/my-trash');
    expect(myTrash.status).toBe(200);
    const entry = myTrash.data.items.find((n) => n.id === mine.id);
    expect(entry).toBeTruthy();
    expect(entry.purgeAt).toBeTruthy();

    const othersTrash = await cluster.apiFetch(otherCollabToken, '/api/v1/storage/my-trash');
    expect(othersTrash.data.items.some((n) => n.id === mine.id)).toBe(false);
    const stolenRestore = await cluster.apiFetch(otherCollabToken, `/api/v1/storage/my-trash/${mine.id}/restore`, { method: 'POST', body: {} });
    expect(stolenRestore.status).toBe(404);

    // A lixeira da empresa continua só para gestores
    expect((await cluster.apiFetch(collabToken, '/api/v1/storage/trash')).status).toBe(403);

    const restore = await cluster.apiFetch(collabToken, `/api/v1/storage/my-trash/${mine.id}/restore`, { method: 'POST', body: {} });
    expect(restore.status).toBe(200);
    const dl = await download(collabToken, mine.id);
    expect(dl.status).toBe(200);
    expect(dl.text).toBe('MEU');
  });

  it('copiar pasta recria subpastas e arquivos no banco e na cota, pulando o que a pessoa não pode ler', async () => {
    const src = await folder(ownerToken, corpPublicId, 'Projeto-Original');
    const sub = await folder(ownerToken, src.id, 'Docs');
    await upload(ownerToken, src.id, 'leia.txt', 'LEIA');
    await upload(ownerToken, sub.id, 'contrato.txt', 'CONTRATO');
    const secret = await upload(ownerToken, sub.id, 'restrito.txt', 'RESTRITO');
    await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${secret.id}/acl`, {
      method: 'PUT',
      body: { rules: [{ targetType: 'user', targetValue: collabEmail, accessLevel: 'viewer_online' }] },
    });

    const quotaBefore = Number((await cluster.apiFetch(ownerToken, '/api/v1/storage/quota')).data.usedBytes);
    const copy = await cluster.apiFetch(collabToken, `/api/v1/storage/nodes/${src.id}/copy`, {
      method: 'POST',
      body: { targetParentId: finId, name: 'Projeto-Copia' },
    });
    expect(copy.status).toBe(201);
    expect(copy.data.copiedFiles).toBe(2);
    expect(copy.data.copiedFolders).toBe(1);
    expect(copy.data.skipped).toBe(1);

    const quotaAfter = Number((await cluster.apiFetch(ownerToken, '/api/v1/storage/quota')).data.usedBytes);
    expect(quotaAfter - quotaBefore).toBe('LEIA'.length + 'CONTRATO'.length);

    const copyRoot = copy.data.node || copy.data;
    const children = listOf(await cluster.apiFetch(collabToken, `/api/v1/storage/nodes?parentId=${copyRoot.id}`));
    const docs = children.find((n) => n.name === 'Docs');
    expect(children.map((n) => n.name).sort()).toEqual(['Docs', 'leia.txt']);
    const docsChildren = listOf(await cluster.apiFetch(collabToken, `/api/v1/storage/nodes?parentId=${docs.id}`));
    expect(docsChildren.map((n) => n.name)).toEqual(['contrato.txt']);
    const dl = await download(collabToken, docsChildren[0].id);
    expect(dl.text).toBe('CONTRATO');

    const intoItself = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${src.id}/copy`, {
      method: 'POST',
      body: { targetParentId: sub.id, name: 'Loop' },
    });
    expect(intoItself.status).toBe(400);
  });

  it('manutenção: libera bloqueio de sessão desktop expirada e esvazia a lixeira vencida', async () => {
    const file = await upload(ownerToken, corpPublicId, 'planilha-esquecida.txt', 'ESQUECIDA');
    const session = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${file.id}/desktop-session`, { method: 'POST', body: {} });
    expect(session.status).toBe(201);
    const locked = await storageRepo.getNodeById(TENANT, file.id);
    expect(locked.locked_by_email).toBeTruthy();

    // Simula o PC desligado: a sessão venceu sem ser encerrada
    await storageRepo.updateDesktopEditSession(session.data.sessionId, { expiresAt: new Date(Date.now() - 60_000).toISOString() });

    const trashed = await upload(ownerToken, corpPublicId, 'vai-para-lixeira.txt', 'LIXO');
    expect((await del(ownerToken, trashed.id)).status).toBe(200);

    const unauthorized = await fetch(`http://127.0.0.1:${cluster.ports.storage}/internal/storage/maintenance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unauthorized.status).toBe(401);

    const run = await maintenance({ retentionDays: 0 });
    expect(run.status).toBe(200);
    expect(run.data.locks.released).toBeGreaterThanOrEqual(1);

    const unlocked = await storageRepo.getNodeById(TENANT, file.id);
    expect(unlocked.locked_by_email).toBeFalsy();
    const gone = await storageRepo.getNodeById(TENANT, trashed.id, { includeTrashed: true });
    expect(gone).toBeFalsy();
  });
});
