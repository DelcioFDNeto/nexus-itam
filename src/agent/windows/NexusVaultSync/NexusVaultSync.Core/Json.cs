using System.Collections;
using System.Globalization;
using System.Text;

namespace NexusVaultSync.Core;

/// <summary>
/// JSON mínimo. O .NET Framework não traz um leitor JSON leve, e uma DLL a mais
/// tiraria a vantagem de distribuir um executável só.
/// Objetos viram <c>Dictionary&lt;string, object?&gt;</c>, listas viram
/// <c>List&lt;object?&gt;</c>, números viram <c>long</c> ou <c>double</c>.
/// </summary>
public static class Json
{
    private const int MaxDepth = 64;

    public static JsonValue Parse(string text)
    {
        var p = new Parser(text);
        var value = p.ReadDocument();
        return new JsonValue(value);
    }

    /// <summary>Como <see cref="Parse"/>, mas texto vazio ou inválido vira objeto vazio.</summary>
    public static JsonValue ParseOrEmpty(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return JsonValue.EmptyObject;
        try { return Parse(text!); }
        catch (FormatException) { return JsonValue.EmptyObject; }
    }

    public static string Write(object? value, bool indented = false)
    {
        var sb = new StringBuilder(256);
        WriteValue(sb, value, indented, 0);
        return sb.ToString();
    }

    private static void WriteValue(StringBuilder sb, object? value, bool indented, int level)
    {
        switch (value)
        {
            case null: sb.Append("null"); break;
            case JsonValue v: WriteValue(sb, v.Raw, indented, level); break;
            case string s: WriteString(sb, s); break;
            case bool b: sb.Append(b ? "true" : "false"); break;
            case int or long or short or byte or uint or ulong: sb.Append(Convert.ToString(value, CultureInfo.InvariantCulture)); break;
            case double d:
                if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("null");
                else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
                break;
            case DateTimeOffset t: WriteString(sb, t.ToString("O", CultureInfo.InvariantCulture)); break;
            case Enum e: WriteString(sb, e.ToString()); break;
            case IEnumerable<KeyValuePair<string, object?>> map: WriteObject(sb, map, indented, level); break;
            case IEnumerable list: WriteArray(sb, list, indented, level); break;
            default: throw new ArgumentException($"Tipo sem representação em JSON: {value.GetType().Name}.");
        }
    }

    private static void WriteObject(StringBuilder sb, IEnumerable<KeyValuePair<string, object?>> map, bool indented, int level)
    {
        sb.Append('{');
        var first = true;
        foreach (var kv in map)
        {
            if (!first) sb.Append(',');
            first = false;
            NewLine(sb, indented, level + 1);
            WriteString(sb, kv.Key);
            sb.Append(indented ? ": " : ":");
            WriteValue(sb, kv.Value, indented, level + 1);
        }
        if (!first) NewLine(sb, indented, level);
        sb.Append('}');
    }

    private static void WriteArray(StringBuilder sb, IEnumerable list, bool indented, int level)
    {
        sb.Append('[');
        var first = true;
        foreach (var item in list)
        {
            if (!first) sb.Append(',');
            first = false;
            NewLine(sb, indented, level + 1);
            WriteValue(sb, item, indented, level + 1);
        }
        if (!first) NewLine(sb, indented, level);
        sb.Append(']');
    }

    private static void NewLine(StringBuilder sb, bool indented, int level)
    {
        if (indented) sb.Append('\n').Append(' ', level * 2);
    }

    private static void WriteString(StringBuilder sb, string s)
    {
        sb.Append('"');
        foreach (var c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    // Um surrogate solto não existe em UTF-8: viraria outro caractere no arquivo
                    if (c < 0x20 || char.IsSurrogate(c)) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
    }

    private sealed class Parser(string text)
    {
        private int _i;

        public object? ReadDocument()
        {
            var value = ReadValue(0);
            SkipSpace();
            if (_i != text.Length) throw Error("conteúdo depois do fim");
            return value;
        }

        private FormatException Error(string what) => new($"JSON inválido ({what}) na posição {_i}.");

        private void SkipSpace()
        {
            while (_i < text.Length && text[_i] is ' ' or '\t' or '\n' or '\r') _i++;
        }

        private object? ReadValue(int depth)
        {
            if (depth > MaxDepth) throw Error("aninhado demais");
            SkipSpace();
            if (_i >= text.Length) throw Error("fim inesperado");
            switch (text[_i])
            {
                case '{': return ReadObject(depth);
                case '[': return ReadArray(depth);
                case '"': return ReadString();
                case 't': Expect("true"); return true;
                case 'f': Expect("false"); return false;
                case 'n': Expect("null"); return null;
                default: return ReadNumber();
            }
        }

        private void Expect(string word)
        {
            if (string.CompareOrdinal(text, _i, word, 0, word.Length) != 0) throw Error("palavra desconhecida");
            _i += word.Length;
        }

        private Dictionary<string, object?> ReadObject(int depth)
        {
            var map = new Dictionary<string, object?>(StringComparer.Ordinal);
            _i++;
            SkipSpace();
            if (Take('}')) return map;
            while (true)
            {
                SkipSpace();
                if (_i >= text.Length || text[_i] != '"') throw Error("esperava uma chave");
                var key = ReadString();
                SkipSpace();
                if (!Take(':')) throw Error("esperava ':'");
                map[key] = ReadValue(depth + 1);
                SkipSpace();
                if (Take(',')) continue;
                if (Take('}')) return map;
                throw Error("esperava ',' ou '}'");
            }
        }

        private List<object?> ReadArray(int depth)
        {
            var list = new List<object?>();
            _i++;
            SkipSpace();
            if (Take(']')) return list;
            while (true)
            {
                list.Add(ReadValue(depth + 1));
                SkipSpace();
                if (Take(',')) continue;
                if (Take(']')) return list;
                throw Error("esperava ',' ou ']'");
            }
        }

        private bool Take(char c)
        {
            if (_i >= text.Length || text[_i] != c) return false;
            _i++;
            return true;
        }

        private string ReadString()
        {
            _i++;
            var start = _i;
            while (_i < text.Length && text[_i] != '"' && text[_i] != '\\') _i++;
            if (_i < text.Length && text[_i] == '"') return text.Substring(start, _i++ - start);

            var sb = new StringBuilder();
            sb.Append(text, start, _i - start);
            while (true)
            {
                if (_i >= text.Length) throw Error("texto sem fim");
                var c = text[_i++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (_i >= text.Length) throw Error("escape sem fim");
                var e = text[_i++];
                switch (e)
                {
                    case '"' or '\\' or '/': sb.Append(e); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'u':
                        if (_i + 4 > text.Length || !ushort.TryParse(text.Substring(_i, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var code))
                            throw Error("escape \\u inválido");
                        sb.Append((char)code);
                        _i += 4;
                        break;
                    default: throw Error("escape desconhecido");
                }
            }
        }

        private object ReadNumber()
        {
            var start = _i;
            while (_i < text.Length && (char.IsDigit(text[_i]) || text[_i] is '-' or '+' or '.' or 'e' or 'E')) _i++;
            var raw = text.Substring(start, _i - start);
            if (long.TryParse(raw, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var l)) return l;
            if (raw.Length > 0 && double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var d)) return d;
            throw Error("valor inesperado");
        }
    }
}

/// <summary>Valor lido, com acesso tolerante: campo ausente ou de outro tipo vira nulo.</summary>
public readonly struct JsonValue(object? raw)
{
    public static readonly JsonValue EmptyObject = new(new Dictionary<string, object?>());

    public object? Raw { get; } = raw;
    public bool IsObject => Raw is Dictionary<string, object?>;
    public bool IsArray => Raw is List<object?>;

    public JsonValue this[string name] =>
        Raw is Dictionary<string, object?> map && map.TryGetValue(name, out var v) ? new JsonValue(v) : default;

    public string? AsString() => Raw as string;
    public bool AsBool() => Raw is true;
    public bool? AsBoolOrNull() => Raw is bool b ? b : null;
    public long? AsLong() => Raw switch { long l => l, double d when d is >= long.MinValue and <= long.MaxValue => (long)d, _ => null };

    public DateTimeOffset? AsTime() =>
        Raw is string s && DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    public IEnumerable<JsonValue> Items() =>
        Raw is List<object?> list ? list.Select(i => new JsonValue(i)) : [];
}
