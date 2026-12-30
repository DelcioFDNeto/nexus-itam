// src/services/rmmService.js
// -----------------------------------------------------------------------------
// Servico de RMM (Remote Monitoring & Management) e Acesso Remoto NexusDesk
// Comunica-se com o executavel nativo NexusAgent.exe por meio do par full-duplex:
//  - agentDevices/{tenantId}_{deviceKey}  (Agente -> Nuvem: telemetria, tela, output)
//  - agentControl/{tenantId}_{deviceKey}  (Nuvem -> Agente: sessao remota, mouse/teclado, comandos)
//
// Regras que o console precisa cumprir (firestore.rules, secao AGENTE ITAM):
//  - Comando novo e sessao nova vao no MESMO batch que o registro em
//    /agentAudit (ID do registro = ID do comando/sessao), assinados por quem
//    esta logado e com a hora do servidor.
//  - A politica da empresa (/agentPolicies) decide se ha acesso remoto, se pode
//    ser sem consentimento do colaborador e se comandos remotos estao liberados.
//  - O agente nao fica consultando o canal: o console o "acorda" gravando
//    consoleWakeAt em agentDevices; a maquina percebe no proximo sinal de vida.
// -----------------------------------------------------------------------------

import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db } from './firebase';
import { getGatewayBaseUrl } from './microservicesClient';
import { AGENT_VERSION, compareAgentVersion, hostnameAssetTag } from '../utils/agentInventory';
import { buildOptimizeDevicePayload } from '../utils/deviceOptimization';

export const ONLINE_THRESHOLD_MS = 65 * 1000;

export const REMOTE_ACCESS_MODES = {
  disabled: 'Desligado',
  consent: 'Com consentimento do colaborador',
  unattended: 'Sem supervisão (servidores e quiosques)',
};

export const REMOTE_COMMANDS = {
  POWERSHELL: 'powershell',
  KILL_PROCESS: 'kill_process',
  MSGBOX: 'msgbox',
  LOCK_SCREEN: 'lock_screen',
  RESTART: 'restart',
  SHUTDOWN: 'shutdown',
  FORCE_INVENTORY: 'force_inventory',
  INSTALL_WINGET: 'install_winget',
  UNINSTALL_SOFTWARE: 'uninstall_software',
  UPDATE_AGENT: 'update_agent',
  WAKE_LAN: 'wake_lan',
  WAKE_DISPLAY: 'wake_display',
  OPTIMIZE_DEVICE: 'optimize_device',
};

export const ALL_REMOTE_COMMANDS = Object.values(REMOTE_COMMANDS);

/**
 * Comandos que executam codigo arbitrario como SYSTEM. So owner/admin enviam
 * (firestore.rules, commandOk) e o agente ainda respeita a lista da politica e
 * a politica local da maquina (GPO).
 */
export const HIGH_RISK_COMMANDS = [
  REMOTE_COMMANDS.POWERSHELL,
  REMOTE_COMMANDS.UPDATE_AGENT,
  REMOTE_COMMANDS.INSTALL_WINGET,
  REMOTE_COMMANDS.UNINSTALL_SOFTWARE,
  REMOTE_COMMANDS.OPTIMIZE_DEVICE,
];

export const isHighRiskCommand = (type) => HIGH_RISK_COMMANDS.includes(type);

export const DOWNLOAD_RESTRICTION_LEVELS = {
  0: 'Liberado (padrão do navegador)',
  1: 'Bloquear downloads perigosos',
  2: 'Bloquear executáveis e downloads indesejados (Recomendado)',
  3: 'Bloquear todos os downloads nos navegadores',
};

export const ACCESS_RESTRICTION_PRESETS = {
  social: {
    label: 'Redes Sociais',
    domains: ['instagram.com', 'facebook.com', 'tiktok.com', 'x.com', 'twitter.com', 'threads.net', 'snapchat.com', 'kwai.com'],
  },
  streaming: {
    label: 'Streaming & Jogos',
    domains: ['netflix.com', 'twitch.tv', 'primevideo.com', 'disneyplus.com', 'roblox.com', 'steampowered.com', 'epicgames.com'],
  },
  messengers: {
    label: 'Mensageiros Web',
    domains: ['web.whatsapp.com', 'web.telegram.org', 'discord.com'],
  },
};

const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PROTECTED_DOMAINS = new Set([
  'itam-nexus.web.app',
  'portal-itam-nexus.web.app',
  'itam-nexus.firebaseapp.com',
  'firestore.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'googleapis.com',
]);
const PROCESS_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const PROTECTED_PROCESSES = new Set([
  'explorer.exe', 'svchost.exe', 'lsass.exe', 'csrss.exe', 'winlogon.exe',
  'services.exe', 'smss.exe', 'system', 'nexusagent.exe', 'cmd.exe', 'powershell.exe',
]);

export const sanitizeBlockedDomains = (input) => {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[\r\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    let d = String(item || '').trim().toLowerCase();
    d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/^\*\.?/, '').replace(/^www\./, '').replace(/\.$/, '');
    if (!d || !DOMAIN_PATTERN.test(d)) continue;
    if (PROTECTED_DOMAINS.has(d) || d.endsWith('.sslip.io') || d.endsWith('.googleapis.com') || d.endsWith('.firebaseapp.com')) continue;
    if (!seen.has(d)) {
      seen.add(d);
      out.push(d);
      if (out.length >= 100) break;
    }
  }
  return out;
};

export const sanitizeBlockedProcesses = (input) => {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[\r\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    let p = String(item || '').trim().toLowerCase();
    if (!p) continue;
    if (!p.endsWith('.exe')) p = `${p}.exe`;
    if (!PROCESS_PATTERN.test(p) || PROTECTED_PROCESSES.has(p)) continue;
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
      if (out.length >= 40) break;
    }
  }
  return out;
};

export const DEFAULT_ACCESS_RESTRICTIONS = {
  enabled: false,
  blockedDomains: [],
  downloadRestriction: 0,
  blockUserDirExecutables: false,
  blockExtensions: false,
  disableDnsOverHttps: true,
  blockedProcesses: [],
};

export const resolveAccessRestrictions = (raw = {}) => {
  const r = raw && typeof raw === 'object' ? raw : {};
  const level = Number(r.downloadRestriction);
  return {
    enabled: Boolean(r.enabled),
    blockedDomains: sanitizeBlockedDomains(r.blockedDomains),
    downloadRestriction: Number.isInteger(level) && level >= 0 && level <= 3 ? level : 0,
    blockUserDirExecutables: Boolean(r.blockUserDirExecutables),
    blockExtensions: Boolean(r.blockExtensions),
    disableDnsOverHttps: typeof r.disableDnsOverHttps === 'boolean' ? r.disableDnsOverHttps : true,
    blockedProcesses: sanitizeBlockedProcesses(r.blockedProcesses),
  };
};

/** Politica de execucao das maquinas quando a empresa ainda nao gravou a sua. */
export const DEFAULT_RUNTIME_POLICY = {
  remoteAccess: 'consent',
  commandsEnabled: true,
  heartbeatSeconds: 180,
  keepAwakeOnAc: false,
  allowedCommands: ALL_REMOTE_COMMANDS,
  accessRestrictions: DEFAULT_ACCESS_RESTRICTIONS,
};

/** Primeira versao do agente com update_agent verificado (SHA-256 + assinatura) e relay com token. */
export const SECURE_UPDATE_MIN_VERSION = '3.6.0';

/** Primeira versao do agente com Wake-on-LAN proxy (wake_lan), wake_display e keepAwakeOnAc. */
export const WOL_MIN_VERSION = '3.7.0';

/** Limite do agente para o texto de um comando (linha de comando do Windows). */
export const MAX_COMMAND_LENGTH = 8000;

export const QUICK_POWERSHELL_ACTIONS = [
  {
    id: 'flush_dns',
    label: 'Limpar Cache DNS',
    description: 'Executa ipconfig /flushdns e exibe configuracao de rede',
    command: 'ipconfig /flushdns; ipconfig /all | Select-String -Pattern "IPv4|Gateway|DNS"',
  },
  {
    id: 'restart_spooler',
    label: 'Reiniciar Fila de Impressão',
    description: 'Limpa trabalhos travados e reinicia o servico Spooler',
    command: 'Restart-Service -Name Spooler -Force; Get-Service -Name Spooler | Format-Table Status, Name, DisplayName -AutoSize',
  },
  {
    id: 'clean_temp',
    label: 'Limpar Arquivos Temporários',
    description: 'Remove arquivos temporarios antigos da pasta TEMP',
    command: 'Get-ChildItem -Path $env:TEMP -Recurse -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue; Write-Output "Limpeza da pasta TEMP concluida com sucesso."',
  },
  {
    id: 'gpupdate',
    label: 'Forçar Políticas (GPUpdate)',
    description: 'Atualiza politicas de grupo do Windows imediatamente',
    command: 'gpupdate /force',
  },
  {
    id: 'system_health',
    label: 'Diagnóstico Rápido de Sistema',
    description: 'Lista uptime, memoria livre, discos e servicos criticos',
    command: 'Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, LastBootUpTime, FreePhysicalMemory; Get-PSDrive -PSProvider FileSystem | Select-Object Name, @{N="Usado(GB)";E={[math]::Round($_.Used/1GB,1)}}, @{N="Livre(GB)";E={[math]::Round($_.Free/1GB,1)}}',
  },
  {
    id: 'network_ping',
    label: 'Testar Conectividade Internet',
    description: 'Testa ping e latencia para 8.8.8.8 e 1.1.1.1',
    command: 'Test-Connection -ComputerName 8.8.8.8, 1.1.1.1 -Count 2 | Select-Object Address, IPV4Address, ResponseTime',
  },
];

const toMs = (value) => {
  if (!value) return 0;
  if (typeof value === 'number') return value;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (typeof value?.seconds === 'number') return value.seconds * 1000;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? 0 : parsed;
};

/** Tolerancia de 2,5 sinais de vida: o intervalo vem da politica da empresa. */
export const onlineThresholdMs = (device) =>
  Math.max(ONLINE_THRESHOLD_MS, (Number(device?.heartbeatSeconds) || 0) * 2500);

/**
 * Verifica se o agente enviou sinal de vida recentemente.
 */
export const isDeviceOnline = (device, nowMs = Date.now()) => {
  if (!device || ['offline', 'uninstalled', 'revoked'].includes(device.status)) return false;
  const seenMs = toMs(device.lastSeenAt || device.updatedAt);
  if (!seenMs) return false;
  return nowMs - seenMs <= onlineThresholdMs(device);
};

/**
 * Formata ou deriva um ID de Acesso estilo NexusDesk (9 digitos: XXX XXX XXX).
 */
export const formatAccessId = (deviceOrKey) => {
  if (!deviceOrKey) return '--- --- ---';
  if (typeof deviceOrKey === 'object' && deviceOrKey.accessId) {
    return String(deviceOrKey.accessId);
  }
  const raw = typeof deviceOrKey === 'string'
    ? deviceOrKey
    : (deviceOrKey.deviceKey || deviceOrKey.serialNumber || deviceOrKey.hostname || '');
  if (!raw) return '--- --- ---';
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const num = ((hash >>> 0) % 900000000) + 100000000;
  const s = String(num).padStart(9, '0');
  return `${s.slice(0, 3)} ${s.slice(3, 6)} ${s.slice(6, 9)}`;
};

export const buildAgentDocId = (tenantId, deviceKey) => `${tenantId}_${deviceKey}`;

const randomSuffix = () => {
  try {
    const bytes = new Uint8Array(9);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('');
  } catch {
    return Math.random().toString(36).slice(2, 10);
  }
};

const newId = (prefix) => `${prefix}-${Date.now()}-${randomSuffix()}`;

/** ID da sessao remota gerado antes de pedir o token de relay ao Gateway. */
export const newRemoteSessionId = () => newId('rem');

const operatorOf = (user) => ({
  uid: user?.uid || '',
  name: user?.name || user?.email || 'Equipe de TI',
});

/**
 * Mascara padroes sensiveis (senhas, tokens, chaves) antes de gravar na trilha
 * de auditoria para evitar vazamento de credenciais em /agentAudit.
 */
export const sanitizeAuditDetail = (raw = '') => {
  const text = String(raw || '');
  return text
    .replace(/((?:password|passwd|senha|secret|token|apikey|api_key|agenttoken)\s*[:=]\s*)([^\s;'"]+)/gi, '$1[REDACTED]')
    .replace(/(-(?:Password|AsPlainText|Token|Secret)\s+)(['"]?[^'"\s]+['"]?)/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
    .slice(0, 500);
};

const normDeviceStr = (v) => String(v || '').trim().toUpperCase();

const isUsableSerialForMatch = (sn) => {
  const s = normDeviceStr(sn);
  if (!s || s.length <= 3) return false;
  return !/^(DEFAULT STRING|TO BE FILLED BY O\.E\.M\.|NONE|UNKNOWN|SYSTEM SERIAL NUMBER|0+|N\/A|NOT SPECIFIED)$/i.test(s);
};

export const compareDevicesByPriority = (a, b, nowMs = Date.now()) => {
  const aRevoked = a?.status === 'revoked' ? 1 : 0;
  const bRevoked = b?.status === 'revoked' ? 1 : 0;
  if (aRevoked !== bRevoked) return aRevoked - bRevoked;

  const aOnline = isDeviceOnline(a, nowMs) ? 1 : 0;
  const bOnline = isDeviceOnline(b, nowMs) ? 1 : 0;
  if (aOnline !== bOnline) return bOnline - aOnline;

  const aSeen = toMs(a?.lastSeenAt || a?.updatedAt);
  const bSeen = toMs(b?.lastSeenAt || b?.updatedAt);
  if (aSeen !== bSeen) return bSeen - aSeen;

  return 0;
};

const compactDeviceId = (v) => normDeviceStr(v).replace(/[^A-Z0-9]/g, '');

const normalizeTagForMatch = (v) => {
  const parts = normDeviceStr(v).split(/[\s_-]+/).filter(Boolean);
  if (!parts.length) return '';
  const last = parts[parts.length - 1];
  if (/^\d+$/.test(last)) parts[parts.length - 1] = String(Number(last));
  return parts.join('-');
};

const scoreDeviceAssetMatch = (d, asset, nowMs = Date.now()) => {
  if (!d || !asset || d.status === 'revoked') return 0;
  const assetKey = normDeviceStr(asset.agent?.deviceKey || asset.agentDeviceKey);
  const assetSn = compactDeviceId(asset.serialNumber);
  const assetDid = normDeviceStr(asset.agent?.deviceId || asset.deviceId);
  const assetInternal = normalizeTagForMatch(asset.internalId);
  const assetHost = normDeviceStr(asset.agent?.hostname || asset.hostname);
  const devHost = normDeviceStr(d.hostname);
  const devHostTag = normalizeTagForMatch(hostnameAssetTag(d.hostname));
  const devInternalTag = normalizeTagForMatch(d.internalId);

  // Protecao contra cruzamento entre patrimonios diferentes: se o ativo e o hostname ao vivo
  // sao etiquetas corporativas distintas (ex.: SHL-ANA-NTB-005 vs SHL-ANA-NTB-004), nunca casar por hostname antigo.
  const assetTagNorm = normalizeTagForMatch(hostnameAssetTag(asset.internalId));
  const conflictingCorpTags = Boolean(assetTagNorm && devHostTag && assetTagNorm !== devHostTag);

  let score = 0;
  if (d.assetId && d.assetId === asset.id && !conflictingCorpTags) score += 1000;
  if (assetInternal && devHostTag && assetInternal === devHostTag) score += 900;
  else if (assetInternal && normalizeTagForMatch(d.hostname) === assetInternal) score += 700;
  if (assetInternal && devInternalTag && assetInternal === devInternalTag && !conflictingCorpTags) score += 350;
  if (assetKey && normDeviceStr(d.deviceKey) === assetKey && !conflictingCorpTags) score += 250;
  if (assetDid && normDeviceStr(d.deviceId) === assetDid && !conflictingCorpTags) score += 200;
  if (isUsableSerialForMatch(asset.serialNumber) && compactDeviceId(d.serialNumber) === assetSn && !conflictingCorpTags) score += 180;
  if (assetHost && devHost && devHost === assetHost && !conflictingCorpTags) score += 100;

  if (score === 0) return 0;

  // Desempate: prefere ativo real cadastrado com local sobre duplicata orfa criada automaticamente.
  if (String(asset.location || '').trim()) score += 40;
  if (!String(asset.notes || '').includes('Cadastrado automaticamente pelo Agente ITAM')) score += 30;
  if (isDeviceOnline(d, nowMs)) score += 20;
  return score;
};

const deviceMatchesAsset = (d, asset) => scoreDeviceAssetMatch(d, asset) > 0;

/**
 * Atribui dispositivos ao vivo a ativos de forma exclusiva (1 para 1),
 * garantindo que o mesmo agente (ex.: 458 346 018) nunca apareca duplicado em dois ativos.
 * @returns {Map<string, object>} Mapa assetId -> liveDevice
 */
export const assignLiveDevicesToAssets = (assets = [], liveDevices = [], nowMs = Date.now()) => {
  const result = new Map();
  const validAssets = Array.isArray(assets) ? assets.filter((a) => a?.id) : [];
  const validDevices = (Array.isArray(liveDevices) ? liveDevices : []).filter(
    (d) => d && d.deviceKey && d.status !== 'revoked'
  );
  if (!validAssets.length || !validDevices.length) return result;

  const pairs = [];
  for (const asset of validAssets) {
    for (const dev of validDevices) {
      const score = scoreDeviceAssetMatch(dev, asset, nowMs);
      if (score > 0) pairs.push({ asset, dev, score });
    }
  }

  pairs.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return compareDevicesByPriority(a.dev, b.dev, nowMs);
  });

  const usedAssets = new Set();
  const usedDevices = new Set();
  for (const { asset, dev } of pairs) {
    if (usedAssets.has(asset.id) || usedDevices.has(dev.deviceKey)) continue;
    usedAssets.add(asset.id);
    usedDevices.add(dev.deviceKey);
    result.set(asset.id, dev);
  }
  return result;
};

/**
 * Detecta ativos duplicados criados pelo agente (ex.: SHL-BEL-CPU-001 criado com hostname SHL-ANA-NTB-005
 * quando ja existe o ativo real SHL-ANA-NTB-005) e ativos com agent.hostname desatualizado/cruzado.
 */
export const detectDuplicateAgentAssets = (assets = [], liveDevices = [], nowMs = Date.now()) => {
  const validAssets = Array.isArray(assets) ? assets.filter((a) => a?.id) : [];
  const assigned = assignLiveDevicesToAssets(validAssets, liveDevices, nowMs);
  const duplicates = [];
  const seenDupIds = new Set();

  for (const dup of validAssets) {
    if (seenDupIds.has(dup.id)) continue;
    // Se este ativo venceu uma atribuicao 1-para-1 de dispositivo ao vivo proprio, NUNCA e duplicata a excluir.
    if (assigned.has(dup.id)) continue;

    const dupInternalNorm = normalizeTagForMatch(dup.internalId);
    const dupHostTag = hostnameAssetTag(dup.agent?.hostname || dup.model || '');
    const dupHostNorm = normalizeTagForMatch(dupHostTag);
    if (!dupHostNorm || dupInternalNorm === dupHostNorm) continue;

    // Procura o ativo real cujo patrimonio corresponde ao hostname corporativo do duplicado.
    const primary = validAssets.find(
      (a) =>
        a.id !== dup.id &&
        normalizeTagForMatch(a.internalId) === dupHostNorm &&
        (!isUsableSerialForMatch(a.serialNumber) ||
          !isUsableSerialForMatch(dup.serialNumber) ||
          compactDeviceId(a.serialNumber) === compactDeviceId(dup.serialNumber))
    );
    if (!primary) continue;

    // Garantia adicional: so sugere exclusao automatica de duplicata obvia (orfa sem local,
    // criada automaticamente pelo agente, modelo igual ao hostname, ou mesmo deviceKey/serial do liveDevice do ativo real).
    const primaryLive = assigned.get(primary.id) || findLiveDeviceForAsset(primary, liveDevices, nowMs);
    const sharesLiveIdentity = Boolean(
      primaryLive &&
        ((dup.agent?.deviceKey && normDeviceStr(dup.agent.deviceKey) === normDeviceStr(primaryLive.deviceKey)) ||
          (isUsableSerialForMatch(dup.serialNumber) &&
            isUsableSerialForMatch(primaryLive.serialNumber) &&
            compactDeviceId(dup.serialNumber) === compactDeviceId(primaryLive.serialNumber)))
    );
    const looksAutoOrphan =
      !String(dup.location || '').trim() ||
      String(dup.notes || '').includes('Cadastrado automaticamente pelo Agente ITAM') ||
      normalizeTagForMatch(dup.model) === dupHostNorm;
    if (!sharesLiveIdentity && !looksAutoOrphan) continue;

    seenDupIds.add(dup.id);
    duplicates.push({
      primaryAsset: primary,
      duplicateAsset: dup,
      liveDevice: primaryLive || findLiveDeviceForAsset(dup, liveDevices, nowMs) || null,
      reason: `Duplicata ${dup.internalId || dup.id} aponta para ${primary.internalId} (hostname ${dupHostTag})`,
    });
  }

  return duplicates;
};

/**
 * Mescla ativos duplicados para o ativo patrimonial real: transfere hardware, serial,
 * agent e /assetInventory para o ativo principal, amarra agentDevices.assetId e exclui a duplicata.
 */
export const reconcileDuplicateAgentAssets = async ({ tenantId, duplicates = [], user }) => {
  if (!tenantId || !Array.isArray(duplicates) || !duplicates.length) {
    return { merged: 0, deleted: 0 };
  }
  const actor = user?.email || user?.name || 'Sistema';
  let merged = 0;
  let deleted = 0;

  for (const item of duplicates) {
    const primary = item?.primaryAsset;
    const dup = item?.duplicateAsset;
    const live = item?.liveDevice;
    if (!primary?.id || !dup?.id || primary.id === dup.id) continue;

    const dupInvSnap = await getDoc(doc(db, 'assetInventory', dup.id)).catch(() => null);
    const primaryInvSnap = await getDoc(doc(db, 'assetInventory', primary.id)).catch(() => null);
    const dupInv = dupInvSnap?.exists?.() ? dupInvSnap.data() : null;

    const mergedAgent = {
      ...(primary.agent || {}),
      ...(dup.agent || {}),
      ...(live?.deviceKey ? { deviceKey: live.deviceKey } : {}),
      ...(live?.deviceId ? { deviceId: live.deviceId } : {}),
      ...(live?.hostname ? { hostname: live.hostname } : {}),
      ...(live?.ipAddress ? { ip: live.ipAddress } : {}),
      ...(live?.macAddress ? { mac: live.macAddress } : {}),
      ...(live?.loggedUser ? { loggedUser: live.loggedUser } : {}),
      ...(live?.osCaption ? { os: live.osCaption } : {}),
      ...(live?.agentVersion ? { version: live.agentVersion } : {}),
    };

    const patch = {
      agent: mergedAgent,
      specs: { ...(primary.specs || {}), ...(dup.specs || {}) },
      updatedAt: serverTimestamp(),
    };
    if (!isUsableSerialForMatch(primary.serialNumber) && isUsableSerialForMatch(dup.serialNumber)) {
      patch.serialNumber = dup.serialNumber;
    }
    if (
      dup.brand &&
      dup.brand.toLowerCase() !== 'geral' &&
      (!primary.brand || primary.brand.toLowerCase() === 'geral')
    ) {
      patch.brand = dup.brand;
    }
    const primaryModelUpper = normDeviceStr(primary.model);
    const dupModelUpper = normDeviceStr(dup.model);
    const dupModelIsReal =
      dupModelUpper &&
      dupModelUpper !== normDeviceStr(dup.agent?.hostname) &&
      dupModelUpper !== normDeviceStr(primary.internalId) &&
      !dupModelUpper.includes('EQUIPAMENTO COLETADO');
    if (dupModelIsReal && (!primaryModelUpper || primaryModelUpper === normDeviceStr(primary.internalId) || primaryModelUpper === 'NOTEBOOK' || primaryModelUpper === 'COMPUTADOR')) {
      patch.model = dup.model;
    }
    if (primary.type === 'Computador' && (dup.type === 'Notebook' || /-NTB-/i.test(primary.internalId || ''))) {
      patch.type = 'Notebook';
    }

    const batch = writeBatch(db);
    batch.update(doc(db, 'assets', primary.id), patch);

    if (dupInv?.inventory && !primaryInvSnap?.exists?.()) {
      batch.set(doc(db, 'assetInventory', primary.id), {
        tenantId,
        assetId: primary.id,
        inventory: dupInv.inventory,
        updatedAt: serverTimestamp(),
      });
    } else if (dupInv?.inventory) {
      batch.set(
        doc(db, 'assetInventory', primary.id),
        {
          tenantId,
          assetId: primary.id,
          inventory: dupInv.inventory,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
    }

    batch.delete(doc(db, 'assets', dup.id));
    if (dupInvSnap?.exists?.()) {
      batch.delete(doc(db, 'assetInventory', dup.id));
    }

    batch.set(doc(collection(db, 'history')), {
      assetId: primary.id,
      tenantId,
      type: 'agent-sync',
      action: 'Vínculo de Agente Unificado',
      date: serverTimestamp(),
      user: actor,
      details: `Duplicata ${dup.internalId || dup.id} unificada em ${primary.internalId || primary.id} (hardware e inventário preservados).`,
    });

    await batch.commit();
    merged += 1;
    deleted += 1;

    const devKey = live?.deviceKey || mergedAgent.deviceKey;
    if (devKey) {
      try {
        await updateDoc(doc(db, 'agentDevices', buildAgentDocId(tenantId, devKey)), {
          tenantId,
          deviceKey: devKey,
          assetId: primary.id,
          internalId: primary.internalId || live?.hostname || '',
        });
      } catch { /* opcional */ }
    }
  }

  return { merged, deleted };
};

/**
 * Retorna todas as matrículas RMM ativas que correspondem ao ativo, ordenadas
 * da mais prioritária (Online Ao Vivo -> vista mais recentemente) para a mais antiga.
 */
export const findAllLiveDevicesForAsset = (asset, liveDevices = [], nowMs = Date.now()) => {
  if (!asset || !Array.isArray(liveDevices) || !liveDevices.length) return [];
  return liveDevices
    .filter((d) => deviceMatchesAsset(d, asset))
    .sort((a, b) => {
      const prio = compareDevicesByPriority(a, b, nowMs);
      if (prio !== 0) return prio;
      return scoreDeviceAssetMatch(b, asset, nowMs) - scoreDeviceAssetMatch(a, asset, nowMs);
    });
};

/**
 * Localiza o dispositivo RMM ao vivo correspondente a um ativo patrimonial,
 * priorizando sempre a matrícula Online / mais recente (ex.: pós-formatação).
 */
export const findLiveDeviceForAsset = (asset, liveDevices = [], nowMs = Date.now()) =>
  findAllLiveDevicesForAsset(asset, liveDevices, nowMs)[0] || null;

/**
 * Detecta matrículas RMM duplicadas/antigas da mesma máquina física (ex.: notebook
 * formatado que gerou novo deviceKey mantendo hostname/patrimônio/serial).
 */
export const detectDuplicateLiveDevices = (assets = [], liveDevices = [], nowMs = Date.now()) => {
  const validDevices = (Array.isArray(liveDevices) ? liveDevices : []).filter(
    (d) => d && d.deviceKey && d.status !== 'revoked'
  );
  if (validDevices.length < 2) return [];

  const claimedKeys = new Set();
  const groups = [];

  for (const asset of Array.isArray(assets) ? assets : []) {
    const matches = findAllLiveDevicesForAsset(asset, validDevices, nowMs).filter(
      (d) => !claimedKeys.has(d.deviceKey)
    );
    if (matches.length > 0) {
      matches.forEach((d) => claimedKeys.add(d.deviceKey));
      if (matches.length > 1) {
        groups.push({
          targetAsset: asset,
          primaryDevice: matches[0],
          supersededDevices: matches.slice(1),
        });
      }
    }
  }

  // Agrupa também dispositivos avulsos (ainda não incorporados em assets) pelo mesmo serial ou hostname
  const remaining = validDevices
    .filter((d) => !claimedKeys.has(d.deviceKey))
    .sort((a, b) => compareDevicesByPriority(a, b, nowMs));

  const standaloneBuckets = new Map();
  for (const dev of remaining) {
    const sn = isUsableSerialForMatch(dev.serialNumber) ? `SN:${normDeviceStr(dev.serialNumber)}` : '';
    const tag = normDeviceStr(dev.internalId) ? `TAG:${normDeviceStr(dev.internalId)}` : '';
    const host = normDeviceStr(dev.hostname) ? `HOST:${normDeviceStr(dev.hostname)}` : '';
    const bucketKey = sn || tag || host;
    if (!bucketKey) continue;
    if (!standaloneBuckets.has(bucketKey)) standaloneBuckets.set(bucketKey, []);
    standaloneBuckets.get(bucketKey).push(dev);
  }

  for (const list of standaloneBuckets.values()) {
    if (list.length > 1) {
      groups.push({
        targetAsset: null,
        primaryDevice: list[0],
        supersededDevices: list.slice(1),
      });
    }
  }

  return groups;
};

const HIDDEN_PAUSE_DELAY_MS = 45 * 1000;

/**
 * Escuta em tempo real todos os dispositivos com agente instalado no tenant (ignorando revogados).
 * Economia de leituras Firestore: pausa automaticamente o listener quando a aba fica oculta
 * por mais de 45 s e retoma instantaneamente ao voltar para o primeiro plano.
 */
export const subscribeAgentDevices = (tenantId, onUpdate, onError) => {
  if (!tenantId) return () => {};
  const q = query(collection(db, 'agentDevices'), where('tenantId', '==', tenantId));
  let active = true;
  let unsubSnapshot = null;
  let pauseTimer = null;

  const attach = () => {
    if (!active || unsubSnapshot) return;
    unsubSnapshot = onSnapshot(
      q,
      (snapshot) => {
        const devices = snapshot.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .filter((d) => d.status !== 'revoked');
        onUpdate(devices);
      },
      (err) => {
        if (onError) onError(err);
      }
    );
  };

  const detach = () => {
    if (typeof unsubSnapshot === 'function') {
      unsubSnapshot();
      unsubSnapshot = null;
    }
  };

  attach();

  const hasVisibility =
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function' &&
    typeof document.removeEventListener === 'function';

  const onVisibilityChange = () => {
    if (!active) return;
    if (document.visibilityState === 'hidden') {
      if (!pauseTimer) {
        pauseTimer = setTimeout(() => {
          pauseTimer = null;
          if (active && document.visibilityState === 'hidden') detach();
        }, HIDDEN_PAUSE_DELAY_MS);
      }
    } else {
      if (pauseTimer) {
        clearTimeout(pauseTimer);
        pauseTimer = null;
      }
      attach();
    }
  };

  if (hasVisibility) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    active = false;
    if (pauseTimer) {
      clearTimeout(pauseTimer);
      pauseTimer = null;
    }
    if (hasVisibility) {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    detach();
  };
};

/**
 * Agentes 3.0 gravavam o token da empresa em agentDevices (legivel pela
 * gestao). O 3.1+ grava em outro documento, entao os antigos ficariam com o
 * token para sempre: a gestao apaga o campo ao abrir a frota.
 */
export const stripLegacyDeviceTokens = (devices = []) =>
  Promise.all(
    devices
      .filter((d) => d?.id && 'agentToken' in d)
      .map((d) => updateDoc(doc(db, 'agentDevices', d.id), { agentToken: deleteField() }).catch(() => {})),
  );

/**
 * Escuta em tempo real um unico dispositivo (ideal para sessao de tela remota de baixa latencia).
 */
export const subscribeAgentDevice = (tenantId, deviceKey, onUpdate, onError) => {
  if (!tenantId || !deviceKey) return () => {};
  const docId = buildAgentDocId(tenantId, deviceKey);
  return onSnapshot(
    doc(db, 'agentDevices', docId),
    (snap) => {
      if (!snap.exists()) {
        onUpdate(null);
        return;
      }
      onUpdate({ id: snap.id, ...snap.data() });
    },
    (err) => {
      if (onError) onError(err);
    }
  );
};

// -----------------------------------------------------------------------------
// Politica de execucao (lida pelas maquinas)
// -----------------------------------------------------------------------------

export const resolveRuntimePolicy = (data = {}) => ({
  remoteAccess: ['disabled', 'consent', 'unattended'].includes(data?.remoteAccess) ? data.remoteAccess : DEFAULT_RUNTIME_POLICY.remoteAccess,
  commandsEnabled: typeof data?.commandsEnabled === 'boolean' ? data.commandsEnabled : DEFAULT_RUNTIME_POLICY.commandsEnabled,
  heartbeatSeconds: Math.min(1800, Math.max(30, Number(data?.heartbeatSeconds) || DEFAULT_RUNTIME_POLICY.heartbeatSeconds)),
  keepAwakeOnAc: typeof data?.keepAwakeOnAc === 'boolean' ? data.keepAwakeOnAc : DEFAULT_RUNTIME_POLICY.keepAwakeOnAc,
  accessRestrictions: resolveAccessRestrictions(data?.accessRestrictions),
  // Sem lista gravada (empresas anteriores a 3.6): todos os tipos, como antes.
  allowedCommands: Array.isArray(data?.allowedCommands)
    ? ALL_REMOTE_COMMANDS.filter((type) => data.allowedCommands.includes(type))
    : [...DEFAULT_RUNTIME_POLICY.allowedCommands],
});

/** O tipo de comando e permitido pela politica da empresa? */
export const isCommandAllowed = (policy, type) =>
  Boolean(policy?.commandsEnabled) && resolveRuntimePolicy(policy).allowedCommands.includes(type);

export const subscribeRuntimePolicy = (tenantId, onUpdate) => {
  if (!tenantId) return () => {};
  return onSnapshot(
    doc(db, 'agentPolicies', tenantId),
    (snap) => onUpdate(resolveRuntimePolicy(snap.exists() ? snap.data() : {})),
    () => onUpdate(resolveRuntimePolicy({})),
  );
};

export const saveRuntimePolicy = (tenantId, policy, user) => {
  const resolved = resolveRuntimePolicy(policy);
  return setDoc(doc(db, 'agentPolicies', tenantId), {
    ...resolved,
    allowedCommands: [...resolved.allowedCommands],
    heartbeatSeconds: Math.round(resolved.heartbeatSeconds),
    updatedAt: serverTimestamp(),
    updatedBy: operatorOf(user).name,
    updatedByUid: operatorOf(user).uid,
  });
};

// -----------------------------------------------------------------------------
// Trilha de acessos (/agentAudit)
// -----------------------------------------------------------------------------

const auditData = ({ tenantId, deviceKey, hostname, action, detail = '', mode = '', user }) => {
  const op = operatorOf(user);
  return {
    tenantId,
    deviceKey,
    hostname: String(hostname || '').slice(0, 255),
    action,
    detail: sanitizeAuditDetail(detail),
    mode,
    byUid: op.uid,
    byName: op.name,
    at: serverTimestamp(),
  };
};

export const AUDIT_ACTION_LABELS = {
  remote_request: 'Pediu acesso remoto (NexusDesk)',
  remote_end: 'Encerrou acesso remoto (NexusDesk)',
  command: 'Enviou comando',
  update_agent: 'Atualizou o agente remotamente',
  revoke: 'Revogou o agente',
  vault_auth: 'Alterou autorização do Nexus Vault',
};

/** Ultimos registros de acesso/comando (owner e admin). */
export const listAgentAudit = async (tenantId, max = 50) => {
  if (!tenantId) return [];
  const snap = await getDocs(query(collection(db, 'agentAudit'), where('tenantId', '==', tenantId), orderBy('at', 'desc'), limit(max)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
};

// -----------------------------------------------------------------------------
// Canal de controle
// -----------------------------------------------------------------------------

/**
 * Pede atencao a maquina: ela le o campo no proximo sinal de vida e passa a
 * consultar o canal a cada 2 s por 3 minutos.
 */
export const wakeAgentDevice = async ({ tenantId, deviceKey }) => {
  if (!tenantId || !deviceKey) return;
  await updateDoc(doc(db, 'agentDevices', buildAgentDocId(tenantId, deviceKey)), { consoleWakeAt: serverTimestamp() });
};

/**
 * Retorna true somente se o notebook foi explicitamente autorizado no console
 * pelo administrador para acessar o Nexus Vault (padrao: negado).
 */
export const isDeviceVaultAuthorized = (device) => Boolean(device?.vaultAccess?.enabled === true);

/**
 * Autoriza ou revoga o acesso ao Nexus Vault (pasta no Explorer e Edicao no PC)
 * para um notebook especifico, gravando trilha auditavel no mesmo batch e
 * acordando a maquina para aplicar imediatamente.
 */
export const setDeviceVaultAccess = async ({
  tenantId,
  deviceKey,
  hostname = '',
  enabled,
  user,
}) => {
  if (!tenantId || !deviceKey) {
    throw new Error('Parâmetros insuficientes para alterar autorização do Nexus Vault.');
  }
  const allow = Boolean(enabled);
  const op = operatorOf(user);
  const auditId = newId('vault');
  const batch = writeBatch(db);
  batch.update(doc(db, 'agentDevices', buildAgentDocId(tenantId, deviceKey)), {
    vaultAccess: {
      enabled: allow,
      updatedAt: serverTimestamp(),
      updatedBy: op.name,
      updatedByUid: op.uid,
    },
    consoleWakeAt: serverTimestamp(),
  });
  batch.set(
    doc(db, 'agentAudit', auditId),
    auditData({
      tenantId,
      deviceKey,
      hostname,
      action: 'vault_auth',
      detail: allow
        ? `Nexus Vault AUTORIZADO para ${hostname || deviceKey}`
        : `Nexus Vault REVOGADO para ${hostname || deviceKey}`,
      user,
    }),
  );
  await batch.commit();
  return { enabled: allow, auditId };
};

const MAC_REGEX = /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/;
const IPV4_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Normaliza um endereco MAC para AA:BB:CC:DD:EE:FF, descartando invalidos e zeros/broadcast. */
export const normalizeMacAddress = (raw) => {
  const clean = String(raw || '').trim();
  if (!MAC_REGEX.test(clean)) return '';
  const upper = clean.replace(/-/g, ':').toUpperCase();
  if (upper === '00:00:00:00:00:00' || upper === 'FF:FF:FF:FF:FF:FF') return '';
  return upper;
};

const parsePrivateIpv4 = (raw) => {
  const m = String(raw || '').trim().match(IPV4_REGEX);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => n < 0 || n > 255)) return null;
  const isPrivate =
    parts[0] === 10 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 169 && parts[1] === 254);
  return isPrivate ? parts : null;
};

/** Retorna o prefixo /24 (ex.: "192.168.15") de um IPv4 privado para casar maquinas na mesma LAN. */
export const computeSubnetPrefix24 = (ip) => {
  const parts = parsePrivateIpv4(ip);
  return parts ? `${parts[0]}.${parts[1]}.${parts[2]}` : '';
};

/** Extrai todos os enderecos MAC fisicos conhecidos de um dispositivo/ativo para Wake-on-LAN. */
export const extractDeviceMacs = (device = null, asset = null) => {
  const candidates = [];
  if (Array.isArray(device?.capabilities?.wolMacs)) candidates.push(...device.capabilities.wolMacs);
  if (device?.macAddress) candidates.push(device.macAddress);
  if (asset?.agent?.mac) candidates.push(asset.agent.mac);
  if (asset?.macAddress) candidates.push(asset.macAddress);
  if (Array.isArray(asset?.network)) {
    for (const nic of asset.network) {
      if (nic?.mac) candidates.push(nic.mac);
    }
  }
  const seen = new Set();
  const result = [];
  for (const raw of candidates) {
    const mac = normalizeMacAddress(raw);
    if (mac && !seen.has(mac)) {
      seen.add(mac);
      result.push(mac);
      if (result.length >= 8) break;
    }
  }
  return result;
};

/** Extrai enderecos de broadcast IPv4 privados da sub-rede do dispositivo alvo. */
export const extractDeviceBroadcasts = (device = null, asset = null) => {
  const seen = new Set();
  const result = [];
  const pushValid = (ipStr) => {
    const clean = String(ipStr || '').trim();
    if (!clean) return;
    if (clean === '255.255.255.255' || parsePrivateIpv4(clean)) {
      if (!seen.has(clean) && result.length < 8) {
        seen.add(clean);
        result.push(clean);
      }
    }
  };
  if (Array.isArray(device?.capabilities?.wolBroadcasts)) {
    device.capabilities.wolBroadcasts.forEach(pushValid);
  }
  const ipCandidates = [device?.ipAddress, asset?.agent?.ip];
  for (const ip of ipCandidates) {
    const parts = parsePrivateIpv4(ip);
    if (parts) pushValid(`${parts[0]}.${parts[1]}.${parts[2]}.255`);
  }
  return result;
};

/** Verifica se o agente instalado na maquina suporta Wake-on-LAN / wake_display (v3.7.0+). */
export const deviceSupportsWolRelay = (device) => {
  if (!device) return false;
  if (device.capabilities?.wakeOnLan === true) return true;
  if (device.agentVersion && compareAgentVersion(device.agentVersion, WOL_MIN_VERSION) >= 0) return true;
  return false;
};

const normLocation = (loc) =>
  String(loc || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();

/**
 * Seleciona os melhores agentes online da mesma empresa para retransmitir o pacote
 * Wake-on-LAN (Magic Packet UDP) na rede local do equipamento em standby.
 * Prioridade: mesma sub-rede /24 -> mesmo local fisico -> qualquer agente online v3.7+.
 */
export const selectWakeRelayPeers = ({
  targetDevice = null,
  targetAsset = null,
  liveDevices = [],
  assets = [],
  nowMs = Date.now(),
  maxPeers = 2,
} = {}) => {
  const targetKey = normDeviceStr(targetDevice?.deviceKey || targetAsset?.agent?.deviceKey);
  const targetPrefix = computeSubnetPrefix24(targetDevice?.ipAddress || targetAsset?.agent?.ip);
  const targetLoc = normLocation(targetAsset?.location || targetDevice?.location);

  const locationByKey = new Map();
  for (const a of Array.isArray(assets) ? assets : []) {
    const loc = normLocation(a?.location);
    if (!loc) continue;
    const dk = normDeviceStr(a?.agent?.deviceKey || a?.agentDeviceKey);
    const host = normDeviceStr(a?.agent?.hostname || a?.internalId);
    if (dk) locationByKey.set(`k:${dk}`, loc);
    if (host) locationByKey.set(`h:${host}`, loc);
  }

  const otherOnline = (Array.isArray(liveDevices) ? liveDevices : []).filter((d) => {
    if (!d?.deviceKey) return false;
    if (targetKey && normDeviceStr(d.deviceKey) === targetKey) return false;
    return isDeviceOnline(d, nowMs);
  });

  const ranked = otherOnline
    .filter((d) => deviceSupportsWolRelay(d))
    .map((peer) => {
      const peerPrefix = computeSubnetPrefix24(peer.ipAddress);
      const sameSubnet = Boolean(targetPrefix && peerPrefix && peerPrefix === targetPrefix);
      const peerLoc =
        normLocation(peer.location) ||
        locationByKey.get(`k:${normDeviceStr(peer.deviceKey)}`) ||
        locationByKey.get(`h:${normDeviceStr(peer.hostname || peer.internalId)}`) ||
        '';
      const sameLocation = Boolean(targetLoc && peerLoc && peerLoc === targetLoc);
      const score = (sameSubnet ? 100 : 0) + (sameLocation ? 40 : 0) + 10;
      const reason = sameSubnet ? 'same_subnet' : sameLocation ? 'same_location' : 'same_tenant';
      return { peer, score, sameSubnet, sameLocation, reason, seenMs: toMs(peer.lastSeenAt || peer.updatedAt) };
    })
    .sort((a, b) => (b.score - a.score) || (b.seenMs - a.seenMs));

  const sameSubnetPeers = ranked.filter((r) => r.sameSubnet);
  const chosenPool = sameSubnetPeers.length > 0 ? sameSubnetPeers : ranked;
  const chosen = chosenPool.slice(0, Math.max(1, maxPeers));

  return {
    peers: chosen,
    sameSubnetCount: sameSubnetPeers.length,
    totalOnlinePeers: otherOnline.length,
    totalOnlineWolPeers: ranked.length,
  };
};

/**
 * Acorda um computador ou notebook em standby/repouso para facilitar o acesso remoto:
 *  - Se a maquina esta online (ou em Modern Standby acessivel): envia wake_display
 *    (acorda monitor, sai de ociosidade e mantem acordada por `holdMinutes`).
 *  - Se a maquina esta offline/em repouso profundo (S3/S4/S5): seleciona 1-2 agentes
 *    online na mesma rede/empresa e despacha Magic Packets Wake-on-LAN (wake_lan),
 *    alem de registrar consoleWakeAt no alvo para resposta imediata ao subir.
 */
export const dispatchWakeDevice = async ({
  tenantId,
  targetDevice = null,
  targetAsset = null,
  liveDevices = [],
  assets = [],
  user,
  holdMinutes = 15,
  nowMs = Date.now(),
}) => {
  if (!tenantId) throw new Error('Empresa inválida para acordar o dispositivo.');
  const targetKey = targetDevice?.deviceKey || targetAsset?.agent?.deviceKey || '';
  const targetHostname =
    targetDevice?.hostname || targetAsset?.agent?.hostname || targetAsset?.internalId || targetKey || 'Equipamento';
  const clampedHold = Math.min(120, Math.max(1, Math.round(Number(holdMinutes) || 15)));

  const wrapPermError = (err, commandLabel) => {
    const code = String(err?.code || '').toLowerCase();
    const msg = String(err?.message || '').toLowerCase();
    if (code.includes('permission-denied') || msg.includes('missing or insufficient permissions')) {
      return new Error(
        `Permissão negada ao enviar "${commandLabel}". Verifique se o comando está habilitado em Agente ITAM → Políticas e se as regras do Firestore estão atualizadas.`
      );
    }
    return err;
  };

  if (targetKey && isDeviceOnline(targetDevice, nowMs)) {
    await wakeAgentDevice({ tenantId, deviceKey: targetKey }).catch(() => {});
    const supportsDisplayWake =
      targetDevice?.capabilities?.wakeDisplay === true ||
      (targetDevice?.agentVersion && compareAgentVersion(targetDevice.agentVersion, WOL_MIN_VERSION) >= 0);

    if (!supportsDisplayWake) {
      return {
        mode: 'console_wake',
        targetHostname,
        holdMinutes: clampedHold,
        needsUpdate: true,
      };
    }

    try {
      const command = await dispatchRemoteCommand({
        tenantId,
        deviceKey: targetKey,
        hostname: targetHostname,
        type: REMOTE_COMMANDS.WAKE_DISPLAY,
        command: JSON.stringify({ holdMinutes: clampedHold }),
        title: `Acordar tela e manter ativo (${clampedHold} min)`,
        auditDetail: `wake_display: despertar tela e manter ${targetHostname} acordado por ${clampedHold} min`,
        user,
      });
      return {
        mode: 'wake_display',
        targetHostname,
        holdMinutes: clampedHold,
        command,
      };
    } catch (err) {
      throw wrapPermError(err, 'Acordar tela / manter acordado');
    }
  }

  // Maquina em standby/offline: sinaliza consoleWakeAt (caso acorde via Modern Standby)
  // e dispara Magic Packet Wake-on-LAN atraves de um agente online na mesma LAN.
  if (targetKey) {
    await wakeAgentDevice({ tenantId, deviceKey: targetKey }).catch(() => {});
  }

  const macs = extractDeviceMacs(targetDevice, targetAsset);
  if (!macs.length) {
    throw new Error(
      `Nenhum endereço MAC encontrado para ${targetHostname}. Faça ao menos uma coleta do agente para habilitar o Wake-on-LAN.`
    );
  }
  const broadcasts = extractDeviceBroadcasts(targetDevice, targetAsset);
  const { peers, sameSubnetCount, totalOnlinePeers } = selectWakeRelayPeers({
    targetDevice,
    targetAsset,
    liveDevices,
    assets,
    nowMs,
    maxPeers: 2,
  });

  if (!peers.length) {
    if (totalOnlinePeers > 0) {
      throw new Error(
        `Existem ${totalOnlinePeers} máquina(s) online, mas nenhuma ainda está na v${WOL_MIN_VERSION}+ com suporte a Wake-on-LAN. Atualize pelo menos 1 agente online da mesma rede.`
      );
    }
    throw new Error(
      'Nenhuma outra máquina com NexusAgent online foi encontrada na rede para enviar o pacote Wake-on-LAN.'
    );
  }

  const payload = JSON.stringify({
    macs,
    broadcasts,
    targetHostname,
    targetDeviceKey: targetKey,
  });

  const relayedBy = [];
  let lastError = null;
  for (const item of peers) {
    const peer = item.peer;
    try {
      await dispatchRemoteCommand({
        tenantId,
        deviceKey: peer.deviceKey,
        hostname: peer.hostname || peer.deviceKey,
        type: REMOTE_COMMANDS.WAKE_LAN,
        command: payload,
        title: `Wake-on-LAN → ${targetHostname}`,
        auditDetail: `wake_lan: despertar ${targetHostname} (${macs[0]}) via ${peer.hostname || peer.deviceKey}`,
        user,
      });
      relayedBy.push({
        deviceKey: peer.deviceKey,
        hostname: peer.hostname || peer.internalId || peer.deviceKey,
        ipAddress: peer.ipAddress || '',
        reason: item.reason,
      });
    } catch (err) {
      lastError = wrapPermError(err, 'Acordar máquinas na rede (Wake-on-LAN)');
    }
  }

  if (!relayedBy.length) {
    throw lastError || new Error('Não foi possível enviar o pacote Wake-on-LAN.');
  }

  return {
    mode: 'wake_lan',
    targetHostname,
    macs,
    broadcasts,
    relayedBy,
    sameSubnet: sameSubnetCount > 0,
  };
};

/** Mantem a transmissao: sem este sinal por 35 s o agente pausa e limpa a tela; por 90 s, encerra. */
export const pingRemoteViewer = ({ tenantId, deviceKey }) =>
  setDoc(doc(db, 'agentControl', buildAgentDocId(tenantId, deviceKey)), {
    tenantId,
    deviceKey,
    viewerSeenAt: serverTimestamp(),
  }, { merge: true });

/**
 * Inicia uma sessao de controle remoto NexusDesk. Com consentimento (padrao), o
 * colaborador aceita ou recusa na tela; sem supervisao so se a politica deixar.
 */
export const startRemoteSession = async ({
  tenantId,
  deviceKey,
  hostname = '',
  mode = 'attended',
  quality = 'balanced',
  targetFps = 45,
  monitorIndex = 0,
  sessionId: presetSessionId = '',
  relayToken = '',
  user,
}) => {
  if (!tenantId || !deviceKey) throw new Error('Dispositivo inválido para acesso remoto.');
  const op = operatorOf(user);
  const sessionId = /^rem-[A-Za-z0-9-]{4,100}$/.test(presetSessionId) ? presetSessionId : newId('rem');
  const relayBase = getGatewayBaseUrl();
  const batch = writeBatch(db);
  batch.set(doc(db, 'agentAudit', sessionId), auditData({
    tenantId,
    deviceKey,
    hostname,
    action: 'remote_request',
    mode,
    detail: mode === 'unattended' ? 'Sessão NexusDesk sem supervisão' : 'Sessão NexusDesk com consentimento do colaborador',
    user,
  }));
  batch.set(doc(db, 'agentControl', buildAgentDocId(tenantId, deviceKey)), {
    tenantId,
    deviceKey,
    updatedAt: serverTimestamp(),
    viewerSeenAt: serverTimestamp(),
    remoteSession: {
      sessionId,
      status: 'requesting',
      mode,
      quality,
      targetFps,
      monitorIndex,
      relayBase,
      // Token do relay emitido pelo Gateway para ESTA maquina e ESTA sessao.
      // So a maquina matriculada e a gestao leem /agentControl.
      ...(relayToken ? { relayToken: String(relayToken).slice(0, 256) } : {}),
      requestedBy: op.name,
      requestedByUid: op.uid,
      startedAt: new Date().toISOString(),
      inputEvents: [],
    },
  }, { merge: true });
  await batch.commit();
  await wakeAgentDevice({ tenantId, deviceKey }).catch(() => {});
  return sessionId;
};

/**
 * Encerra a sessao de acesso remoto ativa e remove imediatamente qualquer
 * frame de tela remanescente no Firestore para evitar vazamento visual.
 */
export const stopRemoteSession = async ({ tenantId, deviceKey, hostname = '', user = null }) => {
  if (!tenantId || !deviceKey) return;
  const docId = buildAgentDocId(tenantId, deviceKey);
  await setDoc(
    doc(db, 'agentControl', docId),
    {
      tenantId,
      deviceKey,
      updatedAt: serverTimestamp(),
      remoteSession: {
        sessionId: '',
        status: 'closed',
        inputEvents: [],
        relayToken: deleteField(),
        endedAt: new Date().toISOString(),
      },
    },
    { merge: true }
  );
  // Apaga imediatamente o ultimo frame da tela no documento do dispositivo,
  // mesmo que o agente tenha caido ou perdido conexao.
  await updateDoc(doc(db, 'agentDevices', docId), {
    screenFrame: deleteField(),
  }).catch(() => {});
  if (user) {
    await setDoc(doc(db, 'agentAudit', newId('end')), auditData({ tenantId, deviceKey, hostname, action: 'remote_end', user })).catch(() => {});
  }
};

const sessionPatch = ({ tenantId, deviceKey, sessionId, mode, quality, user, inputEvents }) => {
  const op = operatorOf(user);
  return setDoc(
    doc(db, 'agentControl', buildAgentDocId(tenantId, deviceKey)),
    {
      tenantId,
      deviceKey,
      updatedAt: serverTimestamp(),
      remoteSession: {
        sessionId,
        status: 'active',
        mode: mode || 'attended',
        quality,
        requestedBy: op.name,
        requestedByUid: op.uid,
        inputEvents,
      },
    },
    { merge: true }
  );
};

/**
 * Altera a qualidade de transmissao de imagem durante a sessao remota.
 */
export const updateRemoteQuality = async ({ tenantId, deviceKey, sessionId, mode, quality, user, inputEvents = [] }) => {
  if (!tenantId || !deviceKey || !sessionId) return;
  await sessionPatch({ tenantId, deviceKey, sessionId, mode, quality, user, inputEvents: inputEvents.slice(-15) });
  await wakeAgentDevice({ tenantId, deviceKey }).catch(() => {});
};

/**
 * Envia lote de eventos de mouse e teclado para o agente executar.
 */
export const sendRemoteInputEvents = async ({
  tenantId,
  deviceKey,
  sessionId,
  mode = 'attended',
  quality = 'balanced',
  user,
  events = [],
}) => {
  if (!tenantId || !deviceKey || !sessionId) return;
  await sessionPatch({ tenantId, deviceKey, sessionId, mode, quality, user, inputEvents: events.slice(-16) });
};

/**
 * Limpa a fila de eventos de entrada ja processados pelo agente para nao reter
 * teclas digitadas no documento agentControl alem do necessario.
 */
export const clearRemoteInputEvents = async ({
  tenantId,
  deviceKey,
  sessionId,
  mode = 'attended',
  quality = 'balanced',
  user,
}) => {
  if (!tenantId || !deviceKey || !sessionId) return;
  await sessionPatch({ tenantId, deviceKey, sessionId, mode, quality, user, inputEvents: [] });
};

/**
 * Dispara um comando remoto (PowerShell, Kill Process, Mensagem na Tela, Lock,
 * Restart, Winget, etc.), auditado no mesmo batch.
 */
export const dispatchRemoteCommand = async ({
  tenantId,
  deviceKey,
  hostname = '',
  type,
  command = '',
  title = 'Mensagem da TI - Nexus ITAM',
  auditAction = 'command',
  auditDetail = null,
  user,
}) => {
  if (!tenantId || !deviceKey || !type) throw new Error('Parâmetros insuficientes para o comando remoto.');
  const text = String(command);
  if (text.length > MAX_COMMAND_LENGTH) throw new Error(`Comando longo demais (máximo de ${MAX_COMMAND_LENGTH} caracteres).`);
  const op = operatorOf(user);
  const cmdId = newId('cmd');
  const payload = {
    id: cmdId,
    type,
    command: text,
    title: String(title),
    requestedBy: op.name,
    requestedByUid: op.uid,
    issuedAt: serverTimestamp(),
  };
  const batch = writeBatch(db);
  batch.set(
    doc(db, 'agentAudit', cmdId),
    auditData({
      tenantId,
      deviceKey,
      hostname,
      action: auditAction,
      detail: auditDetail || `${type}: ${text}`,
      user,
    })
  );
  batch.set(
    doc(db, 'agentControl', buildAgentDocId(tenantId, deviceKey)),
    {
      tenantId,
      deviceKey,
      updatedAt: serverTimestamp(),
      pendingCommand: payload,
    },
    { merge: true }
  );
  await batch.commit();
  await wakeAgentDevice({ tenantId, deviceKey }).catch(() => {});
  return payload;
};

/**
 * Dispara a suite remota de Otimizacao, Higiene e Auditoria Blue Team (25 modulos)
 * no agente Windows v3.12+ (exige perfil owner/admin e auditoria no mesmo batch).
 */
export const dispatchDeviceOptimization = async ({
  tenantId,
  deviceKey,
  hostname = '',
  options = {},
  user,
}) => {
  if (!tenantId || !deviceKey) {
    throw new Error('Parâmetros insuficientes para otimizar o dispositivo.');
  }
  const built = buildOptimizeDevicePayload(options);
  return dispatchRemoteCommand({
    tenantId,
    deviceKey,
    hostname,
    type: REMOTE_COMMANDS.OPTIMIZE_DEVICE,
    command: built.payloadJson,
    title: `Otimização & Blue Team (${built.selectedCount} módulo${built.selectedCount === 1 ? '' : 's'})`,
    auditDetail: built.auditSummary,
    user,
  });
};

/**
 * Gera o script PowerShell de auto-atualizacao segura Over-The-Air (OTA).
 * Compativel tanto com maquinas na v3.1.0 quanto na v3.2.0+:
 *  1. Faz download do pacote oficial NexusAgent.zip na pasta TEMP
 *  2. Valida integridade e tamanho minimo do binario (> 30 KB)
 *  3. Dispara processo desacoplado que aguarda 2s (para o agente gravar o
 *     resultado do comando no Firestore), para o servico NexusITAMAgent,
 *     substitui os binarios preservando device.dat/config.json e reinicia o servico.
 */
export const buildAgentSelfUpdateScript = (zipUrl) => {
  const cleanUrl = String(zipUrl || '').trim();
  if (!/^https?:\/\/[^\s'"]+$/i.test(cleanUrl)) {
    throw new Error('URL de pacote de atualização inválida.');
  }
  const safeUrl = cleanUrl.replace(/'/g, "''");
  return [
    '$ErrorActionPreference = "Stop"',
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    '$installDir = "C:\\ProgramData\\NexusITAM"',
    '$stage = Join-Path $env:TEMP ("NexusUpdate_" + [guid]::NewGuid().ToString("N"))',
    'New-Item -ItemType Directory -Path $stage -Force | Out-Null',
    `$zipPath = Join-Path $stage "NexusAgent.zip"`,
    `Invoke-WebRequest -Uri '${safeUrl}' -OutFile $zipPath -UseBasicParsing -TimeoutSec 45`,
    'if (-not (Test-Path $zipPath) -or (Get-Item $zipPath).Length -lt 30000) { throw "Pacote NexusAgent.zip invalido ou incompleto." }',
    'Expand-Archive -Path $zipPath -DestinationPath $stage -Force',
    '$newExe = Join-Path $stage "NexusAgent.exe"',
    'if (-not (Test-Path $newExe) -or (Get-Item $newExe).Length -lt 30000) { throw "Binario NexusAgent.exe nao encontrado no pacote." }',
    '$runner = Join-Path $stage "apply-update.ps1"',
    '@\'',
    '$ErrorActionPreference = "SilentlyContinue"',
    'Start-Sleep -Seconds 2',
    '$dir = "C:\\ProgramData\\NexusITAM"',
    '$stageDir = $PSScriptRoot',
    'Stop-Service -Name "NexusITAMAgent" -Force -ErrorAction SilentlyContinue',
    'Start-Sleep -Seconds 1',
    'Remove-Item -Path "$dir\\NexusAgent.old.exe" -Force -ErrorAction SilentlyContinue',
    'if (Test-Path "$dir\\NexusAgent.exe") { Move-Item -Path "$dir\\NexusAgent.exe" -Destination "$dir\\NexusAgent.old.exe" -Force -ErrorAction SilentlyContinue }',
    'Copy-Item -Path "$stageDir\\NexusAgent.exe" -Destination "$dir\\NexusAgent.exe" -Force',
    'if (Test-Path "$stageDir\\NexusAgent.ps1") { Copy-Item -Path "$stageDir\\NexusAgent.ps1" -Destination "$dir\\NexusAgent.ps1" -Force }',
    'Start-Service -Name "NexusITAMAgent" -ErrorAction SilentlyContinue',
    'Start-Sleep -Seconds 4',
    'Remove-Item -Path "$dir\\NexusAgent.old.exe" -Force -ErrorAction SilentlyContinue',
    '& "$dir\\NexusAgent.exe" --once | Out-Null',
    '$logFile = "$dir\\logs\\install.log"',
    'Add-Content -Path $logFile -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] Atualizacao OTA aplicada com sucesso.") -Encoding UTF8',
    'Remove-Item -Path $stageDir -Recurse -Force -ErrorAction SilentlyContinue',
    '\'@ | Set-Content -Path $runner -Encoding UTF8 -Force',
    'Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`"" -WindowStyle Hidden',
    `Write-Output "Pacote v${AGENT_VERSION} validado. Reiniciando servico NexusITAMAgent em 2 segundos..."`,
  ].join('\n');
};

/**
 * Envia comando de atualizacao remota Over-The-Air (OTA) para uma maquina.
 * Usa o canal PowerShell assinado e auditado com acao 'update_agent' para
 * funcionar tanto nas maquinas v3.1.0 ja em campo quanto nas v3.2.0+.
 */
/**
 * Manifesto gerado no build (scripts/build-agent.mjs) ao lado do ZIP:
 * { version, sha256 } do NexusAgent.exe. O agente 3.6+ so aplica a atualizacao
 * se o executavel baixado tiver exatamente este SHA-256 (e, quando o agente em
 * uso e assinado, o mesmo editor na assinatura Authenticode).
 */
export const fetchAgentManifest = async (zipUrl) => {
  const manifestUrl = String(zipUrl).replace(/NexusAgent\.zip(\?.*)?$/i, 'NexusAgent.manifest.json');
  const res = await fetch(manifestUrl, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Manifesto do pacote indisponível (HTTP ${res.status}). Rode "npm run build:agent" e publique.`);
  const manifest = await res.json();
  if (!/^[a-f0-9]{64}$/i.test(String(manifest?.sha256 || ''))) {
    throw new Error('Manifesto do pacote sem SHA-256 válido.');
  }
  const ps1Sha256 = /^[a-f0-9]{64}$/i.test(String(manifest?.ps1Sha256 || '')) ? String(manifest.ps1Sha256).toLowerCase() : '';
  return { version: String(manifest.version || ''), sha256: String(manifest.sha256).toLowerCase(), ps1Sha256 };
};

export const dispatchAgentUpdate = async ({
  tenantId,
  deviceKey,
  hostname = '',
  zipUrl = '',
  targetVersion = AGENT_VERSION,
  agentVersion = '',
  user,
}) => {
  if (!tenantId || !deviceKey) throw new Error('Dispositivo inválido para atualização.');
  const resolvedZipUrl =
    zipUrl ||
    (typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/downloads/NexusAgent.zip`
      : 'https://itam-nexus.web.app/downloads/NexusAgent.zip');

  // Agente 3.6+: comando update_agent verificado (sem PowerShell, URL so de
  // hosts confiaveis da propria empresa, SHA-256 obrigatorio).
  if (agentVersion && compareAgentVersion(agentVersion, SECURE_UPDATE_MIN_VERSION) >= 0) {
    const manifest = await fetchAgentManifest(resolvedZipUrl);
    return dispatchRemoteCommand({
      tenantId,
      deviceKey,
      hostname,
      type: REMOTE_COMMANDS.UPDATE_AGENT,
      command: JSON.stringify({
        url: resolvedZipUrl,
        sha256: manifest.sha256,
        version: manifest.version || targetVersion,
        ...(manifest.ps1Sha256 ? { ps1Sha256: manifest.ps1Sha256 } : {}),
      }),
      title: `Atualização OTA NexusAgent v${manifest.version || targetVersion}`,
      auditAction: 'update_agent',
      auditDetail: `Atualização verificada para v${manifest.version || targetVersion} (sha256 ${manifest.sha256.slice(0, 16)}…)`,
      user,
    });
  }

  // Agentes anteriores a 3.6 so sabem atualizar pelo script legado: e o caminho
  // para trazê-los ate a versao com atualizacao verificada.
  const script = buildAgentSelfUpdateScript(resolvedZipUrl);
  return dispatchRemoteCommand({
    tenantId,
    deviceKey,
    hostname,
    type: REMOTE_COMMANDS.POWERSHELL,
    command: script,
    title: `Atualização OTA NexusAgent v${targetVersion}`,
    auditAction: 'update_agent',
    auditDetail: `Atualização remota OTA para v${targetVersion} (${resolvedZipUrl})`,
    user,
  });
};

/**
 * Dispara atualizacao OTA em lote para multiplas maquinas do tenant.
 */
export const dispatchBatchAgentUpdate = async ({
  tenantId,
  devices = [],
  zipUrl = '',
  targetVersion = AGENT_VERSION,
  user,
}) => {
  if (!tenantId || !Array.isArray(devices) || !devices.length) {
    return { updated: 0, failed: 0, errors: [] };
  }
  let updated = 0;
  let failed = 0;
  const errors = [];
  for (const dev of devices) {
    const deviceKey = dev?.deviceKey;
    if (!deviceKey) continue;
    try {
      await dispatchAgentUpdate({
        tenantId,
        deviceKey,
        hostname: dev.hostname || deviceKey,
        zipUrl,
        targetVersion,
        agentVersion: dev.agentVersion || '',
        user,
      });
      updated += 1;
    } catch (err) {
      failed += 1;
      errors.push({ deviceKey, hostname: dev.hostname, message: err?.message || 'Erro ao enviar atualização' });
    }
  }
  return { updated, failed, errors };
};

/**
 * Marca um chamado de suporte aberto pelo colaborador no agente como resolvido.
 */
export const resolveSupportRequest = async ({ tenantId, deviceKey, resolvedBy = 'TI' }) => {
  if (!tenantId || !deviceKey) return;
  const docId = buildAgentDocId(tenantId, deviceKey);
  await updateDoc(doc(db, 'agentDevices', docId), {
    'supportRequest.status': 'resolved',
    'supportRequest.resolvedBy': resolvedBy,
    'supportRequest.resolvedAt': new Date().toISOString(),
  });
};

/**
 * Revoga e remove a matrícula RMM da máquina: apaga as matrículas em agentEnrollments,
 * registra na trilha imutável /agentAudit e remove os documentos órfãos em
 * agentDevices / agentControl / agentInbox para não deixar fantasmas na frota.
 */
export const revokeAgentDevice = async ({
  tenantId,
  deviceKey,
  hostname = '',
  detail = '',
  deleteRecord = true,
  user,
}) => {
  if (!tenantId || !deviceKey) throw new Error('Dispositivo inválido.');
  const docId = buildAgentDocId(tenantId, deviceKey);
  const snap = await Promise.resolve(
    getDocs(query(collection(db, 'agentEnrollments'), where('tenantId', '==', tenantId), where('deviceKey', '==', deviceKey)))
  ).catch(() => ({ docs: [], size: 0 }));
  await Promise.all((snap?.docs || []).map((d) => Promise.resolve(deleteDoc(d.ref)).catch(() => {})));

  await setDoc(
    doc(db, 'agentAudit', newId('rev')),
    auditData({
      tenantId,
      deviceKey,
      hostname,
      action: 'revoke',
      detail: detail || `${snap?.size || 0} matrícula(s) removida(s)`,
      user,
    })
  );

  await Promise.resolve(deleteDoc(doc(db, 'agentControl', docId))).catch(() => {});
  await Promise.resolve(deleteDoc(doc(db, 'agentInbox', docId))).catch(() => {});

  if (deleteRecord) {
    try {
      await deleteDoc(doc(db, 'agentDevices', docId));
    } catch {
      await Promise.resolve(
        updateDoc(doc(db, 'agentDevices', docId), { status: 'revoked', screenFrame: deleteField() })
      ).catch(() => {});
    }
  } else {
    await Promise.resolve(
      updateDoc(doc(db, 'agentDevices', docId), { status: 'revoked', screenFrame: deleteField() })
    ).catch(() => {});
  }
  return Math.max(1, snap?.size || 0);
};

/**
 * Unifica matrículas antigas (ex.: pós-formatação do Windows) na matrícula ativa atual:
 *  1. Atualiza o ativo patrimonial para apontar para o novo deviceKey/deviceId ativo;
 *  2. Revoga e apaga todas as matrículas antigas substituídas em agentDevices/agentControl/agentEnrollments.
 */
export const unifyAgentDevices = async ({ tenantId, groups = [], user }) => {
  if (!tenantId || !Array.isArray(groups) || !groups.length) {
    return { unifiedGroups: 0, removedDevices: 0 };
  }
  let unifiedGroups = 0;
  let removedDevices = 0;

  for (const group of groups) {
    const { targetAsset, primaryDevice, supersededDevices = [] } = group || {};
    if (!primaryDevice?.deviceKey || !supersededDevices.length) continue;

    if (targetAsset?.id) {
      const assetPatch = {
        'agent.deviceKey': primaryDevice.deviceKey,
        updatedAt: serverTimestamp(),
      };
      if (primaryDevice.deviceId) assetPatch['agent.deviceId'] = primaryDevice.deviceId;
      if (primaryDevice.hostname) assetPatch['agent.hostname'] = primaryDevice.hostname;
      if (primaryDevice.ipAddress) assetPatch['agent.ip'] = primaryDevice.ipAddress;
      if (primaryDevice.macAddress) assetPatch['agent.mac'] = primaryDevice.macAddress;
      if (primaryDevice.loggedUser) assetPatch['agent.loggedUser'] = primaryDevice.loggedUser;
      if (primaryDevice.agentVersion) assetPatch['agent.version'] = primaryDevice.agentVersion;
      await updateDoc(doc(db, 'assets', targetAsset.id), assetPatch).catch(() => {});
    }

    const primaryAccessId = formatAccessId(primaryDevice);
    const label = targetAsset?.internalId || primaryDevice.hostname || primaryDevice.deviceKey;

    for (const oldDev of supersededDevices) {
      if (!oldDev?.deviceKey || oldDev.deviceKey === primaryDevice.deviceKey) continue;
      const oldAccessId = formatAccessId(oldDev);
      await revokeAgentDevice({
        tenantId,
        deviceKey: oldDev.deviceKey,
        hostname: oldDev.hostname || label,
        detail: `Unificado em ${label} (mantido ID ${primaryAccessId}, removido ID antigo ${oldAccessId})`,
        deleteRecord: true,
        user,
      });
      removedDevices += 1;
    }
    unifiedGroups += 1;
  }

  return { unifiedGroups, removedDevices };
};
