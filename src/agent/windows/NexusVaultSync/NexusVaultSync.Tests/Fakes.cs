using System.Net;
using System.Net.Http;
using System.Text;
using NexusVaultSync.Core;

namespace NexusVaultSync.Tests;

internal sealed class TestClock
{
    public DateTimeOffset Now { get; private set; } = new(2026, 12, 17, 15, 30, 0, TimeSpan.FromHours(-3));
    public void Advance(double seconds) => Now = Now.AddSeconds(seconds);
}

/// <summary>Mini-servidor em memória com o mesmo contrato do cofre (delta por cursor, If-Match, 409, 423…).</summary>
internal sealed class FakeVaultApi(TestClock clock, Func<string, byte[]> readLocal) : IVaultApi
{
    private sealed class Node
    {
        public required RemoteItem Item;
        public byte[] Content = [];
    }

    private readonly object _gate = new();
    private Dictionary<string, Node> _nodes = new();
    private List<(long Seq, string Id)> _journal = [];
    private long _seq;
    private int _ids;
    private readonly List<string> _calls = [];

    public string Principal { get; set; } = "p1";
    public long PrunedThrough { get; set; }
    public IReadOnlyList<string> Calls { get { lock (_gate) return _calls.ToList(); } }
    public void ClearCalls() { lock (_gate) _calls.Clear(); }
    public HashSet<string> ReadOnlyIds { get; } = [];
    public HashSet<string> UndeletableIds { get; } = [];
    public HashSet<string> LockedIds { get; } = [];

    /// <summary>Sem internet: toda chamada falha.</summary>
    public bool Offline { get; set; }

    /// <summary>O servidor grava, mas a resposta do próximo envio se perde.</summary>
    public bool LoseNextUploadResponse { get; set; }

    /// <summary>Executa uma vez, no meio do próximo envio (ex.: o usuário salva de novo).</summary>
    public Action<string>? DuringUpload { get; set; }

    /// <summary>Segura o envio de um arquivo até a tarefa terminar.</summary>
    public Dictionary<string, Task> HoldUploads { get; } = new();

    public IReadOnlyDictionary<string, RemoteItem> Items { get { lock (_gate) return _nodes.ToDictionary(kv => kv.Key, kv => kv.Value.Item); } }
    public string Text(string id) { lock (_gate) return Encoding.UTF8.GetString(_nodes[id].Content); }

    public RemoteItem? FindByName(string? parentId, string name)
    {
        lock (_gate) return _nodes.Values.Select(n => n.Item).FirstOrDefault(i => i.ParentId == parentId && i.Name == name);
    }

    private RemoteItem Access(RemoteItem item)
    {
        var writable = !ReadOnlyIds.Contains(item.Id);
        return item with { EffectiveAccess = writable ? "editor" : "reader", CanDelete = writable && !UndeletableIds.Contains(item.Id) };
    }

    private RemoteItem Stamp(RemoteItem item, int version, byte[] content) => Access(item with
    {
        Version = version,
        SizeBytes = content.Length,
        Sha256 = item.IsFolder ? null : Compat.Sha256Hex(content),
        Ctag = $"\"c{version}.{(item.IsFolder ? "0" : Compat.Sha256Hex(content).Substring(0, 16))}\"",
        Etag = $"\"e{++_seq}\"",
        UpdatedAt = clock.Now,
    });

    private void Journal(string id) => _journal.Add((++_seq, id));

    private void Call(string what)
    {
        lock (_gate) _calls.Add(what);
        if (Offline) throw new HttpRequestException("sem rede");
    }

    private Node NodeOrThrow(string id) =>
        _nodes.TryGetValue(id, out var n) ? n : throw new VaultApiException(HttpStatusCode.NotFound, "NODE_NOT_FOUND", "não existe");

    // ---------------- Ações remotas (simulam outra pessoa usando o cofre)
    public RemoteItem RemoteCreate(string? parentId, string name, string? content = null)
    {
        lock (_gate)
        {
            var id = $"n{++_ids}";
            var data = content is null ? [] : Encoding.UTF8.GetBytes(content);
            var item = Stamp(new RemoteItem { Id = id, ParentId = parentId, Name = name, Type = content is null ? "folder" : "file" }, 1, data);
            _nodes[id] = new Node { Item = item, Content = data };
            Journal(id);
            return item;
        }
    }

    public RemoteItem RemoteUpdate(string id, string content)
    {
        lock (_gate)
        {
            var n = _nodes[id];
            n.Content = Encoding.UTF8.GetBytes(content);
            n.Item = Stamp(n.Item, n.Item.Version + 1, n.Content);
            Journal(id);
            return n.Item;
        }
    }

    public void RemoteRename(string id, string? newParentId, string newName)
    {
        lock (_gate)
        {
            var n = _nodes[id];
            n.Item = Stamp(n.Item with { ParentId = newParentId, Name = newName }, n.Item.Version, n.Content);
            Journal(id);
        }
    }

    public void RemoteDelete(string id)
    {
        lock (_gate)
        {
            foreach (var child in _nodes.Values.Where(x => x.Item.ParentId == id).Select(x => x.Item.Id).ToList()) RemoteDelete(child);
            _nodes.Remove(id);
            Journal(id);
        }
    }

    /// <summary>As permissões do item mudaram: o delta traz o item com o acesso novo.</summary>
    public void RemoteAccessChanged(string id)
    {
        lock (_gate)
        {
            _nodes[id].Item = Access(_nodes[id].Item);
            Journal(id);
        }
    }

    /// <summary>Guarda o servidor como está; chamar o resultado restaura (backup).</summary>
    public Action Backup()
    {
        lock (_gate)
        {
            var nodes = _nodes.ToDictionary(kv => kv.Key, kv => new Node { Item = kv.Value.Item, Content = kv.Value.Content });
            var journal = _journal.ToList();
            var seq = _seq;
            return () => { lock (_gate) { _nodes = nodes; _journal = journal; _seq = seq; } };
        }
    }

    // ---------------- IVaultApi
    public Task<ChangesPage> GetChangesAsync(string? cursor, int snapshotPage = 0, string? snapshotCursor = null, CancellationToken ct = default)
    {
        Call(cursor is null ? "snapshot" : $"changes:{cursor}");
        lock (_gate)
        {
            if (cursor is null)
                return Task.FromResult(new ChangesPage(_seq.ToString(), false, _nodes.Values.Select(n => n.Item).ToList(), Principal, true, null));
            var after = long.Parse(cursor);
            if (after > _seq) throw new CursorExpiredException("servidor restaurado", serverRolledBack: true);
            if (after < PrunedThrough) throw new CursorExpiredException("expirado");
            var ids = _journal.Where(j => j.Seq > after).Select(j => j.Id).Distinct().ToList();
            var items = ids.Select(id => _nodes.TryGetValue(id, out var n) ? n.Item : RemoteItem.Gone(id, "trashed")).ToList();
            return Task.FromResult(new ChangesPage(_seq.ToString(), false, items, Principal, false, null));
        }
    }

    public Task<IReadOnlyList<RemoteItem>> ListChildrenAsync(string? parentId, CancellationToken ct = default)
    {
        Call($"list:{parentId}");
        lock (_gate) return Task.FromResult<IReadOnlyList<RemoteItem>>(_nodes.Values.Select(n => n.Item).Where(i => i.ParentId == parentId).ToList());
    }

    public async Task<RemoteItem> UploadFileAsync(string? parentId, string fileName, string localPath, UploadOptions options, IProgress<long>? progress = null, CancellationToken ct = default)
    {
        Call($"upload:{fileName}:{options.IfMatch ?? (options.CreateOnly ? "*" : "-")}");
        var data = readLocal(localPath);
        if (HoldUploads.TryGetValue(fileName, out var hold)) await hold.ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        var during = DuringUpload;
        DuringUpload = null;
        during?.Invoke(fileName);
        lock (_gate)
        {
            var existing = FindByName(parentId, fileName);
            if (options.CreateOnly && existing is not null) throw new ConflictException("existe", existing.Etag, existing.Ctag, existing.Version);
            if (options.IfMatch is not null && existing?.Ctag != options.IfMatch) throw new ConflictException("mudou", existing?.Etag, existing?.Ctag, existing?.Version);
            Node node;
            if (existing is not null)
            {
                if (ReadOnlyIds.Contains(existing.Id)) throw new VaultApiException(HttpStatusCode.Forbidden, "FORBIDDEN", "só leitura");
                if (LockedIds.Contains(existing.Id)) throw new VaultApiException((HttpStatusCode)423, "NODE_LOCKED", "em edição por bia@empresa.com");
                node = _nodes[existing.Id];
                node.Item = Stamp(node.Item, node.Item.Version + 1, data);
            }
            else
            {
                var id = $"n{++_ids}";
                node = _nodes[id] = new Node { Item = Stamp(new RemoteItem { Id = id, ParentId = parentId, Name = fileName, Type = "file" }, 1, data) };
            }
            node.Content = data;
            Journal(node.Item.Id);
            if (!LoseNextUploadResponse) return node.Item;
            LoseNextUploadResponse = false;
            throw new HttpRequestException("a resposta se perdeu");
        }
    }

    public Task<RemoteItem> CreateFolderAsync(string? parentId, string name, CancellationToken ct = default)
    {
        Call($"folder:{name}");
        lock (_gate)
        {
            if (parentId is not null) NodeOrThrow(parentId);
            return Task.FromResult(FindByName(parentId, name) ?? RemoteCreate(parentId, name));
        }
    }

    public Task<RemoteItem> RenameOrMoveAsync(string nodeId, string? newName, string? newParentId, bool moveToRoot, string? ifMatch, CancellationToken ct = default)
    {
        Call($"rename:{nodeId}:{newName}:{newParentId}:{moveToRoot}");
        lock (_gate)
        {
            var n = NodeOrThrow(nodeId);
            if (ifMatch is not null && ifMatch != n.Item.Etag) throw new ConflictException("mudou", n.Item.Etag, n.Item.Ctag, n.Item.Version);
            if (LockedIds.Contains(nodeId)) throw new VaultApiException((HttpStatusCode)423, "NODE_LOCKED", "em edição por bia@empresa.com");
            if (ReadOnlyIds.Contains(nodeId)) throw new VaultApiException(HttpStatusCode.Forbidden, "FORBIDDEN", "sem permissão");
            var parent = newParentId ?? (moveToRoot ? null : n.Item.ParentId);
            var name = newName ?? n.Item.Name;
            if (_nodes.Values.Any(o => o.Item.Id != nodeId && o.Item.ParentId == parent && string.Equals(o.Item.Name, name, StringComparison.OrdinalIgnoreCase)))
                throw new VaultApiException(HttpStatusCode.Conflict, "PATH_ALREADY_EXISTS", "já existe");
            RemoteRename(nodeId, parent, name);
            return Task.FromResult(_nodes[nodeId].Item);
        }
    }

    public Task DeleteAsync(string nodeId, string? ifMatch, CancellationToken ct = default)
    {
        Call($"delete:{nodeId}");
        lock (_gate)
        {
            if (!_nodes.TryGetValue(nodeId, out var n)) return Task.CompletedTask;
            if (ifMatch is not null && ifMatch != n.Item.Etag) throw new ConflictException("mudou", n.Item.Etag, n.Item.Ctag, n.Item.Version);
            if (ReadOnlyIds.Contains(nodeId) || UndeletableIds.Contains(nodeId)) throw new VaultApiException(HttpStatusCode.Forbidden, "FORBIDDEN", "sem permissão");
            RemoteDelete(nodeId);
            return Task.CompletedTask;
        }
    }
}

/// <summary>Pasta de sincronização em memória com placeholders, identidade e estado "sincronizado".</summary>
internal sealed class FakeLocalFs(TestClock clock) : ILocalFileSystem
{
    internal sealed class Entry
    {
        public bool IsFolder;
        public bool IsPlaceholder;
        public bool InSync;
        public bool Hydrated;
        public bool ReadOnly;
        public byte[] Content = [];
        /// <summary>Tamanho informado pelo Windows, mesmo sem o conteúdo no disco.</summary>
        public long Size;
        public DateTime LastWriteUtc;
        public string? NodeId;
    }

    private const string Root = "C:\\Fake\\Root";
    private static readonly char Sep = Path.DirectorySeparatorChar;
    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<string> _ops = [];

    public IReadOnlyDictionary<string, Entry> Entries
    {
        get { lock (_gate) return new Dictionary<string, Entry>(_entries, StringComparer.OrdinalIgnoreCase); }
    }
    public IReadOnlyList<string> Ops { get { lock (_gate) return _ops.ToList(); } }
    public bool RootExists { get; set; } = true;
    public bool FailRefresh { get; set; }
    public int FailCreatePlaceholderTimes { get; set; }

    public byte[] ReadFull(string fullPath)
    {
        lock (_gate)
            return _entries.TryGetValue(fullPath.Substring(Root.Length + 1), out var e) ? e.Content : throw new FileNotFoundException(fullPath);
    }

    private DateTime Ago(double seconds) => clock.Now.UtcDateTime.AddSeconds(-seconds);

    // ---------------- Ações da pessoa ou dos programas
    public void UserCreate(string rel, string? content = null, DateTime? when = null)
    {
        lock (_gate)
        {
            var data = content is null ? [] : Encoding.UTF8.GetBytes(content);
            _entries[rel] = new Entry { IsFolder = content is null, Content = data, Size = data.Length, Hydrated = true, LastWriteUtc = when ?? Ago(60) };
        }
    }

    public void UserEdit(string rel, string content, DateTime? when = null)
    {
        lock (_gate)
        {
            var e = _entries[rel];
            e.Content = Encoding.UTF8.GetBytes(content);
            e.Size = e.Content.Length;
            e.Hydrated = true;
            e.InSync = false; // o filtro do Windows tira o "sincronizado" ao gravar
            e.LastWriteUtc = when ?? Ago(60);
        }
    }

    /// <summary>Abrir o arquivo baixa o conteúdo.</summary>
    public void UserOpen(string rel, string cloudContent)
    {
        lock (_gate)
        {
            _entries[rel].Content = Encoding.UTF8.GetBytes(cloudContent);
            _entries[rel].Hydrated = true;
        }
    }

    public void UserDelete(string rel)
    {
        lock (_gate) foreach (var key in Under(rel, includeSelf: true)) _entries.Remove(key);
    }

    public void UserMove(string from, string to) { lock (_gate) MoveKeys(from, to); }

    /// <summary>Volta da lixeira: o arquivo reaparece como era, com a identidade.</summary>
    public void Restore(string rel, Entry entry) { lock (_gate) _entries[rel] = entry; }

    public string Text(string rel) { lock (_gate) return Encoding.UTF8.GetString(_entries[rel].Content); }

    private List<string> Under(string rel, bool includeSelf) =>
        _entries.Keys.Where(k => k.StartsWith(rel + Sep, StringComparison.OrdinalIgnoreCase) || (includeSelf && k.Equals(rel, StringComparison.OrdinalIgnoreCase)))
            .OrderByDescending(k => k.Length).ToList();

    private void MoveKeys(string from, string to)
    {
        var moving = Under(from, includeSelf: true).Select(k => (Key: k, Entry: _entries[k])).ToList();
        if (moving.Count == 0) throw new FileNotFoundException(from);
        foreach (var (key, _) in moving) _entries.Remove(key);
        foreach (var (key, entry) in moving) _entries[to + key.Substring(from.Length)] = entry;
    }

    // ---------------- ILocalFileSystem
    public bool Exists(string relativePath) { lock (_gate) return _entries.ContainsKey(relativePath); }

    public LocalItem? Stat(string relativePath) { lock (_gate) return _entries.TryGetValue(relativePath, out var e) ? ToLocal(relativePath, e) : null; }

    private static LocalItem ToLocal(string rel, Entry e) =>
        new(rel, e.IsFolder, e.IsPlaceholder, e.InSync, e.Size, e.LastWriteUtc, e is { IsPlaceholder: true, Hydrated: false, IsFolder: false });

    public IEnumerable<LocalItem> Enumerate(string relativePath = "")
    {
        lock (_gate)
            return _entries.Where(kv => relativePath.Length == 0 || kv.Key.StartsWith(relativePath + Sep, StringComparison.OrdinalIgnoreCase))
                .OrderBy(kv => kv.Key.Count(c => c == Sep)).Select(kv => ToLocal(kv.Key, kv.Value)).ToList();
    }

    public string FullPath(string relativePath) => Root + "\\" + relativePath;
    public string? NodeIdOf(string relativePath) { lock (_gate) return _entries.TryGetValue(relativePath, out var e) && e.IsPlaceholder ? e.NodeId : null; }

    public void CreatePlaceholder(string parentRelativePath, string localName, RemoteItem item)
    {
        var rel = parentRelativePath.Length == 0 ? localName : Path.Combine(parentRelativePath, localName);
        lock (_gate)
        {
            _ops.Add($"create:{rel}");
            if (FailCreatePlaceholderTimes > 0)
            {
                FailCreatePlaceholderTimes--;
                throw new IOException("pasta em uso");
            }
            if (_entries.ContainsKey(rel)) throw new IOException("já existe: " + rel);
            if (parentRelativePath.Length > 0 && !_entries.ContainsKey(parentRelativePath)) throw new DirectoryNotFoundException(parentRelativePath);
            _entries[rel] = new Entry
            {
                IsFolder = item.IsFolder, IsPlaceholder = true, InSync = true, NodeId = item.Id, Size = item.SizeBytes,
                LastWriteUtc = (item.UpdatedAt ?? clock.Now).UtcDateTime, ReadOnly = !item.IsFolder && !item.CanWrite,
            };
        }
    }

    public void Move(string fromRelativePath, string toRelativePath)
    {
        lock (_gate)
        {
            _ops.Add($"move:{fromRelativePath}->{toRelativePath}");
            if (_entries.ContainsKey(toRelativePath) && !string.Equals(fromRelativePath, toRelativePath, StringComparison.OrdinalIgnoreCase))
                throw new IOException("já existe: " + toRelativePath);
            MoveKeys(fromRelativePath, toRelativePath);
        }
    }

    public bool Delete(string relativePath, bool isFolder)
    {
        lock (_gate)
        {
            _ops.Add($"delete:{relativePath}");
            var clean = true;
            foreach (var key in Under(relativePath, includeSelf: false))
            {
                var e = _entries[key];
                if (e.IsFolder ? Under(key, includeSelf: false).Count == 0 : e is { IsPlaceholder: true, InSync: true }) _entries.Remove(key);
                else clean = false;
            }
            var self = _entries[relativePath];
            if (!self.IsFolder && self is not { IsPlaceholder: true, InSync: true }) return false;
            if (clean) _entries.Remove(relativePath);
            return clean;
        }
    }

    public RefreshOutcome RefreshContent(string relativePath, RemoteItem item)
    {
        lock (_gate)
        {
            if (!_entries.TryGetValue(relativePath, out var e)) return RefreshOutcome.Missing;
            if (FailRefresh) throw new IOException("arquivo em uso");
            if (!e.InSync) return RefreshOutcome.LocallyModified;
            _ops.Add($"refresh:{relativePath}");
            e.Hydrated = false;
            e.Content = [];
            e.Size = item.SizeBytes;
            e.NodeId = item.Id;
            e.ReadOnly = !item.CanWrite;
            e.LastWriteUtc = (item.UpdatedAt ?? clock.Now).UtcDateTime;
            return RefreshOutcome.Updated;
        }
    }

    public void ApplyAccess(string relativePath, RemoteItem item) { lock (_gate) _entries[relativePath].ReadOnly = !item.IsFolder && !item.CanWrite; }

    public bool MarkInSync(string relativePath, RemoteItem item, LocalItem? unchangedSince = null)
    {
        lock (_gate)
        {
            var e = _entries[relativePath];
            if (unchangedSince is not null && (e.Size != unchangedSince.SizeBytes || e.LastWriteUtc != unchangedSince.LastWriteUtc)) return false;
            _ops.Add($"insync:{relativePath}");
            e.IsPlaceholder = true;
            e.InSync = true;
            e.NodeId = item.Id;
            return true;
        }
    }

    public void Detach(string relativePath)
    {
        lock (_gate)
        {
            var e = _entries[relativePath];
            e.IsPlaceholder = e.InSync = false;
            e.NodeId = null;
        }
    }

    public string ComputeSha256(string relativePath) { lock (_gate) return Compat.Sha256Hex(_entries[relativePath].Content); }
}
