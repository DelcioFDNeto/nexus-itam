using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace NexusVaultSync.App;

/// <summary>Configuração de uma conta conectada neste computador.</summary>
internal sealed class AccountConfig
{
    public required string Server { get; set; }
    public required string Account { get; set; }
    public required string Root { get; set; }
    public required string SyncRootId { get; set; }
    public required string DisplayName { get; set; }
    public string MachineName { get; set; } = Environment.MachineName;
    public bool RegisteredWithShell { get; set; }
    public DateTimeOffset ConnectedAt { get; set; } = DateTimeOffset.UtcNow;
}

/// <summary>
/// Pasta de dados da conta (%LOCALAPPDATA%\NexusVaultSync\accounts\&lt;conta&gt;):
/// config.json, estado da sincronização, log e o token do dispositivo
/// protegido com DPAPI (só este usuário do Windows consegue abrir).
/// </summary>
internal sealed partial class AccountStore
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("NexusVaultSync/device-token/v1");

    public AccountStore(string account, string? dataDirOverride)
    {
        if (!SafeAccount().IsMatch(account))
            throw new ArgumentException("Nome da conta inválido: use letras, números, ponto, hífen ou sublinhado (até 64).");
        Account = account;
        DataDir = dataDirOverride is not null
            ? Path.GetFullPath(dataDirOverride)
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NexusVaultSync", "accounts", account);
    }

    public string Account { get; }
    public string DataDir { get; }
    public string ConfigPath => Path.Combine(DataDir, "config.json");
    public string StatePath => Path.Combine(DataDir, "state.json");
    public string LogPath => Path.Combine(DataDir, "sync.log");
    private string TokenPath => Path.Combine(DataDir, "device.token");

    public bool Exists => File.Exists(ConfigPath);

    public AccountConfig LoadConfig()
    {
        if (!Exists) throw new InvalidOperationException($"A conta '{Account}' não está conectada neste computador. Use 'connect' primeiro.");
        return JsonSerializer.Deserialize<AccountConfig>(File.ReadAllText(ConfigPath), Json)
            ?? throw new InvalidOperationException("config.json inválido.");
    }

    public void SaveConfig(AccountConfig config)
    {
        Directory.CreateDirectory(DataDir);
        var tmp = ConfigPath + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(config, Json));
        File.Move(tmp, ConfigPath, overwrite: true);
    }

    public void SaveRefreshToken(string token)
    {
        Directory.CreateDirectory(DataDir);
        var protectedBytes = ProtectedData.Protect(Encoding.UTF8.GetBytes(token), Entropy, DataProtectionScope.CurrentUser);
        File.WriteAllBytes(TokenPath, protectedBytes);
    }

    public string LoadRefreshToken()
    {
        if (!File.Exists(TokenPath)) throw new InvalidOperationException("Token do dispositivo ausente: conecte a conta de novo.");
        var bytes = ProtectedData.Unprotect(File.ReadAllBytes(TokenPath), Entropy, DataProtectionScope.CurrentUser);
        return Encoding.UTF8.GetString(bytes);
    }

    /// <summary>Apaga token, estado, configuração e log (a pasta sincronizada é tratada à parte).</summary>
    public void DeleteAll()
    {
        foreach (var f in new[] { TokenPath, StatePath, StatePath + ".tmp", ConfigPath, ConfigPath + ".tmp", LogPath, LogPath + ".1" })
        {
            try { File.Delete(f); } catch (IOException) { }
        }
        try { Directory.Delete(DataDir, recursive: false); } catch (IOException) { }
    }

    [GeneratedRegex("^[A-Za-z0-9._-]{1,64}$")]
    private static partial Regex SafeAccount();
}
