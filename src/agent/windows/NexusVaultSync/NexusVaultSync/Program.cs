using System.Text.Json;
using NexusVaultSync.App;
using NexusVaultSync.CloudFiles;
using NexusVaultSync.Core;

namespace NexusVaultSync;

internal static class Program
{
    private const int ExitOk = 0;
    private const int ExitError = 1;
    private const int ExitUsage = 2;
    private const int ExitRevoked = 3;

    private static async Task<int> Main(string[] args)
    {
        // Acentos corretos no console e em quem lê a saída (instalador, testes)
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        if (args.Length == 0 || args[0] is "-h" or "--help" or "help")
        {
            PrintUsage();
            return args.Length == 0 ? ExitUsage : ExitOk;
        }
        var command = args[0].ToLowerInvariant();
        var options = ParseOptions(args.Skip(1).ToArray());
        if (options is null)
        {
            PrintUsage();
            return ExitUsage;
        }
        try
        {
            return command switch
            {
                "connect" => await ConnectAsync(options).ConfigureAwait(false),
                "run" => await RunAsync(options).ConfigureAwait(false),
                "status" => Status(options),
                "disconnect" => Disconnect(options),
                _ => Usage($"Comando desconhecido: {command}"),
            };
        }
        catch (OperationCanceledException)
        {
            Console.Error.WriteLine("Erro: o servidor não respondeu a tempo.");
            return ExitError;
        }
        catch (Exception ex) when (ex is InvalidOperationException or ArgumentException or VaultApiException or IOException
            or HttpRequestException or UnauthorizedAccessException or System.Runtime.InteropServices.COMException
            or System.Security.Cryptography.CryptographicException)
        {
            Console.Error.WriteLine($"Erro: {ex.Message}");
            return ex is DeviceRevokedException ? ExitRevoked : ExitError;
        }
    }

    // ------------------------------------------------------------------
    // connect: registra a pasta no Windows e guarda o token do dispositivo
    // ------------------------------------------------------------------
    private static async Task<int> ConnectAsync(Dictionary<string, string> o)
    {
        if (!o.TryGetValue("server", out var server) || !o.TryGetValue("root", out var root))
            return Usage("connect exige --server e --root.");
        var serverUri = ValidateServer(server);
        var store = new AccountStore(Get(o, "account", "default"), o.GetValueOrDefault("data-dir"));
        if (store.Exists) return Usage($"A conta '{store.Account}' já está conectada. Use 'disconnect' antes.");

        root = Path.GetFullPath(root);
        if (Directory.Exists(root) && Directory.EnumerateFileSystemEntries(root).Any())
            return Usage("A pasta de sincronização precisa ser nova ou estar vazia.");

        var refreshToken = Environment.GetEnvironmentVariable("NEXUS_SYNC_REFRESH_TOKEN");
        if (string.IsNullOrWhiteSpace(refreshToken))
        {
            Console.Error.Write("Cole o token do dispositivo (gerado no portal, começa com nsd_): ");
            refreshToken = Console.ReadLine();
        }
        refreshToken = refreshToken?.Trim();
        if (string.IsNullOrEmpty(refreshToken)) return Usage("Token do dispositivo não informado.");

        // Valida o token antes de mexer no Windows
        using (var api = new VaultApiClient(serverUri, refreshToken))
        {
            await api.GetAccessTokenAsync(CancellationToken.None).ConfigureAwait(false);
            Console.WriteLine($"Dispositivo autenticado ({api.DeviceId ?? "sem id"}).");
        }

        var displayName = Get(o, "name", "Nexus Vault");
        var syncRootId = SyncRootRegistrar.SyncRootId(store.Account);
        await SyncRootRegistrar.RegisterAsync(root, syncRootId, displayName).ConfigureAwait(false);

        store.SaveRefreshToken(refreshToken);
        store.SaveConfig(new AccountConfig
        {
            Server = serverUri.ToString().TrimEnd('/'),
            Account = store.Account,
            Root = root,
            SyncRootId = syncRootId,
            DisplayName = displayName,
            RegisteredWithShell = true,
        });
        Console.WriteLine($"Pasta '{root}' conectada como '{displayName}'. Inicie com: NexusVaultSync run --account {store.Account}");
        return ExitOk;
    }

    // ------------------------------------------------------------------
    // run: mantém a pasta sincronizada até Ctrl+C (ou "stop" na entrada)
    // ------------------------------------------------------------------
    private static async Task<int> RunAsync(Dictionary<string, string> o)
    {
        var store = new AccountStore(Get(o, "account", "default"), o.GetValueOrDefault("data-dir"));
        var config = store.LoadConfig();
        if (!Directory.Exists(config.Root))
            throw new InvalidOperationException($"A pasta '{config.Root}' não existe mais. Use 'disconnect' e conecte de novo.");
        if (!SyncRootRegistrar.IsRegistered(config.SyncRootId))
            await SyncRootRegistrar.RegisterAsync(config.Root, config.SyncRootId, config.DisplayName).ConfigureAwait(false);

        using var single = new Mutex(initiallyOwned: true, $"Local\\NexusVaultSync-{store.Account}", out var first);
        if (!first) return Usage($"Já existe um sincronizador rodando para a conta '{store.Account}'.");

        var log = new FileSyncLog(store.LogPath);
        var pollSeconds = int.TryParse(o.GetValueOrDefault("poll-seconds"), out var p) && p >= 10 ? p : 300;
        using var api = new VaultApiClient(new Uri(config.Server), store.LoadRefreshToken());
        var fs = new PlaceholderFileSystem(config.Root);
        var engine = new SyncEngine(api, fs, SyncStateStore.Load(store.StatePath), log, config.MachineName);
        var service = new SyncService(config, store, api, engine, log, TimeSpan.FromSeconds(pollSeconds));

        using var stop = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            stop.Cancel();
        };
        if (Console.IsInputRedirected)
        {
            // Supervisores (instalador, testes) param com uma linha "stop"
            _ = Task.Run(async () =>
            {
                string? line;
                while ((line = await Console.In.ReadLineAsync().ConfigureAwait(false)) is not null)
                {
                    if (line.Trim().Equals("stop", StringComparison.OrdinalIgnoreCase)) break;
                }
                stop.Cancel();
            });
        }

        log.Info($"NexusVaultSync iniciado (conta {store.Account}, servidor {config.Server}).");
        await service.RunAsync(stop.Token).ConfigureAwait(false);
        engine.State.Save();
        log.Info("NexusVaultSync encerrado.");
        return service.DeviceRevoked ? ExitRevoked : ExitOk;
    }

    // ------------------------------------------------------------------
    // status
    // ------------------------------------------------------------------
    private static int Status(Dictionary<string, string> o)
    {
        var store = new AccountStore(Get(o, "account", "default"), o.GetValueOrDefault("data-dir"));
        var config = store.LoadConfig();
        var statusPath = Path.Combine(store.DataDir, "status.json");
        var result = new Dictionary<string, object?>
        {
            ["account"] = config.Account,
            ["server"] = config.Server,
            ["root"] = config.Root,
            ["registered"] = SyncRootRegistrar.IsRegistered(config.SyncRootId),
            ["status"] = File.Exists(statusPath) ? JsonDocument.Parse(File.ReadAllText(statusPath)).RootElement.Clone() : null,
        };
        Console.WriteLine(JsonSerializer.Serialize(result, new JsonSerializerOptions(JsonSerializerDefaults.Web) { WriteIndented = true }));
        return ExitOk;
    }

    // ------------------------------------------------------------------
    // disconnect: tira a pasta do Windows (mantendo o que já foi baixado)
    // ------------------------------------------------------------------
    private static int Disconnect(Dictionary<string, string> o)
    {
        var store = new AccountStore(Get(o, "account", "default"), o.GetValueOrDefault("data-dir"));
        var config = store.LoadConfig();
        using var single = new Mutex(initiallyOwned: true, $"Local\\NexusVaultSync-{store.Account}", out var first);
        if (!first) return Usage("Pare o sincronizador desta conta antes de desconectar.");

        var log = new FileSyncLog(store.LogPath);
        if (o.ContainsKey("delete-local"))
        {
            SyncRootRegistrar.DeleteLocalFolder(config.Root);
            Console.WriteLine($"Pasta '{config.Root}' removida deste computador.");
        }
        else
        {
            var (kept, removed, skipped) = SyncRootRegistrar.RevertPlaceholders(config.Root, log);
            Console.WriteLine($"Arquivos mantidos: {kept}; só na nuvem (removidos daqui): {removed}; não convertidos: {skipped}.");
        }
        SyncRootRegistrar.Unregister(config.SyncRootId);
        store.DeleteAll();
        Console.WriteLine("Computador desconectado. Revogue o dispositivo no portal se não for usá-lo mais.");
        return ExitOk;
    }

    // ------------------------------------------------------------------
    // Utilitários
    // ------------------------------------------------------------------
    private static Uri ValidateServer(string server)
    {
        if (!Uri.TryCreate(server, UriKind.Absolute, out var uri) || (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp))
            throw new ArgumentException("--server precisa ser uma URL http(s).");
        // O token do dispositivo nunca trafega sem TLS fora desta máquina
        if (uri.Scheme == Uri.UriSchemeHttp && !uri.IsLoopback)
            throw new ArgumentException("Use https:// (http só é aceito para localhost).");
        return new Uri(uri.GetLeftPart(UriPartial.Authority) + "/");
    }

    private static Dictionary<string, string>? ParseOptions(string[] args)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < args.Length; i++)
        {
            if (!args[i].StartsWith("--", StringComparison.Ordinal)) return null;
            var key = args[i][2..];
            if (key is "delete-local") { result[key] = "true"; continue; }
            if (i + 1 >= args.Length) return null;
            result[key] = args[++i];
        }
        return result;
    }

    private static string Get(Dictionary<string, string> o, string key, string fallback) =>
        o.TryGetValue(key, out var v) && !string.IsNullOrWhiteSpace(v) ? v : fallback;

    private static int Usage(string message)
    {
        Console.Error.WriteLine(message);
        return ExitUsage;
    }

    private static void PrintUsage()
    {
        Console.WriteLine("""
            NexusVaultSync — pasta do Nexus Vault no Explorer, com arquivos sob demanda.

              connect    --server <url> --root <pasta> [--account <nome>] [--name <nome no Explorer>] [--data-dir <pasta>]
                         O token do dispositivo vem de NEXUS_SYNC_REFRESH_TOKEN ou é pedido na entrada.
              run        [--account <nome>] [--data-dir <pasta>] [--poll-seconds <n>]
              status     [--account <nome>] [--data-dir <pasta>]
              disconnect [--account <nome>] [--data-dir <pasta>] [--delete-local]
                         Sem --delete-local, o que já estava baixado fica como arquivo comum.
            """);
    }
}
