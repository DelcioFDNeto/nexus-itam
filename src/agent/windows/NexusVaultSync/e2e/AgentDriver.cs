// Controle remoto do Nexus Agent para os testes (agente.mjs compila este arquivo
// junto do NexusAgent.cs de verdade). Recebe ordens pela entrada padrao e devolve
// uma linha JSON por evento, no lugar da janela e da bandeja.
// Sintaxe C# 5: e o mesmo compilador do agente (csc do .NET Framework).

namespace NexusITAM
{
    using System;
    using System.Collections.Generic;
    using System.IO;
    using System.Runtime.InteropServices;
    using System.Text;
    using System.Windows.Forms;

    internal sealed class AgentDriver : IVaultFolderUi
    {
        private readonly object _out = new object();
        private string _answer; // pasta escolhida na pergunta de conexao; null = "Agora nao"
        private string _tenant = "";

        [STAThread]
        private static int Main(string[] args)
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            VaultEngine.ExtraArguments = File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "motor.txt")).Trim();
            if (args.Length == 3 && args[0] == "--vault-item")
            {
                string problem;
                string url = VaultExplorerMenu.PortalUrlFor(args[1], args[2], out problem);
                Console.WriteLine(url ?? "problema: " + problem);
                return url == null ? 1 : 0;
            }
            if (args.Length == 2 && args[0] == "--parse")
            {
                string kind, api, secret;
                bool ok = ProtocolRegistrar.ParseVaultUri(args[1], out kind, out api, out secret);
                Console.WriteLine(ok ? kind + " " + api + " " + secret : "recusado");
                return 0;
            }
            if (args.Length == 2 && args[0] == "--menu")
            {
                ExplorerMenu.Print(args[1]);
                return 0;
            }
            new AgentDriver().Run();
            return 0;
        }

        private void Run()
        {
            VaultFolderManager folder = new VaultFolderManager(this, delegate { return _tenant; });
            folder.Start();
            OnVaultFolderChanged(folder.Status);
            using (StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)))
            {
                string line;
                while ((line = input.ReadLine()) != null && line != "quit")
                {
                    string[] p = line.Split(new char[] { ' ' }, 2);
                    string rest = p.Length > 1 ? p[1] : "";
                    switch (p[0])
                    {
                        case "answer": _answer = rest.Length > 0 ? rest : null; break;
                        case "tenant": _tenant = rest; break;
                        case "connect":
                            string[] c = rest.Split(' ');
                            folder.Connect(c[0], c[1]);
                            break;
                        case "disconnect": folder.Disconnect(rest == "apagar"); break;
                        case "pause": folder.Pause(int.Parse(rest)); break;
                        case "resume": folder.Resume(); break;
                        case "sync": folder.SyncNow(); break;
                        case "recreate": folder.RecreateFolder(); break;
                        case "reveal": folder.Reveal(rest); break;
                    }
                }
            }
            folder.Stop();
        }

        private void Emit(string name, params object[] pairs)
        {
            Dictionary<string, object> e = new Dictionary<string, object>();
            e["event"] = name;
            for (int i = 0; i + 1 < pairs.Length; i += 2) e[(string)pairs[i]] = pairs[i + 1];
            lock (_out)
            {
                Console.WriteLine(Json.Serializer.Serialize(e));
                Console.Out.Flush();
            }
        }

        public void OnVaultFolderChanged(VaultFolderStatus s)
        {
            List<string> activity = new List<string>();
            foreach (VaultFolderEntry a in s.Activity) activity.Add(a.Kind + " " + a.Path);
            Emit("status", "state", s.State, "root", s.Root, "owner", s.Owner, "headline", VaultFolderText.Headline(s),
                "detail", VaultFolderText.Detail(s), "pauseReason", s.PauseReason, "logPath", s.LogPath, "items", s.Items, "activity", activity);
        }

        public void ShowVaultBalloon(string title, string text, ToolTipIcon icon) { Emit("balloon", "title", title, "text", text); }
        public void ShowVaultMessage(string text, MessageBoxIcon icon) { Emit("message", "text", text); }
        public void OpenInExplorer(string path, bool select) { Emit("explorer", "path", path, "select", select); }

        public string ConfirmVaultConnect(string name, string email, string company)
        {
            Emit("confirm", "name", name, "email", email, "company", company);
            return _answer;
        }
    }

    /// <summary>O menu do botao direito como o Explorer o monta. "  " no comeco: item de submenu.</summary>
    internal static class ExplorerMenu
    {
        [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214E6-0000-0000-C000-000000000046")]
        private interface IShellFolder
        {
            void ParseDisplayName();
            void EnumObjects();
            void BindToObject();
            void BindToStorage();
            void CompareIDs();
            void CreateViewObject();
            void GetAttributesOf();
            void GetUIObjectOf(IntPtr window, uint count, [MarshalAs(UnmanagedType.LPArray)] IntPtr[] items, [In] ref Guid riid, IntPtr reserved, [MarshalAs(UnmanagedType.IUnknown)] out object menu);
        }

        [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F4-0000-0000-C000-000000000046")]
        private interface IContextMenu2
        {
            [PreserveSig]
            int QueryContextMenu(IntPtr menu, uint index, uint first, uint last, uint flags);
            void InvokeCommand();
            void GetCommandString();
            [PreserveSig]
            int HandleMenuMsg(uint message, IntPtr wParam, IntPtr lParam);
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        private static extern void SHParseDisplayName(string name, IntPtr context, out IntPtr item, uint attributesIn, out uint attributesOut);

        [DllImport("shell32.dll", PreserveSig = false)]
        private static extern void SHBindToParent(IntPtr item, [In] ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IShellFolder folder, out IntPtr child);

        [DllImport("user32.dll")]
        private static extern IntPtr CreatePopupMenu();

        [DllImport("user32.dll")]
        private static extern int GetMenuItemCount(IntPtr menu);

        [DllImport("user32.dll")]
        private static extern IntPtr GetSubMenu(IntPtr menu, int position);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetMenuString(IntPtr menu, uint item, StringBuilder text, int max, uint flags);

        public static void Print(string path)
        {
            IntPtr item, child;
            uint ignored;
            IShellFolder folder;
            object found;
            Guid folderId = typeof(IShellFolder).GUID, menuId = new Guid("000214E4-0000-0000-C000-000000000046"); // IContextMenu
            SHParseDisplayName(path, IntPtr.Zero, out item, 0, out ignored);
            SHBindToParent(item, ref folderId, out folder, out child);
            folder.GetUIObjectOf(IntPtr.Zero, 1, new IntPtr[] { child }, ref menuId, IntPtr.Zero, out found);
            IContextMenu2 context = (IContextMenu2)found;
            IntPtr menu = CreatePopupMenu();
            context.QueryContextMenu(menu, 0, 1, 0x7FFF, 0);
            Print(context, menu, "");
        }

        private static void Print(IContextMenu2 context, IntPtr menu, string indent)
        {
            for (int i = 0; i < GetMenuItemCount(menu); i++)
            {
                StringBuilder text = new StringBuilder(256);
                GetMenuString(menu, (uint)i, text, text.Capacity, 0x400); // MF_BYPOSITION
                if (text.Length > 0) Console.WriteLine(indent + text);
                IntPtr sub = GetSubMenu(menu, i);
                if (sub == IntPtr.Zero || indent.Length > 0) continue;
                context.HandleMenuMsg(0x117, sub, (IntPtr)i); // WM_INITMENUPOPUP
                Print(context, sub, "  ");
            }
        }
    }
}
