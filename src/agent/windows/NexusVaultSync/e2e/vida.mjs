// Vida do cliente: parado, sem internet, pausado, morto no meio.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { assert, runGroup, sha256, sleep, waitFor } from './lab.mjs';

await runGroup('vida', async ({ step, api, client, P, root, cable, ready }) => {
  const text = 'conteúdo do cofre\n'.repeat(400);
  const pasta = await api.folder(null, 'Pasta');
  for (const f of ['apagar-parado.txt', 'renomear-parado.txt', 'editar-parado.txt', 'conflito.txt', 'offline-editar.txt', 'offline-apagar.txt', 'pausa.txt', 'so-na-nuvem.txt'])
    await api.upload(null, f, `${f}\n${text}`);
  await api.upload(pasta.id, 'dentro.txt', text);
  await ready();
  const conflictCopies = () => fs.readdirSync(root).filter((n) => /^conflito \(conflito de .+\)\.txt$/.test(n));

  await step('com o cliente parado: excluir, renomear, editar, criar e mover', async () => {
    const renamed = await api.find(null, 'renomear-parado.txt');
    await fsp.readFile(P('editar-parado.txt'));
    assert((await client.stop()) === 0, 'não encerrou direito');
    await fsp.unlink(P('apagar-parado.txt'));
    await fsp.rename(P('renomear-parado.txt'), P('renomeado.txt'));
    await fsp.writeFile(P('editar-parado.txt'), 'editado com o cliente parado');
    await fsp.writeFile(P('criado-parado.txt'), 'criado com o cliente parado');
    await fsp.rename(P('Pasta'), P('Pasta renomeada'));
    client.start();
    await waitFor('tudo no cofre', async () => {
      const names = await api.names();
      return !names.includes('apagar-parado.txt') && !names.includes('renomear-parado.txt') && names.includes('renomeado.txt')
        && names.includes('criado-parado.txt') && names.includes('Pasta renomeada') && !names.includes('Pasta');
    });
    assert((await api.find(null, 'renomeado.txt')).id === renamed.id, 'renomeado virou outro item');
    assert((await api.find(null, 'Pasta renomeada')).id === pasta.id, 'a pasta virou outra');
    await waitFor('edição no cofre', async () => (await api.find(null, 'editar-parado.txt')).sha256Hash === sha256('editado com o cliente parado'));
    await client.until('up_to_date');
  });

  await step('os dois lados editaram: ninguém perde nada', async () => {
    await fsp.readFile(P('conflito.txt'));
    assert((await client.stop()) === 0, 'não encerrou direito');
    await fsp.writeFile(P('conflito.txt'), 'edição local\n');
    await api.upload(null, 'conflito.txt', 'edição no cofre\n');
    client.start();
    const copy = await waitFor('cópia de conflito', () => conflictCopies()[0]);
    assert((await fsp.readFile(P(copy), 'utf8')) === 'edição local\n', 'a cópia não tem a edição local');
    await waitFor('original com a versão do cofre', async () => (await fsp.readFile(P('conflito.txt'), 'utf8')) === 'edição no cofre\n');
    await waitFor('cópia no cofre', () => api.find(null, copy));
    await sleep(2500);
    assert(conflictCopies().length === 1, `cópias: ${conflictCopies().join(', ')}`);
    assert(client.notices('Conflito de edição').length === 1, 'a pessoa não foi avisada (ou foi mais de uma vez)');
  });

  await step('sem internet: tudo funciona aqui e sobe quando volta', async () => {
    await fsp.readFile(P('offline-editar.txt'));
    await client.until('up_to_date');
    cable.unplug();
    await fsp.writeFile(P('offline-editar.txt'), 'editado sem internet');
    await fsp.writeFile(P('offline-novo.txt'), 'criado sem internet');
    const started = Date.now();
    await fsp.unlink(P('offline-apagar.txt'));
    assert(Date.now() - started < 500, 'excluir travou sem internet');
    await client.until('offline');
    const err = await fsp.readFile(P('so-na-nuvem.txt')).then(() => null, (e) => e);
    assert(err, 'abrir arquivo só da nuvem deveria falhar, não travar');
    cable.plug();
    await waitFor('tudo no cofre', async () => {
      const names = await api.names();
      return names.includes('offline-novo.txt') && !names.includes('offline-apagar.txt')
        && (await api.find(null, 'offline-editar.txt')).sha256Hash === sha256('editado sem internet');
    }, 30_000);
    await client.until('up_to_date');
    assert((await fsp.readFile(P('so-na-nuvem.txt'), 'utf8')) === `so-na-nuvem.txt\n${text}`, 'não abriu depois que a internet voltou');
  });

  await step('pausado: não envia, mas continua abrindo arquivos', async () => {
    client.send('pause 60');
    await client.until('paused');
    assert(client.state.pauseReason === 'user' && client.state.pausedUntil, JSON.stringify(client.state));
    await fsp.writeFile(P('durante-a-pausa.txt'), 'espera');
    assert((await fsp.readFile(P('pausa.txt'), 'utf8')) === `pausa.txt\n${text}`, 'não abriu durante a pausa');
    await sleep(3500);
    assert(!(await api.find(null, 'durante-a-pausa.txt')), 'enviou durante a pausa');
    client.send('resume');
    await waitFor('enviado ao retomar', () => api.find(null, 'durante-a-pausa.txt'));
  });

  await step('pausa sobrevive a reiniciar o programa', async () => {
    client.send('pause 60');
    await client.until('paused');
    await client.stop();
    client.start();
    await client.until('paused');
    client.send('resume');
    await client.until('up_to_date');
  });

  await step('morto no meio de um envio grande: continua de onde parou', async () => {
    const data = crypto.randomBytes(24 * 1024 * 1024);
    cable.chunkDelayMs = 4;
    await fsp.writeFile(P('video.bin'), data);
    await waitFor('primeiro bloco enviado', () => client.state?.uploads > 0 && client.state.bytesDone > 0, 30_000);
    await client.kill();
    cable.chunkDelayMs = 0;
    client.start();
    const node = await waitFor('video.bin no cofre', () => api.find(null, 'video.bin'), 40_000);
    assert(node.sha256Hash === sha256(data) && node.currentVersion === 1, `v${node.currentVersion}`);
    await client.until('up_to_date');
  });
});
