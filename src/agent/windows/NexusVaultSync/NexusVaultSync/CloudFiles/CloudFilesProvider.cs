using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using NexusVaultSync.Core;
using static NexusVaultSync.CloudFiles.Native;

namespace NexusVaultSync.CloudFiles;

/// <summary>
/// Conexão com a Cloud Files API: atende o Windows quando um arquivo sob demanda
/// é aberto (baixa, confere e entrega o conteúdo) e quando a pessoa exclui ou
/// renomeia algo no Explorer (o motor decide na hora e avisa o servidor depois).
/// </summary>
internal sealed class CloudFilesProvider : IDisposable
{
    private const int TransferChunk = 4 * 1024 * 1024;
    private const int Alignment = 4096; // exigida pelo TRANSFER_DATA, menos no fim do arquivo
    private const int MaxAttempts = 4;
    /// <summary>O servidor aceita três downloads simultâneos por pessoa.</summary>
    private const int ParallelDownloads = 3;
    /// <summary>O Windows desiste de um arquivo que fica 60 s sem receber nada.</summary>
    private static readonly TimeSpan SendPartialAfter = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan StalledAfter = TimeSpan.FromSeconds(45);

    private readonly string _root;
    private readonly VaultApiClient _api;
    private readonly SyncEngine _engine;
    private readonly ISyncLog _log;
    private readonly Action<string?> _changed;
    private readonly uint _ownProcessId;
    private readonly ConcurrentDictionary<long, CancellationTokenSource> _fetches = new();
    private readonly ConcurrentDictionary<string, (int Count, DateTime Since)> _restarts = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _slots = new(ParallelDownloads, ParallelDownloads);
    // Referências mantidas: o Windows guarda só o ponteiro, e o coletor levaria os objetos
    private readonly Callback[] _callbacks;
    private long _key;
    private bool _connected;

    /// <param name="changed">Caminho relativo que precisa de atenção; null = há novidade no servidor.</param>
    public unsafe CloudFilesProvider(string root, VaultApiClient api, SyncEngine engine, ISyncLog log, Action<string?> changed)
    {
        _root = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        _api = api;
        _engine = engine;
        _log = log;
        _changed = changed;
        using (var self = Process.GetCurrentProcess()) _ownProcessId = (uint)self.Id;
        _callbacks = [OnFetchData, OnCancelFetchData, OnNotifyDelete, OnNotifyRename];
    }

    public unsafe void Connect()
    {
        if (_connected) return;
        var table = stackalloc CallbackRegistration[5];
        table[0] = new CallbackRegistration { Type = CallbackFetchData, Callback = Marshal.GetFunctionPointerForDelegate(_callbacks[0]) };
        table[1] = new CallbackRegistration { Type = CallbackCancelFetchData, Callback = Marshal.GetFunctionPointerForDelegate(_callbacks[1]) };
        table[2] = new CallbackRegistration { Type = CallbackNotifyDelete, Callback = Marshal.GetFunctionPointerForDelegate(_callbacks[2]) };
        table[3] = new CallbackRegistration { Type = CallbackNotifyRename, Callback = Marshal.GetFunctionPointerForDelegate(_callbacks[3]) };
        table[4] = new CallbackRegistration { Type = CallbackNone };
        Check(CfConnectSyncRoot(_root, table, IntPtr.Zero, ConnectRequireProcessInfo | ConnectRequireFullFilePath, out _key), "Não foi possível conectar a pasta ao Windows");
        _connected = true;
        SetStatus(ProviderIdle);
    }

    /// <summary>O que o Explorer mostra sobre o provedor.</summary>
    public void SetStatus(uint status)
    {
        if (_connected) CfUpdateSyncProviderStatus(_key, status);
    }

    public void Dispose()
    {
        foreach (var cts in _fetches.Values) TryCancel(cts);
        if (!_connected) return;
        CfDisconnectSyncRoot(_key);
        _connected = false;
    }

    private static void TryCancel(CancellationTokenSource cts)
    {
        try { cts.Cancel(); } catch (ObjectDisposedException) { /* terminou agora */ }
    }

    // ------------------------------------------------------------------
    // Utilitários
    // ------------------------------------------------------------------
    private readonly record struct Request(long ConnectionKey, long TransferKey, long RequestKey, PlaceholderIdentity? Identity, string FullPath, long FileSize, uint ProcessId);

    private static unsafe string FullPathOf(CallbackInfo* info, char* relativeToVolume) =>
        (info->VolumeDosName is null ? "" : new string(info->VolumeDosName)) + new string(relativeToVolume);

    private static unsafe Request Capture(CallbackInfo* info) => new(
        info->ConnectionKey, info->TransferKey, info->RequestKey,
        PlaceholderIdentity.Read(info->FileIdentity, info->FileIdentityLength),
        FullPathOf(info, info->NormalizedPath),
        info->FileSize,
        info->Process is not null ? info->Process->ProcessId : 0);

    /// <summary>Null = fora da pasta de sincronização; "" = a própria pasta.</summary>
    private string? RelativeOrNull(string fullPath)
    {
        var full = fullPath.TrimEnd(Path.DirectorySeparatorChar);
        if (string.Equals(full, _root, StringComparison.OrdinalIgnoreCase)) return "";
        return full.Length > _root.Length && full[_root.Length] == Path.DirectorySeparatorChar && full.StartsWith(_root, StringComparison.OrdinalIgnoreCase)
            ? full.Substring(_root.Length + 1)
            : null;
    }

    private static unsafe int Execute(int type, in Request r, void* parameters)
    {
        var info = new OperationInfo
        {
            StructSize = (uint)sizeof(OperationInfo), Type = type,
            ConnectionKey = r.ConnectionKey, TransferKey = r.TransferKey, RequestKey = r.RequestKey,
        };
        return CfExecute(&info, parameters);
    }

    private static unsafe void SendData(in Request r, byte[] data, int start, long offset, int count)
    {
        fixed (byte* b = data)
        {
            var p = new TransferDataParameters { ParamSize = (uint)sizeof(TransferDataParameters), CompletionStatus = StatusSuccess, Buffer = b + start, Offset = offset, Length = count };
            Check(Execute(OperationTransferData, r, &p), "O Windows não aceitou o conteúdo");
        }
    }

    private static unsafe int SendFailure(in Request r, long offset, int status)
    {
        var p = new TransferDataParameters { ParamSize = (uint)sizeof(TransferDataParameters), CompletionStatus = status, Offset = offset, Length = r.FileSize - offset };
        return Execute(OperationTransferData, r, &p);
    }

    private static unsafe int Acknowledge(int operation, in Request r, bool allowed)
    {
        var p = new AckParameters { ParamSize = (uint)sizeof(AckParameters), CompletionStatus = allowed ? StatusSuccess : StatusCloudFileAccessDenied };
        return Execute(operation, r, &p);
    }

    /// <summary>O Windows descarta o que já recebeu deste arquivo e pede tudo de novo.</summary>
    private static unsafe int RestartHydration(in Request r)
    {
        var p = new RestartHydrationParameters { ParamSize = (uint)sizeof(RestartHydrationParameters), Flags = RestartHydrationMarkInSync };
        return Execute(OperationRestartHydration, r, &p);
    }

    // ------------------------------------------------------------------
    // Abrir arquivo sob demanda
    // ------------------------------------------------------------------
    private unsafe void OnFetchData(CallbackInfo* info, void* parameters)
    {
        // Nenhuma exceção pode atravessar para o código do Windows
        try
        {
            var r = Capture(info);
            _ = Task.Run(() => FetchAsync(r));
        }
        catch (Exception ex)
        {
            _log.Warn($"Pedido de conteúdo ignorado: {ex.Message}");
        }
    }

    private unsafe void OnCancelFetchData(CallbackInfo* info, void* parameters)
    {
        if (_fetches.TryGetValue(info->TransferKey, out var cts)) TryCancel(cts);
    }

    private sealed class Progress(long sent)
    {
        /// <summary>Até onde o Windows já recebeu: uma nova tentativa continua daqui.</summary>
        public long Sent = sent;
    }

    private async Task FetchAsync(Request r)
    {
        using var cts = new CancellationTokenSource();
        _fetches[r.TransferKey] = cts;
        var rel = RelativeOrNull(r.FullPath) ?? Path.GetFileName(r.FullPath);
        var progress = new Progress(0);
        try
        {
            var source = r.Identity ?? throw new InvalidOperationException("arquivo sem identificação no cofre");
            using var transfer = _engine.Transfers.Start(rel, upload: false, r.FileSize);
            await WaitAsync(r, progress, token => _slots.WaitAsync(token), cts.Token).ConfigureAwait(false);
            try
            {
                if (await DownloadAsync(r, source, progress, transfer, cts.Token).ConfigureAwait(false))
                {
                    _log.Activity(ActivityKind.Downloaded, rel);
                    return;
                }
            }
            finally
            {
                _slots.Release();
            }
            // Parte do conteúdo errado já foi entregue ao Windows: só recomeçando ela é descartada
            if (MayRestart(source.NodeId))
            {
                Check(RestartHydration(r), "O Windows não aceitou recomeçar o download");
                return;
            }
            throw new IOException("o conteúdo recebido não confere com o do cofre");
        }
        catch (Exception ex)
        {
            if (cts.IsCancellationRequested) return; // a pessoa fechou o programa ou cancelou
            _log.Warn($"Falha ao baixar '{rel}': {ex.Message}{(ex is VaultApiException { Code: var code } ? $" ({code})" : "")}");
            _changed(null); // se o arquivo mudou na nuvem, a próxima leitura atualiza e ele volta a abrir
            var status = ex switch
            {
                HttpRequestException or OperationCanceledException => StatusCloudFileNetworkUnavailable,
                VaultApiException { Status: HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized } => StatusCloudFileAccessDenied,
                _ => StatusCloudFileUnsuccessful,
            };
            SendFailure(r, progress.Sent, status); // quem abriu recebe o erro em vez de esperar
        }
        finally
        {
            _fetches.TryRemove(r.TransferKey, out _);
        }
    }

    private bool MayRestart(string nodeId)
    {
        var now = DateTime.UtcNow;
        var r = _restarts.AddOrUpdate(nodeId, _ => (1, now), (_, old) => now - old.Since > TimeSpan.FromMinutes(1) ? (1, now) : (old.Count + 1, old.Since));
        return r.Count <= 3;
    }

    /// <summary>Espera sem o Windows desistir: enquanto isso, informa que o download continua vivo.</summary>
    private static async Task WaitAsync(Request r, Progress progress, Func<CancellationToken, Task> wait, CancellationToken ct)
    {
        var waiting = wait(ct);
        while (await Task.WhenAny(waiting, Task.Delay(TimeSpan.FromSeconds(3), CancellationToken.None)).ConfigureAwait(false) != waiting)
            CfReportProviderProgress(r.ConnectionKey, r.TransferKey, r.FileSize, progress.Sent);
        await waiting.ConfigureAwait(false);
    }

    /// <summary>False: o que chegou não é o conteúdo que este arquivo deveria ter.</summary>
    private async Task<bool> DownloadAsync(Request r, PlaceholderIdentity source, Progress progress, TransferTracker.Transfer transfer, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                return await StreamAsync(r, source, progress, transfer, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (attempt < MaxAttempts && !ct.IsCancellationRequested && IsTransient(ex))
            {
                await WaitAsync(r, progress, token => Task.Delay(TimeSpan.FromSeconds(attempt * 2), token), ct).ConfigureAwait(false);
            }
        }
    }

    private static bool IsTransient(Exception ex) => ex switch
    {
        // Muitos downloads ao mesmo tempo (deste computador ou da empresa)
        VaultApiException v => v.Status is (HttpStatusCode)429 or HttpStatusCode.NoContent || (int)v.Status >= 500,
        HttpRequestException or IOException or OperationCanceledException or ObjectDisposedException => true,
        _ => false,
    };

    private async Task<bool> StreamAsync(Request r, PlaceholderIdentity source, Progress progress, TransferTracker.Transfer transfer, CancellationToken ct)
    {
        using var stalled = CancellationTokenSource.CreateLinkedTokenSource(ct);
        stalled.CancelAfter(StalledAfter);
        using var download = await _api.OpenDownloadAsync(source.NodeId, source.Version, stalled.Token).ConfigureAwait(false);
        // Outro tamanho: quem abriu leria o arquivo cortado. Melhor um erro agora.
        if (download.Length >= 0 && download.Length != r.FileSize) throw new InvalidDataException("o arquivo acabou de mudar na nuvem. Abra de novo em instantes");
        var known = _engine.State.Get(source.NodeId);
        var expected = known is not null && known.Version == source.Version ? known.Sha256 ?? download.Sha256 : download.Sha256;
        // No .NET Framework a leitura da rede ignora o cancelamento: fechar a conexão é o que a interrompe
        using var _ = stalled.Token.Register(download.Dispose);
        using var sha = Compat.NewSha256();

        var buffer = new byte[(int)Math.Min(TransferChunk, r.FileSize)];
        long start = 0;
        var filled = 0;
        var sinceSent = Stopwatch.StartNew();
        while (true)
        {
            var n = await download.Content.ReadAsync(buffer, filled, buffer.Length - filled, stalled.Token).ConfigureAwait(false);
            stalled.CancelAfter(StalledAfter);
            sha.TransformBlock(buffer, filled, n, null, 0);
            filled += n;
            transfer.Report(start + filled);
            if (start + filled == r.FileSize)
            {
                // O fim só é entregue depois de conferir o arquivo inteiro: sem ele, o Windows não libera a abertura
                sha.TransformFinalBlock(buffer, 0, 0);
                if (expected is not null && !string.Equals(Compat.Hex(sha.Hash!), expected, StringComparison.OrdinalIgnoreCase)) return false;
                Send(filled);
                return true;
            }
            if (n == 0) throw new IOException("o download terminou antes do fim do arquivo");
            if (filled < buffer.Length && (filled < Alignment || sinceSent.Elapsed < SendPartialAfter)) continue;
            var ready = filled - filled % Alignment;
            Send(ready);
            Buffer.BlockCopy(buffer, ready, buffer, 0, filled - ready);
            start += ready;
            filled -= ready;
            sinceSent.Restart();
        }

        void Send(int count)
        {
            var skip = (int)Math.Max(0, Math.Min(count, progress.Sent - start)); // já entregue numa tentativa anterior
            if (skip < count) SendData(r, buffer, skip, start + skip, count - skip);
            progress.Sent = Math.Max(progress.Sent, start + count);
            CfReportProviderProgress(r.ConnectionKey, r.TransferKey, r.FileSize, progress.Sent);
        }
    }

    // ------------------------------------------------------------------
    // Excluir, renomear e mover no Explorer
    // ------------------------------------------------------------------
    private unsafe void OnNotifyDelete(CallbackInfo* info, void* parameters)
    {
        var allowed = true;
        var r = Capture(info);
        try
        {
            var rel = RelativeOrNull(r.FullPath);
            if (r.ProcessId != _ownProcessId && !string.IsNullOrEmpty(rel))
            {
                // Exclusão desfeita antes de terminar: a passada confere e devolve o item ao lugar
                if ((((DeleteOrRenameParameters*)parameters)->Flags & DeleteFlagIsUndelete) != 0) _changed(rel);
                else allowed = _engine.OnLocalDelete(rel!);
            }
        }
        catch (Exception ex)
        {
            _log.Warn($"Exclusão de '{Path.GetFileName(r.FullPath)}' não confirmada: {ex.Message}");
            allowed = false;
        }
        Acknowledge(OperationAckDelete, r, allowed);
    }

    private unsafe void OnNotifyRename(CallbackInfo* info, void* parameters)
    {
        var allowed = true;
        var r = Capture(info);
        try
        {
            var from = RelativeOrNull(r.FullPath);
            if (r.ProcessId != _ownProcessId && !string.IsNullOrEmpty(from))
            {
                var p = (DeleteOrRenameParameters*)parameters;
                var to = (p->Flags & RenameFlagTargetInScope) != 0 ? RelativeOrNull(FullPathOf(info, p->TargetPath)) : null;
                // Para fora da pasta (Lixeira, Área de Trabalho): deixa de estar no cofre
                allowed = to is null ? _engine.OnLocalDelete(from!) : _engine.OnLocalRename(from!, to);
            }
        }
        catch (Exception ex)
        {
            _log.Warn($"Mudança de '{Path.GetFileName(r.FullPath)}' não confirmada: {ex.Message}");
            allowed = false;
        }
        Acknowledge(OperationAckRename, r, allowed);
    }
}
