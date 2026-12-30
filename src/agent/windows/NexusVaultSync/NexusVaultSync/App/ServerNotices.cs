using System.Net.Http;
using System.Net.WebSockets;
using System.Text;
using NexusVaultSync.Core;

namespace NexusVaultSync.App;

/// <summary>
/// Ouve o servidor em tempo real. O aviso não diz o que mudou, só que mudou: quem
/// ouve pede o delta. Sem esta conexão tudo continua, com um pouco de atraso.
/// </summary>
internal sealed class ServerNotices(string server, VaultApiClient api, ISyncLog log, Action news, Action<DeviceRevokedException> revoked)
{
    private const int MaxMessage = 64 * 1024;
    private readonly Random _jitter = new();
    private CancellationTokenSource? _current;

    private volatile bool _connected;
    public bool Connected => _connected;

    /// <summary>A rede mudou: a conexão antiga pode estar morta sem ninguém saber.</summary>
    public void Reconnect()
    {
        try { Volatile.Read(ref _current)?.Cancel(); } catch (ObjectDisposedException) { /* já caiu */ }
    }

    public async Task RunAsync(CancellationToken stop)
    {
        var baseUri = new Uri(server);
        var address = new UriBuilder(baseUri) { Scheme = baseUri.Scheme == Uri.UriSchemeHttps ? "wss" : "ws", Path = "/ws/nexusdesk" };
        var delay = TimeSpan.FromSeconds(2);
        while (!stop.IsCancellationRequested)
        {
            using var connection = CancellationTokenSource.CreateLinkedTokenSource(stop);
            Volatile.Write(ref _current, connection);
            try
            {
                var token = await api.GetAccessTokenAsync(connection.Token).ConfigureAwait(false);
                address.Query = "client=nexus-vault-sync";
                using var ws = new ClientWebSocket();
                // No cabeçalho, não na URL: endereço vai para log de proxy
                ws.Options.SetRequestHeader("Authorization", "Bearer " + token);
                ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(30);
                using (var opening = CancellationTokenSource.CreateLinkedTokenSource(connection.Token))
                {
                    opening.CancelAfter(TimeSpan.FromSeconds(20));
                    await ws.ConnectAsync(address.Uri, opening.Token).ConfigureAwait(false);
                }
                _connected = true;
                delay = TimeSpan.FromSeconds(2);
                news(); // o que mudou enquanto não havia conexão
                await ReceiveAsync(ws, connection.Token).ConfigureAwait(false);
            }
            catch (DeviceRevokedException ex)
            {
                revoked(ex);
                return;
            }
            catch (Exception ex) when (ex is WebSocketException or HttpRequestException or VaultApiException or OperationCanceledException or IOException or InvalidOperationException)
            {
                if (stop.IsCancellationRequested) return;
                if (_connected) log.Info($"Avisos em tempo real interrompidos ({ex.Message}); reconectando.");
            }
            finally
            {
                // O servidor derruba a conexão de um computador desconectado: consultar esclarece
                if (_connected) news();
                _connected = false;
                Volatile.Write(ref _current, null);
            }
            double wait;
            lock (_jitter) wait = delay.TotalMilliseconds + _jitter.Next(0, 1000); // nem todos os PCs de uma vez
            try { await Task.Delay(TimeSpan.FromMilliseconds(wait), stop).ConfigureAwait(false); }
            catch (OperationCanceledException) { return; }
            delay = TimeSpan.FromSeconds(Math.Min(60, delay.TotalSeconds * 2));
        }
    }

    private async Task ReceiveAsync(ClientWebSocket ws, CancellationToken ct)
    {
        var buffer = new ArraySegment<byte>(new byte[16 * 1024]);
        using var message = new MemoryStream();
        while (ws.State == WebSocketState.Open)
        {
            var part = await ws.ReceiveAsync(buffer, ct).ConfigureAwait(false);
            if (part.MessageType == WebSocketMessageType.Close) return;
            if (message.Length + part.Count <= MaxMessage) message.Write(buffer.Array!, 0, part.Count);
            if (!part.EndOfMessage) continue;
            var name = Json.ParseOrEmpty(Encoding.UTF8.GetString(message.ToArray()))["event"].AsString();
            message.SetLength(0);
            if (name == "storage.changes") news();
            else if (name == "auth.rejected") throw new WebSocketException("o servidor recusou a conexão");
        }
    }
}
