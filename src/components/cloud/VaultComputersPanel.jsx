// src/components/cloud/VaultComputersPanel.jsx
// Computadores com a pasta do Nexus Vault no Explorer: conectar, acompanhar e desconectar
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Cloud, CloudOff, Laptop, Loader2, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { useConfirm } from '../ConfirmDialog';
import { getGatewayBaseUrl, microservicesApi } from '../../services/microservicesClient';
import {
  isDeviceOnline,
  isDeviceVaultAuthorized,
  setDeviceVaultAccess,
  subscribeAgentDevices,
} from '../../services/rmmService';
import { compareAgentVersion } from '../../utils/agentInventory';
import { downloadConfiguredAgentPackage } from '../../utils/agentPackage';
import { formatRelative, lastContact, listForAdmin } from '../../utils/syncDevices';

const REFRESH_MS = 30_000;
const POLL_MS = 2000;
const SLOW_AFTER_MS = 25_000;

const DOT = {
  ok: 'bg-emerald-500',
  busy: 'bg-sky-500',
  warn: 'bg-amber-500',
  bad: 'bg-rose-500',
  idle: 'bg-slate-300 dark:bg-zinc-600',
};

const FILTERS = [
  { id: 'all', label: 'Todos', test: () => true },
  { id: 'problem', label: 'Com problema', test: ({ situation }) => ['warn', 'bad'].includes(situation.tone) },
];

function openLink(href) {
  const a = document.createElement('a');
  a.href = href;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

export default function VaultComputersPanel({
  canManageAll = false,
  canAuthorizeNotebooks = canManageAll,
  tenantId = '',
  currentUser = null,
}) {
  const confirm = useConfirm();
  const [devices, setDevices] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [pairing, setPairing] = useState(null); // null | 'starting' | 'waiting' | 'slow'
  const [agentDevices, setAgentDevices] = useState([]);
  const [authSearch, setAuthSearch] = useState('');
  const [togglingKey, setTogglingKey] = useState('');
  const attemptRef = useRef(0); // muda a cada tentativa: a espera antiga para sozinha

  useEffect(() => {
    if (!canAuthorizeNotebooks || !tenantId) return undefined;
    return subscribeAgentDevices(tenantId, (list) => {
      setAgentDevices(Array.isArray(list) ? list : []);
    });
  }, [canAuthorizeNotebooks, tenantId]);

  const sortedNotebooks = useMemo(() => {
    const q = authSearch.trim().toLowerCase();
    return agentDevices
      .filter((d) => Boolean(d?.deviceKey))
      .filter((d) => {
        if (!q) return true;
        const hay = `${d.hostname || ''} ${d.internalId || ''} ${d.loggedUser || ''} ${d.ipAddress || ''}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => {
        const authDiff = Number(isDeviceVaultAuthorized(b)) - Number(isDeviceVaultAuthorized(a));
        if (authDiff !== 0) return authDiff;
        const onlineDiff = Number(isDeviceOnline(b)) - Number(isDeviceOnline(a));
        if (onlineDiff !== 0) return onlineDiff;
        return String(a.hostname || a.deviceKey).localeCompare(String(b.hostname || b.deviceKey), 'pt-BR');
      });
  }, [agentDevices, authSearch]);

  const authorizedCount = useMemo(
    () => agentDevices.filter((d) => isDeviceVaultAuthorized(d)).length,
    [agentDevices],
  );

  const handleToggleNotebookAuth = async (dev) => {
    if (!tenantId || !dev?.deviceKey) return;
    const host = dev.hostname || dev.internalId || dev.deviceKey;
    const nextEnabled = !isDeviceVaultAuthorized(dev);
    const matchingSync = (devices || []).filter(
      (s) => s.active && String(s.name || '').trim().toLowerCase() === String(dev.hostname || host).trim().toLowerCase(),
    );

    if (!nextEnabled) {
      const ok = await confirm({
        title: `Revogar acesso ao Nexus Vault em ${host}?`,
        message:
          matchingSync.length > 0
            ? `Este notebook será bloqueado no agente e ${matchingSync.length} sessão(ões) ativa(s) do Explorer vinculada(s) a ${host} será(ão) desconectada(s) imediatamente.`
            : 'Este notebook deixará de sincronizar a pasta do Nexus Vault no Explorer e não poderá abrir arquivos pelo agente.',
        confirmLabel: 'Revogar acesso',
        danger: true,
      });
      if (!ok) return;
    }

    setTogglingKey(dev.deviceKey);
    try {
      await setDeviceVaultAccess({
        tenantId,
        deviceKey: dev.deviceKey,
        hostname: host,
        enabled: nextEnabled,
        user: currentUser,
      });
      if (!nextEnabled && matchingSync.length > 0) {
        for (const s of matchingSync) {
          await microservicesApi.disconnectSyncDevice(s.id, { wipe: false }).catch(() => {});
        }
        await load();
      }
      toast.success(
        nextEnabled
          ? `${host} autorizado para acessar o Nexus Vault.`
          : `Acesso ao Nexus Vault revogado para ${host}.`,
      );
    } catch (err) {
      toast.error(err?.message || 'Não foi possível alterar a autorização do notebook.');
    } finally {
      setTogglingKey('');
    }
  };

  const load = useCallback(
    () =>
      microservicesApi.listSyncDevices({ all: canManageAll }).then(
        (res) => {
          setDevices(res.devices || []);
          setError('');
        },
        (err) => setError(err?.message || 'Não foi possível carregar os computadores.'),
      ),
    [canManageAll],
  );

  useEffect(() => {
    load();
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, REFRESH_MS);
    return () => {
      clearInterval(timer);
      attemptRef.current += 1;
    };
  }, [load]);

  const rows = useMemo(() => listForAdmin(devices), [devices]);
  const active = rows.filter(({ device }) => device.active);
  const problems = active.filter(FILTERS[1].test);
  const visible = rows.filter(FILTERS.find((f) => f.id === filter).test);

  const connect = async () => {
    const attempt = (attemptRef.current += 1);
    const current = () => attempt === attemptRef.current;
    setPairing('starting');
    try {
      const known = new Set(((await microservicesApi.listSyncDevices()).devices || []).map((d) => d.id));
      const { code, expiresInSeconds } = await microservicesApi.createSyncPairing();
      if (!current()) return;
      const api = String(getGatewayBaseUrl() || '').replace(/\/$/, '');
      openLink(`nexusvault://connect?api=${encodeURIComponent(api)}&code=${encodeURIComponent(code)}`);
      setPairing('waiting');
      const startedAt = Date.now();
      while (Date.now() - startedAt < expiresInSeconds * 1000) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        if (!current()) return;
        if (Date.now() - startedAt > SLOW_AFTER_MS) setPairing('slow');
        const mine = await microservicesApi.listSyncDevices().catch(() => null); // rede oscilou: tenta na próxima volta
        if (!current()) return;
        const fresh = mine?.devices?.find((d) => d.active && !known.has(d.id));
        if (fresh) {
          setPairing(null);
          toast.success(`${fresh.name} está conectado. A pasta abre no Explorer em instantes.`);
          await load();
          return;
        }
      }
      setPairing(null);
      toast.error('O pedido de conexão venceu. Tente de novo e confirme na janela que o agente abrir.');
    } catch (err) {
      if (!current()) return;
      setPairing(null);
      toast.error(err?.message || 'Não foi possível iniciar a conexão.');
    }
  };

  const cancelConnect = () => {
    attemptRef.current += 1;
    setPairing(null);
  };

  const disconnect = async (device, wipe) => {
    const sure = await confirm(
      wipe
        ? {
            title: `Apagar os arquivos do cofre em ${device.name}?`,
            message:
              'O computador é desconectado e a pasta do Nexus Vault é apagada dele assim que ele se conectar à internet, inclusive o que ainda não foi enviado. No cofre nada muda.\n\nUse para computador perdido, roubado ou devolvido.',
            confirmLabel: 'Desconectar e apagar',
            danger: true,
          }
        : {
            title: `Desconectar ${device.name}?`,
            message: `${device.userEmail} deixa de sincronizar por este computador. O que já foi baixado continua nele e no cofre nada muda.`,
            confirmLabel: 'Desconectar',
          },
    );
    if (!sure) return;
    try {
      await microservicesApi.disconnectSyncDevice(device.id, { wipe });
      toast.success(wipe ? `${device.name} foi desconectado. A cópia dele será apagada.` : `${device.name} foi desconectado.`);
    } catch (err) {
      toast.error(err?.message || 'Não foi possível desconectar o computador.');
    }
    await load();
  };

  return (
    <div className="space-y-5">
      {canAuthorizeNotebooks && tenantId && (
        <section
          data-testid="vault-authorized-notebooks"
          className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-[#111113]"
        >
          <header className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between border-b border-slate-100 dark:border-zinc-800/80">
            <div className="min-w-0">
              <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                <ShieldCheck size={18} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                Notebooks Autorizados pelo Console
              </h2>
              <p className="mt-1 max-w-2xl text-xs sm:text-sm text-slate-600 dark:text-zinc-400">
                Por segurança, o acesso ao Nexus Vault nasce bloqueado em notebooks com o agente instalado. Libere abaixo apenas os computadores autorizados.
              </p>
              <p className="mt-1.5 text-xs font-bold text-slate-800 dark:text-zinc-200 tabular-nums">
                {authorizedCount} de {agentDevices.length} notebook(s) autorizado(s)
              </p>
            </div>
            <div className="relative w-full sm:w-64 shrink-0">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={authSearch}
                onChange={(e) => setAuthSearch(e.target.value)}
                placeholder="Buscar notebook ou usuário…"
                aria-label="Buscar notebook para autorização do Vault"
                className="w-full min-h-[40px] pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-[#18181b] text-xs font-medium text-slate-900 dark:text-white placeholder-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              />
            </div>
          </header>

          {sortedNotebooks.length === 0 ? (
            <div className="px-5 py-8 text-center text-sm text-slate-500 dark:text-zinc-400">
              {agentDevices.length === 0
                ? 'Nenhum notebook matriculado no NexusAgent ainda.'
                : 'Nenhum notebook encontrado para a busca informada.'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead className="text-xs text-slate-500 dark:text-zinc-400 bg-slate-50/70 dark:bg-zinc-900/60">
                  <tr>
                    <th scope="col" className="px-5 py-2.5 font-semibold">Notebook</th>
                    <th scope="col" className="px-3 py-2.5 font-semibold">Usuário / Agente</th>
                    <th scope="col" className="px-3 py-2.5 font-semibold">Acesso ao Vault</th>
                    <th scope="col" className="px-5 py-2.5 text-right font-semibold">Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                  {sortedNotebooks.map((dev) => {
                    const authorized = isDeviceVaultAuthorized(dev);
                    const online = isDeviceOnline(dev);
                    const host = dev.hostname || dev.internalId || dev.deviceKey;
                    const needsUpgrade =
                      Boolean(dev.agentVersion) && compareAgentVersion(dev.agentVersion, '3.12.0') < 0;
                    return (
                      <tr key={dev.deviceKey} className="hover:bg-slate-50/70 dark:hover:bg-zinc-900/40">
                        <td className="px-5 py-3">
                          <div className="flex items-center gap-2">
                            <span
                              className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                                online ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-zinc-600'
                              }`}
                              title={online ? 'Online' : 'Standby / Offline'}
                            />
                            <div className="min-w-0">
                              <div className="font-mono font-bold text-slate-900 dark:text-white truncate">{host}</div>
                              {dev.ipAddress && (
                                <div className="text-[11px] font-mono text-slate-500 dark:text-zinc-400">{dev.ipAddress}</div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3 text-xs text-slate-700 dark:text-zinc-300">
                          <div className="font-medium truncate max-w-[200px]">{dev.loggedUser || '—'}</div>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <span className="font-mono text-[11px] text-slate-500 dark:text-zinc-400">
                              {dev.agentVersion ? `v${dev.agentVersion}` : 'v3.x'}
                            </span>
                            {needsUpgrade && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[10px] font-bold">
                                Atualize p/ v3.12+
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-3">
                          {authorized ? (
                            <div>
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-xs font-bold">
                                <Cloud size={12} /> Autorizado
                              </span>
                              {dev.vaultAccess?.updatedBy && (
                                <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                                  por {dev.vaultAccess.updatedBy}
                                </p>
                              )}
                            </div>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400 text-xs font-semibold">
                              <CloudOff size={12} /> Bloqueado
                            </span>
                          )}
                        </td>
                        <td className="px-5 py-3 text-right">
                          <button
                            type="button"
                            disabled={togglingKey === dev.deviceKey}
                            onClick={() => handleToggleNotebookAuth(dev)}
                            className={`min-h-[38px] px-3.5 py-1.5 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                              authorized
                                ? 'border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40'
                                : 'bg-emerald-600 hover:bg-emerald-500 text-white'
                            }`}
                          >
                            {authorized ? <CloudOff size={13} /> : <Cloud size={13} />}
                            <span>{authorized ? 'Revogar' : 'Autorizar Vault'}</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <section
        data-testid="vault-computers-panel"
        className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-[#111113]"
      >
      <header className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-base font-black text-slate-900 dark:text-white">Nexus Vault no Explorer</h2>
          <p className="mt-1 max-w-2xl text-sm text-slate-600 dark:text-zinc-400">
            Computadores em que os arquivos do cofre aparecem como uma pasta do Windows. Cada pessoa conecta o seu pelo portal.
          </p>
          {devices && (
            <p className="mt-2 text-sm font-semibold text-slate-800 dark:text-zinc-200" aria-live="polite">
              {plural(active.length, 'computador conectado', 'computadores conectados')}
              {problems.length > 0 && `, ${plural(problems.length, 'precisa de atenção', 'precisam de atenção')}`}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            onClick={load}
            aria-label="Atualizar lista de computadores"
            className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 text-slate-600 hover:border-brand/40 dark:border-zinc-800 dark:text-zinc-300"
          >
            <RefreshCw size={16} />
          </button>
          <button
            type="button"
            onClick={connect}
            disabled={Boolean(pairing)}
            className="min-h-[44px] rounded-xl bg-brand px-4 text-sm font-bold text-brand-fg hover:bg-brand-dark disabled:opacity-60"
          >
            Conectar este computador
          </button>
        </div>
      </header>

      {pairing && (
        <div role="status" className="mx-5 mb-5 rounded-xl bg-slate-50 p-4 text-sm text-slate-700 dark:bg-zinc-900 dark:text-zinc-300">
          <p className="flex items-center gap-2 font-bold text-slate-900 dark:text-white">
            <Loader2 size={16} className="motion-safe:animate-spin" />
            Esperando sua confirmação neste computador
          </p>
          <p className="mt-2">
            Se o navegador perguntar, permita abrir o NexusAgent. Depois confira a conta na janela do Nexus Vault e clique em Conectar.
          </p>
          {pairing === 'slow' && (
            <p className="mt-2 font-medium text-amber-800 dark:text-amber-300">
              Nada apareceu? Este computador precisa do Agente Nexus 3.12 ou mais novo.{' '}
              <button type="button" onClick={downloadConfiguredAgentPackage} className="font-bold underline underline-offset-2">
                Baixar o agente
              </button>
            </p>
          )}
          <button type="button" onClick={cancelConnect} className="mt-3 text-sm font-semibold underline underline-offset-2">
            Cancelar
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="mx-5 mb-5 rounded-xl bg-rose-500/10 p-3 text-sm font-medium text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}

      {!devices && !error && <p className="px-5 pb-5 text-sm text-slate-500">Carregando…</p>}

      {devices && rows.length === 0 && (
        <div className="border-t border-slate-200 px-5 py-10 text-center dark:border-zinc-800">
          <Laptop size={28} className="mx-auto text-slate-400" />
          <p className="mt-3 text-sm font-semibold text-slate-900 dark:text-white">Nenhum computador conectado ainda</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-600 dark:text-zinc-400">
            No portal, em Arquivos &amp; Nuvem, a pessoa clica em &quot;Ter no Explorer&quot;. O computador precisa do Agente Nexus 3.12.
          </p>
        </div>
      )}

      {rows.length > 0 && (
        <>
          {problems.length > 0 && (
            <div className="flex gap-2 px-5 pb-4" role="group" aria-label="Filtrar computadores">
              {FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={filter === f.id}
                  onClick={() => setFilter(f.id)}
                  className={`min-h-[36px] rounded-lg px-3 text-xs font-bold ${
                    filter === f.id
                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-zinc-300 dark:hover:bg-zinc-800'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}
          <div className="overflow-x-auto border-t border-slate-200 dark:border-zinc-800">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead className="text-xs text-slate-500 dark:text-zinc-400">
                <tr>
                  <th scope="col" className="px-5 py-3 font-semibold">Computador</th>
                  <th scope="col" className="px-3 py-3 font-semibold">Situação</th>
                  <th scope="col" className="whitespace-nowrap px-3 py-3 font-semibold">Último contato</th>
                  <th scope="col" className="px-5 py-3"><span className="sr-only">Ações</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                {visible.map(({ device, situation }) => {
                  const seenAt = lastContact(device);
                  return (
                    <tr key={device.id} className="align-top">
                      <td className="px-5 py-3">
                        <p className="font-bold text-slate-900 dark:text-white">{device.name}</p>
                        <p className="text-xs text-slate-500 dark:text-zinc-400">{device.userEmail}</p>
                      </td>
                      <td className="px-3 py-3">
                        <p className="flex items-center gap-2 text-slate-800 dark:text-zinc-200">
                          <span className={`h-2 w-2 shrink-0 rounded-full ${DOT[situation.tone]}`} aria-hidden="true" />
                          {situation.text}
                        </p>
                        {situation.details.length > 0 && (
                          <p className="mt-0.5 pl-4 text-xs text-slate-500 dark:text-zinc-400">{situation.details.join(' · ')}</p>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-slate-700 dark:text-zinc-300">
                        <time dateTime={seenAt || undefined} title={seenAt ? new Date(seenAt).toLocaleString('pt-BR') : undefined}>
                          {formatRelative(seenAt)}
                        </time>
                        {device.lastIp && <p className="font-mono text-xs text-slate-500 dark:text-zinc-400">{device.lastIp}</p>}
                      </td>
                      <td className="whitespace-nowrap px-5 py-3 text-right">
                        {device.active && (
                          <div className="inline-flex gap-1">
                            <button
                              type="button"
                              onClick={() => disconnect(device, false)}
                              aria-label={`Desconectar ${device.name}`}
                              className="min-h-[36px] rounded-lg px-3 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                            >
                              Desconectar
                            </button>
                            <button
                              type="button"
                              onClick={() => disconnect(device, true)}
                              aria-label={`Apagar a cópia em ${device.name}`}
                              className="min-h-[36px] rounded-lg px-3 text-xs font-bold text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
                            >
                              Apagar cópia
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      </section>
    </div>
  );
}
