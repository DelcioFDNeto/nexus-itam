// services/service-storage/src/services/shareSecurity.js
// =============================================================================
// Links públicos: página de senha (sem senha na URL) e limite de tentativas
// =============================================================================

export const MAX_SHARE_LINK_MINUTES = 30 * 24 * 60; // 30 dias

/**
 * Limite de tentativas de senha por link: por IP (bloqueia força bruta de um
 * cliente) e por link (bloqueia ataque distribuído; o dono pode gerar outro).
 * Cada tentativa errada custa um scrypt, então isso também protege a CPU.
 */
export function createShareAttemptLimiter({
  maxPerClient = 5,
  maxPerLink = 30,
  windowMs = 15 * 60_000,
} = {}) {
  const failures = new Map(); // key -> [timestamps]

  const prune = (key, now) => {
    const list = (failures.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length === 0) failures.delete(key);
    else failures.set(key, list);
    return list;
  };

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const key of failures.keys()) prune(key, now);
  }, 60_000);
  sweeper.unref?.();

  return {
    isBlocked(linkId, clientKey) {
      const now = Date.now();
      return (
        prune(`c:${linkId}:${clientKey}`, now).length >= maxPerClient ||
        prune(`l:${linkId}`, now).length >= maxPerLink
      );
    },
    recordFailure(linkId, clientKey) {
      const now = Date.now();
      for (const key of [`c:${linkId}:${clientKey}`, `l:${linkId}`]) {
        const list = prune(key, now);
        list.push(now);
        failures.set(key, list);
      }
    },
    recordSuccess(linkId, clientKey) {
      failures.delete(`c:${linkId}:${clientKey}`);
    },
    stop() {
      clearInterval(sweeper);
    },
  };
}

export function clientKeyFromRequest(request) {
  const forwarded = String(request.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || request.ip || 'unknown';
}

export function wantsHtmlResponse(request) {
  return String(request.headers.accept || '').toLowerCase().includes('text/html');
}

export const SHARE_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Página mínima (sem JavaScript) para digitar a senha de um link público.
 * O formulário faz POST para a própria URL, então a senha nunca vai na URL.
 */
export function renderSharePasswordPage({ errorMessage = '', allowDownload = false } = {}) {
  const errorBlock = errorMessage
    ? `<p class="err" role="alert">${escapeHtml(errorMessage)}</p>`
    : '';
  const downloadButton = allowDownload
    ? '<button type="submit" name="download" value="1" class="secondary">Baixar</button>'
    : '';
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Arquivo protegido · Nexus Cloud Vault</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f4f5f7; color: #1f2430; }
  main { width: min(360px, calc(100vw - 32px)); background: #fff; border: 1px solid #e3e5ea; border-radius: 14px; padding: 28px 24px; box-shadow: 0 10px 30px rgba(20, 24, 40, .08); }
  h1 { font-size: 17px; margin: 0 0 6px; }
  p { font-size: 13.5px; line-height: 1.5; margin: 0 0 18px; color: #505869; }
  label { display: block; font-size: 12.5px; font-weight: 600; margin-bottom: 6px; }
  input { box-sizing: border-box; width: 100%; font-size: 15px; padding: 10px 12px; border: 1px solid #cfd3dc; border-radius: 9px; margin-bottom: 16px; }
  input:focus { outline: 2px solid #3b5bdb; outline-offset: 1px; }
  .row { display: flex; gap: 8px; }
  button { flex: 1; font-size: 14px; font-weight: 600; padding: 10px 12px; border-radius: 9px; border: 1px solid #3b5bdb; background: #3b5bdb; color: #fff; cursor: pointer; }
  button.secondary { background: transparent; color: #3b5bdb; }
  .err { color: #b42318; background: #fef3f2; border: 1px solid #fecdca; border-radius: 9px; padding: 8px 10px; margin-bottom: 14px; }
  @media (prefers-color-scheme: dark) {
    body { background: #15171c; color: #e8eaf0; }
    main { background: #1d2027; border-color: #2c3039; box-shadow: none; }
    p { color: #a5abb8; }
    input { background: #15171c; color: #e8eaf0; border-color: #3a3f4b; }
    .err { background: #3a1d1b; border-color: #6b2b26; color: #ffb4ab; }
  }
</style>
</head>
<body>
<main>
  <h1>Arquivo protegido por senha</h1>
  <p>Quem compartilhou este arquivo definiu uma senha. Digite-a para continuar.</p>
  ${errorBlock}
  <form method="post" autocomplete="off">
    <label for="password">Senha</label>
    <input id="password" name="password" type="password" required autofocus>
    <div class="row">
      <button type="submit" name="download" value="0">Abrir</button>
      ${downloadButton}
    </div>
  </form>
</main>
</body>
</html>`;
}

export function parseUrlEncodedBody(raw) {
  try {
    return Object.fromEntries(new URLSearchParams(String(raw || '')));
  } catch {
    return {};
  }
}
