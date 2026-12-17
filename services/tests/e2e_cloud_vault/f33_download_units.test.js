// services/tests/e2e_cloud_vault/f33_download_units.test.js
// =============================================================================
// F-33 (unidades): escritor ZIP em streaming, manifesto de download e limites
// =============================================================================

import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  buildZipBuffer,
  crc32,
  createZipStream,
  sanitizeZipPath,
  toDosDateTime,
} from '../../service-storage/src/services/zipStreamWriter.js';
import {
  buildDownloadManifest,
  createDownloadConcurrencyLimiter,
  createDownloadTicketStore,
  sanitizeArchiveName,
} from '../../service-storage/src/services/downloadService.js';
import { extractArchiveBuffer } from '../../service-storage/src/services/archiveExtractor.js';

const chunked = (buf, size = 7) => async () => {
  const parts = [];
  for (let i = 0; i < buf.length; i += size) parts.push(buf.subarray(i, i + size));
  return Readable.from(parts);
};

describe('zipStreamWriter', () => {
  it('produz ZIP válido com Content-Length exato, inclusive em ZIP64 forçado', async () => {
    const data = Buffer.from('conteúdo de teste '.repeat(500), 'utf8');
    for (const forceZip64 of [false, true]) {
      const entries = [
        { name: 'Pasta', isDirectory: true },
        { name: 'Pasta/arquivo.txt', size: data.length, open: chunked(data) },
        { name: 'Pasta/Sub Vazia', isDirectory: true },
      ];
      const { stream, totalBytes } = createZipStream(entries, { forceZip64 });
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      const zip = Buffer.concat(chunks);
      expect(zip.length).toBe(totalBytes);

      const extracted = await extractArchiveBuffer(zip, 't.zip');
      expect(extracted.files).toHaveLength(1);
      expect(extracted.files[0].relativePath).toBe('Pasta/arquivo.txt');
      expect(extracted.files[0].buffer.equals(data)).toBe(true);
      expect([...extracted.directories]).toEqual(expect.arrayContaining(['Pasta', 'Pasta/Sub Vazia']));
    }
  });

  it('grava o CRC-32 correto no diretório central', async () => {
    const data = Buffer.from('123456789', 'ascii');
    const zip = await buildZipBuffer([{ name: 'n.txt', size: data.length, open: chunked(data, 2) }]);
    expect(crc32(data)).toBe(0xcbf43926);
    const cdOffset = zip.readUInt32LE(zip.length - 22 + 16);
    expect(zip.readUInt32LE(cdOffset)).toBe(0x02014b50);
    expect(zip.readUInt32LE(cdOffset + 16)).toBe(0xcbf43926);
  });

  it('aborta o stream se o arquivo na VPS tiver tamanho diferente do registrado', async () => {
    await expect(
      buildZipBuffer([{ name: 'x.txt', size: 10, open: chunked(Buffer.from('abc')) }]),
    ).rejects.toMatchObject({ code: 'ZIP_ENTRY_SIZE_MISMATCH' });
    await expect(
      buildZipBuffer([{ name: 'y.txt', size: 2, open: chunked(Buffer.from('abc')) }]),
    ).rejects.toMatchObject({ code: 'ZIP_ENTRY_SIZE_MISMATCH' });
  });

  it('ajusta nomes que o Windows não aceita e evita duplicatas', async () => {
    expect(sanitizeZipPath('Relatórios/a:b?c.txt')).toBe('Relatórios/a_b_c.txt');
    expect(sanitizeZipPath('con.txt')).toBe('_con.txt');
    expect(sanitizeZipPath('pasta./arquivo ')).toBe('pasta/arquivo');
    const zip = await buildZipBuffer([
      { name: 'Doc.txt', size: 1, open: chunked(Buffer.from('a')) },
      { name: 'doc.txt', size: 1, open: chunked(Buffer.from('b')) },
    ]);
    const extracted = await extractArchiveBuffer(zip, 'd.zip');
    expect(extracted.files.map((f) => f.relativePath).sort()).toEqual(['Doc.txt', 'doc (2).txt']);
  });

  it('converte a data para o fuso do usuário no formato MS-DOS', () => {
    const { time, date } = toDosDateTime(new Date('2026-12-16T15:30:10Z'), 180);
    expect(time >> 11).toBe(12);
    expect((time >> 5) & 0x3f).toBe(30);
    expect(date >> 9).toBe(2026 - 1980);
    expect((date >> 5) & 0x0f).toBe(12);
    expect(date & 0x1f).toBe(16);
  });
});

describe('buildDownloadManifest', () => {
  const owner = { email: 'owner@x.com', role: 'owner', tenantId: 't1' };
  const mk = (id, name, type, parentId = null, size = 0) => ({
    id,
    name,
    node_type: type,
    parent_id: parentId,
    virtual_path: `/${name}`,
    size_bytes: size,
    is_trashed: false,
  });
  const nodes = [
    mk('f1', 'Projeto', 'folder'),
    mk('a', 'a.txt', 'file', 'f1', 10),
    mk('sub', 'Sub', 'folder', 'f1'),
    mk('b', 'b.txt', 'file', 'sub', 20),
    mk('solo', 'solo.pdf', 'file', null, 5),
  ];
  const ctx = {
    allActive: nodes,
    nodesMap: new Map(nodes.map((n) => [n.id, n])),
    aclsByNodeId: new Map(),
  };

  it('pasta única vira <Pasta>.zip com conteúdo na raiz', async () => {
    const m = await buildDownloadManifest({ tenantId: 't1', user: owner, nodeIds: ['f1'], ctx });
    expect(m.mode).toBe('zip');
    expect(m.archiveName).toBe('Projeto.zip');
    expect(m.entries.map((e) => e.path)).toEqual(['Sub', 'Sub/b.txt', 'a.txt']);
    expect(m.totalBytes).toBe(30);
  });

  it('layout "prefix" mantém o nome da pasta (rota legada)', async () => {
    const m = await buildDownloadManifest({ tenantId: 't1', user: owner, nodeIds: ['f1'], ctx, layout: 'prefix' });
    expect(m.entries.map((e) => e.path)).toEqual(['Projeto', 'Projeto/Sub', 'Projeto/Sub/b.txt', 'Projeto/a.txt']);
  });

  it('arquivo sozinho baixa direto, salvo se forceZip', async () => {
    const direct = await buildDownloadManifest({ tenantId: 't1', user: owner, nodeIds: ['solo'], ctx });
    expect(direct.mode).toBe('file');
    const zipped = await buildDownloadManifest({ tenantId: 't1', user: owner, nodeIds: ['solo'], ctx, forceZip: true });
    expect(zipped.mode).toBe('zip');
    expect(zipped.archiveName).toBe('solo.pdf.zip');
  });

  it('respeita os limites de tamanho e de quantidade de itens', async () => {
    await expect(
      buildDownloadManifest({ tenantId: 't1', user: owner, nodeIds: ['f1'], ctx, maxBytes: 25 }),
    ).rejects.toMatchObject({ statusCode: 413, code: 'ZIP_TOO_LARGE' });
    await expect(
      buildDownloadManifest({ tenantId: 't1', user: owner, nodeIds: ['f1'], ctx, maxEntries: 2 }),
    ).rejects.toMatchObject({ statusCode: 413, code: 'ZIP_TOO_MANY_ITEMS' });
  });

  it('nome do arquivo final é limpo e termina em .zip', () => {
    expect(sanitizeArchiveName('Relatório: 2026/Q4')).toBe('Relatório_ 2026_Q4.zip');
    expect(sanitizeArchiveName('')).toBe('Nexus-Vault.zip');
  });
});

describe('tickets e limite de downloads simultâneos', () => {
  it('ticket é de uso único e expira', async () => {
    const store = createDownloadTicketStore({ ttlMs: 50 });
    const t = store.create({ tenantId: 't', userKey: 'u', userSnapshot: {}, request: {}, summary: {} });
    expect(store.consume(t.token).record.id).toBe(t.id);
    expect(store.consume(t.token).error).toBe('USED');

    const late = store.create({ tenantId: 't', userKey: 'u', userSnapshot: {}, request: {}, summary: {} });
    await new Promise((r) => setTimeout(r, 70));
    expect(store.consume(late.token).error).toBe('EXPIRED');
    expect(store.get(late.id).status).toBe('expired');
    expect(store.consume('ndl_curto').error).toBe('INVALID');
    store.stop();
  });

  it('limita por usuário e por empresa e libera ao terminar', () => {
    const limiter = createDownloadConcurrencyLimiter({ perUser: 2, perTenant: 3 });
    const a = limiter.acquire('t', 'u1');
    const b = limiter.acquire('t', 'u1');
    expect(limiter.acquire('t', 'u1').ok).toBe(false);
    const c = limiter.acquire('t', 'u2');
    expect(limiter.acquire('t', 'u3').ok).toBe(false);
    a.release();
    a.release(); // idempotente
    expect(limiter.acquire('t', 'u3').ok).toBe(true);
    b.release();
    c.release();
  });
});
