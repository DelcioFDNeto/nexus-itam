# NexusVaultSync: a pasta do Nexus Vault no Windows

O motor que deixa o cofre dentro do Explorer com **arquivos sob demanda**, no
modelo do OneDrive: tudo aparece na hora, o conteúdo só é baixado quando alguém
abre, e o que é criado, editado, renomeado ou excluído na pasta vai para a nuvem.
Usa a Cloud Files API do Windows (10 1809 ou mais novo).

No dia a dia quem liga e desliga este programa é o **Nexus Agent** (ícone na
bandeja). O contrato com o servidor está em
[`services/service-storage/SYNC_PROTOCOL.md`](../../../../services/service-storage/SYNC_PROTOCOL.md).

## Projetos

| Projeto | O que é |
| --- | --- |
| `NexusVaultSync.Core` | Motor sem dependência de Windows (`net8.0` e `net472`): cliente HTTP, estado local, planejador do delta e `SyncEngine`. É a base para outras plataformas: falta só um `ILocalFileSystem`. |
| `NexusVaultSync` | Executável do Windows: placeholders e callbacks da Cloud Files (`CloudFiles/`), serviço (`App/`) e linha de comando. |
| `NexusVaultSync.Tests` | Testes xUnit do motor, com servidor e disco simulados. |
| `e2e/` | Cenários no Windows real contra a malha local. `AgentDriver.cs` abre o Nexus Agent sem janela para o grupo `agente`. |

**Sem instalar nada:** o executável usa o .NET Framework 4.8 que já vem no
Windows e não leva nenhuma DLL junto (cerca de 345 KB). Por isso o app compila os
fontes do Core dentro dele e as chamadas nativas são escritas à mão (`Native.cs`).

## Build e testes

Requer o .NET 8 SDK para compilar.

```powershell
dotnet build src/agent/windows/NexusVaultSync/NexusVaultSync.sln
dotnet test  src/agent/windows/NexusVaultSync/NexusVaultSync.Tests

# Windows real: pastas temporárias em %TEMP%, nada fica registrado no fim (cerca de 1 min)
node src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs
node src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs --office   # inclui Word e Excel de verdade
node src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs vida       # um grupo só
```

Grupos: `basico`, `vida`, `programas`, `conta`, `agente` e `office`. Rodam três ao
mesmo tempo; com pouca memória livre, use `--jobs 2`. Sem outra indicação testam o
build Debug. Para testar o executável que vai no pacote:

```powershell
$env:NVS_EXE = "$PWD\services\shared\assets\NexusVaultSync.exe"
node src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs --office
```

O grupo `agente` compila o `NexusAgent.cs` com outra pasta de dados e outro menu do
Explorer: o agente instalado no computador não é tocado.

Os serviços rodam no mesmo processo Node dos cenários. Abra arquivos da pasta só
com `fs.promises` ou em processo filho: uma leitura síncrona trava o servidor que
o próprio Windows está esperando responder.

## Com o Nexus Agent

- **Conectar**: o portal ou o console gera um código e abre
  `nexusvault://connect?api=…&code=…`. O agente mostra a conta e a pasta, espera a
  confirmação, troca o código pelo token deste computador e abre a pasta.
- **Supervisão**: a bandeja roda `run --events` na sessão do usuário, liga de novo
  se o motor cair e mostra situação, atividade recente e pausa.
- **Menu do Explorer** (só dentro da pasta): Ver no portal, Copiar link e Histórico
  de versões. O agente descobre o item com `info --path`.
- **Versão**: `npm run build:agent` compila o motor em Release, grava o SHA-256 dele
  dentro do agente e em `vault-sync.json` e põe os dois no pacote. **Mudou algo aqui,
  rode esse build de novo**: o agente recusa qualquer outro executável.
- **Desinstalar o agente** transforma a pasta em arquivos comuns antes de sair.

Proteções, política local e eventos: [`SEGURANCA.md`](../SEGURANCA.md).

## Linha de comando

```powershell
# Token do computador: POST /api/v1/auth/sync-devices (ou o botão "Conectar" do portal, pelo agente)
$env:NEXUS_SYNC_REFRESH_TOKEN = 'nsd_...'
NexusVaultSync connect --server https://cofre.exemplo.com.br --root "$env:USERPROFILE\Nexus Vault"
NexusVaultSync run          # Ctrl+C encerra
NexusVaultSync status
NexusVaultSync info --path "C:\...\contrato.docx"   # a que item do cofre corresponde
NexusVaultSync disconnect                            # o que já foi baixado vira arquivo comum
NexusVaultSync disconnect --delete-local
```

`--account <nome>` permite mais de uma conta. Dados em
`%LOCALAPPDATA%\NexusVaultSync\accounts\<conta>` (ou `--data-dir`), com o token
cifrado por DPAPI. `http://` só é aceito para `localhost`.

**Para quem supervisiona** (o Nexus Agent): `run --events` escreve uma linha JSON
por evento (`state`, `notify`, `activity`, `wiped`) e aceita ordens pela entrada:
`sync`, `pause <min>`, `resume`, `recreate`, `status`, `stop`. Fechar a entrada
encerra. Códigos de saída: 0 ok, 1 erro, 2 uso incorreto, 3 acesso encerrado,
4 acesso encerrado e cópia local apagada.

## Comportamento

- **Abrir** baixa a versão exata que o arquivo descreve e confere o SHA-256 antes
  de entregar o fim. Se alguém salvar outra versão nesse instante, quem abriu
  recebe a anterior inteira, nunca uma mistura.
- **Excluir, renomear e mover** respondem na hora, mesmo sem internet. A mudança
  fica numa fila gravada em disco e sobe depois. Exclusões esperam 3 s, porque
  muitos programas apagam e regravam ao salvar.
- **Salvar no Word, Excel, AutoCAD** mantém o mesmo item: histórico e links
  continuam valendo.
- **Conflito** (os dois lados mudaram): a versão da nuvem fica no nome original e a
  local vira `nome (conflito de PC aaaa-mm-dd hhmm).ext`. Nada é sobrescrito.
- **Sumiço em massa** com o programa parado não vira exclusão em massa: os itens
  voltam da nuvem e a pessoa é avisada.
- **Pasta apagada, movida ou em disco desconectado**: a sincronização espera a
  pessoa decidir. Nada é excluído da nuvem.
- **Pausa sozinho** em rede limitada e com economia de bateria. "Sincronizar
  agora" passa por cima até a situação mudar.
- **Sempre manter neste dispositivo / Liberar espaço** funcionam pelo menu do
  Explorer; o Sensor de Armazenamento do Windows também pode liberar espaço.
- **Acesso encerrado no painel**: para em segundos. Com a opção de apagar, a pasta
  sai do computador (inclusive o que ainda não subiu) e o painel recebe a
  confirmação.
- **O painel recebe** situação, versão e quantidades. Nomes de arquivos nunca.

## Limites conhecidos

- Links simbólicos e junções dentro da pasta são ignorados.
- Arquivos temporários (`~$…`, `.tmp`, `Thumbs.db`) não sobem.
- Um download recomeça do início se a conexão cair no meio (envios continuam de
  onde pararam).
