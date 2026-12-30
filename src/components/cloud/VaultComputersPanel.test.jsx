import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VaultComputersPanel from './VaultComputersPanel';
import { ConfirmProvider } from '../ConfirmDialog';
import { microservicesApi } from '../../services/microservicesClient';
import { setDeviceVaultAccess, subscribeAgentDevices } from '../../services/rmmService';

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../services/microservicesClient', () => ({
  getGatewayBaseUrl: () => 'https://api.exemplo.test',
  microservicesApi: { listSyncDevices: vi.fn(), createSyncPairing: vi.fn(), disconnectSyncDevice: vi.fn(), downloadAgentPackage: vi.fn() },
}));
vi.mock('../../services/rmmService', () => ({
  isDeviceOnline: vi.fn(() => true),
  isDeviceVaultAuthorized: vi.fn((d) => Boolean(d?.vaultAccess?.enabled === true)),
  setDeviceVaultAccess: vi.fn().mockResolvedValue({ enabled: true, auditId: 'vault-1' }),
  subscribeAgentDevices: vi.fn((_tenantId, cb) => {
    cb([
      { deviceKey: 'dk-ana', hostname: 'NB-ANA', loggedUser: 'ana', agentVersion: '3.12.0', vaultAccess: { enabled: true, updatedBy: 'Admin' } },
      { deviceKey: 'dk-carlo', hostname: 'NB-CARLO', loggedUser: 'carlo', agentVersion: '3.12.0' },
    ]);
    return () => {};
  }),
}));

const now = () => new Date().toISOString();
const device = (id, name, state, extra = {}) => ({
  id,
  name,
  userEmail: `${id}@empresa.com.br`,
  active: true,
  lastSeenAt: now(),
  createdAt: now(),
  lastIp: '10.0.0.7',
  status: { state, reportedAt: now(), pending: 0, issues: {} },
  ...extra,
});

let fleet;
let openedLinks;

beforeEach(() => {
  vi.clearAllMocks();
  fleet = [device('ana', 'NB-ANA', 'up_to_date'), device('bia', 'PC-BIA', 'attention', { status: { state: 'attention', reportedAt: now(), pending: 0, issues: { permission: 2 } } })];
  microservicesApi.listSyncDevices.mockImplementation(async () => ({ devices: fleet }));
  microservicesApi.createSyncPairing.mockResolvedValue({ code: 'nsp_codigo', expiresInSeconds: 120 });
  microservicesApi.disconnectSyncDevice.mockResolvedValue({ ok: true });
  openedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
    openedLinks.push(this.href);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const renderPanel = async (props = { canManageAll: true }) => {
  render(
    <ConfirmProvider>
      <VaultComputersPanel {...props} />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(microservicesApi.listSyncDevices).toHaveBeenCalled());
  await act(async () => {});
};

describe('VaultComputersPanel', () => {
  it('mostra os computadores da empresa, com os problemas primeiro', async () => {
    await renderPanel();
    expect(microservicesApi.listSyncDevices).toHaveBeenCalledWith({ all: true });
    expect(screen.getByText('2 computadores conectados, 1 precisa de atenção')).toBeInTheDocument();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('PC-BIA');
    expect(rows[0]).toHaveTextContent('2 arquivos sem permissão para enviar');

    fireEvent.click(screen.getByRole('button', { name: 'Com problema' }));
    expect(screen.queryByText('NB-ANA')).not.toBeInTheDocument();
  });

  it('quem não é gestor vê só os próprios computadores', async () => {
    await renderPanel({ canManageAll: false });
    expect(microservicesApi.listSyncDevices).toHaveBeenCalledWith({ all: false });
  });

  it('explica como começar quando não há nenhum', async () => {
    fleet = [];
    await renderPanel();
    expect(screen.getByText('Nenhum computador conectado ainda')).toBeInTheDocument();
  });

  it('desconecta só depois da confirmação, sem apagar nada', async () => {
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Desconectar NB-ANA' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await act(async () => {});
    expect(microservicesApi.disconnectSyncDevice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Desconectar NB-ANA' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Desconectar' }));
    await waitFor(() => expect(microservicesApi.disconnectSyncDevice).toHaveBeenCalledWith('ana', { wipe: false }));
  });

  it('apagar a cópia avisa que o que não foi enviado se perde', async () => {
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Apagar a cópia em PC-BIA' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('inclusive o que ainda não foi enviado');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Desconectar e apagar' }));
    await waitFor(() => expect(microservicesApi.disconnectSyncDevice).toHaveBeenCalledWith('bia', { wipe: true }));
  });

  it('conecta este computador: chama o agente e espera ele aparecer na lista', async () => {
    await renderPanel();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fireEvent.click(screen.getByRole('button', { name: 'Conectar este computador' }));
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(openedLinks).toEqual(['nexusvault://connect?api=https%3A%2F%2Fapi.exemplo.test&code=nsp_codigo']);
    expect(screen.getByRole('status')).toHaveTextContent('Esperando sua confirmação');

    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByRole('button', { name: 'Baixar o agente' })).toBeInTheDocument();

    fleet = [...fleet, device('novo', 'NB-NOVO', 'syncing')];
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('NB-NOVO está conectado'));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('mostra o motivo quando a lista ou a conexão falham', async () => {
    microservicesApi.listSyncDevices.mockRejectedValueOnce(new Error('API fora do ar'));
    await renderPanel();
    expect(screen.getByRole('alert')).toHaveTextContent('API fora do ar');

    microservicesApi.createSyncPairing.mockRejectedValue(new Error('Você já tem 10 computadores conectados.'));
    fireEvent.click(screen.getByRole('button', { name: 'Conectar este computador' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Você já tem 10 computadores conectados.'));
    expect(screen.getByRole('button', { name: 'Conectar este computador' })).toBeEnabled();
  });

  it('permite ao administrador autorizar e revogar acesso ao Vault por notebook e desconecta sessao ativa ao revogar', async () => {
    await renderPanel({ canManageAll: true, tenantId: 'acme', currentUser: { uid: 'u-adm', name: 'Admin' } });
    expect(subscribeAgentDevices).toHaveBeenCalledWith('acme', expect.any(Function));
    const section = screen.getByTestId('vault-authorized-notebooks');
    expect(section).toHaveTextContent('1 de 2 notebook(s) autorizado(s)');

    // Autoriza NB-CARLO (bloqueado por padrao)
    fireEvent.click(within(section).getByRole('button', { name: 'Autorizar Vault' }));
    await waitFor(() =>
      expect(setDeviceVaultAccess).toHaveBeenCalledWith({
        tenantId: 'acme',
        deviceKey: 'dk-carlo',
        hostname: 'NB-CARLO',
        enabled: true,
        user: { uid: 'u-adm', name: 'Admin' },
      }),
    );

    // Revoga NB-ANA (ja tem sessao ativa 'ana' no Explorer -> desconecta tambem)
    fireEvent.click(within(section).getByRole('button', { name: 'Revogar' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('NB-ANA');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revogar acesso' }));
    await waitFor(() =>
      expect(setDeviceVaultAccess).toHaveBeenCalledWith({
        tenantId: 'acme',
        deviceKey: 'dk-ana',
        hostname: 'NB-ANA',
        enabled: false,
        user: { uid: 'u-adm', name: 'Admin' },
      }),
    );
    await waitFor(() => expect(microservicesApi.disconnectSyncDevice).toHaveBeenCalledWith('ana', { wipe: false }));
  });
});
