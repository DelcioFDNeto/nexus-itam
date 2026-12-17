using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using NexusVaultSync.CloudFiles;
using NexusVaultSync.Core;
using Windows.Win32;
using Windows.Win32.Storage.CloudFilters;

namespace NexusVaultSync.App;

/// <summary>
/// Mantém a pasta sincronizada enquanto o programa roda: atende o Explorer
/// (abrir, excluir, renomear), ouve o servidor pelo WebSocket, observa
/// mudanças locais e faz uma passada de segurança a cada poucos minutos.
/// </summary>
internal sealed class SyncService
{
    private static readonly TimeSpan LocalDebounce = TimeSpan.FromSeconds(3);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    private readonly AccountConfig _config;
    private readonly AccountStore _store;
    private readonly VaultApiClient _api;
    private readonly SyncEngine _engine;
    private readonly ISyncLog _log;
    private readonly TimeSpan _pollInterval;
    private readonly SemaphoreSlim _signal = new(0, 1);
    private readonly Channel<string> _pinQueue = Channel.CreateUnbounded<string>(new UnboundedChannelOptions { SingleReader = true });
    private readonly Timer _debounce;
    private int _pending;
    private string? _lastError;
    private DateTimeOffset? _lastSyncAt;
    private bool _wsConnected;

    public SyncService(AccountConfig config, AccountStore store, VaultApiClient api, SyncEngine engine, ISyncLog log, TimeSpan pollInterval)
    {
        _config = config;
        _store = store;
        _api = api;
        _engine = engine;
        _log = log;
        _pollInterval = pollInterval;
        _debounce = new Timer(_ => RequestSync(), null, Timeout.Infinite, Timeout.Infinite);
    }

    public bool DeviceRevoked { get; private set; }

    public void RequestSync()
    {
        if (Interlocked.Exchange(ref _pending, 1) == 1) return;
        try { _signal.Release(); } catch (SemaphoreFullException) { }
    }

    public async Task RunAsync(CancellationToken stop)
    {
        using var provider = new CloudFilesProvider(_config.Root, _api, _engine, _log, RequestSync);
        provider.Connect();
        _log.Info($"Conectado à pasta '{_config.Root}'.");

        using var watcher = StartWatcher();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(stop);
        var ws = Task.Run(() => WebSocketLoopAsync(linked.Token), CancellationToken.None);
        var pins = Task.Run(() => PinLoopAsync(linked.Token), CancellationToken.None);
        try
        {
            await SyncLoopAsync(linked.Token).ConfigureAwait(false);
        }
        finally
        {
            linked.Cancel();
            _pinQueue.Writer.TryComplete();
            await Task.WhenAll(Swallow(ws), Swallow(pins)).ConfigureAwait(false);
            await _debounce.DisposeAsync().ConfigureAwait(false);
            WriteStatus(running: false);
        }
    }

    private static async Task Swallow(Task t)
    {
        try { await t.ConfigureAwait(false); } catch (OperationCanceledException) { } catch (Exception) { }
    }

    // ------------------------------------------------------------------
    // Passadas de sincronização (agrupadas: vários avisos = uma passada)
    // ------------------------------------------------------------------
    private async Task SyncLoopAsync(CancellationToken stop)
    {
        var backoff = TimeSpan.Zero;
        RequestSync();
        while (!stop.IsCancellationRequested)
        {
            try
            {
                if (backoff > TimeSpan.Zero) await Task.Delay(backoff, stop).ConfigureAwait(false);
                await _signal.WaitAsync(_pollInterval, stop).ConfigureAwait(false);
                await Task.Delay(TimeSpan.FromMilliseconds(500), stop).ConfigureAwait(false); // junta rajadas
                Interlocked.Exchange(ref _pending, 0);

                await _engine.SyncAsync(stop).ConfigureAwait(false);
                _lastSyncAt = DateTimeOffset.UtcNow;
                if (_lastError is not null) _log.Info("Sincronização normalizada.");
                _lastError = null;
                backoff = TimeSpan.Zero;
                WriteStatus(running: true);
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested)
            {
                break;
            }
            catch (DeviceRevokedException ex)
            {
                DeviceRevoked = true;
                _lastError = ex.Message;
                _log.Notify("Computador desconectado", "O acesso deste computador ao cofre foi revogado. Os arquivos locais foram mantidos.");
                WriteStatus(running: false);
                return;
            }
            catch (Exception ex)
            {
                _lastError = ex.Message;
                backoff = backoff == TimeSpan.Zero ? TimeSpan.FromSeconds(5) : TimeSpan.FromSeconds(Math.Min(300, backoff.TotalSeconds * 2));
                _log.Warn($"Sincronização falhou ({ex.GetType().Name}): {ex.Message}. Nova tentativa em {backoff.TotalSeconds:0}s.");
                WriteStatus(running: true);
                RequestSync();
            }
        }
    }

    private void WriteStatus(bool running)
    {
        try
        {
            var status = new
            {
                running,
                processId = Environment.ProcessId,
                lastSyncAt = _lastSyncAt,
                lastError = _lastError,
                realtime = _wsConnected,
                items = _engine.State.Count,
                pendingRemote = _engine.State.PendingRemoteCount,
                deviceRevoked = DeviceRevoked,
                updatedAt = DateTimeOffset.UtcNow,
            };
            var path = Path.Combine(_store.DataDir, "status.json");
            File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(status, Json));
            File.Move(path + ".tmp", path, overwrite: true);
        }
        catch (IOException)
        {
            // status é só informativo
        }
    }

    // ------------------------------------------------------------------
    // Avisos do servidor em tempo real
    // ------------------------------------------------------------------
    private async Task WebSocketLoopAsync(CancellationToken stop)
    {
        var delay = TimeSpan.FromSeconds(2);
        var builder = new UriBuilder(_config.Server)
        {
            Scheme = _config.Server.StartsWith("https", StringComparison.OrdinalIgnoreCase) ? "wss" : "ws",
            Path = "/ws/nexusdesk",
        };
        while (!stop.IsCancellationRequested)
        {
            try
            {
                var token = await _api.GetAccessTokenAsync(stop).ConfigureAwait(false);
                builder.Query = $"token={Uri.EscapeDataString(token)}&client=nexus-vault-sync";
                using var ws = new ClientWebSocket();
                ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(30);
                ws.Options.SetRequestHeader("User-Agent", "NexusVaultSync/1.0");
                using (var connectCts = CancellationTokenSource.CreateLinkedTokenSource(stop))
                {
                    connectCts.CancelAfter(TimeSpan.FromSeconds(20));
                    await ws.ConnectAsync(builder.Uri, connectCts.Token).ConfigureAwait(false);
                }
                _wsConnected = true;
                delay = TimeSpan.FromSeconds(2);
                RequestSync(); // o que mudou enquanto estava sem conexão
                await ReceiveLoopAsync(ws, stop).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested)
            {
                return;
            }
            catch (DeviceRevokedException)
            {
                return; // a passada de sincronização avisa e encerra
            }
            catch (Exception ex) when (ex is WebSocketException or HttpRequestException or VaultApiException or OperationCanceledException or IOException)
            {
                if (_wsConnected) _log.Warn($"Tempo real desconectado: {ex.Message}");
            }
            _wsConnected = false;
            await Task.Delay(delay + TimeSpan.FromMilliseconds(Random.Shared.Next(0, 1000)), stop).ConfigureAwait(false);
            delay = TimeSpan.FromSeconds(Math.Min(60, delay.TotalSeconds * 2));
        }
    }

    private async Task ReceiveLoopAsync(ClientWebSocket ws, CancellationToken stop)
    {
        var buffer = new byte[16 * 1024];
        using var message = new MemoryStream();
        while (ws.State == WebSocketState.Open && !stop.IsCancellationRequested)
        {
            var result = await ws.ReceiveAsync(buffer, stop).ConfigureAwait(false);
            if (result.MessageType == WebSocketMessageType.Close) return;
            if (message.Length + result.Count <= 64 * 1024) message.Write(buffer, 0, result.Count);
            if (!result.EndOfMessage) continue;
            var text = Encoding.UTF8.GetString(message.GetBuffer(), 0, (int)message.Length);
            message.SetLength(0);
            string? eventName = null;
            try
            {
                using var doc = JsonDocument.Parse(text);
                if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("event", out var ev))
                    eventName = ev.GetString();
            }
            catch (JsonException)
            {
                continue;
            }
            if (eventName == "storage.changes") RequestSync();
            else if (eventName == "auth.rejected") throw new WebSocketException("Conexão em tempo real recusada pelo servidor.");
        }
    }

    // ------------------------------------------------------------------
    // Mudanças locais e "Sempre manter / Liberar espaço"
    // ------------------------------------------------------------------
    private FileSystemWatcher StartWatcher()
    {
        var watcher = new FileSystemWatcher(_config.Root)
        {
            IncludeSubdirectories = true,
            NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.Attributes,
            InternalBufferSize = 64 * 1024,
        };
        watcher.Created += (_, e) => OnLocalChange(e.FullPath);
        watcher.Renamed += (_, e) => OnLocalChange(e.FullPath);
        watcher.Deleted += (_, e) => OnLocalChange(e.FullPath);
        watcher.Changed += (_, e) =>
        {
            OnLocalChange(e.FullPath);
            _pinQueue.Writer.TryWrite(e.FullPath); // pode ser mudança do atributo de fixação
        };
        watcher.Error += (_, e) =>
        {
            _log.Warn($"Observador de arquivos perdeu eventos ({e.GetException().Message}); fazendo uma passada completa.");
            RequestSync();
        };
        watcher.EnableRaisingEvents = true;
        return watcher;
    }

    private void OnLocalChange(string fullPath)
    {
        if (LocalNames.IsIgnoredLocalFile(Path.GetFileName(fullPath))) return;
        // Espera o programa terminar de gravar (mais que o SettleTime do motor)
        _debounce.Change(LocalDebounce, Timeout.InfiniteTimeSpan);
    }

    private async Task PinLoopAsync(CancellationToken stop)
    {
        var batch = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        while (await _pinQueue.Reader.WaitToReadAsync(stop).ConfigureAwait(false))
        {
            // Um mesmo arquivo gera vários eventos seguidos: junta e lê o estado atual uma vez
            await Task.Delay(TimeSpan.FromMilliseconds(200), stop).ConfigureAwait(false);
            while (_pinQueue.Reader.TryRead(out var path)) batch.Add(path);
            foreach (var path in batch)
            {
                try
                {
                    ApplyPinState(path);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or COMException)
                {
                    // sumiu ou está em uso: o próximo evento resolve
                }
            }
            batch.Clear();
        }
    }

    private void ApplyPinState(string fullPath)
    {
        if (!File.Exists(fullPath) && !Directory.Exists(fullPath)) return;
        var (state, attributes) = PlaceholderFileSystem.GetState(fullPath);
        if (!PlaceholderFileSystem.IsPlaceholder(state)) return;
        var pinned = (attributes & PlaceholderFileSystem.FileAttributePinned) != 0;
        var unpinned = (attributes & PlaceholderFileSystem.FileAttributeUnpinned) != 0;
        if (!pinned && !unpinned) return;
        var isDir = (attributes & (uint)FileAttributes.Directory) != 0;

        if (pinned)
        {
            // "Sempre manter neste dispositivo": baixa agora (pasta: tudo abaixo dela)
            var files = isDir ? Directory.EnumerateFiles(fullPath, "*", SearchOption.AllDirectories) : [fullPath];
            foreach (var f in files)
            {
                var (s, _) = PlaceholderFileSystem.GetState(f);
                if (PlaceholderFileSystem.IsPartial(s)) PlaceholderFileSystem.Hydrate(f);
            }
            return;
        }

        // "Liberar espaço": descarta a cópia local (só o que já está na nuvem)
        var targets = isDir ? Directory.EnumerateFiles(fullPath, "*", SearchOption.AllDirectories).Append(fullPath) : [fullPath];
        foreach (var t in targets)
        {
            var isFile = File.Exists(t);
            if (isFile)
            {
                var (s, _) = PlaceholderFileSystem.GetState(t);
                if (!PlaceholderFileSystem.IsPartial(s) && !PlaceholderFileSystem.Dehydrate(t))
                {
                    _log.Notify("Espaço não liberado", $"'{Path.GetFileName(t)}' tem alterações ainda não enviadas.");
                    continue;
                }
            }
            // Volta ao estado normal: abrir de novo baixa e o arquivo fica disponível
            ClearPin(t);
        }
    }

    private static unsafe void ClearPin(string fullPath)
    {
        using var handle = PlaceholderFileSystem.OpenForSync(fullPath);
        PInvoke.CfSetPinState(handle, CF_PIN_STATE.CF_PIN_STATE_UNSPECIFIED, CF_SET_PIN_FLAGS.CF_SET_PIN_FLAG_NONE, null);
    }
}
