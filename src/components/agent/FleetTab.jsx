// src/components/agent/FleetTab.jsx
import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpCircle,
  Download,
  GitMerge,
  Monitor,
  Play,
  Search,
  ShieldAlert,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { useConfirm } from '../ConfirmDialog';
import { AGENT_VERSION, agentHealth, ALERT_LABELS, isAgentOutdated } from '../../utils/agentInventory';
import { isRetired } from '../../utils/assetStatus';
import { can } from '../../utils/permissions';
import {
  assignLiveDevicesToAssets,
  detectDuplicateAgentAssets,
  detectDuplicateLiveDevices,
  dispatchAgentUpdate,
  dispatchBatchAgentUpdate,
  dispatchWakeDevice,
  extractDeviceMacs,
  formatAccessId,
  isDeviceOnline,
  reconcileDuplicateAgentAssets,
  revokeAgentDevice,
  unifyAgentDevices,
} from '../../services/rmmService';

const AGENT_TYPES = new Set(['Computador', 'Notebook', 'Servidor', 'Desktop', 'All-in-One']);

const FILTERS = [
  { id: 'todas', label: 'Todas' },
  { id: 'online-agora', label: 'Online Ao Vivo' },
  { id: 'desatualizados', label: 'Desatualizados' },
  { id: 'alertas', label: 'Com alertas' },
  { id: 'criticos', label: 'Críticos' },
  { id: 'sem-comunicacao', label: 'Sem comunicação' },
  { id: 'sem-agente', label: 'Sem agente' },
];

const norm = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

const csvCell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;

/**
 * Visao de gestor da frota + Console de Acesso Remoto (NexusDesk), Atualizacao OTA e Telemetria RMM.
 */
const FleetTab = ({
  assets = [],
  liveDevices = [],
  staleDays = 7,
  tenantId = '',
  currentUser = null,
  onOpenRemote,
}) => {
  const confirm = useConfirm();
  const [filter, setFilter] = useState('todas');
  const [alertCode, setAlertCode] = useState('');
  const [search, setSearch] = useState('');
  const [quickConnectInput, setQuickConnectInput] = useState('');
  const [updatingKey, setUpdatingKey] = useState('');
  const [wakingKey, setWakingKey] = useState('');
  const [batchUpdating, setBatchUpdating] = useState(false);
  const [unifyingDuplicates, setUnifyingDuplicates] = useState(false);
  const [reconcilingAssets, setReconcilingAssets] = useState(false);
  const [removingKey, setRemovingKey] = useState('');

  const canManageAgents = can(currentUser, 'agent:manage');
  const active = useMemo(() => assets.filter((a) => !isRetired(a.status) || a.agent), [assets]);

  // Atribuicao exclusiva 1-para-1: garante que o mesmo agente (ex.: 458 346 018) nunca apareca em 2 ativos
  const assignedLiveByAssetId = useMemo(
    () => assignLiveDevicesToAssets(active, liveDevices),
    [active, liveDevices]
  );

  // Detecta ativos duplicados criados antes (ex.: SHL-BEL-CPU-001 com hostname SHL-ANA-NTB-005)
  const duplicateAssetPairs = useMemo(
    () => detectDuplicateAgentAssets(active, liveDevices),
    [active, liveDevices]
  );

  // Detecta matrículas duplicadas/antigas (ex.: máquina formatada que gerou novo deviceKey)
  const duplicateGroups = useMemo(
    () => detectDuplicateLiveDevices(active, liveDevices),
    [active, liveDevices]
  );

  const supersededDeviceKeys = useMemo(() => {
    const keys = new Set();
    duplicateGroups.forEach((g) => {
      (g.supersededDevices || []).forEach((d) => {
        if (d?.deviceKey) keys.add(d.deviceKey);
      });
    });
    return keys;
  }, [duplicateGroups]);

  const totalSupersededCount = supersededDeviceKeys.size;

  // Combina os ativos com agente e os dispositivos que ja estao transmitindo via NexusAgent.exe
  const managed = useMemo(() => {
    const matchedDeviceKeys = new Set();
    const list = active
      .filter((a) => a.agent || assignedLiveByAssetId.has(a.id))
      .map((a) => {
        const live = assignedLiveByAssetId.get(a.id) || null;
        if (live?.deviceKey) matchedDeviceKeys.add(live.deviceKey);
        const onlineNow = isDeviceOnline(live);
        const accessId = formatAccessId(live || a.agent?.deviceKey || a.serialNumber || a.internalId);
        const agentVersion = live?.agentVersion || a.agent?.version || '';
        const outdated = Boolean(live?.deviceKey || a.agent?.deviceKey) && isAgentOutdated(agentVersion);
        return {
          ...a,
          liveDevice: live,
          onlineNow,
          accessId,
          agentVersion,
          outdated,
          health: agentHealth(a, { staleDays }),
        };
      });

    // Dispositivos que acabaram de rodar o NexusAgent.exe e ainda nao estao na colecao de ativos
    // (ocultando matrículas antigas substituídas pós-formatação para não duplicar linhas)
    liveDevices.forEach((dev) => {
      if (!dev?.deviceKey) return;
      if (matchedDeviceKeys.has(dev.deviceKey) || supersededDeviceKeys.has(dev.deviceKey)) return;
      const onlineNow = isDeviceOnline(dev);
      const agentVersion = dev.agentVersion || '';
      const outdated = Boolean(dev.deviceKey) && isAgentOutdated(agentVersion);
      list.unshift({
        id: `live-${dev.deviceKey}`,
        isStandaloneLive: true,
        internalId: dev.internalId || dev.hostname || 'NOVO-PC',
        model: dev.osCaption || 'Windows Workstation',
        location: 'Conectado via NexusAgent.exe',
        assignedTo: dev.loggedUser || '—',
        liveDevice: dev,
        onlineNow,
        accessId: formatAccessId(dev),
        agentVersion,
        outdated,
        agent: {
          hostname: dev.hostname,
          loggedUser: dev.loggedUser,
          ip: dev.ipAddress,
          os: dev.osCaption,
          deviceKey: dev.deviceKey,
          version: agentVersion,
          alerts: [],
        },
        health: { state: 'online', days: 0, seen: new Date() },
      });
    });

    return list;
  }, [active, assignedLiveByAssetId, liveDevices, staleDays, supersededDeviceKeys]);

  const outdatedItems = useMemo(
    () => managed.filter((a) => a.outdated && (a.liveDevice?.deviceKey || a.agent?.deviceKey)),
    [managed]
  );

  const uncovered = useMemo(
    () => active.filter((a) => !a.agent && !assignedLiveByAssetId.has(a.id) && !isRetired(a.status) && AGENT_TYPES.has(a.type)),
    [active, assignedLiveByAssetId]
  );

  const alertCounts = useMemo(() => {
    const counts = {};
    managed.forEach((a) =>
      (a.agent?.alerts || []).forEach((al) => {
        counts[al.code] = (counts[al.code] || 0) + 1;
      })
    );
    return Object.entries(counts).sort((a, b) => b[1] - a[1]);
  }, [managed]);

  const rows = useMemo(() => {
    const q = norm(search.trim());
    const base = filter === 'sem-agente' ? uncovered : managed;
    return base.filter((a) => {
      const alerts = a.agent?.alerts || [];
      if (filter === 'online-agora' && !a.onlineNow) return false;
      if (filter === 'desatualizados' && !a.outdated) return false;
      if (filter === 'alertas' && !alerts.length) return false;
      if (filter === 'criticos' && !alerts.some((al) => al.level === 'high')) return false;
      if (filter === 'sem-comunicacao' && a.health?.state !== 'stale') return false;
      if (alertCode && !alerts.some((al) => al.code === alertCode)) return false;
      if (!q) return true;
      return norm(
        [
          a.internalId,
          a.accessId,
          a.accessId?.replace(/\s+/g, ''),
          a.model,
          a.liveDevice?.hostname,
          a.agent?.hostname,
          a.liveDevice?.loggedUser,
          a.agent?.loggedUser,
          a.assignedTo,
          a.location,
          a.liveDevice?.ipAddress,
          a.agent?.ip,
          a.agentVersion,
        ].join(' ')
      ).includes(q);
    });
  }, [filter, alertCode, search, managed, uncovered]);

  const handleQuickConnect = (e) => {
    e.preventDefault();
    const raw = quickConnectInput.trim();
    if (!raw) return;
    const digitsOnly = raw.replace(/\s+/g, '').toLowerCase();
    const target = managed.find(
      (item) =>
        norm(item.accessId).replace(/\s+/g, '') === digitsOnly ||
        norm(item.internalId) === digitsOnly ||
        norm(item.agent?.hostname) === digitsOnly ||
        norm(item.agent?.ip) === digitsOnly
    );
    if (!target) {
      toast.error(`Nenhuma máquina encontrada com o ID NexusDesk ou patrimônio "${raw}".`);
      return;
    }
    const dev =
      target.liveDevice || {
        deviceKey: target.agent?.deviceKey || target.serialNumber || target.internalId,
        accessId: target.accessId,
        hostname: target.agent?.hostname || target.internalId,
        internalId: target.internalId,
        loggedUser: target.agent?.loggedUser || target.assignedTo,
        ipAddress: target.agent?.ip,
        osCaption: target.agent?.os,
        agentVersion: target.agentVersion,
      };
    onOpenRemote?.(dev, target, 'screen');
  };

  const handleSingleUpdate = async (item) => {
    const deviceKey = item.liveDevice?.deviceKey || item.agent?.deviceKey;
    if (!tenantId || !deviceKey) {
      toast.error('Esta máquina ainda não possui matrícula ativa do NexusAgent.exe para atualização remota.');
      return;
    }
    const host = item.agent?.hostname || item.internalId;
    const ok = await confirm({
      title: `Atualizar Agente em ${host} para v${AGENT_VERSION}?`,
      message: `O comando OTA será enviado para ${host}. A máquina baixará o pacote oficial v${AGENT_VERSION} e reiniciará o serviço NexusITAMAgent automaticamente mantendo sua matrícula.`,
      confirmLabel: `Atualizar p/ v${AGENT_VERSION}`,
    });
    if (!ok) return;
    setUpdatingKey(deviceKey);
    try {
      await dispatchAgentUpdate({
        tenantId,
        deviceKey,
        hostname: host,
        targetVersion: AGENT_VERSION,
        agentVersion: item.liveDevice?.agentVersion || item.agentVersion || '',
        user: currentUser,
      });
      toast.success(`Atualização v${AGENT_VERSION} enviada para ${host}!`);
    } catch (e) {
      toast.error(e?.message || 'Erro ao enviar atualização para a máquina.');
    } finally {
      setUpdatingKey('');
    }
  };

  const handleWakeMachine = async (item, devicePayload) => {
    const key = item.liveDevice?.deviceKey || item.agent?.deviceKey || item.id;
    if (!tenantId) return;
    setWakingKey(key);
    try {
      const res = await dispatchWakeDevice({
        tenantId,
        targetDevice: item.liveDevice || devicePayload,
        targetAsset: item,
        liveDevices,
        assets,
        user: currentUser,
        holdMinutes: 15,
      });
      if (res.mode === 'wake_lan') {
        const peerNames = res.relayedBy.map((p) => p.hostname).join(', ');
        toast.success(
          `Wake-on-LAN enviado para ${res.targetHostname} via ${peerNames}${res.sameSubnet ? ' (mesma sub-rede)' : ''}. Aguarde 15–30s para a máquina subir.`
        );
      } else if (res.mode === 'wake_display') {
        toast.success(`Tela despertada e ${res.targetHostname} mantido acordado por ${res.holdMinutes} min.`);
      } else {
        toast.info(
          `Sinal de atenção enviado para ${res.targetHostname}. Atualize para v${AGENT_VERSION} para despertar tela automaticamente.`
        );
      }
    } catch (e) {
      toast.error(e?.message || 'Não foi possível acordar a máquina.');
    } finally {
      setWakingKey('');
    }
  };

  const handleBatchUpdate = async () => {
    if (!tenantId || !outdatedItems.length) return;
    const ok = await confirm({
      title: `Atualizar ${outdatedItems.length} máquina(s) para v${AGENT_VERSION}?`,
      message: `Todas as ${outdatedItems.length} máquinas com versão anterior receberão o comando OTA assinado para atualizar silenciosamente para o NexusAgent v${AGENT_VERSION} (com NexusDesk).`,
      confirmLabel: `Atualizar ${outdatedItems.length} máquina(s)`,
    });
    if (!ok) return;
    setBatchUpdating(true);
    try {
      const devicesToUpdate = outdatedItems.map((a) => ({
        deviceKey: a.liveDevice?.deviceKey || a.agent?.deviceKey,
        hostname: a.agent?.hostname || a.internalId,
      }));
      const res = await dispatchBatchAgentUpdate({
        tenantId,
        devices: devicesToUpdate,
        targetVersion: AGENT_VERSION,
        user: currentUser,
      });
      if (res.updated > 0) {
        toast.success(`Comando de atualização v${AGENT_VERSION} enviado para ${res.updated} máquina(s)!`);
      }
      if (res.failed > 0) {
        toast.warning(`${res.failed} máquina(s) não puderam receber o comando.`);
      }
    } catch (e) {
      toast.error(e?.message || 'Falha na atualização em lote.');
    } finally {
      setBatchUpdating(false);
    }
  };

  const handleReconcileDuplicateAssets = async () => {
    if (!tenantId || !duplicateAssetPairs.length) return;
    const summaryList = duplicateAssetPairs
      .map((p) => `${p.duplicateAsset.internalId || p.duplicateAsset.id} → ${p.primaryAsset.internalId}`)
      .join(', ');
    const ok = await confirm({
      title: `Unificar ${duplicateAssetPairs.length} ativo(s) duplicado(s)?`,
      message: `Os dados de hardware, serial e inventário de ${summaryList} serão transferidos para o patrimônio correto e os cadastros duplicados serão removidos.`,
      confirmLabel: 'Unificar e corrigir',
    });
    if (!ok) return;
    setReconcilingAssets(true);
    try {
      const res = await reconcileDuplicateAgentAssets({
        tenantId,
        duplicates: duplicateAssetPairs,
        user: currentUser,
      });
      toast.success(`${res.merged} vínculo(s) corrigido(s) e ${res.deleted} duplicata(s) removida(s)!`);
    } catch (e) {
      toast.error(e?.message || 'Não foi possível unificar os ativos duplicados.');
    } finally {
      setReconcilingAssets(false);
    }
  };

  const handleUnifyDuplicates = async () => {
    if (!tenantId || !duplicateGroups.length) return;
    const summaryText = duplicateGroups
      .map((g) => {
        const name = g.targetAsset?.internalId || g.primaryDevice?.hostname || 'Equipamento';
        const activeId = formatAccessId(g.primaryDevice);
        const oldIds = (g.supersededDevices || []).map((d) => formatAccessId(d)).join(', ');
        return `${name}: manter ${activeId} e remover matrícula(s) antiga(s) ${oldIds}`;
      })
      .join(' · ');

    const ok = await confirm({
      title: `Unificar e limpar ${totalSupersededCount} matrícula(s) antiga(s)?`,
      message: `O cadastro patrimonial permanecerá vinculado à matrícula ativa mais recente e o(s) registro(s) órfão(s) anterior(es) à formatação serão removidos do RMM (${summaryText}).`,
      confirmLabel: 'Unificar e Limpar',
    });
    if (!ok) return;
    setUnifyingDuplicates(true);
    try {
      const res = await unifyAgentDevices({
        tenantId,
        groups: duplicateGroups,
        user: currentUser,
      });
      toast.success(
        `Unificação concluída: ${res.removedDevices} matrícula(s) antiga(s) removida(s) com sucesso!`
      );
    } catch (e) {
      toast.error(e?.message || 'Erro ao unificar matrículas antigas.');
    } finally {
      setUnifyingDuplicates(false);
    }
  };

  const handleRemoveOfflineRegistration = async (item) => {
    const deviceKey = item.liveDevice?.deviceKey || item.agent?.deviceKey;
    if (!tenantId || !deviceKey) return;
    const host = item.agent?.hostname || item.internalId;
    const accessId = item.accessId;
    const ok = await confirm({
      title: `Remover matrícula RMM inativa de ${host}?`,
      message: `A matrícula RMM ${accessId} está sem sinal em tempo real e será removida da lista de conexões (o cadastro patrimonial do ativo não será excluído). Se a máquina for ligada novamente, basta reconectar o agente.`,
      danger: true,
      confirmLabel: 'Remover matrícula',
    });
    if (!ok) return;
    setRemovingKey(deviceKey);
    try {
      await revokeAgentDevice({
        tenantId,
        deviceKey,
        hostname: host,
        detail: `Matrícula inativa ${accessId} removida manualmente da frota`,
        deleteRecord: true,
        user: currentUser,
      });
      toast.success(`Matrícula ${accessId} (${host}) removida da frota.`);
    } catch (e) {
      toast.error(e?.message || 'Erro ao remover matrícula.');
    } finally {
      setRemovingKey('');
    }
  };

  const exportCsv = () => {
    const header = [
      'Patrimônio',
      'ID NexusDesk',
      'Versão Agente',
      'Hostname',
      'Modelo',
      'Local',
      'Responsável',
      'Usuário logado',
      'IP',
      'Sistema',
      'Última coleta',
      'Situação',
      'Alertas',
    ];
    const lines = managed.map((a) =>
      [
        a.internalId,
        a.accessId,
        a.agentVersion ? `v${a.agentVersion}` : '',
        a.agent?.hostname,
        a.model,
        a.location,
        a.assignedTo,
        a.agent?.loggedUser,
        a.agent?.ip,
        a.agent?.os,
        a.health.seen ? a.health.seen.toLocaleString('pt-BR') : '',
        a.onlineNow ? 'Online Ao Vivo' : a.health.state === 'stale' ? `Sem comunicação há ${a.health.days} dias` : 'Comunicando',
        (a.agent?.alerts || []).map((al) => al.message).join(' | '),
      ]
        .map(csvCell)
        .join(';')
    );
    const blob = new Blob([`\uFEFF${[header.map(csvCell).join(';'), ...lines].join('\r\n')}`], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `frota-nexusdesk-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <div className="space-y-4">
      {/* Barra de Conexao Rapida NexusDesk */}
      <form
        onSubmit={handleQuickConnect}
        className="bg-[#111113] text-[#fafafa] rounded-xl p-4 border border-zinc-800 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3"
      >
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-brand/20 border border-brand/30 flex items-center justify-center text-brand-aa shrink-0">
            <Monitor size={18} aria-hidden="true" />
          </div>
          <div>
            <h2 className="font-bold text-xs sm:text-sm tracking-tight text-[#fafafa]">
              NexusDesk — Acesso Remoto Direto (Desktop & Mobile)
            </h2>
            <p className="text-xs text-zinc-400">
              Digite o <strong>ID NexusDesk de 9 dígitos</strong>, patrimônio ou IP da máquina para assumir o controle remoto.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor="fleet-quick-connect" className="sr-only">
            ID NexusDesk, patrimônio ou IP da máquina
          </label>
          <input
            id="fleet-quick-connect"
            name="quickConnect"
            type="text"
            value={quickConnectInput}
            onChange={(e) => setQuickConnectInput(e.target.value)}
            placeholder="Ex: 842 910 305 ou NTB-001"
            className="w-full md:w-72 min-h-[44px] px-3 py-2 rounded-lg bg-[#09090b] border border-zinc-800 font-mono text-xs text-[#fafafa] placeholder-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          />
          <button
            type="submit"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-4 py-2 rounded-lg bg-brand hover:bg-brand-dark text-brand-fg font-semibold text-xs whitespace-nowrap transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand shadow-sm"
          >
            <Play size={13} aria-hidden="true" /> Conectar
          </button>
        </div>
      </form>

      {/* Banner de Unificacao de Ativos Duplicados (ex.: SHL-BEL-CPU-001 -> SHL-ANA-NTB-005) */}
      {canManageAgents && duplicateAssetPairs.length > 0 && (
        <div className="p-3.5 rounded-xl bg-rose-50/90 dark:bg-rose-950/25 border border-rose-300/80 dark:border-rose-800/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-700 dark:text-rose-300 flex items-center justify-center shrink-0">
              <GitMerge size={17} aria-hidden="true" />
            </div>
            <div>
              <h3 className="font-bold text-xs sm:text-sm text-rose-950 dark:text-rose-100">
                {duplicateAssetPairs.length === 1
                  ? '1 ativo duplicado com vínculo trocado detectado'
                  : `${duplicateAssetPairs.length} ativos duplicados com vínculo trocado detectados`}
              </h3>
              <p className="text-xs text-rose-800 dark:text-rose-200/90 mt-0.5">
                {duplicateAssetPairs
                  .map((p) => `${p.duplicateAsset.internalId || p.duplicateAsset.id} → ${p.primaryAsset.internalId}`)
                  .join(' · ')}{' '}
                (transfere hardware, serial e inventário para o patrimônio correto e remove a duplicata).
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleReconcileDuplicateAssets}
            disabled={reconcilingAssets}
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white font-black text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 shrink-0 tabular-nums"
          >
            <GitMerge size={14} className={reconcilingAssets ? 'animate-spin' : ''} />
            {reconcilingAssets ? 'Corrigindo…' : `Unificar e Corrigir (${duplicateAssetPairs.length})`}
          </button>
        </div>
      )}

      {/* Banner de Unificacao Pos-Formatacao / Matriculas Antigas Duplicadas */}
      {canManageAgents && duplicateGroups.length > 0 && (
        <div className="p-3.5 rounded-xl bg-amber-50/90 dark:bg-amber-950/25 border border-amber-300/80 dark:border-amber-800/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
              <GitMerge size={17} aria-hidden="true" />
            </div>
            <div>
              <h3 className="font-bold text-xs sm:text-sm text-amber-950 dark:text-amber-100">
                {totalSupersededCount === 1
                  ? '1 matrícula antiga detectada após formatação ou reinstalação'
                  : `${totalSupersededCount} matrículas antigas detectadas após formatação ou reinstalação`}
              </h3>
              <p className="text-xs text-amber-800 dark:text-amber-200/90 mt-0.5">
                {duplicateGroups
                  .map((g) => {
                    const label = g.targetAsset?.internalId || g.primaryDevice?.hostname || 'Equipamento';
                    const activeId = formatAccessId(g.primaryDevice);
                    const oldIds = (g.supersededDevices || []).map((d) => formatAccessId(d)).join(', ');
                    return `${label} já está vinculado ao ID ativo ${activeId} (ID anterior inativo: ${oldIds})`;
                  })
                  .join(' · ')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleUnifyDuplicates}
            disabled={unifyingDuplicates}
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-black text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 shrink-0 tabular-nums"
          >
            <GitMerge size={14} className={unifyingDuplicates ? 'animate-spin' : ''} />
            {unifyingDuplicates ? 'Unificando…' : `Unificar e Limpar (${totalSupersededCount})`}
          </button>
        </div>
      )}

      {/* Banner de Atualizacao OTA em Lote quando ha agentes desatualizados */}
      {outdatedItems.length > 0 && (
        <div className="p-3.5 rounded-xl bg-brand/5 dark:bg-[#111113] border border-brand/25 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-brand text-brand-fg flex items-center justify-center shrink-0">
              <ArrowUpCircle size={17} />
            </div>
            <div>
              <h3 className="font-bold text-xs sm:text-sm text-slate-900 dark:text-[#fafafa]">
                Nova versão do Agente & NexusDesk disponível (v{AGENT_VERSION})
              </h3>
              <p className="text-xs text-slate-600 dark:text-zinc-300 tabular-nums">
                <strong>{outdatedItems.length}</strong> máquina(s) da frota estão em versão anterior e podem ser atualizadas remotamente em 1 clique pela nuvem.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setFilter(filter === 'desatualizados' ? 'todas' : 'desatualizados')}
              className="min-h-[44px] px-3.5 py-2 rounded-xl bg-white dark:bg-[#18181b] border border-slate-200 dark:border-zinc-700 text-brand-aa font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            >
              {filter === 'desatualizados' ? 'Ver todas' : 'Filtrar desatualizadas'}
            </button>
            <button
              type="button"
              onClick={handleBatchUpdate}
              disabled={batchUpdating}
              className="inline-flex min-h-[44px] items-center gap-1.5 px-4 py-2 rounded-xl bg-brand hover:bg-brand-dark disabled:opacity-50 text-brand-fg font-black text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand tabular-nums"
            >
              <ArrowUpCircle size={14} className={batchUpdating ? 'animate-spin' : ''} />
              {batchUpdating ? 'Enviando OTA…' : `Atualizar ${outdatedItems.length} máquina(s)`}
            </button>
          </div>
        </div>
      )}

      {alertCounts.length > 0 && (
        <div className="flex flex-wrap gap-2" aria-label="Alertas da frota">
          {alertCounts.map(([code, count]) => (
            <button
              key={code}
              type="button"
              onClick={() => setAlertCode(alertCode === code ? '' : code)}
              aria-pressed={alertCode === code}
              className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-xs font-bold transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                alertCode === code
                  ? 'bg-slate-900 text-white border-slate-900 dark:bg-[#fafafa] dark:text-[#09090b]'
                  : 'bg-white dark:bg-[#111113] border-gray-200 dark:border-zinc-800 text-gray-700 dark:text-zinc-300 hover:border-brand/50'
              }`}
            >
              {ALERT_LABELS[code] || code} <span className="ml-1 tabular-nums opacity-75">{count}</span>
            </button>
          ))}
        </div>
      )}

      <div className="bg-white dark:bg-[#111113] rounded-xl border border-slate-200/90 dark:border-zinc-800 p-2.5 flex flex-col md:flex-row gap-3 md:items-center shadow-sm">
        <div className="flex gap-1 overflow-x-auto no-scrollbar">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              aria-pressed={filter === f.id}
              className={`min-h-[44px] px-3.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand tabular-nums ${
                filter === f.id
                  ? 'bg-slate-900 text-white dark:bg-[#fafafa] dark:text-[#09090b] shadow-sm'
                  : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-[#18181b]'
              }`}
            >
              {f.label}
              {f.id === 'desatualizados' && outdatedItems.length > 0 ? ` (${outdatedItems.length})` : ''}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 md:ml-auto">
          <div className="relative flex-1 md:w-72">
            <label htmlFor="fleet-search" className="sr-only">
              Buscar na frota por ID NexusDesk, patrimônio, usuário ou IP
            </label>
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-zinc-500" aria-hidden="true" />
            <input
              id="fleet-search"
              name="fleetSearch"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="ID NexusDesk, patrimônio, usuário, IP…"
              aria-label="Buscar na frota"
              className="w-full min-h-[44px] pl-9 pr-3 py-2 rounded-lg bg-slate-50 dark:bg-[#18181b] border border-slate-200 dark:border-zinc-800 text-xs text-slate-800 dark:text-[#fafafa] placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            />
          </div>
          <button
            type="button"
            onClick={exportCsv}
            disabled={!managed.length}
            className="min-h-[44px] px-3.5 py-2 rounded-lg border border-slate-200 dark:border-zinc-800 text-xs font-semibold text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-[#18181b] flex items-center gap-1.5 disabled:opacity-40 shrink-0 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          >
            <Download size={14} /> <span>CSV</span>
          </button>
        </div>
      </div>

      <div className="bg-white dark:bg-[#111113] rounded-xl border border-slate-200/90 dark:border-zinc-800 shadow-sm overflow-hidden">
        {rows.length === 0 ? (
          <p className="p-10 text-center text-sm text-gray-500 dark:text-zinc-400">
            {filter === 'sem-agente'
              ? 'Todos os computadores ativos têm o agente.'
              : managed.length
              ? 'Nenhuma máquina neste filtro.'
              : 'Nenhuma máquina com o agente ainda. Instale pela aba "Instalar".'}
          </p>
        ) : filter === 'sem-agente' ? (
          <ul className="divide-y divide-gray-100 dark:divide-zinc-800">
            {rows.map((a) => (
              <li key={a.id} className="px-4 py-3 flex items-center gap-3 text-sm">
                <Link to={`/assets/${a.id}`} className="min-h-[44px] inline-flex items-center font-mono font-black text-gray-900 dark:text-[#fafafa] hover:text-brand-aa focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded">
                  {a.internalId || '—'}
                </Link>
                <span className="truncate text-gray-600 dark:text-zinc-300">{a.model}</span>
                <span className="ml-auto text-xs text-gray-500 dark:text-zinc-400 truncate">
                  {[a.location, a.assignedTo].filter(Boolean).join(' · ')}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <>
            {/* Visao Mobile em Cards (Otimizada para Celular) */}
            <div className="md:hidden divide-y divide-gray-100 dark:divide-zinc-800">
              {rows.map((a) => {
                const metrics = a.liveDevice?.metrics;
                const devKey = a.liveDevice?.deviceKey || a.agent?.deviceKey;
                const devicePayload = a.liveDevice || {
                  deviceKey: devKey || a.serialNumber || a.internalId,
                  accessId: a.accessId,
                  hostname: a.agent?.hostname || a.internalId,
                  internalId: a.internalId,
                  loggedUser: a.agent?.loggedUser || a.assignedTo,
                  ipAddress: a.agent?.ip,
                  osCaption: a.agent?.os,
                  agentVersion: a.agentVersion,
                };

                return (
                  <div key={a.id} className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                              a.onlineNow ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-zinc-600'
                            }`}
                          />
                          {a.isStandaloneLive ? (
                            <span className="font-mono font-black text-sm text-gray-900 dark:text-[#fafafa] truncate">
                              {a.liveDevice?.hostname || a.agent?.hostname || a.internalId}
                            </span>
                          ) : (
                            <Link
                              to={`/assets/${a.id}`}
                              className="min-h-[44px] inline-flex items-center font-mono font-black text-sm text-gray-900 dark:text-[#fafafa] hover:text-brand-aa truncate focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
                            >
                              {a.liveDevice?.hostname || a.agent?.hostname || a.internalId}
                            </Link>
                          )}
                          <span className="px-2 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-mono text-xs font-bold tabular-nums">
                            {a.accessId}
                          </span>
                        </div>
                        <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1 truncate">
                          {a.liveDevice?.loggedUser || a.agent?.loggedUser || a.assignedTo || 'Sem usuário'} ·{' '}
                          {a.liveDevice?.ipAddress || a.agent?.ip || 'sem IP'}
                        </p>
                      </div>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        {a.onlineNow ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-bold text-xs">
                            <Wifi size={11} /> Ao Vivo
                          </span>
                        ) : (
                          <span className="text-xs text-gray-500 dark:text-zinc-400 tabular-nums">
                            {a.health.days === 0 ? 'hoje' : `${a.health.days}d`}
                          </span>
                        )}
                        {a.agentVersion && (
                          <span
                            className={`px-1.5 py-0.5 rounded font-mono text-xs font-bold tabular-nums ${
                              a.outdated
                                ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                                : 'bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-300'
                            }`}
                          >
                            v{a.agentVersion}
                          </span>
                        )}
                      </div>
                    </div>

                    {metrics && (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="px-2 py-0.5 rounded bg-blue-50 dark:bg-[#18181b] border border-blue-200 dark:border-zinc-700 text-blue-700 dark:text-blue-300 font-mono text-xs font-bold tabular-nums">
                          CPU {metrics.cpuPercent ?? 0}%
                        </span>
                        <span className="px-2 py-0.5 rounded bg-emerald-50 dark:bg-[#18181b] border border-emerald-200 dark:border-zinc-700 text-emerald-700 dark:text-emerald-300 font-mono text-xs font-bold tabular-nums">
                          RAM {metrics.ramPercent ?? 0}%
                        </span>
                        <span className="px-2 py-0.5 rounded bg-amber-50 dark:bg-[#18181b] border border-amber-200 dark:border-zinc-700 text-amber-700 dark:text-amber-300 font-mono text-xs font-bold tabular-nums">
                          Disco {metrics.diskPercent ?? 0}%
                        </span>
                      </div>
                    )}

                    <div className="flex items-center gap-2 pt-1">
                      {!a.onlineNow && (devKey || extractDeviceMacs(a.liveDevice, a).length > 0) && (
                        <button
                          type="button"
                          onClick={() => handleWakeMachine(a, devicePayload)}
                          disabled={wakingKey === (devKey || a.id)}
                          className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-800 dark:text-amber-300 font-bold text-xs transition-colors active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
                          title="Enviar Wake-on-LAN pela rede local para acordar a máquina em standby"
                        >
                          <Zap size={14} className={wakingKey === (devKey || a.id) ? 'animate-pulse' : ''} />
                          {wakingKey === (devKey || a.id) ? 'Acordando…' : 'Acordar'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenRemote?.(devicePayload, a, 'screen')}
                        className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-brand hover:bg-brand-dark text-brand-fg font-bold text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                      >
                        <Monitor size={14} />
                        NexusDesk
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenRemote?.(devicePayload, a, 'terminal')}
                        className="min-h-[44px] inline-flex items-center justify-center gap-1 px-3.5 py-2 rounded-xl bg-gray-100 dark:bg-[#18181b] border border-transparent dark:border-zinc-700 text-gray-700 dark:text-zinc-200 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                        title="Terminal PowerShell"
                        aria-label={`Abrir Terminal PowerShell em ${a.agent?.hostname || a.internalId}`}
                      >
                        <Terminal size={14} />
                        PS
                      </button>
                      {a.outdated && devKey && (
                        <button
                          type="button"
                          onClick={() => handleSingleUpdate(a)}
                          disabled={updatingKey === devKey}
                          className="min-h-[44px] inline-flex items-center justify-center gap-1 px-3 py-2 rounded-xl bg-brand hover:bg-brand-dark disabled:opacity-50 text-brand-fg font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                          title={`Atualizar para v${AGENT_VERSION}`}
                        >
                          <ArrowUpCircle size={14} />
                          v{AGENT_VERSION}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Visao Desktop em Tabela */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-[#18181b] text-xs font-black uppercase tracking-wider text-gray-500 dark:text-zinc-400">
                  <tr>
                    <th className="text-left px-4 py-3">Máquina / ID NexusDesk</th>
                    <th className="text-left px-4 py-3">Usuário / Local</th>
                    <th className="text-left px-4 py-3">Recursos / Sistema</th>
                    <th className="text-left px-4 py-3">Conexão & Versão</th>
                    <th className="text-left px-4 py-3">Alertas</th>
                    <th className="text-right px-4 py-3">NexusDesk & RMM</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
                  {rows.map((a) => {
                    const alerts = a.agent?.alerts || [];
                    const top = alerts[0];
                    const metrics = a.liveDevice?.metrics;
                    const devKey = a.liveDevice?.deviceKey || a.agent?.deviceKey;
                    const devicePayload = a.liveDevice || {
                      deviceKey: devKey || a.serialNumber || a.internalId,
                      accessId: a.accessId,
                      hostname: a.agent?.hostname || a.internalId,
                      internalId: a.internalId,
                      loggedUser: a.agent?.loggedUser || a.assignedTo,
                      ipAddress: a.agent?.ip,
                      osCaption: a.agent?.os,
                      agentVersion: a.agentVersion,
                    };

                    return (
                      <tr key={a.id} className="hover:bg-gray-50/70 dark:hover:bg-[#18181b]/60">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <span
                              className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                                a.onlineNow ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-zinc-600'
                              }`}
                              title={a.onlineNow ? 'Online Ao Vivo' : 'Sem sinal em tempo real'}
                            />
                            {a.isStandaloneLive ? (
                              <span className="font-mono font-black whitespace-nowrap text-gray-900 dark:text-[#fafafa]">
                                {a.liveDevice?.hostname || a.agent?.hostname || a.internalId}
                              </span>
                            ) : (
                              <Link
                                to={`/assets/${a.id}`}
                                className="min-h-[44px] inline-flex items-center font-mono font-black whitespace-nowrap text-gray-900 dark:text-[#fafafa] hover:text-brand-aa focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
                              >
                                {a.liveDevice?.hostname || a.agent?.hostname || a.internalId}
                              </Link>
                            )}
                            <span className="px-2 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-mono text-xs font-bold tabular-nums whitespace-nowrap shrink-0">
                              {a.accessId}
                            </span>
                          </div>
                          <p className="text-xs text-gray-500 dark:text-zinc-400 font-mono mt-0.5 pl-4">
                            {a.internalId} · {a.liveDevice?.ipAddress || a.agent?.ip || 'sem IP'}
                          </p>
                        </td>
                        <td className="px-4 py-3">
                          <p className="text-gray-800 dark:text-[#fafafa] truncate max-w-[200px] font-semibold">
                            {a.liveDevice?.loggedUser || a.agent?.loggedUser || a.assignedTo || '—'}
                          </p>
                          <p className="text-xs text-gray-500 dark:text-zinc-400 truncate max-w-[200px]">
                            {a.location || 'Local não definido'}
                          </p>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          {metrics ? (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="px-2 py-0.5 rounded bg-blue-50 dark:bg-[#18181b] border border-blue-200 dark:border-zinc-700 text-blue-700 dark:text-blue-300 font-mono text-xs font-bold tabular-nums">
                                CPU {metrics.cpuPercent ?? 0}%
                              </span>
                              <span className="px-2 py-0.5 rounded bg-emerald-50 dark:bg-[#18181b] border border-emerald-200 dark:border-zinc-700 text-emerald-700 dark:text-emerald-300 font-mono text-xs font-bold tabular-nums">
                                RAM {metrics.ramPercent ?? 0}%
                              </span>
                              <span className="px-2 py-0.5 rounded bg-amber-50 dark:bg-[#18181b] border border-amber-200 dark:border-zinc-700 text-amber-700 dark:text-amber-300 font-mono text-xs font-bold tabular-nums">
                                Disco {metrics.diskPercent ?? 0}%
                              </span>
                            </div>
                          ) : (
                            <span className="text-gray-600 dark:text-zinc-300 truncate block max-w-[200px]">
                              {a.agent?.os || '—'}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            {a.onlineNow ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-bold text-xs">
                                <Wifi size={12} /> Ao Vivo
                              </span>
                            ) : a.health.state === 'stale' ? (
                              <span className="inline-flex items-center gap-1 font-bold text-rose-600 dark:text-rose-400 tabular-nums">
                                <WifiOff size={12} /> há {a.health.days} dias
                              </span>
                            ) : (
                              <span className="text-gray-600 dark:text-zinc-300 tabular-nums">
                                {a.health.days === 0 ? 'hoje' : `há ${a.health.days} dia(s)`}
                              </span>
                            )}
                            {a.agentVersion && (
                              <span
                                className={`px-2 py-0.5 rounded-full font-mono text-xs font-bold tabular-nums ${
                                  a.outdated
                                    ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                                    : 'bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-300'
                                }`}
                                title={a.outdated ? `Desatualizado (última: v${AGENT_VERSION})` : 'Agente atualizado'}
                              >
                                v{a.agentVersion}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          {a.liveDevice?.supportRequest?.status === 'open' ? (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 font-bold text-xs">
                              <AlertTriangle size={12} /> Pedindo Suporte!
                            </span>
                          ) : top ? (
                            <span
                              className={`inline-flex items-start gap-1 ${
                                top.level === 'high'
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : top.level === 'medium'
                                  ? 'text-amber-700 dark:text-amber-300'
                                  : 'text-gray-500 dark:text-zinc-400'
                              }`}
                            >
                              {top.level === 'high' ? (
                                <ShieldAlert size={13} className="shrink-0 mt-px" />
                              ) : (
                                <AlertTriangle size={13} className="shrink-0 mt-px" />
                              )}
                              <span className="line-clamp-2">
                                {top.message}
                                {alerts.length > 1 ? ` (+${alerts.length - 1})` : ''}
                              </span>
                            </span>
                          ) : (
                            <span className="text-emerald-600 dark:text-emerald-400 font-bold">OK</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            {!a.onlineNow && (devKey || extractDeviceMacs(a.liveDevice, a).length > 0) && (
                              <button
                                type="button"
                                onClick={() => handleWakeMachine(a, devicePayload)}
                                disabled={wakingKey === (devKey || a.id)}
                                className="min-h-[44px] inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-800 dark:text-amber-300 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 disabled:opacity-50"
                                title="Acordar máquina em standby via Wake-on-LAN (Magic Packet na LAN)"
                              >
                                <Zap size={13} className={wakingKey === (devKey || a.id) ? 'animate-pulse' : ''} />
                                {wakingKey === (devKey || a.id) ? 'Acordando…' : 'Acordar'}
                              </button>
                            )}
                            {a.outdated && devKey && (
                              <button
                                type="button"
                                onClick={() => handleSingleUpdate(a)}
                                disabled={updatingKey === devKey}
                                className="min-h-[44px] inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-brand/10 hover:bg-brand/20 text-brand-aa font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
                                title={`Atualizar remotamente para v${AGENT_VERSION}`}
                              >
                                <ArrowUpCircle size={13} className={updatingKey === devKey ? 'animate-spin' : ''} />
                                v{AGENT_VERSION}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => onOpenRemote?.(devicePayload, a, 'screen')}
                              className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-brand hover:bg-brand-dark text-brand-fg font-bold text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                              title="Abrir NexusDesk (Tela Remota Interativa)"
                            >
                              <Monitor size={13} />
                              NexusDesk
                            </button>
                            <button
                              type="button"
                              onClick={() => onOpenRemote?.(devicePayload, a, 'terminal')}
                              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-[#18181b] dark:hover:bg-zinc-800 border border-transparent dark:border-zinc-700 text-gray-700 dark:text-zinc-200 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                              title="Abrir Terminal PowerShell Remoto"
                              aria-label={`Abrir Terminal PowerShell Remoto em ${a.agent?.hostname || a.internalId}`}
                            >
                              <Terminal size={14} />
                            </button>
                            {canManageAgents && !a.onlineNow && a.liveDevice?.deviceKey && (
                              <button
                                type="button"
                                onClick={() => handleRemoveOfflineRegistration(a)}
                                disabled={removingKey === devKey}
                                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2 rounded-xl bg-gray-100 hover:bg-rose-50 dark:bg-[#18181b] dark:hover:bg-rose-950/40 border border-transparent dark:border-zinc-700 text-gray-500 hover:text-rose-600 dark:text-zinc-400 dark:hover:text-rose-400 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 disabled:opacity-50"
                                title="Remover matrícula RMM inativa (ex.: pós-formatação)"
                                aria-label={`Remover matrícula RMM inativa de ${a.agent?.hostname || a.internalId}`}
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default FleetTab;
