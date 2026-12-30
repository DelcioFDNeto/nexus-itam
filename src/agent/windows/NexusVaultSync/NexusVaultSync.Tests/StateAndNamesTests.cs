using NexusVaultSync.Core;
using Xunit;

namespace NexusVaultSync.Tests;

public sealed class SyncStateStoreTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "nvs-state-" + Guid.NewGuid().ToString("N"));
    private string StatePath => Path.Combine(_dir, "state.json");
    private string LogPath => StatePath + ".log";

    public SyncStateStoreTests() => Directory.CreateDirectory(_dir);
    public void Dispose() => Directory.Delete(_dir, true);

    private static SyncEntry Item(string id, string? parent, string name, bool folder = false) => SyncEntry.From(
        new RemoteItem { Id = id, ParentId = parent, Name = name, Type = folder ? "folder" : "file", Etag = "e1", Ctag = "c1", EffectiveAccess = "editor", CanDelete = true }, name);

    [Fact]
    public void Grava_so_o_que_mudou_e_le_tudo_de_volta()
    {
        var s = SyncStateStore.Load(StatePath);
        s.Upsert(Item("p", null, "Pasta", folder: true));
        for (var i = 0; i < 500; i++) s.Upsert(Item("f" + i, "p", $"arquivo {i}.txt"));
        s.Cursor = "10";
        s.Save();
        var snapshotSize = new FileInfo(StatePath).Length;

        s.Update("f1", e => e with { LocalName = "renomeado (1).txt", Pending = PendingOp.Move, PendingName = "renomeado (1).txt", PendingSince = DateTimeOffset.Now });
        s.RemoveSubtree("f2");
        s.SetUpload("p/video.mp4|*", new UploadResume("sessao", "abc", 5));
        s.AddPendingRemote(RemoteItem.Gone("f3", "trashed"));
        s.Cursor = "11";
        s.Save();
        Assert.Equal(snapshotSize, new FileInfo(StatePath).Length);
        Assert.InRange(new FileInfo(LogPath).Length, 1, 4000);

        var r = SyncStateStore.Load(StatePath);
        Assert.Equal("11", r.Cursor);
        Assert.Equal(500, r.Count);
        Assert.Null(r.Get("f2"));
        Assert.Equal(Path.Combine("Pasta", "renomeado (1).txt"), r.RelativePath("f1"));
        Assert.Equal(PendingOp.Move, Assert.Single(r.PendingEntries()).Pending);
        Assert.Equal(new UploadResume("sessao", "abc", 5), r.GetUpload("p/video.mp4|*"));
        Assert.Equal(1, r.PendingRemoteCount);
        Assert.Equal("f9", r.FindByRelativePath(Path.Combine("PASTA", "ARQUIVO 9.TXT"))!.NodeId);
    }

    [Fact]
    public void Queda_no_meio_da_gravacao_perde_no_maximo_a_ultima_linha()
    {
        var s = SyncStateStore.Load(StatePath);
        s.Upsert(Item("a", null, "a.txt"));
        s.Save();
        s.Upsert(Item("b", null, "b.txt"));
        s.Save();
        File.AppendAllText(LogPath, "{\"u\":{\"nodeId\":\"c\",\"localNa");

        var r = SyncStateStore.Load(StatePath);
        Assert.Equal(2, r.Count);
        r.Upsert(Item("d", null, "d.txt"));
        r.Save(); // não pode ir parar depois da linha cortada
        Assert.Equal(3, SyncStateStore.Load(StatePath).Count);
    }

    [Fact]
    public void Diario_de_um_retrato_antigo_nao_e_aplicado_sobre_o_novo()
    {
        var s = SyncStateStore.Load(StatePath);
        s.Upsert(Item("a", null, "nome 1.txt"));
        s.Save();
        s.Update("a", e => e with { LocalName = "nome 2.txt" });
        s.Save();
        var oldLog = File.ReadAllText(LogPath);
        // Diário grande: a próxima gravação compacta
        File.AppendAllText(LogPath, new string(' ', 600 * 1024));
        s.Update("a", e => e with { LocalName = "nome 3.txt" });
        s.Save();
        Assert.False(File.Exists(LogPath));

        File.WriteAllText(LogPath, oldLog); // queda antes de apagar o diário antigo
        Assert.Equal("nome 3.txt", SyncStateStore.Load(StatePath).Get("a")!.LocalName);
    }

    [Fact]
    public void Le_o_formato_da_versao_anterior()
    {
        File.WriteAllText(StatePath, """
            {"cursor":"42","principal":"p","entries":{
              "p1":{"nodeId":"p1","parentId":null,"localName":"Pasta","remoteName":"Pasta","isFolder":true,"canWrite":true,"etag":"e"},
              "f1":{"nodeId":"f1","parentId":"p1","localName":"a_b.txt","remoteName":"a:b.txt","isFolder":false,"sizeBytes":3,"sha256":"abc","version":4,"etag":"e4","ctag":"c4","canWrite":false}
            },"pendingRemote":[]}
            """);
        var s = SyncStateStore.Load(StatePath);
        Assert.Equal("42", s.Cursor);
        var f = s.Get("f1")!;
        Assert.Equal(Path.Combine("Pasta", "a_b.txt"), s.RelativePath("f1"));
        Assert.Equal(("a:b.txt", 4, "c4", false), (f.RemoteName, f.Version, f.Ctag, f.CanWrite));
        Assert.True(s.Get("p1")!.CanWrite);
    }

    [Fact]
    public void Arquivo_corrompido_recomeca_do_zero()
    {
        File.WriteAllText(StatePath, "{ isto não é json");
        var s = SyncStateStore.Load(StatePath);
        Assert.Equal(0, s.Count);
        Assert.Null(s.Cursor);
        s.Upsert(Item("a", null, "a.txt"));
        s.Save();
        Assert.Equal(1, SyncStateStore.Load(StatePath).Count);
    }

    [Fact]
    public void Excluir_pasta_libera_os_nomes_e_absorve_as_exclusoes_de_dentro()
    {
        var s = SyncStateStore.Load(StatePath);
        s.Upsert(Item("p", null, "Pasta", folder: true));
        s.Upsert(Item("f1", "p", "1.txt"));
        s.Upsert(Item("f2", "p", "2.txt"));
        s.MarkDeleted("f1", DateTimeOffset.Now);
        Assert.Null(s.FindByRelativePath(Path.Combine("Pasta", "1.txt")));
        Assert.Equal(2, s.MarkDeleted("p", DateTimeOffset.Now));
        Assert.Equal("p", Assert.Single(s.PendingEntries()).NodeId);
        Assert.Null(s.FindByRelativePath("Pasta"));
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
    [InlineData("Ata: \"final\".docx", "Ata: \"final\"", ".docx")]
    [InlineData(".gitignore", ".gitignore", "")]
    [InlineData("sem extensão", "sem extensão", "")]
    public void Separa_extensao_de_nomes_que_so_a_nuvem_aceita(string name, string stem, string ext) =>
        Assert.Equal((stem, ext), LocalNames.SplitExtension(name));

    [Theory]
    [InlineData("~$doc.docx", true)]
    [InlineData("arquivo.tmp", true)]
    [InlineData("desktop.ini", true)]
    [InlineData("baixando.zip.crdownload", true)]
    [InlineData("planilha.xlsx", false)]
    public void Ignora_temporarios(string name, bool ignored) => Assert.Equal(ignored, LocalNames.IsIgnoredLocalFile(name));

    [Theory]
    [InlineData("planta.dwg", "planta.bak", true)]
    [InlineData("notas.txt", "notas.txt~", true)]
    [InlineData("notas.txt", "notas antigas.txt", false)]
    public void Reconhece_copia_de_seguranca_de_salvamento(string from, string to, bool expected) => Assert.Equal(expected, LocalNames.IsSaveBackup(from, to));

    [Theory]
    [InlineData("Nova pasta", true)]
    [InlineData("Nova pasta (3)", true)]
    [InlineData("New folder", true)]
    [InlineData("Nova pasta de clientes", false)]
    public void Reconhece_o_nome_padrao_de_pasta(string name, bool expected) => Assert.Equal(expected, LocalNames.IsDefaultNewFolder(name));
}

public sealed class JsonTests
{
    [Fact]
    public void Ida_e_volta_com_acentos_aspas_e_emoji()
    {
        var text = "Ação \"entre aspas\" \\ barra\n\ttab \u0001 😀 </script>";
        var v = Json.Parse(Json.Write(new Dictionary<string, object?> { ["t"] = text, ["n"] = 5_000_000_000L, ["b"] = true, ["z"] = null, ["l"] = new[] { "a", "b" } }));
        Assert.Equal(text, v["t"].AsString());
        Assert.Equal(5_000_000_000L, v["n"].AsLong());
        Assert.True(v["b"].AsBool());
        Assert.Null(v["z"].AsString());
        Assert.Equal(["a", "b"], v["l"].Items().Select(i => i.AsString()));
    }

    [Fact]
    public void Le_escapes_unicode_e_numeros()
    {
        var v = Json.Parse("""{"a":"\u00e7\ud83d\ude00\/","n":-12,"f":1.5,"e":2e3,"quando":"2026-12-17T18:30:00.000Z"}""");
        Assert.Equal("ç😀/", v["a"].AsString());
        Assert.Equal(-12, v["n"].AsLong());
        Assert.Equal(2000, v["e"].AsLong());
        Assert.Equal(new DateTimeOffset(2026, 12, 17, 18, 30, 0, TimeSpan.Zero), v["quando"].AsTime());
    }

    [Theory]
    [InlineData("")]
    [InlineData("{")]
    [InlineData("{\"a\":}")]
    [InlineData("[1,2")]
    [InlineData("{\"a\":1} sobra")]
    [InlineData("\"sem fim")]
    public void Texto_invalido_e_recusado(string text) => Assert.Throws<FormatException>(() => Json.Parse(text));

    [Fact]
    public void Resposta_que_nao_e_json_vira_objeto_vazio() => Assert.Null(Json.ParseOrEmpty("<html>502</html>")["error"].AsString());

    [Fact]
    public void Aninhamento_exagerado_nao_derruba_o_processo() =>
        Assert.Throws<FormatException>(() => Json.Parse(new string('[', 100_000)));
}
