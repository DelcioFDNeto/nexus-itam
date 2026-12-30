// Como os programas realmente gravam, e o que o Explorer deixa a pessoa fazer.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { assert, exec, onDisk, ps, runGroup, sha256, sleep, waitFor } from './lab.mjs';

await runGroup('programas', async ({ step, api, client, P, work, ready }) => {
  const text = 'conteúdo original do arquivo\n'.repeat(300);
  for (const f of ['word.docx', 'replace.txt', 'planta.dwg', 'editor.txt', 'troca-a.txt', 'troca-b.txt', 'mover.txt', 'sair-baixado.txt', 'sair-nuvem.txt', 'ida-e-volta.txt', 'preso.txt'])
    await api.upload(null, f, `${f}\n${text}`);
  const estranho = await api.upload(null, 'Proposta: "final"?.txt', 'nome que o Windows não aceita\n');
  await ready();

  /** O arquivo continua o mesmo item do cofre (histórico e links), com o conteúdo novo. */
  const savedAs = async (name, content, before) => {
    const node = await waitFor(`${name} salvo no cofre`, async () => {
      const n = await api.find(null, name);
      return n && n.sha256Hash === sha256(content) && n;
    });
    assert(node.id === before.id, 'virou outro item: histórico e links perdidos');
    assert(node.currentVersion === before.currentVersion + 1, `versão ${node.currentVersion}`);
  };

  await step('salvar como o Word (temporário, renomeia, apaga)', async () => {
    const before = await api.find(null, 'word.docx');
    await fsp.readFile(P('word.docx'));
    await fsp.writeFile(P('~WRD0001.tmp'), 'salvo pelo word');
    await fsp.rename(P('word.docx'), P('~WRL0002.tmp'));
    await fsp.rename(P('~WRD0001.tmp'), P('word.docx'));
    await fsp.unlink(P('~WRL0002.tmp'));
    await savedAs('word.docx', 'salvo pelo word', before);
  });

  await step('salvar com ReplaceFile (Excel, Bloco de Notas)', async () => {
    const before = await api.find(null, 'replace.txt');
    await fsp.readFile(P('replace.txt'));
    await fsp.writeFile(P('1A2B3C4D.tmp'), 'salvo com ReplaceFile');
    const r = await ps(`[IO.File]::Replace('${P('1A2B3C4D.tmp')}','${P('replace.txt')}','${P('5E6F7A8B.tmp')}'); Remove-Item -LiteralPath '${P('5E6F7A8B.tmp')}'`);
    assert(r.code === 0, r.out);
    await savedAs('replace.txt', 'salvo com ReplaceFile', before);
  });

  await step('salvar guardando .bak (AutoCAD)', async () => {
    const before = await api.find(null, 'planta.dwg');
    await fsp.readFile(P('planta.dwg'));
    await fsp.writeFile(P('sav1234.tmp'), 'planta revisada');
    await fsp.rename(P('planta.dwg'), P('planta.bak'));
    await fsp.rename(P('sav1234.tmp'), P('planta.dwg'));
    await savedAs('planta.dwg', 'planta revisada', before);
    const bak = await waitFor('planta.bak no cofre', () => api.find(null, 'planta.bak'));
    assert(bak.id !== before.id, '.bak ficou com a identidade do desenho');
  });

  await step('salvar apagando e gravando de novo', async () => {
    const before = await api.find(null, 'editor.txt');
    await fsp.unlink(P('editor.txt'));
    await sleep(700);
    await fsp.writeFile(P('editor.txt'), 'gravado de novo');
    await savedAs('editor.txt', 'gravado de novo', before);
  });

  await step('trocar os nomes de dois arquivos', async () => {
    const a = await api.find(null, 'troca-a.txt');
    const b = await api.find(null, 'troca-b.txt');
    await fsp.rename(P('troca-a.txt'), P('troca-c.txt'));
    await fsp.rename(P('troca-b.txt'), P('troca-a.txt'));
    await fsp.rename(P('troca-c.txt'), P('troca-b.txt'));
    await waitFor('troca no cofre', async () => (await api.find(null, 'troca-a.txt'))?.id === b.id && (await api.find(null, 'troca-b.txt'))?.id === a.id);
  });

  await step('"Nova pasta": espera o nome e recebe um arquivo da nuvem', async () => {
    const before = await api.find(null, 'mover.txt');
    fs.mkdirSync(P('Nova pasta'));
    await sleep(2500);
    fs.renameSync(P('Nova pasta'), P('Contratos'));
    await fsp.rename(P('mover.txt'), P('Contratos', 'mover.txt'));
    const dir = await waitFor('pasta no cofre', () => api.find(null, 'Contratos'));
    const moved = await waitFor('arquivo dentro dela', () => api.find(dir.id, 'mover.txt'));
    assert(moved.id === before.id, 'virou outro item');
    assert(!onDisk(P('Contratos', 'mover.txt')), 'foi baixado só para mover');
    assert(!(await api.names()).some((n) => n.startsWith('Nova pasta')), 'sobrou "Nova pasta" no cofre');
  });

  await step('nome proibido no Windows: abre, edita e continua o mesmo item', async () => {
    const local = fs.readdirSync(P()).find((n) => n.startsWith('Proposta'));
    assert(local, 'não apareceu aqui');
    await fsp.writeFile(P(local), 'editado aqui');
    const node = await waitFor('edição no cofre', async () => (await api.children()).find((n) => n.sha256Hash === sha256('editado aqui')));
    assert(node.id === estranho.id && node.name === 'Proposta: "final"?.txt', `ficou "${node.name}"`);
  });

  await step('caminho com mais de 260 caracteres', async () => {
    const parts = Array.from({ length: 5 }, (_, i) => `Pasta com um nome bem comprido para testar o limite ${i}`);
    let full = `\\\\?\\${P()}`;
    for (const p of parts) { full = path.join(full, p); fs.mkdirSync(full); }
    fs.writeFileSync(path.join(full, 'fundo.txt'), 'lá no fundo');
    assert(full.length > 300, `só ${full.length}`);
    let id = null;
    for (const p of parts) id = (await waitFor(`${p} no cofre`, () => api.find(id, p))).id;
    await waitFor('fundo.txt no cofre', () => api.find(id, 'fundo.txt'));
    await api.upload(id, 'da-nuvem.txt', text);
    await waitFor('da-nuvem.txt aqui', () => fs.existsSync(path.join(full, 'da-nuvem.txt')));
    assert((await fsp.readFile(path.join(full, 'da-nuvem.txt'), 'utf8')) === text, 'conteúdo do caminho longo');
  });

  await step('data de modificação no futuro não impede o envio', async () => {
    await fsp.writeFile(P('camera.jpg'), 'foto');
    const future = new Date(Date.now() + 400 * 24 * 3600 * 1000);
    await fsp.utimes(P('camera.jpg'), future, future);
    await waitFor('camera.jpg no cofre', () => api.find(null, 'camera.jpg'));
  });

  await step('copiar 150 arquivos de uma vez', async () => {
    fs.mkdirSync(P('Lote'));
    for (let i = 0; i < 150; i++) fs.writeFileSync(P('Lote', `arquivo ${i}.txt`), `conteúdo ${i}`);
    const dir = await waitFor('pasta no cofre', () => api.find(null, 'Lote'));
    const started = Date.now();
    await waitFor('150 no cofre', async () => (await api.children(dir.id)).length === 150, 60_000, 500);
    console.log(`      150 arquivos em ${Date.now() - started} ms`);
  });

  // Mover para fora é o que a Lixeira do Windows faz
  fs.mkdirSync(path.join(work, 'fora'));
  const outside = (name) => path.join(work, 'fora', name);

  await step('mover para fora um arquivo baixado tira do cofre e mantém o conteúdo', async () => {
    const content = await fsp.readFile(P('sair-baixado.txt'), 'utf8');
    await fsp.rename(P('sair-baixado.txt'), outside('sair-baixado.txt'));
    await waitFor('na lixeira do cofre', async () => (await api.trash()).includes('sair-baixado.txt'));
    assert((await fsp.readFile(outside('sair-baixado.txt'), 'utf8')) === content, 'conteúdo perdido');
  });

  await step('mover para fora um arquivo só da nuvem não perde o conteúdo', async () => {
    assert(!onDisk(P('sair-nuvem.txt')), 'deveria estar só na nuvem');
    let refused = null;
    await fsp.rename(P('sair-nuvem.txt'), outside('sair-nuvem.txt')).catch((e) => { refused = e.message; });
    await sleep(4500);
    const inVault = Boolean(await api.find(null, 'sair-nuvem.txt'));
    if (refused) {
      assert(inVault && fs.existsSync(P('sair-nuvem.txt')), `o Windows recusou (${refused}), mas o arquivo saiu do lugar`);
      return;
    }
    const content = await fsp.readFile(outside('sair-nuvem.txt'), 'utf8');
    assert(content === `sair-nuvem.txt\n${text}`, `do lado de fora ficou com ${content.length} caracteres; no cofre: ${inVault}`);
  });

  await step('desfazer a exclusão (Ctrl+Z) devolve o mesmo item', async () => {
    const before = await api.find(null, 'ida-e-volta.txt');
    await fsp.readFile(P('ida-e-volta.txt'));
    await fsp.rename(P('ida-e-volta.txt'), outside('ida-e-volta.txt'));
    await sleep(800);
    await fsp.rename(outside('ida-e-volta.txt'), P('ida-e-volta.txt'));
    await sleep(5000);
    const after = await api.find(null, 'ida-e-volta.txt');
    assert(after, 'sumiu do cofre');
    assert(after.id === before.id, 'voltou como outro item');
  });

  await step('excluir um arquivo aberto em outro programa não o tira do cofre', async () => {
    const holder = await fsp.open(P('preso.txt'), 'r'); // o Node abre permitindo exclusão; o PowerShell abaixo, não
    await holder.close();
    const held = exec('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${P('preso.txt')}','Open','Read','Read'); Start-Sleep 5; $f.Close()`]);
    await sleep(1500);
    const err = await fsp.unlink(P('preso.txt')).then(() => null, (e) => e);
    assert(err, 'o Windows deveria ter recusado');
    await held;
    await sleep(3500);
    assert(await api.find(null, 'preso.txt'), 'foi excluído do cofre');
    assert(fs.existsSync(P('preso.txt')), 'sumiu daqui');
  });

  await step('nenhuma sobra e nenhum aviso indevido', async () => {
    await client.until('up_to_date');
    const names = await api.names();
    assert(!names.some((n) => /~WR|\.tmp$|conflito/i.test(n)), `sobras no cofre: ${names.join(', ')}`);
    const odd = client.events.filter((e) => e.event === 'notify').map((e) => `${e.title}: ${e.message}`);
    assert(odd.length === 0, odd.join(' | '));
  });
});
