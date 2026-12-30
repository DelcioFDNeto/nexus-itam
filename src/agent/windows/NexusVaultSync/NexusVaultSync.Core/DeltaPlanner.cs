namespace NexusVaultSync.Core;

public abstract record SyncOp(string NodeId);
public sealed record CreateLocalOp(RemoteItem Item) : SyncOp(Item.Id);
public sealed record MoveLocalOp(RemoteItem Item) : SyncOp(Item.Id);
public sealed record DeleteLocalOp(string Id, string? Reason = null) : SyncOp(Id);
public sealed record UpdateContentOp(RemoteItem Item) : SyncOp(Item.Id);
public sealed record UpdateMetadataOp(RemoteItem Item) : SyncOp(Item.Id);
public sealed record ResyncSubtreeOp(string Id) : SyncOp(Id);
/// <summary>Visível, mas a pasta-mãe não é: não há onde colocá-lo localmente.</summary>
public sealed record OrphanOp(RemoteItem Item) : SyncOp(Item.Id);

/// <summary>
/// Transforma um lote de itens remotos em operações locais, na ordem segura:
/// criações (pais antes dos filhos), movimentos, exclusões, conteúdo, metadados.
/// Mover antes de excluir evita apagar um arquivo que só saiu da pasta apagada.
/// </summary>
public static class DeltaPlanner
{
    public static IReadOnlyList<SyncOp> Plan(SyncStateStore state, IEnumerable<RemoteItem> batch)
    {
        // Mesmo item várias vezes no lote: vale a última
        var latest = new Dictionary<string, RemoteItem>(StringComparer.Ordinal);
        var resync = new List<string>();
        foreach (var item in batch)
        {
            if (item.ResyncSubtree)
            {
                resync.Add(item.Id);
                continue;
            }
            latest[item.Id] = item;
        }

        var creates = new List<RemoteItem>();
        var moves = new List<RemoteItem>();
        var deletes = new Dictionary<string, DeleteLocalOp>(StringComparer.Ordinal);
        var contents = new List<SyncOp>();
        var metadata = new List<SyncOp>();

        foreach (var item in latest.Values)
        {
            var known = state.Get(item.Id);
            if (item.Deleted)
            {
                if (known is not null) deletes[item.Id] = new DeleteLocalOp(item.Id, item.DeletedReason);
                continue;
            }
            if (known is null)
            {
                creates.Add(item);
                continue;
            }
            if (known.Pending == PendingOp.Delete)
            {
                // Excluído aqui e ainda não enviado. Se ninguém mexeu, a exclusão segue;
                // se mudou na nuvem depois, a mudança vale mais: o item volta.
                if (string.Equals(known.Etag, item.Etag, StringComparison.Ordinal)) continue;
                creates.Add(item);
                if (item.IsFolder) resync.Add(item.Id); // o que havia dentro saiu do estado junto com ela
                continue;
            }
            // Compara com a última posição conhecida NO SERVIDOR: uma renomeação
            // feita aqui e ainda na fila não pode ser desfeita por um delta alheio.
            var moved = !string.Equals(known.RemoteParentId, item.ParentId, StringComparison.Ordinal)
                || !string.Equals(known.RemoteName, item.Name, StringComparison.Ordinal);
            if (moved) moves.Add(item);
            var contentChanged = !item.IsFolder
                && (!string.Equals(known.Ctag, item.Ctag, StringComparison.Ordinal) || known.SizeBytes != item.SizeBytes);
            if (contentChanged) contents.Add(new UpdateContentOp(item));
            else if (!moved) metadata.Add(new UpdateMetadataOp(item));
        }

        // Pais antes dos filhos: um item entra quando o pai já existe (no estado
        // ou criado antes neste mesmo lote). O que sobra não tem onde ficar.
        var placed = new HashSet<string>(StringComparer.Ordinal);
        bool ParentReady(string? parentId) =>
            parentId is null
            || placed.Contains(parentId)
            || (state.Get(parentId) is { IsFolder: true, Pending: not PendingOp.Delete } && !deletes.ContainsKey(parentId));

        var ordered = new List<SyncOp>();
        var waiting = new Dictionary<string, List<RemoteItem>>(StringComparer.Ordinal);
        var ready = new Queue<RemoteItem>();
        foreach (var c in creates.OrderBy(c => c.IsFolder ? 0 : 1))
        {
            if (ParentReady(c.ParentId)) ready.Enqueue(c);
            else
            {
                if (!waiting.TryGetValue(c.ParentId!, out var list)) waiting[c.ParentId!] = list = [];
                list.Add(c);
            }
        }
        while (ready.Count > 0)
        {
            var c = ready.Dequeue();
            ordered.Add(new CreateLocalOp(c));
            if (!c.IsFolder || !placed.Add(c.Id) || !waiting.TryGetValue(c.Id, out var children)) continue;
            waiting.Remove(c.Id);
            foreach (var child in children) ready.Enqueue(child);
        }
        ordered.AddRange(waiting.Values.SelectMany(l => l).Select(p => new OrphanOp(p)));

        foreach (var m in moves)
        {
            // Foi para uma pasta que esta pessoa não vê: aqui, é como se tivesse saído
            if (ParentReady(m.ParentId)) ordered.Add(new MoveLocalOp(m));
            else deletes[m.Id] = new DeleteLocalOp(m.Id, "no_access");
        }
        // Exclusões das mais profundas para as mais rasas
        ordered.AddRange(deletes.Values.OrderByDescending(d => Depth(state.RelativePath(d.Id))));
        ordered.AddRange(contents.Where(c => !deletes.ContainsKey(c.NodeId)));
        ordered.AddRange(metadata);
        ordered.AddRange(resync.Select(id => new ResyncSubtreeOp(id)));
        return ordered;
    }

    private static int Depth(string? path) => path?.Count(ch => ch == Path.DirectorySeparatorChar) ?? 0;
}
