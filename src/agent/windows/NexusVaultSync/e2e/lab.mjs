// src/agent/windows/NexusVaultSync/e2e/lab.mjs
// =============================================================================
// Laboratório dos testes ponta a ponta: malha de serviços em memória, nó de
// armazenamento simulado, um cabo de rede que dá para "arrancar" e o cliente
// real rodando numa raiz de sincronização TEMPORÁRIA do Windows.
// =============================================================================

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const helpers = path.resolve(here, '../../../../../services/tests/e2e_cloud_vault/helpers');
export const exe = process.env.NVS_EXE || path.join(here, '../NexusVaultSync/bin/Debug/NexusVaultSync.exe');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export function assert(cond, message) {
  if (!cond) throw new Error(message);
}

export async function waitFor(description, fn, timeoutMs = 20_000, intervalMs = 150) {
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
  throw new Error(`tempo esgotado: ${description}${last instanceof Error ? ` (${last.message})` : ''}`);
}

// O servidor de teste roda neste mesmo processo: nada de spawnSync (travaria o
// event loop e o cliente esperaria por respostas que nunca saem).
export function exec(file, args, { env = {}, timeoutMs = 60_000 } = {}) {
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

export const ps = (script) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 90_000 });

/** O conteúdo está no disco? Lê só os atributos: não dispara download. Vale para arquivos de 4 KB ou mais. */
export const onDisk = (file) => fs.statSync(file).blocks > 0;

/** Letras do attrib: P = sempre manter neste dispositivo, U = liberar espaço, R = somente leitura. */
export async function attribLetters(file) {
  const { out } = await exec('attrib', [file]);
  return out.slice(0, out.toLowerCase().indexOf(file.toLowerCase())).replace(/\s/g, '');
}

function startCable(targetPort) {
  const sockets = new Set();
  const cable = { down: false, chunkDelayMs: 0 };
  const server = net.createServer((client) => {
    if (cable.down) return void client.destroy();
    const upstream = net.connect(targetPort, '127.0.0.1');
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      sockets.add(from);
      from.on('data', (d) => {
        const ok = to.write(d);
        if (cable.chunkDelayMs || !ok) {
          from.pause();
          if (cable.chunkDelayMs) setTimeout(() => from.resume(), cable.chunkDelayMs);
          else to.once('drain', () => from.resume());
        }
      });
      from.on('end', () => to.end());
      from.on('error', () => to.destroy());
      from.on('close', () => { sockets.delete(from); to.destroy(); });
    }
  });
  cable.unplug = () => { cable.down = true; for (const s of sockets) s.destroy(); };
  cable.plug = () => { cable.down = false; };
  cable.close = () => { cable.unplug(); server.close(); };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => { cable.port = server.address().port; resolve(cable); }));
}

export async function openLab(group) {
  if (process.platform !== 'win32') throw new Error('Estes testes só rodam no Windows.');
  if (!fs.existsSync(exe)) throw new Error(`Executável não encontrado: ${exe}. Compile o NexusVaultSync primeiro.`);
  const url = (file) => new URL(`file:///${path.join(helpers, file).replace(/\\/g, '/')}`).href;
  const { bootE2eCluster } = await import(url('clusterHarness.js'));
  const { startMockAgentNode } = await import(url('mockAgentNode.js'));

  const tag = crypto.randomBytes(3).toString('hex');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `nvs-e2e-${group}-${tag}-`));
  const root = path.join(work, 'Cofre');
  const dataDir = path.join(work, 'data');
  const account = `e2e-${tag}`;
  const common = ['--account', account, '--data-dir', dataDir];
  const results = [];

  const cluster = await bootE2eCluster();
  const agent = await startMockAgentNode({ quotaBytes: 500 * 1024 * 1024 });
  const cable = await startCable(Number(new URL(cluster.baseUrl).port));
  const owner = cluster.createUserToken({ role: 'owner' });
  const node = new URL(agent.url);
  const conn = await cluster.apiFetch(owner, '/api/v1/storage/connection', {
    method: 'PUT',
    body: {
      providerType: 'agent_node', host: node.hostname, port: Number(node.port), endpointUrl: agent.url, rootPath: '/',
      quotaBytes: agent.quotaBytes, credentials: { hmacToken: agent.hmacToken }, hmacToken: agent.hmacToken,
    },
  });
  assert(conn.ok, `conexão de armazenamento: ${conn.status} ${conn.text}`);
  await cluster.apiFetch(owner, '/api/v1/storage/initialize', { method: 'POST', body: {} });

  const password = 'Password@2026!';
  const email = `e2e.sync.${tag}@shineraybysabel.com.br`;
  await cluster.seedDirectUser({ name: 'Sync E2E', email, password, role: 'operator', department: 'Tecnologia' });
  const token = (await cluster.loginAs(email, password)).accessToken;

  // ---------------------------------------------------------------------------
  // O cofre, visto pelo portal
  // ---------------------------------------------------------------------------
  const call = async (method, url_, body, as = token) => {
    const res = await cluster.apiFetch(as, url_, { method, body });
    assert(res.ok, `${method} ${url_}: ${res.status} ${res.text}`);
    return res.data;
  };
  const api = {
    call,
    raw: (method, url_, body, as = token) => cluster.apiFetch(as, url_, { method, body }),
    folder: async (parentId, name) => { const d = await call('POST', '/api/v1/storage/folders', { parentId, name }); return d.node || d; },
    async upload(parentId, fileName, content) {
      const form = new FormData();
      if (parentId) form.append('parentId', parentId);
      form.append('fileName', fileName);
      form.append('conflictPolicy', 'version');
      form.append('file', new Blob([content]), 'conteudo');
      const res = await cluster.apiFetch(token, '/api/v1/storage/upload', { method: 'POST', body: form });
      assert(res.ok, `upload ${fileName}: ${res.status} ${res.text}`);
      return res.data.node || res.data.file || res.data;
    },
    children: async (parentId = null) => (await call('GET', `/api/v1/storage/nodes?parentId=${parentId ?? 'null'}`)).items,
    names: async (parentId = null) => (await api.children(parentId)).map((n) => n.name).sort(),
    find: async (parentId, name) => (await api.children(parentId)).find((n) => n.name === name) || null,
    rename: (id, name) => call('PATCH', `/api/v1/storage/nodes/${id}`, { name }),
    remove: (id) => call('DELETE', `/api/v1/storage/nodes/${id}`),
    /** Arquivos que o armazenamento guarda com esse nome: o principal e as versões. */
    storedCopies: (name) => fs.readdirSync(agent.rootDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(name)).map((e) => path.join(e.parentPath ?? e.path, e.name)),
    trash: async () => (await call('GET', '/api/v1/storage/trash', undefined, owner)).items.map((n) => n.name).sort(),
  };

  const devices = async () => (await call('GET', '/api/v1/auth/sync-devices')).devices;

  const newDevice = async () => {
    const reg = await cluster.apiFetch(token, '/api/v1/auth/sync-devices', { method: 'POST', body: { name: `E2E ${group}`, platform: 'windows' } });
    assert(reg.status === 201, `registro do computador: ${reg.status} ${reg.text}`);
    return reg.data;
  };

  // ---------------------------------------------------------------------------
  // O cliente
  // ---------------------------------------------------------------------------
  let log = '';
  const cli = (command, args = [], env = {}) => exec(exe, [command, ...common, ...args], { env });
  const client = {
    proc: null,
    state: null,
    events: [],
    device: null,
    async connect(args = []) {
      client.device = await newDevice();
      return cli('connect', ['--server', `http://127.0.0.1:${cable.port}`, '--root', root, '--name', `Nexus Vault E2E ${tag}`, ...args], {
        NEXUS_SYNC_REFRESH_TOKEN: client.device.refreshToken,
      });
    },
    start(args = []) {
      client.state = null;
      const p = spawn(exe, ['run', ...common, '--events', '--no-auto-pause', ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      client.proc = p;
      let pending = '';
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (d) => {
        pending += d;
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          const e = JSON.parse(line); // saída que não é JSON derruba o teste: o agente também leria errado
          if (e.event === 'state') client.state = e;
          else client.events.push(e);
        }
      });
      p.stderr.on('data', (d) => { log += d; });
      p.exited = new Promise((resolve) => p.once('exit', (code) => resolve(code)));
    },
    send: (line) => client.proc.stdin.write(`${line}\n`),
    running: () => Boolean(client.proc) && client.proc.exitCode === null && client.proc.signalCode === null,
    async exit(timeoutMs = 15_000) {
      return Promise.race([client.proc.exited, sleep(timeoutMs).then(() => 'não terminou')]);
    },
    async stop() {
      if (!client.running()) return client.proc?.exitCode ?? null;
      client.send('stop');
      const code = await client.exit();
      if (code === 'não terminou') client.proc.kill();
      return code;
    },
    async kill() {
      client.proc.kill('SIGKILL');
      await client.proc.exited;
    },
    until: (state, timeoutMs) => waitFor(`estado "${state}" (está "${client.state?.state}")`, () => client.state?.state === state, timeoutMs),
    notices: (title) => client.events.filter((e) => e.event === 'notify' && e.title === title),
    activity: (kind, file) => client.events.some((e) => e.event === 'activity' && e.kind === kind && path.basename(e.path) === file),
    /** Este computador como o painel da empresa o vê. */
    onPanel: async () => (await devices()).find((d) => d.id === client.device.deviceId),
    config: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')),
    log: () => { try { return fs.readFileSync(path.join(dataDir, 'sync.log'), 'utf8'); } catch { return ''; } },
  };

  const P = (...parts) => path.join(root, ...parts);
  const lab = {
    group, tag, work, root, dataDir, common, cluster, cable, owner, user: { email, password, token }, api, client, cli, devices, P,
    async step(name, fn) {
      const started = Date.now();
      try {
        await fn();
        results.push({ name, ok: true, ms: Date.now() - started });
        console.log(`  ✔ ${name} (${Date.now() - started} ms)`);
      } catch (err) {
        results.push({ name, ok: false, error: err.message });
        const tail = client.log().trim().split('\n').slice(-14).map((l) => `      | ${l}`).join('\n');
        console.log(`  ✘ ${name}: ${err.message}\n${tail}`);
      }
    },
    /** Conecta, liga e espera a primeira sincronização. */
    async ready() {
      const r = await client.connect();
      assert(r.code === 0, `connect ${r.code}: ${r.out}`);
      client.start();
      await client.until('up_to_date', 30_000);
    },
    async close() {
      cable.plug();
      cable.chunkDelayMs = 0;
      await client.stop().catch(() => {});
      const kept = client.log();
      // Limpeza: nada fica registrado nem gravado fora da pasta temporária
      if (fs.existsSync(path.join(dataDir, 'config.json'))) {
        const r = await cli('disconnect', ['--delete-local']);
        if (r.code !== 0 || fs.existsSync(root)) console.log(`  limpeza: ${r.code} ${r.out}`);
      }
      const logFile = path.join(os.tmpdir(), `nvs-e2e-${group}-${tag}.log`);
      fs.writeFileSync(logFile, `${kept}\n${log}`);
      try {
        fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      } catch (err) {
        console.log(`  limpeza: ${work} não foi apagada: ${err.message}`);
      }
      cable.close();
      await agent.stop().catch(() => {});
      await cluster.stop().catch(() => {});
      const failed = results.filter((r) => !r.ok).length;
      console.log(`@@ ${JSON.stringify({ group, total: results.length, failed, log: logFile })}`);
      process.exit(failed ? 1 : 0);
    },
  };
  return lab;
}

/** Roda os cenários de um grupo; erro fora de um cenário também conta como falha. */
export async function runGroup(group, scenarios) {
  const lab = await openLab(group);
  try {
    await scenarios(lab);
  } catch (err) {
    await lab.step('preparação do grupo', async () => { throw err; });
  }
  await lab.close();
}
