using NexusVaultSync.Core;
using Xunit;

namespace NexusVaultSync.Tests;

/// <summary>Excluir, renomear, mover e salvar: com o sincronizador rodando, sem rede ou parado.</summary>
public sealed class LocalChangesTests : EngineTestBase
{
    // ==================================================================
    // Salvamentos que trocam o arquivo por outro
    // ==================================================================
    [Fact]
    public async Task Salvar_no_Word_ou_no_Excel_e_versao_nova_do_mesmo_documento()
    {
        var doc = _api.RemoteCreate(null, "ata.docx", "v1");
        var sheet = _api.RemoteCreate(null, "orcamento.xlsx", "v1");
        await _engine.SyncAsync();

        WordSave("ata.docx", "v2 do Word");
        ExcelSave("orcamento.xlsx", "v2 do Excel");
        await _engine.SyncAsync();
        await SyncLaterAsync();

        Assert.Equal(2, _api.Items.Count);
        Assert.Equal("v2 do Word", _api.Text(doc.Id));
        Assert.Equal("v2 do Excel", _api.Text(sheet.Id));
        Assert.Equal(2, _api.Items[doc.Id].Version);
        Assert.Equal(doc.Id, _fs.NodeIdOf("ata.docx"));
        Assert.True(_fs.Entries["orcamento.xlsx"].InSync);
        Assert.DoesNotContain(_api.Calls, c => c.StartsWith("delete:", StringComparison.Ordinal) || c.StartsWith("rename:", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Passada_no_meio_do_salvamento_nao_exclui_o_documento()
    {
        var doc = _api.RemoteCreate(null, "ata.docx", "v1");
        await _engine.SyncAsync();
        _fs.UserCreate("~WRD0001.tmp", "v2");
        Assert.True(ExplorerMove("ata.docx", "~WRL0002.tmp"));

        await SyncLaterAsync(1);
        await SyncLaterAsync(60); // o Word demorou (rede, antivírus…)
        Assert.True(_api.Items.ContainsKey(doc.Id));

        _fs.UserMove("~WRD0001.tmp", "ata.docx");
        Assert.True(ExplorerDelete("~WRL0002.tmp"));
        await SyncLaterAsync();
        Assert.Equal("v2", _api.Text(doc.Id));
        Assert.Equal("ata.docx", _api.Items[doc.Id].Name);
    }

    [Fact]
    public async Task Alteracao_na_nuvem_no_meio_do_salvamento_vira_conflito_e_nao_se_perde()
    {
        var doc = _api.RemoteCreate(null, "ata.docx", "v1");
        await _engine.SyncAsync();
        _fs.UserCreate("~WRD0001.tmp", "v2 daqui");
        Assert.True(ExplorerMove("ata.docx", "~WRL0002.tmp"));
        _api.RemoteUpdate(doc.Id, "v2 da nuvem");
        await _engine.SyncAsync();
        Assert.False(_fs.Exists("ata.docx")); // não ocupa o lugar que o Word vai usar

        _fs.UserMove("~WRD0001.tmp", "ata.docx");
        Assert.True(ExplorerDelete("~WRL0002.tmp"));
        await SyncLaterAsync();
        await SyncLaterAsync();
        Assert.Equal("v2 da nuvem", _api.Text(doc.Id));
        Assert.Equal("v2 daqui", _api.Text(_api.Items.Values.Single(i => i.Id != doc.Id).Id));
    }

    [Fact]
    public async Task Programa_que_apaga_e_grava_de_novo_mantem_o_item()
    {
        var doc = _api.RemoteCreate(null, "config.json", "v1");
        await _engine.SyncAsync();
        Assert.True(ExplorerDelete("config.json"));
        _fs.UserCreate("config.json", "v2");
        await _engine.SyncAsync();
        await SyncLaterAsync();

        Assert.Equal("v2", _api.Text(doc.Id));
        Assert.Single(_api.Items);
    }

    [Fact]
    public async Task AutoCAD_que_guarda_bak_mantem_o_historico_do_desenho()
    {
        var dwg = _api.RemoteCreate(null, "planta.dwg", "v1");
        await _engine.SyncAsync();
        _fs.UserOpen("planta.dwg", "v1");

        for (var v = 2; v <= 3; v++)
        {
            if (_fs.Exists("planta.bak")) Assert.True(ExplorerDelete("planta.bak"));
            Assert.True(ExplorerMove("planta.dwg", "planta.bak"));
            _fs.UserCreate("planta.dwg", "v" + v);
            await _engine.SyncAsync();
            await SyncLaterAsync();
        }

        Assert.Equal(2, _api.Items.Count);
        Assert.Equal("v3", _api.Text(dwg.Id));
        Assert.Equal(3, _api.Items[dwg.Id].Version);
        var bak = _api.FindByName(null, "planta.bak")!;
        Assert.Equal("v2", _api.Text(bak.Id));
        Assert.Equal(2, bak.Version); // o .bak também mantém o próprio histórico
    }

    [Fact]
    public async Task Renomear_de_verdade_para_bak_chega_na_nuvem()
    {
        var file = _api.RemoteCreate(null, "antigo.txt", "x");
        await _engine.SyncAsync();
        Assert.True(ExplorerMove("antigo.txt", "antigo.bak"));
        await _engine.SyncAsync();
        await SyncLaterAsync();
        Assert.Equal("antigo.bak", Assert.Single(_api.Items.Values).Name);
        Assert.Equal(file.Id, _api.Items.Keys.Single());
    }

    // ==================================================================
    // Explorer: aceito na hora, enviado depois
    // ==================================================================
    [Fact]
    public async Task Excluir_e_renomear_no_Explorer_vao_para_o_servidor()
    {
        var a = _api.RemoteCreate(null, "A");
        var file = _api.RemoteCreate(null, "x.txt", "x");
        var gone = _api.RemoteCreate(null, "apagar.txt", "y");
        await _engine.SyncAsync();

        Assert.True(ExplorerMove("x.txt", P("A", "y.txt")));
        Assert.True(ExplorerDelete("apagar.txt"));
        Assert.Equal(P("A", "y.txt"), _engine.State.RelativePath(file.Id));
        await _engine.SyncAsync();
        Assert.Equal(a.Id, _api.Items[file.Id].ParentId);
        Assert.Equal("y.txt", _api.Items[file.Id].Name);
        Assert.True(_api.Items.ContainsKey(gone.Id)); // a exclusão espera um pouco (pode ser um salvamento)

        await SyncLaterAsync();
        Assert.False(_api.Items.ContainsKey(gone.Id));
        Assert.Null(_engine.State.Get(gone.Id));
        Assert.Equal(0, _engine.State.PendingCount);
        Assert.Equal(0, Uploads);
    }

    [Fact]
    public async Task Sem_internet_e_com_reinicio_no_meio_nada_do_que_foi_feito_se_perde()
    {
        var folder = _api.RemoteCreate(null, "Pasta");
        var move = _api.RemoteCreate(null, "mover.txt", "m");
        var del = _api.RemoteCreate(null, "apagar.txt", "d");
        await _engine.SyncAsync();

        _api.Offline = true;
        Assert.True(ExplorerMove("mover.txt", P("Pasta", "movido.txt")));
        Assert.True(ExplorerDelete("apagar.txt"));
        await Assert.ThrowsAsync<HttpRequestException>(() => _engine.SyncAsync());
        Restart();
        Assert.Equal(2, _engine.State.PendingCount);

        _api.Offline = false;
        await SyncLaterAsync();
        Assert.Equal(folder.Id, _api.Items[move.Id].ParentId);
        Assert.Equal("movido.txt", _api.Items[move.Id].Name);
        Assert.False(_api.Items.ContainsKey(del.Id));
        Assert.True(_fs.Exists(P("Pasta", "movido.txt")));
        Assert.False(_fs.Exists("apagar.txt"));
    }

    [Fact]
    public async Task Renomear_varias_vezes_antes_de_enviar_vira_uma_so_mudanca()
    {
        var file = _api.RemoteCreate(null, "a.txt", "x");
        await _engine.SyncAsync();
        _api.ClearCalls();
        Assert.True(ExplorerMove("a.txt", "b.txt"));
        Assert.True(ExplorerMove("b.txt", "c.txt"));
        await _engine.SyncAsync();
        Assert.Equal("c.txt", _api.Items[file.Id].Name);
        Assert.Equal(1, _api.Calls.Count(c => c.StartsWith("rename:", StringComparison.Ordinal)));

        // Ida e volta: nada a contar ao servidor
        _api.ClearCalls();
        Assert.True(ExplorerMove("c.txt", "d.txt"));
        Assert.True(ExplorerMove("d.txt", "c.txt"));
        Assert.Equal(0, _engine.State.PendingCount);
        await _engine.SyncAsync();
        Assert.DoesNotContain(_api.Calls, c => c.StartsWith("rename:", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Excluir_pasta_inteira_vira_uma_chamada_so()
    {
        var folder = _api.RemoteCreate(null, "Antigos");
        for (var i = 0; i < 30; i++) _api.RemoteCreate(folder.Id, $"doc{i}.txt", "x" + i);
        await _engine.SyncAsync();

        Assert.True(ExplorerDelete("Antigos"));
        await SyncLaterAsync();

        Assert.Equal([$"delete:{folder.Id}"], _api.Calls.Where(c => c.StartsWith("delete:", StringComparison.Ordinal)));
        Assert.Empty(_api.Items);
        Assert.Equal(0, _engine.State.Count);
    }

    [Fact]
    public async Task Pasta_nova_no_lugar_da_excluida_e_outra_pasta()
    {
        var old = _api.RemoteCreate(null, "Pasta");
        _api.RemoteCreate(old.Id, "velho.txt", "x");
        await _engine.SyncAsync();
        Assert.True(ExplorerDelete("Pasta"));
        _fs.UserCreate("Pasta");
        _fs.UserCreate(P("Pasta", "novo.txt"), "y");
        await _engine.SyncAsync();
        await SyncLaterAsync();
        await SyncLaterAsync();

        var folder = _api.FindByName(null, "Pasta")!;
        Assert.NotEqual(old.Id, folder.Id);
        Assert.Equal(["novo.txt"], _api.Items.Values.Where(i => i.ParentId == folder.Id).Select(i => i.Name));
    }

    [Fact]
    public async Task Desfazer_a_exclusao_antes_do_envio_mantem_tudo()
    {
        var folder = _api.RemoteCreate(null, "Pasta");
        var inside = _api.RemoteCreate(folder.Id, "doc.txt", "x");
        await _engine.SyncAsync();
        var backup = _fs.Entries;
        Assert.True(ExplorerDelete("Pasta"));
        foreach (var kv in backup) _fs.Restore(kv.Key, kv.Value); // Ctrl+Z no Explorer
        await SyncLaterAsync();
        await SyncLaterAsync();

        Assert.Equal(2, _api.Items.Count);
        Assert.NotNull(_engine.State.Get(inside.Id));
        Assert.DoesNotContain(_api.Calls, c => c.StartsWith("delete:", StringComparison.Ordinal));
        Assert.Equal(2, _fs.Entries.Count);
    }

    [Fact]
    public async Task Exclusao_que_o_Windows_nao_concluiu_nao_chega_na_nuvem()
    {
        var folder = _api.RemoteCreate(null, "Pasta");
        var inside = _api.RemoteCreate(folder.Id, "aberto.docx", "x");
        var file = _api.RemoteCreate(null, "preso.txt", "y");
        await _engine.SyncAsync();
        // O Explorer avisou que ia excluir, mas algo estava aberto e tudo continua no disco
        Assert.True(_engine.OnLocalDelete("Pasta"));
        Assert.True(_engine.OnLocalDelete("preso.txt"));
        await SyncLaterAsync();
        await SyncLaterAsync();

        Assert.Equal(3, _api.Items.Count);
        Assert.Equal(3, _fs.Entries.Count);
        Assert.Equal(P("Pasta", "aberto.docx"), _engine.State.RelativePath(inside.Id));
        Assert.Equal("preso.txt", _engine.State.RelativePath(file.Id));
        Assert.Equal(0, _engine.State.PendingCount);
    }

    [Fact]
    public async Task Excluido_aqui_e_alterado_na_nuvem_volta_com_a_versao_nova()
    {
        var file = _api.RemoteCreate(null, "doc.txt", "v1");
        await _engine.SyncAsync();
        _api.RemoteUpdate(file.Id, "v2 maior"); // o PC ainda não sabe

        Assert.True(ExplorerDelete("doc.txt"));
        await SyncLaterAsync();
        await SyncLaterAsync();
        Assert.True(_api.Items.ContainsKey(file.Id));
        Assert.Equal("v2 maior".Length, _fs.Entries["doc.txt"].Size);
        Assert.Equal(0, _engine.State.PendingCount);
    }

    [Fact]
    public async Task Sem_permissao_o_Explorer_ja_recusa_na_hora()
    {
        var ro = _api.RemoteCreate(null, "politica.pdf", "x");
        var folder = _api.RemoteCreate(null, "Somente leitura");
        _api.RemoteCreate(null, "meu.txt", "y");
        _api.ReadOnlyIds.UnionWith([ro.Id, folder.Id]);
        _api.RemoteAccessChanged(ro.Id);
        _api.RemoteAccessChanged(folder.Id);
        await _engine.SyncAsync();

        Assert.False(ExplorerDelete("politica.pdf"));
        Assert.False(ExplorerMove("politica.pdf", "outro.pdf"));
        Assert.False(ExplorerMove("meu.txt", P("Somente leitura", "meu.txt")));
        Assert.Equal(0, _engine.State.PendingCount);
        Assert.Contains(_log.Lines, l => l.Contains("não pode ser excluído"));
    }

    [Fact]
    public async Task Recusado_pelo_servidor_o_item_volta_para_o_lugar()
    {
        var folder = _api.RemoteCreate(null, "Contratos");
        var inside = _api.RemoteCreate(folder.Id, "c1.pdf", "x");
        var file = _api.RemoteCreate(null, "nome.txt", "y");
        await _engine.SyncAsync();
        // O computador ainda acha que pode; o servidor já não deixa
        _api.UndeletableIds.Add(folder.Id);
        _api.ReadOnlyIds.Add(file.Id);

        Assert.True(ExplorerDelete("Contratos"));
        Assert.True(ExplorerMove("nome.txt", "outro.txt"));
        await SyncLaterAsync();

        Assert.True(_fs.Exists(P("Contratos", "c1.pdf")));
        Assert.Equal(P("Contratos", "c1.pdf"), _engine.State.RelativePath(inside.Id));
        Assert.True(_fs.Exists("nome.txt"));
        Assert.Equal(0, _engine.State.PendingCount);
        Assert.Contains(_log.Lines, l => l.Contains("Não foi possível excluir"));
        Assert.Contains(_log.Lines, l => l.Contains("Não foi possível renomear"));
    }

    [Fact]
    public async Task Mover_para_pasta_recem_criada_cria_a_pasta_e_move_o_mesmo_item()
    {
        var file = _api.RemoteCreate(null, "x.txt", "x");
        await _engine.SyncAsync();
        _fs.UserCreate("Recente");
        Assert.True(ExplorerMove("x.txt", P("Recente", "x.txt")));
        await _engine.SyncAsync();

        Assert.Equal(_api.FindByName(null, "Recente")!.Id, _api.Items[file.Id].ParentId);
        Assert.Equal(0, Uploads);
        Assert.True(_fs.Exists(P("Recente", "x.txt")));
    }

    [Fact]
    public async Task Item_movido_para_pasta_que_nao_pode_subir_nao_e_apagado()
    {
        var ro = _api.RemoteCreate(null, "Bloqueada");
        var file = _api.RemoteCreate(null, "x.txt", "x");
        _api.ReadOnlyIds.Add(ro.Id);
        _api.RemoteAccessChanged(ro.Id);
        await _engine.SyncAsync();
        // Pasta comum dentro de uma pasta em que a pessoa não grava: nunca vai subir
        _fs.UserCreate(P("Bloqueada", "Minha"));
        Assert.True(ExplorerMove("x.txt", P("Bloqueada", "Minha", "x.txt")));
        for (var i = 0; i < 3; i++) await SyncLaterAsync();

        Assert.True(_api.Items.ContainsKey(file.Id));
        Assert.Contains(_fs.Entries.Values, e => e.NodeId == file.Id);
    }

    [Fact]
    public async Task Trocar_os_nomes_de_dois_arquivos()
    {
        var a = _api.RemoteCreate(null, "a.txt", "conteúdo A");
        var b = _api.RemoteCreate(null, "b.txt", "conteúdo B!");
        await _engine.SyncAsync();
        Assert.True(ExplorerMove("a.txt", "x.txt"));
        Assert.True(ExplorerMove("b.txt", "a.txt"));
        Assert.True(ExplorerMove("x.txt", "b.txt"));
        await _engine.SyncAsync();

        Assert.Equal("b.txt", _api.Items[a.Id].Name);
        Assert.Equal("a.txt", _api.Items[b.Id].Name);
        Assert.Equal(0, Uploads);
        Assert.Equal(0, _engine.State.PendingCount);
    }

    [Fact]
    public async Task Renomear_para_nome_que_outra_pessoa_acabou_de_usar_escolhe_outro()
    {
        var mine = _api.RemoteCreate(null, "rascunho.txt", "meu");
        await _engine.SyncAsync();
        _api.RemoteCreate(null, "final.txt", "deles");
        Assert.True(ExplorerMove("rascunho.txt", "final.txt"));
        await _engine.SyncAsync();
        await SyncLaterAsync();

        Assert.Equal("final (2).txt", _api.Items[mine.Id].Name);
        Assert.Equal(mine.Id, _fs.NodeIdOf("final (2).txt"));
        Assert.True(_fs.Exists("final.txt"));
    }

    [Fact]
    public async Task Trocar_nomes_que_so_existem_na_nuvem()
    {
        var a = _api.RemoteCreate(null, "Ata: \"1\".txt", "A");
        var b = _api.RemoteCreate(null, "Ata 2.txt", "B maior");
        await _engine.SyncAsync();
        Assert.True(ExplorerMove("Ata_ _1_.txt", "x.txt"));
        Assert.True(ExplorerMove("Ata 2.txt", "Ata_ _1_.txt"));
        Assert.True(ExplorerMove("x.txt", "Ata 2.txt"));
        await _engine.SyncAsync();
        await SyncLaterAsync();
        Assert.Equal("Ata 2.txt", _api.Items[a.Id].Name);
        Assert.Equal("Ata_ _1_.txt", _api.Items[b.Id].Name);
        Assert.Equal(0, _engine.State.PendingCount);
    }

    [Fact]
    public async Task Renomeado_dos_dois_lados_vale_o_da_nuvem()
    {
        var file = _api.RemoteCreate(null, "doc.txt", "x");
        await _engine.SyncAsync();
        _api.RemoteRename(file.Id, null, "nuvem.txt");
        Assert.True(ExplorerMove("doc.txt", "aqui.txt"));
        await _engine.SyncAsync();
        Assert.Equal("nuvem.txt", _api.Items[file.Id].Name);
        Assert.Equal(["nuvem.txt"], _fs.Entries.Keys);
    }

    [Fact]
    public async Task Mudar_so_maiusculas_do_nome_chega_na_nuvem()
    {
        var file = _api.RemoteCreate(null, "RELATORIO.txt", "x");
        var other = _api.RemoteCreate(null, "ata.txt", "x");
        await _engine.SyncAsync();
        Assert.True(ExplorerMove("RELATORIO.txt", "Relatorio.txt"));
        _fs.UserMove("ata.txt", "Ata.txt"); // com o sincronizador parado
        await _engine.SyncAsync();
        Assert.Equal("Relatorio.txt", _api.Items[file.Id].Name);
        Assert.Equal("Ata.txt", _api.Items[other.Id].Name);
    }

    // ==================================================================
    // Com o sincronizador parado
    // ==================================================================
    [Fact]
    public async Task Mudancas_com_o_sincronizador_parado_sao_reconhecidas_ao_voltar()
    {
        var folder = _api.RemoteCreate(null, "Pasta");
        var del = _api.RemoteCreate(null, "apagado.txt", "1");
        var ren = _api.RemoteCreate(null, "velho nome.txt", "22");
        var mov = _api.RemoteCreate(null, "movido.txt", "333");
        var deep = _api.RemoteCreate(folder.Id, "fundo.txt", "4444");
        await _engine.SyncAsync();

        _fs.UserDelete("apagado.txt");
        _fs.UserMove("velho nome.txt", "nome novo.txt");
        _fs.UserCreate("Criada");
        _fs.UserMove("movido.txt", P("Criada", "movido.txt"));
        _fs.UserMove("Pasta", "Pasta renomeada");
        Restart();
        await _engine.SyncAsync();
        await SyncLaterAsync();

        Assert.False(_api.Items.ContainsKey(del.Id));
        Assert.Equal("nome novo.txt", _api.Items[ren.Id].Name);
        Assert.Equal(_api.FindByName(null, "Criada")!.Id, _api.Items[mov.Id].ParentId);
        Assert.Equal("Pasta renomeada", _api.Items[folder.Id].Name);
        Assert.Equal(P("Pasta renomeada", "fundo.txt"), _engine.State.RelativePath(deep.Id));
        Assert.Equal(0, Uploads); // nada foi enviado de novo
        Assert.Equal(5, _api.Items.Count);
    }

    [Fact]
    public async Task Apagar_um_e_por_outro_no_lugar_com_o_sincronizador_parado()
    {
        var old = _api.RemoteCreate(null, "contrato.docx", "antigo");
        var fresh = _api.RemoteCreate(null, "contrato revisado.docx", "revisado!");
        await _engine.SyncAsync();
        _fs.UserDelete("contrato.docx");
        _fs.UserMove("contrato revisado.docx", "contrato.docx");
        Restart();
        await _engine.SyncAsync();
        await SyncLaterAsync();

        var only = Assert.Single(_api.Items.Values);
        Assert.Equal(fresh.Id, only.Id);
        Assert.Equal("contrato.docx", only.Name);
        Assert.Null(_engine.State.Get(old.Id));
    }

    [Fact]
    public async Task Trocar_nomes_com_o_sincronizador_parado()
    {
        var a = _api.RemoteCreate(null, "a.txt", "curto");
        var b = _api.RemoteCreate(null, "b.txt", "bem mais comprido");
        await _engine.SyncAsync();
        _fs.UserMove("a.txt", "x.txt");
        _fs.UserMove("b.txt", "a.txt");
        _fs.UserMove("x.txt", "b.txt");
        Restart();
        await _engine.SyncAsync();
        await SyncLaterAsync();
        Assert.Equal("b.txt", _api.Items[a.Id].Name);
        Assert.Equal("a.txt", _api.Items[b.Id].Name);
        Assert.Equal(2, _api.Items.Count);
    }

    [Fact]
    public async Task Sumico_em_massa_nao_vira_exclusao_em_massa()
    {
        for (var i = 0; i < 80; i++) _api.RemoteCreate(null, $"doc{i}.txt", "x" + i);
        await _engine.SyncAsync();
        foreach (var rel in _fs.Entries.Keys) if (rel != "doc7.txt") _fs.UserDelete(rel);
        Restart();
        await _engine.SyncAsync();
        await SyncLaterAsync();

        Assert.Equal(80, _api.Items.Count);
        Assert.Equal(80, _fs.Entries.Count);
        Assert.Contains(_log.Lines, l => l.Contains("Itens restaurados"));
    }

    [Fact]
    public async Task Pasta_de_sincronizacao_inacessivel_nao_e_exclusao()
    {
        _api.RemoteCreate(null, "unico.txt", "x");
        await _engine.SyncAsync();
        foreach (var rel in _fs.Entries.Keys) _fs.UserDelete(rel); // disco externo desconectado
        _fs.RootExists = false;
        await Assert.ThrowsAsync<SyncRootMissingException>(() => SyncLaterAsync());
        Assert.Single(_api.Items);
        Assert.Equal(1, _engine.State.Count);
    }

    [Fact]
    public async Task Sem_permissao_para_excluir_o_item_volta_ao_reabrir()
    {
        var file = _api.RemoteCreate(null, "politica.pdf", "x");
        _api.ReadOnlyIds.Add(file.Id);
        _api.RemoteAccessChanged(file.Id);
        await _engine.SyncAsync();
        _fs.UserDelete("politica.pdf");
        Restart();
        await _engine.SyncAsync();
        await SyncLaterAsync();
        Assert.True(_fs.Entries["politica.pdf"].IsPlaceholder);
        Assert.True(_api.Items.ContainsKey(file.Id));
        Assert.Contains(_log.Lines, l => l.Contains("não tem permissão para excluí-lo"));
    }

    [Fact]
    public async Task Sobra_sem_conteudo_de_item_que_nao_existe_mais_e_removida()
    {
        await _engine.SyncAsync();
        _fs.CreatePlaceholder("", "fantasma.txt", new RemoteItem { Id = "nao-existe", Name = "fantasma.txt", SizeBytes = 10, EffectiveAccess = "editor" });
        await _engine.SyncAsync();
        Assert.Empty(_fs.Entries);
        Assert.Empty(_api.Items);
    }
}
