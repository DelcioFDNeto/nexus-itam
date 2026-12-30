// src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs
// =============================================================================
// Testes ponta a ponta do NexusVaultSync no Windows real (Cloud Files API).
// Cada grupo sobe a própria malha local e uma raiz de sincronização TEMPORÁRIA,
// usa a pasta como a pessoa e os programas usariam e confere o cofre. No fim,
// nada fica registrado nem gravado fora da pasta temporária.
//
// Uso: node src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs [grupo...] [--office] [--jobs 3]
//   --office  inclui Word e Excel de verdade (precisam estar instalados)
// Requer: build Debug do NexusVaultSync (ou NVS_EXE com o caminho de outro executável)
// e services/node_modules instalado.
// =============================================================================

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const jobsAt = args.indexOf('--jobs');
const jobs = jobsAt >= 0 ? Math.max(1, Number(args.splice(jobsAt, 2)[1])) : 3;
const all = ['office', 'agente', 'programas', 'vida', 'basico', 'conta']; // os mais longos primeiro
const wanted = args.filter((a) => !a.startsWith('--'));
const queue = wanted.length ? wanted : all.filter((g) => g !== 'office' || args.includes('--office'));
const unknown = queue.filter((g) => !all.includes(g));
if (unknown.length) {
  console.error(`Grupo desconhecido: ${unknown.join(', ')}. Existem: ${all.join(', ')}`);
  process.exit(2);
}

const started = Date.now();
const totals = [];

function runGroup(group) {
  return new Promise((resolve) => {
    // O servidor de teste e quem abre os arquivos são o mesmo processo: com as 4 threads
    // de disco padrão do Node, 4 aberturas ao mesmo tempo travariam o próprio servidor
    const env = { ...process.env, UV_THREADPOOL_SIZE: '32' };
    const child = spawn(process.execPath, [path.join(here, `${group}.mjs`)], { windowsHide: true, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.once('exit', (code) => {
      const lines = out.split('\n');
      const summary = lines.find((l) => l.startsWith('@@ '));
      console.log(`\n${group}\n${lines.filter((l) => l && !l.startsWith('@@ ')).join('\n')}`);
      totals.push(summary ? JSON.parse(summary.slice(3)) : { group, total: 1, failed: 1, log: `terminou com ${code} sem resumo` });
      resolve();
    });
  });
}

const pending = [...queue];
await Promise.all(Array.from({ length: jobs }, async () => {
  while (pending.length) await runGroup(pending.shift());
}));

const total = totals.reduce((n, t) => n + t.total, 0);
const failed = totals.reduce((n, t) => n + t.failed, 0);
console.log(`\n${total - failed}/${total} cenários ok em ${Math.round((Date.now() - started) / 1000)} s`);
for (const t of totals) console.log(`  ${t.group}: ${t.total - t.failed}/${t.total}  log: ${t.log}`);
process.exit(failed ? 1 : 0);
