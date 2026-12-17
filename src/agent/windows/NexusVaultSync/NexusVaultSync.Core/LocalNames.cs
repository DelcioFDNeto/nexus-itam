using System.Text.RegularExpressions;

namespace NexusVaultSync.Core;

/// <summary>
/// Nomes do cofre que o Windows não aceita viram nomes locais válidos. O nome
/// original continua guardado no estado: renomear localmente envia o nome novo.
/// </summary>
public static partial class LocalNames
{
    [GeneratedRegex(@"[<>:""/\\|?*\u0000-\u001f]")]
    private static partial Regex ForbiddenChars();

    [GeneratedRegex(@"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$", RegexOptions.IgnoreCase)]
    private static partial Regex ReservedNames();

    public static string ToLocal(string remoteName)
    {
        var name = ForbiddenChars().Replace(remoteName ?? "", "_").TrimEnd('.', ' ').Trim();
        if (name.Length == 0 || name == "." || name == "..") name = "_";
        if (ReservedNames().IsMatch(name)) name = "_" + name;
        if (name.Length > 240) name = name[..240];
        return name;
    }

    /// <summary>
    /// Escolhe um nome livre entre os irmãos (o Windows não diferencia maiúsculas).
    /// </summary>
    public static string Unique(string desired, IEnumerable<string> siblingsInUse, bool isFolder)
    {
        var taken = new HashSet<string>(siblingsInUse, StringComparer.OrdinalIgnoreCase);
        if (!taken.Contains(desired)) return desired;
        var ext = isFolder ? "" : Path.GetExtension(desired);
        var stem = ext.Length > 0 ? desired[..^ext.Length] : desired;
        for (var i = 2; ; i++)
        {
            var candidate = $"{stem} ({i}){ext}";
            if (!taken.Contains(candidate)) return candidate;
        }
    }

    /// <summary>"Relatório.xlsx" -> "Relatório (conflito de PC-ANA 2026-12-17).xlsx"</summary>
    public static string ConflictCopy(string localName, string machineName, DateTimeOffset when)
    {
        var ext = Path.GetExtension(localName);
        var stem = ext.Length > 0 ? localName[..^ext.Length] : localName;
        var machine = ToLocal(string.IsNullOrWhiteSpace(machineName) ? "este PC" : machineName);
        return $"{stem} (conflito de {machine} {when:yyyy-MM-dd HHmm}){ext}";
    }

    /// <summary>Arquivos temporários de programas que não devem ir para a nuvem.</summary>
    public static bool IsIgnoredLocalFile(string fileName)
    {
        if (string.IsNullOrEmpty(fileName)) return true;
        var lower = fileName.ToLowerInvariant();
        return lower.StartsWith("~$")
            || lower.StartsWith(".~lock.")
            || lower.EndsWith(".tmp")
            || lower.EndsWith(".partial")
            || lower is "desktop.ini" or "thumbs.db" or ".ds_store";
    }
}
