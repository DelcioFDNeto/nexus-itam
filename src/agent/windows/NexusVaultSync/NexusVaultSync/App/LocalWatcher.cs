using NexusVaultSync.CloudFiles;
using NexusVaultSync.Core;

namespace NexusVaultSync.App;

/// <summary>
/// Junta os avisos do Windows sobre a pasta. Também cumpre "Sempre manter neste
/// dispositivo" e "Liberar espaço", que chegam como mudança de atributo.
/// </summary>
internal sealed class LocalWatcher : IDisposable
{
    /// <summary>Acima disso compensa conferir a pasta inteira.</summary>
    private const int TooMany = 20_000;

    private readonly PlaceholderFileSystem _fs;
    private readonly ISyncLog _log;
    private readonly Action _wake;
    private readonly FileSystemWatcher _watcher;
    private readonly object _gate = new();
    private HashSet<string> _touched = new(StringComparer.OrdinalIgnoreCase);
    private HashSet<string> _pins = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _keptOnDisk = new(StringComparer.OrdinalIgnoreCase);
    private bool _lostEvents;
    private bool _pinsRunning;
    private bool _disposed;

    public LocalWatcher(PlaceholderFileSystem fs, ISyncLog log, Action wake)
    {
        _fs = fs;
        _log = log;
        _wake = wake;
        _watcher = new FileSystemWatcher(fs.Root)
        {
            IncludeSubdirectories = true,
            NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.Attributes,
            InternalBufferSize = 64 * 1024,
        };
        _watcher.Created += (_, e) => Touch(e.Name);
        _watcher.Deleted += (_, e) => Touch(e.Name);
        _watcher.Renamed += (_, e) =>
        {
            Touch(e.OldName);
            Touch(e.Name);
        };
        _watcher.Changed += (_, e) =>
        {
            Touch(e.Name);
            CheckPin(e.Name);
        };
        _watcher.Error += (_, _) =>
        {
            lock (_gate) _lostEvents = true;
            _wake();
        };
        _watcher.EnableRaisingEvents = true;
    }

    /// <summary>Total de avisos até agora: parou de crescer, o programa terminou de gravar.</summary>
    public long Events { get; private set; }

    public void Dispose()
    {
        lock (_gate) _disposed = true;
        _watcher.Dispose();
    }

    private void Touch(string? relativePath)
    {
        if (string.IsNullOrEmpty(relativePath)) return;
        lock (_gate)
        {
            Events++;
            if (_touched.Count >= TooMany) _lostEvents = true;
            else _touched.Add(relativePath!);
        }
        _wake();
    }

    /// <summary>Null = avisos perdidos: é preciso conferir a pasta inteira.</summary>
    public IReadOnlyCollection<string>? Take()
    {
        lock (_gate)
        {
            var taken = _lostEvents ? null : _touched;
            _touched = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            _lostEvents = false;
            return taken;
        }
    }

    // ------------------------------------------------------------------
    // Fixar e liberar espaço
    // ------------------------------------------------------------------
    private void CheckPin(string? relativePath)
    {
        if (string.IsNullOrEmpty(relativePath)) return;
        lock (_gate)
        {
            if (_disposed) return;
            _pins.Add(relativePath!);
            if (_pinsRunning) return;
            _pinsRunning = true;
        }
        _ = Task.Run(ApplyPinsAsync);
    }

    private async Task ApplyPinsAsync()
    {
        while (true)
        {
            // Um mesmo arquivo gera vários avisos seguidos: junta e lê o estado uma vez
            await Task.Delay(200).ConfigureAwait(false);
            HashSet<string> batch;
            lock (_gate)
            {
                if (_disposed || _pins.Count == 0)
                {
                    _pinsRunning = false;
                    return;
                }
                batch = _pins;
                _pins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            }
            var refused = new List<string>();
            foreach (var path in batch)
            {
                try
                {
                    var kept = _fs.ApplyPinState(path);
                    if (kept.Count == 0) _keptOnDisk.Remove(_fs.FullPath(path));
                    refused.AddRange(kept.Where(_keptOnDisk.Add));
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    // sumiu ou está em uso: o próximo aviso resolve
                }
            }
            if (refused.Count > 0)
            {
                _log.Notify("Espaço ainda não liberado", refused.Count == 1
                    ? $"'{Path.GetFileName(refused[0])}' tem alterações que ainda não foram enviadas. O espaço é liberado depois do envio."
                    : $"{refused.Count} arquivos têm alterações que ainda não foram enviadas. O espaço é liberado depois do envio.");
            }
        }
    }
}
