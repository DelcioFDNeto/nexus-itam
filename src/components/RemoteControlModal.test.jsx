// src/components/RemoteControlModal.test.jsx
import React, { act } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import RemoteControlModal from './RemoteControlModal';
import { keyboardEventToRemote } from '../utils/remoteInput';
import { getFocusableElements } from '../utils/focusTrap';
import { dispatchWakeDevice, isDeviceOnline, sendRemoteInputEvents, startRemoteSession } from '../services/rmmService';
import { microservicesApi } from '../services/microservicesClient';
import { 
  QUALITY_LABELS, 
  SESSION_END_MESSAGES, 
  WINGET_PRESETS 
} from '../utils/remoteControlConstants';

let registeredWsCallback = null;

// Mock dos serviços de rmm e firebase
vi.mock('../services/rmmService', () => ({
  DEFAULT_RUNTIME_POLICY: { remoteAccess: 'attended', commandsEnabled: true, heartbeatSeconds: 30 },
  MAX_COMMAND_LENGTH: 1000,
  QUICK_POWERSHELL_ACTIONS: [
    { id: 'ipconfig', label: 'IP & DNS', command: 'ipconfig /all', description: 'Rede' },
  ],
  REMOTE_COMMANDS: {
    POWERSHELL: 'powershell',
    FORCE_INVENTORY: 'force_inventory',
    KILL_PROCESS: 'kill_process',
    LOCK_SCREEN: 'lock_screen',
    RESTART: 'restart',
    SHUTDOWN: 'shutdown',
    MSGBOX: 'msgbox',
    INSTALL_WINGET: 'install_winget',
    UNINSTALL_SOFTWARE: 'uninstall_software',
    OPTIMIZE_DEVICE: 'optimize_device',
  },
  clearRemoteInputEvents: vi.fn().mockResolvedValue(true),
  dispatchAgentUpdate: vi.fn().mockResolvedValue({ id: 'upd-1' }),
  dispatchDeviceOptimization: vi.fn().mockResolvedValue({ id: 'opt-1', title: 'Otimização & Blue Team' }),
  dispatchRemoteCommand: vi.fn().mockResolvedValue({ id: 'cmd-1' }),
  dispatchWakeDevice: vi.fn().mockResolvedValue({
    mode: 'wake_lan',
    targetHostname: 'NTB-TI-01',
    relayedBy: [{ deviceKey: 'peer-1', hostname: 'PC-RECEPCAO', ipAddress: '192.168.15.10', reason: 'same_subnet' }],
    sameSubnet: true,
  }),
  formatAccessId: vi.fn((_dev) => 'ND-12345'),
  isCommandAllowed: vi.fn(() => true),
  isDeviceOnline: vi.fn(() => true),
  isDeviceVaultAuthorized: vi.fn((dev) => Boolean(dev?.vaultAccess?.enabled === true)),
  newRemoteSessionId: vi.fn(() => 'rem-test-preset'),
  pingRemoteViewer: vi.fn().mockResolvedValue(true),
  resolveSupportRequest: vi.fn().mockResolvedValue(true),
  revokeAgentDevice: vi.fn().mockResolvedValue(true),
  sendRemoteInputEvents: vi.fn().mockResolvedValue(true),
  setDeviceVaultAccess: vi.fn().mockResolvedValue({ enabled: true, auditId: 'vault-1' }),
  startRemoteSession: vi.fn().mockResolvedValue('ses-test-123'),
  stopRemoteSession: vi.fn().mockResolvedValue(true),
  subscribeAgentDevice: vi.fn((t, d, cb) => {
    cb({
      deviceKey: 'dev-001',
      hostname: 'NTB-TI-01',
      internalId: 'NTB-TI-01',
      loggedUser: 'carlos.silva',
      agentVersion: '3.2.0',
      screenFrame: { seq: 1, data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }
    });
    return () => {};
  }),
  subscribeRuntimePolicy: vi.fn((t, cb) => {
    cb({ remoteAccess: 'attended', commandsEnabled: true });
    return () => {};
  }),
  updateRemoteQuality: vi.fn().mockResolvedValue(true),
  wakeAgentDevice: vi.fn().mockResolvedValue(true),
}));

vi.mock('../services/agentService', () => ({
  processAgentInbox: vi.fn().mockResolvedValue({ processed: 0 }),
  syncAssetInventoryNow: vi.fn().mockResolvedValue({ synced: false }),
}));

vi.mock('../services/microservicesClient', () => ({
  microservicesApi: {
    openNexusDeskSocket: vi.fn((t, cb) => {
      registeredWsCallback = cb;
      return {
        pushRemoteControl: vi.fn(),
        ping: vi.fn(),
        close: vi.fn(),
      };
    }),
    updateRemoteControlRelay: vi.fn().mockResolvedValue({ accepted: true }),
  },
}));

vi.mock('./ConfirmDialog', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(true),
}));

describe('RemoteControlModal (NexusDesk PWA Mobile & Desktop)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredWsCallback = null;
  });

  afterEach(() => {
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      value: null,
    });
    vi.restoreAllMocks();
  });

  const defaultProps = {
    isOpen: true,
    onClose: vi.fn(),
    tenantId: 'tenant-test-itam',
    initialDevice: {
      deviceKey: 'dev-001',
      hostname: 'NTB-GESTOR-01',
      internalId: 'ENT-NTB-01',
      loggedUser: 'gestor@empresa.com.br',
      agentVersion: '3.2.0',
    },
    currentUser: { name: 'Admin TI', email: 'admin@empresa.com.br', role: 'admin' },
  };

  it('renders correctly when open and displays accessId and patrimony', async () => {
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });
    expect(screen.getByText(/ID ND-12345/i)).toBeInTheDocument();
    expect(screen.getAllByText(/NTB-TI-01/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/carlos\.silva/i)).toBeInTheDocument();
  });

  it('does not render when isOpen is false', async () => {
    let container;
    await act(async () => {
      const res = render(<RemoteControlModal {...defaultProps} isOpen={false} />);
      container = res.container;
    });
    expect(container.firstChild).toBeNull();
  });

  it('maps the physical keyboard: Unicode text for characters, combos with modifiers for shortcuts', () => {
    const ev = (over) => ({ key: '', code: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, getModifierState: () => false, ...over });
    expect(keyboardEventToRemote(ev({ key: 'ç', code: 'Semicolon' }))).toEqual({ type: 'text', text: 'ç' });
    expect(keyboardEventToRemote(ev({ key: 'A', code: 'KeyA', shiftKey: true }))).toEqual({ type: 'text', text: 'A' });
    expect(keyboardEventToRemote(ev({ key: 'c', code: 'KeyC', ctrlKey: true }))).toMatchObject({ type: 'keycombo', code: 'KeyC', ctrl: true });
    expect(keyboardEventToRemote(ev({ key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: true }))).toMatchObject({ type: 'keycombo', code: 'ArrowLeft', shift: true });
    // AltGr do ABNT2 (Ctrl+Alt no navegador) produz caractere: vai como texto
    expect(keyboardEventToRemote(ev({ key: '/', code: 'KeyQ', ctrlKey: true, altKey: true, getModifierState: (m) => m === 'AltGraph' }))).toEqual({ type: 'text', text: '/' });
    // Modificador sozinho não gera evento
    expect(keyboardEventToRemote(ev({ key: 'Control', code: 'ControlLeft', ctrlKey: true }))).toBeNull();
  });

  it('asks the Gateway for the relay token before writing the audited session', async () => {
    microservicesApi.updateRemoteControlRelay.mockResolvedValueOnce({ accepted: true, relayToken: 'nxr1.123.abc' });
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Conectar NexusDesk/i }));
    });
    expect(microservicesApi.updateRemoteControlRelay).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'rem-test-preset', deviceKey: 'dev-001', status: 'active' }),
    );
    expect(startRemoteSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'rem-test-preset', relayToken: 'nxr1.123.abc' }),
    );
  });

  it('exports quality labels supporting Turbo 30+ FPS and standard modes', () => {
    expect(QUALITY_LABELS.low).toContain('Turbo 30+ FPS');
    expect(QUALITY_LABELS.balanced).toBeDefined();
    expect(QUALITY_LABELS.high).toBeDefined();
  });

  it('exports session end messages and winget presets', () => {
    expect(SESSION_END_MESSAGES.rejected).toBeDefined();
    expect(WINGET_PRESETS.length).toBeGreaterThan(0);
    expect(WINGET_PRESETS.some(p => p.pkg.includes('Chrome'))).toBe(true);
  });

  it('allows switching tabs between Screen, Terminal, Processes, and Actions', async () => {
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });
    
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    const screenTab = screen.getByRole('tab', { name: /Tela Remota/i });
    expect(screenTab).toHaveAttribute('aria-selected', 'true');

    // Alterna para Terminal PowerShell
    const termBtn = screen.getByRole('tab', { name: /PowerShell/i });
    await act(async () => {
      fireEvent.click(termBtn);
    });
    expect(termBtn).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/Ações Rápidas PowerShell/i)).toBeInTheDocument();

    // Alterna para Processos
    const procBtn = screen.getByRole('tab', { name: /Processos/i });
    await act(async () => {
      fireEvent.click(procBtn);
    });
    expect(procBtn).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/USO DE CPU/i)).toBeInTheDocument();

    // Alterna para Ações
    const actBtn = screen.getByRole('tab', { name: /Ações/i });
    await act(async () => {
      fireEvent.click(actBtn);
    });
    expect(actBtn).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/Atualização Remota OTA/i)).toBeInTheDocument();

    // Navegação por teclado entre abas
    actBtn.focus();
    await act(async () => {
      fireEvent.keyDown(actBtn, { key: 'ArrowRight' });
    });
    expect(screenTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(screenTab);
  });

  it('allows toggling between Trackpad Virtual and Direct Touch mode', async () => {
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });
    
    const trackpadToggle = screen.getByTitle(/Alternar entre Trackpad Virtual e Toque Direto/i);
    expect(trackpadToggle).toBeInTheDocument();
    
    await act(async () => {
      fireEvent.click(trackpadToggle);
    });
    expect(screen.getAllByText(/Toque Direto/i).length).toBeGreaterThan(0);
  });

  it('renders Windows system shortcut buttons (Ctrl+Alt+Del, Alt+Tab, Win, Esc)', async () => {
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });
    expect(screen.getByRole('button', { name: 'Ctrl+Alt+Del' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Alt+Tab' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Win' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Esc' })).toBeInTheDocument();
  });

  it('receives WebSocket frames delivered via service-nexusdesk envelope', async () => {
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });

    const connectBtn = screen.getByRole('button', { name: /Conectar NexusDesk/i });
    await act(async () => {
      fireEvent.click(connectBtn);
    });

    // Despacha frame via WebSocket com o envelope do Fastify service-nexusdesk
    await act(async () => {
      registeredWsCallback?.({
        protocol: 'nexusdesk-ws/3.0',
        event: 'remote.frame',
        data: {
          deviceKey: 'dev-001',
          sessionId: 'ses-test-123',
          frame: {
            seq: 2,
            data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            quality: 'low',
          },
          remoteState: {
            state: 'active',
            sessionId: 'ses-test-123',
          },
        },
      });
    });

    expect(screen.getByText(/Turbo WS/i)).toBeInTheDocument();
  });

  it('stops touch and click event propagation on the mobile floating dock', async () => {
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });

    const connectBtn = screen.getByRole('button', { name: /Conectar NexusDesk/i });
    await act(async () => {
      fireEvent.click(connectBtn);
    });

    const dockToggle = screen.getByTitle(/Recolher dock mobile/i);
    expect(dockToggle).toBeInTheDocument();

    const touchEvent = new Event('touchstart', { bubbles: true });
    const spy = vi.spyOn(touchEvent, 'stopPropagation');
    dockToggle.dispatchEvent(touchEvent);
    expect(spy).toHaveBeenCalled();
  });

  it('synchronizes isFullscreen state on fullscreenchange document events', async () => {
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });
    
    // Simula navegador entrando em tela cheia
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      value: document.createElement('div'),
    });
    await act(async () => {
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    expect(screen.getByTitle(/Alternar Tela Cheia/i)).toBeInTheDocument();

    // Simula saída de tela cheia pelo usuário
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      value: null,
    });
    await act(async () => {
      document.dispatchEvent(new Event('fullscreenchange'));
    });
  });

  it('exposes dialog ARIA semantics and allows text selection outside remote viewport', async () => {
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} />);
    });

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('aria-labelledby', 'remote-control-modal-title');
    expect(dialog.className).not.toContain('select-none');
    expect(dialog.parentElement?.className).not.toContain('select-none');

    const viewport = screen.getByLabelText('Tela remota interativa');
    expect(viewport.className).toContain('select-none');
  });

  it('closes safely on Escape and restores focus to the triggering element', async () => {
    const onCloseSpy = vi.fn();
    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Abrir Acesso Remoto
          </button>
          <RemoteControlModal
            {...defaultProps}
            isOpen={open}
            onClose={() => {
              onCloseSpy();
              setOpen(false);
            }}
          />
        </div>
      );
    }

    render(<Harness />);
    const opener = screen.getByRole('button', { name: /Abrir Acesso Remoto/i });
    opener.focus();
    expect(document.activeElement).toBe(opener);

    await act(async () => {
      fireEvent.click(opener);
    });

    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);

    await act(async () => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });

    expect(onCloseSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
  });

  it('keeps modal open on Escape inside an active remote canvas and traps Tab focus', async () => {
    const onCloseSpy = vi.fn();
    await act(async () => {
      render(<RemoteControlModal {...defaultProps} onClose={onCloseSpy} />);
    });

    const dialog = screen.getByRole('dialog');
    const focusables = getFocusableElements(dialog).filter((el) => !el.classList.contains('sr-only'));
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    const connectBtn = screen.getByRole('button', { name: /Conectar NexusDesk/i });
    await act(async () => {
      fireEvent.click(connectBtn);
    });

    const viewport = screen.getByLabelText('Tela remota interativa');
    viewport.focus();
    await act(async () => {
      fireEvent.keyDown(viewport, { key: 'Escape' });
    });
    expect(onCloseSpy).not.toHaveBeenCalled();

    const closeBtn = screen.getByRole('button', { name: /Fechar NexusDesk/i });
    closeBtn.focus();
    await act(async () => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
  });

  it('does not close on Escape or steal Tab focus when a ConfirmDialog is stacked above it', async () => {
    const onCloseSpy = vi.fn();
    render(
      <>
        <RemoteControlModal {...defaultProps} onClose={onCloseSpy} />
        <div role="alertdialog" aria-modal="true">
          <button type="button">Cancelar</button>
          <button type="button">Confirmar</button>
        </div>
      </>,
    );

    const stackedConfirm = screen.getByRole('button', { name: 'Confirmar' });
    stackedConfirm.focus();
    expect(document.activeElement).toBe(stackedConfirm);

    await act(async () => {
      fireEvent.keyDown(document, { key: 'Escape' });
      fireEvent.keyDown(document, { key: 'Tab' });
    });

    expect(onCloseSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(stackedConfirm);
  });

  it('allows Tab out of viewport when not fullscreen and lets dock buttons work via keyboard', async () => {
    vi.useFakeTimers();
    try {
      await act(async () => {
        render(<RemoteControlModal {...defaultProps} />);
      });

      const connectBtn = screen.getByRole('button', { name: /Conectar NexusDesk/i });
      await act(async () => {
        fireEvent.click(connectBtn);
      });

      const viewport = screen.getByLabelText('Tela remota interativa');
      viewport.focus();
      await act(async () => {
        fireEvent.keyDown(viewport, { key: 'Tab' });
        vi.advanceTimersByTime(50);
      });
      expect(sendRemoteInputEvents).not.toHaveBeenCalledWith(
        expect.objectContaining({
          events: expect.arrayContaining([expect.objectContaining({ key: 'Tab' })]),
        }),
      );

      const dockToggle = screen.getByTitle(/Recolher dock mobile/i);
      dockToggle.focus();
      const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
      const stopSpy = vi.spyOn(enterEvent, 'stopPropagation');
      await act(async () => {
        dockToggle.dispatchEvent(enterEvent);
        vi.advanceTimersByTime(50);
      });
      expect(stopSpy).toHaveBeenCalled();
      expect(sendRemoteInputEvents).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(dockToggle);
      });
      expect(dockToggle).toHaveAttribute('aria-expanded', 'false');

      dockToggle.focus();
      await act(async () => {
        fireEvent.keyDown(dockToggle, { key: 'Escape', bubbles: true });
      });
      expect(defaultProps.onClose).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows Wake-on-LAN standby button when device is offline and dispatches wake via liveDevices', async () => {
    isDeviceOnline.mockReturnValue(false);
    const peerList = [
      { deviceKey: 'peer-1', hostname: 'PC-RECEPCAO', ipAddress: '192.168.15.10', agentVersion: '3.7.0' },
    ];
    try {
      await act(async () => {
        render(<RemoteControlModal {...defaultProps} liveDevices={peerList} />);
      });

      const wakeBtn = screen.getByRole('button', { name: /Acordar Máquina \(Wake-on-LAN\)/i });
      expect(wakeBtn).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(wakeBtn);
      });

      expect(dispatchWakeDevice).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-test-itam',
          liveDevices: peerList,
          holdMinutes: 15,
        }),
      );
    } finally {
      isDeviceOnline.mockReturnValue(true);
    }
  });
});
