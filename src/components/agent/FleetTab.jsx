// src/components/agent/FleetTab.jsx
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpCircle,
  ArrowUpDown,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  Copy,
  Download,
  Filter,
  GitMerge,
  Laptop,
  Layers,
  LayoutGrid,
  List,
  MapPin,
  Monitor,
  Play,
  RotateCcw,
  Search,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  User,
  Wifi,
  WifiOff,
  X,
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
  isDeviceVaultAuthorized,
  reconcileDuplicateAgentAssets,
  revokeAgentDevice,
  setDeviceVaultAccess,
  unifyAgentDevices,
} from '../../services/rmmService';
import { microservicesApi } from '../../services/microservicesClient';
import FleetDeviceCard from './FleetDeviceCard';
import {
  buildFleetFacets,
  extractDisplayUser,
  extractLocation,
  extractMachineType,
  extractSector,
  filterFleetItems,
  getMachineDisplayName,
  getMetricBarTone,
  GROUP_OPTIONS,
  groupFleetItems,
  isCommunicating24h,
  LATEST_VERSION_LABEL,
  normText,
  SORT_OPTIONS,
  sortFleetItems,
} from './fleetUtils';

const AGENT_TYPES = new Set(['Computador', 'Notebook', 'Servidor', 'Desktop', 'All-in-One']);

const STATUS_FILTERS = [
  { id: 'todas', label: 'Todas' },
  { id: 'online-agora', label: 'Online Ao Vivo' },
  { id: 'vault-autorizado', label: 'Vault Liberado' },
  { id: 'comunicando-24h', label: '24h' },
  { id: 'desatualizados', label: 'Desatualizados' },
  { id: 'alertas', label: 'Com alertas' },
  { id: 'criticos', label: 'Críticos' },
  { id: 'sem-comunicacao', label: 'Sem comunicação' },
  { id: 'sem-agente', label: 'Sem agente' },
];

const STORAGE_VIEW_KEY = 'nexus_fleet_view_mode';
const STORAGE_GROUP_KEY = 'nexus_fleet_group_by';
const STORAGE_SORT_KEY = 'nexus_fleet_sort_by';

const readStorage = (key, fallback, allowed) => {
  try {
    const val = window.localStorage?.getItem(key);
    if (val && (!allowed || allowed.includes(val))) return val;
  } catch {
    // ambiente sem storage disponivel
  }
  return fallback;
};

const writeStorage = (key, value) => {
  try {
    window.localStorage?.setItem(key, value);
  } catch {
    // ignora erro de quota ou modo privado
  }
};

const csvCell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;

const selectCls =
  'h-[44px] w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-[#18181b] border border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700 text-xs font-semibold text-slate-800 dark:text-[#fafafa] dark:[&_option]:bg-[#111113] dark:[&_option]:text-[#fafafa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand transition-colors truncate';

const TableMetricPill = ({ label, value }) => {
  const pct = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  const tone = getMetricBarTone(pct);
  return (
    <div className="min-w-[68px] space-y-1">
      <div className="flex items-center justify-between gap-1 text-[11px] leading-none">
        <span className="text-slate-500 dark:text-zinc-400 font-medium">{label}</span>
        <span className={`font-mono font-bold tabular-nums ${tone.text}`}>{pct}%</span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
        <div className={`h-full rounded-full ${tone.bar}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
};

const GroupHeaderIcon = ({ groupBy }) => {
  if (groupBy === 'user') return <User size={15} aria-hidden="true" />;
  if (groupBy === 'sector') return <Building2 size={15} aria-hidden="true" />;
  if (groupBy === 'status') return <Wifi size={15} aria-hidden="true" />;
  return <MapPin size={15} aria-hidden="true" />;
};

const UncoveredCard = ({ item }) => {
  const loc = extractLocation(item);
  const user = extractDisplayUser(item);
  const sector = extractSector(item);
  const typeInfo = extractMachineType(item);

  return (
    <article className="flex flex-col justify-between rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-[#111113] p-4 shadow-sm hover:border-slate-300 dark:hover:border-zinc-700 transition-colors">
      <div className="space-y-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <Link
              to={`/assets/${item.id}`}
              className="font-mono font-black text-sm text-slate-900 dark:text-[#fafafa] hover:text-brand-aa truncate block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
            >
              {item.internalId || 'Sem patrimônio'}
            </Link>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-zinc-400 truncate flex items-center gap-1.5">
              {typeInfo.key === 'servidor' ? (
                <Server size={13} className="shrink-0 opacity-70" aria-hidden="true" />
              ) : typeInfo.key === 'notebook' ? (
                <Laptop size={13} className="shrink-0 opacity-70" aria-hidden="true" />
              ) : (
                <Monitor size={13} className="shrink-0 opacity-70" aria-hidden="true" />
              )}
              <span className="truncate">{item.model || typeInfo.label}</span>
            </p>
          </div>
          <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-[11px] font-semibold shrink-0">
            Sem agente
          </span>
        </div>

        <div className="space-y-1 text-xs text-slate-600 dark:text-zinc-400">
          <div className="flex items-center gap-1.5 min-w-0">
            <User size={13} className="shrink-0 opacity-70" aria-hidden="true" />
            <span className={`truncate ${user.hasUser ? 'font-semibold text-slate-800 dark:text-zinc-200' : 'italic text-slate-400 dark:text-zinc-500'}`}>
              {user.primary}
            </span>
          </div>
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <MapPin size={13} className="shrink-0 opacity-70" aria-hidden="true" />
              <span className="truncate">{loc.label}</span>
            </span>
            {sector.hasSector && (
              <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[11px] truncate max-w-[130px]">
                {sector.label}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-zinc-800/80 flex items-center justify-between gap-2">
        <span className="text-[11px] text-slate-400 dark:text-zinc-500 font-mono truncate">
          {item.serialNumber ? `SN: ${item.serialNumber}` : typeInfo.label}
        </span>
        <Link
          to={`/assets/${item.id}`}
          className="min-h-[36px] inline-flex items-center px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#18181b] dark:hover:bg-zinc-800 text-xs font-bold text-slate-700 dark:text-zinc-200 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand shrink-0"
        >
          Ver ativo
        </Link>
      </div>
    </article>
  );
};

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
  statusFilter = null,
  onStatusFilterChange,
}) => {
  const confirm = useConfirm();

  // Filtros e visualizacao
  const [internalFilter, setInternalFilter] = useState('todas');
  const filter = statusFilter ?? internalFilter;
  const [alertCode, setAlertCode] = useState('');
  const [locationFilter, setLocationFilter] = useState('');
  const [userFilter, setUserFilter] = useState('');
  const [sectorFilter, setSectorFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [versionFilter, setVersionFilter] = useState('');
  const [search, setSearch] = useState('');

  const [viewMode, setViewMode] = useState(() =>
    readStorage(STORAGE_VIEW_KEY, 'cards', ['cards', 'table'])
  );
  const [groupBy, setGroupBy] = useState(() =>
    readStorage(STORAGE_GROUP_KEY, 'location', ['location', 'user', 'sector', 'status', 'none'])
  );
  const [sortBy, setSortBy] = useState(() =>
    readStorage(
      STORAGE_SORT_KEY,
      'status',
      SORT_OPTIONS.map((o) => o.id)
    )
  );
  const [collapsedGroups, setCollapsedGroups] = useState(() => ({}));
  const [showMobileFilters, setShowMobileFilters] = useState(false);

  // Acoes RMM
  const [quickConnectInput, setQuickConnectInput] = useState('');
  const [updatingKey, setUpdatingKey] = useState('');
  const [wakingKey, setWakingKey] = useState('');
  const [batchUpdating, setBatchUpdating] = useState(false);
  const [unifyingDuplicates, setUnifyingDuplicates] = useState(false);
  const [reconcilingAssets, setReconcilingAssets] = useState(false);
  const [removingKey, setRemovingKey] = useState('');
  const [togglingVaultKey, setTogglingVaultKey] = useState('');
  const [copiedAccessId, setCopiedAccessId] = useState('');
  const copyTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleSelectStatusFilter = useCallback(
    (nextFilter) => {
      setInternalFilter(nextFilter);
      onStatusFilterChange?.(nextFilter);
    },
    [onStatusFilterChange]
  );

  const handleChangeViewMode = (mode) => {
    setViewMode(mode);
    writeStorage(STORAGE_VIEW_KEY, mode);
  };

  const handleChangeGroupBy = (nextGroup) => {
    setGroupBy(nextGroup);
    setCollapsedGroups({});
    writeStorage(STORAGE_GROUP_KEY, nextGroup);
  };

  const handleChangeSortBy = (nextSort) => {
    setSortBy(nextSort);
    writeStorage(STORAGE_SORT_KEY, nextSort);
  };

  const canManageAgents = can(currentUser, 'agent:manage');
  const active = useMemo(() => assets.filter((a) => !isRetired(a.status) || a.agent), [assets]);

  // Atribuicao exclusiva 1-para-1: garante que o mesmo agente nunca apareca em 2 ativos
  const assignedLiveByAssetId = useMemo(
    () => assignLiveDevicesToAssets(active, liveDevices),
    [active, liveDevices]
  );

  // Detecta ativos duplicados criados antes (ex.: SHL-BEL-CPU-001 com hostname SHL-ANA-NTB-005)
  const duplicateAssetPairs = useMemo(
    () => detectDuplicateAgentAssets(active, liveDevices),
    [active, liveDevices]
  );

  // Detecta matriculas duplicadas/antigas (ex.: maquina formatada que gerou novo deviceKey)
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
          vaultAuthorized: isDeviceVaultAuthorized(live),
          accessId,
          agentVersion,
          outdated,
          health: agentHealth(a, { staleDays }),
        };
      });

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
        vaultAuthorized: isDeviceVaultAuthorized(dev),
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

  const statusCounts = useMemo(() => {
    let onlineNow = 0;
    let vaultAuthorized = 0;
    let communicating24h = 0;
    let withAlerts = 0;
    let critical = 0;
    let stale = 0;

    managed.forEach((a) => {
      const alerts = a.agent?.alerts || [];
      if (a.onlineNow) onlineNow += 1;
      if (a.vaultAuthorized) vaultAuthorized += 1;
      if (isCommunicating24h(a)) communicating24h += 1;
      if (alerts.length > 0 || a.liveDevice?.supportRequest?.status === 'open') withAlerts += 1;
      if (alerts.some((al) => al.level === 'high')) critical += 1;
      if (a.health?.state === 'stale') stale += 1;
    });

    return {
      todas: managed.length,
      'online-agora': onlineNow,
      'vault-autorizado': vaultAuthorized,
      'comunicando-24h': communicating24h,
      desatualizados: outdatedItems.length,
      alertas: withAlerts,
      criticos: critical,
      'sem-comunicacao': stale,
      'sem-agente': uncovered.length,
    };
  }, [managed, outdatedItems.length, uncovered.length]);

  const alertCounts = useMemo(() => {
    const counts = {};
    managed.forEach((a) =>
      (a.agent?.alerts || []).forEach((al) => {
        counts[al.code] = (counts[al.code] || 0) + 1;
      })
    );
    return Object.entries(counts).sort((a, b) => b[1] - a[1]);
  }, [managed]);

  const isUncoveredMode = filter === 'sem-agente';
  const baseDataset = isUncoveredMode ? uncovered : managed;

  // Facetas dinamicas baseadas no conjunto ativo (managed ou uncovered)
  const facets = useMemo(() => buildFleetFacets(baseDataset), [baseDataset]);

  // Se o usuario escolheu agrupar por setor mas nao ha setores reais no tenant, cai para filial
  const effectiveGroupBy = groupBy === 'sector' && !facets.hasRealSectors ? 'location' : groupBy;

  const filteredAndSorted = useMemo(() => {
    const filtered = filterFleetItems(baseDataset, {
      statusFilter: isUncoveredMode ? 'todas' : filter,
      alertCode: isUncoveredMode ? '' : alertCode,
      locationFilter,
      userFilter,
      sectorFilter,
      typeFilter,
      versionFilter: isUncoveredMode ? '' : versionFilter,
      search,
    });
    return sortFleetItems(filtered, sortBy);
  }, [
    baseDataset,
    isUncoveredMode,
    filter,
    alertCode,
    locationFilter,
    userFilter,
    sectorFilter,
    typeFilter,
    versionFilter,
    search,
    sortBy,
  ]);

  const groups = useMemo(
    () => groupFleetItems(filteredAndSorted, effectiveGroupBy, isUncoveredMode),
    [filteredAndSorted, effectiveGroupBy, isUncoveredMode]
  );

  const onlineInFilteredCount = useMemo(
    () => filteredAndSorted.filter((item) => item.onlineNow).length,
    [filteredAndSorted]
  );

  // Conta filtros secundarios ativos (alem da aba de status)
  const activeFilterChips = useMemo(() => {
    const chips = [];
    if (locationFilter) {
      const match = facets.locations.find((l) => l.key === locationFilter);
      chips.push({
        id: 'location',
        label: `Filial: ${match?.label || locationFilter}`,
        onRemove: () => setLocationFilter(''),
      });
    }
    if (userFilter) {
      const match = facets.users.find((u) => u.key === userFilter);
      chips.push({
        id: 'user',
        label: `Usuário: ${match?.label || userFilter}`,
        onRemove: () => setUserFilter(''),
      });
    }
    if (sectorFilter) {
      const match = facets.sectors.find((s) => s.key === sectorFilter);
      chips.push({
        id: 'sector',
        label: `Setor: ${match?.label || sectorFilter}`,
        onRemove: () => setSectorFilter(''),
      });
    }
    if (typeFilter) {
      const match = facets.types.find((t) => t.key === typeFilter);
      chips.push({
        id: 'type',
        label: `Tipo: ${match?.label || typeFilter}`,
        onRemove: () => setTypeFilter(''),
      });
    }
    if (!isUncoveredMode && versionFilter) {
      const label =
        versionFilter === '__updated__'
          ? LATEST_VERSION_LABEL
          : versionFilter === '__outdated__'
          ? 'Desatualizados'
          : `v${versionFilter}`;
      chips.push({
        id: 'version',
        label: `Versão: ${label}`,
        onRemove: () => setVersionFilter(''),
      });
    }
    if (!isUncoveredMode && alertCode) {
      chips.push({
        id: 'alert',
        label: `Alerta: ${ALERT_LABELS[alertCode] || alertCode}`,
        onRemove: () => setAlertCode(''),
      });
    }
    if (search.trim()) {
      chips.push({
        id: 'search',
        label: `Busca: "${search.trim()}"`,
        onRemove: () => setSearch(''),
      });
    }
    return chips;
  }, [
    locationFilter,
    userFilter,
    sectorFilter,
    typeFilter,
    versionFilter,
    alertCode,
    search,
    isUncoveredMode,
    facets,
  ]);

  const hasAnyFilter = filter !== 'todas' || activeFilterChips.length > 0;
  const secondaryFilterCount =
    (locationFilter ? 1 : 0) +
    (userFilter ? 1 : 0) +
    (sectorFilter ? 1 : 0) +
    (typeFilter ? 1 : 0) +
    (!isUncoveredMode && versionFilter ? 1 : 0);

  const handleClearAllFilters = () => {
    handleSelectStatusFilter('todas');
    setAlertCode('');
    setLocationFilter('');
    setUserFilter('');
    setSectorFilter('');
    setTypeFilter('');
    setVersionFilter('');
    setSearch('');
  };

  const toggleGroupCollapsed = (groupKey) => {
    setCollapsedGroups((prev) => ({
      ...prev,
      [groupKey]: !prev[groupKey],
    }));
  };

  const allGroupsCollapsed =
    effectiveGroupBy !== 'none' &&
    groups.length > 1 &&
    groups.every((g) => Boolean(collapsedGroups[g.key]));

  const handleToggleAllGroups = () => {
    if (allGroupsCollapsed) {
      setCollapsedGroups({});
    } else {
      const next = {};
      groups.forEach((g) => {
        next[g.key] = true;
      });
      setCollapsedGroups(next);
    }
  };

  const handleCopyAccessId = async (accessId) => {
    if (!accessId) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(accessId);
      }
      setCopiedAccessId(accessId);
      toast.success(`ID NexusDesk ${accessId} copiado!`);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedAccessId(''), 2000);
    } catch {
      toast.error('Não foi possível copiar o ID NexusDesk.');
    }
  };

  const handleQuickConnect = (e) => {
    e.preventDefault();
    const raw = quickConnectInput.trim();
    if (!raw) return;
    const digitsOnly = raw.replace(/\s+/g, '').toLowerCase();
    const target = managed.find(
      (item) =>
        normText(item.accessId).replace(/\s+/g, '') === digitsOnly ||
        normText(item.internalId) === digitsOnly ||
        normText(item.liveDevice?.hostname) === digitsOnly ||
        normText(item.agent?.hostname) === digitsOnly ||
        normText(item.liveDevice?.ipAddress) === digitsOnly ||
        normText(item.agent?.ip) === digitsOnly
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
    const host = getMachineDisplayName(item);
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

  const handleToggleVaultAccess = async (item) => {
    const deviceKey = item.liveDevice?.deviceKey || item.agent?.deviceKey;
    if (!tenantId || !deviceKey) {
      toast.error('Esta máquina ainda não possui matrícula ativa do NexusAgent.exe.');
      return;
    }
    const host = getMachineDisplayName(item);
    const nextEnabled = !item.vaultAuthorized;
    if (!nextEnabled) {
      const ok = await confirm({
        title: `Revogar acesso ao Nexus Vault em ${host}?`,
        message:
          'Este notebook deixará de sincronizar a pasta do Nexus Vault no Explorer e não poderá abrir arquivos pelo agente. Sessões de sincronização ativas com este nome também serão desconectadas.',
        confirmLabel: 'Revogar Nexus Vault',
        danger: true,
      });
      if (!ok) return;
    }
    setTogglingVaultKey(deviceKey);
    try {
      await setDeviceVaultAccess({
        tenantId,
        deviceKey,
        hostname: host,
        enabled: nextEnabled,
        user: currentUser,
      });
      if (!nextEnabled) {
        try {
          const syncRes = await microservicesApi.listSyncDevices({ all: true });
          const rawHost = String(item.liveDevice?.hostname || item.agent?.hostname || host || '').trim().toLowerCase();
          const matching = (syncRes?.devices || []).filter(
            (d) => d.active && String(d.name || '').trim().toLowerCase() === rawHost,
          );
          for (const d of matching) {
            await microservicesApi.disconnectSyncDevice(d.id, { wipe: false }).catch(() => {});
          }
        } catch {
          /* desconexao no gateway e melhor esforco; agente ja bloqueia localmente */
        }
      }
      toast.success(
        nextEnabled
          ? `Nexus Vault autorizado para ${host}.`
          : `Acesso ao Nexus Vault revogado em ${host}.`,
      );
    } catch (e) {
      toast.error(e?.message || 'Não foi possível alterar a autorização do Nexus Vault.');
    } finally {
      setTogglingVaultKey('');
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
        hostname: getMachineDisplayName(a),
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
    const host = getMachineDisplayName(item);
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
    const exportList = filteredAndSorted.length > 0 ? filteredAndSorted : managed;
    const header = [
      'Patrimônio',
      'ID NexusDesk',
      'Versão Agente',
      'Hostname',
      'Tipo',
      'Modelo',
      'Filial',
      'Setor',
      'Responsável',
      'Usuário logado',
      'IP',
      'Sistema',
      'Última coleta',
      'Situação',
      'Alertas',
    ];
    const lines = exportList.map((a) =>
      [
        a.internalId,
        a.accessId || '',
        a.agentVersion ? `v${a.agentVersion}` : '',
        a.liveDevice?.hostname || a.agent?.hostname || '',
        extractMachineType(a).label,
        a.model,
        extractLocation(a).groupLabel,
        extractSector(a).hasSector ? extractSector(a).label : '',
        a.assignedTo,
        a.liveDevice?.loggedUser || a.agent?.loggedUser || '',
        a.liveDevice?.ipAddress || a.agent?.ip || '',
        a.agent?.os || a.liveDevice?.osCaption || '',
        a.health?.seen ? a.health.seen.toLocaleString('pt-BR') : '',
        isUncoveredMode
          ? 'Sem agente'
          : a.onlineNow
          ? 'Online Ao Vivo'
          : a.health?.state === 'stale'
          ? `Sem comunicação há ${a.health.days} dias`
          : 'Comunicando',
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

  const renderDesktopTable = (items) => (
    <div className="hidden md:block overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="sticky top-0 z-10 bg-slate-50/95 dark:bg-[#18181b]/95 backdrop-blur-sm text-[11px] font-black uppercase tracking-wider text-slate-500 dark:text-zinc-400 border-b border-slate-200/80 dark:border-zinc-800">
          <tr>
            <th className="text-left px-4 py-3">Máquina / NexusDesk</th>
            <th className="text-left px-4 py-3">Responsável / Filial</th>
            <th className="text-left px-4 py-3">Recursos / Sistema</th>
            <th className="text-left px-4 py-3">Conexão & Versão</th>
            <th className="text-left px-4 py-3">Alertas</th>
            <th className="text-right px-4 py-3">Ações</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80">
          {items.map((a) => {
            const displayName = getMachineDisplayName(a);
            const userInfo = extractDisplayUser(a);
            const locInfo = extractLocation(a);
            const sectorInfo = extractSector(a);
            const alerts = a.agent?.alerts || [];
            const top = alerts[0];
            const metrics = a.liveDevice?.metrics;
            const devKey = a.liveDevice?.deviceKey || a.agent?.deviceKey;
            const ip = a.liveDevice?.ipAddress || a.agent?.ip || 'sem IP';
            const showInternalIdSub =
              a.internalId && a.internalId.trim().toUpperCase() !== displayName.trim().toUpperCase();
            const isCopied = Boolean(a.accessId) && copiedAccessId === a.accessId;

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
              <tr key={a.id} className="hover:bg-slate-50/70 dark:hover:bg-[#18181b]/60 transition-colors">
                <td className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                        a.onlineNow
                          ? 'bg-emerald-500 ring-4 ring-emerald-500/15'
                          : a.health?.state === 'stale'
                          ? 'bg-rose-500/80'
                          : 'bg-slate-300 dark:bg-zinc-600'
                      }`}
                      title={a.onlineNow ? 'Online Ao Vivo' : 'Sem sinal em tempo real'}
                    />
                    {a.isStandaloneLive ? (
                      <span className="font-mono font-black whitespace-nowrap text-slate-900 dark:text-[#fafafa]">
                        {displayName}
                      </span>
                    ) : (
                      <Link
                        to={`/assets/${a.id}`}
                        className="min-h-[36px] inline-flex items-center font-mono font-black whitespace-nowrap text-slate-900 dark:text-[#fafafa] hover:text-brand-aa focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
                      >
                        {displayName}
                      </Link>
                    )}
                    {a.vaultAuthorized && (
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-sky-50 dark:bg-sky-950/60 border border-sky-200/80 dark:border-sky-800 text-sky-700 dark:text-sky-300 font-bold text-[10px] shrink-0"
                        title="Notebook autorizado no console para acessar o Nexus Vault"
                      >
                        <Cloud size={10} aria-hidden="true" /> Vault
                      </span>
                    )}
                    {a.accessId && (
                      <button
                        type="button"
                        onClick={() => handleCopyAccessId(a.accessId)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/60 dark:hover:bg-blue-950 text-blue-700 dark:text-blue-300 font-mono text-xs font-bold tabular-nums whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                        title="Copiar ID NexusDesk"
                        aria-label={`Copiar ID NexusDesk ${a.accessId} de ${displayName}`}
                      >
                        {a.accessId}
                        {isCopied ? (
                          <Check size={11} className="text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                        ) : (
                          <Copy size={11} className="opacity-65" aria-hidden="true" />
                        )}
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 pl-4 truncate max-w-[300px]">
                    {showInternalIdSub ? `${a.internalId} · ` : ''}
                    {a.model ? `${a.model} · ` : ''}
                    <span className="font-mono">{ip}</span>
                  </p>
                </td>

                <td className="px-4 py-3">
                  <div className="flex items-center gap-1.5 max-w-[240px]">
                    <span
                      className={`truncate font-semibold text-xs ${
                        userInfo.hasUser
                          ? 'text-slate-900 dark:text-[#fafafa]'
                          : 'text-slate-400 dark:text-zinc-500 italic font-normal'
                      }`}
                      title={userInfo.rawLogin ? `${userInfo.primary} (${userInfo.rawLogin})` : userInfo.primary}
                    >
                      {userInfo.primary}
                    </span>
                    {userInfo.secondary && (
                      <span
                        className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 font-mono text-[10px] text-slate-500 dark:text-zinc-400 shrink-0"
                        title={`Login Windows: ${userInfo.rawLogin}`}
                      >
                        {userInfo.secondary}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 truncate max-w-[240px] mt-0.5">
                    {locInfo.label}
                    {sectorInfo.hasSector ? ` · ${sectorInfo.label}` : ''}
                  </p>
                </td>

                <td className="px-4 py-3 text-xs">
                  {metrics ? (
                    <div className="flex items-center gap-3">
                      <TableMetricPill label="CPU" value={metrics.cpuPercent} />
                      <TableMetricPill label="RAM" value={metrics.ramPercent} />
                      <TableMetricPill label="Disco" value={metrics.diskPercent} />
                    </div>
                  ) : (
                    <span className="text-slate-500 dark:text-zinc-400 truncate block max-w-[200px]">
                      {a.agent?.os || a.liveDevice?.osCaption || '—'}
                    </span>
                  )}
                </td>

                <td className="px-4 py-3 text-xs whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    {a.onlineNow ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200/80 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300 font-bold text-xs">
                        <Wifi size={12} aria-hidden="true" /> Ao Vivo
                      </span>
                    ) : a.health?.state === 'stale' ? (
                      <span className="inline-flex items-center gap-1 font-bold text-rose-600 dark:text-rose-400 tabular-nums">
                        <WifiOff size={12} aria-hidden="true" /> há {a.health.days}d
                      </span>
                    ) : (
                      <span className="text-slate-600 dark:text-zinc-300 tabular-nums">
                        {a.health?.days === 0 ? 'hoje' : `há ${a.health?.days ?? 0}d`}
                      </span>
                    )}
                    {a.agentVersion && (
                      <span
                        className={`px-2 py-0.5 rounded-full font-mono text-xs font-bold tabular-nums ${
                          a.outdated
                            ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                            : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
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
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 font-bold text-xs whitespace-nowrap">
                      <AlertTriangle size={12} aria-hidden="true" /> Pedindo Suporte!
                    </span>
                  ) : top ? (
                    <span
                      className={`inline-flex items-start gap-1 max-w-[200px] ${
                        top.level === 'high'
                          ? 'text-rose-600 dark:text-rose-400'
                          : top.level === 'medium'
                          ? 'text-amber-700 dark:text-amber-300'
                          : 'text-slate-500 dark:text-zinc-400'
                      }`}
                    >
                      {top.level === 'high' ? (
                        <ShieldAlert size={13} className="shrink-0 mt-px" aria-hidden="true" />
                      ) : (
                        <AlertTriangle size={13} className="shrink-0 mt-px" aria-hidden="true" />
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

                <td className="px-4 py-3 text-right">
                  <div className="inline-flex flex-wrap items-center justify-end gap-1.5 max-w-[340px] xl:max-w-none">
                    {!a.onlineNow && (devKey || extractDeviceMacs(a.liveDevice, a).length > 0) && (
                      <button
                        type="button"
                        onClick={() => handleWakeMachine(a, devicePayload)}
                        disabled={wakingKey === (devKey || a.id)}
                        className="min-h-[44px] inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-800 dark:text-amber-300 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 disabled:opacity-50"
                        title="Acordar máquina em standby via Wake-on-LAN"
                      >
                        <Zap size={13} className={wakingKey === (devKey || a.id) ? 'animate-pulse' : ''} aria-hidden="true" />
                        {wakingKey === (devKey || a.id) ? 'Acordando…' : 'Acordar'}
                      </button>
                    )}
                    {a.outdated && devKey && (
                      <button
                        type="button"
                        onClick={() => handleSingleUpdate(a)}
                        disabled={updatingKey === devKey}
                        className="min-h-[44px] inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-brand/10 hover:bg-brand/20 text-brand-aa font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50 tabular-nums"
                        title={`Atualizar remotamente para v${AGENT_VERSION}`}
                      >
                        <ArrowUpCircle size={13} className={updatingKey === devKey ? 'animate-spin' : ''} aria-hidden="true" />
                        v{AGENT_VERSION}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenRemote?.(devicePayload, a, 'screen')}
                      className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-brand hover:bg-brand-dark text-brand-fg font-bold text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                      title="Abrir NexusDesk (Tela Remota Interativa)"
                    >
                      <Monitor size={13} aria-hidden="true" />
                      NexusDesk
                    </button>
                    {canManageAgents && devKey && (
                      <button
                        type="button"
                        onClick={() => handleToggleVaultAccess(a)}
                        disabled={togglingVaultKey === devKey}
                        className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2 rounded-xl border font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 disabled:opacity-50 ${
                          a.vaultAuthorized
                            ? 'bg-emerald-500/15 hover:bg-rose-500/15 border-emerald-500/35 hover:border-rose-500/35 text-emerald-700 dark:text-emerald-300 hover:text-rose-600 dark:hover:text-rose-300'
                            : 'bg-slate-100 hover:bg-sky-50 dark:bg-[#18181b] dark:hover:bg-sky-950/40 border-transparent dark:border-zinc-700 text-slate-500 hover:text-sky-600 dark:text-zinc-400 dark:hover:text-sky-300'
                        }`}
                        title={
                          a.vaultAuthorized
                            ? 'Nexus Vault liberado — clique para revogar neste notebook'
                            : 'Nexus Vault bloqueado — clique para autorizar este notebook'
                        }
                        aria-label={
                          a.vaultAuthorized
                            ? `Revogar acesso ao Nexus Vault em ${displayName}`
                            : `Autorizar Nexus Vault em ${displayName}`
                        }
                      >
                        {a.vaultAuthorized ? <Cloud size={14} aria-hidden="true" /> : <CloudOff size={14} aria-hidden="true" />}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenRemote?.(devicePayload, a, 'optimize')}
                      className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2 rounded-xl bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/30 text-sky-700 dark:text-sky-300 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
                      title="Otimizar e Auditar Máquina (Suite V6)"
                      aria-label={`Otimizar e auditar ${displayName}`}
                    >
                      <Sparkles size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenRemote?.(devicePayload, a, 'terminal')}
                      className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-[#18181b] dark:hover:bg-zinc-800 border border-transparent dark:border-zinc-700 text-slate-700 dark:text-zinc-200 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                      title="Abrir Terminal PowerShell Remoto"
                      aria-label={`Abrir Terminal PowerShell Remoto em ${displayName}`}
                    >
                      <Terminal size={14} aria-hidden="true" />
                    </button>
                    {canManageAgents && !a.onlineNow && a.liveDevice?.deviceKey && (
                      <button
                        type="button"
                        onClick={() => handleRemoveOfflineRegistration(a)}
                        disabled={removingKey === devKey}
                        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2 rounded-xl bg-slate-100 hover:bg-rose-50 dark:bg-[#18181b] dark:hover:bg-rose-950/40 border border-transparent dark:border-zinc-700 text-slate-500 hover:text-rose-600 dark:text-zinc-400 dark:hover:text-rose-400 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 disabled:opacity-50"
                        title="Remover matrícula RMM inativa (ex.: pós-formatação)"
                        aria-label={`Remover matrícula RMM inativa de ${displayName}`}
                      >
                        <Trash2 size={14} aria-hidden="true" />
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
  );

  const renderCardsGrid = (items) => (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5 p-4">
      {items.map((a) => (
        <FleetDeviceCard
          key={a.id}
          item={a}
          canManageAgents={canManageAgents}
          copiedAccessId={copiedAccessId}
          wakingKey={wakingKey}
          updatingKey={updatingKey}
          removingKey={removingKey}
          togglingVaultKey={togglingVaultKey}
          onCopyAccessId={handleCopyAccessId}
          onOpenRemote={onOpenRemote}
          onWakeMachine={handleWakeMachine}
          onSingleUpdate={handleSingleUpdate}
          onRemoveOfflineRegistration={handleRemoveOfflineRegistration}
          onToggleVaultAccess={handleToggleVaultAccess}
        />
      ))}
    </div>
  );

  const renderGroupContent = (items) => {
    if (isUncoveredMode) {
      if (viewMode === 'table') {
        return (
          <>
            <div className="md:hidden grid grid-cols-1 gap-3 p-4">
              {items.map((a) => (
                <UncoveredCard key={a.id} item={a} />
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 dark:bg-[#18181b] text-[11px] font-black uppercase tracking-wider text-slate-500 dark:text-zinc-400 border-b border-slate-200/80 dark:border-zinc-800">
                  <tr>
                    <th className="text-left px-4 py-3">Patrimônio</th>
                    <th className="text-left px-4 py-3">Tipo & Modelo</th>
                    <th className="text-left px-4 py-3">Responsável</th>
                    <th className="text-left px-4 py-3">Filial / Setor</th>
                    <th className="text-right px-4 py-3">Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80">
                  {items.map((a) => {
                    const loc = extractLocation(a);
                    const user = extractDisplayUser(a);
                    const sector = extractSector(a);
                    const typeInfo = extractMachineType(a);
                    return (
                      <tr key={a.id} className="hover:bg-slate-50/70 dark:hover:bg-[#18181b]/60">
                        <td className="px-4 py-3">
                          <Link
                            to={`/assets/${a.id}`}
                            className="min-h-[36px] inline-flex items-center font-mono font-black text-slate-900 dark:text-[#fafafa] hover:text-brand-aa focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
                          >
                            {a.internalId || '—'}
                          </Link>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-700 dark:text-zinc-200">
                          <span className="font-semibold">{a.model || '—'}</span>
                          <span className="ml-2 text-slate-400 dark:text-zinc-500">{typeInfo.label}</span>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-700 dark:text-zinc-200">
                          {user.hasUser ? user.primary : <span className="italic text-slate-400">Sem responsável</span>}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-500 dark:text-zinc-400">
                          {loc.label}
                          {sector.hasSector ? ` · ${sector.label}` : ''}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <Link
                            to={`/assets/${a.id}`}
                            className="min-h-[36px] inline-flex items-center px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#18181b] dark:hover:bg-zinc-800 text-xs font-bold text-slate-700 dark:text-zinc-200"
                          >
                            Ver ativo
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        );
      }

      return (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5 p-4">
          {items.map((a) => (
            <UncoveredCard key={a.id} item={a} />
          ))}
        </div>
      );
    }

    if (viewMode === 'table') {
      return (
        <>
          {/* No mobile, tabela sempre vira cards legiveis */}
          <div className="md:hidden grid grid-cols-1 gap-3 p-4">
            {items.map((a) => (
              <FleetDeviceCard
                key={a.id}
                item={a}
                canManageAgents={canManageAgents}
                copiedAccessId={copiedAccessId}
                wakingKey={wakingKey}
                updatingKey={updatingKey}
                removingKey={removingKey}
                onCopyAccessId={handleCopyAccessId}
                onOpenRemote={onOpenRemote}
                onWakeMachine={handleWakeMachine}
                onSingleUpdate={handleSingleUpdate}
                onRemoveOfflineRegistration={handleRemoveOfflineRegistration}
              />
            ))}
          </div>
          {renderDesktopTable(items)}
        </>
      );
    }

    return renderCardsGrid(items);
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

      {/* Banner de Unificacao de Ativos Duplicados */}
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
            <GitMerge size={14} className={reconcilingAssets ? 'animate-spin' : ''} aria-hidden="true" />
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
            <GitMerge size={14} className={unifyingDuplicates ? 'animate-spin' : ''} aria-hidden="true" />
            {unifyingDuplicates ? 'Unificando…' : `Unificar e Limpar (${totalSupersededCount})`}
          </button>
        </div>
      )}

      {/* Banner de Atualizacao OTA em Lote quando ha agentes desatualizados */}
      {outdatedItems.length > 0 && (
        <div className="p-3.5 rounded-xl bg-brand/5 dark:bg-[#111113] border border-brand/25 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-brand text-brand-fg flex items-center justify-center shrink-0">
              <ArrowUpCircle size={17} aria-hidden="true" />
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
              onClick={() => handleSelectStatusFilter(filter === 'desatualizados' ? 'todas' : 'desatualizados')}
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
              <ArrowUpCircle size={14} className={batchUpdating ? 'animate-spin' : ''} aria-hidden="true" />
              {batchUpdating ? 'Enviando OTA…' : `Atualizar ${outdatedItems.length} máquina(s)`}
            </button>
          </div>
        </div>
      )}

      {/* Barra rapida de Filiais (1 clique para alternar unidade/loja) */}
      {facets.locations.length >= 2 && (
        <div
          className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5"
          role="region"
          aria-label="Atalho rápido por filial"
        >
          <button
            type="button"
            onClick={() => setLocationFilter('')}
            aria-pressed={!locationFilter}
            className={`min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-bold whitespace-nowrap shrink-0 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand tabular-nums ${
              !locationFilter
                ? 'bg-slate-900 text-white border-slate-900 dark:bg-[#fafafa] dark:text-[#09090b] dark:border-[#fafafa] shadow-sm'
                : 'bg-white dark:bg-[#111113] border-slate-200/90 dark:border-zinc-800 text-slate-700 dark:text-zinc-300 hover:border-slate-300 dark:hover:border-zinc-700'
            }`}
          >
            <MapPin size={13} aria-hidden="true" />
            <span>Todas as filiais</span>
            <span className="opacity-75 font-mono">
              {isUncoveredMode ? baseDataset.length : `${statusCounts['online-agora']}/${baseDataset.length}`}
            </span>
          </button>

          {facets.locations.map((loc) => {
            const isActive = locationFilter === loc.key;
            return (
              <button
                key={loc.key}
                type="button"
                onClick={() => setLocationFilter(isActive ? '' : loc.key)}
                aria-pressed={isActive}
                className={`min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-bold whitespace-nowrap shrink-0 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand tabular-nums ${
                  isActive
                    ? 'bg-brand text-brand-fg border-brand shadow-sm'
                    : 'bg-white dark:bg-[#111113] border-slate-200/90 dark:border-zinc-800 text-slate-700 dark:text-zinc-300 hover:border-brand/50'
                }`}
              >
                {!isUncoveredMode && (
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      isActive
                        ? 'bg-white'
                        : loc.online > 0
                        ? 'bg-emerald-500'
                        : 'bg-slate-300 dark:bg-zinc-600'
                    }`}
                  />
                )}
                <span>{loc.label}</span>
                <span className={`font-mono text-[11px] ${isActive ? 'opacity-90' : 'text-slate-500 dark:text-zinc-400'}`}>
                  {isUncoveredMode ? loc.total : `${loc.online}/${loc.total}`}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Alertas da frota (pilulas clicaveis quando existem) */}
      {!isUncoveredMode && alertCounts.length > 0 && (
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
                  : 'bg-white dark:bg-[#111113] border-slate-200 dark:border-zinc-800 text-slate-700 dark:text-zinc-300 hover:border-brand/50'
              }`}
            >
              {ALERT_LABELS[code] || code} <span className="ml-1 tabular-nums opacity-75">{count}</span>
            </button>
          ))}
        </div>
      )}

      {/* Painel de Controle: Busca, Visualizacao, Status e Filtros */}
      <div className="bg-white dark:bg-[#111113] rounded-xl border border-slate-200/90 dark:border-zinc-800 p-3 space-y-3 shadow-sm">
        {/* Linha 1: Busca + Agrupar por + Cards/Lista + CSV */}
        <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <div className="relative flex-1 min-w-0">
              <label htmlFor="fleet-search" className="sr-only">
                Buscar na frota por patrimônio, hostname, ID NexusDesk, usuário, filial ou IP
              </label>
              <Search
                size={14}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-zinc-500"
                aria-hidden="true"
              />
              <input
                id="fleet-search"
                name="fleetSearch"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar patrimônio, ID NexusDesk, usuário, filial, IP…"
                aria-label="Buscar na frota"
                className="w-full h-[44px] pl-9 pr-9 py-2 rounded-lg bg-slate-50 dark:bg-[#18181b] border border-slate-200 dark:border-zinc-800 text-xs text-slate-800 dark:text-[#fafafa] placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="Limpar busca"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>

            {/* Botao de filtros colapsaveis apenas no mobile */}
            <button
              type="button"
              onClick={() => setShowMobileFilters((v) => !v)}
              aria-expanded={showMobileFilters}
              className="md:hidden h-[44px] px-3 py-2 rounded-lg border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-[#18181b] text-xs font-bold text-slate-700 dark:text-zinc-200 inline-flex items-center gap-1.5 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
              <span>Filtros{secondaryFilterCount > 0 ? ` (${secondaryFilterCount})` : ''}</span>
            </button>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {/* Agrupar por */}
            <div className="inline-flex items-center">
              <label htmlFor="fleet-group-by" className="sr-only">
                Agrupar máquinas por
              </label>
              <div className="relative">
                <Layers
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 dark:text-zinc-500"
                  aria-hidden="true"
                />
                <select
                  id="fleet-group-by"
                  aria-label="Agrupar por"
                  value={effectiveGroupBy}
                  onChange={(e) => handleChangeGroupBy(e.target.value)}
                  className="h-[44px] pl-8 pr-7 py-2 rounded-lg bg-slate-50 dark:bg-[#18181b] border border-slate-200 dark:border-zinc-800 text-xs font-semibold text-slate-800 dark:text-[#fafafa] dark:[&_option]:bg-[#111113] dark:[&_option]:text-[#fafafa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  {GROUP_OPTIONS.filter((opt) => opt.id !== 'sector' || facets.hasRealSectors).map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Alternar Cards / Lista */}
            <div
              className="inline-flex h-[44px] items-center rounded-lg bg-slate-100 dark:bg-[#18181b] p-1 border border-slate-200/80 dark:border-zinc-800"
              role="group"
              aria-label="Modo de visualização"
            >
              <button
                type="button"
                onClick={() => handleChangeViewMode('cards')}
                aria-pressed={viewMode === 'cards'}
                className={`h-[34px] inline-flex items-center gap-1.5 px-3 rounded-md text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                  viewMode === 'cards'
                    ? 'bg-white dark:bg-[#111113] text-slate-900 dark:text-[#fafafa] shadow-sm'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                <LayoutGrid size={14} aria-hidden="true" />
                <span>Cards</span>
              </button>
              <button
                type="button"
                onClick={() => handleChangeViewMode('table')}
                aria-pressed={viewMode === 'table'}
                className={`h-[34px] inline-flex items-center gap-1.5 px-3 rounded-md text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                  viewMode === 'table'
                    ? 'bg-white dark:bg-[#111113] text-slate-900 dark:text-[#fafafa] shadow-sm'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                <List size={14} aria-hidden="true" />
                <span>Lista</span>
              </button>
            </div>

            <button
              type="button"
              onClick={exportCsv}
              disabled={!baseDataset.length}
              title={
                hasAnyFilter
                  ? `Exportar ${filteredAndSorted.length} máquina(s) filtrada(s) em CSV`
                  : 'Exportar frota em CSV'
              }
              className="h-[44px] px-3 py-2 rounded-lg border border-slate-200 dark:border-zinc-800 text-xs font-semibold text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-[#18181b] flex items-center gap-1.5 disabled:opacity-40 shrink-0 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand tabular-nums"
            >
              <Download size={14} aria-hidden="true" />
              <span>CSV{hasAnyFilter ? ` (${filteredAndSorted.length})` : ''}</span>
            </button>
          </div>
        </div>

        {/* Linha 2: Abas de Status em largura total (todas visiveis sem corte no desktop) */}
        <div
          className="flex gap-1 overflow-x-auto no-scrollbar pt-2 border-t border-slate-100 dark:border-zinc-800/80"
          role="group"
          aria-label="Filtrar por situação"
        >
          {STATUS_FILTERS.map((f) => {
            const count = statusCounts[f.id] ?? 0;
            const isSelected = filter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => handleSelectStatusFilter(f.id)}
                aria-pressed={isSelected}
                className={`min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand tabular-nums inline-flex items-center gap-1.5 ${
                  isSelected
                    ? 'bg-slate-900 text-white dark:bg-[#fafafa] dark:text-[#09090b] shadow-sm'
                    : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-[#18181b]'
                }`}
              >
                <span>{f.label}</span>
                <span
                  className={`text-[11px] font-mono ${
                    isSelected ? 'opacity-80' : 'text-slate-400 dark:text-zinc-500'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Linha 3: Filtros dedicados (Filial, Usuario, Setor, Tipo, Versao) + Ordenar */}
        <div
          className={`${
            showMobileFilters ? 'grid' : 'hidden md:grid'
          } grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800/80`}
        >
            {/* Filial */}
            <div>
              <label htmlFor="fleet-filter-location" className="sr-only">
                Filtrar por filial
              </label>
              <select
                id="fleet-filter-location"
                aria-label="Filtrar por filial"
                value={locationFilter}
                onChange={(e) => setLocationFilter(e.target.value)}
                className={selectCls}
              >
                <option value="">Todas as filiais ({facets.locations.length})</option>
                {facets.locations.map((loc) => (
                  <option key={loc.key} value={loc.key}>
                    {loc.label} ({isUncoveredMode ? loc.total : `${loc.online}/${loc.total} online`})
                  </option>
                ))}
              </select>
            </div>

            {/* Usuario / Responsavel */}
            <div>
              <label htmlFor="fleet-filter-user" className="sr-only">
                Filtrar por usuário ou responsável
              </label>
              <select
                id="fleet-filter-user"
                aria-label="Filtrar por usuário"
                value={userFilter}
                onChange={(e) => setUserFilter(e.target.value)}
                className={selectCls}
              >
                <option value="">Todos os usuários ({facets.users.length})</option>
                {facets.users.map((u) => (
                  <option key={u.key} value={u.key}>
                    {u.label} ({u.total})
                  </option>
                ))}
              </select>
            </div>

            {/* Setor (apenas se houver setores cadastrados na frota) */}
            {facets.hasRealSectors && (
              <div>
                <label htmlFor="fleet-filter-sector" className="sr-only">
                  Filtrar por setor
                </label>
                <select
                  id="fleet-filter-sector"
                  aria-label="Filtrar por setor"
                  value={sectorFilter}
                  onChange={(e) => setSectorFilter(e.target.value)}
                  className={selectCls}
                >
                  <option value="">Todos os setores</option>
                  {facets.sectors.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.label} ({s.total})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Tipo */}
            <div>
              <label htmlFor="fleet-filter-type" className="sr-only">
                Filtrar por tipo de equipamento
              </label>
              <select
                id="fleet-filter-type"
                aria-label="Filtrar por tipo"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className={selectCls}
              >
                <option value="">Todos os tipos</option>
                {facets.types.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label} ({t.total})
                  </option>
                ))}
              </select>
            </div>

            {/* Versao do agente */}
            {!isUncoveredMode && (
              <div>
                <label htmlFor="fleet-filter-version" className="sr-only">
                  Filtrar por versão do agente
                </label>
                <select
                  id="fleet-filter-version"
                  aria-label="Filtrar por versão do agente"
                  value={versionFilter}
                  onChange={(e) => setVersionFilter(e.target.value)}
                  className={selectCls}
                >
                  <option value="">Todas as versões</option>
                  <option value="__updated__">{LATEST_VERSION_LABEL}</option>
                  <option value="__outdated__">Desatualizados ({outdatedItems.length})</option>
                  {facets.versions.map((v) => (
                    <option key={v.key} value={v.key}>
                      {v.label} ({v.total})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Ordenacao */}
            <div className="relative">
              <label htmlFor="fleet-sort-by" className="sr-only">
                Ordenar máquinas por
              </label>
              <ArrowUpDown
                size={13}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 dark:text-zinc-500"
                aria-hidden="true"
              />
              <select
                id="fleet-sort-by"
                aria-label="Ordenar por"
                value={sortBy}
                onChange={(e) => handleChangeSortBy(e.target.value)}
                className={`${selectCls} pl-8`}
              >
                {SORT_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
        </div>

        {/* Resumo da exibicao + Chips de filtros ativos + Recolher/Expandir grupos */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800/80 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-slate-600 dark:text-zinc-300 font-semibold tabular-nums">
              Exibindo <strong className="text-slate-900 dark:text-[#fafafa]">{filteredAndSorted.length}</strong> de{' '}
              {baseDataset.length} {baseDataset.length === 1 ? 'máquina' : 'máquinas'}
              {!isUncoveredMode && filteredAndSorted.length > 0 && (
                <span className="ml-1.5 text-emerald-600 dark:text-emerald-400 font-bold">
                  · {onlineInFilteredCount} ao vivo
                </span>
              )}
            </span>

            {activeFilterChips.map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={chip.onRemove}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-brand/10 border border-brand/25 text-brand-aa font-bold text-[11px] hover:bg-brand/20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                aria-label={`Remover filtro ${chip.label}`}
              >
                <span>{chip.label}</span>
                <X size={12} aria-hidden="true" />
              </button>
            ))}

            {hasAnyFilter && (
              <button
                type="button"
                onClick={handleClearAllFilters}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold text-slate-500 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-[#fafafa] hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <RotateCcw size={12} aria-hidden="true" />
                Limpar filtros
              </button>
            )}
          </div>

          {effectiveGroupBy !== 'none' && groups.length > 1 && (
            <button
              type="button"
              onClick={handleToggleAllGroups}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            >
              {allGroupsCollapsed ? 'Expandir todos os grupos' : 'Recolher todos os grupos'}
            </button>
          )}
        </div>
      </div>

      {/* Conteudo Principal (Agrupado ou Plano) */}
      {filteredAndSorted.length === 0 ? (
        <div className="bg-white dark:bg-[#111113] rounded-xl border border-slate-200/90 dark:border-zinc-800 p-10 text-center space-y-3 shadow-sm">
          <div className="w-11 h-11 rounded-xl bg-slate-100 dark:bg-[#18181b] text-slate-400 dark:text-zinc-500 mx-auto flex items-center justify-center">
            <Filter size={20} aria-hidden="true" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-bold text-slate-900 dark:text-[#fafafa]">
              {isUncoveredMode && !activeFilterChips.length
                ? 'Todos os computadores ativos já possuem o agente instalado.'
                : baseDataset.length > 0
                ? 'Nenhuma máquina encontrada com os filtros aplicados.'
                : 'Nenhuma máquina com o agente ainda.'}
            </p>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              {baseDataset.length > 0
                ? 'Ajuste a filial, usuário, status ou termo de busca para visualizar outros equipamentos.'
                : 'Instale o NexusAgent.exe pela aba "Instalar & Atualizar (.EXE)" para monitorar a frota.'}
            </p>
          </div>
          {hasAnyFilter && (
            <button
              type="button"
              onClick={handleClearAllFilters}
              className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-brand hover:bg-brand-dark text-brand-fg font-bold text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            >
              <RotateCcw size={14} aria-hidden="true" />
              Limpar todos os filtros
            </button>
          )}
        </div>
      ) : effectiveGroupBy === 'none' ? (
        <div className="bg-white dark:bg-[#111113] rounded-xl border border-slate-200/90 dark:border-zinc-800 shadow-sm overflow-hidden">
          {renderGroupContent(filteredAndSorted)}
        </div>
      ) : (
        <div className="space-y-3.5">
          {groups.map((group) => {
            const isCollapsed = Boolean(collapsedGroups[group.key]);
            return (
              <section
                key={group.key}
                className="bg-white dark:bg-[#111113] rounded-xl border border-slate-200/90 dark:border-zinc-800 shadow-sm overflow-hidden"
                aria-label={`Grupo ${group.label}`}
              >
                <button
                  type="button"
                  onClick={() => toggleGroupCollapsed(group.key)}
                  aria-expanded={!isCollapsed}
                  className="w-full min-h-[52px] px-4 py-3 bg-slate-50/80 dark:bg-[#18181b]/80 hover:bg-slate-100/80 dark:hover:bg-zinc-800/70 border-b border-slate-200/70 dark:border-zinc-800 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="text-slate-400 dark:text-zinc-500 shrink-0">
                      {isCollapsed ? (
                        <ChevronRight size={16} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={16} aria-hidden="true" />
                      )}
                    </span>
                    <span className="p-1.5 rounded-lg bg-white dark:bg-[#111113] border border-slate-200/80 dark:border-zinc-700 text-brand-aa shrink-0">
                      <GroupHeaderIcon groupBy={effectiveGroupBy} />
                    </span>
                    <div className="min-w-0">
                      <h3 className="text-sm font-black text-slate-900 dark:text-[#fafafa] truncate">
                        {group.label}
                      </h3>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end tabular-nums">
                    {!isUncoveredMode && (
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold ${
                          group.online > 0
                            ? 'bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200/80 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300'
                            : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            group.online > 0 ? 'bg-emerald-500' : 'bg-slate-400 dark:bg-zinc-500'
                          }`}
                        />
                        {group.online}/{group.total} ao vivo
                      </span>
                    )}
                    {isUncoveredMode && (
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-xs font-bold">
                        {group.total} {group.total === 1 ? 'máquina' : 'máquinas'}
                      </span>
                    )}
                    {!isUncoveredMode && group.supportOpen > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 text-xs font-bold">
                        <AlertTriangle size={11} aria-hidden="true" />
                        {group.supportOpen} suporte
                      </span>
                    )}
                    {!isUncoveredMode && group.alerts > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-rose-50 dark:bg-rose-950/50 border border-rose-200/80 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-xs font-bold">
                        <ShieldAlert size={11} aria-hidden="true" />
                        {group.alerts} {group.alerts === 1 ? 'alerta' : 'alertas'}
                      </span>
                    )}
                    {!isUncoveredMode && group.outdated > 0 && (
                      <span className="hidden sm:inline-flex items-center gap-1 px-2 py-1 rounded-full bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 text-xs font-bold">
                        <ArrowUpCircle size={11} aria-hidden="true" />
                        {group.outdated} desat.
                      </span>
                    )}
                  </div>
                </button>

                {!isCollapsed && (
                  <div className="bg-slate-50/30 dark:bg-[#09090b]/40">
                    {renderGroupContent(group.items)}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default FleetTab;
