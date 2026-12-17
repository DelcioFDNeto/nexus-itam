// services/tests/e2e_cloud_vault/f36_storage_node_tls.test.js
// =============================================================================
// F-36: Sprint 3 — Storage Node em HTTPS com pinning da impressão digital
// =============================================================================
// Os certificados em fixtures/tls são autoassinados e servem só para teste.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootE2eCluster } from './helpers/clusterHarness.js';
import { startNexusStorageNodeAgent } from '../../service-storage/src/agent/nexusStorageNodeServer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const readFixture = (name) => fs.readFileSync(path.join(HERE, 'fixtures', 'tls', name));

describe('F-36: Storage Node com TLS e impressão digital fixada', () => {
  let cluster;
  let ownerToken;
  let nodeA;
  let nodeB;
  let rootA;
  let rootB;
  const hmacToken = `nsn_${crypto.randomBytes(20).toString('hex')}`;

  async function putConnection(body) {
    return cluster.apiFetch(ownerToken, '/api/v1/storage/connection', {
      method: 'PUT',
      body: { providerType: 'agent_node', rootPath: '/', quotaBytes: 20 * 1024 * 1024, ...body },
    });
  }

  beforeAll(async () => {
    cluster = await bootE2eCluster();
    ownerToken = (await cluster.loginAs('ti@shineraybysabel.com.br', 'Shineray@2026!')).accessToken;
    rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-tls-a-'));
    rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-tls-b-'));
    nodeA = await startNexusStorageNodeAgent({
      rootDir: rootA,
      hmacToken,
      port: 0,
      host: '127.0.0.1',
      quotaBytes: 20 * 1024 * 1024,
      tlsCert: readFixture('node-a.cert.pem'),
      tlsKey: readFixture('node-a.key.pem'),
    });
    nodeB = await startNexusStorageNodeAgent({
      rootDir: rootB,
      hmacToken,
      port: 0,
      host: '127.0.0.1',
      quotaBytes: 20 * 1024 * 1024,
      tlsCert: readFixture('node-b.cert.pem'),
      tlsKey: readFixture('node-b.key.pem'),
    });
  }, 45_000);

  afterAll(async () => {
    try {
      await nodeA?.stop();
      await nodeB?.stop();
    } finally {
      if (cluster) await cluster.stop();
      for (const dir of [rootA, rootB]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }, 45_000);

  it('o agente sobe em HTTPS e informa a impressão digital', () => {
    expect(nodeA.tls).toBe(true);
    expect(nodeA.url.startsWith('https://')).toBe(true);
    expect(nodeA.tlsFingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(nodeA.tlsFingerprint).not.toBe(nodeB.tlsFingerprint);
  });

  it('registra a impressão digital no primeiro teste e trafega arquivos por TLS', async () => {
    const put = await putConnection({ label: 'TLS A', endpointUrl: nodeA.url, hmacToken, credentials: { hmacToken } });
    expect(put.status).toBe(200);
    expect(put.data.connection.tlsEnabled).toBe(true);
    expect(put.data.connection.tlsFingerprint).toBeFalsy();

    const test = await cluster.apiFetch(ownerToken, '/api/v1/storage/connection/test', { method: 'POST', body: {} });
    expect(test.status).toBe(200);
    expect(test.data.ok).toBe(true);
    expect(test.data.transportDetails.encrypted).toBe(true);

    const conn = await cluster.apiFetch(ownerToken, '/api/v1/storage/connection');
    expect(conn.data.connection.tlsFingerprint).toBe(nodeA.tlsFingerprint);

    expect((await cluster.apiFetch(ownerToken, '/api/v1/storage/initialize', { method: 'POST', body: {} })).status).toBe(200);
    const form = new FormData();
    form.append('fileName', 'cifrado.txt');
    form.append('file', new Blob(['CONTEUDO-VIA-TLS'], { type: 'text/plain' }), 'cifrado.txt');
    const up = await cluster.apiFetch(ownerToken, '/api/v1/storage/upload', { method: 'POST', body: form });
    expect(up.status).toBe(201);
    const fileId = (up.data.node || up.data).id;
    const dl = await cluster.apiFetch(ownerToken, `/api/v1/storage/nodes/${fileId}/download`);
    expect(dl.status).toBe(200);
    expect(dl.text).toBe('CONTEUDO-VIA-TLS');
    expect(fs.readFileSync(path.join(rootA, 'cifrado.txt'), 'utf8')).toBe('CONTEUDO-VIA-TLS');
  });

  it('recusa outro certificado no mesmo endereço (pinning) sem enviar o arquivo', async () => {
    // Simula interceptação: o endereço passa a responder com outro certificado
    const put = await putConnection({ endpointUrl: nodeB.url });
    expect(put.status).toBe(200);
    expect(put.data.connection.tlsFingerprint).toBe(nodeA.tlsFingerprint);

    const test = await cluster.apiFetch(ownerToken, '/api/v1/storage/connection/test', { method: 'POST', body: {} });
    expect(test.data.ok).toBe(false);
    expect(String(test.data.error)).toMatch(/impressão digital TLS/i);

    const form = new FormData();
    form.append('fileName', 'nao-pode-vazar.txt');
    form.append('file', new Blob(['SEGREDO'], { type: 'text/plain' }), 'nao-pode-vazar.txt');
    const up = await cluster.apiFetch(ownerToken, '/api/v1/storage/upload', { method: 'POST', body: form });
    expect(up.status).toBeGreaterThanOrEqual(500);
    expect(fs.existsSync(path.join(rootB, 'nao-pode-vazar.txt'))).toBe(false);
  });

  it('aceita a impressão digital colada do instalador (formato openssl) e valida o formato', async () => {
    const bad = await putConnection({ tlsFingerprint: 'abc123' });
    expect(bad.status).toBe(400);

    const opensslStyle = `sha256 Fingerprint=${nodeB.tlsFingerprint}`;
    const ok = await putConnection({ endpointUrl: nodeB.url, tlsFingerprint: opensslStyle });
    expect(ok.status).toBe(200);
    expect(ok.data.connection.tlsFingerprint).toBe(nodeB.tlsFingerprint);
    const test = await cluster.apiFetch(ownerToken, '/api/v1/storage/connection/test', { method: 'POST', body: {} });
    expect(test.data.ok).toBe(true);
  });
});
