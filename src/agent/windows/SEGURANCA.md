# NexusAgent — segurança, confiança e controle local (3.9)

## Por que o Windows bloqueava o agente

"Parte deste aplicativo foi bloqueado … não é possível confirmar quem publicou
NexusAgent.exe" é o **Smart App Control** (Windows 11). Ele bloqueia qualquer
executável **sem assinatura digital de um editor confiável** que ainda não tenha
reputação. Nenhuma mudança de código resolve isso sozinha: o executável precisa
ser **assinado (Authenticode)** por um certificado de uma CA aceita pela Microsoft.

O build já assina quando um certificado está configurado (`npm run build:agent`):

| Opção | Variáveis | Observação |
|---|---|---|
| Azure Trusted Signing (Artifact Signing) | `NEXUS_SIGN_DLIB`, `NEXUS_SIGN_METADATA` | Costuma ser a opção mais barata. Exige validação de identidade da empresa e a disponibilidade varia por país: confirme se a sua empresa é elegível. |
| Certificado OV/EV em PFX | `NEXUS_SIGN_PFX`, `NEXUS_SIGN_PFX_PASSWORD` | Prefira token/HSM; a senha aparece na linha de comando do `signtool`. |
| Certificado no repositório do Windows | `NEXUS_SIGN_CERT_SHA1` | Impressão digital do certificado. |

`NEXUS_REQUIRE_SIGNING=1` faz o build falhar se não houver assinatura (use em
release). O `signtool.exe` vem do Windows SDK (ou defina `NEXUS_SIGNTOOL`).
Certificado autoassinado **não** resolve o Smart App Control.

Depois de assinar: envie o `NexusAgent.exe` para análise em
<https://www.microsoft.com/wdsi/filesubmission> (Software developer) para acelerar
a reputação no Defender/SmartScreen.

O build gera também `NexusAgent.manifest.json` (versão + SHA-256 do exe e do
coletor). O painel usa esse manifesto na atualização remota.

## O que impede o agente de virar porta dos fundos

| Risco | Proteção |
|---|---|
| Site malicioso abre `nexusvault://` e o agente baixa e executa um `.exe` | Só aceita a API da própria empresa (hosts do `config.json`/build) e só abre documentos (Excel, Word, PDF…); executáveis, scripts e atalhos são recusados. |
| Comando `update_agent` com URL qualquer instalando código como SYSTEM | URL HTTPS de host confiável, SHA-256 obrigatório e, se o agente atual é assinado, o novo precisa ter assinatura válida do **mesmo editor**. A troca é feita pelo próprio executável novo, com volta automática se o serviço não subir. Sem PowerShell oculto. |
| Desvio da tela/teclado para outro servidor (`relayBase`) | Relay indicado pela nuvem só vale se estiver na lista de hosts confiáveis. |
| Qualquer pessoa assistindo telas ou injetando teclado pelo relay | Relay exige JWT do operador; o agente só entra com token emitido para **esta máquina e esta sessão**. |
| Usuário comum planta `NexusAgent.ps1`/`config.json` para o serviço rodar como SYSTEM | O instalador redefine dono/permissões da pasta; o serviço ignora coletor e endereços de arquivos que não sejam de SYSTEM/Administradores. |
| `-EncodedCommand` + `-ExecutionPolicy Bypass` (padrão de malware) | Comandos rodam de um `.ps1` numa pasta só de SYSTEM/Administradores, com `RemoteSigned`, respeitando a política de execução definida por GPO. O antivírus inspeciona o arquivo e o AMSI. |

## Controle local da TI (vale acima da nuvem)

Mesmo que o console seja comprometido, o que a TI travar na máquina continua
travado. Chave `HKLM\SOFTWARE\Policies\NexusITAM` (GPO/Intune), valores DWORD
(`1` = ativo):

| Valor | Efeito |
|---|---|
| `DisableRemoteCommands` | Recusa todos os comandos remotos. |
| `DisableRemoteShell` | Recusa PowerShell e winget (instalar/desinstalar). |
| `DisableRemoteAccess` | Recusa qualquer sessão NexusDesk. |
| `RequireConsent` | Sessão "sem supervisão" vira "com consentimento" (o colaborador precisa aceitar). |
| `DisableAgentUpdate` | Recusa atualização remota. |
| `DisableKeepAwake` | Impede o agente de manter o computador acordado na tomada (AC) pela política da empresa. |
| `DisableAccessControl` | Desativa bloqueios de sites/downloads/executáveis/processos na máquina (exceção local para diretoria/TI). |
| `TrustedHosts` (REG_MULTI_SZ) | Hosts extras da empresa (ex.: domínio próprio do gateway). |

Exemplo (`.reg`):

```reg
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\SOFTWARE\Policies\NexusITAM]
"DisableRemoteShell"=dword:00000001
"RequireConsent"=dword:00000001
```

O agente relê a chave a cada minuto e informa o estado ao console
(`capabilities.localPolicy`).

## Trilha local no Visualizador de Eventos

Logs do Windows > Aplicativo, origem **Nexus ITAM Agent**:

| ID | Evento |
|---|---|
| 1000 | Serviço iniciado (com o resumo da política local) |
| 1100 / 1101 | Comando executado / recusado (tipo, quem pediu, SHA-256; script do PowerShell não é copiado para o log) |
| 1200 / 1201 / 1202 | Sessão remota iniciada / encerrada / não iniciada |
| 1300 / 1301 | Atualização aplicada / recusada ou revertida |
| 1400 | Abertura `nexusvault://` recusada |
| 1500 / 1501 | Política de controle de acesso (sites/downloads/apps) aplicada / removida |
| 1502 | Processo proibido encerrado automaticamente pela política da empresa |

## Política da empresa (console)

Em **Agente ITAM > Políticas**, o admin escolhe quais tipos de comando as máquinas
aceitam. PowerShell, atualização e winget são "risco alto": além de liberados na
política, só owner/admin conseguem enviar (regra do Firestore).
