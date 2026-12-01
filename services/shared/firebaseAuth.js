// services/shared/firebaseAuth.js
// =============================================================================
// Verificação de ID Token do Firebase Authentication sem SDK (node:crypto).
// -----------------------------------------------------------------------------
// Substitui a antiga "ponte" do console, que entrava no Gateway com a senha do
// owner embutida no bundle JS. Agora o console troca o ID token da pessoa que
// está logada (Firebase) por um JWT do Gateway com o papel DELA.
//
// Regras do Google para o ID token (RS256):
//  - header.alg == RS256 e header.kid numa das chaves públicas de
//    securetoken@system.gserviceaccount.com
//  - aud == projectId, iss == https://securetoken.google.com/<projectId>
//  - exp no futuro, iat/auth_time no passado, sub não vazio (<= 128)
// =============================================================================

import crypto from 'node:crypto';

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_SECONDS = 300;

let certCache = { keys: null, expiresAt: 0 };

function decodeSegment(segment) {
  return JSON.parse(Buffer.from(String(segment || ''), 'base64url').toString('utf8'));
}

/** Chaves públicas atuais do Google ({ kid: KeyObject }), em cache pelo max-age. */
export async function fetchGoogleSecureTokenKeys({ fetchImpl = globalThis.fetch } = {}) {
  const now = Date.now();
  if (certCache.keys && certCache.expiresAt > now) return certCache.keys;
  const res = await fetchImpl(GOOGLE_CERTS_URL);
  if (!res.ok) throw new Error(`Chaves do Firebase indisponíveis (HTTP ${res.status}).`);
  const pems = await res.json();
  const keys = {};
  for (const [kid, pem] of Object.entries(pems || {})) {
    try {
      keys[kid] = new crypto.X509Certificate(pem).publicKey;
    } catch {
      /* certificado ilegível: ignorado */
    }
  }
  const cacheControl = String(res.headers?.get?.('cache-control') || '');
  const maxAge = Number(cacheControl.match(/max-age=(\d+)/)?.[1] || 3600);
  certCache = { keys, expiresAt: now + Math.max(60, Math.min(maxAge, 24 * 3600)) * 1000 };
  return keys;
}

export function resetFirebaseKeyCache() {
  certCache = { keys: null, expiresAt: 0 };
}

/**
 * Verifica assinatura e claims de um ID token do Firebase.
 * `keysProvider` devolve { kid: KeyObject } (injetável em testes).
 */
export async function verifyFirebaseIdToken(idToken, { projectId, keysProvider = fetchGoogleSecureTokenKeys } = {}) {
  const fail = (message) => {
    const err = new Error(message);
    err.statusCode = 401;
    err.code = 'FIREBASE_TOKEN_INVALID';
    return err;
  };
  if (!projectId) throw fail('Projeto Firebase não configurado no Gateway.');
  const parts = String(idToken || '').trim().split('.');
  if (parts.length !== 3) throw fail('ID token do Firebase malformado.');

  let header;
  let payload;
  try {
    header = decodeSegment(parts[0]);
    payload = decodeSegment(parts[1]);
  } catch {
    throw fail('ID token do Firebase ilegível.');
  }
  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string') {
    throw fail('Algoritmo do ID token do Firebase não permitido.');
  }

  let keys = await keysProvider();
  let key = keys?.[header.kid];
  if (!key && keysProvider === fetchGoogleSecureTokenKeys) {
    // Rotação de chave do Google: força uma nova leitura uma única vez.
    resetFirebaseKeyCache();
    keys = await keysProvider();
    key = keys?.[header.kid];
  }
  if (!key) throw fail('Chave de assinatura do ID token desconhecida.');

  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], 'base64url'),
  );
  if (!valid) throw fail('Assinatura do ID token do Firebase inválida.');

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw fail('ID token emitido para outro projeto Firebase.');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw fail('Emissor do ID token inválido.');
  if (typeof payload.exp !== 'number' || payload.exp <= now) throw fail('ID token do Firebase expirado.');
  if (typeof payload.iat !== 'number' || payload.iat > now + CLOCK_SKEW_SECONDS) throw fail('ID token emitido no futuro.');
  if (typeof payload.auth_time === 'number' && payload.auth_time > now + CLOCK_SKEW_SECONDS) {
    throw fail('Horário de login do ID token inválido.');
  }
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) {
    throw fail('Usuário do ID token inválido.');
  }
  return payload;
}

/**
 * Lê /users/{uid} no Firestore com o PRÓPRIO ID token da pessoa (as regras só
 * deixam cada um ler o seu perfil). Devolve { tenantId, role, status, email } ou null.
 */
export async function fetchFirestoreProfile({ projectId, uid, idToken, fetchImpl = globalThis.fetch }) {
  const url =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    `/databases/(default)/documents/users/${encodeURIComponent(uid)}`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${idToken}` } });
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Perfil do Firestore indisponível (HTTP ${res.status}).`);
  const doc = await res.json();
  const f = doc?.fields || {};
  const str = (k) => (f[k]?.stringValue !== undefined ? String(f[k].stringValue) : '');
  return { tenantId: str('tenantId'), role: str('role'), status: str('status') || 'active', email: str('email') };
}
