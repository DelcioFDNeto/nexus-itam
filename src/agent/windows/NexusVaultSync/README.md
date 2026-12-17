# NexusVaultSync — cliente de sincronização do Nexus Vault para Windows

Pasta do cofre no Explorer com **arquivos sob demanda**, no modelo do OneDrive:
os itens aparecem na hora como placeholders, o conteúdo só é baixado quando
alguém abre o arquivo, e o que é criado, editado, renomeado ou excluído na
pasta vai para o servidor. Usa a Cloud Files API do Windows (10 1809+).

O contrato com o servidor está em
[`services/service-storage/SYNC_PROTOCOL.md`](../../../../services/service-storage/SYNC_PROTOCOL.md).

## Projetos

| Projeto | O que é |
| --- | --- |
| `NexusVaultSync.Core` | Motor sem dependência de Windows: cliente HTTP (`VaultApiClient`), estado local (`SyncStateStore`), planejador do delta (`DeltaPlanner`) e `SyncEngine`. Testado com fakes. |
| `NexusVaultSync` | Executável Windows: placeholders e callbacks da Cloud Files (`CloudFiles/`), registro no Explorer, serviço de sincronização (WebSocket, observador de arquivos, fixar/liberar espaço) e a linha de comando. |
| `NexusVaultSync.Tests` | Testes xUnit do motor (`FakeVaultApi` + `FakeLocalFs`). |
| `e2e/run-e2e.mjs` | Teste ponta a ponta no Windows real, contra a malha local. |

## Build e testes

Requer o **.NET 8 SDK** (o build usa CsWin32 para gerar as chamadas nativas).

```powershell
dotnet build src/agent/windows/NexusVaultSync/NexusVaultSync.sln
dotnet test  src/agent/windows/NexusVaultSync/NexusVaultSync.Tests
# Ponta a ponta (registra uma raiz TEMPORÁRIA em %TEMP% e remove tudo no fim):
node src/agent/windows/NexusVaultSync/e2e/run-e2e.mjs
```

O E2E sobe gateway + serviços com banco em memória e um nó de armazenamento
simulado no próprio processo Node. Por isso ele só mexe na pasta sincronizada
com `fs.promises` ou com processos filhos: uma chamada síncrona (`readFileSync`,
`unlinkSync`…) trava o event loop enquanto o Windows espera o cliente, e o
cliente espera o servidor que está nesse event loop.

## Uso

```powershell
# 1. Gere o token do computador (portal → POST /api/v1/auth/sync-devices) e conecte:
$env:NEXUS_SYNC_REFRESH_TOKEN = 'nsd_...'
NexusVaultSync connect --server https://cofre.exemplo.com.br --root "$env:USERPROFILE\Nexus Vault"

# 2. Mantenha rodando (Ctrl+C ou a linha "stop" na entrada encerram):
NexusVaultSync run

NexusVaultSync status
NexusVaultSync disconnect              # o que já foi baixado vira arquivo comum
NexusVaultSync disconnect --delete-local
```

`--account <nome>` permite mais de uma conta; `--data-dir` troca a pasta de dados
(padrão `%LOCALAPPDATA%\NexusVaultSync\accounts\<conta>`). O token fica gravado
com DPAPI (só o mesmo usuário do Windows abre). `http://` só é aceito para
`localhost`.

## Comportamento

- **Abrir** um placeholder: o Windows chama `FETCH_DATA` e o cliente baixa por
  ticket de download, entregando em blocos de 4 MiB. Se o tamanho na nuvem
  mudou, recusa e pede uma sincronização.
- **Excluir/renomear/mover no Explorer**: o Windows espera o servidor confirmar
  (`NOTIFY_DELETE`/`NOTIFY_RENAME`). Sem permissão ou com o item alterado na
  nuvem, a operação é recusada. Mover para fora da pasta (Lixeira) = excluir.
- **Arquivo novo/alterado**: sobe depois de 2 s sem gravações (upload retomável
  em partes de 8 MiB, `If-Match` com o cTag). Se o arquivo muda durante o envio,
  não é marcado como sincronizado e sobe de novo.
- **Conflito** (os dois lados mudaram, ou nome já usado na nuvem): a versão local
  é renomeada para `nome (conflito de PC aaaa-mm-dd hhmm).ext` e sobe como arquivo
  novo; o original recebe a versão da nuvem. Nada local não enviado é apagado.
- **Resposta perdida** (o servidor gravou, o cliente não soube): na leitura do
  delta, item local com o mesmo conteúdo (tamanho + SHA-256) é vinculado em vez
  de duplicado.
- **Sempre manter neste dispositivo / Liberar espaço**: baixa ou descarta o
  conteúdo local (só o que já está na nuvem).
- **Tempo real**: WebSocket `storage.changes`, mais uma passada a cada 5 min e
  outra após qualquer mudança local (3 s de espera).

## Limitações conhecidas

- Ainda é um executável de console: falta empacotamento (MSIX ou instalador),
  início automático com o Windows, ícone na bandeja e notificações do sistema
  (os avisos de conflito/permissão vão para o log `sync.log`).
- Cada passada percorre a pasta inteira para achar mudanças locais; para árvores
  muito grandes, trocar por leitura do diário USN.
- Ícones de estado no Explorer são os padrões do Windows; não há menu de contexto
  próprio ("Ver no portal", "Compartilhar").
- Testado no Windows 11 (build 26300). Windows 10 1809+ é suportado pela API, mas
  não foi testado.
