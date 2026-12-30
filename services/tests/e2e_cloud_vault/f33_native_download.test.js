// services/tests/e2e_cloud_vault/f33_native_download.test.js
// =============================================================================
// F-33: Download nativo de arquivos e pastas (ZIP em streaming com ticket)
// =============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootE2eCluster } from './helpers/clusterHarness.js';
import { startMockAgentNode } from './helpers/mockAgentNode.js';
import { extractArchiveBuffer } from '../../service-storage/src/services/archiveExtractor.js';

describe('F-33: Download nativo (arquivo e pasta em ZIP streaming)', () => {
  let cluster;
  let agent;
  let ownerToken;
  let collabToken;
  let collabEmail;
  let betaToken;
  let corpPublicId;
  let projectFolder;
  let emptySub;

  const binaryPayload = Buffer.alloc(256 * 1024 + 13, 0);
  for (let i = 0; i < binaryPayload.length; i += 1) binaryPayload[i] = (i * 31) % 251;

  function listOf(res) {
    if (Array.isArray(res.data)) return res.data;
    return res.data?.items || res.data?.nodes || [];
  }

  async function uploadFile(token, parentId, fileName, contentBuffer, mimeType = 'application/octet-stream') {
    const form = new FormData();
    if (parentId) form.append('parentId', parentId);
    form.append('fileName', fileName);
    form.append('conflictPolicy', 'version');
    form.append('file', new Blob([contentBuffer], { type: mimeType }), fileName);
    const res = await cluster.apiFetch(token, '/api/v1/storage/upload', { method: 'POST', body: form });
    expect([200, 201]).toContain(res.status);
    return res.data?.node || res.data;
  }

  async function createFolder(token, parentId, name) {
    const res = await cluster.apiFetch(token, '/api/v1/storage/folders', {
      method: 'POST',
      body: { parentId, name },
    });
    expect([200, 201]).toContain(res.status);
    return res.data?.node || res.data;
  }

  async function prepare(token, body) {
    return cluster.apiFetch(token, '/api/v1/storage/downloads', { method: 'POST', body });
  }

  async function fetchTicket(downloadPath) {
    return cluster.apiFetch(null, downloadPath);
  }

  beforeAll(async () => {
    cluster = await bootE2eCluster();
    ownerToken = (await cluster.loginAs('ti@shineraybysabel.com.br', 'Shineray@2026!')).accessToken;

    collabEmail = 'dl.collab@shineraybysabel.com.br';
    await cluster.seedUser(ownerToken, {
      name: 'Download Collab',
      email: collabEmail,
      password: 'Password@2026!',
      role: 'collaborator',
      department: 'Financeiro',
    });
    collabToken = (await cluster.loginAs(collabEmail, 'Password@2026!')).accessToken;

    betaToken = cluster.createUserToken({
      sub: 'beta-dl-owner',
      email: 'owner@beta-dl.example.com',
      role: 'owner',
      tenantId: 'tenant-beta',
    });

    agent = await startMockAgentNode({ quotaBytes: 50 * 1024 * 1024 });
    const parsed = new URL(agent.url);
    const putConn = await cluster.apiFetch(ownerToken, '/api/v1/storage/connection', {
      method: 'PUT',
      body: {
        providerType: 'agent_node',
        label: 'E2E Download Node',
        host: parsed.hostname,
        port: Number(parsed.port),
        endpointUrl: agent.url,
        rootPath: '/',
        quotaBytes: agent.quotaBytes,
        credentials: { hmacToken: agent.hmacToken },
        hmacToken: agent.hmacToken,
      },
    });
    expect([200, 201]).toContain(putConn.status);
    const initRes = await cluster.apiFetch(ownerToken, '/api/v1/storage/initialize', { method: 'POST', body: {} });
    expect([200, 201]).toContain(initRes.status);

    const roots = listOf(await cluster.apiFetch(ownerToken, '/api/v1/storage/nodes'));
    corpPublicId = roots.find((n) => n.name === 'Corporativo-Publico')?.id;
    expect(corpPublicId).toBeTruthy();

    // Corporativo-Publico/Projeto Ágil/{Relatório.txt, dados.bin, Docs/Contrato.txt, Vazia/}
    projectFolder = await createFolder(ownerToken, corpPublicId, 'Projeto Ágil');
    await uploadFile(ownerToken, projectFolder.id, 'Relatório.txt', Buffer.from('RELATORIO_FINAL', 'utf8'), 'text/plain');
    await uploadFile(ownerToken, projectFolder.id, 'dados.bin', binaryPayload);
    const docs = await createFolder(ownerToken, projectFolder.id, 'Docs');
    await uploadFile(ownerToken, docs.id, 'Contrato.txt', Buffer.from('CONTRATO_ASSINADO', 'utf8'), 'text/plain');
    emptySub = await createFolder(ownerToken, projectFolder.id, 'Vazia');
  }, 60_000);

  afterAll(async () => {
    try {
      if (agent) await agent.stop();
    } finally {
      if (cluster) await cluster.stop();
    }
  }, 45_000);

  it('baixa uma pasta como <Pasta>.zip com conteúdo na raiz, subpastas vazias e tamanho exato', async () => {
    const prep = await prepare(ownerToken, { nodeIds: [projectFolder.id], tzOffsetMinutes: 180 });
    expect(prep.status).toBe(201);
    expect(prep.data.mode).toBe('zip');
    expect(prep.data.fileName).toBe('Projeto Ágil.zip');
    expect(prep.data.fileCount).toBe(3);
    expect(prep.data.folderCount).toBe(2);
    expect(prep.data.totalBytes).toBe(15 + binaryPayload.length + 17);
    expect(prep.data.downloadPath).toMatch(/^\/api\/v1\/storage\/dl\/ndl_/);

    const dl = await fetchTicket(prep.data.downloadPath);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-type')).toBe('application/zip');
    expect(Number(dl.headers.get('content-length'))).toBe(dl.buffer.length);
    const disposition = dl.headers.get('content-disposition') || '';
    expect(disposition).toContain('attachment');
    expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent('Projeto Ágil.zip')}`);

    const extracted = await extractArchiveBuffer(dl.buffer, 'check.zip');
    const byPath = new Map(extracted.files.map((f) => [f.relativePath, f.buffer]));
    expect([...byPath.keys()].sort()).toEqual(['Docs/Contrato.txt', 'Relatório.txt', 'dados.bin'].sort());
    expect(byPath.get('Relatório.txt').toString('utf8')).toBe('RELATORIO_FINAL');
    expect(byPath.get('Docs/Contrato.txt').toString('utf8')).toBe('CONTRATO_ASSINADO');
    expect(byPath.get('dados.bin').equals(binaryPayload)).toBe(true);
    expect([...extracted.directories]).toEqual(expect.arrayContaining(['Docs', 'Vazia']));

    const status = await cluster.apiFetch(ownerToken, `/api/v1/storage/downloads/${prep.data.ticketId}`);
    expect(status.status).toBe(200);
    expect(status.data.status).toBe('completed');
    expect(status.data.bytesSent).toBe(dl.buffer.length);
    expect(status.data.totalBytes).toBe(dl.buffer.length);
  });

  it('o ticket é de uso único: a segunda tentativa responde 204 sem tirar o usuário da página', async () => {
    const prep = await prepare(ownerToken, { nodeIds: [emptySub.id, projectFolder.id] });
    expect(prep.status).toBe(201);
    const first = await fetchTicket(prep.data.downloadPath);
    expect(first.status).toBe(200);
    const second = await fetchTicket(prep.data.downloadPath);
    expect(second.status).toBe(204);
    expect(second.headers.get('x-nexus-download-error')).toBe('USED');

    const bogus = await fetchTicket('/api/v1/storage/dl/ndl_naoexiste0000000000000000000000000000000');
    expect(bogus.status).toBe(204);
  });

  it('seleção múltipla mantém cada item com o próprio nome na raiz do ZIP', async () => {
    const prep = await prepare(ownerToken, { nodeIds: [projectFolder.id, emptySub.id], archiveName: 'Minha seleção' });
    expect(prep.status).toBe(201);
    expect(prep.data.fileName).toBe('Minha seleção.zip');
    const dl = await fetchTicket(prep.data.downloadPath);
    const extracted = await extractArchiveBuffer(dl.buffer, 'multi.zip');
    const paths = extracted.files.map((f) => f.relativePath);
    expect(paths).toContain('Projeto Ágil/Docs/Contrato.txt');
    expect([...extracted.directories]).toContain('Vazia');
  });

  it('um arquivo sozinho baixa direto (sem ZIP) com Content-Length e bytes idênticos', async () => {
    const list = listOf(await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes?parentId=${projectFolder.id}`));
    const bin = list.find((n) => n.name === 'dados.bin');
    const prep = await prepare(ownerToken, { nodeIds: [bin.id] });
    expect(prep.status).toBe(201);
    expect(prep.data.mode).toBe('file');
    expect(prep.data.fileName).toBe('dados.bin');
    const dl = await fetchTicket(prep.data.downloadPath);
    expect(dl.status).toBe(200);
    expect(Number(dl.headers.get('content-length'))).toBe(binaryPayload.length);
    expect(dl.buffer.equals(binaryPayload)).toBe(true);
  });

  it('arquivos só de visualização ficam fora do ZIP e entram no LEIA-ME', async () => {
    const restricted = await createFolder(ownerToken, corpPublicId, 'Restrita-Parcial');
    await uploadFile(ownerToken, restricted.id, 'livre.txt', Buffer.from('LIVRE', 'utf8'), 'text/plain');
    const secret = await uploadFile(ownerToken, restricted.id, 'so-ver.txt', Buffer.from('SECRETO', 'utf8'), 'text/plain');
    const aclRes = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${secret.id}/acl`, {
      method: 'PUT',
      body: { rules: [{ targetType: 'user', targetValue: collabEmail, accessLevel: 'viewer_online' }] },
    });
    expect(aclRes.status).toBe(200);

    const prep = await prepare(collabToken, { nodeIds: [restricted.id] });
    expect(prep.status).toBe(201);
    expect(prep.data.fileCount).toBe(1);
    expect(prep.data.omittedCount).toBe(1);

    const dl = await fetchTicket(prep.data.downloadPath);
    const extracted = await extractArchiveBuffer(dl.buffer, 'partial.zip');
    const names = extracted.files.map((f) => f.relativePath);
    expect(names).toContain('livre.txt');
    expect(names).not.toContain('so-ver.txt');
    const readme = extracted.files.find((f) => f.relativePath.startsWith('LEIA-ME'));
    expect(readme.buffer.toString('utf8')).toContain('so-ver.txt');
    expect(dl.buffer.includes(Buffer.from('SECRETO'))).toBe(false);
  });

  it('pasta onde tudo é só visualização é recusada já no preparo (403)', async () => {
    const viewOnly = await createFolder(ownerToken, corpPublicId, 'Somente-Ver');
    await uploadFile(ownerToken, viewOnly.id, 'a.txt', Buffer.from('A', 'utf8'), 'text/plain');
    await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${viewOnly.id}/acl`, {
      method: 'PUT',
      body: { rules: [{ targetType: 'user', targetValue: collabEmail, accessLevel: 'viewer_online' }] },
    });
    const prep = await prepare(collabToken, { nodeIds: [viewOnly.id] });
    expect(prep.status).toBe(403);
  });

  it('acesso revogado entre o preparo e o download: 204 e status "failed"', async () => {
    const folder = await createFolder(ownerToken, corpPublicId, 'Revogada');
    await uploadFile(ownerToken, folder.id, 'r.txt', Buffer.from('R', 'utf8'), 'text/plain');
    const prep = await prepare(collabToken, { nodeIds: [folder.id] });
    expect(prep.status).toBe(201);

    await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${folder.id}/acl`, {
      method: 'PUT',
      body: { rules: [{ targetType: 'user', targetValue: collabEmail, accessLevel: 'none' }] },
    });

    const dl = await fetchTicket(prep.data.downloadPath);
    expect(dl.status).toBe(204);
    const status = await cluster.apiFetch(collabToken, `/api/v1/storage/downloads/${prep.data.ticketId}`);
    expect(status.data.status).toBe('failed');
    expect(String(status.data.error || '')).toMatch(/permiss/i);
  });

  it('o status de um download só é visível para quem o pediu', async () => {
    const prep = await prepare(ownerToken, { nodeIds: [projectFolder.id] });
    const other = await cluster.apiFetch(collabToken, `/api/v1/storage/downloads/${prep.data.ticketId}`);
    expect(other.status).toBe(404);
  });

  it('isola empresas: outro tenant não prepara download de nós alheios', async () => {
    const prep = await prepare(betaToken, { nodeIds: [projectFolder.id] });
    expect([404, 412]).toContain(prep.status);
  });

  it('baixa o conteúdo exato de uma versão, mesmo se outra for salva no meio', async () => {
    const node = await uploadFile(ownerToken, projectFolder.id, 'Planta.txt', Buffer.from('primeira versão', 'utf8'), 'text/plain');
    const prep = await prepare(ownerToken, { nodeIds: [node.id], version: 1 });
    expect(prep.status).toBe(201);
    expect(prep.data.version).toBe(1);
    expect(prep.data.sha256).toBe(node.sha256Hash);

    // Outra pessoa salva entre o preparo e o download
    await uploadFile(ownerToken, projectFolder.id, 'Planta.txt', Buffer.from('segunda versão, bem maior', 'utf8'), 'text/plain');
    const pinned = await fetchTicket(prep.data.downloadPath);
    expect(pinned.status).toBe(200);
    expect(pinned.text).toBe('primeira versão');

    const old = await prepare(ownerToken, { nodeIds: [node.id], version: 1 });
    const oldFile = await fetchTicket(old.data.downloadPath);
    expect(oldFile.text).toBe('primeira versão');
    expect(decodeURIComponent(oldFile.headers.get('content-disposition'))).toContain('Planta (versão 1).txt');

    const current = await prepare(ownerToken, { nodeIds: [node.id], version: 2 });
    const currentFile = await fetchTicket(current.data.downloadPath);
    expect(currentFile.text).toBe('segunda versão, bem maior');
    expect(decodeURIComponent(currentFile.headers.get('content-disposition'))).toContain('Planta.txt');
  });

  it('versão que não existe, inválida ou pedida para uma pasta: erro claro', async () => {
    const node = await uploadFile(ownerToken, projectFolder.id, 'Unica.txt', Buffer.from('x', 'utf8'), 'text/plain');
    const missing = await prepare(ownerToken, { nodeIds: [node.id], version: 9 });
    expect([missing.status, missing.data.error]).toEqual([404, 'VERSION_NOT_FOUND']);
    const invalid = await prepare(ownerToken, { nodeIds: [node.id], version: 'abc' });
    expect([invalid.status, invalid.data.error]).toEqual([400, 'INVALID_VERSION']);
    const folder = await prepare(ownerToken, { nodeIds: [projectFolder.id], version: 1 });
    expect([folder.status, folder.data.error]).toEqual([400, 'VERSION_NEEDS_SINGLE_FILE']);
  });

  it('pasta vazia e seleção vazia retornam erro claro', async () => {
    const empty = await prepare(ownerToken, { nodeIds: [] });
    expect(empty.status).toBe(400);
    const emptyFolder = await prepare(ownerToken, { nodeIds: [emptySub.id] });
    expect(emptyFolder.status).toBe(400);
    expect(emptyFolder.data.error).toBe('EMPTY_SELECTION');
  });
});
