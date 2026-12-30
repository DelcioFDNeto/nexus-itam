using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;

namespace NexusVaultSync.Core;

public class VaultApiException(HttpStatusCode status, string code, string message) : Exception(message)
{
    public HttpStatusCode Status { get; } = status;
    public string Code { get; } = code;
}

/// <summary>
/// O computador foi desconectado no painel: parar de sincronizar. Nada local é
/// apagado, a menos que o administrador tenha pedido (<see cref="WipeRequested"/>).
/// </summary>
public sealed class DeviceRevokedException(string message, bool wipeRequested = false)
    : VaultApiException(HttpStatusCode.Unauthorized, "DEVICE_REVOKED", message)
{
    public bool WipeRequested { get; } = wipeRequested;
}

/// <summary>Cursor antigo demais (ou de antes de o servidor ser restaurado): refazer o retrato completo.</summary>
public sealed class CursorExpiredException(string message, bool serverRolledBack = false)
    : VaultApiException(HttpStatusCode.Gone, "CURSOR_EXPIRED", message)
{
    /// <summary>
    /// O servidor voltou a um ponto anterior (backup restaurado). O que falta lá
    /// pode só existir neste computador: não é motivo para apagar.
    /// </summary>
    public bool ServerRolledBack { get; } = serverRolledBack;
}

/// <summary>O item mudou no servidor desde a última sincronização (412).</summary>
public sealed class ConflictException(string message, string? currentEtag, string? currentCtag, int? currentVersion)
    : VaultApiException(HttpStatusCode.PreconditionFailed, "PRECONDITION_FAILED", message)
{
    public string? CurrentEtag { get; } = currentEtag;
    public string? CurrentCtag { get; } = currentCtag;
    public int? CurrentVersion { get; } = currentVersion;
}

/// <param name="IfMatch">Só grava se o conteúdo na nuvem ainda for este (cTag).</param>
/// <param name="CreateOnly">Só grava se ainda não houver arquivo com esse nome.</param>
/// <param name="Sha256">Hash já calculado, para não ler o arquivo duas vezes.</param>
public sealed record UploadOptions(string? IfMatch = null, bool CreateOnly = false, string? Sha256 = null);

/// <summary>
/// Cliente da API do cofre para o sincronizador. Usa o token de longa duração do
/// computador (nsd_…) para obter tokens de acesso de 1 h com escopo cloud-sync.
/// </summary>
public sealed class VaultApiClient : IVaultApi, IDisposable
{
    public const int ChunkSize = 8 * 1024 * 1024;
    /// <summary>Até aqui vai numa requisição só; acima, em blocos retomáveis.</summary>
    public const int SingleRequestBytes = 4 * 1024 * 1024;
    private static readonly HttpMethod Patch = new("PATCH");

    private readonly HttpClient _http;
    private readonly Uri _apiBase;
    private readonly string _refreshToken;
    private readonly SyncStateStore? _resume;
    private readonly SemaphoreSlim _tokenLock = new(1, 1);
    private string? _accessToken;
    private DateTimeOffset _accessTokenExpiresAt;

    public VaultApiClient(Uri apiBase, string refreshToken, string version = "0", SyncStateStore? resume = null, HttpMessageHandler? handler = null)
    {
        _apiBase = apiBase;
        _refreshToken = refreshToken;
        _resume = resume;
        _http = handler is null ? new HttpClient(DefaultHandler()) : new HttpClient(handler, disposeHandler: false);
        _http.Timeout = Timeout.InfiniteTimeSpan; // cada chamada usa seu próprio CancellationToken
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("NexusVaultSync/" + version);
        _http.DefaultRequestHeaders.ExpectContinue = false;
    }

    private static HttpMessageHandler DefaultHandler()
    {
#if NETFRAMEWORK
        // O padrão é 2 conexões por servidor: um envio grande travaria todo o resto
        ServicePointManager.DefaultConnectionLimit = Math.Max(16, ServicePointManager.DefaultConnectionLimit);
#endif
        return new HttpClientHandler
        {
            AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
            AllowAutoRedirect = false, // o token nunca segue para outro endereço
            UseCookies = false,
            // Proxy da empresa com autenticação do Windows
            DefaultProxyCredentials = CredentialCache.DefaultCredentials,
        };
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
        var known = _accessToken;
        if (!forceRefresh && known is not null && DateTimeOffset.UtcNow < _accessTokenExpiresAt) return known;

        await _tokenLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            // Outra chamada já renovou enquanto esta esperava
            if (_accessToken is not null && _accessToken != known && DateTimeOffset.UtcNow < _accessTokenExpiresAt) return _accessToken;

            using var cts = WithTimeout(ct, TimeSpan.FromSeconds(30));
            using var res = await SendWithRetryAsync(
                () => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/auth/sync-devices/token"))
                {
                    Content = JsonBody(new() { ["refreshToken"] = _refreshToken }),
                },
                HttpCompletionOption.ResponseContentRead, cts.Token).ConfigureAwait(false);
            var body = await ReadJsonAsync(res).ConfigureAwait(false);
            if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);

            var token = body["accessToken"].AsString() ?? throw new VaultApiException(res.StatusCode, "INVALID_RESPONSE", "O servidor não devolveu o token de acesso.");
            DeviceId = body["deviceId"].AsString() ?? DeviceId;
            // Renova 2 min antes de expirar
            _accessTokenExpiresAt = DateTimeOffset.UtcNow.AddSeconds(Math.Max(60, (body["expiresIn"].AsLong() ?? 3600) - 120));
            _accessToken = token;
            return token;
        }
        finally
        {
            _tokenLock.Release();
        }
    }

    /// <summary>
    /// Envia de novo quando o servidor pede para esperar (429/503): numa carga
    /// inicial grande isso é normal, não é erro.
    /// </summary>
    private async Task<HttpResponseMessage> SendWithRetryAsync(Func<HttpRequestMessage> build, HttpCompletionOption completion, CancellationToken ct)
    {
        for (var attempt = 0; ; attempt++)
        {
            var res = await _http.SendAsync(build(), completion, ct).ConfigureAwait(false);
            if (res.StatusCode is not ((HttpStatusCode)429 or HttpStatusCode.ServiceUnavailable) || attempt >= 5) return res;
            var wait = res.Headers.RetryAfter?.Delta ?? TimeSpan.FromSeconds(Math.Pow(2, attempt));
            if (wait > TimeSpan.FromSeconds(60)) return res;
            res.Dispose();
            await Task.Delay(wait < TimeSpan.FromMilliseconds(200) ? TimeSpan.FromMilliseconds(200) : wait, ct).ConfigureAwait(false);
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
            var res = await SendWithRetryAsync(
                () =>
                {
                    var req = build();
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                    return req;
                },
                completion, ct).ConfigureAwait(false);
            if (res.StatusCode != HttpStatusCode.Unauthorized || attempt > 0) return res;
            var body = await ReadJsonAsync(res).ConfigureAwait(false);
            res.Dispose();
            // Token expirado: renova e tenta uma vez. Computador desconectado: a
            // renovação responde com o motivo completo.
        }
        throw new VaultApiException(HttpStatusCode.Unauthorized, "UNAUTHORIZED", "Não foi possível autenticar o computador.");
    }

    private async Task<JsonValue> CallAsync(Func<HttpRequestMessage> build, CancellationToken ct, TimeSpan? timeout = null)
    {
        using var cts = WithTimeout(ct, timeout ?? TimeSpan.FromSeconds(60));
        using var res = await SendAuthorizedAsync(build, cts.Token).ConfigureAwait(false);
        var body = await ReadJsonAsync(res).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);
        return body;
    }

    // ------------------------------------------------------------------
    // Mudanças
    // ------------------------------------------------------------------
    public async Task<ChangesPage> GetChangesAsync(string? cursor, int snapshotPage = 0, string? snapshotCursor = null, CancellationToken ct = default)
    {
        var query = cursor is null
            ? $"?snapshotPage={snapshotPage}" + (snapshotCursor is null ? "" : $"&snapshotCursor={Uri.EscapeDataString(snapshotCursor)}")
            : $"?cursor={Uri.EscapeDataString(cursor)}&limit=500";
        var body = await CallAsync(() => new HttpRequestMessage(HttpMethod.Get, Url($"/api/v1/storage/changes{query}")), ct, TimeSpan.FromSeconds(120))
            .ConfigureAwait(false);
        return new ChangesPage(
            body["cursor"].AsString() ?? "0",
            body["hasMore"].AsBool(),
            body["items"].Items().Select(RemoteItem.FromJson).ToList(),
            body["principal"].AsString(),
            body["snapshot"].AsBool(),
            (int?)body["nextSnapshotPage"].AsLong());
    }

    public async Task<IReadOnlyList<RemoteItem>> ListChildrenAsync(string? parentId, CancellationToken ct = default)
    {
        var body = await CallAsync(
            () => new HttpRequestMessage(HttpMethod.Get, Url($"/api/v1/storage/nodes?parentId={Uri.EscapeDataString(parentId ?? "null")}")), ct)
            .ConfigureAwait(false);
        return body["items"].Items().Select(RemoteItem.FromJson).ToList();
    }

    public async Task<(long UsedBytes, long QuotaBytes)?> GetQuotaAsync(CancellationToken ct = default)
    {
        var body = await CallAsync(() => new HttpRequestMessage(HttpMethod.Get, Url("/api/v1/storage/quota")), ct).ConfigureAwait(false);
        return body["usedBytes"].AsLong() is { } used && body["quotaBytes"].AsLong() is { } quota ? (used, quota) : null;
    }

    /// <summary>Conta ao painel como está este computador. Devolve a resposta do servidor.</summary>
    public Task<JsonValue> ReportStatusAsync(Dictionary<string, object?> status, CancellationToken ct = default) =>
        CallAsync(() => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/auth/sync-devices/status")) { Content = JsonBody(status) }, ct, TimeSpan.FromSeconds(30));

    /// <summary>Confirma que a cópia local foi apagada. Usa o token do computador, que já não troca por acesso.</summary>
    public Task ConfirmWipeAsync(CancellationToken ct = default) => TellAboutDeviceAsync("wiped", TimeSpan.FromSeconds(30), ct);

    /// <summary>A pessoa desconectou por aqui: o token deixa de valer e o computador sai da lista do portal.</summary>
    public Task DisconnectDeviceAsync(CancellationToken ct = default) => TellAboutDeviceAsync("disconnect", TimeSpan.FromSeconds(10), ct);

    private async Task TellAboutDeviceAsync(string action, TimeSpan timeout, CancellationToken ct)
    {
        using var cts = WithTimeout(ct, timeout);
        using var res = await SendWithRetryAsync(
            () => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/auth/sync-devices/" + action)) { Content = JsonBody(new() { ["refreshToken"] = _refreshToken }) },
            HttpCompletionOption.ResponseContentRead, cts.Token).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, await ReadJsonAsync(res).ConfigureAwait(false));
    }

    // ------------------------------------------------------------------
    // Download (ticket de uso único + GET em streaming)
    // ------------------------------------------------------------------
    public sealed class Download(Stream content, long length, string? sha256, HttpResponseMessage response) : IDisposable
    {
        public Stream Content { get; } = content;
        /// <summary>-1 se o servidor não informou.</summary>
        public long Length { get; } = length;
        /// <summary>Hash da versão pedida. Nulo se o servidor não sabe (ou é antigo).</summary>
        public string? Sha256 { get; } = sha256;
        /// <summary>Encerra a conexão: é o que interrompe uma leitura parada.</summary>
        public void Dispose() => response.Dispose();
    }

    /// <param name="version">
    /// Conteúdo exato desta versão, mesmo que alguém salve outra durante o download. Nulo: a atual.
    /// </param>
    public async Task<Download> OpenDownloadAsync(string nodeId, int? version, CancellationToken ct)
    {
        var request = new Dictionary<string, object?> { ["nodeIds"] = new[] { nodeId } };
        if (version is not null) request["version"] = version;
        var body = await CallAsync(() => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/storage/downloads")) { Content = JsonBody(request) }, ct)
            .ConfigureAwait(false);
        var path = body["downloadPath"].AsString();
        if (path is null || !path.StartsWith("/api/v1/storage/", StringComparison.Ordinal))
            throw new VaultApiException(HttpStatusCode.BadGateway, "INVALID_RESPONSE", "O servidor não preparou o download.");

        var res = await _http.SendAsync(new HttpRequestMessage(HttpMethod.Get, Url(path)), HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (res.StatusCode != HttpStatusCode.OK)
        {
            var reason = res.Headers.TryGetValues("x-nexus-download-error", out var v) ? v.FirstOrDefault() : null;
            res.Dispose();
            throw new VaultApiException(res.StatusCode, reason ?? "DOWNLOAD_FAILED", "O servidor não entregou o arquivo.");
        }
        var stream = await res.Content.ReadAsStreamAsync().ConfigureAwait(false);
        return new Download(stream, res.Content.Headers.ContentLength ?? -1, body["sha256"].AsString(), res);
    }

    // ------------------------------------------------------------------
    // Upload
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
        var sha256 = options.Sha256;
        byte[]? small = null;
        using (var fs = OpenShared(localPath))
        {
            size = fs.Length;
            if (size <= SingleRequestBytes)
            {
                small = new byte[size];
                if (await ReadFullyAsync(fs, small, (int)size, ct).ConfigureAwait(false) != size) throw new IOException("O arquivo mudou durante a leitura.");
            }
            else sha256 ??= await Compat.Sha256HexAsync(fs, ct).ConfigureAwait(false);
        }
        if (small is not null) return await UploadSmallAsync(parentId, fileName, small, options, progress, ct).ConfigureAwait(false);
        return await UploadChunkedAsync(parentId, fileName, localPath, size, sha256!, options, progress, ct).ConfigureAwait(false);
    }

    private async Task<RemoteItem> UploadSmallAsync(string? parentId, string fileName, byte[] data, UploadOptions options, IProgress<long>? progress, CancellationToken ct)
    {
        var body = await CallAsync(() =>
        {
            var form = new MultipartFormDataContent("nexus-" + Guid.NewGuid().ToString("N"));
            void Field(string name, string value)
            {
                var part = new ByteArrayContent(Encoding.UTF8.GetBytes(value));
                part.Headers.TryAddWithoutValidation("Content-Disposition", $"form-data; name=\"{name}\"");
                form.Add(part);
            }
            if (parentId is not null) Field("parentId", parentId);
            Field("fileName", fileName); // no corpo, não na URL: nome de arquivo não vai para log de acesso
            Field("conflictPolicy", "version");
            var file = new ByteArrayContent(data);
            file.Headers.TryAddWithoutValidation("Content-Disposition", "form-data; name=\"file\"; filename=\"conteudo\"");
            file.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            form.Add(file);
            var req = new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/storage/upload")) { Content = form };
            if (options.IfMatch is not null) req.Headers.TryAddWithoutValidation("If-Match", options.IfMatch);
            if (options.CreateOnly) req.Headers.TryAddWithoutValidation("If-None-Match", "*");
            return req;
        }, ct, TimeSpan.FromMinutes(5)).ConfigureAwait(false);
        progress?.Report(data.Length);
        var item = RemoteItem.FromJson(NodeOf(body));
        // O servidor calcula o próprio hash: confere que chegou o que saiu daqui
        if (item.Sha256 is not null && !string.Equals(item.Sha256, Compat.Sha256Hex(data), StringComparison.OrdinalIgnoreCase))
            throw new VaultApiException((HttpStatusCode)422, "CHECKSUM_MISMATCH", "O arquivo chegou diferente do original. Será enviado de novo.");
        return item;
    }

    private static JsonValue NodeOf(JsonValue body) => body["node"].IsObject ? body["node"] : body;

    private async Task<RemoteItem> UploadChunkedAsync(
        string? parentId, string fileName, string localPath, long size, string sha256, UploadOptions options, IProgress<long>? progress, CancellationToken ct)
    {
        // Mesmo destino e mesmo conteúdo: continua o envio que a queda de rede (ou o desligamento) interrompeu
        var resumeKey = $"{parentId}/{fileName}|{options.IfMatch ?? (options.CreateOnly ? "*" : "")}";
        long offset = 0;
        string? sessionId = null;
        if (_resume?.GetUpload(resumeKey) is { } saved)
        {
            if (saved.Sha256 == sha256 && saved.SizeBytes == size) (sessionId, offset) = await TryResumeAsync(saved.SessionId, ct).ConfigureAwait(false);
            if (sessionId is null) Forget(resumeKey);
        }
        if (sessionId is null)
        {
            var create = new Dictionary<string, object?>
            {
                ["parentId"] = parentId,
                ["fileName"] = fileName,
                ["sizeBytes"] = size,
                ["sha256"] = sha256,
                ["conflictPolicy"] = "version",
            };
            if (options.IfMatch is not null) create["ifMatch"] = options.IfMatch;
            if (options.CreateOnly) create["ifNoneMatch"] = "*";
            var session = await CallAsync(() => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/storage/upload-sessions")) { Content = JsonBody(create) }, ct)
                .ConfigureAwait(false);
            sessionId = session["sessionId"].AsString() ?? throw new VaultApiException(HttpStatusCode.BadGateway, "INVALID_RESPONSE", "O servidor não abriu o envio.");
            _resume?.SetUpload(resumeKey, new UploadResume(sessionId, sha256, size));
            _resume?.Save();
        }
        progress?.Report(offset);

        try
        {
            await SendChunksAsync(sessionId, localPath, size, offset, progress, ct).ConfigureAwait(false);
            var result = await CompleteAsync(sessionId, ct).ConfigureAwait(false);
            Forget(resumeKey);
            return RemoteItem.FromJson(NodeOf(result));
        }
        catch (VaultApiException ex) when (ex is not DeviceRevokedException)
        {
            // O servidor recusou este envio: guardar a sessão só repetiria a recusa
            Forget(resumeKey);
            await DiscardSessionAsync(sessionId).ConfigureAwait(false);
            throw;
        }
    }

    private void Forget(string resumeKey) => _resume?.SetUpload(resumeKey, null);

    private async Task<(string? SessionId, long Offset)> TryResumeAsync(string sessionId, CancellationToken ct)
    {
        try
        {
            var st = await CallAsync(() => new HttpRequestMessage(HttpMethod.Get, Url($"/api/v1/storage/upload-sessions/{sessionId}")), ct).ConfigureAwait(false);
            return st["status"].AsString() is "uploading" or "committing" or "completed" ? (sessionId, st["receivedBytes"].AsLong() ?? 0) : (null, 0);
        }
        catch (VaultApiException ex) when (ex.Status is HttpStatusCode.NotFound or HttpStatusCode.Gone)
        {
            return (null, 0); // expirou no servidor: começa de novo
        }
    }

    private async Task DiscardSessionAsync(string sessionId)
    {
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            using var _ = await SendAuthorizedAsync(() => new HttpRequestMessage(HttpMethod.Delete, Url($"/api/v1/storage/upload-sessions/{sessionId}")), cts.Token)
                .ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or VaultApiException)
        {
            // o servidor apaga sozinho em 24 h
        }
    }

    private async Task SendChunksAsync(string sessionId, string localPath, long size, long offset, IProgress<long>? progress, CancellationToken ct)
    {
        var buffer = new byte[Math.Min(ChunkSize, size)];
        using var fs = OpenShared(localPath);
        var failures = 0;
        while (offset < size)
        {
            fs.Position = offset;
            var read = await ReadFullyAsync(fs, buffer, (int)Math.Min(ChunkSize, size - offset), ct).ConfigureAwait(false);
            if (read == 0) throw new IOException("O arquivo encolheu durante o envio.");
            var start = offset;
            try
            {
                using var cts = WithTimeout(ct, TimeSpan.FromMinutes(10));
                using var res = await SendAuthorizedAsync(() =>
                {
                    var content = new ByteArrayContent(buffer, 0, read);
                    content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                    content.Headers.TryAddWithoutValidation("Content-Range", $"bytes {start}-{start + read - 1}/{size}");
                    return new HttpRequestMessage(HttpMethod.Put, Url($"/api/v1/storage/upload-sessions/{sessionId}")) { Content = content };
                }, cts.Token).ConfigureAwait(false);
                var put = await ReadJsonAsync(res).ConfigureAwait(false);
                // 416: o servidor diz de onde continuar
                if (!res.IsSuccessStatusCode && res.StatusCode != HttpStatusCode.RequestedRangeNotSatisfiable) throw ToException(res.StatusCode, put);
                offset = put["receivedBytes"].AsLong() ?? start + read;
                failures = 0;
                progress?.Report(offset);
            }
            catch (Exception ex) when ((ex is HttpRequestException || (ex is OperationCanceledException && !ct.IsCancellationRequested)) && ++failures <= 4)
            {
                // Rede oscilou no meio de um arquivo grande: o que já subiu continua valendo
                await Task.Delay(TimeSpan.FromSeconds(Math.Pow(2, failures)), ct).ConfigureAwait(false);
            }
        }
    }

    private async Task<JsonValue> CompleteAsync(string sessionId, CancellationToken ct)
    {
        using var res = await SendAuthorizedAsync(
            () => new HttpRequestMessage(HttpMethod.Post, Url($"/api/v1/storage/upload-sessions/{sessionId}/complete")) { Content = JsonBody([]) }, ct)
            .ConfigureAwait(false);
        var body = await ReadJsonAsync(res).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw ToException(res.StatusCode, body);
        if (res.StatusCode != HttpStatusCode.Accepted) return body;

        var delay = 250.0;
        while (true)
        {
            await Task.Delay(TimeSpan.FromMilliseconds(delay), ct).ConfigureAwait(false);
            delay = Math.Min(3000, delay * 1.5);
            var st = await CallAsync(() => new HttpRequestMessage(HttpMethod.Get, Url($"/api/v1/storage/upload-sessions/{sessionId}")), ct).ConfigureAwait(false);
            var status = st["status"].AsString();
            if (status == "completed") return st["result"];
            if (status == "uploading" && st["lastError"].IsObject)
                throw ToException((HttpStatusCode)(st["lastError"]["statusCode"].AsLong() ?? 500), st["lastError"]);
        }
    }

    // ------------------------------------------------------------------
    // Pastas, renomear/mover, excluir
    // ------------------------------------------------------------------
    public async Task<RemoteItem> CreateFolderAsync(string? parentId, string name, CancellationToken ct = default)
    {
        var body = await CallAsync(
            () => new HttpRequestMessage(HttpMethod.Post, Url("/api/v1/storage/folders"))
            {
                Content = JsonBody(new() { ["parentId"] = parentId, ["name"] = name, ["ensure"] = true }),
            }, ct).ConfigureAwait(false);
        return RemoteItem.FromJson(NodeOf(body));
    }

    public async Task<RemoteItem> RenameOrMoveAsync(string nodeId, string? newName, string? newParentId, bool moveToRoot, string? ifMatch, CancellationToken ct = default)
    {
        var payload = new Dictionary<string, object?>();
        if (newName is not null) payload["name"] = newName;
        if (newParentId is not null || moveToRoot) payload["parentId"] = newParentId;
        var body = await CallAsync(() =>
        {
            var req = new HttpRequestMessage(Patch, Url($"/api/v1/storage/nodes/{nodeId}")) { Content = JsonBody(payload) };
            if (ifMatch is not null) req.Headers.TryAddWithoutValidation("If-Match", ifMatch);
            return req;
        }, ct).ConfigureAwait(false);
        return RemoteItem.FromJson(NodeOf(body));
    }

    public async Task DeleteAsync(string nodeId, string? ifMatch, CancellationToken ct = default)
    {
        try
        {
            await CallAsync(() =>
            {
                var req = new HttpRequestMessage(HttpMethod.Delete, Url($"/api/v1/storage/nodes/{nodeId}"));
                if (ifMatch is not null) req.Headers.TryAddWithoutValidation("If-Match", ifMatch);
                return req;
            }, ct).ConfigureAwait(false);
        }
        catch (VaultApiException ex) when (ex.Status == HttpStatusCode.NotFound)
        {
            // já não existe
        }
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
            var n = await s.ReadAsync(buffer, total, count - total, ct).ConfigureAwait(false);
            if (n == 0) break;
            total += n;
        }
        return total;
    }

    private static StringContent JsonBody(Dictionary<string, object?> value) => new(Json.Write(value), Encoding.UTF8, "application/json");

    private static CancellationTokenSource WithTimeout(CancellationToken ct, TimeSpan timeout)
    {
        var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        return cts;
    }

    private static async Task<JsonValue> ReadJsonAsync(HttpResponseMessage res)
    {
        // Sempre UTF-8: o .NET Framework usaria ISO-8859-1 quando o charset não vem no cabeçalho
        var bytes = await res.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
        return Json.ParseOrEmpty(Encoding.UTF8.GetString(bytes));
    }

    private static VaultApiException ToException(HttpStatusCode status, JsonValue body)
    {
        var code = body["error"].AsString() ?? $"HTTP_{(int)status}";
        var message = body["message"].AsString() ?? code;
        if (code == "DEVICE_REVOKED") return new DeviceRevokedException(message, body["wipe"].AsBool());
        if (status == HttpStatusCode.Gone && code == "CURSOR_EXPIRED") return new CursorExpiredException(message, body["rolledBack"].AsBool());
        if (status == HttpStatusCode.PreconditionFailed)
            return new ConflictException(message, body["currentEtag"].AsString(), body["currentCtag"].AsString(), (int?)body["currentVersion"].AsLong());
        return new VaultApiException(status, code, message);
    }
}
