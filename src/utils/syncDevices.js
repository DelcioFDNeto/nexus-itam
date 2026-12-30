// src/utils/syncDevices.js
// Situação dos computadores com a pasta do Nexus Vault no Explorer

const MINUTE = 60_000;
const DAY = 86_400_000;

// O computador dá notícia a cada 15 min mesmo parado
const ONLINE_WITHIN_MS = 20 * MINUTE;
export const SILENT_AFTER_DAYS = 7;

const STATES = {
  up_to_date: { text: 'Em dia', tone: 'ok' },
  syncing: { text: 'Sincronizando', tone: 'busy' },
  paused: { text: 'Pausado', tone: 'idle' },
  attention: { text: 'Precisa de atenção', tone: 'warn' },
  folder_missing: { text: 'A pasta não foi encontrada', tone: 'bad' },
  stopped: { text: 'Parado', tone: 'idle' },
};

const ISSUES = {
  permission: 'sem permissão para enviar',
  quota: 'sem espaço no cofre',
  too_large: 'grande demais',
  blocked_type: 'de tipo não permitido',
  locked: 'em uso por outra pessoa',
  in_use: 'aberto em outro programa',
  server: 'com falha no servidor',
  rejected: 'recusado pelo servidor',
};

const UNITS = [
  ['day', DAY],
  ['hour', 60 * MINUTE],
  ['minute', MINUTE],
];

export function formatRelative(value, now = Date.now()) {
  const time = value ? new Date(value).getTime() : NaN;
  if (!Number.isFinite(time)) return '';
  const [unit, size] = UNITS.find(([, ms]) => Math.abs(time - now) >= ms) || [];
  if (!unit) return 'agora mesmo';
  return new Intl.RelativeTimeFormat('pt-BR', { numeric: 'auto' }).format(Math.round((time - now) / size), unit);
}

export function describeIssues(issues) {
  return Object.entries(issues || {})
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} ${count === 1 ? 'arquivo' : 'arquivos'} ${ISSUES[kind] || 'com problema'}`);
}

/** Texto, tom (ok, busy, idle, warn, bad) e detalhes do computador para a TI. */
export function describeSyncDevice(device, now = Date.now()) {
  if (!device.active) {
    return device.wipedAt
      ? { text: `Cópia apagada ${formatRelative(device.wipedAt, now)}`, tone: 'idle', details: [] }
      : { text: 'A cópia será apagada quando ele voltar à internet', tone: 'bad', details: [] };
  }
  const { status } = device;
  const details = describeIssues(status?.issues);
  if (status?.pending > 0) details.push(`${status.pending} ${status.pending === 1 ? 'envio pendente' : 'envios pendentes'}`);

  const seenAt = lastContact(device);
  const quietFor = seenAt ? now - new Date(seenAt).getTime() : 0;
  if (quietFor > SILENT_AFTER_DAYS * DAY) return { text: `Sem dar notícia ${formatRelative(seenAt, now)}`, tone: 'warn', details, silent: true };
  const state = STATES[status?.state] || { text: 'Conectado', tone: 'ok' };
  if (quietFor > ONLINE_WITHIN_MS) {
    // Desligado: o último estado conhecido só interessa se era um problema
    const problem = state.tone === 'warn' || state.tone === 'bad';
    return { text: problem ? state.text : 'Desligado ou sem internet', tone: problem ? state.tone : 'idle', details };
  }
  return { ...state, details };
}

export function lastContact(device) {
  return [device.status?.reportedAt, device.lastSeenAt, device.createdAt].filter(Boolean).sort().at(-1) || null;
}

const TONE_ORDER = { bad: 0, warn: 1, busy: 2, ok: 3, idle: 4 };

/** Só o que interessa à TI: conectados e cópias apagadas a pedido. Problemas primeiro. */
export function listForAdmin(devices, now = Date.now()) {
  return (devices || [])
    .filter((device) => device.active || device.wipeRequestedAt)
    .map((device) => ({ device, situation: describeSyncDevice(device, now) }))
    .sort(
      (a, b) =>
        Number(b.device.active) - Number(a.device.active) ||
        TONE_ORDER[a.situation.tone] - TONE_ORDER[b.situation.tone] ||
        a.device.name.localeCompare(b.device.name, 'pt-BR'),
    );
}
