// src/utils/deviceOptimization.test.js
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_OPTIMIZATION_OPTIONS,
  OPTIMIZATION_CATEGORIES,
  OPTIMIZATION_MODULES,
  OPTIMIZATION_PRESETS,
  OPTIMIZATION_JSON_START,
  OPTIMIZATION_JSON_END,
  buildOptimizeDevicePayload,
  buildOptimizationHtmlReport,
  buildOptimizationJsonReport,
  buildOptionsFromPreset,
  deviceSupportsOptimization,
  parseOptimizationOutput,
  sanitizeScanPath,
} from './deviceOptimization';

describe('deviceOptimization', () => {
  it('define exatamente os 25 módulos da suite V6 nas 4 categorias', () => {
    expect(OPTIMIZATION_CATEGORIES).toHaveLength(4);
    expect(OPTIMIZATION_MODULES).toHaveLength(25);
    const ids = new Set(OPTIMIZATION_MODULES.map((m) => m.id));
    expect(ids.size).toBe(25);
    expect(OPTIMIZATION_MODULES.filter((m) => m.category === 'hygiene')).toHaveLength(10);
    expect(OPTIMIZATION_MODULES.filter((m) => m.category === 'security')).toHaveLength(10);
    expect(OPTIMIZATION_MODULES.filter((m) => m.category === 'disk')).toHaveLength(1);
    expect(OPTIMIZATION_MODULES.filter((m) => m.category === 'repair')).toHaveLength(4);
  });

  it('valida payload, bloqueia seleção vazia e sanitiza caminho de varredura contra injeção', () => {
    expect(() => buildOptimizeDevicePayload({})).toThrow(/Selecione ao menos um procedimento/);

    expect(sanitizeScanPath('C:\\Users\\Colaborador')).toBe('C:\\Users\\Colaborador');
    expect(sanitizeScanPath('D:/Backup')).toBe('D:\\Backup');
    expect(sanitizeScanPath('C:\\; Remove-Item -Recurse')).toBe('C:\\; Remove-Item -Recurse');
    expect(sanitizeScanPath('\\\\attacker\\share')).toBe('C:\\');
    expect(sanitizeScanPath('C:\\" & calc.exe')).toBe('C:\\');
    expect(sanitizeScanPath('C:\\test\nwhoami')).toBe('C:\\');

    const built = buildOptimizeDevicePayload({
      ...DEFAULT_OPTIMIZATION_OPTIONS,
      scanBig: true,
      scanPath: 'D:\\Arquivos',
      minMB: 5,
      topN: 500,
      scanType: 'full',
      defender: true,
    });
    expect(built.selectedCount).toBeGreaterThanOrEqual(10);
    expect(built.estimatedHeavy).toBe(true);
    expect(built.payload.minMB).toBe(10);
    expect(built.payload.topN).toBe(100);
    expect(built.payload.scanType).toBe('full');
    expect(built.payload.scanPath).toBe('D:\\Arquivos');
    expect(built.auditSummary).toContain('optimize_device');
  });

  it('presets montam conjuntos consistentes de módulos', () => {
    for (const preset of OPTIMIZATION_PRESETS) {
      const opts = buildOptionsFromPreset(preset.id);
      const built = buildOptimizeDevicePayload(opts);
      expect(built.selectedIds.sort()).toEqual([...preset.modules].sort());
    }
  });

  it('detecta suporte do agente por capability ou versão >= 3.12.0', () => {
    expect(deviceSupportsOptimization(null)).toBe(false);
    expect(deviceSupportsOptimization({ agentVersion: '3.11.0' })).toBe(false);
    expect(deviceSupportsOptimization({ agentVersion: '3.12.0' })).toBe(true);
    expect(deviceSupportsOptimization({ agentVersion: '3.10.0', capabilities: { deviceOptimizer: true } })).toBe(true);
  });

  it('interpreta saída estruturada JSON + log colorido e gera relatórios JSON e HTML escapados contra XSS', () => {
    const raw = [
      OPTIMIZATION_JSON_START,
      JSON.stringify({
        ok: 7,
        warn: 2,
        err: 0,
        freedMb: 412.75,
        durationSec: 28,
        stepTotal: 9,
        stepDone: 9,
        threats: [{ nome: 'Trojan:Win32/<script>alert(1)</script>', recurso: 'C:\\Temp\\x.exe', data: '2026-12-30' }],
        suspicious: [{ processo: 'xmrig', pid: 4412, severidade: 'alta', caminho: 'C:\\Temp\\xmrig.exe', motivo: 'porta 3333' }],
        bigItems: [{ tipo: 'arquivo', tamanho_mb: 1200, caminho: 'C:\\Users\\Ana\\backup.zip' }],
        hardware: { hostname: 'SHL-BEL-NTB-005', os: 'Windows 11 Pro', cpu: 'Intel i5', ramGb: 16 },
        completedAt: '2026-12-30T12:00:00Z',
      }),
      OPTIMIZATION_JSON_END,
      '[12:00:01] === INICIANDO EXECUCAO | SUITE OTIMIZACAO ===',
      '[12:00:02] [ OK ] Temporarios/Prefetch/FontCache: 412.75 MB liberados.',
      '[12:00:05] [ACHADO] [ALTA] xmrig (PID 4412) -> porta 3333',
      '[12:00:06] [AVISO] 1 entrada de persistencia listada.',
      '[12:00:07] [ERRO] Teste de erro simulado.',
    ].join('\n');

    const parsed = parseOptimizationOutput(raw);
    expect(parsed.hasStructuredSummary).toBe(true);
    expect(parsed.summary.ok).toBe(7);
    expect(parsed.summary.freedMb).toBe(412.75);
    expect(parsed.summary.threats).toHaveLength(1);
    expect(parsed.summary.suspicious).toHaveLength(1);
    expect(parsed.summary.bigItems).toHaveLength(1);
    expect(parsed.lines.map((l) => l.level)).toEqual(['HEAD', 'OK', 'FIND', 'WARN', 'ERR']);

    const jsonReport = buildOptimizationJsonReport(parsed, { hostname: 'SHL-BEL-NTB-005', patrimony: 'SHL-BEL-NTB-005' });
    expect(jsonReport.ultima_execucao.espaco_liberado_mb).toBe(412.75);
    expect(jsonReport.ultima_execucao.ameacas_defender).toHaveLength(1);

    const html = buildOptimizationHtmlReport(parsed, { hostname: 'SHL-BEL-NTB-005' });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('412.75 MB');
  });

  it('tolera saída simples ou truncada sem quebrar', () => {
    const parsed = parseOptimizationOutput('[12:00:01] [ OK ] Concluido sem bloco JSON');
    expect(parsed.hasStructuredSummary).toBe(false);
    expect(parsed.summary).toBeNull();
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.lines[0].level).toBe('OK');
  });
});
