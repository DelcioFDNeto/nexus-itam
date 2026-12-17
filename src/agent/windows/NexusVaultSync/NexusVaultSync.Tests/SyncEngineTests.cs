using NexusVaultSync.Core;
using Xunit;

namespace NexusVaultSync.Tests;

public sealed class SyncEngineTests : IDisposable
{
    private readonly string _stateDir = Path.Combine(Path.GetTempPath(), "nvs-tests-" + Guid.NewGuid().ToString("N"));
    private readonly FakeVaultApi _api = new();
    private readonly FakeLocalFs _fs = new();
    private readonly NullSyncLog _log = new();
    private readonly SyncEngine _engine;
    private readonly DateTimeOffset _now = new(2026, 12, 17, 15, 30, 0, TimeSpan.FromHours(-3));

    public SyncEngineTests()
    {
        _engine = new SyncEngine(_api, _fs, SyncStateStore.Load(Path.Combine(_stateDir, "state.json")), _log, "PC-ANA", () => _now)
        {
            SettleTime = TimeSpan.FromSeconds(2),
        };
    }

    public void Dispose()
    {
        try { Directory.Delete(_stateDir, true); } catch (IOException) { }
    }

    private static string P(params string[] parts) => Path.Combine(parts);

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
        // Nada foi enviado de volta
        Assert.DoesNotContain(_api.Calls, c => c.StartsWith("upload"));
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
        Assert.Equal(2, _engine.State.Get(file.Id)!.Version);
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
    public async Task Exclusao_remota_nao_apaga_alteracao_local_nao_enviada()
    {
        var file = _api.RemoteCreate(null, "notas.txt", "v1");
        await _engine.SyncAsync();
        _fs.UserEdit("notas.txt", "minhas notas", _now.UtcDateTime); // ainda "assentando": não sobe nesta passada

        _api.RemoteDelete(file.Id);
        await _engine.SyncAsync();

        Assert.True(_fs.Exists("notas.txt"));
        Assert.Equal("minhas notas", _fs.Text("notas.txt"));
        Assert.Contains(_log.Lines, l => l.Contains("Item removido no servidor"));
    }

    [Fact]
    public async Task Arquivo_e_pasta_novos_no_PC_sobem_e_viram_placeholders()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("Projetos");
        _fs.UserCreate(P("Projetos", "plano.docx"), "conteudo");
        _fs.UserCreate(P("Projetos", "~$plano.docx"), "lock do Word");

        await _engine.SyncAsync();

        var folder = _api.FindByName(null, "Projetos");
        Assert.NotNull(folder);
        var doc = _api.FindByName(folder!.Id, "plano.docx");
        Assert.NotNull(doc);
        Assert.Equal("conteudo", System.Text.Encoding.UTF8.GetString(_api.ContentOf(doc!.Id)));
        Assert.True(_fs.Entries[P("Projetos", "plano.docx")].InSync);
        Assert.Contains("upload:plano.docx:*", _api.Calls);
        Assert.Null(_api.FindByName(folder.Id, "~$plano.docx")); // temporário do Office não sobe
    }

    [Fact]
    public async Task Arquivo_ainda_sendo_gravado_espera_assentar()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("grande.bin", "parcial", _now.UtcDateTime);
        await _engine.SyncAsync();
        Assert.Null(_api.FindByName(null, "grande.bin"));

        _fs.Entries["grande.bin"].LastWriteUtc = _now.UtcDateTime.AddSeconds(-5);
        await _engine.SyncAsync();
        Assert.NotNull(_api.FindByName(null, "grande.bin"));
    }

    [Fact]
    public async Task Edicao_local_sobe_como_nova_versao_com_If_Match()
    {
        var file = _api.RemoteCreate(null, "orcamento.xlsx", "v1");
        await _engine.SyncAsync();
        var ctag = _engine.State.Get(file.Id)!.Ctag;

        _fs.UserEdit("orcamento.xlsx", "v2 local");
        await _engine.SyncAsync();

        Assert.Contains($"upload:orcamento.xlsx:{ctag}", _api.Calls);
        Assert.Equal(2, _api.Items[file.Id].Version);
        Assert.True(_fs.Entries["orcamento.xlsx"].InSync);
        Assert.Equal(2, _engine.State.Get(file.Id)!.Version);
    }

    [Fact]
    public async Task Resposta_de_envio_perdida_vincula_o_arquivo_sem_duplicar()
    {
        await _engine.SyncAsync();
        // O servidor gravou, mas o cliente não recebeu a resposta (timeout no gateway)
        var before = _now.UtcDateTime.AddMinutes(-5);
        _fs.UserCreate("grande.bin", "conteúdo enviado", before);
        _fs.UserCreate("Pasta", null, before);
        _api.RemoteCreate(null, "grande.bin", "conteúdo enviado");
        _api.RemoteCreate(null, "Pasta");
        _api.Calls.Clear();

        await _engine.SyncAsync();

        Assert.DoesNotContain(_api.Calls, c => c.StartsWith("upload:", StringComparison.Ordinal) || c.StartsWith("folder:", StringComparison.Ordinal));
        Assert.Equal(2, _api.Items.Count);
        Assert.Equal(2, _fs.Entries.Count);
        Assert.True(_fs.Entries["grande.bin"].InSync);
        Assert.True(_fs.Entries["Pasta"].IsPlaceholder);
        Assert.Equal("conteúdo enviado", _fs.Text("grande.bin"));
    }

    [Fact]
    public async Task Arquivo_local_nao_enviado_com_mesmo_nome_de_um_novo_remoto_nao_e_sobrescrito()
    {
        await _engine.SyncAsync();
        var before = _now.UtcDateTime.AddMinutes(-5);
        _fs.UserCreate("ata.txt", "versão deste PC", before);
        var remote = _api.RemoteCreate(null, "ata.txt", "versão de outro PC");

        await _engine.SyncAsync();

        // Nada se perde: a remota ganha outro nome local e a local sobe como cópia de conflito
        Assert.Equal("versão de outro PC", System.Text.Encoding.UTF8.GetString(_api.ContentOf(remote.Id)));
        var copy = _api.Items.Values.Single(i => i.Id != remote.Id);
        Assert.Matches(@"^ata \(conflito de PC-ANA .+\)\.txt$", copy.Name);
        Assert.Equal("versão deste PC", System.Text.Encoding.UTF8.GetString(_api.ContentOf(copy.Id)));
        Assert.Equal("versão deste PC", _fs.Text(copy.Name));
        Assert.Contains(_fs.Entries, kv => kv.Value.NodeId == remote.Id);
    }

    [Fact]
    public async Task Arquivo_salvo_de_novo_durante_o_envio_nao_fica_marcado_e_sobe_outra_vez()
    {
        await _engine.SyncAsync();
        var before = _now.UtcDateTime.AddMinutes(-5);
        _fs.UserCreate("relatorio.txt", "v1", before);
        // O usuário salva de novo enquanto a v1 ainda está subindo
        _api.DuringUpload = _ => _fs.UserEdit("relatorio.txt", "v2 salva durante o envio", before.AddMinutes(1));

        await _engine.SyncAsync();
        var id = _api.FindByName(null, "relatorio.txt")!.Id;
        Assert.False(_fs.Entries["relatorio.txt"].InSync);
        Assert.Equal("v1", System.Text.Encoding.UTF8.GetString(_api.ContentOf(id)));

        await _engine.SyncAsync();
        Assert.True(_fs.Entries["relatorio.txt"].InSync);
        Assert.Equal("v2 salva durante o envio", System.Text.Encoding.UTF8.GetString(_api.ContentOf(id)));
        Assert.Equal(2, _api.Items[id].Version);
    }

    [Fact]
    public async Task Conflito_os_dois_lados_mudaram_guarda_copia_local_e_baixa_a_da_nuvem()
    {
        var file = _api.RemoteCreate(null, "contrato.docx", "v1");
        await _engine.SyncAsync();

        _fs.UserEdit("contrato.docx", "edição do PC");
        _api.RemoteUpdate(file.Id, "edição da nuvem");
        await _engine.SyncAsync();

        var conflictName = "contrato (conflito de PC-ANA 2026-12-17 1530).docx";
        Assert.True(_fs.Exists(conflictName));
        Assert.Equal("edição do PC", _fs.Text(conflictName));
        Assert.True(_fs.Entries["contrato.docx"].InSync);
        Assert.False(_fs.Entries["contrato.docx"].Hydrated); // vai baixar a versão da nuvem ao abrir
        var uploadedCopy = _api.FindByName(null, conflictName);
        Assert.NotNull(uploadedCopy);
        Assert.Equal("edição do PC", System.Text.Encoding.UTF8.GetString(_api.ContentOf(uploadedCopy!.Id)));
        Assert.Equal("edição da nuvem", System.Text.Encoding.UTF8.GetString(_api.ContentOf(file.Id)));
        Assert.Contains(_log.Lines, l => l.Contains("Conflito de edição"));
    }

    [Fact]
    public async Task Conflito_que_falha_no_meio_nao_gera_copias_repetidas()
    {
        var file = _api.RemoteCreate(null, "contrato.docx", "v1");
        await _engine.SyncAsync();

        _fs.UserEdit("contrato.docx", "edição do PC");
        _api.RemoteUpdate(file.Id, "edição da nuvem");
        _fs.FailCreatePlaceholderTimes = 2; // ex.: antivírus segurando a pasta
        await _engine.SyncAsync();
        await _engine.SyncAsync();
        await _engine.SyncAsync();

        var copies = _fs.Entries.Keys.Where(k => k.StartsWith("contrato (conflito de", StringComparison.Ordinal)).ToList();
        Assert.Single(copies);
        Assert.Equal("edição do PC", _fs.Text(copies[0]));
        Assert.True(_fs.Entries["contrato.docx"].InSync);
        Assert.Single(_api.Items.Values, i => i.Name.StartsWith("contrato (conflito de", StringComparison.Ordinal));
        Assert.Equal(0, _engine.State.PendingRemoteCount);
    }

    [Fact]
    public async Task Conflito_de_nome_ao_criar_envia_como_copia()
    {
        await _engine.SyncAsync();
        _fs.UserCreate("relatorio.txt", "meu");
        _api.RemoteCreate(null, "relatorio.txt", "deles"); // criado em outro lugar ao mesmo tempo
        await _engine.PushAsync(CancellationToken.None); // envia antes de receber o delta

        var copy = _api.FindByName(null, "relatorio (conflito de PC-ANA 2026-12-17 1530).txt");
        Assert.NotNull(copy);
        Assert.Equal("meu", System.Text.Encoding.UTF8.GetString(_api.ContentOf(copy!.Id)));
    }

    [Fact]
    public async Task Somente_leitura_nao_envia_e_avisa()
    {
        var file = _api.RemoteCreate(null, "politica.pdf", "v1");
        _api.ReadOnlyIds.Add(file.Id);
        _api.RemoteUpdate(file.Id, "v1"); // republica com acesso de leitura
        await _engine.SyncAsync();

        _fs.UserEdit("politica.pdf", "rabisco");
        await _engine.SyncAsync();

        Assert.DoesNotContain(_api.Calls, c => c.StartsWith("upload:politica.pdf"));
        Assert.Contains(_log.Lines, l => l.Contains("só de leitura"));
    }

    [Fact]
    public async Task Excluir_e_renomear_no_Explorer_vao_para_o_servidor()
    {
        var a = _api.RemoteCreate(null, "A");
        var file = _api.RemoteCreate(null, "x.txt", "x");
        var gone = _api.RemoteCreate(null, "apagar.txt", "y");
        await _engine.SyncAsync();

        Assert.True(await _engine.OnLocalRenameAsync("x.txt", P("A", "y.txt"), CancellationToken.None));
        Assert.Equal(a.Id, _api.Items[file.Id].ParentId);
        Assert.Equal("y.txt", _api.Items[file.Id].Name);
        Assert.Equal(P("A", "y.txt"), _engine.State.RelativePath(file.Id));

        Assert.True(await _engine.OnLocalDeleteAsync("apagar.txt", CancellationToken.None));
        Assert.False(_api.Items.ContainsKey(gone.Id));
        Assert.Null(_engine.State.Get(gone.Id));

        // Mover para pasta que ainda não sincronizou é recusado
        Assert.False(await _engine.OnLocalRenameAsync(P("A", "y.txt"), P("Nova", "y.txt"), CancellationToken.None));
    }

    [Fact]
    public async Task Excluir_no_Explorer_e_recusado_se_mudou_na_nuvem()
    {
        var file = _api.RemoteCreate(null, "doc.txt", "v1");
        await _engine.SyncAsync();
        _api.RemoteUpdate(file.Id, "v2"); // etag mudou e o PC ainda não sabe

        Assert.False(await _engine.OnLocalDeleteAsync("doc.txt", CancellationToken.None));
        Assert.True(_api.Items.ContainsKey(file.Id));
    }

    [Fact]
    public async Task Cursor_expirado_refaz_o_retrato_e_remove_o_que_sumiu()
    {
        var keep = _api.RemoteCreate(null, "fica.txt", "1");
        var drop = _api.RemoteCreate(null, "sai.txt", "2");
        await _engine.SyncAsync();

        _api.RemoteDelete(drop.Id);
        _api.PrunedThrough = long.MaxValue; // o servidor podou o registro
        await _engine.SyncAsync();
        _api.PrunedThrough = 0;

        Assert.Contains("snapshot", _api.Calls.Skip(1));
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
        _api.RemoteCreate(null, "visivel.txt", "1");
        var hiddenParent = _api.RemoteCreate(null, "Oculta");
        _api.RemoteCreate(hiddenParent.Id, "liberado.txt", "2");
        _api.RemoteDelete(hiddenParent.Id); // some do retrato, o filho também
        var orphan = new RemoteItem { Id = "orfao", ParentId = "pai-invisivel", Name = "orfao.txt", Type = "file" };

        await _engine.SyncAsync();
        await _engine.ApplyRemoteAsync([orphan], CancellationToken.None);

        Assert.Null(_engine.State.Get("orfao"));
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
        Assert.Equal(1, _engine.State.Get(file.Id)!.Version);

        _fs.FailRefresh = false;
        await _engine.SyncAsync();
        Assert.Equal(0, _engine.State.PendingRemoteCount);
        Assert.Equal(2, _engine.State.Get(file.Id)!.Version);
    }

    [Fact]
    public async Task Fora_de_sincronia_sem_mudar_conteudo_nao_cria_versao()
    {
        var file = _api.RemoteCreate(null, "igual.txt", "mesmo conteudo");
        await _engine.SyncAsync();
        _fs.UserEdit("igual.txt", "mesmo conteudo"); // gravou de novo o mesmo conteúdo

        await _engine.SyncAsync();

        Assert.DoesNotContain(_api.Calls, c => c.StartsWith("upload:igual.txt"));
        Assert.True(_fs.Entries["igual.txt"].InSync);
        Assert.Equal(1, _api.Items[file.Id].Version);
    }

    [Fact]
    public async Task Estado_persiste_entre_execucoes()
    {
        var f = _api.RemoteCreate(null, "persistente.txt", "1");
        await _engine.SyncAsync();
        var reloaded = SyncStateStore.Load(Path.Combine(_stateDir, "state.json"));
        Assert.Equal(_engine.State.Cursor, reloaded.Cursor);
        Assert.Equal("persistente.txt", reloaded.RelativePath(f.Id));
    }
}

public sealed class LocalNamesTests
{
    [Theory]
    [InlineData("normal.txt", "normal.txt")]
    [InlineData("a<b>c.txt", "a_b_c.txt")]
    [InlineData("termina com ponto.", "termina com ponto")]
    [InlineData("CON", "_CON")]
    [InlineData("nul.txt", "_nul.txt")]
    [InlineData("..", "_")]
    public void Converte_para_nome_valido_no_Windows(string remote, string expected) =>
        Assert.Equal(expected, LocalNames.ToLocal(remote));

    [Fact]
    public void Nome_livre_ignora_maiusculas_e_preserva_extensao()
    {
        Assert.Equal("Relatorio (2).pdf", LocalNames.Unique("Relatorio.pdf", ["relatorio.PDF"], isFolder: false));
        Assert.Equal("Pasta.v2 (2)", LocalNames.Unique("Pasta.v2", ["pasta.v2"], isFolder: true));
    }

    [Theory]
    [InlineData("~$doc.docx", true)]
    [InlineData("arquivo.tmp", true)]
    [InlineData("desktop.ini", true)]
    [InlineData("planilha.xlsx", false)]
    public void Ignora_temporarios(string name, bool ignored) => Assert.Equal(ignored, LocalNames.IsIgnoredLocalFile(name));
}
