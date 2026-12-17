using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace NexusVaultSync.Core;

public class VaultApiException(HttpStatusCode status, string code, string message) : Exception(message)
{
    public HttpStatusCode Status { get; } = status;
    public string Code { get; } = code;
}

/// <summary>O computador foi desconectado no painel: parar de sincronizar, sem apagar nada local.</summary>
public sealed class DeviceRevokedException(string message)
    : VaultApiException(HttpStatusCode.Unauthorized, "DEVICE_REVOKED", message);

/// <summary>Cursor antigo demais: refazer o retrato completo.</summary>
public sealed class CursorExpiredException(string message)
    : VaultApiException(HttpStatusCode.Gone, "CURSOR_EXPIRED", message);

/// <summary>O item mudou no servidor desde a última sincronização (412).</summary>
public sealed class ConflictException(string message, string? currentEtag, string? currentCtag, int? currentVersion)
    : VaultApiException(HttpStatusCode.PreconditionFailed, "PRECONDITION_FAILED", message)
{
    public string? CurrentEtag { get; } = currentEtag;
    public string? CurrentCtag { get; } = currentCtag;
    public int? CurrentVersion { get; } = currentVersion;
}

public sealed record UploadOptions(string? IfMatch = null, bool CreateOnly = false, string ConflictPolicy = "version");

/// <summary>
/// Cliente da API do cofre para o sincronizador. Usa o token de longa duração do
/// computador (nsd_…) para obter tokens de acesso de 1 h com escopo cloud-sync.
/// </summary>
public sealed class VaultApiClient : IVaultApi, IDisposable
{
    public const int ChunkSize = 8 * 1024 * 1024;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly HttpClient _http;
    private readonly Uri _apiBase;
    private readonly string _refreshToken;
    private readonly SemaphoreSlim _tokenLock = new(1, 1);
    private string? _accessToken;
    private DateTimeOffset _accessTokenExpiresAt;

    public VaultApiClient(Uri apiBase, string refreshToken, HttpMessageHandler? handler = null)
    {
        _apiBase = apiBase;
        _refreshToken = refreshToken;
        _http = handler is null ? new HttpClient() : new HttpClient(handler, disposeHandler: false);
        _http.Timeout = Timeout.InfiniteTimeSpan; // cada chamada usa seu próprio CancellationToken
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("NexusVaultSync/1.0");
    }

    public string? DeviceId { get; private set; }

    public void Dispose()
    {
        _http.Dispose();
        _tokenLock.Dispose();
    }

    private Uri Url(string pathAndQuery) => new(_apiBase, pathAndQuery);

    // ------------------------------------------------------------------
    // Autenticação
    // ------------------------------------------------------------------
    public async Task<string> GetAccessTokenAsync(CancellationToken ct, bool forceRefresh = false)
    {
        if (!forceRefresh && _accessToken is not null && DateTimeOffset.UtcNow < _accessTokenExpiresAt)
            return _accessToken;

        await _tokenLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!forceRefresh && _accessToken is not null && DateTimeOffset.UtcNow < _accessTokenExpiresAt)
                return _accessToken;

            using var req = new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/auth/sync-devices/token"))
            {
                Content = JsonBody(new { refreshToken = _refreshToken }),
            };
            using var cts = WithTimeout(ct, TimeSpan.FromSeconds(30));
            using var res = await _http.SendAsync(req, cts.Token).ConfigureAwait(false);
            var body = await ReadJsonAsync(res, cts.Token).ConfigureAwait(false);
            if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);

            _accessToken = body.GetProperty("accessToken").GetString();
            var expiresIn = body.TryGetProperty("expiresIn", out var e) ? e.GetInt32() : 3600;
            DeviceId = body.TryGetProperty("deviceId", out var d) ? d.GetString() : DeviceId;
            // Renova 2 min antes de expirar
            _accessTokenExpiresAt = DateTimeOffset.UtcNow.AddSeconds(Math.Max(60, expiresIn - 120));
            return _accessToken!;
        }
        finally
        {
            _tokenLock.Release();
        }
    }

    private async Task<HttpResponseMessage> SendAuthorizedAsync(
        Func<HttpRequestMessage> build,
        CancellationToken ct,
        HttpCompletionOption completion = HttpCompletionOption.ResponseContentRead)
    {
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var token = await GetAccessTokenAsync(ct, forceRefresh: attempt > 0).ConfigureAwait(false);
            var req = build();
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            var res = await _http.SendAsync(req, completion, ct).ConfigureAwait(false);
            if (res.StatusCode == HttpStatusCode.Unauthorized && attempt == 0)
            {
                var body = await ReadJsonAsync(res, ct).ConfigureAwait(false);
                res.Dispose();
                if (ErrorCode(body) == "DEVICE_REVOKED") throw ToException(HttpStatusCode.Unauthorized, body);
                continue; // token expirado: renova e tenta uma vez
            }
            return res;
        }
        throw new VaultApiException(HttpStatusCode.Unauthorized, "UNAUTHORIZED", "Não foi possível autenticar o computador.");
    }

    // ------------------------------------------------------------------
    // Mudanças
    // ------------------------------------------------------------------
    public async Task<ChangesPage> GetChangesAsync(string? cursor, int snapshotPage = 0, string? snapshotCursor = null, CancellationToken ct = default)
    {
        var query = cursor is null
            ? $"?snapshotPage={snapshotPage}" + (snapshotCursor is null ? "" : $"&snapshotCursor={Uri.EscapeDataString(snapshotCursor)}")
            : $"?cursor={Uri.EscapeDataString(cursor)}&limit=500";
        using var cts = WithTimeout(ct, TimeSpan.FromSeconds(60));
        using var res = await SendAuthorizedAsync(() => new HttpRequestMessage(HttpMethod.Get, Url($"/api/v1/storage/changes{query}")), cts.Token)
            .ConfigureAwait(false);
        var body = await ReadJsonAsync(res, cts.Token).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);

        var items = new List<RemoteItem>();
        foreach (var it in body.GetProperty("items").EnumerateArray()) items.Add(RemoteItem.FromJson(it));
        return new ChangesPage(
            body.GetProperty("cursor").GetString() ?? "0",
            body.TryGetProperty("hasMore", out var hm) && hm.ValueKind == JsonValueKind.True,
            items,
            body.TryGetProperty("principal", out var p) ? p.GetString() : null,
            body.TryGetProperty("snapshot", out var s) && s.ValueKind == JsonValueKind.True,
            body.TryGetProperty("nextSnapshotPage", out var n) && n.ValueKind == JsonValueKind.Number ? n.GetInt32() : null);
    }

    public async Task<IReadOnlyList<RemoteItem>> ListChildrenAsync(string parentId, CancellationToken ct = default)
    {
        using var cts = WithTimeout(ct, TimeSpan.FromSeconds(60));
        using var res = await SendAuthorizedAsync(
            () => new HttpRequestMessage(HttpMethod.Get, Url($"/api/v1/storage/nodes?parentId={Uri.EscapeDataString(parentId)}")),
            cts.Token).ConfigureAwait(false);
        var body = await ReadJsonAsync(res, cts.Token).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);
        return body.GetProperty("items").EnumerateArray().Select(RemoteItem.FromJson).ToList();
    }

    // ------------------------------------------------------------------
    // Download (ticket de uso único + GET em streaming)
    // ------------------------------------------------------------------
    public async Task<(Stream Content, long Length, HttpResponseMessage Response)> OpenDownloadAsync(string nodeId, CancellationToken ct)
    {
        using var prepRes = await SendAuthorizedAsync(
            () => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/storage/downloads")) { Content = JsonBody(new { nodeIds = new[] { nodeId } }) },
            ct).ConfigureAwait(false);
        var prep = await ReadJsonAsync(prepRes, ct).ConfigureAwait(false);
        if (!prepRes.IsSuccessStatusCode) throw ToException(prepRes.StatusCode, prep);
        var path = prep.GetProperty("downloadPath").GetString()!;

        var res = await _http.SendAsync(new HttpRequestMessage(HttpMethod.Get, Url(path)), HttpCompletionOption.ResponseHeadersRead, ct)
            .ConfigureAwait(false);
        if (res.StatusCode != HttpStatusCode.OK)
        {
            var reason = res.Headers.TryGetValues("x-nexus-download-error", out var v) ? v.FirstOrDefault() : null;
            res.Dispose();
            throw new VaultApiException(res.StatusCode, reason ?? "DOWNLOAD_FAILED", "O servidor não entregou o arquivo.");
        }
        var length = res.Content.Headers.ContentLength ?? -1;
        var stream = await res.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        return (stream, length, res);
    }

    // ------------------------------------------------------------------
    // Upload retomável
    // ------------------------------------------------------------------
    public async Task<RemoteItem> UploadFileAsync(
        string? parentId,
        string fileName,
        string localPath,
        UploadOptions options,
        IProgress<long>? progress = null,
        CancellationToken ct = default)
    {
        long size;
        string sha256;
        await using (var fs = OpenShared(localPath))
        {
            size = fs.Length;
            sha256 = Convert.ToHexString(await SHA256.HashDataAsync(fs, ct).ConfigureAwait(false)).ToLowerInvariant();
        }

        var create = new Dictionary<string, object?>
        {
            ["parentId"] = parentId,
            ["fileName"] = fileName,
            ["sizeBytes"] = size,
            ["sha256"] = sha256,
            ["conflictPolicy"] = options.ConflictPolicy,
        };
        if (options.IfMatch is not null) create["ifMatch"] = options.IfMatch;
        if (options.CreateOnly) create["ifNoneMatch"] = "*";

        using var createRes = await SendAuthorizedAsync(
            () => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/storage/upload-sessions")) { Content = JsonBody(create) },
            ct).ConfigureAwait(false);
        var session = await ReadJsonAsync(createRes, ct).ConfigureAwait(false);
        if (!createRes.IsSuccessStatusCode) throw ToException(createRes.StatusCode, session);
        var sessionId = session.GetProperty("sessionId").GetString()!;

        var buffer = new byte[ChunkSize];
        long offset = 0;
        await using (var fs = OpenShared(localPath))
        {
            while (offset < size)
            {
                fs.Position = offset;
                var read = await ReadFullyAsync(fs, buffer, (int)Math.Min(ChunkSize, size - offset), ct).ConfigureAwait(false);
                if (read == 0) throw new IOException("O arquivo encolheu durante o envio.");
                var end = offset + read - 1;
                using var putRes = await SendAuthorizedAsync(() =>
                {
                    var content = new ByteArrayContent(buffer, 0, read);
                    content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                    var req = new HttpRequestMessage(HttpMethod.Put, Url($"/api/v1/storage/upload-sessions/{sessionId}")) { Content = content };
                    req.Content.Headers.TryAddWithoutValidation("Content-Range", $"bytes {offset}-{end}/{size}");
                    return req;
                }, ct).ConfigureAwait(false);
                var put = await ReadJsonAsync(putRes, ct).ConfigureAwait(false);
                if (putRes.StatusCode == HttpStatusCode.RequestedRangeNotSatisfiable)
                {
                    offset = put.GetProperty("receivedBytes").GetInt64(); // o servidor diz de onde continuar
                    continue;
                }
                if (!putRes.IsSuccessStatusCode) throw ToException(putRes.StatusCode, put);
                offset = put.GetProperty("receivedBytes").GetInt64();
                progress?.Report(offset);
            }
        }

        using var completeRes = await SendAuthorizedAsync(
            () => new HttpRequestMessage(HttpMethod.Post, Url($"/api/v1/storage/upload-sessions/{sessionId}/complete")) { Content = JsonBody(new { }) },
            ct).ConfigureAwait(false);
        var completed = await ReadJsonAsync(completeRes, ct).ConfigureAwait(false);
        if (completeRes.StatusCode == HttpStatusCode.Accepted)
            completed = await WaitForCommitAsync(sessionId, ct).ConfigureAwait(false);
        else if (!completeRes.IsSuccessStatusCode)
            throw ToException(completeRes.StatusCode, completed);

        return RemoteItem.FromJson(completed.GetProperty("node"));
    }

    private async Task<JsonElement> WaitForCommitAsync(string sessionId, CancellationToken ct)
    {
        var delay = TimeSpan.FromMilliseconds(250);
        while (true)
        {
            await Task.Delay(delay, ct).ConfigureAwait(false);
            delay = TimeSpan.FromMilliseconds(Math.Min(3000, delay.TotalMilliseconds * 1.5));
            using var res = await SendAuthorizedAsync(
                () => new HttpRequestMessage(HttpMethod.Get, Url($"/api/v1/storage/upload-sessions/{sessionId}")), ct).ConfigureAwait(false);
            var st = await ReadJsonAsync(res, ct).ConfigureAwait(false);
            if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, st);
            var status = st.GetProperty("status").GetString();
            if (status == "completed") return st.GetProperty("result");
            if (status == "uploading" && st.TryGetProperty("lastError", out var err) && err.ValueKind == JsonValueKind.Object)
            {
                var code = err.TryGetProperty("statusCode", out var sc) ? (HttpStatusCode)sc.GetInt32() : HttpStatusCode.InternalServerError;
                throw ToException(code, err);
            }
        }
    }

    // ------------------------------------------------------------------
    // Pastas, renomear/mover, excluir
    // ------------------------------------------------------------------
    public async Task<RemoteItem> CreateFolderAsync(string? parentId, string name, CancellationToken ct = default)
    {
        using var res = await SendAuthorizedAsync(
            () => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/storage/folders"))
            {
                Content = JsonBody(new { parentId, name, ensure = true }),
            }, ct).ConfigureAwait(false);
        var body = await ReadJsonAsync(res, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);
        return RemoteItem.FromJson(body.GetProperty("node"));
    }

    public async Task<RemoteItem> RenameOrMoveAsync(string nodeId, string? newName, string? newParentId, bool moveToRoot, string? ifMatch, CancellationToken ct = default)
    {
        var payload = new Dictionary<string, object?>();
        if (newName is not null) payload["name"] = newName;
        if (newParentId is not null || moveToRoot) payload["parentId"] = newParentId;
        using var res = await SendAuthorizedAsync(() =>
        {
            var req = new HttpRequestMessage(HttpMethod.Patch, Url($"/api/v1/storage/nodes/{nodeId}")) { Content = JsonBody(payload) };
            if (ifMatch is not null) req.Headers.TryAddWithoutValidation("If-Match", ifMatch);
            return req;
        }, ct).ConfigureAwait(false);
        var body = await ReadJsonAsync(res, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);
        return RemoteItem.FromJson(body.GetProperty("node"));
    }

    public async Task DeleteAsync(string nodeId, string? ifMatch, CancellationToken ct = default)
    {
        using var res = await SendAuthorizedAsync(() =>
        {
            var req = new HttpRequestMessage(HttpMethod.Delete, Url($"/api/v1/storage/nodes/{nodeId}"));
            if (ifMatch is not null) req.Headers.TryAddWithoutValidation("If-Match", ifMatch);
            return req;
        }, ct).ConfigureAwait(false);
        if (res.StatusCode == HttpStatusCode.NotFound) return; // já não existe
        var body = await ReadJsonAsync(res, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);
    }

    // ------------------------------------------------------------------
    // Utilitários
    // ------------------------------------------------------------------
    private static FileStream OpenShared(string path) =>
        new(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1024 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);

    private static async Task<int> ReadFullyAsync(Stream s, byte[] buffer, int count, CancellationToken ct)
    {
        var total = 0;
        while (total < count)
        {
            var n = await s.ReadAsync(buffer.AsMemory(total, count - total), ct).ConfigureAwait(false);
            if (n == 0) break;
            total += n;
        }
        return total;
    }

    private static StringContent JsonBody(object value) =>
        new(JsonSerializer.Serialize(value, Json), Encoding.UTF8, "application/json");

    private static CancellationTokenSource WithTimeout(CancellationToken ct, TimeSpan timeout)
    {
        var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        return cts;
    }

    private static async Task<JsonElement> ReadJsonAsync(HttpResponseMessage res, CancellationToken ct)
    {
        var text = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(text)) return JsonDocument.Parse("{}").RootElement.Clone();
        try
        {
            using var doc = JsonDocument.Parse(text);
            return doc.RootElement.Clone();
        }
        catch (JsonException)
        {
            return JsonDocument.Parse("{}").RootElement.Clone();
        }
    }

    private static string? ErrorCode(JsonElement body) =>
        body.ValueKind == JsonValueKind.Object && body.TryGetProperty("error", out var e) ? e.GetString() : null;

    private static VaultApiException ToException(HttpStatusCode status, JsonElement body)
    {
        var code = ErrorCode(body) ?? $"HTTP_{(int)status}";
        var message = body.ValueKind == JsonValueKind.Object && body.TryGetProperty("message", out var m)
            ? m.GetString() ?? code
            : code;
        if (code == "DEVICE_REVOKED") return new DeviceRevokedException(message);
        if (status == HttpStatusCode.Gone && code == "CURSOR_EXPIRED") return new CursorExpiredException(message);
        if (status == HttpStatusCode.PreconditionFailed)
        {
            string? S(string n) => body.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            int? I(string n) => body.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt32() : null;
            return new ConflictException(message, S("currentEtag"), S("currentCtag"), I("currentVersion"));
        }
        return new VaultApiException(status, code, message);
    }
}
