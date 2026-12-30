// services/tests/audit_and_revocation.test.js
// =============================================================================
// Regressão das correções urgentes de segurança e integridade:
//  1. Trilha de auditoria imutável: excluir termo assinado retorna 409 e excluir
//     rascunho nunca apaga/recalcula elos antigos — acrescenta TERM_DELETED.
//  2. Bloqueio imediato: suspender, excluir ou trocar a senha de um usuário
//     revoga na hora qualquer JWT já emitido (mesmo de 8h ou 30d "lembrar de mim")
//     e derruba conexões WebSocket abertas no NexusDesk.
// =============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startAllMicroservices } from '../orchestrator.js';
import { complianceRepo, resetMemoryStoreWithSeed } from '../shared/db.js';

describe('Integridade da Trilha de Auditoria e Bloqueio Imediato de Sessões', () => {
  let cluster;
  let ownerToken;

  beforeAll(async () => {
    process.env.NEXUS_DB_MODE = 'memory';
    resetMemoryStoreWithSeed();
    cluster = await startAllMicroservices({ host: '127.0.0.1', basePort: 18520, logger: false });

    const loginRes = await fetch(`${cluster.gatewayUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ti@shineraybysabel.com.br', password: 'Shineray@2026!' }),
    });
    expect(loginRes.status).toBe(200);
    ownerToken = (await loginRes.json()).accessToken;
  });

  afterAll(async () => {
    if (cluster) await cluster.closeAll();
  });

  it('impede exclusão de termo já assinado (409) e preserva a cadeia de auditoria ao remover pendente', async () => {
    const createRes = await fetch(`${cluster.gatewayUrl}/api/v1/compliance/terms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        employeeName: 'Colaborador Teste Auditoria',
        employeeEmail: 'colab.auditoria@shineraybysabel.com.br',
        employeeCpf: '123.456.789-00',
        department: 'Operações',
        assetsSnapshot: [{ internalId: 'SHL-TEST-999', model: 'Lenovo ThinkPad' }],
      }),
    });
    expect(createRes.status).toBe(201);
    const pendingTerm = await createRes.json();

    const createSignedRes = await fetch(`${cluster.gatewayUrl}/api/v1/compliance/terms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        employeeName: 'Colaborador Assinado',
        employeeEmail: 'ti@shineraybysabel.com.br',
        employeeCpf: '123.456.789-00',
        department: 'TI',
        assetsSnapshot: [{ internalId: 'SHL-TEST-998', model: 'Dell Latitude' }],
      }),
    });
    expect(createSignedRes.status).toBe(201);
    const toSign = await createSignedRes.json();

    const signRes = await fetch(`${cluster.gatewayUrl}/api/v1/compliance/terms/${toSign.id}/sign`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ acceptLegalClause: true }),
    });
    expect(signRes.status).toBe(200);

    // Excluir termo já assinado DEVE falhar com 409 SIGNED_TERM_IMMUTABLE
    const delSigned = await fetch(`${cluster.gatewayUrl}/api/v1/compliance/terms/${toSign.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(delSigned.status).toBe(409);
    expect((await delSigned.json()).error).toBe('SIGNED_TERM_IMMUTABLE');

    // Excluir termo pendente acrescenta TERM_DELETED sem remover elos antigos da hash-chain
    const beforeChain = await complianceRepo.listAuditChain('tenant-ap3htf6', 200);
    const delPending = await fetch(`${cluster.gatewayUrl}/api/v1/compliance/terms/${pendingTerm.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(delPending.status).toBe(200);

    const afterChain = await complianceRepo.listAuditChain('tenant-ap3htf6', 200);
    expect(afterChain.length).toBe(beforeChain.length + 1);
    expect(afterChain[0].action).toBe('TERM_DELETED');
    expect(afterChain[0].resource_id).toBe(pendingTerm.id);
    expect(afterChain.some((e) => e.action === 'TERM_ISSUED' && e.resource_id === pendingTerm.id)).toBe(true);

    const verifyRes = await fetch(`${cluster.gatewayUrl}/api/v1/compliance/audit/verify-chain`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(verifyRes.status).toBe(200);
    expect((await verifyRes.json()).intact).toBe(true);
  });

  it('bloqueia imediatamente sessão já aberta (30d lembrar de mim) + derruba WebSocket ao suspender, trocar senha ou excluir', async () => {
    const createRes = await fetch(`${cluster.gatewayUrl}/api/v1/auth/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: 'Maria Bloqueio',
        email: 'maria.bloqueio@shineraybysabel.com.br',
        password: 'SenhaInicial@2026',
        role: 'collaborator',
        department: 'Vendas',
      }),
    });
    expect(createRes.status).toBe(201);
    const createdUser = (await createRes.json()).user;

    // Login com rememberMe = true (token de 30 dias)
    const login1 = await fetch(`${cluster.gatewayUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'maria.bloqueio@shineraybysabel.com.br',
        password: 'SenhaInicial@2026',
        rememberMe: true,
      }),
    });
    expect(login1.status).toBe(200);
    const token1 = (await login1.json()).accessToken;

    const okRes = await fetch(`${cluster.gatewayUrl}/api/v1/tickets`, {
      headers: { authorization: `Bearer ${token1}` },
    });
    expect(okRes.status).toBe(200);

    // Conecta um WebSocket autenticado com o token1 (deve ser encerrado ao suspender)
    const wsUrl = cluster.gatewayUrl.replace('http://', 'ws://') + `/ws/nexusdesk?token=${encodeURIComponent(token1)}`;
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const wsClosedPromise = new Promise((resolve) => {
      ws.once('close', (code) => resolve(code));
    });

    // Suspende a conta: HTTP e WS devem ser revogados imediatamente
    const suspendRes = await fetch(`${cluster.gatewayUrl}/api/v1/auth/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ active: false }),
    });
    expect(suspendRes.status).toBe(200);

    const afterSuspend = await fetch(`${cluster.gatewayUrl}/api/v1/tickets`, {
      headers: { authorization: `Bearer ${token1}` },
    });
    expect(afterSuspend.status).toBe(401);
    expect((await afterSuspend.json()).error).toBe('SESSION_REVOKED');

    const closeCode = await Promise.race([
      wsClosedPromise,
      new Promise((r) => setTimeout(() => r(-1), 2500)),
    ]);
    expect(closeCode).not.toBe(-1);

    // Reativa conta: token1 antigo continua inválido pois token_version subiu
    await fetch(`${cluster.gatewayUrl}/api/v1/auth/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ active: true }),
    });
    const stillRevoked = await fetch(`${cluster.gatewayUrl}/api/v1/tickets`, {
      headers: { authorization: `Bearer ${token1}` },
    });
    expect(stillRevoked.status).toBe(401);

    // Novo login + troca de senha revoga token2 imediatamente
    const login2 = await fetch(`${cluster.gatewayUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'maria.bloqueio@shineraybysabel.com.br', password: 'SenhaInicial@2026' }),
    });
    expect(login2.status).toBe(200);
    const token2 = (await login2.json()).accessToken;

    await fetch(`${cluster.gatewayUrl}/api/v1/auth/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ password: 'NovaSenhaForte@2026' }),
    });
    const afterPwdChange = await fetch(`${cluster.gatewayUrl}/api/v1/tickets`, {
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(afterPwdChange.status).toBe(401);
    expect((await afterPwdChange.json()).error).toBe('SESSION_REVOKED');

    // Novo login + exclusão da conta revoga token3 imediatamente
    const login3 = await fetch(`${cluster.gatewayUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'maria.bloqueio@shineraybysabel.com.br', password: 'NovaSenhaForte@2026' }),
    });
    expect(login3.status).toBe(200);
    const token3 = (await login3.json()).accessToken;

    const delUser = await fetch(`${cluster.gatewayUrl}/api/v1/auth/users/${createdUser.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(delUser.status).toBe(200);

    const afterDelete = await fetch(`${cluster.gatewayUrl}/api/v1/tickets`, {
      headers: { authorization: `Bearer ${token3}` },
    });
    expect(afterDelete.status).toBe(401);
    expect((await afterDelete.json()).error).toBe('SESSION_REVOKED');
  });
});
