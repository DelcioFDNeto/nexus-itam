// portal-colaborador/src/utils/nativeDownload.js (mesma lógica de src/utils/nativeDownload.js)
// =============================================================================
// Download nativo do Nexus Cloud Vault (arquivo ou pasta em ZIP)
// =============================================================================
// O servidor emite um ticket de uso único; o navegador baixa direto pelo
// gerenciador de downloads (progresso, pausa e tempo restante nativos) e a
// tela acompanha o andamento pelo status do ticket.
// =============================================================================

export function formatTransferBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toLocaleString('pt-BR', { maximumFractionDigits: value >= 100 ? 0 : 1 })} ${units[idx]}`;
}

export function describeDownloadContents(summary) {
  if (!summary) return '';
  if (summary.mode === 'file') return formatTransferBytes(summary.totalBytes);
  const files = Number(summary.fileCount || 0);
  const parts = [`${files.toLocaleString('pt-BR')} ${files === 1 ? 'arquivo' : 'arquivos'}`];
  parts.push(formatTransferBytes(summary.totalBytes));
  return parts.join(' · ');
}

// Navegação de topo para uma resposta "attachment": o navegador baixa sem
// sair da página. Se o ticket falhar, o servidor responde 204 (nada acontece)
// e o motivo chega pelo status.
export function startNativeDownload(url) {
  if (typeof document === 'undefined' || !url) return;
  const link = document.createElement('a');
  link.href = url;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => link.remove(), 1000);
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener?.('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

export function isMissingRouteError(err) {
  return Number(err?.status) === 404 && String(err?.code || '') === 'Not Found';
}

/**
 * Prepara, dispara e acompanha um download nativo.
 * onUpdate recebe { phase, ticket, status } a cada mudança.
 * Retorna { ticket, status } com status final: completed | failed | expired | not_started | aborted.
 */
export async function runNativeDownload({
  prepare,
  getStatus,
  buildUrl,
  onUpdate,
  signal,
  pollMs = 1500,
  startTimeoutMs = 20_000,
}) {
  const ticket = await prepare();
  onUpdate?.({ phase: 'prepared', ticket, status: null });
  startNativeDownload(buildUrl(ticket.downloadPath));

  const startedAt = Date.now();
  let failures = 0;
  while (!signal?.aborted) {
    await sleep(pollMs, signal);
    if (signal?.aborted) break;
    let st;
    try {
      st = await getStatus(ticket.ticketId);
      failures = 0;
    } catch {
      failures += 1;
      if (failures >= 5) return { ticket, status: { status: 'unknown' } };
      continue;
    }
    onUpdate?.({ phase: st.status, ticket, status: st });
    if (['completed', 'failed', 'expired'].includes(st.status)) return { ticket, status: st };
    if (st.status === 'pending' && Date.now() - startedAt > startTimeoutMs) {
      return { ticket, status: { ...st, status: 'not_started' } };
    }
  }
  return { ticket, status: { status: 'aborted' } };
}
