# NexusAgent — segurança, confiança e controle local (3.12)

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

O build assina os **dois** executáveis: `NexusAgent.exe` e `NexusVaultSync.exe` (a
pasta do Nexus Vault no Explorer). Não assine os arquivos depois, por fora do
build: assinar muda o arquivo, e o agente só aceita o `NexusVaultSync.exe` cuja
impressão digital ele guardou ao ser compilado.

Depois de assinar: envie os dois executáveis para análise em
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
| Trocar o `NexusVaultSync.exe` por outro programa | O agente leva dentro dele o SHA-256 do componente da mesma compilação e confere o arquivo antes de cada início: outro arquivo não roda. O que falta é baixado do pacote oficial da empresa e passa pela mesma conferência. |
| Link falso para conectar a pasta (`nexusvault://connect`) | Só vale para os servidores da empresa. O agente mostra a conta e a pasta e espera a confirmação; conta de outra empresa é recusada. O código vale uma vez, por 2 minutos. |
| Notebook com agente sem autorização tentando usar o Nexus Vault | Acesso ao Nexus Vault (pasta no Explorer e edição sincronizada no PC) nasce **bloqueado por padrão**. Somente notebooks explicitamente autorizados por owner/admin no console (`vaultAccess.enabled = true`, auditado em `/agentAudit`) podem conectar ou abrir arquivos do cofre; o agente confere a autorização em cada sinal de vida e o estado local só é gravado pelo serviço (`SYSTEM`). |
| Roubo do acesso guardado no computador | Fica cifrado (DPAPI) para aquele usuário do Windows naquele computador, só serve para a sincronização e não abre o console. A própria pessoa ou a TI encerra pelo portal ou pelo console, com a opção de apagar a cópia local. |

## Controle local da TI (vale acima da nuvem)

Mesmo que o console seja comprometido, o que a TI travar na máquina continua
travado. Chave `HKLM\SOFTWARE\Policies\NexusITAM` (GPO/Intune), valores DWORD
(`1` = ativo):

| Valor | Efeito |
|---|---|
| `DisableRemoteCommands` | Recusa todos os comandos remotos. |
| `DisableRemoteShell` | Recusa PowerShell, winget (instalar/desinstalar) e otimização remota (`optimize_device`). |
| `DisableRemoteAccess` | Recusa qualquer sessão NexusDesk. |
| `RequireConsent` | Sessão "sem supervisão" vira "com consentimento" (o colaborador precisa aceitar). |
| `DisableAgentUpdate` | Recusa atualização remota, inclusive baixar o componente da pasta do Nexus Vault. |
| `DisableVaultSync` | Sem a pasta do Nexus Vault no Explorer: para a sincronização e recusa novas conexões. O que já foi baixado continua abrindo; o que está só na nuvem, não. |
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
| 1400 | Link `nexusvault://` recusado (abrir documento ou conectar a pasta) |
| 1401 / 1402 | Pasta do Nexus Vault conectada / desconectada |
| 1403 | Pasta do Nexus Vault apagada do computador por ordem da empresa |
| 1500 / 1501 | Política de controle de acesso (sites/downloads/apps) aplicada / removida |
| 1502 | Processo proibido encerrado automaticamente pela política da empresa |

## Política da empresa (console)

Em **Agente ITAM > Políticas**, o admin escolhe quais tipos de comando as máquinas
aceitam. PowerShell, atualização, winget e otimização/Blue Team (`optimize_device`)
são "risco alto": além de liberados na política, só owner/admin conseguem enviar
(regra do Firestore). Na otimização remota, os parâmetros vão em um arquivo JSON
temporário na pasta privada do serviço (sem interpolação em script), evitando
injeção de comandos.
