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

    /// <summary>
    /// Se a pessoa pode excluir ou tirar o item da pasta. Nulo quando a resposta
    /// não informa (servidor antigo ou resposta de envio): vale o que já se sabia.
    /// </summary>
    public bool? CanDelete { get; init; }

    /// <summary>O item sumiu para esta pessoa (lixeira, exclusão definitiva ou perda de acesso).</summary>
    public bool Deleted { get; init; }
    public string? DeletedReason { get; init; }

    /// <summary>A subárvore é grande demais para vir no delta: liste a pasta.</summary>
    public bool ResyncSubtree { get; init; }

    public bool IsFolder => string.Equals(Type, "folder", StringComparison.OrdinalIgnoreCase);

    /// <summary>Pode gravar (enviar alterações) neste item.</summary>
    public bool CanWrite => EffectiveAccess is "editor" or "full_control";

    public static RemoteItem Gone(string id, string reason) => new() { Id = id, Deleted = true, DeletedReason = reason };

    /// <summary>
    /// Lê tanto o formato do delta (sha256/version) quanto o de nó serializado
    /// pelas rotas comuns (sha256Hash/currentVersion).
    /// </summary>
    public static RemoteItem FromJson(JsonValue e)
    {
        var version = e["version"].AsLong() ?? e["currentVersion"].AsLong() ?? 1;
        return new RemoteItem
        {
            Id = e["id"].AsString() ?? throw new FormatException("Item sem id."),
            ParentId = e["parentId"].AsString(),
            Name = e["name"].AsString() ?? "",
            Type = e["type"].AsString() ?? e["nodeType"].AsString() ?? "file",
            SizeBytes = e["sizeBytes"].AsLong() ?? 0,
            Sha256 = e["sha256"].AsString() ?? e["sha256Hash"].AsString(),
            Version = version > 0 ? (int)version : 1,
            Etag = e["etag"].AsString(),
            Ctag = e["ctag"].AsString(),
            CreatedAt = e["createdAt"].AsTime(),
            UpdatedAt = e["updatedAt"].AsTime(),
            LockedByEmail = e["lockedByEmail"].AsString(),
            EffectiveAccess = e["effectiveAccess"].AsString(),
            CanDelete = e["canDelete"].AsBoolOrNull(),
            Deleted = e["deleted"].AsBool(),
            DeletedReason = e["reason"].AsString(),
            ResyncSubtree = e["resyncSubtree"].AsBool(),
        };
    }

    /// <summary>Formato do delta: o que <see cref="FromJson"/> lê de volta.</summary>
    public Dictionary<string, object?> ToJson() => new()
    {
        ["id"] = Id,
        ["parentId"] = ParentId,
        ["name"] = Name,
        ["type"] = Type,
        ["sizeBytes"] = SizeBytes,
        ["sha256"] = Sha256,
        ["version"] = Version,
        ["etag"] = Etag,
        ["ctag"] = Ctag,
        ["createdAt"] = CreatedAt,
        ["updatedAt"] = UpdatedAt,
        ["lockedByEmail"] = LockedByEmail,
        ["effectiveAccess"] = EffectiveAccess,
        ["canDelete"] = CanDelete,
        ["deleted"] = Deleted,
        ["reason"] = DeletedReason,
        ["resyncSubtree"] = ResyncSubtree,
    };
}

/// <summary>Uma página do delta (ou do retrato inicial).</summary>
public sealed record ChangesPage(
    string Cursor,
    bool HasMore,
    IReadOnlyList<RemoteItem> Items,
    string? Principal,
    bool Snapshot,
    int? NextSnapshotPage);
