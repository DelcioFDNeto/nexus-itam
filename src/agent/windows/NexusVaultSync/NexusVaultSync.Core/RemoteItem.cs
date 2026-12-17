using System.Text.Json;

namespace NexusVaultSync.Core;

/// <summary>
/// Item do cofre como o servidor o descreve (delta, retrato ou resposta de upload).
/// </summary>
public sealed record RemoteItem
{
    public required string Id { get; init; }
    public string? ParentId { get; init; }
    public string Name { get; init; } = "";
    public string Type { get; init; } = "file";
    public long SizeBytes { get; init; }
    public string? Sha256 { get; init; }
    public int Version { get; init; } = 1;
    public string? Etag { get; init; }
    public string? Ctag { get; init; }
    public DateTimeOffset? CreatedAt { get; init; }
    public DateTimeOffset? UpdatedAt { get; init; }
    public string? LockedByEmail { get; init; }
    public string? EffectiveAccess { get; init; }

    /// <summary>O item sumiu para esta pessoa (lixeira, exclusão definitiva ou perda de acesso).</summary>
    public bool Deleted { get; init; }
    public string? DeletedReason { get; init; }

    /// <summary>A subárvore é grande demais para vir no delta: liste a pasta.</summary>
    public bool ResyncSubtree { get; init; }

    public bool IsFolder => string.Equals(Type, "folder", StringComparison.OrdinalIgnoreCase);

    /// <summary>Pode gravar (enviar alterações) neste item.</summary>
    public bool CanWrite => EffectiveAccess is "editor" or "full_control";

    /// <summary>
    /// Lê tanto o formato do delta (sha256/version) quanto o de nó serializado
    /// pelas rotas comuns (sha256Hash/currentVersion).
    /// </summary>
    public static RemoteItem FromJson(JsonElement e)
    {
        string? Str(string name) =>
            e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        long Long(string name) =>
            e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt64() : 0;
        bool Bool(string name) =>
            e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;
        DateTimeOffset? Time(string name) =>
            Str(name) is { } s && DateTimeOffset.TryParse(s, out var t) ? t : null;

        var version = Long("version");
        if (version == 0) version = Long("currentVersion");

        return new RemoteItem
        {
            Id = Str("id") ?? throw new FormatException("Item sem id."),
            ParentId = Str("parentId"),
            Name = Str("name") ?? "",
            Type = Str("type") ?? Str("nodeType") ?? "file",
            SizeBytes = Long("sizeBytes"),
            Sha256 = Str("sha256") ?? Str("sha256Hash"),
            Version = version > 0 ? (int)version : 1,
            Etag = Str("etag"),
            Ctag = Str("ctag"),
            CreatedAt = Time("createdAt"),
            UpdatedAt = Time("updatedAt"),
            LockedByEmail = Str("lockedByEmail"),
            EffectiveAccess = Str("effectiveAccess"),
            Deleted = Bool("deleted"),
            DeletedReason = Str("reason"),
            ResyncSubtree = Bool("resyncSubtree"),
        };
    }
}

/// <summary>Uma página do delta (ou do retrato inicial).</summary>
public sealed record ChangesPage(
    string Cursor,
    bool HasMore,
    IReadOnlyList<RemoteItem> Items,
    string? Principal,
    bool Snapshot,
    int? NextSnapshotPage);
