using System.Collections.Concurrent;
using System.Text;
using NexusVaultSync.Core;

namespace NexusVaultSync.App;

/// <summary>
/// Eventos para quem supervisiona (uma linha JSON cada, na saída padrão). Passam
/// por uma fila: se o outro lado parar de ler, o sincronizador não trava junto.
/// </summary>
internal sealed class EventOutput : IDisposable
{
    private readonly BlockingCollection<string> _queue = new(2000);
    private readonly Thread _writer;

    public EventOutput(Stream output)
    {
        _writer = new Thread(() =>
        {
            try
            {
                using var w = new StreamWriter(output, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
                foreach (var line in _queue.GetConsumingEnumerable()) w.WriteLine(line);
            }
            catch (IOException)
            {
                // quem lia foi embora; o fim da entrada padrão encerra o programa
            }
        }) { IsBackground = true, Name = "eventos" };
        _writer.Start();
    }

    public void Emit(Dictionary<string, object?> e)
    {
        if (!_queue.IsAddingCompleted) _queue.TryAdd(Json.Write(e));
    }

    public void Dispose()
    {
        _queue.CompleteAdding();
        _writer.Join(TimeSpan.FromSeconds(2));
    }
}
