// O Nexus Agent cuidando da pasta: conectar pelo link do portal, supervisionar o motor,
// menu do Explorer, acesso encerrado, desconectar e desinstalar.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, exe, exec, ps, runGroup, sha256, sleep, waitFor } from './lab.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const agentSource = path.resolve(here, '../../NexusAgent.cs');
const menuKey = (tag) => `Software\\Classes\\AllFilesystemObjects\\shell\\NexusVaultE2E${tag}`;

/** Compila o agente com os próprios dados numa pasta temporária: nada do agente instalado neste PC é tocado. */
async function buildAgent(dir, tag, engineArgs) {
  fs.mkdirSync(path.join(dir, 'maquina'), { recursive: true });
  let source = fs.readFileSync(agentSource, 'utf8');
  const swap = (from, to) => {
    assert(source.split(from).length === 2, `NexusAgent.cs mudou: não achei uma única vez ${from}`);
    source = source.replace(from, () => to);
  };
  const special = (name) => `Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.${name}), "NexusITAM"); }`;
  swap('"__VAULT_ENGINE_SHA256__"', `"${sha256(fs.readFileSync(exe))}"`);
  swap(special('CommonApplicationData'), 'Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "maquina"); }');
  swap(special('LocalApplicationData'), 'Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "usuario"); }');
  swap('Source = "Nexus ITAM Agent"', 'Source = "Nexus ITAM Agent E2E"');
  swap(String.raw`KeyPath = @"Software\Classes\AllFilesystemObjects\shell\NexusVault"`, `KeyPath = @"${menuKey(tag)}"`);
  fs.writeFileSync(path.join(dir, 'NexusAgent.cs'), source);
  fs.writeFileSync(path.join(dir, 'motor.txt'), engineArgs);
  fs.copyFileSync(exe, path.join(dir, 'maquina', 'NexusVaultSync.exe'));
  const refs = ['System', 'System.Core', 'System.Drawing', 'System.Windows.Forms', 'System.Web.Extensions', 'System.Management', 'System.Security',
    'System.ServiceProcess', 'System.IO.Compression', 'System.IO.Compression.FileSystem'].map((r) => `/r:${r}.dll`);
  const driver = path.join(dir, 'AgentDriver.exe');
  const r = await exec(path.join(process.env.WINDIR, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'), ['/nologo', '/target:exe', '/optimize+', '/warnaserror+',
    '/main:NexusITAM.AgentDriver', `/out:${driver}`, ...refs, path.join(dir, 'NexusAgent.cs'), path.join(here, 'AgentDriver.cs')]);
  assert(r.code === 0, `csc ${r.code}: ${r.out}`);
  return driver;
}

await runGroup('agente', async ({ step, api, cable, cluster, devices, common, P, root, work, dataDir, tag }) => {
  const dir = path.join(work, 'agente');
  const quoted = common.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  const driver = await buildAgent(dir, tag, quoted);
  const base = `http://127.0.0.1:${cable.port}`;
  const text = 'conteúdo do cofre\n'.repeat(400);
  const pasta = await api.folder(null, 'Pasta de Projetos');
  const relatorio = await api.upload(null, 'Relatório.txt', text);
  await api.upload(pasta.id, 'dentro.txt', text);

  let events = [];
  let status = { state: '' };
  let proc;
  const start = () => {
    status = { state: '' };
    proc = spawn(driver, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let pending = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      pending += d;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const e = JSON.parse(line);
        if (e.event === 'status') status = e;
        else events.push(e);
      }
    });
    proc.exited = new Promise((resolve) => proc.once('exit', resolve));
  };
  const send = (line) => proc.stdin.write(`${line}\n`);
  const until = (state, ms = 30_000) => waitFor(`"${state}" no agente (está "${status.state}": ${status.headline})`, () => status.state === state, ms);
  const next = async (event) => (await waitFor(`aviso ${event}`, () => events.find((e) => e.event === event), 30_000));
  const pairing = async () => (await api.call('POST', '/api/v1/auth/sync-devices/pairing', {})).code;
  const connect = async (code, answer = root) => {
    events = [];
    send(`answer ${answer}`.trim());
    send(`connect ${base} ${code}`);
  };
  const thisPc = async () => (await devices()).filter((d) => d.name === process.env.COMPUTERNAME && d.active);
  const engines = async () => (await ps(`(Get-Process NexusVaultSync -ErrorAction SilentlyContinue | Where-Object Path -eq '${path.join(dir, 'maquina', 'NexusVaultSync.exe')}').Id`)).out.trim();
  const menu = async () => (await exec('reg', ['query', `HKCU\\${menuKey(tag)}`])).code === 0;

  await step('o link do portal só vale inteiro, com código bem formado e para o servidor da empresa', async () => {
    const code = await pairing();
    const parse = async (uri) => (await exec(driver, ['--parse', uri])).out.trim();
    const link = (secret, server = base) => `nexusvault://connect?api=${encodeURIComponent(server)}&code=${secret}`;
    assert((await parse(link(code))) === `connect ${base} ${code}`, await parse(link(code)));
    for (const bad of [link(code, 'https://api.exemplo.com.br'), link('nsp_curto'), link(`${code}"--x`), link(code).replace('connect', 'outra'),
      link(code).replace('nexusvault', 'http'), 'nexusvault://connect']) {
      assert((await parse(bad)) === 'recusado', `aceitou ${bad.slice(0, 60)}`);
    }
  });

  try {
  start();
  await until('disconnected');

  await step('"Agora não" e conta de outra empresa: nada muda e o código continua valendo', async () => {
    const code = await pairing();
    await connect(code, '');
    const asked = await next('confirm');
    assert(asked.name === 'Sync E2E' && asked.email.startsWith('e2e.sync.') && asked.company, JSON.stringify(asked));
    await sleep(500);
    send('tenant outra-empresa');
    await connect(code);
    assert(/outra empresa/.test((await next('message')).text), JSON.stringify(events));
    assert(!events.some((e) => e.event === 'confirm'), 'chegou a perguntar');
    send('tenant ');
    assert(status.state === 'disconnected' && (await thisPc()).length === 0 && !fs.existsSync(root), 'algo mudou');
    assert((await api.raw('POST', '/api/v1/auth/sync-devices/pair/preview', { code })).ok, 'o código foi gasto');
  });

  await step('conectar com um clique: a pasta abre pronta no Explorer e o portal mostra este computador', async () => {
    const code = await pairing();
    await connect(code);
    await until('up_to_date', 40_000);
    assert((await next('explorer')).path === root, JSON.stringify(events));
    assert(/pronta/.test((await next('balloon')).title), JSON.stringify(events));
    assert(fs.existsSync(P('Relatório.txt')) && fs.existsSync(P('Pasta de Projetos', 'dentro.txt')), 'a pasta não está completa');
    assert((await thisPc()).length === 1, JSON.stringify(await devices()));
    assert(status.owner.startsWith('e2e.sync.') && fs.existsSync(status.logPath), JSON.stringify(status));
    await connect(code);
    assert(/já está conectado/.test((await next('message')).text), JSON.stringify(events));
  });

  await step('o que se salva na pasta sobe e aparece na atividade', async () => {
    await fsp.writeFile(P('Ata da reunião.txt'), text);
    await waitFor('envio', async () => (await api.names()).includes('Ata da reunião.txt'));
    await waitFor('atividade', () => status.activity.includes('uploaded Ata da reunião.txt'));
  });

  await step('menu do botão direito: aparece só dentro da pasta e acha o item no portal', async () => {
    const ours = async (file) => {
      const lines = (await exec(driver, ['--menu', file])).out.split(/\r?\n/);
      const at = lines.indexOf('Nexus Vault');
      return at < 0 ? [] : lines.slice(at + 1).slice(0, lines.slice(at + 1).findIndex((l) => !l.startsWith('  '))).map((l) => l.trim());
    };
    fs.writeFileSync(path.join(work, 'fora.txt'), 'fora');
    const [file, inside, folder, top, outside] = await Promise.all([P('Relatório.txt'), P('Pasta de Projetos', 'dentro.txt'), P('Pasta de Projetos'), root, path.join(work, 'fora.txt')].map(ours));
    const all = ['Ver no portal', 'Copiar link', 'Histórico de versões'].join();
    assert(file.join() === all && inside.join() === all, `arquivos: [${file}] [${inside}]`);
    assert(folder.join() === 'Ver no portal,Copiar link' && top.join() === folder.join(), `pastas: [${folder}] [${top}]`);
    assert(outside.length === 0, `aparece fora da pasta: ${outside}`);
    // A linha de comando registrada, como o Explorer a executa
    const click = async (verb, file) => {
      const { out } = await exec('reg', ['query', `HKCU\\${menuKey(tag)}\\shell\\${verb}\\command`, '/ve']);
      const line = out.match(/REG_SZ\s+(.+?)\r?\n/)[1].replace('%1', file);
      const [, program, action, target] = line.match(/^"([^"]+)" --vault-item (\w+) "([^"]+)"$/);
      return (await exec(program, ['--vault-item', action, target])).out.trim();
    };
    const url = await click('1portal', P('Relatório.txt'));
    assert(url === `https://portal-itam-nexus.web.app/?tab=cloud&item=${relatorio.id}`, url);
    assert((await click('3versoes', P('Relatório.txt'))) === `${url}&ver=versoes`, 'histórico');
    assert((await click('1portal', P('Pasta de Projetos'))) === `https://portal-itam-nexus.web.app/?tab=cloud&item=${pasta.id}`, 'pasta');
    assert((await click('1portal', root)) === 'https://portal-itam-nexus.web.app/?tab=cloud', 'a própria pasta do cofre');
    assert(/^problema: /.test(await click('2link', path.join(work, 'fora.txt'))), 'achou um arquivo de fora');
  });

  await step('pausar e retomar', async () => {
    send('pause 120');
    await until('paused');
    assert(status.pauseReason === 'user' && /^Pausado até /.test(status.headline), status.headline);
    await fsp.writeFile(P('durante a pausa.txt'), text);
    await sleep(2500);
    assert(!(await api.names()).includes('durante a pausa.txt'), 'enviou em pausa');
    send('resume');
    await waitFor('envio depois de retomar', async () => (await api.names()).includes('durante a pausa.txt'));
  });

  await step('motor derrubado: o agente liga de novo sozinho', async () => {
    const before = await engines();
    assert(/^\d+$/.test(before), `motores: ${before}`);
    process.kill(Number(before));
    await waitFor('queda percebida', () => status.state === 'stopped', 5_000);
    await until('up_to_date', 20_000);
    const after = await engines();
    assert(/^\d+$/.test(after) && after !== before, `antes ${before}, depois ${after}`);
  });

  await step('agente fechado e aberto: a pasta volta sem perguntar nada', async () => {
    send('quit');
    assert((await Promise.race([proc.exited, sleep(12_000)])) === 0, 'o agente não fechou');
    assert((await engines()) === '', 'o motor ficou sozinho');
    events = [];
    start();
    await until('up_to_date');
    assert(!events.some((e) => ['confirm', 'message', 'explorer'].includes(e.event)), JSON.stringify(events));
  });

  await step('pasta apagada com o agente aberto: avisa, recria e não perde nada no cofre', async () => {
    const before = JSON.stringify(await api.names());
    send('quit');
    await proc.exited;
    await exec('cmd', ['/c', 'rd', '/s', '/q', root]);
    start();
    await until('folder_missing');
    send('recreate');
    await until('up_to_date');
    assert(fs.existsSync(P('Relatório.txt')) && JSON.stringify(await api.names()) === before, 'faltou algo');
  });

  await step('acesso encerrado no portal: um aviso só, e dá para conectar de novo na mesma pasta', async () => {
    await fsp.readFile(P('Relatório.txt'));
    events = [];
    await api.call('DELETE', `/api/v1/auth/sync-devices/${(await thisPc())[0].id}`);
    await until('revoked');
    await sleep(2500);
    assert(events.filter((e) => e.event === 'balloon').length === 1, JSON.stringify(events));
    assert(fs.existsSync(P('Relatório.txt')), 'arquivo local apagado');
    const inVault = (await api.names()).length;
    await connect(await pairing());
    await until('up_to_date', 40_000);
    assert((await api.names()).length === inVault, `duplicou: ${await api.names()}`);
    assert((await thisPc()).length === 1, 'computadores no portal');
  });

  await step('código já usado: explica e não deixa computador fantasma no portal', async () => {
    send('disconnect');
    await until('disconnected');
    const code = await pairing();
    await api.raw('POST', '/api/v1/auth/sync-devices/pair', { code, name: 'Outro', platform: 'windows' });
    await connect(code);
    assert(/venceu ou já foi usado/.test((await next('message')).text), JSON.stringify(events));
    assert(status.state === 'disconnected' && (await thisPc()).length === 0, status.state);
  });

  await step('desconectar guarda o que foi baixado, solta a pasta e tira o menu', async () => {
    await connect(await pairing());
    await until('up_to_date', 40_000);
    await fsp.readFile(P('Relatório.txt'));
    assert(await menu(), 'o menu deveria existir');
    send('disconnect');
    await until('disconnected');
    assert((await fsp.readFile(P('Relatório.txt'), 'utf8')) === text, 'o arquivo baixado sumiu');
    assert(!(await menu()) && !fs.existsSync(dataDir) && (await thisPc()).length === 0, 'sobrou algo');
  });

  await step('agente sendo desinstalado: a pasta vira arquivos comuns sozinha', async () => {
    await connect(await pairing());
    await until('up_to_date', 40_000);
    fs.writeFileSync(path.join(dir, 'maquina', 'uninstalling'), '');
    await until('disconnected');
    fs.rmSync(path.join(dir, 'maquina', 'uninstalling'));
    assert(!fs.existsSync(dataDir) && (await thisPc()).length === 0, 'sobrou algo');
  });

  await step('a empresa manda apagar: some daqui, o cofre fica inteiro', async () => {
    await connect(await pairing());
    await until('up_to_date', 40_000);
    const before = JSON.stringify(await api.names());
    const [pc] = await thisPc();
    await api.call('DELETE', `/api/v1/auth/sync-devices/${pc.id}?wipe=1`, undefined, cluster.createUserToken({ role: 'owner' }));
    await until('disconnected');
    assert(!fs.existsSync(root) && !(await menu()), 'sobrou algo no computador');
    assert(JSON.stringify(await api.names()) === before, 'algo saiu do cofre');
    assert((await devices()).find((d) => d.id === pc.id).wipedAt, 'o painel não sabe que foi apagado');
  });

  await step('componente adulterado não roda', async () => {
    send('quit');
    await proc.exited;
    fs.appendFileSync(path.join(dir, 'maquina', 'NexusVaultSync.exe'), 'x');
    start();
    await until('unavailable');
  });
  } finally {
    if (proc?.exitCode === null) send('quit');
    await Promise.race([proc?.exited, sleep(12_000)]);
    await exec('reg', ['delete', `HKCU\\${menuKey(tag)}`, '/f']);
  }
});
