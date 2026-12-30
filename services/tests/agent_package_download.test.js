// services/tests/agent_package_download.test.js
// =============================================================================
// Validação E2E — Pacote ZIP Pré-Configurado do Agente (Tenant + Patrimônio Ativo)
// =============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startAllMicroservices } from '../orchestrator.js';
import { resetMemoryStoreWithSeed } from '../shared/db.js';
import { signJwt } from '../shared/security.js';

// Os binários e o manifesto saem juntos do "npm run build:agent"
const manifest = JSON.parse(fs.readFileSync(new URL('../shared/assets/NexusAgent.manifest.json', import.meta.url), 'utf8'));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function extractZipTextEntry(zipBuf, fileName) {
  // Parser simples de entradas PKZIP store (method 0) geradas por buildZipArchive
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (name === fileName) {
      return zipBuf.subarray(dataStart, dataEnd);
    }
    offset = dataEnd;
  }
  return null;
}

describe('Pacote Pré-Configurado do Agente (/api/v1/agent/package)', () => {
  let cluster;
  let ownerToken;
  let colabToken;

  beforeAll(async () => {
    process.env.NEXUS_DB_MODE = 'memory';
    resetMemoryStoreWithSeed();
    cluster = await startAllMicroservices({ host: '127.0.0.1', basePort: 18460, logger: false });
    ownerToken = signJwt({
      sub: '11111111-2222-4333-8444-555555555555',
      email: 'ti@shineraybysabel.com.br',
      name: 'Délcio Farias',
      role: 'owner',
      tenantId: 'tenant-ap3htf6',
      department: 'TI',
    });
    colabToken = signJwt({
      sub: '22222222-3333-4444-8555-666666666666',
      email: 'karen.matos@shineraybysabel.com.br',
      name: 'Karen Matos',
      role: 'collaborator',
      tenantId: 'tenant-ap3htf6',
      department: 'Financeiro',
    });
  }, 45_000);

  afterAll(async () => {
    if (cluster) await cluster.closeAll();
  }, 45_000);

  it('sincroniza config do tenant (owner) e bloqueia colaborador em PUT /api/v1/auth/agent-config', async () => {
    const forbidden = await fetch(`${cluster.gatewayUrl}/api/v1/auth/agent-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${colabToken}` },
      body: JSON.stringify({ agentToken: 'agt_forged_123456' }),
    });
    expect(forbidden.status).toBe(403);

    const okRes = await fetch(`${cluster.gatewayUrl}/api/v1/auth/agent-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        agentToken: 'agt_tenant_real_token_2026',
        projectId: 'itam-nexus',
        apiKey: 'AIzaSyTestPublicWebApiKey123',
        relayBase: 'https://itam-api-164-152-195-199.sslip.io',
      }),
    });
    expect(okRes.status).toBe(200);
    const saved = await okRes.json();
    expect(saved.configured).toBe(true);
    expect(saved.agentVersion).toBe(manifest.version);

    const statusRes = await fetch(`${cluster.gatewayUrl}/api/v1/auth/agent-config/status`, {
      headers: { authorization: `Bearer ${colabToken}` },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson.configured).toBe(true);
    expect(JSON.stringify(statusJson)).not.toContain('agt_tenant_real_token_2026');
  });

  it('gera ZIP pré-configurado com NexusAgent.exe + config.json do tenant e patrimônio da custódia do colaborador, bloqueando patrimônio de terceiro', async () => {
    // Colaboradora baixa pacote para seu ativo em custódia (auto-detectado ou explícito)
    const pkgRes = await fetch(`${cluster.gatewayUrl}/api/v1/agent/package`, {
      headers: { authorization: `Bearer ${colabToken}` },
    });
    expect(pkgRes.status).toBe(200);
    expect(pkgRes.headers.get('content-type')).toContain('application/zip');
    expect(pkgRes.headers.get('x-nexus-agent-configured')).toBe('true');

    const zipBuf = Buffer.from(await pkgRes.arrayBuffer());
    expect(zipBuf.readUInt32LE(0)).toBe(0x04034b50);

    const exeBuf = extractZipTextEntry(zipBuf, 'NexusAgent.exe');
    expect(exeBuf).not.toBeNull();
    expect(sha256(exeBuf)).toBe(manifest.sha256);

    // O agente só roda o NexusVaultSync.exe cujo hash veio gravado nele
    const vaultSyncBuf = extractZipTextEntry(zipBuf, 'NexusVaultSync.exe');
    expect(sha256(vaultSyncBuf)).toBe(manifest.vaultSync.sha256);
    expect(exeBuf.includes(Buffer.from(manifest.vaultSync.sha256, 'utf16le'))).toBe(true);

    const ps1Buf = extractZipTextEntry(zipBuf, 'NexusAgent.ps1');
    expect(ps1Buf).not.toBeNull();
    expect(ps1Buf.toString('utf8')).toContain('Get-Inventory');

    const cfgRaw = extractZipTextEntry(zipBuf, 'config.json');
    expect(cfgRaw).not.toBeNull();
    const cfg = JSON.parse(cfgRaw.toString('utf8'));
    expect(cfg.tenantId).toBe('tenant-ap3htf6');
    expect(cfg.agentToken).toBe('agt_tenant_real_token_2026');
    expect(cfg.projectId).toBe('itam-nexus');
    expect(cfg.apiKey).toBe('AIzaSyTestPublicWebApiKey123');
    expect(cfg.relayBase).toBe('https://itam-api-164-152-195-199.sslip.io');
    expect(cfg.patrimony).toMatch(/^SHL-/);

    // Colaboradora tentando gerar pacote para patrimônio que não está em sua custódia -> 403
    const otherRes = await fetch(`${cluster.gatewayUrl}/api/v1/agent/package?patrimony=SHL-OUTRO-999`, {
      headers: { authorization: `Bearer ${colabToken}` },
    });
    expect(otherRes.status).toBe(403);
  });

  it('libera GET /api/v1/agent/config (JSON e download) para o colaborador com config do tenant e ativo em custódia', async () => {
    const jsonRes = await fetch(`${cluster.gatewayUrl}/api/v1/agent/config`, {
      headers: { authorization: `Bearer ${colabToken}` },
    });
    expect(jsonRes.status).toBe(200);
    const body = await jsonRes.json();
    expect(body.configured).toBe(true);
    expect(body.config.tenantId).toBe('tenant-ap3htf6');
    expect(body.config.agentToken).toBe('agt_tenant_real_token_2026');
    expect(body.config.patrimony).toMatch(/^SHL-/);

    const dlRes = await fetch(`${cluster.gatewayUrl}/api/v1/agent/config?download=1`, {
      headers: { authorization: `Bearer ${colabToken}` },
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-disposition')).toContain('config.json');
    const parsedDl = JSON.parse(await dlRes.text());
    expect(parsedDl.tenantId).toBe('tenant-ap3htf6');
    expect(parsedDl.agentToken).toBe('agt_tenant_real_token_2026');

    const forbidden = await fetch(`${cluster.gatewayUrl}/api/v1/agent/config?patrimony=SHL-OUTRO-999`, {
      headers: { authorization: `Bearer ${colabToken}` },
    });
    expect(forbidden.status).toBe(403);
  });

  it('suporta rememberMe no POST /api/v1/auth/login estendendo o JWT para 30 dias', async () => {
    const resRemember = await fetch(`${cluster.gatewayUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'ti@shineraybysabel.com.br',
        password: 'Shineray@2026!',
        rememberMe: true,
      }),
    });
    expect(resRemember.status).toBe(200);
    const bodyRemember = await resRemember.json();
    expect(bodyRemember.rememberMe).toBe(true);
    expect(bodyRemember.expiresIn).toBe(30 * 24 * 3600);

    const resSession = await fetch(`${cluster.gatewayUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'ti@shineraybysabel.com.br',
        password: 'Shineray@2026!',
        rememberMe: false,
      }),
    });
    expect(resSession.status).toBe(200);
    const bodySession = await resSession.json();
    expect(bodySession.rememberMe).toBe(false);
    expect(bodySession.expiresIn).toBe(8 * 3600);
  });
});
