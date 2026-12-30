namespace NexusVaultSync.Core;

/// <summary>Envios e downloads em andamento, para mostrar progresso.</summary>
public sealed class TransferTracker
{
    public sealed record Snapshot(int Uploads, int Downloads, long BytesDone, long BytesTotal, string? CurrentFile);

    public sealed class Transfer : IProgress<long>, IDisposable
    {
        private readonly TransferTracker _owner;
        private long _done;
        internal Transfer(TransferTracker owner, string path, bool upload, long total)
        {
            _owner = owner;
            Path = path;
            IsUpload = upload;
            Total = total;
        }

        public string Path { get; }
        public bool IsUpload { get; }
        public long Total { get; }
        public long Done => Interlocked.Read(ref _done);

        public void Report(long value)
        {
            Interlocked.Exchange(ref _done, value);
            _owner.Changed?.Invoke();
        }

        public void Dispose()
        {
            lock (_owner._active) _owner._active.Remove(this);
            _owner.Changed?.Invoke();
        }
    }

    private readonly List<Transfer> _active = [];

    /// <summary>Chamado a cada avanço, de qualquer thread. Quem ouve limita a frequência.</summary>
    public event Action? Changed;

    public Transfer Start(string relativePath, bool upload, long total)
    {
        var t = new Transfer(this, relativePath, upload, total);
        lock (_active) _active.Add(t);
        Changed?.Invoke();
        return t;
    }

    public Snapshot Current()
    {
        lock (_active)
        {
            return new Snapshot(
                _active.Count(t => t.IsUpload),
                _active.Count(t => !t.IsUpload),
                _active.Sum(t => Math.Min(t.Done, t.Total)),
                _active.Sum(t => t.Total),
                _active.Count > 0 ? Path.GetFileName(_active[0].Path) : null);
        }
    }
}
