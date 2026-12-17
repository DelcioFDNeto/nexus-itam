using System.Text.Json;

namespace NexusVaultSync.Core;

/// <summary>O que o sincronizador sabe de um item: o lado remoto e o nome local.</summary>
public sealed class SyncEntry
{
    public required string NodeId { get; set; }
    public string? ParentId { get; set; }
    public required string RemoteName { get; set; }
    public required string LocalName { get; set; }
    public bool IsFolder { get; set; }
    public long SizeBytes { get; set; }
    public string? Sha256 { get; set; }
    public int Version { get; set; } = 1;
    public string? Etag { get; set; }
    public string? Ctag { get; set; }
    public DateTimeOffset? UpdatedAt { get; set; }
    public bool CanWrite { get; set; }
}

public sealed class SyncStateData
{
    public string? Cursor { get; set; }
    public string? Principal { get; set; }
    public Dictionary<string, SyncEntry> Entries { get; set; } = new(StringComparer.Ordinal);

    /// <summary>Mudanças remotas que não puderam ser aplicadas (arquivo em uso, etc.): tenta de novo.</summary>
    public List<RemoteItem> PendingRemote { get; set; } = [];
}

/// <summary>
/// Estado local (cursor + mapa id ↔ caminho) gravado de forma atômica em JSON.
/// Os caminhos locais são relativos à pasta de sincronização.
/// </summary>
public sealed class SyncStateStore
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = false };
    private readonly string _path;
    private readonly object _gate = new();
    private readonly object _saveGate = new();
    private SyncStateData _data;

    private SyncStateStore(string path, SyncStateData data)
    {
        _path = path;
        _data = data;
    }

    public static SyncStateStore Load(string path)
    {
        SyncStateData data;
        try
        {
            data = File.Exists(path)
                ? JsonSerializer.Deserialize<SyncStateData>(File.ReadAllText(path), Json) ?? new SyncStateData()
                : new SyncStateData();
        }
        catch (JsonException)
        {
            // Estado corrompido: volta ao retrato completo (nada local é apagado)
            data = new SyncStateData();
        }
        data.Entries = new Dictionary<string, SyncEntry>(data.Entries, StringComparer.Ordinal);
        return new SyncStateStore(path, data);
    }

    public string? Cursor
    {
        get { lock (_gate) return _data.Cursor; }
        set { lock (_gate) _data.Cursor = value; }
    }

    public string? Principal
    {
        get { lock (_gate) return _data.Principal; }
        set { lock (_gate) _data.Principal = value; }
    }

    public int Count
    {
        get { lock (_gate) return _data.Entries.Count; }
    }

    public void Save()
    {
        // Exclusões pelo Explorer gravam em paralelo com a passada de sincronização
        lock (_saveGate)
        {
            string json;
            lock (_gate) json = JsonSerializer.Serialize(_data, Json);
            Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
            var tmp = _path + ".tmp";
            File.WriteAllText(tmp, json);
            File.Move(tmp, _path, overwrite: true);
        }
    }

    public IReadOnlyList<RemoteItem> TakePendingRemote()
    {
        lock (_gate)
        {
            var pending = _data.PendingRemote;
            _data.PendingRemote = [];
            return pending;
        }
    }

    public void AddPendingRemote(RemoteItem item)
    {
        lock (_gate)
        {
            _data.PendingRemote.RemoveAll(p => p.Id == item.Id);
            _data.PendingRemote.Add(item);
        }
    }

    public int PendingRemoteCount
    {
        get { lock (_gate) return _data.PendingRemote.Count; }
    }

    public void Reset()
    {
        lock (_gate) _data = new SyncStateData();
    }

    public SyncEntry? Get(string nodeId)
    {
        lock (_gate) return _data.Entries.TryGetValue(nodeId, out var e) ? e : null;
    }

    public void Upsert(SyncEntry entry)
    {
        lock (_gate) _data.Entries[entry.NodeId] = entry;
    }

    /// <summary>Remove o item e tudo abaixo dele; devolve os ids removidos.</summary>
    public IReadOnlyList<string> RemoveSubtree(string nodeId)
    {
        lock (_gate)
        {
            var removed = new List<string>();
            var queue = new Queue<string>();
            queue.Enqueue(nodeId);
            while (queue.Count > 0)
            {
                var id = queue.Dequeue();
                if (!_data.Entries.Remove(id)) continue;
                removed.Add(id);
                foreach (var child in _data.Entries.Values.Where(e => e.ParentId == id).Select(e => e.NodeId).ToList())
                    queue.Enqueue(child);
            }
            return removed;
        }
    }

    public IReadOnlyList<SyncEntry> Children(string? parentId)
    {
        lock (_gate) return _data.Entries.Values.Where(e => e.ParentId == parentId).ToList();
    }

    public IReadOnlyList<SyncEntry> All()
    {
        lock (_gate) return _data.Entries.Values.ToList();
    }

    /// <summary>Caminho relativo local (ex.: "Setores\\Financeiro\\Orçamento.xlsx"), ou null se a cadeia está incompleta.</summary>
    public string? RelativePath(string nodeId)
    {
        lock (_gate)
        {
            var parts = new Stack<string>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var cursor = nodeId;
            while (cursor is not null)
            {
                if (!seen.Add(cursor) || !_data.Entries.TryGetValue(cursor, out var e)) return null;
                parts.Push(e.LocalName);
                cursor = e.ParentId;
            }
            return string.Join(Path.DirectorySeparatorChar, parts);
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
                current = _data.Entries.Values.FirstOrDefault(e => e.ParentId == parentId && string.Equals(e.LocalName, seg, StringComparison.OrdinalIgnoreCase));
                if (current is null) return null;
                parentId = current.NodeId;
            }
            return current;
        }
    }
}
