namespace NexusVaultSync.Core;

public abstract record SyncOp(string NodeId);
public sealed record CreateLocalOp(RemoteItem Item) : SyncOp(Item.Id);
public sealed record MoveLocalOp(RemoteItem Item) : SyncOp(Item.Id);
public sealed record DeleteLocalOp(string Id) : SyncOp(Id);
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
        var moves = new List<SyncOp>();
        var deletes = new List<DeleteLocalOp>();
        var contents = new List<SyncOp>();
        var metadata = new List<SyncOp>();

        foreach (var item in latest.Values)
        {
            var known = state.Get(item.Id);
            if (item.Deleted)
            {
                if (known is not null) deletes.Add(new DeleteLocalOp(item.Id));
                continue;
            }
            if (known is null)
            {
                creates.Add(item);
                continue;
            }
            var moved = !string.Equals(known.ParentId, item.ParentId, StringComparison.Ordinal)
                || !string.Equals(known.RemoteName, item.Name, StringComparison.Ordinal);
            if (moved) moves.Add(new MoveLocalOp(item));
            var contentChanged = !item.IsFolder
                && (!string.Equals(known.Ctag, item.Ctag, StringComparison.Ordinal) || known.SizeBytes != item.SizeBytes);
            if (contentChanged) contents.Add(new UpdateContentOp(item));
            else if (!moved) metadata.Add(new UpdateMetadataOp(item));
        }

        // Pais antes dos filhos: um item entra quando o pai já existe (no estado
        // ou criado antes neste mesmo lote). O que sobra não tem onde ficar.
        var ordered = new List<SyncOp>();
        var placed = new HashSet<string>(StringComparer.Ordinal);
        var pending = creates.OrderBy(c => c.IsFolder ? 0 : 1).ToList();
        var progress = true;
        while (pending.Count > 0 && progress)
        {
            progress = false;
            for (var i = 0; i < pending.Count; i++)
            {
                var c = pending[i];
                var parentReady = c.ParentId is null
                    || placed.Contains(c.ParentId)
                    || (state.Get(c.ParentId) is { IsFolder: true } && !deletes.Any(d => d.Id == c.ParentId));
                if (!parentReady) continue;
                ordered.Add(new CreateLocalOp(c));
                placed.Add(c.Id);
                pending.RemoveAt(i);
                i--;
                progress = true;
            }
        }
        ordered.AddRange(pending.Select(p => new OrphanOp(p)));

        ordered.AddRange(moves);
        // Exclusões das mais profundas para as mais rasas
        ordered.AddRange(deletes.OrderByDescending(d => (state.RelativePath(d.Id) ?? "").Count(ch => ch == Path.DirectorySeparatorChar)));
        ordered.AddRange(contents);
        ordered.AddRange(metadata);
        ordered.AddRange(resync.Select(id => new ResyncSubtreeOp(id)));
        return ordered;
    }
}
