using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;
using NexusVaultSync.Core;
using Windows.Win32;
using Windows.Win32.Foundation;
using Windows.Win32.Storage.CloudFilters;
using Windows.Win32.Storage.FileSystem;

namespace NexusVaultSync.CloudFiles;

/// <summary>
/// Pasta de sincronização sobre a Cloud Files API do Windows: arquivos sob
/// demanda (placeholders), estado "sincronizado" e conversão de arquivos novos.
/// </summary>
internal sealed unsafe class PlaceholderFileSystem(string syncRoot) : ILocalFileSystem
{
    private const uint FileReadAttributes = 0x0080;
    private const uint FileWriteAttributes = 0x0100;
    // WRITE_DAC não é um acesso a dados: o compartilhamento do Excel/Word não o bloqueia
    private const uint WriteDac = 0x00040000;
    internal const uint FileAttributePinned = 0x00080000;
    internal const uint FileAttributeUnpinned = 0x00100000;
    private const int ErrorCloudFilePinned = unchecked((int)0x80070179);

    public string Root { get; } = Path.GetFullPath(syncRoot).TrimEnd(Path.DirectorySeparatorChar);

    public string FullPath(string relativePath) =>
        relativePath.Length == 0 ? Root : Path.Combine(Root, relativePath);

    public bool Exists(string relativePath)
    {
        var full = FullPath(relativePath);
        return File.Exists(full) || Directory.Exists(full);
    }

    // ------------------------------------------------------------------
    // Leitura de estado
    // ------------------------------------------------------------------
    internal static SafeFileHandle OpenForSync(string fullPath, bool forWrite = true)
    {
        var access = FileReadAttributes | (forWrite ? WriteDac | FileWriteAttributes : 0);
        var handle = PInvoke.CreateFile(
            fullPath,
            access,
            FILE_SHARE_MODE.FILE_SHARE_READ | FILE_SHARE_MODE.FILE_SHARE_WRITE | FILE_SHARE_MODE.FILE_SHARE_DELETE,
            null,
            FILE_CREATION_DISPOSITION.OPEN_EXISTING,
            FILE_FLAGS_AND_ATTRIBUTES.FILE_FLAG_BACKUP_SEMANTICS,
            null);
        if (handle.IsInvalid)
        {
            var err = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw new IOException($"Não foi possível abrir '{fullPath}' (erro {err}).", Marshal.GetHRForLastWin32Error());
        }
        return handle;
    }

    // CF_PLACEHOLDER_STATE_INVALID vale 0xFFFFFFFF: HasFlag daria "verdadeiro" para tudo
    internal static bool IsPlaceholder(CF_PLACEHOLDER_STATE s) =>
        s != CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_INVALID && (s & CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_PLACEHOLDER) != 0;

    internal static bool IsInSync(CF_PLACEHOLDER_STATE s) =>
        IsPlaceholder(s) && (s & CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_IN_SYNC) != 0;

    internal static bool IsPartial(CF_PLACEHOLDER_STATE s) =>
        IsPlaceholder(s) && (s & CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_PARTIALLY_ON_DISK) != 0;

    internal static (CF_PLACEHOLDER_STATE State, uint Attributes) GetState(string fullPath)
    {
        using var handle = OpenForSync(fullPath, forWrite: false);
        FILE_ATTRIBUTE_TAG_INFO info;
        if (!PInvoke.GetFileInformationByHandleEx(handle, FILE_INFO_BY_HANDLE_CLASS.FileAttributeTagInfo, &info, (uint)sizeof(FILE_ATTRIBUTE_TAG_INFO)))
            throw new IOException($"Falha ao ler o estado de '{fullPath}'.", Marshal.GetHRForLastWin32Error());
        return (PInvoke.CfGetPlaceholderStateFromAttributeTag(info.FileAttributes, info.ReparseTag), info.FileAttributes);
    }

    public LocalItem? Stat(string relativePath)
    {
        var full = FullPath(relativePath);
        FileSystemInfo fsi = Directory.Exists(full) ? new DirectoryInfo(full) : new FileInfo(full);
        if (!fsi.Exists) return null;
        var (state, _) = GetState(full);
        var isPlaceholder = IsPlaceholder(state);
        var inSync = IsInSync(state);
        return new LocalItem(
            relativePath,
            fsi is DirectoryInfo,
            isPlaceholder,
            inSync,
            fsi is FileInfo f ? f.Length : 0,
            fsi.LastWriteTimeUtc);
    }

    public IEnumerable<LocalItem> Enumerate()
    {
        var results = new List<LocalItem>();
        var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = FileAttributes.System };
        foreach (var full in Directory.EnumerateFileSystemEntries(Root, "*", options))
        {
            var rel = Path.GetRelativePath(Root, full);
            try
            {
                var item = Stat(rel);
                if (item is not null) results.Add(item);
            }
            catch (IOException)
            {
                // sumiu ou está bloqueado no meio da varredura: fica para a próxima
            }
        }
        return results;
    }

    // ------------------------------------------------------------------
    // Operações
    // ------------------------------------------------------------------
    private static CF_FS_METADATA Metadata(RemoteItem item)
    {
        var created = (item.CreatedAt ?? item.UpdatedAt ?? DateTimeOffset.UtcNow).UtcDateTime.ToFileTimeUtc();
        var modified = (item.UpdatedAt ?? item.CreatedAt ?? DateTimeOffset.UtcNow).UtcDateTime.ToFileTimeUtc();
        var attributes = item.IsFolder ? (uint)FILE_FLAGS_AND_ATTRIBUTES.FILE_ATTRIBUTE_DIRECTORY : (uint)FILE_FLAGS_AND_ATTRIBUTES.FILE_ATTRIBUTE_NORMAL;
        // Só leitura no cofre: o Office já abre em modo leitura
        if (!item.IsFolder && !item.CanWrite) attributes |= (uint)FILE_FLAGS_AND_ATTRIBUTES.FILE_ATTRIBUTE_READONLY;
        return new CF_FS_METADATA
        {
            FileSize = item.IsFolder ? 0 : item.SizeBytes,
            BasicInfo = new FILE_BASIC_INFO
            {
                CreationTime = created,
                LastAccessTime = modified,
                LastWriteTime = modified,
                ChangeTime = modified,
                FileAttributes = attributes,
            },
        };
    }

    public void CreatePlaceholder(string parentRelativePath, string localName, RemoteItem item)
    {
        var identity = Encoding.UTF8.GetBytes(item.Id);
        fixed (char* name = localName)
        fixed (byte* id = identity)
        {
            var info = new CF_PLACEHOLDER_CREATE_INFO
            {
                RelativeFileName = new PCWSTR(name),
                FsMetadata = Metadata(item),
                FileIdentity = id,
                FileIdentityLength = (uint)identity.Length,
                Flags = CF_PLACEHOLDER_CREATE_FLAGS.CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC
                    | (item.IsFolder ? CF_PLACEHOLDER_CREATE_FLAGS.CF_PLACEHOLDER_CREATE_FLAG_DISABLE_ON_DEMAND_POPULATION : 0),
            };
            uint processed = 0;
            var hr = PInvoke.CfCreatePlaceholders(FullPath(parentRelativePath), new Span<CF_PLACEHOLDER_CREATE_INFO>(&info, 1), CF_CREATE_FLAGS.CF_CREATE_FLAG_NONE, &processed);
            if (hr.Failed) Marshal.ThrowExceptionForHR(hr);
            if (info.Result.Failed) Marshal.ThrowExceptionForHR(info.Result);
        }
    }

    public void Move(string fromRelativePath, string toRelativePath)
    {
        var from = FullPath(fromRelativePath);
        var to = FullPath(toRelativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(to)!);
        if (Directory.Exists(from)) Directory.Move(from, to);
        else File.Move(from, to);
    }

    public bool Delete(string relativePath, bool isFolder)
    {
        var full = FullPath(relativePath);
        if (!isFolder)
        {
            var (state, _) = GetState(full);
            if (!IsInSync(state)) return false; // alteração local não enviada (ou arquivo do usuário)
            File.SetAttributes(full, FileAttributes.Normal);
            File.Delete(full);
            return true;
        }
        var clean = true;
        foreach (var dir in Directory.EnumerateDirectories(full))
            clean &= Delete(Path.GetRelativePath(Root, dir), isFolder: true);
        foreach (var file in Directory.EnumerateFiles(full))
            clean &= Delete(Path.GetRelativePath(Root, file), isFolder: false);
        if (clean) Directory.Delete(full, recursive: false);
        return clean;
    }

    public RefreshOutcome RefreshContent(string relativePath, RemoteItem item, bool discardLocalChanges = false)
    {
        var full = FullPath(relativePath);
        if (!File.Exists(full)) return RefreshOutcome.Missing;
        var (state, attributes) = GetState(full);
        if (!IsInSync(state) && !discardLocalChanges)
        {
            return RefreshOutcome.LocallyModified;
        }
        if (!IsPlaceholder(state))
        {
            // Programas que gravam com CREATE_ALWAYS substituem o placeholder por um
            // arquivo comum: volta a ser placeholder antes de trocar o conteúdo
            var identity = Encoding.UTF8.GetBytes(item.Id);
            using (var h = OpenForSync(full))
            fixed (byte* id = identity)
            {
                PInvoke.CfConvertToPlaceholder(h, id, (uint)identity.Length, CF_CONVERT_FLAGS.CF_CONVERT_FLAG_MARK_IN_SYNC, null, null).ThrowOnFailure();
            }
            (state, attributes) = GetState(full);
        }

        var pinned = (attributes & FileAttributePinned) != 0;
        using (var handle = OpenForSync(full))
        {
            if (pinned) PInvoke.CfSetPinState(handle, CF_PIN_STATE.CF_PIN_STATE_UNSPECIFIED, CF_SET_PIN_FLAGS.CF_SET_PIN_FLAG_NONE, null).ThrowOnFailure();
            if (discardLocalChanges)
                PInvoke.CfSetInSyncState(handle, CF_IN_SYNC_STATE.CF_IN_SYNC_STATE_IN_SYNC, CF_SET_IN_SYNC_FLAGS.CF_SET_IN_SYNC_FLAG_NONE, null).ThrowOnFailure();
            var metadata = Metadata(item);
            var identity = Encoding.UTF8.GetBytes(item.Id);
            fixed (byte* id = identity)
            {
                var hr = PInvoke.CfUpdatePlaceholder(
                    handle,
                    metadata,
                    id,
                    (uint)identity.Length,
                    ReadOnlySpan<CF_FILE_RANGE>.Empty,
                    CF_UPDATE_FLAGS.CF_UPDATE_FLAG_MARK_IN_SYNC | CF_UPDATE_FLAGS.CF_UPDATE_FLAG_DEHYDRATE,
                    null,
                    null);
                if (hr.Value == ErrorCloudFilePinned && !pinned) hr = default; // corrida com o Explorer: tenta na próxima passada
                hr.ThrowOnFailure();
            }
            if (pinned) PInvoke.CfSetPinState(handle, CF_PIN_STATE.CF_PIN_STATE_PINNED, CF_SET_PIN_FLAGS.CF_SET_PIN_FLAG_NONE, null).ThrowOnFailure();
        }
        // "Sempre manter neste dispositivo": baixa a versão nova em segundo plano
        if (pinned) _ = Task.Run(() => Hydrate(full));
        return RefreshOutcome.Updated;
    }

    public void MarkInSync(string relativePath, RemoteItem item)
    {
        var full = FullPath(relativePath);
        var (state, _) = GetState(full);
        var identity = Encoding.UTF8.GetBytes(item.Id);
        using var handle = OpenForSync(full);
        fixed (byte* id = identity)
        {
            if (!IsPlaceholder(state))
            {
                var flags = CF_CONVERT_FLAGS.CF_CONVERT_FLAG_MARK_IN_SYNC;
                PInvoke.CfConvertToPlaceholder(handle, id, (uint)identity.Length, flags, null, null).ThrowOnFailure();
                if (item.IsFolder)
                {
                    // Pasta criada no PC: os filhos vêm de nós, não da população sob demanda
                    PInvoke.CfUpdatePlaceholder(handle, null, null, 0, ReadOnlySpan<CF_FILE_RANGE>.Empty,
                        CF_UPDATE_FLAGS.CF_UPDATE_FLAG_DISABLE_ON_DEMAND_POPULATION | CF_UPDATE_FLAGS.CF_UPDATE_FLAG_MARK_IN_SYNC, null, null).ThrowOnFailure();
                }
            }
            else
            {
                // Já era placeholder (arquivo alterado): mantém o conteúdo, atualiza a identidade
                PInvoke.CfUpdatePlaceholder(handle, null, id, (uint)identity.Length, ReadOnlySpan<CF_FILE_RANGE>.Empty,
                    CF_UPDATE_FLAGS.CF_UPDATE_FLAG_MARK_IN_SYNC, null, null).ThrowOnFailure();
            }
        }
    }

    public void CopyToNewFile(string fromRelativePath, string toRelativePath) =>
        File.Copy(FullPath(fromRelativePath), FullPath(toRelativePath), overwrite: false);

    public string ComputeSha256(string relativePath)
    {
        using var fs = new FileStream(FullPath(relativePath), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        return Convert.ToHexString(SHA256.HashData(fs)).ToLowerInvariant();
    }

    // ------------------------------------------------------------------
    // Pin ("Sempre manter neste dispositivo") e "Liberar espaço"
    // ------------------------------------------------------------------
    internal static void Hydrate(string fullPath)
    {
        try
        {
            using var handle = OpenForSync(fullPath);
            PInvoke.CfHydratePlaceholder(handle, 0, -1, CF_HYDRATE_FLAGS.CF_HYDRATE_FLAG_NONE, null).ThrowOnFailure();
        }
        catch (Exception ex) when (ex is IOException or COMException)
        {
            // fica para a próxima vez que o arquivo for aberto
        }
    }

    internal static bool Dehydrate(string fullPath)
    {
        var (state, _) = GetState(fullPath);
        if (!IsInSync(state)) return false; // não descarta alteração local
        using var handle = OpenForSync(fullPath);
        return PInvoke.CfDehydratePlaceholder(handle, 0, -1, CF_DEHYDRATE_FLAGS.CF_DEHYDRATE_FLAG_NONE, null).Succeeded;
    }
}
