// Uso diário: abrir, criar, editar, renomear, mover e excluir, dos dois lados.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { assert, attribLetters, exec, onDisk, runGroup, sha256, waitFor } from './lab.mjs';

await runGroup('basico', async ({ step, api, client, cli, P }) => {
  const big = crypto.randomBytes(9 * 1024 * 1024 + 123); // mais de 2 blocos de 4 MiB, tamanho "torto"
  const text = 'linha de conteúdo do cofre\n'.repeat(400);
  const projetos = await api.folder(null, 'Projetos');
  const plano = await api.upload(projetos.id, 'plano.txt', text);
  await api.upload(projetos.id, 'dados.bin', big);
  await api.upload(null, 'leia-me.txt', 'Bem-vindo ao cofre\n');
  const remover = await api.upload(null, 'remover.txt', 'apagar pelo servidor\n');
  await api.upload(null, 'explorer-apagar.txt', 'apagar pelo explorer\n');
  await api.upload(null, 'fixar.txt', text);
  await api.upload(null, 'velho.txt', text);
  await api.upload(null, 'vazio.txt', '');
  for (let i = 0; i < 5; i++) await api.upload(projetos.id, `foto-${i}.bin`, big.subarray(i * 1000, i * 1000 + 3_000_000));

  await step('conectar registra a pasta no Windows', async () => {
    const r = await client.connect();
    assert(r.code === 0, `exit ${r.code}: ${r.out}`);
    const status = JSON.parse((await cli('status')).out);
    assert(status.registered === true && status.running === false, JSON.stringify(status));
  });

  client.start();

  await step('a pasta aparece inteira sem baixar conteúdo', async () => {
    await client.until('up_to_date', 30_000);
    for (const f of ['Projetos/plano.txt', 'Projetos/dados.bin', 'leia-me.txt', 'fixar.txt', 'vazio.txt']) assert(fs.existsSync(P(f)), `faltou ${f}`);
    assert(fs.statSync(P('Projetos/dados.bin')).size === big.length, 'tamanho diferente');
    assert(!onDisk(P('Projetos/dados.bin')), 'dados.bin já foi baixado');
    const inVault = (await api.call('GET', '/api/v1/storage/nodes')).items.length;
    assert(client.state.items === inVault, `itens aqui: ${client.state.items}, no cofre: ${inVault}`);
    await waitFor('avisos em tempo real', () => client.state.realtime === true);
  });

  await step('abrir baixa na hora e confere o conteúdo (9 MiB)', async () => {
    assert(sha256(await fsp.readFile(P('Projetos/dados.bin'))) === sha256(big), 'conteúdo diferente do cofre');
    assert(onDisk(P('Projetos/dados.bin')), 'continua só na nuvem depois de aberto');
    assert((await fsp.readFile(P('vazio.txt'))).length === 0, 'vazio.txt');
    await waitFor('atividade de download', () => client.activity('downloaded', 'dados.bin'));
  });

  await step('abrir vários arquivos ao mesmo tempo', async () => {
    const all = await Promise.all([0, 1, 2, 3, 4].map((i) => fsp.readFile(P('Projetos', `foto-${i}.bin`))));
    all.forEach((data, i) => assert(data.equals(big.subarray(i * 1000, i * 1000 + 3_000_000)), `foto-${i} diferente`));
  });

  await step('arquivo novo sobe', async () => {
    await fsp.writeFile(P('Projetos/novo-local.txt'), 'criado no Explorer\n');
    const node = await waitFor('novo-local.txt no cofre', () => api.find(projetos.id, 'novo-local.txt'));
    assert(node.sha256Hash === sha256('criado no Explorer\n'), 'hash diferente');
  });

  await step('pasta nova com arquivo sobe (acento no nome)', async () => {
    fs.mkdirSync(P('Relatórios 2026'));
    await fsp.writeFile(P('Relatórios 2026', 'q4.txt'), 'quarto trimestre\n');
    const dir = await waitFor('pasta no cofre', () => api.find(null, 'Relatórios 2026'));
    await waitFor('q4.txt no cofre', () => api.find(dir.id, 'q4.txt'));
  });

  await step('arquivo grande sobe em blocos (10 MiB)', async () => {
    const data = crypto.randomBytes(10 * 1024 * 1024 + 7);
    await fsp.writeFile(P('grande.bin'), data);
    const node = await waitFor('grande.bin no cofre', () => api.find(null, 'grande.bin'), 40_000);
    assert(node.sha256Hash === sha256(data) && node.sizeBytes === data.length, 'conteúdo diferente');
  });

  await step('editar cria versão nova do mesmo arquivo', async () => {
    const before = await api.find(null, 'leia-me.txt');
    assert((await fsp.readFile(P('leia-me.txt'), 'utf8')) === 'Bem-vindo ao cofre\n', 'conteúdo inicial');
    await fsp.writeFile(P('leia-me.txt'), 'editado no PC\n');
    const after = await waitFor('versão 2 no cofre', async () => {
      const n = await api.find(null, 'leia-me.txt');
      return n.sha256Hash === sha256('editado no PC\n') && n;
    });
    assert(after.id === before.id && after.currentVersion === 2, `id/versão: ${after.id === before.id} v${after.currentVersion}`);
  });

  await step('mudança no cofre chega ao arquivo já baixado', async () => {
    await fsp.readFile(P('Projetos/plano.txt'));
    await api.upload(projetos.id, 'plano.txt', 'plano v2 (cofre)\n');
    await waitFor('plano v2 aqui', async () => (await fsp.readFile(P('Projetos/plano.txt'), 'utf8')) === 'plano v2 (cofre)\n');
  });

  await step('renomear e excluir no cofre refletem aqui', async () => {
    await api.rename(plano.id, 'plano-final.txt');
    await api.remove(remover.id);
    await waitFor('renomeado', () => fs.existsSync(P('Projetos/plano-final.txt')) && !fs.existsSync(P('Projetos/plano.txt')));
    await waitFor('removido', () => !fs.existsSync(P('remover.txt')));
  });

  await step('excluir aqui vai para a lixeira do cofre', async () => {
    const started = Date.now();
    await fsp.unlink(P('explorer-apagar.txt'));
    assert(Date.now() - started < 500, `o Explorer esperou ${Date.now() - started} ms`);
    await waitFor('na lixeira', async () => (await api.trash()).includes('explorer-apagar.txt'));
  });

  await step('renomear e mover aqui refletem no cofre', async () => {
    const before = await api.find(null, 'leia-me.txt');
    await fsp.rename(P('leia-me.txt'), P('LEIA-ME primeiro.txt'));
    await fsp.rename(P('Relatórios 2026', 'q4.txt'), P('Projetos', 'q4.txt'));
    const after = await waitFor('renomeado no cofre', () => api.find(null, 'LEIA-ME primeiro.txt'));
    assert(after.id === before.id, 'virou outro item');
    await waitFor('movido no cofre', () => api.find(projetos.id, 'q4.txt'));
  });

  await step('"Sempre manter neste dispositivo" baixa sem abrir', async () => {
    assert(!onDisk(P('fixar.txt')), 'deveria começar só na nuvem');
    await exec('attrib', ['+P', P('fixar.txt')]);
    await waitFor('baixado', () => onDisk(P('fixar.txt')));
    assert((await attribLetters(P('fixar.txt'))).includes('P'), 'perdeu a marca de fixado');
  });

  await step('fixado recebe a versão nova sem ninguém abrir', async () => {
    const v2 = 'versão nova do arquivo fixado\n'.repeat(500);
    await api.upload(null, 'fixar.txt', v2);
    await waitFor('tamanho novo e no disco', () => fs.statSync(P('fixar.txt')).size === Buffer.byteLength(v2) && onDisk(P('fixar.txt')));
    assert((await attribLetters(P('fixar.txt'))).includes('P'), 'perdeu a marca de fixado');
  });

  await step('"Liberar espaço" tira do disco e volta ao abrir', async () => {
    await exec('attrib', ['-P', '+U', P('fixar.txt')]);
    await waitFor('fora do disco', async () => !onDisk(P('fixar.txt')) && !(await attribLetters(P('fixar.txt'))).includes('U'));
    assert((await fsp.readFile(P('fixar.txt'), 'utf8')).startsWith('versão nova'), 'conteúdo ao abrir de novo');
  });

  await step('abrir um arquivo que acabou de mudar no cofre nunca entrega conteúdo misturado ou cortado', async () => {
    client.send('pause 30');
    await client.until('paused');
    const fresh = 'conteúdo mais novo, de outro tamanho\n'.repeat(900);
    await api.upload(null, 'velho.txt', fresh);
    // O programa que abre já viu o tamanho antigo: recebe a versão antiga inteira
    assert((await fsp.readFile(P('velho.txt'), 'utf8')) === text, 'não é a versão que o arquivo descrevia');
    client.send('resume');
    await waitFor('versão nova aqui', async () => (await fsp.readFile(P('velho.txt'), 'utf8')) === fresh);
    await client.until('up_to_date');
  });

  await step('arquivo corrompido no armazenamento não chega a quem abre', async () => {
    const good = crypto.randomBytes(5 * 1024 * 1024);
    await api.upload(null, 'integro.bin', good);
    await waitFor('aparecer aqui', () => fs.existsSync(P('integro.bin')));
    const stored = api.storedCopies('integro.bin');
    assert(stored.length === 2, `cópias no armazenamento: ${stored.length}`);
    const bad = Buffer.from(good);
    bad[bad.length - 10] ^= 0xff;
    for (const f of stored) fs.writeFileSync(f, bad);
    const err = await fsp.readFile(P('integro.bin')).then(() => null, (e) => e);
    assert(err, 'entregou conteúdo corrompido');
    for (const f of stored) fs.writeFileSync(f, good);
    assert((await fsp.readFile(P('integro.bin'))).equals(good), 'depois de corrigido, o conteúdo continua errado');
  });

  await step('nada ficou pendente nem com problema', async () => {
    await client.until('up_to_date');
    assert(client.state.pending === 0 && client.state.issueCount === 0, JSON.stringify(client.state));
    assert(client.state.quotaBytes > 0, 'sem espaço do cofre');
    assert(client.notices('Conflito de edição').length === 0, 'conflito inesperado');
  });
});
