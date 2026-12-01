import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { classifyPreviewKind, parseWordPreview, sanitizeWordHtml } from '../../utils/documentPreview';
import DocumentPreviewModal from './DocumentPreviewModal';

// Constroi um arquivo ZIP (STORE sem compressao) valido em memoria para testar .docx real com mammoth
function buildZipStore(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBytes = encoder.encode(name);
    const dataBytes = typeof content === 'string' ? encoder.encode(content) : content;
    const crc = crc32(dataBytes);

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(offset + centralSize + eocd.length);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out.buffer;
}

function buildMinimalDocxBuffer(paragraphText) {
  return buildZipStore([
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    },
    {
      name: 'word/document.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>${paragraphText}</w:t></w:r></w:p>
  </w:body>
</w:document>`,
    },
  ]);
}

describe('Console Cloud Vault — DocumentPreviewModal (DOCX/XLSX/PDF)', () => {
  it('classifica MIME OOXML .docx como word e nunca como xml/text', () => {
    expect(
      classifyPreviewKind(
        'ADMINISTRATIVO.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    ).toBe('word');
    expect(
      classifyPreviewKind(
        'Planilha.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ),
    ).toBe('excel');
    expect(classifyPreviewKind('Relatorio.pdf', 'application/pdf')).toBe('pdf');
  });

  it('converte um arquivo .docx real em HTML sanitizado sem expor bytes PK do ZIP', async () => {
    const ab = buildMinimalDocxBuffer('Procedimento Administrativo Oficial 2026');
    const parsed = await parseWordPreview(ab, 'ADMINISTRATIVO.docx');

    expect(parsed.kind).toBe('word');
    expect(parsed.legacyDoc).toBe(false);
    expect(parsed.html).toContain('Procedimento Administrativo Oficial 2026');
    expect(parsed.html).not.toContain('[Content_Types].xml');

    const safe = sanitizeWordHtml('<p>Texto</p><script>alert(1)</script><iframe src="https://x.test"></iframe>');
    expect(safe).toContain('<p>Texto</p>');
    expect(safe).not.toMatch(/script|iframe/i);
  });

  it('renderiza o modal com a folha Word formatada e oculta Baixar para viewer_online', async () => {
    const ab = buildMinimalDocxBuffer('Manual Interno Shineray');
    render(
      <DocumentPreviewModal
        previewInfo={{
          node: {
            id: 'node-docx-1',
            name: 'ADMINISTRATIVO.docx',
            sizeBytes: ab.byteLength,
            effectiveAccess: 'viewer_online',
          },
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          kind: 'word',
          loading: false,
          arrayBuffer: ab,
          blob: new Blob([ab], {
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          }),
        }}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      const sheet = screen.getByTestId('word-preview-sheet');
      expect(sheet.textContent).toContain('Manual Interno Shineray');
      expect(sheet.textContent).not.toContain('[Content_Types].xml');
    });

    expect(screen.queryByText('Baixar')).toBeNull();
  });
});
