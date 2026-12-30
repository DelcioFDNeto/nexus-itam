using System.Text;

namespace NexusVaultSync.Core;

/// <summary>Mudança feita neste computador que o servidor ainda não confirmou.</summary>
public enum PendingOp
{
    None,
    /// <summary>Renomeado ou movido aqui: <see cref="SyncEntry.ParentId"/>/<see cref="SyncEntry.LocalName"/> já são os novos.</summary>
    Move,
    /// <summary>Excluído aqui: o item não ocupa mais nenhum caminho local.</summary>
    Delete,
}

/// <summary>
/// O que o sincronizador sabe de um item: onde ele está neste computador e a
/// última versão conhecida do lado do servidor. Imutável: toda mudança passa
/// pelo <see cref="SyncStateStore"/>, que mantém os índices certos.
/// </summary>
public sealed record SyncEntry
{
    public required string NodeId { get; init; }

    // Neste computador
    public string? ParentId { get; init; }
    public required string LocalName { get; init; }

    // No servidor
    public string? RemoteParentId { get; init; }
    public required string RemoteName { get; init; }
    public bool IsFolder { get; init; }
    public long SizeBytes { get; init; }
    public string? Sha256 { get; init; }
    public int Version { get; init; } = 1;
    public string? Etag { get; init; }
    public string? Ctag { get; init; }
    public DateTimeOffset? UpdatedAt { get; init; }
    public string? LockedByEmail { get; init; }
    public string? EffectiveAccess { get; init; }
    public bool CanDelete { get; init; }

    // Fila de saída
    public PendingOp Pending { get; init; }
    /// <summary>Nome digitado pela pessoa ao renomear (nulo: só mudou de pasta).</summary>
    public string? PendingName { get; init; }
    public DateTimeOffset? PendingSince { get; init; }

    public bool CanWrite => EffectiveAccess is "editor" or "full_control";

    public RemoteItem ToRemote() => new()
    {
        Id = NodeId,
        ParentId = RemoteParentId,
        Name = RemoteName,
        Type = IsFolder ? "folder" : "file",
        SizeBytes = SizeBytes,
        Sha256 = Sha256,
        Version = Version,
        Etag = Etag,
        Ctag = Ctag,
        UpdatedAt = UpdatedAt,
        LockedByEmail = LockedByEmail,
        EffectiveAccess = EffectiveAccess,
        CanDelete = CanDelete,
    };

    /// <summary>Entrada nova, colocada localmente onde o servidor diz.</summary>
    public static SyncEntry From(RemoteItem item, string localName) => new SyncEntry
    {
        NodeId = item.Id,
        ParentId = item.ParentId,
        LocalName = localName,
        RemoteName = item.Name,
    }.WithRemote(item);

    /// <summary>Atualiza só o lado do servidor; posição local e fila de saída ficam como estão.</summary>
    public SyncEntry WithRemote(RemoteItem item) => this with
    {
        RemoteParentId = item.ParentId,
        RemoteName = item.Name,
        IsFolder = item.IsFolder,
        SizeBytes = item.SizeBytes,
        Sha256 = item.Sha256 ?? (item.Ctag == Ctag ? Sha256 : null),
        Version = item.Version,
        Etag = item.Etag,
        Ctag = item.Ctag,
        UpdatedAt = item.UpdatedAt,
        LockedByEmail = item.LockedByEmail,
        EffectiveAccess = item.EffectiveAccess,
        CanDelete = item.CanDelete ?? (item.CanWrite && (Etag is null || CanDelete)),
    };

    internal Dictionary<string, object?> ToJson()
    {
        var o = new Dictionary<string, object?>
        {
            ["nodeId"] = NodeId,
            ["parentId"] = ParentId,
            ["localName"] = LocalName,
            ["remoteName"] = RemoteName,
            ["isFolder"] = IsFolder,
            ["sizeBytes"] = SizeBytes,
            ["sha256"] = Sha256,
            ["version"] = Version,
            ["etag"] = Etag,
            ["ctag"] = Ctag,
            ["updatedAt"] = UpdatedAt,
            ["access"] = EffectiveAccess,
            ["canDelete"] = CanDelete,
        };
        // Só o que foge do comum: mantém o arquivo de estado pequeno
        if (RemoteParentId != ParentId) { o["remoteParentId"] = RemoteParentId; o["moved"] = true; }
        if (LockedByEmail is not null) o["lockedBy"] = LockedByEmail;
        if (Pending != PendingOp.None)
        {
            o["pending"] = Pending.ToString();
            o["pendingName"] = PendingName;
            o["pendingSince"] = PendingSince;
        }
        return o;
    }

    internal static SyncEntry? FromJson(JsonValue e)
    {
        var id = e["nodeId"].AsString();
        var localName = e["localName"].AsString();
        if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(localName)) return null;
        var parentId = e["parentId"].AsString();
        // "canWrite" é do formato anterior, que não guardava o nível de acesso
        var access = e["access"].AsString() ?? (e["canWrite"].AsBool() ? "editor" : null);
        return new SyncEntry
        {
            NodeId = id!,
            ParentId = parentId,
            LocalName = localName!,
            RemoteParentId = e["moved"].AsBool() ? e["remoteParentId"].AsString() : parentId,
            RemoteName = e["remoteName"].AsString() ?? localName!,
            IsFolder = e["isFolder"].AsBool(),
            SizeBytes = e["sizeBytes"].AsLong() ?? 0,
            Sha256 = e["sha256"].AsString(),
            Version = (int)(e["version"].AsLong() ?? 1),
            Etag = e["etag"].AsString(),
            Ctag = e["ctag"].AsString(),
            UpdatedAt = e["updatedAt"].AsTime(),
            LockedByEmail = e["lockedBy"].AsString(),
            EffectiveAccess = access,
            CanDelete = e["canDelete"].AsBoolOrNull() ?? access is "editor" or "full_control",
            Pending = Enum.TryParse<PendingOp>(e["pending"].AsString(), out var p) ? p : PendingOp.None,
            PendingName = e["pendingName"].AsString(),
            PendingSince = e["pendingSince"].AsTime(),
        };
    }
}

/// <summary>Envio interrompido que o servidor ainda guarda (24 h): continua de onde parou.</summary>
public sealed record UploadResume(string SessionId, string Sha256, long SizeBytes);

/// <summary>
/// Estado local: cursor, mapa id ↔ caminho e fila de saída.
/// Em disco são dois arquivos: um retrato (<c>state.json</c>) e um diário com o
/// que mudou desde ele (<c>state.json.log</c>). Gravar custa o tamanho da
/// mudança, não o do cofre, e uma queda no meio perde no máximo a última linha.
/// </summary>
public sealed class SyncStateStore
{
    private const long MinCompactBytes = 512 * 1024;
    private static readonly UTF8Encoding Utf8 = new(encoderShouldEmitUTF8Identifier: false);

    private sealed class Folder
    {
        public readonly HashSet<string> Ids = new(StringComparer.Ordinal);
        public readonly Dictionary<string, string> ByName = new(StringComparer.OrdinalIgnoreCase);
    }

    private readonly string _path;
    private readonly string _logPath;
    private readonly object _gate = new();
    private readonly object _saveGate = new();

    private readonly Dictionary<string, SyncEntry> _entries = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Folder> _folders = new(StringComparer.Ordinal);
    private readonly HashSet<string> _pending = new(StringComparer.Ordinal);
    private readonly Dictionary<string, UploadResume> _uploads = new(StringComparer.Ordinal);
    private List<RemoteItem> _pendingRemote = [];
    private string? _cursor;
    private string? _principal;

    // O que mudou desde a última gravação
    private readonly HashSet<string> _dirty = new(StringComparer.Ordinal);
    private bool _metaDirty;
    private bool _remoteDirty;
    private bool _uploadsDirty;
    private bool _needSnapshot;
    private long _snapshotBytes;
    /// <summary>Liga o diário ao retrato de que ele parte: um diário de outro retrato não vale.</summary>
    private long _generation;

    private SyncStateStore(string path)
    {
        _path = path;
        _logPath = path + ".log";
    }

    private static string Key(string? parentId) => parentId ?? "";

    // ------------------------------------------------------------------
    // Carregar e gravar
    // ------------------------------------------------------------------
    public static SyncStateStore Load(string path)
    {
        var store = new SyncStateStore(path);
        try
        {
            if (File.Exists(path))
            {
                var text = File.ReadAllText(path);
                store._snapshotBytes = text.Length;
                store.ReadSnapshot(Json.Parse(text));
            }
            if (File.Exists(store._logPath)) store.ReplayLog();
        }
        catch (FormatException)
        {
            // Estado corrompido: volta ao retrato completo do servidor (nada local é apagado)
            store.Clear();
        }
        store._dirty.Clear();
        store._metaDirty = store._remoteDirty = store._uploadsDirty = false;
        return store;
    }

    private void ReadSnapshot(JsonValue root)
    {
        _generation = root["generation"].AsLong() ?? 0;
        _cursor = root["cursor"].AsString();
        _principal = root["principal"].AsString();
        // Formato atual: lista. Formato anterior: objeto indexado por id.
        var entries = root["entries"].IsArray
            ? root["entries"].Items()
            : root["entries"].Raw is Dictionary<string, object?> map ? map.Values.Select(v => new JsonValue(v)) : [];
        foreach (var e in entries)
            if (SyncEntry.FromJson(e) is { } entry) Put(entry);
        _pendingRemote = ReadItems(root["pendingRemote"]);
        ReadUploads(root["uploads"]);
    }

    private static List<RemoteItem> ReadItems(JsonValue list) =>
        list.Items().Where(i => i["id"].AsString() is not null).Select(RemoteItem.FromJson).ToList();

    private void ReadUploads(JsonValue map)
    {
        _uploads.Clear();
        if (map.Raw is not Dictionary<string, object?> all) return;
        foreach (var kv in all)
        {
            var v = new JsonValue(kv.Value);
            if (v["session"].AsString() is { } id && v["sha256"].AsString() is { } sha && v["size"].AsLong() is { } size)
                _uploads[kv.Key] = new UploadResume(id, sha, size);
        }
    }

    private void ReplayLog()
    {
        var first = true;
        foreach (var line in File.ReadLines(_logPath))
        {
            JsonValue rec;
            try { rec = Json.Parse(line); }
            catch (FormatException)
            {
                // Última linha cortada por uma queda. O que viesse depois dela no
                // arquivo não seria lido, então a próxima gravação é um retrato novo.
                _needSnapshot = true;
                return;
            }
            if (first)
            {
                first = false;
                if (rec["g"].AsLong() == _generation) continue;
                // Queda entre gravar o retrato e apagar o diário antigo: repetir
                // linhas velhas por cima do retrato novo desfaria mudanças
                _needSnapshot = true;
                return;
            }
            if (rec["u"].IsObject) { if (SyncEntry.FromJson(rec["u"]) is { } e) Put(e); }
            else if (rec["r"].AsString() is { } id) Drop(id);
            else if (rec["m"].IsObject) { _cursor = rec["m"]["cursor"].AsString(); _principal = rec["m"]["principal"].AsString(); }
            else if (rec["p"].IsArray) _pendingRemote = ReadItems(rec["p"]);
            else if (rec["s"].IsObject) ReadUploads(rec["s"]);
        }
    }

    private Dictionary<string, object?> UploadsJson() => _uploads.ToDictionary(
        kv => kv.Key,
        kv => (object?)new Dictionary<string, object?> { ["session"] = kv.Value.SessionId, ["sha256"] = kv.Value.Sha256, ["size"] = kv.Value.SizeBytes });

    private Dictionary<string, object?> MetaJson() => new() { ["cursor"] = _cursor, ["principal"] = _principal };

    /// <summary>Grava o que mudou. Pode ser chamado de qualquer thread, quantas vezes for preciso.</summary>
    public void Save()
    {
        lock (_saveGate)
        {
            string? snapshot = null;
            long generation;
            var lines = new StringBuilder();
            lock (_gate)
            {
                var logBytes = File.Exists(_logPath) ? new FileInfo(_logPath).Length : 0;
                generation = _generation;
                if (_needSnapshot || !File.Exists(_path) || logBytes > Math.Max(MinCompactBytes, _snapshotBytes))
                {
                    generation++;
                    snapshot = Json.Write(new Dictionary<string, object?>
                    {
                        ["format"] = 2,
                        ["generation"] = generation,
                        ["cursor"] = _cursor,
                        ["principal"] = _principal,
                        ["entries"] = _entries.Values.Select(e => e.ToJson()),
                        ["pendingRemote"] = _pendingRemote.Select(i => i.ToJson()),
                        ["uploads"] = UploadsJson(),
                    });
                }
                else
                {
                    void Line(string key, object? value) =>
                        lines.Append(Json.Write(new Dictionary<string, object?> { [key] = value })).Append('\n');
                    foreach (var id in _dirty)
                    {
                        if (_entries.TryGetValue(id, out var e)) Line("u", e.ToJson());
                        else Line("r", id);
                    }
                    if (_remoteDirty) Line("p", _pendingRemote.Select(i => i.ToJson()));
                    if (_uploadsDirty) Line("s", UploadsJson());
                    // O cursor por último: se a queda cortar o fim, o delta é relido
                    if (_metaDirty) Line("m", MetaJson());
                    if (logBytes == 0 && lines.Length > 0) lines.Insert(0, Json.Write(new Dictionary<string, object?> { ["g"] = generation }) + "\n");
                }
                _dirty.Clear();
                _metaDirty = _remoteDirty = _uploadsDirty = _needSnapshot = false;
            }

            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
                if (snapshot is not null)
                {
                    var tmp = _path + ".tmp";
                    using (var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        var bytes = Utf8.GetBytes(snapshot);
                        fs.Write(bytes, 0, bytes.Length);
                        fs.Flush(flushToDisk: true);
                    }
                    Compat.ReplaceFile(tmp, _path);
                    lock (_gate) _generation = generation;
                    File.Delete(_logPath);
                    _snapshotBytes = snapshot.Length;
                }
                else if (lines.Length > 0)
                {
                    using var fs = new FileStream(_logPath, FileMode.Append, FileAccess.Write, FileShare.Read);
                    var bytes = Utf8.GetBytes(lines.ToString());
                    fs.Write(bytes, 0, bytes.Length);
                }
            }
            catch
            {
                // Não gravou: a próxima gravação leva o estado inteiro
                lock (_gate) _needSnapshot = true;
                throw;
            }
        }
    }

    // ------------------------------------------------------------------
    // Cursor e pendências do servidor
    // ------------------------------------------------------------------
    public string? Cursor
    {
        get { lock (_gate) return _cursor; }
        set { lock (_gate) { if (_cursor == value) return; _cursor = value; _metaDirty = true; } }
    }

    public string? Principal
    {
        get { lock (_gate) return _principal; }
        set { lock (_gate) { if (_principal == value) return; _principal = value; _metaDirty = true; } }
    }

    public int Count
    {
        get { lock (_gate) return _entries.Count; }
    }

    /// <summary>Mudanças remotas que não puderam ser aplicadas (arquivo em uso, etc.): tenta de novo.</summary>
    public IReadOnlyList<RemoteItem> TakePendingRemote()
    {
        lock (_gate)
        {
            var pending = _pendingRemote;
            if (pending.Count > 0) _remoteDirty = true;
            _pendingRemote = [];
            return pending;
        }
    }

    public void AddPendingRemote(RemoteItem item)
    {
        lock (_gate)
        {
            _pendingRemote.RemoveAll(p => p.Id == item.Id);
            _pendingRemote.Add(item);
            _remoteDirty = true;
        }
    }

    /// <summary>Chegou informação mais nova destes itens: a que estava esperando não vale mais.</summary>
    public void DropPendingRemote(ICollection<string> nodeIds)
    {
        lock (_gate)
            if (_pendingRemote.Count > 0 && _pendingRemote.RemoveAll(p => nodeIds.Contains(p.Id)) > 0) _remoteDirty = true;
    }

    public int PendingRemoteCount
    {
        get { lock (_gate) return _pendingRemote.Count; }
    }

    // ------------------------------------------------------------------
    // Envios retomáveis
    // ------------------------------------------------------------------
    public UploadResume? GetUpload(string key)
    {
        lock (_gate) return _uploads.TryGetValue(key, out var u) ? u : null;
    }

    public void SetUpload(string key, UploadResume? upload)
    {
        lock (_gate)
        {
            if (upload is not null) _uploads[key] = upload;
            else if (!_uploads.Remove(key)) return;
            _uploadsDirty = true;
        }
    }

    // ------------------------------------------------------------------
    // Itens
    // ------------------------------------------------------------------
    private void Clear()
    {
        _entries.Clear();
        _folders.Clear();
        _pending.Clear();
        _uploads.Clear();
        _pendingRemote = [];
        _cursor = _principal = null;
        _needSnapshot = true;
    }

    private void Unindex(SyncEntry e)
    {
        _pending.Remove(e.NodeId);
        if (e.Pending == PendingOp.Delete || !_folders.TryGetValue(Key(e.ParentId), out var folder)) return;
        folder.Ids.Remove(e.NodeId);
        if (folder.ByName.TryGetValue(e.LocalName, out var owner) && owner == e.NodeId)
        {
            folder.ByName.Remove(e.LocalName);
            // Dois itens podem disputar o nome por um instante (troca de nomes): o outro reassume
            foreach (var id in folder.Ids)
                if (_entries.TryGetValue(id, out var other) && string.Equals(other.LocalName, e.LocalName, StringComparison.OrdinalIgnoreCase))
                {
                    folder.ByName[other.LocalName] = id;
                    break;
                }
        }
        if (folder.Ids.Count == 0) _folders.Remove(Key(e.ParentId));
    }

    private void Put(SyncEntry e)
    {
        if (_entries.TryGetValue(e.NodeId, out var old)) Unindex(old);
        _entries[e.NodeId] = e;
        if (e.Pending != PendingOp.None) _pending.Add(e.NodeId);
        // Excluído aqui: não ocupa mais nome nem pasta
        if (e.Pending != PendingOp.Delete)
        {
            if (!_folders.TryGetValue(Key(e.ParentId), out var folder)) _folders[Key(e.ParentId)] = folder = new Folder();
            folder.Ids.Add(e.NodeId);
            folder.ByName[e.LocalName] = e.NodeId;
        }
        _dirty.Add(e.NodeId);
    }

    private bool Drop(string nodeId)
    {
        if (!_entries.TryGetValue(nodeId, out var e)) return false;
        Unindex(e);
        _entries.Remove(nodeId);
        _dirty.Add(nodeId);
        return true;
    }

    public SyncEntry? Get(string nodeId)
    {
        lock (_gate) return _entries.TryGetValue(nodeId, out var e) ? e : null;
    }

    public void Upsert(SyncEntry entry)
    {
        lock (_gate) Put(entry);
    }

    /// <summary>
    /// Altera o item a partir do que está gravado AGORA: o Explorer pode ter
    /// renomeado ou excluído enquanto se esperava uma resposta do servidor.
    /// Devolve null se o item não existe mais (ou se <paramref name="change"/> devolver null).
    /// </summary>
    public SyncEntry? Update(string nodeId, Func<SyncEntry, SyncEntry?> change)
    {
        lock (_gate)
        {
            if (!_entries.TryGetValue(nodeId, out var current)) return null;
            var next = change(current);
            if (next is not null && !ReferenceEquals(next, current)) Put(next);
            return next;
        }
    }

    /// <summary>Remove o item e tudo abaixo dele; devolve os ids removidos.</summary>
    public IReadOnlyList<string> RemoveSubtree(string nodeId)
    {
        lock (_gate)
        {
            var removed = SubtreeIds(nodeId);
            foreach (var id in removed) Drop(id);
            DropPendingDeletesUnder(removed);
            return removed;
        }
    }

    private List<string> SubtreeIds(string nodeId)
    {
        var ids = new List<string>();
        if (!_entries.ContainsKey(nodeId)) return ids;
        var queue = new Queue<string>();
        queue.Enqueue(nodeId);
        while (queue.Count > 0)
        {
            var id = queue.Dequeue();
            ids.Add(id);
            if (_folders.TryGetValue(id, out var folder)) foreach (var child in folder.Ids) queue.Enqueue(child);
        }
        return ids;
    }

    /// <summary>Exclusões já na fila dentro de uma pasta que também sai: a da pasta basta.</summary>
    private void DropPendingDeletesUnder(IReadOnlyCollection<string> folderIds)
    {
        if (_pending.Count == 0) return;
        var gone = new HashSet<string>(folderIds, StringComparer.Ordinal);
        foreach (var id in _pending.ToList())
            if (_entries.TryGetValue(id, out var e) && e.Pending == PendingOp.Delete && e.ParentId is not null && gone.Contains(e.ParentId))
                Drop(id);
    }

    /// <summary>
    /// Excluído neste computador: sai do mapa de caminhos e fica na fila até o
    /// servidor confirmar. Devolve quantos itens foram junto (pasta inteira).
    /// </summary>
    public int MarkDeleted(string nodeId, DateTimeOffset now)
    {
        lock (_gate)
        {
            if (!_entries.TryGetValue(nodeId, out var e)) return 0;
            var ids = SubtreeIds(nodeId);
            foreach (var id in ids) if (id != nodeId) Drop(id);
            DropPendingDeletesUnder(ids);
            Put(e with { Pending = PendingOp.Delete, PendingSince = now, PendingName = null });
            return ids.Count;
        }
    }

    public IReadOnlyList<SyncEntry> PendingEntries()
    {
        lock (_gate) return _pending.Select(id => _entries[id]).OrderBy(e => e.PendingSince).ToList();
    }

    public int PendingCount
    {
        get { lock (_gate) return _pending.Count; }
    }

    public IReadOnlyList<SyncEntry> Children(string? parentId)
    {
        lock (_gate) return _folders.TryGetValue(Key(parentId), out var f) ? f.Ids.Select(id => _entries[id]).ToList() : [];
    }

    public SyncEntry? FindChild(string? parentId, string localName)
    {
        lock (_gate)
            return _folders.TryGetValue(Key(parentId), out var f) && f.ByName.TryGetValue(localName, out var id) ? _entries[id] : null;
    }

    public IReadOnlyList<SyncEntry> All()
    {
        lock (_gate) return _entries.Values.ToList();
    }

    /// <summary>Caminho relativo local (ex.: "Setores\\Financeiro\\Orçamento.xlsx"), ou null se a cadeia está incompleta.</summary>
    public string? RelativePath(string nodeId)
    {
        lock (_gate)
        {
            var parts = new Stack<string>();
            string? cursor = nodeId;
            while (cursor is not null)
            {
                // O limite só existe para um ciclo no arquivo de estado não travar aqui
                if (parts.Count > 512 || !_entries.TryGetValue(cursor, out var e)) return null;
                if (e.Pending == PendingOp.Delete && cursor != nodeId) return null;
                parts.Push(e.LocalName);
                cursor = e.ParentId;
            }
            return string.Join(Path.DirectorySeparatorChar.ToString(), parts);
        }
    }

    /// <summary>Encontra o item pelo caminho relativo local (sem diferenciar maiúsculas, como o Windows).</summary>
    public SyncEntry? FindByRelativePath(string relativePath)
    {
        var segments = relativePath.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries);
        lock (_gate)
        {
            string? parentId = null;
            SyncEntry? current = null;
            foreach (var seg in segments)
            {
                if (!_folders.TryGetValue(Key(parentId), out var folder) || !folder.ByName.TryGetValue(seg, out var id)) return null;
                current = _entries[id];
                parentId = current.NodeId;
            }
            return current;
        }
    }
}
