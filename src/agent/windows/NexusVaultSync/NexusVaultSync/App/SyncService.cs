using System.Diagnostics;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using NexusVaultSync.CloudFiles;
using NexusVaultSync.Core;

namespace NexusVaultSync.App;

internal enum SyncPhase
{
    Starting,
    UpToDate,
    Syncing,
    Paused,
    Offline,
    /// <summary>Tudo o que podia sincronizou, mas há arquivos com problema.</summary>
    Attention,
    /// <summary>A empresa desconectou este computador.</summary>
    Revoked,
    FolderMissing,
    Stopped,
}

/// <summary>
/// Mantém a pasta sincronizada enquanto o programa roda: decide quando fazer uma
/// passada (algo mudou aqui, o servidor avisou, chegou a hora) e quando esperar
/// (pausa, sem internet, rede limitada, economia de bateria).
/// </summary>
internal sealed class SyncService
{
    public const string PausedByUser = "user";

    internal sealed record Options(string Version, TimeSpan PollInterval, bool AutoPause = true);

    /// <summary>Quanto esperar a pasta ficar quieta antes de enviar.</summary>
    private static readonly TimeSpan LocalDebounce = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan FullScanInterval = TimeSpan.FromHours(1);
    /// <summary>Com avisos em tempo real, consultar sem motivo é só uma garantia.</summary>
    private static readonly TimeSpan PollWhenRealtime = TimeSpan.FromMinutes(15);
    /// <summary>Com muitos envios seguidos, cada um gera um aviso do servidor.</summary>
    private static readonly TimeSpan NewsSpacingWhenBusy = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan LongestSleep = TimeSpan.FromSeconds(30);

    /// <summary>Retrato imutável: só o laço principal troca, qualquer thread lê inteiro.</summary>
    private sealed record Situation
    {
        public bool Started { get; init; }
        public bool Offline { get; init; }
        public bool FolderMissing { get; init; }
        public bool Revoked { get; init; }
        public bool Stopped { get; init; }
        public string? PauseReason { get; init; }
        public string? LastError { get; init; }
        public TimeSpan? PassStartedAt { get; init; }
        public DateTimeOffset? LastSyncAt { get; init; }
        public (long Used, long Total)? Quota { get; init; }
    }

    private readonly AccountStore _store;
    private readonly SyncLog _log;
    private readonly Options _options;
    private readonly StatusPublisher _status;
    private readonly SemaphoreSlim _wake = new(0, 1);
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private readonly object _configGate = new();
    private volatile AccountConfig _config;
    private volatile Situation _now = new();
    private volatile SyncEngine? _engine;
    private volatile ServerNotices? _notices;
    private volatile DeviceRevokedException? _revocation;
    /// <summary>Passadas e envios em curso. Pausar e parar cancelam; o motor guarda o que faltava.</summary>
    private CancellationTokenSource _activity = new();

    // Pedidos e agenda (em tempo de _clock), protegidos por _gate
    private readonly object _gate = new();
    private readonly HashSet<string> _dirty = new(StringComparer.OrdinalIgnoreCase);
    private bool _news;
    private bool _syncNow;
    private bool _recreateRequested;
    private bool _ignoreConditions;
    private TimeSpan _nextPoll;
    private TimeSpan _nextFullScan;
    private TimeSpan? _againAt;
    private TimeSpan _retryAt;
    private TimeSpan _backoff;
    private TimeSpan _conditionCheckedAt = TimeSpan.MinValue;

    // Só o laço principal usa
    private TimeSpan _nextQuota;
    private string? _condition;

    public SyncService(AccountStore store, AccountConfig config, SyncLog log, Action<Dictionary<string, object?>> emit, Options options)
    {
        _store = store;
        _config = config;
        _log = log;
        _options = options;
        _status = new StatusPublisher(store, emit, Describe);
    }

    public bool Revoked => _now.Revoked;
    /// <summary>O administrador pediu para apagar a cópia deste computador.</summary>
    public bool WipeRequested => _revocation is { WipeRequested: true };

    // ==================================================================
    // Comandos de fora (interface, linha de comando). Respondem na hora.
    // ==================================================================
    public void SyncNow()
    {
        lock (_gate)
        {
            _syncNow = true;
            _backoff = TimeSpan.Zero;
        }
        _engine?.RetryIssues();
        Wake();
    }

    public void Pause(TimeSpan duration)
    {
        UpdateConfig(c => c with { PausedUntil = DateTimeOffset.UtcNow + duration });
        Volatile.Read(ref _activity).Cancel();
        Wake();
    }

    /// <summary>Volta a sincronizar, mesmo em rede limitada ou economia de bateria, até isso mudar.</summary>
    public void Resume()
    {
        lock (_gate) _ignoreConditions = true;
        UpdateConfig(c => c with { PausedUntil = null });
        SyncNow();
    }

    /// <summary>A pasta foi apagada ou movida: cria outra e baixa a estrutura de novo.</summary>
    public void RecreateFolder()
    {
        lock (_gate) _recreateRequested = true;
        Wake();
    }

    public void PublishStatus() => _status.Publish(force: true);

    private void UpdateConfig(Func<AccountConfig, AccountConfig> change)
    {
        lock (_configGate)
        {
            var next = change(_config);
            if (next == _config) return;
            _config = next;
            try { _store.SaveConfig(next); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { _log.Warn($"Configuração não gravada: {ex.Message}"); }
        }
    }

    private void Wake()
    {
        try { _wake.Release(); } catch (SemaphoreFullException) { /* já vai acordar */ }
        _status.Touch();
    }

    private void OnServerNews()
    {
        lock (_gate) _news = true;
        Wake();
    }

    /// <param name="relativePath">Null: algo falhou por causa do servidor, vale consultar.</param>
    private void OnWork(string? relativePath)
    {
        lock (_gate)
        {
            if (relativePath is null) _news = true;
            else _dirty.Add(relativePath);
        }
        Wake();
    }

    /// <summary>Qualquer conversa com o servidor pode trazer a notícia, mesmo com a sincronização pausada.</summary>
    private void OnRevoked(DeviceRevokedException ex)
    {
        _revocation = ex;
        Volatile.Read(ref _activity).Cancel();
        Wake();
    }

    private void OnNetworkChanged()
    {
        lock (_gate)
        {
            if (_now.Offline) _retryAt = _nextPoll = TimeSpan.Zero;
            _backoff = TimeSpan.Zero;
            _conditionCheckedAt = TimeSpan.MinValue;
        }
        _notices?.Reconnect();
        Wake();
    }

    // ==================================================================
    // Ciclo de vida
    // ==================================================================
    public async Task RunAsync(CancellationToken stop)
    {
        NetworkAddressChangedEventHandler onNetwork = (_, _) => OnNetworkChanged();
        NetworkChange.NetworkAddressChanged += onNetwork;
        using var cancelOnStop = stop.Register(() => Volatile.Read(ref _activity).Cancel());
        try
        {
            _status.Touch();
            while (!stop.IsCancellationRequested && !_now.Revoked)
            {
                try
                {
                    if (await PrepareFolderAsync().ConfigureAwait(false)) await RunSessionAsync(stop).ConfigureAwait(false);
                    else await _wake.WaitAsync(LongestSleep, stop).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or COMException)
                {
                    // Disco ocupado, Explorer reiniciando: encerrar deixaria a pessoa sem sincronização
                    Failed(ex);
                    _now = _now with { Started = true };
                    _status.Touch();
                    await Task.Delay(_backoff, stop).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            // fim normal
        }
        finally
        {
            NetworkChange.NetworkAddressChanged -= onNetwork;
            _now = _now with { Stopped = true };
            _status.Publish(force: true);
            _status.Dispose();
        }
    }

    /// <summary>Deixa a pasta pronta. False: ela não existe, e recriar é decisão da pessoa.</summary>
    private async Task<bool> PrepareFolderAsync()
    {
        bool recreate;
        lock (_gate)
        {
            recreate = _recreateRequested;
            _recreateRequested = false;
        }
        var root = _config.Root;
        if (!Directory.Exists(root))
        {
            if (!recreate)
            {
                if (!_now.FolderMissing)
                    _log.Notify("Pasta do cofre não encontrada", $"'{root}' foi apagada, movida ou está num disco desconectado. Nada foi excluído da nuvem.");
                _now = _now with { FolderMissing = true };
                _status.Touch();
                return false;
            }
            Directory.CreateDirectory(root);
        }
        _now = _now with { FolderMissing = false };

        // Outra pasta no mesmo lugar (recriada, restaurada de um backup): o estado guardado
        // fala da antiga, e o que falta nesta não foi excluído pela pessoa
        var folderId = PlaceholderFileSystem.FolderId(root);
        if (_config.FolderId is { } before && before != folderId)
        {
            _log.Info("A pasta não é a mesma de antes: conferindo tudo com a nuvem, sem excluir nada.");
            _store.ResetState();
        }
        // O registro do Windows vale para a pasta que existia, não para o caminho
        if (_config.FolderId != folderId || !SyncRootRegistrar.IsRegistered(_config.SyncRootId))
            await SyncRootRegistrar.RegisterAsync(root, _config.SyncRootId, _config.DisplayName).ConfigureAwait(false);
        UpdateConfig(c => c with { FolderId = folderId });
        return true;
    }

    /// <summary>Uma pasta, do conectar ao desconectar. Termina ao parar, na revogação ou se a pasta sumir.</summary>
    private async Task RunSessionAsync(CancellationToken stop)
    {
        var root = _config.Root;
        var state = SyncStateStore.Load(_store.StatePath);
        using var api = new VaultApiClient(new Uri(_config.Server), _store.LoadRefreshToken(), _options.Version, state);
        var fs = new PlaceholderFileSystem(root);
        using var engine = new SyncEngine(api, fs, state, _log, _config.MachineName);
        using var provider = new CloudFilesProvider(root, api, engine, _log, OnWork);
        using var session = CancellationTokenSource.CreateLinkedTokenSource(stop);
        engine.WorkAvailable += OnWork;
        engine.Transfers.Changed += _status.Touch;
        provider.Connect();
        using var watcher = new LocalWatcher(fs, _log, Wake);
        var notices = new ServerNotices(_config.Server, api, _log, OnServerNews, OnRevoked);
        lock (_gate)
        {
            _nextPoll = _nextFullScan = _retryAt = TimeSpan.Zero;
            _againAt = null;
        }
        _notices = notices;
        _engine = engine;
        _log.Info($"Pasta '{root}' conectada.");

        var listening = Task.Run(() => notices.RunAsync(session.Token), CancellationToken.None);
        var reporting = Task.Run(() => ReportLoopAsync(api, session.Token), CancellationToken.None);
        try
        {
            await LoopAsync(engine, api, watcher, provider, stop).ConfigureAwait(false);
        }
        finally
        {
            session.Cancel();
            Volatile.Read(ref _activity).Cancel();
            fs.StopBackgroundDownloads();
            await engine.WaitForUploadsAsync().ConfigureAwait(false);
            await Task.WhenAll(listening, reporting).ConfigureAwait(false);
            state.Save();
            _engine = null;
            _notices = null;
        }
    }

    private async Task LoopAsync(SyncEngine engine, VaultApiClient api, LocalWatcher watcher, CloudFilesProvider provider, CancellationToken stop)
    {
        while (true)
        {
            await _wake.WaitAsync(UntilNext(), stop).ConfigureAwait(false);
            if (_revocation is { } revoked)
            {
                // Quem avisa a pessoa é o agente: ele liga este programa de novo de tempos em tempos
                _log.Warn("O acesso deste computador ao cofre foi encerrado. Os arquivos que já estavam aqui continuam na pasta.");
                _now = _now with { Revoked = true, LastError = revoked.Message };
                return;
            }
            var urgent = UpdatePause(provider) is null && TakeSyncNow();
            if (_now.PauseReason is not null) continue;
            if (!urgent && (_clock.Elapsed < RetryAt() || !await SettleAsync(watcher, engine, stop).ConfigureAwait(false))) continue;
            if (TakeWork(engine, watcher, urgent) is not { } work) continue;

            if (_activity.IsCancellationRequested) Volatile.Write(ref _activity, new CancellationTokenSource());
            stop.ThrowIfCancellationRequested();
            var activity = _activity.Token;
            _now = _now with { PassStartedAt = _clock.Elapsed };
            _status.Touch();
            try
            {
                var result = await engine.PassAsync(work.Paths, activity).ConfigureAwait(false);
                Succeeded(result, full: work.Paths is null);
                if (_clock.Elapsed >= _nextQuota) await RefreshQuotaAsync(api, activity).ConfigureAwait(false);
                provider.SetStatus(Native.ProviderIdle);
            }
            catch (OperationCanceledException) when (activity.IsCancellationRequested)
            {
                // pausado ou encerrando
            }
            catch (DeviceRevokedException ex)
            {
                OnRevoked(ex);
            }
            catch (SyncRootMissingException)
            {
                return;
            }
            catch (Exception ex)
            {
                Failed(ex);
                provider.SetStatus(Native.ProviderConnectivityLost);
            }
            finally
            {
                _now = _now with { PassStartedAt = null };
                _status.Touch();
            }
        }
    }

    /// <param name="Paths">Null: conferir a pasta inteira. Vazio: só trocar novidades com o servidor.</param>
    private sealed record Work(IReadOnlyCollection<string>? Paths);

    private Work? TakeWork(SyncEngine engine, LocalWatcher watcher, bool urgent)
    {
        var touched = watcher.Take();
        // A maioria dos avisos vem do próprio sincronizador: esses não pedem nada
        var changed = touched?.Where(engine.NeedsAttention).ToList();
        lock (_gate)
        {
            var now = _clock.Elapsed;
            var full = changed is null || urgent || now >= _nextFullScan;
            if (!full && changed!.Count == 0 && _dirty.Count == 0 && !_news && now < _nextPoll && !(_againAt <= now)) return null;
            var work = new Work(full ? null : changed!.Concat(_dirty).ToList());
            _dirty.Clear();
            _news = false;
            _againAt = null;
            return work;
        }
    }

    private void Succeeded(PassResult result, bool full)
    {
        lock (_gate)
        {
            var now = _clock.Elapsed;
            var poll = _notices is { Connected: true } && _options.PollInterval < PollWhenRealtime ? PollWhenRealtime : _options.PollInterval;
            _nextPoll = now + poll;
            if (full) _nextFullScan = now + FullScanInterval;
            if (result.RunAgainIn is { } wait) _againAt = now + wait;
            _backoff = _retryAt = TimeSpan.Zero;
        }
        if (_now.LastError is not null) _log.Info("Sincronização normalizada.");
        _now = _now with { Started = true, Offline = false, LastError = null, LastSyncAt = DateTimeOffset.Now };
    }

    private void Failed(Exception ex)
    {
        TimeSpan wait;
        lock (_gate)
        {
            wait = _backoff = _backoff == TimeSpan.Zero ? TimeSpan.FromSeconds(5) : TimeSpan.FromSeconds(Math.Min(300, _backoff.TotalSeconds * 2));
            _retryAt = _nextPoll = _clock.Elapsed + wait; // na hora marcada tenta mesmo sem novidade
        }
        var first = _now.LastError is null;
        _now = _now with { Offline = IsNetwork(ex), LastError = ex.Message };
        var text = $"{(_now.Offline ? "Sem conexão com o servidor" : "A sincronização falhou")} ({ex.GetType().Name}: {ex.GetBaseException().Message}). Nova tentativa em {wait.TotalSeconds:0} s.";
        if (first) _log.Warn(text);
        else _log.Info(text);
    }

    private static bool IsNetwork(Exception ex) => ex switch
    {
        HttpRequestException or OperationCanceledException => true,
        VaultApiException v => (int)v.Status is >= 500 or 429,
        _ => false,
    };

    // ==================================================================
    // Quando rodar
    // ==================================================================
    private TimeSpan UntilNext()
    {
        lock (_gate)
        {
            if (_now.PauseReason is not null && !_syncNow) return LongestSleep;
            var next = _nextPoll < _nextFullScan ? _nextPoll : _nextFullScan;
            if (_againAt < next) next = _againAt.Value;
            if (next < _retryAt) next = _retryAt;
            var wait = next - _clock.Elapsed;
            return _syncNow || wait < TimeSpan.Zero ? TimeSpan.Zero : wait < LongestSleep ? wait : LongestSleep;
        }
    }

    private TimeSpan RetryAt()
    {
        lock (_gate) return _retryAt;
    }

    private bool TakeSyncNow()
    {
        lock (_gate)
        {
            var asked = _syncNow;
            _syncNow = false;
            return asked;
        }
    }

    /// <summary>
    /// Junta rajadas: espera a pasta ficar quieta (no máximo 5 s) e, com envios em
    /// curso, não vai ao servidor a cada aviso. False: nada a fazer agora.
    /// </summary>
    private async Task<bool> SettleAsync(LocalWatcher watcher, SyncEngine engine, CancellationToken stop)
    {
        for (var i = 0; i < 5; i++)
        {
            var before = watcher.Events;
            await Task.Delay(i == 0 ? TimeSpan.FromMilliseconds(400) : LocalDebounce, stop).ConfigureAwait(false);
            if (watcher.Events == before) break;
        }
        if (engine.UploadsQueued == 0 || _now.LastSyncAt is not { } last) return true;
        var since = DateTimeOffset.Now - last;
        if (since < TimeSpan.Zero || since >= NewsSpacingWhenBusy) return true;
        lock (_gate)
        {
            var at = _clock.Elapsed + (NewsSpacingWhenBusy - since);
            if (_againAt is null || at < _againAt) _againAt = at;
        }
        return false;
    }

    /// <summary>Confere se deve estar parado agora, aplica a mudança e devolve o motivo.</summary>
    private string? UpdatePause(CloudFilesProvider provider)
    {
        if (_config.PausedUntil is { } ended && ended <= DateTimeOffset.UtcNow) UpdateConfig(c => c.PausedUntil == ended ? c with { PausedUntil = null } : c);
        var until = _config.PausedUntil;
        bool check;
        lock (_gate)
        {
            check = _conditionCheckedAt == TimeSpan.MinValue || _clock.Elapsed - _conditionCheckedAt > TimeSpan.FromSeconds(10);
            if (check) _conditionCheckedAt = _clock.Elapsed;
        }
        if (check) _condition = _options.AutoPause ? DeviceConditions.ReasonToPause() : null;

        string? reason;
        lock (_gate)
        {
            if (_condition is null) _ignoreConditions = false; // a exceção vale até a situação passar
            reason = until is not null ? PausedByUser : _ignoreConditions ? null : _condition;
            if (reason == _now.PauseReason) return reason;
            _syncNow = reason is null; // voltou: confere tudo
        }
        _now = _now with { PauseReason = reason };
        _log.Info(reason switch
        {
            PausedByUser => $"Sincronização pausada até {until!.Value.ToLocalTime():dd/MM HH:mm}.",
            DeviceConditions.Metered => "Sincronização pausada: rede limitada.",
            DeviceConditions.BatterySaver => "Sincronização pausada: economia de bateria.",
            _ => "Sincronização retomada.",
        });
        if (reason is not null)
        {
            _activity.Cancel();
            provider.SetStatus(Native.ProviderIdle);
        }
        _status.Touch();
        return reason;
    }

    // ==================================================================
    // Situação para a pessoa e para o painel
    // ==================================================================
    private SyncPhase Phase()
    {
        var s = _now;
        if (s.Revoked) return SyncPhase.Revoked;
        if (s.Stopped) return SyncPhase.Stopped;
        if (s.FolderMissing) return SyncPhase.FolderMissing;
        if (s.PauseReason is not null) return SyncPhase.Paused;
        if (s.Offline) return SyncPhase.Offline;
        if (!s.Started) return SyncPhase.Starting;
        var engine = _engine;
        if (engine is not null && (engine.UploadsQueued > 0 || engine.Transfers.Current() is { Uploads: > 0 } or { Downloads: > 0 })) return SyncPhase.Syncing;
        // Uma conferência rápida não merece o ícone girando
        if (_clock.Elapsed - s.PassStartedAt > TimeSpan.FromMilliseconds(700)) return SyncPhase.Syncing;
        return s.LastError is not null || engine is { Issues.Count: > 0 } ? SyncPhase.Attention : SyncPhase.UpToDate;
    }

    private Dictionary<string, object?> Describe()
    {
        var s = _now;
        var config = _config;
        var engine = _engine;
        var transfers = engine?.Transfers.Current();
        var issues = engine?.Issues ?? [];
        return new()
        {
            ["state"] = SyncLog.JsonName(Phase().ToString()),
            ["pauseReason"] = s.PauseReason,
            ["pausedUntil"] = config.PausedUntil,
            ["error"] = s.LastError,
            ["queued"] = engine?.UploadsQueued ?? 0,
            ["uploads"] = transfers?.Uploads ?? 0,
            ["downloads"] = transfers?.Downloads ?? 0,
            ["bytesDone"] = transfers?.BytesDone ?? 0,
            ["bytesTotal"] = transfers?.BytesTotal ?? 0,
            ["currentFile"] = transfers?.CurrentFile,
            ["items"] = engine?.State.Count ?? 0,
            ["pending"] = (engine?.State.PendingCount ?? 0) + (engine?.State.PendingRemoteCount ?? 0),
            ["issueCount"] = issues.Count,
            ["issues"] = issues.Take(50).Select(i => new Dictionary<string, object?>
            {
                ["path"] = i.RelativePath, ["kind"] = i.Kind, ["message"] = i.Message, ["since"] = i.Since,
            }).ToList(),
            ["lastSyncAt"] = s.LastSyncAt,
            ["realtime"] = _notices is { Connected: true },
            ["usedBytes"] = s.Quota?.Used,
            ["quotaBytes"] = s.Quota?.Total,
            ["account"] = config.Account,
            ["owner"] = config.Owner,
            ["displayName"] = config.DisplayName,
            ["root"] = config.Root,
            ["server"] = config.Server,
            ["version"] = _options.Version,
        };
    }

    private async Task RefreshQuotaAsync(VaultApiClient api, CancellationToken ct)
    {
        _nextQuota = _clock.Elapsed + TimeSpan.FromHours(1);
        try
        {
            _now = _now with { Quota = await api.GetQuotaAsync(ct).ConfigureAwait(false) };
        }
        catch (Exception ex) when (ex is not DeviceRevokedException && !ct.IsCancellationRequested && ex is HttpRequestException or VaultApiException or OperationCanceledException)
        {
            // só informativo
        }
    }

    /// <summary>
    /// Conta ao painel da empresa como está este computador: situação e
    /// quantidades, nunca nomes de arquivos. Continua com a sincronização pausada.
    /// </summary>
    private async Task ReportLoopAsync(VaultApiClient api, CancellationToken stop)
    {
        var last = "";
        TimeSpan? lastAt = null;
        while (!stop.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(15), stop).ConfigureAwait(false);
                var phase = Phase();
                var engine = _engine;
                if (phase is SyncPhase.Starting or SyncPhase.Offline || engine is null) continue;
                var report = new Dictionary<string, object?>
                {
                    ["state"] = SyncLog.JsonName(phase.ToString()),
                    ["version"] = _options.Version,
                    ["items"] = engine.State.Count,
                    ["issues"] = engine.Issues.GroupBy(i => i.Kind).ToDictionary(g => g.Key, g => (object?)g.Count()),
                };
                var text = Json.Write(report);
                var since = _clock.Elapsed - lastAt;
                var every = text == last ? TimeSpan.FromMinutes(15)
                    : phase == SyncPhase.Syncing ? TimeSpan.FromMinutes(5) // estado de passagem
                    : TimeSpan.FromMinutes(1);
                if (since < every) continue;
                report["lastSyncAt"] = _now.LastSyncAt;
                report["pending"] = engine.State.PendingCount + engine.UploadsQueued;
                lastAt = _clock.Elapsed;
                await api.ReportStatusAsync(report, stop).ConfigureAwait(false);
                last = text;
            }
            catch (DeviceRevokedException ex)
            {
                OnRevoked(ex);
                return;
            }
            catch (Exception ex) when (ex is HttpRequestException or VaultApiException or OperationCanceledException)
            {
                // sem rede, servidor antigo ou fim da sessão
            }
        }
    }
}
