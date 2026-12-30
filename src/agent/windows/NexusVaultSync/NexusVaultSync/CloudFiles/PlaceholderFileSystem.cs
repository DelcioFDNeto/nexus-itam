using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using NexusVaultSync.Core;
using static NexusVaultSync.CloudFiles.Native;

namespace NexusVaultSync.CloudFiles;

/// <summary>
/// O que o Windows guarda em cada arquivo para o sincronizador: o item do cofre e
/// a versão que o arquivo descreve. É ela que será baixada ao abrir, inteira,
/// mesmo que a nuvem já tenha outra: o programa que abriu já sabe o tamanho.
/// </summary>
internal readonly record struct PlaceholderIdentity(string NodeId, int? Version)
{
    public static byte[] Of(RemoteItem item) => Encoding.UTF8.GetBytes(item.IsFolder ? item.Id : $"{item.Id}@{item.Version}");

    public static unsafe PlaceholderIdentity? Read(byte* data, uint length)
    {
        if (data is null || length == 0) return null;
        var text = Encoding.UTF8.GetString(data, (int)length);
        var at = text.LastIndexOf('@');
        return at < 0 ? new(text, null) : new(text.Substring(0, at), int.TryParse(text.Substring(at + 1), out var version) ? version : null);
    }
}

/// <summary>
/// Pasta de sincronização sobre a Cloud Files API do Windows: arquivos sob
/// demanda (placeholders), estado "sincronizado" e conversão de arquivos novos.
/// </summary>
internal sealed unsafe class PlaceholderFileSystem(string syncRoot) : ILocalFileSystem
{
    private readonly BackgroundHydrator _hydrator = new();

    public string Root { get; } = Path.GetFullPath(syncRoot).TrimEnd(Path.DirectorySeparatorChar);

    /// <summary>Acima do limite clássico do Windows, o caminho só abre com este prefixo.</summary>
    internal static string Long(string fullPath) =>
        fullPath.Length < 240 || fullPath.StartsWith(@"\\", StringComparison.Ordinal) ? fullPath : @"\\?\" + fullPath;

    public string FullPath(string relativePath) => Long(relativePath.Length == 0 ? Root : Root + Path.DirectorySeparatorChar + relativePath);

    /// <summary>Volume e número da pasta no disco. Muda se ela for apagada e criada de novo.</summary>
    public static string FolderId(string fullPath)
    {
        using var handle = Open(fullPath, FileReadAttributes);
        var id = Query<FileIdInfo>(handle, FileIdInfoClass, fullPath);
        return $"{id.VolumeSerialNumber:x}-{id.FileIdHigh:x}-{id.FileIdLow:x}";
    }

    public bool RootExists => Directory.Exists(Root);
    public bool Exists(string relativePath) => ReadEntry(FullPath(relativePath)) is not null;

    // ------------------------------------------------------------------
    // Leitura de estado
    // ------------------------------------------------------------------
    internal readonly record struct Entry(string Name, uint Attributes, uint ReparseTag, long Size, DateTime LastWriteUtc)
    {
        public uint State { get; } = CfGetPlaceholderStateFromAttributeTag(Attributes, ReparseTag);
        public bool IsFolder => (Attributes & AttributeDirectory) != 0;
        /// <summary>Junção ou link: aponta para fora, nunca é seguido nem sincronizado.</summary>
        public bool IsLink => (Attributes & AttributeReparsePoint) != 0 && (ReparseTag & TagNameSurrogate) != 0;
        public bool IsPlaceholder => State != StateInvalid && (State & StatePlaceholder) != 0;
        public bool InSync => IsPlaceholder && (State & StateInSync) != 0;
        public bool IsPartial => IsPlaceholder && !IsFolder && (State & StatePartiallyOnDisk) != 0;
        public bool IsPinned => (Attributes & AttributePinned) != 0;
        public bool IsUnpinned => (Attributes & AttributeUnpinned) != 0;
        /// <summary>Oculto e de sistema: coisas do próprio Windows (Lixeira, desktop.ini).</summary>
        public bool IsWindowsOwn => (Attributes & (AttributeHidden | AttributeSystem)) == (AttributeHidden | AttributeSystem);
    }

    /// <summary>Acesso só a atributos: não disputa com o Office aberto nem baixa o conteúdo.</summary>
    internal static SafeFileHandle Open(string fullPath, uint access, uint share = ShareRead | ShareWrite | ShareDelete, bool openLink = false)
    {
        var handle = CreateFileW(fullPath, access, share, IntPtr.Zero, 3 /* OPEN_EXISTING */, FlagBackupSemantics | (openLink ? FlagOpenReparsePoint : 0), IntPtr.Zero);
        if (!handle.IsInvalid) return handle;
        var error = Marshal.GetLastWin32Error();
        handle.Dispose();
        throw ToException(error, $"Não foi possível abrir '{Path.GetFileName(fullPath)}'");
    }

    // WRITE_DAC não é um acesso a dados: o compartilhamento do Excel/Word não o bloqueia
    internal static SafeFileHandle OpenForUpdate(string fullPath) => Open(fullPath, FileReadAttributes | FileWriteAttributes | WriteDac);

    private static T Query<T>(SafeFileHandle handle, int infoClass, string fullPath) where T : unmanaged
    {
        T info;
        if (!GetFileInformationByHandleEx(handle, infoClass, &info, (uint)sizeof(T)))
            throw ToException(Marshal.GetLastWin32Error(), $"Falha ao ler '{Path.GetFileName(fullPath)}'");
        return info;
    }

    private static Entry ReadHandle(SafeFileHandle handle, string fullPath)
    {
        var tag = Query<FileAttributeTagInfo>(handle, FileAttributeTagInfoClass, fullPath);
        var basic = Query<FileBasicInfo>(handle, FileBasicInfoClass, fullPath);
        var size = (tag.FileAttributes & AttributeDirectory) != 0 ? 0 : Query<FileStandardInfo>(handle, FileStandardInfoClass, fullPath).EndOfFile;
        return new Entry(Path.GetFileName(fullPath), tag.FileAttributes, tag.ReparseTag, size, DateTime.FromFileTimeUtc(basic.LastWriteTime));
    }

    /// <summary>
    /// Lê pelo próprio arquivo, não pela listagem da pasta: enquanto um programa
    /// grava, a listagem pode mostrar tamanho e data antigos.
    /// </summary>
    internal static Entry? ReadEntry(string fullPath)
    {
        SafeFileHandle handle;
        try
        {
            handle = Open(fullPath, FileReadAttributes, openLink: true);
        }
        catch (IOException ex) when ((ex.HResult & 0xFFFF) is ErrorFileNotFound or ErrorPathNotFound)
        {
            return null;
        }
        using (handle)
        {
            var entry = ReadHandle(handle, fullPath);
            return entry.IsLink ? null : entry;
        }
    }

    private static LocalItem ToLocal(string relativePath, string fullPath, in Entry e)
    {
        var partial = e.IsPartial;
        // Trecho gravado num arquivo que ainda não tinha baixado inteiro: há o que enviar
        if (partial && !e.InSync && ReadInfo(fullPath) is { ModifiedBytes: > 0 }) partial = false;
        return new LocalItem(relativePath, e.IsFolder, e.IsPlaceholder, e.InSync, e.Size, e.LastWriteUtc, partial);
    }

    public LocalItem? Stat(string relativePath)
    {
        var full = FullPath(relativePath);
        return ReadEntry(full) is { } e ? ToLocal(relativePath, full, e) : null;
    }

    private static (string NodeId, long ModifiedBytes)? ReadInfo(string fullPath)
    {
        using var handle = Open(fullPath, FileReadAttributes);
        const int size = 1024;
        var buffer = stackalloc byte[size];
        var hr = CfGetPlaceholderInfo(handle, PlaceholderInfoStandard, buffer, size, out _);
        if (hr == HrNotACloudFile) return null;
        Check(hr, $"Falha ao identificar '{Path.GetFileName(fullPath)}'");
        var info = (PlaceholderStandardInfo*)buffer;
        return PlaceholderIdentity.Read(&info->FileIdentity, info->FileIdentityLength) is { } identity ? (identity.NodeId, info->ModifiedDataSize) : null;
    }

    public string? NodeIdOf(string relativePath) => ReadInfo(FullPath(relativePath))?.NodeId;

    /// <summary>Uma pasta, sem entrar nas de dentro. Pasta que sumiu ou sem acesso: lista vazia.</summary>
    internal static IEnumerable<Entry> List(string folderFullPath)
    {
        const int infoBasic = 1, largeFetch = 2;
        using var find = FindFirstFileExW(folderFullPath + @"\*", infoBasic, out var data, 0, IntPtr.Zero, largeFetch);
        if (find.IsInvalid) yield break;
        do
        {
            if (data.FileName is "." or "..") continue;
            yield return new Entry(
                data.FileName, data.Attributes, (data.Attributes & AttributeReparsePoint) != 0 ? data.ReparseTag : 0,
                ((long)data.SizeHigh << 32) | data.SizeLow,
                DateTime.FromFileTimeUtc(((long)data.WriteHigh << 32) | data.WriteLow));
        }
        while (FindNextFileW(find, out data));
    }

    public IEnumerable<LocalItem> Enumerate(string relativePath = "")
    {
        var results = new List<LocalItem>();
        var folders = new Queue<string>();
        folders.Enqueue(relativePath);
        while (folders.Count > 0)
        {
            var folder = folders.Dequeue();
            foreach (var e in List(FullPath(folder)))
            {
                if (e.IsLink || e.IsWindowsOwn) continue;
                var rel = folder.Length == 0 ? e.Name : folder + Path.DirectorySeparatorChar + e.Name;
                try
                {
                    results.Add(ToLocal(rel, FullPath(rel), e));
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    continue; // sumiu ou está bloqueado no meio da varredura: fica para a próxima
                }
                if (e.IsFolder) folders.Enqueue(rel);
            }
        }
        return results;
    }

    // ------------------------------------------------------------------
    // Operações
    // ------------------------------------------------------------------
    internal static FsMetadata Metadata(RemoteItem item)
    {
        var created = (item.CreatedAt ?? item.UpdatedAt ?? DateTimeOffset.UtcNow).UtcDateTime.ToFileTimeUtc();
        var modified = (item.UpdatedAt ?? item.CreatedAt ?? DateTimeOffset.UtcNow).UtcDateTime.ToFileTimeUtc();
        return new FsMetadata
        {
            FileSize = item.IsFolder ? 0 : item.SizeBytes,
            Basic = new FileBasicInfo
            {
                CreationTime = created,
                LastAccessTime = modified,
                LastWriteTime = modified,
                ChangeTime = modified,
                // Só leitura no cofre: o Office já abre em modo leitura
                FileAttributes = item.IsFolder ? AttributeDirectory : item.CanWrite ? AttributeNormal : AttributeReadOnly,
            },
        };
    }

    public void CreatePlaceholder(string parentRelativePath, string localName, RemoteItem item)
    {
        var identity = PlaceholderIdentity.Of(item);
        fixed (char* name = localName)
        fixed (byte* id = identity)
        {
            var info = new PlaceholderCreateInfo
            {
                RelativeFileName = name,
                Metadata = Metadata(item),
                FileIdentity = id,
                FileIdentityLength = (uint)identity.Length,
                // Todos os itens de uma pasta são criados por nós, não quando ela é aberta
                Flags = CreateMarkInSync | (item.IsFolder ? CreateDisableOnDemandPopulation : 0),
            };
            var hr = CfCreatePlaceholders(FullPath(parentRelativePath), &info, 1, 0, out _);
            Check(hr, $"Não foi possível criar '{localName}'");
            Check(info.Result, $"Não foi possível criar '{localName}'");
        }
    }

    public void Move(string fromRelativePath, string toRelativePath)
    {
        if (!MoveFileExW(FullPath(fromRelativePath), FullPath(toRelativePath), 0))
            throw ToException(Marshal.GetLastWin32Error(), $"Não foi possível mover '{fromRelativePath}'");
    }

    public bool Delete(string relativePath, bool isFolder) => DeleteEntry(FullPath(relativePath), isFolder);

    private static bool DeleteEntry(string full, bool isFolder)
    {
        if (!isFolder) return DeleteIfInSync(full);
        var clean = true;
        foreach (var e in List(full).ToList())
        {
            var child = Long(full + Path.DirectorySeparatorChar + e.Name);
            if (e.IsLink) clean = false; // link criado pela pessoa: não é nosso
            else if (!e.IsFolder && e.IsWindowsOwn && string.Equals(e.Name, "desktop.ini", StringComparison.OrdinalIgnoreCase)) DeleteAny(child);
            else clean &= DeleteEntry(child, e.IsFolder);
        }
        if (clean) RemoveFolder(full);
        return clean;
    }

    private static void RemoveFolder(string full)
    {
        if (RemoveDirectoryW(full)) return;
        var error = Marshal.GetLastWin32Error();
        if (error is ErrorFileNotFound or ErrorPathNotFound) return;
        if (error == ErrorAccessDenied)
        {
            File.SetAttributes(full, FileAttributes.Directory); // pasta com atributo "somente leitura"
            if (RemoveDirectoryW(full)) return;
            error = Marshal.GetLastWin32Error();
        }
        throw ToException(error, $"Não foi possível remover a pasta '{Path.GetFileName(full)}'");
    }

    /// <summary>
    /// Confere e apaga com o arquivo travado contra gravação: entre uma coisa e
    /// outra ninguém consegue salvar uma alteração que se perderia.
    /// </summary>
    private static bool DeleteIfInSync(string full)
    {
        using var handle = Open(full, FileReadAttributes | FileWriteAttributes | Native.Delete, ShareRead | ShareDelete);
        var entry = ReadHandle(handle, full);
        if (!entry.InSync) return false; // alteração local não enviada, ou arquivo da pessoa
        MarkForDeletion(handle, entry, full);
        return true;
    }

    private static void MarkForDeletion(SafeFileHandle handle, in Entry entry, string full)
    {
        if ((entry.Attributes & AttributeReadOnly) != 0) SetReadOnly(handle, entry, false, full);
        byte delete = 1;
        if (!SetFileInformationByHandle(handle, FileDispositionInfoClass, &delete, 1))
            throw ToException(Marshal.GetLastWin32Error(), $"Não foi possível remover '{Path.GetFileName(full)}'");
    }

    private static void DeleteAny(string full)
    {
        using var handle = Open(full, FileReadAttributes | FileWriteAttributes | Native.Delete, openLink: true);
        MarkForDeletion(handle, ReadHandle(handle, full), full);
    }

    private static void SetReadOnly(SafeFileHandle handle, in Entry entry, bool readOnly, string full)
    {
        const uint settable = 0x1 | 0x2 | 0x4 | 0x20 | 0x2000 | AttributePinned | AttributeUnpinned;
        var attributes = (entry.Attributes & settable & ~AttributeReadOnly) | (readOnly ? AttributeReadOnly : 0);
        var info = new FileBasicInfo { FileAttributes = attributes == 0 ? AttributeNormal : attributes }; // datas zeradas = manter
        if (!SetFileInformationByHandle(handle, FileBasicInfoClass, &info, (uint)sizeof(FileBasicInfo)))
            throw ToException(Marshal.GetLastWin32Error(), $"Não foi possível mudar os atributos de '{Path.GetFileName(full)}'");
    }

    public void ApplyAccess(string relativePath, RemoteItem item)
    {
        if (item.IsFolder) return;
        var full = FullPath(relativePath);
        using var handle = Open(full, FileReadAttributes | FileWriteAttributes);
        var entry = ReadHandle(handle, full);
        if (((entry.Attributes & AttributeReadOnly) != 0) == item.CanWrite) SetReadOnly(handle, entry, !item.CanWrite, full);
    }

    public RefreshOutcome RefreshContent(string relativePath, RemoteItem item)
    {
        var full = FullPath(relativePath);
        if (ReadEntry(full) is not { IsFolder: false } before) return RefreshOutcome.Missing;
        if (!before.InSync) return RefreshOutcome.LocallyModified;

        using (var handle = OpenForUpdate(full))
        {
            // O Windows não descarta o conteúdo de um arquivo fixado
            if (before.IsPinned) Check(CfSetPinState(handle, PinUnspecified, 0, IntPtr.Zero), $"Falha ao atualizar '{Path.GetFileName(full)}'");
            try
            {
                var metadata = Metadata(item);
                var identity = PlaceholderIdentity.Of(item);
                fixed (byte* id = identity)
                {
                    // VERIFY_IN_SYNC: se a pessoa salvou neste instante, o Windows recusa e nada se perde
                    var hr = CfUpdatePlaceholder(handle, &metadata, id, (uint)identity.Length, IntPtr.Zero, 0,
                        UpdateVerifyInSync | UpdateMarkInSync | UpdateDehydrate, IntPtr.Zero, IntPtr.Zero);
                    if (hr == HrNotInSync) return RefreshOutcome.LocallyModified;
                    Check(hr, $"Falha ao atualizar '{Path.GetFileName(full)}'");
                }
            }
            finally
            {
                if (before.IsPinned) CfSetPinState(handle, PinPinned, 0, IntPtr.Zero);
            }
        }
        // Estava disponível sem internet: continua, agora com a versão nova
        if (before.IsPinned || !before.IsPartial) _hydrator.Enqueue(full);
        return RefreshOutcome.Updated;
    }

    public bool MarkInSync(string relativePath, RemoteItem item, LocalItem? unchangedSince = null)
    {
        var full = FullPath(relativePath);
        SafeFileHandle handle;
        try
        {
            // Ninguém grava enquanto confere e marca
            handle = Open(full, FileReadAttributes | FileWriteAttributes | WriteDac, ShareRead | ShareDelete);
        }
        catch (IOException ex) when ((ex.HResult & 0xFFFF) == ErrorSharingViolation)
        {
            handle = OpenForUpdate(full); // aberto no Excel: marca assim mesmo; uma gravação nova desmarca
        }
        using (handle)
        {
            var entry = ReadHandle(handle, full);
            if (unchangedSince is not null && (entry.Size != unchangedSince.SizeBytes || entry.LastWriteUtc != unchangedSince.LastWriteUtc)) return false;
            var what = $"Falha ao marcar '{Path.GetFileName(full)}' como sincronizado";
            var identity = PlaceholderIdentity.Of(item);
            fixed (byte* id = identity)
            {
                if (!entry.IsPlaceholder) Check(CfConvertToPlaceholder(handle, id, (uint)identity.Length, ConvertMarkInSync, IntPtr.Zero, IntPtr.Zero), what);
                if (!entry.IsPlaceholder && !item.IsFolder) return true;
                Check(CfUpdatePlaceholder(handle, null, id, (uint)identity.Length, IntPtr.Zero, 0,
                    UpdateMarkInSync | (item.IsFolder ? UpdateDisableOnDemandPopulation : 0), IntPtr.Zero, IntPtr.Zero), what);
            }
            return true;
        }
    }

    public void Detach(string relativePath)
    {
        var full = FullPath(relativePath);
        if (ReadEntry(full) is { IsPlaceholder: true }) Revert(full);
    }

    internal static void Revert(string full)
    {
        using var handle = OpenForUpdate(full);
        Check(CfRevertPlaceholder(handle, 0, IntPtr.Zero), $"Não foi possível desvincular '{Path.GetFileName(full)}'");
    }

    public string ComputeSha256(string relativePath)
    {
        using var fs = new FileStream(FullPath(relativePath), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1024 * 1024, FileOptions.SequentialScan);
        using var sha = Compat.NewSha256();
        return Compat.Hex(sha.ComputeHash(fs));
    }

    // ------------------------------------------------------------------
    // "Sempre manter neste dispositivo" e "Liberar espaço"
    // ------------------------------------------------------------------
    /// <summary>
    /// Cumpre o que a pessoa escolheu no menu do Explorer. Devolve os arquivos que
    /// não puderam sair do disco por terem alterações ainda não enviadas.
    /// </summary>
    public IReadOnlyList<string> ApplyPinState(string relativePath)
    {
        var refused = new List<string>();
        var full = FullPath(relativePath);
        if (ReadEntry(full) is not { IsPlaceholder: true } entry || (!entry.IsPinned && !entry.IsUnpinned)) return refused;
        var files = entry.IsFolder ? Enumerate(relativePath).Where(i => !i.IsFolder).Select(i => FullPath(i.RelativePath)) : [full];
        foreach (var file in files)
        {
            try
            {
                if (ReadEntry(file) is not { IsPlaceholder: true } e) continue;
                if (entry.IsPinned)
                {
                    // Um arquivo dentro da pasta pode ter escolha própria
                    if (e is { IsPartial: true, IsUnpinned: false }) _hydrator.Enqueue(file);
                    continue;
                }
                if (e.IsPinned) continue;
                if (!e.IsPartial)
                {
                    using var handle = OpenForUpdate(file);
                    if (!e.InSync || CfDehydratePlaceholder(handle, 0, -1, 0, IntPtr.Zero) < 0)
                    {
                        if (!e.InSync) refused.Add(file);
                        continue;
                    }
                }
                ClearPin(file);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // em uso: a próxima mudança de atributo tenta de novo
            }
        }
        // Volta ao estado normal: abrir de novo baixa e o arquivo fica disponível
        if (entry.IsUnpinned && entry.IsFolder) ClearPin(full);
        return refused;
    }

    private static void ClearPin(string full)
    {
        using var handle = OpenForUpdate(full);
        CfSetPinState(handle, PinUnspecified, 0, IntPtr.Zero);
    }

    // ------------------------------------------------------------------
    // Desconectar
    // ------------------------------------------------------------------
    /// <summary>
    /// Sem o sincronizador, arquivos que só existem na nuvem não abririam: saem da
    /// pasta. Os que já estavam baixados viram arquivos comuns. Nada com alteração
    /// não enviada é apagado.
    /// </summary>
    public (int Kept, int Removed, int Skipped) RevertAll(ISyncLog log)
    {
        int kept = 0, removed = 0, skipped = 0;
        if (!RootExists) return (0, 0, 0);
        var folders = new List<string>();
        foreach (var item in Enumerate())
        {
            if (item.IsFolder)
            {
                folders.Add(item.RelativePath);
                continue;
            }
            try
            {
                if (!item.IsPlaceholder) kept++;
                else if (!item.IsPartial)
                {
                    Revert(FullPath(item.RelativePath));
                    kept++;
                }
                else if (DeleteIfInSync(FullPath(item.RelativePath))) removed++;
                else
                {
                    skipped++;
                    log.Warn($"Mantido sem converter (alteração não enviada e conteúdo incompleto): {item.RelativePath}");
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                skipped++;
                log.Warn($"Não foi possível converter '{item.RelativePath}': {ex.Message}");
            }
        }
        // Pastas das mais fundas para as rasas
        foreach (var folder in folders.OrderByDescending(f => f.Length).Concat([""]))
        {
            try
            {
                if (ReadEntry(FullPath(folder)) is { IsPlaceholder: true }) Revert(FullPath(folder));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                log.Warn($"Não foi possível converter a pasta '{folder}': {ex.Message}");
            }
        }
        return (kept, removed, skipped);
    }

    /// <summary>
    /// Apaga a pasta inteira deste computador (a nuvem não é tocada). Links dentro
    /// dela são removidos sem mexer no que apontam. Devolve o que não saiu.
    /// </summary>
    public int DeleteAll()
    {
        if (!RootExists) return 0;
        if (Root.Length < 4 || string.Equals(Root, Path.GetPathRoot(Root), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("A raiz de um disco nunca é apagada.");
        return DeleteTree(Root);
    }

    private static int DeleteTree(string folder)
    {
        var left = 0;
        foreach (var e in List(folder).ToList())
        {
            var full = Long(folder + Path.DirectorySeparatorChar + e.Name);
            try
            {
                if (e is { IsFolder: true, IsLink: false }) left += DeleteTree(full);
                else if (e.IsFolder) RemoveFolder(full); // junção: sai só o link
                else DeleteAny(full);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                left++;
            }
        }
        if (left > 0) return left;
        try { RemoveFolder(folder); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { left++; }
        return left;
    }

    public void StopBackgroundDownloads() => _hydrator.Dispose();
}
