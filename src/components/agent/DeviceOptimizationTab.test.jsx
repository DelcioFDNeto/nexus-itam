// src/components/agent/DeviceOptimizationTab.test.jsx
import React, { act } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import DeviceOptimizationTab from './DeviceOptimizationTab';
import { OPTIMIZATION_JSON_START, OPTIMIZATION_JSON_END } from '../../utils/deviceOptimization';

vi.mock('../ConfirmDialog', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(true),
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

describe('DeviceOptimizationTab', () => {
  const baseDevice = {
    deviceKey: 'dev-001',
    hostname: 'SHL-BEL-NTB-005',
    internalId: 'SHL-BEL-NTB-005',
    loggedUser: 'delcio.farias',
    ipAddress: '192.168.15.22',
    agentVersion: '3.12.0',
    capabilities: { deviceOptimizer: true },
  };

  it('exibe todas as 4 categorias e os 25 módulos ao alternar entre abas e presets', () => {
    const onRun = vi.fn().mockResolvedValue({ id: 'cmd-opt-1' });
    render(
      <DeviceOptimizationTab
        liveDevice={baseDevice}
        online
        isAdmin
        policyAllowed
        onRunOptimization={onRun}
      />,
    );

    // Preset Auditoria Blue Team marca 7 modulos
    fireEvent.click(screen.getByRole('button', { name: /Auditoria Blue Team/i }));
    expect(screen.getByRole('button', { name: /Executar Procedimentos \(7\)/i })).toBeTruthy();

    // Marcar Todos seleciona todos os 25 modulos
    fireEvent.click(screen.getByRole('button', { name: /Marcar Todos/i }));
    expect(screen.getByRole('button', { name: /Executar Procedimentos \(25\)/i })).toBeTruthy();

    // Navega pelas 4 sub-abas
    fireEvent.click(screen.getByRole('tab', { name: /2\. Segurança/i }));
    expect(screen.getByText(/Caçar mineradores e processos suspeitos/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /3\. Análise de Disco/i }));
    expect(screen.getByLabelText(/^Diretório Alvo$/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /4\. Rede e Reparo/i }));
    expect(screen.getByText(/SFC \/scannow \+ DISM/i)).toBeTruthy();
  });

  it('dispara otimização com opções escolhidas e renderiza HUD + achados estruturados do retorno', async () => {
    const onRun = vi.fn().mockResolvedValue({ id: 'cmd-opt-2' });
    const output = [
      OPTIMIZATION_JSON_START,
      JSON.stringify({
        ok: 5,
        warn: 1,
        err: 0,
        freedMb: 256.5,
        durationSec: 12,
        stepTotal: 6,
        stepDone: 6,
        threats: [{ nome: 'PUA:Win32/Adware', recurso: 'C:\\Temp\\setup.exe', data: '2026-12-30' }],
        suspicious: [{ processo: 'xmrig', pid: 1234, severidade: 'alta', caminho: 'C:\\Temp\\xmrig.exe', motivo: 'minerador' }],
        bigItems: [{ tipo: 'arquivo', tamanho_mb: 850, caminho: 'C:\\Users\\Ana\\video.mp4' }],
      }),
      OPTIMIZATION_JSON_END,
      '[09:00:01] [ OK ] Temporarios/Prefetch/FontCache: 256.5 MB liberados.',
    ].join('\n');

    render(
      <DeviceOptimizationTab
        liveDevice={{
          ...baseDevice,
          lastCommandResult: {
            commandId: 'cmd-opt-2',
            type: 'optimize_device',
            output,
            exitCode: 0,
            completedAt: '2026-12-30T12:00:00Z',
          },
        }}
        online
        isAdmin
        policyAllowed
        onRunOptimization={onRun}
      />,
    );

    expect(screen.getByText('256.50 MB')).toBeTruthy();
    expect(screen.getByText(/Ameaças Defender \(1\)/i)).toBeTruthy();
    expect(screen.getByText(/PUA:Win32\/Adware/i)).toBeTruthy();
    expect(screen.getByText(/Triagem Heurística \(1\)/i)).toBeTruthy();
    expect(screen.getByText(/Arquivos Volumosos \(1\)/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Manutenção Rápida/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Executar Procedimentos \(6\)/i }));
    });
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun.mock.calls[0][0]).toMatchObject({ basico: true, browsers: true, statusAV: true, hardware: true });
  });

  it('bloqueia execução e mostra alerta quando agente é anterior à v3.12.0', () => {
    const onUpdate = vi.fn();
    render(
      <DeviceOptimizationTab
        liveDevice={{ ...baseDevice, agentVersion: '3.11.0', capabilities: {} }}
        online
        isAdmin
        policyAllowed
        onUpdateAgent={onUpdate}
      />,
    );
    expect(screen.getByText(/Atualize para/i)).toBeTruthy();
    const runBtn = screen.getByRole('button', { name: /Executar Procedimentos/i });
    expect(runBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Atualizar para v/i }));
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });
});
