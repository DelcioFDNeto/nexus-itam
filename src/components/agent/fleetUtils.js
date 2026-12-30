// src/components/agent/fleetUtils.js
// -----------------------------------------------------------------------------
// Utilitarios puros de filtragem, facetas, ordenacao e agrupamento da Frota RMM.
// -----------------------------------------------------------------------------
import { AGENT_VERSION } from '../../utils/agentInventory';

export const NO_LOCATION_KEY = '__sem_local__';
export const NO_USER_KEY = '__sem_usuario__';
export const NO_SECTOR_KEY = '__sem_setor__';
export const NO_TYPE_KEY = '__outro_tipo__';

export const STANDALONE_LOCATION_PLACEHOLDER = 'Conectado via NexusAgent.exe';

export const normText = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

const cleanStr = (value) => {
  const s = String(value ?? '').trim();
  if (!s || s === '—' || s === '-' || s.toLowerCase() === 'n/a') return '';
  return s;
};

/**
 * Extrai o nome curto do login Windows ("SHL-ANA-NTB-005\\SHINERAY18" -> "SHINERAY18").
 */
export const formatShortWindowsUser = (rawLogin) => {
  const s = cleanStr(rawLogin);
  if (!s) return '';
  const parts = s.split(/\\|\//);
  return parts[parts.length - 1] || s;
};

/**
 * Resolve o usuario exibido e a chave de filtro:
 * - Prioriza o responsavel patrimonial (assignedTo) quando preenchido;
 * - Mantem o login do Windows como informacao secundaria quando diferente;
 * - Caso nao haja responsavel, promove o login Windows a primario.
 */
export const extractDisplayUser = (item) => {
  const assigned = cleanStr(item?.assignedTo);
  const rawLogin = cleanStr(item?.liveDevice?.loggedUser || item?.agent?.loggedUser);
  const shortLogin = formatShortWindowsUser(rawLogin);

  if (assigned) {
    const sameAsLogin =
      rawLogin && (normText(assigned) === normText(rawLogin) || normText(assigned) === normText(shortLogin));
    return {
      primary: assigned,
      secondary: sameAsLogin ? '' : shortLogin,
      rawLogin,
      filterKey: normText(assigned),
      filterLabel: assigned,
      hasUser: true,
    };
  }

  if (rawLogin) {
    return {
      primary: shortLogin,
      secondary: rawLogin !== shortLogin ? rawLogin : '',
      rawLogin,
      filterKey: normText(shortLogin),
      filterLabel: shortLogin,
      hasUser: true,
    };
  }

  return {
    primary: 'Sem responsável',
    secondary: '',
    rawLogin: '',
    filterKey: NO_USER_KEY,
    filterLabel: 'Sem responsável',
    hasUser: false,
  };
};

/**
 * Resolve a filial / unidade do equipamento.
 */
export const extractLocation = (item) => {
  const raw = cleanStr(item?.location);
  if (!raw || raw === STANDALONE_LOCATION_PLACEHOLDER || normText(raw) === 'local nao definido') {
    return {
      key: NO_LOCATION_KEY,
      label: item?.isStandaloneLive ? 'Recém conectado (sem filial)' : 'Sem filial definida',
      groupLabel: 'Sem filial definida',
      hasLocation: false,
    };
  }
  return {
    key: normText(raw),
    label: raw,
    groupLabel: raw,
    hasLocation: true,
  };
};

/**
 * Resolve setor / departamento do equipamento.
 */
export const extractSector = (item) => {
  const raw = cleanStr(item?.sector || item?.department);
  if (!raw) {
    return {
      key: NO_SECTOR_KEY,
      label: 'Sem setor',
      hasSector: false,
    };
  }
  return {
    key: normText(raw),
    label: raw,
    hasSector: true,
  };
};

/**
 * Resolve o tipo do equipamento (Notebook, Computador, Servidor, etc.).
 */
export const extractMachineType = (item) => {
  const raw = cleanStr(item?.type);
  if (raw) return { key: normText(raw), label: raw };
  const model = normText(item?.model || item?.agent?.os || '');
  if (model.includes('server') || model.includes('servidor')) {
    return { key: 'servidor', label: 'Servidor' };
  }
  if (model.includes('notebook') || model.includes('laptop') || model.includes('inspiron') || model.includes('aspire') || model.includes('ideapad') || model.includes('thinkpad') || model.includes('latitude') || model.includes('book')) {
    return { key: 'notebook', label: 'Notebook' };
  }
  if (item?.isStandaloneLive) {
    return { key: 'computador', label: 'Computador' };
  }
  return { key: NO_TYPE_KEY, label: 'Outro' };
};

/**
 * Nome principal exibido na maquina (prioriza hostname ao vivo -> hostname agente -> internalId).
 */
export const getMachineDisplayName = (item) =>
  cleanStr(item?.liveDevice?.hostname) ||
  cleanStr(item?.agent?.hostname) ||
  cleanStr(item?.internalId) ||
  'Sem identificação';

/**
 * Retorna se a maquina comunicou nas ultimas 24h (inclui Online Ao Vivo).
 */
export const isCommunicating24h = (item) => {
  if (item?.onlineNow) return true;
  if (item?.health?.state === 'online') return true;
  if (typeof item?.health?.days === 'number' && item.health.days <= 1 && item?.health?.seen) return true;
  return false;
};

/**
 * Gera facetas dinamicas (filiais, usuarios, setores, tipos, versoes) com contagens.
 */
export const buildFleetFacets = (items = []) => {
  const locMap = new Map();
  const userMap = new Map();
  const sectorMap = new Map();
  const typeMap = new Map();
  const versionMap = new Map();

  items.forEach((item) => {
    const loc = extractLocation(item);
    const locEntry = locMap.get(loc.key) || {
      key: loc.key,
      label: loc.groupLabel,
      total: 0,
      online: 0,
      alerts: 0,
      hasLocation: loc.hasLocation,
    };
    locEntry.total += 1;
    if (item.onlineNow) locEntry.online += 1;
    if ((item.agent?.alerts || []).length > 0 || item.liveDevice?.supportRequest?.status === 'open') {
      locEntry.alerts += 1;
    }
    locMap.set(loc.key, locEntry);

    const user = extractDisplayUser(item);
    const userEntry = userMap.get(user.filterKey) || {
      key: user.filterKey,
      label: user.filterLabel,
      total: 0,
      online: 0,
      hasUser: user.hasUser,
    };
    userEntry.total += 1;
    if (item.onlineNow) userEntry.online += 1;
    userMap.set(user.filterKey, userEntry);

    const sector = extractSector(item);
    const sectorEntry = sectorMap.get(sector.key) || {
      key: sector.key,
      label: sector.label,
      total: 0,
      hasSector: sector.hasSector,
    };
    sectorEntry.total += 1;
    sectorMap.set(sector.key, sectorEntry);

    const type = extractMachineType(item);
    const typeEntry = typeMap.get(type.key) || {
      key: type.key,
      label: type.label,
      total: 0,
    };
    typeEntry.total += 1;
    typeMap.set(type.key, typeEntry);

    const ver = cleanStr(item.agentVersion);
    if (ver) {
      const verEntry = versionMap.get(ver) || { key: ver, label: `v${ver}`, total: 0 };
      verEntry.total += 1;
      versionMap.set(ver, verEntry);
    }
  });

  const sortAlphaWithFallbackLast = (list, hasFlag) =>
    list.sort((a, b) => {
      if (a[hasFlag] !== b[hasFlag]) return a[hasFlag] ? -1 : 1;
      return a.label.localeCompare(b.label, 'pt-BR', { numeric: true, sensitivity: 'base' });
    });

  const locations = sortAlphaWithFallbackLast(Array.from(locMap.values()), 'hasLocation');
  const users = sortAlphaWithFallbackLast(Array.from(userMap.values()), 'hasUser');
  const sectors = sortAlphaWithFallbackLast(Array.from(sectorMap.values()), 'hasSector');
  const hasRealSectors = sectors.some((s) => s.hasSector);
  const types = Array.from(typeMap.values()).sort((a, b) =>
    a.label.localeCompare(b.label, 'pt-BR', { sensitivity: 'base' })
  );
  const versions = Array.from(versionMap.values()).sort((a, b) =>
    b.key.localeCompare(a.key, undefined, { numeric: true })
  );

  return {
    locations,
    users,
    sectors: hasRealSectors ? sectors : [],
    hasRealSectors,
    types,
    versions,
  };
};

/**
 * Aplica todos os filtros ativos da barra de ferramentas.
 */
export const filterFleetItems = (items = [], filters = {}) => {
  const {
    statusFilter = 'todas',
    alertCode = '',
    locationFilter = '',
    userFilter = '',
    sectorFilter = '',
    typeFilter = '',
    versionFilter = '',
    search = '',
  } = filters;

  const q = normText(search.trim());

  return items.filter((a) => {
    const alerts = a.agent?.alerts || [];

    if (statusFilter === 'online-agora' && !a.onlineNow) return false;
    if (statusFilter === 'vault-autorizado' && !a.vaultAuthorized) return false;
    if (statusFilter === 'comunicando-24h' && !isCommunicating24h(a)) return false;
    if (statusFilter === 'desatualizados' && !a.outdated) return false;
    if (statusFilter === 'alertas' && !alerts.length && a.liveDevice?.supportRequest?.status !== 'open') {
      return false;
    }
    if (statusFilter === 'criticos' && !alerts.some((al) => al.level === 'high')) return false;
    if (statusFilter === 'sem-comunicacao' && a.health?.state !== 'stale') return false;

    if (alertCode && !alerts.some((al) => al.code === alertCode)) return false;

    if (locationFilter && extractLocation(a).key !== locationFilter) return false;

    if (userFilter) {
      const user = extractDisplayUser(a);
      if (user.filterKey !== userFilter) return false;
    }

    if (sectorFilter && extractSector(a).key !== sectorFilter) return false;

    if (typeFilter && extractMachineType(a).key !== typeFilter) return false;

    if (versionFilter) {
      if (versionFilter === '__updated__') {
        if (a.outdated || !a.agentVersion) return false;
      } else if (versionFilter === '__outdated__') {
        if (!a.outdated) return false;
      } else if (cleanStr(a.agentVersion) !== versionFilter) {
        return false;
      }
    }

    if (!q) return true;

    return normText(
      [
        a.internalId,
        a.accessId,
        a.accessId?.replace(/\s+/g, ''),
        a.model,
        a.type,
        a.serialNumber,
        a.liveDevice?.hostname,
        a.agent?.hostname,
        a.liveDevice?.loggedUser,
        a.agent?.loggedUser,
        a.assignedTo,
        a.location,
        a.sector,
        a.department,
        a.liveDevice?.ipAddress,
        a.agent?.ip,
        a.agentVersion,
        a.agentVersion ? `v${a.agentVersion}` : '',
      ].join(' ')
    ).includes(q);
  });
};

const statusPriority = (item) => {
  if (item.liveDevice?.supportRequest?.status === 'open') return 0;
  if (item.onlineNow) return 1;
  if (isCommunicating24h(item)) return 2;
  if (item.health?.state === 'stale') return 4;
  return 3;
};

const alertSeverityScore = (item) => {
  let score = 0;
  if (item.liveDevice?.supportRequest?.status === 'open') score += 1000;
  (item.agent?.alerts || []).forEach((al) => {
    if (al.level === 'high') score += 100;
    else if (al.level === 'medium') score += 10;
    else score += 1;
  });
  return score;
};

const lastSeenTimestamp = (item) => {
  if (item.onlineNow) return Number.MAX_SAFE_INTEGER;
  const seen = item.health?.seen;
  if (!seen) return 0;
  if (seen instanceof Date) return seen.getTime();
  if (typeof seen?.toDate === 'function') return seen.toDate().getTime();
  const parsed = new Date(seen).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
};

const compareByName = (a, b) =>
  getMachineDisplayName(a).localeCompare(getMachineDisplayName(b), 'pt-BR', {
    numeric: true,
    sensitivity: 'base',
  });

/**
 * Ordena a lista de maquinas pelo criterio escolhido.
 */
export const sortFleetItems = (items = [], sortBy = 'status') => {
  const copy = [...items];
  copy.sort((a, b) => {
    if (sortBy === 'name') {
      return compareByName(a, b);
    }
    if (sortBy === 'location') {
      const la = extractLocation(a);
      const lb = extractLocation(b);
      if (la.hasLocation !== lb.hasLocation) return la.hasLocation ? -1 : 1;
      const cmpLoc = la.groupLabel.localeCompare(lb.groupLabel, 'pt-BR', { numeric: true, sensitivity: 'base' });
      if (cmpLoc !== 0) return cmpLoc;
      const cmpStatus = statusPriority(a) - statusPriority(b);
      return cmpStatus !== 0 ? cmpStatus : compareByName(a, b);
    }
    if (sortBy === 'user') {
      const ua = extractDisplayUser(a);
      const ub = extractDisplayUser(b);
      if (ua.hasUser !== ub.hasUser) return ua.hasUser ? -1 : 1;
      const cmpUser = ua.primary.localeCompare(ub.primary, 'pt-BR', { numeric: true, sensitivity: 'base' });
      if (cmpUser !== 0) return cmpUser;
      const cmpStatus = statusPriority(a) - statusPriority(b);
      return cmpStatus !== 0 ? cmpStatus : compareByName(a, b);
    }
    if (sortBy === 'ram') {
      const ra = a.liveDevice?.metrics?.ramPercent ?? -1;
      const rb = b.liveDevice?.metrics?.ramPercent ?? -1;
      return rb !== ra ? rb - ra : compareByName(a, b);
    }
    if (sortBy === 'cpu') {
      const ca = a.liveDevice?.metrics?.cpuPercent ?? -1;
      const cb = b.liveDevice?.metrics?.cpuPercent ?? -1;
      return cb !== ca ? cb - ca : compareByName(a, b);
    }
    if (sortBy === 'disk') {
      const da = a.liveDevice?.metrics?.diskPercent ?? -1;
      const db = b.liveDevice?.metrics?.diskPercent ?? -1;
      return db !== da ? db - da : compareByName(a, b);
    }
    if (sortBy === 'alerts') {
      const sa = alertSeverityScore(a);
      const sb = alertSeverityScore(b);
      return sb !== sa ? sb - sa : compareByName(a, b);
    }
    if (sortBy === 'lastSeen') {
      const ta = lastSeenTimestamp(a);
      const tb = lastSeenTimestamp(b);
      return tb !== ta ? tb - ta : compareByName(a, b);
    }

    // Default: 'status' (suporte aberto -> online ao vivo -> comunicando -> offline -> nome A-Z)
    const pa = statusPriority(a);
    const pb = statusPriority(b);
    if (pa !== pb) return pa - pb;
    const sa = alertSeverityScore(a);
    const sb = alertSeverityScore(b);
    if (sa !== sb) return sb - sa;
    return compareByName(a, b);
  });
  return copy;
};

const STATUS_GROUP_ORDER = {
  support: 0,
  online: 1,
  recent: 2,
  stale: 3,
  uncovered: 4,
};

/**
 * Agrupa os itens ja filtrados e ordenados por Filial, Usuario, Setor ou Situacao.
 */
export const groupFleetItems = (items = [], groupBy = 'location', isUncoveredMode = false) => {
  if (groupBy === 'none') {
    return [
      {
        key: '__all__',
        label: 'Todas as máquinas',
        items,
        total: items.length,
        online: items.filter((i) => i.onlineNow).length,
        alerts: items.filter((i) => (i.agent?.alerts || []).length > 0).length,
        supportOpen: items.filter((i) => i.liveDevice?.supportRequest?.status === 'open').length,
        outdated: items.filter((i) => i.outdated).length,
        sortRank: 0,
        hasRealKey: true,
      },
    ];
  }

  const map = new Map();

  items.forEach((item) => {
    let key;
    let label;
    let sortRank = 0;
    let hasRealKey = true;

    if (groupBy === 'user') {
      const u = extractDisplayUser(item);
      key = u.filterKey;
      label = u.filterLabel;
      hasRealKey = u.hasUser;
    } else if (groupBy === 'sector') {
      const s = extractSector(item);
      key = s.key;
      label = s.label;
      hasRealKey = s.hasSector;
    } else if (groupBy === 'status') {
      if (isUncoveredMode) {
        key = 'uncovered';
        label = 'Sem agente instalado';
        sortRank = STATUS_GROUP_ORDER.uncovered;
      } else if (item.liveDevice?.supportRequest?.status === 'open') {
        key = 'support';
        label = 'Pedindo suporte agora';
        sortRank = STATUS_GROUP_ORDER.support;
      } else if (item.onlineNow) {
        key = 'online';
        label = 'Online Ao Vivo';
        sortRank = STATUS_GROUP_ORDER.online;
      } else if (item.health?.state === 'stale') {
        key = 'stale';
        label = 'Sem comunicação';
        sortRank = STATUS_GROUP_ORDER.stale;
      } else {
        key = 'recent';
        label = 'Comunicando (offline agora)';
        sortRank = STATUS_GROUP_ORDER.recent;
      }
    } else {
      // 'location' (Por Filial)
      const l = extractLocation(item);
      key = l.key;
      label = l.groupLabel;
      hasRealKey = l.hasLocation;
    }

    const group = map.get(key) || {
      key,
      label,
      items: [],
      total: 0,
      online: 0,
      alerts: 0,
      supportOpen: 0,
      outdated: 0,
      sortRank,
      hasRealKey,
    };
    group.items.push(item);
    group.total += 1;
    if (item.onlineNow) group.online += 1;
    if ((item.agent?.alerts || []).length > 0) group.alerts += 1;
    if (item.liveDevice?.supportRequest?.status === 'open') group.supportOpen += 1;
    if (item.outdated) group.outdated += 1;
    map.set(key, group);
  });

  const groups = Array.from(map.values());
  groups.sort((a, b) => {
    if (groupBy === 'status') return a.sortRank - b.sortRank;
    if (a.hasRealKey !== b.hasRealKey) return a.hasRealKey ? -1 : 1;
    return a.label.localeCompare(b.label, 'pt-BR', { numeric: true, sensitivity: 'base' });
  });

  return groups;
};

/**
 * Retorna classes de cor para barras de CPU/RAM/Disco de acordo com o consumo.
 */
export const getMetricBarTone = (percent) => {
  const val = Number(percent) || 0;
  if (val >= 90) {
    return {
      bar: 'bg-rose-500',
      text: 'text-rose-600 dark:text-rose-400',
    };
  }
  if (val >= 75) {
    return {
      bar: 'bg-amber-500',
      text: 'text-amber-700 dark:text-amber-300',
    };
  }
  return {
    bar: 'bg-emerald-500',
    text: 'text-slate-700 dark:text-zinc-200',
  };
};

export const SORT_OPTIONS = [
  { id: 'status', label: 'Online primeiro' },
  { id: 'name', label: 'Patrimônio (A–Z)' },
  { id: 'location', label: 'Filial (A–Z)' },
  { id: 'user', label: 'Responsável (A–Z)' },
  { id: 'ram', label: 'Maior uso de RAM' },
  { id: 'cpu', label: 'Maior uso de CPU' },
  { id: 'disk', label: 'Maior uso de Disco' },
  { id: 'alerts', label: 'Mais alertas' },
  { id: 'lastSeen', label: 'Último sinal' },
];

export const GROUP_OPTIONS = [
  { id: 'location', label: 'Por Filial' },
  { id: 'user', label: 'Por Usuário' },
  { id: 'sector', label: 'Por Setor' },
  { id: 'status', label: 'Por Situação' },
  { id: 'none', label: 'Sem agrupamento' },
];

export const LATEST_VERSION_LABEL = `Atualizados (v${AGENT_VERSION})`;
