using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using NexusVaultSync.App;
using NexusVaultSync.CloudFiles;
using NexusVaultSync.Core;

namespace NexusVaultSync;

internal static class Program
{
    private const int ExitOk = 0, ExitError = 1, ExitUsage = 2, ExitRevoked = 3, ExitWiped = 4;
    private static readonly HashSet<string> Switches = new(StringComparer.OrdinalIgnoreCase) { "delete-local", "events", "no-auto-pause", "use-existing" };

    private static string Version => Assembly.GetExecutingAssembly().GetName().Version.ToString(3);

    private static async Task<int> Main(string[] args)
    {
        // Acentos corretos para quem lê a saída (agente, testes), sem marca de início de arquivo
        if (Console.IsOutputRedirected) Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
        if (Console.IsErrorRedirected) Console.SetError(new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true });
        Native.RtlSetProcessPlaceholderCompatibilityMode(Native.ExposePlaceholders);
        // Proxy da empresa com autenticação do Windows, também no tempo real
        if (WebRequest.DefaultWebProxy is { } proxy) proxy.Credentials = CredentialCache.DefaultCredentials;

        if (args.Length == 0 || args[0] is "-h" or "--help" or "help")
        {
            PrintUsage();
            return args.Length == 0 ? ExitUsage : ExitOk;
        }
        if (ParseOptions(args.Skip(1).ToArray()) is not { } options)
        {
            PrintUsage();
            return ExitUsage;
        }
        try
        {
            return args[0].ToLowerInvariant() switch
            {
                "connect" => await ConnectAsync(options).ConfigureAwait(false),
                "run" => await RunAsync(options).ConfigureAwait(false),
                "status" => Status(options),
                "info" => Info(options),
                "disconnect" => await DisconnectAsync(options).ConfigureAwait(false),
                "version" or "--version" => Print(Version),
                var other => Usage($"Comando desconhecido: {other}"),
            };
        }
        catch (OperationCanceledException)
        {
            return Fail("o servidor não respondeu a tempo.");
        }
        catch (DeviceRevokedException ex)
        {
            Fail(ex.Message);
            return ExitRevoked;
        }
        catch (HttpRequestException ex)
        {
            return Fail($"sem conexão com o servidor ({ex.GetBaseException().Message}).");
        }
        catch (Exception ex) when (ex is InvalidOperationException or ArgumentException or VaultApiException or IOException
            or UnauthorizedAccessException or COMException or CryptographicException)
        {
            return Fail(ex.Message);
        }
    }

    private static AccountStore OpenStore(Dictionary<string, string> o) => new(Get(o, "account") ?? "default", Get(o, "data-dir"));

    /// <summary>Um sincronizador por conta. Null: já há um rodando.</summary>
    private static Mutex? Lock(AccountStore store)
    {
        var mutex = new Mutex(initiallyOwned: false, $"Local\\NexusVaultSync-{store.Account}");
        try
        {
            if (mutex.WaitOne(TimeSpan.Zero)) return mutex;
        }
        catch (AbandonedMutexException)
        {
            return mutex; // o anterior foi encerrado à força
        }
        mutex.Dispose();
        return null;
    }

    // ------------------------------------------------------------------
    // connect: registra a pasta no Windows e guarda o token do computador
    // ------------------------------------------------------------------
    private static async Task<int> ConnectAsync(Dictionary<string, string> o)
    {
        if (Get(o, "server") is not { } server || Get(o, "root") is not { } root) return Usage("connect exige --server e --root.");
        var serverUri = ValidateServer(server);
        var store = OpenStore(o);
        if (store.Exists) return Usage($"A conta '{store.Account}' já está conectada. Use 'disconnect' antes.");

        root = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        if (root.Length < 4) return Usage("Escolha uma pasta, não a raiz do disco.");
        if (!o.ContainsKey("use-existing") && Directory.Exists(root) && Directory.EnumerateFileSystemEntries(root).Any())
            return Usage("A pasta já tem arquivos. Com --use-existing eles entram no cofre; sem isso, escolha uma pasta nova.");

        var refreshToken = Environment.GetEnvironmentVariable("NEXUS_SYNC_REFRESH_TOKEN");
        if (string.IsNullOrWhiteSpace(refreshToken))
        {
            Console.Error.Write("Cole o token do computador (gerado no portal, começa com nsd_): ");
            refreshToken = Console.ReadLine();
        }
        refreshToken = refreshToken?.Trim();
        if (string.IsNullOrEmpty(refreshToken)) return Usage("Token do computador não informado.");

        // Valida o token antes de mexer no Windows
        using (var api = new VaultApiClient(serverUri, refreshToken!, Version))
        {
            await api.GetAccessTokenAsync(CancellationToken.None).ConfigureAwait(false);
        }

        var displayName = Get(o, "name") ?? "Nexus Vault";
        var syncRootId = SyncRootRegistrar.SyncRootId(store.Account);
        await SyncRootRegistrar.RegisterAsync(root, syncRootId, displayName).ConfigureAwait(false);
        store.SaveRefreshToken(refreshToken!);
        store.SaveConfig(new AccountConfig
        {
            Server = serverUri.ToString().TrimEnd('/'),
            Account = store.Account,
            Root = root,
            SyncRootId = syncRootId,
            DisplayName = displayName,
            Owner = Get(o, "owner"),
            FolderId = PlaceholderFileSystem.FolderId(root),
        });
        return Print($"Pasta '{root}' conectada como '{displayName}'.");
    }

    // ------------------------------------------------------------------
    // run: mantém a pasta sincronizada até Ctrl+C, "stop" ou o fim da entrada
    // ------------------------------------------------------------------
    private static async Task<int> RunAsync(Dictionary<string, string> o)
    {
        var store = OpenStore(o);
        var config = store.LoadConfig();
        using var single = Lock(store);
        if (single is null) return Usage($"Já existe um sincronizador rodando para a conta '{store.Account}'.");

        using var events = o.ContainsKey("events") ? new EventOutput(Console.OpenStandardOutput()) : null;
        Action<Dictionary<string, object?>> emit = events is null ? _ => { } : events.Emit;
        var log = new SyncLog(store.LogPath, echoToConsole: events is null, emit);
        var poll = int.TryParse(Get(o, "poll-seconds"), out var seconds) && seconds >= 10 ? seconds : 300;
        var service = new SyncService(store, config, log, emit, new SyncService.Options(Version, TimeSpan.FromSeconds(poll), !o.ContainsKey("no-auto-pause")));

        using var stop = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            stop.Cancel();
        };
        if (Console.IsInputRedirected) ListenForCommands(service, stop);

        log.Info($"Nexus Vault {Version} iniciado (conta {store.Account}, servidor {config.Server}).");
        await service.RunAsync(stop.Token).ConfigureAwait(false);
        if (service.WipeRequested) return await WipeAsync(store, config, log, emit).ConfigureAwait(false);
        log.Info("Nexus Vault encerrado.");
        return service.Revoked ? ExitRevoked : ExitOk;
    }

    /// <summary>
    /// Uma ordem por linha. O fim da entrada também encerra: quem iniciou este
    /// programa fechou, e a pasta não pode ficar com um sincronizador órfão.
    /// </summary>
    private static void ListenForCommands(SyncService service, CancellationTokenSource stop)
    {
        new Thread(() =>
        {
            try
            {
                using var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
                while (input.ReadLine() is { } line)
                {
                    var parts = line.Trim().Split([' '], 2);
                    switch (parts[0].ToLowerInvariant())
                    {
                        case "sync": service.SyncNow(); break;
                        case "pause": service.Pause(TimeSpan.FromMinutes(parts.Length > 1 && int.TryParse(parts[1], out var m) && m is > 0 and <= 7 * 24 * 60 ? m : 120)); break;
                        case "resume": service.Resume(); break;
                        case "recreate": service.RecreateFolder(); break;
                        case "status": service.PublishStatus(); break;
                        case "stop": return;
                    }
                }
            }
            catch (IOException)
            {
                // canal quebrado: o mesmo que o fim
            }
            finally
            {
                try { stop.Cancel(); } catch (ObjectDisposedException) { /* já encerrou */ }
            }
        }) { IsBackground = true, Name = "comandos" }.Start();
    }

    /// <summary>O administrador desconectou este computador e pediu para apagar a cópia local.</summary>
    private static async Task<int> WipeAsync(AccountStore store, AccountConfig config, SyncLog log, Action<Dictionary<string, object?>> emit)
    {
        log.Info("Apagando a cópia local a pedido da empresa.");
        var left = new PlaceholderFileSystem(config.Root).DeleteAll();
        if (left > 0)
        {
            // Algo aberto. Sem confirmar ao servidor, a próxima execução recebe a mesma ordem e termina
            log.Warn($"{left} item(ns) em uso não puderam ser apagados; nova tentativa ao reiniciar.");
            return ExitRevoked;
        }
        SyncRootRegistrar.Unregister(config.SyncRootId);
        if (await TellServerAsync(store, config, api => api.ConfirmWipeAsync()).ConfigureAwait(false) is { } problem)
            log.Warn($"Cópia apagada, mas a confirmação não chegou ao servidor: {problem}");
        log.Notify("Cofre removido deste computador", "A empresa encerrou o acesso e pediu a remoção dos arquivos do cofre deste computador.");
        emit(new() { ["event"] = "wiped" });
        store.DeleteAll();
        return ExitWiped;
    }

    /// <summary>Recado de despedida. Sem rede, segue assim mesmo: devolve o motivo.</summary>
    private static async Task<string?> TellServerAsync(AccountStore store, AccountConfig config, Func<VaultApiClient, Task> send)
    {
        try
        {
            using var api = new VaultApiClient(new Uri(config.Server), store.LoadRefreshToken(), Version);
            await send(api).ConfigureAwait(false);
            return null;
        }
        catch (Exception ex) when (ex is HttpRequestException or VaultApiException or OperationCanceledException or IOException or CryptographicException)
        {
            return ex.GetBaseException().Message;
        }
    }

    // ------------------------------------------------------------------
    // status e info
    // ------------------------------------------------------------------
    private static int Status(Dictionary<string, string> o)
    {
        var store = OpenStore(o);
        if (!store.Exists) return Print(Json.Write(new Dictionary<string, object?> { ["account"] = store.Account, ["connected"] = false }, indented: true));
        var config = store.LoadConfig();
        JsonValue? status = null;
        try { status = Json.Parse(File.ReadAllText(store.StatusPath)); }
        catch (Exception ex) when (ex is IOException or FormatException) { /* nunca rodou */ }
        using var single = Lock(store);
        return Print(Json.Write(new Dictionary<string, object?>
        {
            ["account"] = config.Account,
            ["connected"] = true,
            ["owner"] = config.Owner,
            ["displayName"] = config.DisplayName,
            ["server"] = config.Server,
            ["root"] = config.Root,
            ["logPath"] = store.LogPath,
            ["registered"] = SyncRootRegistrar.IsRegistered(config.SyncRootId),
            ["running"] = single is null,
            ["status"] = status,
        }, indented: true));
    }

    /// <summary>A que item do cofre corresponde um caminho deste computador (para "Ver no portal").</summary>
    private static int Info(Dictionary<string, string> o)
    {
        if (Get(o, "path") is not { } path) return Usage("info exige --path.");
        path = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        foreach (var store in o.ContainsKey("data-dir") ? [OpenStore(o)] : AccountStore.All())
        {
            var config = store.LoadConfig();
            var isRoot = string.Equals(path, config.Root, StringComparison.OrdinalIgnoreCase);
            if (!isRoot && !path.StartsWith(config.Root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) continue;
            var fs = new PlaceholderFileSystem(config.Root);
            var relative = isRoot ? "" : path.Substring(config.Root.Length + 1);
            var item = isRoot ? null : fs.Stat(relative) ?? throw new FileNotFoundException("Arquivo não encontrado.");
            return Print(Json.Write(new Dictionary<string, object?>
            {
                ["account"] = config.Account,
                ["server"] = config.Server,
                ["root"] = config.Root,
                ["relativePath"] = relative,
                ["isFolder"] = isRoot || item!.IsFolder,
                ["nodeId"] = isRoot ? null : fs.NodeIdOf(relative),
            }));
        }
        return Fail("este caminho não está numa pasta do cofre.");
    }

    // ------------------------------------------------------------------
    // disconnect: tira a pasta do Windows (mantendo o que já foi baixado)
    // ------------------------------------------------------------------
    private static async Task<int> DisconnectAsync(Dictionary<string, string> o)
    {
        var store = OpenStore(o);
        var config = store.LoadConfig();
        using var single = Lock(store);
        if (single is null) return Usage("Pare o sincronizador desta conta antes de desconectar.");

        var fs = new PlaceholderFileSystem(config.Root);
        if (o.ContainsKey("delete-local"))
        {
            var left = fs.DeleteAll();
            Print(left == 0 ? $"Pasta '{config.Root}' removida deste computador." : $"{left} item(ns) em uso continuam em '{config.Root}'.");
        }
        else
        {
            var (kept, removed, skipped) = fs.RevertAll(new SyncLog(store.LogPath, echoToConsole: true));
            Print($"Arquivos mantidos: {kept}; só na nuvem (removidos daqui): {removed}; não convertidos: {skipped}.");
        }
        SyncRootRegistrar.Unregister(config.SyncRootId);
        if (await TellServerAsync(store, config, api => api.DisconnectDeviceAsync()).ConfigureAwait(false) is { } problem)
            Print($"O servidor não foi avisado ({problem}). Se este computador ainda aparecer no portal, desconecte-o por lá.");
        store.DeleteAll();
        return ExitOk;
    }

    // ------------------------------------------------------------------
    // Utilitários
    // ------------------------------------------------------------------
    private static Uri ValidateServer(string server)
    {
        if (!Uri.TryCreate(server, UriKind.Absolute, out var uri) || (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp))
            throw new ArgumentException("--server precisa ser uma URL http(s).");
        // O token do computador nunca trafega sem TLS fora desta máquina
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
            var key = args[i].Substring(2);
            if (Switches.Contains(key)) result[key] = "true";
            else if (i + 1 < args.Length) result[key] = args[++i];
            else return null;
        }
        return result;
    }

    private static string? Get(Dictionary<string, string> o, string key) => o.TryGetValue(key, out var v) && !string.IsNullOrWhiteSpace(v) ? v : null;

    private static int Print(string text)
    {
        Console.WriteLine(text);
        return ExitOk;
    }

    private static int Fail(string message)
    {
        Console.Error.WriteLine($"Erro: {message}");
        return ExitError;
    }

    private static int Usage(string message)
    {
        Console.Error.WriteLine(message);
        return ExitUsage;
    }

    private static void PrintUsage() => Console.WriteLine($"""
        Nexus Vault {Version}: a pasta do cofre no Explorer, com arquivos sob demanda.

          connect    --server <url> --root <pasta> [--name <nome no Explorer>] [--owner <e-mail>] [--use-existing]
                     O token do computador vem de NEXUS_SYNC_REFRESH_TOKEN ou é pedido na entrada.
          run        [--events] [--poll-seconds <n>] [--no-auto-pause]
                     --events: situação e avisos em JSON na saída; ordens na entrada
                     (sync, pause <minutos>, resume, recreate, status, stop).
          status
          info       --path <arquivo ou pasta>
          disconnect [--delete-local]
                     Sem --delete-local, o que já estava baixado fica como arquivo comum.

        Todos aceitam --account <nome> e --data-dir <pasta>.
        """);
}
