// src/components/agent/FleetDeviceCard.jsx
// -----------------------------------------------------------------------------
// Cartao visual de dispositivo gerenciado na Frota & NexusDesk.
// Usado na visao em Grade, dentro dos grupos por Filial/Usuario e no Mobile.
// -----------------------------------------------------------------------------
import React from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpCircle,
  Building2,
  Check,
  Cloud,
  CloudOff,
  Copy,
  Globe,
  Laptop,
  MapPin,
  Monitor,
  Server,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  User,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import { AGENT_VERSION } from '../../utils/agentInventory';
import { extractDeviceMacs } from '../../services/rmmService';
import {
  extractDisplayUser,
  extractLocation,
  extractMachineType,
  extractSector,
  getMachineDisplayName,
  getMetricBarTone,
} from './fleetUtils';

const MetricBar = ({ label, value }) => {
  const pct = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  const tone = getMetricBarTone(pct);
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px] leading-none">
        <span className="font-semibold text-slate-500 dark:text-zinc-400">{label}</span>
        <span className={`font-mono font-bold tabular-nums ${tone.text}`}>{pct}%</span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ${tone.bar}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
};

const TypeIcon = ({ typeKey, size = 14 }) => {
  if (typeKey === 'servidor') return <Server size={size} aria-hidden="true" />;
  if (typeKey === 'notebook') return <Laptop size={size} aria-hidden="true" />;
  return <Monitor size={size} aria-hidden="true" />;
};

const FleetDeviceCard = ({
  item,
  canManageAgents = false,
  copiedAccessId = '',
  wakingKey = '',
  updatingKey = '',
  removingKey = '',
  togglingVaultKey = '',
  onCopyAccessId,
  onOpenRemote,
  onWakeMachine,
  onSingleUpdate,
  onRemoveOfflineRegistration,
  onToggleVaultAccess,
}) => {
  const displayName = getMachineDisplayName(item);
  const userInfo = extractDisplayUser(item);
  const locInfo = extractLocation(item);
  const sectorInfo = extractSector(item);
  const typeInfo = extractMachineType(item);
  const metrics = item.liveDevice?.metrics;
  const alerts = item.agent?.alerts || [];
  const topAlert = alerts[0];
  const hasSupportRequest = item.liveDevice?.supportRequest?.status === 'open';
  const ip = item.liveDevice?.ipAddress || item.agent?.ip || '';
  const devKey = item.liveDevice?.deviceKey || item.agent?.deviceKey;
  const wakeId = devKey || item.id;
  const canWake = !item.onlineNow && (devKey || extractDeviceMacs(item.liveDevice, item).length > 0);
  const canRemoveOffline = canManageAgents && !item.onlineNow && Boolean(item.liveDevice?.deviceKey);
  const showInternalIdSub =
    item.internalId && item.internalId.trim().toUpperCase() !== displayName.trim().toUpperCase();

  const devicePayload = item.liveDevice || {
    deviceKey: devKey || item.serialNumber || item.internalId,
    accessId: item.accessId,
    hostname: item.agent?.hostname || item.internalId,
    internalId: item.internalId,
    loggedUser: item.agent?.loggedUser || item.assignedTo,
    ipAddress: item.agent?.ip,
    osCaption: item.agent?.os,
    agentVersion: item.agentVersion,
  };

  const isCopied = Boolean(item.accessId) && copiedAccessId === item.accessId;

  return (
    <article
      className={`group min-w-0 overflow-hidden flex flex-col justify-between rounded-xl border bg-white dark:bg-[#111113] p-4 shadow-sm transition-all hover:shadow-md ${
        hasSupportRequest
          ? 'border-amber-400/80 dark:border-amber-700/80 ring-1 ring-amber-400/30'
          : item.onlineNow
          ? 'border-slate-200/90 dark:border-zinc-800 hover:border-emerald-300/80 dark:hover:border-emerald-800/70'
          : 'border-slate-200/80 dark:border-zinc-800/90 hover:border-slate-300 dark:hover:border-zinc-700'
      }`}
    >
      <div className="space-y-3">
        {/* Cabecalho: status + hostname + status badge & versao */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                  item.onlineNow
                    ? 'bg-emerald-500 ring-4 ring-emerald-500/15'
                    : item.health?.state === 'stale'
                    ? 'bg-rose-500/80'
                    : 'bg-slate-300 dark:bg-zinc-600'
                }`}
                title={
                  item.onlineNow
                    ? 'Online Ao Vivo'
                    : item.health?.state === 'stale'
                    ? `Sem comunicação há ${item.health.days} dias`
                    : 'Sem sinal em tempo real'
                }
              />
              {item.isStandaloneLive ? (
                <span className="font-mono font-black text-sm text-slate-900 dark:text-[#fafafa] truncate">
                  {displayName}
                </span>
              ) : (
                <Link
                  to={`/assets/${item.id}`}
                  className="font-mono font-black text-sm text-slate-900 dark:text-[#fafafa] hover:text-brand-aa truncate focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
                >
                  {displayName}
                </Link>
              )}
            </div>
            <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400 min-w-0">
              <span className="text-slate-400 dark:text-zinc-500 shrink-0">
                <TypeIcon typeKey={typeInfo.key} size={13} />
              </span>
              <span className="truncate">
                {showInternalIdSub ? `${item.internalId} · ` : ''}
                {item.model || typeInfo.label}
              </span>
            </div>
          </div>

          <div className="flex flex-col items-end gap-1 shrink-0">
            {item.onlineNow ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200/80 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300 font-bold text-[11px]">
                <Wifi size={11} aria-hidden="true" /> Ao Vivo
              </span>
            ) : item.health?.state === 'stale' ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-950/50 border border-rose-200/80 dark:border-rose-900 text-rose-700 dark:text-rose-300 font-bold text-[11px] tabular-nums">
                <WifiOff size={11} aria-hidden="true" /> há {item.health.days}d
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800/90 text-slate-600 dark:text-zinc-300 font-semibold text-[11px] tabular-nums">
                {item.health?.days === 0 ? 'Hoje' : `há ${item.health?.days ?? 0}d`}
              </span>
            )}
            {item.agentVersion && (
              <span
                className={`px-1.5 py-0.5 rounded font-mono text-[11px] font-bold tabular-nums ${
                  item.outdated
                    ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                    : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'
                }`}
                title={item.outdated ? `Desatualizado (última: v${AGENT_VERSION})` : 'Agente atualizado'}
              >
                v{item.agentVersion}
              </span>
            )}
            {item.vaultAuthorized && (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-sky-50 dark:bg-sky-950/60 border border-sky-200/80 dark:border-sky-800 text-sky-700 dark:text-sky-300 font-bold text-[10px]"
                title="Notebook autorizado no console para acessar o Nexus Vault"
              >
                <Cloud size={10} aria-hidden="true" /> Vault
              </span>
            )}
          </div>
        </div>

        {/* ID NexusDesk (copiavel com 1 clique) + IP */}
        <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-50/90 dark:bg-[#18181b] border border-slate-200/70 dark:border-zinc-800 px-2.5 py-1.5">
          <button
            type="button"
            onClick={() => onCopyAccessId?.(item.accessId)}
            disabled={!item.accessId}
            className="inline-flex items-center gap-1.5 text-left font-mono text-xs font-bold text-blue-700 dark:text-blue-300 hover:text-blue-900 dark:hover:text-blue-200 tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded disabled:opacity-50"
            title="Copiar ID NexusDesk"
            aria-label={`Copiar ID NexusDesk ${item.accessId} de ${displayName}`}
          >
            <span>{item.accessId || '—'}</span>
            {item.accessId &&
              (isCopied ? (
                <Check size={12} className="text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              ) : (
                <Copy size={12} className="opacity-60 group-hover:opacity-100 shrink-0" aria-hidden="true" />
              ))}
          </button>
          <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-500 dark:text-zinc-400 truncate tabular-nums">
            <Globe size={11} className="shrink-0 opacity-70" aria-hidden="true" />
            {ip || 'sem IP'}
          </span>
        </div>

        {/* Responsavel, Filial e Setor */}
        <div className="space-y-1.5 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <User size={13} className="text-slate-400 dark:text-zinc-500 shrink-0" aria-hidden="true" />
            <span
              className={`truncate font-semibold ${
                userInfo.hasUser
                  ? 'text-slate-800 dark:text-[#fafafa]'
                  : 'text-slate-400 dark:text-zinc-500 italic font-normal'
              }`}
              title={userInfo.rawLogin ? `${userInfo.primary} (${userInfo.rawLogin})` : userInfo.primary}
            >
              {userInfo.primary}
            </span>
            {userInfo.secondary && (
              <span
                className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 font-mono text-[10px] font-semibold text-slate-500 dark:text-zinc-400 truncate max-w-[110px] shrink-0"
                title={`Login Windows: ${userInfo.rawLogin}`}
              >
                {userInfo.secondary}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 flex-wrap min-w-0 text-slate-600 dark:text-zinc-400">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <MapPin size={13} className="text-slate-400 dark:text-zinc-500 shrink-0" aria-hidden="true" />
              <span className="truncate">{locInfo.label}</span>
            </span>
            {sectorInfo.hasSector && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800/80 text-[11px] text-slate-600 dark:text-zinc-300 truncate max-w-[140px]">
                <Building2 size={10} className="shrink-0 opacity-70" aria-hidden="true" />
                {sectorInfo.label}
              </span>
            )}
          </div>
        </div>

        {/* Telemetria em barras compactas (ou SO quando sem telemetria ao vivo) */}
        {metrics ? (
          <div className="grid grid-cols-3 gap-2.5 pt-1">
            <MetricBar label="CPU" value={metrics.cpuPercent} />
            <MetricBar label="RAM" value={metrics.ramPercent} />
            <MetricBar label="Disco" value={metrics.diskPercent} />
          </div>
        ) : (
          <p className="text-[11px] text-slate-500 dark:text-zinc-400 truncate pt-0.5">
            {item.agent?.os || item.liveDevice?.osCaption || 'Telemetria aguardando próximo sinal'}
          </p>
        )}

        {/* Suporte aberto ou Alerta (exibido apenas quando existe) */}
        {hasSupportRequest ? (
          <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs font-bold">
            <AlertTriangle size={13} className="shrink-0" aria-hidden="true" />
            <span className="truncate">
              Pedindo suporte{item.liveDevice?.supportRequest?.message ? `: ${item.liveDevice.supportRequest.message}` : '!'}
            </span>
          </div>
        ) : topAlert ? (
          <div
            className={`flex items-start gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs ${
              topAlert.level === 'high'
                ? 'bg-rose-50/80 dark:bg-rose-950/30 border-rose-200/80 dark:border-rose-900/60 text-rose-700 dark:text-rose-300'
                : 'bg-amber-50/70 dark:bg-amber-950/25 border-amber-200/80 dark:border-amber-900/50 text-amber-800 dark:text-amber-300'
            }`}
          >
            {topAlert.level === 'high' ? (
              <ShieldAlert size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
            ) : (
              <AlertTriangle size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
            )}
            <span className="line-clamp-1 font-medium">
              {topAlert.message}
              {alerts.length > 1 ? ` (+${alerts.length - 1})` : ''}
            </span>
          </div>
        ) : null}
      </div>

      {/* Rodape de acoes em 2 niveis: principal + barra de ferramentas com quebra fluida */}
      <div className="mt-4 pt-3 border-t border-slate-100 dark:border-zinc-800/80 space-y-2">
        {/* Linha 1: Acao principal (NexusDesk) + Despertar quando em standby */}
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={() => onOpenRemote?.(devicePayload, item, 'screen')}
            className="flex-1 min-w-0 min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-brand hover:bg-brand-dark text-brand-fg font-bold text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            title="Abrir NexusDesk (Tela Remota Interativa)"
          >
            <Monitor size={14} className="shrink-0" aria-hidden="true" />
            <span className="truncate">NexusDesk</span>
          </button>

          {canWake && (
            <button
              type="button"
              onClick={() => onWakeMachine?.(item, devicePayload)}
              disabled={wakingKey === wakeId}
              className="shrink-0 min-h-[42px] px-3 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-800 dark:text-amber-300 font-bold text-xs inline-flex items-center justify-center gap-1.5 transition-colors active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
              title="Acordar máquina em standby via Wake-on-LAN"
              aria-label={`Acordar ${displayName} via Wake-on-LAN`}
            >
              <Zap size={14} className={`shrink-0 ${wakingKey === wakeId ? 'animate-pulse' : ''}`} aria-hidden="true" />
              <span>{wakingKey === wakeId ? 'Acordando…' : 'Acordar'}</span>
            </button>
          )}
        </div>

        {/* Linha 2: Ferramentas secundarias com flex-wrap (nunca estoura a borda do card) */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onOpenRemote?.(devicePayload, item, 'terminal')}
            className="min-h-[38px] px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-[#18181b] dark:hover:bg-zinc-800 border border-slate-200/70 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 font-bold text-xs inline-flex items-center justify-center gap-1 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            title="Abrir Terminal PowerShell Remoto"
            aria-label={`Abrir Terminal PowerShell em ${displayName}`}
          >
            <Terminal size={13} aria-hidden="true" />
            <span>PS</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenRemote?.(devicePayload, item, 'optimize')}
            className="min-h-[38px] px-2.5 py-1.5 rounded-lg bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/30 text-sky-700 dark:text-sky-300 font-bold text-xs inline-flex items-center justify-center gap-1 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
            title="Otimizar e Auditar Máquina (Suite V6)"
            aria-label={`Otimizar e auditar ${displayName}`}
          >
            <Sparkles size={13} aria-hidden="true" />
            <span>Otimizar</span>
          </button>

          {canManageAgents && devKey && onToggleVaultAccess && (
            <button
              type="button"
              onClick={() => onToggleVaultAccess(item)}
              disabled={togglingVaultKey === devKey}
              className={`min-h-[38px] px-2.5 py-1.5 rounded-lg border font-bold text-xs inline-flex items-center justify-center gap-1 transition-colors active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 ${
                item.vaultAuthorized
                  ? 'bg-emerald-500/15 hover:bg-rose-500/15 border-emerald-500/35 hover:border-rose-500/35 text-emerald-700 dark:text-emerald-300 hover:text-rose-600 dark:hover:text-rose-300'
                  : 'bg-slate-100 hover:bg-sky-50 dark:bg-[#18181b] dark:hover:bg-sky-950/40 border-slate-200/70 dark:border-zinc-700 text-slate-600 hover:text-sky-600 dark:text-zinc-400 dark:hover:text-sky-300'
              }`}
              title={
                item.vaultAuthorized
                  ? 'Nexus Vault liberado — clique para revogar acesso neste notebook'
                  : 'Nexus Vault bloqueado — clique para autorizar este notebook'
              }
              aria-label={
                item.vaultAuthorized
                  ? `Revogar acesso ao Nexus Vault em ${displayName}`
                  : `Autorizar Nexus Vault em ${displayName}`
              }
            >
              {item.vaultAuthorized ? <Cloud size={13} aria-hidden="true" /> : <CloudOff size={13} aria-hidden="true" />}
              <span>Vault</span>
            </button>
          )}

          {item.outdated && devKey && (
            <button
              type="button"
              onClick={() => onSingleUpdate?.(item)}
              disabled={updatingKey === devKey}
              className="min-h-[38px] px-2.5 py-1.5 rounded-lg bg-brand/10 hover:bg-brand/20 border border-brand/25 text-brand-aa font-bold text-xs inline-flex items-center justify-center gap-1 transition-colors active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand tabular-nums"
              title={`Atualizar remotamente para v${AGENT_VERSION}`}
              aria-label={`Atualizar ${displayName} para v${AGENT_VERSION}`}
            >
              <ArrowUpCircle size={13} className={updatingKey === devKey ? 'animate-spin' : ''} aria-hidden="true" />
              <span>OTA</span>
            </button>
          )}

          {canRemoveOffline && (
            <button
              type="button"
              onClick={() => onRemoveOfflineRegistration?.(item)}
              disabled={removingKey === devKey}
              className="ml-auto min-h-[38px] min-w-[38px] p-1.5 rounded-lg bg-slate-100 hover:bg-rose-50 dark:bg-[#18181b] dark:hover:bg-rose-950/40 border border-slate-200/70 dark:border-zinc-700 text-slate-500 hover:text-rose-600 dark:text-zinc-400 dark:hover:text-rose-400 inline-flex items-center justify-center transition-colors active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              title="Remover matrícula RMM inativa"
              aria-label={`Remover matrícula RMM inativa de ${displayName}`}
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </article>
  );
};

export default FleetDeviceCard;
