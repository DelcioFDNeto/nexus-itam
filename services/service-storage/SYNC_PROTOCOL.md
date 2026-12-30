# Protocolo de sincronização do Nexus Cloud Vault

Contrato entre o servidor e o cliente de sincronização do computador (`NexusVaultSync`). Todas as rotas passam pelo API Gateway.

## 1. Autenticação do computador

1. Com a sessão normal da pessoa: `POST /api/v1/auth/sync-devices` `{ name, platform }` → `{ deviceId, refreshToken }`.
   O `refreshToken` (`nsd_…`) aparece **uma vez**. No Windows, guarde-o com DPAPI (escopo do usuário).
2. A cada hora (ou ao receber 401): `POST /api/v1/auth/sync-devices/token` `{ refreshToken }` → `{ accessToken, expiresIn: 3600, scope: "cloud-sync" }`.
3. Use `Authorization: Bearer <accessToken>`. Esse token só abre `/api/v1/storage/*`, `/api/v1/auth/sync-devices/status` e o WebSocket `/ws/nexusdesk`; qualquer outra rota responde 403 `SCOPE_NOT_ALLOWED`.
4. `401 DEVICE_REVOKED` (no token ou em qualquer chamada): o computador foi desconectado. Pare de sincronizar. Pergunte o motivo em `/sync-devices/token`:
   - `wipe: false`: **não apague arquivos locais.**
   - `wipe: true`: apague a cópia local e confirme com `POST /api/v1/auth/sync-devices/wiped` `{ refreshToken }`. Se algo ficou para trás, não confirme: a ordem continua valendo na próxima vez.
5. Ao desconectar pelo próprio computador: `POST /api/v1/auth/sync-devices/disconnect` `{ refreshToken }`.

Quando o computador é desconectado no painel, o WebSocket dele fecha com o código `4001`. Consulte o servidor sempre que a conexão cair. Bloquear ou excluir a conta de uma pessoa desconecta todos os computadores dela do mesmo jeito.

`503 TEMPORARILY_UNAVAILABLE` **não é desconexão**: espere o `Retry-After` e tente de novo.

### Conectar com um clique

1. O portal (sessão da pessoa) pede `POST /api/v1/auth/sync-devices/pairing` → `{ code, expiresInSeconds: 120 }` e abre `nexusvault://connect?api=<gateway>&code=<code>`.
2. O agente chama `POST /api/v1/auth/sync-devices/pair/preview` `{ code }` → `{ account: { name, email, company, tenantId } }` e **mostra de quem é a conta antes de conectar**. Sem isso, um link enviado por outra pessoa ligaria este computador ao cofre dela.
3. Confirmado: `POST /api/v1/auth/sync-devices/pair` `{ code, name, platform }` → `{ deviceId, refreshToken, account }`. O código vale uma vez.

### Situação para o painel

`POST /api/v1/auth/sync-devices/status` `{ state, version, items, pending, issues: { <tipo>: <quantidade> }, lastSyncAt }`, no máximo uma vez por minuto e só quando algo muda (ou a cada 15 min). **Nunca envie nomes de arquivos.**

O papel do token nunca passa do papel da sessão que registrou o computador. Se o papel atual da pessoa for menor, vale o menor.

## 2. Primeira sincronização (retrato)

`GET /api/v1/storage/changes` (sem cursor) → `{ snapshot: true, cursor, items, hasMore, nextSnapshotPage }`.

- Enquanto `hasMore`, repita com `?snapshotPage=<nextSnapshotPage>&snapshotCursor=<cursor da primeira página>`.
- Guarde o `cursor` da primeira página. O que mudar durante a paginação aparece depois no delta.
- Monte a árvore por `id`/`parentId`. Use `virtualPath` só para exibição: ele muda quando uma pasta-mãe é renomeada.

## 3. Laço de mudanças (delta)

`GET /api/v1/storage/changes?cursor=<n>&limit=500` → `{ cursor, hasMore, items, principal }`.

- Aplique os `items` e guarde o novo `cursor`. Repita enquanto `hasMore`.
- Item normal: estado **atual** do nó (`id, parentId, name, type, sizeBytes, sha256, version, etag, ctag, lockedByEmail, effectiveAccess, canDelete…`). `canDelete` depende também do papel e de quem criou o item: use-o para o Explorer recusar na hora o que o servidor recusaria.
- `{ id, deleted: true, reason }`: remova o nó **e tudo abaixo dele** localmente. `reason` vale `trashed`, `purged` ou `no_access`.
- `{ id, resyncSubtree: true }`: a subárvore é grande demais para vir inline. Liste-a com `GET /api/v1/storage/nodes?parentId=`.
- Se `principal` mudar (papel ou setor da pessoa mudou), refaça o retrato: as permissões mudaram sem gerar mudanças nos nós.
- `410 CURSOR_EXPIRED` (cursor antigo, registro podado após 90 dias): refaça o retrato.
- `410` com `rolledBack: true`: o servidor foi restaurado de um backup anterior ao cursor. Refaça o retrato, mas **não apague** o que falta nele: envie de volta o que só existe no computador.
- `?cursor=latest` devolve o cursor atual sem itens.

**Quando consultar:**
- Ao receber `storage.changes` no WebSocket (`/ws/nexusdesk?client=nexus-vault-sync`, com o token no cabeçalho `Authorization`). O evento traz só `{ cursor }`, sem nomes.
- Também de tempos em tempos como garantia, porque o aviso é de melhor esforço (15 min com o WebSocket conectado, 5 min sem ele).

## 4. Enviar alterações locais

### Arquivos pequenos (até ~8 MB)

`POST /api/v1/storage/upload` multipart. Mande junto a pré-condição:
- arquivo novo: `If-None-Match: *`
- alteração: `If-Match: <ctag que o cliente conhece>`

### Arquivos de qualquer tamanho (retomável)

1. `POST /api/v1/storage/upload-sessions` `{ parentId, fileName, sizeBytes, sha256, conflictPolicy: "version", ifMatch | ifNoneMatch }` → `{ sessionId, chunkSize }`.
   Recusa na hora (412, 409, 413 ou 415) se não fizer sentido enviar.
2. `PUT /api/v1/storage/upload-sessions/<id>` com `Content-Type: application/octet-stream` e `Content-Range: bytes início-fim/total` (blocos de 8 MB; máximo 32 MB).
   - Reenviar um bloco já recebido não tem efeito.
   - `416` traz `receivedBytes`: continue dali.
3. Depois de queda ou reinício: `GET /api/v1/storage/upload-sessions/<id>` → `receivedBytes`. A sessão dura 24 h desde o último bloco.
4. `POST /api/v1/storage/upload-sessions/<id>/complete`:
   - até 32 MB: responde direto com o nó (`201` ou `200`);
   - acima: `202`, e o cliente consulta o `GET` até `status: "completed"` (o nó vem em `result`). Se o status voltar a `uploading` com `lastError`, trate o erro.
   - Repetir o `complete` devolve o mesmo resultado.
   - `422 CHECKSUM_MISMATCH` descarta a sessão: envie de novo.

### Renomear, mover e excluir

`PATCH /api/v1/storage/nodes/<id>` e `DELETE /api/v1/storage/nodes/<id>` com `If-Match: <etag>`.

## 5. Conflitos (412 PRECONDITION_FAILED)

A resposta traz `currentEtag`, `currentCtag` e `currentVersion`. O cliente:

1. Mantém o arquivo do servidor no nome original.
2. Envia a versão local como `<nome> (conflito de <PC> AAAA-MM-DD).<ext>`, usando `If-None-Match: *`.
3. Avisa a pessoa.

O servidor nunca exige bloqueio para sincronizar. O check-out (`lockedByEmail`) continua valendo para a edição pelo `nexusvault://`, e um upload sobre um arquivo bloqueado por outra pessoa responde `423`.

## 6. Baixar conteúdo

- `POST /api/v1/storage/downloads` `{ nodeIds: [id], version }` → `{ downloadPath, version, sha256 }` (ticket de uso único, 2 min).
- Mande sempre a `version` que o arquivo local descreve: o conteúdo vem da cópia guardada daquela versão e não muda se alguém salvar outra durante o download. `404 VERSION_NOT_FOUND`: ela já saiu do histórico; atualize o item pelo delta e tente de novo.
- `GET <downloadPath>` traz o arquivo com `Content-Length`. São até 3 downloads simultâneos por pessoa (429 `DOWNLOAD_BUSY`).
- Confira o `sha256` do item antes de substituir o arquivo local.

## Limites atuais

- **Tamanho:** 10 GB por arquivo (`NEXUS_UPLOAD_MAX_BYTES`). No S3 o máximo é 5 GB (não há multipart).
- **Storage Node antigo:** sem `/files/stream`, aceita até 100 MB. Acima disso, reinstale o agente com o script atual.
- **Custo do delta:** cada consulta carrega as permissões da empresa inteira (O(N)). Consulte por aviso, não em intervalo curto.
