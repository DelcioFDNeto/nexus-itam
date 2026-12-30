using NexusVaultSync.Core;
using Xunit;

namespace NexusVaultSync.Tests;

/// <summary>Um computador com o sincronizador e um cofre, os dois em memória.</summary>
public abstract class EngineTestBase : IDisposable
{
    private readonly string _stateDir = Path.Combine(Path.GetTempPath(), "nvs-tests-" + Guid.NewGuid().ToString("N"));
    private protected readonly TestClock _clock = new();
    private protected readonly FakeVaultApi _api;
    private protected readonly FakeLocalFs _fs;
    private protected readonly NullSyncLog _log = new();
    private protected SyncEngine _engine;

    protected EngineTestBase()
    {
        _fs = new FakeLocalFs(_clock);
        _api = new FakeVaultApi(_clock, _fs.ReadFull);
        _engine = NewEngine();
    }

    protected string StatePath => Path.Combine(_stateDir, "state.json");

    private SyncEngine NewEngine() => new(_api, _fs, SyncStateStore.Load(StatePath), _log, "PC-ANA", () => _clock.Now);

    /// <summary>Encerra o sincronizador e abre de novo com o que ficou em disco.</summary>
    protected void Restart()
    {
        _engine.State.Save();
        _engine.Dispose();
        _engine = NewEngine();
    }

    /// <summary>Uma passada completa depois do tempo de espera das exclusões.</summary>
    protected async Task SyncLaterAsync(double seconds = 5)
    {
        _clock.Advance(seconds);
        await _engine.SyncAsync();
    }

    public void Dispose()
    {
        _engine.Dispose();
        try { Directory.Delete(_stateDir, true); } catch (IOException) { }
        GC.SuppressFinalize(this);
    }

    protected static string P(params string[] parts) => Path.Combine(parts);
    protected SyncEntry Entry(string id) => _engine.State.Get(id) ?? throw new Xunit.Sdk.XunitException($"{id} não está no estado");
    protected int Uploads => _api.Calls.Count(c => c.StartsWith("upload:", StringComparison.Ordinal));

    // ---- O que o Explorer faz: pergunta ao sincronizador e só então mexe no disco
    protected bool ExplorerDelete(string rel)
    {
        var inside = _fs.Enumerate(rel).Select(i => i.RelativePath).OrderByDescending(p => p.Length).ToList();
        foreach (var child in inside) if (!ExplorerDelete(child)) return false;
        if (!_engine.OnLocalDelete(rel)) return false;
        _fs.UserDelete(rel);
        return true;
    }

    protected bool ExplorerMove(string from, string to)
    {
        if (!_engine.OnLocalRename(from, to)) return false;
        if (_fs.Exists(to) && !string.Equals(from, to, StringComparison.OrdinalIgnoreCase)) _fs.UserDelete(to);
        _fs.UserMove(from, to);
        return true;
    }

    /// <summary>Word: grava num temporário, tira o original do lugar, põe o novo e apaga o antigo.</summary>
    protected void WordSave(string rel, string content)
    {
        _fs.UserCreate("~WRD0001.tmp", content);
        Assert.True(ExplorerMove(rel, "~WRL0002.tmp"));
        _fs.UserMove("~WRD0001.tmp", rel);
        Assert.True(ExplorerDelete("~WRL0002.tmp"));
    }

    /// <summary>Excel: igual, mas o temporário tem oito dígitos e nenhuma extensão.</summary>
    protected void ExcelSave(string rel, string content)
    {
        _fs.UserCreate("1A2B3C4D", content);
        Assert.True(ExplorerMove(rel, "5E6F7A8B.tmp"));
        _fs.UserMove("1A2B3C4D", rel);
        Assert.True(ExplorerDelete("5E6F7A8B.tmp"));
    }
}

public sealed class SyncEngineTests : EngineTestBase
{
    // ==================================================================
    // Da nuvem para o computador
    // ==================================================================
    [Fact]
    public async Task Primeira_sincronizacao_cria_placeholders_pais_antes_dos_filhos()
    {
        var setores = _api.RemoteCreate(null, "Setores");
        var fin = _api.RemoteCreate(setores.Id, "Financeiro");
        _api.RemoteCreate(fin.Id, "Orçamento.xlsx", "planilha");
        _api.RemoteCreate(null, "Leia-me.txt", "oi");

        await _engine.SyncAsync();

        Assert.True(_fs.Entries[P("Setores", "Financeiro", "Orçamento.xlsx")].IsPlaceholder);
        Assert.False(_fs.Entries[P("Setores", "Financeiro", "Orçamento.xlsx")].Hydrated);
        Assert.True(_fs.Entries["Leia-me.txt"].InSync);
        Assert.Equal(4, _engine.State.Count);
        Assert.NotNull(_engine.State.Cursor);
        Assert.Equal(0, Uploads); // nada foi enviado de volta
    }

    [Fact]
    public async Task Nomes_invalidos_no_Windows_e_duplicados_por_maiusculas_ganham_nome_local()
    {
        _api.RemoteCreate(null, "Ata: reunião?.txt", "a");
        _api.RemoteCreate(null, "Doc.txt", "1");
        _api.RemoteCreate(null, "doc.txt", "2");
        await _engine.SyncAsync();

        Assert.True(_fs.Exists("Ata_ reunião_.txt"));
        Assert.True(_fs.Exists("Doc.txt"));
        Assert.True(_fs.Exists("doc (2).txt"));

        // Nome local diferente do nome na nuvem não é renomeação
        await SyncLaterAsync();
        Assert.DoesNotContain(_api.Calls, c => c.StartsWith("rename:", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Mudancas_remotas_atualizam_movem_e_apagam_localmente()
    {
        var a = _api.RemoteCreate(null, "A");
        var b = _api.RemoteCreate(null, "B");
        var file = _api.RemoteCreate(a.Id, "relatorio.txt", "v1");
        var trash = _api.RemoteCreate(null, "velho.txt", "x");
        await _engine.SyncAsync();

        _api.RemoteUpdate(file.Id, "v2");
        _api.RemoteRename(file.Id, b.Id, "relatorio-final.txt");
        _api.RemoteDelete(trash.Id);
        await _engine.SyncAsync();

        Assert.False(_fs.Exists(P("A", "relatorio.txt")));
        Assert.True(_fs.Exists(P("B", "relatorio-final.txt")));
        Assert.Contains($"refresh:{P("B", "relatorio-final.txt")}", _fs.Ops);
        Assert.False(_fs.Exists("velho.txt"));
        Assert.Equal(2, Entry(file.Id).Version);
    }

    [Fact]
    public async Task Arquivo_que_saiu_da_pasta_apagada_e_movido_antes_da_exclusao()
    {
        var a = _api.RemoteCreate(null, "A");
        var file = _api.RemoteCreate(a.Id, "salvar.txt", "dados");
        await _engine.SyncAsync();

        _api.RemoteRename(file.Id, null, "salvar.txt");
        _api.RemoteDelete(a.Id);
        await _engine.SyncAsync();

        Assert.True(_fs.Exists("salvar.txt"));
        Assert.False(_fs.Exists("A"));
    }

    [Fact]
    public async Task Pasta_renomeada_na_nuvem_leva_junto_a_edicao_local_em_andamento()
    {
        var a = _api.RemoteCreate(null, "Projeto");
        var file = _api.RemoteCreate(a.Id, "plano.docx", "v1");
        await _engine.SyncAsync();

        _fs.UserEdit(P("Projeto", "plano.docx"), "v2 local");
        _api.RemoteRename(a.Id, null, "Projeto 2027");
        await _engine.SyncAsync();

        Assert.Equal("v2 local", _api.Text(file.Id)); // subiu já pelo caminho novo
        Assert.True(_fs.Entries[P("Projeto 2027", "plano.docx")].InSync);
        Assert.False(_fs.Exists("Projeto"));
    }

    [Fact]
    public async Task Exclusao_remota_nao_apaga_alteracao_local_nao_enviada()
    {
        var file = _api.RemoteCreate(null, "notas.txt", "v1");
        await _engine.SyncAsync();
        _fs.UserEdit("notas.txt", "minhas notas", _clock.Now.UtcDateTime); // ainda "assentando": não sobe nesta passada

        _api.RemoteDelete(file.Id);
        await _engine.SyncAsync();

        Assert.Equal("minhas notas", _fs.Text("notas.txt"));
        Assert.Contains(_log.Lines, l => l.Contains("Item removido no servidor"));

        await SyncLaterAsync();
        Assert.Equal("minhas notas", _api.Text(_api.FindByName(null, "notas.txt")!.Id)); // volta como arquivo novo
    }

    [Fact]
    public async Task Cursor_expirado_refaz_o_retrato_e_remove_o_que_sumiu()
    {
        var keep = _api.RemoteCreate(null, "fica.txt", "1");
        var drop = _api.RemoteCreate(null, "sai.txt", "2");
        await _engine.SyncAsync();

        _api.RemoteDelete(drop.Id);
        _api.PrunedThrough = 1000; // o servidor podou o registro
        await _engine.SyncAsync();
        _api.PrunedThrough = 0;

        Assert.Equal(2, _api.Calls.Count(c => c == "snapshot"));
        Assert.True(_fs.Exists("fica.txt"));
        Assert.False(_fs.Exists("sai.txt"));
        Assert.NotNull(_engine.State.Get(keep.Id));
    }

    [Fact]
    public async Task Mudanca_de_permissoes_da_conta_refaz_o_retrato()
    {
        _api.RemoteCreate(null, "a.txt", "1");
        await _engine.SyncAsync();
        _api.Principal = "p2";
        await _engine.SyncAsync();
        Assert.Equal(2, _api.Calls.Count(c => c == "snapshot"));
    }

    [Fact]
    public async Task Item_sem_pasta_visivel_nao_e_criado()
    {
        _api.RemoteCreate("pai-invisivel", "orfao.txt", "x");
        await _engine.SyncAsync();

        Assert.Equal(0, _engine.State.Count);
        Assert.Empty(_fs.Entries);
        Assert.Contains(_log.Lines, l => l.Contains("não há onde colocá-lo"));
    }

    [Fact]
    public async Task Atualizacao_remota_em_arquivo_em_uso_e_reaplicada_depois()
    {
        var file = _api.RemoteCreate(null, "aberto.xlsx", "v1");
        await _engine.SyncAsync();
        _api.RemoteUpdate(file.Id, "v2");

        _fs.FailRefresh = true; // Excel segurando o arquivo
        await _engine.SyncAsync();
        Assert.Equal(1, _engine.State.PendingRemoteCount);
        Assert.Equal(1, Entry(file.Id).Version);

        _fs.FailRefresh = false;
        await _engine.SyncAsync();
        Assert.Equal(0, _engine.State.PendingRemoteCount);
        Assert.Equal(2, Entry(file.Id).Version);
    }

    [Fact]
    public async Task Atualizacao_que_ficou_esperando_nao_passa_por_cima_de_uma_mais_nova()
    {
        var file = _api.RemoteCreate(null, "aberto.xlsx", "v1");
        await _engine.SyncAsync();
        _fs.FailRefresh = true;
        _api.RemoteUpdate(file.Id, "v2");
        await _engine.SyncAsync();
        _api.RemoteUpdate(file.Id, "v3 maior");
        await _engine.SyncAsync();
        Assert.Equal(1, _engine.State.PendingRemoteCount); // só a mais nova espera

        _fs.FailRefresh = false;
        await _engine.SyncAsync();
        await _engine.SyncAsync();
        Assert.Equal(3, Entry(file.Id).Version);
        Assert.Equal("v3 maior".Length, _fs.Entries["aberto.xlsx"].Size);
    }

    [Fact]
    public async Task Permissao_que_muda_na_nuvem_vira_somente_leitura_aqui_e_vice_versa()
    {
        var file = _api.RemoteCreate(null, "politica.docx", "v1");
        await _engine.SyncAsync();
        Assert.False(_fs.Entries["politica.docx"].ReadOnly);

        _api.ReadOnlyIds.Add(file.Id);
        _api.RemoteAccessChanged(file.Id);
        await _engine.SyncAsync();
        Assert.True(_fs.Entries["politica.docx"].ReadOnly);

        _fs.UserEdit("politica.docx", "edição sem permissão");
        await _engine.SyncAsync();
        await SyncLaterAsync();
        Assert.Equal(0, Uploads);
        Assert.Equal("permission", Assert.Single(_engine.Issues).Kind);
        Assert.Single(_log.Lines, l => l.Contains("só de leitura")); // avisa uma vez, não a cada passada

        _api.ReadOnlyIds.Remove(file.Id);
        _api.RemoteAccessChanged(file.Id);
        await _engine.SyncAsync();
        await _engine.SyncAsync();
        Assert.False(_fs.Entries["politica.docx"].ReadOnly);
        Assert.Equal("edição sem permissão", _api.Text(file.Id));
        Assert.Empty(_engine.Issues);
    }

    // ==================================================================
    // Do computador para a nuvem
    // ==================================================================
    [Fact]
    public async Task Arquivo_e_pasta_novos_no_PC_sobem_e_viram_placeholders()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("Projetos");
        _fs.UserCreate(P("Projetos", "2027"));
        _fs.UserCreate(P("Projetos", "2027", "plano.docx"), "conteudo");
        _fs.UserCreate(P("Projetos", "2027", "~$plano.docx"), "lock do Word");

        await _engine.SyncAsync();

        var year = _api.FindByName(_api.FindByName(null, "Projetos")!.Id, "2027")!;
        var doc = _api.FindByName(year.Id, "plano.docx")!;
        Assert.Equal("conteudo", _api.Text(doc.Id));
        Assert.True(_fs.Entries[P("Projetos", "2027", "plano.docx")].InSync);
        Assert.Contains("upload:plano.docx:*", _api.Calls);
        Assert.Null(_api.FindByName(year.Id, "~$plano.docx")); // temporário do Office não sobe
    }

    [Fact]
    public async Task Arquivo_ainda_sendo_gravado_espera_assentar()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("grande.bin", "parcial", _clock.Now.UtcDateTime);
        var pass = await _engine.PassAsync(["grande.bin"], CancellationToken.None);
        await _engine.WaitForUploadsAsync();
        Assert.Null(_api.FindByName(null, "grande.bin"));
        Assert.InRange(pass.RunAgainIn!.Value.TotalSeconds, 0.1, 10); // e avisa quando voltar

        // A próxima passada nem precisa ser avisada do caminho: ele ficou anotado
        _clock.Advance(5);
        await _engine.PassAsync([], CancellationToken.None);
        await _engine.WaitForUploadsAsync();
        Assert.NotNull(_api.FindByName(null, "grande.bin"));
    }

    [Fact]
    public async Task Arquivo_com_data_no_futuro_tambem_sobe()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("foto.jpg", "câmera com relógio errado", _clock.Now.UtcDateTime.AddDays(400));
        await _engine.SyncAsync();
        Assert.NotNull(_api.FindByName(null, "foto.jpg"));
    }

    [Fact]
    public async Task Edicao_local_sobe_como_nova_versao_com_If_Match()
    {
        var file = _api.RemoteCreate(null, "orcamento.xlsx", "v1");
        await _engine.SyncAsync();
        var ctag = Entry(file.Id).Ctag;

        _fs.UserEdit("orcamento.xlsx", "v2 local");
        await _engine.SyncAsync();

        Assert.Contains($"upload:orcamento.xlsx:{ctag}", _api.Calls);
        Assert.Equal(2, _api.Items[file.Id].Version);
        Assert.True(_fs.Entries["orcamento.xlsx"].InSync);
        Assert.Equal(2, Entry(file.Id).Version);
    }

    [Fact]
    public async Task Fora_de_sincronia_sem_mudar_conteudo_nao_cria_versao()
    {
        var file = _api.RemoteCreate(null, "igual.txt", "mesmo conteudo");
        await _engine.SyncAsync();
        _fs.UserEdit("igual.txt", "mesmo conteudo"); // gravou de novo o mesmo conteúdo

        await _engine.SyncAsync();

        Assert.Equal(0, Uploads);
        Assert.True(_fs.Entries["igual.txt"].InSync);
        Assert.Equal(1, _api.Items[file.Id].Version);
    }

    [Fact]
    public async Task Resposta_de_envio_perdida_vincula_o_arquivo_sem_duplicar()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("grande.bin", "conteúdo enviado");
        _api.LoseNextUploadResponse = true; // o servidor gravou, o cliente não soube (timeout no gateway)
        await _engine.SyncAsync();
        await SyncLaterAsync(20);

        Assert.Equal(1, Uploads);
        var item = Assert.Single(_api.Items.Values);
        Assert.Equal(item.Id, _fs.NodeIdOf("grande.bin"));
        Assert.True(_fs.Entries["grande.bin"].InSync);
        Assert.Equal("conteúdo enviado", _fs.Text("grande.bin"));
        Assert.Empty(_engine.Issues);
    }

    [Fact]
    public async Task Resposta_perdida_de_uma_versao_nova_nao_vira_conflito()
    {
        var file = _api.RemoteCreate(null, "contrato.docx", "v1");
        await _engine.SyncAsync();
        _fs.UserEdit("contrato.docx", "v2");
        _api.LoseNextUploadResponse = true;
        await _engine.SyncAsync();
        await SyncLaterAsync(20);

        Assert.Single(_fs.Entries);
        Assert.Equal(2, _api.Items[file.Id].Version);
        Assert.True(_fs.Entries["contrato.docx"].InSync);
    }

    [Fact]
    public async Task Estado_perdido_vincula_o_que_ja_estava_na_pasta()
    {
        var folder = _api.RemoteCreate(null, "Pasta");
        _api.RemoteCreate(folder.Id, "doc.txt", "conteúdo");
        await _engine.SyncAsync();
        _fs.UserOpen(P("Pasta", "doc.txt"), "conteúdo");
        _engine.Dispose();
        File.Delete(StatePath);
        File.Delete(StatePath + ".log");
        _engine = new SyncEngine(_api, _fs, SyncStateStore.Load(StatePath), _log, "PC-ANA", () => _clock.Now);

        await _engine.SyncAsync();

        Assert.Equal(0, Uploads);
        Assert.Equal(2, _fs.Entries.Count);
        Assert.True(_fs.Entries[P("Pasta", "doc.txt")].Hydrated); // o conteúdo já baixado continua valendo
        Assert.Equal(2, _engine.State.Count);
    }

    [Fact]
    public async Task Arquivo_salvo_de_novo_durante_o_envio_nao_fica_marcado_e_sobe_outra_vez()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("relatorio.txt", "v1");
        // O usuário salva de novo enquanto a v1 ainda está subindo
        _api.DuringUpload = _ => _fs.UserEdit("relatorio.txt", "v2 salva durante o envio", _clock.Now.UtcDateTime);

        await _engine.SyncAsync();
        var id = _api.FindByName(null, "relatorio.txt")!.Id;
        Assert.False(_fs.Entries["relatorio.txt"].InSync);
        Assert.Equal("v1", _api.Text(id));

        await SyncLaterAsync();
        Assert.True(_fs.Entries["relatorio.txt"].InSync);
        Assert.Equal("v2 salva durante o envio", _api.Text(id));
        Assert.Equal(2, _api.Items[id].Version);
    }

    [Fact]
    public async Task Envio_grande_nao_segura_os_outros_nem_as_renomeacoes()
    {
        var doc = _api.RemoteCreate(null, "doc.txt", "x");
        await _engine.SyncAsync();
        var release = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _api.HoldUploads["video.mp4"] = release.Task;
        _fs.UserCreate("video.mp4", "5 GB");
        await _engine.PassAsync(["video.mp4"], CancellationToken.None);

        // Com o vídeo ainda subindo, o resto anda
        _fs.UserCreate("nota.txt", "rápido");
        Assert.True(ExplorerMove("doc.txt", "documento.txt"));
        await _engine.PassAsync(["nota.txt", "doc.txt", "documento.txt"], CancellationToken.None);
        for (var i = 0; i < 100 && _api.FindByName(null, "nota.txt") is null; i++) await Task.Delay(20);

        Assert.NotNull(_api.FindByName(null, "nota.txt"));
        Assert.Equal("documento.txt", _api.Items[doc.Id].Name);
        Assert.Null(_api.FindByName(null, "video.mp4"));
        Assert.Equal(1, _engine.Transfers.Current().Uploads);

        release.SetResult(true);
        await _engine.WaitForUploadsAsync();
        Assert.True(_fs.Entries["video.mp4"].InSync);
        Assert.Equal(1, _api.Calls.Count(c => c.StartsWith("upload:video.mp4", StringComparison.Ordinal)));
    }

    [Fact]
    public async Task Sem_rede_o_que_mudou_continua_anotado()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("offline.txt", "escrito no avião");
        _api.Offline = true;
        await Assert.ThrowsAsync<HttpRequestException>(() => _engine.PassAsync(["offline.txt"], CancellationToken.None));

        _api.Offline = false;
        await _engine.PassAsync([], CancellationToken.None); // ninguém avisa de novo
        await _engine.WaitForUploadsAsync();
        Assert.NotNull(_api.FindByName(null, "offline.txt"));
    }

    [Fact]
    public async Task Em_uso_por_outra_pessoa_espera_e_envia_quando_libera()
    {
        var file = _api.RemoteCreate(null, "planilha.xlsx", "v1");
        await _engine.SyncAsync();
        _api.LockedIds.Add(file.Id);
        _fs.UserEdit("planilha.xlsx", "v2");
        await _engine.SyncAsync();
        Assert.Equal("locked", Assert.Single(_engine.Issues).Kind);
        Assert.Equal("v1", _api.Text(file.Id));

        _api.LockedIds.Clear();
        await SyncLaterAsync(60);
        Assert.Equal("v2", _api.Text(file.Id));
        Assert.Empty(_engine.Issues);
    }

    [Fact]
    public async Task Pasta_nova_do_Explorer_espera_o_nome_definitivo()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("Nova pasta", null, _clock.Now.UtcDateTime);
        await _engine.SyncAsync();
        Assert.Empty(_api.Items);

        _fs.UserMove("Nova pasta", "Clientes");
        await SyncLaterAsync();
        Assert.Equal("Clientes", Assert.Single(_api.Items.Values).Name);

        // Quem fica com o nome padrão também sobe, só um pouco depois
        _fs.UserCreate("Nova pasta (2)", null, _clock.Now.UtcDateTime);
        await SyncLaterAsync(30);
        Assert.NotNull(_api.FindByName(null, "Nova pasta (2)"));
    }

    // ==================================================================
    // Conflitos
    // ==================================================================
    [Fact]
    public async Task Conflito_os_dois_lados_mudaram_guarda_copia_local_e_baixa_a_da_nuvem()
    {
        var file = _api.RemoteCreate(null, "contrato.docx", "v1");
        await _engine.SyncAsync();

        _fs.UserEdit("contrato.docx", "edição do PC");
        _api.RemoteUpdate(file.Id, "edição da nuvem");
        await _engine.SyncAsync();
        await SyncLaterAsync();

        var conflictName = "contrato (conflito de PC-ANA 2026-12-17 1530).docx";
        Assert.Equal("edição do PC", _fs.Text(conflictName));
        Assert.True(_fs.Entries["contrato.docx"].InSync);
        Assert.False(_fs.Entries["contrato.docx"].Hydrated); // vai baixar a versão da nuvem ao abrir
        Assert.Equal("edição do PC", _api.Text(_api.FindByName(null, conflictName)!.Id));
        Assert.Equal("edição da nuvem", _api.Text(file.Id));
        Assert.Contains(_log.Lines, l => l.Contains("Conflito de edição"));
    }

    [Fact]
    public async Task Os_dois_lados_fizeram_a_mesma_edicao_nao_e_conflito()
    {
        var file = _api.RemoteCreate(null, "contrato.docx", "v1");
        await _engine.SyncAsync();
        _fs.UserEdit("contrato.docx", "igual");
        _api.RemoteUpdate(file.Id, "igual");
        await _engine.SyncAsync();

        Assert.Single(_fs.Entries);
        Assert.True(_fs.Entries["contrato.docx"].InSync);
        Assert.Equal(0, Uploads);
    }

    [Fact]
    public async Task Conflito_que_falha_no_meio_nao_gera_copias_repetidas()
    {
        var file = _api.RemoteCreate(null, "contrato.docx", "v1");
        await _engine.SyncAsync();

        _fs.UserEdit("contrato.docx", "edição do PC");
        _api.RemoteUpdate(file.Id, "edição da nuvem");
        _fs.FailCreatePlaceholderTimes = 2; // ex.: antivírus segurando a pasta
        for (var i = 0; i < 4; i++) await SyncLaterAsync(2);

        var copy = Assert.Single(_fs.Entries.Keys, k => k.StartsWith("contrato (conflito de", StringComparison.Ordinal));
        Assert.Equal("edição do PC", _fs.Text(copy));
        Assert.True(_fs.Entries["contrato.docx"].InSync);
        Assert.Equal("contrato.docx", _api.Items[file.Id].Name); // a cópia não foi confundida com uma renomeação
        Assert.Single(_api.Items.Values, i => i.Name.StartsWith("contrato (conflito de", StringComparison.Ordinal));
        Assert.Equal(0, _engine.State.PendingRemoteCount);
    }

    [Fact]
    public async Task Arquivo_que_muda_na_nuvem_no_meio_do_envio_vira_conflito()
    {
        var file = _api.RemoteCreate(null, "contrato.docx", "v1");
        await _engine.SyncAsync();
        _fs.UserEdit("contrato.docx", "edição do PC");
        _api.DuringUpload = _ => _api.RemoteUpdate(file.Id, "edição da nuvem");
        await _engine.SyncAsync();
        await SyncLaterAsync();

        Assert.Equal("edição da nuvem", _api.Text(file.Id));
        var copy = _api.Items.Values.Single(i => i.Id != file.Id);
        Assert.Equal("edição do PC", _api.Text(copy.Id));
        Assert.Equal(2, Entry(file.Id).Version);
    }

    [Fact]
    public async Task Arquivo_local_nao_enviado_com_mesmo_nome_de_um_novo_remoto_nao_e_sobrescrito()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("ata.txt", "versão deste PC");
        var remote = _api.RemoteCreate(null, "ata.txt", "versão de outro PC");

        await _engine.SyncAsync();
        await SyncLaterAsync();

        // Nada se perde: a remota ganha outro nome local e a local sobe como cópia de conflito
        Assert.Equal("versão de outro PC", _api.Text(remote.Id));
        var copy = _api.Items.Values.Single(i => i.Id != remote.Id);
        Assert.Matches(@"^ata \(conflito de PC-ANA .+\)\.txt$", copy.Name);
        Assert.Equal("versão deste PC", _api.Text(copy.Id));
        Assert.Equal("versão deste PC", _fs.Text(copy.Name));
        Assert.Contains(_fs.Entries, kv => kv.Value.NodeId == remote.Id);
    }

    [Fact]
    public async Task Nome_criado_na_nuvem_no_meio_do_envio_envia_como_copia()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("relatorio.txt", "meu");
        _api.DuringUpload = _ => _api.RemoteCreate(null, "relatorio.txt", "deles");
        await _engine.SyncAsync();
        await SyncLaterAsync();

        var copy = _api.FindByName(null, "relatorio (conflito de PC-ANA 2026-12-17 1530).txt");
        Assert.Equal("meu", _api.Text(copy!.Id));
        Assert.Equal("deles", _api.Text(_api.FindByName(null, "relatorio.txt")!.Id));
        Assert.True(_fs.Entries["relatorio.txt"].IsPlaceholder);
    }

    // ==================================================================
    // Servidor restaurado de um backup
    // ==================================================================
    [Fact]
    public async Task Servidor_restaurado_de_backup_recebe_de_volta_o_que_so_existe_aqui()
    {
        var edited = _api.RemoteCreate(null, "contrato.docx", "v1");
        var restore = _api.Backup();
        await _engine.SyncAsync();
        // Depois do backup: um arquivo novo, uma pasta com arquivo e uma edição
        _fs.UserCreate("novo.txt", "criado depois do backup");
        _fs.UserCreate("Pasta");
        _fs.UserCreate(P("Pasta", "dentro.txt"), "também");
        _fs.UserEdit("contrato.docx", "v2 depois do backup");
        await _engine.SyncAsync();
        _api.RemoteCreate(null, "so-na-nuvem.txt", "nunca baixado");
        await _engine.SyncAsync();
        Assert.Equal(5, _api.Items.Count);

        restore();
        await _engine.SyncAsync();
        await SyncLaterAsync();

        Assert.Equal("criado depois do backup", _api.Text(_api.FindByName(null, "novo.txt")!.Id));
        Assert.Equal("também", _api.Text(_api.FindByName(_api.FindByName(null, "Pasta")!.Id, "dentro.txt")!.Id));
        Assert.Contains(_api.Items.Values, i => i.Name.StartsWith("contrato (conflito de", StringComparison.Ordinal) && _api.Text(i.Id) == "v2 depois do backup");
        Assert.Equal("v1", _api.Text(edited.Id));
        Assert.False(_fs.Exists("so-na-nuvem.txt")); // sem conteúdo aqui, não há o que devolver
    }
}
