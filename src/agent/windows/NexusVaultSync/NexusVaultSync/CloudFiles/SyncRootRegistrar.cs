using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32;
using Windows.Foundation;
using Windows.Security.Cryptography;
using Windows.Storage;
using Windows.Storage.Provider;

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
    public static string SyncRootId(string account)
    {
        using var user = WindowsIdentity.GetCurrent();
        return $"{ProviderName}!{user.User!.Value}!{account}";
    }

    public static bool IsRegistered(string syncRootId)
    {
        // GetCurrentSyncRoots nem sempre lista raízes de programas sem pacote: o shell guarda o registro aqui
        using var hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var key = hklm.OpenSubKey($@"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\{syncRootId}");
        if (key is not null) return true;
        try
        {
            return StorageProviderSyncRootManager.GetCurrentSyncRoots().Any(r => string.Equals(r.Id, syncRootId, StringComparison.OrdinalIgnoreCase));
        }
        catch (COMException)
        {
            return false;
        }
    }

    public static async Task RegisterAsync(string root, string syncRootId, string displayName)
    {
        Directory.CreateDirectory(root);
        var folder = await StorageFolder.GetFolderFromPathAsync(Path.GetFullPath(root)).AsTaskSafe().ConfigureAwait(false);
        StorageProviderSyncRootManager.Register(new StorageProviderSyncRootInfo
        {
            Id = syncRootId,
            Path = folder,
            DisplayNameResource = displayName,
            IconResource = $"{Assembly.GetExecutingAssembly().Location},0",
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
        });
    }

    public static void Unregister(string syncRootId)
    {
        try
        {
            StorageProviderSyncRootManager.Unregister(syncRootId);
        }
        catch (Exception ex) when (ex is COMException or ArgumentException or FileNotFoundException)
        {
            // já não estava registrado
        }
    }

    /// <summary>Espera uma operação do Windows Runtime sem a biblioteca de projeção do SDK.</summary>
    private static Task<T> AsTaskSafe<T>(this IAsyncOperation<T> operation)
    {
        var result = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        operation.Completed = (op, status) =>
        {
            try
            {
                if (status == AsyncStatus.Completed) result.TrySetResult(op.GetResults());
                else if (status == AsyncStatus.Canceled) result.TrySetCanceled();
                else result.TrySetException(op.ErrorCode ?? new InvalidOperationException("O Windows não concluiu a operação."));
            }
            catch (Exception ex)
            {
                result.TrySetException(ex);
            }
        };
        return result.Task;
    }
}
