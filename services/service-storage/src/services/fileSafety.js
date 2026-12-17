// services/service-storage/src/services/fileSafety.js
// =============================================================================
// Tipos de arquivo bloqueados no cofre (upload, extração e sincronização)
// =============================================================================
// Bloqueia formatos que o Windows executa com um clique e executáveis PE
// renomeados (ex.: "nota.exe" salvo como "nota.pdf"). Scripts e imagens que
// equipes de TI guardam com frequência (.js, .jar, .iso, .sh) seguem liberados.
// =============================================================================

export const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.pif',
  '.scr',
  '.msi',
  '.msp',
  '.msix',
  '.msixbundle',
  '.appx',
  '.appxbundle',
  '.application',
  '.gadget',
  '.cpl',
  '.dll',
  '.hta',
  '.lnk',
  '.reg',
  '.scf',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
]);

export const BLOCKED_MIMES = new Set([
  'application/x-msdownload',
  'application/x-executable',
  'application/x-dosexec',
  'application/x-msdos-program',
  'application/x-ms-installer',
  'application/hta',
]);

export function fileExtension(fileName) {
  const name = String(fileName || '').toLowerCase().trim();
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot) : '';
}

export function isBlockedExtension(fileName) {
  return BLOCKED_EXTENSIONS.has(fileExtension(fileName));
}

// Cabeçalho "MZ" + assinatura "PE\0\0" no offset indicado: executável Windows
export function isWindowsExecutableBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) return false;
  if (buffer[0] !== 0x4d || buffer[1] !== 0x5a) return false;
  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset < 64 || peOffset + 4 > buffer.length) return false;
  return buffer.readUInt32LE(peOffset) === 0x00004550;
}
