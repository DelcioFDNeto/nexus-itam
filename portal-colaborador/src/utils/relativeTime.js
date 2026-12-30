// portal-colaborador/src/utils/relativeTime.js

const UNITS = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];

/** "há 3 minutos", "ontem", "em 28 dias". Vazio se não houver data. */
export function formatRelative(value, now = Date.now()) {
  const time = value ? new Date(value).getTime() : NaN;
  if (!Number.isFinite(time)) return '';
  const diff = time - now;
  const [unit, size] = UNITS.find(([, ms]) => Math.abs(diff) >= ms) || [];
  if (!unit) return 'agora mesmo';
  return new Intl.RelativeTimeFormat('pt-BR', { numeric: 'auto' }).format(Math.round(diff / size), unit);
}
