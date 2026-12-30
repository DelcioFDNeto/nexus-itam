import { describe, it, expect, vi, beforeEach } from 'vitest';

const batch = { set: vi.fn(), update: vi.fn(), delete: vi.fn(), commit: vi.fn().mockResolvedValue() };

vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, name) => ({ name })),
  doc: vi.fn((_db, name, id) => ({ path: `${name}/${id}`, id })),
  deleteDoc: vi.fn(),
  deleteField: vi.fn(() => '__delete__'),
  getDoc: vi.fn().mockResolvedValue({ exists: () => false }),
  getDocs: vi.fn().mockResolvedValue({ docs: [], size: 0 }),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
  orderBy: vi.fn(),
  query: vi.fn(),
  serverTimestamp: vi.fn(() => '__now__'),
  setDoc: vi.fn().mockResolvedValue(),
  updateDoc: vi.fn().mockResolvedValue(),
  where: vi.fn(),
  writeBatch: vi.fn(() => batch),
}));
vi.mock('./firebase', () => ({ db: {} }));

const { deleteDoc, setDoc, updateDoc } = await import('firebase/firestore');
const {
  ALL_REMOTE_COMMANDS,
  DEFAULT_ACCESS_RESTRICTIONS,
  HIGH_RISK_COMMANDS,
  MAX_COMMAND_LENGTH,
  assignLiveDevicesToAssets,
  buildAgentSelfUpdateScript,
  isCommandAllowed,
  isDeviceVaultAuthorized,
  newRemoteSessionId,
  setDeviceVaultAccess,
  clearRemoteInputEvents,
  computeSubnetPrefix24,
  detectDuplicateAgentAssets,
  detectDuplicateLiveDevices,
  dispatchAgentUpdate,
  dispatchBatchAgentUpdate,
  dispatchDeviceOptimization,
  dispatchWakeDevice,
  extractDeviceBroadcasts,
  extractDeviceMacs,
  findLiveDeviceForAsset,
  normalizeMacAddress,
  reconcileDuplicateAgentAssets,
  resolveAccessRestrictions,
  sanitizeAuditDetail,
  sanitizeBlockedDomains,
  sanitizeBlockedProcesses,
  selectWakeRelayPeers,
  stopRemoteSession,
  dispatchRemoteCommand,
  isDeviceOnline,
  resolveRuntimePolicy,
  startRemoteSession,
  unifyAgentDevices,
} = await import('./rmmService');

const user = { uid: 'u-gestor', name: 'Gestora TI' };
const writes = () => Object.fromEntries(batch.set.mock.calls.map(([ref, data]) => [ref.path, data]));

describe('rmmService', () => {
  beforeEach(() => {
    batch.set.mockClear();
    batch.update.mockClear();
    batch.delete.mockClear();
    batch.commit.mockClear();
    deleteDoc.mockClear();
    setDoc.mockClear();
    updateDoc.mockClear();
  });

  it('comando vai no mesmo batch da auditoria, com o mesmo ID, autor e hora do servidor', async () => {
    const sent = await dispatchRemoteCommand({ tenantId: 'acme', deviceKey: 'k1', hostname: 'PC-01', type: 'powershell', command: 'ipconfig', user });
    const all = writes();
    expect(batch.commit).toHaveBeenCalledTimes(1);
    expect(all[`agentAudit/${sent.id}`]).toMatchObject({ tenantId: 'acme', deviceKey: 'k1', action: 'command', byUid: 'u-gestor', at: '__now__', detail: 'powershell: ipconfig' });
    expect(all['agentControl/acme_k1'].pendingCommand).toMatchObject({ id: sent.id, requestedByUid: 'u-gestor', issuedAt: '__now__' });
    // Acorda a maquina para ela consultar o canal.
    expect(updateDoc).toHaveBeenCalledWith({ path: 'agentDevices/acme_k1', id: 'acme_k1' }, { consoleWakeAt: '__now__' });
  });

  it('recusa comando maior que o limite do agente', async () => {
    await expect(dispatchRemoteCommand({ tenantId: 'acme', deviceKey: 'k1', type: 'powershell', command: 'x'.repeat(MAX_COMMAND_LENGTH + 1), user }))
      .rejects.toThrow(/longo demais/);
    expect(batch.commit).not.toHaveBeenCalled();
  });

  it('sessao remota pede consentimento por padrao e nasce auditada', async () => {
    const sessionId = await startRemoteSession({ tenantId: 'acme', deviceKey: 'k1', user });
    const all = writes();
    expect(all['agentControl/acme_k1'].remoteSession).toMatchObject({ sessionId, status: 'requesting', mode: 'attended', requestedByUid: 'u-gestor' });
    expect(all[`agentAudit/${sessionId}`]).toMatchObject({ action: 'remote_request', mode: 'attended', byUid: 'u-gestor' });
  });

  it('online respeita o intervalo do sinal da politica e o status final da maquina', () => {
    const now = Date.parse('2026-10-22T12:00:00Z');
    const seen = (secondsAgo, extra = {}) => ({ lastSeenAt: new Date(now - secondsAgo * 1000).toISOString(), ...extra });
    expect(isDeviceOnline(seen(60), now)).toBe(true);
    expect(isDeviceOnline(seen(120), now)).toBe(false);
    expect(isDeviceOnline(seen(280, { heartbeatSeconds: 120 }), now)).toBe(true);
    expect(isDeviceOnline(seen(310, { heartbeatSeconds: 120 }), now)).toBe(false);
    expect(isDeviceOnline(seen(5, { status: 'revoked' }), now)).toBe(false);
  });

  it('politica: padrao com consentimento e limites do intervalo', () => {
    expect(resolveRuntimePolicy({})).toEqual({
      remoteAccess: 'consent',
      commandsEnabled: true,
      heartbeatSeconds: 180,
      keepAwakeOnAc: false,
      allowedCommands: ALL_REMOTE_COMMANDS,
      accessRestrictions: DEFAULT_ACCESS_RESTRICTIONS,
    });
    expect(resolveRuntimePolicy({ remoteAccess: 'sempre', heartbeatSeconds: 5, keepAwakeOnAc: true })).toMatchObject({
      remoteAccess: 'consent',
      heartbeatSeconds: 30,
      keepAwakeOnAc: true,
    });
    expect(resolveRuntimePolicy({ remoteAccess: 'disabled', commandsEnabled: false, heartbeatSeconds: 5000 })).toMatchObject({
      remoteAccess: 'disabled',
      commandsEnabled: false,
      heartbeatSeconds: 1800,
      keepAwakeOnAc: false,
    });
  });

  it('politica: lista de comandos permitidos filtra tipos desconhecidos e bloqueia o resto', () => {
    const policy = resolveRuntimePolicy({ commandsEnabled: true, allowedCommands: ['msgbox', 'lock_screen', 'rm -rf'] });
    expect(policy.allowedCommands).toEqual(['msgbox', 'lock_screen']);
    expect(isCommandAllowed(policy, 'msgbox')).toBe(true);
    expect(isCommandAllowed(policy, 'powershell')).toBe(false);
    expect(isCommandAllowed({ ...policy, commandsEnabled: false }, 'msgbox')).toBe(false);
    expect(HIGH_RISK_COMMANDS).toEqual(expect.arrayContaining(['powershell', 'update_agent']));
  });

  it('sessao remota leva o token do relay e usa o ID pre-gerado', async () => {
    const preset = newRemoteSessionId();
    expect(preset).toMatch(/^rem-[A-Za-z0-9-]{4,100}$/);
    const sessionId = await startRemoteSession({ tenantId: 'acme', deviceKey: 'k1', sessionId: preset, relayToken: 'nxr1.1.sig', user });
    expect(sessionId).toBe(preset);
    expect(writes()['agentControl/acme_k1'].remoteSession).toMatchObject({ sessionId: preset, relayToken: 'nxr1.1.sig' });
    // Encerrar apaga o token do relay junto com a sessao
    await stopRemoteSession({ tenantId: 'acme', deviceKey: 'k1' });
    expect(setDoc).toHaveBeenCalledWith(
      { path: 'agentControl/acme_k1', id: 'acme_k1' },
      expect.objectContaining({ remoteSession: expect.objectContaining({ status: 'closed', relayToken: '__delete__' }) }),
      { merge: true },
    );
  });

  it('agente 3.6+ recebe update_agent verificado (URL + SHA-256 do manifesto), sem PowerShell', async () => {
    const sha = 'a'.repeat(64);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ version: '3.6.0', sha256: sha }) });
    try {
      const cmd = await dispatchAgentUpdate({
        tenantId: 'acme',
        deviceKey: 'k1',
        hostname: 'PC-01',
        agentVersion: '3.6.0',
        zipUrl: 'https://itam-nexus.web.app/downloads/NexusAgent.zip',
        user,
      });
      expect(fetchSpy).toHaveBeenCalledWith('https://itam-nexus.web.app/downloads/NexusAgent.manifest.json', { cache: 'no-store' });
      expect(cmd.type).toBe('update_agent');
      expect(JSON.parse(cmd.command)).toEqual({ url: 'https://itam-nexus.web.app/downloads/NexusAgent.zip', sha256: sha, version: '3.6.0' });
      expect(writes()[`agentAudit/${cmd.id}`]).toMatchObject({ action: 'update_agent' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('mascara senhas, tokens e segredos no detalhe da auditoria para evitar vazamentos', () => {
    const raw = 'powershell: Connect-Service -Password "SuperSecret123" --token=abcdef1234567890 apiKey: xyz987654';
    const clean = sanitizeAuditDetail(raw);
    expect(clean).not.toContain('SuperSecret123');
    expect(clean).not.toContain('abcdef1234567890');
    expect(clean).not.toContain('xyz987654');
    expect(clean).toContain('[REDACTED]');
  });

  it('encerrar sessao remota apaga screenFrame residual e limpa fila de input', async () => {
    await stopRemoteSession({ tenantId: 'acme', deviceKey: 'k1' });
    expect(updateDoc).toHaveBeenCalledWith(
      { path: 'agentDevices/acme_k1', id: 'acme_k1' },
      { screenFrame: '__delete__' }
    );
    await clearRemoteInputEvents({ tenantId: 'acme', deviceKey: 'k1', sessionId: 'ses-1', user });
    expect(setDoc).toHaveBeenCalledWith(
      { path: 'agentControl/acme_k1', id: 'acme_k1' },
      expect.objectContaining({
        remoteSession: expect.objectContaining({ sessionId: 'ses-1', inputEvents: [] }),
      }),
      { merge: true }
    );
  });

  it('dispara atualizacao OTA remota individual e em lote com acao auditada update_agent', async () => {
    const script = buildAgentSelfUpdateScript('https://itam-nexus.web.app/downloads/NexusAgent.zip');
    expect(script).toContain('https://itam-nexus.web.app/downloads/NexusAgent.zip');
    expect(script).toContain('NexusITAMAgent');

    const cmd = await dispatchAgentUpdate({
      tenantId: 'acme',
      deviceKey: 'k1',
      hostname: 'PC-01',
      user,
      zipUrl: 'https://itam-nexus.web.app/downloads/NexusAgent.zip',
    });
    const all = writes();
    expect(all[`agentAudit/${cmd.id}`]).toMatchObject({
      tenantId: 'acme',
      deviceKey: 'k1',
      action: 'update_agent',
      byUid: 'u-gestor',
    });

    const batchRes = await dispatchBatchAgentUpdate({
      tenantId: 'acme',
      devices: [
        { deviceKey: 'k1', hostname: 'PC-01', agentVersion: '3.1.0' },
        { deviceKey: 'k2', hostname: 'PC-02', agentVersion: '3.1.0' },
      ],
      user,
      zipUrl: 'https://itam-nexus.web.app/downloads/NexusAgent.zip',
    });
    expect(batchRes).toEqual({ updated: 2, failed: 0, errors: [] });
  });

  it('prioriza matrícula Online/mais recente pós-formatação e unifica removendo registro antigo', async () => {
    const now = Date.parse('2026-11-24T16:35:00Z');
    const asset = {
      id: 'asset-ntb-001',
      internalId: 'SHL-BEL-NTB-001',
      serialNumber: 'ABC123456',
      location: 'Belém',
      agent: { hostname: 'SHL-BEL-NTB-001', deviceKey: 'old-key-154' },
    };
    const oldPreFormat = {
      id: 'acme_old-key-154',
      deviceKey: 'old-key-154',
      accessId: '154 683 680',
      hostname: 'SHL-BEL-NTB-001',
      serialNumber: 'ABC123456',
      lastSeenAt: new Date(now - 3600 * 1000).toISOString(),
    };
    const newPostFormat = {
      id: 'acme_new-key-311',
      deviceKey: 'new-key-311',
      accessId: '311 314 897',
      deviceId: 'new-machine-guid',
      hostname: 'SHL-BEL-NTB-001',
      serialNumber: 'ABC123456',
      ipAddress: '192.168.15.41',
      loggedUser: 'SHL-BEL-NTB-001\\shiad',
      agentVersion: '3.4.0',
      lastSeenAt: new Date(now - 10 * 1000).toISOString(),
    };

    // Mesmo que o documento antigo venha primeiro no Firestore, o Online/mais recente vence
    const chosen = findLiveDeviceForAsset(asset, [oldPreFormat, newPostFormat], now);
    expect(chosen.deviceKey).toBe('new-key-311');

    const groups = detectDuplicateLiveDevices([asset], [oldPreFormat, newPostFormat], now);
    expect(groups).toHaveLength(1);
    expect(groups[0].primaryDevice.deviceKey).toBe('new-key-311');
    expect(groups[0].supersededDevices.map((d) => d.deviceKey)).toEqual(['old-key-154']);

    const res = await unifyAgentDevices({ tenantId: 'acme', groups, user });
    expect(res).toEqual({ unifiedGroups: 1, removedDevices: 1 });
    expect(updateDoc).toHaveBeenCalledWith(
      { path: 'assets/asset-ntb-001', id: 'asset-ntb-001' },
      expect.objectContaining({
        'agent.deviceKey': 'new-key-311',
        'agent.deviceId': 'new-machine-guid',
      })
    );
    expect(deleteDoc).toHaveBeenCalledWith({
      path: 'agentDevices/acme_old-key-154',
      id: 'acme_old-key-154',
    });
  });

  it('extrai e normaliza MACs e broadcasts privados, descartando invalidos e IPs publicos', () => {
    expect(normalizeMacAddress('aa-bb-cc-dd-ee-ff')).toBe('AA:BB:CC:DD:EE:FF');
    expect(normalizeMacAddress('00:00:00:00:00:00')).toBe('');
    expect(normalizeMacAddress('FF:FF:FF:FF:FF:FF')).toBe('');
    expect(normalizeMacAddress('invalido')).toBe('');
    expect(computeSubnetPrefix24('192.168.15.42')).toBe('192.168.15');
    expect(computeSubnetPrefix24('8.8.8.8')).toBe('');

    const macs = extractDeviceMacs(
      { macAddress: 'aa:bb:cc:00:00:01', capabilities: { wolMacs: ['AA:BB:CC:00:00:01', '11-22-33-44-55-66'] } },
      { agent: { mac: '77:88:99:aa:bb:cc' } }
    );
    expect(macs).toEqual(['AA:BB:CC:00:00:01', '11:22:33:44:55:66', '77:88:99:AA:BB:CC']);

    const bcasts = extractDeviceBroadcasts(
      { ipAddress: '192.168.15.42', capabilities: { wolBroadcasts: ['192.168.15.255', '8.8.8.255'] } },
      null
    );
    expect(bcasts).toEqual(['192.168.15.255']);
  });

  it('seleciona agentes online da mesma sub-rede /24 com v3.7+ para retransmitir Wake-on-LAN', () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    const seenNow = new Date(now - 5000).toISOString();
    const target = { deviceKey: 'dev-sleep', hostname: 'NTB-SLEEP', ipAddress: '192.168.15.88', macAddress: 'AA:BB:CC:11:22:33', lastSeenAt: new Date(now - 3600_000).toISOString() };
    const peerOldVer = { deviceKey: 'peer-old', hostname: 'PC-OLD', ipAddress: '192.168.15.10', agentVersion: '3.6.0', lastSeenAt: seenNow };
    const peerOtherNet = { deviceKey: 'peer-other', hostname: 'PC-FILIAL', ipAddress: '10.20.1.5', agentVersion: '3.7.0', lastSeenAt: seenNow };
    const peerSameNet = { deviceKey: 'peer-lan', hostname: 'PC-MATRIZ', ipAddress: '192.168.15.20', agentVersion: '3.7.0', capabilities: { wakeOnLan: true }, lastSeenAt: seenNow };

    const sel = selectWakeRelayPeers({
      targetDevice: target,
      liveDevices: [target, peerOldVer, peerOtherNet, peerSameNet],
      nowMs: now,
    });
    expect(sel.sameSubnetCount).toBe(1);
    expect(sel.totalOnlinePeers).toBe(3);
    expect(sel.totalOnlineWolPeers).toBe(2);
    expect(sel.peers.map((p) => p.peer.deviceKey)).toEqual(['peer-lan']);
  });

  it('dispatchWakeDevice envia wake_lan via peer online para maquina em standby e wake_display para maquina online', async () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    const seenNow = new Date(now - 5000).toISOString();
    const sleeping = {
      deviceKey: 'dev-sleep',
      hostname: 'SHL-BEL-NTB-013',
      ipAddress: '192.168.15.88',
      macAddress: 'AA:BB:CC:11:22:33',
      lastSeenAt: new Date(now - 3600_000).toISOString(),
    };
    const peer = {
      deviceKey: 'dev-peer',
      hostname: 'SHL-BEL-NTB-001',
      ipAddress: '192.168.15.20',
      agentVersion: '3.7.0',
      capabilities: { wakeOnLan: true, wakeDisplay: true },
      lastSeenAt: seenNow,
    };

    const wolRes = await dispatchWakeDevice({
      tenantId: 'acme',
      targetDevice: sleeping,
      liveDevices: [sleeping, peer],
      user,
      nowMs: now,
    });
    expect(wolRes.mode).toBe('wake_lan');
    expect(wolRes.sameSubnet).toBe(true);
    expect(wolRes.relayedBy[0].deviceKey).toBe('dev-peer');
    const allWol = writes();
    expect(allWol['agentControl/acme_dev-peer'].pendingCommand.type).toBe('wake_lan');
    expect(JSON.parse(allWol['agentControl/acme_dev-peer'].pendingCommand.command)).toMatchObject({
      macs: ['AA:BB:CC:11:22:33'],
      broadcasts: ['192.168.15.255'],
      targetHostname: 'SHL-BEL-NTB-013',
    });

    batch.set.mockClear();
    const dispRes = await dispatchWakeDevice({
      tenantId: 'acme',
      targetDevice: peer,
      liveDevices: [sleeping, peer],
      user,
      holdMinutes: 20,
      nowMs: now,
    });
    expect(dispRes.mode).toBe('wake_display');
    expect(dispRes.holdMinutes).toBe(20);
    const allDisp = writes();
    expect(allDisp['agentControl/acme_dev-peer'].pendingCommand.type).toBe('wake_display');
    expect(JSON.parse(allDisp['agentControl/acme_dev-peer'].pendingCommand.command)).toEqual({ holdMinutes: 20 });
  });

  it('sanitiza dominios e processos de accessRestrictions protegendo Nexus/Firebase e sistema operacional', () => {
    expect(
      sanitizeBlockedDomains([
        'https://www.Instagram.com/reels/123',
        '*.facebook.com',
        'instagram.com',
        'itam-nexus.web.app',
        'firestore.googleapis.com',
        'itam-api-164-152-195-199.sslip.io',
        'invalido',
      ])
    ).toEqual(['instagram.com', 'facebook.com']);

    expect(
      sanitizeBlockedProcesses(['uTorrent', 'utorrent.exe', 'explorer.exe', 'NexusAgent.exe', 'steam'])
    ).toEqual(['utorrent.exe', 'steam.exe']);

    expect(
      resolveAccessRestrictions({
        enabled: true,
        downloadRestriction: 99,
        blockedDomains: ['tiktok.com', 'itam-nexus.web.app'],
        blockUserDirExecutables: true,
        blockedProcesses: ['anydesk', 'svchost.exe'],
      })
    ).toEqual({
      enabled: true,
      blockedDomains: ['tiktok.com'],
      downloadRestriction: 0,
      blockUserDirExecutables: true,
      blockExtensions: false,
      disableDnsOverHttps: true,
      blockedProcesses: ['anydesk.exe'],
    });
  });

  it('atribui liveDevices 1-para-1 sem duplicar 458 346 018 e detecta/unifica SHL-BEL-CPU-001 em SHL-ANA-NTB-005', async () => {
    const now = Date.parse('2026-12-11T20:35:00Z');
    const seenNow = new Date(now - 5000).toISOString();
    const assets = [
      {
        id: 'asset-005',
        internalId: 'SHL-ANA-NTB-005',
        type: 'Notebook',
        location: 'Ananindeua',
        agent: { hostname: 'SHL-ANA-NTB-004' }, // vinculo antigo cruzado
      },
      {
        id: 'asset-004',
        internalId: 'SHL-ANA-NTB-004',
        type: 'Notebook',
        location: 'Ananindeua',
      },
      {
        id: 'asset-dup-cpu',
        internalId: 'SHL-BEL-CPU-001',
        type: 'Computador',
        model: 'SHL-ANA-NTB-005',
        serialNumber: 'NXKMDAL001512193C19501',
        location: '',
        notes: 'Cadastrado automaticamente pelo Agente ITAM (SHL-ANA-NTB-005).',
        specs: { processor: 'Intel Core i5', ram: '16 GB' },
        agent: { deviceKey: 'dk-458', hostname: 'SHL-ANA-NTB-005', ip: '192.168.100.15' },
      },
    ];
    const liveDevices = [
      {
        deviceKey: 'dk-458',
        accessId: '458 346 018',
        hostname: 'SHL-ANA-NTB-005',
        serialNumber: 'NXKMDAL001512193C19501',
        ipAddress: '192.168.100.15',
        loggedUser: 'SHL-ANA-NTB-005\\SHINERAY',
        lastSeenAt: seenNow,
      },
      {
        deviceKey: 'dk-795',
        accessId: '795 311 624',
        hostname: 'SHL-ANA-NTB-004',
        serialNumber: 'PE0BBS2X',
        ipAddress: '192.168.100.30',
        loggedUser: 'SHL-ANA-NTB-004\\gleds',
        lastSeenAt: new Date(now - 120_000).toISOString(),
      },
    ];

    const assigned = assignLiveDevicesToAssets(assets, liveDevices, now);
    expect(assigned.get('asset-005')?.deviceKey).toBe('dk-458');
    expect(assigned.get('asset-004')?.deviceKey).toBe('dk-795');
    expect(assigned.get('asset-dup-cpu')).toBeUndefined();

    const dups = detectDuplicateAgentAssets(assets, liveDevices, now);
    expect(dups).toHaveLength(1);
    expect(dups[0].primaryAsset.id).toBe('asset-005');
    expect(dups[0].duplicateAsset.id).toBe('asset-dup-cpu');

    const res = await reconcileDuplicateAgentAssets({ tenantId: 'acme', duplicates: dups, user });
    expect(res).toEqual({ merged: 1, deleted: 1 });
    expect(batch.update).toHaveBeenCalledWith(
      { path: 'assets/asset-005', id: 'asset-005' },
      expect.objectContaining({
        serialNumber: 'NXKMDAL001512193C19501',
        agent: expect.objectContaining({ hostname: 'SHL-ANA-NTB-005', deviceKey: 'dk-458' }),
        specs: expect.objectContaining({ processor: 'Intel Core i5', ram: '16 GB' }),
      })
    );
    expect(batch.delete).toHaveBeenCalledWith({ path: 'assets/asset-dup-cpu', id: 'asset-dup-cpu' });
  });

  it('dispatchDeviceOptimization valida opções, marca risco alto e audita no mesmo batch', async () => {
    expect(HIGH_RISK_COMMANDS).toContain('optimize_device');
    expect(ALL_REMOTE_COMMANDS).toContain('optimize_device');

    await expect(
      dispatchDeviceOptimization({ tenantId: 'acme', deviceKey: 'k1', hostname: 'PC-01', options: {}, user }),
    ).rejects.toThrow(/Selecione ao menos um procedimento/);

    const sent = await dispatchDeviceOptimization({
      tenantId: 'acme',
      deviceKey: 'k1',
      hostname: 'PC-01',
      options: { basico: true, statusAV: true, miners: true, scanBig: true, scanPath: 'C:\\Users', minMB: 250, topN: 10 },
      user,
    });
    const all = writes();
    expect(sent.type).toBe('optimize_device');
    expect(all[`agentAudit/${sent.id}`].detail).toContain('optimize_device (4 módulos)');
    const parsedCmd = JSON.parse(sent.command);
    expect(parsedCmd.modules).toEqual({ basico: true, statusAV: true, miners: true, scanBig: true });
    expect(parsedCmd.minMB).toBe(250);
    expect(parsedCmd.topN).toBe(10);
  });

  it('setDeviceVaultAccess autoriza/revoga por notebook com auditoria atomica e padrao negado', async () => {
    expect(isDeviceVaultAuthorized(null)).toBe(false);
    expect(isDeviceVaultAuthorized({})).toBe(false);
    expect(isDeviceVaultAuthorized({ vaultAccess: { enabled: false } })).toBe(false);
    expect(isDeviceVaultAuthorized({ vaultAccess: { enabled: true } })).toBe(true);

    const res = await setDeviceVaultAccess({
      tenantId: 'acme',
      deviceKey: 'k1',
      hostname: 'SHL-BEL-NTB-005',
      enabled: true,
      user,
    });
    expect(res.enabled).toBe(true);
    expect(batch.commit).toHaveBeenCalledTimes(1);
    expect(batch.update).toHaveBeenCalledWith(
      { path: 'agentDevices/acme_k1', id: 'acme_k1' },
      expect.objectContaining({
        vaultAccess: {
          enabled: true,
          updatedAt: '__now__',
          updatedBy: 'Gestora TI',
          updatedByUid: 'u-gestor',
        },
        consoleWakeAt: '__now__',
      }),
    );
    const all = writes();
    expect(all[`agentAudit/${res.auditId}`]).toMatchObject({
      tenantId: 'acme',
      deviceKey: 'k1',
      action: 'vault_auth',
      byUid: 'u-gestor',
    });
    expect(all[`agentAudit/${res.auditId}`].detail).toContain('AUTORIZADO');
  });
});
