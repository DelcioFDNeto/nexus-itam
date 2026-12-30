// Conta e pasta: pasta apagada, desconectar, conectar de novo, acesso encerrado pela empresa.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { assert, exec, onDisk, runGroup, sleep, waitFor } from './lab.mjs';

await runGroup('conta', async ({ step, api, client, cli, P, root, work, dataDir, ready }) => {
  const registeredInWindows = async (id) => (await exec('reg', ['query', `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\${id}`])).code === 0;
  const text = 'conteúdo do cofre\n'.repeat(400);
  const pasta = await api.folder(null, 'Pasta');
  for (const f of ['so-na-nuvem.txt', 'baixado.txt']) await api.upload(null, f, `${f}\n${text}`);
  await api.upload(pasta.id, 'dentro.txt', text);
  await ready();

  await step('a própria pasta não pode ser apagada nem renomeada com o cliente ligado', async () => {
    const renamed = await fsp.rename(root, path.join(work, 'Outro nome')).then(() => true, () => false);
    if (renamed) await fsp.rename(path.join(work, 'Outro nome'), root);
    assert(!renamed, 'o Windows deixou renomear a pasta do cofre');
    await sleep(1500);
    assert((await api.names()).includes('baixado.txt'), 'itens saíram do cofre');
  });

  await step('pasta apagada com o cliente parado: nada sai do cofre, e recriar traz tudo', async () => {
    const before = await api.names();
    await client.stop();
    await exec('cmd', ['/c', 'rd', '/s', '/q', root]);
    assert(!fs.existsSync(root), 'a pasta não foi apagada');
    client.start();
    await client.until('folder_missing');
    assert(JSON.stringify(await api.names()) === JSON.stringify(before), 'algo saiu do cofre');
    client.send('recreate');
    await client.until('up_to_date', 30_000);
    assert(before.every((n) => fs.existsSync(P(n))), `faltou aqui: ${before.filter((n) => !fs.existsSync(P(n))).join(', ')}`);
    assert(JSON.stringify(await api.names()) === JSON.stringify(before), 'algo saiu do cofre ao recriar');
  });

  await step('quem supervisiona fechou: o cliente encerra sozinho', async () => {
    client.proc.stdin.end();
    assert((await client.exit(10_000)) === 0, 'ficou órfão');
    client.start();
    await client.until('up_to_date');
  });

  await step('desconectar mantém o que foi baixado e tira o registro', async () => {
    await fsp.readFile(P('baixado.txt'));
    assert(!onDisk(P('so-na-nuvem.txt')), 'so-na-nuvem.txt deveria estar só na nuvem');
    const { syncRootId } = client.config();
    assert((await client.stop()) === 0, 'não encerrou direito');
    const r = await cli('disconnect');
    assert(r.code === 0, `disconnect ${r.code}: ${r.out}`);
    assert((await fsp.readFile(P('baixado.txt'), 'utf8')) === `baixado.txt\n${text}`, 'arquivo baixado não ficou');
    assert(!fs.existsSync(P('so-na-nuvem.txt')), 'arquivo só da nuvem deveria sair da pasta');
    assert(!(await registeredInWindows(syncRootId)), 'o registro continua no Windows');
    assert(!fs.existsSync(dataDir), 'sobraram dados da conta');
    assert((await client.onPanel()).active === false, 'o computador continua conectado no portal');
  });

  await step('conectar de novo na mesma pasta reaproveita o que já está aqui', async () => {
    const before = await api.children();
    const refused = await client.connect();
    assert(refused.code === 2, `sem --use-existing deveria recusar: ${refused.code} ${refused.out}`);
    const r = await client.connect(['--use-existing']);
    assert(r.code === 0, `connect ${r.code}: ${r.out}`);
    client.start();
    await client.until('up_to_date', 30_000);
    const after = await api.children();
    assert(after.length === before.length, `o cofre foi de ${before.length} para ${after.length} itens: ${after.map((n) => n.name).join(', ')}`);
    assert(onDisk(P('baixado.txt')) && fs.existsSync(P('so-na-nuvem.txt')), 'pasta incompleta');
  });

  await step('acesso encerrado no portal: para e mantém os arquivos', async () => {
    await waitFor('avisos em tempo real', () => client.state.realtime === true);
    await api.call('DELETE', `/api/v1/auth/sync-devices/${client.device.deviceId}`);
    assert((await client.exit(10_000)) === 3, `código ${client.proc.exitCode}`);
    assert(client.state.state === 'revoked', client.state.state);
    assert(fs.existsSync(P('baixado.txt')), 'arquivo local apagado');
  });

  await step('acesso encerrado com "apagar deste computador": some tudo daqui e nada da nuvem', async () => {
    assert((await cli('disconnect')).code === 0, 'disconnect');
    const r = await client.connect(['--use-existing']);
    assert(r.code === 0, `connect ${r.code}: ${r.out}`);
    client.start();
    await client.until('up_to_date', 30_000);
    await waitFor('avisos em tempo real', () => client.state.realtime === true);
    const { syncRootId } = client.config();
    const inVault = JSON.stringify(await api.names());
    await fsp.writeFile(P('rascunho.txt'), 'ainda não enviado');
    fs.mkdirSync(P('Pasta local'));
    await api.call('DELETE', `/api/v1/auth/sync-devices/${client.device.deviceId}?wipe=1`);
    assert((await client.exit(15_000)) === 4, `código ${client.proc.exitCode}`);
    assert(!fs.existsSync(root) && !fs.existsSync(dataDir), 'sobrou algo no computador');
    assert(!(await registeredInWindows(syncRootId)), 'o registro continua no Windows');
    const panel = await client.onPanel();
    assert(panel.wipedAt && !panel.active, JSON.stringify(panel));
    assert(client.events.some((e) => e.event === 'wiped'), 'o agente não ficaria sabendo');
    assert(JSON.stringify((await api.names()).filter((n) => n !== 'rascunho.txt' && n !== 'Pasta local')) === inVault, 'algo saiu do cofre');
  });
});
