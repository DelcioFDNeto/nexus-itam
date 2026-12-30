using NexusVaultSync.Core;

namespace NexusVaultSync.App;

/// <summary>
/// Publica a situação quando ela muda: um evento para a interface e o
/// status.json. No máximo duas vezes por segundo, e nada quando está parado.
/// </summary>
internal sealed class StatusPublisher : IDisposable
{
    private static readonly TimeSpan Period = TimeSpan.FromMilliseconds(500);
    private const int QuietTicksToStop = 3;

    private readonly AccountStore _store;
    private readonly Action<Dictionary<string, object?>> _emit;
    private readonly Func<Dictionary<string, object?>> _describe;
    private readonly Timer _timer;
    private readonly object _publishing = new();
    private string _last = "";
    private int _quietTicks;
    private int _ticking;
    private volatile bool _disposed;

    public StatusPublisher(AccountStore store, Action<Dictionary<string, object?>> emit, Func<Dictionary<string, object?>> describe)
    {
        _store = store;
        _emit = emit;
        _describe = describe;
        _timer = new Timer(_ => Tick(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    }

    /// <summary>
    /// Algo pode ter mudado. Nunca espera nada: é chamado a cada bloco enviado e de
    /// dentro dos avisos do Explorer.
    /// </summary>
    public void Touch()
    {
        Volatile.Write(ref _quietTicks, 0);
        if (_disposed || Interlocked.Exchange(ref _ticking, 1) == 1) return;
        try { _timer.Change(TimeSpan.Zero, Period); } catch (ObjectDisposedException) { /* encerrando */ }
    }

    private void Tick()
    {
        if (!Monitor.TryEnter(_publishing)) return; // a volta anterior ainda não terminou
        try
        {
            if (Publish()) return;
            if (Interlocked.Increment(ref _quietTicks) < QuietTicksToStop) return;
            _timer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            Volatile.Write(ref _ticking, 0);
            // Um Touch entre o contador e a parada do relógio não pode se perder
            if (Volatile.Read(ref _quietTicks) == 0) Touch();
        }
        catch (ObjectDisposedException)
        {
            // encerrando
        }
        finally
        {
            Monitor.Exit(_publishing);
        }
    }

    /// <summary>Devolve true se havia novidade.</summary>
    public bool Publish(bool force = false)
    {
        lock (_publishing)
        {
            var status = _describe();
            var text = Json.Write(status);
            if (text == _last && !force) return false;
            _last = text;
            _emit(new Dictionary<string, object?>(status) { ["event"] = "state" });
            try
            {
                _store.WriteAtomic(_store.StatusPath, Json.Write(new Dictionary<string, object?>(status) { ["updatedAt"] = DateTimeOffset.Now }, indented: true));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // só informativo
            }
            return true;
        }
    }

    public void Dispose()
    {
        _disposed = true;
        _timer.Dispose();
    }
}
