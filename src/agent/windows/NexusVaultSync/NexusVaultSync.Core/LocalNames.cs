using System.Text.RegularExpressions;

namespace NexusVaultSync.Core;

/// <summary>
/// Nomes do cofre que o Windows não aceita viram nomes locais válidos. O nome
/// original continua guardado no estado: renomear localmente envia o nome novo.
/// </summary>
public static class LocalNames
{
    private static readonly Regex ForbiddenChars = new(@"[<>:""/\\|?*\u0000-\u001f]", RegexOptions.CultureInvariant);
    private static readonly Regex ReservedNames = new(@"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    // Nome que o Explorer dá antes de a pessoa digitar o definitivo
    private static readonly Regex NewFolderNames = new(@"^(nova pasta|new folder|nueva carpeta)( \(\d+\))?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    // Excel e outros gravam em "1A2B3C4D" (sem extensão) antes de trocar pelo original
    private static readonly Regex OfficeTempNames = new(@"^[0-9A-F]{8}$", RegexOptions.CultureInvariant);

    public static string ToLocal(string? remoteName)
    {
        var name = ForbiddenChars.Replace(remoteName ?? "", "_").TrimEnd('.', ' ').Trim();
        if (name.Length == 0 || name == "." || name == "..") name = "_";
        if (ReservedNames.IsMatch(name)) name = "_" + name;
        if (name.Length > 240) name = name[..240].TrimEnd('.', ' ');
        return name;
    }

    /// <summary>
    /// Escolhe um nome livre entre os irmãos (o Windows não diferencia maiúsculas).
    /// </summary>
    public static string Unique(string desired, IEnumerable<string> siblingsInUse, bool isFolder)
    {
        var taken = new HashSet<string>(siblingsInUse, StringComparer.OrdinalIgnoreCase);
        return Unique(desired, taken.Contains, isFolder);
    }

    public static string Unique(string desired, Func<string, bool> isTaken, bool isFolder)
    {
        if (!isTaken(desired)) return desired;
        var (stem, ext) = isFolder ? (desired, "") : SplitExtension(desired);
        for (var i = 2; ; i++)
        {
            var candidate = $"{stem} ({i}){ext}";
            if (!isTaken(candidate)) return candidate;
        }
    }

    /// <summary>
    /// Separa a extensão sem passar pelas funções de caminho: no .NET Framework
    /// elas recusam aspas e cortam em ":", que são válidos em nomes da nuvem.
    /// </summary>
    public static (string Stem, string Extension) SplitExtension(string name)
    {
        var dot = name.LastIndexOf('.');
        return dot > 0 && dot < name.Length - 1 ? (name[..dot], name[dot..]) : (name, "");
    }

    /// <summary>"Relatório.xlsx" -> "Relatório (conflito de PC-ANA 2026-12-17).xlsx"</summary>
    public static string ConflictCopy(string localName, string machineName, DateTimeOffset when)
    {
        var (stem, ext) = SplitExtension(localName);
        var machine = ToLocal(string.IsNullOrWhiteSpace(machineName) ? "este PC" : machineName);
        return $"{stem} (conflito de {machine} {when:yyyy-MM-dd HHmm}){ext}";
    }

    /// <summary>Pasta recém-criada no Explorer que ainda vai ganhar nome.</summary>
    public static bool IsDefaultNewFolder(string name) => NewFolderNames.IsMatch(name);

    /// <summary>
    /// Nome de passagem usado pelo Office e por outros editores ao salvar: o
    /// original vira temporário, o novo ocupa o lugar dele e o temporário some.
    /// </summary>
    public static bool IsSaveTemp(string fileName) => IsIgnoredLocalFile(fileName) || OfficeTempNames.IsMatch(fileName);

    /// <summary>
    /// Cópia de segurança que alguns programas fazem do original ao salvar
    /// (AutoCAD: planta.dwg → planta.bak; editores de texto: notas.txt~).
    /// </summary>
    public static bool IsSaveBackup(string originalName, string newName) =>
        string.Equals(newName, SplitExtension(originalName).Stem + ".bak", StringComparison.OrdinalIgnoreCase)
        || string.Equals(newName, originalName + ".bak", StringComparison.OrdinalIgnoreCase)
        || string.Equals(newName, originalName + "~", StringComparison.OrdinalIgnoreCase);

    /// <summary>Arquivos temporários de programas que não devem ir para a nuvem.</summary>
    public static bool IsIgnoredLocalFile(string? fileName)
    {
        if (string.IsNullOrEmpty(fileName)) return true;
        var lower = fileName!.ToLowerInvariant();
        return lower.StartsWith("~$", StringComparison.Ordinal)
            || lower.StartsWith(".~lock.", StringComparison.Ordinal)
            || lower.EndsWith(".tmp", StringComparison.Ordinal)
            || lower.EndsWith(".partial", StringComparison.Ordinal)
            || lower.EndsWith(".crdownload", StringComparison.Ordinal)
            || lower is "desktop.ini" or "thumbs.db" or ".ds_store";
    }
}
