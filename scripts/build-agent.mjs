// scripts/build-agent.mjs
// -----------------------------------------------------------------------------
// Gera o distribuivel do agente Windows em public/downloads:
//   NexusAgent.exe            compilado de src/agent/windows/NexusAgent.cs
//   NexusAgent.zip            NexusAgent.exe + NexusVaultSync.exe (pasta do Nexus Vault no
//                             Explorer) + coletor NexusAgent.ps1 (sem token) + LEIA-ME
//   NexusAgent.manifest.json  versao + SHA-256 de cada um (o agente 3.6+ so aplica
//                             atualizacao remota com o hash conferido)
// O SHA-256 do NexusVaultSync.exe vai gravado DENTRO do NexusAgent.exe: o agente so
// roda exatamente aquele arquivo. Por isso ele e compilado e assinado primeiro. O hash
// tambem vai para src/agent/windows/vault-sync.json (instalador .ps1 do painel).
// O projeto e a chave de API do Firebase vem do .env (VITE_FIREBASE_*); a chave
// de API web e publica (ja vai no bundle do site). O token da empresa nunca
// entra no pacote: ele vem no config.json baixado pelo admin no painel.
//
// ASSINATURA DIGITAL (Authenticode) - resolve o "Parte deste aplicativo foi
// bloqueado" do Smart App Control / SmartScreen / antivirus. Configure UMA opcao:
//   NEXUS_SIGN_PFX=C:\certs\codesign.pfx  NEXUS_SIGN_PFX_PASSWORD=...
//   NEXUS_SIGN_CERT_SHA1=<impressao digital de um certificado no repositorio>
//   NEXUS_SIGN_DLIB=<Azure.CodeSigning.Dlib.dll> NEXUS_SIGN_METADATA=<metadata.json>
//     (Azure Trusted Signing / Artifact Signing)
// Opcionais: NEXUS_SIGNTOOL (caminho do signtool.exe), NEXUS_SIGN_TIMESTAMP_URL,
//   NEXUS_REQUIRE_SIGNING=1 (falha o build se nao houver assinatura).
//
//   npm run build:agent        (Windows: csc.exe do .NET Framework 4.x para o agente e
//                              SDK do .NET 8+ para o NexusVaultSync; NEXUS_DOTNET aponta
//                              outro dotnet.exe. Nada e baixado durante a compilacao)
// -----------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = join(root, 'public', 'downloads');

const readEnv = () => {
  const env = {};
  for (const name of ['.env', '.env.local', '.env.production']) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (match) env[match[1]] = match[2].replace(/^["']|["']$/g, '');
    }
  }
  return { ...env, ...process.env };
};

const env = readEnv();
const projectId = env.VITE_FIREBASE_PROJECT_ID;
const apiKey = env.VITE_FIREBASE_API_KEY;
const relayBase = (env.VITE_API_GATEWAY_URL || 'https://itam-api-164-152-195-199.sslip.io').trim().replace(/\/+$/, '');
if (!projectId || !apiKey) throw new Error('Defina VITE_FIREBASE_PROJECT_ID e VITE_FIREBASE_API_KEY no .env.');

const agentVersion = readFileSync(join(root, 'src/utils/agentInventory.js'), 'utf8').match(/AGENT_VERSION = '([^']+)'/)?.[1];
if (!agentVersion) throw new Error('AGENT_VERSION nao encontrado em src/utils/agentInventory.js.');
const sourceVersion = readFileSync(join(root, 'src/agent/windows/NexusAgent.cs'), 'utf8').match(/public const string Version = "([^"]+)"/)?.[1];
if (sourceVersion !== agentVersion) {
  throw new Error(`Versao divergente: AGENT_VERSION=${agentVersion} e NexusAgent.cs=${sourceVersion}.`);
}

// split/join como em agentScripts.js: o codigo tem "$$" que o replace() interpretaria.
const fill = (template, values) =>
  Object.entries(values).reduce((code, [key, value]) => code.split(`__${key}__`).join(String(value)), template);
const crlf = (code) => code.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const csc = [
  join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
].find(existsSync);
if (!csc) throw new Error('csc.exe do .NET Framework 4.x nao encontrado (o build do agente roda no Windows).');

const dotnet = [
  env.NEXUS_DOTNET,
  join(process.env.LOCALAPPDATA || '', 'Microsoft', 'dotnet', 'dotnet.exe'),
  join(process.env.ProgramFiles || 'C:\\Program Files', 'dotnet', 'dotnet.exe'),
].find((file) => file && existsSync(file) && /^([89]|\d{2})\./m.test(execFileSync(file, ['--list-sdks'], { encoding: 'utf8' })));
if (!dotnet) throw new Error('SDK do .NET 8 ou mais novo nao encontrado (compila o NexusVaultSync.exe): instale por https://dot.net ou defina NEXUS_DOTNET.');

const vaultSyncProject = join(root, 'src/agent/windows/NexusVaultSync/NexusVaultSync/NexusVaultSync.csproj');
const vaultSyncVersion = readFileSync(vaultSyncProject, 'utf8').match(/<Version>([^<]+)<\/Version>/)?.[1];

// --- Assinatura Authenticode ---------------------------------------------------
const findSigntool = () => {
  if (env.NEXUS_SIGNTOOL && existsSync(env.NEXUS_SIGNTOOL)) return env.NEXUS_SIGNTOOL;
  const kits = join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  if (!existsSync(kits)) return null;
  const versions = readdirSync(kits).filter((d) => /^10\./.test(d)).sort().reverse();
  for (const v of versions) {
    const candidate = join(kits, v, 'x64', 'signtool.exe');
    if (existsSync(candidate)) return candidate;
  }
  return null;
};

const signingArgs = () => {
  if (env.NEXUS_SIGN_DLIB && env.NEXUS_SIGN_METADATA) {
    return { mode: 'Azure Trusted Signing', args: ['/dlib', env.NEXUS_SIGN_DLIB, '/dmdf', env.NEXUS_SIGN_METADATA],
      timestamp: env.NEXUS_SIGN_TIMESTAMP_URL || 'http://timestamp.acs.microsoft.com' };
  }
  if (env.NEXUS_SIGN_PFX) {
    if (!existsSync(env.NEXUS_SIGN_PFX)) throw new Error(`NEXUS_SIGN_PFX nao encontrado: ${env.NEXUS_SIGN_PFX}`);
    const args = ['/f', env.NEXUS_SIGN_PFX];
    if (env.NEXUS_SIGN_PFX_PASSWORD) args.push('/p', env.NEXUS_SIGN_PFX_PASSWORD);
    return { mode: 'PFX', args, timestamp: env.NEXUS_SIGN_TIMESTAMP_URL || 'http://timestamp.digicert.com' };
  }
  if (env.NEXUS_SIGN_CERT_SHA1) {
    return { mode: 'repositorio de certificados', args: ['/sha1', env.NEXUS_SIGN_CERT_SHA1],
      timestamp: env.NEXUS_SIGN_TIMESTAMP_URL || 'http://timestamp.digicert.com' };
  }
  return null;
};

const signing = signingArgs();
const signtool = signing ? findSigntool() : null;
if (signing && !signtool) throw new Error('signtool.exe nao encontrado: instale o Windows SDK ou defina NEXUS_SIGNTOOL.');
if (!signing && env.NEXUS_REQUIRE_SIGNING === '1') {
  throw new Error('NEXUS_REQUIRE_SIGNING=1 mas nenhuma assinatura configurada (NEXUS_SIGN_PFX, NEXUS_SIGN_CERT_SHA1 ou NEXUS_SIGN_DLIB).');
}

const sign = (file, description = 'Nexus ITAM Agent') => {
  if (!signing) return false;
  execFileSync(signtool, [
    'sign', '/fd', 'SHA256', '/tr', signing.timestamp, '/td', 'SHA256',
    '/d', description, ...signing.args, file,
  ], { stdio: 'inherit' });
  execFileSync(signtool, ['verify', '/pa', file], { stdio: 'inherit' });
  return true;
};

const work = mkdtempSync(join(tmpdir(), 'nexus-agent-'));
try {
  // RestoreSources numa pasta vazia: o projeto nao usa pacotes e nada vem da internet
  execFileSync(dotnet, ['build', vaultSyncProject, '-c', 'Release', '-o', join(work, 'sync'), '--nologo', '-v', 'q', `-p:RestoreSources=${work}`],
    { stdio: 'inherit', env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' } });
  const vaultSync = join(work, 'sync', 'NexusVaultSync.exe');
  sign(vaultSync, 'Nexus Vault');
  const vaultSyncBytes = readFileSync(vaultSync);

  const source = join(work, 'NexusAgent.cs');
  writeFileSync(source, fill(readFileSync(join(root, 'src/agent/windows/NexusAgent.cs'), 'utf8'), {
    PROJECT_ID: projectId, API_KEY: apiKey, RELAY_BASE: relayBase, VAULT_ENGINE_SHA256: sha256(vaultSyncBytes),
  }));

  mkdirSync(out, { recursive: true });
  const exe = join(out, 'NexusAgent.exe');
  const refs = ['System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll',
    'System.Management.dll', 'System.Security.dll', 'System.ServiceProcess.dll',
    'System.IO.Compression.dll', 'System.IO.Compression.FileSystem.dll'].map((r) => `/r:${r}`);
  execFileSync(csc, ['/nologo', '/target:winexe', '/optimize+', '/warnaserror+', `/out:${exe}`, ...refs, source], { stdio: 'inherit' });
  const exeSigned = sign(exe);

  // Espelha binario compilado para services/shared/assets para empacotamento dinamico com config.json por tenant/ativo
  const sharedAssetsDir = join(root, 'services', 'shared', 'assets');
  mkdirSync(sharedAssetsDir, { recursive: true });
  const exeBytes = readFileSync(exe);
  writeFileSync(join(sharedAssetsDir, 'NexusAgent.exe'), exeBytes);
  writeFileSync(join(sharedAssetsDir, 'NexusVaultSync.exe'), vaultSyncBytes);

  const collector = fill(readFileSync(join(root, 'src/agent/windows/nexus-agent.ps1'), 'utf8'), {
    AGENT_VERSION: agentVersion,
    PROJECT_ID: projectId,
    API_KEY: apiKey,
    TENANT_ID: '',
    AGENT_TOKEN: '',
    FIRESTORE_BASE: 'https://firestore.googleapis.com/v1',
  });
  const collectorPath = join(work, 'NexusAgent.ps1');
  writeFileSync(collectorPath, `\uFEFF${crlf(collector)}`);
  sign(collectorPath);
  writeFileSync(join(sharedAssetsDir, 'NexusAgent.ps1'), readFileSync(collectorPath));
  writeFileSync(join(work, 'LEIA-ME.txt'), crlf(`Nexus ITAM - Agente Windows ${agentVersion}

1. Extraia esta pasta inteira (o NexusVaultSync.exe fica ao lado do
   NexusAgent.exe) e coloque nela o config.json baixado no painel
   (Agente ITAM > Instalar > "Baixar NexusAgent (.ZIP) + config.json").
   (Para usar apenas o Nexus Vault no PC, basta extrair e abrir o
    NexusAgent.exe uma vez.)
2. Abra o NexusAgent.exe e clique em "Conectar este computador".
   O Windows pede permissao de administrador.
3. Pronto: o servico "Nexus ITAM Agent" fica rodando e o icone aparece ao lado
   do relogio.

Nexus Vault no Explorer: no portal, em Nexus Vault, clique em "Conectar este
computador". Os arquivos do cofre aparecem numa pasta comum do Windows, so
ocupam espaco depois de abertos, e o que for salvo nela vai para o cofre.

Seguranca: cada comando, acesso remoto e atualizacao fica registrado no
Visualizador de Eventos (Logs do Windows > Aplicativo, origem "Nexus ITAM Agent").
A TI pode travar recursos localmente por GPO em
HKLM\\SOFTWARE\\Policies\\NexusITAM (DisableRemoteCommands, DisableRemoteShell,
DisableRemoteAccess, RequireConsent, DisableAgentUpdate, DisableKeepAwake,
DisableAccessControl, DisableVaultSync).

Para remover: NexusAgent.exe --uninstall (como administrador) ou o script
"Desinstalar" do painel.
`));

  const zip = join(out, 'NexusAgent.zip');
  rmSync(zip, { force: true });
  execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${exe}','${vaultSync}','${collectorPath}','${join(work, 'LEIA-ME.txt')}' -DestinationPath '${zip}' -CompressionLevel Optimal`,
  ], { stdio: 'inherit' });

  const vaultSyncInfo = { version: vaultSyncVersion, sha256: sha256(vaultSyncBytes), size: vaultSyncBytes.length };
  writeFileSync(join(root, 'src/agent/windows/vault-sync.json'), `${JSON.stringify(vaultSyncInfo, null, 2)}\n`);

  const manifest = {
    version: agentVersion,
    sha256: sha256(exeBytes),
    ps1Sha256: sha256(readFileSync(collectorPath)),
    vaultSync: vaultSyncInfo,
    signed: exeSigned,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(join(out, 'NexusAgent.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(sharedAssetsDir, 'NexusAgent.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(`NexusAgent ${agentVersion} (${projectId}) -> ${zip}`);
  console.log(`  NexusVaultSync ${vaultSyncVersion}: ${vaultSyncBytes.length} bytes, SHA-256 ${manifest.vaultSync.sha256}`);
  console.log(`  SHA-256 ${manifest.sha256} | assinatura: ${exeSigned ? `sim (${signing.mode})` : 'NAO - o Smart App Control/SmartScreen vai bloquear'}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
