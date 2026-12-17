using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using NexusVaultSync.Core;
using Windows.Win32;
using Windows.Win32.Foundation;
using Windows.Win32.Storage.CloudFilters;

namespace NexusVaultSync.CloudFiles;

/// <summary>
/// Conexão com a Cloud Files API: atende o Windows quando um arquivo sob demanda
/// é aberto (baixa e entrega o conteúdo) e quando o usuário exclui ou renomeia
/// algo no Explorer (repassa ao servidor antes de concluir).
/// </summary>
internal sealed class CloudFilesProvider : IDisposable
{
    private const int TransferChunk = 4 * 1024 * 1024; // múltiplo de 4 KB, exigido pelo TRANSFER_DATA

    private static CloudFilesProvider? _current;

    private readonly string _root;
    private readonly VaultApiClient _api;
    private readonly SyncEngine _engine;
    private readonly ISyncLog _log;
    private readonly Action _requestSync;
    private readonly uint _ownProcessId = (uint)Environment.ProcessId;
    private readonly ConcurrentDictionary<long, CancellationTokenSource> _fetches = new();
    private unsafe CF_CALLBACK_REGISTRATION* _table;
    private CF_CONNECTION_KEY _key;
    private bool _connected;

    public CloudFilesProvider(string root, VaultApiClient api, SyncEngine engine, ISyncLog log, Action requestSync)
    {
        _root = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        _api = api;
        _engine = engine;
        _log = log;
        _requestSync = requestSync;
    }

    public unsafe void Connect()
    {
        if (_connected) return;
        _current = this;
        // A tabela fica viva enquanto a conexão existir
        _table = (CF_CALLBACK_REGISTRATION*)NativeMemory.AllocZeroed((nuint)(sizeof(CF_CALLBACK_REGISTRATION) * 5));
        _table[0] = new CF_CALLBACK_REGISTRATION { Type = CF_CALLBACK_TYPE.CF_CALLBACK_TYPE_FETCH_DATA, Callback = &OnFetchData };
        _table[1] = new CF_CALLBACK_REGISTRATION { Type = CF_CALLBACK_TYPE.CF_CALLBACK_TYPE_CANCEL_FETCH_DATA, Callback = &OnCancelFetchData };
        _table[2] = new CF_CALLBACK_REGISTRATION { Type = CF_CALLBACK_TYPE.CF_CALLBACK_TYPE_NOTIFY_DELETE, Callback = &OnNotifyDelete };
        _table[3] = new CF_CALLBACK_REGISTRATION { Type = CF_CALLBACK_TYPE.CF_CALLBACK_TYPE_NOTIFY_RENAME, Callback = &OnNotifyRename };
        _table[4] = new CF_CALLBACK_REGISTRATION { Type = CF_CALLBACK_TYPE.CF_CALLBACK_TYPE_NONE, Callback = null };

        CF_CONNECTION_KEY key;
        var hr = PInvoke.CfConnectSyncRoot(
            _root,
            _table,
            null,
            CF_CONNECT_FLAGS.CF_CONNECT_FLAG_REQUIRE_PROCESS_INFO | CF_CONNECT_FLAGS.CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH,
            &key);
        if (hr.Failed)
        {
            NativeMemory.Free(_table);
            _table = null;
            Marshal.ThrowExceptionForHR(hr);
        }
        _key = key;
        _connected = true;
    }

    public unsafe void Dispose()
    {
        foreach (var cts in _fetches.Values) cts.Cancel();
        if (_connected)
        {
            PInvoke.CfDisconnectSyncRoot(_key);
            _connected = false;
        }
        if (_table is not null)
        {
            NativeMemory.Free(_table);
            _table = null;
        }
        if (ReferenceEquals(_current, this)) _current = null;
    }

    // ------------------------------------------------------------------
    // Utilitários de callback
    // ------------------------------------------------------------------
    private readonly record struct Request(
        CF_CONNECTION_KEY Key,
        long TransferKey,
        long RequestKey,
        string? NodeId,
        string FullPath,
        long FileSize,
        uint ProcessId);

    private static unsafe string FullPathOf(CF_CALLBACK_INFO* info, PCWSTR relativeToVolume)
    {
        var volume = info->VolumeDosName.Value is null ? "" : new string(info->VolumeDosName.Value);
        return volume + new string(relativeToVolume.Value);
    }

    private static unsafe Request Capture(CF_CALLBACK_INFO* info)
    {
        string? nodeId = null;
        if (info->FileIdentity is not null && info->FileIdentityLength > 0)
            nodeId = Encoding.UTF8.GetString((byte*)info->FileIdentity, (int)info->FileIdentityLength);
        return new Request(
            info->ConnectionKey,
            info->TransferKey,
            info->RequestKey,
            nodeId,
            FullPathOf(info, info->NormalizedPath),
            info->FileSize,
            info->ProcessInfo is not null ? info->ProcessInfo->ProcessId : 0);
    }

    private string? RelativeOrNull(string fullPath)
    {
        var full = Path.GetFullPath(fullPath).TrimEnd(Path.DirectorySeparatorChar);
        if (string.Equals(full, _root, StringComparison.OrdinalIgnoreCase)) return "";
        var prefix = _root + Path.DirectorySeparatorChar;
        return full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? full[prefix.Length..] : null;
    }

    private static unsafe uint ParamSize<T>(CF_OPERATION_PARAMETERS* p, T* member) where T : unmanaged =>
        (uint)((byte*)member - (byte*)p) + (uint)sizeof(T);

    private static unsafe void Execute(CF_OPERATION_TYPE type, in Request r, CF_OPERATION_PARAMETERS* p)
    {
        var info = new CF_OPERATION_INFO
        {
            StructSize = (uint)sizeof(CF_OPERATION_INFO),
            Type = type,
            ConnectionKey = r.Key,
            TransferKey = r.TransferKey,
            RequestKey = r.RequestKey,
        };
        var hr = PInvoke.CfExecute(&info, p);
        if (hr.Failed) Marshal.ThrowExceptionForHR(hr);
    }

    private static unsafe void TransferData(in Request r, byte* buffer, long offset, long length, NTSTATUS status)
    {
        var p = new CF_OPERATION_PARAMETERS();
        p.ParamSize = ParamSize(&p, &p.Anonymous.TransferData);
        p.Anonymous.TransferData.CompletionStatus = status;
        p.Anonymous.TransferData.Buffer = buffer;
        p.Anonymous.TransferData.Offset = offset;
        p.Anonymous.TransferData.Length = length;
        Execute(CF_OPERATION_TYPE.CF_OPERATION_TYPE_TRANSFER_DATA, r, &p);
    }

    private static unsafe void SendChunk(in Request r, byte[] buffer, long offset, int count)
    {
        fixed (byte* b = buffer) TransferData(r, b, offset, count, NTSTATUS.STATUS_SUCCESS);
    }

    private static unsafe void SendFailure(in Request r, long offset, long length, NTSTATUS status) =>
        TransferData(r, null, offset, length, status);

    private static unsafe void AckDelete(in Request r, NTSTATUS status)
    {
        var p = new CF_OPERATION_PARAMETERS();
        p.ParamSize = ParamSize(&p, &p.Anonymous.AckDelete);
        p.Anonymous.AckDelete.CompletionStatus = status;
        Execute(CF_OPERATION_TYPE.CF_OPERATION_TYPE_ACK_DELETE, r, &p);
    }

    private static unsafe void AckRename(in Request r, NTSTATUS status)
    {
        var p = new CF_OPERATION_PARAMETERS();
        p.ParamSize = ParamSize(&p, &p.Anonymous.AckRename);
        p.Anonymous.AckRename.CompletionStatus = status;
        Execute(CF_OPERATION_TYPE.CF_OPERATION_TYPE_ACK_RENAME, r, &p);
    }

    // ------------------------------------------------------------------
    // Abrir arquivo sob demanda: baixa do cofre e entrega em blocos
    // ------------------------------------------------------------------
    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    private static unsafe void OnFetchData(CF_CALLBACK_INFO* info, CF_CALLBACK_PARAMETERS* p)
    {
        try
        {
            var provider = _current;
            if (provider is null) return;
            var r = Capture(info);
            _ = Task.Run(() => provider.HandleFetchAsync(r));
        }
        catch
        {
            // nunca deixar exceção atravessar para o código nativo
        }
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    private static unsafe void OnCancelFetchData(CF_CALLBACK_INFO* info, CF_CALLBACK_PARAMETERS* p)
    {
        try
        {
            if (_current?._fetches.TryGetValue(info->TransferKey, out var cts) == true) cts.Cancel();
        }
        catch
        {
            // ignore
        }
    }

    private async Task HandleFetchAsync(Request r)
    {
        using var cts = new CancellationTokenSource();
        _fetches[r.TransferKey] = cts;
        long offset = 0;
        try
        {
            var nodeId = r.NodeId ?? _engine.State.FindByRelativePath(RelativeOrNull(r.FullPath) ?? "")?.NodeId
                ?? throw new InvalidOperationException("Arquivo sem identificação no cofre.");
            var (stream, length, response) = await _api.OpenDownloadAsync(nodeId, cts.Token).ConfigureAwait(false);
            using (response)
            await using (stream.ConfigureAwait(false))
            {
                if (length >= 0 && length != r.FileSize)
                {
                    // O arquivo mudou na nuvem e o placeholder ainda tem o tamanho antigo
                    _requestSync();
                    throw new InvalidOperationException($"Tamanho na nuvem ({length}) difere do local ({r.FileSize}); sincronizando.");
                }
                var buffer = new byte[TransferChunk];
                while (offset < r.FileSize)
                {
                    var want = (int)Math.Min(TransferChunk, r.FileSize - offset);
                    var got = 0;
                    while (got < want)
                    {
                        var n = await stream.ReadAsync(buffer.AsMemory(got, want - got), cts.Token).ConfigureAwait(false);
                        if (n == 0) break;
                        got += n;
                    }
                    if (got == 0) throw new IOException("O download terminou antes do fim do arquivo.");
                    SendChunk(r, buffer, offset, got);
                    offset += got;
                }
            }
        }
        catch (Exception ex)
        {
            if (!cts.IsCancellationRequested && offset < r.FileSize)
            {
                _log.Warn($"Falha ao baixar '{Path.GetFileName(r.FullPath)}': {ex.Message}");
                var status = ex is HttpRequestException ? NTSTATUS.STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE : NTSTATUS.STATUS_CLOUD_FILE_UNSUCCESSFUL;
                try
                {
                    // Falha para o restante do arquivo: o programa que abriu recebe o erro
                    SendFailure(r, offset, r.FileSize - offset, status);
                }
                catch (Exception reportEx)
                {
                    _log.Warn($"Não foi possível informar a falha ao Windows: {reportEx.Message}");
                }
            }
        }
        finally
        {
            _fetches.TryRemove(r.TransferKey, out _);
        }
    }

    // ------------------------------------------------------------------
    // Excluir no Explorer
    // ------------------------------------------------------------------
    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    private static unsafe void OnNotifyDelete(CF_CALLBACK_INFO* info, CF_CALLBACK_PARAMETERS* p)
    {
        try
        {
            var provider = _current;
            if (provider is null) return;
            var r = Capture(info);
            if (r.ProcessId == provider._ownProcessId)
            {
                AckDelete(r, NTSTATUS.STATUS_SUCCESS); // a própria sincronização apagando
                return;
            }
            _ = Task.Run(() => provider.HandleDeleteAsync(r));
        }
        catch
        {
            // ignore
        }
    }

    private async Task HandleDeleteAsync(Request r)
    {
        var allowed = true;
        try
        {
            var rel = RelativeOrNull(r.FullPath);
            if (rel is not null && rel.Length > 0)
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(45));
                allowed = await _engine.OnLocalDeleteAsync(rel, cts.Token).ConfigureAwait(false);
            }
        }
        catch (Exception ex)
        {
            _log.Warn($"Exclusão de '{Path.GetFileName(r.FullPath)}' não confirmada: {ex.Message}");
            allowed = false;
        }
        try
        {
            AckDelete(r, allowed ? NTSTATUS.STATUS_SUCCESS : NTSTATUS.STATUS_CLOUD_FILE_ACCESS_DENIED);
        }
        catch (Exception ex)
        {
            _log.Warn($"ACK de exclusão falhou: {ex.Message}");
        }
    }

    // ------------------------------------------------------------------
    // Renomear / mover no Explorer (mover para fora = Lixeira = excluir)
    // ------------------------------------------------------------------
    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    private static unsafe void OnNotifyRename(CF_CALLBACK_INFO* info, CF_CALLBACK_PARAMETERS* p)
    {
        try
        {
            var provider = _current;
            if (provider is null) return;
            var r = Capture(info);
            var flags = p->Anonymous.Rename.Flags;
            var target = FullPathOf(info, p->Anonymous.Rename.TargetPath);
            if (r.ProcessId == provider._ownProcessId)
            {
                AckRename(r, NTSTATUS.STATUS_SUCCESS);
                return;
            }
            var targetInScope = (flags & CF_CALLBACK_RENAME_FLAGS.CF_CALLBACK_RENAME_FLAG_TARGET_IN_SCOPE) != 0;
            _ = Task.Run(() => provider.HandleRenameAsync(r, target, targetInScope));
        }
        catch
        {
            // ignore
        }
    }

    private async Task HandleRenameAsync(Request r, string targetFullPath, bool targetInScope)
    {
        var allowed = true;
        try
        {
            var fromRel = RelativeOrNull(r.FullPath);
            var toRel = targetInScope ? RelativeOrNull(targetFullPath) : null;
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(45));
            if (fromRel is not null && fromRel.Length > 0)
            {
                allowed = toRel is null
                    ? await _engine.OnLocalDeleteAsync(fromRel, cts.Token).ConfigureAwait(false)
                    : await _engine.OnLocalRenameAsync(fromRel, toRel, cts.Token).ConfigureAwait(false);
            }
        }
        catch (Exception ex)
        {
            _log.Warn($"Renomeação de '{Path.GetFileName(r.FullPath)}' não confirmada: {ex.Message}");
            allowed = false;
        }
        try
        {
            AckRename(r, allowed ? NTSTATUS.STATUS_SUCCESS : NTSTATUS.STATUS_CLOUD_FILE_ACCESS_DENIED);
        }
        catch (Exception ex)
        {
            _log.Warn($"ACK de renomeação falhou: {ex.Message}");
        }
    }
}
