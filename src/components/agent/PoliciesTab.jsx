// src/components/agent/PoliciesTab.jsx
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Copy, Eye, EyeOff, Globe, History, MonitorSmartphone, Plus, RefreshCcw, ShieldCheck, Tag, Zap } from 'lucide-react';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { toast } from 'sonner';
import { db } from '../../services/firebase';
import { rotateAgentToken } from '../../services/tenantSecretService';
import { firebaseConfig } from '../../services/firebase';
import { getGatewayBaseUrl, microservicesApi } from '../../services/microservicesClient';
import { DEFAULT_AGENT_NAMING, generateAgentAssetCode } from '../../services/agentService';
import { invalidateTenantSettings } from '../../hooks/useTenantSettings';
import { useConfirm } from '../ConfirmDialog';
import { DEFAULT_AGENT_POLICY, resolveAgentPolicy } from '../../utils/agentInventory';
import {
  ACCESS_RESTRICTION_PRESETS,
  ALL_REMOTE_COMMANDS,
  AUDIT_ACTION_LABELS,
  DOWNLOAD_RESTRICTION_LEVELS,
  REMOTE_ACCESS_MODES,
  isHighRiskCommand,
  listAgentAudit,
  resolveRuntimePolicy,
  sanitizeBlockedDomains,
  sanitizeBlockedProcesses,
  saveRuntimePolicy,
} from '../../services/rmmService';

// Comandos que a empresa libera para as máquinas. Os de risco alto executam
// código como SYSTEM: além de liberados aqui, só owner/admin conseguem enviar.
const COMMAND_LABELS = {
  msgbox: 'Mensagem na tela',
  lock_screen: 'Bloquear a tela',
  force_inventory: 'Coletar inventário agora',
  kill_process: 'Finalizar processo',
  restart: 'Reiniciar',
  shutdown: 'Desligar',
  wake_lan: 'Acordar máquinas na rede (Wake-on-LAN)',
  wake_display: 'Acordar tela / manter acordado',
  powershell: 'PowerShell (terminal remoto)',
  install_winget: 'Instalar programa (winget)',
  uninstall_software: 'Desinstalar programa (winget)',
  update_agent: 'Atualizar o agente remotamente',
  optimize_device: 'Otimização & Auditoria Blue Team (Suite V6)',
};

// Intervalo do sinal de vida = tempo maximo para a maquina atender o console.
// No plano Spark (20 mil gravacoes/dia para o projeto todo), o agente v3.11+ tambem
// reduz automaticamente a frequencia em tela bloqueada (2,5x) e na bateria (1,5x).
const HEARTBEAT_OPTIONS = [
  { seconds: 30, tag: 'Alta frequência (Blaze)' },
  { seconds: 60, tag: 'Rápido' },
  { seconds: 120, tag: 'Equilibrado' },
  { seconds: 180, tag: 'Recomendado · Padrão' },
  { seconds: 300, tag: 'Economia Spark' },
  { seconds: 600, tag: 'Frota média' },
  { seconds: 900, tag: 'Frota grande' },
  { seconds: 1800, tag: 'Economia máxima' },
];

const formatHeartbeatLabel = (seconds) => (seconds < 60 ? `${seconds} s` : `${seconds / 60} min`);
// Estimativa realista de 12h ligadas/dia com economia adaptativa (~0.78x fator medio de bateria/tela bloqueada)
const estimateDailyWritesPerMachine = (seconds) => Math.max(24, Math.round((43200 / Math.max(30, seconds)) * 0.78));

const REMOTE_ACCESS_HELP = {
  disabled: 'Ninguém vê nem controla a tela das máquinas.',
  consent: 'O colaborador aceita ou recusa na tela; durante a sessão um aviso fica fixo no topo e ele pode encerrar quando quiser.',
  unattended: 'Para servidores e quiosques sem ninguém na frente. O aviso na tela continua aparecendo.',
};

const formatWhen = (value) => {
  const date = value?.toDate ? value.toDate() : value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleString('pt-BR') : '—';
};

const field = 'w-full min-h-[44px] rounded-xl border border-gray-200 dark:border-zinc-700 bg-white dark:bg-[#18181b] px-3 py-2.5 text-sm font-semibold text-gray-900 dark:text-[#fafafa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand';
const label = 'block text-xs font-black uppercase tracking-wider text-gray-600 dark:text-zinc-400 mb-1';
const card = 'bg-white dark:bg-[#111113] rounded-2xl border border-gray-100 dark:border-zinc-800 p-4 sm:p-6 space-y-4';

const toLines = (list) => (Array.isArray(list) ? list.join('\n') : String(list || ''));
const fromLines = (value) => String(value || '').split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);

/** Token, aceite automatico, politica de software/seguranca e nomenclatura. */
const PoliciesTab = ({ tenantId, currentUser, agentToken, onTokenChange }) => {
  const confirm = useConfirm();
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tokenVisible, setTokenVisible] = useState(false);
  const [autoAccept, setAutoAccept] = useState(true);
  const [trustedIps, setTrustedIps] = useState('');
  const [naming, setNaming] = useState(DEFAULT_AGENT_NAMING);
  const [policy, setPolicy] = useState({ ...DEFAULT_AGENT_POLICY, blockedSoftware: '', requiredSoftware: '' });
  const [runtime, setRuntime] = useState(resolveRuntimePolicy({}));
  const [blockedDomainsText, setBlockedDomainsText] = useState('');
  const [blockedProcessesText, setBlockedProcessesText] = useState('');
  const [audit, setAudit] = useState([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const isMountedRef = useRef(true);
  const auditReqSeqRef = useRef(0);
  const settingsReqSeqRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadAudit = async () => {
    if (!tenantId) return;
    const reqSeq = ++auditReqSeqRef.current;
    setAuditLoading(true);
    try {
      const entries = await listAgentAudit(tenantId);
      if (!isMountedRef.current || reqSeq !== auditReqSeqRef.current) return;
      setAudit(entries);
    } catch (error) {
      if (!isMountedRef.current || reqSeq !== auditReqSeqRef.current) return;
      console.error(error);
      toast.error('Não foi possível carregar o registro de acessos.');
    } finally {
      if (isMountedRef.current && reqSeq === auditReqSeqRef.current) {
        setAuditLoading(false);
      }
    }
  };

  const loadSettings = useCallback(async () => {
    if (!tenantId) return;
    const settingsSeq = ++settingsReqSeqRef.current;
    const auditSeq = ++auditReqSeqRef.current;
    setLoadError('');

    getDoc(doc(db, 'agentPolicies', tenantId))
      .then((snap) => {
        if (!isMountedRef.current || settingsSeq !== settingsReqSeqRef.current) return;
        const resolvedRuntime = resolveRuntimePolicy(snap.exists() ? snap.data() : {});
        setRuntime(resolvedRuntime);
        setBlockedDomainsText(toLines(resolvedRuntime.accessRestrictions?.blockedDomains));
        setBlockedProcessesText(toLines(resolvedRuntime.accessRestrictions?.blockedProcesses));
      })
      .catch(() => {});

    listAgentAudit(tenantId)
      .then((entries) => {
        if (!isMountedRef.current || auditSeq !== auditReqSeqRef.current) return;
        setAudit(entries);
      })
      .catch(() => {});

    try {
      const snap = await getDoc(doc(db, 'settings', tenantId));
      if (!isMountedRef.current || settingsSeq !== settingsReqSeqRef.current) return;
      const data = snap.exists() ? snap.data() : {};
      const resolved = resolveAgentPolicy(data);
      setAutoAccept(data.autoAcceptEnabled !== false);
      setTrustedIps(data.trustedIps || '');
      setNaming({ ...DEFAULT_AGENT_NAMING, ...(data.agentNaming || {}) });
      setPolicy({
        ...resolved,
        blockedSoftware: toLines(resolved.blockedSoftware),
        requiredSoftware: toLines(resolved.requiredSoftware),
      });
      setLoaded(true);
    } catch (error) {
      if (!isMountedRef.current || settingsSeq !== settingsReqSeqRef.current) return;
      console.error(error);
      const msg = 'Não foi possível carregar as configurações do agente.';
      setLoadError(msg);
      toast.error(msg);
    }
  }, [tenantId]);

  useEffect(() => {
    if (!tenantId) return undefined;
    loadSettings();
    return () => {
      settingsReqSeqRef.current += 1;
      auditReqSeqRef.current += 1;
    };
  }, [tenantId, loadSettings]);

  const save = async () => {
    if (!tenantId) return;
    setSaving(true);
    try {
      await setDoc(doc(db, 'settings', tenantId), {
        autoAcceptEnabled: autoAccept,
        trustedIps: trustedIps.trim(),
        agentNaming: {
          companyPrefix: String(naming.companyPrefix || '').toUpperCase().trim() || DEFAULT_AGENT_NAMING.companyPrefix,
          locationCode: String(naming.locationCode || '').toUpperCase().trim() || DEFAULT_AGENT_NAMING.locationCode,
          padLength: Number(naming.padLength) || DEFAULT_AGENT_NAMING.padLength,
        },
        agentPolicy: {
          blockedSoftware: fromLines(policy.blockedSoftware),
          requiredSoftware: fromLines(policy.requiredSoftware),
          staleDays: Number(policy.staleDays) || DEFAULT_AGENT_POLICY.staleDays,
          diskFreeMinPct: Number(policy.diskFreeMinPct) || DEFAULT_AGENT_POLICY.diskFreeMinPct,
          maxUptimeDays: Number(policy.maxUptimeDays) || DEFAULT_AGENT_POLICY.maxUptimeDays,
          updateMaxDays: Number(policy.updateMaxDays) || DEFAULT_AGENT_POLICY.updateMaxDays,
          requireEncryption: Boolean(policy.requireEncryption),
        },
      }, { merge: true });
      const cleanDomains = sanitizeBlockedDomains(blockedDomainsText);
      const cleanProcesses = sanitizeBlockedProcesses(blockedProcessesText);
      const nextRuntime = {
        ...runtime,
        accessRestrictions: {
          ...runtime.accessRestrictions,
          blockedDomains: cleanDomains,
          blockedProcesses: cleanProcesses,
        },
      };
      await saveRuntimePolicy(tenantId, nextRuntime, currentUser);
      setRuntime(nextRuntime);
      setBlockedDomainsText(toLines(cleanDomains));
      setBlockedProcessesText(toLines(cleanProcesses));
      invalidateTenantSettings(tenantId);
      toast.success('Configurações do agente salvas. Valem a partir da próxima coleta de cada máquina.');
    } catch (error) {
      console.error(error);
      toast.error(error?.code === 'permission-denied' ? 'Só administradores alteram o agente.' : 'Erro ao salvar.');
    } finally {
      setSaving(false);
    }
  };

  const rotate = async () => {
    if (!tenantId) return;
    const ok = await confirm({
      title: agentToken ? 'Gerar novo token' : 'Gerar token',
      message: agentToken
        ? 'O token atual deixa de valer para novas instalações e para os scripts de coleta (PowerShell avulso, Linux e macOS), que param até receberem o script novo. Máquinas com o NexusAgent.exe 3.1+ já matriculadas continuam funcionando; para tirar uma máquina específica, revogue-a no console remoto. Continuar?'
        : 'O token autoriza a instalação do agente e os scripts de coleta a enviar inventário para a sua empresa.',
      danger: Boolean(agentToken),
      confirmLabel: 'Gerar token',
    });
    if (!ok) return;
    try {
      const token = await rotateAgentToken(tenantId, currentUser?.email || 'sistema');
      onTokenChange(token);
      if (token && import.meta.env?.MODE !== 'test') {
        microservicesApi
          .syncTenantAgentConfig({
            agentToken: token,
            projectId: firebaseConfig.projectId || 'itam-nexus',
            apiKey: firebaseConfig.apiKey || '',
            relayBase: getGatewayBaseUrl(),
          })
          .catch(() => {});
      }
      toast.success('Token gerado e sincronizado com o Portal do Colaborador. Baixe os pacotes novamente.');
    } catch (error) {
      console.error(error);
      toast.error('Erro ao gerar o token.');
    }
  };

  const setP = (key) => (e) => setPolicy((prev) => ({ ...prev, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  const access = runtime.accessRestrictions || {};
  const setAccess = (patch) =>
    setRuntime((prev) => ({
      ...prev,
      accessRestrictions: { ...(prev.accessRestrictions || {}), ...patch },
    }));

  const applyDomainPreset = (presetDomains) => {
    const merged = sanitizeBlockedDomains([...fromLines(blockedDomainsText), ...presetDomains]);
    setBlockedDomainsText(toLines(merged));
  };

  const sanitizedDomainsCount = sanitizeBlockedDomains(blockedDomainsText).length;
  const sanitizedProcessesCount = sanitizeBlockedProcesses(blockedProcessesText).length;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
      {!loaded && loadError && (
        <div
          role="alert"
          className="xl:col-span-2 bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 text-xs font-semibold text-rose-700 dark:text-rose-300">
            <AlertTriangle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={loadSettings}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1.5 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 shrink-0"
          >
            <RefreshCcw size={14} aria-hidden="true" /> Tentar novamente
          </button>
        </div>
      )}

      <section className={card}>
        <h2 className="font-black text-gray-900 dark:text-[#fafafa] flex items-center gap-2"><ShieldCheck size={18} className="text-amber-500" aria-hidden="true" /> Token de segurança</h2>
        <p className="text-xs text-gray-500 dark:text-zinc-400">Matricula as máquinas na sua empresa e autoriza os scripts de coleta. No NexusAgent.exe ele só é usado na instalação e depois sai do disco. Se vazar, gere outro.</p>
        <div className="rounded-xl bg-amber-50 dark:bg-[#18181b] border border-amber-100 dark:border-zinc-700 p-3 flex flex-wrap items-center gap-2">
          <code className="font-mono text-sm font-black text-gray-900 dark:text-[#fafafa] break-all flex-1 min-w-0">
            {agentToken ? (tokenVisible ? agentToken : `${agentToken.slice(0, 4)}${'•'.repeat(16)}${agentToken.slice(-4)}`) : 'Nenhum token: o agente não funciona até você gerar um.'}
          </code>
          {agentToken && (
            <>
              <button
                type="button"
                onClick={() => setTokenVisible((v) => !v)}
                className="min-h-[44px] px-3 py-1.5 rounded-lg border border-amber-200 dark:border-zinc-700 text-xs font-bold text-amber-800 dark:text-amber-400 flex items-center gap-1 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                {tokenVisible ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />} {tokenVisible ? 'Ocultar' : 'Revelar'}
              </button>
              <button
                type="button"
                onClick={() =>
                  navigator.clipboard
                    .writeText(agentToken)
                    .then(() => toast.success('Token copiado.'))
                    .catch(() => toast.error('Não foi possível copiar o token.'))
                }
                className="min-h-[44px] px-3 py-1.5 rounded-lg border border-amber-200 dark:border-zinc-700 text-xs font-bold text-amber-800 dark:text-amber-400 flex items-center gap-1 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <Copy size={14} aria-hidden="true" /> Copiar
              </button>
            </>
          )}
        </div>
        <button
          type="button"
          onClick={rotate}
          className="min-h-[44px] px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 text-xs font-black uppercase tracking-wider flex items-center gap-1.5 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
        >
          <RefreshCcw size={14} /> {agentToken ? 'Gerar novo token' : 'Gerar token'}
        </button>
      </section>

      <section className={card}>
        <h2 className="font-black text-gray-900 dark:text-[#fafafa] flex items-center gap-2"><Zap size={18} className="text-emerald-500" /> Aceite automático</h2>
        <p className="text-xs text-gray-500 dark:text-zinc-400">
          Ligado, o sistema incorpora em tempo real o que as máquinas mandam enquanto um administrador estiver com o Nexus aberto.
        </p>
        <label htmlFor="agent-auto-accept" className="min-h-[44px] flex items-center gap-3 cursor-pointer">
          <input
            id="agent-auto-accept"
            name="autoAccept"
            type="checkbox"
            checked={autoAccept}
            onChange={(e) => setAutoAccept(e.target.checked)}
            className="h-5 w-5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            disabled={!loaded}
          />
          <span className="text-sm font-bold text-gray-800 dark:text-[#fafafa]">Incorporar automaticamente</span>
        </label>
        <div>
          <label htmlFor="agent-trusted" className={label}>Só destas redes (opcional)</label>
          <input
            id="agent-trusted"
            name="trustedIps"
            value={trustedIps}
            onChange={(e) => setTrustedIps(e.target.value)}
            placeholder="Ex.: 10.20., 192.168.0."
            className={`${field} font-mono`}
            disabled={!loaded}
          />
          <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">Em branco: aceita de qualquer rede. Envios de fora ficam na fila para aprovação manual.</p>
        </div>
      </section>

      <section className={`${card} xl:col-span-2`}>
        <h2 className="font-black text-gray-900 dark:text-[#fafafa] flex items-center gap-2"><MonitorSmartphone size={18} className="text-brand-aa" /> Acesso remoto e privacidade</h2>
        <p className="text-xs text-gray-500 dark:text-zinc-400">
          O que o agente coleta e a tela das máquinas são dados da sua empresa (e dos seus colaboradores). Só a gestão da empresa acessa; o Nexus, como fornecedor, não lê nem comanda as máquinas. Se precisar do nosso suporte, convide-o como membro e remova ao final.
        </p>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3" role="radiogroup" aria-label="Acesso remoto">
          {Object.entries(REMOTE_ACCESS_MODES).map(([id, title]) => (
            <label
              key={id}
              htmlFor={`agent-remote-access-${id}`}
              className={`min-h-[44px] rounded-xl border p-3.5 cursor-pointer transition-colors ${
                runtime.remoteAccess === id
                  ? 'border-brand bg-brand/5 dark:bg-brand/10'
                  : 'border-gray-200 dark:border-zinc-700 hover:border-zinc-500'
              }`}
            >
              <span className="flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-[#fafafa]">
                <input
                  id={`agent-remote-access-${id}`}
                  type="radio"
                  name="agent-remote-access"
                  checked={runtime.remoteAccess === id}
                  onChange={() => setRuntime((prev) => ({ ...prev, remoteAccess: id }))}
                  disabled={!loaded}
                  className="accent-[var(--color-brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                />
                {title}
              </span>
              <span className="block mt-1 text-xs text-gray-600 dark:text-zinc-300">{REMOTE_ACCESS_HELP[id]}</span>
            </label>
          ))}
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
          <div className="space-y-3">
            <label htmlFor="agent-commands-enabled" className="min-h-[44px] flex items-start gap-2.5 text-sm font-bold text-gray-700 dark:text-[#fafafa] cursor-pointer">
              <input
                id="agent-commands-enabled"
                name="commandsEnabled"
                type="checkbox"
                checked={runtime.commandsEnabled}
                onChange={(e) => setRuntime((prev) => ({ ...prev, commandsEnabled: e.target.checked }))}
                className="h-5 w-5 mt-0.5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                disabled={!loaded}
              />
              <span>
                Permitir comandos remotos
                <span className="block text-xs font-normal text-gray-500 dark:text-zinc-400">
                  PowerShell, finalizar processo, reiniciar, acordar máquinas (WoL), instalar via winget. Cada envio fica registrado abaixo.
                </span>
              </span>
            </label>
            <label htmlFor="agent-keep-awake-ac" className="min-h-[44px] flex items-start gap-2.5 text-sm font-bold text-gray-700 dark:text-[#fafafa] cursor-pointer">
              <input
                id="agent-keep-awake-ac"
                name="keepAwakeOnAc"
                type="checkbox"
                checked={Boolean(runtime.keepAwakeOnAc)}
                onChange={(e) => setRuntime((prev) => ({ ...prev, keepAwakeOnAc: e.target.checked }))}
                className="h-5 w-5 mt-0.5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                disabled={!loaded}
              />
              <span>
                Evitar repouso quando ligado na tomada (AC)
                <span className="block text-xs font-normal text-gray-500 dark:text-zinc-400">
                  Mantém desktops e notebooks conectados à energia acessíveis para o NexusDesk sem entrar em standby (a tela continua desligando normalmente; na bateria o repouso funciona normal). Requer agente v3.7+.
                </span>
              </span>
            </label>
          </div>
          <div>
            <label htmlFor="agent-heartbeat" className={label}>Tempo de resposta das máquinas</label>
            <select
              id="agent-heartbeat"
              name="heartbeatSeconds"
              value={runtime.heartbeatSeconds}
              onChange={(e) => setRuntime((prev) => ({ ...prev, heartbeatSeconds: Number(e.target.value) }))}
              className={field}
              disabled={!loaded}
            >
              {HEARTBEAT_OPTIONS.map(({ seconds, tag }) => (
                <option key={seconds} value={seconds}>
                  {formatHeartbeatLabel(seconds)} — {tag} (~{estimateDailyWritesPerMachine(seconds)} grav./dia/máq)
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
              Agente v3.11+ usa modo adaptativo automático: desacelera 1,5x na bateria e 2,5x com tela bloqueada, e acelera para 20 s somente quando você abre o NexusDesk ou envia um comando.
            </p>
            {(() => {
              const perMachine = estimateDailyWritesPerMachine(runtime.heartbeatSeconds);
              const for15 = perMachine * 15;
              const for50 = perMachine * 50;
              const sparkLimit = 20000;
              const fits50 = for50 <= sparkLimit * 0.75;
              const fits15 = for15 <= sparkLimit * 0.75;
              return (
                <div
                  className={`mt-2 rounded-xl border px-3 py-2 text-xs ${
                    fits50
                      ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200'
                      : fits15
                      ? 'border-amber-200 bg-amber-50/70 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200'
                      : 'border-rose-200 bg-rose-50/70 text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-200'
                  }`}
                >
                  <div className="font-bold flex flex-wrap items-center justify-between gap-1 tabular-nums">
                    <span>Estimativa Firestore (12h úteis/dia)</span>
                    <span>
                      15 máqs: ~{for15.toLocaleString('pt-BR')} · 50 máqs: ~{for50.toLocaleString('pt-BR')} grav./dia
                    </span>
                  </div>
                  <p className="mt-0.5 opacity-90">
                    {fits50
                      ? 'Excelente: até 50 notebooks cabem com folga no plano gratuito Spark (limite 20.000 grav./dia).'
                      : fits15
                      ? 'Adequado para frotas pequenas (até ~15 notebooks no Spark). Para 30+ máquinas, use 3 min ou 5 min.'
                      : 'Consumo elevado: pode esgotar a cota diária do plano gratuito Spark. Recomendado 3 min ou 5 min.'}
                  </p>
                </div>
              );
            })()}
          </div>
        </div>
        <fieldset disabled={!loaded || !runtime.commandsEnabled} className="space-y-2 disabled:opacity-60">
          <legend className={label}>Comandos liberados</legend>
          <p className="text-xs text-gray-500 dark:text-zinc-400">
            As máquinas recusam qualquer tipo fora desta lista. Os marcados como “risco alto” executam código como SYSTEM: além de liberados aqui, só owner e admin conseguem enviar.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
            {ALL_REMOTE_COMMANDS.map((type) => (
              <label key={type} htmlFor={`agent-cmd-${type}`} className="min-h-[44px] flex items-center gap-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 px-3 py-2 text-sm font-semibold text-gray-800 dark:text-zinc-100 cursor-pointer">
                <input
                  id={`agent-cmd-${type}`}
                  type="checkbox"
                  checked={runtime.allowedCommands.includes(type)}
                  onChange={(e) =>
                    setRuntime((prev) => ({
                      ...prev,
                      allowedCommands: e.target.checked
                        ? [...new Set([...prev.allowedCommands, type])]
                        : prev.allowedCommands.filter((t) => t !== type),
                    }))
                  }
                  className="h-5 w-5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                />
                <span className="flex-1">{COMMAND_LABELS[type] || type}</span>
                {isHighRiskCommand(type) && (
                  <span className="shrink-0 rounded-md bg-amber-100 dark:bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-black uppercase tracking-wide text-amber-800 dark:text-amber-300">
                    Risco alto
                  </span>
                )}
              </label>
            ))}
          </div>
          <p className="text-xs text-gray-500 dark:text-zinc-400">
            A TI também pode travar recursos direto na máquina (GPO/Intune em <span className="font-mono">HKLM\SOFTWARE\Policies\NexusITAM</span>); a trava local vale mesmo que esta política libere.
          </p>
        </fieldset>
      </section>

      <section className={`${card} xl:col-span-2`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-black text-gray-900 dark:text-[#fafafa] flex items-center gap-2">
            <Globe size={18} className="text-brand-aa" aria-hidden="true" /> Restrições de navegação, downloads e aplicativos
          </h2>
          <span className="rounded-md bg-slate-100 dark:bg-zinc-800 px-2 py-0.5 text-[11px] font-black uppercase tracking-wider text-gray-600 dark:text-zinc-300">
            Agente Windows v3.9+
          </span>
        </div>
        <p className="text-xs text-gray-500 dark:text-zinc-400">
          O serviço do agente aplica bloqueio nativo de sites (Chrome, Edge, Firefox e arquivo hosts), restrição de downloads, bloqueio de executáveis em pastas do usuário e encerramento de processos não autorizados. Ao desativar ou desinstalar o agente, todas as regras são removidas automaticamente.
        </p>

        <label htmlFor="agent-access-enabled" className="min-h-[44px] flex items-start gap-2.5 text-sm font-bold text-gray-800 dark:text-[#fafafa] cursor-pointer">
          <input
            id="agent-access-enabled"
            name="accessRestrictionsEnabled"
            type="checkbox"
            checked={Boolean(access.enabled)}
            onChange={(e) => setAccess({ enabled: e.target.checked })}
            className="h-5 w-5 mt-0.5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            disabled={!loaded}
          />
          <span>
            Ativar restrições de sites, downloads e aplicativos nas máquinas
            <span className="block text-xs font-normal text-gray-500 dark:text-zinc-400">
              Sincronizado automaticamente em até 5 minutos nas máquinas online. Domínios do Nexus ITAM, Firebase e processos críticos do Windows são protegidos contra bloqueio acidental.
            </span>
          </span>
        </label>

        <fieldset disabled={!loaded || !access.enabled} className="space-y-4 disabled:opacity-60">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="agent-blocked-domains" className={`${label} mb-0`}>
                Sites e redes sociais bloqueados (um domínio por linha)
              </label>
              <span className="text-xs font-bold tabular-nums text-gray-500 dark:text-zinc-400">
                {sanitizedDomainsCount}/100 domínios válidos
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {Object.entries(ACCESS_RESTRICTION_PRESETS).map(([key, preset]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => applyDomainPreset(preset.domains)}
                  className="min-h-[36px] px-3 py-1.5 rounded-lg border border-gray-200 dark:border-zinc-700 bg-slate-50 dark:bg-[#18181b] hover:border-brand text-xs font-bold text-gray-700 dark:text-zinc-200 flex items-center gap-1 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <Plus size={13} aria-hidden="true" /> {preset.label}
                </button>
              ))}
              {blockedDomainsText.trim() && (
                <button
                  type="button"
                  onClick={() => setBlockedDomainsText('')}
                  className="min-h-[36px] px-3 py-1.5 rounded-lg border border-gray-200 dark:border-zinc-700 text-xs font-bold text-gray-500 dark:text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  Limpar lista
                </button>
              )}
            </div>
            <textarea
              id="agent-blocked-domains"
              name="blockedDomains"
              rows={4}
              value={blockedDomainsText}
              onChange={(e) => setBlockedDomainsText(e.target.value)}
              placeholder={'instagram.com\nfacebook.com\ntiktok.com\nx.com'}
              className={`${field} font-mono`}
            />
            <p className="text-xs text-gray-500 dark:text-zinc-400">
              Bloqueia automaticamente o domínio principal e subdomínios (ex.: <span className="font-mono">instagram.com</span> bloqueia <span className="font-mono">www.instagram.com</span> e <span className="font-mono">m.instagram.com</span>).
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
            <div>
              <label htmlFor="agent-download-restriction" className={label}>
                Restrição de downloads nos navegadores (Chrome / Edge)
              </label>
              <select
                id="agent-download-restriction"
                name="downloadRestriction"
                value={Number(access.downloadRestriction || 0)}
                onChange={(e) => setAccess({ downloadRestriction: Number(e.target.value) })}
                className={field}
              >
                {Object.entries(DOWNLOAD_RESTRICTION_LEVELS).map(([level, text]) => (
                  <option key={level} value={level}>
                    {text}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                No nível 2, PDFs e planilhas continuam funcionando enquanto executáveis e instaladores não confiáveis são barrados.
              </p>
            </div>

            <div className="space-y-2.5 pt-1">
              <label htmlFor="agent-block-user-exe" className="min-h-[40px] flex items-start gap-2.5 text-sm font-bold text-gray-700 dark:text-[#fafafa] cursor-pointer">
                <input
                  id="agent-block-user-exe"
                  type="checkbox"
                  checked={Boolean(access.blockUserDirExecutables)}
                  onChange={(e) => setAccess({ blockUserDirExecutables: e.target.checked })}
                  className="h-5 w-5 mt-0.5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                />
                <span>
                  Bloquear execução de .exe/.msi em Downloads, Desktop e Temp
                  <span className="block text-xs font-normal text-gray-500 dark:text-zinc-400">
                    Aplica via SRP apenas para usuários padrão do Windows; contas de administrador e o Nexus Agent permanecem liberados.
                  </span>
                </span>
              </label>

              <label htmlFor="agent-block-extensions" className="min-h-[40px] flex items-start gap-2.5 text-sm font-bold text-gray-700 dark:text-[#fafafa] cursor-pointer">
                <input
                  id="agent-block-extensions"
                  type="checkbox"
                  checked={Boolean(access.blockExtensions)}
                  onChange={(e) => setAccess({ blockExtensions: e.target.checked })}
                  className="h-5 w-5 mt-0.5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                />
                <span>
                  Bloquear instalação de extensões nos navegadores
                  <span className="block text-xs font-normal text-gray-500 dark:text-zinc-400">
                    Impede instalação de VPNs gratuitas e proxies para burlar bloqueios.
                  </span>
                </span>
              </label>

              <label htmlFor="agent-disable-doh" className="min-h-[40px] flex items-start gap-2.5 text-sm font-bold text-gray-700 dark:text-[#fafafa] cursor-pointer">
                <input
                  id="agent-disable-doh"
                  type="checkbox"
                  checked={Boolean(access.disableDnsOverHttps)}
                  onChange={(e) => setAccess({ disableDnsOverHttps: e.target.checked })}
                  className="h-5 w-5 mt-0.5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                />
                <span>
                  Desativar DNS sobre HTTPS (DoH) nos navegadores
                  <span className="block text-xs font-normal text-gray-500 dark:text-zinc-400">
                    Garante que o bloqueio de sites respeite o arquivo hosts e o DNS corporativo.
                  </span>
                </span>
              </label>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="agent-blocked-processes" className={`${label} mb-0`}>
                Processos / aplicativos bloqueados em tempo real (opcional, um por linha)
              </label>
              <span className="text-xs font-bold tabular-nums text-gray-500 dark:text-zinc-400">
                {sanitizedProcessesCount}/40 processos
              </span>
            </div>
            <textarea
              id="agent-blocked-processes"
              name="blockedProcesses"
              rows={3}
              value={blockedProcessesText}
              onChange={(e) => setBlockedProcessesText(e.target.value)}
              placeholder={'utorrent.exe\nsteam.exe\nanydesk.exe'}
              className={`${field} font-mono`}
            />
            <p className="text-xs text-gray-500 dark:text-zinc-400">
              O serviço encerra esses executáveis automaticamente a cada 15 segundos e registra no Visualizador de Eventos. Para isentar máquinas específicas (ex.: TI ou diretoria), defina o valor DWORD <span className="font-mono">DisableAccessControl = 1</span> em <span className="font-mono">HKLM\SOFTWARE\Policies\NexusITAM</span>.
            </p>
          </div>
        </fieldset>
      </section>

      <section className={`${card} xl:col-span-2`}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-black text-gray-900 dark:text-[#fafafa] flex items-center gap-2"><History size={18} className="text-slate-500 dark:text-zinc-400" /> Registro de acessos remotos</h2>
          <button
            type="button"
            onClick={loadAudit}
            disabled={auditLoading}
            className="min-h-[44px] px-3.5 py-2 rounded-lg border border-gray-200 dark:border-zinc-700 text-xs font-bold text-gray-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-[#18181b] flex items-center gap-1.5 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-40"
          >
            <RefreshCcw size={14} className={auditLoading ? 'animate-spin' : ''} /> Atualizar
          </button>
        </div>
        <p className="text-xs text-gray-500 dark:text-zinc-400">Quem pediu acesso à tela, enviou comando ou revogou cada máquina. Ninguém edita nem apaga estes registros.</p>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-xs uppercase tracking-wider text-gray-500 dark:text-zinc-400">
              <tr>
                <th className="py-2 pr-3">Quando</th>
                <th className="py-2 pr-3">Quem</th>
                <th className="py-2 pr-3">Ação</th>
                <th className="py-2 pr-3">Máquina</th>
                <th className="py-2">Detalhe</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
              {audit.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-4 text-center text-gray-500 dark:text-zinc-400">Nenhum acesso remoto registrado.</td>
                </tr>
              ) : (
                audit.map((entry) => (
                  <tr key={entry.id} className="text-gray-700 dark:text-zinc-200">
                    <td className="py-2 pr-3 whitespace-nowrap tabular-nums">{formatWhen(entry.at)}</td>
                    <td className="py-2 pr-3">{entry.byName}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{AUDIT_ACTION_LABELS[entry.action] || entry.action}</td>
                    <td className="py-2 pr-3 font-mono">{entry.hostname || entry.deviceKey}</td>
                    <td className="py-2 font-mono text-xs text-gray-500 dark:text-zinc-400 break-all">{entry.detail}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className={`${card} xl:col-span-2`}>
        <h2 className="font-black text-gray-900 dark:text-[#fafafa] flex items-center gap-2"><ShieldCheck size={18} className="text-brand-aa" /> Política da empresa</h2>
        <p className="text-xs text-gray-500 dark:text-zinc-400">Cada coleta é comparada com estas regras; o que estiver fora vira alerta na máquina e no painel da frota.</p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label htmlFor="agent-blocked" className={label}>Software proibido (um por linha)</label>
            <textarea
              id="agent-blocked"
              name="blockedSoftware"
              rows={4}
              value={policy.blockedSoftware}
              onChange={setP('blockedSoftware')}
              className={`${field} font-mono`}
              placeholder={'utorrent\nanydesk\n*crack*'}
              disabled={!loaded}
            />
            <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">Palavra inteira: &ldquo;office&rdquo; não pega &ldquo;LibreOffice&rdquo;. Use * como curinga.</p>
          </div>
          <div>
            <label htmlFor="agent-required" className={label}>Software obrigatório (um por linha)</label>
            <textarea
              id="agent-required"
              name="requiredSoftware"
              rows={4}
              value={policy.requiredSoftware}
              onChange={setP('requiredSoftware')}
              className={`${field} font-mono`}
              placeholder={'Kaspersky\nGoogle Chrome'}
              disabled={!loaded}
            />
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div>
            <label htmlFor="agent-stale" className={label}>Sem comunicação após (dias)</label>
            <input id="agent-stale" name="staleDays" type="number" min={1} max={365} value={policy.staleDays} onChange={setP('staleDays')} className={`${field} tabular-nums`} disabled={!loaded} />
          </div>
          <div>
            <label htmlFor="agent-disk" className={label}>Disco livre mínimo (%)</label>
            <input id="agent-disk" name="diskFreeMinPct" type="number" min={1} max={50} value={policy.diskFreeMinPct} onChange={setP('diskFreeMinPct')} className={`${field} tabular-nums`} disabled={!loaded} />
          </div>
          <div>
            <label htmlFor="agent-uptime" className={label}>Reiniciar a cada (dias)</label>
            <input id="agent-uptime" name="maxUptimeDays" type="number" min={1} max={365} value={policy.maxUptimeDays} onChange={setP('maxUptimeDays')} className={`${field} tabular-nums`} disabled={!loaded} />
          </div>
          <div>
            <label htmlFor="agent-updates" className={label}>Windows Update em até (dias)</label>
            <input id="agent-updates" name="updateMaxDays" type="number" min={1} max={365} value={policy.updateMaxDays} onChange={setP('updateMaxDays')} className={`${field} tabular-nums`} disabled={!loaded} />
          </div>
        </div>
        <label htmlFor="agent-require-encryption" className="min-h-[44px] flex items-center gap-2.5 text-sm font-bold text-gray-700 dark:text-[#fafafa] cursor-pointer">
          <input
            id="agent-require-encryption"
            name="requireEncryption"
            type="checkbox"
            checked={Boolean(policy.requireEncryption)}
            onChange={setP('requireEncryption')}
            className="h-5 w-5 accent-[var(--color-brand)] rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            disabled={!loaded}
          />
          Exigir disco criptografado também em desktops (notebooks sempre são verificados)
        </label>
      </section>

      <section className={`${card} xl:col-span-2`}>
        <h2 className="font-black text-gray-900 dark:text-[#fafafa] flex items-center gap-2"><Tag size={18} className="text-brand-aa" /> Patrimônio das máquinas novas</h2>
        <p className="text-xs text-gray-500 dark:text-zinc-400">Máquina sem etiqueta gravada na BIOS recebe o próximo número desta sequência.</p>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 items-end">
          <div>
            <label htmlFor="agent-prefix" className={label}>Prefixo da empresa</label>
            <input id="agent-prefix" name="companyPrefix" maxLength={6} value={naming.companyPrefix} onChange={(e) => setNaming({ ...naming, companyPrefix: e.target.value.toUpperCase() })} className={`${field} font-mono`} disabled={!loaded} />
          </div>
          <div>
            <label htmlFor="agent-loc" className={label}>Sigla do local</label>
            <input id="agent-loc" name="locationCode" maxLength={6} value={naming.locationCode} onChange={(e) => setNaming({ ...naming, locationCode: e.target.value.toUpperCase() })} className={`${field} font-mono`} disabled={!loaded} />
          </div>
          <div>
            <label htmlFor="agent-pad" className={label}>Dígitos</label>
            <input id="agent-pad" name="padLength" type="number" min={2} max={8} value={naming.padLength} onChange={(e) => setNaming({ ...naming, padLength: Number(e.target.value) })} className={`${field} tabular-nums`} disabled={!loaded} />
          </div>
          <div>
            <p className={label}>Exemplo</p>
            <p className="min-h-[44px] flex items-center rounded-xl border border-gray-200 dark:border-zinc-700 bg-slate-50 dark:bg-[#18181b] px-3 py-2.5 font-mono text-sm font-black text-brand-aa tabular-nums">{generateAgentAssetCode({ ...naming, typeCode: 'NTB', nextSequence: 1 })}</p>
          </div>
        </div>
      </section>

      <div className="xl:col-span-2 flex justify-end">
        <button
          type="button"
          onClick={save}
          disabled={saving || !loaded}
          className="min-h-[44px] px-5 py-3 rounded-xl bg-brand hover:bg-brand-dark text-brand-fg text-xs font-black uppercase tracking-wider flex items-center gap-2 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-40"
        >
          {saving ? <RefreshCcw size={14} className="animate-spin" /> : <CheckCircle size={14} />} Salvar configurações do agente
        </button>
      </div>
    </div>
  );
};

export default PoliciesTab;
