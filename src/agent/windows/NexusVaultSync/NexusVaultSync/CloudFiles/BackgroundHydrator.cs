using static NexusVaultSync.CloudFiles.Native;

namespace NexusVaultSync.CloudFiles;

/// <summary>
/// Baixa em segundo plano o que precisa ficar disponível sem internet. Dois por
/// vez: fixar uma pasta com mil arquivos não pode tomar a rede nem as threads.
/// </summary>
internal sealed class BackgroundHydrator : IDisposable
{
    private const int Workers = 2;
    private readonly Queue<string> _queue = new();
    private readonly HashSet<string> _queued = new(StringComparer.OrdinalIgnoreCase);
    private int _running;
    private bool _stopped;

    public void Enqueue(string fullPath)
    {
        lock (_queue)
        {
            if (_stopped || !_queued.Add(fullPath)) return;
            _queue.Enqueue(fullPath);
            if (_running >= Workers) return;
            _running++;
        }
        _ = Task.Factory.StartNew(Work, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
    }

    private void Work()
    {
        while (true)
        {
            string next;
            lock (_queue)
            {
                if (_stopped || _queue.Count == 0)
                {
                    _running--;
                    return;
                }
                next = _queue.Dequeue();
                _queued.Remove(next);
            }
            try
            {
                using var handle = PlaceholderFileSystem.OpenForUpdate(next);
                CfHydratePlaceholder(handle, 0, -1, 0, IntPtr.Zero); // falhou: baixa quando for aberto
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // sumiu ou está em uso
            }
        }
    }

    public void Dispose()
    {
        lock (_queue)
        {
            _stopped = true;
            _queue.Clear();
        }
    }
}
