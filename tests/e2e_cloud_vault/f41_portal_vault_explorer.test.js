// tests/e2e_cloud_vault/f41_portal_vault_explorer.test.js
// =============================================================================
// Portal do Colaborador: conectar o computador à pasta do Nexus Vault no
// Explorer, abrir direto num item, histórico de versões e lixeira pessoal
// =============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMockStorageRoutes,
  installMockFetch,
  installMockWebSocket,
  mountVueSfc,
  resetBrowserSessions,
  seedPortalSession,
} from './helpers/uiTestHarness.js';

const DRIVE = 'portal-colaborador/src/components/CorporateCloudDrive.vue';
const COMPUTERS = 'portal-colaborador/src/components/VaultComputers.vue';
const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36';
const EMAIL = 'colab@empresa.com.br';

const NODES = [
  { id: 'pasta-1', parentId: null, name: 'Financeiro', type: 'folder', virtualPath: '/Financeiro', effectiveAccess: 'editor', isTrashed: false },
  { id: 'pasta-2', parentId: 'pasta-1', name: 'Notas', type: 'folder', virtualPath: '/Financeiro/Notas', effectiveAccess: 'editor', isTrashed: false },
  { id: 'arquivo-1', parentId: 'pasta-1', name: 'contrato.zip', type: 'file', mimeType: 'application/zip', sizeBytes: 900, virtualPath: '/Financeiro/contrato.zip', effectiveAccess: 'editor', isTrashed: false },
];

const device = (id, name, extra = {}) => ({ id, name, platform: 'windows', userEmail: EMAIL, active: true, status: null, lastSeenAt: new Date().toISOString(), ...extra });

let server;
let mockFetch;
let mockWs;
let openedLinks;

function routes() {
  const storage = createMockStorageRoutes({ nodes: NODES });
  return (req) => {
    const { method, pathname } = req;
    // Sem parentId o servidor devolve tudo o que a pessoa pode ver
    if (pathname === '/api/v1/storage/nodes' && method === 'GET') return { status: 200, json: { items: NODES } };
    if (pathname === '/api/v1/auth/sync-devices' && method === 'GET') return { status: 200, json: { devices: server.devices } };
    if (pathname === '/api/v1/auth/sync-devices/pairing' && method === 'POST') {
      return server.pairingError || { status: 201, json: { code: 'nsp_codigo', expiresInSeconds: 120 } };
    }
    if (pathname.startsWith('/api/v1/auth/sync-devices/') && method === 'DELETE') {
      server.devices = server.devices.filter((d) => d.id !== pathname.split('/').pop());
      return { status: 200, json: { ok: true } };
    }
    if (pathname === '/api/v1/storage/nodes/arquivo-1/versions') {
      return {
        status: 200,
        json: {
          versions: [2, 1].map((n) => ({ version_number: n, size_bytes: 900, uploaded_by_email: EMAIL, created_at: '2026-12-01T12:00:00Z' })),
        },
      };
    }
    if (pathname === '/api/v1/storage/nodes/arquivo-1/versions/1/restore') return { status: 200, json: { ok: true } };
    if (pathname === '/api/v1/storage/my-trash') return { status: 200, json: { items: server.trash } };
    if (/^\/api\/v1\/storage\/my-trash\/[^/]+\/restore$/.test(pathname)) return { status: 200, json: { ok: true } };
    return storage(req);
  };
}

const pageText = (mounted) => mounted.container.textContent;
const requests = (method, pathname) => mockFetch.requests.filter((r) => r.method === method && r.pathname === pathname);
const flush = async (mounted, ms = 60) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  await mounted.nextTick();
};
const button = (mounted, label) =>
  [...mounted.container.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.textContent).trim() === label);

async function click(mounted, label) {
  const target = button(mounted, label);
  expect(target, `botão "${label}"`).toBeTruthy();
  target.click();
  await flush(mounted);
}

async function openDrive(search) {
  window.history.replaceState(null, '', `/?tab=cloud${search}`);
  const mounted = await mountVueSfc(DRIVE, {
    props: { user: { role: 'collaborator', department: 'Financeiro', email: EMAIL, tenantId: 'tenant-acme' } },
  });
  expect(mounted.ok).toBe(true);
  await flush(mounted);
  return mounted;
}

beforeEach(() => {
  resetBrowserSessions();
  server = { devices: [], trash: [], pairingError: null };
  openedLinks = [];
  mockFetch = installMockFetch(routes());
  mockWs = installMockWebSocket();
  seedPortalSession({ user: { role: 'collaborator', department: 'Financeiro', email: EMAIL } });
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(WINDOWS_UA);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
    openedLinks.push(this.href);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mockWs.restore();
  mockFetch.restore();
  window.history.replaceState(null, '', '/');
  resetBrowserSessions();
});

describe('Links diretos do Explorer para o portal', () => {
  it('abre o histórico de versões do arquivo, restaura e baixa a versão escolhida', async () => {
    const mounted = await openDrive('&item=arquivo-1&ver=versoes');

    const dialog = mounted.container.querySelector('[data-testid="vault-versions"]');
    expect(dialog.textContent).toContain('contrato.zip');
    expect(dialog.textContent).toContain('Versão 2');
    // Recarregar a página não pode abrir a janela de novo
    expect(window.location.search).toBe('?tab=cloud');
    // Quem fecha a janela fica na pasta do arquivo
    expect(pageText(mounted)).toContain('Notas');
    // A versão atual não tem o que restaurar
    expect(button(mounted, 'Restaurar a versão 2')).toBeUndefined();

    await click(mounted, 'Restaurar a versão 1');
    expect(requests('POST', '/api/v1/storage/nodes/arquivo-1/versions/1/restore')).toHaveLength(0);
    await click(mounted, 'Restaurar a versão 1');
    expect(requests('POST', '/api/v1/storage/nodes/arquivo-1/versions/1/restore')).toHaveLength(1);
    expect(pageText(mounted)).toContain('voltou à versão 1');

    await click(mounted, 'Baixar a versão 1');
    expect(requests('POST', '/api/v1/storage/downloads')[0].body).toMatchObject({ nodeIds: ['arquivo-1'], version: 1 });
    mounted.unmount();
  }, 15_000);

  it('abre a pasta pedida', async () => {
    const mounted = await openDrive('&item=pasta-1');
    expect(pageText(mounted)).toContain('contrato.zip');
    expect(mounted.container.querySelector('[data-testid="vault-versions"]')).toBeNull();
    mounted.unmount();
  }, 15_000);

  it('avisa quando o item não existe mais ou a pessoa não tem acesso', async () => {
    const mounted = await openDrive('&item=nao-existe&ver=versoes');
    expect(pageText(mounted)).toContain('Este item não existe mais ou você não tem acesso a ele.');
    expect(mounted.container.querySelector('[data-testid="vault-versions"]')).toBeNull();
    mounted.unmount();
  }, 15_000);

  it('o link de conectar só abre a janela: quem pede a conexão é a pessoa', async () => {
    const mounted = await openDrive('&conectar=1');
    expect(mounted.container.querySelector('[data-testid="vault-computers"]')).toBeTruthy();
    expect(requests('POST', '/api/v1/auth/sync-devices/pairing')).toHaveLength(0);
    expect(openedLinks).toEqual([]);
    expect(window.location.search).toBe('?tab=cloud');
    mounted.unmount();
  }, 15_000);
});

describe('Lixeira pessoal', () => {
  it('lista o que a própria pessoa excluiu e restaura', async () => {
    server.trash = [{ id: 'lixo-1', name: 'rascunho.txt', type: 'file', trashedAt: new Date().toISOString(), purgeAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }];
    const mounted = await openDrive('');
    mounted.container.querySelector('[data-testid="portal-open-trash"]').click();
    await flush(mounted);
    const dialog = mounted.container.querySelector('[data-testid="vault-trash"]');
    expect(dialog.textContent).toContain('sai de vez em 30 dias');

    await click(mounted, 'Restaurar rascunho.txt');
    expect(requests('POST', '/api/v1/storage/my-trash/lixo-1/restore')).toHaveLength(1);
    expect(dialog.textContent).toContain('Nada por aqui');
    mounted.unmount();
  }, 15_000);
});

describe('Conectar este computador', () => {
  async function openFromDrive() {
    const mounted = await openDrive('');
    mounted.container.querySelector('[data-testid="portal-open-computers"]').click();
    await flush(mounted);
    return mounted;
  }

  async function startConnecting(mounted) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mounted.container.querySelector('[data-testid="vault-connect"]').click();
    await vi.advanceTimersByTimeAsync(100);
  }

  const text = (mounted) => mounted.container.querySelector('[data-testid="vault-computers"]').textContent;

  it('fechada não mostra nada nem consulta o servidor', async () => {
    const mounted = await mountVueSfc(COMPUTERS, { props: { open: false } });
    expect(mounted.ok).toBe(true);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mockFetch.requests).toHaveLength(0);
    mounted.unmount();
  });

  it('chama o agente com o código e reconhece só o computador que acabou de entrar', async () => {
    server.devices = [device('antigo', 'PC-ANTIGO')];
    const mounted = await openFromDrive();
    await startConnecting(mounted);

    expect(openedLinks).toHaveLength(1);
    const link = new URL(openedLinks[0].replace('nexusvault://', 'http://agente/'));
    expect(link.pathname).toBe('/connect');
    expect(link.searchParams.get('code')).toBe('nsp_codigo');
    expect(link.searchParams.get('api')).toMatch(/^https?:\/\//);

    await vi.advanceTimersByTimeAsync(4_500);
    expect(text(mounted)).toContain('Esperando sua confirmação');
    server.devices = [...server.devices, device('novo', 'NB-NOVO')];
    await vi.advanceTimersByTimeAsync(2_500);
    expect(text(mounted)).toContain('NB-NOVO está conectado');
    mounted.unmount();
  }, 15_000);

  it('sem resposta, explica o que falta e avisa quando o pedido vence', async () => {
    const mounted = await openFromDrive();
    await startConnecting(mounted);
    expect(mounted.container.querySelector('[data-testid="vault-connect-slow"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mounted.container.querySelector('[data-testid="vault-connect-slow"]').textContent).toContain('Baixar o agente');
    await vi.advanceTimersByTimeAsync(95_000);
    expect(text(mounted)).toContain('O pedido de conexão venceu');
    mounted.unmount();
  }, 15_000);

  it('fechar a janela encerra a espera', async () => {
    const mounted = await openFromDrive();
    await startConnecting(mounted);
    button(mounted, 'Fechar').click();
    await vi.advanceTimersByTimeAsync(2_500);
    const before = requests('GET', '/api/v1/auth/sync-devices').length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requests('GET', '/api/v1/auth/sync-devices')).toHaveLength(before);
    mounted.unmount();
  }, 15_000);

  it('mostra o motivo quando o servidor recusa', async () => {
    server.pairingError = { status: 409, json: { error: 'TOO_MANY_DEVICES', message: 'Você já tem 10 computadores conectados.' } };
    const mounted = await openFromDrive();
    await click(mounted, 'Conectar este computador');
    expect(text(mounted)).toContain('Você já tem 10 computadores conectados.');
    expect(openedLinks).toEqual([]);
    expect(button(mounted, 'Conectar este computador').disabled).toBe(false);
    mounted.unmount();
  }, 15_000);

  it('desconectar pede confirmação e só apaga a cópia do computador quando a pessoa marca', async () => {
    server.devices = [device('d1', 'PC-UM'), device('d2', 'PC-DOIS')];
    const mounted = await openFromDrive();

    await click(mounted, 'Desconectar PC-UM');
    expect(requests('DELETE', '/api/v1/auth/sync-devices/d1')).toHaveLength(0);
    await click(mounted, 'Desconectar');
    expect(requests('DELETE', '/api/v1/auth/sync-devices/d1')[0].url).not.toContain('wipe');

    await click(mounted, 'Desconectar PC-DOIS');
    mounted.container.querySelector('[data-testid="vault-computers"] input[type="checkbox"]').click();
    await flush(mounted);
    expect(text(mounted)).toContain('inclusive o que ainda não foi enviado');
    await click(mounted, 'Desconectar e apagar');
    expect(requests('DELETE', '/api/v1/auth/sync-devices/d2')[0].searchParams.get('wipe')).toBe('1');
    mounted.unmount();
  }, 15_000);

  it('fora do Windows explica onde conectar em vez de oferecer o botão', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)');
    const mounted = await openFromDrive();
    expect(mounted.container.querySelector('[data-testid="vault-connect"]')).toBeNull();
    expect(text(mounted)).toContain('abra o portal no computador Windows');
    mounted.unmount();
  }, 15_000);

  it('computador sem dar notícia aparece como visto há tempos, não como em dia', async () => {
    server.devices = [device('d1', 'PC-SUMIDO', { status: { state: 'up_to_date', reportedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() } })];
    const mounted = await openFromDrive();
    expect(text(mounted)).toContain('Visto há 3 dias');
    expect(text(mounted)).not.toContain('Em dia');
    mounted.unmount();
  }, 15_000);
});
