using NexusVaultSync.Core;

namespace NexusVaultSync.App;

/// <summary>Log no console e em arquivo (gira em 5 MB). Avisos ao usuário ficam marcados.</summary>
internal sealed class FileSyncLog(string path, bool echoToConsole = true) : ISyncLog
{
    private const long MaxBytes = 5 * 1024 * 1024;
    private readonly object _gate = new();

    public void Info(string message) => Write("INFO", message);
    public void Warn(string message) => Write("WARN", message);
    public void Notify(string title, string message) => Write("AVISO", $"{title}: {message}");

    private void Write(string level, string message)
    {
        var line = $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss} [{level}] {message}";
        lock (_gate)
        {
            if (echoToConsole)
            {
                if (level == "INFO") Console.WriteLine(line);
                else Console.Error.WriteLine(line);
            }
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                var info = new FileInfo(path);
                if (info.Exists && info.Length > MaxBytes) File.Move(path, path + ".1", overwrite: true);
                File.AppendAllText(path, line + Environment.NewLine);
            }
            catch (IOException)
            {
                // log nunca derruba a sincronização
            }
        }
    }
}
