// src/components/assets/AgentInventoryCard.jsx
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Battery, CheckCircle2, Cpu, Download, HardDrive, Monitor, Network, Package, RefreshCw, Search, ShieldAlert, ShieldCheck, Terminal, UserCheck, Users, Wifi, Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../../contexts/AuthContext';
import { useTenantSettings } from '../../hooks/useTenantSettings';
import { getAssetInventory, syncAssetInventoryNow } from '../../services/agentService';
import { moveAsset } from '../../services/assetService';
import { firebaseConfig } from '../../services/firebase';
import { getGatewayBaseUrl, microservicesApi } from '../../services/microservicesClient';
import { getAgentToken } from '../../services/tenantSecretService';
import {
  dispatchRemoteCommand,
  dispatchWakeDevice,
  findLiveDeviceForAsset,
  formatAccessId,
  isDeviceOnline,
  REMOTE_COMMANDS,
  subscribeAgentDevice,
  subscribeAgentDevices,
} from '../../services/rmmService';
import { AGENT_VERSION, agentHealth, ALERT_LEVELS, resolveAgentPolicy } from '../../utils/agentInventory';
import { buildAgentConfigJson } from '../../utils/agentScripts';
import { lifecycleBlocker } from '../../utils/assetStatus';
import { can } from '../../utils/permissions';
import RemoteControlModal from '../agent/RemoteControlModal';

const LEVEL_STYLE = {
  high: 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-300',
  medium: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300',
  low: 'border-slate-200 bg-slate-50 text-slate-700 dark:border-zinc-800 dark:bg-[#111113] dark:text-zinc-300',
};

const formatDate = (value) => {
  if (!value) return '—';
  const date = typeof value.toDate === 'function' ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
};

const Fact = ({ label, value, mono = false }) => (
  <div className="min-w-0">
    <p className="text-xs font-black uppercase tracking-wider text-gray-500 dark:text-zinc-400">{label}</p>
    <p className={`text-sm font-bold text-gray-900 dark:text-[#fafafa] truncate tabular-nums ${mono ? 'font-mono text-xs' : ''}`} title={typeof value === 'string' ? value : undefined}>{value || '—'}</p>
  </div>
);

const SectionTitle = ({ icon: Icon, children }) => (
  <h4 className="text-xs font-black uppercase tracking-wider text-gray-500 dark:text-zinc-400 mb-2 flex items-center gap-1.5"><Icon size={14} aria-hidden="true" /> {children}</h4>
);

/**
 * Inventario coletado pelo Agente ITAM: saude da comunicacao, alertas com
 * acao de um clique, seguranca, discos, monitores e programas instalados.
 */
const AgentInventoryCard = ({ asset }) => {
  const { currentUser } = useAuth();
  const { settings } = useTenantSettings();
  const policy = resolveAgentPolicy(settings);
  const canWrite = can(currentUser, 'assets:write');
  const canRemote = can(currentUser, 'agent:remote');
  // Inventario detalhado e dado da empresa (LGPD): fora dela (ex.: master), nem consulta.
  const ownTenant = Boolean(currentUser?.tenantId) && currentUser.tenantId === asset.tenantId;
  const [state, setState] = useState({ assetId: null, inventory: null, error: false });
  const [search, setSearch] = useState('');
  const [showAllSoftware, setShowAllSoftware] = useState(false);
  const [busy, setBusy] = useState(false);
  const [downloadingPkg, setDownloadingPkg] = useState(false);
  const [waking, setWaking] = useState(false);
  const [syncingInv, setSyncingInv] = useState(false);
  const [reloadInvKey, setReloadInvKey] = useState(0);
  const [liveDevices, setLiveDevices] = useState([]);
  const [remoteModal, setRemoteModal] = useState({ open: false, tab: 'screen' });
  const autoSyncedRef = useRef('');
  const syncTimersRef = useRef([]);
  const lastSeenKey = String(asset.agent?.collectedAt || '');

  useEffect(() => () => {
    syncTimersRef.current.forEach((t) => clearTimeout(t));
    syncTimersRef.current = [];
  }, []);

  const knownDeviceKey = asset.agent?.deviceKey || asset.agentDeviceKey || '';

  useEffect(() => {
    if (!currentUser?.tenantId || !canRemote) return undefined;
    // Se o ativo ja tem deviceKey vinculado, escuta apenas 1 documento (evita ler toda a frota).
    if (knownDeviceKey) {
      const unsub = subscribeAgentDevice(currentUser.tenantId, knownDeviceKey, (dev) => {
        setLiveDevices(dev && dev.status !== 'revoked' ? [dev] : []);
      });
      return () => unsub();
    }
    const unsub = subscribeAgentDevices(currentUser.tenantId, (list) => {
      setLiveDevices(list);
    });
    return () => unsub();
  }, [currentUser?.tenantId, canRemote, knownDeviceKey]);

  useEffect(() => {
    if (!ownTenant) return undefined;
    let active = true;
    getAssetInventory(asset.id)
      .then((doc) => active && setState({ assetId: asset.id, inventory: doc?.inventory || null, error: false }))
      .catch((error) => {
        // Se o ativo ainda nunca teve coleta incorporada, nao tratar ausencia como falha critica.
        if (error?.code === 'permission-denied' && !asset.agent?.collectedAt) {
          if (active) setState({ assetId: asset.id, inventory: null, error: false });
          return;
        }
        console.error('Falha ao carregar inventário do agente:', error);
        if (active) setState({ assetId: asset.id, inventory: null, error: true });
      });
    return () => {
      active = false;
    };
  }, [asset.id, asset.agent?.collectedAt, lastSeenKey, ownTenant, reloadInvKey]);

  const inventory = state.assetId === asset.id ? state.inventory : null;
  const health = agentHealth(asset, { staleDays: policy.staleDays });
  const alerts = asset.agent?.alerts || [];
  const software = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = inventory?.software || [];
    return q ? list.filter((s) => `${s.name} ${s.publisher}`.toLowerCase().includes(q)) : list;
  }, [inventory, search]);

  const apply = async (alert) => {
    const suggested = alert.data?.suggested;
    if (!suggested) return;
    setBusy(true);
    try {
      const isLocation = alert.code === 'location_mismatch';
      await moveAsset(asset.id, asset, {
        newLocation: isLocation ? suggested : asset.location,
        newResponsible: isLocation ? asset.assignedTo || '' : suggested,
        newCpf: isLocation ? asset.clientCpf || '' : '',
        reason: isLocation ? `Local corrigido pela rede detectada pelo Agente ITAM (${asset.agent?.ip})` : `Responsável corrigido pelo login detectado pelo Agente ITAM (${asset.agent?.loggedUser})`,
      }, currentUser?.email || 'Sistema');
      toast.success(isLocation ? `Local atualizado para ${suggested}.` : `Responsável atualizado para ${suggested}.`);
    } catch (error) {
      toast.error(error.message || 'Não foi possível atualizar o ativo.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadAgentForAsset = async () => {
    const tag = String(asset.internalId || '').trim();
    setDownloadingPkg(true);
    try {
      const tenantId = currentUser?.tenantId;
      let token = '';
      if (tenantId) {
        token = await getAgentToken(tenantId).catch(() => '');
        if (token) {
          await microservicesApi
            .syncTenantAgentConfig({
              agentToken: token,
              projectId: firebaseConfig.projectId || 'itam-nexus',
              apiKey: firebaseConfig.apiKey || '',
              relayBase: getGatewayBaseUrl(),
            })
            .catch(() => {});
        }
      }

      try {
        const res = await microservicesApi.downloadAgentPackage({
          assetId: asset.id || '',
          patrimony: tag,
        });
        if (res?.blob) {
          const url = URL.createObjectURL(res.blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `NexusAgent-${tag || tenantId || 'Configurado'}.zip`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
          toast.success(`Pacote NexusAgent v${AGENT_VERSION} baixado já configurado para ${tag || 'este ativo'}!`);
          return;
        }
      } catch {
        /* fallback local em 2 arquivos se gateway estiver indisponível */
      }

      const zipLink = document.createElement('a');
      zipLink.href = '/downloads/NexusAgent.zip';
      zipLink.download = 'NexusAgent.zip';
      zipLink.click();
      if (tenantId && token) {
        const cfg = buildAgentConfigJson({
          projectId: firebaseConfig.projectId || 'itam-nexus',
          apiKey: firebaseConfig.apiKey || '',
          tenantId,
          agentToken: token,
          patrimony: tag,
          relayBase: getGatewayBaseUrl(),
        });
        const cfgBlob = new Blob([cfg.content], { type: cfg.mime });
        const cfgUrl = URL.createObjectURL(cfgBlob);
        const cfgLink = document.createElement('a');
        cfgLink.href = cfgUrl;
        cfgLink.download = cfg.filename;
        cfgLink.click();
        setTimeout(() => URL.revokeObjectURL(cfgUrl), 10_000);
      }
      toast.success(`NexusAgent.zip + config.json (${tag || 'tenant'}) baixados.`);
    } catch (error) {
      toast.error(error?.message || 'Não foi possível baixar o pacote do agente.');
    } finally {
      setDownloadingPkg(false);
    }
  };

  const handleDownloadConfigOnly = async () => {
    const tag = String(asset.internalId || '').trim();
    const tenantId = currentUser?.tenantId;
    try {
      let token = '';
      if (tenantId) {
        token = await getAgentToken(tenantId).catch(() => '');
        if (token) {
          await microservicesApi
            .syncTenantAgentConfig({
              agentToken: token,
              projectId: firebaseConfig.projectId || 'itam-nexus',
              apiKey: firebaseConfig.apiKey || '',
              relayBase: getGatewayBaseUrl(),
            })
            .catch(() => {});
        }
      }
      const cfg = buildAgentConfigJson({
        projectId: firebaseConfig.projectId || 'itam-nexus',
        apiKey: firebaseConfig.apiKey || '',
        tenantId: tenantId || asset.tenantId || '',
        agentToken: token,
        patrimony: tag,
        relayBase: getGatewayBaseUrl(),
      });
      const blob = new Blob([cfg.content], { type: cfg.mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'config.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
      toast.success(`config.json baixado para ${tag || 'o tenant'}.`);
    } catch (error) {
      toast.error(error?.message || 'Não foi possível gerar o config.json.');
    }
  };

  const liveDevice = useMemo(() => findLiveDeviceForAsset(asset, liveDevices), [asset, liveDevices]);
  const onlineNow = isDeviceOnline(liveDevice);
  const accessId = formatAccessId(liveDevice || asset.agent?.deviceKey || asset.serialNumber || asset.internalId);

  // Se o agente ja esta online para este ativo mas o inventario ainda nao foi incorporado nele
  // (ex.: duplicata antiga ou primeira sincronizacao pendente), vincula automaticamente do agentInbox.
  useEffect(() => {
    if (!ownTenant || !canRemote || asset.agent?.collectedAt || !liveDevice?.deviceKey || !currentUser?.tenantId) return;
    const syncKey = `${asset.id}:${liveDevice.deviceKey}`;
    if (autoSyncedRef.current === syncKey) return;
    autoSyncedRef.current = syncKey;
    syncAssetInventoryNow({
      tenantId: currentUser.tenantId,
      assetId: asset.id,
      deviceKey: liveDevice.deviceKey,
      user: currentUser?.email || currentUser?.name || 'Agente ITAM',
    })
      .then((res) => {
        if (res?.synced) {
          setReloadInvKey((k) => k + 1);
          toast.success(`Inventário de ${asset.internalId || liveDevice.hostname || 'equipamento'} carregado e vinculado!`);
        }
      })
      .catch(() => {});
  }, [ownTenant, canRemote, asset.id, asset.internalId, asset.agent?.collectedAt, liveDevice?.deviceKey, liveDevice?.hostname, currentUser?.tenantId, currentUser?.email, currentUser?.name]);

  const handleSyncInventoryNow = async () => {
    const tenantId = currentUser?.tenantId;
    const deviceKey = liveDevice?.deviceKey || asset.agent?.deviceKey;
    if (!tenantId || !deviceKey) {
      toast.info('Agente ainda não vinculado a este ativo. Instale ou abra o NexusAgent na máquina.');
      return;
    }
    setSyncingInv(true);
    try {
      // 1. Se ainda nao ha inventario neste ativo, tenta primeiro incorporar o que ja chegou no agentInbox.
      if (!asset.agent?.collectedAt) {
        const direct = await syncAssetInventoryNow({
          tenantId,
          assetId: asset.id,
          deviceKey,
          user: currentUser?.email || currentUser?.name || 'Agente ITAM',
        });
        if (direct?.synced) {
          setReloadInvKey((k) => k + 1);
          toast.success('Inventário completo carregado e vinculado a este ativo!');
          return;
        }
      }

      // 2. Se online, dispara coleta fresca na maquina e incorpora automaticamente ao concluir.
      if (onlineNow) {
        await dispatchRemoteCommand({
          tenantId,
          deviceKey,
          hostname: liveDevice?.hostname || asset.agent?.hostname || asset.internalId,
          type: REMOTE_COMMANDS.FORCE_INVENTORY,
          command: 'sync',
          user: currentUser,
        });
        toast.info('Coleta de hardware solicitada ao agente. Atualizando automaticamente…');
        syncTimersRef.current.forEach((t) => clearTimeout(t));
        syncTimersRef.current = [5_000, 12_000, 22_000].map((delayMs) =>
          setTimeout(() => {
            syncAssetInventoryNow({
              tenantId,
              assetId: asset.id,
              deviceKey,
              user: currentUser?.email || currentUser?.name || 'Agente ITAM',
            })
              .then((res) => {
                if (res?.synced) setReloadInvKey((k) => k + 1);
              })
              .catch(() => {});
          }, delayMs)
        );
      } else {
        const direct = await syncAssetInventoryNow({
          tenantId,
          assetId: asset.id,
          deviceKey,
          user: currentUser?.email || currentUser?.name || 'Agente ITAM',
        });
        if (direct?.synced) {
          setReloadInvKey((k) => k + 1);
          toast.success('Último inventário recebido foi incorporado neste ativo!');
        } else {
          toast.info('Equipamento offline e sem envio pendente na fila.');
        }
      }
    } catch (error) {
      toast.error(error?.message || 'Não foi possível sincronizar o inventário agora.');
    } finally {
      setSyncingInv(false);
    }
  };

  const healthBadge = onlineNow
    ? <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-black uppercase text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300"><Wifi size={12} aria-hidden="true" /> Online Ao Vivo (.EXE)</span>
    : health.state === 'online'
    ? <span className="inline-flex items-center gap-1 rounded-md border border-green-200 bg-green-50 px-2 py-0.5 text-xs font-black uppercase text-green-700 dark:border-green-900 dark:bg-green-950/40 dark:text-green-300"><Activity size={12} aria-hidden="true" /> Comunicando</span>
    : <span className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 text-xs font-black uppercase text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300 tabular-nums"><AlertTriangle size={12} aria-hidden="true" /> Sem comunicação há {health.days} dias</span>;

  const sec = inventory?.security;
  const antivirus = sec?.antivirus?.length ? sec.antivirus.map((av) => `${av.name}${av.enabled ? '' : ' (desativado)'}${av.enabled && !av.upToDate ? ' (desatualizado)' : ''}`).join(', ') : inventory ? 'Nenhum' : '—';

  const remoteDevicePayload = liveDevice || {
    deviceKey: asset.agent?.deviceKey || asset.serialNumber || asset.internalId,
    accessId,
    hostname: asset.agent?.hostname || asset.internalId,
    internalId: asset.internalId,
    loggedUser: asset.agent?.loggedUser || asset.assignedTo,
    ipAddress: asset.agent?.ip,
    macAddress: asset.agent?.mac,
    osCaption: asset.agent?.os,
  };

  const handleWakeAsset = async () => {
    const tenantId = currentUser?.tenantId;
    if (!tenantId) return;
    setWaking(true);
    try {
      const res = await dispatchWakeDevice({
        tenantId,
        targetDevice: remoteDevicePayload,
        targetAsset: asset,
        liveDevices,
        user: currentUser,
        holdMinutes: 15,
      });
      if (res.mode === 'wake_lan') {
        const peerNames = res.relayedBy.map((p) => p.hostname).join(', ');
        toast.success(
          `Wake-on-LAN enviado para ${res.targetHostname} via ${peerNames}${res.sameSubnet ? ' (mesma sub-rede)' : ''}. Aguarde 15–30s.`
        );
      } else if (res.mode === 'wake_display') {
        toast.success(`Tela despertada e ${res.targetHostname} mantido acordado por ${res.holdMinutes} min.`);
      } else {
        toast.info(
          `Sinal de atenção enviado para ${res.targetHostname}. Atualize para v${AGENT_VERSION} para despertar tela automaticamente.`
        );
      }
    } catch (error) {
      toast.error(error?.message || 'Não foi possível acordar o equipamento.');
    } finally {
      setWaking(false);
    }
  };

  return (
    <section className="bg-white dark:bg-[#111113] rounded-xl p-6 md:p-8 border border-gray-100 dark:border-zinc-800 shadow-sm space-y-6" aria-label="Inventário do Agente ITAM">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h3 className="text-lg font-bold text-gray-900 dark:text-[#fafafa] flex items-center gap-2"><Cpu size={20} aria-hidden="true" /> Agente ITAM & NexusDesk</h3>
            <span className="px-2.5 py-0.5 rounded-md bg-sky-50 dark:bg-sky-950/60 border border-sky-200 dark:border-sky-800 text-sky-700 dark:text-sky-300 font-mono text-xs font-bold tabular-nums">
              NexusDesk: {accessId}
            </span>
          </div>
          <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5 tabular-nums">
            {asset.agent?.collectedAt
              ? `Última coleta ${formatDate(asset.agent.collectedAt)}`
              : onlineNow
                ? 'Online agora (aguardando incorporação da coleta)'
                : 'Aguardando primeira coleta'}{' '}
            · agente {liveDevice?.agentVersion || asset.agent?.version || '1.x'} · {asset.agent?.source || 'Agente ITAM'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {healthBadge}
          {canRemote && (
            <>
              <button
                type="button"
                onClick={handleWakeAsset}
                disabled={waking}
                title={
                  onlineNow
                    ? 'Acordar a tela e manter o computador acordado por 15 minutos'
                    : 'Enviar pacote Wake-on-LAN via outro agente online na rede para acordar o computador em standby'
                }
                className={`min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl font-bold text-xs transition-colors active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 ${
                  onlineNow
                    ? 'border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 text-amber-800 dark:text-amber-300'
                    : 'bg-amber-500 hover:bg-amber-600 text-slate-950 font-black shadow-sm'
                }`}
              >
                <Zap size={13} className={waking ? 'animate-pulse' : ''} aria-hidden="true" />
                {waking ? 'Acordando…' : onlineNow ? 'Acordar Tela' : 'Acordar (WoL)'}
              </button>
              <button
                type="button"
                onClick={() => setRemoteModal({ open: true, tab: 'screen' })}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-brand hover:bg-brand-dark text-brand-fg font-black text-xs shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <Monitor size={14} aria-hidden="true" /> NexusDesk
              </button>
              <button
                type="button"
                onClick={handleSyncInventoryNow}
                disabled={syncingInv}
                title="Sincronizar e incorporar o inventário completo de hardware e softwares neste ativo"
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-sky-500/35 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 font-bold text-xs transition-colors active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
              >
                <RefreshCw size={13} className={syncingInv ? 'animate-spin' : ''} aria-hidden="true" />
                {syncingInv ? 'Sincronizando…' : 'Sincronizar'}
              </button>
              <button
                type="button"
                onClick={() => setRemoteModal({ open: true, tab: 'terminal' })}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-zinc-900 dark:hover:bg-zinc-800 border border-transparent dark:border-zinc-800 text-gray-700 dark:text-zinc-200 font-bold text-xs transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <Terminal size={13} aria-hidden="true" /> Terminal
              </button>
            </>
          )}
          {(ownTenant || canRemote || canWrite) && (
            <>
              <button
                type="button"
                onClick={handleDownloadAgentForAsset}
                disabled={downloadingPkg}
                title={`Baixar NexusAgent v${AGENT_VERSION} já com o config.json do tenant e patrimônio ${asset.internalId || ''}`}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold text-xs transition-colors active:scale-[0.98] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
              >
                <Download size={13} aria-hidden="true" />
                {downloadingPkg ? 'Gerando…' : `Baixar Agente (${asset.internalId || `v${AGENT_VERSION}`})`}
              </button>
              <button
                type="button"
                onClick={handleDownloadConfigOnly}
                title={`Baixar apenas config.json do tenant para o ativo ${asset.internalId || ''}`}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-200 font-bold text-xs transition-colors active:scale-[0.98]"
              >
                <Package size={13} aria-hidden="true" /> config.json
              </button>
            </>
          )}
        </div>
      </header>

      {alerts.length > 0 ? (
        <ul className="space-y-2">
          {alerts.map((alert) => (
            <li key={alert.code} className={`flex flex-col sm:flex-row sm:items-center gap-2 rounded-2xl border px-4 py-3 text-xs ${LEVEL_STYLE[alert.level] || LEVEL_STYLE.low}`}>
              <span className="flex items-start gap-2 flex-1 min-w-0">
                {alert.level === 'high' ? <ShieldAlert size={15} className="shrink-0" aria-hidden="true" /> : <AlertTriangle size={15} className="shrink-0" aria-hidden="true" />}
                <span><strong className="uppercase text-xs tracking-wider mr-1">{ALERT_LEVELS[alert.level]}</strong>{alert.message}</span>
              </span>
              {canWrite && alert.data?.suggested && ['location_mismatch', 'user_mismatch'].includes(alert.code) && !lifecycleBlocker(asset) && (
                <button
                  type="button"
                  onClick={() => apply(alert)}
                  disabled={busy}
                  className="min-h-[44px] shrink-0 rounded-xl bg-white/80 dark:bg-[#111113] border border-slate-200 dark:border-zinc-800 px-3 py-1.5 text-xs font-black uppercase tracking-wider hover:bg-white dark:hover:bg-zinc-800 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
                >
                  {alert.code === 'location_mismatch' ? `Mudar para ${alert.data.suggested}` : `Definir ${alert.data.suggested}`}
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="flex items-center gap-2 rounded-2xl border border-green-200 bg-green-50 px-4 py-3 text-xs font-bold text-green-700 dark:border-green-900/60 dark:bg-green-950/20 dark:text-green-300">
          <ShieldCheck size={15} aria-hidden="true" /> Nenhum alerta na última coleta.
        </p>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 rounded-2xl bg-gray-50 dark:bg-zinc-900/50 border border-gray-100 dark:border-zinc-800 p-4">
        <Fact label="Hostname" value={liveDevice?.hostname || asset.agent?.hostname} mono />
        <Fact label="Usuário logado" value={liveDevice?.loggedUser || asset.agent?.loggedUser} />
        <Fact label="IP / MAC" value={[liveDevice?.ipAddress || asset.agent?.ip, liveDevice?.macAddress || asset.agent?.mac].filter(Boolean).join(' · ')} mono />
        <Fact label="Domínio" value={asset.agent?.domain || inventory?.domain} />
        <Fact label="Sistema" value={[liveDevice?.osCaption || asset.agent?.os, asset.agent?.osBuild && `build ${asset.agent.osBuild}`].filter(Boolean).join(' ')} />
        <Fact label="Ligado desde" value={formatDate(asset.agent?.lastBoot)} />
        <Fact label="Antivírus" value={antivirus} />
        <Fact label="Firewall" value={sec?.firewall || '—'} />
        <Fact label="Última atualização" value={formatDate(sec?.lastUpdate)} />
        <Fact label="Reinício pendente" value={sec ? (sec.pendingReboot ? 'Sim' : 'Não') : '—'} />
        <Fact label="Programas" value={String(asset.agent?.softwareCount ?? inventory?.software?.length ?? '—')} />
        <Fact label="Última mudança" value={asset.agent?.lastChange ? `${formatDate(asset.agent.lastChange.at)}: ${asset.agent.lastChange.summary}` : 'Nenhuma'} />
      </div>

      {!ownTenant && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          O inventário detalhado coletado pelo agente é visível apenas para a gestão da empresa dona do ativo.
        </p>
      )}
      {state.error && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-rose-600 dark:text-rose-400">
          <span>Não foi possível carregar o inventário completo.</span>
          <button
            type="button"
            onClick={() => setReloadInvKey((k) => k + 1)}
            className="font-bold underline hover:opacity-80"
          >
            Tentar novamente
          </button>
        </div>
      )}

      {inventory && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {inventory.volumes?.length > 0 && (
            <div>
              <SectionTitle icon={HardDrive}>Volumes</SectionTitle>
              <ul className="space-y-2">
                {inventory.volumes.map((v) => {
                  const used = v.sizeGb ? Math.round(((v.sizeGb - (v.freeGb ?? 0)) / v.sizeGb) * 100) : 0;
                  return (
                    <li key={v.drive} className="text-xs">
                      <div className="flex justify-between font-bold text-gray-700 dark:text-zinc-200 tabular-nums">
                        <span>{v.drive} {v.label && <span className="font-normal text-gray-500 dark:text-zinc-400">{v.label}</span>} {v.encrypted === true && <span className="text-emerald-600 dark:text-emerald-400">· criptografado</span>}{v.encrypted === false && <span className="text-amber-600 dark:text-amber-400">· sem criptografia</span>}</span>
                        <span>{v.freeGb} GB livres de {v.sizeGb} GB</span>
                      </div>
                      <div className="mt-1 h-2 rounded-full bg-gray-100 dark:bg-zinc-800 overflow-hidden" role="meter" aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} aria-label={`Uso de ${v.drive}`}>
                        <div className={`h-full ${used >= 100 - policy.diskFreeMinPct ? 'bg-rose-500' : used >= 75 ? 'bg-amber-500' : 'bg-brand'}`} style={{ width: `${Math.min(100, used)}%` }} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {inventory.disks?.length > 0 && (
            <div>
              <SectionTitle icon={HardDrive}>Discos físicos</SectionTitle>
              <ul className="space-y-1 text-xs text-gray-700 dark:text-zinc-200">
                {inventory.disks.map((d) => (
                  <li key={`${d.serial}-${d.model}`} className="flex justify-between gap-2"><span className="truncate">{d.model} {d.media && <span className="text-gray-500 dark:text-zinc-400">({d.media})</span>}</span><span className="font-mono tabular-nums text-gray-500 dark:text-zinc-400 shrink-0">{d.sizeGb} GB · {d.serial || 's/ serial'}</span></li>
                ))}
              </ul>
            </div>
          )}

          {inventory.monitors?.length > 0 && (
            <div>
              <SectionTitle icon={Monitor}>Monitores conectados</SectionTitle>
              <ul className="space-y-1 text-xs text-gray-700 dark:text-zinc-200">
                {inventory.monitors.map((m) => (
                  <li key={`${m.serial}-${m.model}`} className="flex justify-between gap-2"><span className="truncate">{[m.manufacturer, m.model].filter(Boolean).join(' ')}</span><span className="font-mono tabular-nums text-gray-500 dark:text-zinc-400 shrink-0">{m.serial || 's/ serial'}</span></li>
                ))}
              </ul>
            </div>
          )}

          {inventory.network?.length > 0 && (
            <div>
              <SectionTitle icon={Network}>Rede</SectionTitle>
              <ul className="space-y-1 text-xs text-gray-700 dark:text-zinc-200">
                {inventory.network.map((n) => (
                  <li key={`${n.mac}-${n.ip}`} className="flex justify-between gap-2"><span className="truncate">{n.name}</span><span className="font-mono tabular-nums text-gray-500 dark:text-zinc-400 shrink-0">{n.ip || '—'} · {n.mac}</span></li>
                ))}
              </ul>
            </div>
          )}

          {inventory.security?.localAdmins?.length > 0 && (
            <div>
              <SectionTitle icon={Users}>Administradores locais</SectionTitle>
              <p className="text-xs text-gray-700 dark:text-zinc-200">{inventory.security.localAdmins.join(', ')}</p>
            </div>
          )}

          {inventory.battery?.healthPct != null && (
            <div>
              <SectionTitle icon={Battery}>Bateria</SectionTitle>
              <p className="text-xs text-gray-700 dark:text-zinc-200 tabular-nums">{inventory.battery.healthPct}% da capacidade original</p>
            </div>
          )}
        </div>
      )}

      {inventory?.software?.length > 0 && (
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <SectionTitle icon={Package}>Programas instalados ({inventory.software.length})</SectionTitle>
            <div className="relative">
              <label htmlFor="agent-software-search" className="sr-only">
                Buscar programa instalado
              </label>
              <Search size={13} aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 dark:text-zinc-500 pointer-events-none" />
              <input
                type="search"
                id="agent-software-search"
                name="softwareSearch"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar programa…"
                aria-label="Buscar programa instalado"
                className="w-full min-h-[44px] pl-8 pr-3 py-2 rounded-xl bg-gray-50 hover:border-gray-300 active:border-slate-400 focus-visible:outline-none focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-brand/25 disabled:opacity-50 disabled:cursor-not-allowed aria-[invalid=true]:border-rose-500 aria-[invalid=true]:focus-visible:ring-rose-500/25 dark:bg-[#111113] dark:border-zinc-800 dark:hover:border-zinc-700 border border-gray-200 text-xs text-gray-800 dark:text-[#fafafa] dark:placeholder:text-zinc-500 transition-colors"
              />
            </div>
          </div>
          <ul className="divide-y divide-gray-100 dark:divide-zinc-800 rounded-2xl border border-gray-100 dark:border-zinc-800 text-xs">
            {(showAllSoftware || search ? software : software.slice(0, 12)).map((s) => (
              <li key={`${s.name}-${s.version}`} className="flex justify-between gap-3 px-3 py-2">
                <span className="truncate text-gray-800 dark:text-zinc-100">{s.name}</span>
                <span className="shrink-0 text-gray-500 dark:text-zinc-400 font-mono tabular-nums">{s.version}</span>
              </li>
            ))}
            {software.length === 0 && <li className="px-3 py-2 text-gray-500 dark:text-zinc-400">Nenhum programa com esse nome.</li>}
          </ul>
          {!search && software.length > 12 && (
            <button type="button" onClick={() => setShowAllSoftware((v) => !v)} className="mt-2 min-h-[44px] inline-flex items-center px-2 -mx-2 text-xs font-black uppercase tracking-wider text-brand-aa hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded-lg">
              {showAllSoftware ? 'Mostrar menos' : `Ver todos os ${software.length}`}
            </button>
          )}
        </div>
      )}

      {!inventory && !state.error && state.assetId === asset.id && (
        <p className="flex items-center gap-2 text-xs text-gray-500 dark:text-zinc-400"><CheckCircle2 size={13} aria-hidden="true" /> Inventário detalhado disponível a partir da próxima coleta do agente 2.x.</p>
      )}
      {alerts.some((a) => a.code === 'user_mismatch') && !canWrite && (
        <p className="flex items-center gap-2 text-xs text-gray-500 dark:text-zinc-400"><UserCheck size={13} aria-hidden="true" /> Peça a um operador para corrigir o responsável.</p>
      )}

      <RemoteControlModal
        isOpen={remoteModal.open}
        onClose={() => setRemoteModal((prev) => ({ ...prev, open: false }))}
        tenantId={currentUser?.tenantId}
        initialDevice={remoteDevicePayload}
        asset={asset}
        currentUser={currentUser}
        initialTab={remoteModal.tab}
        liveDevices={liveDevices}
      />
    </section>
  );
};

export default AgentInventoryCard;
