using System.Text;
using NexusVaultSync.Core;

namespace NexusVaultSync.App;

/// <summary>
/// Log em arquivo (gira em 5 MB). Avisos e atividade também saem por
/// <paramref name="emit"/>, para quem mostra balões e a lista de atividade.
/// </summary>
internal sealed class SyncLog(string path, bool echoToConsole, Action<Dictionary<string, object?>>? emit = null) : ISyncLog
{
    private const long MaxBytes = 5 * 1024 * 1024;
    private readonly object _gate = new();

    public void Info(string message) => Write("INFO", message);
    public void Warn(string message) => Write("WARN", message);

    public void Notify(string title, string message)
    {
        Write("AVISO", $"{title}: {message}");
        emit?.Invoke(new() { ["event"] = "notify", ["title"] = title, ["message"] = message });
    }

    public void Activity(ActivityKind kind, string relativePath)
    {
        Write("INFO", $"{kind}: {relativePath}");
        emit?.Invoke(new() { ["event"] = "activity", ["kind"] = JsonName(kind.ToString()), ["path"] = relativePath, ["at"] = DateTimeOffset.Now });
    }

    /// <summary>"UpToDate" vira "up_to_date".</summary>
    internal static string JsonName(string pascalCase)
    {
        var sb = new StringBuilder(pascalCase.Length + 4);
        foreach (var c in pascalCase)
        {
            if (char.IsUpper(c) && sb.Length > 0) sb.Append('_');
            sb.Append(char.ToLowerInvariant(c));
        }
        return sb.ToString();
    }

    private void Write(string level, string message)
    {
        var line = $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss} [{level}] {message}";
        lock (_gate)
        {
            if (echoToConsole) (level == "INFO" ? Console.Out : Console.Error).WriteLine(line);
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                var info = new FileInfo(path);
                if (info.Exists && info.Length > MaxBytes) Compat.ReplaceFile(path, path + ".1");
                File.AppendAllText(path, line + Environment.NewLine);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // log nunca derruba a sincronização
            }
        }
    }
}
