// src/utils/agentScripts.js
// -----------------------------------------------------------------------------
// Monta os scripts e pacotes instaladores do Agente ITAM (incluindo o executavel
// nativo NexusAgent.exe com Acesso Remoto e RMM no Windows) a partir de src/agent/.
//
// Windows instalado (3.1): o token da empresa vai so para o config.json, que o
// NexusAgent.exe usa UMA vez para matricular a maquina e depois apaga. O coletor
// PowerShell instalado nao carrega token. Scripts de coleta unica (Windows,
// Linux, macOS) seguem com o token embutido: eles enviam sozinhos.
// -----------------------------------------------------------------------------
import windowsAgent from '../agent/windows/nexus-agent.ps1?raw';
import windowsInstaller from '../agent/windows/install.ps1?raw';
import windowsAgentCs from '../agent/windows/NexusAgent.cs?raw';
import linuxAgent from '../agent/linux/nexus-agent.sh?raw';
import linuxInstaller from '../agent/linux/install.sh?raw';
import macAgent from '../agent/mac/nexus-agent.sh?raw';
import macInstaller from '../agent/mac/install.sh?raw';
import vaultSync from '../agent/windows/vault-sync.json';
import { AGENT_VERSION } from './agentInventory';

export const AGENT_TARGETS = {
  windows: { label: 'Windows', ext: '.ps1' },
  linux: { label: 'Linux', ext: '.sh' },
  mac: { label: 'macOS', ext: '.sh' },
};

export const AGENT_MODES = {
  service: 'Instalar Agente + NexusDesk (.exe)',
  portable: 'Coleta única (Inventário)',
  uninstall: 'Desinstalar',
};

export const DEFAULT_FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
export const DEFAULT_RELAY_BASE = 'https://itam-api-164-152-195-199.sslip.io';
export const DEFAULT_DOWNLOAD_BASE = 'https://itam-nexus.web.app';

// O valor vai para dentro de aspas no script: so caracteres inofensivos.
const SAFE_VALUE = /^[A-Za-z0-9_.:-]+$/;
const SAFE_URL = /^https?:\/\/[A-Za-z0-9_.:/-]+$/;

const assertSafe = (name, value, pattern = SAFE_VALUE) => {
  if (!pattern.test(String(value ?? ''))) {
    throw new Error(`Parâmetro inválido para o script do agente: ${name}.`);
  }
};

const lf = (code) => code.replace(/\r\n/g, '\n');
const crlf = (code) => lf(code).replace(/\n/g, '\r\n');

// split/join e nao replace(): o codigo tem "$$" e "$'", que o replace() com string interpretaria.
const fill = (template, values) =>
  Object.entries(values).reduce((code, [key, value]) => code.split(`__${key}__`).join(String(value)), template);

const toBase64Utf8 = (value) => {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

const UNINSTALL = {
  windows: `#Requires -RunAsAdministrator
# Nexus ITAM - remove o agente deste computador. O NexusAgent.exe 3.1 tambem
# cancela a matricula da maquina: ela deixa de ter acesso a empresa na hora.
$dir = Join-Path $env:ProgramData 'NexusITAM'
$exe = Join-Path $dir 'NexusAgent.exe'
if (Test-Path $exe) { Start-Process -FilePath $exe -ArgumentList '--uninstall' -Wait -WindowStyle Hidden }
Stop-Service -Name 'NexusITAMAgent' -Force -ErrorAction SilentlyContinue
& sc.exe delete NexusITAMAgent | Out-Null
Get-Process -Name 'NexusAgent', 'NexusVaultSync' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'NexusITAM_AgentSync' -Confirm:$false -ErrorAction SilentlyContinue
Remove-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'NexusITAMAgent' -ErrorAction SilentlyContinue
$pubDesk = [Environment]::GetFolderPath('CommonDesktopDirectory')
if ($pubDesk) {
  foreach ($name in @('Nexus ITAM - Suporte.lnk', 'Nexus ITAM - Suporte e Agente.lnk')) { Remove-Item -Path (Join-Path $pubDesk $name) -Force -ErrorAction SilentlyContinue }
}
Start-Sleep -Seconds 4
Remove-Item -Path $dir -Recurse -Force -ErrorAction SilentlyContinue
Write-Host 'Agente Nexus ITAM removido.'
`,
  linux: `#!/usr/bin/env bash
# Nexus ITAM - remove o agente deste computador (rode com sudo)
rm -f /etc/cron.d/nexus-itam
rm -rf /opt/nexus-itam
echo 'Agente Nexus ITAM removido.'
`,
  mac: `#!/bin/bash
# Nexus ITAM - remove o agente deste computador (rode com sudo)
launchctl bootout system /Library/LaunchDaemons/com.nexusitam.agent.plist 2>/dev/null || true
rm -f /Library/LaunchDaemons/com.nexusitam.agent.plist
rm -rf /usr/local/nexus-itam
echo 'Agente Nexus ITAM removido.'
`,
};

/**
 * @param {{ os: 'windows'|'linux'|'mac', mode: 'portable'|'service'|'uninstall',
 *           projectId: string, apiKey: string, tenantId: string, agentToken: string,
 *           firestoreBase?: string }} options
 * @returns {{ content: string, filename: string, mime: string }}
 */
export const buildAgentScript = ({
  os = 'windows',
  mode = 'portable',
  projectId,
  apiKey,
  tenantId,
  agentToken,
  firestoreBase = DEFAULT_FIRESTORE_BASE,
  relayBase = DEFAULT_RELAY_BASE,
}) => {
  const target = AGENT_TARGETS[os];
  if (!target) throw new Error(`Sistema não suportado: ${os}.`);
  if (!AGENT_MODES[mode]) throw new Error(`Modo não suportado: ${mode}.`);
  const filename = `nexus-agente-${os}-${mode === 'portable' ? 'coleta' : mode === 'service' ? 'instalar' : 'remover'}${target.ext}`;
  const finish = (code) => ({
    // BOM: o PowerShell 5.1 le .ps1 sem BOM como ANSI.
    content: os === 'windows' ? `\uFEFF${crlf(code)}` : lf(code),
    filename,
    mime: 'text/plain;charset=utf-8',
  });

  if (mode === 'uninstall') return finish(UNINSTALL[os]);

  assertSafe('projectId', projectId);
  assertSafe('apiKey', apiKey);
  assertSafe('tenantId', tenantId);
  assertSafe('token', agentToken);
  assertSafe('endpoint', firestoreBase, SAFE_URL);
  const cleanRelay = String(relayBase || DEFAULT_RELAY_BASE).trim().replace(/\/+$/, '');
  assertSafe('relayBase', cleanRelay, SAFE_URL);

  const values = { AGENT_VERSION, PROJECT_ID: projectId, API_KEY: apiKey, TENANT_ID: tenantId, AGENT_TOKEN: agentToken, FIRESTORE_BASE: firestoreBase.replace(/\/+$/, '') };
  const agent = fill({ windows: windowsAgent, linux: linuxAgent, mac: macAgent }[os], values);
  if (mode === 'portable') return finish(agent);

  if (os === 'windows') {
    // Coletor instalado: so coleta (-OutFile) para o NexusAgent.exe enviar.
    const collector = fill(windowsAgent, { ...values, TENANT_ID: '', AGENT_TOKEN: '' });
    return finish(fill(windowsInstaller, {
      AGENT_VERSION,
      PROJECT_ID: projectId,
      API_KEY: apiKey,
      TENANT_ID: tenantId,
      AGENT_TOKEN: agentToken,
      RELAY_BASE: cleanRelay,
      AGENT_CODE_BASE64: toBase64Utf8(crlf(collector)),
      AGENT_CS_BASE64: toBase64Utf8(crlf(buildAgentSource({ projectId, apiKey, relayBase: cleanRelay }))),
    }));
  }
  const installer = os === 'linux' ? linuxInstaller : macInstaller;
  return finish(fill(installer, { AGENT_VERSION, AGENT_CODE: lf(agent).trimEnd() }));
};

/**
 * Gera um instalador Windows .cmd de clique duplo (1-Clique) leve e auditavel:
 *  - Sem Base64 gigante na linha de comando (evita o limite de 8.191 chars do cmd.exe
 *    e reducao drastica de falsos positivos em antivirus);
 *  - Solicita elevacao UAC automaticamente preservando caminhos com espacos/(1)/acentos;
 *  - Baixa o pacote oficial NexusAgent.zip + NexusAgent.manifest.json e valida o SHA-256;
 *  - Grava config.json, executa NexusAgent.exe --install --quiet, valida o servico
 *    e exibe erros reais (incluindo log ou bloqueio do Smart App Control) com pausa.
 */
export const buildWindowsCmdInstaller = ({
  projectId,
  apiKey,
  tenantId,
  agentToken,
  relayBase = DEFAULT_RELAY_BASE,
  downloadBaseUrl = DEFAULT_DOWNLOAD_BASE,
}) => {
  assertSafe('projectId', projectId);
  assertSafe('apiKey', apiKey);
  assertSafe('tenantId', tenantId);
  assertSafe('token', agentToken);
  const cleanRelay = String(relayBase || DEFAULT_RELAY_BASE).trim().replace(/\/+$/, '');
  assertSafe('relayBase', cleanRelay, SAFE_URL);
  const rawBase = String(downloadBaseUrl || DEFAULT_DOWNLOAD_BASE).trim().replace(/\/+$/, '');
  const cleanDownloadBase = /^https:\/\/(?!localhost\b|127\.0\.0\.1\b)/i.test(rawBase)
    ? rawBase
    : DEFAULT_DOWNLOAD_BASE;
  assertSafe('downloadBaseUrl', cleanDownloadBase, SAFE_URL);

  const cmd = crlf(`@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
title Instalador Nexus ITAM v${AGENT_VERSION} - Agente e Acesso Remoto
echo ============================================================================
echo   NEXUS ITAM v${AGENT_VERSION} - Instalador 1-Clique (NexusAgent + NexusDesk)
echo ============================================================================
echo.

net session >nul 2>&1
if %errorlevel% equ 0 goto :NEXUS_ADMIN

echo Solicitando permissao de Administrador (UAC)...
set "NEXUS_CMD=%~f0"
powershell.exe -NoProfile -Command "$q = [char]34; $f = $env:NEXUS_CMD; try { $p = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /c ' + $q + 'call ' + $q + $f + $q + $q) -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { Write-Host ('[ERRO] Elevacao UAC cancelada ou bloqueada: ' + $_.Exception.Message); exit 1223 }"
set "UAC_EXIT=%errorlevel%"
if %UAC_EXIT% equ 1223 goto :NEXUS_UAC_FAIL
exit /b %UAC_EXIT%

:NEXUS_UAC_FAIL
echo.
echo [ERRO] Nao foi possivel obter permissao de Administrador (codigo %UAC_EXIT%).
echo Clique com o botao direito no arquivo e escolha "Executar como administrador".
pause
exit /b 1

:NEXUS_ADMIN
set "NEXUS_CMD=%~f0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$lines = @(Get-Content -LiteralPath $env:NEXUS_CMD -Encoding UTF8); $i = [Array]::IndexOf($lines, '#__NEXUS_PS1_START__'); if ($i -lt 0) { Write-Host '[ERRO] Bloco do instalador nao encontrado.'; exit 2 }; $code = ($lines[($i + 1)..($lines.Length - 1)] -join [Environment]::NewLine); & ([ScriptBlock]::Create($code))"
set "NEXUS_EXIT=%errorlevel%"
echo.
if %NEXUS_EXIT% neq 0 goto :NEXUS_FAIL
echo Instalacao concluida! O servico NexusITAMAgent e o icone na bandeja estao ativos.
timeout /t 6
exit /b 0

:NEXUS_FAIL
echo [FALHA] A instalacao falhou (codigo %NEXUS_EXIT%). Confira os detalhes acima.
pause
exit /b %NEXUS_EXIT%
#__NEXUS_PS1_START__
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ProjectId       = '${projectId}'
$ApiKey          = '${apiKey}'
$TenantId        = '${tenantId}'
$AgentToken      = '${agentToken}'
$RelayBase       = '${cleanRelay}'
$DownloadBaseUrl = '${cleanDownloadBase}'

$InstallDir = Join-Path $env:ProgramData 'NexusITAM'
$ExePath    = Join-Path $InstallDir 'NexusAgent.exe'
$SyncPath   = Join-Path $InstallDir 'NexusVaultSync.exe'
$ScriptPath = Join-Path $InstallDir 'NexusAgent.ps1'
$ConfigPath = Join-Path $InstallDir 'config.json'
$LogPath    = Join-Path $InstallDir 'logs\\install.log'
$Utf8NoBom  = New-Object System.Text.UTF8Encoding($false)
$StageDir   = Join-Path $env:TEMP ('NexusSetup_' + [Guid]::NewGuid().ToString('N'))

function Show-InstallLog {
  if (Test-Path $LogPath) {
    Write-Host '--- Ultimas linhas de install.log ---'
    Get-Content -LiteralPath $LogPath -Tail 12 | ForEach-Object { Write-Host ('  ' + $_) }
  }
}

function Clear-TokenFromConfig([System.Collections.IDictionary]$cfgObj) {
  try {
    $cfgObj['agentToken'] = ''
    [System.IO.File]::WriteAllText($ConfigPath, ($cfgObj | ConvertTo-Json), $Utf8NoBom)
  } catch { }
}

try {
  New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
  $manifestUrl = $DownloadBaseUrl + '/downloads/NexusAgent.manifest.json'
  $zipUrl      = $DownloadBaseUrl + '/downloads/NexusAgent.zip'
  $zipPath     = Join-Path $StageDir 'NexusAgent.zip'
  $extractDir  = Join-Path $StageDir 'pkg'

  Write-Host ('[1/5] Consultando manifesto oficial em ' + $manifestUrl + ' ...')
  $manifest = Invoke-RestMethod -Uri $manifestUrl -UseBasicParsing -TimeoutSec 30
  if (-not $manifest -or -not $manifest.sha256) {
    throw 'Manifesto do pacote invalido ou sem SHA-256.'
  }

  Write-Host ('[2/5] Baixando NexusAgent v' + $manifest.version + ' ...')
  Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 90

  Write-Host '[3/5] Extraindo e verificando integridade SHA-256...'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)

  $stageExe = Join-Path $extractDir 'NexusAgent.exe'
  $stagePs1 = Join-Path $extractDir 'NexusAgent.ps1'
  $stageSync = Join-Path $extractDir 'NexusVaultSync.exe'
  if (-not (Test-Path $stageExe)) {
    throw 'NexusAgent.exe nao encontrado dentro do pacote baixado.'
  }

  $exeHash = (Get-FileHash -LiteralPath $stageExe -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($exeHash -ne ([string]$manifest.sha256).ToLowerInvariant()) {
    throw ('SHA-256 divergente no NexusAgent.exe (esperado ' + $manifest.sha256 + ', obtido ' + $exeHash + ').')
  }
  if ($manifest.ps1Sha256 -and (Test-Path $stagePs1)) {
    $ps1Hash = (Get-FileHash -LiteralPath $stagePs1 -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ps1Hash -ne ([string]$manifest.ps1Sha256).ToLowerInvariant()) {
      throw ('SHA-256 divergente no NexusAgent.ps1 (esperado ' + $manifest.ps1Sha256 + ', obtido ' + $ps1Hash + ').')
    }
  }
  if ($manifest.vaultSync -and (Test-Path $stageSync)) {
    $syncHash = (Get-FileHash -LiteralPath $stageSync -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($syncHash -ne ([string]$manifest.vaultSync.sha256).ToLowerInvariant()) {
      throw ('SHA-256 divergente no NexusVaultSync.exe (esperado ' + $manifest.vaultSync.sha256 + ', obtido ' + $syncHash + ').')
    }
  }
  Unblock-File -LiteralPath $stageExe -ErrorAction SilentlyContinue
  if (Test-Path $stagePs1) { Unblock-File -LiteralPath $stagePs1 -ErrorAction SilentlyContinue }

  Write-Host '[4/5] Preparando C:\\ProgramData\\NexusITAM e gravando configuracao...'
  Stop-Service -Name 'NexusITAMAgent' -Force -ErrorAction SilentlyContinue
  Get-Process -Name 'NexusAgent' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

  $copied = $false
  for ($try = 1; $try -le 3; $try++) {
    try {
      Copy-Item -LiteralPath $stageExe -Destination $ExePath -Force
      if (Test-Path $stagePs1) { Copy-Item -LiteralPath $stagePs1 -Destination $ScriptPath -Force }
      $copied = $true
      break
    } catch {
      if ($try -eq 3) { throw }
      Start-Sleep -Seconds 1
    }
  }
  if (-not $copied) { throw 'Nao foi possivel copiar NexusAgent.exe para ProgramData.' }
  if (Test-Path $stageSync) {
    try {
      Copy-Item -LiteralPath $stageSync -Destination $SyncPath -Force
      Unblock-File -LiteralPath $SyncPath -ErrorAction SilentlyContinue
    } catch {
      Write-Host '  NexusVaultSync.exe em uso agora: o servico do agente conclui a troca sozinho.'
    }
  }
  Unblock-File -LiteralPath $ExePath -ErrorAction SilentlyContinue
  if (Test-Path $ScriptPath) { Unblock-File -LiteralPath $ScriptPath -ErrorAction SilentlyContinue }

  $patrimony = ''
  if (Test-Path $ConfigPath) {
    try { $patrimony = [string](Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json).patrimony } catch { }
  }
  $config = [ordered]@{
    projectId  = $ProjectId
    apiKey     = $ApiKey
    tenantId   = $TenantId
    agentToken = $AgentToken
    patrimony  = $patrimony
    relayBase  = $RelayBase
  }
  [System.IO.File]::WriteAllText($ConfigPath, ($config | ConvertTo-Json), $Utf8NoBom)

  Write-Host '[5/5] Matriculando maquina e instalando servico NexusITAMAgent...'
  try {
    $proc = Start-Process -FilePath $ExePath -ArgumentList '--install', '--quiet' -Wait -PassThru -WindowStyle Hidden
  } catch {
    Clear-TokenFromConfig $config
    Write-Host ('[ERRO] O Windows impediu a execucao do NexusAgent.exe: ' + $_.Exception.Message)
    Write-Host '       Se for bloqueio do Smart App Control / antivirus, assine o executavel com certificado digital ou libere C:\\ProgramData\\NexusITAM.'
    exit 4551
  }

  if ($proc.ExitCode -ne 0) {
    Clear-TokenFromConfig $config
    Write-Host ('[ERRO] NexusAgent.exe --install retornou codigo ' + $proc.ExitCode + '.')
    Show-InstallLog
    exit $proc.ExitCode
  }

  $svc = Get-Service -Name 'NexusITAMAgent' -ErrorAction SilentlyContinue
  if (-not $svc) {
    Write-Host '[ERRO] Servico NexusITAMAgent nao foi registrado apos a instalacao.'
    Show-InstallLog
    exit 5
  }
  if ($svc.Status -ne 'Running') {
    try { Start-Service -Name 'NexusITAMAgent' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1; $svc.Refresh() } catch { }
  }
  Write-Host ('[OK] Agente v' + $manifest.version + ' instalado! Servico NexusITAMAgent: ' + $svc.Status)
  Write-Host ('     Pasta: ' + $InstallDir + ' | Log: ' + $LogPath)
  exit 0
} catch {
  Write-Host ('[ERRO] ' + $_.Exception.Message)
  Show-InstallLog
  exit 1
} finally {
  Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
}
`);
  return {
    content: cmd,
    filename: 'nexus-agente-windows-instalar.cmd',
    mime: 'application/x-bat;charset=utf-8',
  };
};

/** Codigo-fonte C# do NexusAgent.exe com o projeto, chave de API e endpoint Relay VPS. */
export const buildAgentSource = ({ projectId, apiKey, relayBase = DEFAULT_RELAY_BASE }) => {
  assertSafe('projectId', projectId);
  assertSafe('apiKey', apiKey);
  const cleanRelay = String(relayBase || DEFAULT_RELAY_BASE).trim().replace(/\/+$/, '');
  assertSafe('relayBase', cleanRelay, SAFE_URL);
  return fill(windowsAgentCs, {
    PROJECT_ID: projectId,
    API_KEY: apiKey,
    RELAY_BASE: cleanRelay,
    // O agente só roda o NexusVaultSync.exe deste hash; aqui ele vem depois, do pacote oficial
    VAULT_ENGINE_SHA256: vaultSync.sha256,
  });
};

/**
 * config.json para colocar ao lado do NexusAgent.exe avulso (.zip). O token so
 * vale ate a matricula: o executavel o apaga do arquivo ao instalar.
 */
export const buildAgentConfigJson = ({ projectId = 'itam-nexus', apiKey, tenantId, agentToken, patrimony = '', relayBase = '' }) => {
  assertSafe('projectId', projectId);
  assertSafe('apiKey', apiKey);
  assertSafe('tenantId', tenantId);
  assertSafe('token', agentToken);
  const cleanRelay = String(relayBase || '').trim().replace(/\/+$/, '');
  if (cleanRelay) assertSafe('relayBase', cleanRelay, SAFE_URL);
  const payload = {
    projectId,
    apiKey,
    tenantId,
    agentToken,
    patrimony,
    ...(cleanRelay ? { relayBase: cleanRelay } : {}),
  };
  return {
    content: JSON.stringify(payload, null, 2),
    filename: 'config.json',
    mime: 'application/json;charset=utf-8',
  };
};

// Assinaturas antigas (mantidas para quem ainda chama assim).
const legacy = (os) => (projectId, apiKey, tenantId, agentToken, mode = 'portable') =>
  buildAgentScript({ os, mode, projectId, apiKey, tenantId, agentToken }).content;
export const buildWindowsScript = legacy('windows');
export const buildLinuxScript = legacy('linux');
export const buildMacScript = legacy('mac');
