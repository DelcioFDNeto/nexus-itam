// services/tests/e2e_cloud_vault/f34_sprint1_hardening.test.js
// =============================================================================
// F-34: Sprint 1 — permissões ao mover, links públicos, Espaço Pessoal,
//       Cofre-TI por setor e consistência Excel (PC) <-> Nexus Sheets
// =============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootE2eCluster } from './helpers/clusterHarness.js';
import { startMockAgentNode } from './helpers/mockAgentNode.js';
import { isItDepartment } from '../../service-storage/src/services/aclService.js';
import { serializeWorkbookToBinary } from '../../service-storage/src/services/sheetCodec.js';
import { signInternalEvent } from '../../shared/security.js';

describe('F-34: Sprint 1 hardening', () => {
  let cluster;
  let agent;
  let ownerToken;
  let opTiToken;
  let opLogToken;
  let opLogEmail;
  let memberLogToken;
  let memberTiToken;
  let collabToken;
  let collabEmail;
  let roots = {};

  const PASSWORD = 'Password@2026!';

  function listOf(res) {
    if (Array.isArray(res.data)) return res.data;
    return res.data?.items || res.data?.nodes || [];
  }

  async function upload(token, parentId, fileName, content, mimeType = 'text/plain') {
    const form = new FormData();
    if (parentId) form.append('parentId', parentId);
    form.append('fileName', fileName);
    form.append('conflictPolicy', 'version');
    form.append('file', new Blob([content], { type: mimeType }), fileName);
    return cluster.apiFetch(token, '/api/v1/storage/upload', { method: 'POST', body: form });
  }

  async function seed(name, email, role, department) {
    await cluster.seedUser(ownerToken, { name, email, password: PASSWORD, role, department });
    return (await cluster.loginAs(email, PASSWORD)).accessToken;
  }

  async function findByPath(token, virtualPath) {
    const all = listOf(await cluster.apiFetch(token, '/api/v1/storage/nodes'));
    return all.find((n) => (n.virtualPath || n.virtual_path) === virtualPath) || null;
  }

  async function storageInternal(path, bodyObj) {
    const bodyStr = JSON.stringify(bodyObj);
    const res = await fetch(`http://127.0.0.1:${cluster.ports.storage}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signInternalEvent(bodyStr) },
      body: bodyStr,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  }

  beforeAll(async () => {
    cluster = await bootE2eCluster();
    ownerToken = (await cluster.loginAs('ti@shineraybysabel.com.br', 'Shineray@2026!')).accessToken;

    opTiToken = await seed('Op TI', 's1.op.ti@shineraybysabel.com.br', 'operator', 'Tecnologia');
    opLogEmail = 's1.op.log@shineraybysabel.com.br';
    opLogToken = await seed('Op Logistica', opLogEmail, 'operator', 'Logística');
    // O papel 'member' não é criado pela API de usuários: token assinado direto
    memberLogToken = cluster.createUserToken({
      sub: 's1-member-log',
      email: 's1.member.log@shineraybysabel.com.br',
      role: 'member',
      department: 'Logística',
    });
    memberTiToken = cluster.createUserToken({
      sub: 's1-member-ti',
      email: 's1.member.ti@shineraybysabel.com.br',
      role: 'member',
      department: 'Suporte TI',
    });
    collabEmail = 's1.collab@shineraybysabel.com.br';
    collabToken = await seed('Collab Fin', collabEmail, 'collaborator', 'Financeiro');

    agent = await startMockAgentNode({ quotaBytes: 50 * 1024 * 1024 });
    const parsed = new URL(agent.url);
    await cluster.apiFetch(ownerToken, '/api/v1/storage/connection', {
      method: 'PUT',
      body: {
        providerType: 'agent_node',
        label: 'E2E Sprint1 Node',
        host: parsed.hostname,
        port: Number(parsed.port),
        endpointUrl: agent.url,
        rootPath: '/',
        quotaBytes: agent.quotaBytes,
        credentials: { hmacToken: agent.hmacToken },
        hmacToken: agent.hmacToken,
      },
    });
    const init = await cluster.apiFetch(ownerToken, '/api/v1/storage/initialize', { method: 'POST', body: {} });
    expect([200, 201]).toContain(init.status);

    for (const p of [
      '/Corporativo-Publico',
      '/Cofre-TI-Infra',
      '/Setores/Financeiro',
      '/Setores/RH',
      `/Espaco-Pessoal/${collabEmail}`,
    ]) {
      roots[p] = await findByPath(ownerToken, p);
      expect(roots[p], p).toBeTruthy();
    }
  }, 60_000);

  afterAll(async () => {
    try {
      if (agent) await agent.stop();
    } finally {
      if (cluster) await cluster.stop();
    }
  }, 45_000);

  describe('Cofre-TI: setor de TI reconhecido por palavra inteira', () => {
    it('isItDepartment não confunde Logística, Marketing e Administrativo com TI', () => {
      for (const dept of ['TI', 'Suporte TI', 'TI - Infra', 'Tecnologia', 'Tecnologia da Informação', 'Infraestrutura', 'IT']) {
        expect(isItDepartment(dept), dept).toBe(true);
      }
      for (const dept of ['Logística', 'Marketing', 'Administrativo', 'Estatística', 'Contabilidade', '']) {
        expect(isItDepartment(dept), dept).toBe(false);
      }
    });

    it('membro de Logística só lê o Cofre-TI; membro de Suporte TI escreve', async () => {
      const denied = await upload(memberLogToken, roots['/Cofre-TI-Infra'].id, 'log.txt', 'x');
      expect(denied.status).toBe(403);
      const allowed = await upload(memberTiToken, roots['/Cofre-TI-Infra'].id, 'ti.txt', 'x');
      expect(allowed.status).toBe(201);
    });
  });

  describe('Espaço Pessoal é privado', () => {
    it('operador não lista nem baixa a pasta pessoal de outra pessoa', async () => {
      const personal = roots[`/Espaco-Pessoal/${collabEmail}`];
      const up = await upload(collabToken, personal.id, 'holerite.pdf', '%PDF-1.4 privado', 'application/pdf');
      expect(up.status).toBe(201);
      const fileId = (up.data?.node || up.data).id;

      const list = await cluster.apiFetch(opTiToken, `/api/v1/storage/nodes?parentId=${personal.id}`);
      expect(list.status).toBe(403);
      const search = listOf(await cluster.apiFetch(opTiToken, '/api/v1/storage/nodes?q=holerite'));
      expect(search.some((n) => n.id === fileId)).toBe(false);
      const dl = await cluster.apiFetch(opTiToken, `/api/v1/storage/nodes/${fileId}/download`);
      expect(dl.status).toBe(403);

      // O dono e o administrador continuam com acesso
      const ownList = await cluster.apiFetch(collabToken, `/api/v1/storage/nodes?parentId=${personal.id}`);
      expect(ownList.status).toBe(200);
      const adminDl = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${fileId}/download`);
      expect(adminDl.status).toBe(200);
    });
  });

  describe('Mover exige permissão na origem e no destino', () => {
    it('colaborador não move arquivo para pasta de outro setor', async () => {
      const up = await upload(collabToken, roots['/Setores/Financeiro'].id, 'orcamento.txt', 'FIN');
      expect(up.status).toBe(201);
      const fileId = (up.data?.node || up.data).id;

      const moveOut = await cluster.apiFetch(collabToken, `/api/v1/storage/nodes/${fileId}`, {
        method: 'PATCH',
        body: { parentId: roots['/Setores/RH'].id },
      });
      expect(moveOut.status).toBe(403);
      expect(moveOut.data.message).toMatch(/destino/i);

      const toRoot = await cluster.apiFetch(collabToken, `/api/v1/storage/nodes/${fileId}`, {
        method: 'PATCH',
        body: { parentId: null },
      });
      expect(toRoot.status).toBe(403);
    });

    it('colaborador não tira da pasta um arquivo criado por outra pessoa', async () => {
      const sub = await cluster.apiFetch(ownerToken, '/api/v1/storage/folders', {
        method: 'POST',
        body: { parentId: roots['/Setores/Financeiro'].id, name: 'Arquivo-Morto' },
      });
      const subId = (sub.data?.node || sub.data).id;
      const up = await upload(ownerToken, roots['/Setores/Financeiro'].id, 'balanco-diretoria.txt', 'DIR');
      const fileId = (up.data?.node || up.data).id;

      const moveRes = await cluster.apiFetch(collabToken, `/api/v1/storage/nodes/${fileId}`, {
        method: 'PATCH',
        body: { parentId: subId },
      });
      expect(moveRes.status).toBe(403);

      // Renomear dentro da mesma pasta segue liberado para editores
      const rename = await cluster.apiFetch(collabToken, `/api/v1/storage/nodes/${fileId}`, {
        method: 'PATCH',
        body: { name: 'balanco-diretoria-v2.txt' },
      });
      expect(rename.status).toBe(200);
    });

    it('mover arquivo próprio entre pastas permitidas continua funcionando', async () => {
      const sub = await cluster.apiFetch(collabToken, '/api/v1/storage/folders', {
        method: 'POST',
        body: { parentId: roots['/Setores/Financeiro'].id, name: 'Notas' },
      });
      expect(sub.status).toBe(201);
      const subId = (sub.data?.node || sub.data).id;
      const up = await upload(collabToken, roots['/Setores/Financeiro'].id, 'nota-1.txt', 'N1');
      const fileId = (up.data?.node || up.data).id;
      const moveRes = await cluster.apiFetch(collabToken, `/api/v1/storage/nodes/${fileId}`, {
        method: 'PATCH',
        body: { parentId: subId },
      });
      expect(moveRes.status).toBe(200);
    });
  });

  describe('Links públicos', () => {
    let publicFileId;

    beforeAll(async () => {
      const up = await upload(ownerToken, roots['/Corporativo-Publico'].id, 'manual-publico.txt', 'MANUAL');
      publicFileId = (up.data?.node || up.data).id;
    });

    it('quem só visualiza online não cria link público', async () => {
      const up = await upload(ownerToken, roots['/Corporativo-Publico'].id, 'so-ver-online.txt', 'X');
      const fileId = (up.data?.node || up.data).id;
      await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${fileId}/acl`, {
        method: 'PUT',
        body: { rules: [{ targetType: 'user', targetValue: opLogEmail, accessLevel: 'viewer_online' }] },
      });
      const res = await cluster.apiFetch(opLogToken, '/api/v1/storage/links', {
        method: 'POST',
        body: { nodeId: fileId, expiresInMinutes: 60, allowDownload: true },
      });
      expect(res.status).toBe(403);
    });

    it('recusa link para pasta e validade acima de 30 dias', async () => {
      const folderLink = await cluster.apiFetch(ownerToken, '/api/v1/storage/links', {
        method: 'POST',
        body: { nodeId: roots['/Corporativo-Publico'].id, expiresInMinutes: 60 },
      });
      expect(folderLink.status).toBe(400);
      const tooLong = await cluster.apiFetch(ownerToken, '/api/v1/storage/links', {
        method: 'POST',
        body: { nodeId: publicFileId, expiresInHours: 24 * 31 },
      });
      expect(tooLong.status).toBe(400);
    });

    it('cada operador vê e revoga só os próprios links; gestor vê todos', async () => {
      const created = await cluster.apiFetch(opTiToken, '/api/v1/storage/links', {
        method: 'POST',
        body: { nodeId: publicFileId, expiresInMinutes: 60 },
      });
      expect(created.status).toBe(201);
      const linkId = created.data.id || created.data.link?.id;

      const otherList = await cluster.apiFetch(opLogToken, '/api/v1/storage/links');
      expect((otherList.data.links || []).some((l) => l.id === linkId)).toBe(false);
      const ownerList = await cluster.apiFetch(ownerToken, '/api/v1/storage/links');
      expect((ownerList.data.links || []).some((l) => l.id === linkId)).toBe(true);

      const revokeByOther = await cluster.apiFetch(opLogToken, `/api/v1/storage/links/${linkId}`, { method: 'DELETE' });
      expect(revokeByOther.status).toBe(403);
      const revokeByCreator = await cluster.apiFetch(opTiToken, `/api/v1/storage/links/${linkId}`, { method: 'DELETE' });
      expect(revokeByCreator.status).toBe(200);
    });

    it('HTML compartilhado é servido como texto puro em sandbox', async () => {
      const up = await upload(
        ownerToken,
        roots['/Corporativo-Publico'].id,
        'pagina.html',
        '<script>alert(document.domain)</script>',
        'text/html',
      );
      const fileId = (up.data?.node || up.data).id;
      const link = await cluster.apiFetch(ownerToken, '/api/v1/storage/links', {
        method: 'POST',
        body: { nodeId: fileId, expiresInMinutes: 60 },
      });
      const share = await cluster.apiFetch(null, `/api/v1/storage/share/${link.data.token}`);
      expect(share.status).toBe(200);
      expect(share.headers.get('content-type')).toContain('text/plain');
      expect(share.headers.get('content-security-policy') || '').toContain('sandbox');
    });

    it('senha: página HTML com formulário, sem senha na URL e com limite de tentativas', async () => {
      const link = await cluster.apiFetch(ownerToken, '/api/v1/storage/links', {
        method: 'POST',
        body: { nodeId: publicFileId, expiresInMinutes: 60, password: 'SenhaForte#2026', allowDownload: true },
      });
      const sharePath = `/api/v1/storage/share/${link.data.token}`;

      const page = await cluster.apiFetch(null, sharePath, { headers: { accept: 'text/html' } });
      expect(page.status).toBe(401);
      expect(page.headers.get('content-type')).toContain('text/html');
      expect(page.text).toContain('<form method="post"');
      expect(page.headers.get('content-security-policy') || '').toContain("form-action 'self'");

      const viaQuery = await cluster.apiFetch(null, `${sharePath}?password=SenhaForte%232026`);
      expect(viaQuery.status).toBe(401);

      const form = (pwd) =>
        cluster.apiFetch(null, sharePath, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
          body: new URLSearchParams({ password: pwd, download: '0' }).toString(),
        });

      const ok = await form('SenhaForte#2026');
      expect(ok.status).toBe(200);
      expect(ok.text).toBe('MANUAL');

      const wrong = await form('errada-1');
      expect(wrong.status).toBe(401);
      expect(wrong.text).toContain('Senha incorreta');
      for (let i = 2; i <= 5; i += 1) await form(`errada-${i}`);
      const blocked = await form('SenhaForte#2026');
      expect(blocked.status).toBe(429);
    });
  });

  describe('Executáveis bloqueados', () => {
    it('recusa executável do Windows renomeado e formatos que rodam com um clique', async () => {
      const pe = Buffer.alloc(256, 0);
      pe.write('MZ', 0, 'ascii');
      pe.writeUInt32LE(0x80, 0x3c);
      pe.writeUInt32LE(0x00004550, 0x80);
      const renamed = await upload(ownerToken, roots['/Corporativo-Publico'].id, 'nota-fiscal.pdf', pe, 'application/pdf');
      expect(renamed.status).toBe(415);

      for (const name of ['atalho.lnk', 'pagina.hta', 'config.reg', 'painel.cpl']) {
        const res = await upload(ownerToken, roots['/Corporativo-Publico'].id, name, 'x');
        expect(res.status, name).toBe(415);
      }

      // Texto que começa com "MZ" não é executável
      const notPe = await upload(ownerToken, roots['/Corporativo-Publico'].id, 'mz-notas.txt', `MZ${'a'.repeat(200)}`);
      expect(notPe.status).toBe(201);
    });
  });

  describe('Excel no PC <-> Nexus Sheets', () => {
    let sheetId;

    beforeAll(async () => {
      const created = await cluster.apiFetch(ownerToken, '/api/v1/storage/sheets', {
        method: 'POST',
        body: {
          parentId: roots['/Corporativo-Publico'].id,
          name: 'Orcamento-Sync.xlsx',
          tabs: [{ name: 'Planilha1', cells: { A1: { value: 'ANTES' } } }],
        },
      });
      expect(created.status).toBe(201);
      sheetId = created.data.id;
    });

    it('salvar no Excel atualiza o que o editor web mostra', async () => {
      const session = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${sheetId}/desktop-session`, {
        method: 'POST',
        body: {},
      });
      expect(session.status).toBe(201);
      const token = session.data.sessionToken;

      const before = await cluster.apiFetch(ownerToken, `/api/v1/storage/sheets/${sheetId}`);
      const revBefore = Number(before.data.rev);

      const excelBytes = serializeWorkbookToBinary(
        [{ name: 'Planilha1', cells: { A1: { value: 'DEPOIS-EXCEL' } } }],
        'Orcamento-Sync.xlsx',
      );
      const up = await cluster.apiFetch(null, `/api/v1/storage/desktop-sessions/${token}/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: excelBytes,
      });
      expect(up.status).toBe(200);

      const after = await cluster.apiFetch(ownerToken, `/api/v1/storage/sheets/${sheetId}`);
      const tab = (after.data.tabs || after.data.sheets)[0];
      expect(tab.cells.A1.value).toBe('DEPOIS-EXCEL');
      expect(Number(after.data.rev)).toBeGreaterThan(revBefore);

      // Enquanto o arquivo está aberto no PC, o salvamento automático web é recusado
      const locked = await storageInternal('/internal/storage/sheets/autosave', {
        tenantId: 'tenant-ap3htf6',
        fileId: sheetId,
        rev: Number(after.data.rev),
        user: { email: 'outra.pessoa@shineraybysabel.com.br' },
        tabs: [{ name: 'Planilha1', cells: { A1: { value: 'WEB' } } }],
      });
      expect(locked.status).toBe(423);

      const close = await cluster.apiFetch(null, `/api/v1/storage/desktop-sessions/${token}/close`, {
        method: 'POST',
        body: {},
      });
      expect(close.status).toBe(200);

      // Sala web aberta antes da edição no Excel (revisão antiga) não sobrescreve
      const stale = await storageInternal('/internal/storage/sheets/autosave', {
        tenantId: 'tenant-ap3htf6',
        fileId: sheetId,
        rev: revBefore,
        user: { email: 'outra.pessoa@shineraybysabel.com.br' },
        tabs: [{ name: 'Planilha1', cells: { A1: { value: 'WEB-ANTIGO' } } }],
      });
      expect(stale.status).toBe(409);
      const final = await cluster.apiFetch(ownerToken, `/api/v1/storage/sheets/${sheetId}`);
      expect((final.data.tabs || final.data.sheets)[0].cells.A1.value).toBe('DEPOIS-EXCEL');

      // Sala atualizada salva normalmente
      const fresh = await storageInternal('/internal/storage/sheets/autosave', {
        tenantId: 'tenant-ap3htf6',
        fileId: sheetId,
        rev: Number(final.data.rev),
        user: { email: 'outra.pessoa@shineraybysabel.com.br' },
        tabs: [{ name: 'Planilha1', cells: { A1: { value: 'WEB-NOVO' } } }],
      });
      expect(fresh.status).toBe(200);
    });
  });
});
