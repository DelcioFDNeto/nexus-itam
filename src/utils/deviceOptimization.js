// src/utils/deviceOptimization.js
// =============================================================================
// Suite Remota de Otimizacao, Higiene e Auditoria Blue Team (Agente ITAM V6)
// Espelha os 25 modulos operacionais + presets + parse de telemetria +
// exportacao JSON/HTML para execucao segura via comando `optimize_device`.
// =============================================================================

import { compareAgentVersion } from './agentInventory';

export const OPTIMIZE_DEVICE_MIN_VERSION = '3.12.0';
export const OPTIMIZATION_JSON_START = '<<<NEXUS_OPT_JSON>>>';
export const OPTIMIZATION_JSON_END = '<<<END_NEXUS_OPT_JSON>>>';

export const OPTIMIZATION_CATEGORIES = [
  {
    id: 'hygiene',
    label: '1. Higiene e Otimização',
    shortLabel: 'Higiene',
    description: 'Limpeza medida em disco (todos os perfis de usuário), performance e segurança operacional.',
  },
  {
    id: 'security',
    label: '2. Segurança & Blue Team',
    shortLabel: 'Blue Team',
    description: 'Windows Defender, superfície de ataque (UAC, SMBv1, HOSTS, Admins), caça heurística e persistência.',
  },
  {
    id: 'disk',
    label: '3. Análise de Disco',
    shortLabel: 'Disco',
    description: 'Rastreador de arquivos volumosos que mais consomem espaço na estação.',
  },
  {
    id: 'repair',
    label: '4. Rede e Reparo Estrutural',
    shortLabel: 'Reparo',
    description: 'Reset TCP/IP/Winsock/DNS, WinSxS DISM, reconstrução do Windows Update e integridade SFC/DISM.',
  },
];

export const OPTIMIZATION_MODULES = [
  // ---- 1. Higiene e Otimizacao (10 modulos) ----
  {
    id: 'basico',
    category: 'hygiene',
    group: 'Higiene de Arquivos e Cache (Medido em Disco)',
    label: 'Diretórios Temporários (Temp / Prefetch / Lixeira / FontCache)',
    description: 'Limpa %TEMP% de todos os perfis em C:\\Users, Windows\\Temp, Prefetch, FontCache e Lixeira medindo MB liberados.',
    defaultChecked: true,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'browsers',
    category: 'hygiene',
    group: 'Higiene de Arquivos e Cache (Medido em Disco)',
    label: 'Cache Completo de Navegadores (Chrome / Edge / Brave / Firefox)',
    description: 'Remove Cache, Code Cache e GPUCache em todos os perfis de usuário (com opção de fechar navegadores antes).',
    defaultChecked: true,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'store',
    category: 'hygiene',
    group: 'Higiene de Arquivos e Cache (Medido em Disco)',
    label: 'Cache da Windows Store, WU Download e Delivery Optimization',
    description: 'Limpa LocalCache da Store, DeliveryOptimization e pacotes antigos de SoftwareDistribution\\Download.',
    defaultChecked: false,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'directx',
    category: 'hygiene',
    group: 'Higiene de Arquivos e Cache (Medido em Disco)',
    label: 'Cache de Shaders DirectX, NVIDIA e AMD GPU',
    description: 'Limpa D3DSCache, NVIDIA DXCache/GLCache e AMD DxCache em todos os perfis.',
    defaultChecked: false,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'profundo',
    category: 'hygiene',
    group: 'Higiene de Arquivos e Cache (Medido em Disco)',
    label: 'Limpeza Nativa do Windows (CleanMgr Sagerun)',
    description: 'Configura VolumeCaches (StateFlags0001=2) e executa cleanmgr.exe /sagerun:1 em modo silencioso.',
    defaultChecked: false,
    risk: 'low',
    heavy: true,
  },
  {
    id: 'restorePoint',
    category: 'hygiene',
    group: 'Performance e Segurança Operacional',
    label: 'Criar Ponto de Restauração do Sistema antes das ações',
    description: 'Ativa restauração na unidade C: e cria checkpoint preventivo "Nexus ITAM - Preventivo".',
    defaultChecked: false,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'eventos',
    category: 'hygiene',
    group: 'Performance e Segurança Operacional',
    label: 'Expurgar Registros do Visualizador de Eventos (Event Logs)',
    description: 'Limpa categorias via wevtutil mantendo registro de auditoria da execução no log Aplicativo.',
    defaultChecked: false,
    risk: 'medium',
    heavy: false,
  },
  {
    id: 'fraco',
    category: 'hygiene',
    group: 'Performance e Segurança Operacional',
    label: 'Acelerar Responsividade (Win32PrioritySeparation + Efeitos)',
    description: 'Aplica Win32PrioritySeparation=38 e desativa transparência (EnableTransparency=0) nos perfis carregados.',
    defaultChecked: false,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'hardware',
    category: 'hygiene',
    group: 'Performance e Segurança Operacional',
    label: 'Otimizar Armazenamento (TRIM em SSD / Ajuste SysMain em HDD)',
    description: 'Envia Optimize-Volume -ReTrim se houver SSD, ou desativa SysMain em discos mecânicos (HDD).',
    defaultChecked: false,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'energia',
    category: 'hygiene',
    group: 'Performance e Segurança Operacional',
    label: 'Ativar Esquema de Energia de Desempenho Máximo',
    description: 'Duplica e ativa Desempenho Máximo (fallback Alto Desempenho) via powercfg.',
    defaultChecked: false,
    risk: 'low',
    heavy: false,
  },

  // ---- 2. Seguranca e Ameacas / Blue Team (10 modulos) ----
  {
    id: 'statusAV',
    category: 'security',
    group: 'Defesa Ativa e Superfície de Ataque',
    label: 'Auditar saúde do Windows Defender e idade de assinaturas',
    description: 'Valida Proteção em Tempo Real, Antivírus, Tamper Protection e atualiza assinaturas se > 5 dias.',
    defaultChecked: true,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'defender',
    category: 'security',
    group: 'Defesa Ativa e Superfície de Ataque',
    label: 'Executar varredura antimalware oficial (Defender)',
    description: 'Inicia Start-MpScan em modo Rápido (QuickScan) ou Completo (FullScan).',
    defaultChecked: false,
    risk: 'low',
    heavy: true,
  },
  {
    id: 'threatHist',
    category: 'security',
    group: 'Defesa Ativa e Superfície de Ataque',
    label: 'Auditar histórico de detecções do Windows Defender',
    description: 'Lista as 20 detecções mais recentes registradas pelo Microsoft Defender com alvo e data.',
    defaultChecked: true,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'attackSurface',
    category: 'security',
    group: 'Defesa Ativa e Superfície de Ataque',
    label: 'Auditar superfície: Arquivo HOSTS, UAC, SMBv1 e Admins Locais',
    description: 'Checa EnableLUA (UAC), recurso SMB1Protocol, entradas customizadas em hosts e membros Administradores.',
    defaultChecked: true,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'miners',
    category: 'security',
    group: 'Caça a Ameaças e Triagem Heurística (Blue Team)',
    label: 'Caçar mineradores e processos suspeitos (CPU, assinatura, portas)',
    description: 'Triagem heurística de 19 nomes de mineradores, pastas Temp/AppData, assinatura Authenticode, CPU >= 30% e 12 portas de pool.',
    defaultChecked: true,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'persist',
    category: 'security',
    group: 'Caça a Ameaças e Triagem Heurística (Blue Team)',
    label: 'Auditar persistência (Run Keys, Startup e Tarefas Agendadas)',
    description: 'Inspeciona HKLM/HKU Run/RunOnce, pastas Startup de usuários e Tarefas Agendadas não-Microsoft suspeitas.',
    defaultChecked: true,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'netstat',
    category: 'security',
    group: 'Caça a Ameaças e Triagem Heurística (Blue Team)',
    label: 'Mapear conexões externas estabelecidas e processos donos',
    description: 'Lista conexões TCP externas ativas (top 15) com PID, processo dono e IP:porta remoto.',
    defaultChecked: false,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'rdp',
    category: 'security',
    group: 'Caça a Ameaças e Triagem Heurística (Blue Team)',
    label: 'Detectar sessões remotas RDP ativas (Porta 3389)',
    description: 'Alerta imediatamente se houver sessões RDP estabelecidas na porta 3389 e origem IP.',
    defaultChecked: true,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'telemetria',
    category: 'security',
    group: 'Caça a Ameaças e Triagem Heurística (Blue Team)',
    label: 'Bloquear serviços de telemetria (DiagTrack / dmwappush)',
    description: 'Para e desabilita os serviços DiagTrack e dmwappushservice.',
    defaultChecked: false,
    risk: 'low',
    heavy: false,
  },
  {
    id: 'firewall',
    category: 'security',
    group: 'Caça a Ameaças e Triagem Heurística (Blue Team)',
    label: 'Restaurar política padrão e ativar Firewall em todos os perfis',
    description: 'Executa netsh advfirewall reset e ativa perfis Domain, Public e Private (regras customizadas serão zeradas).',
    defaultChecked: false,
    risk: 'high',
    heavy: false,
  },

  // ---- 3. Analise de Disco (1 modulo) ----
  {
    id: 'scanBig',
    category: 'disk',
    group: 'Rastreador de Arquivos Volumosos',
    label: 'Incluir mapeamento de arquivos grandes na execução',
    description: 'Varre o diretório alvo listando os maiores arquivos acima do limite configurado em MB.',
    defaultChecked: false,
    risk: 'low',
    heavy: true,
  },

  // ---- 4. Rede e Reparo Estrutural (4 modulos) ----
  {
    id: 'rede',
    category: 'repair',
    group: 'Reconstrução de Rede e Componentes',
    label: 'Reset Completo da Pilha de Rede (DNS, Winsock, TCP/IP, ARP)',
    description: 'Executa ipconfig /flushdns, netsh winsock reset, netsh int ip reset e arp -d *.',
    defaultChecked: false,
    risk: 'medium',
    heavy: false,
  },
  {
    id: 'componentClean',
    category: 'repair',
    group: 'Reconstrução de Rede e Componentes',
    label: 'Limpar Armazenamento de Componentes WinSxS (DISM ResetBase)',
    description: 'Executa DISM /Online /Cleanup-Image /StartComponentCleanup /ResetBase para recuperar espaço do Windows.',
    defaultChecked: false,
    risk: 'medium',
    heavy: true,
  },
  {
    id: 'wuFix',
    category: 'repair',
    group: 'Reparo Profundo do Sistema Operacional',
    label: 'Recriar infraestrutura do Windows Update (SoftwareDistribution)',
    description: 'Para wuauserv/bits/cryptsvc, renomeia SoftwareDistribution e reinicia os serviços.',
    defaultChecked: false,
    risk: 'medium',
    heavy: false,
  },
  {
    id: 'reparo',
    category: 'repair',
    group: 'Reparo Profundo do Sistema Operacional',
    label: 'Verificar e Reparar Imagem do Windows (SFC /scannow + DISM)',
    description: 'Executa sfc /scannow seguido de DISM /Online /Cleanup-Image /RestoreHealth (pode levar vários minutos).',
    defaultChecked: false,
    risk: 'medium',
    heavy: true,
  },
];

export const OPTIMIZATION_MODULE_IDS = OPTIMIZATION_MODULES.map((m) => m.id);
const MODULE_BY_ID = Object.fromEntries(OPTIMIZATION_MODULES.map((m) => [m.id, m]));

export const DEFAULT_OPTIMIZATION_OPTIONS = {
  ...Object.fromEntries(OPTIMIZATION_MODULES.map((m) => [m.id, Boolean(m.defaultChecked)])),
  closeBrowsers: false,
  scanType: 'quick',
  scanPath: 'C:\\',
  minMB: 500,
  topN: 15,
};

export const OPTIMIZATION_PRESETS = [
  {
    id: 'quick_maintenance',
    label: 'Manutenção Rápida',
    description: 'Limpeza de temporários, navegadores, Store/GPU, SSD TRIM e saúde do Defender.',
    modules: ['basico', 'browsers', 'store', 'directx', 'hardware', 'statusAV'],
  },
  {
    id: 'blue_team',
    label: 'Auditoria Blue Team',
    description: 'Triagem completa sem alteração invasiva: Defender, histórico, superfície, mineradores, persistência, rede e RDP.',
    modules: ['statusAV', 'threatHist', 'attackSurface', 'miners', 'persist', 'netstat', 'rdp'],
  },
  {
    id: 'deep_clean',
    label: 'Limpeza Profunda & Disco',
    description: 'Ponto de restauração, limpeza medida + CleanMgr, SSD TRIM e rastreador de arquivos grandes.',
    modules: ['restorePoint', 'basico', 'browsers', 'store', 'directx', 'profundo', 'hardware', 'scanBig'],
  },
  {
    id: 'full_repair',
    label: 'Reparo SO & Rede',
    description: 'Ponto de restauração, reset de rede, Windows Update Fix, WinSxS e SFC + DISM RestoreHealth.',
    modules: ['restorePoint', 'statusAV', 'rede', 'wuFix', 'componentClean', 'reparo'],
  },
];

export const buildOptionsFromPreset = (presetId, baseOptions = DEFAULT_OPTIMIZATION_OPTIONS) => {
  const preset = OPTIMIZATION_PRESETS.find((p) => p.id === presetId);
  if (!preset) return { ...DEFAULT_OPTIMIZATION_OPTIONS };
  const activeSet = new Set(preset.modules);
  const next = {
    ...DEFAULT_OPTIMIZATION_OPTIONS,
    closeBrowsers: Boolean(baseOptions?.closeBrowsers),
    scanType: baseOptions?.scanType === 'full' ? 'full' : 'quick',
    scanPath: baseOptions?.scanPath || 'C:\\',
    minMB: baseOptions?.minMB ?? 500,
    topN: baseOptions?.topN ?? 15,
  };
  for (const id of OPTIMIZATION_MODULE_IDS) {
    next[id] = activeSet.has(id);
  }
  return next;
};

const WINDOWS_PATH_PATTERN = /^[A-Za-z]:\\(?:[^<>|"?*\r\n]*)$/;

export const sanitizeScanPath = (raw) => {
  const cleaned = String(raw || '').trim().replace(/\//g, '\\');
  if (!cleaned || cleaned.length > 200 || !WINDOWS_PATH_PATTERN.test(cleaned)) {
    return 'C:\\';
  }
  return cleaned;
};

export const deviceSupportsOptimization = (device) => {
  if (!device) return false;
  if (device.capabilities?.deviceOptimizer === true) return true;
  if (device.agentVersion && compareAgentVersion(device.agentVersion, OPTIMIZE_DEVICE_MIN_VERSION) >= 0) {
    return true;
  }
  return false;
};

/**
 * Normaliza e valida as opcoes selecionadas e monta o JSON compacto que sera
 * despachado no comando remoto `optimize_device`.
 */
export const buildOptimizeDevicePayload = (rawOptions = {}) => {
  const opts = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};
  const modules = {};
  const selectedIds = [];
  let estimatedHeavy = false;

  for (const mod of OPTIMIZATION_MODULES) {
    const enabled = Boolean(opts[mod.id]);
    if (enabled) {
      modules[mod.id] = true;
      selectedIds.push(mod.id);
      if (mod.heavy) estimatedHeavy = true;
    }
  }

  if (selectedIds.length === 0) {
    throw new Error('Selecione ao menos um procedimento de otimização ou auditoria.');
  }

  const minMBNum = Number(opts.minMB);
  const topNNum = Number(opts.topN);
  const scanType = opts.scanType === 'full' ? 'full' : 'quick';
  if (modules.defender && scanType === 'full') estimatedHeavy = true;

  const payload = {
    version: 1,
    modules,
    closeBrowsers: Boolean(opts.closeBrowsers),
    scanType,
    scanPath: sanitizeScanPath(opts.scanPath),
    minMB: Number.isFinite(minMBNum) ? Math.max(10, Math.min(100000, Math.round(minMBNum))) : 500,
    topN: Number.isFinite(topNNum) ? Math.max(1, Math.min(100, Math.round(topNNum))) : 15,
  };

  const payloadJson = JSON.stringify(payload);
  const shortList = selectedIds.slice(0, 10).join(', ') + (selectedIds.length > 10 ? ` (+${selectedIds.length - 10})` : '');
  const auditSummary = `optimize_device (${selectedIds.length} módulos): ${shortList}`;

  return {
    payload,
    payloadJson,
    selectedIds,
    selectedCount: selectedIds.length,
    estimatedHeavy,
    auditSummary,
  };
};

const classifyLogLine = (line) => {
  const text = String(line || '');
  if (/^>>>|^\[\d{2}:\d{2}:\d{2}\]\s*===|^\[\d{2}:\d{2}:\d{2}\]\s*\[(?:SISTEMA|DEFENDER|BLUE TEAM|HEURISTICA|REDE|SEGURANCA|PRIVACIDADE|HIGIENE|PERFORMANCE|HARDWARE|DISCO|REPARO)\]/i.test(text)) {
    return 'HEAD';
  }
  if (/\[ERRO\]|\[ERR\]/i.test(text)) return 'ERR';
  if (/\[ACHADO\]|\[FIND\]/i.test(text)) return 'FIND';
  if (/\[AVISO\]|\[WARN\]/i.test(text)) return 'WARN';
  if (/\[ OK \]|\[OK\]/i.test(text)) return 'OK';
  return 'INFO';
};

/**
 * Extrai o relatorio estruturado JSON + linhas de console coloridas a partir
 * de `lastCommandResult.output` retornado pelo NexusAgent.
 */
export const parseOptimizationOutput = (rawOutput = '') => {
  const text = String(rawOutput || '');
  let summary = null;
  let logText = text;

  const startIdx = text.indexOf(OPTIMIZATION_JSON_START);
  const endIdx = text.indexOf(OPTIMIZATION_JSON_END);
  if (startIdx !== -1 && endIdx > startIdx) {
    const jsonChunk = text.slice(startIdx + OPTIMIZATION_JSON_START.length, endIdx).trim();
    try {
      const parsed = JSON.parse(jsonChunk);
      if (parsed && typeof parsed === 'object') {
        summary = {
          ok: Number(parsed.ok) || 0,
          warn: Number(parsed.warn) || 0,
          err: Number(parsed.err) || 0,
          freedMb: Number(parsed.freedMb) || 0,
          durationSec: Number(parsed.durationSec) || 0,
          stepTotal: Number(parsed.stepTotal) || 0,
          stepDone: Number(parsed.stepDone) || 0,
          threats: Array.isArray(parsed.threats) ? parsed.threats : [],
          suspicious: Array.isArray(parsed.suspicious) ? parsed.suspicious : [],
          bigItems: Array.isArray(parsed.bigItems) ? parsed.bigItems : [],
          hardware: parsed.hardware && typeof parsed.hardware === 'object' ? parsed.hardware : null,
          completedAt: parsed.completedAt || null,
        };
      }
    } catch {
      summary = null;
    }
    const before = text.slice(0, startIdx).trim();
    const after = text.slice(endIdx + OPTIMIZATION_JSON_END.length).trim();
    logText = [before, after].filter(Boolean).join('\n');
  }

  const lines = logText
    .split(/\r?\n/)
    .map((raw) => raw.trimEnd())
    .filter((raw) => raw.length > 0)
    .map((raw) => ({
      level: classifyLogLine(raw),
      raw,
    }));

  return {
    hasStructuredSummary: Boolean(summary),
    summary,
    lines,
    rawLogText: logText,
  };
};

export const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const buildOptimizationJsonReport = (parsed, deviceMeta = {}) => {
  const s = parsed?.summary || {};
  return {
    agente: 'Nexus ITAM — Suite de Otimização & Blue Team (V6)',
    hostname: deviceMeta.hostname || s.hardware?.hostname || 'Estação',
    patrimonio: deviceMeta.patrimony || deviceMeta.internalId || '',
    usuario_logado: deviceMeta.loggedUser || s.hardware?.loggedUser || '',
    ip_address: deviceMeta.ipAddress || s.hardware?.ipAddress || '',
    sistema_operacional: deviceMeta.osCaption || s.hardware?.os || '',
    versao_agente: deviceMeta.agentVersion || '',
    hardware: s.hardware || null,
    ultima_execucao: {
      tarefas_ok: s.ok ?? 0,
      avisos: s.warn ?? 0,
      erros: s.err ?? 0,
      duracao_segundos: s.durationSec ?? 0,
      espaco_liberado_mb: Number((s.freedMb ?? 0).toFixed(2)),
      ameacas_defender: s.threats || [],
      indicios_suspeitos: s.suspicious || [],
      itens_grandes: s.bigItems || [],
    },
    console_log: (parsed?.lines || []).map((l) => l.raw),
    data_coleta: s.completedAt || new Date().toISOString(),
  };
};

export const buildOptimizationHtmlReport = (parsed, deviceMeta = {}) => {
  const report = buildOptimizationJsonReport(parsed, deviceMeta);
  const exec = report.ultima_execucao;
  const hw = report.hardware || {};
  const linesHtml = report.console_log.length > 0
    ? report.console_log.map((line) => escapeHtml(line)).join('\n')
    : 'Nenhuma linha de telemetria disponível.';

  const threatsHtml = exec.ameacas_defender.length > 0
    ? `<ul>${exec.ameacas_defender
        .map((t) => `<li><strong>${escapeHtml(t.nome || t.name || 'Ameaça')}</strong> — ${escapeHtml(t.recurso || t.resource || '')} (${escapeHtml(t.data || t.date || '')})</li>`)
        .join('')}</ul>`
    : '<p class="muted">Nenhuma detecção registrada pelo Windows Defender.</p>';

  const suspiciousHtml = exec.indicios_suspeitos.length > 0
    ? `<ul>${exec.indicios_suspeitos
        .map((a) => `<li><span class="badge">${escapeHtml(String(a.severidade || a.sev || 'media').toUpperCase())}</span> <strong>${escapeHtml(a.processo || a.proc || '')}</strong> (PID ${escapeHtml(a.pid ?? 0)}) — ${escapeHtml(a.motivo || a.reason || '')} <span class="muted">${escapeHtml(a.caminho || a.path || '')}</span></li>`)
        .join('')}</ul>`
    : '<p class="muted">Nenhum indício heurístico de minerador ou persistência suspeita.</p>';

  const bigItemsHtml = exec.itens_grandes.length > 0
    ? `<ul>${exec.itens_grandes
        .map((b) => `<li><strong>${escapeHtml(b.tamanho_mb ?? b.sizeMb ?? 0)} MB</strong> — <code>${escapeHtml(b.caminho || b.path || '')}</code></li>`)
        .join('')}</ul>`
    : '<p class="muted">Nenhum arquivo gigante listado nesta execução.</p>';

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<title>Relatório Otimização &amp; Blue Team — ${escapeHtml(report.hostname)}</title>
<style>
  body { background:#090D16; color:#F8FAFC; font-family:'Segoe UI',system-ui,sans-serif; padding:28px; margin:0; }
  .card { background:#111827; border:1px solid #1E293B; border-radius:10px; padding:20px; margin-bottom:18px; }
  h1 { color:#38BDF8; margin:0 0 6px 0; font-size:22px; }
  h2 { color:#38BDF8; font-size:15px; border-bottom:1px solid #1E293B; padding-bottom:8px; margin-top:0; }
  .muted { color:#94A3B8; font-size:13px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:18px; }
  .kpi { background:#111827; border:1px solid #1E293B; padding:14px; border-radius:8px; text-align:center; }
  .kpi small { color:#94A3B8; font-size:11px; text-transform:uppercase; font-weight:700; display:block; }
  .kpi strong { display:block; font-size:24px; margin-top:6px; font-variant-numeric:tabular-nums; }
  .badge { display:inline-block; background:#7C2D12; color:#FDBA74; padding:2px 6px; border-radius:4px; font-size:11px; font-weight:700; }
  pre { background:#04070E; border:1px solid #1E293B; padding:14px; border-radius:8px; overflow-x:auto; color:#E2E8F0; font-family:Consolas,monospace; font-size:12px; line-height:1.5; white-space:pre-wrap; }
  ul { padding-left:20px; line-height:1.6; font-size:13px; }
  code { font-family:Consolas,monospace; color:#7DD3FC; }
</style>
</head>
<body>
  <div class="card">
    <h1>NEXUS ITAM — Relatório de Otimização &amp; Auditoria Blue Team</h1>
    <p class="muted">
      Estação: <strong>${escapeHtml(report.hostname)}</strong>${report.patrimonio ? ` (${escapeHtml(report.patrimonio)})` : ''} |
      Usuário: <strong>${escapeHtml(report.usuario_logado || '—')}</strong> |
      IP: <strong>${escapeHtml(report.ip_address || '—')}</strong> |
      Data: <strong>${escapeHtml(report.data_coleta)}</strong>
    </p>
    ${hw.cpu || hw.os ? `<p class="muted">SO: ${escapeHtml(hw.os || report.sistema_operacional || '—')} • CPU: ${escapeHtml(hw.cpu || '—')} • RAM: ${escapeHtml(hw.ramGb ?? '—')} GB</p>` : ''}
  </div>
  <div class="kpis">
    <div class="kpi"><small>Tarefas OK</small><strong style="color:#4ADE80">${exec.tarefas_ok}</strong></div>
    <div class="kpi"><small>Avisos / Indícios</small><strong style="color:#FBBF24">${exec.avisos}</strong></div>
    <div class="kpi"><small>Falhas / Erros</small><strong style="color:#F87171">${exec.erros}</strong></div>
    <div class="kpi"><small>Espaço Liberado</small><strong style="color:#38BDF8">${exec.espaco_liberado_mb.toFixed(2)} MB</strong></div>
    <div class="kpi"><small>Duração</small><strong style="color:#A78BFA">${exec.duracao_segundos}s</strong></div>
  </div>
  <div class="card">
    <h2>Ameaças Windows Defender (${exec.ameacas_defender.length})</h2>
    ${threatsHtml}
  </div>
  <div class="card">
    <h2>Triagem Heurística &amp; Persistência (${exec.indicios_suspeitos.length})</h2>
    ${suspiciousHtml}
  </div>
  <div class="card">
    <h2>Arquivos Volumosos (${exec.itens_grandes.length})</h2>
    ${bigItemsHtml}
  </div>
  <div class="card">
    <h2>Console de Telemetria &amp; Auditoria</h2>
    <pre>${linesHtml}</pre>
  </div>
</body>
</html>`;
};

export const getModuleMeta = (id) => MODULE_BY_ID[id] || null;
