using System.Net;
using System.Net.Http;

namespace NexusVaultSync.Core;

/// <param name="RunAgainIn">Quando vale a pena rodar de novo mesmo sem novidade (arquivo ainda sendo gravado, nova tentativa…).</param>
public sealed record PassResult(TimeSpan? RunAgainIn);

/// <summary>
/// Motor de sincronização: aplica o delta do servidor na pasta local e envia o
/// que mudou localmente. Nunca apaga trabalho local não enviado: em conflito,
/// a versão local vira uma cópia "(conflito de PC …)" e sobe como arquivo novo.
///
/// O que a pessoa faz no Explorer (excluir, renomear, mover) é aceito na hora e
/// fica numa fila gravada em disco: funciona sem internet e sobrevive a
/// reinícios. Os envios correm fora das passadas: um arquivo de 5 GB não atrasa
/// o resto.
/// </summary>
public sealed class SyncEngine : IDisposable
{
    public const string ReasonServerRollback = "server_rollback";

    private static readonly TimeSpan[] RetryDelays =
    [
        TimeSpan.FromSeconds(15), TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(2),
        TimeSpan.FromMinutes(5), TimeSpan.FromMinutes(15), TimeSpan.FromMinutes(30),
    ];

    private readonly IVaultApi _api;
    private readonly ILocalFileSystem _fs;
    private readonly SyncStateStore _state;
    private readonly ISyncLog _log;
    private readonly string _machineName;
    private readonly Func<DateTimeOffset> _clock;
    private readonly SemaphoreSlim _passGate = new(1, 1);
    private readonly SemaphoreSlim _uploadSlots;

    // Pequenos mapas compartilhados entre passadas, envios e avisos do Explorer
    private readonly object _gate = new();
    private readonly Dictionary<string, Task> _uploads = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, SyncIssue> _issues = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, (int Attempts, DateTimeOffset Next, DateTime LastWriteUtc)> _retry = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _recheck = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, string> _parked = new(StringComparer.Ordinal);
    private readonly Dictionary<string, DateTimeOffset> _missingSince = new(StringComparer.Ordinal);
    private readonly Dictionary<string, int> _refusals = new(StringComparer.Ordinal);
    private DateTimeOffset? _again;
    private bool _fullPending;
    private bool _rescan;
    private bool _rolledBack;

    public SyncEngine(IVaultApi api, ILocalFileSystem fs, SyncStateStore state, ISyncLog log, string machineName, Func<DateTimeOffset>? clock = null, int parallelUploads = 3)
    {
        _api = api;
        _fs = fs;
        _state = state;
        _log = log;
        _machineName = machineName;
        _clock = clock ?? (() => DateTimeOffset.Now);
        _uploadSlots = new SemaphoreSlim(parallelUploads, parallelUploads);
    }

    /// <summary>Arquivo alterado há menos que isso ainda pode estar sendo gravado pelo programa.</summary>
    public TimeSpan SettleTime { get; set; } = TimeSpan.FromSeconds(2);

    /// <summary>
    /// Quanto esperar para contar uma exclusão ao servidor. Muitos programas
    /// "salvam" apagando o original e gravando outro no lugar.
    /// </summary>
    public TimeSpan DeleteGrace { get; set; } = TimeSpan.FromSeconds(3);

    /// <summary>"Nova pasta" espera a pessoa digitar o nome de verdade.</summary>
    public TimeSpan NewFolderGrace { get; set; } = TimeSpan.FromSeconds(20);

    public TransferTracker Transfers { get; } = new();
    public SyncStateStore State => _state;

    /// <summary>Um caminho precisa de atenção (envio terminou e o arquivo mudou, item voltou para a fila…).</summary>
    public event Action<string>? WorkAvailable;

    public IReadOnlyList<SyncIssue> Issues
    {
        get { lock (_gate) return _issues.Values.OrderByDescending(i => i.Since).ToList(); }
    }

    public int UploadsQueued
    {
        get { lock (_gate) return _uploads.Count; }
    }

    public void Dispose()
    {
        _passGate.Dispose();
        _uploadSlots.Dispose();
    }

    // ==================================================================
    // Passadas
    // ==================================================================

    /// <summary>Uma sincronização completa, até o último envio.</summary>
    public async Task SyncAsync(CancellationToken ct = default)
    {
        await PassAsync(null, ct).ConfigureAwait(false);
        await WaitForUploadsAsync().ConfigureAwait(false);
        _state.Save();
    }

    public async Task WaitForUploadsAsync()
    {
        while (true)
        {
            Task[] running;
            lock (_gate) running = _uploads.Values.ToArray();
            if (running.Length == 0) return;
            await Task.WhenAll(running).ConfigureAwait(false);
        }
    }

    /// <param name="dirtyPaths">
    /// Caminhos que mudaram aqui; vazio = só trocar novidades com o servidor;
    /// null = conferir a pasta inteira.
    /// </param>
    public async Task<PassResult> PassAsync(IReadOnlyCollection<string>? dirtyPaths, CancellationToken ct)
    {
        await _passGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!_fs.RootExists) throw new SyncRootMissingException();
            _rescan = false;
            lock (_gate)
            {
                _again = null;
                if (_fullPending) dirtyPaths = null;
                else if (dirtyPaths is not null && _recheck.Count > 0) dirtyPaths = dirtyPaths.Concat(_recheck).ToList();
                _fullPending = false;
                _recheck.Clear();
            }
            // Estado novo ou refeito: primeiro saber o que há na nuvem, para vincular em vez de duplicar
            if (_state.Cursor is null) await PullAsync(ct).ConfigureAwait(false);

            var scan = Collect(dirtyPaths);
            var waitingForParent = ReconcileLocal(scan);
            await FlushPendingAsync(ct).ConfigureAwait(false);
            await PushFoldersAsync(scan, ct).ConfigureAwait(false);
            foreach (var item in waitingForParent) TryRelocate(item);
            if (_state.PendingCount > 0) await FlushPendingAsync(ct).ConfigureAwait(false);

            await PullAsync(ct).ConfigureAwait(false);
            // O que o servidor recusou por estar desatualizado passa agora, com a etiqueta nova
            if (_state.PendingCount > 0) await FlushPendingAsync(ct).ConfigureAwait(false);

            // O delta mudou pastas de lugar: os caminhos lidos antes não valem mais
            if (_rescan) scan = Collect(null);
            QueueUploads(scan, ct);
            _state.Save();
            lock (_gate)
            {
                var wait = _again - _clock();
                return new PassResult(wait is null ? null : wait < TimeSpan.Zero ? TimeSpan.Zero : wait);
            }
        }
        catch
        {
            // Sem rede, pausa ou erro no meio: o que mudou aqui continua por conferir
            lock (_gate)
            {
                if (dirtyPaths is null) _fullPending = true;
                else _recheck.UnionWith(dirtyPaths);
            }
            throw;
        }
        finally
        {
            _passGate.Release();
        }
    }

    /// <summary>
    /// O aviso do Windows sobre este caminho pede uma passada? O próprio
    /// sincronizador mexe na pasta, e isso também gera avisos.
    /// </summary>
    public bool NeedsAttention(string relativePath)
    {
        if (LocalNames.IsIgnoredLocalFile(Path.GetFileName(relativePath))) return false;
        try
        {
            var known = _state.FindByRelativePath(relativePath);
            var item = _fs.Stat(relativePath);
            if (item is null) return known is not null;
            return known is null || !item.IsPlaceholder || (!item.IsFolder && !item.InSync);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return true;
        }
    }

    private void RunAgain(string? relativePath, DateTimeOffset at)
    {
        lock (_gate)
        {
            if (_again is null || at < _again) _again = at;
            if (relativePath is not null) _recheck.Add(relativePath);
        }
    }

    // ==================================================================
    // O que mudou neste computador
    // ==================================================================
    private sealed class LocalScan(bool full)
    {
        public bool Full { get; } = full;
        public List<LocalItem> Folders { get; } = [];
        public List<LocalItem> Files { get; } = [];
        public HashSet<string> Seen { get; } = new(StringComparer.OrdinalIgnoreCase);
        /// <summary>Caminhos avisados que não existem mais.</summary>
        public List<string> Gone { get; } = [];

        public void Add(LocalItem item)
        {
            if (!Seen.Add(item.RelativePath)) return;
            (item.IsFolder ? Folders : Files).Add(item);
        }
    }

    private static int Depth(string relativePath) => relativePath.Count(c => c == Path.DirectorySeparatorChar);

    private static bool IsInside(string path, string folder) =>
        path.Length > folder.Length && path[folder.Length] == Path.DirectorySeparatorChar && path.StartsWith(folder, StringComparison.OrdinalIgnoreCase);

    private LocalScan Collect(IReadOnlyCollection<string>? dirtyPaths)
    {
        var scan = new LocalScan(dirtyPaths is null);
        if (dirtyPaths is null)
        {
            foreach (var item in _fs.Enumerate()) scan.Add(item);
        }
        else
        {
            var walked = new List<string>();
            foreach (var path in dirtyPaths.Where(p => p.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(p => p.Length))
            {
                if (walked.Any(w => IsInside(path, w))) continue;
                LocalItem? item;
                try
                {
                    item = _fs.Stat(path);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    RunAgain(path, _clock() + RetryDelays[0]); // não deu para ler agora: não é o mesmo que ter sumido
                    continue;
                }
                if (item is null)
                {
                    scan.Gone.Add(path);
                    continue;
                }
                scan.Add(item);
                // Pasta que o estado não conhece (nova, ou trazida de fora): o Windows
                // avisa só dela, não do que veio dentro
                if (item.IsFolder && _state.FindByRelativePath(path) is null)
                {
                    walked.Add(path);
                    foreach (var child in _fs.Enumerate(path)) scan.Add(child);
                }
            }
        }
        scan.Folders.Sort((a, b) => Depth(a.RelativePath).CompareTo(Depth(b.RelativePath)));
        return scan;
    }

    /// <summary>
    /// Atualiza o estado com o que foi movido ou excluído sem passar pelos avisos
    /// do Explorer: com o sincronizador parado, por exemplo. Devolve os itens que
    /// estão dentro de pastas que ainda não existem na nuvem.
    /// </summary>
    private List<LocalItem> ReconcileLocal(LocalScan scan)
    {
        var waitingForParent = new List<LocalItem>();
        foreach (var item in scan.Folders.Concat(scan.Files))
        {
            if (!item.IsPlaceholder) continue;
            if (_state.FindByRelativePath(item.RelativePath) is not { } known)
            {
                if (!TryRelocate(item)) waitingForParent.Add(item);
                continue;
            }
            // Só mudou maiúscula/minúscula. Na varredura completa o nome vem do disco.
            var name = Path.GetFileName(item.RelativePath);
            if (scan.Full && !string.Equals(name, known.LocalName, StringComparison.Ordinal)) Relocate(known.NodeId, known.ParentId, name);
        }

        var suspects = new HashSet<string>(StringComparer.Ordinal);
        if (scan.Full)
        {
            var missing = MissingFrom(scan.Seen).ToList();
            DetectReplaced(scan, missing);
            foreach (var e in missing) suspects.Add(e.NodeId);
        }
        foreach (var path in scan.Gone)
        {
            ClearIssue(path);
            if (_state.FindByRelativePath(path) is { } e) suspects.Add(e.NodeId);
        }
        lock (_gate) suspects.UnionWith(_missingSince.Keys);
        ConfirmMissing(suspects);

        if (scan.Full)
        {
            // Problema de um arquivo que nem existe mais não é problema
            foreach (var issue in Issues) if (!scan.Seen.Contains(issue.RelativePath)) ClearIssue(issue.RelativePath);
        }
        return waitingForParent;
    }

    /// <summary>
    /// Placeholder num caminho que o estado não conhece: a identidade gravada nele
    /// diz de qual item é. Devolve false se a pasta onde ele está ainda não subiu.
    /// </summary>
    private bool TryRelocate(LocalItem item)
    {
        var rel = item.RelativePath;
        if (_state.FindByRelativePath(rel) is not null) return true; // a pasta dele foi recolocada antes
        string? id;
        try { id = _fs.NodeIdOf(rel); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return true; }
        if (id is null || _state.Get(id) is not { } entry) return true; // sem dono conhecido: segue como item novo

        var name = Path.GetFileName(rel);
        if (!item.IsFolder && LocalNames.IsSaveTemp(name))
        {
            lock (_gate) _parked[id] = rel;
            return true;
        }
        lock (_gate) _parked.Remove(id);
        var wasDeleted = entry.Pending == PendingOp.Delete;
        if (!wasDeleted && IsInPlace(id)) return true; // o original continua lá: este é uma cópia
        var parentRel = Path.GetDirectoryName(rel) ?? "";
        var parent = parentRel.Length > 0 ? _state.FindByRelativePath(parentRel) : null;
        if (parentRel.Length > 0 && parent is null)
        {
            // Está aqui, só que fora de alcance por enquanto: não é um item excluído
            lock (_gate) _parked[id] = rel;
            return false;
        }
        Relocate(id, parent?.NodeId, name);
        // Exclusão desfeita antes de ir para o servidor: o que havia dentro da pasta é relido
        if (wasDeleted && entry.IsFolder) _state.AddPendingRemote(new RemoteItem { Id = id, ResyncSubtree = true });
        _log.Info($"'{entry.LocalName}' está agora em '{rel}'.");
        return true;
    }

    private bool IsInPlace(string nodeId) => _state.RelativePath(nodeId) is { } expected && _fs.Exists(expected);

    /// <summary>
    /// Com o sincronizador parado, a pessoa apagou "A" e renomeou "B" para "A", ou
    /// trocou os nomes dos dois: o caminho é conhecido, mas o arquivo é outro. Só
    /// abre os arquivos em que isso é possível, pelo tamanho.
    /// </summary>
    private void DetectReplaced(LocalScan scan, List<SyncEntry> missing)
    {
        var missingSizes = new HashSet<long>(missing.Where(e => !e.IsFolder).Select(e => e.SizeBytes));
        var swapped = new List<(SyncEntry Displaced, SyncEntry Actual)>();
        foreach (var item in scan.Files)
        {
            if (!item.IsPlaceholder || _state.FindByRelativePath(item.RelativePath) is not { IsFolder: false } known) continue;
            if (item.InSync && item.SizeBytes == known.SizeBytes && !missingSizes.Contains(item.SizeBytes)) continue;
            string? id;
            try { id = _fs.NodeIdOf(item.RelativePath); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { continue; }
            if (id is not null && id != known.NodeId && _state.Get(id) is { IsFolder: false } actual) swapped.Add((known, actual));
        }
        if (swapped.Count == 0) return;
        var found = new HashSet<string>(swapped.Select(s => s.Actual.NodeId), StringComparer.Ordinal);
        foreach (var (displaced, actual) in swapped) Relocate(actual.NodeId, displaced.ParentId, displaced.LocalName);
        foreach (var (displaced, _) in swapped)
            if (!found.Contains(displaced.NodeId)) _state.MarkDeleted(displaced.NodeId, _clock() - DeleteGrace);
        missing.RemoveAll(e => found.Contains(e.NodeId));
        _log.Info($"{swapped.Count} arquivo(s) trocaram de lugar com a sincronização parada.");
    }

    /// <summary>O item está em outro lugar ou com outro nome aqui: anota e deixa na fila para o servidor.</summary>
    private void Relocate(string nodeId, string? parentId, string localName)
    {
        _state.Update(nodeId, cur =>
        {
            var renamed = !string.Equals(cur.LocalName, localName, StringComparison.Ordinal);
            var next = cur with
            {
                ParentId = parentId,
                LocalName = localName,
                Pending = PendingOp.Move,
                PendingName = renamed ? localName : cur.PendingName,
                PendingSince = cur.Pending == PendingOp.Move ? cur.PendingSince : _clock(),
            };
            // Voltou para onde o servidor já o tem: nada a contar
            var sameName = next.PendingName is null || string.Equals(next.PendingName, cur.RemoteName, StringComparison.Ordinal);
            return parentId == cur.RemoteParentId && sameName
                ? next with { Pending = PendingOp.None, PendingName = null, PendingSince = null }
                : next;
        });
    }

    private IEnumerable<SyncEntry> MissingFrom(HashSet<string> seen)
    {
        var queue = new Queue<(string? Id, string Path)>();
        queue.Enqueue((null, ""));
        while (queue.Count > 0)
        {
            var (id, path) = queue.Dequeue();
            foreach (var child in _state.Children(id))
            {
                var childPath = Combine(path, child.LocalName);
                if (!seen.Contains(childPath)) yield return child; // e tudo abaixo dele
                else if (child.IsFolder) queue.Enqueue((child.NodeId, childPath));
            }
        }
    }

    /// <summary>
    /// Itens que sumiram da pasta sem aviso. Espera um pouco (pode ser um programa
    /// no meio de um salvamento) e então trata como exclusão, com uma trava: um
    /// sumiço em massa nunca vira exclusão em massa na nuvem.
    /// </summary>
    private void ConfirmMissing(HashSet<string> suspects)
    {
        if (suspects.Count == 0) return;
        var now = _clock();
        var gone = new List<SyncEntry>();
        foreach (var id in suspects)
        {
            var entry = _state.Get(id);
            var rel = entry is null || entry.Pending == PendingOp.Delete ? null : _state.RelativePath(id);
            string? parkedAt;
            lock (_gate) _parked.TryGetValue(id, out parkedAt);
            if (rel is null || _fs.Exists(rel) || (parkedAt is not null && _fs.Exists(parkedAt)))
            {
                lock (_gate) _missingSince.Remove(id);
                continue;
            }
            DateTimeOffset since;
            lock (_gate) if (!_missingSince.TryGetValue(id, out since)) _missingSince[id] = since = now;
            if (now - since < DeleteGrace)
            {
                RunAgain(rel, since + DeleteGrace);
                continue;
            }
            gone.Add(entry!);
        }
        if (gone.Count == 0) return;
        lock (_gate) foreach (var e in gone) _missingSince.Remove(e.NodeId);

        var total = gone.Sum(e => 1 + Descendants(e.NodeId).Count());
        if (total > 50 && total > _state.Count * 0.3)
        {
            foreach (var e in gone) Recreate(e);
            _log.Notify("Itens restaurados",
                $"{total} itens sumiram da pasta enquanto a sincronização estava parada e voltaram da nuvem. Se era para excluir, exclua de novo.");
            return;
        }
        foreach (var e in gone)
        {
            if (e.CanDelete)
            {
                _state.MarkDeleted(e.NodeId, now - DeleteGrace);
                _log.Info($"'{e.LocalName}' foi excluído com a sincronização parada; a exclusão será enviada.");
                continue;
            }
            Recreate(e);
            _log.Notify("Item restaurado", $"'{e.LocalName}' voltou para a pasta: você não tem permissão para excluí-lo.");
        }
    }

    private void Recreate(SyncEntry entry)
    {
        try
        {
            _fs.CreatePlaceholder(ParentRelativePath(entry.ParentId), entry.LocalName, entry.ToRemote());
            foreach (var child in _state.Children(entry.NodeId)) Recreate(child);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            _log.Warn($"Não foi possível restaurar '{entry.LocalName}': {ex.Message}");
        }
    }

    // ==================================================================
    // Avisos do Explorer. Respondem na hora, sem esperar o servidor.
    // Devolvem false para o Windows recusar a operação.
    // ==================================================================
    public bool OnLocalDelete(string relativePath)
    {
        if (Unpark(relativePath)) return true; // o temporário de um salvamento
        var entry = _state.FindByRelativePath(relativePath);
        if (entry is null) return true; // nunca foi sincronizado
        if (!entry.CanDelete)
        {
            _log.Notify("Sem permissão", $"'{entry.LocalName}' não pode ser excluído: seu acesso não permite.");
            return false;
        }
        var count = _state.MarkDeleted(entry.NodeId, _clock());
        _state.Save();
        if (count >= 20) _log.Notify("Itens excluídos", $"{count} itens vão para a lixeira do cofre. Dá para restaurar pelo portal.");
        WorkAvailable?.Invoke(relativePath);
        return true;
    }

    public bool OnLocalRename(string fromRelativePath, string toRelativePath)
    {
        var entry = _state.FindByRelativePath(fromRelativePath);
        if (entry is null)
        {
            Unpark(fromRelativePath);
            return true;
        }
        var newName = Path.GetFileName(toRelativePath);
        if (!entry.IsFolder && LocalNames.IsSaveTemp(newName))
        {
            // Salvamento do Office: o original sai do lugar por um instante. O item
            // continua dono do nome; o arquivo que ocupar o lugar é a versão nova dele.
            lock (_gate) _parked[entry.NodeId] = toRelativePath;
            return true;
        }
        var newParentRel = Path.GetDirectoryName(toRelativePath) ?? "";
        if (!entry.IsFolder && entry.CanWrite && LocalNames.IsSaveBackup(entry.LocalName, newName)
            && string.Equals(newParentRel, Path.GetDirectoryName(fromRelativePath) ?? "", StringComparison.OrdinalIgnoreCase))
        {
            // Pode ser um salvamento (o arquivo novo já vem) ou a pessoa renomeando
            // mesmo: em alguns segundos dá para saber
            lock (_gate) _parked[entry.NodeId] = toRelativePath;
            RunAgain(toRelativePath, _clock() + DeleteGrace);
            WorkAvailable?.Invoke(fromRelativePath);
            return true;
        }
        var newParent = newParentRel.Length > 0 ? _state.FindByRelativePath(newParentRel) : null;
        var parentKnown = newParentRel.Length == 0 || newParent is not null;
        var parentChanged = !parentKnown || newParent?.NodeId != entry.ParentId;

        if (!entry.CanWrite || (parentChanged && !entry.CanDelete))
        {
            _log.Notify("Sem permissão", $"'{entry.LocalName}' não pode ser {(parentChanged ? "movido" : "renomeado")}: seu acesso não permite.");
            return false;
        }
        if (parentChanged && newParent is { CanWrite: false })
        {
            _log.Notify("Sem permissão", $"Você não pode gravar na pasta '{newParent.LocalName}'.");
            return false;
        }
        // Pasta de destino recém-criada, que ainda não subiu: a próxima passada cria
        // a pasta e reconhece o item pela identidade gravada nele
        if (parentKnown)
        {
            if (_state.FindByRelativePath(toRelativePath) is { } replaced && replaced.NodeId != entry.NodeId)
                _state.MarkDeleted(replaced.NodeId, _clock());
            Relocate(entry.NodeId, newParent?.NodeId, newName);
            _state.Save();
        }
        else
        {
            lock (_gate) _parked[entry.NodeId] = toRelativePath;
        }
        WorkAvailable?.Invoke(fromRelativePath);
        WorkAvailable?.Invoke(toRelativePath);
        return true;
    }

    private bool Unpark(string relativePath)
    {
        lock (_gate)
        {
            var id = _parked.FirstOrDefault(p => string.Equals(p.Value, relativePath, StringComparison.OrdinalIgnoreCase)).Key;
            return id is not null && _parked.Remove(id);
        }
    }

    // ==================================================================
    // Fila de saída: renomeações, movimentos e exclusões
    // ==================================================================
    private async Task FlushPendingAsync(CancellationToken ct)
    {
        // Tirar da pasta antes de excluir a pasta; excluir antes de repetir o que
        // esbarrou no nome do excluído
        var blocked = await FlushMovesAsync(ct).ConfigureAwait(false);
        await FlushDeletesAsync(ct).ConfigureAwait(false);
        // O limite é só para um servidor que recuse sempre não prender a passada aqui
        for (var round = blocked.Count * 3; blocked.Count > 0 && round > 0; round--)
        {
            var left = await FlushMovesAsync(ct).ConfigureAwait(false);
            if (left.Count >= blocked.Count && !await UnblockNameAsync(left[0], ct).ConfigureAwait(false)) return;
            blocked = left;
        }
    }

    /// <summary>Conta quantas vezes seguidas o servidor recusou a mesma operação.</summary>
    private int Refused(string nodeId)
    {
        lock (_gate)
        {
            _refusals.TryGetValue(nodeId, out var n);
            return _refusals[nodeId] = n + 1;
        }
    }

    private int Refusals(string nodeId)
    {
        lock (_gate) return _refusals.TryGetValue(nodeId, out var n) ? n : 0;
    }

    private void Accepted(string nodeId)
    {
        lock (_gate) _refusals.Remove(nodeId);
    }

    /// <summary>Devolve os que esbarraram num nome já usado na nuvem.</summary>
    private async Task<List<SyncEntry>> FlushMovesAsync(CancellationToken ct)
    {
        var blocked = new List<SyncEntry>();
        foreach (var e in _state.PendingEntries().Where(p => p.Pending == PendingOp.Move))
        {
            ct.ThrowIfCancellationRequested();
            var parentChanged = e.ParentId != e.RemoteParentId;
            var newName = e.PendingName is not null && !string.Equals(e.PendingName, e.RemoteName, StringComparison.Ordinal) ? e.PendingName : null;
            if (!parentChanged && newName is null)
            {
                _state.Update(e.NodeId, cur => cur with { Pending = PendingOp.None, PendingName = null, PendingSince = null });
                continue;
            }
            // Renomear não sobrescreve conteúdo: se a etiqueta teima em não bater, segue sem ela
            var ifMatch = Refusals(e.NodeId) >= 3 ? null : e.Etag;
            try
            {
                var updated = await _api.RenameOrMoveAsync(e.NodeId, newName, parentChanged ? e.ParentId : null, parentChanged && e.ParentId is null, ifMatch, ct)
                    .ConfigureAwait(false);
                _state.Update(e.NodeId, cur =>
                {
                    var next = cur.WithRemote(updated);
                    // Renomeado de novo enquanto a resposta não chegava: continua na fila
                    return cur.Pending == PendingOp.Move && cur.ParentId == e.ParentId && cur.PendingName == e.PendingName
                        ? next with { Pending = PendingOp.None, PendingName = null, PendingSince = null }
                        : next;
                });
                Accepted(e.NodeId);
                var path = _state.RelativePath(e.NodeId) ?? e.LocalName;
                ClearIssue(path);
                _log.Activity(ActivityKind.Renamed, path);
            }
            catch (DeviceRevokedException)
            {
                throw;
            }
            catch (ConflictException)
            {
                Refused(e.NodeId); // mudou na nuvem: a leitura do delta decide
            }
            catch (VaultApiException ex) when (ex.Status == HttpStatusCode.Conflict)
            {
                blocked.Add(e);
            }
            catch (VaultApiException ex) when (ex.Status == HttpStatusCode.NotFound && ex.Code != "PARENT_NOT_FOUND")
            {
                DeleteLocal(e.NodeId, null); // excluído na nuvem
            }
            catch (VaultApiException ex) when ((int)ex.Status == 423)
            {
                var path = _state.RelativePath(e.NodeId) ?? e.LocalName;
                AddIssue(path, "locked", "Em uso por outra pessoa", ex.Message);
                RunAgain(null, _clock() + TimeSpan.FromMinutes(1));
            }
            catch (VaultApiException ex) when ((int)ex.Status is >= 400 and < 500 && (int)ex.Status != 429)
            {
                PutBack(e, ex.Message);
            }
        }
        return blocked;
    }

    /// <summary>O servidor não aceitou a mudança: o item volta para onde a nuvem o tem.</summary>
    private void PutBack(SyncEntry e, string reason)
    {
        var from = _state.RelativePath(e.NodeId);
        try
        {
            var parentRel = ParentRelativePath(e.RemoteParentId);
            var name = FreeLocalName(e.RemoteParentId, parentRel, LocalNames.ToLocal(e.RemoteName), e.IsFolder, e.NodeId);
            var to = Combine(parentRel, name);
            if (from is not null && !string.Equals(from, to, StringComparison.Ordinal) && _fs.Exists(from)) _fs.Move(from, to);
            _state.Update(e.NodeId, cur => cur with
            {
                ParentId = e.RemoteParentId, LocalName = name, Pending = PendingOp.None, PendingName = null, PendingSince = null,
            });
            _rescan |= e.IsFolder;
            _log.Notify("Não foi possível renomear ou mover", $"'{e.LocalName}' voltou para o lugar de antes: {reason}");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            _log.Warn($"'{e.LocalName}' não voltou para o lugar de antes: {ex.Message}");
        }
    }

    /// <summary>
    /// O nome desejado já está em uso na nuvem. Troca de nomes (A vira B e B vira
    /// A): libera um deles com um nome de passagem. Senão, escolhe outro nome aqui.
    /// </summary>
    private async Task<bool> UnblockNameAsync(SyncEntry e, CancellationToken ct)
    {
        var target = e.PendingName ?? e.RemoteName;
        var holder = _state.PendingEntries().FirstOrDefault(o =>
            o.NodeId != e.NodeId && o.Pending == PendingOp.Move && o.RemoteParentId == e.ParentId
            && string.Equals(o.RemoteName, target, StringComparison.OrdinalIgnoreCase));
        try
        {
            if (holder is not null)
            {
                var (stem, ext) = LocalNames.SplitExtension(holder.RemoteName);
                var passing = $"{stem} ~{Guid.NewGuid().ToString("N").Substring(0, 6)}{ext}";
                var moved = await _api.RenameOrMoveAsync(holder.NodeId, passing, null, false, null, ct).ConfigureAwait(false);
                _state.Update(holder.NodeId, cur => cur.WithRemote(moved) with { PendingName = cur.PendingName ?? cur.LocalName });
                return true;
            }
            var rel = _state.RelativePath(e.NodeId);
            if (rel is null || !_fs.Exists(rel)) return false;
            var parentRel = ParentRelativePath(e.ParentId);
            var desired = LocalNames.ToLocal(target);
            var name = LocalNames.Unique(desired, n => string.Equals(n, desired, StringComparison.OrdinalIgnoreCase) || IsTaken(e.ParentId, parentRel, n, e.NodeId), e.IsFolder);
            _fs.Move(rel, Combine(parentRel, name));
            Relocate(e.NodeId, e.ParentId, name);
            _log.Notify("Nome já usado", $"Já havia '{target}' na nuvem. O item deste computador ficou como '{name}'.");
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException || (ex is VaultApiException && ex is not DeviceRevokedException))
        {
            _log.Warn($"Não foi possível liberar o nome '{target}': {ex.Message}");
            RunAgain(null, _clock() + RetryDelays[1]);
            return false;
        }
    }

    private async Task FlushDeletesAsync(CancellationToken ct)
    {
        var now = _clock();
        var due = new List<SyncEntry>();
        foreach (var e in _state.PendingEntries().Where(p => p.Pending == PendingOp.Delete))
        {
            if (WasReplaced(e)) continue;
            var at = (e.PendingSince ?? now) + DeleteGrace;
            // Relógio atrasado depois do registro: não espera uma data que não chega
            if (at > now && at - now <= DeleteGrace) RunAgain(null, at);
            else due.Add(e);
        }
        await Compat.ForEachParallelAsync(due, 4, async e =>
        {
            try
            {
                await _api.DeleteAsync(e.NodeId, e.Etag, ct).ConfigureAwait(false);
                _state.RemoveSubtree(e.NodeId);
                Accepted(e.NodeId);
                _log.Activity(ActivityKind.Deleted, PathOfDeleted(e));
            }
            catch (ConflictException) when (Refused(e.NodeId) < 3)
            {
                // Alguém alterou depois: a leitura do delta traz o item de volta
            }
            catch (VaultApiException ex) when (ex is not DeviceRevokedException && (ex is ConflictException || ((int)ex.Status is >= 400 and < 500 && (int)ex.Status != 429)))
            {
                Accepted(e.NodeId);
                await RestoreAsync(e, ex.Message, ct).ConfigureAwait(false);
            }
        }).ConfigureAwait(false);
    }

    private string PathOfDeleted(SyncEntry e)
    {
        var parent = e.ParentId is null ? "" : _state.RelativePath(e.ParentId);
        return parent is null ? e.LocalName : Combine(parent, e.LocalName);
    }

    /// <summary>
    /// "Apagou" e logo apareceu outro arquivo no mesmo lugar: foi um salvamento, e
    /// o arquivo novo é a próxima versão do mesmo item (mantém histórico e links).
    /// </summary>
    private bool WasReplaced(SyncEntry e)
    {
        if (e.ParentId is not null && _state.RelativePath(e.ParentId) is null) return false;
        var rel = PathOfDeleted(e);
        if (_state.FindByRelativePath(rel) is not null) return false;
        LocalItem? now;
        try { now = _fs.Stat(rel); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
        if (now is null || now.IsFolder != e.IsFolder) return false;
        if (e.IsFolder)
        {
            // Outra pasta com o mesmo nome é outra pasta. A mesma: o Windows não chegou a excluir
            // (algo aberto lá dentro); o que saiu do estado junto com ela é relido.
            if (_fs.NodeIdOf(rel) != e.NodeId) return false;
            _state.Upsert(e with { Pending = PendingOp.None, PendingSince = null });
            _state.AddPendingRemote(new RemoteItem { Id = e.NodeId, ResyncSubtree = true });
            return true;
        }
        try
        {
            if (now.IsPlaceholder && _fs.NodeIdOf(rel) is { } id && id != e.NodeId)
            {
                if (_state.Get(id) is not null && !IsInPlace(id)) return false; // outro item, movido para cá
                _fs.Detach(rel); // cópia de segurança de outro arquivo: aqui só importa o conteúdo
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            RunAgain(rel, _clock() + DeleteGrace); // em uso: decide depois, sem excluir nada
            return true;
        }
        _state.Upsert(e with { Pending = PendingOp.None, PendingSince = null });
        RunAgain(rel, _clock());
        return true;
    }

    /// <summary>O servidor não deixou excluir: o item volta para a pasta como está na nuvem.</summary>
    private async Task RestoreAsync(SyncEntry e, string reason, CancellationToken ct)
    {
        var siblings = await _api.ListChildrenAsync(e.RemoteParentId, ct).ConfigureAwait(false);
        _state.RemoveSubtree(e.NodeId);
        var item = siblings.FirstOrDefault(i => i.Id == e.NodeId);
        if (item is null) return;
        await ApplyRemoteAsync([item], ct).ConfigureAwait(false);
        if (item.IsFolder) await ResyncSubtreeAsync(item.Id, ct).ConfigureAwait(false);
        _log.Notify("Não foi possível excluir", $"'{e.LocalName}' voltou para a pasta: {reason}");
    }

    // ==================================================================
    // Servidor -> local
    // ==================================================================
    private async Task PullAsync(CancellationToken ct)
    {
        // Primeiro o que ficou pendente na passada anterior (ex.: arquivo aberto no Excel)
        var pending = _state.TakePendingRemote();
        if (pending.Count > 0)
        {
            try
            {
                await ApplyRemoteAsync(pending, ct).ConfigureAwait(false);
            }
            catch
            {
                foreach (var item in pending) _state.AddPendingRemote(item);
                throw;
            }
        }

        if (_state.Cursor is null)
        {
            await FullSnapshotAsync("no_access", ct).ConfigureAwait(false);
            return;
        }
        while (true)
        {
            ChangesPage page;
            try
            {
                page = await _api.GetChangesAsync(_state.Cursor, ct: ct).ConfigureAwait(false);
            }
            catch (CursorExpiredException ex)
            {
                _log.Info(ex.ServerRolledBack
                    ? "O servidor voltou a um ponto anterior: conferindo tudo e reenviando o que só existe aqui."
                    : "Cursor expirado: refazendo a sincronização completa.");
                await FullSnapshotAsync(ex.ServerRolledBack ? ReasonServerRollback : "no_access", ct).ConfigureAwait(false);
                return;
            }
            if (page.Principal is not null && _state.Principal is not null && page.Principal != _state.Principal)
            {
                _log.Info("Permissões da conta mudaram: refazendo a sincronização completa.");
                await FullSnapshotAsync("no_access", ct).ConfigureAwait(false);
                return;
            }
            await ApplyRemoteAsync(page.Items, ct).ConfigureAwait(false);
            _state.Cursor = page.Cursor;
            _state.Principal = page.Principal ?? _state.Principal;
            _state.Save();
            if (!page.HasMore) break;
        }
    }

    private async Task FullSnapshotAsync(string reasonForMissing, CancellationToken ct)
    {
        var all = new List<RemoteItem>();
        string? snapshotCursor = null;
        string? principal = null;
        var pageNo = 0;
        while (true)
        {
            var page = await _api.GetChangesAsync(null, pageNo, snapshotCursor, ct).ConfigureAwait(false);
            snapshotCursor ??= page.Cursor;
            principal = page.Principal ?? principal;
            all.AddRange(page.Items);
            if (!page.HasMore || page.NextSnapshotPage is null) break;
            pageNo = page.NextSnapshotPage.Value;
        }
        // O que o estado conhece e o retrato não trouxe deixou de existir para esta conta
        var present = new HashSet<string>(all.Select(i => i.Id), StringComparer.Ordinal);
        var vanished = _state.All().Where(e => !present.Contains(e.NodeId)).Select(e => RemoteItem.Gone(e.NodeId, reasonForMissing));
        _rolledBack = reasonForMissing == ReasonServerRollback;
        try
        {
            await ApplyRemoteAsync(all.Concat(vanished).ToList(), ct).ConfigureAwait(false);
        }
        finally
        {
            _rolledBack = false;
        }
        _state.Cursor = snapshotCursor;
        _state.Principal = principal;
        _state.Save();
    }

    private async Task ApplyRemoteAsync(IReadOnlyCollection<RemoteItem> items, CancellationToken ct)
    {
        _state.DropPendingRemote(new HashSet<string>(items.Select(i => i.Id), StringComparer.Ordinal));
        foreach (var op in DeltaPlanner.Plan(_state, items))
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                switch (op)
                {
                    case CreateLocalOp c: CreateLocal(c.Item); break;
                    case MoveLocalOp m: MoveLocal(m.Item); break;
                    case DeleteLocalOp d: DeleteLocal(d.Id, d.Reason); break;
                    case UpdateContentOp u: UpdateContent(u.Item); break;
                    case UpdateMetadataOp md: UpdateMetadata(md.Item); break;
                    case ResyncSubtreeOp r: await ResyncSubtreeAsync(r.Id, ct).ConfigureAwait(false); break;
                    case OrphanOp o:
                        _log.Info($"'{o.Item.Name}' está visível, mas a pasta acima dele não: não há onde colocá-lo localmente.");
                        break;
                }
            }
            catch (Exception ex) when (ex is not (OperationCanceledException or HttpRequestException or DeviceRevokedException))
            {
                _log.Warn($"Falha ao aplicar {op.GetType().Name} em {op.NodeId}: {ex.Message}. Nova tentativa na próxima passada.");
                var retry = op switch
                {
                    CreateLocalOp c => c.Item,
                    MoveLocalOp m => m.Item,
                    UpdateContentOp u => u.Item,
                    UpdateMetadataOp md => md.Item,
                    DeleteLocalOp d => RemoteItem.Gone(d.Id, d.Reason ?? "retry"),
                    ResyncSubtreeOp r => new RemoteItem { Id = r.Id, ResyncSubtree = true },
                    _ => null,
                };
                if (retry is not null) _state.AddPendingRemote(retry);
                RunAgain(null, _clock() + RetryDelays[0]);
            }
        }
    }

    private string ParentRelativePath(string? parentId) =>
        parentId is null ? "" : _state.RelativePath(parentId) ?? throw new InvalidOperationException("Pasta-mãe desconhecida.");

    private static string Combine(string parent, string name) => parent.Length == 0 ? name : Path.Combine(parent, name);

    /// <summary>Nome em uso por outro item do cofre ou por um arquivo do usuário ainda não enviado.</summary>
    private bool IsTaken(string? parentId, string parentRel, string name, string? exceptNodeId)
    {
        if (_state.FindChild(parentId, name) is { } sibling && sibling.NodeId != exceptNodeId) return true;
        var rel = Combine(parentRel, name);
        return _fs.Exists(rel) && _state.FindByRelativePath(rel)?.NodeId != exceptNodeId || (exceptNodeId is null && _fs.Exists(rel));
    }

    private string FreeLocalName(string? parentId, string parentRel, string desired, bool isFolder, string? exceptNodeId = null) =>
        LocalNames.Unique(desired, n => IsTaken(parentId, parentRel, n, exceptNodeId), isFolder);

    private void CreateLocal(RemoteItem item)
    {
        // Excluído aqui, mas alterado na nuvem depois: a alteração vale mais
        if (_state.Get(item.Id) is not null) _state.RemoveSubtree(item.Id);
        var parentRel = ParentRelativePath(item.ParentId);
        var desired = LocalNames.ToLocal(item.Name);
        if (TryAdoptLocal(item, parentRel, desired)) return;
        var localName = FreeLocalName(item.ParentId, parentRel, desired, item.IsFolder);
        _fs.CreatePlaceholder(parentRel, localName, item);
        _state.Upsert(SyncEntry.From(item, localName));
    }

    /// <summary>
    /// O item já existe aqui sem estar no estado: resposta de envio perdida
    /// (o servidor gravou, o cliente não soube), estado refeito ou pasta criada
    /// dos dois lados. Se é o mesmo conteúdo, vincula em vez de duplicar.
    /// </summary>
    private bool TryAdoptLocal(RemoteItem item, string parentRel, string localName)
    {
        var rel = Combine(parentRel, localName);
        if (_state.FindByRelativePath(rel) is not null) return false;
        var local = _fs.Stat(rel);
        if (local is null || local.IsFolder != item.IsFolder) return false;

        if (item.IsFolder || SameContent(rel, local, item)) _fs.MarkInSync(rel, item);
        // Placeholder de antes, sem alteração local: atualiza para a versão da nuvem
        else if (!local.IsPlaceholder || !local.InSync || _fs.RefreshContent(rel, item) != RefreshOutcome.Updated) return false;
        _state.Upsert(SyncEntry.From(item, localName));
        _log.Info($"'{rel}' já existia neste computador; vinculado ao item do cofre.");
        return true;
    }

    /// <summary>O conteúdo que está no disco é o mesmo da nuvem.</summary>
    private bool SameContent(string relativePath, LocalItem local, RemoteItem item) =>
        !local.IsPartial && item.Sha256 is not null && local.SizeBytes == item.SizeBytes
        && string.Equals(_fs.ComputeSha256(relativePath), item.Sha256, StringComparison.OrdinalIgnoreCase);

    private void MoveLocal(RemoteItem item)
    {
        var entry = _state.Get(item.Id)!;
        var fromRel = _state.RelativePath(item.Id);
        var parentRel = ParentRelativePath(item.ParentId);
        var localName = string.Equals(entry.RemoteName, item.Name, StringComparison.Ordinal) && entry.ParentId == item.ParentId && entry.PendingName is null
            ? entry.LocalName
            : FreeLocalName(item.ParentId, parentRel, LocalNames.ToLocal(item.Name), item.IsFolder, exceptNodeId: item.Id);
        var toRel = Combine(parentRel, localName);
        if (fromRel is null || !_fs.Exists(fromRel))
        {
            // Sumiu localmente: recria a partir do servidor (com o que havia dentro, se for pasta)
            var known = Descendants(item.Id).Select(d => d.ToRemote()).ToList();
            _state.RemoveSubtree(item.Id);
            _fs.CreatePlaceholder(parentRel, localName, item);
            _state.Upsert(SyncEntry.From(item, localName));
            foreach (var child in known) CreateLocal(child);
            return;
        }
        if (!string.Equals(fromRel, toRel, StringComparison.Ordinal))
        {
            _fs.Move(fromRel, toRel);
            _rescan |= item.IsFolder;
            _log.Activity(ActivityKind.Received, toRel);
        }
        // Renomeado aqui e lá: vale o da nuvem. O conteúdo novo, se houver, vem no UpdateContent.
        var keep = item with { Ctag = entry.Ctag, SizeBytes = entry.SizeBytes, Sha256 = entry.Sha256, Version = entry.Version };
        _state.Update(item.Id, cur => cur.Pending == PendingOp.Delete
            ? cur.WithRemote(keep) // excluído neste instante pela pessoa: a exclusão segue
            : cur.WithRemote(keep) with
            {
                ParentId = item.ParentId, LocalName = localName, Pending = PendingOp.None, PendingName = null, PendingSince = null,
            });
    }

    private void DeleteLocal(string nodeId, string? reason)
    {
        var entry = _state.Get(nodeId);
        if (entry is null) return;
        var rel = entry.Pending == PendingOp.Delete ? null : _state.RelativePath(nodeId);
        if (rel is not null && _fs.Exists(rel))
        {
            if (reason == ReasonServerRollback && KeepLocalCopy(entry, rel)) return;
            var clean = _fs.Delete(rel, entry.IsFolder);
            if (!clean)
            {
                _rescan = true;
                _log.Notify(
                    "Item removido no servidor",
                    $"'{entry.LocalName}' foi removido da nuvem, mas tinha alterações deste computador. As alterações foram mantidas e serão enviadas de novo.");
            }
            else _log.Activity(ActivityKind.Removed, rel);
        }
        _state.RemoveSubtree(nodeId);
    }

    /// <summary>
    /// O servidor foi restaurado de um backup e perdeu o item. Se o conteúdo está
    /// aqui, esta pode ser a única cópia: fica, e sobe de novo como item novo.
    /// </summary>
    private bool KeepLocalCopy(SyncEntry entry, string rel)
    {
        if (entry.IsFolder)
        {
            if (!_fs.Enumerate(rel).Any()) return false;
        }
        else if (_fs.Stat(rel) is not { IsPartial: false }) return false;
        _state.RemoveSubtree(entry.NodeId);
        _rescan = true;
        return true;
    }

    private void UpdateContent(RemoteItem item)
    {
        var entry = _state.Get(item.Id);
        if (entry is null) return;
        if (entry.Pending == PendingOp.Delete)
        {
            // Excluído aqui neste instante: decide na próxima leitura, já com a exclusão à vista
            _state.AddPendingRemote(item);
            RunAgain(null, _clock());
            return;
        }
        var rel = _state.RelativePath(item.Id);
        if (rel is null) return;
        var local = _fs.Stat(rel);
        // Foi este computador que enviou esse conteúdo (e a resposta ainda não chegou, ou se perdeu)
        if (local is not null && !(local.IsPlaceholder && local.InSync) && SameContent(rel, local, item))
        {
            _fs.MarkInSync(rel, item);
            UpdateMetadata(item);
            return;
        }
        // Servidor restaurado de um backup: a versão daqui é mais nova que a de lá
        if (_rolledBack && local is { IsPartial: false } && entry.Version > item.Version)
        {
            KeepAsConflict(entry, rel, item, "voltou a uma versão anterior na nuvem");
            UpdateMetadata(item);
            return;
        }
        var outcome = _fs.RefreshContent(rel, item);
        if (outcome == RefreshOutcome.LocallyModified)
        {
            // Os dois lados mudaram: a versão local vira cópia de conflito. Renomear é
            // atômico: se o resto falhar, a nova tentativa não cria outra cópia.
            KeepAsConflict(entry, rel, item, "foi alterado aqui e na nuvem");
        }
        else if (outcome == RefreshOutcome.Missing)
        {
            string? parkedAt;
            lock (_gate) _parked.TryGetValue(item.Id, out parkedAt);
            if (parkedAt is not null && _fs.Exists(parkedAt))
            {
                // No meio de um salvamento. O estado continua na versão que o programa
                // abriu: quando o arquivo voltar, a diferença aparece como conflito em
                // vez de passar por cima do que veio da nuvem.
                _state.AddPendingRemote(item);
                RunAgain(null, _clock() + RetryDelays[1]);
                return;
            }
            _fs.CreatePlaceholder(ParentRelativePath(entry.ParentId), entry.LocalName, item);
        }
        else _log.Activity(ActivityKind.Received, rel);
        UpdateMetadata(item);
    }

    /// <summary>A versão local sai como "(conflito de PC …)" e sobe como arquivo novo; o nome original recebe a da nuvem.</summary>
    private void KeepAsConflict(SyncEntry entry, string rel, RemoteItem cloudVersion, string what)
    {
        var parentRel = Path.GetDirectoryName(rel) ?? "";
        var conflictName = FreeLocalName(entry.ParentId, parentRel, LocalNames.ConflictCopy(entry.LocalName, _machineName, _clock()), false);
        var conflictRel = Combine(parentRel, conflictName);
        // Sem a identidade do item: senão a cópia pareceria o original renomeado
        _fs.Detach(rel);
        _fs.Move(rel, conflictRel);
        _fs.CreatePlaceholder(parentRel, entry.LocalName, cloudVersion);
        RunAgain(conflictRel, _clock() + SettleTime);
        _log.Activity(ActivityKind.Conflict, conflictRel);
        _log.Notify("Conflito de edição", $"'{entry.LocalName}' {what}. A versão deste computador foi salva como '{conflictName}'.");
    }

    private void UpdateMetadata(RemoteItem item)
    {
        var before = _state.Get(item.Id);
        var after = _state.Update(item.Id, cur => cur.WithRemote(item));
        if (before is null || after is null || before.CanWrite == after.CanWrite) return;
        if (_state.RelativePath(item.Id) is not { } rel || !_fs.Exists(rel)) return;
        _fs.ApplyAccess(rel, item);
        // Ganhou permissão: o que estava parado por isso pode subir
        if (after.CanWrite) RetryIssues();
    }

    private async Task ResyncSubtreeAsync(string folderId, CancellationToken ct)
    {
        var queue = new Queue<string>();
        queue.Enqueue(folderId);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var collected = new List<RemoteItem>();
        while (queue.Count > 0)
        {
            var id = queue.Dequeue();
            if (!seen.Add(id)) continue;
            var children = await _api.ListChildrenAsync(id, ct).ConfigureAwait(false);
            collected.AddRange(children);
            foreach (var c in children.Where(c => c.IsFolder)) queue.Enqueue(c.Id);
        }
        // Filhos que o estado tinha e o servidor não listou sumiram
        var present = new HashSet<string>(collected.Select(c => c.Id), StringComparer.Ordinal);
        var stale = Descendants(folderId).Where(e => !present.Contains(e.NodeId)).Select(e => RemoteItem.Gone(e.NodeId, "no_access"));
        await ApplyRemoteAsync(collected.Concat(stale).ToList(), ct).ConfigureAwait(false);
    }

    private IEnumerable<SyncEntry> Descendants(string folderId)
    {
        var queue = new Queue<string>();
        queue.Enqueue(folderId);
        while (queue.Count > 0)
        {
            foreach (var child in _state.Children(queue.Dequeue()))
            {
                yield return child;
                if (child.IsFolder) queue.Enqueue(child.NodeId);
            }
        }
    }

    // ==================================================================
    // Local -> servidor: pastas novas
    // ==================================================================
    private async Task PushFoldersAsync(LocalScan scan, CancellationToken ct)
    {
        foreach (var local in scan.Folders)
        {
            ct.ThrowIfCancellationRequested();
            var rel = local.RelativePath;
            try
            {
                if (_state.FindByRelativePath(rel) is { } known)
                {
                    if (!local.IsPlaceholder && known.IsFolder) _fs.MarkInSync(rel, known.ToRemote());
                    continue;
                }
                var name = Path.GetFileName(rel);
                var parentRel = Path.GetDirectoryName(rel) ?? "";
                var parent = parentRel.Length > 0 ? _state.FindByRelativePath(parentRel) : null;
                if (parentRel.Length > 0 && parent is null) continue; // a de cima ainda não subiu
                if (!ReadyToRetry(local)) continue;
                if (parent is { CanWrite: false })
                {
                    AddIssue(rel, "permission", "Sem permissão", $"'{name}' não foi enviada: você não pode gravar na pasta '{parent.LocalName}'.");
                    Failed(local, permanent: true);
                    continue;
                }
                var age = _clock().UtcDateTime - local.LastWriteUtc;
                if (LocalNames.IsDefaultNewFolder(name) && age >= TimeSpan.Zero && age < NewFolderGrace && !_fs.Enumerate(rel).Any())
                {
                    RunAgain(rel, _clock() + (NewFolderGrace - age));
                    continue;
                }
                var folder = await _api.CreateFolderAsync(parent?.NodeId, name, ct).ConfigureAwait(false);
                // Ainda é a pasta anterior de mesmo nome, com a exclusão (ou a mudança) na fila
                if (_state.Get(folder.Id) is not null)
                {
                    RunAgain(rel, _clock() + DeleteGrace);
                    continue;
                }
                if (!_fs.Exists(rel)) continue; // renomeada ou apagada nesse meio-tempo
                _fs.MarkInSync(rel, folder);
                _state.Upsert(SyncEntry.From(folder, name));
                Succeeded(rel);
                _log.Activity(ActivityKind.Uploaded, rel);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException || (ex is VaultApiException && ex is not DeviceRevokedException))
            {
                Failed(local, ex);
            }
        }
    }

    // ==================================================================
    // Local -> servidor: arquivos (fora da passada, em paralelo)
    // ==================================================================
    private void QueueUploads(LocalScan scan, CancellationToken ct)
    {
        foreach (var local in scan.Files)
        {
            var rel = local.RelativePath;
            var name = Path.GetFileName(rel);
            if (LocalNames.IsIgnoredLocalFile(name)) continue;
            var entry = _state.FindByRelativePath(rel);
            if (entry is { IsFolder: true }) continue;
            if (entry is not null && local.IsPlaceholder && local.InSync)
            {
                Succeeded(rel);
                continue;
            }
            try
            {
                if (local.IsPlaceholder && local.IsPartial)
                {
                    // O conteúdo nunca esteve (inteiro) aqui, então não há edição a enviar
                    if (entry is not null) _fs.MarkInSync(rel, entry.ToRemote());
                    // Sobra de um item que não existe mais, ou que está no lugar certo. Se o
                    // item é conhecido e só está fora do lugar (pasta nova que ainda não subiu),
                    // apagar aqui viraria uma exclusão na nuvem.
                    else if (local.InSync && _fs.NodeIdOf(rel) is { } id && (_state.Get(id) is null || IsInPlace(id))) _fs.Delete(rel, isFolder: false);
                    continue;
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                Failed(local, ex);
                continue;
            }
            var settle = LocalNames.IsSaveTemp(name) ? TimeSpan.FromMinutes(1) : SettleTime;
            if (!IsSettled(local, settle))
            {
                RunAgain(rel, _clock() + settle);
                continue;
            }
            if (!ReadyToRetry(local)) continue;
            lock (_gate)
            {
                // Já está subindo: no fim, o envio confere se o arquivo mudou
                if (_uploads.ContainsKey(rel)) continue;
                _uploads[rel] = Task.Run(() => UploadOneAsync(rel, ct), CancellationToken.None);
            }
        }
    }

    /// <summary>
    /// Data no futuro (relógio da câmera errado, arquivo extraído de um ZIP) não é
    /// "acabou de ser gravado": sem isto o arquivo nunca subiria.
    /// </summary>
    private bool IsSettled(LocalItem local, TimeSpan settle) => (_clock().UtcDateTime - local.LastWriteUtc).Duration() >= settle;

    private async Task UploadOneAsync(string rel, CancellationToken ct)
    {
        try
        {
            await _uploadSlots.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                await UploadCoreAsync(rel, ct).ConfigureAwait(false);
            }
            finally
            {
                _uploadSlots.Release();
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            RunAgain(rel, _clock()); // pausa: continua de onde parou
        }
        catch (DeviceRevokedException)
        {
            RunAgain(rel, _clock()); // a próxima passada recebe a mesma resposta e encerra
        }
        catch (Exception ex)
        {
            LocalItem? local = null;
            try { local = _fs.Stat(rel); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* fica sem a data */ }
            Failed(local ?? new LocalItem(rel, false, false, false, 0, default), ex);
        }
        finally
        {
            bool more;
            lock (_gate)
            {
                _uploads.Remove(rel);
                more = _again <= _clock() + SettleTime; // algo ficou para já: arquivo que mudou no meio, cópia de conflito
            }
            if (more || NeedsAttention(rel)) WorkAvailable?.Invoke(rel);
        }
    }

    private async Task UploadCoreAsync(string rel, CancellationToken ct)
    {
        // Entre entrar na fila e chegar a vez, tudo pode ter mudado
        var local = _fs.Stat(rel);
        var entry = _state.FindByRelativePath(rel);
        if (local is null || local.IsFolder || !IsSettled(local, SettleTime)) return;
        if (entry is not null && local.IsPlaceholder && local.InSync) return;

        if (entry is null) await UploadNewAsync(local, ct).ConfigureAwait(false);
        else await UploadChangedAsync(local, entry, ct).ConfigureAwait(false);
    }

    private async Task UploadNewAsync(LocalItem local, CancellationToken ct)
    {
        var rel = local.RelativePath;
        var name = Path.GetFileName(rel);
        var parentRel = Path.GetDirectoryName(rel) ?? "";
        var parent = parentRel.Length > 0 ? _state.FindByRelativePath(parentRel) : null;
        if (parentRel.Length > 0 && parent is null) return; // a pasta ainda não subiu
        // Apagado e gravado de novo no mesmo lugar neste instante: é a versão nova do item
        if (_state.PendingEntries().FirstOrDefault(p => p.Pending == PendingOp.Delete && p.ParentId == parent?.NodeId
                && string.Equals(p.LocalName, name, StringComparison.OrdinalIgnoreCase)) is { } deleted && WasReplaced(deleted)) return;
        if (parent is { CanWrite: false })
        {
            AddIssue(rel, "permission", "Sem permissão", $"'{name}' não foi enviado: você não pode gravar na pasta '{parent.LocalName}'.");
            Failed(local, permanent: true);
            return;
        }
        RemoteItem uploaded;
        using (var transfer = Transfers.Start(rel, upload: true, local.SizeBytes))
        {
            try
            {
                uploaded = await _api.UploadFileAsync(parent?.NodeId, name, _fs.FullPath(rel), new UploadOptions(CreateOnly: true), transfer, ct).ConfigureAwait(false);
            }
            catch (ConflictException ex)
            {
                await ResolveNewNameTakenAsync(local, parent, ex, ct).ConfigureAwait(false);
                return;
            }
        }
        await _passGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            // O delta pode ter chegado antes da resposta e já ter vinculado o arquivo
            if (_state.Get(uploaded.Id) is null) _state.Upsert(SyncEntry.From(uploaded, name));
            else _state.Update(uploaded.Id, cur => cur.WithRemote(uploaded));
            MarkUploaded(local, uploaded);
            _state.Save();
        }
        finally
        {
            _passGate.Release();
        }
        Succeeded(rel);
        _log.Activity(ActivityKind.Uploaded, rel);
    }

    /// <summary>Já existe na nuvem um arquivo com esse nome, criado em outro lugar.</summary>
    private async Task ResolveNewNameTakenAsync(LocalItem local, SyncEntry? parent, ConflictException conflict, CancellationToken ct)
    {
        var rel = local.RelativePath;
        await _passGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_state.FindByRelativePath(rel) is not null || !_fs.Exists(rel)) return; // a passada já resolveu
            // Mesmo conteúdo: é o nosso próprio envio, cuja resposta se perdeu. O delta vincula.
            if (IsSameContentTag(conflict.CurrentCtag, _fs.ComputeSha256(rel)) && Refused(rel) < 3)
            {
                RunAgain(rel, _clock());
                return;
            }
            Accepted(rel);
            var name = Path.GetFileName(rel);
            var parentRel = Path.GetDirectoryName(rel) ?? "";
            var conflictName = FreeLocalName(parent?.NodeId, parentRel, LocalNames.ConflictCopy(name, _machineName, _clock()), false);
            var conflictRel = Combine(parentRel, conflictName);
            _fs.Move(rel, conflictRel);
            RunAgain(conflictRel, _clock());
            _log.Activity(ActivityKind.Conflict, conflictRel);
            _log.Notify("Conflito de nome", $"Já havia '{name}' na nuvem. O arquivo deste computador será enviado como '{conflictName}'.");
            WorkAvailable?.Invoke(conflictRel);
        }
        finally
        {
            _passGate.Release();
        }
    }

    /// <summary>cTag = "c&lt;versão&gt;.&lt;início do SHA-256&gt;".</summary>
    private static bool IsSameContentTag(string? ctag, string sha256)
    {
        var hash = ctag?.Trim('"').Split('.').LastOrDefault();
        return hash is { Length: >= 8 } && sha256.StartsWith(hash, StringComparison.OrdinalIgnoreCase);
    }

    private async Task UploadChangedAsync(LocalItem local, SyncEntry entry, CancellationToken ct)
    {
        var rel = local.RelativePath;
        var sha = _fs.ComputeSha256(rel);
        // "Não sincronizado" sem mudança real de conteúdo (ex.: só metadados): não cria versão nova
        if (entry.Sha256 is not null && string.Equals(sha, entry.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            await _passGate.WaitAsync(ct).ConfigureAwait(false);
            try { MarkUploaded(local, entry.ToRemote()); }
            finally { _passGate.Release(); }
            Succeeded(rel);
            return;
        }
        if (!entry.CanWrite)
        {
            AddIssue(rel, "permission", "Sem permissão", $"As alterações em '{entry.LocalName}' não foram enviadas: seu acesso é só de leitura.");
            Failed(local, permanent: true);
            return;
        }
        RemoteItem uploaded;
        using (var transfer = Transfers.Start(rel, upload: true, local.SizeBytes))
        {
            try
            {
                uploaded = await _api.UploadFileAsync(entry.RemoteParentId, entry.RemoteName, _fs.FullPath(rel), new UploadOptions(IfMatch: entry.Ctag, Sha256: sha), transfer, ct)
                    .ConfigureAwait(false);
            }
            catch (ConflictException ex)
            {
                await ResolveChangedElsewhereAsync(entry, sha, ex, ct).ConfigureAwait(false);
                return;
            }
        }
        await _passGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            // Só o lado do servidor: a pessoa pode ter renomeado ou excluído durante o envio
            _state.Update(entry.NodeId, cur => cur.WithRemote(uploaded));
            MarkUploaded(local, uploaded);
            _state.Save();
        }
        finally
        {
            _passGate.Release();
        }
        Succeeded(rel);
        _log.Activity(ActivityKind.Updated, rel);
    }

    /// <summary>O arquivo mudou na nuvem enquanto era editado aqui.</summary>
    private async Task ResolveChangedElsewhereAsync(SyncEntry sent, string localSha, ConflictException conflict, CancellationToken ct)
    {
        await _passGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var now = _state.Get(sent.NodeId);
            var rel = now is null || now.Pending == PendingOp.Delete ? null : _state.RelativePath(sent.NodeId);
            // Uma passada já tratou, o item foi renomeado/excluído na nuvem (não há versão
            // atual nesse caminho) ou o conteúdo de lá já é este (resposta que se perdeu):
            // tenta de novo com o estado atualizado
            if (rel is null || !_fs.Exists(rel) || conflict.CurrentCtag is null || IsSameContentTag(conflict.CurrentCtag, localSha)
                || now!.Ctag != sent.Ctag || now.RemoteName != sent.RemoteName || now.RemoteParentId != sent.RemoteParentId)
            {
                if (rel is not null) RunAgain(rel, _clock());
                return;
            }
            // O original volta como placeholder; a leitura do delta traz a versão nova
            KeepAsConflict(now, rel, now.ToRemote(), "mudou na nuvem enquanto era editado aqui");
        }
        finally
        {
            _passGate.Release();
        }
    }

    /// <summary>
    /// Só marca "sincronizado" se o arquivo não mudou enquanto subia; senão a
    /// gravação nova ficaria marcada como enviada e poderia ser descartada.
    /// </summary>
    private void MarkUploaded(LocalItem sent, RemoteItem uploaded)
    {
        var rel = _state.Get(uploaded.Id) is { Pending: not PendingOp.Delete } ? _state.RelativePath(uploaded.Id) : null;
        if (rel is null || !_fs.Exists(rel) || _fs.MarkInSync(rel, uploaded, sent)) return;
        _log.Info($"'{rel}' mudou durante o envio; será enviado de novo.");
        RunAgain(rel, _clock() + SettleTime);
    }

    // ==================================================================
    // Problemas e novas tentativas
    // ==================================================================
    private bool ReadyToRetry(LocalItem local)
    {
        lock (_gate)
        {
            if (!_retry.TryGetValue(local.RelativePath, out var r)) return true;
            // O arquivo mudou desde a falha: vale tentar já
            if (local.LastWriteUtc != r.LastWriteUtc || _clock() >= r.Next) return true;
            if (_again is null || r.Next < _again) _again = r.Next;
            _recheck.Add(local.RelativePath);
            return false;
        }
    }

    private int Failed(LocalItem local, bool permanent)
    {
        lock (_gate)
        {
            _retry.TryGetValue(local.RelativePath, out var r);
            var attempts = r.Attempts + 1;
            var delay = permanent ? RetryDelays[^1] : RetryDelays[Math.Min(attempts, RetryDelays.Length) - 1];
            var next = _clock() + delay;
            _retry[local.RelativePath] = (attempts, next, local.LastWriteUtc);
            _recheck.Add(local.RelativePath);
            if (_again is null || next < _again) _again = next;
            return attempts;
        }
    }

    private void Failed(LocalItem local, Exception ex)
    {
        var rel = local.RelativePath;
        var name = Path.GetFileName(rel);
        _log.Warn($"Falha ao enviar '{rel}': {ex.Message}");
        switch (ex)
        {
            case VaultApiException api:
                var (kind, title, permanent) = ((int)api.Status, api.Code) switch
                {
                    (403, _) => ("permission", "Sem permissão", true),
                    (413, "QUOTA_EXCEEDED") => ("quota", "Cofre sem espaço", true),
                    (413, _) => ("too_large", "Arquivo grande demais", true),
                    (415, _) => ("blocked_type", "Tipo de arquivo não permitido", true),
                    (423, _) => ("locked", "Em uso por outra pessoa", false),
                    (>= 500, _) or (429, _) or (422, _) => ("server", "Falha no servidor", false),
                    _ => ("rejected", "Não foi possível enviar", true),
                };
                var tries = Failed(local, permanent);
                // Falha passageira do servidor só vira problema se insistir
                if (kind != "server" || tries >= 3) AddIssue(rel, kind, title, $"'{name}': {api.Message}");
                break;
            case IOException or UnauthorizedAccessException:
                if (Failed(local, permanent: false) >= 3) AddIssue(rel, "in_use", "Arquivo em uso", $"'{name}' está aberto em outro programa e será enviado quando for fechado.");
                break;
            default:
                Failed(local, permanent: false); // rede: o arquivo não tem culpa
                break;
        }
    }

    private void Succeeded(string rel)
    {
        lock (_gate) _retry.Remove(rel);
        ClearIssue(rel);
    }

    /// <summary>Avisa a pessoa uma vez; enquanto o problema for o mesmo, só fica na lista.</summary>
    private void AddIssue(string rel, string kind, string title, string message)
    {
        lock (_gate)
        {
            var known = _issues.TryGetValue(rel, out var old) && old.Kind == kind;
            _issues[rel] = new SyncIssue(rel, kind, message, known ? old!.Since : _clock());
            if (known) return;
        }
        _log.Notify(title, message);
    }

    private void ClearIssue(string rel)
    {
        lock (_gate) _issues.Remove(rel);
    }

    /// <summary>Tenta de novo tudo o que está com problema, sem esperar o prazo.</summary>
    public void RetryIssues()
    {
        lock (_gate)
        {
            foreach (var rel in _issues.Keys) _recheck.Add(rel);
            _recheck.UnionWith(_retry.Keys);
            _retry.Clear();
            if (_recheck.Count > 0) _again = _clock();
        }
    }
}
