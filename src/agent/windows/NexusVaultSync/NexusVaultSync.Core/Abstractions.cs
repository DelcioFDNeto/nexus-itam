namespace NexusVaultSync.Core;

/// <summary>O que o motor precisa da API (implementado por <see cref="VaultApiClient"/>).</summary>
public interface IVaultApi
{
    Task<ChangesPage> GetChangesAsync(string? cursor, int snapshotPage = 0, string? snapshotCursor = null, CancellationToken ct = default);
    Task<IReadOnlyList<RemoteItem>> ListChildrenAsync(string parentId, CancellationToken ct = default);
    Task<RemoteItem> UploadFileAsync(string? parentId, string fileName, string localPath, UploadOptions options, IProgress<long>? progress = null, CancellationToken ct = default);
    Task<RemoteItem> CreateFolderAsync(string? parentId, string name, CancellationToken ct = default);
    Task<RemoteItem> RenameOrMoveAsync(string nodeId, string? newName, string? newParentId, bool moveToRoot, string? ifMatch, CancellationToken ct = default);
    Task DeleteAsync(string nodeId, string? ifMatch, CancellationToken ct = default);
}

/// <summary>Estado de um item na pasta de sincronização.</summary>
public sealed record LocalItem(
    string RelativePath,
    bool IsFolder,
    bool IsPlaceholder,
    bool InSync,
    long SizeBytes,
    DateTime LastWriteUtc);

public enum RefreshOutcome
{
    Updated,
    /// <summary>O arquivo tem alterações locais ainda não enviadas: não foi tocado.</summary>
    LocallyModified,
    Missing,
}

/// <summary>
/// Operações locais. Na aplicação real é a Cloud Files API (placeholders);
/// nos testes, um sistema de arquivos em memória.
/// Todos os caminhos são relativos à pasta de sincronização ("" = raiz).
/// </summary>
public interface ILocalFileSystem
{
    bool Exists(string relativePath);
    LocalItem? Stat(string relativePath);
    IEnumerable<LocalItem> Enumerate();
    string FullPath(string relativePath);

    /// <summary>Cria um placeholder (arquivo sob demanda ou pasta) já marcado como sincronizado.</summary>
    void CreatePlaceholder(string parentRelativePath, string localName, RemoteItem item);

    void Move(string fromRelativePath, string toRelativePath);

    /// <summary>
    /// Remove o item se ele não tiver nada local por enviar. Em pastas, remove só
    /// o que está sincronizado e devolve false se sobrou algo do usuário.
    /// </summary>
    bool Delete(string relativePath, bool isFolder);

    /// <summary>Atualiza metadados e descarta o conteúdo antigo (baixado de novo ao abrir).</summary>
    RefreshOutcome RefreshContent(string relativePath, RemoteItem item, bool discardLocalChanges = false);

    /// <summary>Depois de enviar: vira placeholder (se ainda não era) e fica marcado como sincronizado.</summary>
    void MarkInSync(string relativePath, RemoteItem item);

    void CopyToNewFile(string fromRelativePath, string toRelativePath);

    /// <summary>Hash do conteúdo local (só chamado em arquivos já baixados).</summary>
    string ComputeSha256(string relativePath);
}

public interface ISyncLog
{
    void Info(string message);
    void Warn(string message);
    /// <summary>Algo que a pessoa precisa saber (conflito, permissão negada…).</summary>
    void Notify(string title, string message);
}

public sealed class NullSyncLog : ISyncLog
{
    public static readonly NullSyncLog Instance = new();
    public List<string> Lines { get; } = [];
    public void Info(string message) => Lines.Add("I " + message);
    public void Warn(string message) => Lines.Add("W " + message);
    public void Notify(string title, string message) => Lines.Add($"N {title}: {message}");
}
