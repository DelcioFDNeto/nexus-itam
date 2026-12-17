namespace NexusVaultSync.Core;

/// <summary>
/// Motor de sincronização: aplica o delta do servidor na pasta local e envia o
/// que mudou localmente. Nunca apaga trabalho local não enviado: em conflito,
/// a versão local vira uma cópia "(conflito de PC …)" e sobe como arquivo novo.
/// </summary>
public sealed class SyncEngine
{
    private readonly IVaultApi _api;
    private readonly ILocalFileSystem _fs;
    private readonly SyncStateStore _state;
    private readonly ISyncLog _log;
    private readonly string _machineName;
    private readonly Func<DateTimeOffset> _clock;
    private readonly SemaphoreSlim _passGate = new(1, 1);

    /// <summary>Arquivo alterado há menos que isso ainda pode estar sendo gravado pelo programa.</summary>
    public TimeSpan SettleTime { get; set; } = TimeSpan.FromSeconds(2);

    public SyncEngine(IVaultApi api, ILocalFileSystem fs, SyncStateStore state, ISyncLog log, string machineName, Func<DateTimeOffset>? clock = null)
    {
        _api = api;
        _fs = fs;
        _state = state;
        _log = log;
        _machineName = machineName;
        _clock = clock ?? (() => DateTimeOffset.Now);
    }

    public SyncStateStore State => _state;

    /// <summary>Uma passada completa: baixar mudanças do servidor e enviar as locais.</summary>
    public async Task SyncAsync(CancellationToken ct = default)
    {
        await _passGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await PullAsync(ct).ConfigureAwait(false);
            await PushAsync(ct).ConfigureAwait(false);
            _state.Save();
        }
        finally
        {
            _passGate.Release();
        }
    }

    // ==================================================================
    // Servidor -> local
    // ==================================================================
    public async Task PullAsync(CancellationToken ct)
    {
        // Primeiro o que ficou pendente na passada anterior (ex.: arquivo aberto no Excel)
        var pending = _state.TakePendingRemote();
        if (pending.Count > 0) await ApplyRemoteAsync(pending, ct).ConfigureAwait(false);

        if (_state.Cursor is null)
        {
            await FullSnapshotAsync(ct).ConfigureAwait(false);
            return;
        }
        while (true)
        {
            ChangesPage page;
            try
            {
                page = await _api.GetChangesAsync(_state.Cursor, ct: ct).ConfigureAwait(false);
            }
            catch (CursorExpiredException)
            {
                _log.Info("Cursor expirado: refazendo a sincronização completa.");
                await FullSnapshotAsync(ct).ConfigureAwait(false);
                return;
            }
            if (page.Principal is not null && _state.Principal is not null && page.Principal != _state.Principal)
            {
                _log.Info("Permissões da conta mudaram: refazendo a sincronização completa.");
                await FullSnapshotAsync(ct).ConfigureAwait(false);
                return;
            }
            await ApplyRemoteAsync(page.Items, ct).ConfigureAwait(false);
            _state.Cursor = page.Cursor;
            _state.Principal = page.Principal ?? _state.Principal;
            _state.Save();
            if (!page.HasMore) break;
        }
    }

    private async Task FullSnapshotAsync(CancellationToken ct)
    {
        var all = new List<RemoteItem>();
        string? snapshotCursor = null;
        string? principal = null;
        var pageNo = 0;
        while (true)
        {
            var page = await _api.GetChangesAsync(null, pageNo, snapshotCursor, ct).ConfigureAwait(false);
            snapshotCursor ??= page.Cursor;
            principal = page.Principal ?? principal;
            all.AddRange(page.Items);
            if (!page.HasMore || page.NextSnapshotPage is null) break;
            pageNo = page.NextSnapshotPage.Value;
        }
        // O que o estado conhece e o retrato não trouxe deixou de existir para esta conta
        var present = all.Select(i => i.Id).ToHashSet(StringComparer.Ordinal);
        var vanished = _state.All()
            .Where(e => !present.Contains(e.NodeId))
            .Select(e => new RemoteItem { Id = e.NodeId, Deleted = true, DeletedReason = "no_access" });
        await ApplyRemoteAsync(all.Concat(vanished), ct).ConfigureAwait(false);
        _state.Cursor = snapshotCursor;
        _state.Principal = principal;
        _state.Save();
    }

    public async Task ApplyRemoteAsync(IEnumerable<RemoteItem> items, CancellationToken ct)
    {
        var ops = DeltaPlanner.Plan(_state, items);
        foreach (var op in ops)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                switch (op)
                {
                    case CreateLocalOp c:
                        CreateLocal(c.Item);
                        break;
                    case MoveLocalOp m:
                        MoveLocal(m.Item);
                        break;
                    case DeleteLocalOp d:
                        DeleteLocal(d.Id);
                        break;
                    case UpdateContentOp u:
                        UpdateContent(u.Item);
                        break;
                    case UpdateMetadataOp md:
                        UpdateEntry(md.Item, keepLocalName: true);
                        break;
                    case ResyncSubtreeOp r:
                        await ResyncSubtreeAsync(r.Id, ct).ConfigureAwait(false);
                        break;
                    case OrphanOp o:
                        _log.Info($"'{o.Item.Name}' está visível, mas a pasta acima dele não: não há onde colocá-lo localmente.");
                        break;
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _log.Warn($"Falha ao aplicar {op.GetType().Name} em {op.NodeId}: {ex.Message}. Nova tentativa na próxima passada.");
                var retry = op switch
                {
                    CreateLocalOp c => c.Item,
                    MoveLocalOp m => m.Item,
                    UpdateContentOp u => u.Item,
                    UpdateMetadataOp md => md.Item,
                    DeleteLocalOp d => new RemoteItem { Id = d.Id, Deleted = true, DeletedReason = "retry" },
                    _ => null,
                };
                if (retry is not null) _state.AddPendingRemote(retry);
            }
        }
    }

    private string ParentRelativePath(string? parentId) =>
        parentId is null ? "" : _state.RelativePath(parentId) ?? throw new InvalidOperationException("Pasta-mãe desconhecida.");

    private static string Combine(string parent, string name) => parent.Length == 0 ? name : Path.Combine(parent, name);

    private string FreeLocalName(string? parentId, string parentRel, string desired, bool isFolder, string? exceptNodeId = null)
    {
        var siblings = _state.Children(parentId).Where(e => e.NodeId != exceptNodeId).Select(e => e.LocalName).ToList();
        var name = LocalNames.Unique(desired, siblings, isFolder);
        // Arquivo local do usuário (ainda não enviado) com o mesmo nome: não sobrescreve
        while (IsOccupied(Combine(parentRel, name), exceptNodeId))
        {
            siblings.Add(name);
            name = LocalNames.Unique(desired, siblings, isFolder);
        }
        return name;
    }

    private bool IsOccupied(string relativePath, string? exceptNodeId)
    {
        if (!_fs.Exists(relativePath)) return false;
        var owner = _state.FindByRelativePath(relativePath)?.NodeId;
        // Sem dono no estado = arquivo do usuário ainda não enviado
        return owner is null || owner != exceptNodeId;
    }

    private void CreateLocal(RemoteItem item)
    {
        var parentRel = ParentRelativePath(item.ParentId);
        var desired = LocalNames.ToLocal(item.Name);
        if (TryAdoptLocal(item, parentRel, desired)) return;
        var localName = FreeLocalName(item.ParentId, parentRel, desired, item.IsFolder);
        _fs.CreatePlaceholder(parentRel, localName, item);
        _state.Upsert(ToEntry(item, localName));
    }

    /// <summary>
    /// O item já existe aqui sem estar no estado: resposta de envio perdida
    /// (o servidor gravou, o cliente não soube), estado refeito ou pasta criada
    /// dos dois lados. Se é o mesmo conteúdo, vincula em vez de duplicar.
    /// </summary>
    private bool TryAdoptLocal(RemoteItem item, string parentRel, string localName)
    {
        var rel = Combine(parentRel, localName);
        if (_state.FindByRelativePath(rel) is not null) return false;
        var local = _fs.Stat(rel);
        if (local is null || local.IsFolder != item.IsFolder) return false;

        if (item.IsFolder)
        {
            _fs.MarkInSync(rel, item);
        }
        else if (local.IsPlaceholder)
        {
            // Placeholder de uma passada anterior: só se não houver alteração local
            if (!local.InSync) return false;
            if (_fs.RefreshContent(rel, item) != RefreshOutcome.Updated) return false;
        }
        else
        {
            if (item.Sha256 is null || local.SizeBytes != item.SizeBytes) return false;
            if (!string.Equals(_fs.ComputeSha256(rel), item.Sha256, StringComparison.OrdinalIgnoreCase)) return false;
            _fs.MarkInSync(rel, item);
        }
        _state.Upsert(ToEntry(item, localName));
        _log.Info($"'{rel}' já existia neste computador; vinculado ao item do cofre.");
        return true;
    }

    private void MoveLocal(RemoteItem item)
    {
        var entry = _state.Get(item.Id)!;
        var fromRel = _state.RelativePath(item.Id);
        var parentRel = ParentRelativePath(item.ParentId);
        var localName = string.Equals(entry.RemoteName, item.Name, StringComparison.Ordinal) && entry.ParentId == item.ParentId
            ? entry.LocalName
            : FreeLocalName(item.ParentId, parentRel, LocalNames.ToLocal(item.Name), item.IsFolder, exceptNodeId: item.Id);
        var toRel = Combine(parentRel, localName);
        if (fromRel is null || !_fs.Exists(fromRel))
        {
            // Sumiu localmente: recria a partir do servidor
            _state.RemoveSubtree(item.Id);
            _fs.CreatePlaceholder(parentRel, localName, item);
            _state.Upsert(ToEntry(item, localName));
            return;
        }
        if (!string.Equals(fromRel, toRel, StringComparison.Ordinal)) _fs.Move(fromRel, toRel);
        var updated = ToEntry(item, localName);
        if (item.IsFolder || entry.Ctag == item.Ctag)
        {
            // conteúdo não mudou: preserva o que o estado sabia do arquivo
            updated.Sha256 = entry.Sha256 ?? item.Sha256;
        }
        _state.Upsert(updated);
    }

    private void DeleteLocal(string nodeId)
    {
        var entry = _state.Get(nodeId);
        var rel = _state.RelativePath(nodeId);
        if (entry is not null && rel is not null && _fs.Exists(rel))
        {
            var clean = _fs.Delete(rel, entry.IsFolder);
            if (!clean)
            {
                _log.Notify(
                    "Item removido no servidor",
                    $"'{entry.LocalName}' foi removido da nuvem, mas tinha alterações deste computador. As alterações foram mantidas e serão enviadas de novo.");
            }
        }
        _state.RemoveSubtree(nodeId);
    }

    private void UpdateContent(RemoteItem item)
    {
        var entry = _state.Get(item.Id)!;
        var rel = _state.RelativePath(item.Id)!;
        var outcome = _fs.RefreshContent(rel, item);
        if (outcome == RefreshOutcome.LocallyModified)
        {
            // Os dois lados mudaram: a versão local vira cópia de conflito. Renomear é
            // atômico: se o resto falhar, a nova tentativa não cria outra cópia.
            var parentRel = ParentRelativePath(entry.ParentId);
            var conflictName = MoveAsideAsConflict(entry, parentRel, rel);
            _fs.CreatePlaceholder(parentRel, entry.LocalName, item);
            _log.Notify(
                "Conflito de edição",
                $"'{entry.LocalName}' foi alterado aqui e na nuvem. A versão deste computador foi salva como '{conflictName}'.");
        }
        else if (outcome == RefreshOutcome.Missing)
        {
            _fs.CreatePlaceholder(ParentRelativePath(item.ParentId), entry.LocalName, item);
        }
        UpdateEntry(item, keepLocalName: true);
    }

    /// <summary>Renomeia a versão local para "(conflito de PC …)"; ela sobe depois como arquivo novo.</summary>
    private string MoveAsideAsConflict(SyncEntry entry, string parentRel, string relativePath)
    {
        var conflictName = FreeLocalName(entry.ParentId, parentRel, LocalNames.ConflictCopy(entry.LocalName, _machineName, _clock()), false);
        _fs.Move(relativePath, Combine(parentRel, conflictName));
        return conflictName;
    }

    private void UpdateEntry(RemoteItem item, bool keepLocalName)
    {
        var entry = _state.Get(item.Id);
        var localName = keepLocalName && entry is not null ? entry.LocalName : LocalNames.ToLocal(item.Name);
        _state.Upsert(ToEntry(item, localName));
    }

    private async Task ResyncSubtreeAsync(string folderId, CancellationToken ct)
    {
        var queue = new Queue<string>();
        queue.Enqueue(folderId);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var collected = new List<RemoteItem>();
        while (queue.Count > 0)
        {
            var id = queue.Dequeue();
            if (!seen.Add(id)) continue;
            var children = await _api.ListChildrenAsync(id, ct).ConfigureAwait(false);
            collected.AddRange(children);
            foreach (var c in children.Where(c => c.IsFolder)) queue.Enqueue(c.Id);
        }
        // Filhos que o estado tinha e o servidor não listou sumiram
        var present = collected.Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
        var stale = Descendants(folderId).Where(e => !present.Contains(e.NodeId))
            .Select(e => new RemoteItem { Id = e.NodeId, Deleted = true, DeletedReason = "no_access" });
        await ApplyRemoteAsync(collected.Concat(stale), ct).ConfigureAwait(false);
    }

    private IEnumerable<SyncEntry> Descendants(string folderId)
    {
        var queue = new Queue<string>();
        queue.Enqueue(folderId);
        while (queue.Count > 0)
        {
            foreach (var child in _state.Children(queue.Dequeue()))
            {
                yield return child;
                if (child.IsFolder) queue.Enqueue(child.NodeId);
            }
        }
    }

    private static SyncEntry ToEntry(RemoteItem item, string localName) => new()
    {
        NodeId = item.Id,
        ParentId = item.ParentId,
        RemoteName = item.Name,
        LocalName = localName,
        IsFolder = item.IsFolder,
        SizeBytes = item.SizeBytes,
        Sha256 = item.Sha256,
        Version = item.Version,
        Etag = item.Etag,
        Ctag = item.Ctag,
        UpdatedAt = item.UpdatedAt,
        CanWrite = item.CanWrite,
    };

    // ==================================================================
    // Local -> servidor
    // ==================================================================
    public async Task PushAsync(CancellationToken ct)
    {
        // Pastas primeiro (das rasas para as fundas), depois arquivos
        var locals = _fs.Enumerate()
            .Where(l => !LocalNames.IsIgnoredLocalFile(Path.GetFileName(l.RelativePath)))
            .OrderBy(l => l.IsFolder ? 0 : 1)
            .ThenBy(l => l.RelativePath.Count(c => c == Path.DirectorySeparatorChar))
            .ToList();

        foreach (var local in locals)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                await PushOneAsync(local, ct).ConfigureAwait(false);
            }
            catch (DeviceRevokedException)
            {
                throw;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _log.Warn($"Falha ao enviar '{local.RelativePath}': {ex.Message}");
            }
        }
    }

    private async Task PushOneAsync(LocalItem local, CancellationToken ct)
    {
        var entry = _state.FindByRelativePath(local.RelativePath);
        var parentRel = Path.GetDirectoryName(local.RelativePath) ?? "";
        var name = Path.GetFileName(local.RelativePath);

        if (entry is null)
        {
            // Item novo criado neste computador
            SyncEntry? parentEntry = null;
            if (parentRel.Length > 0)
            {
                parentEntry = _state.FindByRelativePath(parentRel);
                if (parentEntry is null) return; // a pasta ainda não subiu
            }
            if (parentEntry is not null && !parentEntry.CanWrite)
            {
                _log.Notify("Sem permissão", $"'{name}' não foi enviado: você não pode gravar na pasta '{parentEntry.LocalName}'.");
                return;
            }
            if (local.IsFolder)
            {
                var folder = await _api.CreateFolderAsync(parentEntry?.NodeId, name, ct).ConfigureAwait(false);
                _fs.MarkInSync(local.RelativePath, folder);
                _state.Upsert(ToEntry(folder, name));
                return;
            }
            if (!IsSettled(local)) return;
            RemoteItem uploaded;
            try
            {
                uploaded = await _api.UploadFileAsync(parentEntry?.NodeId, name, _fs.FullPath(local.RelativePath), new UploadOptions(CreateOnly: true), ct: ct)
                    .ConfigureAwait(false);
            }
            catch (ConflictException)
            {
                // Já existe na nuvem um arquivo com esse nome (criado em outro lugar)
                var conflictName = FreeLocalName(parentEntry?.NodeId, parentRel, LocalNames.ConflictCopy(name, _machineName, _clock()), false);
                var conflictRel = Combine(parentRel, conflictName);
                _fs.Move(local.RelativePath, conflictRel);
                uploaded = await _api.UploadFileAsync(parentEntry?.NodeId, conflictName, _fs.FullPath(conflictRel), new UploadOptions(CreateOnly: true), ct: ct)
                    .ConfigureAwait(false);
                MarkUploaded(local, conflictRel, uploaded);
                _state.Upsert(ToEntry(uploaded, conflictName));
                _log.Notify("Conflito de nome", $"Já havia '{name}' na nuvem. O arquivo deste computador foi enviado como '{conflictName}'.");
                return;
            }
            MarkUploaded(local, local.RelativePath, uploaded);
            _state.Upsert(ToEntry(uploaded, name));
            return;
        }

        if (entry.IsFolder)
        {
            if (!local.IsPlaceholder) _fs.MarkInSync(local.RelativePath, ToRemote(entry));
            return;
        }
        // Já é placeholder sincronizado. Um arquivo comum aqui é um envio que não
        // pôde ser marcado (mudou durante o envio): segue como "alterado".
        if (local.IsPlaceholder && local.InSync) return;

        // Arquivo sincronizado que foi alterado neste computador
        if (!IsSettled(local)) return;
        // "Não sincronizado" sem mudança real de conteúdo (ex.: só metadados): não cria versão nova
        if (entry.Sha256 is not null && string.Equals(_fs.ComputeSha256(local.RelativePath), entry.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            _fs.MarkInSync(local.RelativePath, ToRemote(entry));
            return;
        }
        if (!entry.CanWrite)
        {
            _log.Notify("Sem permissão", $"As alterações em '{entry.LocalName}' não foram enviadas: seu acesso é só de leitura.");
            return;
        }
        try
        {
            var uploaded = await _api.UploadFileAsync(entry.ParentId, entry.RemoteName, _fs.FullPath(local.RelativePath), new UploadOptions(IfMatch: entry.Ctag), ct: ct)
                .ConfigureAwait(false);
            MarkUploaded(local, local.RelativePath, uploaded);
            _state.Upsert(ToEntry(uploaded, entry.LocalName));
        }
        catch (ConflictException)
        {
            // Mudou na nuvem enquanto era editado aqui: guarda a versão local como cópia.
            // O original volta como placeholder; a leitura do delta traz a versão nova.
            var conflictName = MoveAsideAsConflict(entry, parentRel, local.RelativePath);
            _fs.CreatePlaceholder(parentRel, entry.LocalName, ToRemote(entry));
            _log.Notify(
                "Conflito de edição",
                $"'{entry.LocalName}' mudou na nuvem enquanto era editado aqui. A versão deste computador foi salva como '{conflictName}'.");
        }
    }

    private bool IsSettled(LocalItem local) =>
        _clock().UtcDateTime - local.LastWriteUtc >= SettleTime;

    /// <summary>
    /// Só marca "sincronizado" se o arquivo não mudou enquanto subia; senão a
    /// gravação nova ficaria marcada como enviada e poderia ser descartada.
    /// </summary>
    private void MarkUploaded(LocalItem before, string relativePath, RemoteItem uploaded)
    {
        var now = _fs.Stat(relativePath);
        if (now is null) return;
        if (now.SizeBytes != before.SizeBytes || now.LastWriteUtc != before.LastWriteUtc)
        {
            _log.Info($"'{relativePath}' mudou durante o envio; será enviado de novo.");
            return;
        }
        _fs.MarkInSync(relativePath, uploaded);
    }

    private static RemoteItem ToRemote(SyncEntry e) => new()
    {
        Id = e.NodeId,
        ParentId = e.ParentId,
        Name = e.RemoteName,
        Type = e.IsFolder ? "folder" : "file",
        SizeBytes = e.SizeBytes,
        Sha256 = e.Sha256,
        Version = e.Version,
        Etag = e.Etag,
        Ctag = e.Ctag,
        UpdatedAt = e.UpdatedAt,
    };

    // ==================================================================
    // Alterações feitas no Explorer (chamadas pela Cloud Files API antes de
    // concluir a exclusão/renomeação). Devolve false para recusar a operação.
    // ==================================================================
    public async Task<bool> OnLocalDeleteAsync(string relativePath, CancellationToken ct)
    {
        var entry = _state.FindByRelativePath(relativePath);
        if (entry is null) return true; // nunca foi sincronizado
        if (!entry.CanWrite && !entry.IsFolder)
        {
            _log.Notify("Sem permissão", $"'{entry.LocalName}' não pode ser excluído: seu acesso é só de leitura.");
            return false;
        }
        try
        {
            await _api.DeleteAsync(entry.NodeId, entry.Etag, ct).ConfigureAwait(false);
        }
        catch (ConflictException)
        {
            _log.Notify("Exclusão adiada", $"'{entry.LocalName}' mudou na nuvem. Sincronizando antes de excluir.");
            return false;
        }
        catch (VaultApiException ex)
        {
            _log.Notify("Não foi possível excluir", $"'{entry.LocalName}': {ex.Message}");
            return false;
        }
        _state.RemoveSubtree(entry.NodeId);
        _state.Save();
        return true;
    }

    public async Task<bool> OnLocalRenameAsync(string fromRelativePath, string toRelativePath, CancellationToken ct)
    {
        var entry = _state.FindByRelativePath(fromRelativePath);
        if (entry is null) return true;
        var newParentRel = Path.GetDirectoryName(toRelativePath) ?? "";
        var newName = Path.GetFileName(toRelativePath);
        SyncEntry? newParent = null;
        if (newParentRel.Length > 0)
        {
            newParent = _state.FindByRelativePath(newParentRel);
            if (newParent is null)
            {
                _log.Notify("Aguarde a sincronização", "Mova para uma pasta que já foi sincronizada.");
                return false;
            }
        }
        var parentChanged = !string.Equals(newParent?.NodeId, entry.ParentId, StringComparison.Ordinal);
        var nameChanged = !string.Equals(newName, entry.LocalName, StringComparison.Ordinal);
        if (!parentChanged && !nameChanged) return true;
        try
        {
            var updated = await _api.RenameOrMoveAsync(
                entry.NodeId,
                nameChanged ? newName : null,
                parentChanged ? newParent?.NodeId : null,
                moveToRoot: parentChanged && newParent is null,
                entry.Etag,
                ct).ConfigureAwait(false);
            var fresh = ToEntry(updated, newName);
            fresh.Sha256 = updated.Sha256 ?? entry.Sha256;
            _state.Upsert(fresh);
            _state.Save();
            return true;
        }
        catch (VaultApiException ex)
        {
            _log.Notify("Não foi possível renomear ou mover", $"'{entry.LocalName}': {ex.Message}");
            return false;
        }
    }
}
