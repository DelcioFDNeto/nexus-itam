using System.Security.Cryptography;
using NexusVaultSync.Core;

namespace NexusVaultSync.Tests;

/// <summary>Mini-servidor em memória com o mesmo contrato do cofre (delta por cursor, If-Match).</summary>
internal sealed class FakeVaultApi : IVaultApi
{
    private sealed class Node
    {
        public required RemoteItem Item;
        public byte[] Content = [];
    }

    private readonly Dictionary<string, Node> _nodes = new();
    private readonly List<(long Seq, string Id)> _journal = [];
    private long _seq;
    private int _ids;

    public string Principal { get; set; } = "p1";
    public long PrunedThrough { get; set; }
    public List<string> Calls { get; } = [];
    public HashSet<string> ReadOnlyIds { get; } = [];

    /// <summary>Executa uma vez, no meio do próximo envio (ex.: o usuário salva de novo).</summary>
    public Action<string>? DuringUpload { get; set; }

    public IReadOnlyDictionary<string, RemoteItem> Items => _nodes.ToDictionary(kv => kv.Key, kv => kv.Value.Item);
    public byte[] ContentOf(string id) => _nodes[id].Content;
    public RemoteItem? FindByName(string? parentId, string name) =>
        _nodes.Values.Select(n => n.Item).FirstOrDefault(i => i.ParentId == parentId && i.Name == name);

    private static string Sha(byte[] data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    private RemoteItem Stamp(RemoteItem item, int version, byte[] content) => item with
    {
        Version = version,
        SizeBytes = content.Length,
        Sha256 = item.IsFolder ? null : Sha(content),
        Ctag = $"\"c{version}.{(item.IsFolder ? "0" : Sha(content)[..8])}\"",
        Etag = $"\"e{++_seq}\"",
        EffectiveAccess = ReadOnlyIds.Contains(item.Id) ? "reader" : "editor",
        UpdatedAt = DateTimeOffset.UtcNow,
    };

    private void Journal(string id) => _journal.Add((++_seq, id));

    // ---------------- Ações remotas (simulam outra pessoa usando o cofre)
    public RemoteItem RemoteCreate(string? parentId, string name, string? content = null)
    {
        var id = $"n{++_ids}";
        var data = content is null ? [] : System.Text.Encoding.UTF8.GetBytes(content);
        var item = Stamp(new RemoteItem { Id = id, ParentId = parentId, Name = name, Type = content is null ? "folder" : "file" }, 1, data);
        _nodes[id] = new Node { Item = item, Content = data };
        Journal(id);
        return item;
    }

    public RemoteItem RemoteUpdate(string id, string content)
    {
        var n = _nodes[id];
        var data = System.Text.Encoding.UTF8.GetBytes(content);
        n.Item = Stamp(n.Item, n.Item.Version + 1, data);
        n.Content = data;
        Journal(id);
        return n.Item;
    }

    public void RemoteRename(string id, string? newParentId, string newName)
    {
        var n = _nodes[id];
        n.Item = Stamp(n.Item with { ParentId = newParentId, Name = newName }, n.Item.Version, n.Content);
        Journal(id);
    }

    public void RemoteDelete(string id)
    {
        foreach (var child in _nodes.Values.Where(x => x.Item.ParentId == id).Select(x => x.Item.Id).ToList()) RemoteDelete(child);
        _nodes.Remove(id);
        Journal(id);
    }

    // ---------------- IVaultApi
    public Task<ChangesPage> GetChangesAsync(string? cursor, int snapshotPage = 0, string? snapshotCursor = null, CancellationToken ct = default)
    {
        Calls.Add(cursor is null ? "snapshot" : $"changes:{cursor}");
        if (cursor is null)
        {
            var all = _nodes.Values.Select(n => n.Item).ToList();
            return Task.FromResult(new ChangesPage(_seq.ToString(), false, all, Principal, true, null));
        }
        var after = long.Parse(cursor);
        if (after < PrunedThrough) throw new CursorExpiredException("expirado");
        var ids = _journal.Where(j => j.Seq > after).Select(j => j.Id).Distinct().ToList();
        var items = ids.Select(id => _nodes.TryGetValue(id, out var n) ? n.Item : new RemoteItem { Id = id, Deleted = true, DeletedReason = "trashed" }).ToList();
        return Task.FromResult(new ChangesPage(_seq.ToString(), false, items, Principal, false, null));
    }

    public Task<IReadOnlyList<RemoteItem>> ListChildrenAsync(string parentId, CancellationToken ct = default) =>
        Task.FromResult<IReadOnlyList<RemoteItem>>(_nodes.Values.Select(n => n.Item).Where(i => i.ParentId == parentId).ToList());

    public Task<RemoteItem> UploadFileAsync(string? parentId, string fileName, string localPath, UploadOptions options, IProgress<long>? progress = null, CancellationToken ct = default)
    {
        Calls.Add($"upload:{fileName}:{options.IfMatch ?? (options.CreateOnly ? "*" : "-")}");
        var data = FakeLocalFs.ReadForUpload(localPath);
        var during = DuringUpload;
        DuringUpload = null;
        during?.Invoke(fileName);
        var existing = FindByName(parentId, fileName);
        if (options.CreateOnly && existing is not null) throw new ConflictException("existe", existing.Etag, existing.Ctag, existing.Version);
        if (options.IfMatch is not null && (existing is null || existing.Ctag != options.IfMatch))
            throw new ConflictException("mudou", existing?.Etag, existing?.Ctag, existing?.Version);
        if (existing is not null)
        {
            if (ReadOnlyIds.Contains(existing.Id)) throw new VaultApiException(System.Net.HttpStatusCode.Forbidden, "FORBIDDEN", "só leitura");
            var n = _nodes[existing.Id];
            n.Item = Stamp(n.Item, n.Item.Version + 1, data);
            n.Content = data;
            Journal(existing.Id);
            return Task.FromResult(n.Item);
        }
        var id = $"n{++_ids}";
        var item = Stamp(new RemoteItem { Id = id, ParentId = parentId, Name = fileName, Type = "file" }, 1, data);
        _nodes[id] = new Node { Item = item, Content = data };
        Journal(id);
        return Task.FromResult(item);
    }

    public Task<RemoteItem> CreateFolderAsync(string? parentId, string name, CancellationToken ct = default)
    {
        Calls.Add($"folder:{name}");
        return Task.FromResult(FindByName(parentId, name) ?? RemoteCreate(parentId, name));
    }

    public Task<RemoteItem> RenameOrMoveAsync(string nodeId, string? newName, string? newParentId, bool moveToRoot, string? ifMatch, CancellationToken ct = default)
    {
        Calls.Add($"rename:{nodeId}:{newName}:{newParentId}:{moveToRoot}");
        var n = _nodes[nodeId];
        if (ifMatch is not null && ifMatch != n.Item.Etag) throw new ConflictException("mudou", n.Item.Etag, n.Item.Ctag, n.Item.Version);
        RemoteRename(nodeId, newParentId ?? (moveToRoot ? null : n.Item.ParentId), newName ?? n.Item.Name);
        return Task.FromResult(_nodes[nodeId].Item);
    }

    public Task DeleteAsync(string nodeId, string? ifMatch, CancellationToken ct = default)
    {
        Calls.Add($"delete:{nodeId}");
        if (_nodes.TryGetValue(nodeId, out var n) && ifMatch is not null && ifMatch != n.Item.Etag)
            throw new ConflictException("mudou", n.Item.Etag, n.Item.Ctag, n.Item.Version);
        if (n is not null) RemoteDelete(nodeId);
        return Task.CompletedTask;
    }
}

/// <summary>Pasta de sincronização em memória com placeholders e estado "sincronizado".</summary>
internal sealed class FakeLocalFs : ILocalFileSystem
{
    internal sealed class Entry
    {
        public bool IsFolder;
        public bool IsPlaceholder;
        public bool InSync;
        public bool Hydrated;
        public byte[] Content = [];
        public DateTime LastWriteUtc = DateTime.UtcNow.AddMinutes(-10);
        public string? NodeId;
    }

    private static readonly Dictionary<string, byte[]> UploadSources = new();
    public Dictionary<string, Entry> Entries { get; } = new(StringComparer.OrdinalIgnoreCase);
    public List<string> Ops { get; } = [];

    public static byte[] ReadForUpload(string fullPath) => UploadSources[fullPath];

    // ---------------- Ações do usuário no Explorer
    public void UserCreate(string rel, string? content = null, DateTime? when = null) =>
        Entries[rel] = new Entry
        {
            IsFolder = content is null,
            Content = content is null ? [] : System.Text.Encoding.UTF8.GetBytes(content),
            Hydrated = true,
            LastWriteUtc = when ?? DateTime.UtcNow.AddMinutes(-1),
        };

    public void UserEdit(string rel, string content, DateTime? when = null)
    {
        var e = Entries[rel];
        e.Content = System.Text.Encoding.UTF8.GetBytes(content);
        e.Hydrated = true;
        e.InSync = false; // o filtro do Windows tira o "sincronizado" ao gravar
        e.LastWriteUtc = when ?? DateTime.UtcNow.AddMinutes(-1);
    }

    public string Text(string rel) => System.Text.Encoding.UTF8.GetString(Entries[rel].Content);

    // ---------------- ILocalFileSystem
    public bool Exists(string relativePath) => Entries.ContainsKey(relativePath);

    public LocalItem? Stat(string relativePath) =>
        Entries.TryGetValue(relativePath, out var e) ? ToLocal(relativePath, e) : null;

    private static LocalItem ToLocal(string rel, Entry e) => new(rel, e.IsFolder, e.IsPlaceholder, e.InSync, e.Content.Length, e.LastWriteUtc);

    public IEnumerable<LocalItem> Enumerate() => Entries.Select(kv => ToLocal(kv.Key, kv.Value)).ToList();

    public string FullPath(string relativePath)
    {
        var full = Path.Combine("C:\\Fake\\Root", relativePath);
        if (Entries.TryGetValue(relativePath, out var e)) UploadSources[full] = e.Content;
        return full;
    }

    public void CreatePlaceholder(string parentRelativePath, string localName, RemoteItem item)
    {
        var rel = parentRelativePath.Length == 0 ? localName : Path.Combine(parentRelativePath, localName);
        Ops.Add($"create:{rel}");
        if (FailCreatePlaceholderTimes > 0)
        {
            FailCreatePlaceholderTimes--;
            throw new IOException("pasta em uso");
        }
        if (Entries.ContainsKey(rel)) throw new IOException("já existe: " + rel);
        Entries[rel] = new Entry { IsFolder = item.IsFolder, IsPlaceholder = true, InSync = true, NodeId = item.Id };
    }

    public void Move(string fromRelativePath, string toRelativePath)
    {
        Ops.Add($"move:{fromRelativePath}->{toRelativePath}");
        var prefix = fromRelativePath + Path.DirectorySeparatorChar;
        foreach (var key in Entries.Keys.Where(k => k.Equals(fromRelativePath, StringComparison.OrdinalIgnoreCase) || k.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)).ToList())
        {
            var e = Entries[key];
            Entries.Remove(key);
            Entries[toRelativePath + key[fromRelativePath.Length..]] = e;
        }
    }

    public bool Delete(string relativePath, bool isFolder)
    {
        Ops.Add($"delete:{relativePath}");
        var prefix = relativePath + Path.DirectorySeparatorChar;
        var clean = true;
        foreach (var key in Entries.Keys.Where(k => k.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)).OrderByDescending(k => k.Length).ToList())
        {
            var e = Entries[key];
            if (e.IsFolder || (e.IsPlaceholder && e.InSync)) Entries.Remove(key);
            else clean = false;
        }
        var self = Entries[relativePath];
        if (!self.IsFolder && !(self.IsPlaceholder && self.InSync)) return false;
        if (clean) Entries.Remove(relativePath);
        return clean;
    }

    public RefreshOutcome RefreshContent(string relativePath, RemoteItem item, bool discardLocalChanges = false)
    {
        if (!Entries.TryGetValue(relativePath, out var e)) return RefreshOutcome.Missing;
        if (FailRefresh) throw new IOException("arquivo em uso");
        if (!e.InSync && !discardLocalChanges) return RefreshOutcome.LocallyModified;
        Ops.Add($"refresh:{relativePath}");
        e.Hydrated = false;
        e.Content = [];
        e.InSync = true;
        return RefreshOutcome.Updated;
    }

    public void MarkInSync(string relativePath, RemoteItem item)
    {
        Ops.Add($"insync:{relativePath}");
        var e = Entries[relativePath];
        e.IsPlaceholder = true;
        e.InSync = true;
        e.NodeId = item.Id;
    }

    public bool FailRefresh { get; set; }
    public int FailCreatePlaceholderTimes { get; set; }

    public string ComputeSha256(string relativePath) =>
        Convert.ToHexString(SHA256.HashData(Entries[relativePath].Content)).ToLowerInvariant();

    public void CopyToNewFile(string fromRelativePath, string toRelativePath)
    {
        Ops.Add($"copy:{fromRelativePath}->{toRelativePath}");
        var src = Entries[fromRelativePath];
        Entries[toRelativePath] = new Entry { Content = src.Content.ToArray(), Hydrated = true, LastWriteUtc = DateTime.UtcNow.AddMinutes(-1) };
    }
}
