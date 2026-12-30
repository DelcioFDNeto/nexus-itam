// src/components/agent/DeviceOptimizationTab.jsx
// =============================================================================
// Aba "Otimizacao & Blue Team" dentro do RemoteControlModal (Suite Agente V6)
// Reune os 25 modulos operacionais em 4 categorias, presets 1-clique, HUD de
// 5 KPIs em tempo real, achados estruturados, console colorido e export JSON/HTML.
// =============================================================================
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  CheckSquare,
  Copy,
  Download,
  FileCode2,
  FileJson,
  HardDrive,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Wrench,
} from 'lucide-react';
import { toast } from 'sonner';
import { useConfirm } from '../ConfirmDialog';
import { AGENT_VERSION } from '../../utils/agentInventory';
import {
  DEFAULT_OPTIMIZATION_OPTIONS,
  OPTIMIZATION_CATEGORIES,
  OPTIMIZATION_MODULES,
  OPTIMIZATION_MODULE_IDS,
  OPTIMIZATION_PRESETS,
  OPTIMIZE_DEVICE_MIN_VERSION,
  buildOptimizationHtmlReport,
  buildOptimizationJsonReport,
  buildOptionsFromPreset,
  deviceSupportsOptimization,
  parseOptimizationOutput,
} from '../../utils/deviceOptimization';

const LOG_LEVEL_CLASS = {
  HEAD: 'text-sky-400 font-bold',
  OK: 'text-emerald-400 font-bold',
  WARN: 'text-amber-300',
  FIND: 'text-orange-400 font-bold',
  ERR: 'text-rose-400 font-bold',
  INFO: 'text-zinc-300',
};

const CATEGORY_ICON = {
  hygiene: Sparkles,
  security: ShieldCheck,
  disk: HardDrive,
  repair: Wrench,
};

const formatTimer = (seconds) => {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const mm = String(Math.floor(safe / 60)).padStart(2, '0');
  const ss = String(safe % 60).padStart(2, '0');
  return `${mm}:${ss}`;
};

const triggerFileDownload = (content, filename, mimeType) => {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export default function DeviceOptimizationTab({
  liveDevice,
  asset,
  online = false,
  isAdmin = false,
  policyAllowed = true,
  runningCmdId = '',
  runningOptCmdId = '',
  commandHistory = [],
  updatingAgent = false,
  onRunOptimization,
  onUpdateAgent,
}) {
  const confirm = useConfirm();
  const [options, setOptions] = useState(() => ({ ...DEFAULT_OPTIMIZATION_OPTIONS }));
  const [activeCat, setActiveCat] = useState('hygiene');
  const [dispatching, setDispatching] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [activePreset, setActivePreset] = useState('');

  const isRunningOpt = Boolean(runningOptCmdId && runningCmdId === runningOptCmdId);
  const agentSupported = deviceSupportsOptimization(liveDevice);
  const currentAgentVer = liveDevice?.agentVersion || asset?.agent?.version || '';

  useEffect(() => {
    if (!isRunningOpt) return undefined;
    setElapsedSec(0);
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [isRunningOpt]);

  // Ultimo resultado de optimize_device no historico ou no liveDevice
  const latestOptResult = useMemo(() => {
    const live = liveDevice?.lastCommandResult;
    if (live?.type === 'optimize_device') return live;
    return commandHistory.find((entry) => entry?.type === 'optimize_device') || null;
  }, [liveDevice?.lastCommandResult, commandHistory]);

  const parsedResult = useMemo(
    () => (latestOptResult?.output ? parseOptimizationOutput(latestOptResult.output) : null),
    [latestOptResult],
  );

  const selectedIds = useMemo(
    () => OPTIMIZATION_MODULE_IDS.filter((id) => Boolean(options[id])),
    [options],
  );

  const selectedByCategory = useMemo(() => {
    const counts = {};
    for (const cat of OPTIMIZATION_CATEGORIES) {
      const mods = OPTIMIZATION_MODULES.filter((m) => m.category === cat.id);
      counts[cat.id] = {
        selected: mods.filter((m) => options[m.id]).length,
        total: mods.length,
      };
    }
    return counts;
  }, [options]);

  const categoryGroups = useMemo(() => {
    const mods = OPTIMIZATION_MODULES.filter((m) => m.category === activeCat);
    const map = new Map();
    for (const mod of mods) {
      if (!map.has(mod.group)) map.set(mod.group, []);
      map.get(mod.group).push(mod);
    }
    return Array.from(map.entries());
  }, [activeCat]);

  const toggleModule = (id) => {
    setActivePreset('');
    setOptions((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const applyPreset = (presetId) => {
    setActivePreset(presetId);
    setOptions((prev) => buildOptionsFromPreset(presetId, prev));
  };

  const selectAll = () => {
    setActivePreset('');
    setOptions((prev) => {
      const next = { ...prev };
      for (const id of OPTIMIZATION_MODULE_IDS) next[id] = true;
      return next;
    });
  };

  const clearAll = () => {
    setActivePreset('');
    setOptions((prev) => {
      const next = { ...prev };
      for (const id of OPTIMIZATION_MODULE_IDS) next[id] = false;
      return next;
    });
  };

  const resetDefault = () => {
    setActivePreset('');
    setOptions({ ...DEFAULT_OPTIMIZATION_OPTIONS });
  };

  const handleExecute = async () => {
    if (selectedIds.length === 0) {
      toast.warning('Selecione ao menos um procedimento antes de executar.');
      return;
    }

    const disruptive = [];
    if (options.firewall) disruptive.push('Reset do Firewall do Windows');
    if (options.rede) disruptive.push('Reset da pilha de rede (pode derrubar a conexão temporariamente)');
    if (options.eventos) disruptive.push('Expurgo do Visualizador de Eventos');
    if (options.browsers && options.closeBrowsers) disruptive.push('Fechamento forçado dos navegadores abertos');
    if (options.reparo || options.componentClean || (options.defender && options.scanType === 'full')) {
      disruptive.push('Rotinas pesadas (SFC/DISM/FullScan podem levar até 15 min)');
    }

    if (disruptive.length > 0) {
      const confirmed = await confirm({
        title: `Executar ${selectedIds.length} módulo(s) nesta estação?`,
        message: `Atenção às rotinas selecionadas:\n• ${disruptive.join('\n• ')}`,
        danger: Boolean(options.firewall || options.eventos),
        confirmLabel: 'Executar Agora',
      });
      if (!confirmed) return;
    }

    setDispatching(true);
    try {
      await onRunOptimization?.(options);
    } finally {
      setDispatching(false);
    }
  };

  const deviceMeta = useMemo(
    () => ({
      hostname: liveDevice?.hostname || asset?.hostname || asset?.internalId || 'Estacao',
      patrimony: liveDevice?.internalId || asset?.internalId || '',
      loggedUser: liveDevice?.loggedUser || asset?.assignedTo || '',
      ipAddress: liveDevice?.ipAddress || asset?.agent?.ip || '',
      osCaption: liveDevice?.osCaption || asset?.agent?.os || '',
      agentVersion: currentAgentVer,
    }),
    [liveDevice, asset, currentAgentVer],
  );

  const safeHostFile = String(deviceMeta.hostname || 'estacao').replace(/[^a-zA-Z0-9._-]/g, '_');

  const handleExportJson = () => {
    if (!parsedResult) return;
    const data = buildOptimizationJsonReport(parsedResult, deviceMeta);
    triggerFileDownload(JSON.stringify(data, null, 2), `ITAM_V6_${safeHostFile}.json`, 'application/json;charset=utf-8');
    toast.success('Relatório JSON exportado!');
  };

  const handleExportHtml = () => {
    if (!parsedResult) return;
    const html = buildOptimizationHtmlReport(parsedResult, deviceMeta);
    triggerFileDownload(html, `ITAM_V6_${safeHostFile}.html`, 'text/html;charset=utf-8');
    toast.success('Relatório HTML exportado!');
  };

  const handleCopyLog = async () => {
    if (!parsedResult?.rawLogText) return;
    try {
      await navigator.clipboard.writeText(parsedResult.rawLogText);
      toast.success('Console de auditoria copiado!');
    } catch {
      toast.error('Não foi possível copiar para a área de transferência.');
    }
  };

  const summary = parsedResult?.summary;
  const bannerState = isRunningOpt
    ? {
        badge: 'EM EXECUÇÃO',
        tone: 'border-sky-500/60 bg-sky-950/30',
        badgeTone: 'bg-sky-600 text-white',
        text: 'Executando procedimentos selecionados no agente Windows… aguarde o retorno da telemetria.',
      }
    : summary
    ? summary.err > 0
      ? {
          badge: 'CONCLUÍDO COM ERROS',
          tone: 'border-rose-500/50 bg-rose-950/25',
          badgeTone: 'bg-rose-600 text-white',
          text: `Execução finalizada com ${summary.err} falha(s) e ${summary.warn} alerta(s).`,
        }
      : summary.warn > 0 || summary.threats.length > 0 || summary.suspicious.length > 0
      ? {
          badge: 'ATENÇÃO / REVISAR',
          tone: 'border-amber-500/50 bg-amber-950/25',
          badgeTone: 'bg-amber-600 text-white',
          text: `${summary.ok} tarefa(s) OK • ${summary.warn} aviso(s), ${summary.threats.length} ameaça(s) e ${summary.suspicious.length} indício(s).`,
        }
      : {
          badge: '100% CONCLUÍDO',
          tone: 'border-emerald-500/50 bg-emerald-950/25',
          badgeTone: 'bg-emerald-600 text-white',
          text: `Todas as ${summary.stepDone || summary.ok} etapas concluídas sem alertas (${summary.freedMb.toFixed(2)} MB liberados).`,
        }
    : {
        badge: 'AGUARDANDO',
        tone: 'border-zinc-700 bg-[#111113]',
        badgeTone: 'bg-zinc-700 text-zinc-100',
        text: 'Selecione um preset ou marque os procedimentos desejados e clique em Executar.',
      };

  const canExecute = isAdmin && policyAllowed && agentSupported && !isRunningOpt && !dispatching && selectedIds.length > 0;

  return (
    <div
      id="remote-tabpanel-optimize"
      role="tabpanel"
      aria-labelledby="remote-tab-optimize"
      className="flex-1 p-4 md:p-5 space-y-4 bg-[#09090b]"
    >
      {/* Avisos de Permissao / Politica / Versao do Agente */}
      {!isAdmin && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/35 text-amber-200 text-xs flex items-center gap-2.5">
          <ShieldAlert className="w-4 h-4 shrink-0 text-amber-400" />
          <span>
            Apenas <strong>Proprietários e Administradores</strong> podem executar a suite de otimização remota como SYSTEM.
          </span>
        </div>
      )}

      {isAdmin && !policyAllowed && (
        <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/35 text-rose-200 text-xs flex items-center gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
          <span>
            O comando <strong>optimize_device</strong> está desativado na aba <em>Políticas do Agente</em>. Libere-o antes de executar.
          </span>
        </div>
      )}

      {isAdmin && !agentSupported && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/35 text-amber-100 text-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <ArrowUpCircle className="w-4 h-4 shrink-0 text-amber-400" />
            <span>
              Esta estação está no <strong>NexusAgent {currentAgentVer ? `v${currentAgentVer}` : 'antigo'}</strong>. Atualize para{' '}
              <strong>v{OPTIMIZE_DEVICE_MIN_VERSION}+</strong> para habilitar os 25 módulos de otimização e Blue Team.
            </span>
          </div>
          {onUpdateAgent && (
            <button
              type="button"
              onClick={onUpdateAgent}
              disabled={updatingAgent}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[44px] rounded-xl bg-brand hover:bg-brand-dark text-brand-fg font-bold text-xs transition-colors disabled:opacity-50"
            >
              {updatingAgent ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <ArrowUpCircle className="w-3.5 h-3.5" />}
              Atualizar para v{AGENT_VERSION}
            </button>
          )}
        </div>
      )}

      {/* Barra de Presets 1-Clique + Acoes de Selecao */}
      <div className="p-3.5 rounded-xl bg-[#111113] border border-zinc-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-black text-[#fafafa] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-sky-400" />
              Suite de Otimização, Higiene &amp; Blue Team (25 Módulos)
            </h3>
            <p className="text-xs text-zinc-400 mt-0.5">
              Execução segura pelo serviço SYSTEM sobre todos os perfis de usuário, com medição real em disco e trilha auditada.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={resetDefault}
              disabled={isRunningOpt}
              className="px-2.5 py-1.5 min-h-[36px] rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-semibold transition-colors disabled:opacity-40"
            >
              Padrão V6
            </button>
            <button
              type="button"
              onClick={selectAll}
              disabled={isRunningOpt}
              className="px-2.5 py-1.5 min-h-[36px] rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-semibold inline-flex items-center gap-1 transition-colors disabled:opacity-40"
            >
              <CheckSquare className="w-3.5 h-3.5 text-sky-400" />
              Marcar Todos
            </button>
            <button
              type="button"
              onClick={clearAll}
              disabled={isRunningOpt}
              className="px-2.5 py-1.5 min-h-[36px] rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs font-semibold inline-flex items-center gap-1 transition-colors disabled:opacity-40"
            >
              <Square className="w-3.5 h-3.5" />
              Desmarcar
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-400 mr-1">Presets:</span>
          {OPTIMIZATION_PRESETS.map((preset) => {
            const active = activePreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                disabled={isRunningOpt}
                title={preset.description}
                onClick={() => applyPreset(preset.id)}
                className={`px-3 py-1.5 min-h-[36px] rounded-lg border text-xs font-bold transition-colors disabled:opacity-40 ${
                  active
                    ? 'bg-sky-500/20 border-sky-400 text-sky-200'
                    : 'bg-zinc-900 border-zinc-700 text-zinc-300 hover:border-zinc-500 hover:text-white'
                }`}
              >
                {preset.label} ({preset.modules.length})
              </button>
            );
          })}
        </div>
      </div>

      {/* Sub-abas das 4 Categorias */}
      <div className="rounded-xl bg-[#111113] border border-zinc-800 overflow-hidden">
        <div
          role="tablist"
          aria-label="Categorias de otimização"
          className="flex items-center gap-1 px-3 pt-2 bg-zinc-900/80 border-b border-zinc-800 overflow-x-auto no-scrollbar"
        >
          {OPTIMIZATION_CATEGORIES.map((cat) => {
            const Icon = CATEGORY_ICON[cat.id] || Sparkles;
            const counts = selectedByCategory[cat.id] || { selected: 0, total: 0 };
            const active = activeCat === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveCat(cat.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 min-h-[44px] text-xs font-bold border-b-2 whitespace-nowrap transition-colors ${
                  active
                    ? 'border-sky-400 text-sky-300 bg-[#111113] rounded-t-lg'
                    : 'border-transparent text-zinc-400 hover:text-zinc-100'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{cat.label}</span>
                <span
                  className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono tabular-nums ${
                    counts.selected > 0
                      ? 'bg-sky-500/20 text-sky-300'
                      : 'bg-zinc-800 text-zinc-500'
                  }`}
                >
                  {counts.selected}/{counts.total}
                </span>
              </button>
            );
          })}
        </div>

        <div className="p-4">
          <div className={`grid grid-cols-1 ${categoryGroups.length > 1 ? 'lg:grid-cols-2' : ''} gap-4`}>
            {categoryGroups.map(([groupTitle, mods]) => (
              <div
                key={groupTitle}
                className="p-4 rounded-xl bg-zinc-950/70 border border-zinc-800/90 space-y-2.5"
              >
                <h4 className="text-xs font-black uppercase tracking-wider text-sky-400 mb-2">
                  {groupTitle}
                </h4>

                {mods.map((mod) => {
                  const checked = Boolean(options[mod.id]);
                  return (
                    <div key={mod.id} className="space-y-1.5">
                      <label className="flex items-start gap-2.5 cursor-pointer group">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isRunningOpt}
                          onChange={() => toggleModule(mod.id)}
                          className="mt-0.5 h-4 w-4 rounded border-zinc-600 bg-zinc-900 text-sky-500 focus:ring-2 focus:ring-sky-500"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`text-xs font-semibold leading-snug ${
                                checked ? 'text-[#fafafa]' : 'text-zinc-300 group-hover:text-white'
                              }`}
                            >
                              {mod.label}
                            </span>
                            {mod.heavy && (
                              <span className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-500/30 text-[10px] font-bold text-violet-300">
                                Demorado
                              </span>
                            )}
                            {mod.risk === 'high' && (
                              <span className="px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/30 text-[10px] font-bold text-rose-300">
                                Crítico
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-zinc-500 leading-relaxed mt-0.5">
                            {mod.description}
                          </p>
                        </div>
                      </label>

                      {/* Opcao extra: fechar navegadores antes da limpeza */}
                      {mod.id === 'browsers' && checked && (
                        <label className="ml-6 flex items-center gap-2 text-[11px] text-amber-300/90 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(options.closeBrowsers)}
                            disabled={isRunningOpt}
                            onChange={(e) =>
                              setOptions((prev) => ({ ...prev, closeBrowsers: e.target.checked }))
                            }
                            className="h-3.5 w-3.5 rounded border-amber-500/50 bg-zinc-900 text-amber-500"
                          />
                          <span>Fechar Chrome/Edge/Brave/Firefox antes de limpar (libera mais MB, fecha abas abertas)</span>
                        </label>
                      )}

                      {/* Opcao extra: tipo de varredura do Windows Defender */}
                      {mod.id === 'defender' && checked && (
                        <div className="ml-6 flex flex-wrap items-center gap-4 text-xs text-zinc-300">
                          <label className="inline-flex items-center gap-1.5 cursor-pointer">
                            <input
                              type="radio"
                              name="defenderScanType"
                              value="quick"
                              disabled={isRunningOpt}
                              checked={options.scanType !== 'full'}
                              onChange={() => setOptions((prev) => ({ ...prev, scanType: 'quick' }))}
                            />
                            <span>Varredura Rápida (QuickScan)</span>
                          </label>
                          <label className="inline-flex items-center gap-1.5 cursor-pointer">
                            <input
                              type="radio"
                              name="defenderScanType"
                              value="full"
                              disabled={isRunningOpt}
                              checked={options.scanType === 'full'}
                              onChange={() => setOptions((prev) => ({ ...prev, scanType: 'full' }))}
                            />
                            <span>Varredura Completa (FullScan · Demorada)</span>
                          </label>
                        </div>
                      )}

                      {/* Parametros de analise de disco */}
                      {mod.id === 'scanBig' && (
                        <div className="ml-6 pt-2 grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <div>
                            <label htmlFor="opt-scan-path" className="block text-[11px] font-bold text-zinc-400 mb-1">
                              Diretório Alvo
                            </label>
                            <input
                              id="opt-scan-path"
                              type="text"
                              value={options.scanPath}
                              disabled={isRunningOpt}
                              onChange={(e) => setOptions((prev) => ({ ...prev, scanPath: e.target.value }))}
                              placeholder="C:\"
                              className="w-full px-3 py-2 min-h-[40px] rounded-lg bg-zinc-900 border border-zinc-700 text-xs font-mono text-[#fafafa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
                            />
                          </div>
                          <div>
                            <label htmlFor="opt-min-mb" className="block text-[11px] font-bold text-zinc-400 mb-1">
                              Mínimo (MB)
                            </label>
                            <input
                              id="opt-min-mb"
                              type="number"
                              min={10}
                              max={100000}
                              value={options.minMB}
                              disabled={isRunningOpt}
                              onChange={(e) => setOptions((prev) => ({ ...prev, minMB: Number(e.target.value) || 500 }))}
                              className="w-full px-3 py-2 min-h-[40px] rounded-lg bg-zinc-900 border border-zinc-700 text-xs font-mono text-[#fafafa] tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
                            />
                          </div>
                          <div>
                            <label htmlFor="opt-top-n" className="block text-[11px] font-bold text-zinc-400 mb-1">
                              Top Itens
                            </label>
                            <input
                              id="opt-top-n"
                              type="number"
                              min={1}
                              max={100}
                              value={options.topN}
                              disabled={isRunningOpt}
                              onChange={(e) => setOptions((prev) => ({ ...prev, topN: Number(e.target.value) || 15 }))}
                              className="w-full px-3 py-2 min-h-[40px] rounded-lg bg-zinc-900 border border-zinc-700 text-xs font-mono text-[#fafafa] tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Banner de Status + Botao de Execucao */}
      <div className={`p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${bannerState.tone}`}>
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <span className={`px-2.5 py-1 rounded-md text-[11px] font-black tracking-wide shrink-0 ${bannerState.badgeTone}`}>
            {bannerState.badge}
          </span>
          <p className="text-xs font-semibold text-zinc-100 truncate">{bannerState.text}</p>
        </div>

        <button
          type="button"
          onClick={handleExecute}
          disabled={!canExecute}
          className="inline-flex items-center gap-2 px-5 py-2.5 min-h-[44px] rounded-xl bg-brand hover:bg-brand-dark disabled:opacity-45 disabled:cursor-not-allowed text-brand-fg font-black text-xs shadow-md transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        >
          {isRunningOpt || dispatching ? (
            <RefreshCw className="w-4 h-4 animate-spin" />
          ) : (
            <Play className="w-4 h-4 fill-current" />
          )}
          <span>
            {isRunningOpt
              ? `Executando… (${formatTimer(elapsedSec)})`
              : `Executar Procedimentos (${selectedIds.length})`}
          </span>
        </button>
      </div>

      {!online && agentSupported && isAdmin && (
        <p className="text-[11px] text-amber-300/90 px-1">
          Estação em standby no momento: o comando ficará enfileirado e será executado assim que o agente voltar online (ou acorde-a na aba Ações).
        </p>
      )}

      {/* HUD de 5 KPIs em Tempo Real */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
        <div className="p-3 rounded-xl bg-[#111113] border border-zinc-800">
          <span className="block text-[10px] font-bold uppercase text-zinc-400">Duração / Etapas</span>
          <strong className="block mt-1 text-lg font-black font-mono tabular-nums text-sky-400">
            {isRunningOpt
              ? formatTimer(elapsedSec)
              : summary
              ? `${summary.durationSec}s · ${summary.stepDone}/${summary.stepTotal}`
              : '—'}
          </strong>
        </div>

        <div className="p-3 rounded-xl bg-[#111113] border border-emerald-900/60">
          <span className="block text-[10px] font-bold uppercase text-emerald-300/80">Tarefas OK</span>
          <strong className="block mt-1 text-lg font-black font-mono tabular-nums text-emerald-400">
            {summary ? summary.ok : 0}
          </strong>
        </div>

        <div className="p-3 rounded-xl bg-[#111113] border border-amber-900/60">
          <span className="block text-[10px] font-bold uppercase text-amber-300/80">Alertas / Indícios</span>
          <strong className="block mt-1 text-lg font-black font-mono tabular-nums text-amber-400">
            {summary ? summary.warn : 0}
          </strong>
        </div>

        <div className="p-3 rounded-xl bg-[#111113] border border-rose-900/60">
          <span className="block text-[10px] font-bold uppercase text-rose-300/80">Falhas / Erros</span>
          <strong className="block mt-1 text-lg font-black font-mono tabular-nums text-rose-400">
            {summary ? summary.err : 0}
          </strong>
        </div>

        <div className="p-3 rounded-xl bg-[#111113] border border-sky-900/60 col-span-2 sm:col-span-1">
          <span className="block text-[10px] font-bold uppercase text-sky-300/80">Espaço Liberado</span>
          <strong className="block mt-1 text-lg font-black font-mono tabular-nums text-sky-400">
            {summary ? `${summary.freedMb.toFixed(2)} MB` : '0.00 MB'}
          </strong>
        </div>
      </div>

      {/* Achados Estruturados (Defender / Heuristica / Arquivos Grandes) */}
      {summary && (summary.threats.length > 0 || summary.suspicious.length > 0 || summary.bigItems.length > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          {summary.threats.length > 0 && (
            <div className="p-3.5 rounded-xl bg-rose-950/20 border border-rose-900/50 space-y-2">
              <h4 className="text-xs font-black uppercase text-rose-300 flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4" />
                Ameaças Defender ({summary.threats.length})
              </h4>
              <ul className="space-y-1.5 max-h-40 overflow-y-auto text-[11px]">
                {summary.threats.map((t, i) => (
                  <li key={`${t.nome}-${i}`} className="p-2 rounded-lg bg-zinc-950/80 border border-rose-900/40">
                    <div className="font-bold text-rose-200">{t.nome || t.name}</div>
                    <div className="text-zinc-400 break-all">{t.recurso || t.resource}</div>
                    {t.data && <div className="text-[10px] text-zinc-500 font-mono">{t.data}</div>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {summary.suspicious.length > 0 && (
            <div className="p-3.5 rounded-xl bg-amber-950/20 border border-amber-900/50 space-y-2">
              <h4 className="text-xs font-black uppercase text-amber-300 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" />
                Triagem Heurística ({summary.suspicious.length})
              </h4>
              <ul className="space-y-1.5 max-h-40 overflow-y-auto text-[11px]">
                {summary.suspicious.map((s, i) => (
                  <li key={`${s.processo}-${s.pid}-${i}`} className="p-2 rounded-lg bg-zinc-950/80 border border-amber-900/40">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-amber-200 truncate">
                        {s.processo} {s.pid ? `(PID ${s.pid})` : ''}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-mono text-[10px] uppercase">
                        {s.severidade || 'media'}
                      </span>
                    </div>
                    <div className="text-zinc-300">{s.motivo}</div>
                    {s.caminho && <div className="text-zinc-500 font-mono text-[10px] break-all">{s.caminho}</div>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {summary.bigItems.length > 0 && (
            <div className="p-3.5 rounded-xl bg-sky-950/20 border border-sky-900/50 space-y-2">
              <h4 className="text-xs font-black uppercase text-sky-300 flex items-center gap-1.5">
                <HardDrive className="w-4 h-4" />
                Arquivos Volumosos ({summary.bigItems.length})
              </h4>
              <ul className="space-y-1.5 max-h-40 overflow-y-auto text-[11px]">
                {summary.bigItems.map((b, i) => (
                  <li key={`${b.caminho}-${i}`} className="p-2 rounded-lg bg-zinc-950/80 border border-sky-900/40">
                    <div className="font-mono font-bold text-sky-300 tabular-nums">{b.tamanho_mb} MB</div>
                    <div className="text-zinc-400 font-mono text-[10px] break-all">{b.caminho}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Console de Telemetria Colorido + Botoes de Exportacao */}
      <div className="rounded-xl bg-[#04070E] border border-zinc-800 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-zinc-900/80 border-b border-zinc-800">
          <div className="flex items-center gap-2 text-xs font-bold text-zinc-300">
            <CheckCircle2 className="w-4 h-4 text-sky-400" />
            <span>CONSOLE DE TELEMETRIA E AUDITORIA</span>
            {latestOptResult?.completedAt && (
              <span className="text-[11px] font-mono text-zinc-500">
                • {new Date(latestOptResult.completedAt).toLocaleString('pt-BR')}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={!parsedResult}
              onClick={handleCopyLog}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 min-h-[34px] rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-bold disabled:opacity-40 transition-colors"
            >
              <Copy className="w-3.5 h-3.5" />
              Copiar Log
            </button>
            <button
              type="button"
              disabled={!parsedResult}
              onClick={handleExportJson}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 min-h-[34px] rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/35 text-emerald-300 text-[11px] font-bold disabled:opacity-40 transition-colors"
            >
              <FileJson className="w-3.5 h-3.5" />
              Exportar JSON
            </button>
            <button
              type="button"
              disabled={!parsedResult}
              onClick={handleExportHtml}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 min-h-[34px] rounded-lg bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/35 text-sky-300 text-[11px] font-bold disabled:opacity-40 transition-colors"
            >
              <FileCode2 className="w-3.5 h-3.5" />
              <Download className="w-3 h-3" />
              Exportar HTML
            </button>
          </div>
        </div>

        <div className="p-3.5 max-h-72 overflow-y-auto font-mono text-xs leading-relaxed space-y-0.5">
          {!parsedResult || parsedResult.lines.length === 0 ? (
            <p className="text-zinc-500">
              Nenhuma rotina de otimização executada nesta estação ainda. Selecione os módulos nas abas acima e clique em Executar Procedimentos.
            </p>
          ) : (
            parsedResult.lines.map((line, idx) => (
              <div key={idx} className={`whitespace-pre-wrap break-words ${LOG_LEVEL_CLASS[line.level] || 'text-zinc-300'}`}>
                {line.raw}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
