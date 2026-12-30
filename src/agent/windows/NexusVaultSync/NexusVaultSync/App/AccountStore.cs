using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using NexusVaultSync.Core;

namespace NexusVaultSync.App;

/// <summary>Configuração de uma conta conectada neste computador.</summary>
internal sealed record AccountConfig
{
    public required string Server { get; init; }
    public required string Account { get; init; }
    public required string Root { get; init; }
    public required string SyncRootId { get; init; }
    public required string DisplayName { get; init; }
    /// <summary>De quem é a conta, para mostrar na tela (e-mail).</summary>
    public string? Owner { get; init; }
    public string MachineName { get; init; } = Environment.MachineName;
    public DateTimeOffset ConnectedAt { get; init; } = DateTimeOffset.UtcNow;
    /// <summary>Pausado pela pessoa até esta hora.</summary>
    public DateTimeOffset? PausedUntil { get; init; }
    /// <summary>Identidade da pasta no disco: uma recriada no mesmo lugar é outra.</summary>
    public string? FolderId { get; init; }

    public Dictionary<string, object?> ToJson() => new()
    {
        ["server"] = Server,
        ["account"] = Account,
        ["root"] = Root,
        ["syncRootId"] = SyncRootId,
        ["displayName"] = DisplayName,
        ["owner"] = Owner,
        ["machineName"] = MachineName,
        ["connectedAt"] = ConnectedAt,
        ["pausedUntil"] = PausedUntil,
        ["folderId"] = FolderId,
    };

    public static AccountConfig FromJson(JsonValue v)
    {
        string Required(string name) => v[name].AsString() is { Length: > 0 } s ? s : throw new InvalidOperationException($"config.json sem '{name}': desconecte e conecte de novo.");
        return new AccountConfig
        {
            Server = Required("server"),
            Account = Required("account"),
            Root = Required("root"),
            SyncRootId = Required("syncRootId"),
            DisplayName = Required("displayName"),
            Owner = v["owner"].AsString(),
            MachineName = v["machineName"].AsString() ?? Environment.MachineName,
            ConnectedAt = v["connectedAt"].AsTime() ?? DateTimeOffset.UtcNow,
            PausedUntil = v["pausedUntil"].AsTime(),
            FolderId = v["folderId"].AsString(),
        };
    }
}

/// <summary>
/// Pasta de dados da conta (%LOCALAPPDATA%\NexusVaultSync\accounts\&lt;conta&gt;):
/// config.json, estado da sincronização, log e o token do dispositivo
/// protegido com DPAPI (só este usuário do Windows consegue abrir).
/// </summary>
internal sealed class AccountStore
{
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("NexusVaultSync/device-token/v1");
    private static readonly Regex SafeAccount = new(@"^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$", RegexOptions.CultureInvariant);

    private static string DefaultRoot =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NexusVaultSync", "accounts");

    /// <summary>As contas conectadas neste computador, para este usuário do Windows.</summary>
    public static IReadOnlyList<AccountStore> All() => Directory.Exists(DefaultRoot)
        ? Directory.GetDirectories(DefaultRoot).Select(Path.GetFileName).Where(n => SafeAccount.IsMatch(n)).Select(n => new AccountStore(n, null)).Where(s => s.Exists).ToList()
        : [];

    public AccountStore(string account, string? dataDirOverride)
    {
        if (!SafeAccount.IsMatch(account))
            throw new ArgumentException("Nome da conta inválido: use letras, números, ponto, hífen ou sublinhado (até 64).");
        Account = account;
        DataDir = dataDirOverride is not null ? Path.GetFullPath(dataDirOverride) : Path.Combine(DefaultRoot, account);
    }

    public string Account { get; }
    public string DataDir { get; }
    public string ConfigPath => Path.Combine(DataDir, "config.json");
    public string StatePath => Path.Combine(DataDir, "state.json");
    public string StatusPath => Path.Combine(DataDir, "status.json");
    public string LogPath => Path.Combine(DataDir, "sync.log");
    private string TokenPath => Path.Combine(DataDir, "device.token");

    public bool Exists => File.Exists(ConfigPath);

    public AccountConfig LoadConfig()
    {
        if (!Exists) throw new InvalidOperationException($"A conta '{Account}' não está conectada neste computador. Use 'connect' primeiro.");
        try
        {
            return AccountConfig.FromJson(Json.Parse(File.ReadAllText(ConfigPath)));
        }
        catch (FormatException)
        {
            throw new InvalidOperationException("config.json está corrompido: desconecte e conecte de novo.");
        }
    }

    public void SaveConfig(AccountConfig config) => WriteAtomic(ConfigPath, Json.Write(config.ToJson(), indented: true));

    public void WriteAtomic(string path, string text)
    {
        Directory.CreateDirectory(DataDir);
        File.WriteAllText(path + ".tmp", text, new UTF8Encoding(false));
        Compat.ReplaceFile(path + ".tmp", path);
    }

    public void SaveRefreshToken(string token)
    {
        Directory.CreateDirectory(DataDir);
        File.WriteAllBytes(TokenPath, ProtectedData.Protect(Encoding.UTF8.GetBytes(token), Entropy, DataProtectionScope.CurrentUser));
    }

    public string LoadRefreshToken()
    {
        if (!File.Exists(TokenPath)) throw new InvalidOperationException("Token do dispositivo ausente: conecte a conta de novo.");
        return Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(TokenPath), Entropy, DataProtectionScope.CurrentUser));
    }

    /// <summary>Esquece o que foi sincronizado. A próxima passada compara tudo com a nuvem, sem excluir nada.</summary>
    public void ResetState()
    {
        foreach (var file in new[] { StatePath, StatePath + ".tmp", StatePath + ".log" }) File.Delete(file);
    }

    /// <summary>Apaga token, estado, configuração e log (a pasta sincronizada é tratada à parte).</summary>
    public void DeleteAll()
    {
        // Só os nossos arquivos, pelo nome: --data-dir pode apontar para uma pasta com outras coisas
        foreach (var file in new[] { TokenPath, StatePath, StatePath + ".log", ConfigPath, StatusPath, LogPath, LogPath + ".1" })
        foreach (var path in new[] { file, file + ".tmp" })
        {
            try { File.Delete(path); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* fica para trás, sem o token */ }
        }
        try { Directory.Delete(DataDir, recursive: false); } catch (IOException) { }
    }
}
