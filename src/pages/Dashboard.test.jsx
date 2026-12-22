import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import Dashboard from './Dashboard';
import * as authContext from '../contexts/AuthContext';
import * as assetService from '../services/assetService';
import * as employeeService from '../services/employeeService';
import * as projectService from '../services/projectService';
import {
  computeProjectTaskStats,
  extractLogTag,
  isProjectDelayed,
  normalizeProgress,
  safeExternalUrl,
  sortProjects,
} from '../utils/projects';

vi.mock('firebase/firestore', () => ({
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  getDocs: vi.fn().mockResolvedValue({
    docs: [
      { id: 'u1', data: () => ({ name: 'Admin Shineray', email: 'ti@shineray.com', status: 'active', role: 'owner' }) },
      { id: 'u2', data: () => ({ name: 'Conta Suspensa', email: 'old@shineray.com', status: 'suspended', role: 'viewer' }) },
    ],
  }),
}));

vi.mock('../services/firebase', () => ({
  db: {},
}));

vi.mock('../components/dashboard/DashboardCharts', () => ({
  default: () => <div data-testid="dashboard-charts-mock" />,
}));

describe('projects utils', () => {
  it('normaliza progresso numerico/string, prazos, tags de log e URLs seguras', () => {
    expect(normalizeProgress('92')).toBe(92);
    expect(normalizeProgress(120)).toBe(100);
    expect(normalizeProgress(undefined, 'Concluído')).toBe(100);
    expect(isProjectDelayed({ deadline: '2020-01-01', status: 'Em Andamento' })).toBe(true);
    expect(isProjectDelayed({ deadline: '2020-01-01', status: 'Concluído' })).toBe(false);
    expect(extractLogTag('[Deploy] Publicado em producao')).toEqual({
      tag: 'Deploy',
      cleanContent: 'Publicado em producao',
    });
    expect(safeExternalUrl('https://itam-nexus.web.app')).toBe('https://itam-nexus.web.app/');
    expect(safeExternalUrl('javascript:alert(1)')).toBe('');
  });

  it('calcula estatisticas de entregas e ordena projetos por prioridade', () => {
    const stats = computeProjectTaskStats([
      { status: 'Concluída' },
      { status: 'Em Andamento' },
      { status: 'Pendente' },
      { status: 'done' },
    ]);
    expect(stats).toEqual({ total: 4, completed: 2, inProgress: 1, pending: 1, completionPct: 50 });

    const sorted = sortProjects(
      [
        { name: 'B', priority: 'Baixa', progress: 90 },
        { name: 'A', priority: 'Crítica', progress: 40 },
        { name: 'C', priority: 'Alta', progress: 70 },
      ],
      'priority'
    );
    expect(sorted.map((p) => p.name)).toEqual(['A', 'C', 'B']);
  });
});

describe('Dashboard', () => {
  const mockUser = {
    uid: 'u1',
    name: 'Admin Shineray',
    email: 'ti@shineray.com',
    companyName: 'Shineray By Sabel',
    tenantId: 'tenant-ap3htf6',
    role: 'owner',
    capabilities: ['assets:write', 'employees:write', 'projects:write', 'audit:run', 'agent:manage'],
  };

  beforeEach(() => {
    window.localStorage?.clear?.();
    vi.spyOn(authContext, 'useAuth').mockReturnValue({ currentUser: mockUser });
    vi.spyOn(assetService, 'getAllAssets').mockResolvedValue([
      { id: 'a1', type: 'Notebook', status: 'Em Uso', valor: 3500, assignedTo: 'Camile Lima' },
      { id: 'a2', type: 'Celular', status: 'Disponível', valor: 1500 },
    ]);
    vi.spyOn(assetService, 'getRecentActivity').mockResolvedValue([]);
    vi.spyOn(employeeService, 'getEmployees').mockResolvedValue([
      { id: 'e1', name: 'Camile Lima', email: 'camile@shineray.com' },
      { id: 'e2', name: 'Délcio Farias', email: 'delcio@shineray.com' },
      { id: 'e3', name: 'Colaborador Inativo', email: 'inativo@shineray.com', status: 'Inativo' },
    ]);
    vi.spyOn(projectService, 'getProjects').mockResolvedValue([
      { id: 'p1', name: 'Nexus ITAM', version: '3.10.0', status: 'Em Andamento', priority: 'Alta', progress: 96, leader: 'Délcio Farias', deadline: '2027-01-31' },
      { id: 'p2', name: 'Agente ITAM V3', version: '3.10.0', status: 'Em Andamento', priority: 'Alta', progress: 95, leader: 'Délcio Farias', deadline: '2027-01-31' },
      { id: 'p3', name: 'SGM By Sabel', version: '2.0.0', status: 'Concluído', priority: 'Média', progress: 100, leader: 'Délcio Farias', deadline: '2026-02-28' },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exibe contagens reais de Equipe Ativa e Projetos e lista projetos cadastrados no Dashboard', async () => {
    render(
      <BrowserRouter>
        <Dashboard />
      </BrowserRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Projetos Cadastrados')).toBeInTheDocument();
    });

    // 2 colaboradores ativos + 1 usuario ativo do console (emails distintos) = 3
    expect(screen.getByText('2 colabs. · 1 acesso')).toBeInTheDocument();
    // 3 projetos cadastrados (2 ativos · 1 concluido)
    expect(screen.getByText('2 ativos · 1 concluídos')).toBeInTheDocument();
    expect(screen.getByText('Nexus ITAM')).toBeInTheDocument();
    expect(screen.getByText('Agente ITAM V3')).toBeInTheDocument();
    expect(screen.getByText('SGM By Sabel')).toBeInTheDocument();
    expect(screen.getByText('Ver todos (3)')).toBeInTheDocument();
  });
});
