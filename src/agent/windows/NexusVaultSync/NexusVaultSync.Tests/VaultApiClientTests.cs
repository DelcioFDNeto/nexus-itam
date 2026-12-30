using System.Net;
using System.Net.Http;
using System.Text;
using NexusVaultSync.Core;
using Xunit;

namespace NexusVaultSync.Tests;

/// <summary>Cliente HTTP contra um servidor de mentira que segue o contrato das sessões de envio.</summary>
public sealed class VaultApiClientTests : IDisposable
{
    private sealed class Server : HttpMessageHandler
    {
        public readonly List<string> Requests = [];
        public readonly List<string> Bodies = [];
        public MemoryStream Received = new();
        public bool SessionExists;
        public int FailChunkNumber = -1;
        public Exception? ChunkFailure;
        public Queue<HttpResponseMessage> Next = new();
        public Func<string, HttpResponseMessage?>? On;
        public int Tokens;
        private int _chunks;

        public static HttpResponseMessage Json(HttpStatusCode code, string body) => new(code) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
        {
            var line = $"{req.Method} {req.RequestUri!.PathAndQuery}";
            var body = req.Content is null ? [] : await req.Content.ReadAsByteArrayAsync();
            lock (Requests)
            {
                Requests.Add(line);
                Bodies.Add(Encoding.UTF8.GetString(body));
            }
            if (line == "POST /api/v1/auth/sync-devices/token")
            {
                if (On?.Invoke(line) is { } refused) return refused;
                return Json(HttpStatusCode.OK, $$"""{"accessToken":"t{{++Tokens}}","expiresIn":3600,"deviceId":"d1"}""");
            }
            if (Next.Count > 0) return Next.Dequeue();
            if (On?.Invoke(line) is { } custom) return custom;
            if (line == "POST /api/v1/storage/upload-sessions")
            {
                SessionExists = true;
                Received = new MemoryStream();
                return Json(HttpStatusCode.Created, """{"sessionId":"s1"}""");
            }
            if (line == "PUT /api/v1/storage/upload-sessions/s1")
            {
                if (++_chunks == FailChunkNumber && ChunkFailure is not null) throw ChunkFailure;
                Received.Write(body, 0, body.Length);
                return Json(HttpStatusCode.OK, $$"""{"receivedBytes":{{Received.Length}}}""");
            }
            if (line == "GET /api/v1/storage/upload-sessions/s1")
                return SessionExists ? Json(HttpStatusCode.OK, $$"""{"status":"uploading","receivedBytes":{{Received.Length}}}""") : Json(HttpStatusCode.NotFound, """{"error":"SESSION_NOT_FOUND"}""");
            if (line == "POST /api/v1/storage/upload-sessions/s1/complete")
                return Json(HttpStatusCode.OK, """{"node":{"id":"n1","name":"video.mp4","type":"file","ctag":"c1","effectiveAccess":"editor"}}""");
            if (line == "DELETE /api/v1/storage/upload-sessions/s1")
            {
                SessionExists = false;
                return new HttpResponseMessage(HttpStatusCode.NoContent);
            }
            return Json(HttpStatusCode.NotFound, """{"error":"NOT_FOUND","message":"rota"}""");
        }

        public int Count(string prefix) { lock (Requests) return Requests.Count(r => r.StartsWith(prefix, StringComparison.Ordinal)); }
    }

    private readonly string _dir = Path.Combine(Path.GetTempPath(), "nvs-api-" + Guid.NewGuid().ToString("N"));
    private readonly Server _server = new();
    private readonly SyncStateStore _state;
    private readonly VaultApiClient _client;

    public VaultApiClientTests()
    {
        Directory.CreateDirectory(_dir);
        _state = SyncStateStore.Load(Path.Combine(_dir, "state.json"));
        _client = NewClient();
    }

    private VaultApiClient NewClient() => new(new Uri("https://cofre.teste"), "nsd_teste", "1.0", _state, _server);

    public void Dispose()
    {
        _client.Dispose();
        Directory.Delete(_dir, true);
    }

    private string LocalFile(string name, int bytes)
    {
        var data = new byte[bytes];
        new Random(7).NextBytes(data);
        var path = Path.Combine(_dir, name);
        File.WriteAllBytes(path, data);
        return path;
    }

    [Fact]
    public async Task Arquivo_pequeno_vai_numa_requisicao_e_o_nome_nao_aparece_na_url()
    {
        var path = Path.Combine(_dir, "a.txt");
        File.WriteAllText(path, "oi");
        _server.On = l => l == "POST /api/v1/storage/upload"
            ? Server.Json(HttpStatusCode.Created, $$$"""{"node":{"id":"n9","name":"Demissão João.txt","type":"file","sha256Hash":"{{{Compat.Sha256Hex(Encoding.UTF8.GetBytes("oi"))}}}"}}""")
            : null;
        var item = await _client.UploadFileAsync("p1", "Demissão João.txt", path, new UploadOptions(CreateOnly: true));
        Assert.Equal("n9", item.Id);
        Assert.Equal(["POST /api/v1/auth/sync-devices/token", "POST /api/v1/storage/upload"], _server.Requests);
        Assert.Contains("Demissão João.txt", _server.Bodies[1]);
    }

    [Fact]
    public async Task Conteudo_que_chegou_diferente_e_recusado()
    {
        var path = Path.Combine(_dir, "a.txt");
        File.WriteAllText(path, "oi");
        _server.On = l => l == "POST /api/v1/storage/upload" ? Server.Json(HttpStatusCode.Created, """{"node":{"id":"n9","name":"a.txt","sha256Hash":"00ff"}}""") : null;
        var ex = await Assert.ThrowsAsync<VaultApiException>(() => _client.UploadFileAsync(null, "a.txt", path, new UploadOptions()));
        Assert.Equal("CHECKSUM_MISMATCH", ex.Code);
    }

    [Fact]
    public async Task Envio_grande_continua_de_onde_parou_depois_de_reiniciar()
    {
        var path = LocalFile("video.mp4", 20 * 1024 * 1024);
        using var stop = new CancellationTokenSource();
        _server.FailChunkNumber = 2;
        _server.ChunkFailure = new OperationCanceledException();
        var progress = new Progress(p => { if (p > 0) stop.Cancel(); });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => _client.UploadFileAsync(null, "video.mp4", path, new UploadOptions(CreateOnly: true), progress, stop.Token));
        Assert.Equal(8 * 1024 * 1024, _server.Received.Length);

        // Outro processo, com o estado lido do disco
        var reloaded = SyncStateStore.Load(Path.Combine(_dir, "state.json"));
        using var again = new VaultApiClient(new Uri("https://cofre.teste"), "nsd_teste", "1.0", reloaded, _server);
        await again.UploadFileAsync(null, "video.mp4", path, new UploadOptions(CreateOnly: true));

        Assert.Equal(1, _server.Count("POST /api/v1/storage/upload-sessions") - _server.Count("POST /api/v1/storage/upload-sessions/"));
        Assert.True(File.ReadAllBytes(path).SequenceEqual(_server.Received.ToArray()));
        Assert.Equal(0, _server.Count("DELETE"));
    }

    [Fact]
    public async Task Conteudo_mudou_desde_a_interrupcao_comeca_outra_sessao()
    {
        var path = LocalFile("video.mp4", 9 * 1024 * 1024);
        _state.SetUpload("/video.mp4|*", new UploadResume("s1", "hash-de-outro-conteudo", 9 * 1024 * 1024));
        _server.SessionExists = true;
        await _client.UploadFileAsync(null, "video.mp4", path, new UploadOptions(CreateOnly: true));
        Assert.Equal(0, _server.Count("GET /api/v1/storage/upload-sessions/s1"));
        Assert.True(File.ReadAllBytes(path).SequenceEqual(_server.Received.ToArray()));
        Assert.Null(_state.GetUpload("/video.mp4|*"));
    }

    [Fact]
    public async Task Envio_recusado_apaga_a_sessao_no_servidor()
    {
        var path = LocalFile("video.mp4", 5 * 1024 * 1024);
        _server.On = l => l.EndsWith("/complete", StringComparison.Ordinal)
            ? Server.Json(HttpStatusCode.PreconditionFailed, """{"error":"PRECONDITION_FAILED","message":"mudou","currentCtag":"\"c5.abc\"","currentVersion":5}""") : null;
        var ex = await Assert.ThrowsAsync<ConflictException>(() => _client.UploadFileAsync(null, "video.mp4", path, new UploadOptions(IfMatch: "c1")));
        Assert.Equal(5, ex.CurrentVersion);
        Assert.Equal(1, _server.Count("DELETE /api/v1/storage/upload-sessions/s1"));
        Assert.Null(_state.GetUpload("/video.mp4|c1"));
    }

    [Fact]
    public async Task Espera_e_repete_quando_o_servidor_pede_para_ir_mais_devagar()
    {
        var busy = Server.Json((HttpStatusCode)429, """{"error":"RATE_LIMITED"}""");
        busy.Headers.TryAddWithoutValidation("Retry-After", "0");
        _server.Next.Enqueue(busy);
        _server.Next.Enqueue(Server.Json(HttpStatusCode.OK, """{"cursor":"7","items":[],"hasMore":false}"""));
        var page = await _client.GetChangesAsync("5");
        Assert.Equal("7", page.Cursor);
    }

    [Fact]
    public async Task Token_vencido_e_renovado_uma_vez()
    {
        _server.Next.Enqueue(Server.Json(HttpStatusCode.Unauthorized, """{"error":"TOKEN_EXPIRED"}"""));
        _server.Next.Enqueue(Server.Json(HttpStatusCode.OK, """{"cursor":"7","items":[]}"""));
        await _client.GetChangesAsync("5");
        Assert.Equal(2, _server.Tokens);
    }

    [Fact]
    public async Task Varias_chamadas_ao_mesmo_tempo_pedem_um_token_so()
    {
        _server.On = l => l.StartsWith("GET /api/v1/storage/nodes", StringComparison.Ordinal) ? Server.Json(HttpStatusCode.OK, """{"items":[]}""") : null;
        await Task.WhenAll(Enumerable.Range(0, 10).Select(_ => _client.ListChildrenAsync("p")));
        Assert.Equal(1, _server.Tokens);
    }

    [Fact]
    public async Task Computador_desconectado_diz_se_e_para_apagar_a_copia_local()
    {
        _server.On = l => l == "POST /api/v1/auth/sync-devices/token" ? Server.Json(HttpStatusCode.Unauthorized, """{"error":"DEVICE_REVOKED","message":"Desconectado","wipe":true}""") : null;
        var ex = await Assert.ThrowsAsync<DeviceRevokedException>(() => _client.GetChangesAsync(null));
        Assert.True(ex.WipeRequested);
    }

    [Fact]
    public async Task Cursor_adiantado_em_relacao_ao_servidor_avisa_que_ele_foi_restaurado()
    {
        _server.Next.Enqueue(Server.Json(HttpStatusCode.Gone, """{"error":"CURSOR_EXPIRED","message":"x","rolledBack":true}"""));
        Assert.True((await Assert.ThrowsAsync<CursorExpiredException>(() => _client.GetChangesAsync("999"))).ServerRolledBack);
    }

    [Fact]
    public async Task Download_so_segue_caminho_do_proprio_cofre()
    {
        _server.On = l => l == "POST /api/v1/storage/downloads" ? Server.Json(HttpStatusCode.Created, """{"downloadPath":"https://malicioso.exemplo/x"}""") : null;
        await Assert.ThrowsAsync<VaultApiException>(() => _client.OpenDownloadAsync("n1", 3, CancellationToken.None));
        Assert.Equal(0, _server.Count("GET"));
    }

    private sealed class Progress(Action<long> action) : IProgress<long>
    {
        public void Report(long value) => action(value);
    }
}
