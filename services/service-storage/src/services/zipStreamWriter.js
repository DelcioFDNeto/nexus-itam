// services/service-storage/src/services/zipStreamWriter.js
// =============================================================================
// Escritor ZIP em streaming (método STORE + data descriptor + ZIP64)
// =============================================================================
// - Os arquivos são lidos da VPS um de cada vez e repassados ao cliente sem
//   carregar a pasta inteira em memória.
// - O tamanho final é calculado antes do primeiro byte (STORE não comprime),
//   então a resposta HTTP leva Content-Length e o navegador mostra progresso
//   e tempo restante reais.
// - O CRC-32 é calculado durante a leitura e gravado no data descriptor
//   (bit 3), como fazem os escritores de referência (Go archive/zip).
// - ZIP64 entra automaticamente acima de 4 GiB ou de 65.535 entradas.
// =============================================================================

import { Readable } from 'node:stream';
import zlib from 'node:zlib';

const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const VERSION_DEFAULT = 20;
const VERSION_ZIP64 = 45;
const DOS_ATTR_DIRECTORY = 0x10;
const EXTRA_ID_ZIP64 = 0x0001;
const EXTRA_ID_EXT_TIMESTAMP = 0x5455;
const EXT_TIMESTAMP_EXTRA_LEN = 9; // 2 id + 2 size + 1 flags + 4 mtime

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Fallback(buf, previous = 0) {
  let crc = (previous ^ UINT32_MAX) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ UINT32_MAX) >>> 0;
}

export const crc32 = typeof zlib.crc32 === 'function' ? (buf, prev = 0) => zlib.crc32(buf, prev) >>> 0 : crc32Fallback;

// Caracteres que o Windows não aceita em nomes de arquivo (o "Extrair tudo"
// falharia). O nome no cofre continua o mesmo; só a entrada no ZIP é ajustada.
const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*\u0000-\u001f]/g;
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function sanitizeZipSegment(rawSegment) {
  let seg = String(rawSegment ?? '')
    .replace(/[\\/]/g, '_')
    .replace(WINDOWS_FORBIDDEN_CHARS, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!seg || seg === '.' || seg === '..') seg = '_';
  if (WINDOWS_RESERVED_NAMES.test(seg)) seg = `_${seg}`;
  return seg;
}

export function sanitizeZipPath(rawPath) {
  return String(rawPath || '')
    .split('/')
    .filter((s) => s !== '')
    .map(sanitizeZipSegment)
    .join('/');
}

/**
 * Converte uma data para o formato MS-DOS no fuso do usuário.
 * tzOffsetMinutes segue a convenção de Date#getTimezoneOffset (Brasília = 180).
 */
export function toDosDateTime(date, tzOffsetMinutes = 0) {
  const base = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const local = new Date(base.getTime() - Number(tzOffsetMinutes || 0) * 60_000);
  let year = local.getUTCFullYear();
  if (year < 1980) {
    return { time: 0, date: (0 << 9) | (1 << 5) | 1 };
  }
  if (year > 2107) year = 2107;
  const time =
    (local.getUTCHours() << 11) | (local.getUTCMinutes() << 5) | Math.floor(local.getUTCSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((local.getUTCMonth() + 1) << 5) | local.getUTCDate();
  return { time: time & UINT16_MAX, date: dosDate & UINT16_MAX };
}

function unixSeconds(date) {
  const ms = date instanceof Date && !Number.isNaN(date.getTime()) ? date.getTime() : Date.now();
  return Math.max(0, Math.min(UINT32_MAX, Math.floor(ms / 1000)));
}

function buildExtTimestampExtra(date) {
  const buf = Buffer.alloc(EXT_TIMESTAMP_EXTRA_LEN);
  buf.writeUInt16LE(EXTRA_ID_EXT_TIMESTAMP, 0);
  buf.writeUInt16LE(5, 2);
  buf.writeUInt8(1, 4); // bit 0: mtime presente
  buf.writeUInt32LE(unixSeconds(date), 5);
  return buf;
}

function writeUInt64LE(buf, value, offset) {
  buf.writeBigUInt64LE(BigInt(value), offset);
}

/**
 * Prepara o plano do ZIP (offsets, tamanhos e flags ZIP64) antes de enviar
 * qualquer byte, para que o tamanho total seja conhecido.
 *
 * entries: [{ name, isDirectory?, size?, mtime?, open?: () => Promise<AsyncIterable<Buffer>> }]
 */
export function planZipArchive(entries = [], { tzOffsetMinutes = 0, forceZip64 = false } = {}) {
  const usedNames = new Set();
  const planned = [];
  let offset = 0;

  for (const raw of entries) {
    const isDirectory = Boolean(raw.isDirectory);
    let cleanName = sanitizeZipPath(raw.name);
    if (!cleanName) continue;

    // Evita duplicatas após a limpeza (o Windows não diferencia maiúsculas)
    let candidate = cleanName;
    let counter = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      const slash = cleanName.lastIndexOf('/');
      const dir = slash >= 0 ? cleanName.slice(0, slash + 1) : '';
      const base = slash >= 0 ? cleanName.slice(slash + 1) : cleanName;
      const dot = isDirectory ? -1 : base.lastIndexOf('.');
      candidate =
        dot > 0 ? `${dir}${base.slice(0, dot)} (${counter})${base.slice(dot)}` : `${dir}${base} (${counter})`;
      counter += 1;
    }
    usedNames.add(candidate.toLowerCase());

    const entryName = isDirectory ? `${candidate}/` : candidate;
    const nameBuf = Buffer.from(entryName, 'utf8');
    if (nameBuf.length > UINT16_MAX) {
      const err = new Error(`Caminho longo demais para o ZIP: ${entryName.slice(0, 80)}...`);
      err.code = 'ZIP_ENTRY_NAME_TOO_LONG';
      err.statusCode = 400;
      throw err;
    }

    const size = isDirectory ? 0 : Math.max(0, Number(raw.size ?? 0));
    if (!Number.isSafeInteger(size)) {
      const err = new Error(`Tamanho inválido para ${entryName}.`);
      err.code = 'ZIP_INVALID_ENTRY_SIZE';
      err.statusCode = 500;
      throw err;
    }
    const mtime = raw.mtime ? new Date(raw.mtime) : new Date();
    const zip64Sizes = !isDirectory && (forceZip64 || size >= UINT32_MAX);
    const localHeaderLength = 30 + nameBuf.length + EXT_TIMESTAMP_EXTRA_LEN;
    const descriptorLength = isDirectory ? 0 : zip64Sizes ? 24 : 16;
    const zip64Offset = forceZip64 || offset >= UINT32_MAX;

    planned.push({
      name: entryName,
      nameBuf,
      isDirectory,
      size,
      mtime,
      dos: toDosDateTime(mtime, tzOffsetMinutes),
      open: raw.open,
      offset,
      zip64Sizes,
      zip64Offset,
      localHeaderLength,
      descriptorLength,
      crc: 0,
    });
    offset += localHeaderLength + size + descriptorLength;
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const e of planned) {
    const zip64ExtraLen = centralZip64ExtraLength(e);
    centralDirSize += 46 + e.nameBuf.length + EXT_TIMESTAMP_EXTRA_LEN + zip64ExtraLen;
  }

  const needsZip64End =
    forceZip64 ||
    planned.length >= UINT16_MAX ||
    centralDirOffset >= UINT32_MAX ||
    centralDirSize >= UINT32_MAX ||
    planned.some((e) => e.zip64Sizes || e.zip64Offset);
  const endLength = (needsZip64End ? 56 + 20 : 0) + 22;

  return {
    entries: planned,
    centralDirOffset,
    centralDirSize,
    needsZip64End,
    totalBytes: centralDirOffset + centralDirSize + endLength,
  };
}

function centralZip64ExtraLength(e) {
  let fields = 0;
  if (e.zip64Sizes) fields += 2;
  if (e.zip64Offset) fields += 1;
  return fields > 0 ? 4 + fields * 8 : 0;
}

function buildLocalHeader(e) {
  const buf = Buffer.alloc(30);
  buf.writeUInt32LE(SIG_LOCAL, 0);
  buf.writeUInt16LE(e.zip64Sizes || e.zip64Offset ? VERSION_ZIP64 : VERSION_DEFAULT, 4);
  buf.writeUInt16LE(e.isDirectory ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DATA_DESCRIPTOR, 6);
  buf.writeUInt16LE(0, 8); // STORE
  buf.writeUInt16LE(e.dos.time, 10);
  buf.writeUInt16LE(e.dos.date, 12);
  // CRC e tamanhos ficam zerados: vão no data descriptor (bit 3)
  buf.writeUInt32LE(0, 14);
  buf.writeUInt32LE(0, 18);
  buf.writeUInt32LE(0, 22);
  buf.writeUInt16LE(e.nameBuf.length, 26);
  buf.writeUInt16LE(EXT_TIMESTAMP_EXTRA_LEN, 28);
  return Buffer.concat([buf, e.nameBuf, buildExtTimestampExtra(e.mtime)]);
}

function buildDataDescriptor(e) {
  if (e.zip64Sizes) {
    const buf = Buffer.alloc(24);
    buf.writeUInt32LE(SIG_DESCRIPTOR, 0);
    buf.writeUInt32LE(e.crc, 4);
    writeUInt64LE(buf, e.size, 8);
    writeUInt64LE(buf, e.size, 16);
    return buf;
  }
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(SIG_DESCRIPTOR, 0);
  buf.writeUInt32LE(e.crc, 4);
  buf.writeUInt32LE(e.size, 8);
  buf.writeUInt32LE(e.size, 12);
  return buf;
}

function buildCentralRecord(e) {
  const zip64Len = centralZip64ExtraLength(e);
  const usesZip64 = zip64Len > 0;
  const head = Buffer.alloc(46);
  head.writeUInt32LE(SIG_CENTRAL, 0);
  head.writeUInt16LE(VERSION_ZIP64, 4); // version made by (MS-DOS)
  head.writeUInt16LE(usesZip64 ? VERSION_ZIP64 : VERSION_DEFAULT, 6);
  head.writeUInt16LE(e.isDirectory ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DATA_DESCRIPTOR, 8);
  head.writeUInt16LE(0, 10);
  head.writeUInt16LE(e.dos.time, 12);
  head.writeUInt16LE(e.dos.date, 14);
  head.writeUInt32LE(e.crc, 16);
  head.writeUInt32LE(e.zip64Sizes ? UINT32_MAX : e.size, 20);
  head.writeUInt32LE(e.zip64Sizes ? UINT32_MAX : e.size, 24);
  head.writeUInt16LE(e.nameBuf.length, 28);
  head.writeUInt16LE(EXT_TIMESTAMP_EXTRA_LEN + zip64Len, 30);
  head.writeUInt16LE(0, 32); // comment
  head.writeUInt16LE(0, 34); // disk start
  head.writeUInt16LE(0, 36); // internal attrs
  head.writeUInt32LE(e.isDirectory ? DOS_ATTR_DIRECTORY : 0, 38);
  head.writeUInt32LE(e.zip64Offset ? UINT32_MAX : e.offset, 42);

  const parts = [head, e.nameBuf, buildExtTimestampExtra(e.mtime)];
  if (usesZip64) {
    const extra = Buffer.alloc(zip64Len);
    extra.writeUInt16LE(EXTRA_ID_ZIP64, 0);
    extra.writeUInt16LE(zip64Len - 4, 2);
    let pos = 4;
    if (e.zip64Sizes) {
      writeUInt64LE(extra, e.size, pos);
      writeUInt64LE(extra, e.size, pos + 8);
      pos += 16;
    }
    if (e.zip64Offset) {
      writeUInt64LE(extra, e.offset, pos);
    }
    parts.push(extra);
  }
  return Buffer.concat(parts);
}

function buildEnd(plan) {
  const parts = [];
  const count = plan.entries.length;
  if (plan.needsZip64End) {
    const zip64Eocd = Buffer.alloc(56);
    zip64Eocd.writeUInt32LE(SIG_ZIP64_EOCD, 0);
    writeUInt64LE(zip64Eocd, 44, 4);
    zip64Eocd.writeUInt16LE(VERSION_ZIP64, 12);
    zip64Eocd.writeUInt16LE(VERSION_ZIP64, 14);
    zip64Eocd.writeUInt32LE(0, 16);
    zip64Eocd.writeUInt32LE(0, 20);
    writeUInt64LE(zip64Eocd, count, 24);
    writeUInt64LE(zip64Eocd, count, 32);
    writeUInt64LE(zip64Eocd, plan.centralDirSize, 40);
    writeUInt64LE(zip64Eocd, plan.centralDirOffset, 48);
    parts.push(zip64Eocd);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(SIG_ZIP64_LOCATOR, 0);
    locator.writeUInt32LE(0, 4);
    writeUInt64LE(locator, plan.centralDirOffset + plan.centralDirSize, 8);
    locator.writeUInt32LE(1, 16);
    parts.push(locator);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(plan.needsZip64End ? UINT16_MAX : count, 8);
  eocd.writeUInt16LE(plan.needsZip64End ? UINT16_MAX : count, 10);
  eocd.writeUInt32LE(plan.needsZip64End ? UINT32_MAX : plan.centralDirSize, 12);
  eocd.writeUInt32LE(plan.needsZip64End ? UINT32_MAX : plan.centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);
  parts.push(eocd);
  return Buffer.concat(parts);
}

function toAsyncIterable(source) {
  if (!source) return [];
  if (Buffer.isBuffer(source) || source instanceof Uint8Array) return [Buffer.from(source)];
  return source;
}

/**
 * Gera os bytes do ZIP sob demanda. Se o conteúdo lido divergir do tamanho
 * planejado, o stream é abortado (o navegador mostra o download como falho,
 * em vez de salvar um ZIP corrompido).
 */
async function* generateZipBytes(plan, { onProgress } = {}) {
  let written = 0;
  const emit = (buf) => {
    written += buf.length;
    if (onProgress) onProgress(written);
    return buf;
  };

  for (const e of plan.entries) {
    if (e.isDirectory) {
      yield emit(buildLocalHeader(e));
      continue;
    }

    // Abre a origem antes do cabeçalho: se o arquivo sumiu da VPS, falha cedo
    const source = toAsyncIterable(typeof e.open === 'function' ? await e.open() : null);
    yield emit(buildLocalHeader(e));

    let crc = 0;
    let seen = 0;
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) continue;
      seen += buf.length;
      if (seen > e.size) {
        const err = new Error(`O arquivo "${e.name}" mudou de tamanho durante o download.`);
        err.code = 'ZIP_ENTRY_SIZE_MISMATCH';
        throw err;
      }
      crc = crc32(buf, crc);
      yield emit(buf);
    }
    if (seen !== e.size) {
      const err = new Error(`O arquivo "${e.name}" está incompleto na VPS (${seen} de ${e.size} bytes).`);
      err.code = 'ZIP_ENTRY_SIZE_MISMATCH';
      throw err;
    }
    e.crc = crc >>> 0;
    yield emit(buildDataDescriptor(e));
  }

  // Diretório central em blocos para não montar um buffer gigante
  let batch = [];
  let batchBytes = 0;
  for (const e of plan.entries) {
    const rec = buildCentralRecord(e);
    batch.push(rec);
    batchBytes += rec.length;
    if (batchBytes >= 256 * 1024) {
      yield emit(Buffer.concat(batch));
      batch = [];
      batchBytes = 0;
    }
  }
  if (batch.length > 0) yield emit(Buffer.concat(batch));
  yield emit(buildEnd(plan));
}

/**
 * Cria o ZIP como Readable. Retorna também o tamanho exato (Content-Length).
 */
export function createZipStream(entries, options = {}) {
  const plan = planZipArchive(entries, options);
  const stream = Readable.from(generateZipBytes(plan, { onProgress: options.onProgress }), {
    objectMode: false,
    highWaterMark: 1024 * 1024,
  });
  return { stream, totalBytes: plan.totalBytes, entryCount: plan.entries.length };
}

/**
 * Atalho para testes e cargas pequenas: devolve o ZIP inteiro em um Buffer.
 */
export async function buildZipBuffer(entries, options = {}) {
  const { stream } = createZipStream(entries, options);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
