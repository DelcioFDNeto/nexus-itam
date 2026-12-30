// Word e Excel de verdade (precisam estar instalados). Só com --office.
import { assert, ps, runGroup, sleep, waitFor } from './lab.mjs';

await runGroup('office', async ({ step, api, client, P, ready }) => {
  await ready();

  const office = async (name, create, edit) => {
    const r1 = await ps(create);
    assert(r1.code === 0, `criar: ${r1.out.slice(0, 300)}`);
    const before = await waitFor(`${name} no cofre`, () => api.find(null, name), 30_000);
    await sleep(1500);
    const r2 = await ps(edit);
    assert(r2.code === 0, `editar: ${r2.out.slice(0, 300)}`);
    const after = await waitFor(`${name} v2 no cofre`, async () => {
      const n = await api.find(null, name);
      return n && n.sha256Hash !== before.sha256Hash && n;
    }, 30_000);
    assert(after.id === before.id, 'virou outro item');
    const names = await api.names();
    assert(!names.some((n) => /^~|\.tmp$/i.test(n) || /conflito/i.test(n)), `sobras no cofre: ${names.join(', ')}`);
  };
  const app = (progId, body) => `$a=New-Object -ComObject ${progId}; $a.Visible=$false; $a.DisplayAlerts=0; try { ${body} } finally { $a.Quit(); [void][Runtime.InteropServices.Marshal]::ReleaseComObject($a) }`;
  await step('Word de verdade: criar, editar e salvar', () => office('contrato.docx',
    app('Word.Application', `$d=$a.Documents.Add(); $d.Range().Text='versao 1'; $d.SaveAs2('${P('contrato.docx')}'); $d.Close($false)`),
    app('Word.Application', `$d=$a.Documents.Open('${P('contrato.docx')}'); $d.Range().InsertAfter(' versao 2'); $d.Save(); $d.Close($false)`)));
  await step('Excel de verdade: criar, editar e salvar', () => office('planilha.xlsx',
    app('Excel.Application', `$b=$a.Workbooks.Add(); $b.Worksheets.Item(1).Cells.Item(1,1).Value2='v1'; $b.SaveAs('${P('planilha.xlsx')}',51); $b.Close($false)`),
    app('Excel.Application', `$b=$a.Workbooks.Open('${P('planilha.xlsx')}'); $b.Worksheets.Item(1).Cells.Item(2,1).Value2='v2'; $b.Save(); $b.Close($false)`)));

  await step('nenhuma sobra e nenhum aviso indevido', async () => {
    await client.until('up_to_date');
    const names = await api.names();
    assert(!names.some((n) => /~WR|\.tmp$|conflito/i.test(n)), `sobras no cofre: ${names.join(', ')}`);
    const odd = client.events.filter((e) => e.event === 'notify').map((e) => `${e.title}: ${e.message}`);
    assert(odd.length === 0, odd.join(' | '));
  });
});
