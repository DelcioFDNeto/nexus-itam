// services/tests/firebase_session_exchange.test.js
// =============================================================================
// Troca de ID token do Firebase por JWT do Gateway (substitui a senha do owner
// que ficava embutida no bundle do console).
// =============================================================================

import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiGateway } from '../api-gateway/src/server.js';
import { resetMemoryStoreWithSeed } from '../shared/db.js';
import { fetchFirestoreProfile, resetFirestoreProfileCache } from '../shared/firebaseAuth.js';
import { verifyJwt } from '../shared/security.js';

const PROJECT_ID = 'nexus-test-project';
const OWNER_EMAIL = 'ti@shineraybysabel.com.br';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: foreignKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

function signFirebaseToken(claims, { key = privateKey, kid = 'kid-1', alg = 'RS256' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      aud: PROJECT_ID,
      auth_time: now - 10,
      iat: now - 10,
      exp: now + 3600,
      firebase: { sign_in_provider: 'password' },
      ...claims,
    }),
  ).toString('base64url');
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), key).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

describe('POST /api/v1/auth/firebase-session', () => {
  let app;
  const profiles = {
    'uid-owner': { tenantId: 'tenant-ap3htf6', role: 'owner', status: 'active' },
    'uid-viewer': { tenantId: 'tenant-ap3htf6', role: 'viewer', status: 'active' },
    'uid-other-tenant': { tenantId: 'empresa-vizinha', role: 'owner', status: 'active' },
    'uid-blocked': { tenantId: 'tenant-ap3htf6', role: 'owner', status: 'suspended' },
  };

  beforeAll(async () => {
    process.env.NEXUS_DB_MODE = 'memory';
    resetMemoryStoreWithSeed();
    app = await buildApiGateway({
      firebaseProjectId: PROJECT_ID,
      firebaseKeysProvider: async () => ({ 'kid-1': publicKey }),
      firestoreProfileFetcher: async ({ uid }) => profiles[uid] || null,
    });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  const exchange = (idToken) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/firebase-session', payload: { idToken } });

  it('emite JWT com o papel do Firestore quando o e-mail tem conta no Gateway', async () => {
    const res = await exchange(signFirebaseToken({ sub: 'uid-owner', email: OWNER_EMAIL }));
    expect(res.statusCode).toBe(200);
    const claims = verifyJwt(res.json().accessToken);
    expect(claims.role).toBe('owner');
    expect(claims.tenantId).toBe('tenant-ap3htf6');
    expect(claims.via).toBe('firebase');
  });

  it('nunca escala privilégio: papel viewer no Firestore vira viewer no Gateway', async () => {
    const res = await exchange(signFirebaseToken({ sub: 'uid-viewer', email: OWNER_EMAIL }));
    expect(res.statusCode).toBe(200);
    expect(verifyJwt(res.json().accessToken).role).toBe('viewer');
  });

  it('recusa assinatura de outra chave, alg diferente, outro projeto e token expirado', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      signFirebaseToken({ sub: 'uid-owner', email: OWNER_EMAIL }, { key: foreignKey }),
      signFirebaseToken({ sub: 'uid-owner', email: OWNER_EMAIL }, { kid: 'kid-desconhecido' }),
      signFirebaseToken({ sub: 'uid-owner', email: OWNER_EMAIL, aud: 'outro-projeto' }),
      signFirebaseToken({ sub: 'uid-owner', email: OWNER_EMAIL, exp: now - 5 }),
      `${Buffer.from(JSON.stringify({ alg: 'none', kid: 'kid-1' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ sub: 'uid-owner', email: OWNER_EMAIL }),
      ).toString('base64url')}.`,
    ];
    for (const token of cases) {
      const res = await exchange(token);
      expect(res.statusCode).toBe(401);
    }
  });

  it('recusa conta anônima (máquina), perfil de outra empresa, membro suspenso e conta sem perfil', async () => {
    const anon = await exchange(
      signFirebaseToken({ sub: 'uid-owner', email: OWNER_EMAIL, firebase: { sign_in_provider: 'anonymous' } }),
    );
    expect(anon.statusCode).toBe(403);
    const otherTenant = await exchange(signFirebaseToken({ sub: 'uid-other-tenant', email: OWNER_EMAIL }));
    expect(otherTenant.json().error).toBe('TENANT_MISMATCH');
    const blocked = await exchange(signFirebaseToken({ sub: 'uid-blocked', email: OWNER_EMAIL }));
    expect(blocked.json().error).toBe('MEMBER_BLOCKED');
    const noProfile = await exchange(signFirebaseToken({ sub: 'uid-sem-perfil', email: OWNER_EMAIL }));
    expect(noProfile.json().error).toBe('NO_TENANT_MEMBERSHIP');
  });

  it('recusa e-mail sem conta no Gateway', async () => {
    const res = await exchange(signFirebaseToken({ sub: 'uid-owner', email: 'desconhecido@example.com' }));
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('GATEWAY_ACCOUNT_REQUIRED');
  });

  it('fetchFirestoreProfile usa cache em memoria e reaproveita perfil ativo em caso de 429', async () => {
    resetFirestoreProfileCache();
    let calls = 0;
    const mockFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fields: {
              tenantId: { stringValue: 'tenant-ap3htf6' },
              role: { stringValue: 'owner' },
              status: { stringValue: 'active' },
              email: { stringValue: OWNER_EMAIL },
            },
          }),
        };
      }
      return { ok: false, status: 429 };
    };

    const first = await fetchFirestoreProfile({
      projectId: PROJECT_ID,
      uid: 'uid-cache-test',
      idToken: 'tok-1',
      fetchImpl: mockFetch,
    });
    expect(first).toEqual({ tenantId: 'tenant-ap3htf6', role: 'owner', status: 'active', email: OWNER_EMAIL });
    expect(calls).toBe(1);

    // Segunda chamada dentro do TTL de 5 min nao consulta Firestore novamente.
    const second = await fetchFirestoreProfile({
      projectId: PROJECT_ID,
      uid: 'uid-cache-test',
      idToken: 'tok-1',
      fetchImpl: mockFetch,
    });
    expect(second).toEqual(first);
    expect(calls).toBe(1);
    resetFirestoreProfileCache();
  });
});
