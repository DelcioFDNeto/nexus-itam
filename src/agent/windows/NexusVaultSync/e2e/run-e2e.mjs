// src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs
// =============================================================================
// Teste ponta a ponta do NexusVaultSync no Windows real (Cloud Files API).
//
// Sobe a malha local (banco em memória + nó de armazenamento simulado),
// registra uma raiz de sincronização TEMPORÁRIA, exercita o cliente como o
// Explorer faria (abrir, criar, editar, renomear, excluir, fixar/liberar) e
// confere o servidor. No fim desconecta, remove o registro e apaga a pasta.
//
// Uso: node src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs [--keep]
// Requer: build Debug do NexusVaultSync e services/node_modules instalado.
// =============================================================================

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../../..');
const harnessDir = path.join(repo, 'services/tests/e2e_cloud_vault/helpers');
const exe = path.join(here, '../NexusVaultSync/bin/Debug/net8.0-windows10.0.19041.0/NexusVaultSync.exe');
const keep = process.argv.includes('--keep');

if (process.platform !== 'win32') {
  console.error('Este teste só roda no Windows.');
  process.exit(2);
}
if (!fs.existsSync(exe)) {
  console.error(`Executável não encontrado: ${exe}\nRode: dotnet build src/agent/windows/NexusVaultSync/NexusVaultSync.sln`);
  process.exit(2);
}

const { bootE2eCluster } = await import(pathToUrl(path.join(harnessDir, 'clusterHarness.js')));
const { startMockAgentNode } = await import(pathToUrl(path.join(harnessDir, 'mockAgentNode.js')));

function pathToUrl(p) {
  return new URL(`file:///${p.replace(/\\/g, '/')}`).href;
}

// -----------------------------------------------------------------------------
// Utilitários
// -----------------------------------------------------------------------------
const results = [];
const RECALL_ON_DATA_ACCESS = 0x00400000;
const OFFLINE = 0x00001000;
const PINNED = 0x00080000;
const UNPINNED = 0x00100000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function waitFor(description, fn, timeoutMs = 30_000, intervalMs = 300) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Tempo esgotado: ${description}${last instanceof Error ? ` (${last.message})` : ''}`);
}

async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`  ✔ ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  ✘ ${name}: ${err.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

// O servidor de teste roda neste mesmo processo: nada de spawnSync (travaria o
// event loop e o cliente esperaria por respostas que nunca saem).
function exec(file, args, { env = {}, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env: { ...process.env, ...env }, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

/** Atributos Win32 sem abrir o conteúdo (não dispara download). */
async function attributes(paths) {
  const list = paths.map((p) => `'${p.replace(/'/g, "''")}'`).join(',');
  const res = await exec('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `@(${list}) | ForEach-Object { if (Test-Path -LiteralPath $_) { [int][System.IO.File]::GetAttributes($_) } else { -1 } }`,
  ]);
  return res.out.trim().split(/\r?\n/).map(Number);
}
const isDehydrated = (attr) => attr >= 0 && ((attr & RECALL_ON_DATA_ACCESS) !== 0 || (attr & OFFLINE) !== 0);

const runCli = (args, env = {}) => exec(exe, args, { env });

// -----------------------------------------------------------------------------
// Preparação
// -----------------------------------------------------------------------------
const tag = crypto.randomBytes(3).toString('hex');
const work = fs.mkdtempSync(path.join(os.tmpdir(), `nvs-e2e-${tag}-`));
const root = path.join(work, 'Nexus Vault E2E');
const dataDir = path.join(work, 'data');
const account = `e2e-${tag}`;
const common = ['--account', account, '--data-dir', dataDir];
let cluster;
let agent;
let client;
let clientLog = '';
let syncRootId = null;

function startClient() {
  clientLog += `\n----- run (${new Date().toISOString()}) -----\n`;
  client = spawn(exe, ['run', ...common, '--poll-seconds', '10'], { stdio: ['pipe', 'pipe', 'pipe'] });
  client.stdout.on('data', (d) => { clientLog += d; });
  client.stderr.on('data', (d) => { clientLog += d; });
  client.exited = new Promise((resolve) => client.once('exit', (code) => resolve(code)));
}

async function stopClient() {
  if (!client || client.exitCode !== null) return client?.exitCode ?? null;
  client.stdin.write('stop\n');
  const code = await Promise.race([client.exited, sleep(15_000).then(() => 'timeout')]);
  if (code === 'timeout') {
    client.kill();
    return 'killed';
  }
  return code;
}

console.log(`NexusVaultSync E2E — pasta temporária: ${work}`);

try {
  cluster = await bootE2eCluster();
  agent = await startMockAgentNode({ quotaBytes: 200 * 1024 * 1024 });
  const owner = cluster.createUserToken({ role: 'owner' });
  const parsed = new URL(agent.url);
  const conn = await cluster.apiFetch(owner, '/api/v1/storage/connection', {
    method: 'PUT',
    body: {
      providerType: 'agent_node',
      host: parsed.hostname,
      port: Number(parsed.port),
      endpointUrl: agent.url,
      rootPath: '/',
      quotaBytes: agent.quotaBytes,
      credentials: { hmacToken: agent.hmacToken },
      hmacToken: agent.hmacToken,
    },
  });
  assert(conn.ok, `conexão de armazenamento: ${conn.status} ${conn.text}`);
  await cluster.apiFetch(owner, '/api/v1/storage/initialize', { method: 'POST', body: {} });

  const PASSWORD = 'Password@2026!';
  const opEmail = `e2e.sync.${tag}@shineraybysabel.com.br`;
  await cluster.seedDirectUser({ name: 'Sync E2E', email: opEmail, password: PASSWORD, role: 'operator', department: 'Tecnologia' });
  const op = (await cluster.loginAs(opEmail, PASSWORD)).accessToken;

  const api = {
    async folder(parentId, name) {
      const res = await cluster.apiFetch(op, '/api/v1/storage/folders', { method: 'POST', body: { parentId, name } });
      assert([200, 201].includes(res.status), `pasta ${name}: ${res.status} ${res.text}`);
      return res.data?.node || res.data;
    },
    async upload(parentId, fileName, content) {
      const form = new FormData();
      if (parentId) form.append('parentId', parentId);
      form.append('fileName', fileName);
      form.append('conflictPolicy', 'version');
      form.append('file', new Blob([content]), fileName);
      const res = await cluster.apiFetch(op, '/api/v1/storage/upload', { method: 'POST', body: form });
      assert([200, 201].includes(res.status), `upload ${fileName}: ${res.status} ${res.text}`);
      return res.data?.node || res.data?.file || res.data;
    },
    async children(parentId) {
      const res = await cluster.apiFetch(op, `/api/v1/storage/nodes?parentId=${parentId ?? 'null'}`);
      assert(res.ok, `listar: ${res.status}`);
      return res.data.items;
    },
    async find(parentId, name) {
      return (await this.children(parentId)).find((n) => n.name === name) || null;
    },
    async rename(id, name) {
      const res = await cluster.apiFetch(op, `/api/v1/storage/nodes/${id}`, { method: 'PATCH', body: { name } });
      assert(res.ok, `renomear: ${res.status} ${res.text}`);
    },
    async remove(id) {
      const res = await cluster.apiFetch(op, `/api/v1/storage/nodes/${id}`, { method: 'DELETE' });
      assert(res.ok, `excluir: ${res.status} ${res.text}`);
    },
    async node(id) {
      const all = await cluster.apiFetch(op, '/api/v1/storage/nodes');
      return all.data.items.find((n) => n.id === id) || null;
    },
  };

  // Conteúdo inicial no cofre
  const big = crypto.randomBytes(9 * 1024 * 1024 + 123); // > 2 blocos de 4 MiB, tamanho "torto"
  const projetos = await api.folder(null, 'Projetos');
  const plano = await api.upload(projetos.id, 'plano.txt', 'plano v1\n');
  const dados = await api.upload(projetos.id, 'dados.bin', big);
  await api.upload(null, 'leia-me.txt', 'Bem-vindo ao cofre\n');
  const conflito = await api.upload(null, 'conflito.txt', 'base\n');
  const remover = await api.upload(null, 'remover.txt', 'apagar pelo servidor\n');
  await api.upload(null, 'explorer-apagar.txt', 'apagar pelo explorer\n');
  await api.upload(null, 'fixar.txt', 'sempre neste dispositivo\n'.repeat(200));
  await api.upload(null, 'so-na-nuvem.txt', 'nunca aberto neste PC\n');
  assert(plano?.id && dados?.id && conflito?.id && remover?.id, 'seed sem ids');

  const reg = await cluster.apiFetch(op, '/api/v1/auth/sync-devices', { method: 'POST', body: { name: `E2E ${os.hostname()}`, platform: 'windows' } });
  assert(reg.status === 201, `registro do dispositivo: ${reg.status} ${reg.text}`);
  const refreshToken = reg.data.refreshToken;

  const P = (...parts) => path.join(root, ...parts);

  console.log('\nCenários:');

  await step('connect registra a raiz de sincronização', async () => {
    const r = await runCli(['connect', '--server', cluster.baseUrl, '--root', root, '--name', 'Nexus Vault E2E', ...common], {
      NEXUS_SYNC_REFRESH_TOKEN: refreshToken,
    });
    assert(r.code === 0, `exit ${r.code}: ${r.out}`);
    syncRootId = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).syncRootId;
    const status = JSON.parse((await runCli(['status', ...common])).out);
    assert(status.registered === true, 'não aparece em StorageProviderSyncRootManager');
  });

  startClient();

  await step('placeholders aparecem sem baixar conteúdo', async () => {
    await waitFor('placeholders', () =>
      ['Projetos', 'Projetos/plano.txt', 'Projetos/dados.bin', 'leia-me.txt', 'conflito.txt', 'remover.txt', 'explorer-apagar.txt', 'fixar.txt', 'so-na-nuvem.txt']
        .every((p) => fs.existsSync(P(p))),
    );
    assert(fs.statSync(P('Projetos/dados.bin')).size === big.length, 'tamanho do placeholder diferente');
    const [a] = await attributes([P('Projetos/dados.bin')]);
    assert(isDehydrated(a), `dados.bin já está no disco (atributos 0x${a.toString(16)})`);
  });

  await step('abrir arquivo baixa sob demanda (9 MiB em blocos)', async () => {
    const content = await fsp.readFile(P('Projetos/dados.bin'));
    assert(content.length === big.length, `tamanho lido ${content.length}`);
    assert(sha256(content) === sha256(big), 'conteúdo diferente do cofre');
    const [a] = await attributes([P('Projetos/dados.bin')]);
    assert(!isDehydrated(a), 'continua só na nuvem depois de aberto');
    assert((await fsp.readFile(P('Projetos/plano.txt'), 'utf8')) === 'plano v1\n', 'plano.txt diferente');
  });

  await step('arquivo novo no PC sobe para o cofre', async () => {
    await fsp.writeFile(P('Projetos/novo-local.txt'), 'criado no Explorer\n');
    const node = await waitFor('novo-local.txt no servidor', () => api.find(projetos.id, 'novo-local.txt'));
    assert(node.sha256Hash === sha256(Buffer.from('criado no Explorer\n')), 'hash diferente');
  });

  await step('pasta nova com arquivo sobe (nome com acento)', async () => {
    fs.mkdirSync(P('Relatórios 2026'));
    await fsp.writeFile(P('Relatórios 2026', 'q4.txt'), 'quarto trimestre\n');
    const dir = await waitFor('pasta no servidor', () => api.find(null, 'Relatórios 2026'));
    await waitFor('q4.txt no servidor', () => api.find(dir.id, 'q4.txt'));
  });

  await step('arquivo grande (10 MiB) sobe em partes retomáveis', async () => {
    const data = crypto.randomBytes(10 * 1024 * 1024 + 7);
    await fsp.writeFile(P('grande.bin'), data);
    const node = await waitFor('grande.bin no servidor', async () => {
      const n = await api.find(null, 'grande.bin');
      return n && n.sha256Hash === sha256(data) ? n : null;
    }, 60_000);
    assert(Number(node.sizeBytes ?? node.size_bytes) === data.length, 'tamanho no servidor diferente');
  });

  await step('edição local vira nova versão no cofre', async () => {
    assert((await fsp.readFile(P('leia-me.txt'), 'utf8')) === 'Bem-vindo ao cofre\n', 'conteúdo inicial');
    await fsp.writeFile(P('leia-me.txt'), 'Bem-vindo ao cofre (editado no PC)\n');
    await waitFor('versão 2 no servidor', async () => {
      const n = await api.find(null, 'leia-me.txt');
      return n && n.sha256Hash === sha256(Buffer.from('Bem-vindo ao cofre (editado no PC)\n'));
    });
  });

  await step('mudança no cofre chega ao PC (arquivo já baixado)', async () => {
    await api.upload(projetos.id, 'plano.txt', 'plano v2 (servidor)\n');
    await waitFor('plano v2 local', async () => (await fsp.readFile(P('Projetos/plano.txt'), 'utf8')) === 'plano v2 (servidor)\n');
  });

  await step('renomear no cofre renomeia no PC', async () => {
    await api.rename(plano.id, 'plano-final.txt');
    await waitFor('renomeado local', () => fs.existsSync(P('Projetos/plano-final.txt')) && !fs.existsSync(P('Projetos/plano.txt')));
  });

  await step('excluir no cofre remove do PC', async () => {
    await api.remove(remover.id);
    await waitFor('removido local', () => !fs.existsSync(P('remover.txt')));
  });

  await step('excluir no PC (outro processo) vai para a lixeira do cofre', async () => {
    await fsp.unlink(P('explorer-apagar.txt'));
    await waitFor('removido no servidor', async () => !(await api.find(null, 'explorer-apagar.txt')));
  });

  await step('renomear no PC renomeia no cofre', async () => {
    await fsp.rename(P('leia-me.txt'), P('LEIA-ME primeiro.txt'));
    await waitFor('renomeado no servidor', async () => !!(await api.find(null, 'LEIA-ME primeiro.txt')));
  });

  await step('mover entre pastas no PC move no cofre', async () => {
    await fsp.rename(P('Relatórios 2026', 'q4.txt'), P('Projetos', 'q4.txt'));
    await waitFor('movido no servidor', async () => !!(await api.find(projetos.id, 'q4.txt')));
  });

  await step('"Sempre manter neste dispositivo" baixa sem abrir', async () => {
    const [before] = await attributes([P('fixar.txt')]);
    assert(isDehydrated(before), 'fixar.txt deveria começar só na nuvem');
    const r = await exec('attrib', ['+P', P('fixar.txt')]);
    assert(r.code === 0, `attrib +P: ${r.out}`);
    await waitFor('fixar.txt baixado', async () => !isDehydrated((await attributes([P('fixar.txt')]))[0]));
    const [pinned] = await attributes([P('fixar.txt')]);
    assert((pinned & PINNED) !== 0, 'atributo de fixação sumiu');
  });

  await step('"Liberar espaço" volta o arquivo para só na nuvem', async () => {
    const r = await exec('attrib', ['-P', '+U', P('fixar.txt')]);
    assert(r.code === 0, `attrib +U: ${r.out}`);
    await waitFor('fixar.txt liberado', async () => {
      const [a] = await attributes([P('fixar.txt')]);
      return isDehydrated(a) && (a & UNPINNED) === 0;
    });
    assert((await fsp.readFile(P('fixar.txt'), 'utf8')).startsWith('sempre neste dispositivo'), 'conteúdo depois de liberar');
  });

  await step('conflito: os dois lados mudaram, nada se perde', async () => {
    assert((await fsp.readFile(P('conflito.txt'), 'utf8')) === 'base\n', 'conteúdo inicial');
    const code = await stopClient();
    assert(code === 0, `run terminou com ${code}`);
    await fsp.writeFile(P('conflito.txt'), 'edição local\n');
    await api.upload(null, 'conflito.txt', 'edição remota\n');
    startClient();
    const copyName = await waitFor('cópia de conflito local', () =>
      fs.readdirSync(root).find((n) => /^conflito \(conflito de .+\)\.txt$/.test(n)),
    );
    assert((await fsp.readFile(P(copyName), 'utf8')) === 'edição local\n', 'cópia não tem a edição local');
    await waitFor('original com a versão do cofre', async () => (await fsp.readFile(P('conflito.txt'), 'utf8')) === 'edição remota\n');
    await waitFor('cópia enviada ao cofre', async () => !!(await api.find(null, copyName)));
    await sleep(3000);
    const copies = fs.readdirSync(root).filter((n) => /^conflito \(conflito de .+\)\.txt$/.test(n));
    assert(copies.length === 1, `cópias de conflito: ${copies.join(', ')}`);
  });

  await step('status mostra a última sincronização', async () => {
    const status = JSON.parse((await runCli(['status', ...common])).out);
    assert(status.status?.running === true, `status: ${JSON.stringify(status.status)}`);
    assert(status.status?.lastSyncAt, 'sem lastSyncAt');
    assert(!status.status?.lastError, `erro registrado: ${status.status?.lastError}`);
  });

  await step('desconectar mantém o que foi baixado e tira o registro', async () => {
    const code = await stopClient();
    assert(code === 0, `run terminou com ${code}`);
    const r = await runCli(['disconnect', ...common]);
    assert(r.code === 0, `disconnect ${r.code}: ${r.out}`);
    const kept = await fsp.readFile(P('Projetos/dados.bin'));
    assert(sha256(kept) === sha256(big), 'arquivo baixado não ficou como arquivo comum');
    assert(!fs.existsSync(P('so-na-nuvem.txt')), 'arquivo só na nuvem deveria sair da pasta');
    assert(fs.existsSync(P('fixar.txt')), 'arquivo baixado (fixar.txt) deveria ficar');
    const reg2 = await exec('reg', ['query', `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\${syncRootId}`]);
    assert(reg2.code !== 0, 'registro da raiz continua no Windows');
    syncRootId = null;
  });
} catch (err) {
  results.push({ name: 'preparação', ok: false, error: err.stack || err.message });
  console.error(err);
} finally {
  await stopClient().catch(() => {});
  // Limpeza: nada fica registrado nem gravado fora da pasta temporária
  if (fs.existsSync(path.join(dataDir, 'config.json'))) {
    const r = await runCli(['disconnect', ...common, '--delete-local']);
    if (r.code !== 0) console.error(`limpeza (disconnect): ${r.out}`);
  }
  if (syncRootId) {
    await exec('powershell.exe', ['-NoProfile', '-Command',
      `[Windows.Storage.Provider.StorageProviderSyncRootManager,Windows.Storage,ContentType=WindowsRuntime]::Unregister('${syncRootId}')`]);
  }
  fs.writeFileSync(path.join(os.tmpdir(), `nvs-e2e-${tag}.log`), clientLog);
  if (!keep) {
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch (err) {
      console.error(`Não foi possível apagar ${work}: ${err.message}`);
    }
  }
  if (agent) await agent.stop().catch(() => {});
  if (cluster) await cluster.stop().catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} cenários ok. Log do cliente: ${path.join(os.tmpdir(), `nvs-e2e-${tag}.log`)}`);
process.exit(failed.length ? 1 : 0);
