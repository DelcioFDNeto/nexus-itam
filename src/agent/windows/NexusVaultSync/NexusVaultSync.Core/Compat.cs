using System.Security.Cryptography;

namespace NexusVaultSync.Core;

/// <summary>Diferenças entre o .NET Framework (Windows) e o .NET moderno, num lugar só.</summary>
public static class Compat
{
    /// <summary>Troca o arquivo de destino de uma vez: quem lê vê o antigo ou o novo, nunca a metade.</summary>
    public static void ReplaceFile(string source, string destination)
    {
#if NETFRAMEWORK
        if (File.Exists(destination)) File.Replace(source, destination, null, ignoreMetadataErrors: true);
        else File.Move(source, destination);
#else
        File.Move(source, destination, overwrite: true);
#endif
    }

    /// <summary>
    /// No .NET Framework o padrão é a versão gerenciada: lenta, e proibida em
    /// computadores com a política FIPS. Esta usa o SHA-256 do próprio Windows.
    /// </summary>
    public static SHA256 NewSha256() =>
#if NETFRAMEWORK
        new SHA256Cng();
#else
        SHA256.Create();
#endif

    public static string Hex(byte[] bytes)
    {
        var chars = new char[bytes.Length * 2];
        const string digits = "0123456789abcdef";
        for (var i = 0; i < bytes.Length; i++)
        {
            chars[i * 2] = digits[bytes[i] >> 4];
            chars[i * 2 + 1] = digits[bytes[i] & 15];
        }
        return new string(chars);
    }

    public static string Sha256Hex(byte[] data)
    {
        using var sha = NewSha256();
        return Hex(sha.ComputeHash(data));
    }

    /// <summary>SHA-256 em blocos, cancelável (arquivos grandes não travam o encerramento).</summary>
    public static async Task<string> Sha256HexAsync(Stream stream, CancellationToken ct = default)
    {
        using var sha = NewSha256();
        var buffer = new byte[1024 * 1024];
        int n;
        while ((n = await stream.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false)) > 0)
            sha.TransformBlock(buffer, 0, n, null, 0);
        sha.TransformFinalBlock(buffer, 0, 0);
        return Hex(sha.Hash!);
    }

    /// <summary>Executa uma ação por item, com no máximo <paramref name="degree"/> ao mesmo tempo.</summary>
    public static async Task ForEachParallelAsync<T>(IReadOnlyCollection<T> items, int degree, Func<T, Task> action)
    {
        if (items.Count == 0) return;
        var queue = new Queue<T>(items);
        async Task Worker()
        {
            while (true)
            {
                T next;
                lock (queue)
                {
                    if (queue.Count == 0) return;
                    next = queue.Dequeue();
                }
                await action(next).ConfigureAwait(false);
            }
        }
        var workers = new List<Task>();
        for (var i = 0; i < Math.Min(degree, items.Count); i++) workers.Add(Task.Run(Worker));
        await Task.WhenAll(workers).ConfigureAwait(false);
    }
}
