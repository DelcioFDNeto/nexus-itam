import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BrowserRouter } from 'react-router-dom';
import { ConfirmProvider } from '../ConfirmDialog';
import FleetTab from './FleetTab';
import {
  buildFleetFacets,
  extractDisplayUser,
  filterFleetItems,
  groupFleetItems,
  sortFleetItems,
} from './fleetUtils';
import { AGENT_VERSION } from '../../utils/agentInventory';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('../../services/firebase', () => ({
  db: {},
}));

const NOW_ISO = new Date().toISOString();
const STALE_ISO = new Date(Date.now() - 12 * 24 * 60 * 60 * 1000).toISOString();

const SAMPLE_ASSETS = [
  {
    id: 'asset-ana-004',
    internalId: 'SHL-ANA-NTB-004',
    type: 'Notebook',
    model: 'Lenovo IdeaPad 3-15ITL6',
    status: 'Em Uso',
    location: 'Ananindeua',
    sector: 'Comercial',
    assignedTo: 'Gleds Souza',
    serialNumber: 'PE0BBS2X',
    agent: {
      deviceKey: 'dev-ana-004',
      hostname: 'SHL-ANA-NTB-004',
      loggedUser: 'SHL-ANA-NTB-004\\gleds',
      ip: '192.168.100.30',
      os: 'Windows 11 Home',
      version: AGENT_VERSION,
      lastSeen: NOW_ISO,
      alerts: [],
    },
  },
  {
    id: 'asset-ana-005',
    internalId: 'SHL-ANA-NTB-005',
    type: 'Notebook',
    model: 'Acer Aspire A315-510P',
    status: 'Em Uso',
    location: 'Ananindeua',
    sector: 'Comercial',
    assignedTo: 'Ewller Amoon Silva',
    serialNumber: 'NXKMDAL001512193C19501',
    agent: {
      deviceKey: 'dev-ana-005',
      hostname: 'SHL-ANA-NTB-005',
      loggedUser: 'SHL-ANA-NTB-005\\SHINERAY18',
      ip: '192.168.100.15',
      os: 'Windows 11 Home',
      version: '3.6.0',
      lastSeen: STALE_ISO,
      alerts: [{ code: 'disk_low', level: 'high', message: 'Disco acima de 90%' }],
    },
  },
  {
    id: 'asset-bel-001',
    internalId: 'SHL-BEL-CPU-001',
    type: 'Computador',
    model: 'Dell OptiPlex 3090',
    status: 'Em Uso',
    location: 'Belém',
    sector: 'Financeiro',
    assignedTo: 'Maria Oliveira',
    serialNumber: 'DELLBEL001',
    agent: {
      deviceKey: 'dev-bel-001',
      hostname: 'SHL-BEL-CPU-001',
      loggedUser: 'SHL-BEL-CPU-001\\maria',
      ip: '192.168.15.29',
      os: 'Windows 11 Pro',
      version: AGENT_VERSION,
      lastSeen: NOW_ISO,
      alerts: [],
    },
  },
  {
    id: 'asset-no-agent',
    internalId: 'SHL-BEL-NTB-009',
    type: 'Notebook',
    model: 'HP 250 G9',
    status: 'Em Uso',
    location: 'Belém',
    sector: 'RH',
    assignedTo: 'João Pedro',
    serialNumber: 'HP009',
  },
];

const SAMPLE_LIVE_DEVICES = [
  {
    id: 'tenant-1_dev-ana-004',
    deviceKey: 'dev-ana-004',
    accessId: '795 311 624',
    hostname: 'SHL-ANA-NTB-004',
    internalId: 'SHL-ANA-NTB-004',
    serialNumber: 'PE0BBS2X',
    loggedUser: 'SHL-ANA-NTB-004\\gleds',
    ipAddress: '192.168.100.30',
    agentVersion: AGENT_VERSION,
    status: 'online',
    lastSeenAt: { toMillis: () => Date.now() },
    metrics: { cpuPercent: 18, ramPercent: 86, diskPercent: 53 },
  },
  {
    id: 'tenant-1_dev-bel-001',
    deviceKey: 'dev-bel-001',
    accessId: '311 314 897',
    hostname: 'SHL-BEL-CPU-001',
    internalId: 'SHL-BEL-CPU-001',
    serialNumber: 'DELLBEL001',
    loggedUser: 'SHL-BEL-CPU-001\\maria',
    ipAddress: '192.168.15.29',
    agentVersion: AGENT_VERSION,
    status: 'online',
    lastSeenAt: { toMillis: () => Date.now() },
    metrics: { cpuPercent: 12, ramPercent: 42, diskPercent: 31 },
  },
];

const renderFleet = (props = {}) =>
  render(
    <BrowserRouter>
      <ConfirmProvider>
        <FleetTab
          assets={SAMPLE_ASSETS}
          liveDevices={SAMPLE_LIVE_DEVICES}
          tenantId="tenant-1"
          currentUser={{ uid: 'u1', email: 'admin@empresa.com', role: 'admin', tenantId: 'tenant-1' }}
          onOpenRemote={vi.fn()}
          {...props}
        />
      </ConfirmProvider>
    </BrowserRouter>
  );

describe('fleetUtils', () => {
  it('prioriza o nome do responsavel e exibe login Windows curto como secundario', () => {
    const u = extractDisplayUser(SAMPLE_ASSETS[1]);
    expect(u.primary).toBe('Ewller Amoon Silva');
    expect(u.secondary).toBe('SHINERAY18');
    expect(u.hasUser).toBe(true);

    const noAssigned = extractDisplayUser({
      assignedTo: '',
      agent: { loggedUser: 'PC01\\operador' },
    });
    expect(noAssigned.primary).toBe('operador');
    expect(noAssigned.hasUser).toBe(true);
  });

  it('gera facetas corretas por filial, usuario, setor e tipo', () => {
    const items = [
      { ...SAMPLE_ASSETS[0], onlineNow: true, agentVersion: AGENT_VERSION },
      { ...SAMPLE_ASSETS[1], onlineNow: false, agentVersion: '3.6.0' },
      { ...SAMPLE_ASSETS[2], onlineNow: true, agentVersion: AGENT_VERSION },
    ];
    const facets = buildFleetFacets(items);
    expect(facets.locations).toHaveLength(2);
    expect(facets.locations[0]).toMatchObject({ label: 'Ananindeua', total: 2, online: 1 });
    expect(facets.locations[1]).toMatchObject({ label: 'Belém', total: 1, online: 1 });
    expect(facets.hasRealSectors).toBe(true);
    expect(facets.types.map((t) => t.label)).toEqual(['Computador', 'Notebook']);
  });

  it('filtra e ordena corretamente por filial, RAM e status', () => {
    const items = [
      {
        ...SAMPLE_ASSETS[0],
        onlineNow: true,
        outdated: false,
        agentVersion: AGENT_VERSION,
        liveDevice: SAMPLE_LIVE_DEVICES[0],
        health: { state: 'online', days: 0, seen: new Date() },
      },
      {
        ...SAMPLE_ASSETS[1],
        onlineNow: false,
        outdated: true,
        agentVersion: '3.6.0',
        liveDevice: null,
        health: { state: 'stale', days: 12, seen: new Date(STALE_ISO) },
      },
      {
        ...SAMPLE_ASSETS[2],
        onlineNow: true,
        outdated: false,
        agentVersion: AGENT_VERSION,
        liveDevice: SAMPLE_LIVE_DEVICES[1],
        health: { state: 'online', days: 0, seen: new Date() },
      },
    ];

    const onlyBelem = filterFleetItems(items, { locationFilter: 'belem' });
    expect(onlyBelem).toHaveLength(1);
    expect(onlyBelem[0].internalId).toBe('SHL-BEL-CPU-001');

    const byRam = sortFleetItems(items, 'ram');
    expect(byRam[0].internalId).toBe('SHL-ANA-NTB-004'); // 86% RAM
    expect(byRam[1].internalId).toBe('SHL-BEL-CPU-001'); // 42% RAM

    const grouped = groupFleetItems(items, 'location');
    expect(grouped.map((g) => g.label)).toEqual(['Ananindeua', 'Belém']);
  });
});

describe('FleetTab', () => {
  beforeEach(() => {
    window.localStorage?.clear?.();
  });

  it('renderiza agrupado por Filial em modo Cards por padrao com nomes reais de colaboradores', () => {
    renderFleet();

    const anaGroup = screen.getByRole('region', { name: 'Grupo Ananindeua' });
    const belGroup = screen.getByRole('region', { name: 'Grupo Belém' });

    expect(within(anaGroup).getByText('SHL-ANA-NTB-004')).toBeInTheDocument();
    expect(within(anaGroup).getByText('SHL-ANA-NTB-005')).toBeInTheDocument();
    expect(within(anaGroup).getByText('Ewller Amoon Silva')).toBeInTheDocument();
    expect(within(anaGroup).getByText('SHINERAY18')).toBeInTheDocument();
    expect(within(anaGroup).getByText('1/2 ao vivo')).toBeInTheDocument();

    expect(within(belGroup).getByText('SHL-BEL-CPU-001')).toBeInTheDocument();
    expect(within(belGroup).getByText('Maria Oliveira')).toBeInTheDocument();
    expect(within(belGroup).getByText('1/1 ao vivo')).toBeInTheDocument();
  });

  it('filtra em 1 clique pela barra de filiais e limpa filtros', () => {
    renderFleet();

    const quickBar = screen.getByRole('region', { name: 'Atalho rápido por filial' });
    fireEvent.click(within(quickBar).getByRole('button', { name: /Belém/i }));

    expect(screen.queryByRole('region', { name: 'Grupo Ananindeua' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Grupo Belém' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Remover filtro Filial: Belém/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Limpar filtros/i }));
    expect(screen.getByRole('region', { name: 'Grupo Ananindeua' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Grupo Belém' })).toBeInTheDocument();
  });

  it('filtra por usuario, tipo e versao do agente e exibe estado vazio com botao de limpar', () => {
    renderFleet();

    fireEvent.change(screen.getByLabelText('Filtrar por usuário'), {
      target: { value: 'ewller amoon silva' },
    });
    expect(screen.getByText('SHL-ANA-NTB-005')).toBeInTheDocument();
    expect(screen.queryByText('SHL-ANA-NTB-004')).not.toBeInTheDocument();
    expect(screen.queryByText('SHL-BEL-CPU-001')).not.toBeInTheDocument();

    // Combinar com tipo Computador (Ewller tem Notebook) -> estado vazio
    fireEvent.change(screen.getByLabelText('Filtrar por tipo'), {
      target: { value: 'computador' },
    });
    expect(screen.getByText('Nenhuma máquina encontrada com os filtros aplicados.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Limpar todos os filtros/i }));
    expect(screen.getByText('SHL-BEL-CPU-001')).toBeInTheDocument();
    expect(screen.getByText('SHL-ANA-NTB-004')).toBeInTheDocument();
  });

  it('permite alternar entre Cards e Lista, mudar agrupamento e recolher grupos', () => {
    renderFleet();

    // Recolher grupo Ananindeua
    const anaGroup = screen.getByRole('region', { name: 'Grupo Ananindeua' });
    const headerBtn = within(anaGroup).getByRole('button', { name: /Ananindeua/i });
    expect(headerBtn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(headerBtn);
    expect(headerBtn).toHaveAttribute('aria-expanded', 'false');
    expect(within(anaGroup).queryByText('SHL-ANA-NTB-004')).not.toBeInTheDocument();

    // Alternar para Lista sem agrupamento
    fireEvent.change(screen.getByLabelText('Agrupar por'), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('button', { name: /^Lista$/i }));
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(window.localStorage.getItem('nexus_fleet_view_mode')).toBe('table');
    expect(window.localStorage.getItem('nexus_fleet_group_by')).toBe('none');
  });

  it('aciona NexusDesk e filtra maquinas sem agente por filial', () => {
    const onOpenRemote = vi.fn();
    renderFleet({ onOpenRemote });

    const belGroup = screen.getByRole('region', { name: 'Grupo Belém' });
    fireEvent.click(within(belGroup).getByRole('button', { name: /^NexusDesk$/i }));
    expect(onOpenRemote).toHaveBeenCalledWith(
      expect.objectContaining({ deviceKey: 'dev-bel-001' }),
      expect.objectContaining({ id: 'asset-bel-001' }),
      'screen'
    );

    // Aba Sem agente
    fireEvent.click(screen.getByRole('button', { name: /Sem agente/i }));
    expect(screen.getByText('SHL-BEL-NTB-009')).toBeInTheDocument();
    expect(screen.getByText('João Pedro')).toBeInTheDocument();
  });

  it('ordena por maior uso de RAM quando selecionado', () => {
    renderFleet();
    fireEvent.change(screen.getByLabelText('Agrupar por'), { target: { value: 'none' } });
    fireEvent.change(screen.getByLabelText('Ordenar por'), { target: { value: 'ram' } });
    const links = screen.getAllByRole('link').map((el) => el.textContent);
    expect(links[0]).toBe('SHL-ANA-NTB-004'); // 86% RAM
    expect(links[1]).toBe('SHL-BEL-CPU-001'); // 42% RAM
  });
});
