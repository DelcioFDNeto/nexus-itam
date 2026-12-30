import { describe, expect, it } from 'vitest';
import { describeIssues, describeSyncDevice, formatRelative, listForAdmin } from './syncDevices';

const NOW = new Date('2026-12-29T12:00:00Z').getTime();
const ago = (ms) => new Date(NOW - ms).toISOString();
const MINUTE = 60_000;
const DAY = 86_400_000;

const device = (extra = {}) => ({ id: 'd1', name: 'PC', active: true, lastSeenAt: ago(MINUTE), createdAt: ago(90 * DAY), status: null, ...extra });
const status = (state, extra = {}) => ({ state, reportedAt: ago(MINUTE), pending: 0, issues: {}, ...extra });
const describeNow = (d) => describeSyncDevice(d, NOW);

describe('situação dos computadores do Nexus Vault', () => {
  it('traduz o estado informado pelo computador', () => {
    expect(describeNow(device({ status: status('up_to_date') }))).toMatchObject({ text: 'Em dia', tone: 'ok' });
    expect(describeNow(device({ status: status('folder_missing') }))).toMatchObject({ tone: 'bad' });
    expect(describeNow(device())).toMatchObject({ text: 'Conectado', tone: 'ok' });
    // Um estado novo de uma versão futura não pode quebrar a tela
    expect(describeNow(device({ status: status('estado_novo') }))).toMatchObject({ text: 'Conectado' });
  });

  it('explica os problemas e os envios pendentes', () => {
    const { details } = describeNow(device({ status: status('attention', { pending: 1, issues: { permission: 2, in_use: 1, quota: 0 } }) }));
    expect(details).toEqual(['2 arquivos sem permissão para enviar', '1 arquivo aberto em outro programa', '1 envio pendente']);
    expect(describeIssues({ tipo_novo: 3 })).toEqual(['3 arquivos com problema']);
  });

  it('computador desligado não aparece em dia, mas um problema continua visível', () => {
    const off = { lastSeenAt: ago(3 * 60 * MINUTE) };
    const old = { reportedAt: ago(3 * 60 * MINUTE) };
    expect(describeNow(device({ ...off, status: status('up_to_date', old) }))).toMatchObject({ text: 'Desligado ou sem internet', tone: 'idle' });
    expect(describeNow(device({ ...off, status: status('attention', old) }))).toMatchObject({ text: 'Precisa de atenção', tone: 'warn' });
  });

  it('avisa quando o computador some por mais de 7 dias', () => {
    const gone = device({ lastSeenAt: ago(9 * DAY), status: status('up_to_date', { reportedAt: ago(9 * DAY) }) });
    expect(describeNow(gone)).toMatchObject({ text: 'Sem dar notícia há 9 dias', tone: 'warn', silent: true });
  });

  it('acompanha o apagamento remoto', () => {
    expect(describeNow(device({ active: false, wipeRequestedAt: ago(MINUTE) }))).toMatchObject({ tone: 'bad' });
    expect(describeNow(device({ active: false, wipeRequestedAt: ago(DAY), wipedAt: ago(2 * 60 * MINUTE) })).text).toBe('Cópia apagada há 2 horas');
  });

  it('lista problemas primeiro e esconde o que só foi desconectado', () => {
    const rows = listForAdmin(
      [
        device({ id: 'ok', name: 'A', status: status('up_to_date') }),
        device({ id: 'desconectado', name: 'B', active: false, revokedAt: ago(DAY) }),
        device({ id: 'apagando', name: 'C', active: false, wipeRequestedAt: ago(DAY) }),
        device({ id: 'problema', name: 'D', status: status('attention') }),
      ],
      NOW,
    );
    expect(rows.map((r) => r.device.id)).toEqual(['problema', 'ok', 'apagando']);
    expect(listForAdmin(undefined)).toEqual([]);
  });

  it('escreve datas relativas em português', () => {
    expect(formatRelative(ago(10_000), NOW)).toBe('agora mesmo');
    expect(formatRelative(ago(DAY), NOW)).toBe('ontem');
    expect(formatRelative(null, NOW)).toBe('');
    expect(formatRelative('isto não é data', NOW)).toBe('');
  });
});
