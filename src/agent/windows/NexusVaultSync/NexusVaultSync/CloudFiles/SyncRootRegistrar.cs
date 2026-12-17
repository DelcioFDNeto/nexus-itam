using System.Runtime.InteropServices;
using System.Security.Principal;
using NexusVaultSync.Core;
using Windows.Security.Cryptography;
using StorageFolder = Windows.Storage.StorageFolder;
using Windows.Storage.Provider;
using Windows.Win32;
using Windows.Win32.Storage.CloudFilters;

namespace NexusVaultSync.CloudFiles;

/// <summary>
/// Registro da pasta como "raiz de sincronização" no Windows: aparece no painel
/// de navegação do Explorer com ícones de estado, "Sempre manter neste
/// dispositivo" e "Liberar espaço", como o OneDrive.
/// </summary>
internal static class SyncRootRegistrar
{
    public const string ProviderName = "NexusVault";

    /// <summary>Formato exigido pelo Windows: provedor!SID!conta.</summary>
    public static string SyncRootId(string account) =>
        $"{ProviderName}!{WindowsIdentity.GetCurrent().User!.Value}!{account}";

    public static bool IsRegistered(string syncRootId)
    {
        // GetCurrentSyncRoots nem sempre lista raízes de apps sem pacote: o shell guarda o registro aqui
        using var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(
            $@"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\{syncRootId}");
        if (key is not null) return true;
        try
        {
            return StorageProviderSyncRootManager.GetCurrentSyncRoots()
                .Any(r => string.Equals(r.Id, syncRootId, StringComparison.OrdinalIgnoreCase));
        }
        catch (COMException)
        {
            return false;
        }
    }

    public static async Task RegisterAsync(string root, string syncRootId, string displayName)
    {
        Directory.CreateDirectory(root);
        var folder = await StorageFolder.GetFolderFromPathAsync(Path.GetFullPath(root));
        var exe = Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "NexusVaultSync.exe");
        var info = new StorageProviderSyncRootInfo
        {
            Id = syncRootId,
            Path = folder,
            DisplayNameResource = displayName,
            IconResource = $"{exe},0",
            // Conteúdo baixado inteiro ao abrir; o Windows pode liberar espaço sozinho (Sensor de Armazenamento)
            HydrationPolicy = StorageProviderHydrationPolicy.Full,
            HydrationPolicyModifier = StorageProviderHydrationPolicyModifier.AutoDehydrationAllowed,
            // Todos os placeholders são criados pelo sincronizador (sem população sob demanda)
            PopulationPolicy = StorageProviderPopulationPolicy.AlwaysFull,
            InSyncPolicy = StorageProviderInSyncPolicy.FileCreationTime | StorageProviderInSyncPolicy.DirectoryCreationTime,
            HardlinkPolicy = StorageProviderHardlinkPolicy.None,
            ShowSiblingsAsGroup = false,
            Version = "1.0",
            AllowPinning = true,
            ProtectionMode = StorageProviderProtectionMode.Unknown,
            Context = CryptographicBuffer.ConvertStringToBinary(syncRootId, BinaryStringEncoding.Utf8),
        };
        StorageProviderSyncRootManager.Register(info);
    }

    public static void Unregister(string syncRootId)
    {
        try
        {
            StorageProviderSyncRootManager.Unregister(syncRootId);
        }
        catch (Exception ex) when (ex is COMException or ArgumentException)
        {
            // já não estava registrado
        }
    }

    /// <summary>
    /// Antes de desconectar (sincronizador parado): arquivos já baixados viram
    /// arquivos comuns; os que só existem na nuvem saem da pasta (sem o
    /// sincronizador não abririam). Nada com alteração não enviada é apagado.
    /// </summary>
    public static (int Kept, int Removed, int Skipped) RevertPlaceholders(string root, ISyncLog log)
    {
        int kept = 0, removed = 0, skipped = 0;
        if (!Directory.Exists(root)) return (0, 0, 0);
        var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = 0 };

        // Arquivos primeiro, depois pastas das mais fundas para as rasas
        foreach (var file in Directory.EnumerateFiles(root, "*", options).ToList())
        {
            try
            {
                var (state, _) = PlaceholderFileSystem.GetState(file);
                if (!PlaceholderFileSystem.IsPlaceholder(state)) { kept++; continue; }
                if (PlaceholderFileSystem.IsPartial(state))
                {
                    if (PlaceholderFileSystem.IsInSync(state))
                    {
                        File.SetAttributes(file, FileAttributes.Normal);
                        File.Delete(file);
                        removed++;
                    }
                    else
                    {
                        skipped++;
                        log.Warn($"Mantido sem converter (alteração não enviada e conteúdo incompleto): {file}");
                    }
                    continue;
                }
                Revert(file);
                kept++;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or COMException)
            {
                skipped++;
                log.Warn($"Não foi possível converter '{file}': {ex.Message}");
            }
        }
        foreach (var dir in Directory.EnumerateDirectories(root, "*", options).OrderByDescending(d => d.Length).Append(root))
        {
            try
            {
                var (state, _) = PlaceholderFileSystem.GetState(dir);
                if (PlaceholderFileSystem.IsPlaceholder(state)) Revert(dir);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or COMException)
            {
                log.Warn($"Não foi possível converter a pasta '{dir}': {ex.Message}");
            }
        }
        return (kept, removed, skipped);
    }

    private static unsafe void Revert(string fullPath)
    {
        using var handle = PlaceholderFileSystem.OpenForSync(fullPath);
        PInvoke.CfRevertPlaceholder(handle, CF_REVERT_FLAGS.CF_REVERT_FLAG_NONE, null).ThrowOnFailure();
    }

    /// <summary>Apaga a pasta inteira (opção "remover arquivos deste computador").</summary>
    public static void DeleteLocalFolder(string root)
    {
        if (!Directory.Exists(root)) return;
        foreach (var file in Directory.EnumerateFiles(root, "*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = 0 }))
            File.SetAttributes(file, FileAttributes.Normal);
        Directory.Delete(root, recursive: true);
    }
}
