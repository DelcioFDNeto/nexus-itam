namespace NexusVaultSync.Core;

/// <summary>O que o motor precisa da API (implementado por <see cref="VaultApiClient"/>).</summary>
public interface IVaultApi
{
    Task<ChangesPage> GetChangesAsync(string? cursor, int snapshotPage = 0, string? snapshotCursor = null, CancellationToken ct = default);
    /// <summary>Filhos de uma pasta (null = raiz do cofre).</summary>
    Task<IReadOnlyList<RemoteItem>> ListChildrenAsync(string? parentId, CancellationToken ct = default);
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
    DateTime LastWriteUtc,
    /// <summary>O conteúdo (ou parte dele) só existe na nuvem.</summary>
    bool IsPartial = false);

public enum RefreshOutcome
{
    Updated,
    /// <summary>O arquivo tem alterações locais ainda não enviadas: não foi tocado.</summary>
    LocallyModified,
    Missing,
}

/// <summary>
/// Operações locais. No Windows é a Cloud Files API (placeholders); nos testes,
/// um sistema de arquivos em memória; em outras plataformas, uma pasta espelhada.
/// Todos os caminhos são relativos à pasta de sincronização ("" = raiz).
/// </summary>
public interface ILocalFileSystem
{
    /// <summary>
    /// A pasta de sincronização está acessível. Disco externo desconectado ou
    /// pasta apagada não podem ser lidos como "a pessoa excluiu tudo".
    /// </summary>
    bool RootExists { get; }

    bool Exists(string relativePath);
    LocalItem? Stat(string relativePath);

    /// <summary>Tudo abaixo de <paramref name="relativePath"/>, pastas antes do que está dentro delas.</summary>
    IEnumerable<LocalItem> Enumerate(string relativePath = "");

    string FullPath(string relativePath);

    /// <summary>
    /// Id do item do cofre guardado no próprio arquivo: segue com ele quando é
    /// renomeado ou movido. Null em arquivos comuns.
    /// </summary>
    string? NodeIdOf(string relativePath);

    /// <summary>Cria um placeholder (arquivo sob demanda ou pasta) já marcado como sincronizado.</summary>
    void CreatePlaceholder(string parentRelativePath, string localName, RemoteItem item);

    void Move(string fromRelativePath, string toRelativePath);

    /// <summary>
    /// Remove o item se ele não tiver nada local por enviar. Em pastas, remove só
    /// o que está sincronizado e devolve false se sobrou algo do usuário.
    /// </summary>
    bool Delete(string relativePath, bool isFolder);

    /// <summary>Atualiza metadados e descarta o conteúdo antigo (baixado de novo ao abrir).</summary>
    RefreshOutcome RefreshContent(string relativePath, RemoteItem item);

    /// <summary>Reflete a permissão atual (somente leitura ou não) sem mexer no conteúdo.</summary>
    void ApplyAccess(string relativePath, RemoteItem item);

    /// <summary>
    /// Depois de enviar: vira placeholder (se ainda não era) e fica marcado como
    /// sincronizado. Com <paramref name="unchangedSince"/>, só se o arquivo ainda
    /// é aquele; senão devolve false, e a gravação nova continua por enviar.
    /// </summary>
    bool MarkInSync(string relativePath, RemoteItem item, LocalItem? unchangedSince = null);

    /// <summary>
    /// Desvincula o arquivo do item do cofre: vira um arquivo comum, com o mesmo
    /// conteúdo. Usado na cópia de conflito, que passa a ser um item novo.
    /// </summary>
    void Detach(string relativePath);

    /// <summary>Hash do conteúdo local (só chamado em arquivos já baixados).</summary>
    string ComputeSha256(string relativePath);
}

public interface ISyncLog
{
    void Info(string message);
    void Warn(string message);
    /// <summary>Algo que a pessoa precisa saber (conflito, permissão negada…).</summary>
    void Notify(string title, string message);
    /// <summary>Algo que aconteceu com um arquivo, para a lista de atividade recente.</summary>
    void Activity(ActivityKind kind, string relativePath);
}

public enum ActivityKind
{
    Uploaded,
    Updated,
    Downloaded,
    Deleted,
    Renamed,
    /// <summary>Mudou na nuvem e chegou a este computador.</summary>
    Received,
    Removed,
    Conflict,
}

public sealed class NullSyncLog : ISyncLog
{
    private readonly List<string> _lines = [];
    public IReadOnlyList<string> Lines { get { lock (_lines) return _lines.ToList(); } }
    private void Add(string line) { lock (_lines) _lines.Add(line); }
    public void Info(string message) => Add("I " + message);
    public void Warn(string message) => Add("W " + message);
    public void Notify(string title, string message) => Add($"N {title}: {message}");
    public void Activity(ActivityKind kind, string relativePath) => Add($"A {kind}: {relativePath}");
}

/// <summary>A pasta de sincronização não está acessível (disco desconectado, pasta apagada ou movida).</summary>
public sealed class SyncRootMissingException() : IOException("A pasta de sincronização não foi encontrada.");

/// <summary>Arquivo que não sincronizou e por quê. Some sozinho quando resolve.</summary>
public sealed record SyncIssue(string RelativePath, string Kind, string Message, DateTimeOffset Since);
