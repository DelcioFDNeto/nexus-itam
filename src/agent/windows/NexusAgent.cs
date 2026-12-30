// =============================================================================
// Nexus ITAM - Agente Windows e NexusDesk (NexusAgent.exe) 3.3
// -----------------------------------------------------------------------------
// Um executavel, dois papeis:
//  --service  Servico do Windows (SYSTEM): sinal de vida, telemetria, comandos
//             remotos e inventario completo. Funciona antes do logon e sem
//             ninguem na maquina.
//  (padrao)   Bandeja na sessao do colaborador: ID de acesso, pedido de
//             suporte, consentimento e transmissao da tela no acesso remoto,
//             mensagens e bloqueio de tela. Sem o servico (modo portatil), a
//             bandeja faz tudo sozinha.
//
// Identidade: login anonimo do Firebase + matricula em /agentEnrollments feita
// UMA vez com prova do token da empresa (sha256(token:uid)). Na matricula o
// token sai do config.json; a credencial da maquina fica em device.dat (DPAPI).
// Nenhum documento gravado pelo agente carrega o token. Ver firestore.rules,
// secao AGENTE ITAM.
//
// Cota do Firestore: sem polling ocioso. O console "acorda" a maquina gravando
// consoleWakeAt em agentDevices e o agente le esse campo na resposta do proprio
// sinal de vida. Acordado, consulta o canal de controle a cada 2 s.
//
// Privacidade: tela so com sessao aberta, aviso fixo na tela durante a sessao,
// o colaborador encerra quando quiser e o ultimo frame e apagado ao final.
//
// Seguranca (3.6): o agente nao pode virar porta dos fundos.
//  - Politica LOCAL da maquina (GPO/Intune, HKLM\SOFTWARE\Policies\NexusITAM)
//    vale acima da nuvem: desliga comandos, PowerShell, acesso remoto,
//    "sem supervisao" e atualizacao remota mesmo se o console for comprometido.
//  - Atualizacao remota so de hosts da propria empresa, com SHA-256 obrigatorio
//    e, se este executavel e assinado, o mesmo editor na assinatura Authenticode.
//    Aplicada pelo proprio executavel novo (sem PowerShell oculto).
//  - Relay NexusDesk so com token emitido para ESTA maquina e ESTA sessao;
//    nunca segue um relay fora da lista de hosts confiaveis.
//  - nexusvault:// so abre documentos (nunca executaveis) e so da API da empresa.
//  - Scripts que rodam como SYSTEM precisam ser de SYSTEM/Administradores.
//  - Cada comando, sessao e atualizacao vai para o Visualizador de Eventos
//    (Aplicativo, origem "Nexus ITAM Agent"), visivel ao antivirus/EDR.
//
// Compila com o csc.exe do .NET Framework 4.x (C# 5), sem dependencias:
//   csc /target:winexe /r:System.dll /r:System.Core.dll /r:System.Drawing.dll
//       /r:System.Windows.Forms.dll /r:System.Web.Extensions.dll
//       /r:System.Management.dll /r:System.Security.dll
//       /r:System.ServiceProcess.dll /r:System.IO.Compression.dll
//       /r:System.IO.Compression.FileSystem.dll NexusAgent.cs
// =============================================================================

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Management;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Security;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Nexus ITAM Agent")]
[assembly: AssemblyDescription("Agente de inventario, monitoramento, acesso remoto NexusDesk e auto-sync Nexus Vault")]
[assembly: AssemblyCompany("Nexus ITAM")]
[assembly: AssemblyProduct("Nexus ITAM - NexusDesk & Vault Sync")]
[assembly: AssemblyCopyright("Nexus ITAM")]
[assembly: AssemblyVersion("3.12.0.0")]
[assembly: AssemblyFileVersion("3.12.0.0")]

namespace NexusITAM
{
    internal static class AgentInfo
    {
        public const string Version = "3.12.0";
        public const string DefaultRelayBase = "https://itam-api-164-152-195-199.sslip.io";
        public const string ServiceName = "NexusITAMAgent";
        public const string ServiceDisplayName = "Nexus ITAM Agent";
        public const string RunValueName = "NexusITAMAgent";
        public const string LegacyTaskName = "NexusITAM_AgentSync";
        public const string SyncEventName = @"Global\NexusITAMSyncNow";
        public const string VaultEventName = @"Local\NexusITAMVaultOpen";
        public const string VaultProtocol = "nexusvault";
        public const string PortalUrl = "https://portal-itam-nexus.web.app";
        public const string ShortcutName = "Nexus ITAM - Suporte.lnk";
        public const string LegacyShortcutName = "Nexus ITAM - Suporte e Agente.lnk";

        // Preenchidos pelo instalador (agentScripts.js) e pelo build
        // (scripts/build-agent.mjs). Sem preenchimento, valem os do config.json.
        public const string BuildProjectId = "__PROJECT_ID__";
        public const string BuildApiKey = "__API_KEY__";
        public const string BuildRelayBase = "__RELAY_BASE__";
        // SHA-256 do NexusVaultSync.exe que acompanha ESTE agente (pasta do Nexus Vault).
        public const string BuildVaultEngineSha256 = "__VAULT_ENGINE_SHA256__";

        public static string Filled(string value, string fallback)
        {
            return string.IsNullOrEmpty(value) || value.StartsWith("__", StringComparison.Ordinal) ? fallback : value;
        }
    }

    // -------------------------------------------------------------------------
    // Win32
    // -------------------------------------------------------------------------
    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        public static extern bool SetCursorPos(int x, int y);

        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT point);

        [DllImport("user32.dll")]
        public static extern bool AllowSetForegroundWindow(int processId);

        [DllImport("user32.dll")]
        public static extern bool DestroyIcon(IntPtr icon);

        [DllImport("user32.dll")]
        public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extraInfo);

        [DllImport("user32.dll")]
        public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extraInfo);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint count, INPUT[] inputs, int size);

        [DllImport("user32.dll")]
        public static extern bool LockWorkStation();

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("kernel32.dll")]
        public static extern ulong GetTickCount64();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

        [DllImport("msvcrt.dll", CallingConvention = CallingConvention.Cdecl)]
        public static extern int memcmp(IntPtr b1, IntPtr b2, UIntPtr count);

        [DllImport("user32.dll")]
        public static extern uint MapVirtualKey(uint code, uint mapType);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool DeleteFile(string path);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint SetThreadExecutionState(uint esFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS status);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
        public static extern IntPtr SendMessageTimeout(
            IntPtr hWnd, uint msg, UIntPtr wParam, IntPtr lParam,
            uint flags, uint timeoutMs, out UIntPtr result);

        public const uint ES_SYSTEM_REQUIRED = 0x00000001;
        public const uint ES_DISPLAY_REQUIRED = 0x00000002;
        public const uint ES_CONTINUOUS = 0x80000000;

        public const uint INPUT_MOUSE = 0;
        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint WM_SYSCOMMAND = 0x0112;
        public const uint SC_MONITORPOWER = 0xF170;
        public const uint SMTO_ABORTIFHUNG = 0x0002;
        public static readonly IntPtr HWND_BROADCAST = new IntPtr(0xFFFF);

        [StructLayout(LayoutKind.Sequential)]
        public struct SYSTEM_POWER_STATUS
        {
            public byte ACLineStatus;
            public byte BatteryFlag;
            public byte BatteryLifePercent;
            public byte SystemStatusFlag;
            public uint BatteryLifeTime;
            public uint BatteryFullLifeTime;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GlobalMemoryStatusEx([In, Out] MEMORYSTATUSEX buffer);

        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;
        public const uint INPUT_KEYBOARD = 1;

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct INPUTUNION
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public INPUTUNION u;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        public class MEMORYSTATUSEX
        {
            public uint dwLength;
            public uint dwMemoryLoad;
            public ulong ullTotalPhys;
            public ulong ullAvailPhys;
            public ulong ullTotalPageFile;
            public ulong ullAvailPageFile;
            public ulong ullTotalVirtual;
            public ulong ullAvailVirtual;
            public ulong ullAvailExtendedVirtual;

            public MEMORYSTATUSEX()
            {
                dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));
            }
        }

        [DllImport("kernel32.dll")]
        public static extern uint WTSGetActiveConsoleSessionId();

        [DllImport("wtsapi32.dll", SetLastError = true)]
        public static extern bool WTSQueryUserToken(uint sessionId, out IntPtr token);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool DuplicateTokenEx(
            IntPtr existingToken,
            uint desiredAccess,
            IntPtr tokenAttributes,
            int impersonationLevel,
            int tokenType,
            out IntPtr newToken);

        [DllImport("userenv.dll", SetLastError = true)]
        public static extern bool CreateEnvironmentBlock(out IntPtr environment, IntPtr token, bool inherit);

        [DllImport("userenv.dll", SetLastError = true)]
        public static extern bool DestroyEnvironmentBlock(IntPtr environment);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessAsUser(
            IntPtr token,
            string applicationName,
            string commandLine,
            IntPtr processAttributes,
            IntPtr threadAttributes,
            bool inheritHandles,
            uint creationFlags,
            IntPtr environment,
            string currentDirectory,
            ref STARTUPINFO startupInfo,
            out PROCESS_INFORMATION processInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        public static bool LaunchTrayInActiveUserSession(string exePath)
        {
            IntPtr userToken = IntPtr.Zero;
            IntPtr primaryToken = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            try
            {
                if (!File.Exists(exePath)) return false;
                uint sessionId = WTSGetActiveConsoleSessionId();
                if (sessionId == 0 || sessionId == 0xFFFFFFFF) return false;
                if (!WTSQueryUserToken(sessionId, out userToken) || userToken == IntPtr.Zero) return false;
                const uint MAXIMUM_ALLOWED = 0x02000000;
                const int SecurityIdentification = 2;
                const int TokenPrimary = 1;
                if (!DuplicateTokenEx(userToken, MAXIMUM_ALLOWED, IntPtr.Zero, SecurityIdentification, TokenPrimary, out primaryToken) || primaryToken == IntPtr.Zero)
                    return false;

                uint flags = 0x00000020; // NORMAL_PRIORITY_CLASS
                if (CreateEnvironmentBlock(out envBlock, primaryToken, false) && envBlock != IntPtr.Zero)
                {
                    flags |= 0x00000400; // CREATE_UNICODE_ENVIRONMENT
                }

                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                si.lpDesktop = @"winsta0\default";
                PROCESS_INFORMATION pi;
                string cmdLine = "\"" + exePath + "\" --tray";
                string workDir = Path.GetDirectoryName(exePath);
                bool ok = CreateProcessAsUser(primaryToken, null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, envBlock, workDir, ref si, out pi);
                if (ok)
                {
                    if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                    if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
                }
                return ok;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (envBlock != IntPtr.Zero) DestroyEnvironmentBlock(envBlock);
                if (primaryToken != IntPtr.Zero) CloseHandle(primaryToken);
                if (userToken != IntPtr.Zero) CloseHandle(userToken);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Pastas e log
    // -------------------------------------------------------------------------
    internal static class AgentPaths
    {
        private static string _dataDir;

        public static string MachineDir
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NexusITAM"); }
        }

        public static string UserDir
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NexusITAM"); }
        }

        public static string DataDir
        {
            get { return _dataDir ?? MachineDir; }
            set { _dataDir = value; }
        }

        public static string ConfigFile { get { return Path.Combine(DataDir, "config.json"); } }
        public static string CredentialFile { get { return Path.Combine(DataDir, "device.dat"); } }
        public static string WakeFile { get { return Path.Combine(DataDir, "wake.json"); } }
        public static string StatusFile { get { return Path.Combine(DataDir, "status.json"); } }
        public static string PolicyCacheFile { get { return Path.Combine(DataDir, "policy.json"); } }
        public static string CollectorScript { get { return Path.Combine(DataDir, "NexusAgent.ps1"); } }
        public static string LogDir { get { return Path.Combine(DataDir, "logs"); } }
        public static string InstalledExe { get { return Path.Combine(MachineDir, "NexusAgent.exe"); } }
        public static string UpdateDir { get { return Path.Combine(MachineDir, "update"); } }
        public static string MachineScriptDir { get { return Path.Combine(MachineDir, "run"); } }
        public static string VaultInboxDir { get { return Path.Combine(UserDir, "vault-inbox"); } }
        public static string VaultSyncDir { get { return Path.Combine(UserDir, "VaultSync"); } }
        public static string VaultEngineExe { get { return Path.Combine(MachineDir, "NexusVaultSync.exe"); } }
        // Criado pela desinstalacao (so administradores gravam aqui): cada bandeja
        // desconecta a pasta do Nexus Vault do seu usuario antes de o agente sair.
        public static string UninstallFlag { get { return Path.Combine(MachineDir, "uninstalling"); } }

        // Estado de quem executa comandos: o servico grava na pasta da maquina
        // (so SYSTEM/Administradores alteram); a bandeja, no perfil do usuario.
        public static string StateFile(bool service)
        {
            return service
                ? Path.Combine(DataDir, "service-state.json")
                : Path.Combine(UserDir, "tray-state.json");
        }

        /// <summary>Instalada (ProgramData) ou portatil (perfil do usuario)?</summary>
        public static void Resolve()
        {
            if (_dataDir != null) return;
            if (File.Exists(Path.Combine(MachineDir, "device.dat")) || File.Exists(Path.Combine(MachineDir, "config.json"))) return;
            if (File.Exists(Path.Combine(UserDir, "device.dat"))) _dataDir = UserDir;
        }
    }

    internal static class AgentLog
    {
        private static readonly object Sync = new object();
        private static string _name = "agent";

        public static void Init(string name)
        {
            _name = name;
        }

        public static void Write(string format, params object[] args)
        {
            string message = args != null && args.Length > 0 ? string.Format(CultureInfo.InvariantCulture, format, args) : format;
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + " " + message;
            lock (Sync)
            {
                foreach (string dir in new string[] { AgentPaths.LogDir, Path.Combine(AgentPaths.UserDir, "logs") })
                {
                    try
                    {
                        Directory.CreateDirectory(dir);
                        string file = Path.Combine(dir, _name + ".log");
                        FileInfo info = new FileInfo(file);
                        if (info.Exists && info.Length > 1024 * 1024)
                        {
                            File.Copy(file, file + ".old", true);
                            File.Delete(file);
                        }
                        File.AppendAllText(file, line + Environment.NewLine, Encoding.UTF8);
                        return;
                    }
                    catch { }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Confianca e controle local (o agente nao pode virar porta dos fundos)
    // -------------------------------------------------------------------------

    /// <summary>
    /// Politica LOCAL da maquina em HKLM\SOFTWARE\Policies\NexusITAM (GPO/Intune).
    /// Vale acima da politica da nuvem: mesmo com o console comprometido, o que a
    /// TI travou localmente continua travado. Valores DWORD (1 = ativo):
    ///  DisableRemoteCommands, DisableRemoteShell (PowerShell/winget),
    ///  DisableRemoteAccess, RequireConsent (bloqueia "sem supervisao"),
    ///  DisableAgentUpdate, DisableVaultSync (pasta do Nexus Vault no Explorer).
    ///  TrustedHosts (REG_MULTI_SZ): hosts extras da empresa.
    /// </summary>
    internal static class LocalPolicy
    {
        private const string KeyPath = @"SOFTWARE\Policies\NexusITAM";
        private static readonly object Sync = new object();
        private static DateTime _readAt = DateTime.MinValue;
        private static Dictionary<string, object> _values = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);

        private static Dictionary<string, object> Values()
        {
            lock (Sync)
            {
                if ((DateTime.UtcNow - _readAt).TotalSeconds < 60) return _values;
                Dictionary<string, object> v = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                try
                {
                    using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                    using (RegistryKey key = hklm.OpenSubKey(KeyPath))
                    {
                        if (key != null)
                        {
                            foreach (string name in key.GetValueNames()) v[name] = key.GetValue(name);
                        }
                    }
                }
                catch { }
                _values = v;
                _readAt = DateTime.UtcNow;
                return v;
            }
        }

        public static bool Flag(string name)
        {
            object o;
            if (!Values().TryGetValue(name, out o) || o == null) return false;
            try { return Convert.ToInt64(o, CultureInfo.InvariantCulture) != 0; }
            catch { return string.Equals(Convert.ToString(o, CultureInfo.InvariantCulture), "true", StringComparison.OrdinalIgnoreCase); }
        }

        public static string[] List(string name)
        {
            object o;
            if (!Values().TryGetValue(name, out o) || o == null) return new string[0];
            string[] multi = o as string[];
            if (multi != null) return multi;
            return Convert.ToString(o, CultureInfo.InvariantCulture).Split(new char[] { ';', ',', ' ' }, StringSplitOptions.RemoveEmptyEntries);
        }

        public static bool DisableRemoteCommands { get { return Flag("DisableRemoteCommands"); } }
        public static bool DisableRemoteShell { get { return Flag("DisableRemoteShell"); } }
        public static bool DisableRemoteAccess { get { return Flag("DisableRemoteAccess"); } }
        public static bool RequireConsent { get { return Flag("RequireConsent"); } }
        public static bool DisableAgentUpdate { get { return Flag("DisableAgentUpdate"); } }
        public static bool DisableKeepAwake { get { return Flag("DisableKeepAwake"); } }
        public static bool DisableAccessControl { get { return Flag("DisableAccessControl"); } }
        public static bool DisableVaultSync { get { return Flag("DisableVaultSync"); } }

        /// <summary>Resumo enviado no sinal de vida: o console mostra o que a maquina travou.</summary>
        public static Dictionary<string, object> Snapshot()
        {
            Dictionary<string, object> s = new Dictionary<string, object>();
            s["disableRemoteCommands"] = DisableRemoteCommands;
            s["disableRemoteShell"] = DisableRemoteShell;
            s["disableRemoteAccess"] = DisableRemoteAccess;
            s["requireConsent"] = RequireConsent;
            s["disableAgentUpdate"] = DisableAgentUpdate;
            s["disableKeepAwake"] = DisableKeepAwake;
            s["disableAccessControl"] = DisableAccessControl;
            s["disableVaultSync"] = DisableVaultSync;
            return s;
        }
    }

    /// <summary>
    /// Hosts da propria empresa: relay/gateway do config.json (gravado pelo
    /// instalador como administrador), o do build e o painel. Endereco vindo da
    /// nuvem em tempo de execucao NUNCA entra nesta lista.
    /// </summary>
    internal static class TrustedHosts
    {
        public static HashSet<string> For(AgentConfig cfg)
        {
            HashSet<string> set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (cfg != null)
            {
                Add(set, cfg.relayBase);
                Add(set, cfg.serverUrl);
            }
            Add(set, AgentInfo.Filled(AgentInfo.BuildRelayBase, ""));
            Add(set, AgentInfo.DefaultRelayBase);
            set.Add("itam-nexus.web.app");
            set.Add("itam-nexus.firebaseapp.com");
            foreach (string extra in LocalPolicy.List("TrustedHosts"))
            {
                string h = extra.Trim().TrimEnd('/');
                if (h.Length == 0) continue;
                Uri u;
                set.Add(Uri.TryCreate(h, UriKind.Absolute, out u) ? u.DnsSafeHost : h);
            }
            return set;
        }

        private static void Add(HashSet<string> set, string url)
        {
            Uri u;
            if (!string.IsNullOrEmpty(url) && Uri.TryCreate(url.Trim(), UriKind.Absolute, out u) && !string.IsNullOrEmpty(u.DnsSafeHost))
            {
                set.Add(u.DnsSafeHost);
            }
        }

        /// <summary>HTTPS para host confiavel (ou http://localhost em desenvolvimento, se permitido).</summary>
        public static bool IsTrustedUrl(AgentConfig cfg, string url, bool allowLoopbackHttp)
        {
            Uri u;
            if (string.IsNullOrEmpty(url) || !Uri.TryCreate(url.Trim(), UriKind.Absolute, out u)) return false;
            if (!string.IsNullOrEmpty(u.UserInfo)) return false;
            if (u.IsLoopback) return allowLoopbackHttp && (u.Scheme == Uri.UriSchemeHttp || u.Scheme == Uri.UriSchemeHttps);
            if (u.Scheme != Uri.UriSchemeHttps) return false;
            return For(cfg).Contains(u.DnsSafeHost);
        }
    }

    /// <summary>Arquivo que roda como SYSTEM precisa ser de SYSTEM/Administradores.</summary>
    internal static class TrustedFile
    {
        private const string TrustedInstallerSid = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
        private const FileSystemRights WriteMask =
            FileSystemRights.WriteData | FileSystemRights.AppendData | FileSystemRights.WriteExtendedAttributes |
            FileSystemRights.WriteAttributes | FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles |
            FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;

        private static bool IsPrivileged(SecurityIdentifier sid)
        {
            if (sid == null) return false;
            return sid.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
                sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) ||
                string.Equals(sid.Value, TrustedInstallerSid, StringComparison.OrdinalIgnoreCase);
        }

        private static bool Check(FileSystemSecurity sec, out string reason)
        {
            reason = null;
            SecurityIdentifier owner = sec.GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
            if (!IsPrivileged(owner))
            {
                reason = "dono " + (owner != null ? owner.Value : "desconhecido");
                return false;
            }
            foreach (FileSystemAccessRule rule in sec.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            {
                if (rule.AccessControlType != AccessControlType.Allow) continue;
                if ((rule.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
                if ((rule.FileSystemRights & WriteMask) == 0) continue;
                SecurityIdentifier sid = rule.IdentityReference as SecurityIdentifier;
                if (sid != null && sid.IsWellKnown(WellKnownSidType.CreatorOwnerSid)) continue;
                if (!IsPrivileged(sid))
                {
                    reason = "escrita liberada para " + (sid != null ? sid.Value : "desconhecido");
                    return false;
                }
            }
            return true;
        }

        public static bool IsAdminControlled(string path, out string reason)
        {
            reason = null;
            try
            {
                if (!File.Exists(path))
                {
                    reason = "arquivo inexistente";
                    return false;
                }
                if (!Check(File.GetAccessControl(path), out reason)) return false;
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir) && !Check(Directory.GetAccessControl(dir), out reason))
                {
                    reason = "pasta: " + reason;
                    return false;
                }
                return true;
            }
            catch (Exception ex)
            {
                reason = ex.Message;
                return false;
            }
        }

        /// <summary>Pasta so de SYSTEM e Administradores (scripts e atualizacoes em preparo).</summary>
        public static string EnsurePrivateDir(string path)
        {
            DirectorySecurity ds = new DirectorySecurity();
            ds.SetAccessRuleProtection(true, false);
            InheritanceFlags inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            ds.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
            if (!Directory.Exists(path)) Directory.CreateDirectory(path, ds);
            else Directory.SetAccessControl(path, ds);
            return path;
        }
    }

    /// <summary>Assinatura Authenticode (WinVerifyTrust) e editor de um executavel.</summary>
    internal static class Authenticode
    {
        [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = false, CharSet = CharSet.Unicode)]
        private static extern uint WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid actionId, IntPtr data);

        private static readonly Guid GenericVerifyV2 = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

        [StructLayout(LayoutKind.Sequential)]
        private struct WINTRUST_FILE_INFO
        {
            public uint cbStruct;
            public IntPtr pcwszFilePath;
            public IntPtr hFile;
            public IntPtr pgKnownSubject;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct WINTRUST_DATA
        {
            public uint cbStruct;
            public IntPtr pPolicyCallbackData;
            public IntPtr pSIPClientData;
            public uint dwUIChoice;
            public uint fdwRevocationChecks;
            public uint dwUnionChoice;
            public IntPtr pFile;
            public uint dwStateAction;
            public IntPtr hWVTStateData;
            public IntPtr pwszURLReference;
            public uint dwProvFlags;
            public uint dwUIContext;
            public IntPtr pSignatureSettings;
        }

        /// <summary>Assinatura valida e cadeia confiavel nesta maquina.</summary>
        public static bool IsValid(string path)
        {
            IntPtr pathPtr = IntPtr.Zero, filePtr = IntPtr.Zero, dataPtr = IntPtr.Zero;
            try
            {
                pathPtr = Marshal.StringToCoTaskMemUni(path);
                WINTRUST_FILE_INFO fi = new WINTRUST_FILE_INFO();
                fi.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO));
                fi.pcwszFilePath = pathPtr;
                filePtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
                Marshal.StructureToPtr(fi, filePtr, false);

                WINTRUST_DATA wd = new WINTRUST_DATA();
                wd.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA));
                wd.dwUIChoice = 2;          // WTD_UI_NONE
                wd.fdwRevocationChecks = 0; // WTD_REVOKE_NONE (sem rede no momento da troca)
                wd.dwUnionChoice = 1;       // WTD_CHOICE_FILE
                wd.pFile = filePtr;
                wd.dwStateAction = 0;       // WTD_STATEACTION_IGNORE
                dataPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WINTRUST_DATA)));
                Marshal.StructureToPtr(wd, dataPtr, false);
                return WinVerifyTrust(IntPtr.Zero, GenericVerifyV2, dataPtr) == 0;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (dataPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(dataPtr);
                if (filePtr != IntPtr.Zero) Marshal.FreeCoTaskMem(filePtr);
                if (pathPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(pathPtr);
            }
        }

        /// <summary>Sujeito do certificado de quem assinou (null se nao assinado).</summary>
        public static string SignerSubject(string path)
        {
            try { return new X509Certificate2(X509Certificate.CreateFromSignedFile(path)).Subject; }
            catch { return null; }
        }
    }

    /// <summary>
    /// Trilha local no Visualizador de Eventos (Aplicativo, origem "Nexus ITAM Agent"):
    /// a TI e o antivirus/EDR veem cada comando, sessao e atualizacao recebidos.
    /// </summary>
    internal static class EventAudit
    {
        public const string Source = "Nexus ITAM Agent";
        public const int AgentStarted = 1000;
        public const int CommandExecuted = 1100;
        public const int CommandRefused = 1101;
        public const int SessionStarted = 1200;
        public const int SessionEnded = 1201;
        public const int SessionRefused = 1202;
        public const int UpdateApplied = 1300;
        public const int UpdateRefused = 1301;
        public const int VaultRefused = 1400;
        public const int VaultConnected = 1401;
        public const int VaultDisconnected = 1402;
        public const int VaultWiped = 1403;
        public const int AccessPolicyApplied = 1500;
        public const int AccessPolicyRemoved = 1501;
        public const int ProcessBlocked = 1502;

        /// <summary>Registra a origem (instalacao, como administrador).</summary>
        public static void EnsureSource()
        {
            try
            {
                if (!EventLog.SourceExists(Source)) EventLog.CreateEventSource(Source, "Application");
            }
            catch (Exception ex)
            {
                AgentLog.Write("Origem do Visualizador de Eventos nao registrada: {0}", ex.Message);
            }
        }

        public static void Write(int eventId, EventLogEntryType type, string message)
        {
            try
            {
                string text = message ?? "";
                if (text.Length > 30000) text = text.Substring(0, 30000);
                EventLog.WriteEntry(Source, text, type, eventId);
            }
            catch { }
        }
    }

    // -------------------------------------------------------------------------
    // JSON e formato do Firestore REST
    // -------------------------------------------------------------------------
    internal static class Json
    {
        public static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };

        public static Dictionary<string, object> ParseObject(string json)
        {
            try
            {
                return Serializer.DeserializeObject(json) as Dictionary<string, object>;
            }
            catch
            {
                return null;
            }
        }

        public static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null ? Convert.ToString(v, CultureInfo.InvariantCulture) : "";
        }

        public static Dictionary<string, object> Map(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) ? v as Dictionary<string, object> : null;
        }

        public static long Long(Dictionary<string, object> d, string key, long fallback)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback;
            try { return Convert.ToInt64(v, CultureInfo.InvariantCulture); } catch { return fallback; }
        }

        public static double Double(Dictionary<string, object> d, string key, double fallback)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback;
            try { return Convert.ToDouble(v, CultureInfo.InvariantCulture); } catch { return fallback; }
        }

        public static bool Bool(Dictionary<string, object> d, string key, bool fallback)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return fallback;
            if (v is bool) return (bool)v;
            return fallback;
        }

        /// <summary>Data do Firestore (RFC 3339, ate nanossegundos) em UTC.</summary>
        public static DateTime? Time(string value)
        {
            if (string.IsNullOrEmpty(value)) return null;
            string trimmed = Regex.Replace(value, @"(\.\d{7})\d+", "$1");
            DateTime parsed;
            if (DateTime.TryParse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out parsed)) return parsed;
            return null;
        }
    }

    internal class RemoteDoc
    {
        public Dictionary<string, object> Fields;
        public DateTime? UpdateTime;
    }

    internal static class FirestoreWire
    {
        public static Dictionary<string, object> ToValue(object val)
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            if (val == null) { res["nullValue"] = null; return res; }
            if (val is bool) { res["booleanValue"] = (bool)val; return res; }
            if (val is int || val is long || val is uint || val is short)
            {
                res["integerValue"] = Convert.ToInt64(val, CultureInfo.InvariantCulture).ToString(CultureInfo.InvariantCulture);
                return res;
            }
            if (val is float || val is double || val is decimal)
            {
                res["doubleValue"] = Convert.ToDouble(val, CultureInfo.InvariantCulture);
                return res;
            }
            if (val is DateTime)
            {
                res["timestampValue"] = ((DateTime)val).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
                return res;
            }
            string s = val as string;
            if (s != null) { res["stringValue"] = s; return res; }
            IDictionary<string, object> dict = val as IDictionary<string, object>;
            if (dict != null)
            {
                Dictionary<string, object> fields = new Dictionary<string, object>();
                foreach (KeyValuePair<string, object> kv in dict) fields[kv.Key] = ToValue(kv.Value);
                Dictionary<string, object> wrap = new Dictionary<string, object>();
                wrap["fields"] = fields;
                res["mapValue"] = wrap;
                return res;
            }
            System.Collections.IEnumerable list = val as System.Collections.IEnumerable;
            if (list != null)
            {
                List<object> values = new List<object>();
                foreach (object item in list) values.Add(ToValue(item));
                Dictionary<string, object> wrap = new Dictionary<string, object>();
                wrap["values"] = values;
                res["arrayValue"] = wrap;
                return res;
            }
            res["stringValue"] = Convert.ToString(val, CultureInfo.InvariantCulture);
            return res;
        }

        public static object FromValue(Dictionary<string, object> wire)
        {
            if (wire == null || wire.ContainsKey("nullValue")) return null;
            if (wire.ContainsKey("booleanValue")) return Convert.ToBoolean(wire["booleanValue"], CultureInfo.InvariantCulture);
            if (wire.ContainsKey("integerValue"))
            {
                long l;
                return long.TryParse(Convert.ToString(wire["integerValue"], CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out l) ? l : 0L;
            }
            if (wire.ContainsKey("doubleValue")) return Convert.ToDouble(wire["doubleValue"], CultureInfo.InvariantCulture);
            if (wire.ContainsKey("timestampValue")) return Convert.ToString(wire["timestampValue"], CultureInfo.InvariantCulture);
            if (wire.ContainsKey("stringValue")) return Convert.ToString(wire["stringValue"], CultureInfo.InvariantCulture);
            if (wire.ContainsKey("mapValue"))
            {
                Dictionary<string, object> result = new Dictionary<string, object>();
                Dictionary<string, object> fields = Json.Map(wire["mapValue"] as Dictionary<string, object>, "fields");
                if (fields != null)
                {
                    foreach (KeyValuePair<string, object> kv in fields) result[kv.Key] = FromValue(kv.Value as Dictionary<string, object>);
                }
                return result;
            }
            if (wire.ContainsKey("arrayValue"))
            {
                List<object> result = new List<object>();
                Dictionary<string, object> av = wire["arrayValue"] as Dictionary<string, object>;
                object values;
                if (av != null && av.TryGetValue("values", out values))
                {
                    System.Collections.IEnumerable items = values as System.Collections.IEnumerable;
                    if (items != null)
                    {
                        foreach (object item in items) result.Add(FromValue(item as Dictionary<string, object>));
                    }
                }
                return result;
            }
            return null;
        }

        public static string BuildDocumentJson(Dictionary<string, object> docFields)
        {
            Dictionary<string, object> fields = new Dictionary<string, object>();
            foreach (KeyValuePair<string, object> kv in docFields) fields[kv.Key] = ToValue(kv.Value);
            Dictionary<string, object> root = new Dictionary<string, object>();
            root["fields"] = fields;
            return Json.Serializer.Serialize(root);
        }

        public static RemoteDoc ParseDocument(string json)
        {
            Dictionary<string, object> raw = Json.ParseObject(json);
            if (raw == null) return null;
            RemoteDoc doc = new RemoteDoc();
            doc.Fields = new Dictionary<string, object>();
            doc.UpdateTime = Json.Time(Json.Str(raw, "updateTime"));
            Dictionary<string, object> fields = Json.Map(raw, "fields");
            if (fields != null)
            {
                foreach (KeyValuePair<string, object> kv in fields) doc.Fields[kv.Key] = FromValue(kv.Value as Dictionary<string, object>);
            }
            return doc;
        }
    }

    // -------------------------------------------------------------------------
    // Configuracao, credencial da maquina e estado local
    // -------------------------------------------------------------------------
    public class AgentConfig
    {
        public string projectId = "";
        public string apiKey = "";
        public string tenantId = "";
        public string agentToken = "";
        public string patrimony = "";
        public string serverUrl = "https://itam-nexus.web.app";
        public string relayBase = "";
        public string firestoreBase = "";
        public string authBase = "";
        public string tokenBase = "";

        [ScriptIgnore]
        public string LoadedFrom = "";

        [ScriptIgnore]
        private string _runtimeRelayBase = "";

        public void SetRuntimeRelayBase(string url)
        {
            if (string.IsNullOrEmpty(url)) return;
            string clean = url.Trim().TrimEnd('/');
            if (clean.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
                clean.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
            {
                _runtimeRelayBase = clean;
            }
        }

        public string ProjectId() { return AgentInfo.Filled(projectId, AgentInfo.Filled(AgentInfo.BuildProjectId, "itam-nexus")); }
        public string ApiKey() { return AgentInfo.Filled(apiKey, AgentInfo.Filled(AgentInfo.BuildApiKey, "")); }
        public string RelayBase()
        {
            if (!string.IsNullOrEmpty(_runtimeRelayBase)) return _runtimeRelayBase;
            if (!string.IsNullOrEmpty(relayBase)) return relayBase.TrimEnd('/');
            return AgentInfo.Filled(AgentInfo.BuildRelayBase, AgentInfo.DefaultRelayBase).TrimEnd('/');
        }
        public string FirestoreBase() { return string.IsNullOrEmpty(firestoreBase) ? "https://firestore.googleapis.com/v1" : firestoreBase.TrimEnd('/'); }
        public string AuthBase() { return string.IsNullOrEmpty(authBase) ? "https://identitytoolkit.googleapis.com/v1" : authBase.TrimEnd('/'); }
        public string TokenBase() { return string.IsNullOrEmpty(tokenBase) ? "https://securetoken.googleapis.com/v1" : tokenBase.TrimEnd('/'); }

        public static AgentConfig Load(string explicitPath)
        {
            List<string> candidates = new List<string>();
            if (!string.IsNullOrEmpty(explicitPath)) candidates.Add(explicitPath);
            candidates.Add(AgentPaths.ConfigFile);
            candidates.Add(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "config.json"));
            candidates.Add(Path.Combine(AgentPaths.UserDir, "config.json"));
            foreach (string path in candidates)
            {
                try
                {
                    if (!File.Exists(path)) continue;
                    AgentConfig cfg = Json.Serializer.Deserialize<AgentConfig>(File.ReadAllText(path, Encoding.UTF8));
                    if (cfg == null) continue;
                    cfg.LoadedFrom = path;
                    return cfg;
                }
                catch (Exception ex)
                {
                    AgentLog.Write("config.json invalido em {0}: {1}", path, ex.Message);
                }
            }
            return new AgentConfig();
        }

        /// <summary>
        /// No servico (SYSTEM), enderecos so valem de um config.json que so
        /// SYSTEM/Administradores podem alterar: um arquivo plantado por usuario comum
        /// desviaria login, comandos e tela para outro servidor.
        /// </summary>
        public AgentConfig HardenForService()
        {
            string reason;
            if (string.IsNullOrEmpty(LoadedFrom) || TrustedFile.IsAdminControlled(LoadedFrom, out reason)) return this;
            AgentLog.Write("config.json em {0} nao e de SYSTEM/Administradores ({1}): enderecos personalizados ignorados.", LoadedFrom, reason);
            firestoreBase = "";
            authBase = "";
            tokenBase = "";
            relayBase = "";
            serverUrl = "https://itam-nexus.web.app";
            return this;
        }

        public bool SaveTo(string path)
        {
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(path, Json.Serializer.Serialize(this), new UTF8Encoding(false));
                return true;
            }
            catch
            {
                return false;
            }
        }
    }

    public class DeviceCredential
    {
        public string uid = "";
        public string refreshToken = "";
        public string tenantId = "";
        public string deviceKey = "";
        public string projectId = "";
        public string enrolledAt = "";

        private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("NexusITAM.device.v1");

        public bool IsValid()
        {
            return !string.IsNullOrEmpty(uid) && !string.IsNullOrEmpty(refreshToken) &&
                !string.IsNullOrEmpty(tenantId) && !string.IsNullOrEmpty(deviceKey);
        }

        public static DeviceCredential Load(string path)
        {
            try
            {
                if (!File.Exists(path)) return null;
                byte[] plain = ProtectedData.Unprotect(File.ReadAllBytes(path), Entropy, DataProtectionScope.LocalMachine);
                DeviceCredential cred = Json.Serializer.Deserialize<DeviceCredential>(Encoding.UTF8.GetString(plain));
                return cred != null && cred.IsValid() ? cred : null;
            }
            catch (Exception ex)
            {
                AgentLog.Write("Credencial ilegivel ({0}): {1}", path, ex.Message);
                return null;
            }
        }

        public bool Save(string path)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                byte[] plain = Encoding.UTF8.GetBytes(Json.Serializer.Serialize(this));
                File.WriteAllBytes(path, ProtectedData.Protect(plain, Entropy, DataProtectionScope.LocalMachine));
                return true;
            }
            catch (Exception ex)
            {
                AgentLog.Write("Nao foi possivel gravar a credencial em {0}: {1}", path, ex.Message);
                return false;
            }
        }
    }

    public class AgentState
    {
        public List<string> executed = new List<string>();
        public string lastInventoryUtc = "";

        [ScriptIgnore]
        public string Path = "";

        public static AgentState Load(string path)
        {
            AgentState state = null;
            try
            {
                if (File.Exists(path)) state = Json.Serializer.Deserialize<AgentState>(File.ReadAllText(path, Encoding.UTF8));
            }
            catch { }
            if (state == null) state = new AgentState();
            if (state.executed == null) state.executed = new List<string>();
            state.Path = path;
            return state;
        }

        public bool WasExecuted(string id)
        {
            lock (this) return executed.Contains(id);
        }

        public void MarkExecuted(string id)
        {
            lock (this)
            {
                executed.Add(id);
                while (executed.Count > 60) executed.RemoveAt(0);
                Save();
            }
        }

        public void Save()
        {
            lock (this)
            {
                try
                {
                    Directory.CreateDirectory(System.IO.Path.GetDirectoryName(Path));
                    File.WriteAllText(Path, Json.Serializer.Serialize(this), new UTF8Encoding(false));
                }
                catch { }
            }
        }
    }

    /// <summary>
    /// Estado de saude publicado pelo servico (ProgramData\NexusITAM\status.json)
    /// e lido pela bandeja para refletir conexao, ultimo sinal e inventario em tempo real.
    /// </summary>
    public class ServiceHealthSnapshot
    {
        public bool connected;
        public bool serviceMode;
        public bool inventoryRunning;
        public string serviceVersion = "";
        public int heartbeatSeconds = 180;
        public string remoteAccess = "consent";
        public bool keepAwakeOnAc;
        public bool accessControlActive;
        public bool vaultAuthorized;
        public int blockedDomainsCount;
        public string powerSource = "unknown";
        public string ipAddress = "";
        public string macAddress = "";
        public string lastHeartbeatUtc = "";
        public string lastInventoryUtc = "";
        public string lastError = "";
        public string updatedUtc = "";

        public ServiceHealthSnapshot Clone()
        {
            ServiceHealthSnapshot c = new ServiceHealthSnapshot();
            c.connected = connected;
            c.serviceMode = serviceMode;
            c.inventoryRunning = inventoryRunning;
            c.serviceVersion = serviceVersion;
            c.heartbeatSeconds = heartbeatSeconds;
            c.remoteAccess = remoteAccess;
            c.keepAwakeOnAc = keepAwakeOnAc;
            c.accessControlActive = accessControlActive;
            c.vaultAuthorized = vaultAuthorized;
            c.blockedDomainsCount = blockedDomainsCount;
            c.powerSource = powerSource;
            c.ipAddress = ipAddress;
            c.macAddress = macAddress;
            c.lastHeartbeatUtc = lastHeartbeatUtc;
            c.lastInventoryUtc = lastInventoryUtc;
            c.lastError = lastError;
            c.updatedUtc = updatedUtc;
            return c;
        }

        public bool IsFreshOnline(DateTime nowUtc)
        {
            if (!connected) return false;
            DateTime? hb = Json.Time(lastHeartbeatUtc);
            if (!hb.HasValue) return false;
            double maxAge = Math.Max(75.0, Math.Max(30, heartbeatSeconds) * 2.5);
            return (nowUtc - hb.Value).TotalSeconds <= maxAge;
        }

        public static ServiceHealthSnapshot Load(string path)
        {
            try
            {
                if (!File.Exists(path)) return null;
                return Json.Serializer.Deserialize<ServiceHealthSnapshot>(File.ReadAllText(path, Encoding.UTF8));
            }
            catch
            {
                return null;
            }
        }

        public void Save(string path)
        {
            try
            {
                string dir = System.IO.Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                string tmp = path + ".tmp";
                File.WriteAllText(tmp, Json.Serializer.Serialize(this), new UTF8Encoding(false));
                File.Copy(tmp, path, true);
                try { File.Delete(tmp); } catch { }
            }
            catch { }
        }
    }

    // -------------------------------------------------------------------------
    // HTTP, autenticacao e Firestore
    // -------------------------------------------------------------------------
    internal class HttpResult
    {
        public int Status;
        public string Body = "";
        public DateTime? ServerDateUtc;
    }

    internal static class Http
    {
        public static void Configure()
        {
            // Windows antigos negociam TLS 1.0; o Google exige 1.2.
            ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072;
            ServicePointManager.Expect100Continue = false;
            ServicePointManager.UseNagleAlgorithm = false;
            ServicePointManager.DefaultConnectionLimit = 48;
            ServicePointManager.MaxServicePointIdleTime = 90000;
            try { WebRequest.DefaultWebProxy.Credentials = CredentialCache.DefaultNetworkCredentials; } catch { }
        }

        public static HttpResult Send(string method, string url, string body, string contentType, string bearer, int timeoutMs)
        {
            return Send(method, url, body, contentType, bearer, timeoutMs, null);
        }

        public static HttpResult Send(string method, string url, string body, string contentType, string bearer, int timeoutMs, IDictionary<string, string> headers)
        {
            HttpResult result = new HttpResult();
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = method;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.KeepAlive = true;
                req.Pipelined = true;
                req.AllowAutoRedirect = false;
                req.ServicePoint.UseNagleAlgorithm = false;
                req.ServicePoint.Expect100Continue = false;
                req.UserAgent = "NexusITAM-Agent/" + AgentInfo.Version;
                if (!string.IsNullOrEmpty(bearer)) req.Headers["Authorization"] = "Bearer " + bearer;
                if (headers != null)
                {
                    foreach (KeyValuePair<string, string> h in headers)
                    {
                        if (!string.IsNullOrEmpty(h.Value)) req.Headers[h.Key] = h.Value;
                    }
                }
                if (body != null)
                {
                    byte[] bytes = Encoding.UTF8.GetBytes(body);
                    req.ContentType = contentType;
                    req.ContentLength = bytes.Length;
                    using (Stream stream = req.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) Read(resp, result);
            }
            catch (WebException wex)
            {
                HttpWebResponse resp = wex.Response as HttpWebResponse;
                if (resp != null)
                {
                    using (resp) Read(resp, result);
                }
                else
                {
                    result.Body = wex.Message;
                }
            }
            catch (Exception ex)
            {
                result.Body = ex.Message;
            }
            return result;
        }

        private static void Read(HttpWebResponse resp, HttpResult result)
        {
            result.Status = (int)resp.StatusCode;
            string date = resp.Headers["Date"];
            DateTime parsed;
            if (!string.IsNullOrEmpty(date) &&
                DateTime.TryParse(date, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal, out parsed))
            {
                result.ServerDateUtc = parsed;
            }
            using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) result.Body = reader.ReadToEnd();
        }

        public static string Brief(string body)
        {
            if (string.IsNullOrEmpty(body)) return "";
            string flat = body.Replace("\r", " ").Replace("\n", " ");
            return flat.Length > 300 ? flat.Substring(0, 300) : flat;
        }

        public const long MaxDownloadBytes = 256L * 1024 * 1024;

        public static byte[] DownloadBytes(string url, int timeoutMs, out int status, out string errorBody)
        {
            status = 0;
            errorBody = "";
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.KeepAlive = true;
                // Redirecionamento poderia levar o download para fora dos hosts confiaveis.
                req.AllowAutoRedirect = false;
                req.UserAgent = "NexusITAM-Agent/" + AgentInfo.Version;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    status = (int)resp.StatusCode;
                    if (status != 200) return null;
                    using (Stream stream = resp.GetResponseStream())
                    using (MemoryStream ms = new MemoryStream())
                    {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = stream.Read(buf, 0, buf.Length)) > 0)
                        {
                            ms.Write(buf, 0, n);
                            if (ms.Length > MaxDownloadBytes)
                            {
                                errorBody = "Download maior que o limite de " + (MaxDownloadBytes / (1024 * 1024)) + " MB.";
                                return null;
                            }
                        }
                        return ms.ToArray();
                    }
                }
            }
            catch (WebException wex)
            {
                HttpWebResponse resp = wex.Response as HttpWebResponse;
                if (resp != null)
                {
                    using (resp)
                    {
                        status = (int)resp.StatusCode;
                        using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) errorBody = reader.ReadToEnd();
                    }
                }
                else
                {
                    errorBody = wex.Message;
                }
            }
            catch (Exception ex)
            {
                errorBody = ex.Message;
            }
            return null;
        }

        public static HttpResult SendBytes(string method, string url, byte[] data, string contentType, string bearer, int timeoutMs)
        {
            HttpResult result = new HttpResult();
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = method;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.KeepAlive = true;
                req.ServicePoint.UseNagleAlgorithm = false;
                req.ServicePoint.Expect100Continue = false;
                req.UserAgent = "NexusITAM-Agent/" + AgentInfo.Version;
                if (!string.IsNullOrEmpty(bearer)) req.Headers["Authorization"] = "Bearer " + bearer;
                if (data != null)
                {
                    req.ContentType = contentType;
                    req.ContentLength = data.Length;
                    using (Stream stream = req.GetRequestStream()) stream.Write(data, 0, data.Length);
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) Read(resp, result);
            }
            catch (WebException wex)
            {
                HttpWebResponse resp = wex.Response as HttpWebResponse;
                if (resp != null)
                {
                    using (resp) Read(resp, result);
                }
                else
                {
                    result.Body = wex.Message;
                }
            }
            catch (Exception ex)
            {
                result.Body = ex.Message;
            }
            return result;
        }
    }

    // -------------------------------------------------------------------------
    // Cliente WebSocket RFC 6455 Nativo (Zero Dependencias / TCP_NODELAY + TLS 1.2)
    // Transmite quadros a 30-60 FPS sem overhead HTTP e recebe inputs em tempo real
    // -------------------------------------------------------------------------
    internal sealed class RelayWebSocket
    {
        private readonly object _writeLock = new object();
        private TcpClient _tcp;
        private Stream _stream;
        private Thread _readThread;
        private volatile bool _connected;
        private string _connectedBase = "";
        private Action<Dictionary<string, object>> _onControl;
        private int _maskSeed = Environment.TickCount;

        public bool IsConnected { get { return _connected; } }
        public string ConnectedBase { get { return _connectedBase; } }
        public string ConnectedSession { get { return _connectedSession; } }
        private string _connectedSession = "";

        public bool Connect(string relayBaseUrl, string tenantId, string deviceKey, string sessionId, string relayToken, Action<Dictionary<string, object>> onControl)
        {
            Close();
            try
            {
                if (string.IsNullOrEmpty(relayBaseUrl) || string.IsNullOrEmpty(tenantId) || string.IsNullOrEmpty(deviceKey) ||
                    string.IsNullOrEmpty(sessionId) || string.IsNullOrEmpty(relayToken) || relayToken.IndexOfAny(new char[] { '\r', '\n' }) >= 0)
                    return false;

                Uri httpUri = new Uri(relayBaseUrl.TrimEnd('/'));
                bool secure = string.Equals(httpUri.Scheme, "https", StringComparison.OrdinalIgnoreCase) ||
                              string.Equals(httpUri.Scheme, "wss", StringComparison.OrdinalIgnoreCase);
                // Tela e teclado nunca trafegam sem TLS fora desta maquina.
                if (!secure && !httpUri.IsLoopback) return false;
                string host = httpUri.DnsSafeHost;
                int port = httpUri.IsDefaultPort ? (secure ? 443 : 80) : httpUri.Port;
                string basePath = httpUri.AbsolutePath.TrimEnd('/');
                string wsPath = basePath + "/ws/nexusdesk?tenantId=" + Uri.EscapeDataString(tenantId) +
                    "&deviceKey=" + Uri.EscapeDataString(deviceKey) +
                    "&sessionId=" + Uri.EscapeDataString(sessionId) + "&client=nexusdesk-agent";

                TcpClient tcp = new TcpClient();
                tcp.NoDelay = true;
                tcp.SendBufferSize = 262144;
                tcp.ReceiveBufferSize = 131072;
                tcp.SendTimeout = 4000;
                tcp.ReceiveTimeout = 45000;

                IAsyncResult ar = tcp.BeginConnect(host, port, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(3500, false))
                {
                    try { tcp.Close(); } catch { }
                    return false;
                }
                tcp.EndConnect(ar);
                tcp.NoDelay = true;

                Stream stream = tcp.GetStream();
                if (secure)
                {
                    SslStream ssl = new SslStream(stream, false);
                    ssl.AuthenticateAsClient(host, null, (SslProtocols)3072, false);
                    stream = ssl;
                }

                byte[] keyBytes = new byte[16];
                using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) rng.GetBytes(keyBytes);
                string wsKey = Convert.ToBase64String(keyBytes);
                string hostHeader = ((secure && port == 443) || (!secure && port == 80))
                    ? host
                    : (host + ":" + port.ToString(CultureInfo.InvariantCulture));

                string handshake =
                    "GET " + wsPath + " HTTP/1.1\r\n" +
                    "Host: " + hostHeader + "\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Key: " + wsKey + "\r\n" +
                    "Sec-WebSocket-Version: 13\r\n" +
                    "X-Relay-Token: " + relayToken + "\r\n" +
                    "User-Agent: NexusITAM-Agent/" + AgentInfo.Version + "\r\n\r\n";

                byte[] reqBytes = Encoding.ASCII.GetBytes(handshake);
                stream.Write(reqBytes, 0, reqBytes.Length);
                stream.Flush();

                string respHeaders = ReadHttpHeaders(stream, 8192);
                if (string.IsNullOrEmpty(respHeaders) || !respHeaders.StartsWith("HTTP/1.1 101", StringComparison.OrdinalIgnoreCase))
                {
                    try { stream.Close(); } catch { }
                    try { tcp.Close(); } catch { }
                    return false;
                }

                _tcp = tcp;
                _stream = stream;
                _onControl = onControl;
                _connectedBase = relayBaseUrl.TrimEnd('/');
                _connectedSession = sessionId;
                _connected = true;

                _readThread = new Thread(ReceiveLoop);
                _readThread.IsBackground = true;
                _readThread.Name = "NexusDeskWsReader";
                _readThread.Start();
                return true;
            }
            catch
            {
                Close();
                return false;
            }
        }

        private static string ReadHttpHeaders(Stream stream, int maxBytes)
        {
            MemoryStream ms = new MemoryStream(512);
            int state = 0;
            while (ms.Length < maxBytes)
            {
                int b = stream.ReadByte();
                if (b < 0) break;
                ms.WriteByte((byte)b);
                if (state == 0 && b == '\r') state = 1;
                else if (state == 1 && b == '\n') state = 2;
                else if (state == 2 && b == '\r') state = 3;
                else if (state == 3 && b == '\n') return Encoding.ASCII.GetString(ms.ToArray());
                else state = (b == '\r') ? 1 : 0;
            }
            return "";
        }

        public bool SendText(string text, out int sendElapsedMs)
        {
            sendElapsedMs = 0;
            if (!_connected || _stream == null || text == null) return false;
            Stopwatch sw = Stopwatch.StartNew();
            try
            {
                byte[] payload = Encoding.UTF8.GetBytes(text);
                SendFrame(0x81, payload);
                sw.Stop();
                sendElapsedMs = (int)sw.ElapsedMilliseconds;
                return true;
            }
            catch
            {
                Close();
                return false;
            }
        }

        public bool SendPing()
        {
            int ignored;
            return SendText("{\"action\":\"ping\"}", out ignored);
        }

        private void SendFrame(byte firstByte, byte[] payload)
        {
            int len = payload != null ? payload.Length : 0;
            int headerLen = len <= 125 ? 6 : (len <= 65535 ? 8 : 14);
            byte[] packet = new byte[headerLen + len];
            packet[0] = firstByte;

            int maskOffset;
            if (len <= 125)
            {
                packet[1] = (byte)(0x80 | len);
                maskOffset = 2;
            }
            else if (len <= 65535)
            {
                packet[1] = 0x80 | 126;
                packet[2] = (byte)((len >> 8) & 0xFF);
                packet[3] = (byte)(len & 0xFF);
                maskOffset = 4;
            }
            else
            {
                packet[1] = 0x80 | 127;
                long l = len;
                for (int i = 7; i >= 0; i--)
                {
                    packet[2 + i] = (byte)(l & 0xFF);
                    l >>= 8;
                }
                maskOffset = 10;
            }

            int seed = Interlocked.Add(ref _maskSeed, 0x3C6EF35F);
            byte m0 = (byte)((seed & 0xFF) | 1);
            byte m1 = (byte)(((seed >> 8) & 0xFF) ^ 0x5A);
            byte m2 = (byte)(((seed >> 16) & 0xFF) ^ 0xA5);
            byte m3 = (byte)(((seed >> 24) & 0xFF) | 2);
            packet[maskOffset] = m0;
            packet[maskOffset + 1] = m1;
            packet[maskOffset + 2] = m2;
            packet[maskOffset + 3] = m3;

            int dataOffset = maskOffset + 4;
            for (int i = 0; i < len; i++)
            {
                byte maskByte = (i & 3) == 0 ? m0 : ((i & 3) == 1 ? m1 : ((i & 3) == 2 ? m2 : m3));
                packet[dataOffset + i] = (byte)(payload[i] ^ maskByte);
            }

            lock (_writeLock)
            {
                Stream s = _stream;
                if (s == null || !_connected) throw new IOException("WebSocket desconectado.");
                s.Write(packet, 0, packet.Length);
                s.Flush();
            }
        }

        private static bool ReadExact(Stream s, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                int n = s.Read(buffer, offset, count - offset);
                if (n <= 0) return false;
                offset += n;
            }
            return true;
        }

        private void ReceiveLoop()
        {
            byte[] hdr = new byte[2];
            byte[] ext2 = new byte[2];
            byte[] ext8 = new byte[8];
            byte[] mask = new byte[4];
            MemoryStream frag = null;

            try
            {
                while (_connected && _stream != null)
                {
                    Stream s = _stream;
                    if (!ReadExact(s, hdr, 2)) break;

                    bool fin = (hdr[0] & 0x80) != 0;
                    int opcode = hdr[0] & 0x0F;
                    bool masked = (hdr[1] & 0x80) != 0;
                    long payloadLen = hdr[1] & 0x7F;

                    if (payloadLen == 126)
                    {
                        if (!ReadExact(s, ext2, 2)) break;
                        payloadLen = (ext2[0] << 8) | ext2[1];
                    }
                    else if (payloadLen == 127)
                    {
                        if (!ReadExact(s, ext8, 8)) break;
                        payloadLen = 0;
                        for (int i = 0; i < 8; i++) payloadLen = (payloadLen << 8) | ext8[i];
                    }

                    if (payloadLen < 0 || payloadLen > 4 * 1024 * 1024) break;
                    if (masked && !ReadExact(s, mask, 4)) break;

                    byte[] data = new byte[(int)payloadLen];
                    if (payloadLen > 0 && !ReadExact(s, data, (int)payloadLen)) break;

                    if (masked)
                    {
                        for (int i = 0; i < data.Length; i++) data[i] = (byte)(data[i] ^ mask[i & 3]);
                    }

                    if (opcode == 0x8) // Close
                    {
                        break;
                    }
                    if (opcode == 0x9) // Ping -> Pong
                    {
                        try { SendFrame(0x8A, data); } catch { break; }
                        continue;
                    }
                    if (opcode == 0xA) // Pong
                    {
                        continue;
                    }

                    if (opcode == 0x1 || opcode == 0x0)
                    {
                        if (!fin)
                        {
                            if (frag == null) frag = new MemoryStream();
                            frag.Write(data, 0, data.Length);
                            if (frag.Length > 4 * 1024 * 1024) break;
                            continue;
                        }
                        byte[] complete = data;
                        if (frag != null)
                        {
                            frag.Write(data, 0, data.Length);
                            complete = frag.ToArray();
                            frag.Dispose();
                            frag = null;
                        }
                        HandleIncomingJson(Encoding.UTF8.GetString(complete));
                    }
                }
            }
            catch { }
            finally
            {
                if (frag != null) frag.Dispose();
                Close();
            }
        }

        private void HandleIncomingJson(string rawJson)
        {
            if (string.IsNullOrEmpty(rawJson)) return;
            Dictionary<string, object> msg = Json.ParseObject(rawJson);
            if (msg == null) return;
            string ev = Json.Str(msg, "event");
            if (ev == "auth.rejected")
            {
                Close();
                return;
            }
            if (ev == "remote.control" && _onControl != null)
            {
                Dictionary<string, object> data = Json.Map(msg, "data") ?? msg;
                try { _onControl(data); } catch { }
            }
        }

        public void Close()
        {
            _connected = false;
            _connectedBase = "";
            _connectedSession = "";
            Stream s = Interlocked.Exchange(ref _stream, null);
            TcpClient t = Interlocked.Exchange(ref _tcp, null);
            if (s != null) { try { s.Close(); } catch { } }
            if (t != null) { try { t.Close(); } catch { } }
        }
    }

    internal class CloudClient
    {
        private readonly AgentConfig _cfg;
        private readonly DeviceCredential _cred;
        private readonly object _tokenLock = new object();
        private string _idToken = "";
        private DateTime _idTokenExpiresUtc = DateTime.MinValue;
        private long _skewTicks;

        public string LastError = "";

        public CloudClient(AgentConfig cfg, DeviceCredential cred)
        {
            _cfg = cfg;
            _cred = cred;
        }

        public DeviceCredential Credential { get { return _cred; } }

        /// <summary>Hora do servidor (corrige relogio errado da maquina).</summary>
        public DateTime ServerNowUtc
        {
            get { return DateTime.UtcNow.AddTicks(Interlocked.Read(ref _skewTicks)); }
        }

        public DateTime ToLocalClock(DateTime serverUtc)
        {
            return serverUtc.AddTicks(-Interlocked.Read(ref _skewTicks));
        }

        private void NoteServerTime(DateTime serverUtc)
        {
            Interlocked.Exchange(ref _skewTicks, (serverUtc - DateTime.UtcNow).Ticks);
        }

        public bool EnsureToken()
        {
            lock (_tokenLock)
            {
                if (!string.IsNullOrEmpty(_idToken) && DateTime.UtcNow < _idTokenExpiresUtc) return true;
                string url = _cfg.TokenBase() + "/token?key=" + Uri.EscapeDataString(_cfg.ApiKey());
                string body = "grant_type=refresh_token&refresh_token=" + Uri.EscapeDataString(_cred.refreshToken);
                HttpResult r = Http.Send("POST", url, body, "application/x-www-form-urlencoded", null, 20000);
                if (r.Status != 200)
                {
                    LastError = "Renovacao da sessao falhou (" + r.Status + "): " + Http.Brief(r.Body);
                    return false;
                }
                Dictionary<string, object> d = Json.ParseObject(r.Body);
                _idToken = Json.Str(d, "id_token");
                long expires = Json.Long(d, "expires_in", 3600);
                if (expires <= 0)
                {
                    long.TryParse(Json.Str(d, "expires_in"), out expires);
                }
                _idTokenExpiresUtc = DateTime.UtcNow.AddSeconds(Math.Max(300, expires - 300));
                return !string.IsNullOrEmpty(_idToken);
            }
        }

        private void InvalidateToken()
        {
            lock (_tokenLock) _idToken = "";
        }

        private string DocUrl(string collection, string docId)
        {
            return _cfg.FirestoreBase() + "/projects/" + Uri.EscapeDataString(_cfg.ProjectId()) +
                "/databases/(default)/documents/" + collection + "/" + Uri.EscapeDataString(docId);
        }

        private HttpResult Authed(string method, string url, string body, int timeoutMs)
        {
            if (!EnsureToken()) return new HttpResult { Status = 0, Body = LastError };
            HttpResult r = Http.Send(method, url, body, "application/json; charset=utf-8", _idToken, timeoutMs);
            if (r.Status == 401)
            {
                InvalidateToken();
                if (EnsureToken()) r = Http.Send(method, url, body, "application/json; charset=utf-8", _idToken, timeoutMs);
            }
            if (r.ServerDateUtc.HasValue) NoteServerTime(r.ServerDateUtc.Value);
            if (r.Status < 200 || r.Status >= 300) LastError = method + " " + r.Status + ": " + Http.Brief(r.Body);
            return r;
        }

        public RemoteDoc Get(string collection, string docId, out int status)
        {
            HttpResult r = Authed("GET", DocUrl(collection, docId), null, 15000);
            status = r.Status;
            return r.Status == 200 ? FirestoreWire.ParseDocument(r.Body) : null;
        }

        /// <summary>
        /// Grava so os campos da mascara (campo da mascara ausente em `fields` e
        /// apagado). `returnFields` limita o que volta na resposta.
        /// </summary>
        public RemoteDoc Patch(string collection, string docId, Dictionary<string, object> fields,
            ICollection<string> updateMask, ICollection<string> returnFields, int timeoutMs, out int status)
        {
            StringBuilder url = new StringBuilder(DocUrl(collection, docId));
            char sep = '?';
            if (updateMask != null)
            {
                foreach (string f in updateMask)
                {
                    url.Append(sep).Append("updateMask.fieldPaths=").Append(Uri.EscapeDataString(f));
                    sep = '&';
                }
            }
            if (returnFields != null)
            {
                foreach (string f in returnFields)
                {
                    url.Append(sep).Append("mask.fieldPaths=").Append(Uri.EscapeDataString(f));
                    sep = '&';
                }
            }
            HttpResult r = Authed("PATCH", url.ToString(), FirestoreWire.BuildDocumentJson(fields), timeoutMs);
            status = r.Status;
            if (r.Status != 200) return null;
            RemoteDoc doc = FirestoreWire.ParseDocument(r.Body);
            if (doc != null && doc.UpdateTime.HasValue) NoteServerTime(doc.UpdateTime.Value);
            return doc;
        }

        public bool Delete(string collection, string docId, out int status)
        {
            HttpResult r = Authed("DELETE", DocUrl(collection, docId), null, 15000);
            status = r.Status;
            return r.Status == 200;
        }
    }

    internal static class Crypto
    {
        public static string Sha256Hex(string text)
        {
            return Sha256HexBytes(Encoding.UTF8.GetBytes(text ?? ""));
        }

        public static string Sha256HexBytes(byte[] bytes)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(bytes ?? new byte[0]);
                StringBuilder sb = new StringBuilder(64);
                foreach (byte b in hash) sb.Append(b.ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }
    }

    internal static class Enrollment
    {
        /// <summary>
        /// Cria a identidade da maquina (login anonimo) e a matricula na empresa,
        /// provando o token sem grava-lo: sha256(token:uid).
        /// </summary>
        public static DeviceCredential Enroll(AgentConfig cfg, string deviceKey, out string error)
        {
            error = null;
            if (string.IsNullOrEmpty(cfg.tenantId) || string.IsNullOrEmpty(cfg.agentToken))
            {
                error = "Informe o ID da empresa e o token do agente (Agente ITAM > Instalar, no painel web).";
                return null;
            }
            if (string.IsNullOrEmpty(cfg.ApiKey()))
            {
                error = "Chave de API ausente no config.json. Baixe o instalador novamente no painel.";
                return null;
            }

            HttpResult signUp = Http.Send("POST",
                cfg.AuthBase() + "/accounts:signUp?key=" + Uri.EscapeDataString(cfg.ApiKey()),
                "{\"returnSecureToken\":true}", "application/json", null, 20000);
            if (signUp.Status != 200)
            {
                error = signUp.Body.Contains("OPERATION_NOT_ALLOWED") || signUp.Body.Contains("ADMIN_ONLY_OPERATION")
                    ? "O login anonimo esta desativado no Firebase (Authentication > Metodo de login > Anonimo)."
                    : "Falha ao criar a identidade da maquina (" + signUp.Status + "): " + Http.Brief(signUp.Body);
                return null;
            }
            Dictionary<string, object> account = Json.ParseObject(signUp.Body);
            string uid = Json.Str(account, "localId");
            string idToken = Json.Str(account, "idToken");
            string refresh = Json.Str(account, "refreshToken");

            Dictionary<string, object> fields = new Dictionary<string, object>();
            fields["tenantId"] = cfg.tenantId;
            fields["deviceKey"] = deviceKey;
            fields["tokenProof"] = Crypto.Sha256Hex(cfg.agentToken + ":" + uid);
            fields["hostname"] = Environment.MachineName;
            fields["agentVersion"] = AgentInfo.Version;
            fields["createdAt"] = DateTime.UtcNow;

            string url = cfg.FirestoreBase() + "/projects/" + Uri.EscapeDataString(cfg.ProjectId()) +
                "/databases/(default)/documents/agentEnrollments/" + Uri.EscapeDataString(uid) + "?currentDocument.exists=false";
            HttpResult write = Http.Send("PATCH", url, FirestoreWire.BuildDocumentJson(fields), "application/json; charset=utf-8", idToken, 20000);
            if (write.Status != 200)
            {
                error = write.Status == 403
                    ? "A empresa recusou a matricula: token do agente invalido (gere outro no painel), ID da empresa incorreto ou empresa suspensa."
                    : "Falha ao matricular a maquina (" + write.Status + "): " + Http.Brief(write.Body);
                return null;
            }

            DeviceCredential cred = new DeviceCredential();
            cred.uid = uid;
            cred.refreshToken = refresh;
            cred.tenantId = cfg.tenantId;
            cred.deviceKey = deviceKey;
            cred.projectId = cfg.ProjectId();
            cred.enrolledAt = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            return cred;
        }
    }

    internal class AccessRestrictionsPolicy
    {
        public bool Enabled = false;
        public List<string> BlockedDomains = new List<string>();
        public int DownloadRestriction = 0; // 0=normal, 1=perigosos, 2=maliciosos/incomuns, 3=todos
        public bool BlockUserDirExecutables = false;
        public bool BlockExtensions = false;
        public bool DisableDnsOverHttps = false;
        public List<string> BlockedProcesses = new List<string>();

        public static AccessRestrictionsPolicy From(Dictionary<string, object> fields)
        {
            AccessRestrictionsPolicy p = new AccessRestrictionsPolicy();
            if (fields == null) return p;
            p.Enabled = Json.Bool(fields, "enabled", false);
            long dl = Json.Long(fields, "downloadRestriction", 0);
            if (dl < 0) dl = 0;
            if (dl > 3) dl = 3;
            p.DownloadRestriction = (int)dl;
            p.BlockUserDirExecutables = Json.Bool(fields, "blockUserDirExecutables", false);
            p.BlockExtensions = Json.Bool(fields, "blockExtensions", false);
            p.DisableDnsOverHttps = Json.Bool(fields, "disableDnsOverHttps", false);
            object domains;
            if (fields.TryGetValue("blockedDomains", out domains) && domains is System.Collections.IEnumerable && !(domains is string))
            {
                foreach (object item in (System.Collections.IEnumerable)domains)
                {
                    string s = item as string;
                    if (!string.IsNullOrEmpty(s)) p.BlockedDomains.Add(s.Trim());
                }
            }
            object procs;
            if (fields.TryGetValue("blockedProcesses", out procs) && procs is System.Collections.IEnumerable && !(procs is string))
            {
                foreach (object item in (System.Collections.IEnumerable)procs)
                {
                    string s = item as string;
                    if (!string.IsNullOrEmpty(s)) p.BlockedProcesses.Add(s.Trim());
                }
            }
            return p;
        }

        public Dictionary<string, object> ToDictionary()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["enabled"] = Enabled;
            d["downloadRestriction"] = DownloadRestriction;
            d["blockUserDirExecutables"] = BlockUserDirExecutables;
            d["blockExtensions"] = BlockExtensions;
            d["disableDnsOverHttps"] = DisableDnsOverHttps;
            d["blockedDomains"] = BlockedDomains.ToArray();
            d["blockedProcesses"] = BlockedProcesses.ToArray();
            return d;
        }
    }

    internal class AgentPolicy
    {
        public const int DefaultHeartbeatSeconds = 180;
        public const int MinHeartbeatSeconds = 30;
        public const int MaxHeartbeatSeconds = 1800;

        public string RemoteAccess = "consent";
        public bool CommandsEnabled = true;
        public int HeartbeatSeconds = DefaultHeartbeatSeconds;
        public bool KeepAwakeOnAc = false;
        public AccessRestrictionsPolicy AccessRestrictions = new AccessRestrictionsPolicy();
        /// <summary>Tipos de comando liberados pela empresa (null = todos, empresas anteriores a 3.6).</summary>
        public HashSet<string> AllowedCommands;

        public bool Allows(string commandType)
        {
            return CommandsEnabled && (AllowedCommands == null || AllowedCommands.Contains(commandType ?? ""));
        }

        public static AgentPolicy From(Dictionary<string, object> fields)
        {
            AgentPolicy p = new AgentPolicy();
            if (fields == null) return p;
            string mode = Json.Str(fields, "remoteAccess");
            if (mode == "disabled" || mode == "consent" || mode == "unattended") p.RemoteAccess = mode;
            p.CommandsEnabled = Json.Bool(fields, "commandsEnabled", true);
            p.HeartbeatSeconds = (int)Math.Max(MinHeartbeatSeconds, Math.Min(MaxHeartbeatSeconds, Json.Long(fields, "heartbeatSeconds", DefaultHeartbeatSeconds)));
            p.KeepAwakeOnAc = Json.Bool(fields, "keepAwakeOnAc", false);
            p.AccessRestrictions = AccessRestrictionsPolicy.From(Json.Map(fields, "accessRestrictions"));
            object allowed;
            if (fields.TryGetValue("allowedCommands", out allowed) && allowed is System.Collections.IEnumerable && !(allowed is string))
            {
                p.AllowedCommands = new HashSet<string>(StringComparer.Ordinal);
                foreach (object item in (System.Collections.IEnumerable)allowed)
                {
                    string type = item as string;
                    if (!string.IsNullOrEmpty(type)) p.AllowedCommands.Add(type);
                }
            }
            return p;
        }

        public Dictionary<string, object> ToDictionary()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["remoteAccess"] = RemoteAccess;
            d["commandsEnabled"] = CommandsEnabled;
            d["heartbeatSeconds"] = HeartbeatSeconds;
            d["keepAwakeOnAc"] = KeepAwakeOnAc;
            if (AllowedCommands != null)
            {
                List<string> list = new List<string>(AllowedCommands);
                d["allowedCommands"] = list.ToArray();
            }
            d["accessRestrictions"] = AccessRestrictions != null ? AccessRestrictions.ToDictionary() : new AccessRestrictionsPolicy().ToDictionary();
            return d;
        }

        public void SaveCache(string path)
        {
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                string tmp = path + ".tmp";
                File.WriteAllText(tmp, Json.Serializer.Serialize(ToDictionary()), new UTF8Encoding(false));
                File.Copy(tmp, path, true);
                try { File.Delete(tmp); } catch { }
            }
            catch { }
        }

        public static AgentPolicy LoadCache(string path)
        {
            try
            {
                if (!File.Exists(path)) return null;
                Dictionary<string, object> raw = Json.Serializer.DeserializeObject(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>;
                if (raw == null) return null;
                return From(raw);
            }
            catch
            {
                return null;
            }
        }
    }

    /// <summary>
    /// Aplica e reverte politicas nativas de controle de acesso no Windows (3.9+):
    ///  - Bloqueio de sites/redes sociais (Chrome/Edge/Firefox via HKLM\SOFTWARE\Policies + hosts)
    ///  - Restricao de downloads e extensoes nos navegadores
    ///  - Bloqueio de executaveis em Downloads/Desktop/Temp para usuarios padrao (SRP PolicyScope=1)
    ///  - Encerramento automatico de processos bloqueados
    /// Auto-protecao: nunca bloqueia hosts do Nexus ITAM/Firebase/Windows Update nem processos criticos.
    /// </summary>
    internal static class AccessPolicyEnforcer
    {
        private const string MarkerKeyPath = @"SOFTWARE\NexusITAM\AccessControl";
        private const string ChromePolicyPath = @"SOFTWARE\Policies\Google\Chrome";
        private const string EdgePolicyPath = @"SOFTWARE\Policies\Microsoft\Edge";
        private const string FirefoxPolicyPath = @"SOFTWARE\Policies\Mozilla\Firefox";
        private const string SrpRootPath = @"SOFTWARE\Policies\Microsoft\Windows\Safer\CodeIdentifiers";
        private const string HostsBegin = "# BEGIN NEXUS ITAM BLOCKLIST";
        private const string HostsEnd = "# END NEXUS ITAM BLOCKLIST";

        private static readonly Regex DomainRegex = new Regex(
            @"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly Regex ProcessRegex = new Regex(
            @"^[a-z0-9._-]{2,64}$",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly string[] ProtectedDomainSuffixes =
        {
            "itam-nexus.web.app",
            "portal-itam-nexus.web.app",
            "itam-nexus.firebaseapp.com",
            "googleapis.com",
            "firebaseapp.com",
            "firebaseio.com",
            "gstatic.com",
            "sslip.io",
            "windowsupdate.com",
            "digicert.com",
            "localhost"
        };

        private static readonly HashSet<string> ProtectedProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "nexusagent", "explorer", "svchost", "lsass", "csrss", "winlogon", "wininit",
            "services", "smss", "system", "registry", "dwm", "conhost", "cmd", "powershell",
            "pwsh", "taskmgr", "mmc", "msiexec", "spoolsv", "searchindexer", "msmpeng",
            "securityhealthservice", "sihost", "ctfmon", "taskhostw", "runtimebroker",
            "applicationframehost", "dllhost", "fontdrvhost", "audiodg", "wmiprvse",
            "trustedinstaller", "tiworker"
        };

        private static readonly string[] SrpDisallowedGuids =
        {
            "{9A0E4B10-3900-4C01-9F00-000000000001}",
            "{9A0E4B10-3900-4C01-9F00-000000000002}",
            "{9A0E4B10-3900-4C01-9F00-000000000003}",
            "{9A0E4B10-3900-4C01-9F00-000000000004}",
            "{9A0E4B10-3900-4C01-9F00-000000000005}"
        };

        private static readonly string[] SrpDisallowedPaths =
        {
            @"%USERPROFILE%\Downloads\*",
            @"%USERPROFILE%\Desktop\*.exe",
            @"%USERPROFILE%\Desktop\*.msi",
            @"%LOCALAPPDATA%\Temp\*.exe",
            @"%LOCALAPPDATA%\Temp\*.msi"
        };

        private static readonly string[] SrpDisallowedDescriptions =
        {
            "Nexus ITAM: bloqueia executaveis na pasta Downloads",
            "Nexus ITAM: bloqueia .exe na Area de Trabalho",
            "Nexus ITAM: bloqueia .msi na Area de Trabalho",
            "Nexus ITAM: bloqueia .exe temporarios",
            "Nexus ITAM: bloqueia .msi temporarios"
        };

        private const string SrpAllowNexusGuid = "{9A0E4B10-3900-4C01-9F00-000000000010}";

        private static readonly object Sync = new object();
        private static string _lastAppliedSignature;
        private static int _lastBlockedDomainsCount;
        private static int _lastBlockedProcessesCount;
        private static readonly Dictionary<string, DateTime> _lastKillAudit = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);

        public static int LastBlockedDomainsCount { get { lock (Sync) { return _lastBlockedDomainsCount; } } }
        public static int LastBlockedProcessesCount { get { lock (Sync) { return _lastBlockedProcessesCount; } } }

        public static bool IsEffectivelyActive(AccessRestrictionsPolicy pol)
        {
            return pol != null && pol.Enabled && !LocalPolicy.DisableAccessControl;
        }

        public static Dictionary<string, object> Snapshot(AccessRestrictionsPolicy pol)
        {
            bool active = IsEffectivelyActive(pol);
            Dictionary<string, object> s = new Dictionary<string, object>();
            s["active"] = active;
            s["blockedByLocalPolicy"] = LocalPolicy.DisableAccessControl;
            s["blockedDomainsCount"] = active ? LastBlockedDomainsCount : 0;
            s["downloadRestriction"] = active && pol != null ? pol.DownloadRestriction : 0;
            s["blockUserDirExecutables"] = active && pol != null && pol.BlockUserDirExecutables;
            s["blockExtensions"] = active && pol != null && pol.BlockExtensions;
            s["disableDnsOverHttps"] = active && pol != null && pol.DisableDnsOverHttps;
            s["blockedProcessesCount"] = active ? LastBlockedProcessesCount : 0;
            return s;
        }

        private static bool IsProtectedDomain(string host, HashSet<string> trusted)
        {
            if (trusted != null && trusted.Contains(host)) return true;
            for (int i = 0; i < ProtectedDomainSuffixes.Length; i++)
            {
                string suf = ProtectedDomainSuffixes[i];
                if (string.Equals(host, suf, StringComparison.OrdinalIgnoreCase) ||
                    host.EndsWith("." + suf, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        public static List<string> SanitizeDomains(IEnumerable<string> raw, AgentConfig cfg)
        {
            List<string> list = new List<string>();
            if (raw == null) return list;
            HashSet<string> trusted = TrustedHosts.For(cfg);
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string entry in raw)
            {
                if (string.IsNullOrEmpty(entry)) continue;
                string s = entry.Trim().ToLowerInvariant();
                if (s.StartsWith("http://", StringComparison.Ordinal)) s = s.Substring(7);
                else if (s.StartsWith("https://", StringComparison.Ordinal)) s = s.Substring(8);
                int slash = s.IndexOfAny(new char[] { '/', '?', '#' });
                if (slash >= 0) s = s.Substring(0, slash);
                int colon = s.IndexOf(':');
                if (colon >= 0) s = s.Substring(0, colon);
                while (s.StartsWith("*.", StringComparison.Ordinal)) s = s.Substring(2);
                if (s.StartsWith("www.", StringComparison.Ordinal) && s.Length > 4) s = s.Substring(4);
                s = s.Trim('.');
                if (s.Length < 4 || s.Length > 253) continue;
                if (!DomainRegex.IsMatch(s)) continue;
                if (IsProtectedDomain(s, trusted)) continue;
                if (seen.Add(s))
                {
                    list.Add(s);
                    if (list.Count >= 100) break;
                }
            }
            list.Sort(StringComparer.Ordinal);
            return list;
        }

        public static List<string> SanitizeProcesses(IEnumerable<string> raw)
        {
            List<string> list = new List<string>();
            if (raw == null) return list;
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string entry in raw)
            {
                if (string.IsNullOrEmpty(entry)) continue;
                string s = entry.Trim().ToLowerInvariant();
                int sep = s.LastIndexOfAny(new char[] { '\\', '/' });
                if (sep >= 0) s = s.Substring(sep + 1);
                if (s.EndsWith(".exe", StringComparison.Ordinal)) s = s.Substring(0, s.Length - 4);
                s = s.Trim();
                if (!ProcessRegex.IsMatch(s)) continue;
                if (ProtectedProcesses.Contains(s)) continue;
                if (seen.Add(s))
                {
                    list.Add(s);
                    if (list.Count >= 40) break;
                }
            }
            list.Sort(StringComparer.Ordinal);
            return list;
        }

        private static bool HasManagedMarkers()
        {
            try
            {
                using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                using (RegistryKey k = hklm.OpenSubKey(MarkerKeyPath))
                {
                    if (k != null) return true;
                }
            }
            catch { }
            try
            {
                string hostsPath = HostsFilePath();
                if (File.Exists(hostsPath))
                {
                    string content = File.ReadAllText(hostsPath, Encoding.UTF8);
                    if (content.IndexOf(HostsBegin, StringComparison.Ordinal) >= 0) return true;
                }
            }
            catch { }
            return false;
        }

        private static string HostsFilePath()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"drivers\etc\hosts");
        }

        public static void Apply(AccessRestrictionsPolicy pol, AgentConfig cfg)
        {
            lock (Sync)
            {
                bool active = IsEffectivelyActive(pol);
                List<string> domains = active ? SanitizeDomains(pol.BlockedDomains, cfg) : new List<string>();
                List<string> procs = active ? SanitizeProcesses(pol.BlockedProcesses) : new List<string>();
                int dlLevel = active ? pol.DownloadRestriction : 0;
                bool srp = active && pol.BlockUserDirExecutables;
                bool ext = active && pol.BlockExtensions;
                bool noDoh = active && pol.DisableDnsOverHttps;

                string sig = string.Format(
                    CultureInfo.InvariantCulture,
                    "{0}|{1}|{2}|{3}|{4}|{5}|{6}",
                    active ? "1" : "0",
                    dlLevel,
                    srp ? "1" : "0",
                    ext ? "1" : "0",
                    noDoh ? "1" : "0",
                    string.Join(",", domains.ToArray()),
                    string.Join(",", procs.ToArray()));

                if (string.Equals(sig, _lastAppliedSignature, StringComparison.Ordinal)) return;

                _lastBlockedDomainsCount = domains.Count;
                _lastBlockedProcessesCount = procs.Count;

                if (!active)
                {
                    bool hadMarkers = HasManagedMarkers();
                    if (hadMarkers)
                    {
                        RemoveAllInternal(true);
                    }
                    _lastAppliedSignature = sig;
                    return;
                }

                try
                {
                    ApplyChromiumPolicies(ChromePolicyPath, domains, dlLevel, ext, noDoh);
                    ApplyChromiumPolicies(EdgePolicyPath, domains, dlLevel, ext, noDoh);
                    ApplyFirefoxPolicies(domains, ext, noDoh);
                    UpdateHostsFile(domains);
                    ApplySrpRules(srp);
                    WriteMarker(domains.Count > 0, dlLevel > 0, ext, noDoh, srp, domains.Count);
                    _lastAppliedSignature = sig;

                    string summary = string.Format(
                        CultureInfo.InvariantCulture,
                        "Politica de controle de acesso aplicada: {0} dominio(s), downloads={1}, SRP={2}, extensoes={3}, DoH-off={4}, {5} processo(s).",
                        domains.Count, dlLevel, srp ? "on" : "off", ext ? "on" : "off", noDoh ? "on" : "off", procs.Count);
                    AgentLog.Write(summary);
                    EventAudit.Write(EventAudit.AccessPolicyApplied, EventLogEntryType.Information, summary);
                }
                catch (Exception ex)
                {
                    AgentLog.Write("Falha ao aplicar politica de controle de acesso: {0}", ex.Message);
                }
            }
        }

        public static void RemoveAll()
        {
            lock (Sync)
            {
                RemoveAllInternal(HasManagedMarkers());
                _lastAppliedSignature = null;
                _lastBlockedDomainsCount = 0;
                _lastBlockedProcessesCount = 0;
            }
        }

        private static void RemoveAllInternal(bool logAudit)
        {
            try
            {
                bool managedUrls = ReadMarkerFlag("ManagedUrls", true);
                bool managedDl = ReadMarkerFlag("ManagedDownload", true);
                bool managedExt = ReadMarkerFlag("ManagedExtensions", true);
                bool managedDoh = ReadMarkerFlag("ManagedDoh", true);

                RemoveChromiumPolicies(ChromePolicyPath, managedUrls, managedDl, managedExt, managedDoh);
                RemoveChromiumPolicies(EdgePolicyPath, managedUrls, managedDl, managedExt, managedDoh);
                RemoveFirefoxPolicies(managedUrls, managedExt, managedDoh);
                UpdateHostsFile(new List<string>());
                ApplySrpRules(false);
                DeleteMarker();

                if (logAudit)
                {
                    string msg = LocalPolicy.DisableAccessControl
                        ? "Politicas de controle de acesso removidas (desativadas por GPO local DisableAccessControl)."
                        : "Politicas de controle de acesso removidas (desativadas pela empresa ou desinstalacao).";
                    AgentLog.Write(msg);
                    EventAudit.Write(EventAudit.AccessPolicyRemoved, EventLogEntryType.Information, msg);
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Falha ao remover politicas de controle de acesso: {0}", ex.Message);
            }
        }

        private static bool ReadMarkerFlag(string name, bool fallback)
        {
            try
            {
                using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                using (RegistryKey k = hklm.OpenSubKey(MarkerKeyPath))
                {
                    if (k == null) return fallback;
                    object v = k.GetValue(name);
                    if (v == null) return fallback;
                    return Convert.ToInt32(v, CultureInfo.InvariantCulture) != 0;
                }
            }
            catch { return fallback; }
        }

        private static void WriteMarker(bool urls, bool dl, bool ext, bool doh, bool srp, int domainsCount)
        {
            try
            {
                using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                using (RegistryKey k = hklm.CreateSubKey(MarkerKeyPath))
                {
                    if (k == null) return;
                    k.SetValue("Managed", 1, RegistryValueKind.DWord);
                    k.SetValue("ManagedUrls", urls ? 1 : 0, RegistryValueKind.DWord);
                    k.SetValue("ManagedDownload", dl ? 1 : 0, RegistryValueKind.DWord);
                    k.SetValue("ManagedExtensions", ext ? 1 : 0, RegistryValueKind.DWord);
                    k.SetValue("ManagedDoh", doh ? 1 : 0, RegistryValueKind.DWord);
                    k.SetValue("ManagedSrp", srp ? 1 : 0, RegistryValueKind.DWord);
                    k.SetValue("DomainsCount", domainsCount, RegistryValueKind.DWord);
                    k.SetValue("UpdatedUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture), RegistryValueKind.String);
                }
            }
            catch { }
        }

        private static void DeleteMarker()
        {
            try
            {
                using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                {
                    hklm.DeleteSubKeyTree(MarkerKeyPath, false);
                }
            }
            catch { }
        }

        private static void ApplyChromiumPolicies(string basePath, List<string> domains, int dlLevel, bool blockExt, bool disableDoh)
        {
            using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (RegistryKey root = hklm.CreateSubKey(basePath))
            {
                if (root == null) return;

                if (domains.Count > 0)
                {
                    try { root.DeleteSubKeyTree("URLBlocklist", false); } catch { }
                    using (RegistryKey list = root.CreateSubKey("URLBlocklist"))
                    {
                        if (list != null)
                        {
                            for (int i = 0; i < domains.Count; i++)
                            {
                                list.SetValue((i + 1).ToString(CultureInfo.InvariantCulture), domains[i], RegistryValueKind.String);
                            }
                        }
                    }
                }
                else if (ReadMarkerFlag("ManagedUrls", false))
                {
                    try { root.DeleteSubKeyTree("URLBlocklist", false); } catch { }
                }

                if (dlLevel > 0)
                {
                    root.SetValue("DownloadRestrictions", dlLevel, RegistryValueKind.DWord);
                }
                else if (ReadMarkerFlag("ManagedDownload", false))
                {
                    try { root.DeleteValue("DownloadRestrictions", false); } catch { }
                }

                if (blockExt)
                {
                    try { root.DeleteSubKeyTree("ExtensionInstallBlocklist", false); } catch { }
                    using (RegistryKey extKey = root.CreateSubKey("ExtensionInstallBlocklist"))
                    {
                        if (extKey != null) extKey.SetValue("1", "*", RegistryValueKind.String);
                    }
                }
                else if (ReadMarkerFlag("ManagedExtensions", false))
                {
                    try { root.DeleteSubKeyTree("ExtensionInstallBlocklist", false); } catch { }
                }

                if (disableDoh)
                {
                    root.SetValue("DnsOverHttpsMode", "off", RegistryValueKind.String);
                }
                else if (ReadMarkerFlag("ManagedDoh", false))
                {
                    try { root.DeleteValue("DnsOverHttpsMode", false); } catch { }
                }
            }
        }

        private static void RemoveChromiumPolicies(string basePath, bool managedUrls, bool managedDl, bool managedExt, bool managedDoh)
        {
            try
            {
                using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                using (RegistryKey root = hklm.OpenSubKey(basePath, true))
                {
                    if (root == null) return;
                    if (managedUrls) { try { root.DeleteSubKeyTree("URLBlocklist", false); } catch { } }
                    if (managedDl) { try { root.DeleteValue("DownloadRestrictions", false); } catch { } }
                    if (managedExt) { try { root.DeleteSubKeyTree("ExtensionInstallBlocklist", false); } catch { } }
                    if (managedDoh) { try { root.DeleteValue("DnsOverHttpsMode", false); } catch { } }
                }
            }
            catch { }
        }

        private static void ApplyFirefoxPolicies(List<string> domains, bool blockExt, bool disableDoh)
        {
            using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (RegistryKey root = hklm.CreateSubKey(FirefoxPolicyPath))
            {
                if (root == null) return;

                if (domains.Count > 0)
                {
                    try { root.DeleteSubKeyTree(@"WebsiteFilter\Block", false); } catch { }
                    using (RegistryKey block = root.CreateSubKey(@"WebsiteFilter\Block"))
                    {
                        if (block != null)
                        {
                            int idx = 1;
                            for (int i = 0; i < domains.Count; i++)
                            {
                                block.SetValue((idx++).ToString(CultureInfo.InvariantCulture), "*://" + domains[i] + "/*", RegistryValueKind.String);
                                block.SetValue((idx++).ToString(CultureInfo.InvariantCulture), "*://*." + domains[i] + "/*", RegistryValueKind.String);
                            }
                        }
                    }
                }
                else if (ReadMarkerFlag("ManagedUrls", false))
                {
                    try { root.DeleteSubKeyTree(@"WebsiteFilter\Block", false); } catch { }
                }

                if (disableDoh)
                {
                    using (RegistryKey doh = root.CreateSubKey("DNSOverHTTPS"))
                    {
                        if (doh != null) doh.SetValue("Enabled", 0, RegistryValueKind.DWord);
                    }
                }
                else if (ReadMarkerFlag("ManagedDoh", false))
                {
                    try { root.DeleteSubKeyTree("DNSOverHTTPS", false); } catch { }
                }

                if (blockExt)
                {
                    using (RegistryKey addons = root.CreateSubKey("InstallAddonsPermission"))
                    {
                        if (addons != null) addons.SetValue("Default", 0, RegistryValueKind.DWord);
                    }
                }
                else if (ReadMarkerFlag("ManagedExtensions", false))
                {
                    try { root.DeleteSubKeyTree("InstallAddonsPermission", false); } catch { }
                }
            }
        }

        private static void RemoveFirefoxPolicies(bool managedUrls, bool managedExt, bool managedDoh)
        {
            try
            {
                using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                using (RegistryKey root = hklm.OpenSubKey(FirefoxPolicyPath, true))
                {
                    if (root == null) return;
                    if (managedUrls) { try { root.DeleteSubKeyTree(@"WebsiteFilter\Block", false); } catch { } }
                    if (managedDoh) { try { root.DeleteSubKeyTree("DNSOverHTTPS", false); } catch { } }
                    if (managedExt) { try { root.DeleteSubKeyTree("InstallAddonsPermission", false); } catch { } }
                }
            }
            catch { }
        }

        private static void UpdateHostsFile(List<string> domains)
        {
            try
            {
                string path = HostsFilePath();
                string existing = File.Exists(path) ? File.ReadAllText(path, Encoding.UTF8) : "";
                string[] lines = existing.Replace("\r\n", "\n").Split('\n');
                List<string> kept = new List<string>();
                bool inside = false;
                for (int i = 0; i < lines.Length; i++)
                {
                    string trimmed = lines[i].Trim();
                    if (trimmed == HostsBegin) { inside = true; continue; }
                    if (trimmed == HostsEnd) { inside = false; continue; }
                    if (!inside) kept.Add(lines[i]);
                }
                while (kept.Count > 0 && string.IsNullOrEmpty(kept[kept.Count - 1].Trim()))
                {
                    kept.RemoveAt(kept.Count - 1);
                }

                if (domains.Count > 0)
                {
                    if (kept.Count > 0) kept.Add("");
                    kept.Add(HostsBegin);
                    for (int i = 0; i < domains.Count; i++)
                    {
                        kept.Add("0.0.0.0 " + domains[i]);
                        kept.Add("0.0.0.0 www." + domains[i]);
                    }
                    kept.Add(HostsEnd);
                }

                string updated = kept.Count > 0 ? string.Join("\r\n", kept.ToArray()) + "\r\n" : "";
                if (string.Equals(existing, updated, StringComparison.Ordinal)) return;

                try
                {
                    if (File.Exists(path))
                    {
                        FileAttributes attrs = File.GetAttributes(path);
                        if ((attrs & FileAttributes.ReadOnly) != 0)
                        {
                            File.SetAttributes(path, attrs & ~FileAttributes.ReadOnly);
                        }
                    }
                }
                catch { }

                File.WriteAllText(path, updated, new UTF8Encoding(false));
                FlushDns();
            }
            catch (Exception ex)
            {
                AgentLog.Write("Falha ao atualizar arquivo hosts: {0}", ex.Message);
            }
        }

        private static void FlushDns()
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "ipconfig.exe"),
                    "/flushdns");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                using (Process p = Process.Start(psi))
                {
                    if (p != null) p.WaitForExit(4000);
                }
            }
            catch { }
        }

        private static void ApplySrpRules(bool enabled)
        {
            try
            {
                using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                {
                    if (!enabled)
                    {
                        using (RegistryKey dis = hklm.OpenSubKey(SrpRootPath + @"\0\Paths", true))
                        {
                            if (dis != null)
                            {
                                for (int i = 0; i < SrpDisallowedGuids.Length; i++)
                                {
                                    try { dis.DeleteSubKeyTree(SrpDisallowedGuids[i], false); } catch { }
                                }
                            }
                        }
                        using (RegistryKey allow = hklm.OpenSubKey(SrpRootPath + @"\262144\Paths", true))
                        {
                            if (allow != null)
                            {
                                try { allow.DeleteSubKeyTree(SrpAllowNexusGuid, false); } catch { }
                            }
                        }
                        return;
                    }

                    using (RegistryKey root = hklm.CreateSubKey(SrpRootPath))
                    {
                        if (root == null) return;
                        root.SetValue("DefaultLevel", 262144, RegistryValueKind.DWord);
                        // PolicyScope = 1: aplica somente a usuarios padrao (administradores/SYSTEM continuam livres).
                        root.SetValue("PolicyScope", 1, RegistryValueKind.DWord);
                        root.SetValue("TransparentEnabled", 1, RegistryValueKind.DWord);
                        root.SetValue("AuthenticodeEnabled", 0, RegistryValueKind.DWord);
                    }

                    long nowFt = DateTime.UtcNow.ToFileTimeUtc();
                    for (int i = 0; i < SrpDisallowedGuids.Length; i++)
                    {
                        using (RegistryKey rule = hklm.CreateSubKey(SrpRootPath + @"\0\Paths\" + SrpDisallowedGuids[i]))
                        {
                            if (rule == null) continue;
                            rule.SetValue("ItemData", SrpDisallowedPaths[i], RegistryValueKind.ExpandString);
                            rule.SetValue("SaferFlags", 0, RegistryValueKind.DWord);
                            rule.SetValue("Description", SrpDisallowedDescriptions[i], RegistryValueKind.String);
                            rule.SetValue("LastModified", nowFt, RegistryValueKind.QWord);
                        }
                    }

                    using (RegistryKey allowRule = hklm.CreateSubKey(SrpRootPath + @"\262144\Paths\" + SrpAllowNexusGuid))
                    {
                        if (allowRule != null)
                        {
                            allowRule.SetValue("ItemData", @"C:\ProgramData\NexusITAM\*", RegistryValueKind.String);
                            allowRule.SetValue("SaferFlags", 0, RegistryValueKind.DWord);
                            allowRule.SetValue("Description", "Nexus ITAM: garante execucao do agente corporativo", RegistryValueKind.String);
                            allowRule.SetValue("LastModified", nowFt, RegistryValueKind.QWord);
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Falha ao configurar SRP (bloqueio de executaveis): {0}", ex.Message);
            }
        }

        public static void EnforceBlockedProcesses(AccessRestrictionsPolicy pol)
        {
            if (!IsEffectivelyActive(pol) || pol.BlockedProcesses == null || pol.BlockedProcesses.Count == 0) return;
            List<string> blocked = SanitizeProcesses(pol.BlockedProcesses);
            if (blocked.Count == 0) return;
            HashSet<string> blockedSet = new HashSet<string>(blocked, StringComparer.OrdinalIgnoreCase);

            int selfPid = 0;
            try { selfPid = Process.GetCurrentProcess().Id; } catch { }

            Process[] all = null;
            try { all = Process.GetProcesses(); } catch { return; }

            DateTime now = DateTime.UtcNow;
            for (int i = 0; i < all.Length; i++)
            {
                Process proc = all[i];
                try
                {
                    if (proc.Id == selfPid) continue;
                    string name = (proc.ProcessName ?? "").Trim().ToLowerInvariant();
                    if (name.Length == 0 || ProtectedProcesses.Contains(name)) continue;
                    if (!blockedSet.Contains(name)) continue;

                    proc.Kill();
                    bool shouldAudit = false;
                    lock (Sync)
                    {
                        DateTime last;
                        if (!_lastKillAudit.TryGetValue(name, out last) || (now - last).TotalMinutes >= 5)
                        {
                            _lastKillAudit[name] = now;
                            shouldAudit = true;
                        }
                    }
                    if (shouldAudit)
                    {
                        string msg = string.Format(CultureInfo.InvariantCulture, "Processo bloqueado pela politica da empresa encerrado: {0}.exe (PID {1}).", name, proc.Id);
                        AgentLog.Write(msg);
                        EventAudit.Write(EventAudit.ProcessBlocked, EventLogEntryType.Warning, msg);
                    }
                }
                catch { }
                finally
                {
                    try { proc.Dispose(); } catch { }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Identidade e telemetria da maquina
    // -------------------------------------------------------------------------
    internal static class MachineIdentity
    {
        private static string _deviceKey;
        private static string _serial;
        private static string _uuid;
        private static string _machineGuid;
        private static string _osCaption;

        public static string Wmi(string wmiClass, string property)
        {
            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher("root\\cimv2", "SELECT " + property + " FROM " + wmiClass))
                using (ManagementObjectCollection items = searcher.Get())
                {
                    foreach (ManagementBaseObject item in items)
                    {
                        object value = item[property];
                        if (value != null) return Convert.ToString(value, CultureInfo.InvariantCulture).Trim();
                    }
                }
            }
            catch { }
            return "";
        }

        public static string MachineGuid
        {
            get
            {
                if (_machineGuid != null) return _machineGuid;
                _machineGuid = "";
                try
                {
                    using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                    using (RegistryKey key = hklm.OpenSubKey(@"SOFTWARE\Microsoft\Cryptography"))
                    {
                        object v = key != null ? key.GetValue("MachineGuid") : null;
                        if (v != null) _machineGuid = v.ToString().Trim();
                    }
                }
                catch { }
                return _machineGuid;
            }
        }

        public static string SerialNumber
        {
            get { return _serial ?? (_serial = Wmi("Win32_BIOS", "SerialNumber")); }
        }

        public static string SmbiosUuid
        {
            get { return _uuid ?? (_uuid = Wmi("Win32_ComputerSystemProduct", "UUID")); }
        }

        public static string DeviceId
        {
            get { return string.IsNullOrEmpty(MachineGuid) ? SmbiosUuid : MachineGuid; }
        }

        /// <summary>
        /// Mesma chave do coletor nexus-agent.ps1: sha256(MachineGuid|serial|UUID),
        /// 16 bytes em hex. Clones sem sysprep repetem o MachineGuid, nao o serial/UUID.
        /// </summary>
        public static string DeviceKey
        {
            get
            {
                if (_deviceKey != null) return _deviceKey;
                string raw = string.Format("{0}|{1}|{2}", DeviceId, SerialNumber, SmbiosUuid).ToUpperInvariant();
                _deviceKey = Crypto.Sha256Hex(raw).Substring(0, 32);
                return _deviceKey;
            }
        }

        public static string AccessIdFor(string deviceKey)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes("NEXUS-ID-" + deviceKey));
                uint val = BitConverter.ToUInt32(hash, 0) % 900000000U + 100000000U;
                string s = val.ToString("000000000", CultureInfo.InvariantCulture);
                return string.Format("{0} {1} {2}", s.Substring(0, 3), s.Substring(3, 3), s.Substring(6, 3));
            }
        }

        public static string OsCaption
        {
            get
            {
                if (_osCaption != null) return _osCaption;
                try
                {
                    using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                    using (RegistryKey key = hklm.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion"))
                    {
                        object product = key != null ? key.GetValue("ProductName") : null;
                        object build = key != null ? key.GetValue("CurrentBuild") : null;
                        if (product != null)
                        {
                            string name = product.ToString();
                            int buildNo;
                            // O registro ainda diz "Windows 10" no Windows 11.
                            if (build != null && int.TryParse(build.ToString(), out buildNo) && buildNo >= 22000) name = name.Replace("Windows 10", "Windows 11");
                            _osCaption = name + (build != null ? " (Build " + build + ")" : "");
                        }
                    }
                }
                catch { }
                if (string.IsNullOrEmpty(_osCaption)) _osCaption = Environment.OSVersion.VersionString;
                return _osCaption;
            }
        }

        /// <summary>Quem esta na console (servico) ou o proprio usuario (bandeja).</summary>
        public static string LoggedUser(bool service)
        {
            if (!service) return Environment.UserDomainName + "\\" + Environment.UserName;
            return Wmi("Win32_ComputerSystem", "UserName");
        }

        public static void PrimaryNetwork(out string ip, out string mac)
        {
            ip = "";
            mac = "";
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    IPInterfaceProperties props = ni.GetIPProperties();
                    if (props.GatewayAddresses == null || props.GatewayAddresses.Count == 0) continue;
                    foreach (UnicastIPAddressInformation addr in props.UnicastAddresses)
                    {
                        if (addr.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        ip = addr.Address.ToString();
                        byte[] bytes = ni.GetPhysicalAddress().GetAddressBytes();
                        if (bytes.Length == 6)
                        {
                            mac = string.Format("{0:X2}:{1:X2}:{2:X2}:{3:X2}:{4:X2}:{5:X2}", bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
                        }
                        return;
                    }
                }
            }
            catch { }
        }

        private static readonly string[] VirtualNicMarkers =
        {
            "virtual", "vmware", "hyper-v", "vethernet", "loopback", "tap-", "wintun",
            "zerotier", "tailscale", "hamachi", "radmin", "bluetooth", "teredo", "isatap", "wireguard"
        };

        private static bool IsLikelyVirtualNic(NetworkInterface ni)
        {
            string desc = ((ni.Description ?? "") + " " + (ni.Name ?? "")).ToLowerInvariant();
            for (int i = 0; i < VirtualNicMarkers.Length; i++)
            {
                if (desc.Contains(VirtualNicMarkers[i])) return true;
            }
            return false;
        }

        /// <summary>
        /// Coleta todos os MACs fisicos ativos e enderecos de broadcast IPv4 de sub-rede
        /// para permitir Wake-on-LAN confiavel mesmo em maquinas com Ethernet + Wi-Fi.
        /// </summary>
        public static void CollectWakeNetwork(out List<string> macs, out List<string> broadcasts)
        {
            macs = new List<string>();
            broadcasts = new List<string>();
            HashSet<string> seenMacs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> seenBcast = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback || ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    if (IsLikelyVirtualNic(ni)) continue;

                    byte[] bytes = ni.GetPhysicalAddress().GetAddressBytes();
                    if (bytes.Length == 6)
                    {
                        string mac = string.Format(CultureInfo.InvariantCulture, "{0:X2}:{1:X2}:{2:X2}:{3:X2}:{4:X2}:{5:X2}",
                            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
                        if (mac != "00:00:00:00:00:00" && mac != "FF:FF:FF:FF:FF:FF" && seenMacs.Add(mac) && macs.Count < 6)
                        {
                            macs.Add(mac);
                        }
                    }

                    IPInterfaceProperties props = ni.GetIPProperties();
                    if (props == null || props.UnicastAddresses == null) continue;
                    foreach (UnicastIPAddressInformation addr in props.UnicastAddresses)
                    {
                        if (addr.Address == null || addr.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        if (IPAddress.IsLoopback(addr.Address)) continue;
                        if (addr.IPv4Mask == null) continue;
                        byte[] ipBytes = addr.Address.GetAddressBytes();
                        byte[] maskBytes = addr.IPv4Mask.GetAddressBytes();
                        if (ipBytes.Length != 4 || maskBytes.Length != 4) continue;
                        byte[] bcastBytes = new byte[4];
                        for (int i = 0; i < 4; i++) bcastBytes[i] = (byte)(ipBytes[i] | (byte)(~maskBytes[i]));
                        string bcast = new IPAddress(bcastBytes).ToString();
                        if (seenBcast.Add(bcast) && broadcasts.Count < 6) broadcasts.Add(bcast);
                    }
                }
            }
            catch { }

            if (macs.Count == 0)
            {
                string pIp, pMac;
                PrimaryNetwork(out pIp, out pMac);
                if (!string.IsNullOrEmpty(pMac)) macs.Add(pMac);
            }
        }

        public static DateTime BootTimeUtc
        {
            get
            {
                try { return DateTime.UtcNow.AddMilliseconds(-(double)NativeMethods.GetTickCount64()); }
                catch { return DateTime.UtcNow.AddMilliseconds(-(double)(Environment.TickCount & int.MaxValue)); }
            }
        }
    }

    internal static class Telemetry
    {
        private static long _lastIdle;
        private static long _lastTotal;
        private static int _cpu = 1;

        public static int CpuPercent()
        {
            try
            {
                long idle, kernel, user;
                if (NativeMethods.GetSystemTimes(out idle, out kernel, out user))
                {
                    long total = kernel + user;
                    long dTotal = total - _lastTotal;
                    long dIdle = idle - _lastIdle;
                    if (_lastTotal > 0 && dTotal > 0) _cpu = (int)Math.Round((1.0 - dIdle / (double)dTotal) * 100.0);
                    _lastIdle = idle;
                    _lastTotal = total;
                }
            }
            catch { }
            return Math.Max(0, Math.Min(100, _cpu));
        }

        public static void Memory(out int percent, out double usedGb, out double totalGb)
        {
            percent = 0;
            usedGb = 0;
            totalGb = 0;
            try
            {
                NativeMethods.MEMORYSTATUSEX mem = new NativeMethods.MEMORYSTATUSEX();
                if (NativeMethods.GlobalMemoryStatusEx(mem) && mem.ullTotalPhys > 0)
                {
                    percent = (int)mem.dwMemoryLoad;
                    totalGb = Math.Round(mem.ullTotalPhys / 1073741824.0, 1);
                    usedGb = Math.Round((mem.ullTotalPhys - mem.ullAvailPhys) / 1073741824.0, 1);
                }
            }
            catch { }
        }

        public static void SystemDrive(out int percent, out double freeGb, out double totalGb)
        {
            percent = 0;
            freeGb = 0;
            totalGb = 0;
            try
            {
                DriveInfo drive = new DriveInfo(Path.GetPathRoot(Environment.SystemDirectory));
                if (drive.IsReady && drive.TotalSize > 0)
                {
                    totalGb = Math.Round(drive.TotalSize / 1073741824.0, 1);
                    freeGb = Math.Round(drive.AvailableFreeSpace / 1073741824.0, 1);
                    percent = (int)Math.Round((drive.TotalSize - drive.AvailableFreeSpace) * 100.0 / drive.TotalSize);
                }
            }
            catch { }
        }

        public static double UptimeHours()
        {
            return Math.Round((DateTime.UtcNow - MachineIdentity.BootTimeUtc).TotalHours, 1);
        }

        public static List<object> TopProcesses(int max)
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            foreach (Process p in Process.GetProcesses())
            {
                try
                {
                    if (p.Id <= 4) continue;
                    long memMb = p.WorkingSet64 / (1024 * 1024);
                    if (memMb < 5) continue;
                    Dictionary<string, object> item = new Dictionary<string, object>();
                    item["pid"] = p.Id;
                    item["name"] = p.ProcessName;
                    item["memoryMb"] = memMb;
                    item["session"] = p.SessionId;
                    list.Add(item);
                }
                catch { }
                finally
                {
                    p.Dispose();
                }
            }
            list.Sort(delegate(Dictionary<string, object> a, Dictionary<string, object> b)
            {
                return Convert.ToInt64(b["memoryMb"]).CompareTo(Convert.ToInt64(a["memoryMb"]));
            });
            List<object> top = new List<object>();
            for (int i = 0; i < list.Count && i < max; i++) top.Add(list[i]);
            return top;
        }

        public static Dictionary<string, object> Metrics()
        {
            int ramPct, diskPct;
            double ramUsed, ramTotal, diskFree, diskTotal;
            Memory(out ramPct, out ramUsed, out ramTotal);
            SystemDrive(out diskPct, out diskFree, out diskTotal);
            Dictionary<string, object> m = new Dictionary<string, object>();
            m["cpuPercent"] = CpuPercent();
            m["ramPercent"] = ramPct;
            m["ramUsedGb"] = ramUsed;
            m["ramTotalGb"] = ramTotal;
            m["diskPercent"] = diskPct;
            m["diskFreeGb"] = diskFree;
            m["diskTotalGb"] = diskTotal;
            m["uptimeHours"] = UptimeHours();
            return m;
        }
    }

    // -------------------------------------------------------------------------
    // Tela e entrada remota (somente na sessao do colaborador)
    // -------------------------------------------------------------------------
    internal static class RemoteDesktop
    {
        private static int _seq;
        private static readonly object _captureLock = new object();
        private static Bitmap _fullBmp;
        private static Bitmap _scaledBmp;
        private static readonly MemoryStream _jpegBuffer = new MemoryStream(131072);
        private static ImageCodecInfo _jpegCodec;
        private static bool _codecLoaded;

        public static int MonitorCount
        {
            get
            {
                try { return Math.Max(1, Screen.AllScreens.Length); }
                catch { return 1; }
            }
        }

        public static Rectangle GetMonitorBounds(int monitorIndex)
        {
            try
            {
                if (monitorIndex == -1)
                {
                    Rectangle virt = SystemInformation.VirtualScreen;
                    if (virt.Width > 0 && virt.Height > 0) return virt;
                }
                Screen[] screens = Screen.AllScreens;
                if (screens != null && screens.Length > 0)
                {
                    if (monitorIndex >= 0 && monitorIndex < screens.Length) return screens[monitorIndex].Bounds;
                    return screens[0].Bounds;
                }
            }
            catch { }
            return Screen.PrimaryScreen.Bounds;
        }

        private static string NormalizeQuality(string quality)
        {
            if (quality == "low" || quality == "balanced" || quality == "high" || quality == "ultra")
                return quality;
            return "balanced";
        }

        /// <summary>
        /// Hash FNV-1a 64-bit ultrarrapido (< 0,3 ms) em grade densa via LockBits para detectar
        /// tela parada ANTES de redimensionar ou comprimir JPEG.
        /// </summary>
        private static ulong ComputeFastPixelHash(Bitmap bmp, int cursorX, int cursorY)
        {
            const ulong fnvOffset = 14695981039346656037UL;
            const ulong fnvPrime = 1099511628211UL;
            ulong hash = fnvOffset;
            hash = (hash ^ (ulong)cursorX) * fnvPrime;
            hash = (hash ^ (ulong)cursorY) * fnvPrime;

            BitmapData bd = bmp.LockBits(
                new Rectangle(0, 0, bmp.Width, bmp.Height),
                ImageLockMode.ReadOnly,
                PixelFormat.Format24bppRgb
            );
            try
            {
                IntPtr scan0 = bd.Scan0;
                int stride = bd.Stride;
                int w = bmp.Width;
                int h = bmp.Height;
                int totalBytes = Math.Abs(stride) * h;
                int cols = Math.Min(w, 96);
                int rows = Math.Min(h, 54);
                int stepX = Math.Max(1, w / cols);
                int stepY = Math.Max(1, h / rows);

                for (int y = 0; y < h; y += stepY)
                {
                    int rowBase = y * stride;
                    for (int x = 0; x < w; x += stepX)
                    {
                        int offset = rowBase + (x * 3);
                        if (offset >= 0 && offset + 4 <= totalBytes)
                        {
                            int sample = Marshal.ReadInt32(scan0, offset) & 0x00FFFFFF;
                            hash = (hash ^ (ulong)(uint)sample) * fnvPrime;
                        }
                    }
                }
            }
            finally
            {
                bmp.UnlockBits(bd);
            }
            return hash == 0UL ? 1UL : hash;
        }

        public static Dictionary<string, object> Capture(
            string quality,
            string sessionId,
            int monitorIndex,
            bool refineSharp,
            bool forceEncode,
            ulong prevPixelHash,
            out ulong pixelHash,
            out bool unchanged,
            out string signature)
        {
            signature = "";
            pixelHash = 0UL;
            unchanged = false;
            string cleanQuality = NormalizeQuality(quality);
            try
            {
                int monCount = MonitorCount;
                int safeMonitor = (monitorIndex == -1 || (monitorIndex >= 0 && monitorIndex < monCount)) ? monitorIndex : 0;
                Rectangle bounds = GetMonitorBounds(safeMonitor);

                int width;
                long jpeg;
                InterpolationMode interp;

                if (cleanQuality == "ultra")
                {
                    width = Math.Min(bounds.Width, refineSharp ? 2560 : 1920);
                    jpeg = refineSharp ? 90L : 82L;
                    interp = refineSharp ? InterpolationMode.HighQualityBicubic : InterpolationMode.HighQualityBilinear;
                }
                else if (cleanQuality == "high")
                {
                    width = Math.Min(bounds.Width, refineSharp ? 1920 : 1600);
                    jpeg = refineSharp ? 88L : 74L;
                    interp = refineSharp ? InterpolationMode.HighQualityBicubic : InterpolationMode.HighQualityBilinear;
                }
                else if (cleanQuality == "low")
                {
                    width = Math.Min(bounds.Width, refineSharp ? 1280 : 1024);
                    jpeg = refineSharp ? 74L : 52L;
                    interp = refineSharp ? InterpolationMode.HighQualityBilinear : InterpolationMode.Bilinear;
                }
                else // balanced
                {
                    width = Math.Min(bounds.Width, refineSharp ? 1600 : 1366);
                    jpeg = refineSharp ? 82L : 64L;
                    interp = refineSharp ? InterpolationMode.HighQualityBicubic : InterpolationMode.Bilinear;
                }

                if (width > bounds.Width) width = bounds.Width;
                int height = Math.Max(1, (int)Math.Round(bounds.Height * (width / (double)bounds.Width)));

                lock (_captureLock)
                {
                    if (_fullBmp == null || _fullBmp.Width != bounds.Width || _fullBmp.Height != bounds.Height)
                    {
                        if (_fullBmp != null) _fullBmp.Dispose();
                        _fullBmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb);
                    }

                    int cursorRelX = -1;
                    int cursorRelY = -1;
                    using (Graphics g = Graphics.FromImage(_fullBmp))
                    {
                        g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy);
                        NativeMethods.POINT pt;
                        if (NativeMethods.GetCursorPos(out pt))
                        {
                            int cx = pt.X - bounds.Left;
                            int cy = pt.Y - bounds.Top;
                            if (cx >= 0 && cy >= 0 && cx < bounds.Width && cy < bounds.Height)
                            {
                                cursorRelX = cx;
                                cursorRelY = cy;
                                using (Pen outline = new Pen(Color.FromArgb(220, 15, 23, 42), 2f))
                                using (SolidBrush fill = new SolidBrush(Color.FromArgb(210, 56, 189, 248)))
                                {
                                    Point[] arrow = { new Point(cx, cy), new Point(cx, cy + 16), new Point(cx + 5, cy + 12), new Point(cx + 11, cy + 11) };
                                    g.SmoothingMode = SmoothingMode.AntiAlias;
                                    g.FillPolygon(fill, arrow);
                                    g.DrawPolygon(outline, arrow);
                                }
                            }
                        }
                    }

                    pixelHash = ComputeFastPixelHash(_fullBmp, cursorRelX, cursorRelY);
                    if (!forceEncode && !refineSharp && prevPixelHash != 0UL && pixelHash == prevPixelHash)
                    {
                        unchanged = true;
                        return null;
                    }

                    // Se durante um ciclo de refinamento o usuario voltou a mover a tela, prioriza fluidez
                    bool effectiveSharp = refineSharp && (prevPixelHash == 0UL || pixelHash == prevPixelHash);
                    if (!effectiveSharp && refineSharp)
                    {
                        if (cleanQuality == "ultra") { width = Math.Min(bounds.Width, 1920); jpeg = 82L; interp = InterpolationMode.HighQualityBilinear; }
                        else if (cleanQuality == "high") { width = Math.Min(bounds.Width, 1600); jpeg = 74L; interp = InterpolationMode.HighQualityBilinear; }
                        else if (cleanQuality == "low") { width = Math.Min(bounds.Width, 1024); jpeg = 52L; interp = InterpolationMode.Bilinear; }
                        else { width = Math.Min(bounds.Width, 1366); jpeg = 64L; interp = InterpolationMode.Bilinear; }
                        height = Math.Max(1, (int)Math.Round(bounds.Height * (width / (double)bounds.Width)));
                    }

                    if (_scaledBmp == null || _scaledBmp.Width != width || _scaledBmp.Height != height)
                    {
                        if (_scaledBmp != null) _scaledBmp.Dispose();
                        _scaledBmp = new Bitmap(width, height, PixelFormat.Format24bppRgb);
                    }

                    if (width == bounds.Width && height == bounds.Height)
                    {
                        _jpegBuffer.Position = 0;
                        _jpegBuffer.SetLength(0);
                        SaveJpeg(_fullBmp, _jpegBuffer, jpeg);
                    }
                    else
                    {
                        using (Graphics gs = Graphics.FromImage(_scaledBmp))
                        {
                            gs.InterpolationMode = interp;
                            gs.CompositingQuality = effectiveSharp ? CompositingQuality.HighQuality : CompositingQuality.HighSpeed;
                            gs.PixelOffsetMode = effectiveSharp ? PixelOffsetMode.HighQuality : PixelOffsetMode.HighSpeed;
                            gs.SmoothingMode = effectiveSharp ? SmoothingMode.HighQuality : SmoothingMode.HighSpeed;
                            gs.DrawImage(_fullBmp, 0, 0, width, height);
                        }
                        _jpegBuffer.Position = 0;
                        _jpegBuffer.SetLength(0);
                        SaveJpeg(_scaledBmp, _jpegBuffer, jpeg);
                    }

                    byte[] bytes = _jpegBuffer.ToArray();
                    int byteSize = bytes.Length;
                    signature = cleanQuality + ":" + safeMonitor + ":" + (effectiveSharp ? "S:" : "M:") + width + "x" + height + ":" + pixelHash.ToString("X16", CultureInfo.InvariantCulture);
                    string encoded = Convert.ToBase64String(bytes);
                    int nextSeq = Interlocked.Increment(ref _seq);
                    Dictionary<string, object> frame = new Dictionary<string, object>();
                    frame["sessionId"] = sessionId ?? "";
                    frame["quality"] = cleanQuality;
                    frame["sharp"] = effectiveSharp;
                    frame["monitorIndex"] = safeMonitor;
                    frame["monitorCount"] = monCount;
                    frame["data"] = encoded;
                    frame["width"] = width;
                    frame["height"] = height;
                    frame["screenWidth"] = bounds.Width;
                    frame["screenHeight"] = bounds.Height;
                    frame["byteSize"] = byteSize;
                    frame["seq"] = nextSeq;
                    frame["capturedAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                    return frame;
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Captura de tela falhou: {0}", ex.Message);
                return null;
            }
        }

        // ---- Relay WS: quadro-chave + deltas por regiao (estilo VNC/AnyDesk) ----
        // A tela e comparada em blocos de 64 px com o ultimo quadro enviado; so as
        // regioes que mudaram viajam (digitar numa planilha = poucos KB em vez da
        // tela inteira). Parado, as regioes enviadas em qualidade de movimento sao
        // reenviadas nitidas. O cursor nao e desenhado na imagem: vai so a posicao.
        private const int RelayTile = 64;
        private static byte[] _relayPrev;
        private static byte[] _relayCur;
        private static int _relayStride;
        private static string _relaySig = "";
        private static bool[] _relaySoft;
        private static long _relayLastSeq;

        public static void ResetRelayEncoder()
        {
            lock (_captureLock)
            {
                _relayPrev = null;
                _relaySoft = null;
                _relaySig = "";
                _relayLastSeq = 0;
            }
        }

        private static void RelayPreset(string quality, int boundsWidth, out int width, out long motionJpeg, out long sharpJpeg)
        {
            if (quality == "ultra") { width = Math.Min(boundsWidth, 2560); motionJpeg = 80L; sharpJpeg = 92L; }
            else if (quality == "high") { width = Math.Min(boundsWidth, 1920); motionJpeg = 74L; sharpJpeg = 90L; }
            else if (quality == "low") { width = Math.Min(boundsWidth, 1280); motionJpeg = 55L; sharpJpeg = 78L; }
            else { width = Math.Min(boundsWidth, 1600); motionJpeg = 66L; sharpJpeg = 86L; }
            if (width < 1) width = 1;
        }

        /// <summary>Copia a tela para _fullBmp e escala sempre do mesmo jeito (deltas estaveis).</summary>
        private static Bitmap GrabScaled(Rectangle bounds, int width, int height)
        {
            if (_fullBmp == null || _fullBmp.Width != bounds.Width || _fullBmp.Height != bounds.Height)
            {
                if (_fullBmp != null) _fullBmp.Dispose();
                _fullBmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb);
            }
            using (Graphics g = Graphics.FromImage(_fullBmp))
            {
                g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy);
            }
            if (width == bounds.Width && height == bounds.Height) return _fullBmp;
            if (_scaledBmp == null || _scaledBmp.Width != width || _scaledBmp.Height != height)
            {
                if (_scaledBmp != null) _scaledBmp.Dispose();
                _scaledBmp = new Bitmap(width, height, PixelFormat.Format24bppRgb);
            }
            using (Graphics gs = Graphics.FromImage(_scaledBmp))
            {
                gs.InterpolationMode = InterpolationMode.HighQualityBilinear;
                gs.CompositingQuality = CompositingQuality.HighSpeed;
                gs.PixelOffsetMode = PixelOffsetMode.HighQuality;
                gs.SmoothingMode = SmoothingMode.None;
                gs.DrawImage(_fullBmp, 0, 0, width, height);
            }
            return _scaledBmp;
        }

        private static int CopyPixels(Bitmap bmp, ref byte[] buffer)
        {
            BitmapData bd = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                int stride = Math.Abs(bd.Stride);
                int total = stride * bmp.Height;
                if (buffer == null || buffer.Length != total) buffer = new byte[total];
                Marshal.Copy(bd.Scan0, buffer, 0, total);
                return stride;
            }
            finally
            {
                bmp.UnlockBits(bd);
            }
        }

        private static int DiffTiles(byte[] prev, byte[] cur, int stride, int width, int height, int cols, int rows, bool[] dirty)
        {
            int count = 0;
            GCHandle hp = GCHandle.Alloc(prev, GCHandleType.Pinned);
            GCHandle hc = GCHandle.Alloc(cur, GCHandleType.Pinned);
            try
            {
                IntPtr pp = hp.AddrOfPinnedObject();
                IntPtr pc = hc.AddrOfPinnedObject();
                for (int ty = 0; ty < rows; ty++)
                {
                    int y0 = ty * RelayTile;
                    int y1 = Math.Min(height, y0 + RelayTile);
                    for (int tx = 0; tx < cols; tx++)
                    {
                        int x0 = tx * RelayTile;
                        int len = (Math.Min(width, x0 + RelayTile) - x0) * 3;
                        for (int y = y0; y < y1; y++)
                        {
                            int off = y * stride + x0 * 3;
                            if (NativeMethods.memcmp(IntPtr.Add(pp, off), IntPtr.Add(pc, off), new UIntPtr((uint)len)) != 0)
                            {
                                dirty[ty * cols + tx] = true;
                                count++;
                                break;
                            }
                        }
                    }
                }
            }
            finally
            {
                hp.Free();
                hc.Free();
            }
            return count;
        }

        /// <summary>Junta blocos sujos em retangulos: faixas por linha, depois faixas iguais empilhadas.</summary>
        private static List<Rectangle> MergeTiles(bool[] dirty, int cols, int rows, int width, int height)
        {
            List<Rectangle> result = new List<Rectangle>();
            Dictionary<long, int> open = new Dictionary<long, int>();
            for (int ty = 0; ty < rows; ty++)
            {
                Dictionary<long, int> next = new Dictionary<long, int>();
                int tx = 0;
                while (tx < cols)
                {
                    if (!dirty[ty * cols + tx]) { tx++; continue; }
                    int start = tx;
                    while (tx < cols && dirty[ty * cols + tx]) tx++;
                    int x0 = start * RelayTile;
                    int x1 = Math.Min(width, tx * RelayTile);
                    int y0 = ty * RelayTile;
                    int y1 = Math.Min(height, y0 + RelayTile);
                    long key = ((long)start << 32) | (uint)tx;
                    int idx;
                    if (open.TryGetValue(key, out idx))
                    {
                        Rectangle r = result[idx];
                        result[idx] = new Rectangle(r.X, r.Y, r.Width, y1 - r.Y);
                        next[key] = idx;
                    }
                    else
                    {
                        result.Add(new Rectangle(x0, y0, x1 - x0, y1 - y0));
                        next[key] = result.Count - 1;
                    }
                }
                open = next;
            }
            return result;
        }

        /// <summary>
        /// Quadro para o relay WS. refine = tela parada: reenvia nitido o que saiu
        /// em qualidade de movimento. Sem mudanca: unchanged (so o cursor pode ter mexido).
        /// </summary>
        public static Dictionary<string, object> CaptureRelay(string quality, string sessionId, int monitorIndex, bool refine, bool forceKey,
            out bool unchanged, out bool isKey, out double cursorX, out double cursorY)
        {
            unchanged = false;
            isKey = false;
            cursorX = -1;
            cursorY = -1;
            string q = NormalizeQuality(quality);
            try
            {
                int monCount = MonitorCount;
                int safeMonitor = (monitorIndex == -1 || (monitorIndex >= 0 && monitorIndex < monCount)) ? monitorIndex : 0;
                Rectangle bounds = GetMonitorBounds(safeMonitor);
                int width;
                long motionJpeg, sharpJpeg;
                RelayPreset(q, bounds.Width, out width, out motionJpeg, out sharpJpeg);
                int height = Math.Max(1, (int)Math.Round(bounds.Height * (width / (double)bounds.Width)));

                NativeMethods.POINT pt;
                if (NativeMethods.GetCursorPos(out pt))
                {
                    int cx = pt.X - bounds.Left;
                    int cy = pt.Y - bounds.Top;
                    if (cx >= 0 && cy >= 0 && cx < bounds.Width && cy < bounds.Height)
                    {
                        cursorX = Math.Round(cx / (double)bounds.Width, 4);
                        cursorY = Math.Round(cy / (double)bounds.Height, 4);
                    }
                }

                lock (_captureLock)
                {
                    Bitmap outBmp = GrabScaled(bounds, width, height);
                    string sig = q + ":" + safeMonitor + ":" + width + "x" + height;
                    int stride = CopyPixels(outBmp, ref _relayCur);
                    int cols = (width + RelayTile - 1) / RelayTile;
                    int rows = (height + RelayTile - 1) / RelayTile;
                    bool canDelta = !forceKey && _relayPrev != null && sig == _relaySig && stride == _relayStride &&
                        _relayPrev.Length == _relayCur.Length && _relayLastSeq > 0;
                    bool[] dirty = new bool[cols * rows];
                    int dirtyCount = 0;

                    if (canDelta)
                    {
                        dirtyCount = DiffTiles(_relayPrev, _relayCur, stride, width, height, cols, rows, dirty);
                        if (dirtyCount > 0)
                        {
                            refine = false; // a tela mexeu: prioriza fluidez
                        }
                        else if (refine && _relaySoft != null && _relaySoft.Length == dirty.Length)
                        {
                            for (int i = 0; i < dirty.Length; i++)
                            {
                                dirty[i] = _relaySoft[i];
                                if (dirty[i]) dirtyCount++;
                            }
                        }
                        if (dirtyCount == 0)
                        {
                            unchanged = true;
                            return null;
                        }
                    }

                    long jpeg = refine ? sharpJpeg : motionJpeg;
                    bool key = !canDelta || dirtyCount * 100 >= dirty.Length * 55;
                    List<Rectangle> rects = null;
                    if (!key)
                    {
                        rects = MergeTiles(dirty, cols, rows, width, height);
                        if (rects.Count > 48) key = true;
                    }

                    Dictionary<string, object> frame = new Dictionary<string, object>();
                    long bytes = 0;
                    if (key)
                    {
                        _jpegBuffer.Position = 0;
                        _jpegBuffer.SetLength(0);
                        SaveJpeg(outBmp, _jpegBuffer, jpeg);
                        byte[] data = _jpegBuffer.ToArray();
                        bytes = data.Length;
                        frame["kind"] = "key";
                        frame["data"] = Convert.ToBase64String(data);
                    }
                    else
                    {
                        List<object> patches = new List<object>(rects.Count);
                        foreach (Rectangle r in rects)
                        {
                            using (Bitmap part = outBmp.Clone(r, PixelFormat.Format24bppRgb))
                            {
                                _jpegBuffer.Position = 0;
                                _jpegBuffer.SetLength(0);
                                SaveJpeg(part, _jpegBuffer, jpeg);
                            }
                            byte[] data = _jpegBuffer.ToArray();
                            bytes += data.Length;
                            Dictionary<string, object> p = new Dictionary<string, object>();
                            p["x"] = r.X;
                            p["y"] = r.Y;
                            p["w"] = r.Width;
                            p["h"] = r.Height;
                            p["data"] = Convert.ToBase64String(data);
                            patches.Add(p);
                        }
                        frame["kind"] = "delta";
                        frame["baseSeq"] = _relayLastSeq;
                        frame["patches"] = patches;
                    }

                    // Base do proximo delta = o que acabou de sair. Blocos "moles" =
                    // enviados em qualidade de movimento, a refinar quando a tela parar.
                    if (!canDelta || _relaySoft == null || _relaySoft.Length != dirty.Length) _relaySoft = new bool[dirty.Length];
                    for (int i = 0; i < dirty.Length; i++)
                    {
                        if (key || dirty[i]) _relaySoft[i] = !refine;
                    }
                    byte[] swap = _relayPrev;
                    _relayPrev = _relayCur;
                    _relayCur = swap;
                    _relaySig = sig;
                    _relayStride = stride;

                    int nextSeq = Interlocked.Increment(ref _seq);
                    _relayLastSeq = nextSeq;
                    isKey = key;
                    frame["sessionId"] = sessionId ?? "";
                    frame["quality"] = q;
                    frame["sharp"] = refine;
                    frame["monitorIndex"] = safeMonitor;
                    frame["monitorCount"] = monCount;
                    frame["width"] = width;
                    frame["height"] = height;
                    frame["screenWidth"] = bounds.Width;
                    frame["screenHeight"] = bounds.Height;
                    frame["byteSize"] = bytes;
                    frame["seq"] = nextSeq;
                    frame["cursorX"] = cursorX;
                    frame["cursorY"] = cursorY;
                    frame["capturedAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                    return frame;
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Captura (relay) falhou: {0}", ex.Message);
                ResetRelayEncoder();
                return null;
            }
        }

        private static void SaveJpeg(Bitmap bmp, Stream dest, long quality)
        {
            ImageCodecInfo codec = JpegCodec();
            if (codec != null)
            {
                using (EncoderParameters ep = new EncoderParameters(1))
                {
                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                    bmp.Save(dest, codec, ep);
                }
            }
            else
            {
                bmp.Save(dest, ImageFormat.Jpeg);
            }
        }

        private static ImageCodecInfo JpegCodec()
        {
            if (_codecLoaded) return _jpegCodec;
            foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders())
            {
                if (codec.FormatID == ImageFormat.Jpeg.Guid)
                {
                    _jpegCodec = codec;
                    break;
                }
            }
            _codecLoaded = true;
            return _jpegCodec;
        }

        public static void Input(Dictionary<string, object> ev, int monitorIndex)
        {
            string type = Json.Str(ev, "type");
            Rectangle bounds = GetMonitorBounds(monitorIndex);
            double nx = Math.Max(0.0, Math.Min(1.0, Json.Double(ev, "x", 0.5)));
            double ny = Math.Max(0.0, Math.Min(1.0, Json.Double(ev, "y", 0.5)));
            int px = bounds.Left + (int)Math.Round(nx * bounds.Width);
            int py = bounds.Top + (int)Math.Round(ny * bounds.Height);
            try
            {
                switch (type)
                {
                    case "mousemove":
                    case "mousedrag":
                        NativeMethods.SetCursorPos(px, py);
                        break;
                    case "click":
                        Click(px, py, NativeMethods.MOUSEEVENTF_LEFTDOWN | NativeMethods.MOUSEEVENTF_LEFTUP);
                        break;
                    case "dblclick":
                        Click(px, py, NativeMethods.MOUSEEVENTF_LEFTDOWN | NativeMethods.MOUSEEVENTF_LEFTUP);
                        Thread.Sleep(25);
                        MouseButtons(NativeMethods.MOUSEEVENTF_LEFTDOWN | NativeMethods.MOUSEEVENTF_LEFTUP, 0);
                        break;
                    case "rightclick":
                        Click(px, py, NativeMethods.MOUSEEVENTF_RIGHTDOWN | NativeMethods.MOUSEEVENTF_RIGHTUP);
                        break;
                    case "middleclick":
                        Click(px, py, NativeMethods.MOUSEEVENTF_MIDDLEDOWN | NativeMethods.MOUSEEVENTF_MIDDLEUP);
                        break;
                    case "mousedown":
                        Click(px, py, ButtonFlag(Json.Str(ev, "button"), true));
                        break;
                    case "mouseup":
                        Click(px, py, ButtonFlag(Json.Str(ev, "button"), false));
                        break;
                    case "wheel":
                        NativeMethods.SetCursorPos(px, py);
                        long dy = Json.Long(ev, "deltaY", 0);
                        long dx = Json.Long(ev, "deltaX", 0);
                        if (dy == 0 && dx == 0) dy = -120;
                        if (dy != 0) MouseButtons(NativeMethods.MOUSEEVENTF_WHEEL, (int)Math.Max(-2400, Math.Min(2400, dy)));
                        if (dx != 0) MouseButtons(NativeMethods.MOUSEEVENTF_HWHEEL, (int)Math.Max(-2400, Math.Min(2400, dx)));
                        break;
                    case "key":
                        Key(Json.Str(ev, "key"));
                        break;
                    case "keycombo":
                        KeyCombo(ev);
                        break;
                    case "text":
                        TypeText(Json.Str(ev, "text"));
                        break;
                    case "clipboard":
                        PasteClipboard(Json.Str(ev, "text"));
                        break;
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Evento remoto {0} falhou: {1}", type, ex.Message);
            }
        }

        private static void PasteClipboard(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            if (text.Length > 16000) text = text.Substring(0, 16000);
            bool copied = false;
            Thread sta = new Thread((ThreadStart)delegate
            {
                try
                {
                    Clipboard.SetText(text);
                    copied = true;
                }
                catch { }
            });
            sta.SetApartmentState(ApartmentState.STA);
            sta.Start();
            sta.Join(1500);
            if (copied)
            {
                Thread.Sleep(25);
                Combo(0x11, 0x56);
            }
            else
            {
                TypeText(text);
            }
        }

        private static void Click(int x, int y, uint flags)
        {
            NativeMethods.SetCursorPos(x, y);
            MouseButtons(flags, 0);
        }

        private static uint ButtonFlag(string button, bool down)
        {
            if (button == "right") return down ? NativeMethods.MOUSEEVENTF_RIGHTDOWN : NativeMethods.MOUSEEVENTF_RIGHTUP;
            if (button == "middle") return down ? NativeMethods.MOUSEEVENTF_MIDDLEDOWN : NativeMethods.MOUSEEVENTF_MIDDLEUP;
            return down ? NativeMethods.MOUSEEVENTF_LEFTDOWN : NativeMethods.MOUSEEVENTF_LEFTUP;
        }

        /// <summary>Botoes/roda via SendInput (API atual; mouse_event e legada).</summary>
        private static void MouseButtons(uint flags, int data)
        {
            NativeMethods.INPUT[] input = new NativeMethods.INPUT[1];
            input[0].type = NativeMethods.INPUT_MOUSE;
            input[0].u.mi.dwFlags = flags;
            input[0].u.mi.mouseData = unchecked((uint)data);
            NativeMethods.SendInput(1, input, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
        }

        // Codigo fisico da tecla no navegador (KeyboardEvent.code) -> virtual-key do Windows.
        private static readonly Dictionary<string, ushort> CodeToVk = BuildCodeMap();
        private static readonly HashSet<ushort> ExtendedVk = new HashSet<ushort>
        {
            0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F, 0x90, 0xA3, 0xA5
        };

        private static Dictionary<string, ushort> BuildCodeMap()
        {
            Dictionary<string, ushort> m = new Dictionary<string, ushort>(StringComparer.Ordinal);
            for (int i = 0; i < 26; i++) m["Key" + (char)('A' + i)] = (ushort)(0x41 + i);
            for (int i = 0; i < 10; i++)
            {
                m["Digit" + i] = (ushort)(0x30 + i);
                m["Numpad" + i] = (ushort)(0x60 + i);
            }
            for (int i = 1; i <= 24; i++) m["F" + i] = (ushort)(0x6F + i);
            m["Enter"] = 0x0D; m["NumpadEnter"] = 0x0D; m["Escape"] = 0x1B; m["Backspace"] = 0x08; m["Tab"] = 0x09; m["Space"] = 0x20;
            m["ArrowLeft"] = 0x25; m["ArrowUp"] = 0x26; m["ArrowRight"] = 0x27; m["ArrowDown"] = 0x28;
            m["Insert"] = 0x2D; m["Delete"] = 0x2E; m["Home"] = 0x24; m["End"] = 0x23; m["PageUp"] = 0x21; m["PageDown"] = 0x22;
            m["CapsLock"] = 0x14; m["PrintScreen"] = 0x2C; m["ScrollLock"] = 0x91; m["Pause"] = 0x13; m["ContextMenu"] = 0x5D;
            m["NumLock"] = 0x90; m["NumpadMultiply"] = 0x6A; m["NumpadAdd"] = 0x6B; m["NumpadSubtract"] = 0x6D;
            m["NumpadDecimal"] = 0x6E; m["NumpadDivide"] = 0x6F; m["NumpadComma"] = 0xC2;
            m["Minus"] = 0xBD; m["Equal"] = 0xBB; m["BracketLeft"] = 0xDB; m["BracketRight"] = 0xDD; m["Backslash"] = 0xDC;
            m["Semicolon"] = 0xBA; m["Quote"] = 0xDE; m["Backquote"] = 0xC0; m["Comma"] = 0xBC; m["Period"] = 0xBE; m["Slash"] = 0xBF;
            m["IntlBackslash"] = 0xE2; m["IntlRo"] = 0xC1;
            m["MetaLeft"] = 0x5B; m["MetaRight"] = 0x5C;
            return m;
        }

        private static NativeMethods.INPUT KeyInput(ushort vk, bool up, bool extended)
        {
            NativeMethods.INPUT input = new NativeMethods.INPUT();
            input.type = NativeMethods.INPUT_KEYBOARD;
            input.u.ki.wVk = vk;
            input.u.ki.wScan = (ushort)NativeMethods.MapVirtualKey(vk, 0);
            input.u.ki.dwFlags = (up ? NativeMethods.KEYEVENTF_KEYUP : 0u) | (extended ? NativeMethods.KEYEVENTF_EXTENDEDKEY : 0u);
            return input;
        }

        /// <summary>Tecla com modificadores do teclado fisico do tecnico (Ctrl+C, Shift+Seta, Alt+F4, Win+E...).</summary>
        private static void KeyCombo(Dictionary<string, object> ev)
        {
            string code = Json.Str(ev, "code");
            ushort vk;
            if (!CodeToVk.TryGetValue(code, out vk) && !CodeToVk.TryGetValue(Json.Str(ev, "key"), out vk)) return;
            bool ctrl = Json.Bool(ev, "ctrl", false);
            bool shift = Json.Bool(ev, "shift", false);
            bool alt = Json.Bool(ev, "alt", false);
            bool win = Json.Bool(ev, "win", false);
            // Ctrl+Alt+Del e reservado ao Windows (SAS): abre o Gerenciador de Tarefas.
            if (vk == 0x2E && ctrl && alt)
            {
                Combo(0x11, 0x10, 0x1B);
                return;
            }
            List<ushort> mods = new List<ushort>();
            if (ctrl) mods.Add(0xA2);
            if (shift) mods.Add(0xA0);
            if (alt) mods.Add(0xA4);
            if (win) mods.Add(0x5B);
            bool extended = ExtendedVk.Contains(vk) || code == "NumpadEnter";
            List<NativeMethods.INPUT> seq = new List<NativeMethods.INPUT>();
            foreach (ushort m in mods) seq.Add(KeyInput(m, false, ExtendedVk.Contains(m)));
            seq.Add(KeyInput(vk, false, extended));
            seq.Add(KeyInput(vk, true, extended));
            for (int i = mods.Count - 1; i >= 0; i--) seq.Add(KeyInput(mods[i], true, ExtendedVk.Contains(mods[i])));
            NativeMethods.SendInput((uint)seq.Count, seq.ToArray(), Marshal.SizeOf(typeof(NativeMethods.INPUT)));
        }

        private static void Combo(params byte[] keys)
        {
            foreach (byte k in keys) NativeMethods.keybd_event(k, 0, 0, UIntPtr.Zero);
            for (int i = keys.Length - 1; i >= 0; i--) NativeMethods.keybd_event(keys[i], 0, NativeMethods.KEYEVENTF_KEYUP, UIntPtr.Zero);
        }

        private static void Key(string key)
        {
            const byte VK_WIN = 0x5B, VK_CTRL = 0x11, VK_SHIFT = 0x10, VK_ALT = 0x12;
            switch (key)
            {
                case "Enter": Combo(0x0D); return;
                case "Backspace": Combo(0x08); return;
                case "Tab": Combo(0x09); return;
                case "Escape": Combo(0x1B); return;
                case "Delete": Combo(0x2E); return;
                case "Insert": Combo(0x2D); return;
                case "ArrowUp": Combo(0x26); return;
                case "ArrowDown": Combo(0x28); return;
                case "ArrowLeft": Combo(0x25); return;
                case "ArrowRight": Combo(0x27); return;
                case "Home": Combo(0x24); return;
                case "End": Combo(0x23); return;
                case "PageUp": Combo(0x21); return;
                case "PageDown": Combo(0x22); return;
                case "Space": Combo(0x20); return;
                case "F1": Combo(0x70); return;
                case "F2": Combo(0x71); return;
                case "F3": Combo(0x72); return;
                case "F4": Combo(0x73); return;
                case "F5": Combo(0x74); return;
                case "F6": Combo(0x75); return;
                case "F7": Combo(0x76); return;
                case "F8": Combo(0x77); return;
                case "F9": Combo(0x78); return;
                case "F10": Combo(0x79); return;
                case "F11": Combo(0x7A); return;
                case "F12": Combo(0x7B); return;
                case "Win": Combo(VK_WIN); return;
                case "Win+D": Combo(VK_WIN, 0x44); return;
                case "Win+E": Combo(VK_WIN, 0x45); return;
                case "Win+L": NativeMethods.LockWorkStation(); return;
                case "Win+R": Combo(VK_WIN, 0x52); return;
                case "Win+Tab": Combo(VK_WIN, 0x09); return;
                case "Alt+Tab": Combo(VK_ALT, 0x09); return;
                case "Alt+F4": Combo(VK_ALT, 0x73); return;
                case "Alt+Enter": Combo(VK_ALT, 0x0D); return;
                case "Ctrl+C": Combo(VK_CTRL, 0x43); return;
                case "Ctrl+V": Combo(VK_CTRL, 0x56); return;
                case "Ctrl+X": Combo(VK_CTRL, 0x58); return;
                case "Ctrl+S": Combo(VK_CTRL, 0x53); return;
                case "Ctrl+A": Combo(VK_CTRL, 0x41); return;
                case "Ctrl+Z": Combo(VK_CTRL, 0x5A); return;
                case "Ctrl+Y": Combo(VK_CTRL, 0x59); return;
                case "Ctrl+F": Combo(VK_CTRL, 0x46); return;
                case "Ctrl+P": Combo(VK_CTRL, 0x50); return;
                case "Ctrl+W": Combo(VK_CTRL, 0x57); return;
                case "Ctrl+T": Combo(VK_CTRL, 0x54); return;
                case "Ctrl+Shift+T": Combo(VK_CTRL, VK_SHIFT, 0x54); return;
                // Ctrl+Alt+Del e reservado ao Windows (SAS): abre o Gerenciador de Tarefas.
                case "Ctrl+Alt+Del":
                case "Ctrl+Shift+Esc": Combo(VK_CTRL, VK_SHIFT, 0x1B); return;
            }
            if (!string.IsNullOrEmpty(key) && key.Length == 1) TypeText(key);
        }

        /// <summary>Digita qualquer caractere (acentos inclusive) via SendInput Unicode.</summary>
        private static void TypeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            if (text.Length > 2000) text = text.Substring(0, 2000);
            List<NativeMethods.INPUT> inputs = new List<NativeMethods.INPUT>();
            foreach (char c in text)
            {
                if (c == '\n')
                {
                    Combo(0x0D);
                    continue;
                }
                if (c == '\r') continue;
                NativeMethods.INPUT down = new NativeMethods.INPUT();
                down.type = NativeMethods.INPUT_KEYBOARD;
                down.u.ki.wScan = c;
                down.u.ki.dwFlags = NativeMethods.KEYEVENTF_UNICODE;
                NativeMethods.INPUT up = down;
                up.u.ki.dwFlags = NativeMethods.KEYEVENTF_UNICODE | NativeMethods.KEYEVENTF_KEYUP;
                inputs.Add(down);
                inputs.Add(up);
                NativeMethods.SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(NativeMethods.INPUT)));
                inputs.Clear();
            }
        }
    }

    // -------------------------------------------------------------------------
    // Comandos remotos
    // -------------------------------------------------------------------------
    internal static class PowerShell
    {
        public static string Exe
        {
            get { return Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"); }
        }

        /// <summary>
        /// Roda o script com tempo limite, lendo saida e erro sem travar.
        /// O script vai para um arquivo .ps1 numa pasta so de SYSTEM/Administradores
        /// e roda com -File e RemoteSigned: sem -EncodedCommand nem "Bypass" (padroes
        /// que antivirus tratam como malware) e respeitando a politica de execucao
        /// definida por GPO na maquina. O antivirus inspeciona o arquivo e o AMSI.
        /// </summary>
        public static string Run(string script, int timeoutMs, out int exitCode)
        {
            string prelude = "$ProgressPreference='SilentlyContinue'\r\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\r\n";
            string dir;
            try
            {
                dir = WindowsIdentity.GetCurrent().IsSystem
                    ? TrustedFile.EnsurePrivateDir(AgentPaths.MachineScriptDir)
                    : Path.Combine(Path.GetTempPath(), "NexusITAM");
                Directory.CreateDirectory(dir);
            }
            catch (Exception ex)
            {
                exitCode = 1;
                return "Nao foi possivel preparar a pasta de scripts: " + ex.Message;
            }
            string file = Path.Combine(dir, "nexus-" + Guid.NewGuid().ToString("N") + ".ps1");
            try
            {
                File.WriteAllText(file, prelude + script, new UTF8Encoding(true));
                return RunArgs("-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File \"" + file + "\"", timeoutMs, out exitCode);
            }
            finally
            {
                try { File.Delete(file); } catch { }
            }
        }

        public static string RunArgs(string arguments, int timeoutMs, out int exitCode)
        {
            StringBuilder output = new StringBuilder();
            object sync = new object();
            exitCode = -1;
            ProcessStartInfo psi = new ProcessStartInfo(Exe, arguments);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            using (Process p = new Process())
            {
                p.StartInfo = psi;
                DataReceivedEventHandler collect = delegate(object sender, DataReceivedEventArgs e)
                {
                    if (e.Data == null) return;
                    lock (sync)
                    {
                        if (output.Length < 64000) output.AppendLine(e.Data);
                    }
                };
                p.OutputDataReceived += collect;
                p.ErrorDataReceived += collect;
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                if (!p.WaitForExit(timeoutMs))
                {
                    try { p.Kill(); } catch { }
                    exitCode = 124;
                    lock (sync) output.AppendLine("[Tempo limite de " + (timeoutMs / 1000) + " s excedido: processo encerrado]");
                }
                else
                {
                    p.WaitForExit();
                    exitCode = p.ExitCode;
                }
            }
            lock (sync) return output.ToString().TrimEnd();
        }

        public static string Quote(string value)
        {
            return "'" + (value ?? "").Replace("'", "''") + "'";
        }
    }

    /// <summary>
    /// Gerenciamento de energia e despertar do sistema/monitor (Modern Standby / S0ix / tela desligada).
    /// SetThreadExecutionState com ES_CONTINUOUS e por-thread no Windows: ApplyExecutionState
    /// deve ser chamado sempre da thread principal do AgentEngine.
    /// </summary>
    internal static class PowerManager
    {
        private static uint _appliedFlags = NativeMethods.ES_CONTINUOUS;
        private static DateTime _lastApplyUtc = DateTime.MinValue;

        public static bool IsOnAcPower()
        {
            try
            {
                NativeMethods.SYSTEM_POWER_STATUS st;
                if (NativeMethods.GetSystemPowerStatus(out st)) return st.ACLineStatus == 1;
            }
            catch { }
            return false;
        }

        public static string PowerSourceLabel()
        {
            try
            {
                NativeMethods.SYSTEM_POWER_STATUS st;
                if (NativeMethods.GetSystemPowerStatus(out st))
                {
                    if (st.ACLineStatus == 1) return "ac";
                    if (st.ACLineStatus == 0) return "battery";
                }
            }
            catch { }
            return "unknown";
        }

        /// <summary>
        /// Detecta tela bloqueada (Win+L / tela de login) mesmo rodando no servico SYSTEM (Sessao 0),
        /// verificando a presenca de LogonUI.exe sem depender de permissoes de sessao interativa.
        /// </summary>
        public static bool IsWorkstationLocked()
        {
            Process[] procs = null;
            try
            {
                procs = Process.GetProcessesByName("LogonUI");
                return procs != null && procs.Length > 0;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (procs != null)
                {
                    foreach (Process p in procs)
                    {
                        try { p.Dispose(); } catch { }
                    }
                }
            }
        }

        public static void ApplyExecutionState(bool keepSystem, bool keepDisplay)
        {
            uint desired = NativeMethods.ES_CONTINUOUS;
            if (keepSystem || keepDisplay) desired |= NativeMethods.ES_SYSTEM_REQUIRED;
            if (keepDisplay) desired |= NativeMethods.ES_DISPLAY_REQUIRED;
            DateTime now = DateTime.UtcNow;
            if (desired == _appliedFlags && (desired == NativeMethods.ES_CONTINUOUS || (now - _lastApplyUtc).TotalSeconds < 25))
            {
                return;
            }
            try
            {
                NativeMethods.SetThreadExecutionState(desired);
                _appliedFlags = desired;
                _lastApplyUtc = now;
            }
            catch { }
        }

        public static void ReleaseExecutionState()
        {
            try
            {
                NativeMethods.SetThreadExecutionState(NativeMethods.ES_CONTINUOUS);
                _appliedFlags = NativeMethods.ES_CONTINUOUS;
                _lastApplyUtc = DateTime.MinValue;
            }
            catch { }
        }

        /// <summary>Reinicia o contador de inatividade do Windows (chamada pontual, sem travar estado).</summary>
        public static void PulseSystemWake()
        {
            try
            {
                NativeMethods.SetThreadExecutionState(NativeMethods.ES_SYSTEM_REQUIRED);
            }
            catch { }
        }

        /// <summary>Acorda o sistema e o monitor (sem mover o ponteiro do colaborador).</summary>
        public static void PulseWakeDisplay(bool interactiveDesktop)
        {
            try
            {
                NativeMethods.SetThreadExecutionState(NativeMethods.ES_SYSTEM_REQUIRED | NativeMethods.ES_DISPLAY_REQUIRED);
            }
            catch { }
            if (!interactiveDesktop) return;
            try
            {
                NativeMethods.INPUT[] inputs = new NativeMethods.INPUT[1];
                inputs[0].type = NativeMethods.INPUT_MOUSE;
                inputs[0].u.mi.dx = 0;
                inputs[0].u.mi.dy = 0;
                inputs[0].u.mi.dwFlags = NativeMethods.MOUSEEVENTF_MOVE;
                NativeMethods.SendInput(1, inputs, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
            }
            catch { }
            try
            {
                UIntPtr ignored;
                NativeMethods.SendMessageTimeout(
                    NativeMethods.HWND_BROADCAST,
                    NativeMethods.WM_SYSCOMMAND,
                    new UIntPtr(NativeMethods.SC_MONITORPOWER),
                    new IntPtr(-1),
                    NativeMethods.SMTO_ABORTIFHUNG,
                    500,
                    out ignored);
                if (ignored == UIntPtr.Zero) { }
            }
            catch { }
        }

        private static readonly string[] NicWakeInclude =
        {
            "ethernet", "gigabit", "gbe", "lan", "network", "realtek", "intel", "broadcom",
            "marvell", "killer", "qualcomm", "wi-fi", "wifi", "wireless", "nic", "pci"
        };

        private static readonly string[] NicWakeExclude =
        {
            "hid", "keyboard", "teclado", "mouse", "hub", "audio", "camera", "bluetooth", "fingerprint", "biometric", "touch"
        };

        /// <summary>
        /// Melhor esforco na instalacao (como admin): habilita o despertar pelo adaptador de rede
        /// no Windows via powercfg /deviceenablewake. Nunca falha a instalacao.
        /// </summary>
        public static void EnableNicWakeBestEffort()
        {
            try
            {
                string powercfg = Path.Combine(Environment.SystemDirectory, "powercfg.exe");
                if (!File.Exists(powercfg)) return;
                ProcessStartInfo queryPsi = new ProcessStartInfo(powercfg, "/devicequery wake_programmable")
                {
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                string listing = "";
                using (Process p = Process.Start(queryPsi))
                {
                    listing = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(5000);
                }
                if (string.IsNullOrEmpty(listing)) return;
                int enabled = 0;
                string[] lines = listing.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
                for (int i = 0; i < lines.Length && enabled < 8; i++)
                {
                    string dev = lines[i].Trim();
                    if (dev.Length < 4 || dev.IndexOf('"') >= 0) continue;
                    string lower = dev.ToLowerInvariant();
                    bool excluded = false;
                    for (int e = 0; e < NicWakeExclude.Length; e++)
                    {
                        if (lower.Contains(NicWakeExclude[e])) { excluded = true; break; }
                    }
                    if (excluded) continue;
                    bool included = false;
                    for (int k = 0; k < NicWakeInclude.Length; k++)
                    {
                        if (lower.Contains(NicWakeInclude[k])) { included = true; break; }
                    }
                    if (!included) continue;
                    try
                    {
                        ProcessStartInfo enPsi = new ProcessStartInfo(powercfg, "/deviceenablewake \"" + dev + "\"")
                        {
                            CreateNoWindow = true,
                            UseShellExecute = false,
                            RedirectStandardOutput = true,
                            RedirectStandardError = true
                        };
                        using (Process ep = Process.Start(enPsi))
                        {
                            ep.WaitForExit(4000);
                            if (ep.ExitCode == 0) enabled++;
                        }
                    }
                    catch { }
                }
                if (enabled > 0) AgentLog.Write("Wake-on-LAN habilitado no Windows para {0} adaptador(es) de rede.", enabled);
            }
            catch (Exception ex)
            {
                AgentLog.Write("Aviso ao habilitar Wake-on-LAN via powercfg: {0}", ex.Message);
            }
        }
    }

    /// <summary>
    /// Envio de Magic Packet Wake-on-LAN (102 bytes: 6x 0xFF + 16x MAC) por um agente online
    /// na mesma rede local para acordar notebooks/PCs em standby (S3/S4/S5).
    /// Seguranca: aceita apenas MACs validos (ate 8) e destinos estritamente de rede local
    /// (255.255.255.255, RFC1918 ou link-local 169.254.0.0/16) — nunca IPs publicos.
    /// </summary>
    internal static class WakeOnLan
    {
        private const int MaxMacs = 8;
        private const int MaxBroadcasts = 8;
        private static readonly Regex MacPattern = new Regex(@"^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$");

        private static byte[] ParseMac(string raw, out string normalized)
        {
            normalized = "";
            if (string.IsNullOrEmpty(raw)) return null;
            string s = raw.Trim();
            if (!MacPattern.IsMatch(s)) return null;
            string[] parts = s.Split(':', '-');
            if (parts.Length != 6) return null;
            byte[] mac = new byte[6];
            bool allZero = true;
            bool allFf = true;
            for (int i = 0; i < 6; i++)
            {
                byte b;
                if (!byte.TryParse(parts[i], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out b)) return null;
                mac[i] = b;
                if (b != 0x00) allZero = false;
                if (b != 0xFF) allFf = false;
            }
            if (allZero || allFf) return null;
            normalized = string.Format(CultureInfo.InvariantCulture, "{0:X2}:{1:X2}:{2:X2}:{3:X2}:{4:X2}:{5:X2}",
                mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
            return mac;
        }

        private static bool IsAllowedLanBroadcast(IPAddress ip)
        {
            if (ip == null || ip.AddressFamily != AddressFamily.InterNetwork) return false;
            byte[] b = ip.GetAddressBytes();
            if (b.Length != 4) return false;
            if (b[0] == 255 && b[1] == 255 && b[2] == 255 && b[3] == 255) return true;
            if (b[0] == 10) return true;
            if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;
            if (b[0] == 192 && b[1] == 168) return true;
            if (b[0] == 169 && b[1] == 254) return true;
            return false;
        }

        private static byte[] BuildMagicPacket(byte[] mac)
        {
            byte[] packet = new byte[102];
            for (int i = 0; i < 6; i++) packet[i] = 0xFF;
            for (int i = 0; i < 16; i++) Buffer.BlockCopy(mac, 0, packet, 6 + (i * 6), 6);
            return packet;
        }

        private static void CollectStrings(object raw, List<string> target)
        {
            if (raw == null) return;
            string single = raw as string;
            if (single != null)
            {
                if (!string.IsNullOrEmpty(single.Trim())) target.Add(single.Trim());
                return;
            }
            System.Collections.IEnumerable seq = raw as System.Collections.IEnumerable;
            if (seq == null) return;
            foreach (object item in seq)
            {
                string s = item as string;
                if (!string.IsNullOrEmpty(s) && !string.IsNullOrEmpty(s.Trim())) target.Add(s.Trim());
            }
        }

        public static string Send(string payload, out int exitCode)
        {
            exitCode = 0;
            List<string> rawMacs = new List<string>();
            List<string> rawBroadcasts = new List<string>();
            string targetHostname = "";

            string trimmed = (payload ?? "").Trim();
            if (trimmed.StartsWith("{", StringComparison.Ordinal))
            {
                Dictionary<string, object> obj = Json.ParseObject(trimmed);
                if (obj != null)
                {
                    object v;
                    if (obj.TryGetValue("macs", out v)) CollectStrings(v, rawMacs);
                    if (obj.TryGetValue("mac", out v)) CollectStrings(v, rawMacs);
                    if (obj.TryGetValue("broadcasts", out v)) CollectStrings(v, rawBroadcasts);
                    if (obj.TryGetValue("broadcast", out v)) CollectStrings(v, rawBroadcasts);
                    targetHostname = Json.Str(obj, "targetHostname").Trim();
                }
            }
            else if (trimmed.Length > 0)
            {
                string[] parts = trimmed.Split(new char[] { ',', ';', ' ', '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
                for (int i = 0; i < parts.Length; i++) rawMacs.Add(parts[i]);
            }

            List<byte[]> macBytesList = new List<byte[]>();
            List<string> validMacs = new List<string>();
            HashSet<string> seenMacs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < rawMacs.Count && validMacs.Count < MaxMacs; i++)
            {
                string norm;
                byte[] mb = ParseMac(rawMacs[i], out norm);
                if (mb != null && seenMacs.Add(norm))
                {
                    macBytesList.Add(mb);
                    validMacs.Add(norm);
                }
            }
            if (validMacs.Count == 0)
            {
                exitCode = 2;
                return "Nenhum endereco MAC valido informado para Wake-on-LAN.";
            }

            List<IPAddress> targetIps = new List<IPAddress>();
            HashSet<string> seenIps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            targetIps.Add(IPAddress.Broadcast);
            seenIps.Add("255.255.255.255");
            for (int i = 0; i < rawBroadcasts.Count && targetIps.Count < MaxBroadcasts; i++)
            {
                IPAddress ip;
                if (IPAddress.TryParse(rawBroadcasts[i], out ip) && IsAllowedLanBroadcast(ip) && seenIps.Add(ip.ToString()))
                {
                    targetIps.Add(ip);
                }
            }

            // Descobre interfaces IPv4 ativas locais e os respectivos broadcasts de sub-rede
            List<IPAddress> localIps = new List<IPAddress>();
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback || ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    IPInterfaceProperties props = ni.GetIPProperties();
                    if (props == null || props.UnicastAddresses == null) continue;
                    foreach (UnicastIPAddressInformation addr in props.UnicastAddresses)
                    {
                        if (addr.Address == null || addr.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        if (IPAddress.IsLoopback(addr.Address)) continue;
                        localIps.Add(addr.Address);
                        if (addr.IPv4Mask != null && targetIps.Count < MaxBroadcasts + 4)
                        {
                            byte[] ipB = addr.Address.GetAddressBytes();
                            byte[] maskB = addr.IPv4Mask.GetAddressBytes();
                            if (ipB.Length == 4 && maskB.Length == 4)
                            {
                                byte[] bcB = new byte[4];
                                for (int k = 0; k < 4; k++) bcB[k] = (byte)(ipB[k] | (byte)(~maskB[k]));
                                IPAddress bcIp = new IPAddress(bcB);
                                if (IsAllowedLanBroadcast(bcIp) && seenIps.Add(bcIp.ToString())) targetIps.Add(bcIp);
                            }
                        }
                    }
                }
            }
            catch { }

            int[] ports = { 9, 7 };
            int packetsSent = 0;
            int interfacesUsed = 0;

            for (int burst = 0; burst < 3; burst++)
            {
                if (burst > 0) Thread.Sleep(250);
                int burstInterfaces = 0;
                for (int l = 0; l < localIps.Count; l++)
                {
                    try
                    {
                        using (UdpClient client = new UdpClient(new IPEndPoint(localIps[l], 0)))
                        {
                            client.EnableBroadcast = true;
                            burstInterfaces++;
                            for (int m = 0; m < macBytesList.Count; m++)
                            {
                                byte[] packet = BuildMagicPacket(macBytesList[m]);
                                for (int t = 0; t < targetIps.Count; t++)
                                {
                                    for (int p = 0; p < ports.Length; p++)
                                    {
                                        try
                                        {
                                            client.Send(packet, packet.Length, new IPEndPoint(targetIps[t], ports[p]));
                                            packetsSent++;
                                        }
                                        catch { }
                                    }
                                }
                            }
                        }
                    }
                    catch { }
                }

                if (burstInterfaces == 0)
                {
                    try
                    {
                        using (UdpClient client = new UdpClient())
                        {
                            client.EnableBroadcast = true;
                            burstInterfaces = 1;
                            for (int m = 0; m < macBytesList.Count; m++)
                            {
                                byte[] packet = BuildMagicPacket(macBytesList[m]);
                                for (int t = 0; t < targetIps.Count; t++)
                                {
                                    for (int p = 0; p < ports.Length; p++)
                                    {
                                        try
                                        {
                                            client.Send(packet, packet.Length, new IPEndPoint(targetIps[t], ports[p]));
                                            packetsSent++;
                                        }
                                        catch { }
                                    }
                                }
                            }
                        }
                    }
                    catch { }
                }
                if (burst == 0) interfacesUsed = burstInterfaces;
            }

            if (packetsSent == 0)
            {
                exitCode = 1;
                return "Falha ao transmitir pacotes Wake-on-LAN nas interfaces locais.";
            }

            List<string> destNames = new List<string>();
            for (int i = 0; i < targetIps.Count; i++) destNames.Add(targetIps[i].ToString());
            string label = string.IsNullOrEmpty(targetHostname) ? string.Join(", ", validMacs.ToArray()) : targetHostname + " (" + string.Join(", ", validMacs.ToArray()) + ")";
            string summary = string.Format(CultureInfo.InvariantCulture,
                "Wake-on-LAN enviado para {0}: {1} pacotes UDP (portas 7/9, 3 rajadas) em {2} interface(s) -> {3}.",
                label, packetsSent, interfacesUsed, string.Join(", ", destNames.ToArray()));
            AgentLog.Write(summary);
            return summary;
        }
    }

    internal static class Commands
    {
        public const int MaxCommandLength = 8000;
        private static readonly Regex WingetId = new Regex(@"^[A-Za-z0-9][A-Za-z0-9._+-]{1,127}$");

        public static bool NeedsUserSession(string type)
        {
            return type == "msgbox" || type == "lock_screen" || type == "wake_display";
        }

        /// <summary>Executa codigo arbitrario como SYSTEM (bloqueavel por GPO: DisableRemoteShell).</summary>
        public static bool IsShell(string type)
        {
            return type == "powershell" || type == "install_winget" || type == "uninstall_software" || type == "optimize_device";
        }

        // winget nao esta no PATH do SYSTEM: resolve o executavel do App Installer.
        private const string WingetResolver =
            "$w = (Get-Command winget.exe -ErrorAction SilentlyContinue).Source; " +
            "if (-not $w) { $w = (Resolve-Path \"$env:ProgramFiles\\WindowsApps\\Microsoft.DesktopAppInstaller_*_x64__8wekyb3d8bbwe\\winget.exe\" -ErrorAction SilentlyContinue | Select-Object -Last 1).Path } " +
            "if (-not $w) { throw 'winget nao encontrado nesta maquina.' } ";

        /// <summary>Executa um comando que nao depende da sessao do colaborador.</summary>
        public static string Run(string type, string command, AgentConfig cfg, out int exitCode, out bool needsInventory)
        {
            exitCode = 0;
            needsInventory = false;
            switch (type)
            {
                case "powershell":
                    {
                        string output = PowerShell.Run(command, 120000, out exitCode);
                        return string.IsNullOrEmpty(output) ? "(Comando concluido sem saida no console)" : output;
                    }
                case "kill_process":
                    {
                        int pid;
                        if (int.TryParse(command, out pid))
                        {
                            using (Process p = Process.GetProcessById(pid))
                            {
                                string name = p.ProcessName;
                                p.Kill();
                                return string.Format("Processo {0} (PID {1}) finalizado.", name, pid);
                            }
                        }
                        int killed = 0;
                        foreach (Process p in Process.GetProcessesByName(command.Replace(".exe", "")))
                        {
                            try { p.Kill(); killed++; } catch { }
                            finally { p.Dispose(); }
                        }
                        return string.Format("{0} instancia(s) de '{1}' finalizada(s).", killed, command);
                    }
                case "restart":
                    Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "shutdown.exe"), "/r /t 30 /c \"Reinicio solicitado pela equipe de TI (Nexus ITAM)\"") { CreateNoWindow = true, UseShellExecute = false });
                    return "Reinicio agendado para 30 segundos.";
                case "shutdown":
                    Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "shutdown.exe"), "/s /t 30 /c \"Desligamento solicitado pela equipe de TI (Nexus ITAM)\"") { CreateNoWindow = true, UseShellExecute = false });
                    return "Desligamento agendado para 30 segundos.";
                case "force_inventory":
                    needsInventory = true;
                    return "Coleta completa de inventario disparada.";
                case "install_winget":
                    if (!WingetId.IsMatch(command ?? ""))
                    {
                        exitCode = 2;
                        return "ID de pacote winget invalido: use o ID exato (ex.: Google.Chrome).";
                    }
                    return PowerShell.Run(WingetResolver + "& $w install --id " + PowerShell.Quote(command) +
                        " --exact --silent --accept-package-agreements --accept-source-agreements --disable-interactivity 2>&1", 600000, out exitCode);
                case "uninstall_software":
                    return PowerShell.Run(WingetResolver + "& $w uninstall --name " + PowerShell.Quote(command) +
                        " --silent --accept-source-agreements --disable-interactivity 2>&1", 600000, out exitCode);
                case "update_agent":
                    return AgentUpdater.Stage(command, cfg, out exitCode);
                case "wake_lan":
                    return WakeOnLan.Send(command, out exitCode);
                case "optimize_device":
                    return DeviceOptimizer.Execute(command, out exitCode);
                default:
                    exitCode = 1;
                    return "Tipo de comando desconhecido: " + type;
            }
        }
    }

    /// <summary>
    /// Suite remota de Otimizacao, Higiene e Auditoria Blue Team (25 modulos - V6).
    /// Passa as opcoes ao script via arquivo JSON numa pasta restrita (SYSTEM/Admins),
    /// sem interpolacao de strings do usuario, iterando perfis reais em C:\Users\* e
    /// hives carregados em HKU quando executado como servico SYSTEM.
    /// </summary>
    internal static class DeviceOptimizer
    {
        private static readonly string[] ValidModuleIds = new string[]
        {
            "restorePoint", "statusAV", "defender", "threatHist", "attackSurface",
            "miners", "persist", "netstat", "rdp", "firewall", "telemetria",
            "basico", "browsers", "store", "directx", "eventos", "profundo",
            "fraco", "energia", "hardware", "componentClean", "scanBig",
            "rede", "wuFix", "reparo"
        };

        private static readonly Regex SafeWindowsPath = new Regex(@"^[A-Za-z]:\\[^<>|""?*\r\n]*$");

        public static string Execute(string commandJson, out int exitCode)
        {
            exitCode = 0;
            Dictionary<string, object> req = Json.ParseObject((commandJson ?? "").Trim());
            if (req == null)
            {
                exitCode = 2;
                return "Parametros invalidos para optimize_device (JSON esperado).";
            }

            Dictionary<string, object> rawModules = Json.Map(req, "modules");
            Dictionary<string, object> modules = new Dictionary<string, object>();
            int selectedCount = 0;
            foreach (string id in ValidModuleIds)
            {
                bool on = rawModules != null ? Json.Bool(rawModules, id, false) : Json.Bool(req, id, false);
                if (on)
                {
                    modules[id] = true;
                    selectedCount++;
                }
            }

            if (selectedCount == 0)
            {
                exitCode = 2;
                return "Nenhum modulo de otimizacao ou auditoria selecionado.";
            }

            bool closeBrowsers = Json.Bool(req, "closeBrowsers", false);
            string scanType = string.Equals(Json.Str(req, "scanType"), "full", StringComparison.OrdinalIgnoreCase) ? "full" : "quick";
            string scanPath = Json.Str(req, "scanPath").Trim().Replace('/', '\\');
            if (string.IsNullOrEmpty(scanPath) || scanPath.Length > 200 || !SafeWindowsPath.IsMatch(scanPath))
            {
                scanPath = @"C:\";
            }
            long minMb = Math.Max(10L, Math.Min(100000L, Json.Long(req, "minMB", 500)));
            long topN = Math.Max(1L, Math.Min(100L, Json.Long(req, "topN", 15)));

            bool heavy = modules.ContainsKey("defender")
                || modules.ContainsKey("reparo")
                || modules.ContainsKey("componentClean")
                || modules.ContainsKey("profundo")
                || modules.ContainsKey("scanBig");
            int timeoutMs = heavy ? 900000 : 300000;

            Dictionary<string, object> safeConfig = new Dictionary<string, object>();
            safeConfig["modules"] = modules;
            safeConfig["closeBrowsers"] = closeBrowsers;
            safeConfig["scanType"] = scanType;
            safeConfig["scanPath"] = scanPath;
            safeConfig["minMB"] = minMb;
            safeConfig["topN"] = topN;

            string dir;
            try
            {
                dir = WindowsIdentity.GetCurrent().IsSystem
                    ? TrustedFile.EnsurePrivateDir(AgentPaths.MachineScriptDir)
                    : Path.Combine(Path.GetTempPath(), "NexusITAM");
                Directory.CreateDirectory(dir);
            }
            catch (Exception ex)
            {
                exitCode = 1;
                return "Nao foi possivel preparar pasta segura para otimizacao: " + ex.Message;
            }

            string cfgFile = Path.Combine(dir, "opt-" + Guid.NewGuid().ToString("N") + ".json");
            try
            {
                File.WriteAllText(cfgFile, Json.Serializer.Serialize(safeConfig), new UTF8Encoding(false));
                string script = BuildPowerShellScript(cfgFile);
                string output = PowerShell.Run(script, timeoutMs, out exitCode);
                return string.IsNullOrEmpty(output) ? "(Otimizacao finalizada sem saida no console)" : output;
            }
            finally
            {
                try { File.Delete(cfgFile); } catch { }
            }
        }

        private static string BuildPowerShellScript(string cfgFilePath)
        {
            string quotedCfg = PowerShell.Quote(cfgFilePath);
            StringBuilder sb = new StringBuilder(16384);
            sb.AppendLine("$ErrorActionPreference = 'SilentlyContinue'");
            sb.AppendLine("$cfgRaw = Get-Content -LiteralPath " + quotedCfg + " -Raw -Encoding UTF8");
            sb.AppendLine("$cfg = $cfgRaw | ConvertFrom-Json");
            sb.AppendLine("$m = $cfg.modules");
            sb.AppendLine("$sw = [System.Diagnostics.Stopwatch]::StartNew()");
            sb.AppendLine("$logs = New-Object System.Collections.Generic.List[string]");
            sb.AppendLine("$okCount = 0; $warnCount = 0; $errCount = 0; [double]$freedMb = 0.0; $stepDone = 0");
            sb.AppendLine("$threats = New-Object System.Collections.Generic.List[object]");
            sb.AppendLine("$suspicious = New-Object System.Collections.Generic.List[object]");
            sb.AppendLine("$bigItems = New-Object System.Collections.Generic.List[object]");
            sb.AppendLine("$taskKeys = @('restorePoint','statusAV','defender','threatHist','attackSurface','miners','persist','netstat','rdp','firewall','telemetria','basico','browsers','store','directx','eventos','profundo','fraco','energia','hardware','componentClean','scanBig','rede','wuFix','reparo')");
            sb.AppendLine("function Has-Mod([string]$k) { return ($null -ne $m -and $m.PSObject.Properties.Name -contains $k -and [bool]$m.$k) }");
            sb.AppendLine("$stepTotal = (@($taskKeys | Where-Object { Has-Mod $_ })).Count");
            sb.AppendLine("function Add-Log([string]$lvl, [string]$msg) {");
            sb.AppendLine("  $ts = (Get-Date).ToString('HH:mm:ss')");
            sb.AppendLine("  $prefix = switch ($lvl) { 'HEAD' { '>>>' } 'OK' { '[ OK ]' } 'WARN' { '[AVISO]' } 'ERR' { '[ERRO]' } 'FIND' { '[ACHADO]' } default { '[INFO]' } }");
            sb.AppendLine("  if ($lvl -eq 'HEAD') { $logs.Add(\"[$ts] $msg\") } else { $logs.Add(\"[$ts] $prefix $msg\") }");
            sb.AppendLine("}");
            sb.AppendLine("function Get-UserProfileDirs {");
            sb.AppendLine("  $skip = @('Public','Default','Default User','All Users','defaultuser0')");
            sb.AppendLine("  $root = Join-Path $env:SystemDrive 'Users'");
            sb.AppendLine("  if (-not (Test-Path $root)) { return @() }");
            sb.AppendLine("  return @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue | Where-Object { $skip -notcontains $_.Name } | Select-Object -ExpandProperty FullName)");
            sb.AppendLine("}");
            sb.AppendLine("$userProfiles = Get-UserProfileDirs");
            sb.AppendLine("function Get-DirBytes([string[]]$paths) {");
            sb.AppendLine("  [double]$sum = 0.0");
            sb.AppendLine("  foreach ($p in $paths) {");
            sb.AppendLine("    if (-not $p) { continue }");
            sb.AppendLine("    $base = ($p -replace '\\*$', '')");
            sb.AppendLine("    if (Test-Path $base) {");
            sb.AppendLine("      try {");
            sb.AppendLine("        $mSum = (Get-ChildItem -Path $base -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum");
            sb.AppendLine("        if ($mSum) { $sum += [double]$mSum }");
            sb.AppendLine("      } catch {}");
            sb.AppendLine("    }");
            sb.AppendLine("  }");
            sb.AppendLine("  return $sum");
            sb.AppendLine("}");
            sb.AppendLine("function Clear-Measured([string[]]$paths, [string]$label) {");
            sb.AppendLine("  $targets = New-Object System.Collections.Generic.List[string]");
            sb.AppendLine("  foreach ($p in $paths) {");
            sb.AppendLine("    if (-not $p) { continue }");
            sb.AppendLine("    $dirPart = ($p -replace '\\\\\\*$', '')");
            sb.AppendLine("    if ($dirPart.Contains('*')) {");
            sb.AppendLine("      foreach ($rp in @(Resolve-Path -Path $dirPart -ErrorAction SilentlyContinue)) { $targets.Add((Join-Path $rp.Path '*')) }");
            sb.AppendLine("    } elseif (Test-Path -LiteralPath $dirPart) {");
            sb.AppendLine("      $targets.Add($p)");
            sb.AppendLine("    }");
            sb.AppendLine("  }");
            sb.AppendLine("  $arr = $targets.ToArray()");
            sb.AppendLine("  $before = Get-DirBytes $arr");
            sb.AppendLine("  foreach ($p in $arr) { Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue }");
            sb.AppendLine("  $after = Get-DirBytes $arr");
            sb.AppendLine("  $freed = [math]::Max(0.0, ($before - $after)) / 1MB");
            sb.AppendLine("  $script:freedMb += $freed");
            sb.AppendLine("  Add-Log 'OK' (\"{0}: {1} MB liberados.\" -f $label, [math]::Round($freed, 2))");
            sb.AppendLine("  return $freed");
            sb.AppendLine("}");
            sb.AppendLine("Add-Log 'HEAD' '=== INICIANDO SUITE DE OTIMIZACAO & BLUE TEAM (NEXUS ITAM V6) ==='");
            sb.AppendLine("Add-Log 'INFO' (\"Perfis de usuario detectados: {0} | Modulos selecionados: {1}\" -f $userProfiles.Count, $stepTotal)");

            // 1. Ponto de Restauracao
            sb.AppendLine("if (Has-Mod 'restorePoint') {");
            sb.AppendLine("  Add-Log 'HEAD' '[SISTEMA] Ponto de Restauracao Preventivo'");
            sb.AppendLine("  try {");
            sb.AppendLine("    Enable-ComputerRestore -Drive \"$env:SystemDrive\\\" -ErrorAction SilentlyContinue");
            sb.AppendLine("    Checkpoint-Computer -Description 'Nexus ITAM V6 - Preventivo' -RestorePointType 'MODIFY_SETTINGS' -ErrorAction Stop");
            sb.AppendLine("    Add-Log 'OK' 'Ponto de restauracao criado com sucesso.'; $okCount++");
            sb.AppendLine("  } catch {");
            sb.AppendLine("    Add-Log 'WARN' 'Nao foi possivel criar ponto de restauracao (limite de 24h do Windows ou VSS inativo).'; $warnCount++");
            sb.AppendLine("  }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 2. Saude Windows Defender
            sb.AppendLine("if (Has-Mod 'statusAV') {");
            sb.AppendLine("  Add-Log 'HEAD' '[DEFENDER] Auditoria de Saude e Assinaturas'");
            sb.AppendLine("  $st = Get-MpComputerStatus -ErrorAction SilentlyContinue");
            sb.AppendLine("  if ($st) {");
            sb.AppendLine("    Add-Log 'INFO' (\"Protecao em Tempo Real: {0} | Antivirus Ativo: {1} | Tamper Protection: {2}\" -f $st.RealTimeProtectionEnabled, $st.AntivirusEnabled, $st.IsTamperProtected)");
            sb.AppendLine("    Add-Log 'INFO' (\"Idade das Assinaturas: {0} dia(s) (Versao: {1})\" -f $st.AntivirusSignatureAge, $st.AntivirusSignatureVersion)");
            sb.AppendLine("    if (-not $st.RealTimeProtectionEnabled) { Add-Log 'WARN' 'Protecao em tempo real esta DESATIVADA!'; $warnCount++ }");
            sb.AppendLine("    elseif ($st.AntivirusSignatureAge -gt 5) { Add-Log 'WARN' 'Assinaturas com mais de 5 dias. Atualizando via Update-MpSignature...'; Update-MpSignature -ErrorAction SilentlyContinue; $warnCount++ }");
            sb.AppendLine("    else { Add-Log 'OK' 'Windows Defender ativo e atualizado.'; $okCount++ }");
            sb.AppendLine("  } else { Add-Log 'ERR' 'Falha ao consultar o servico do Windows Defender.'; $errCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 3. Varredura Defender
            sb.AppendLine("if (Has-Mod 'defender') {");
            sb.AppendLine("  $scanTipo = if ($cfg.scanType -eq 'full') { 'FullScan' } else { 'QuickScan' }");
            sb.AppendLine("  Add-Log 'HEAD' \"[DEFENDER] Varredura Antimalware ($scanTipo)\"");
            sb.AppendLine("  try {");
            sb.AppendLine("    Start-MpScan -ScanType $scanTipo -ErrorAction Stop");
            sb.AppendLine("    Add-Log 'OK' \"Varredura ($scanTipo) finalizada.\"; $okCount++");
            sb.AppendLine("  } catch { Add-Log 'ERR' \"Falha durante varredura do Defender: $($_.Exception.Message)\"; $errCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 4. Historico de Ameacas
            sb.AppendLine("if (Has-Mod 'threatHist') {");
            sb.AppendLine("  Add-Log 'HEAD' '[DEFENDER] Historico de Deteccoes'");
            sb.AppendLine("  $hist = @(Get-MpThreatDetection -ErrorAction SilentlyContinue | Sort-Object InitialDetectionTime -Descending | Select-Object -First 20)");
            sb.AppendLine("  if ($hist.Count -gt 0) {");
            sb.AppendLine("    Add-Log 'FIND' \"Foram encontradas $($hist.Count) deteccao(oes) registradas:\"");
            sb.AppendLine("    foreach ($h in $hist) {");
            sb.AppendLine("      $nome = (Get-MpThreat -ThreatID $h.ThreatID -ErrorAction SilentlyContinue | Select-Object -First 1).ThreatName");
            sb.AppendLine("      if (-not $nome) { $nome = \"ThreatID $($h.ThreatID)\" }");
            sb.AppendLine("      $rec = ($h.Resources -join ', ')");
            sb.AppendLine("      $dtStr = if ($h.InitialDetectionTime) { $h.InitialDetectionTime.ToString('yyyy-MM-dd HH:mm:ss') } else { '' }");
            sb.AppendLine("      Add-Log 'FIND' (\"Data: {0} | Ameaca: {1} | Alvo: {2}\" -f $dtStr, $nome, $rec)");
            sb.AppendLine("      $threats.Add([ordered]@{ nome=$nome; recurso=$rec; data=$dtStr })");
            sb.AppendLine("    }");
            sb.AppendLine("    $warnCount++");
            sb.AppendLine("  } else { Add-Log 'OK' 'Nenhuma deteccao previa registrada no Defender.'; $okCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 5. Superficie de Ataque (UAC, SMBv1, HOSTS, Admins Locais)
            sb.AppendLine("if (Has-Mod 'attackSurface') {");
            sb.AppendLine("  Add-Log 'HEAD' '[BLUE TEAM] Auditoria de Superficie de Ataque'");
            sb.AppendLine("  $surfaceWarnings = 0");
            sb.AppendLine("  $uac = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' -Name EnableLUA -ErrorAction SilentlyContinue).EnableLUA");
            sb.AppendLine("  if ($uac -eq 0) { Add-Log 'FIND' 'UAC (Controle de Conta de Usuario) esta DESATIVADO!'; $surfaceWarnings++ } else { Add-Log 'OK' 'UAC habilitado.' }");
            sb.AppendLine("  $smb1 = Get-WindowsOptionalFeature -Online -FeatureName SMB1Protocol -ErrorAction SilentlyContinue");
            sb.AppendLine("  if ($smb1 -and $smb1.State -eq 'Enabled') { Add-Log 'FIND' 'Protocolo SMBv1 vulneravel esta ATIVO!'; $surfaceWarnings++ } else { Add-Log 'OK' 'Protocolo SMBv1 desativado.' }");
            sb.AppendLine("  $hostsPath = \"$env:SystemRoot\\System32\\drivers\\etc\\hosts\"");
            sb.AppendLine("  if (Test-Path $hostsPath) {");
            sb.AppendLine("    $inNexus = $false; $customHosts = New-Object System.Collections.Generic.List[string]; $nexusHostsCount = 0");
            sb.AppendLine("    foreach ($rawLine in (Get-Content -LiteralPath $hostsPath -ErrorAction SilentlyContinue)) {");
            sb.AppendLine("      if ($rawLine -match 'NEXUS ITAM') { if ($rawLine -match 'BEGIN') { $inNexus = $true } elseif ($rawLine -match 'END') { $inNexus = $false }; continue }");
            sb.AppendLine("      if ($rawLine -match '^\\s*[^#]' -and $rawLine.Trim() -ne '') {");
            sb.AppendLine("        if ($inNexus) { $nexusHostsCount++ } else { $customHosts.Add($rawLine.Trim()) }");
            sb.AppendLine("      }");
            sb.AppendLine("    }");
            sb.AppendLine("    if ($nexusHostsCount -gt 0) { Add-Log 'INFO' \"Arquivo HOSTS contem $nexusHostsCount regra(s) gerenciada(s) pela Politica Nexus ITAM.\" }");
            sb.AppendLine("    if ($customHosts.Count -gt 0) {");
            sb.AppendLine("      Add-Log 'WARN' \"Arquivo HOSTS possui $($customHosts.Count) entrada(s) externa(s) customizada(s):\"");
            sb.AppendLine("      foreach ($hl in ($customHosts | Select-Object -First 10)) { Add-Log 'FIND' \"  HOSTS -> $hl\" }");
            sb.AppendLine("      $surfaceWarnings++");
            sb.AppendLine("    } else { Add-Log 'OK' 'Arquivo HOSTS sem entradas externas suspeitas.' }");
            sb.AppendLine("  }");
            sb.AppendLine("  $admins = @(Get-LocalGroupMember -Group 'Administradores' -ErrorAction SilentlyContinue)");
            sb.AppendLine("  if ($admins.Count -eq 0) { $admins = @(Get-LocalGroupMember -Group 'Administrators' -ErrorAction SilentlyContinue) }");
            sb.AppendLine("  if ($admins.Count -gt 0) { Add-Log 'INFO' (\"Contas no grupo Administradores ({0}): {1}\" -f $admins.Count, (($admins | Select-Object -ExpandProperty Name) -join ', ')) }");
            sb.AppendLine("  if ($surfaceWarnings -gt 0) { $warnCount++ } else { $okCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 6. Caca a Mineradores e Processos Suspeitos
            sb.AppendLine("if (Has-Mod 'miners') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HEURISTICA] Triagem de Mineradores e Processos Anomalos'");
            sb.AppendLine("  $minerNames = @('xmrig','xmr-stak','cpuminer','minerd','nbminer','phoenixminer','lolminer','t-rex','trex','nanominer','gminer','ethminer','cgminer','bfgminer','nicehash','excavator','teamredminer','srbminer','wildrig')");
            sb.AppendLine("  $suspDirs = New-Object System.Collections.Generic.List[string]");
            sb.AppendLine("  foreach ($sd in @(\"$env:SystemRoot\\Temp\", $env:ProgramData, $env:PUBLIC)) { if ($sd) { $suspDirs.Add($sd.ToLower()) } }");
            sb.AppendLine("  foreach ($up in $userProfiles) {");
            sb.AppendLine("    foreach ($sub in @('AppData\\Local\\Temp','AppData\\Roaming','Downloads')) { $suspDirs.Add((Join-Path $up $sub).ToLower()) }");
            sb.AppendLine("  }");
            sb.AppendLine("  $poolPorts = @(3333,3334,4444,5555,6666,7777,8888,9999,14433,14444,45560,45700)");
            sb.AppendLine("  $cores = [Environment]::ProcessorCount");
            sb.AppendLine("  $achados = New-Object System.Collections.Generic.List[object]");
            sb.AppendLine("  $snap1 = @{}; Get-Process | ForEach-Object { $snap1[$_.Id] = $_.CPU }");
            sb.AppendLine("  Start-Sleep -Seconds 2");
            sb.AppendLine("  $procs = Get-Process | Where-Object { $_.Id -gt 4 }");
            sb.AppendLine("  $ownDir = 'c:\\programdata\\nexusitam\\'");
            sb.AppendLine("  foreach ($p in $procs) {");
            sb.AppendLine("    $razoes = @(); $sev = 'baixa'");
            sb.AppendLine("    $pPath = $null; try { $pPath = $p.Path } catch {}");
            sb.AppendLine("    $pLow = if ($pPath) { $pPath.ToLower() } else { '' }");
            sb.AppendLine("    if ($pLow.StartsWith($ownDir)) { continue }");
            sb.AppendLine("    $nlow = $p.ProcessName.ToLower()");
            sb.AppendLine("    if ($minerNames | Where-Object { $nlow -like \"*$_*\" }) { $razoes += 'nome associado a minerador'; $sev = 'alta' }");
            sb.AppendLine("    if ($pLow -and ($suspDirs | Where-Object { $pLow.StartsWith($_) })) { $razoes += 'executando de pasta temporaria/usuario'; if ($sev -ne 'alta') { $sev = 'media' } }");
            sb.AppendLine("    if ($pPath -and (Test-Path -LiteralPath $pPath)) {");
            sb.AppendLine("      $sig = Get-AuthenticodeSignature -FilePath $pPath -ErrorAction SilentlyContinue");
            sb.AppendLine("      if ($sig -and $sig.Status -ne 'Valid') { $razoes += \"assinatura digital invalida ($($sig.Status))\"; if ($sev -eq 'baixa') { $sev = 'media' } }");
            sb.AppendLine("    }");
            sb.AppendLine("    if ($snap1.ContainsKey($p.Id) -and $p.CPU) {");
            sb.AppendLine("      $delta = $p.CPU - $snap1[$p.Id]");
            sb.AppendLine("      $pct = [math]::Round(($delta / (2 * [math]::Max(1, $cores))) * 100, 1)");
            sb.AppendLine("      if ($pct -ge 30) { $razoes += \"consumo elevado de CPU (~$pct%)\"; if ($sev -ne 'alta') { $sev = 'media' } }");
            sb.AppendLine("    }");
            sb.AppendLine("    if ($razoes.Count -gt 0) { $achados.Add([pscustomobject]@{ Proc=$p.ProcessName; PID=$p.Id; Sev=$sev; Path=($pPath -as [string]); Razoes=($razoes -join '; ') }) }");
            sb.AppendLine("  }");
            sb.AppendLine("  $conns = Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Where-Object { $poolPorts -contains $_.RemotePort }");
            sb.AppendLine("  foreach ($c in $conns) {");
            sb.AppendLine("    $pn = (Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue).ProcessName");
            sb.AppendLine("    $achados.Add([pscustomobject]@{ Proc=($pn -as [string]); PID=$c.OwningProcess; Sev='alta'; Path=\"$($c.RemoteAddress):$($c.RemotePort)\"; Razoes=\"conexao ativa em porta de pool ($($c.RemotePort))\" })");
            sb.AppendLine("  }");
            sb.AppendLine("  if ($achados.Count -gt 0) {");
            sb.AppendLine("    Add-Log 'FIND' \"Detectados $($achados.Count) processo(s) com indicios heuristicos:\"");
            sb.AppendLine("    foreach ($a in ($achados | Sort-Object Sev | Select-Object -First 25)) {");
            sb.AppendLine("      Add-Log 'FIND' (\"[{0}] {1} (PID {2}) -> {3} | Caminho: {4}\" -f $a.Sev.ToUpper(), $a.Proc, $a.PID, $a.Razoes, $a.Path)");
            sb.AppendLine("      $suspicious.Add([ordered]@{ processo=$a.Proc; pid=$a.PID; severidade=$a.Sev; caminho=$a.Path; motivo=$a.Razoes })");
            sb.AppendLine("    }");
            sb.AppendLine("    $warnCount++");
            sb.AppendLine("  } else { Add-Log 'OK' 'Nenhum processo com assinatura heuristica de minerador detectado.'; $okCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 7. Persistencia (HKLM + HKU carregados + Startup de perfis + Tarefas Agendadas)
            sb.AppendLine("if (Has-Mod 'persist') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HEURISTICA] Auditoria de Persistencia e Tarefas Agendadas'");
            sb.AppendLine("  $found = 0");
            sb.AppendLine("  $runKeys = @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run','HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce')");
            sb.AppendLine("  foreach ($k in $runKeys) {");
            sb.AppendLine("    if (Test-Path $k) {");
            sb.AppendLine("      $item = Get-Item -Path $k -ErrorAction SilentlyContinue");
            sb.AppendLine("      $props = Get-ItemProperty -Path $k -ErrorAction SilentlyContinue");
            sb.AppendLine("      foreach ($pn in $item.Property) { Add-Log 'INFO' (\"[HKLM Run] {0} = {1}\" -f $pn, $props.$pn); $found++ }");
            sb.AppendLine("    }");
            sb.AppendLine("  }");
            sb.AppendLine("  $hkuHives = Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -notmatch '^(\\.DEFAULT|S-1-5-18|S-1-5-19|S-1-5-20)$' -and $_.PSChildName -notlike '*_Classes' }");
            sb.AppendLine("  foreach ($hv in $hkuHives) {");
            sb.AppendLine("    foreach ($sub in @('Software\\Microsoft\\Windows\\CurrentVersion\\Run','Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce')) {");
            sb.AppendLine("      $rk = Join-Path $hv.PSPath $sub");
            sb.AppendLine("      if (Test-Path $rk) {");
            sb.AppendLine("        $item = Get-Item -Path $rk -ErrorAction SilentlyContinue");
            sb.AppendLine("        $props = Get-ItemProperty -Path $rk -ErrorAction SilentlyContinue");
            sb.AppendLine("        foreach ($pn in $item.Property) { Add-Log 'INFO' (\"[HKU Run] {0} = {1}\" -f $pn, $props.$pn); $found++ }");
            sb.AppendLine("      }");
            sb.AppendLine("    }");
            sb.AppendLine("  }");
            sb.AppendLine("  foreach ($up in $userProfiles) {");
            sb.AppendLine("    $stDir = Join-Path $up 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup'");
            sb.AppendLine("    if (Test-Path $stDir) {");
            sb.AppendLine("      Get-ChildItem -LiteralPath $stDir -File -ErrorAction SilentlyContinue | ForEach-Object { Add-Log 'INFO' (\"[Pasta Startup] {0}\" -f $_.FullName); $found++ }");
            sb.AppendLine("    }");
            sb.AppendLine("  }");
            sb.AppendLine("  $tasks = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskPath -notlike '\\Microsoft*' -and $_.State -ne 'Disabled' }");
            sb.AppendLine("  foreach ($t in $tasks) {");
            sb.AppendLine("    if ($t.TaskName -like 'NexusITAM*') { continue }");
            sb.AppendLine("    foreach ($act in $t.Actions) {");
            sb.AppendLine("      if ($act.Execute) {");
            sb.AppendLine("        $cmdStr = \"$($act.Execute) $($act.Arguments)\".Trim()");
            sb.AppendLine("        if ($cmdStr -match '(?i)(powershell.*-enc|cmd\\.exe.*\\/c|wscript|cscript|mshta|AppData|Temp|Users\\\\Public)') {");
            sb.AppendLine("          Add-Log 'FIND' (\"[Tarefa Suspeita] {0} -> {1}\" -f $t.TaskName, $cmdStr)");
            sb.AppendLine("          $suspicious.Add([ordered]@{ processo=\"ScheduledTask: $($t.TaskName)\"; pid=0; severidade='media'; caminho=$cmdStr; motivo='Tarefa agendada apontando para script/pasta temporaria' })");
            sb.AppendLine("          $found++");
            sb.AppendLine("        }");
            sb.AppendLine("      }");
            sb.AppendLine("    }");
            sb.AppendLine("  }");
            sb.AppendLine("  if ($found -eq 0) { Add-Log 'OK' 'Nenhuma persistencia incomum encontrada.'; $okCount++ }");
            sb.AppendLine("  else { Add-Log 'WARN' \"$found entrada(s) de persistencia listadas no console para revisao.\"; $warnCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 8. Conexoes Externas
            sb.AppendLine("if (Has-Mod 'netstat') {");
            sb.AppendLine("  Add-Log 'HEAD' '[REDE] Conexoes Externas Estabelecidas'");
            sb.AppendLine("  $con = @(Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Where-Object { $_.RemoteAddress -notin @('127.0.0.1','::1','0.0.0.0','::') })");
            sb.AppendLine("  Add-Log 'INFO' \"Total de conexoes remotas estabelecidas: $($con.Count)\"");
            sb.AppendLine("  foreach ($c in ($con | Select-Object -First 15)) {");
            sb.AppendLine("    $pName = (Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue).ProcessName");
            sb.AppendLine("    Add-Log 'INFO' (\"  PID {0,-6} ({1,-18}) -> {2}:{3}\" -f $c.OwningProcess, $pName, $c.RemoteAddress, $c.RemotePort)");
            sb.AppendLine("  }");
            sb.AppendLine("  $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 9. Sessoes RDP
            sb.AppendLine("if (Has-Mod 'rdp') {");
            sb.AppendLine("  Add-Log 'HEAD' '[REDE] Auditoria de Acesso Remoto RDP'");
            sb.AppendLine("  $rdp = @(Get-NetTCPConnection -LocalPort 3389 -State Established -ErrorAction SilentlyContinue)");
            sb.AppendLine("  if ($rdp.Count -gt 0) {");
            sb.AppendLine("    foreach ($x in $rdp) { Add-Log 'FIND' \"Sessao RDP ATIVA originada de: $($x.RemoteAddress):$($x.RemotePort)\" }");
            sb.AppendLine("    $warnCount++");
            sb.AppendLine("  } else { Add-Log 'OK' 'Nenhuma sessao RDP ativa no momento.'; $okCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 10. Firewall
            sb.AppendLine("if (Has-Mod 'firewall') {");
            sb.AppendLine("  Add-Log 'HEAD' '[SEGURANCA] Reset do Firewall do Windows'");
            sb.AppendLine("  netsh advfirewall reset | Out-Null");
            sb.AppendLine("  Set-NetFirewallProfile -Profile Domain,Public,Private -Enabled True -ErrorAction SilentlyContinue");
            sb.AppendLine("  Add-Log 'OK' 'Politicas de Firewall restauradas e perfis ativados.'; $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 11. Telemetria
            sb.AppendLine("if (Has-Mod 'telemetria') {");
            sb.AppendLine("  Add-Log 'HEAD' '[PRIVACIDADE] Bloqueio de Telemetria'");
            sb.AppendLine("  @('DiagTrack','dmwappushservice') | ForEach-Object {");
            sb.AppendLine("    Stop-Service $_ -Force -ErrorAction SilentlyContinue");
            sb.AppendLine("    Set-Service $_ -StartupType Disabled -ErrorAction SilentlyContinue");
            sb.AppendLine("  }");
            sb.AppendLine("  Add-Log 'OK' 'Servicos DiagTrack e dmwappushservice desativados.'; $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 12. Limpeza Basica (todos os perfis reais + Windows\Temp + Prefetch + Lixeira)
            sb.AppendLine("if (Has-Mod 'basico') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HIGIENE] Limpeza de Temporarios e Cache do Sistema'");
            sb.AppendLine("  $basicPaths = New-Object System.Collections.Generic.List[string]");
            sb.AppendLine("  $basicPaths.Add(\"$env:SystemRoot\\Temp\\*\")");
            sb.AppendLine("  $basicPaths.Add(\"$env:SystemRoot\\Prefetch\\*\")");
            sb.AppendLine("  foreach ($up in $userProfiles) {");
            sb.AppendLine("    $basicPaths.Add((Join-Path $up 'AppData\\Local\\Temp\\*'))");
            sb.AppendLine("    $basicPaths.Add((Join-Path $up 'AppData\\Local\\FontCache\\*'))");
            sb.AppendLine("  }");
            sb.AppendLine("  Clear-Measured $basicPaths.ToArray() 'Temporarios/Prefetch/FontCache' | Out-Null");
            sb.AppendLine("  try { Clear-RecycleBin -Force -ErrorAction SilentlyContinue; Add-Log 'OK' 'Lixeira esvaziada.' } catch {}");
            sb.AppendLine("  $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 13. Cache de Navegadores (todos os perfis reais)
            sb.AppendLine("if (Has-Mod 'browsers') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HIGIENE] Cache de Navegadores'");
            sb.AppendLine("  if ([bool]$cfg.closeBrowsers) {");
            sb.AppendLine("    Stop-Process -Name 'chrome','msedge','brave','firefox' -Force -ErrorAction SilentlyContinue");
            sb.AppendLine("    Start-Sleep -Milliseconds 600");
            sb.AppendLine("    Add-Log 'INFO' 'Navegadores encerrados antes da limpeza conforme solicitado.'");
            sb.AppendLine("  } else { Add-Log 'INFO' 'Modo seguro: mantendo abas abertas e limpando arquivos de cache livres.' }");
            sb.AppendLine("  $browserPaths = New-Object System.Collections.Generic.List[string]");
            sb.AppendLine("  foreach ($up in $userProfiles) {");
            sb.AppendLine("    foreach ($rel in @(");
            sb.AppendLine("      'AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cache\\*',");
            sb.AppendLine("      'AppData\\Local\\Google\\Chrome\\User Data\\Default\\Code Cache\\*',");
            sb.AppendLine("      'AppData\\Local\\Google\\Chrome\\User Data\\Default\\GPUCache\\*',");
            sb.AppendLine("      'AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cache\\*',");
            sb.AppendLine("      'AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Code Cache\\*',");
            sb.AppendLine("      'AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\GPUCache\\*',");
            sb.AppendLine("      'AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default\\Cache\\*',");
            sb.AppendLine("      'AppData\\Local\\Mozilla\\Firefox\\Profiles\\*\\cache2\\*'");
            sb.AppendLine("    )) { $browserPaths.Add((Join-Path $up $rel)) }");
            sb.AppendLine("  }");
            sb.AppendLine("  Clear-Measured $browserPaths.ToArray() 'Cache de Navegadores' | Out-Null");
            sb.AppendLine("  $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 14. Windows Store e WU Download Cache
            sb.AppendLine("if (Has-Mod 'store') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HIGIENE] Windows Store & Delivery Optimization'");
            sb.AppendLine("  $storePaths = New-Object System.Collections.Generic.List[string]");
            sb.AppendLine("  $storePaths.Add(\"$env:SystemRoot\\SoftwareDistribution\\DeliveryOptimization\\*\")");
            sb.AppendLine("  $storePaths.Add(\"$env:SystemRoot\\SoftwareDistribution\\Download\\*\")");
            sb.AppendLine("  foreach ($up in $userProfiles) { $storePaths.Add((Join-Path $up 'AppData\\Local\\Packages\\Microsoft.WindowsStore_8wekyb3d8bbwe\\LocalCache\\*')) }");
            sb.AppendLine("  Clear-Measured $storePaths.ToArray() 'Store e WU Downloads' | Out-Null");
            sb.AppendLine("  $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 15. Shaders DirectX / NVIDIA / AMD
            sb.AppendLine("if (Has-Mod 'directx') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HIGIENE] Shaders DirectX e GPU'");
            sb.AppendLine("  $gpuPaths = New-Object System.Collections.Generic.List[string]");
            sb.AppendLine("  foreach ($up in $userProfiles) {");
            sb.AppendLine("    foreach ($rel in @('AppData\\Local\\D3DSCache\\*','AppData\\Local\\NVIDIA\\DXCache\\*','AppData\\Local\\NVIDIA\\GLCache\\*','AppData\\Local\\AMD\\DxCache\\*')) {");
            sb.AppendLine("      $gpuPaths.Add((Join-Path $up $rel))");
            sb.AppendLine("    }");
            sb.AppendLine("  }");
            sb.AppendLine("  Clear-Measured $gpuPaths.ToArray() 'Shaders GPU' | Out-Null");
            sb.AppendLine("  $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 16. Visualizador de Eventos
            sb.AppendLine("if (Has-Mod 'eventos') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HIGIENE] Visualizador de Eventos'");
            sb.AppendLine("  $evCount = 0");
            sb.AppendLine("  wevtutil el | ForEach-Object { wevtutil cl \"$_\" 2>$null; $evCount++ }");
            sb.AppendLine("  Add-Log 'OK' \"$evCount categorias de logs de eventos expurgadas.\"; $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 17. CleanMgr Sagerun
            sb.AppendLine("if (Has-Mod 'profundo') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HIGIENE] CleanMgr Sagerun'");
            sb.AppendLine("  $vcKey = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\VolumeCaches'");
            sb.AppendLine("  Get-ChildItem $vcKey -ErrorAction SilentlyContinue | ForEach-Object {");
            sb.AppendLine("    New-ItemProperty -Path $_.PSPath -Name StateFlags0001 -Value 2 -PropertyType DWord -Force | Out-Null");
            sb.AppendLine("  }");
            sb.AppendLine("  $cm = Start-Process -FilePath 'cleanmgr.exe' -ArgumentList '/sagerun:1' -WindowStyle Hidden -PassThru -ErrorAction SilentlyContinue");
            sb.AppendLine("  if ($cm) {");
            sb.AppendLine("    if (-not $cm.WaitForExit(240000)) { try { $cm.Kill() } catch {}; Add-Log 'WARN' 'CleanMgr atingiu tempo limite (4 min) e foi encerrado.'; $warnCount++ }");
            sb.AppendLine("    else { Add-Log 'OK' 'CleanMgr finalizado.'; $okCount++ }");
            sb.AppendLine("  } else { Add-Log 'WARN' 'cleanmgr.exe nao disponivel neste sistema.'; $warnCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 18. Responsividade (Win32PrioritySeparation + EnableTransparency em hives carregados)
            sb.AppendLine("if (Has-Mod 'fraco') {");
            sb.AppendLine("  Add-Log 'HEAD' '[PERFORMANCE] Responsividade do Sistema'");
            sb.AppendLine("  Set-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\PriorityControl' -Name Win32PrioritySeparation -Value 38 -Type DWord -Force -ErrorAction SilentlyContinue");
            sb.AppendLine("  $hkuP = Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -notmatch '^(\\.DEFAULT|S-1-5-18|S-1-5-19|S-1-5-20)$' -and $_.PSChildName -notlike '*_Classes' }");
            sb.AppendLine("  foreach ($hv in $hkuP) {");
            sb.AppendLine("    $tp = Join-Path $hv.PSPath 'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'");
            sb.AppendLine("    if (Test-Path $tp) { Set-ItemProperty -Path $tp -Name EnableTransparency -Value 0 -Type DWord -Force -ErrorAction SilentlyContinue }");
            sb.AppendLine("  }");
            sb.AppendLine("  Add-Log 'OK' 'Win32PrioritySeparation=38 e transparencia desativada nos perfis ativos.'; $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 19. Energia (Desempenho Maximo / Alto Desempenho)
            sb.AppendLine("if (Has-Mod 'energia') {");
            sb.AppendLine("  Add-Log 'HEAD' '[PERFORMANCE] Esquema de Energia'");
            sb.AppendLine("  $ultimate = 'e9a42b02-d5df-448d-aa00-03f14749eb61'");
            sb.AppendLine("  $high = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c'");
            sb.AppendLine("  $dupOut = powercfg -duplicatescheme $ultimate 2>&1 | Out-String");
            sb.AppendLine("  if ($LASTEXITCODE -eq 0 -and $dupOut -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') {");
            sb.AppendLine("    powercfg /setactive $Matches[1] | Out-Null");
            sb.AppendLine("    Add-Log 'OK' 'Plano Desempenho Maximo ativado.'");
            sb.AppendLine("  } else {");
            sb.AppendLine("    powercfg /setactive $high | Out-Null");
            sb.AppendLine("    Add-Log 'OK' 'Plano Alto Desempenho ativado.'");
            sb.AppendLine("  }");
            sb.AppendLine("  $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 20. Hardware (SSD TRIM / HDD SysMain)
            sb.AppendLine("if (Has-Mod 'hardware') {");
            sb.AppendLine("  Add-Log 'HEAD' '[HARDWARE] Otimizacao de Discos'");
            sb.AppendLine("  $ssd = Get-PhysicalDisk -ErrorAction SilentlyContinue | Where-Object { $_.MediaType -match 'SSD' }");
            sb.AppendLine("  if ($ssd) {");
            sb.AppendLine("    Optimize-Volume -DriveLetter C -ReTrim -ErrorAction SilentlyContinue | Out-Null");
            sb.AppendLine("    Add-Log 'OK' 'Comando ReTrim enviado para o SSD principal.'");
            sb.AppendLine("  } else {");
            sb.AppendLine("    Stop-Service SysMain -Force -ErrorAction SilentlyContinue");
            sb.AppendLine("    Set-Service SysMain -StartupType Disabled -ErrorAction SilentlyContinue");
            sb.AppendLine("    Add-Log 'OK' 'HDD detectado: servico SysMain desativado para reduzir uso de disco.'");
            sb.AppendLine("  }");
            sb.AppendLine("  $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 21. DISM Component Cleanup (WinSxS)
            sb.AppendLine("if (Has-Mod 'componentClean') {");
            sb.AppendLine("  Add-Log 'HEAD' '[SISTEMA] DISM StartComponentCleanup'");
            sb.AppendLine("  DISM /Online /Cleanup-Image /StartComponentCleanup /ResetBase | Out-Null");
            sb.AppendLine("  if ($LASTEXITCODE -eq 0) { Add-Log 'OK' 'Limpeza de componentes WinSxS concluida.'; $okCount++ }");
            sb.AppendLine("  else { Add-Log 'WARN' \"DISM retornou codigo $LASTEXITCODE.\"; $warnCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 22. Analise de Disco (Arquivos Grandes)
            sb.AppendLine("if (Has-Mod 'scanBig') {");
            sb.AppendLine("  Add-Log 'HEAD' '[DISCO] Rastreador de Arquivos Volumosos'");
            sb.AppendLine("  $scanRoot = [string]$cfg.scanPath");
            sb.AppendLine("  if (-not (Test-Path -LiteralPath $scanRoot)) { $scanRoot = \"$env:SystemDrive\\\" }");
            sb.AppendLine("  [double]$minM = [double]$cfg.minMB; if ($minM -lt 10) { $minM = 500 }");
            sb.AppendLine("  [int]$tN = [int]$cfg.topN; if ($tN -le 0) { $tN = 15 }");
            sb.AppendLine("  $minBytes = $minM * 1MB");
            sb.AppendLine("  Add-Log 'INFO' \"Varrendo '$scanRoot' (Minimo: $minM MB | Top $tN)...\"");
            sb.AppendLine("  try {");
            sb.AppendLine("    $topFiles = @(Get-ChildItem -LiteralPath $scanRoot -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Length -ge $minBytes } | Sort-Object Length -Descending | Select-Object -First $tN)");
            sb.AppendLine("    if ($topFiles.Count -gt 0) {");
            sb.AppendLine("      Add-Log 'FIND' \"Encontrados $($topFiles.Count) arquivo(s) grandes:\"");
            sb.AppendLine("      foreach ($f in $topFiles) {");
            sb.AppendLine("        $mb = [math]::Round($f.Length / 1MB, 1)");
            sb.AppendLine("        Add-Log 'FIND' (\"  {0,10} MB | {1}\" -f $mb, $f.FullName)");
            sb.AppendLine("        $bigItems.Add([ordered]@{ tipo='arquivo'; tamanho_mb=$mb; caminho=$f.FullName })");
            sb.AppendLine("      }");
            sb.AppendLine("    } else { Add-Log 'OK' \"Nenhum arquivo acima de $minM MB encontrado.\" }");
            sb.AppendLine("    $okCount++");
            sb.AppendLine("  } catch { Add-Log 'ERR' \"Falha na analise de disco: $($_.Exception.Message)\"; $errCount++ }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // 23. Reset de Rede
            sb.AppendLine("if (Has-Mod 'rede') {");
            sb.AppendLine("  Add-Log 'HEAD' '[REDE] Reconstrucao da Pilha TCP/IP, Winsock e DNS'");
            sb.AppendLine("  ipconfig /flushdns | Out-Null");
            sb.AppendLine("  netsh winsock reset | Out-Null");
            sb.AppendLine("  netsh int ip reset | Out-Null");
            sb.AppendLine("  arp -d * 2>$null");
            sb.AppendLine("  Add-Log 'OK' 'Pilha de rede redefinida (reinicializacao recomendada).'; $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 24. Windows Update Fix
            sb.AppendLine("if (Has-Mod 'wuFix') {");
            sb.AppendLine("  Add-Log 'HEAD' '[REPARO] Reconstrucao do Windows Update'");
            sb.AppendLine("  Stop-Service wuauserv,bits,cryptsvc -Force -ErrorAction SilentlyContinue");
            sb.AppendLine("  Rename-Item \"$env:SystemRoot\\SoftwareDistribution\" \"SoftwareDistribution.OLD-$((Get-Date).Ticks)\" -Force -ErrorAction SilentlyContinue");
            sb.AppendLine("  Start-Service wuauserv,bits,cryptsvc -ErrorAction SilentlyContinue");
            sb.AppendLine("  Add-Log 'OK' 'Servicos reiniciados e pasta SoftwareDistribution recriada.'; $okCount++; $stepDone++");
            sb.AppendLine("}");

            // 25. SFC + DISM RestoreHealth
            sb.AppendLine("if (Has-Mod 'reparo') {");
            sb.AppendLine("  Add-Log 'HEAD' '[REPARO] SFC /scannow & DISM RestoreHealth'");
            sb.AppendLine("  $sfc = (sfc /scannow) 2>&1 | Out-String");
            sb.AppendLine("  if ($sfc -match 'did not find any integrity violations|nao encontrou nenhuma violacao|não encontrou nenhuma violação') {");
            sb.AppendLine("    Add-Log 'OK' 'SFC: Nenhuma violacao de integridade encontrada.'; $okCount++");
            sb.AppendLine("  } elseif ($sfc -match 'repaired them|reparou|successfully repaired') {");
            sb.AppendLine("    Add-Log 'WARN' 'SFC: Arquivos corrompidos foram encontrados e reparados.'; $warnCount++");
            sb.AppendLine("  } else { Add-Log 'WARN' 'SFC finalizado. Prosseguindo com DISM RestoreHealth...'; $warnCount++ }");
            sb.AppendLine("  DISM /Online /Cleanup-Image /RestoreHealth | Out-Null");
            sb.AppendLine("  if ($LASTEXITCODE -eq 0) { Add-Log 'OK' 'DISM RestoreHealth concluido com sucesso.' }");
            sb.AppendLine("  else { Add-Log 'WARN' \"DISM RestoreHealth retornou codigo $LASTEXITCODE.\" }");
            sb.AppendLine("  $stepDone++");
            sb.AppendLine("}");

            // Resumo hardware + encapsulamento JSON estruturado no topo da saida
            sb.AppendLine("$sw.Stop()");
            sb.AppendLine("Add-Log 'HEAD' '=== ROTINAS FINALIZADAS | NEXUS ITAM V6 ==='");
            sb.AppendLine("Add-Log 'OK' (\"Total de Espaco Liberado: {0} MB\" -f [math]::Round($freedMb, 2))");
            sb.AppendLine("Add-Log 'INFO' (\"Resumo Final: {0} OK | {1} Avisos/Indicios | {2} Erros | {3}s\" -f $okCount, $warnCount, $errCount, [int]$sw.Elapsed.TotalSeconds)");
            sb.AppendLine("$osObj = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue");
            sb.AppendLine("$cpuObj = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1");
            sb.AppendLine("$rams = @(Get-CimInstance Win32_PhysicalMemory -ErrorAction SilentlyContinue)");
            sb.AppendLine("$ramGb = if ($rams.Count -gt 0) { [math]::Round(($rams | Measure-Object Capacity -Sum).Sum / 1GB, 2) } else { 0 }");
            sb.AppendLine("$netObj = Get-CimInstance Win32_NetworkAdapterConfiguration -ErrorAction SilentlyContinue | Where-Object { $_.IPEnabled -eq $true } | Select-Object -First 1");
            sb.AppendLine("$summary = [ordered]@{");
            sb.AppendLine("  ok = $okCount; warn = $warnCount; err = $errCount");
            sb.AppendLine("  freedMb = [math]::Round($freedMb, 2)");
            sb.AppendLine("  durationSec = [int]$sw.Elapsed.TotalSeconds");
            sb.AppendLine("  stepTotal = $stepTotal; stepDone = $stepDone");
            sb.AppendLine("  threats = $threats.ToArray()");
            sb.AppendLine("  suspicious = $suspicious.ToArray()");
            sb.AppendLine("  bigItems = $bigItems.ToArray()");
            sb.AppendLine("  hardware = [ordered]@{");
            sb.AppendLine("    hostname = $env:COMPUTERNAME");
            sb.AppendLine("    os = if ($osObj) { \"$($osObj.Caption) (Build $($osObj.BuildNumber))\" } else { '' }");
            sb.AppendLine("    cpu = if ($cpuObj) { $cpuObj.Name } else { '' }");
            sb.AppendLine("    ramGb = $ramGb");
            sb.AppendLine("    ipAddress = if ($netObj -and $netObj.IPAddress) { $netObj.IPAddress[0] } else { '' }");
            sb.AppendLine("  }");
            sb.AppendLine("  completedAt = (Get-Date).ToUniversalTime().ToString('o')");
            sb.AppendLine("}");
            sb.AppendLine("Write-Output '<<<NEXUS_OPT_JSON>>>'");
            sb.AppendLine("Write-Output ($summary | ConvertTo-Json -Depth 5 -Compress)");
            sb.AppendLine("Write-Output '<<<END_NEXUS_OPT_JSON>>>'");
            sb.AppendLine("foreach ($ln in $logs) { Write-Output $ln }");
            return sb.ToString();
        }
    }

    /// <summary>
    /// Atualizacao remota verificada. Comando update_agent = JSON
    /// {url, sha256, version, ps1Sha256?}. So aplica se:
    ///  1. a URL e HTTPS de host confiavel da empresa (TrustedHosts);
    ///  2. o NexusAgent.exe baixado tem exatamente o SHA-256 do comando (auditado);
    ///  3. se o executavel em uso e assinado, o novo tem assinatura valida do MESMO editor.
    /// A troca e feita pelo proprio executavel novo (--apply-update), sem PowerShell,
    /// com volta automatica a versao anterior se o servico nao subir.
    /// </summary>
    internal static class AgentUpdater
    {
        private static readonly Regex Sha256Pattern = new Regex("^[a-f0-9]{64}$", RegexOptions.IgnoreCase);

        private static string Refuse(string reason, out int exitCode)
        {
            exitCode = 2;
            AgentLog.Write("Atualizacao recusada: {0}", reason);
            EventAudit.Write(EventAudit.UpdateRefused, EventLogEntryType.Warning, "Atualizacao remota RECUSADA: " + reason);
            return "Atualizacao recusada: " + reason;
        }

        private static string HostOf(string url)
        {
            Uri u;
            return Uri.TryCreate(url ?? "", UriKind.Absolute, out u) ? u.Scheme + "://" + u.Authority : "(url invalida)";
        }

        internal static byte[] ReadRootEntry(ZipArchive zip, string name, long maxBytes)
        {
            foreach (ZipArchiveEntry entry in zip.Entries)
            {
                if (!string.Equals(entry.FullName.Replace('\\', '/'), name, StringComparison.OrdinalIgnoreCase)) continue;
                if (entry.Length <= 0 || entry.Length > maxBytes) return null;
                using (Stream s = entry.Open())
                using (MemoryStream ms = new MemoryStream())
                {
                    byte[] buf = new byte[81920];
                    int n;
                    while ((n = s.Read(buf, 0, buf.Length)) > 0)
                    {
                        ms.Write(buf, 0, n);
                        if (ms.Length > maxBytes) return null;
                    }
                    return ms.ToArray();
                }
            }
            return null;
        }

        public static string Stage(string command, AgentConfig cfg, out int exitCode)
        {
            if (LocalPolicy.DisableAgentUpdate) return Refuse("bloqueada pela politica local desta maquina (GPO).", out exitCode);
            if (!WindowsIdentity.GetCurrent().IsSystem) return Refuse("somente o servico do agente (SYSTEM) aplica atualizacoes.", out exitCode);

            Dictionary<string, object> req = Json.ParseObject((command ?? "").Trim());
            string url = Json.Str(req, "url").Trim();
            string sha = Json.Str(req, "sha256").Trim().ToLowerInvariant();
            string ps1Sha = Json.Str(req, "ps1Sha256").Trim().ToLowerInvariant();
            string version = Json.Str(req, "version");
            if (req == null || !Sha256Pattern.IsMatch(sha))
                return Refuse("comando sem SHA-256 do executavel (envie pelo painel 3.6 ou superior).", out exitCode);
            if (!TrustedHosts.IsTrustedUrl(cfg, url, false))
                return Refuse("host fora da lista de hosts confiaveis da empresa: " + HostOf(url), out exitCode);

            int status;
            string err;
            byte[] payload = Http.DownloadBytes(url, 120000, out status, out err);
            if (payload == null) return Refuse("download falhou (" + status + "): " + Http.Brief(err), out exitCode);

            byte[] exe = null;
            byte[] ps1 = null;
            byte[] vaultEngine = null;
            try
            {
                if (payload.Length > 4 && payload[0] == 'P' && payload[1] == 'K')
                {
                    using (MemoryStream ms = new MemoryStream(payload))
                    using (ZipArchive zip = new ZipArchive(ms, ZipArchiveMode.Read))
                    {
                        exe = ReadRootEntry(zip, "NexusAgent.exe", 64L * 1024 * 1024);
                        if (Sha256Pattern.IsMatch(ps1Sha)) ps1 = ReadRootEntry(zip, "NexusAgent.ps1", 4L * 1024 * 1024);
                        vaultEngine = ReadRootEntry(zip, VaultEngine.FileName, VaultEngine.MaxBytes);
                    }
                }
                else if (payload.Length > 2 && payload[0] == 'M' && payload[1] == 'Z')
                {
                    exe = payload;
                }
            }
            catch (Exception ex)
            {
                return Refuse("pacote ilegivel: " + ex.Message, out exitCode);
            }
            if (exe == null) return Refuse("pacote sem NexusAgent.exe na raiz.", out exitCode);

            string got = Crypto.Sha256HexBytes(exe);
            if (!string.Equals(got, sha, StringComparison.OrdinalIgnoreCase))
                return Refuse("SHA-256 do executavel nao confere (esperado " + sha + ", baixado " + got + ").", out exitCode);
            // Coletor que roda como SYSTEM so entra com hash conferido.
            if (ps1 != null && !string.Equals(Crypto.Sha256HexBytes(ps1), ps1Sha, StringComparison.OrdinalIgnoreCase)) ps1 = null;

            string stage = Path.Combine(TrustedFile.EnsurePrivateDir(AgentPaths.UpdateDir), Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(stage);
            string newExe = Path.Combine(stage, "NexusAgent.exe");
            File.WriteAllBytes(newExe, exe);
            if (ps1 != null) File.WriteAllBytes(Path.Combine(stage, "NexusAgent.ps1"), ps1);
            // Quem confere este e o agente NOVO, com o SHA-256 que ele carrega (Apply).
            if (vaultEngine != null) File.WriteAllBytes(Path.Combine(stage, VaultEngine.FileName), vaultEngine);

            string current = Application.ExecutablePath;
            string currentSigner = Authenticode.SignerSubject(current);
            if (!string.IsNullOrEmpty(currentSigner) && Authenticode.IsValid(current))
            {
                string newSigner = Authenticode.SignerSubject(newExe);
                if (!Authenticode.IsValid(newExe) || !string.Equals(currentSigner, newSigner, StringComparison.Ordinal))
                {
                    try { Directory.Delete(stage, true); } catch { }
                    return Refuse("assinatura digital do novo executavel invalida ou de outro editor (" + (newSigner ?? "sem assinatura") +
                        "; esperado " + currentSigner + ").", out exitCode);
                }
            }
            else
            {
                AgentLog.Write("Aviso: executavel atual sem assinatura digital; atualizacao validada so por host confiavel + SHA-256.");
            }

            ProcessStartInfo psi = new ProcessStartInfo(newExe, "--apply-update \"" + stage + "\"");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WorkingDirectory = stage;
            Process.Start(psi);

            exitCode = 0;
            string msg = "Atualizacao verificada (SHA-256 " + sha.Substring(0, 16) + "..." +
                (string.IsNullOrEmpty(version) ? "" : ", v" + version) + ", origem " + HostOf(url) + "). Reiniciando o servico...";
            EventAudit.Write(EventAudit.UpdateApplied, EventLogEntryType.Information, msg);
            return msg;
        }

        /// <summary>Roda no executavel NOVO (pasta de preparo, como SYSTEM): troca e reinicia o servico.</summary>
        public static int Apply(string stageDir)
        {
            string self = Path.GetFullPath(Application.ExecutablePath);
            string target = AgentPaths.InstalledExe;
            string backup = target + ".old";
            try
            {
                string stage = Path.GetFullPath(stageDir ?? ".").TrimEnd('\\');
                string updateRoot = Path.GetFullPath(AgentPaths.UpdateDir).TrimEnd('\\') + "\\";
                if (!stage.StartsWith(updateRoot, StringComparison.OrdinalIgnoreCase) ||
                    !string.Equals(Path.GetDirectoryName(self), stage, StringComparison.OrdinalIgnoreCase))
                {
                    AgentLog.Write("--apply-update fora da pasta de preparo: ignorado ({0}).", stage);
                    return 2;
                }
                if (!WindowsIdentity.GetCurrent().IsSystem && !Installer.IsAdmin()) return 2;

                Thread.Sleep(2500); // o servico antigo publica o resultado do comando
                Installer.StopServiceAndWait(20000);
                Installer.KillOthers();
                Thread.Sleep(500);
                try { if (File.Exists(backup)) File.Delete(backup); } catch { }
                if (File.Exists(target)) File.Move(target, backup);
                File.Copy(self, target, true);
                string ps1 = Path.Combine(stage, "NexusAgent.ps1");
                if (File.Exists(ps1)) File.Copy(ps1, AgentPaths.CollectorScript, true);

                if (!Installer.StartServiceAndWait(25000))
                {
                    AgentLog.Write("Servico nao iniciou com a versao nova: voltando para a anterior.");
                    Installer.StopServiceAndWait(10000);
                    if (File.Exists(backup)) File.Copy(backup, target, true);
                    Installer.StartServiceAndWait(25000);
                    EventAudit.Write(EventAudit.UpdateRefused, EventLogEntryType.Error, "Atualizacao revertida: o servico nao iniciou com a versao nova.");
                    return 5;
                }
                ProtocolRegistrar.RegisterMachine(target);
                VaultEngine.InstallFrom(stage);
                try { File.Delete(backup); } catch { }
                AgentLog.Write("Atualizacao aplicada: NexusAgent {0}.", AgentInfo.Version);
                EventAudit.Write(EventAudit.UpdateApplied, EventLogEntryType.Information, "NexusAgent atualizado para " + AgentInfo.Version + ".");
                return 0;
            }
            catch (Exception ex)
            {
                AgentLog.Write("Falha ao aplicar atualizacao: {0}", ex.Message);
                try
                {
                    if (!File.Exists(target) && File.Exists(backup)) File.Move(backup, target);
                    Installer.StartServiceAndWait(25000);
                }
                catch { }
                EventAudit.Write(EventAudit.UpdateRefused, EventLogEntryType.Error, "Falha ao aplicar atualizacao: " + ex.Message);
                return 1;
            }
        }
    }

    /// <summary>
    /// NexusVaultSync.exe: mantem a pasta do Nexus Vault no Explorer, com os
    /// direitos do colaborador (nunca SYSTEM). So vale o arquivo com o SHA-256
    /// gravado NESTE agente pelo build: trocar o executavel no disco ou no
    /// servidor de downloads nao adianta.
    /// </summary>
    internal static class VaultEngine
    {
        public const string FileName = "NexusVaultSync.exe";
        public const long MaxBytes = 32L * 1024 * 1024;

        private static readonly string Expected = AgentInfo.Filled(AgentInfo.BuildVaultEngineSha256, "").Trim().ToLowerInvariant();

        /// <summary>Acrescentado a cada chamada: os testes usam outra conta e outra pasta de dados.</summary>
        public static string ExtraArguments = "";

        /// <summary>Esta compilacao do agente sabe qual motor pode rodar?</summary>
        public static bool Known { get { return Regex.IsMatch(Expected, "^[a-f0-9]{64}$"); } }

        private static byte[] ReadVerified(string path)
        {
            if (!Known) return null;
            try
            {
                FileInfo info = new FileInfo(path);
                if (!info.Exists || info.Length <= 0 || info.Length > MaxBytes) return null;
                byte[] bytes = File.ReadAllBytes(path);
                return Verified(bytes) ? bytes : null;
            }
            catch
            {
                return null;
            }
        }

        private static bool Verified(byte[] bytes)
        {
            return bytes != null && Known && string.Equals(Crypto.Sha256HexBytes(bytes), Expected, StringComparison.Ordinal);
        }

        /// <summary>O executavel conferido: instalado na pasta da maquina ou ao lado do agente portatil. Null se nao ha.</summary>
        public static string Find()
        {
            string beside = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, FileName);
            foreach (string path in new string[] { AgentPaths.VaultEngineExe, beside })
            {
                if (ReadVerified(path) != null) return path;
            }
            return null;
        }

        /// <summary>Copia para a pasta da maquina o motor que veio junto do pacote.</summary>
        public static bool InstallFrom(string dir)
        {
            string source = Path.Combine(dir, FileName);
            if (!File.Exists(source)) return false;
            if (string.Equals(Path.GetFullPath(source), AgentPaths.VaultEngineExe, StringComparison.OrdinalIgnoreCase)) return true;
            byte[] bytes = ReadVerified(source);
            if (bytes == null)
            {
                AgentLog.Write("{0} do pacote nao e o desta versao do agente: ignorado.", FileName);
                return false;
            }
            return Install(bytes);
        }

        // Grava os bytes conferidos, e nao o arquivo de origem: entre a conferencia e a
        // copia ele poderia mudar.
        private static bool Install(byte[] bytes)
        {
            string target = AgentPaths.VaultEngineExe;
            try
            {
                foreach (string old in Directory.GetFiles(AgentPaths.MachineDir, FileName + ".*.old"))
                {
                    try { File.Delete(old); } catch { } // ainda em uso por outra sessao
                }
                string fresh = target + ".new";
                File.WriteAllBytes(fresh, bytes);
                // O Windows deixa renomear um programa aberto: quem esta usando termina com o antigo.
                if (File.Exists(target)) File.Move(target, target + "." + Guid.NewGuid().ToString("N") + ".old");
                File.Move(fresh, target);
                AgentLog.Write("Componente da pasta do Nexus Vault instalado (SHA-256 {0}...).", Expected.Substring(0, 16));
                return true;
            }
            catch (Exception ex)
            {
                AgentLog.Write("Componente da pasta do Nexus Vault nao instalado: {0}", ex.Message);
                return false;
            }
        }

        /// <summary>
        /// Servico: traz o componente que falta, do pacote oficial da empresa. Cobre a
        /// atualizacao a partir de um agente antigo, que ainda nao conhecia este arquivo.
        /// </summary>
        public static bool EnsureInstalled(AgentConfig cfg)
        {
            try
            {
                if (!Known || LocalPolicy.DisableVaultSync || LocalPolicy.DisableAgentUpdate) return false;
                if (ReadVerified(AgentPaths.VaultEngineExe) != null) return true;
                string url = (string.IsNullOrEmpty(cfg.serverUrl) ? "https://itam-nexus.web.app" : cfg.serverUrl.TrimEnd('/')) + "/downloads/NexusAgent.zip";
                if (!TrustedHosts.IsTrustedUrl(cfg, url, false)) return false;
                int status;
                string err;
                byte[] zipBytes = Http.DownloadBytes(url, 120000, out status, out err);
                if (zipBytes == null)
                {
                    AgentLog.Write("Componente da pasta do Nexus Vault: download falhou ({0}) {1}", status, Http.Brief(err));
                    return false;
                }
                byte[] exe;
                using (MemoryStream ms = new MemoryStream(zipBytes))
                using (ZipArchive zip = new ZipArchive(ms, ZipArchiveMode.Read))
                {
                    exe = AgentUpdater.ReadRootEntry(zip, FileName, MaxBytes);
                }
                if (!Verified(exe))
                {
                    AgentLog.Write("O pacote publicado e de outra versao do agente: o componente da pasta do Nexus Vault vem na proxima atualizacao.");
                    return false;
                }
                return Install(exe);
            }
            catch (Exception ex)
            {
                AgentLog.Write("Componente da pasta do Nexus Vault: {0}", ex.Message);
                return false;
            }
        }

        private static bool AnyRunning()
        {
            Process[] all = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(FileName));
            foreach (Process p in all) p.Dispose();
            return all.Length > 0;
        }

        private static int ConnectedFolders()
        {
            using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            using (RegistryKey roots = hklm.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager"))
            {
                int count = 0;
                if (roots != null)
                {
                    foreach (string id in roots.GetSubKeyNames())
                    {
                        if (id.StartsWith("NexusVault!", StringComparison.OrdinalIgnoreCase)) count++;
                    }
                }
                return count;
            }
        }

        /// <summary>
        /// Desinstalacao: sem o motor, os arquivos que estao so na nuvem nao abririam mais.
        /// Cada bandeja aberta transforma a pasta do seu usuario em arquivos comuns.
        /// </summary>
        public static void WaitForUsersToDisconnect()
        {
            try
            {
                if (ConnectedFolders() == 0) return;
                File.WriteAllText(AgentPaths.UninstallFlag, DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture));
                // Quem nao esta com a sessao aberta nao responde: 10 s sem nenhum motor ativo e segue.
                DateTime limit = DateTime.UtcNow.AddSeconds(60);
                int quiet = 0;
                while (DateTime.UtcNow < limit && quiet < 10 && ConnectedFolders() > 0)
                {
                    Thread.Sleep(1000);
                    quiet = AnyRunning() ? 0 : quiet + 1;
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Desconectar a pasta do Nexus Vault: {0}", ex.Message);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Motor do agente (servico e bandeja)
    // -------------------------------------------------------------------------
    internal interface IAgentUi
    {
        void SetStatus(string text, Color color);
        void SetSyncText(string text);
        bool AskConsent(string operatorName);
        void ShowSession(bool active, string operatorName);
        void ShowMessage(string title, string text);
        void LockScreen();
        void OnVaultAuthorizationChanged();
    }

    internal class RemoteSessionState
    {
        public string Id = "";
        public string State = "idle";
        public string Operator = "";
        public string OperatorUid = "";
        public string Mode = "attended";
        public string Quality = "balanced";
        public int MonitorIndex;
        public int TargetFps = 45;
        public long LastSeq;
        public ulong LastPixelHash;
        public bool SharpFrameSent;
        public DateTime LastMotionUtc = DateTime.MinValue;
        public int LastSendMs = 12;
        public DateTime StartedUtc = DateTime.MinValue;
        public DateTime ViewerSeenUtc = DateTime.MinValue;
        public string LastFrameSig = "";
        public DateTime LastFrameAt = DateTime.MinValue;
        public DateTime LastRelayControlPoll = DateTime.MinValue;
        public DateTime LastWsPingUtc = DateTime.MinValue;
        public bool Dirty;
        public bool FrameVisible;
        public readonly HashSet<string> Decided = new HashSet<string>();
        // Relay: token emitido pelo Gateway so para ESTA maquina e ESTA sessao
        public string RelayToken = "";
        // Viewer compoe deltas por regiao; pedidos de quadro-chave ja atendidos
        public bool ViewerDeltas;
        public long KeyframeSeqSeen;
        public volatile bool ForceKeyframe = true;
        public DateTime LastKeyframeAt = DateTime.MinValue;
        public double LastCursorX = -2;
        public double LastCursorY = -2;
        public DateTime LastCursorSentAt = DateTime.MinValue;
        public DateTime UnchangedSince = DateTime.MinValue;

        public bool Active { get { return State == "active"; } }
    }

    internal class AgentEngine
    {
        private const int WakeWindowSeconds = 180;
        private const int AwakeHeartbeatSeconds = 20;
        private const int AwakePollMs = 2000;
        private const int SessionPollMs = 250;
        // O console "acorda" a maquina gravando consoleWakeAt em agentDevices, lido na resposta do
        // proprio Heartbeat() sem leitura extra. O fallback e apenas rede de seguranca para reduzir
        // drasticamente as leituras no Firestore com dezenas de notebooks.
        private const int FallbackPollMinutes = 15;
        private const int TrayFallbackPollMinutes = 30;
        private const int PolicyRefreshMinutes = 30;
        private const int TopProcessesRefreshMinutes = 5;
        private const int CommandMaxAgeMinutes = 15;
        private const int InventoryHours = 12;

        private readonly bool _isService;
        private readonly IAgentUi _ui;
        private readonly AgentConfig _cfg;
        private DeviceCredential _cred;
        private CloudClient _cloud;
        private AgentPolicy _policy = new AgentPolicy();
        private DateTime _policyAt = DateTime.MinValue;
        private DateTime _policyCacheReadAt = DateTime.MinValue;
        private AgentState _state;
        private Thread _thread;
        private Thread _streamThread;
        private volatile bool _running;
        private readonly AutoResetEvent _kick = new AutoResetEvent(false);
        private readonly AutoResetEvent _streamKick = new AutoResetEvent(false);
        private EventWaitHandle _syncEvent;

        private DateTime _lastHeartbeat = DateTime.MinValue;
        private DateTime _lastControlPoll = DateTime.MinValue;
        private DateTime _lastTopProcessesAt = DateTime.MinValue;
        private List<object> _cachedTopProcesses;
        private DateTime _lastEconomyCheckAt = DateTime.MinValue;
        private int _cachedBaseEffective = AgentPolicy.DefaultHeartbeatSeconds;
        private string _cachedEconomyMode = "normal";
        private int _effectiveHeartbeatSeconds = AgentPolicy.DefaultHeartbeatSeconds;
        private readonly Random _rng = new Random();
        private double _jitterFactor = 1.0;
        private DateTime _lastFirestoreFrameAt = DateTime.MinValue;
        private DateTime _relayBackoffUntil = DateTime.MinValue;
        private DateTime _wsBackoffUntil = DateTime.MinValue;
        private DateTime _lastTraySpawnAttempt = DateTime.MinValue;
        private DateTime _lastProcessEnforceAt = DateTime.MinValue;
        private DateTime _vaultEngineDueAt = DateTime.MinValue;
        private DateTime _awakeUntil = DateTime.MinValue;
        private DateTime _localAwakeUntil = DateTime.MinValue;
        private DateTime _displayWakeUntil = DateTime.MinValue;
        private DateTime _retryAt = DateTime.MinValue;
        private DateTime _inventoryDueAt = DateTime.MinValue;
        private int _failures;
        private volatile bool _forceHeartbeat = true;
        private volatile bool _forceInventory;
        private volatile bool _inventoryRunning;
        private volatile bool _commandRunning;
        private volatile bool _firestoreFrameWriting;
        private volatile bool _revoked;
        private volatile bool _vaultAuthorized;
        private bool _verified;
        private RelayWebSocket _relayWs;
        private readonly object _wsSync = new object();
        private Dictionary<string, object> _lastCommandResult;
        private Dictionary<string, object> _pendingSupport;
        private readonly object _sync = new object();
        private readonly RemoteSessionState _session = new RemoteSessionState();

        public string StatusText = "Iniciando...";
        public string AccessId = "--- --- ---";

        public AgentEngine(bool isService, AgentConfig cfg, IAgentUi ui)
        {
            _isService = isService;
            _cfg = cfg;
            _ui = ui;
            _state = AgentState.Load(AgentPaths.StateFile(isService));
            _cred = DeviceCredential.Load(AgentPaths.CredentialFile);
            if (_cred != null)
            {
                _cloud = new CloudClient(cfg, _cred);
                AccessId = MachineIdentity.AccessIdFor(_cred.deviceKey);
            }
            else
            {
                AccessId = MachineIdentity.AccessIdFor(MachineIdentity.DeviceKey);
            }
            Telemetry.CpuPercent();   // primeira amostra: o uso sai da diferenca entre duas
            DateTime last;
            _inventoryDueAt = DateTime.TryParse(_state.lastInventoryUtc, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out last)
                ? last.AddHours(InventoryHours)
                : DateTime.UtcNow.AddMinutes(2 + new Random().Next(0, 4));
        }

        public bool Enrolled { get { return _cred != null; } }
        public bool Revoked { get { return _revoked; } }
        public bool VaultAuthorized { get { return _vaultAuthorized && !LocalPolicy.DisableVaultSync; } }
        public string TenantId { get { return _cred != null ? _cred.tenantId : _cfg.tenantId; } }
        public bool SessionActive { get { return _session.Active; } }
        public string SessionOperator { get { return _session.Operator; } }
        public string RemoteAccessPolicy { get { return _policy != null ? _policy.RemoteAccess : "consent"; } }
        public bool KeepAwakeOnAcEnabled { get { return _policy != null && _policy.KeepAwakeOnAc && !LocalPolicy.DisableKeepAwake; } }
        public bool AccessControlActive { get { return AccessPolicyEnforcer.IsEffectivelyActive(_policy != null ? _policy.AccessRestrictions : null); } }
        public int HeartbeatIntervalSeconds { get { return _effectiveHeartbeatSeconds > 0 ? _effectiveHeartbeatSeconds : (_policy != null ? _policy.HeartbeatSeconds : AgentPolicy.DefaultHeartbeatSeconds); } }
        public string LastErrorMessage { get { return _cloud != null ? _cloud.LastError : ""; } }

        private DateTime _lastServiceSyncRead = DateTime.MinValue;
        private ServiceHealthSnapshot _serviceHealth = new ServiceHealthSnapshot();
        private bool _networkHooksAttached;

        public ServiceHealthSnapshot CurrentHealth
        {
            get
            {
                lock (_sync)
                {
                    return _serviceHealth.Clone();
                }
            }
        }

        private void WriteHealthSnapshot(bool connected, bool inventoryRunning, string lastError)
        {
            if (!DoesTelemetry()) return;
            try
            {
                ServiceHealthSnapshot snap;
                lock (_sync)
                {
                    snap = _serviceHealth.Clone();
                    snap.connected = connected;
                    snap.serviceMode = _isService;
                    snap.serviceVersion = AgentInfo.Version;
                    snap.heartbeatSeconds = _effectiveHeartbeatSeconds > 0 ? _effectiveHeartbeatSeconds : _policy.HeartbeatSeconds;
                    snap.remoteAccess = _policy.RemoteAccess;
                    snap.keepAwakeOnAc = _policy.KeepAwakeOnAc && !LocalPolicy.DisableKeepAwake;
                    snap.accessControlActive = AccessPolicyEnforcer.IsEffectivelyActive(_policy.AccessRestrictions);
                    snap.vaultAuthorized = _vaultAuthorized;
                    snap.blockedDomainsCount = AccessPolicyEnforcer.LastBlockedDomainsCount;
                    snap.powerSource = PowerManager.PowerSourceLabel();
                    snap.inventoryRunning = inventoryRunning;
                    snap.lastError = lastError ?? "";
                    snap.updatedUtc = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                    if (connected && _lastHeartbeat != DateTime.MinValue)
                    {
                        snap.lastHeartbeatUtc = _lastHeartbeat.ToString("o", CultureInfo.InvariantCulture);
                    }
                    if (!string.IsNullOrEmpty(_state.lastInventoryUtc))
                    {
                        snap.lastInventoryUtc = _state.lastInventoryUtc;
                    }
                    string ip, mac;
                    MachineIdentity.PrimaryNetwork(out ip, out mac);
                    snap.ipAddress = ip;
                    snap.macAddress = mac;
                    _serviceHealth = snap;
                }
                snap.Save(AgentPaths.StatusFile);
            }
            catch { }
        }

        private void SyncHealthFromService(DateTime now)
        {
            if (DoesTelemetry()) return;
            if ((now - _lastServiceSyncRead).TotalSeconds < 2) return;
            _lastServiceSyncRead = now;
            ServiceHealthSnapshot snap = ServiceHealthSnapshot.Load(AgentPaths.StatusFile);
            if (snap == null) return;
            lock (_sync) _serviceHealth = snap;

            string trustReason;
            bool inMachineDir = string.Equals(AgentPaths.DataDir, AgentPaths.MachineDir, StringComparison.OrdinalIgnoreCase);
            bool trustStatusFile = !inMachineDir || TrustedFile.IsAdminControlled(AgentPaths.StatusFile, out trustReason);
            bool nextVaultAuth = trustStatusFile && snap.vaultAuthorized;
            if (nextVaultAuth != _vaultAuthorized)
            {
                _vaultAuthorized = nextVaultAuth;
                if (_ui != null) _ui.OnVaultAuthorizationChanged();
            }

            if (_ui != null)
            {
                if (snap.inventoryRunning)
                {
                    _ui.SetSyncText("Coletando inventário...");
                }
                else
                {
                    DateTime? invUtc = Json.Time(snap.lastInventoryUtc);
                    if (invUtc.HasValue)
                    {
                        DateTime local = invUtc.Value.ToLocalTime();
                        string when = local.Date == DateTime.Now.Date
                            ? "hoje as " + local.ToString("HH:mm", CultureInfo.InvariantCulture)
                            : local.ToString("dd/MM HH:mm", CultureInfo.InvariantCulture);
                        _ui.SetSyncText("Inventário atualizado " + when);
                    }
                }
            }

            // Se o servico do Windows esta online e enviando heartbeats recentes,
            // a bandeja nunca deve ficar presa em "SEM CONEXAO" ou "INICIANDO".
            if (snap.IsFreshOnline(now))
            {
                if (_failures > 0 && now < _retryAt && (_retryAt - now).TotalSeconds > 8)
                {
                    _retryAt = now.AddSeconds(5);
                }
                if (!_session.Active)
                {
                    DateTime? hb = Json.Time(snap.lastHeartbeatUtc);
                    string suffix = hb.HasValue
                        ? "Ultimo sinal as " + hb.Value.ToLocalTime().ToString("HH:mm:ss", CultureInfo.InvariantCulture) + "."
                        : "Servico ativo e conectado.";
                    SetStatus("CONECTADO", Color.FromArgb(52, 211, 153), "Serviço NexusITAMAgent online. " + suffix);
                }
            }
        }

        public void ReconnectNow()
        {
            _failures = 0;
            _retryAt = DateTime.MinValue;
            _verified = false;
            _policyAt = DateTime.MinValue;
            _forceHeartbeat = true;
            _lastControlPoll = DateTime.MinValue;
            SetStatus("RECONECTANDO", Color.FromArgb(251, 191, 36), "Verificando a conexão com a nuvem...");
            _kick.Set();
        }

        private void OnNetworkAvailabilityChanged(object sender, NetworkAvailabilityEventArgs e)
        {
            if (e != null && e.IsAvailable && _running)
            {
                AgentLog.Write("Rede disponivel novamente: acelerando reconexao.");
                _failures = 0;
                _retryAt = DateTime.MinValue;
                if ((DateTime.UtcNow - _lastHeartbeat).TotalSeconds >= 15) _forceHeartbeat = true;
                _lastControlPoll = DateTime.MinValue;
                _kick.Set();
            }
        }

        private void OnPowerModeChanged(object sender, PowerModeChangedEventArgs e)
        {
            if (e != null && e.Mode == PowerModes.Resume && _running)
            {
                AgentLog.Write("Sistema retomado do standby: acelerando reconexao.");
                _failures = 0;
                _retryAt = DateTime.MinValue;
                if ((DateTime.UtcNow - _lastHeartbeat).TotalSeconds >= 15) _forceHeartbeat = true;
                _lastControlPoll = DateTime.MinValue;
                _kick.Set();
            }
        }

        // ---- ciclo de vida -------------------------------------------------

        public void Start()
        {
            _running = true;
            if (_isService)
            {
                try
                {
                    EventWaitHandleSecurity security = new EventWaitHandleSecurity();
                    security.AddAccessRule(new EventWaitHandleAccessRule(new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null),
                        EventWaitHandleRights.Synchronize | EventWaitHandleRights.Modify, AccessControlType.Allow));
                    security.AddAccessRule(new EventWaitHandleAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                        EventWaitHandleRights.FullControl, AccessControlType.Allow));
                    bool created;
                    _syncEvent = new EventWaitHandle(false, EventResetMode.AutoReset, AgentInfo.SyncEventName, out created, security);
                }
                catch (Exception ex)
                {
                    AgentLog.Write("Sinal de sincronizacao indisponivel: {0}", ex.Message);
                }
                CleanupMachineWorkDirs();
                EventAudit.Write(EventAudit.AgentStarted, EventLogEntryType.Information, string.Format(CultureInfo.InvariantCulture,
                    "Nexus ITAM Agent {0} iniciado. Politica local: comandos {1}, PowerShell {2}, acesso remoto {3}, sem supervisao {4}, atualizacao remota {5}, manter acordado AC {6}.",
                    AgentInfo.Version,
                    LocalPolicy.DisableRemoteCommands ? "BLOQUEADOS" : "conforme nuvem",
                    LocalPolicy.DisableRemoteShell ? "BLOQUEADO" : "conforme nuvem",
                    LocalPolicy.DisableRemoteAccess ? "BLOQUEADO" : "conforme nuvem",
                    LocalPolicy.RequireConsent ? "BLOQUEADO" : "conforme nuvem",
                    LocalPolicy.DisableAgentUpdate ? "BLOQUEADA" : "conforme nuvem",
                    LocalPolicy.DisableKeepAwake ? "BLOQUEADO" : "conforme nuvem"));
            }
            _thread = new Thread(Loop);
            _thread.IsBackground = true;
            _thread.Name = "NexusAgentEngine";
            _thread.Start();

            if (!_networkHooksAttached)
            {
                _networkHooksAttached = true;
                try { NetworkChange.NetworkAvailabilityChanged += OnNetworkAvailabilityChanged; } catch { }
                try { SystemEvents.PowerModeChanged += OnPowerModeChanged; } catch { }
            }

            if (!_isService)
            {
                _streamThread = new Thread(StreamLoop);
                _streamThread.IsBackground = true;
                _streamThread.Name = "NexusDeskStreamer";
                _streamThread.Start();
            }
        }

        /// <summary>Restos de atualizacao e scripts temporarios (podem conter segredos de comandos).</summary>
        private static void CleanupMachineWorkDirs()
        {
            try
            {
                if (Directory.Exists(AgentPaths.UpdateDir))
                {
                    foreach (string dir in Directory.GetDirectories(AgentPaths.UpdateDir))
                    {
                        if ((DateTime.UtcNow - Directory.GetCreationTimeUtc(dir)).TotalMinutes < 30) continue;
                        try { Directory.Delete(dir, true); } catch { }
                    }
                }
                if (Directory.Exists(AgentPaths.MachineScriptDir))
                {
                    foreach (string file in Directory.GetFiles(AgentPaths.MachineScriptDir, "*.ps1"))
                    {
                        try { File.Delete(file); } catch { }
                    }
                }
            }
            catch { }
        }

        public void Stop()
        {
            _running = false;
            if (_networkHooksAttached)
            {
                _networkHooksAttached = false;
                try { NetworkChange.NetworkAvailabilityChanged -= OnNetworkAvailabilityChanged; } catch { }
                try { SystemEvents.PowerModeChanged -= OnPowerModeChanged; } catch { }
            }
            _kick.Set();
            _streamKick.Set();
            CloseRelayWebSocket();
            if (_streamThread != null) _streamThread.Join(2500);
            if (_thread != null) _thread.Join(5000);
            WriteHealthSnapshot(false, false, "Agente encerrado.");
            if (_cloud != null && !_revoked && DoesTelemetry())
            {
                // Melhor esforco: o console mostra "offline" na hora, sem esperar o limite.
                Dictionary<string, object> f = Identity();
                f["status"] = "offline";
                f["updatedAt"] = _cloud.ServerNowUtc;
                int status;
                _cloud.Patch("agentDevices", DocId(), f, new string[] { "tenantId", "deviceKey", "status", "updatedAt", "screenFrame" }, new string[] { "status" }, 4000, out status);
            }
            if (_syncEvent != null) _syncEvent.Close();
        }

        /// <summary>Uma rodada completa e sai (diagnostico e testes).</summary>
        public int RunOnce(bool withInventory)
        {
            if (_cloud == null) return 3;
            VerifyEnrollment();
            if (_revoked) return 4;
            RefreshPolicy(true);
            Heartbeat();
            PollControl();
            WaitForCommand();
            FlushOwnFields();
            if (withInventory) RunInventory();
            return _failures == 0 ? 0 : 5;
        }

        private void WaitForCommand()
        {
            for (int i = 0; i < 600 && _commandRunning; i++) Thread.Sleep(250);
        }

        public void Kick()
        {
            _forceHeartbeat = true;
            _kick.Set();
        }

        public void RequestInventory()
        {
            if (!DoesTelemetry())
            {
                try
                {
                    using (EventWaitHandle ev = EventWaitHandle.OpenExisting(AgentInfo.SyncEventName, EventWaitHandleRights.Modify | EventWaitHandleRights.Synchronize)) ev.Set();
                    return;
                }
                catch { }
            }
            _forceInventory = true;
            Kick();
        }

        public void RequestSupport(string message, string priority)
        {
            Dictionary<string, object> req = new Dictionary<string, object>();
            req["id"] = "sup-" + DateTime.UtcNow.Ticks.ToString(CultureInfo.InvariantCulture);
            req["status"] = "open";
            req["message"] = message.Length > 1000 ? message.Substring(0, 1000) : message;
            req["priority"] = priority;
            req["user"] = MachineIdentity.LoggedUser(false);
            req["createdAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            lock (_sync) _pendingSupport = req;
            // Quem pediu ajuda espera atendimento rapido: fica acordado 15 min.
            _localAwakeUntil = DateTime.UtcNow.AddMinutes(15);
            Kick();
        }

        public void EndSessionByUser()
        {
            lock (_sync)
            {
                if (!_session.Active) return;
                _session.Decided.Add(_session.Id);
                _session.State = "ended_by_user";
                _session.Dirty = true;
            }
            if (_ui != null) _ui.ShowSession(false, "");
            Kick();
        }

        // ---- papeis --------------------------------------------------------

        private static bool _serviceSeen;
        private static DateTime _serviceCheckedAt = DateTime.MinValue;

        /// <summary>O servico cria o sinal global de sincronizacao: se ele existe, o servico esta de pe.</summary>
        public static bool ServiceRunning()
        {
            if ((DateTime.UtcNow - _serviceCheckedAt).TotalSeconds < 5) return _serviceSeen;
            bool seen;
            try
            {
                using (EventWaitHandle.OpenExisting(AgentInfo.SyncEventName, EventWaitHandleRights.Synchronize)) seen = true;
            }
            catch
            {
                seen = false;
            }
            _serviceSeen = seen;
            _serviceCheckedAt = DateTime.UtcNow;
            return seen;
        }

        // Telemetria, inventario e comandos de sistema: servico; sem ele, a bandeja.
        private bool DoesTelemetry()
        {
            return _isService || !ServiceRunning();
        }

        private string DocId()
        {
            return _cred.tenantId + "_" + _cred.deviceKey;
        }

        private Dictionary<string, object> Identity()
        {
            Dictionary<string, object> f = new Dictionary<string, object>();
            f["tenantId"] = _cred.tenantId;
            f["deviceKey"] = _cred.deviceKey;
            return f;
        }

        // ---- laco principal ------------------------------------------------

        private void Loop()
        {
            AgentLog.Write("Agente {0} iniciado ({1}).", AgentInfo.Version, _isService ? "servico" : "bandeja");
            try
            {
                while (_running)
                {
                    int waitMs = 500;
                    try
                    {
                        waitMs = Tick();
                    }
                    catch (Exception ex)
                    {
                        AgentLog.Write("Erro no laco: {0}", ex);
                        waitMs = 5000;
                    }
                    if (_syncEvent != null)
                    {
                        if (WaitHandle.WaitAny(new WaitHandle[] { _kick, _syncEvent }, waitMs) == 1)
                        {
                            _forceInventory = true;
                        }
                    }
                    else
                    {
                        _kick.WaitOne(waitMs);
                    }
                }
            }
            finally
            {
                PowerManager.ReleaseExecutionState();
            }
        }

        private void ApplyPowerPolicy(DateTime now)
        {
            bool holdDisplay = _session.Active || now < _displayWakeUntil;
            bool holdSystem = holdDisplay ||
                (DoesTelemetry() && _policy.KeepAwakeOnAc && !LocalPolicy.DisableKeepAwake && PowerManager.IsOnAcPower());
            PowerManager.ApplyExecutionState(holdSystem, holdDisplay);
        }

        private void ApplyAccessPolicy(DateTime now)
        {
            if (!DoesTelemetry() || (!_isService && !Installer.IsAdmin())) return;
            AccessPolicyEnforcer.Apply(_policy.AccessRestrictions, _cfg);
            if ((now - _lastProcessEnforceAt).TotalSeconds >= 15)
            {
                _lastProcessEnforceAt = now;
                AccessPolicyEnforcer.EnforceBlockedProcesses(_policy.AccessRestrictions);
            }
        }

        private int Tick()
        {
            if (_cred == null)
            {
                SetStatus("NÃO CONECTADO", Color.FromArgb(251, 191, 36), "Computador ainda não conectado à empresa.");
                return 5000;
            }
            if (_revoked)
            {
                SetStatus("ACESSO REVOGADO", Color.FromArgb(248, 113, 113), "A empresa revogou este agente. Reinstale para reconectar.");
                return 60000;
            }

            DateTime now = DateTime.UtcNow;
            bool telemetry = DoesTelemetry();
            if (!telemetry) SyncHealthFromService(now);
            if (now < _retryAt) return (int)Math.Min(2000, (_retryAt - now).TotalMilliseconds + 10);

            if (!_verified) VerifyEnrollment();
            if (_revoked) return 1000;
            RefreshPolicy(false);
            ApplyPowerPolicy(now);
            ApplyAccessPolicy(now);

            if (_isService && (now - _lastTraySpawnAttempt).TotalSeconds >= 20)
            {
                _lastTraySpawnAttempt = now;
                if (!TrayRunning())
                {
                    if (NativeMethods.LaunchTrayInActiveUserSession(AgentPaths.InstalledExe))
                    {
                        AgentLog.Write("Bandeja iniciada automaticamente na sessao interativa do colaborador.");
                    }
                }
            }

            if (_isService && _vaultAuthorized && now >= _vaultEngineDueAt)
            {
                _vaultEngineDueAt = now.AddHours(6);
                ThreadPool.QueueUserWorkItem(delegate { VaultEngine.EnsureInstalled(_cfg); });
            }

            if (!telemetry) ReadWakeFile();
            bool awake = now < _awakeUntil || now < _localAwakeUntil || _session.Active;

            if (telemetry)
            {
                string economyMode;
                int baseEffective;
                if (awake)
                {
                    economyMode = "awake";
                    baseEffective = AwakeHeartbeatSeconds;
                }
                else if (_forceHeartbeat || (now - _lastEconomyCheckAt).TotalSeconds >= 15)
                {
                    baseEffective = ComputeEffectiveHeartbeatSeconds(false, out economyMode);
                    _cachedBaseEffective = baseEffective;
                    _cachedEconomyMode = economyMode;
                    _lastEconomyCheckAt = now;
                }
                else
                {
                    baseEffective = _cachedBaseEffective;
                    economyMode = _cachedEconomyMode;
                }
                int scheduledInterval = awake
                    ? baseEffective
                    : Math.Max(AgentPolicy.MinHeartbeatSeconds, (int)Math.Round(baseEffective * _jitterFactor));
                if (_forceHeartbeat || (now - _lastHeartbeat).TotalSeconds >= scheduledInterval)
                {
                    Heartbeat(awake, baseEffective, economyMode);
                }
            }

            int pollMs = _session.Active ? SessionPollMs : AwakePollMs;
            int fallbackMinutes = telemetry ? FallbackPollMinutes : TrayFallbackPollMinutes;
            bool fallback = (now - _lastControlPoll).TotalMinutes >= fallbackMinutes;
            if ((awake && (now - _lastControlPoll).TotalMilliseconds >= pollMs) || fallback) PollControl();

            if (!_isService && _session.Active) _streamKick.Set();
            FlushOwnFields();

            if (telemetry && (_forceInventory || now >= _inventoryDueAt) && !_inventoryRunning)
            {
                _forceInventory = false;
                _inventoryRunning = true;
                ThreadPool.QueueUserWorkItem(delegate { try { RunInventory(); } finally { _inventoryRunning = false; } });
            }

            if (_session.Active) return 120;
            return awake ? 350 : 1000;
        }

        private void SetStatus(string badge, Color color, string text)
        {
            StatusText = text;
            if (_ui != null) _ui.SetStatus(badge, color);
        }

        private void NoteFailure(int status)
        {
            _failures++;
            bool serviceOnline = !DoesTelemetry() && CurrentHealth.IsFreshOnline(DateTime.UtcNow);
            int seconds;
            if (status == 429)
            {
                // Cota do Firestore temporariamente esgotada: recuo longo com jitter para nao sobrecarregar.
                int[] quotaSteps = { 300, 600, 900, 1800 };
                int stepIdx = Math.Min(quotaSteps.Length - 1, Math.Max(0, _failures - 1));
                seconds = quotaSteps[stepIdx] + _rng.Next(5, 60);
            }
            else
            {
                int maxBackoff = serviceOnline ? 30 : 180;
                seconds = (int)Math.Min(maxBackoff, 5 * Math.Pow(2, Math.Min(5, _failures - 1)));
            }
            _retryAt = DateTime.UtcNow.AddSeconds(seconds);
            if (DoesTelemetry())
            {
                string errLabel = status == 429
                    ? "Cota diaria da nuvem atingida (429); aguardando recuo automatico"
                    : (_cloud != null ? _cloud.LastError : "Erro de rede");
                WriteHealthSnapshot(false, _inventoryRunning, errLabel);
            }
            if (serviceOnline)
            {
                SetStatus("CONECTADO", Color.FromArgb(52, 211, 153),
                    "Serviço online; sincronizando canal da bandeja em " + seconds + " s.");
            }
            else if (status == 429)
            {
                int mins = Math.Max(1, (int)Math.Ceiling(seconds / 60.0));
                SetStatus("MODO ECONOMIA", Color.FromArgb(251, 191, 36),
                    "Cota da nuvem temporariamente limitada (429). Nova tentativa em " + mins + " min.");
            }
            else
            {
                SetStatus("SEM CONEXÃO", Color.FromArgb(248, 113, 113),
                    "Sem comunicação com a nuvem (" + (status == 0 ? "rede" : status.ToString(CultureInfo.InvariantCulture)) + "). Nova tentativa em " + seconds + " s.");
            }
            AgentLog.Write("Falha {0} ({1}); nova tentativa em {2} s. {3}", _failures, status, seconds, _cloud.LastError);
        }

        private void NoteSuccess()
        {
            if (_failures > 0) AgentLog.Write("Conexao restabelecida.");
            _failures = 0;
            if (DoesTelemetry())
            {
                WriteHealthSnapshot(true, _inventoryRunning, "");
            }
            if (_session.Active) SetStatus("EM ACESSO REMOTO", Color.FromArgb(216, 180, 254), "Sessão remota em andamento.");
            else
            {
                string detail = DoesTelemetry()
                    ? "Conectado à nuvem do Nexus ITAM (último sinal " + DateTime.Now.ToString("HH:mm:ss", CultureInfo.InvariantCulture) + ")."
                    : "Conectado à nuvem do Nexus ITAM (serviço e bandeja sincronizados).";
                SetStatus("CONECTADO", Color.FromArgb(52, 211, 153), detail);
            }
        }

        private void VerifyEnrollment()
        {
            int status;
            _cloud.Get("agentEnrollments", _cred.uid, out status);
            if (status == 200)
            {
                _verified = true;
                NoteSuccess();
                return;
            }
            if (status == 404)
            {
                MarkRevoked();
                return;
            }
            if (status == 403) AgentLog.Write("Leitura da propria matricula negada: as regras do Firestore 3.1 foram publicadas?");
            if (_cloud.LastError.Contains("TOKEN_EXPIRED") || _cloud.LastError.Contains("USER_NOT_FOUND") || _cloud.LastError.Contains("USER_DISABLED"))
            {
                MarkRevoked();
                return;
            }
            NoteFailure(status);
        }

        private void MarkRevoked()
        {
            if (!_revoked) AgentLog.Write("Matricula revogada ou inexistente: o agente para de enviar dados.");
            _revoked = true;
            if (_isService || Installer.IsAdmin()) AccessPolicyEnforcer.RemoveAll();
            lock (_sync)
            {
                if (_session.Active) _session.State = "ended";
            }
            if (_ui != null) _ui.ShowSession(false, "");
        }

        private void RefreshPolicy(bool force)
        {
            DateTime now = DateTime.UtcNow;
            // Bandeja acompanhada do servico le a politica do cache local gravado pelo servico: zero leituras extras no Firestore.
            if (!DoesTelemetry() && !force)
            {
                if ((now - _policyCacheReadAt).TotalSeconds < 30) return;
                _policyCacheReadAt = now;
                AgentPolicy cached = AgentPolicy.LoadCache(AgentPaths.PolicyCacheFile);
                if (cached != null)
                {
                    _policy = cached;
                    _policyAt = now;
                    return;
                }
            }

            if (!force && (now - _policyAt).TotalMinutes < PolicyRefreshMinutes) return;
            int status;
            RemoteDoc doc = _cloud.Get("agentPolicies", _cred.tenantId, out status);
            if (status == 200 || status == 404)
            {
                _policy = AgentPolicy.From(doc != null ? doc.Fields : null);
                _policyAt = now;
                if (DoesTelemetry())
                {
                    _policy.SaveCache(AgentPaths.PolicyCacheFile);
                    if (_isService || Installer.IsAdmin())
                    {
                        AccessPolicyEnforcer.Apply(_policy.AccessRestrictions, _cfg);
                    }
                }
                if (!DoesTelemetry() && _failures > 0) NoteSuccess();
            }
            else if (status == 403)
            {
                _policyAt = now;
                _verified = false;
            }
            else if (status == 429)
            {
                NoteFailure(429);
            }
        }

        /// <summary>
        /// Calcula o intervalo efetivo do sinal de vida:
        ///  - Sessao ativa / console acordado: 20 s para resposta imediata;
        ///  - Maquina bloqueada ou sem usuario logado: 2,5x o intervalo da politica (ate 30 min);
        ///  - Notebook na bateria: 1,5x o intervalo da politica (ate 30 min);
        ///  - Uso normal na tomada: intervalo exato da politica da empresa (padrao 180 s).
        /// O valor efetivo e publicado em agentDevices.heartbeatSeconds para o console manter
        /// a tolerancia online exata sem falsos offline.
        /// </summary>
        private int ComputeEffectiveHeartbeatSeconds(bool awake, out string economyMode)
        {
            if (awake)
            {
                economyMode = "awake";
                return AwakeHeartbeatSeconds;
            }
            int baseSec = Math.Max(AgentPolicy.MinHeartbeatSeconds, Math.Min(AgentPolicy.MaxHeartbeatSeconds, _policy != null ? _policy.HeartbeatSeconds : AgentPolicy.DefaultHeartbeatSeconds));
            bool unattended = string.IsNullOrEmpty(MachineIdentity.LoggedUser(_isService)) || PowerManager.IsWorkstationLocked();
            if (unattended)
            {
                economyMode = "locked";
                return Math.Max(baseSec, Math.Min(AgentPolicy.MaxHeartbeatSeconds, (int)Math.Round(baseSec * 2.5)));
            }
            if (PowerManager.PowerSourceLabel() == "battery")
            {
                economyMode = "battery";
                return Math.Max(baseSec, Math.Min(AgentPolicy.MaxHeartbeatSeconds, (int)Math.Round(baseSec * 1.5)));
            }
            economyMode = "normal";
            return baseSec;
        }

        // ---- sinal de vida e "campainha" do console -------------------------

        private static readonly string[] TelemetryFields =
        {
            "tenantId", "deviceKey", "accessId", "hostname", "serialNumber", "deviceId", "internalId",
            "ipAddress", "macAddress", "osCaption", "loggedUser", "agentVersion", "status", "lastSeenAt",
            "updatedAt", "heartbeatSeconds", "capabilities", "metrics", "topProcesses",
            // Agentes 3.0 gravavam o token aqui: listado sem valor, o campo e apagado.
            "agentToken"
        };

        private void Heartbeat()
        {
            string mode;
            int eff = ComputeEffectiveHeartbeatSeconds(false, out mode);
            Heartbeat(false, eff, mode);
        }

        private void Heartbeat(bool awake, int effectiveHeartbeatSeconds, string economyMode)
        {
            _forceHeartbeat = false;
            _effectiveHeartbeatSeconds = Math.Max(AgentPolicy.MinHeartbeatSeconds, effectiveHeartbeatSeconds);
            string ip, mac;
            MachineIdentity.PrimaryNetwork(out ip, out mac);
            Dictionary<string, object> f = Identity();
            f["accessId"] = MachineIdentity.AccessIdFor(_cred.deviceKey);
            f["hostname"] = Environment.MachineName;
            f["serialNumber"] = MachineIdentity.SerialNumber;
            f["deviceId"] = MachineIdentity.DeviceId;
            f["internalId"] = string.IsNullOrEmpty(_cfg.patrimony) ? Environment.MachineName : _cfg.patrimony;
            f["ipAddress"] = ip;
            f["macAddress"] = mac;
            f["osCaption"] = MachineIdentity.OsCaption;
            f["loggedUser"] = MachineIdentity.LoggedUser(_isService);
            f["agentVersion"] = AgentInfo.Version;
            f["status"] = "online";
            f["lastSeenAt"] = _cloud.ServerNowUtc;
            f["updatedAt"] = _cloud.ServerNowUtc;
            // Publica o intervalo efetivo (inclui margem de +10% do jitter) para o console nunca
            // marcar erroneamente como offline quando o notebook estiver em modo economia/bateria.
            int reportedInterval = awake ? AwakeHeartbeatSeconds : Math.Min(AgentPolicy.MaxHeartbeatSeconds, (int)Math.Ceiling(_effectiveHeartbeatSeconds * 1.1));
            f["heartbeatSeconds"] = reportedInterval;
            Dictionary<string, object> caps = new Dictionary<string, object>();
            List<string> wolMacs;
            List<string> wolBroadcasts;
            MachineIdentity.CollectWakeNetwork(out wolMacs, out wolBroadcasts);
            caps["service"] = _isService || ServiceRunning();
            caps["remoteAccess"] = _policy.RemoteAccess;
            caps["commands"] = _policy.CommandsEnabled;
            caps["vaultAuthorized"] = _vaultAuthorized;
            caps["vaultDesktopSync"] = _vaultAuthorized;
            caps["vaultFolder"] = _vaultAuthorized && VaultEngine.Known && !LocalPolicy.DisableVaultSync;
            caps["multiMonitor"] = RemoteDesktop.MonitorCount;
            caps["clipboardPaste"] = true;
            caps["relayToken"] = true;
            caps["deltaFrames"] = true;
            caps["keyCombos"] = true;
            caps["verifiedUpdate"] = true;
            caps["wakeOnLan"] = true;
            caps["wakeDisplay"] = true;
            caps["deviceOptimizer"] = true;
            caps["keepAwakeOnAc"] = _policy.KeepAwakeOnAc && !LocalPolicy.DisableKeepAwake;
            caps["adaptiveHeartbeat"] = true;
            caps["economyMode"] = economyMode ?? "normal";
            caps["accessRestrictions"] = AccessPolicyEnforcer.Snapshot(_policy.AccessRestrictions);
            caps["powerSource"] = PowerManager.PowerSourceLabel();
            caps["wolMacs"] = wolMacs.ToArray();
            caps["wolBroadcasts"] = wolBroadcasts.ToArray();
            caps["localPolicy"] = LocalPolicy.Snapshot();
            f["capabilities"] = caps;

            Dictionary<string, object> metrics = Telemetry.Metrics();
            f["metrics"] = metrics;

            bool highLoad = Json.Long(metrics, "cpuPct", 0) >= 80 || Json.Long(metrics, "ramPct", 0) >= 85;
            if (awake || highLoad || _cachedTopProcesses == null || (DateTime.UtcNow - _lastTopProcessesAt).TotalMinutes >= TopProcessesRefreshMinutes)
            {
                _cachedTopProcesses = Telemetry.TopProcesses(15);
                _lastTopProcessesAt = DateTime.UtcNow;
            }
            f["topProcesses"] = _cachedTopProcesses;

            int status;
            RemoteDoc doc = _cloud.Patch("agentDevices", DocId(), f, TelemetryFields, new string[] { "consoleWakeAt", "vaultAccess" }, 20000, out status);
            _lastHeartbeat = DateTime.UtcNow;
            // Jitter +/- 10% para espalhar os envios da frota e evitar picos simultaneos no Firestore.
            _jitterFactor = 0.90 + (_rng.NextDouble() * 0.20);
            if (doc == null)
            {
                if (status == 403) _verified = false;
                NoteFailure(status);
                return;
            }
            bool nextVaultAuth = Json.Bool(Json.Map(doc.Fields, "vaultAccess"), "enabled", false);
            if (nextVaultAuth != _vaultAuthorized)
            {
                _vaultAuthorized = nextVaultAuth;
                AgentLog.Write("Autorizacao do Nexus Vault atualizada pelo console: {0}.", _vaultAuthorized ? "AUTORIZADO" : "BLOQUEADO");
                if (_vaultAuthorized) _vaultEngineDueAt = DateTime.MinValue;
                if (_ui != null) _ui.OnVaultAuthorizationChanged();
            }
            NoteSuccess();
            ApplyWake(Json.Time(Json.Str(doc.Fields, "consoleWakeAt")));
        }

        /// <summary>O console pediu atencao nos ultimos 3 min: consulta o canal a cada 2 s.</summary>
        private void ApplyWake(DateTime? wakeAtServer)
        {
            if (!wakeAtServer.HasValue) return;
            DateTime until = _cloud.ToLocalClock(wakeAtServer.Value).AddSeconds(WakeWindowSeconds);
            if (until <= DateTime.UtcNow || until <= _awakeUntil) return;
            bool wasAwake = DateTime.UtcNow < _awakeUntil;
            _awakeUntil = until;
            if (!wasAwake) AgentLog.Write("Console pediu atencao: canal de controle ativo ate {0:HH:mm:ss}.", _awakeUntil.ToLocalTime());
            PowerManager.PulseSystemWake();
            if (_isService)
            {
                try { File.WriteAllText(AgentPaths.WakeFile, _awakeUntil.ToString("o", CultureInfo.InvariantCulture)); } catch { }
            }
            _policyAt = DateTime.MinValue;
            _forceHeartbeat = true;
        }

        private void ReadWakeFile()
        {
            try
            {
                if (!File.Exists(AgentPaths.WakeFile)) return;
                DateTime until;
                if (DateTime.TryParse(File.ReadAllText(AgentPaths.WakeFile), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out until))
                {
                    until = until.ToUniversalTime();
                    if (until > _awakeUntil) _awakeUntil = until;
                }
            }
            catch { }
        }

        // ---- canal de controle ----------------------------------------------

        private void PollControl()
        {
            _lastControlPoll = DateTime.UtcNow;
            int status;
            RemoteDoc doc = _cloud.Get("agentControl", DocId(), out status);
            if (status == 404)
            {
                if (!DoesTelemetry()) NoteSuccess();
                return;
            }
            if (doc == null)
            {
                if (status == 403) _verified = false;
                else if (status == 0 || status == 429) NoteFailure(status);
                return;
            }
            if (!DoesTelemetry()) NoteSuccess();
            HandleCommand(Json.Map(doc.Fields, "pendingCommand"));
            if (!_isService) HandleSession(Json.Map(doc.Fields, "remoteSession"), Json.Time(Json.Str(doc.Fields, "viewerSeenAt")));
        }

        private void HandleCommand(Dictionary<string, object> cmd)
        {
            if (cmd == null || _commandRunning) return;
            string id = Json.Str(cmd, "id");
            string type = Json.Str(cmd, "type");
            if (string.IsNullOrEmpty(id) || _state.WasExecuted(id)) return;

            bool uiCommand = Commands.NeedsUserSession(type);
            bool telemetry = DoesTelemetry();
            if (uiCommand && _isService && TrayRunning()) return;     // a bandeja executa
            if (!uiCommand && !telemetry) return;                      // o servico executa

            _state.MarkExecuted(id);
            string command = Json.Str(cmd, "command");
            string requestedBy = Json.Str(cmd, "requestedBy");
            DateTime? issued = Json.Time(Json.Str(cmd, "issuedAt"));
            string refusal = null;
            // 1) Politica LOCAL (GPO) - vale acima da nuvem; 2) politica da empresa; 3) validade.
            if (LocalPolicy.DisableRemoteCommands) refusal = "Comandos remotos bloqueados pela politica local desta maquina (GPO).";
            else if (Commands.IsShell(type) && LocalPolicy.DisableRemoteShell) refusal = "PowerShell/winget remoto bloqueado pela politica local desta maquina (GPO).";
            else if (type == "update_agent" && LocalPolicy.DisableAgentUpdate) refusal = "Atualizacao remota bloqueada pela politica local desta maquina (GPO).";
            else if (!_policy.CommandsEnabled) refusal = "Comandos remotos desativados pela politica da empresa.";
            else if (!_policy.Allows(type)) refusal = "Tipo de comando '" + type + "' nao liberado na politica da empresa.";
            else if (!issued.HasValue) refusal = "Comando sem hora de emissao do servidor: ignorado.";
            else if ((_cloud.ServerNowUtc - issued.Value).TotalMinutes > CommandMaxAgeMinutes)
                refusal = string.Format(CultureInfo.InvariantCulture, "Comando expirado: emitido ha {0:0} min (limite {1} min).", (_cloud.ServerNowUtc - issued.Value).TotalMinutes, CommandMaxAgeMinutes);
            else if (_cloud.ToLocalClock(issued.Value) < MachineIdentity.BootTimeUtc.AddSeconds(-60))
                refusal = "Comando emitido antes do ultimo reinicio desta maquina: ignorado.";
            else if (command.Length > Commands.MaxCommandLength) refusal = "Comando longo demais.";

            if (refusal != null)
            {
                AgentLog.Write("Comando {0} ({1}) recusado: {2}", id, type, refusal);
                EventAudit.Write(EventAudit.CommandRefused, EventLogEntryType.Warning, string.Format(CultureInfo.InvariantCulture,
                    "Comando remoto RECUSADO.\r\nID: {0}\r\nTipo: {1}\r\nSolicitado por: {2}\r\nMotivo: {3}", id, type, requestedBy, refusal));
                PublishResult(id, type, command, refusal, 2);
                return;
            }

            AgentLog.Write("Executando comando {0} ({1}) solicitado por {2}.", id, type, requestedBy);
            // O log Aplicativo e legivel por qualquer usuario local: script do PowerShell
            // (pode ter senha) vai so como hash/tamanho; o antivirus inspeciona o script via AMSI.
            string preview = Commands.IsShell(type) || type == "update_agent"
                ? "(conteudo omitido: " + command.Length + " caracteres)"
                : (command.Length > 200 ? command.Substring(0, 200) + "..." : command);
            EventAudit.Write(EventAudit.CommandExecuted, Commands.IsShell(type) ? EventLogEntryType.Warning : EventLogEntryType.Information,
                string.Format(CultureInfo.InvariantCulture,
                    "Comando remoto recebido do console Nexus ITAM.\r\nID: {0}\r\nTipo: {1}\r\nSolicitado por: {2}\r\nSHA-256 do conteudo: {3}\r\nResumo: {4}",
                    id, type, requestedBy, Crypto.Sha256Hex(command), preview));
            _commandRunning = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string output;
                int exit = 0;
                try
                {
                    if (type == "msgbox")
                    {
                        string title = Json.Str(cmd, "title");
                        string cleanTitle = string.IsNullOrEmpty(title) ? "Mensagem da TI - Nexus ITAM" : title;
                        if (_ui != null)
                        {
                            _ui.ShowMessage(cleanTitle, command);
                            output = "Mensagem exibida na tela do colaborador.";
                        }
                        else
                        {
                            string msgArgs = "* /TIME:120 \"" + (cleanTitle + " - " + command).Replace("\"", "'") + "\"";
                            Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "msg.exe"), msgArgs) { CreateNoWindow = true, UseShellExecute = false });
                            output = "Mensagem enviada para a sessao ativa do colaborador via servico.";
                        }
                    }
                    else if (type == "lock_screen")
                    {
                        if (_ui != null)
                        {
                            _ui.LockScreen();
                            output = "Estacao de trabalho bloqueada.";
                        }
                        else
                        {
                            Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "tsdiscon.exe")) { CreateNoWindow = true, UseShellExecute = false });
                            output = "Estacao de trabalho bloqueada pelo servico.";
                        }
                    }
                    else if (type == "wake_display")
                    {
                        int holdMinutes = 15;
                        string rawWake = (command ?? "").Trim();
                        if (rawWake.StartsWith("{", StringComparison.Ordinal))
                        {
                            Dictionary<string, object> wobj = Json.ParseObject(rawWake);
                            holdMinutes = (int)Json.Long(wobj, "holdMinutes", 15);
                        }
                        else if (rawWake.Length > 0)
                        {
                            int parsedMin;
                            if (int.TryParse(rawWake, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsedMin)) holdMinutes = parsedMin;
                        }
                        holdMinutes = Math.Max(1, Math.Min(120, holdMinutes));
                        DateTime wakeNow = DateTime.UtcNow;
                        _displayWakeUntil = wakeNow.AddMinutes(holdMinutes);
                        DateTime localUntil = wakeNow.AddMinutes(Math.Max(holdMinutes, 15));
                        if (localUntil > _localAwakeUntil) _localAwakeUntil = localUntil;
                        PowerManager.PulseWakeDisplay(!_isService);
                        if (_isService && !TrayRunning())
                        {
                            NativeMethods.LaunchTrayInActiveUserSession(AgentPaths.InstalledExe);
                        }
                        _kick.Set();
                        output = string.Format(CultureInfo.InvariantCulture,
                            "Tela e sistema despertados; maquina mantida acordada por {0} min ({1}).",
                            holdMinutes, _isService ? "servico" : "sessao ativa");
                    }
                    else if (type == "force_inventory")
                    {
                        _inventoryRunning = true;
                        try
                        {
                            output = RunInventory();
                        }
                        finally
                        {
                            _inventoryRunning = false;
                        }
                    }
                    else
                    {
                        bool inventory;
                        output = Commands.Run(type, command, _cfg, out exit, out inventory);
                        if (inventory) _forceInventory = true;
                    }
                }
                catch (Exception ex)
                {
                    output = "Erro ao executar: " + ex.Message;
                    exit = 1;
                }
                PublishResult(id, type, command, output, exit);
                _commandRunning = false;
                _kick.Set();
            });
        }

        private bool TrayRunning()
        {
            try
            {
                foreach (Process p in Process.GetProcessesByName("NexusAgent"))
                {
                    using (p)
                    {
                        if (p.SessionId != 0 && p.Id != Process.GetCurrentProcess().Id) return true;
                    }
                }
            }
            catch { }
            return false;
        }

        private void PublishResult(string id, string type, string command, string output, int exitCode)
        {
            int maxLen = type == "optimize_device" ? 42000 : 12000;
            if (output != null && output.Length > maxLen) output = output.Substring(0, maxLen) + "\r\n... [saida truncada]";
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["commandId"] = id;
            res["type"] = type;
            res["command"] = command.Length > 500 ? command.Substring(0, 500) : command;
            res["output"] = output ?? "";
            res["exitCode"] = exitCode;
            res["executedAs"] = WindowsIdentity.GetCurrent().Name;
            res["completedAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            lock (_sync) _lastCommandResult = res;
            _kick.Set();
        }

        // ---- campos que a bandeja e o servico gravam fora do sinal de vida --

        private void FlushOwnFields()
        {
            Dictionary<string, object> result;
            Dictionary<string, object> support;
            lock (_sync)
            {
                result = _lastCommandResult;
                support = _pendingSupport;
            }
            if (result == null && support == null && !_session.Dirty) return;

            Dictionary<string, object> f = Identity();
            List<string> mask = new List<string> { "tenantId", "deviceKey" };
            if (result != null) { f["lastCommandResult"] = result; mask.Add("lastCommandResult"); }
            if (support != null) { f["supportRequest"] = support; mask.Add("supportRequest"); }
            bool sessionDirty = _session.Dirty;
            if (sessionDirty)
            {
                f["remoteState"] = SessionStateFields();
                mask.Add("remoteState");
                if (!_session.Active)
                {
                    mask.Add("screenFrame");   // sem valor: apaga o ultimo frame
                    _session.FrameVisible = false;
                }
            }
            int status;
            RemoteDoc doc = _cloud.Patch("agentDevices", DocId(), f, mask, new string[] { "consoleWakeAt" }, 20000, out status);
            if (doc == null)
            {
                NoteFailure(status);
                return;
            }
            NoteSuccess();
            lock (_sync)
            {
                if (ReferenceEquals(_lastCommandResult, result)) _lastCommandResult = null;
                if (ReferenceEquals(_pendingSupport, support)) _pendingSupport = null;
                if (sessionDirty) _session.Dirty = false;
            }
            if (support != null) AgentLog.Write("Pedido de suporte enviado.");
            ApplyWake(Json.Time(Json.Str(doc.Fields, "consoleWakeAt")));
        }

        // ---- acesso remoto (bandeja) ----------------------------------------

        private Dictionary<string, object> SessionStateFields()
        {
            Dictionary<string, object> rs = new Dictionary<string, object>();
            rs["sessionId"] = _session.Id;
            rs["state"] = _session.State;
            rs["operatorName"] = _session.Operator;
            rs["mode"] = _session.Mode;
            rs["quality"] = _session.Quality;
            rs["monitorIndex"] = _session.MonitorIndex;
            rs["monitorCount"] = RemoteDesktop.MonitorCount;
            rs["targetFps"] = _session.TargetFps;
            rs["lastInputSeq"] = _session.LastSeq;
            rs["policy"] = _policy.RemoteAccess;
            rs["updatedAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            return rs;
        }

        private void CloseRelayWebSocket()
        {
            lock (_wsSync)
            {
                if (_relayWs != null)
                {
                    try { _relayWs.Close(); } catch { }
                    _relayWs = null;
                }
            }
        }

        private bool EnsureRelayWebSocket()
        {
            if (_cred == null) return false;
            string relayBase = _cfg.RelayBase();
            string sessionId = _session.Id;
            string relayToken = _session.RelayToken;
            // Sem token emitido pelo console para esta sessao, nao ha relay: segue pelo Firestore.
            if (string.IsNullOrEmpty(relayBase) || string.IsNullOrEmpty(sessionId) || string.IsNullOrEmpty(relayToken)) return false;

            lock (_wsSync)
            {
                if (_relayWs != null && _relayWs.IsConnected &&
                    string.Equals(_relayWs.ConnectedBase, relayBase, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(_relayWs.ConnectedSession, sessionId, StringComparison.Ordinal))
                {
                    return true;
                }
                if (DateTime.UtcNow < _wsBackoffUntil) return false;

                if (_relayWs != null)
                {
                    try { _relayWs.Close(); } catch { }
                    _relayWs = null;
                }

                RelayWebSocket ws = new RelayWebSocket();
                if (ws.Connect(relayBase, _cred.tenantId, _cred.deviceKey, sessionId, relayToken, ApplyRelayControl))
                {
                    _relayWs = ws;
                    _session.LastWsPingUtc = DateTime.UtcNow;
                    // Novo canal: o viewer precisa de um quadro-chave antes de qualquer delta.
                    RemoteDesktop.ResetRelayEncoder();
                    _session.ForceKeyframe = true;
                    AgentLog.Write("Canal WebSocket NexusDesk conectado em {0}.", relayBase);
                    return true;
                }
                _wsBackoffUntil = DateTime.UtcNow.AddSeconds(5);
                return false;
            }
        }

        private Dictionary<string, string> RelayHeaders()
        {
            Dictionary<string, string> h = new Dictionary<string, string>();
            h["X-Relay-Token"] = _session.RelayToken;
            return h;
        }

        private void ApplyQualitySetting(string quality)
        {
            if (quality != "low" && quality != "balanced" && quality != "high" && quality != "ultra") return;
            if (quality == _session.Quality) return;
            string prev = _session.Quality;
            lock (_sync)
            {
                _session.Quality = quality;
                _session.LastPixelHash = 0UL;
                _session.SharpFrameSent = false;
                _session.LastFrameSig = "";
                _session.LastFrameAt = DateTime.MinValue;
                _lastFirestoreFrameAt = DateTime.MinValue;
                _session.Dirty = true;
            }
            AgentLog.Write("Qualidade da sessao remota alterada: {0} -> {1}.", prev, quality);
            _streamKick.Set();
        }

        private void ApplyMonitorSetting(int monitorIndex)
        {
            int monCount = RemoteDesktop.MonitorCount;
            int safeIndex = (monitorIndex == -1 || (monitorIndex >= 0 && monitorIndex < monCount)) ? monitorIndex : 0;
            if (safeIndex == _session.MonitorIndex) return;
            lock (_sync)
            {
                _session.MonitorIndex = safeIndex;
                _session.LastPixelHash = 0UL;
                _session.SharpFrameSent = false;
                _session.LastFrameSig = "";
                _session.LastFrameAt = DateTime.MinValue;
                _lastFirestoreFrameAt = DateTime.MinValue;
                _session.Dirty = true;
            }
            AgentLog.Write("Monitor da sessao remota alterado para indice {0} (total {1}).", safeIndex, monCount);
            _streamKick.Set();
        }

        private void ProcessInputEvents(List<object> events)
        {
            if (events == null || events.Count == 0) return;
            bool anyProcessed = false;
            int activeMonitor = _session.MonitorIndex;
            foreach (object item in events)
            {
                Dictionary<string, object> ev = item as Dictionary<string, object>;
                long seq = Json.Long(ev, "seq", 0);
                if (ev == null || seq <= _session.LastSeq) continue;
                _session.LastSeq = seq;
                anyProcessed = true;
                RemoteDesktop.Input(ev, activeMonitor);
            }
            if (anyProcessed)
            {
                lock (_sync) _session.Dirty = true;
                _streamKick.Set();
            }
        }

        private void ApplyRelayControl(Dictionary<string, object> control)
        {
            if (control == null || !_session.Active) return;
            // Controle (mouse/teclado) so da MESMA sessao autorizada. Antes, um controle
            // sem sessionId era aceito em qualquer sessao ativa.
            string ctrlSession = Json.Str(control, "sessionId");
            if (string.IsNullOrEmpty(ctrlSession) || string.IsNullOrEmpty(_session.Id) || ctrlSession != _session.Id)
                return;

            string status = Json.Str(control, "status");
            if (status == "closed" || status == "ended")
            {
                EndSession("ended", "Sessao encerrada pelo tecnico (Relay).");
                return;
            }
            if (control.ContainsKey("deltaFrames"))
            {
                bool deltas = Json.Bool(control, "deltaFrames", false);
                if (deltas != _session.ViewerDeltas)
                {
                    _session.ViewerDeltas = deltas;
                    _session.ForceKeyframe = true;
                }
            }
            long keyframeSeq = Json.Long(control, "keyframeSeq", 0);
            if (keyframeSeq > _session.KeyframeSeqSeen)
            {
                _session.KeyframeSeqSeen = keyframeSeq;
                _session.ForceKeyframe = true;
                _streamKick.Set();
            }
            DateTime? seen = Json.Time(Json.Str(control, "viewerSeenAt"));
            if (seen.HasValue && seen.Value > _session.ViewerSeenUtc)
            {
                _session.ViewerSeenUtc = seen.Value;
            }
            else if (seen.HasValue == false)
            {
                _session.ViewerSeenUtc = _cloud.ServerNowUtc;
            }
            ApplyQualitySetting(Json.Str(control, "quality"));
            if (control.ContainsKey("monitorIndex"))
            {
                ApplyMonitorSetting((int)Json.Long(control, "monitorIndex", 0));
            }
            if (control.ContainsKey("targetFps"))
            {
                int fps = (int)Json.Long(control, "targetFps", 45);
                _session.TargetFps = Math.Max(10, Math.Min(60, fps));
            }
            object raw;
            if (control.TryGetValue("inputEvents", out raw))
            {
                ProcessInputEvents(raw as List<object>);
            }
        }

        private void HandleSession(Dictionary<string, object> rs, DateTime? viewerSeen)
        {
            if (viewerSeen.HasValue && viewerSeen.Value > _session.ViewerSeenUtc) _session.ViewerSeenUtc = viewerSeen.Value;
            if (rs == null) return;
            // Relay indicado pelo console so vale se for um host da propria empresa:
            // antes, quem gravasse este campo desviava tela e teclado para outro servidor.
            string dynamicRelay = Json.Str(rs, "relayBase");
            if (!string.IsNullOrEmpty(dynamicRelay))
            {
                if (TrustedHosts.IsTrustedUrl(_cfg, dynamicRelay, true)) _cfg.SetRuntimeRelayBase(dynamicRelay);
                else AgentLog.Write("Relay indicado pelo console ignorado (host fora da lista confiavel): {0}", dynamicRelay);
            }

            string status = Json.Str(rs, "status");
            string sessionId = Json.Str(rs, "sessionId");

            if (status == "closed" || status == "ended" || string.IsNullOrEmpty(sessionId))
            {
                if (_session.Active) EndSession("ended", "Sessao encerrada pelo tecnico.");
                return;
            }
            if (status != "requesting" && status != "active") return;
            if (_session.Decided.Contains(sessionId) && sessionId != _session.Id) return;

            if (sessionId != _session.Id)
            {
                if (_session.Active) EndSession("ended", "Substituida por nova sessao.");
                _session.Id = sessionId;
                _session.Operator = Json.Str(rs, "requestedBy");
                _session.OperatorUid = Json.Str(rs, "requestedByUid");
                if (string.IsNullOrEmpty(_session.Operator)) _session.Operator = "Equipe de TI";
                _session.Mode = Json.Str(rs, "mode") == "unattended" ? "unattended" : "attended";
                string initialQuality = Json.Str(rs, "quality");
                _session.Quality = (initialQuality == "low" || initialQuality == "high" || initialQuality == "ultra") ? initialQuality : "balanced";
                _session.MonitorIndex = (int)Json.Long(rs, "monitorIndex", 0);
                int reqFps = (int)Json.Long(rs, "targetFps", 45);
                _session.TargetFps = Math.Max(15, Math.Min(60, reqFps));
                _session.LastSeq = 0;
                _session.LastPixelHash = 0UL;
                _session.SharpFrameSent = false;
                _session.LastMotionUtc = DateTime.MinValue;
                _session.LastSendMs = 12;
                _session.LastFrameSig = "";
                _session.LastFrameAt = DateTime.MinValue;
                _lastFirestoreFrameAt = DateTime.MinValue;
                _wsBackoffUntil = DateTime.MinValue;
                _relayBackoffUntil = DateTime.MinValue;
                _session.ViewerSeenUtc = viewerSeen.HasValue ? viewerSeen.Value : DateTime.MinValue;
                _session.Decided.Add(sessionId);
                _session.RelayToken = Json.Str(rs, "relayToken");
                _session.ViewerDeltas = false;
                _session.KeyframeSeqSeen = 0;
                _session.ForceKeyframe = true;
                _session.LastKeyframeAt = DateTime.MinValue;
                _session.LastCursorX = -2;
                _session.LastCursorY = -2;
                RemoteDesktop.ResetRelayEncoder();

                // Politica LOCAL (GPO) primeiro: desliga acesso remoto ou exige consentimento
                // mesmo que a nuvem libere "sem supervisao".
                string decision;
                if (LocalPolicy.DisableRemoteAccess || _policy.RemoteAccess == "disabled") decision = "refused_policy";
                else if (_session.Mode == "unattended" && _policy.RemoteAccess == "unattended" && !LocalPolicy.RequireConsent)
                {
                    PowerManager.PulseWakeDisplay(!_isService);
                    decision = "active";
                }
                else
                {
                    // Acorda o monitor antes de exibir o dialogo para o colaborador ver o pedido.
                    PowerManager.PulseWakeDisplay(!_isService);
                    // O console mostra "aguardando o colaborador" enquanto o dialogo esta aberto.
                    lock (_sync)
                    {
                        _session.State = "awaiting_consent";
                        _session.Dirty = true;
                    }
                    FlushOwnFields();
                    decision = _ui != null && _ui.AskConsent(_session.Operator) ? "active" : "rejected";
                }

                lock (_sync)
                {
                    _session.State = decision;
                    _session.StartedUtc = DateTime.UtcNow;
                    _session.Dirty = true;
                }
                AgentLog.Write("Sessao remota {0} de {1} ({2}, qualidade {3}): {4}.", sessionId, _session.Operator, _session.Mode, _session.Quality, decision);
                EventAudit.Write(
                    _session.Active ? EventAudit.SessionStarted : EventAudit.SessionRefused,
                    _session.Active ? EventLogEntryType.Information : EventLogEntryType.Warning,
                    string.Format(CultureInfo.InvariantCulture,
                        "Acesso remoto NexusDesk {0}.\r\nSessao: {1}\r\nOperador: {2}\r\nModo: {3}\r\nUsuario na maquina: {4}",
                        _session.Active ? "INICIADO" : "nao iniciado (" + decision + ")",
                        sessionId, _session.Operator, _session.Mode, MachineIdentity.LoggedUser(false)));
                if (_ui != null) _ui.ShowSession(_session.Active, _session.Operator);
                _forceHeartbeat = true;
                if (_session.Active)
                {
                    _kick.Set();
                    _streamKick.Set();
                }
            }

            if (!_session.Active || sessionId != _session.Id) return;
            string currentUid = Json.Str(rs, "requestedByUid");
            if (!string.IsNullOrEmpty(_session.OperatorUid) && !string.IsNullOrEmpty(currentUid) && currentUid != _session.OperatorUid)
            {
                EndSession("ended", "Operador da sessao alterado sem nova autorizacao.");
                return;
            }
            string refreshedToken = Json.Str(rs, "relayToken");
            if (!string.IsNullOrEmpty(refreshedToken) && refreshedToken != _session.RelayToken)
            {
                _session.RelayToken = refreshedToken;
                _wsBackoffUntil = DateTime.MinValue;
                _relayBackoffUntil = DateTime.MinValue;
            }
            ApplyQualitySetting(Json.Str(rs, "quality"));
            if (rs.ContainsKey("monitorIndex"))
            {
                ApplyMonitorSetting((int)Json.Long(rs, "monitorIndex", 0));
            }
            if (rs.ContainsKey("targetFps"))
            {
                int nextFps = (int)Json.Long(rs, "targetFps", _session.TargetFps);
                _session.TargetFps = Math.Max(15, Math.Min(60, nextFps));
            }

            object raw;
            if (!rs.TryGetValue("inputEvents", out raw)) return;
            ProcessInputEvents(raw as List<object>);
        }

        private void EndSession(string state, string reason)
        {
            bool wasActive = _session.Active;
            lock (_sync)
            {
                _session.State = state;
                _session.Dirty = true;
            }
            CloseRelayWebSocket();
            _session.RelayToken = "";
            RemoteDesktop.ResetRelayEncoder();
            AgentLog.Write("Sessao remota {0} encerrada: {1}", _session.Id, reason);
            if (wasActive)
            {
                EventAudit.Write(EventAudit.SessionEnded, EventLogEntryType.Information,
                    "Acesso remoto NexusDesk encerrado.\r\nSessao: " + _session.Id + "\r\nOperador: " + _session.Operator + "\r\nMotivo: " + reason);
            }
            if (_ui != null) _ui.ShowSession(false, "");
            _kick.Set();
        }

        /// <summary>
        /// Relay WS com viewer que compoe deltas: envia quadro-chave quando preciso
        /// e depois so as regioes alteradas; tela parada = so o cursor (bytes).
        /// </summary>
        private void StreamRelayDelta(DateTime now)
        {
            RelayWebSocket ws = _relayWs;
            if (ws == null || !ws.IsConnected) return;

            bool forceKey = _session.ForceKeyframe || _session.LastKeyframeAt == DateTime.MinValue ||
                (now - _session.LastKeyframeAt).TotalSeconds >= 12;
            bool refine = !forceKey && _session.LastMotionUtc != DateTime.MinValue &&
                (now - _session.LastMotionUtc).TotalMilliseconds >= 180;

            bool unchanged, isKey;
            double cx, cy;
            Dictionary<string, object> frame = RemoteDesktop.CaptureRelay(
                _session.Quality, _session.Id, _session.MonitorIndex, refine, forceKey,
                out unchanged, out isKey, out cx, out cy);
            if (!_session.Active) return;

            if (frame == null)
            {
                if (_session.UnchangedSince == DateTime.MinValue) _session.UnchangedSince = now;
                bool cursorMoved = Math.Abs(cx - _session.LastCursorX) > 0.0004 || Math.Abs(cy - _session.LastCursorY) > 0.0004;
                int sentMs;
                if (cursorMoved && (now - _session.LastCursorSentAt).TotalMilliseconds >= 15)
                {
                    Dictionary<string, object> cursor = new Dictionary<string, object>();
                    cursor["action"] = "remote.cursor";
                    cursor["x"] = cx;
                    cursor["y"] = cy;
                    cursor["visible"] = cx >= 0 && cy >= 0;
                    if (ws.SendText(Json.Serializer.Serialize(cursor), out sentMs))
                    {
                        _session.LastCursorX = cx;
                        _session.LastCursorY = cy;
                        _session.LastCursorSentAt = now;
                        _session.LastWsPingUtc = now;
                        _session.UnchangedSince = DateTime.MinValue;
                    }
                }
                else if ((now - _session.LastWsPingUtc).TotalSeconds >= 12)
                {
                    _session.LastWsPingUtc = now;
                    ws.SendPing();
                }
                return;
            }

            Dictionary<string, object> envelope = new Dictionary<string, object>();
            envelope["action"] = "remote.frame";
            envelope["deviceKey"] = _cred.deviceKey;
            envelope["sessionId"] = _session.Id;
            envelope["ackInputSeq"] = _session.LastSeq;
            envelope["frame"] = frame;
            envelope["remoteState"] = SessionStateFields();

            int sendMs;
            if (!ws.SendText(Json.Serializer.Serialize(envelope), out sendMs))
            {
                // O quadro nao chegou: a base dos proximos deltas se perdeu.
                RemoteDesktop.ResetRelayEncoder();
                _session.ForceKeyframe = true;
                _wsBackoffUntil = DateTime.UtcNow.AddSeconds(2);
                CloseRelayWebSocket();
                return;
            }

            _session.UnchangedSince = DateTime.MinValue;
            _session.LastSendMs = sendMs;
            _session.LastWsPingUtc = now;
            _session.LastFrameAt = now;
            _session.LastCursorX = cx;
            _session.LastCursorY = cy;
            if (!Json.Bool(frame, "sharp", false)) _session.LastMotionUtc = now;
            if (isKey)
            {
                _session.LastKeyframeAt = now;
                _session.ForceKeyframe = false;
                // Firestore so recebe quadro completo (contingencia e miniatura no console).
                if (!_session.FrameVisible || (DateTime.UtcNow - _lastFirestoreFrameAt).TotalMilliseconds >= 6000)
                {
                    WriteFirestoreSnapshotAsync(frame, true);
                }
            }
        }

        private int TargetFrameIntervalMs(bool relayActive, bool wsConnected)
        {
            // Tela parada ha mais de 1,5 s: captura a ~11 FPS (entrada do tecnico acorda na hora).
            if (wsConnected && _session.UnchangedSince != DateTime.MinValue &&
                (DateTime.UtcNow - _session.UnchangedSince).TotalMilliseconds > 1500)
            {
                return 90;
            }
            if (wsConnected)
            {
                int targetFps = Math.Max(15, Math.Min(60, _session.TargetFps > 0 ? _session.TargetFps : 45));
                int baseInterval = Math.Max(16, 1000 / targetFps);
                // Backpressure adaptativo: nunca acumula fila TCP se o upload da rede demorar mais que o intervalo
                if (_session.LastSendMs > baseInterval)
                {
                    return Math.Min(90, _session.LastSendMs + 4);
                }
                return baseInterval;
            }
            if (relayActive)
            {
                int httpFps = Math.Max(15, Math.Min(35, _session.TargetFps > 0 ? _session.TargetFps : 30));
                int httpBase = Math.Max(28, 1000 / httpFps);
                return _session.LastSendMs > httpBase ? Math.Min(110, _session.LastSendMs + 6) : httpBase;
            }
            string q = _session.Quality;
            if (q == "low") return 180;
            if (q == "high" || q == "ultra") return 320;
            return 240;
        }

        private void StreamLoop()
        {
            while (_running)
            {
                if (!_session.Active || _cred == null || _revoked)
                {
                    _streamKick.WaitOne(200);
                    continue;
                }
                Stopwatch sw = Stopwatch.StartNew();
                bool relayActive = DateTime.UtcNow >= _relayBackoffUntil;
                bool wsConnected = false;
                try
                {
                    StreamSession(out relayActive, out wsConnected);
                }
                catch (Exception ex)
                {
                    AgentLog.Write("Erro no stream remoto: {0}", ex.Message);
                }
                sw.Stop();
                int targetMs = TargetFrameIntervalMs(relayActive, wsConnected);
                int waitMs = Math.Max(2, targetMs - (int)sw.ElapsedMilliseconds);
                _streamKick.WaitOne(waitMs);
            }
        }

        private void WriteFirestoreSnapshotAsync(Dictionary<string, object> frame, bool relaySent)
        {
            if (_firestoreFrameWriting || !_session.Active) return;
            _firestoreFrameWriting = true;
            Dictionary<string, object> f = Identity();
            f["screenFrame"] = frame;
            f["remoteState"] = SessionStateFields();
            string docId = DocId();

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (!_session.Active) return;
                    int status;
                    RemoteDoc doc = _cloud.Patch("agentDevices", docId, f, new string[] { "tenantId", "deviceKey", "screenFrame", "remoteState" }, new string[] { "consoleWakeAt" }, 10000, out status);
                    if (doc == null)
                    {
                        if (!relaySent) NoteFailure(status);
                        return;
                    }
                    _lastFirestoreFrameAt = DateTime.UtcNow;
                    _session.FrameVisible = true;
                    lock (_sync) _session.Dirty = false;
                }
                catch { }
                finally
                {
                    _firestoreFrameWriting = false;
                }
            });
        }

        /// <summary>Frames em alta velocidade (WebSocket full-duplex + nitidez progressiva).</summary>
        private void StreamSession(out bool relayActive, out bool wsConnected)
        {
            relayActive = DateTime.UtcNow >= _relayBackoffUntil;
            wsConnected = false;
            if (!_session.Active) return;
            DateTime now = DateTime.UtcNow;
            DateTime viewer = _session.StartedUtc;
            if (_session.ViewerSeenUtc != DateTime.MinValue)
            {
                DateTime seen = _cloud.ToLocalClock(_session.ViewerSeenUtc);
                if (seen > viewer) viewer = seen;
            }
            if ((now - _session.StartedUtc).TotalMinutes > 120)
            {
                EndSession("timeout", "Tempo maximo de sessao remota atingido (2h).");
                return;
            }
            double idle = (now - viewer).TotalSeconds;
            if (idle > 90)
            {
                EndSession("timeout", "Ninguem assistindo ha mais de 90 s.");
                return;
            }
            if (idle > 35)
            {
                if (_session.FrameVisible)
                {
                    Dictionary<string, object> wipe = Identity();
                    wipe["remoteState"] = SessionStateFields();
                    int wipeStatus;
                    _cloud.Patch("agentDevices", DocId(), wipe, new string[] { "tenantId", "deviceKey", "screenFrame", "remoteState" }, new string[] { "consoleWakeAt" }, 10000, out wipeStatus);
                    _session.FrameVisible = false;
                }
                return;
            }

            wsConnected = EnsureRelayWebSocket();
            if (wsConnected) relayActive = true;

            // Viewer atual + relay WS: quadro-chave e depois so as regioes que mudaram.
            if (wsConnected && _session.ViewerDeltas)
            {
                StreamRelayDelta(now);
                return;
            }
            // Sem token desta sessao o relay recusaria: vai direto pelo Firestore.
            bool relayAllowed = !string.IsNullOrEmpty(_session.RelayToken);
            if (!relayAllowed) relayActive = false;

            string currentQuality = _session.Quality;
            string currentSessionId = _session.Id;
            int currentMonitor = _session.MonitorIndex;
            bool forceRefresh = (now - _session.LastFrameAt).TotalSeconds >= 5 || !_session.FrameVisible || _session.Dirty;
            bool wantSharp = !forceRefresh &&
                             !_session.SharpFrameSent &&
                             _session.LastMotionUtc != DateTime.MinValue &&
                             (now - _session.LastMotionUtc).TotalMilliseconds >= 180;

            ulong pixelHash;
            bool unchanged;
            string signature;
            Dictionary<string, object> frame = RemoteDesktop.Capture(
                currentQuality,
                currentSessionId,
                currentMonitor,
                wantSharp,
                forceRefresh,
                _session.LastPixelHash,
                out pixelHash,
                out unchanged,
                out signature
            );
            if (!_session.Active) return;

            if (unchanged || frame == null)
            {
                // Com WebSocket conectado, os cliques/teclas chegam via push instantaneo sem precisar de HTTP polling!
                if (wsConnected)
                {
                    if ((now - _session.LastWsPingUtc).TotalSeconds >= 12)
                    {
                        _session.LastWsPingUtc = now;
                        RelayWebSocket ws = _relayWs;
                        if (ws != null) ws.SendPing();
                    }
                    return;
                }

                if (relayAllowed && DateTime.UtcNow >= _relayBackoffUntil && (now - _session.LastRelayControlPoll).TotalMilliseconds >= 95)
                {
                    _session.LastRelayControlPoll = now;
                    try
                    {
                        Dictionary<string, object> pollPayload = new Dictionary<string, object>();
                        pollPayload["tenantId"] = _cred.tenantId;
                        pollPayload["deviceKey"] = _cred.deviceKey;
                        pollPayload["sessionId"] = currentSessionId;
                        pollPayload["frame"] = null;
                        pollPayload["ackInputSeq"] = _session.LastSeq;
                        pollPayload["remoteState"] = SessionStateFields();
                        HttpResult pr = Http.Send(
                            "POST",
                            _cfg.RelayBase() + "/api/v1/telemetry/remote-frame",
                            Json.Serializer.Serialize(pollPayload),
                            "application/json; charset=utf-8",
                            null,
                            1800,
                            RelayHeaders()
                        );
                        if (pr.Status >= 200 && pr.Status < 300)
                        {
                            relayActive = true;
                            Dictionary<string, object> resp = Json.ParseObject(pr.Body);
                            if (resp != null) ApplyRelayControl(Json.Map(resp, "control"));
                        }
                        else
                        {
                            relayActive = false;
                            _relayBackoffUntil = DateTime.UtcNow.AddSeconds(6);
                        }
                    }
                    catch
                    {
                        relayActive = false;
                        _relayBackoffUntil = DateTime.UtcNow.AddSeconds(6);
                    }
                }
                return;
            }

            bool isSharpFrame = Json.Bool(frame, "sharp", false);
            if (isSharpFrame && pixelHash == _session.LastPixelHash)
            {
                _session.SharpFrameSent = true;
            }
            else
            {
                _session.LastMotionUtc = now;
                _session.SharpFrameSent = false;
            }
            _session.LastPixelHash = pixelHash;

            bool relaySent = false;
            if (wsConnected)
            {
                RelayWebSocket ws = _relayWs;
                if (ws != null && ws.IsConnected)
                {
                    Dictionary<string, object> wsEnvelope = new Dictionary<string, object>();
                    wsEnvelope["action"] = "remote.frame";
                    wsEnvelope["deviceKey"] = _cred.deviceKey;
                    wsEnvelope["sessionId"] = currentSessionId;
                    wsEnvelope["ackInputSeq"] = _session.LastSeq;
                    wsEnvelope["frame"] = frame;
                    wsEnvelope["remoteState"] = SessionStateFields();

                    int wsSendMs;
                    if (ws.SendText(Json.Serializer.Serialize(wsEnvelope), out wsSendMs))
                    {
                        relaySent = true;
                        relayActive = true;
                        _session.LastSendMs = wsSendMs;
                        _session.LastWsPingUtc = now;
                    }
                    else
                    {
                        wsConnected = false;
                        _wsBackoffUntil = DateTime.UtcNow.AddSeconds(3);
                    }
                }
            }

            if (!relaySent && relayAllowed && DateTime.UtcNow >= _relayBackoffUntil)
            {
                try
                {
                    Stopwatch httpSw = Stopwatch.StartNew();
                    _session.LastRelayControlPoll = now;
                    Dictionary<string, object> relayPayload = new Dictionary<string, object>();
                    relayPayload["tenantId"] = _cred.tenantId;
                    relayPayload["deviceKey"] = _cred.deviceKey;
                    relayPayload["sessionId"] = currentSessionId;
                    relayPayload["frame"] = frame;
                    relayPayload["ackInputSeq"] = _session.LastSeq;
                    relayPayload["remoteState"] = SessionStateFields();
                    HttpResult rr = Http.Send(
                        "POST",
                        _cfg.RelayBase() + "/api/v1/telemetry/remote-frame",
                        Json.Serializer.Serialize(relayPayload),
                        "application/json; charset=utf-8",
                        null,
                        2500,
                        RelayHeaders()
                    );
                    httpSw.Stop();
                    if (rr.Status >= 200 && rr.Status < 300)
                    {
                        relaySent = true;
                        relayActive = true;
                        _session.LastSendMs = (int)httpSw.ElapsedMilliseconds;
                        Dictionary<string, object> resp = Json.ParseObject(rr.Body);
                        if (resp != null)
                        {
                            ApplyRelayControl(Json.Map(resp, "control"));
                        }
                    }
                    else
                    {
                        relayActive = false;
                        _relayBackoffUntil = DateTime.UtcNow.AddSeconds(6);
                    }
                }
                catch
                {
                    relayActive = false;
                    _relayBackoffUntil = DateTime.UtcNow.AddSeconds(6);
                }
            }

            _session.LastFrameAt = DateTime.UtcNow;
            _session.LastFrameSig = signature;

            // Grava snapshot periodico no Firestore em background (ThreadPool) sem bloquear o loop de video!
            bool shouldWriteFirestore = !relaySent || !_session.FrameVisible || _session.Dirty ||
                (DateTime.UtcNow - _lastFirestoreFrameAt).TotalMilliseconds >= 6000;

            if (shouldWriteFirestore && _session.Active)
            {
                WriteFirestoreSnapshotAsync(frame, relaySent);
            }
        }

        // ---- inventario ------------------------------------------------------

        private string RunInventory()
        {
            if (_ui != null) _ui.SetSyncText("Coletando inventário...");
            WriteHealthSnapshot(_failures == 0, true, "");
            Dictionary<string, object> payload = null;
            string source;
            if (File.Exists(AgentPaths.CollectorScript))
            {
                payload = CollectWithScript();
                source = _isService ? "NexusAgent.exe (Windows, servico)" : "NexusAgent.exe (Windows)";
            }
            else
            {
                source = "NexusAgent.exe (Windows, coleta nativa)";
            }
            if (payload == null || !payload.ContainsKey("hardware"))
            {
                payload = BasicInventory();
                source = _isService ? "NexusAgent.exe (Windows, coleta nativa)" : "NexusAgent.exe (Windows, portatil)";
            }
            payload.Remove("deviceKey");
            payload["agentVersion"] = AgentInfo.Version;
            if (!string.IsNullOrEmpty(_cfg.patrimony)) payload["internalId"] = _cfg.patrimony;

            string ip, mac;
            MachineIdentity.PrimaryNetwork(out ip, out mac);
            Dictionary<string, object> doc = Identity();
            doc["status"] = "pending";
            doc["source"] = source;
            doc["agentVersion"] = AgentInfo.Version;
            doc["hostname"] = Environment.MachineName;
            doc["serialNumber"] = MachineIdentity.SerialNumber;
            doc["deviceId"] = MachineIdentity.DeviceId;
            doc["internalId"] = _cfg.patrimony ?? "";
            doc["ip_address"] = ip;
            doc["createdAt"] = _cloud.ServerNowUtc;
            doc["payload"] = payload;

            int status;
            RemoteDoc written = _cloud.Patch("agentInbox", DocId(), doc, null, new string[] { "status" }, 60000, out status);
            if (written != null)
            {
                _state.lastInventoryUtc = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                _state.Save();
                _inventoryDueAt = DateTime.UtcNow.AddHours(InventoryHours);
                WriteHealthSnapshot(true, false, "");
                AgentLog.Write("Inventario enviado ({0}).", source);
                if (_ui != null) _ui.SetSyncText("Inventário enviado às " + DateTime.Now.ToString("HH:mm", CultureInfo.InvariantCulture));
                return string.Format(
                    CultureInfo.InvariantCulture,
                    "Coleta completa de inventario concluida e sincronizada com a nuvem!\r\nHost: {0} | Patrimonio: {1} | Serial: {2}\r\nIP: {3} | SO: {4} | Fonte: {5}",
                    Environment.MachineName,
                    string.IsNullOrEmpty(_cfg.patrimony) ? Environment.MachineName : _cfg.patrimony,
                    MachineIdentity.SerialNumber,
                    ip,
                    MachineIdentity.OsCaption,
                    source
                );
            }
            else
            {
                _inventoryDueAt = DateTime.UtcNow.AddMinutes(30);
                WriteHealthSnapshot(_failures == 0, false, _cloud != null ? _cloud.LastError : "Falha no inventario");
                AgentLog.Write("Falha ao enviar inventario ({0}): {1}", status, _cloud.LastError);
                if (_ui != null) _ui.SetSyncText("Falha ao enviar inventário; nova tentativa em 30 min.");
                return string.Format(CultureInfo.InvariantCulture, "Falha ao enviar inventario ({0}): {1}", status, _cloud.LastError);
            }
        }

        private Dictionary<string, object> CollectWithScript()
        {
            // Como SYSTEM, o coletor precisa ser de SYSTEM/Administradores: um .ps1
            // gravavel por usuario comum seria escalada de privilegio.
            string untrusted;
            if (_isService && !TrustedFile.IsAdminControlled(AgentPaths.CollectorScript, out untrusted))
            {
                AgentLog.Write("Coletor ignorado (nao e de SYSTEM/Administradores: {0}); usando coleta basica.", untrusted);
                return null;
            }
            string output = Path.Combine(Path.GetTempPath(), "nexus-inventory-" + Guid.NewGuid().ToString("N") + ".json");
            try
            {
                int exit;
                string log = PowerShell.RunArgs("-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File \"" + AgentPaths.CollectorScript + "\" -OutFile \"" + output + "\"", 300000, out exit);
                if (exit != 0 || !File.Exists(output))
                {
                    AgentLog.Write("Coletor terminou com codigo {0}: {1}", exit, Http.Brief(log));
                    return null;
                }
                return Json.ParseObject(File.ReadAllText(output, Encoding.UTF8));
            }
            catch (Exception ex)
            {
                AgentLog.Write("Coletor falhou: {0}", ex.Message);
                return null;
            }
            finally
            {
                try { File.Delete(output); } catch { }
            }
        }

        private static string WmiStr(ManagementBaseObject obj, string prop)
        {
            if (obj == null) return "";
            try
            {
                object v = obj[prop];
                return v != null ? Convert.ToString(v, CultureInfo.InvariantCulture).Trim() : "";
            }
            catch { return ""; }
        }

        private static long WmiLong(ManagementBaseObject obj, string prop)
        {
            if (obj == null) return 0;
            try
            {
                object v = obj[prop];
                return v != null ? Convert.ToInt64(v, CultureInfo.InvariantCulture) : 0;
            }
            catch { return 0; }
        }

        private static string CimToIso(string cimDate)
        {
            if (string.IsNullOrEmpty(cimDate)) return "";
            try
            {
                return ManagementDateTimeConverter.ToDateTime(cimDate).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture);
            }
            catch { return ""; }
        }

        private static List<object> CollectInstalledSoftwareNative()
        {
            List<object> list = new List<object>();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string[] regPaths =
            {
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
                @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
            };

            for (int r = 0; r < regPaths.Length; r++)
            {
                try
                {
                    using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                    using (RegistryKey root = hklm.OpenSubKey(regPaths[r]))
                    {
                        if (root == null) continue;
                        foreach (string subName in root.GetSubKeyNames())
                        {
                            if (list.Count >= 500) break;
                            try
                            {
                                using (RegistryKey sub = root.OpenSubKey(subName))
                                {
                                    if (sub == null) continue;
                                    object sysComp = sub.GetValue("SystemComponent");
                                    if (sysComp != null && Convert.ToInt32(sysComp, CultureInfo.InvariantCulture) == 1) continue;
                                    object parent = sub.GetValue("ParentKeyName");
                                    if (parent != null && !string.IsNullOrEmpty(Convert.ToString(parent, CultureInfo.InvariantCulture))) continue;
                                    string name = Convert.ToString(sub.GetValue("DisplayName"), CultureInfo.InvariantCulture);
                                    if (string.IsNullOrEmpty(name)) continue;
                                    name = name.Trim();
                                    if (name.Length == 0) continue;
                                    if (name.StartsWith("Update for", StringComparison.OrdinalIgnoreCase) ||
                                        name.StartsWith("Security Update", StringComparison.OrdinalIgnoreCase) ||
                                        name.StartsWith("Hotfix", StringComparison.OrdinalIgnoreCase)) continue;
                                    string ver = Convert.ToString(sub.GetValue("DisplayVersion"), CultureInfo.InvariantCulture) ?? "";
                                    string pub = Convert.ToString(sub.GetValue("Publisher"), CultureInfo.InvariantCulture) ?? "";
                                    string key = name.ToLowerInvariant() + "|" + ver.Trim();
                                    if (!seen.Add(key)) continue;
                                    Dictionary<string, object> item = new Dictionary<string, object>();
                                    item["name"] = name;
                                    item["version"] = ver.Trim();
                                    item["publisher"] = pub.Trim();
                                    list.Add(item);
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch { }
            }
            return list;
        }

        private Dictionary<string, object> BasicInventory()
        {
            int ramPct;
            double ramUsed, ramTotal;
            Telemetry.Memory(out ramPct, out ramUsed, out ramTotal);

            // 1. Sistema operacional
            string osName = MachineIdentity.OsCaption;
            string osVersion = "";
            string osBuild = "";
            string osArch = Environment.Is64BitOperatingSystem ? "64-bit" : "32-bit";
            string osInstall = "";
            string osLastBoot = "";
            try
            {
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\cimv2", "SELECT Caption, Version, BuildNumber, OSArchitecture, InstallDate, LastBootUpTime FROM Win32_OperatingSystem"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject o in items)
                    {
                        string cap = WmiStr(o, "Caption");
                        if (!string.IsNullOrEmpty(cap)) osName = cap;
                        osVersion = WmiStr(o, "Version");
                        osBuild = WmiStr(o, "BuildNumber");
                        string arch = WmiStr(o, "OSArchitecture");
                        if (!string.IsNullOrEmpty(arch)) osArch = arch;
                        osInstall = CimToIso(WmiStr(o, "InstallDate"));
                        osLastBoot = CimToIso(WmiStr(o, "LastBootUpTime"));
                        break;
                    }
                }
            }
            catch { }

            // 2. Computador, placa-mae, chassi, CPU, RAM fisica, GPU, BIOS
            string manufacturer = "";
            string model = "";
            string domain = "";
            int pcSystemType = 0;
            try
            {
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\cimv2", "SELECT Manufacturer, Model, Domain, PCSystemType FROM Win32_ComputerSystem"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject cs in items)
                    {
                        manufacturer = WmiStr(cs, "Manufacturer");
                        model = WmiStr(cs, "Model");
                        domain = WmiStr(cs, "Domain");
                        pcSystemType = (int)WmiLong(cs, "PCSystemType");
                        break;
                    }
                }
            }
            catch { }

            string board = MachineIdentity.Wmi("Win32_BaseBoard", "Product");
            string biosVersion = MachineIdentity.Wmi("Win32_BIOS", "SMBIOSBIOSVersion");
            string serial = MachineIdentity.SerialNumber;
            string uuid = MachineIdentity.SmbiosUuid;

            string assetTag = "";
            string chassisSerial = "";
            string chassisTypes = "";
            try
            {
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\cimv2", "SELECT SMBIOSAssetTag, SerialNumber, ChassisTypes FROM Win32_SystemEnclosure"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject enc in items)
                    {
                        assetTag = WmiStr(enc, "SMBIOSAssetTag");
                        chassisSerial = WmiStr(enc, "SerialNumber");
                        ushort[] ct = enc["ChassisTypes"] as ushort[];
                        if (ct != null && ct.Length > 0)
                        {
                            string[] parts = new string[ct.Length];
                            for (int i = 0; i < ct.Length; i++) parts[i] = ct[i].ToString(CultureInfo.InvariantCulture);
                            chassisTypes = string.Join(",", parts);
                        }
                        break;
                    }
                }
            }
            catch { }

            string processor = "";
            int cores = Environment.ProcessorCount;
            try
            {
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\cimv2", "SELECT Name, NumberOfCores FROM Win32_Processor"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject cpu in items)
                    {
                        processor = WmiStr(cpu, "Name");
                        long c = WmiLong(cpu, "NumberOfCores");
                        if (c > 0) cores = (int)c;
                        break;
                    }
                }
            }
            catch { }

            double ramGb = ramTotal;
            try
            {
                long totalBytes = 0;
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\cimv2", "SELECT Capacity FROM Win32_PhysicalMemory"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject mem in items) totalBytes += WmiLong(mem, "Capacity");
                }
                if (totalBytes > 0) ramGb = Math.Round(totalBytes / 1073741824.0, 1);
            }
            catch { }

            List<string> gpus = new List<string>();
            try
            {
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\cimv2", "SELECT Name FROM Win32_VideoController"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject vc in items)
                    {
                        string g = WmiStr(vc, "Name");
                        if (!string.IsNullOrEmpty(g)) gpus.Add(g);
                    }
                }
            }
            catch { }

            // 3. Discos fisicos e volumes
            List<object> disks = new List<object>();
            try
            {
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\cimv2", "SELECT Model, Size, SerialNumber, MediaType FROM Win32_DiskDrive"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject d in items)
                    {
                        long sz = WmiLong(d, "Size");
                        Dictionary<string, object> dk = new Dictionary<string, object>();
                        dk["model"] = WmiStr(d, "Model");
                        dk["sizeGb"] = sz > 0 ? Math.Round(sz / 1073741824.0, 0) : 0.0;
                        dk["serial"] = WmiStr(d, "SerialNumber");
                        dk["media"] = WmiStr(d, "MediaType");
                        disks.Add(dk);
                    }
                }
            }
            catch { }

            List<object> volumes = new List<object>();
            try
            {
                foreach (DriveInfo di in DriveInfo.GetDrives())
                {
                    if (di.DriveType != DriveType.Fixed || !di.IsReady) continue;
                    Dictionary<string, object> vol = new Dictionary<string, object>();
                    vol["drive"] = di.Name.TrimEnd('\\');
                    vol["label"] = di.VolumeLabel ?? "";
                    vol["sizeGb"] = Math.Round(di.TotalSize / 1073741824.0, 1);
                    vol["freeGb"] = Math.Round(di.AvailableFreeSpace / 1073741824.0, 1);
                    volumes.Add(vol);
                }
            }
            catch { }

            // 4. Rede (todas interfaces operacionais com MAC/IP)
            List<object> network = new List<object>();
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback ||
                        ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    byte[] macBytes = ni.GetPhysicalAddress().GetAddressBytes();
                    if (macBytes == null || macBytes.Length != 6) continue;
                    string macStr = BitConverter.ToString(macBytes).Replace('-', ':');
                    string ipStr = "";
                    string gwStr = "";
                    IPInterfaceProperties props = ni.GetIPProperties();
                    foreach (UnicastIPAddressInformation ua in props.UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(ua.Address))
                        {
                            ipStr = ua.Address.ToString();
                            break;
                        }
                    }
                    foreach (GatewayIPAddressInformation gw in props.GatewayAddresses)
                    {
                        if (gw.Address != null && gw.Address.AddressFamily == AddressFamily.InterNetwork)
                        {
                            gwStr = gw.Address.ToString();
                            break;
                        }
                    }
                    if (string.IsNullOrEmpty(ipStr) && ni.OperationalStatus != OperationalStatus.Up) continue;
                    Dictionary<string, object> netItem = new Dictionary<string, object>();
                    netItem["name"] = ni.Description ?? ni.Name ?? "";
                    netItem["mac"] = macStr;
                    netItem["ip"] = ipStr;
                    netItem["gateway"] = gwStr;
                    network.Add(netItem);
                }
            }
            catch { }

            // 5. Bateria (identifica notebooks mesmo quando ChassisTypes vem vazio)
            Dictionary<string, object> battery = null;
            try
            {
                double designCap = 0;
                double fullCap = 0;
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\wmi", "SELECT DesignedCapacity FROM BatteryStaticData"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject b in items) { designCap = WmiLong(b, "DesignedCapacity"); break; }
                }
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\wmi", "SELECT FullChargedCapacity FROM BatteryFullChargedCapacity"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject b in items) { fullCap = WmiLong(b, "FullChargedCapacity"); break; }
                }
                if (designCap > 0 && fullCap > 0)
                {
                    battery = new Dictionary<string, object>();
                    battery["present"] = true;
                    battery["designCapacity"] = designCap;
                    battery["fullCapacity"] = fullCap;
                }
            }
            catch { }
            if (battery == null)
            {
                try
                {
                    NativeMethods.SYSTEM_POWER_STATUS ps;
                    if (NativeMethods.GetSystemPowerStatus(out ps) && ps.BatteryFlag != 255 && (ps.BatteryFlag & 128) == 0)
                    {
                        battery = new Dictionary<string, object>();
                        battery["present"] = true;
                    }
                }
                catch { }
            }

            // 6. Seguranca (antivirus + reboot pendente)
            List<object> antivirus = new List<object>();
            try
            {
                using (ManagementObjectSearcher s = new ManagementObjectSearcher("root\\SecurityCenter2", "SELECT displayName, productState FROM AntivirusProduct"))
                using (ManagementObjectCollection items = s.Get())
                {
                    foreach (ManagementBaseObject av in items)
                    {
                        string avName = WmiStr(av, "displayName");
                        if (string.IsNullOrEmpty(avName)) continue;
                        int state = (int)WmiLong(av, "productState");
                        string hex = state.ToString("X6", CultureInfo.InvariantCulture);
                        string mid = hex.Length >= 4 ? hex.Substring(2, 2) : "";
                        string tail = hex.Length >= 6 ? hex.Substring(4, 2) : "";
                        Dictionary<string, object> avObj = new Dictionary<string, object>();
                        avObj["name"] = avName;
                        avObj["enabled"] = (mid == "10" || mid == "11");
                        avObj["upToDate"] = (tail == "00");
                        antivirus.Add(avObj);
                    }
                }
            }
            catch { }

            bool pendingReboot = false;
            try
            {
                using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
                {
                    using (RegistryKey k1 = hklm.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending"))
                    {
                        if (k1 != null) pendingReboot = true;
                    }
                    if (!pendingReboot)
                    {
                        using (RegistryKey k2 = hklm.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired"))
                        {
                            if (k2 != null) pendingReboot = true;
                        }
                    }
                }
            }
            catch { }

            Dictionary<string, object> osDict = new Dictionary<string, object>();
            osDict["name"] = osName;
            osDict["version"] = osVersion;
            osDict["build"] = osBuild;
            osDict["arch"] = osArch;
            osDict["installDate"] = osInstall;
            osDict["lastBoot"] = osLastBoot;

            Dictionary<string, object> hwDict = new Dictionary<string, object>();
            hwDict["manufacturer"] = manufacturer;
            hwDict["model"] = model;
            hwDict["board"] = board;
            hwDict["processor"] = processor;
            hwDict["cores"] = cores;
            hwDict["ramGb"] = ramGb;
            hwDict["gpu"] = string.Join(", ", gpus.ToArray());
            hwDict["biosVersion"] = biosVersion;
            hwDict["pc_system_type"] = pcSystemType;
            hwDict["chassis_types"] = chassisTypes;
            hwDict["smbios_uuid"] = uuid;
            hwDict["chassis_serial"] = chassisSerial;

            Dictionary<string, object> secDict = new Dictionary<string, object>();
            secDict["antivirus"] = antivirus;
            secDict["pendingReboot"] = pendingReboot;

            Dictionary<string, object> p = new Dictionary<string, object>();
            p["collectedAt"] = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture);
            p["hostname"] = Environment.MachineName;
            p["domain"] = domain;
            p["loggedUser"] = MachineIdentity.LoggedUser(_isService);
            p["serialNumber"] = serial;
            p["deviceId"] = MachineIdentity.DeviceId;
            p["assetTag"] = assetTag;
            p["os"] = osDict;
            p["hardware"] = hwDict;
            p["network"] = network;
            p["disks"] = disks;
            p["volumes"] = volumes;
            if (battery != null) p["battery"] = battery;
            p["security"] = secDict;
            p["software"] = CollectInstalledSoftwareNative();
            return p;
        }
    }

    // -------------------------------------------------------------------------
    // Nexus Vault Desktop Auto-Sync (protocolo nexusvault:// + Excel/Apps)
    // -------------------------------------------------------------------------
    internal static class ProtocolRegistrar
    {
        private static readonly Regex TokenPattern = new Regex(@"^nxd_[A-Za-z0-9_-]{24,128}$", RegexOptions.Compiled);
        private static readonly Regex PairingPattern = new Regex(@"^nsp_[A-Za-z0-9_-]{24,128}$", RegexOptions.Compiled);

        public static void RegisterUser(string exePath)
        {
            if (string.IsNullOrEmpty(exePath)) return;
            try
            {
                WriteProtocol(Registry.CurrentUser, @"Software\Classes\" + AgentInfo.VaultProtocol, exePath);
            }
            catch (Exception ex)
            {
                AgentLog.Write("Registro de protocolo HKCU falhou: {0}", ex.Message);
            }
        }

        public static void RegisterMachine(string exePath)
        {
            if (string.IsNullOrEmpty(exePath)) return;
            try
            {
                WriteProtocol(Registry.LocalMachine, @"SOFTWARE\Classes\" + AgentInfo.VaultProtocol, exePath);
            }
            catch (Exception ex)
            {
                AgentLog.Write("Registro de protocolo HKLM falhou: {0}", ex.Message);
            }
        }

        public static void Unregister()
        {
            try { Registry.LocalMachine.DeleteSubKeyTree(@"SOFTWARE\Classes\" + AgentInfo.VaultProtocol, false); } catch { }
            try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\" + AgentInfo.VaultProtocol, false); } catch { }
        }

        private static void WriteProtocol(RegistryKey root, string subKeyPath, string exePath)
        {
            string fullExe = Path.GetFullPath(exePath);
            using (RegistryKey key = root.CreateSubKey(subKeyPath))
            {
                if (key == null) return;
                key.SetValue("", "URL:Nexus Vault Desktop Sync Protocol");
                key.SetValue("URL Protocol", "");
                using (RegistryKey icon = key.CreateSubKey("DefaultIcon"))
                {
                    if (icon != null) icon.SetValue("", "\"" + fullExe + "\",0");
                }
                using (RegistryKey cmd = key.CreateSubKey(@"shell\open\command"))
                {
                    if (cmd != null) cmd.SetValue("", "\"" + fullExe + "\" --vault-open \"%1\"");
                }
            }
        }

        /// <summary>
        /// nexusvault://edit?api=...&token=nxd_...     abre um arquivo no programa do PC
        /// nexusvault://connect?api=...&code=nsp_...  conecta a pasta do Nexus Vault
        /// </summary>
        public static bool ParseVaultUri(string rawUri, out string kind, out string apiBase, out string secret)
        {
            kind = "";
            apiBase = "";
            secret = "";
            if (string.IsNullOrEmpty(rawUri)) return false;
            try
            {
                Uri uri = new Uri(rawUri.Trim().Trim('"'));
                if (!string.Equals(uri.Scheme, AgentInfo.VaultProtocol, StringComparison.OrdinalIgnoreCase)) return false;
                bool connect = string.Equals(uri.Host, "connect", StringComparison.OrdinalIgnoreCase);
                kind = connect ? "connect" : "edit";
                string q = uri.Query ?? "";
                if (q.StartsWith("?", StringComparison.Ordinal)) q = q.Substring(1);
                string[] pairs = q.Split('&');
                foreach (string pair in pairs)
                {
                    if (string.IsNullOrEmpty(pair)) continue;
                    int eq = pair.IndexOf('=');
                    string k = eq >= 0 ? Uri.UnescapeDataString(pair.Substring(0, eq)) : Uri.UnescapeDataString(pair);
                    string v = eq >= 0 ? Uri.UnescapeDataString(pair.Substring(eq + 1)) : "";
                    if (string.Equals(k, "api", StringComparison.OrdinalIgnoreCase)) apiBase = v.Trim().TrimEnd('/');
                    else if (string.Equals(k, connect ? "code" : "token", StringComparison.OrdinalIgnoreCase)) secret = v.Trim();
                }
                if (string.IsNullOrEmpty(apiBase)) apiBase = AgentInfo.DefaultRelayBase;
                // Qualquer site pode abrir um link nexusvault://. So a API da propria
                // empresa (config.json/instalador) e aceita; antes, qualquer https servia
                // e o "arquivo" baixado era aberto direto (inclusive .exe).
                if (!TrustedHosts.IsTrustedUrl(AgentConfig.Load(null), apiBase, true)) return false;
                return (connect ? PairingPattern : TokenPattern).IsMatch(secret);
            }
            catch
            {
                return false;
            }
        }

        public static bool EnqueueVaultRequest(string rawUri, out string error)
        {
            error = null;
            string kind, apiBase, secret;
            if (!ParseVaultUri(rawUri, out kind, out apiBase, out secret))
            {
                error = "Este link do Nexus Vault e invalido ou nao e da sua empresa.";
                return false;
            }
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["kind"] = kind;
            payload["apiBase"] = apiBase;
            payload["token"] = secret;
            return Enqueue(payload, out error);
        }

        /// <summary>Entrega um pedido a bandeja (outro processo, mesmo usuario).</summary>
        public static bool Enqueue(Dictionary<string, object> payload, out string error)
        {
            error = null;
            try
            {
                Directory.CreateDirectory(AgentPaths.VaultInboxDir);
                payload["queuedAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                string tmpFile = Path.Combine(AgentPaths.VaultInboxDir, "req-" + Guid.NewGuid().ToString("N") + ".json.tmp");
                string finalFile = tmpFile.Substring(0, tmpFile.Length - 4);
                File.WriteAllText(tmpFile, Json.Serializer.Serialize(payload), new UTF8Encoding(false));
                File.Move(tmpFile, finalFile);
                // O clique foi neste processo; quem mostra a janela e a bandeja.
                NativeMethods.AllowSetForegroundWindow(-1);
                try
                {
                    using (EventWaitHandle ev = EventWaitHandle.OpenExisting(AgentInfo.VaultEventName, EventWaitHandleRights.Modify | EventWaitHandleRights.Synchronize))
                    {
                        ev.Set();
                    }
                }
                catch { }
                return true;
            }
            catch (Exception ex)
            {
                error = "Nao foi possivel falar com o Nexus ITAM na bandeja: " + ex.Message;
                return false;
            }
        }
    }

    internal enum VaultUploadOutcome
    {
        Unchanged,
        Uploaded,
        Failed,
        SessionGone,
        Locked
    }

    internal class VaultEditJob
    {
        public bool SessionLostNotified;
        public string SessionToken = "";
        public string ApiBase = "";
        public string FileName = "";
        public string LocalPath = "";
        public string SessionDir = "";
        public string LastHash = "";
        public int CurrentVersion = 1;
        public int SyncCount;
        public DateTime OpenedUtc = DateTime.UtcNow;
        public DateTime LastHeartbeatUtc = DateTime.UtcNow;
        public DateTime LastWriteSeenUtc = DateTime.MinValue;
        public long LastLengthSeen = -1;
        public DateTime LastChangeSignalUtc = DateTime.MinValue;
        public DateTime LastSyncedLocal = DateTime.MinValue;
        public volatile bool Dirty;
        public volatile bool Uploading;
        public volatile bool Closed;
        public int ClosedStreakSeconds;
        public Process SpawnedProcess;
        public FileSystemWatcher Watcher;
    }

    internal interface IVaultSyncUi
    {
        void OnVaultSyncChanged(int activeCount, string summaryLine);
        void ShowVaultBalloon(string title, string text, ToolTipIcon icon);
        void OnVaultConnectRequested(string apiBase, string code);
    }

    internal class VaultSyncManager
    {
        private readonly IVaultSyncUi _ui;
        private readonly Func<bool> _vaultAuthorized;
        private readonly object _lock = new object();
        private readonly List<VaultEditJob> _jobs = new List<VaultEditJob>();
        private EventWaitHandle _inboxEvent;
        private Thread _worker;
        private volatile bool _running;
        private string _lastStatusLine = "Pronto para sincronizar planilhas e documentos no Excel/PC";

        public VaultSyncManager(IVaultSyncUi ui, Func<bool> vaultAuthorized)
        {
            _ui = ui;
            _vaultAuthorized = vaultAuthorized;
        }

        public void Start()
        {
            if (_running) return;
            _running = true;
            try
            {
                Directory.CreateDirectory(AgentPaths.VaultInboxDir);
                Directory.CreateDirectory(AgentPaths.VaultSyncDir);
                bool created;
                _inboxEvent = new EventWaitHandle(false, EventResetMode.AutoReset, AgentInfo.VaultEventName, out created);
            }
            catch (Exception ex)
            {
                AgentLog.Write("VaultSync init aviso: {0}", ex.Message);
            }
            LoadPendingUploads();
            _worker = new Thread(Loop);
            _worker.IsBackground = true;
            _worker.Name = "NexusVaultSync";
            _worker.Start();
        }

        public void Stop()
        {
            _running = false;
            if (_inboxEvent != null)
            {
                try { _inboxEvent.Set(); } catch { }
            }
            if (_worker != null) _worker.Join(3000);
            CloseAllSessions(true);
            if (_inboxEvent != null)
            {
                try { _inboxEvent.Close(); } catch { }
                _inboxEvent = null;
            }
        }

        public int ActiveCount
        {
            get { lock (_lock) return _jobs.Count; }
        }

        public string SummaryLine
        {
            get { lock (_lock) return _lastStatusLine; }
        }

        public List<string> GetActiveFileLines()
        {
            List<string> lines = new List<string>();
            lock (_lock)
            {
                foreach (VaultEditJob job in _jobs)
                {
                    string syncInfo = job.Uploading
                        ? "enviando..."
                        : (job.LastSyncedLocal != DateTime.MinValue
                            ? "salvo as " + job.LastSyncedLocal.ToString("HH:mm:ss", CultureInfo.InvariantCulture)
                            : "aguardando salvamento");
                    lines.Add(string.Format(CultureInfo.InvariantCulture, "{0}  (v{1} · {2} salvamento(s) · {3})",
                        job.FileName, job.CurrentVersion, job.SyncCount, syncInfo));
                }
            }
            return lines;
        }

        public void ForceSyncAll()
        {
            List<VaultEditJob> snapshot;
            lock (_lock) snapshot = new List<VaultEditJob>(_jobs);
            foreach (VaultEditJob job in snapshot)
            {
                job.Dirty = true;
                job.LastChangeSignalUtc = DateTime.UtcNow.AddSeconds(-5);
            }
            if (_inboxEvent != null)
            {
                try { _inboxEvent.Set(); } catch { }
            }
        }

        public void CloseAllSessions(bool silent)
        {
            List<VaultEditJob> snapshot;
            lock (_lock)
            {
                snapshot = new List<VaultEditJob>(_jobs);
                _jobs.Clear();
            }
            foreach (VaultEditJob job in snapshot)
            {
                FinalizeJob(job, silent);
            }
            NotifyUi();
        }

        public void OpenSyncFolder()
        {
            try
            {
                Directory.CreateDirectory(AgentPaths.VaultSyncDir);
                Process.Start(new ProcessStartInfo(AgentPaths.VaultSyncDir) { UseShellExecute = true });
            }
            catch { }
        }

        private void Loop()
        {
            AgentLog.Write("Nexus Vault Auto-Sync iniciado.");
            try
            {
                // Sessões que ficaram para trás (agente fechado, queda de energia,
                // reinício do Windows): nada editado se perde.
                RecoverOrphanSessions();
            }
            catch (Exception ex)
            {
                AgentLog.Write("VaultSync recuperacao aviso: {0}", ex.Message);
            }
            while (_running)
            {
                try
                {
                    DrainInbox();
                    TickJobs();
                    RetryPendingUploads();
                }
                catch (Exception ex)
                {
                    AgentLog.Write("Erro no laco VaultSync: {0}", ex.Message);
                }
                if (_inboxEvent != null) _inboxEvent.WaitOne(1200);
                else Thread.Sleep(1200);
            }
        }

        private void DrainInbox()
        {
            if (!Directory.Exists(AgentPaths.VaultInboxDir)) return;
            string[] files = Directory.GetFiles(AgentPaths.VaultInboxDir, "*.json");
            foreach (string file in files)
            {
                try
                {
                    string raw = File.ReadAllText(file, Encoding.UTF8);
                    try { File.Delete(file); } catch { }
                    Dictionary<string, object> obj = Json.ParseObject(raw);
                    if (obj == null) continue;
                    string kind = Json.Str(obj, "kind");
                    if (kind == "notice")
                    {
                        if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault", Json.Str(obj, "text"), ToolTipIcon.Info);
                        continue;
                    }
                    string apiBase = Json.Str(obj, "apiBase");
                    string token = Json.Str(obj, "token");
                    if (string.IsNullOrEmpty(apiBase) || string.IsNullOrEmpty(token)) continue;
                    if (kind == "connect")
                    {
                        if (_ui != null) _ui.OnVaultConnectRequested(apiBase, token);
                        continue;
                    }
                    StartEditJob(apiBase, token);
                }
                catch (Exception ex)
                {
                    AgentLog.Write("Falha ao processar inbox VaultSync ({0}): {1}", file, ex.Message);
                }
            }
        }

        private static string SanitizeFileName(string name)
        {
            string clean = string.IsNullOrEmpty(name) ? "arquivo.bin" : name.Trim();
            foreach (char c in Path.GetInvalidFileNameChars()) clean = clean.Replace(c, '_');
            clean = clean.Replace("..", "_").TrimEnd('.', ' ');
            if (string.IsNullOrEmpty(clean)) clean = "arquivo.bin";
            return clean;
        }

        // Edicao sincronizada e para DOCUMENTOS. O arquivo e aberto pelo programa
        // padrao do Windows: executavel, script, atalho ou instalador nunca.
        private static readonly HashSet<string> EditableExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".xlsx", ".xlsm", ".xlsb", ".xls", ".xltx", ".csv", ".ods",
            ".docx", ".docm", ".doc", ".dotx", ".odt", ".rtf", ".txt", ".md",
            ".pptx", ".pptm", ".ppt", ".odp", ".pdf", ".xml", ".json",
            ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".vsdx", ".dwg", ".dxf"
        };

        public static bool IsEditableDocument(string fileName)
        {
            string ext = Path.GetExtension(fileName ?? "");
            return !string.IsNullOrEmpty(ext) && EditableExtensions.Contains(ext);
        }

        private void StartEditJob(string apiBase, string token)
        {
            if (_vaultAuthorized != null && !_vaultAuthorized())
            {
                AgentLog.Write("VaultSync recusado: notebook nao autorizado no console da TI.");
                EventAudit.Write(EventAudit.VaultRefused, EventLogEntryType.Warning,
                    "Abertura nexusvault://edit recusada: este computador nao esta autorizado no console da TI para acessar o Nexus Vault.");
                if (_ui != null)
                {
                    _ui.ShowVaultBalloon("Nexus Vault bloqueado",
                        "Este computador não está autorizado no console da TI para acessar o Nexus Vault.", ToolTipIcon.Warning);
                }
                return;
            }
            lock (_lock)
            {
                foreach (VaultEditJob existing in _jobs)
                {
                    if (string.Equals(existing.SessionToken, token, StringComparison.Ordinal))
                    {
                        try { Process.Start(new ProcessStartInfo(existing.LocalPath) { UseShellExecute = true }); } catch { }
                        return;
                    }
                }
            }

            // A fila (vault-inbox) fica no perfil do usuario: confere de novo o host.
            if (!TrustedHosts.IsTrustedUrl(AgentConfig.Load(null), apiBase, true))
            {
                AgentLog.Write("VaultSync recusado: API fora dos hosts da empresa ({0}).", apiBase);
                EventAudit.Write(EventAudit.VaultRefused, EventLogEntryType.Warning, "Abertura nexusvault:// recusada: API fora dos hosts da empresa (" + apiBase + ").");
                return;
            }
            string baseUrl = apiBase.TrimEnd('/') + "/api/v1/storage/desktop-sessions/" + Uri.EscapeDataString(token);
            HttpResult metaRes = Http.Send("GET", baseUrl + "/status", null, null, null, 20000);
            if (metaRes.Status != 200)
            {
                string msg = "Não foi possível abrir o arquivo (HTTP " + metaRes.Status + "). Verifique se a sessão ainda esta ativa.";
                AgentLog.Write("VaultSync meta falhou: {0} {1}", metaRes.Status, Http.Brief(metaRes.Body));
                if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault", msg, ToolTipIcon.Warning);
                return;
            }

            Dictionary<string, object> meta = Json.ParseObject(metaRes.Body);
            string fileName = SanitizeFileName(Json.Str(meta, "fileName"));
            int currentVersion = (int)Json.Long(meta, "currentVersion", 1);
            if (!IsEditableDocument(fileName))
            {
                AgentLog.Write("VaultSync recusado: tipo de arquivo nao editavel ({0}).", fileName);
                EventAudit.Write(EventAudit.VaultRefused, EventLogEntryType.Warning, "Abertura nexusvault:// recusada: tipo de arquivo bloqueado (" + fileName + ").");
                if (_ui != null)
                {
                    _ui.ShowVaultBalloon("Nexus Vault", "Por segurança, só documentos (Excel, Word, PDF...) abrem pela edição sincronizada. '" + fileName + "' foi bloqueado.", ToolTipIcon.Warning);
                }
                return;
            }

            int dlStatus;
            string dlErr;
            byte[] fileBytes = Http.DownloadBytes(baseUrl + "/download", 60000, out dlStatus, out dlErr);
            if (dlStatus != 200 || fileBytes == null)
            {
                AgentLog.Write("VaultSync download falhou ({0}): {1}", dlStatus, Http.Brief(dlErr));
                if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault", "Falha ao baixar '" + fileName + "' do cofre (" + dlStatus + ").", ToolTipIcon.Error);
                return;
            }

            string shortId = token.Length > 14 ? token.Substring(4, 10) : Guid.NewGuid().ToString("N").Substring(0, 10);
            string sessionDir = Path.Combine(AgentPaths.VaultSyncDir, shortId);
            Directory.CreateDirectory(sessionDir);
            string localPath = Path.Combine(sessionDir, fileName);
            File.WriteAllBytes(localPath, fileBytes);
            MarkAsDownloadedIfMacroCapable(localPath, apiBase);

            FileInfo fi = new FileInfo(localPath);
            VaultEditJob job = new VaultEditJob();
            job.SessionToken = token;
            job.ApiBase = apiBase.TrimEnd('/');
            job.FileName = fileName;
            job.SessionDir = sessionDir;
            job.LocalPath = localPath;
            job.LastHash = Crypto.Sha256HexBytes(fileBytes);
            job.CurrentVersion = currentVersion;
            job.OpenedUtc = DateTime.UtcNow;
            job.LastHeartbeatUtc = DateTime.UtcNow;
            job.LastWriteSeenUtc = fi.LastWriteTimeUtc;
            job.LastLengthSeen = fi.Length;
            WriteSessionMeta(job);

            try
            {
                FileSystemWatcher watcher = new FileSystemWatcher(sessionDir);
                watcher.IncludeSubdirectories = false;
                watcher.NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName | NotifyFilters.CreationTime;
                FileSystemEventHandler onFs = delegate(object s, FileSystemEventArgs e)
                {
                    if (IsTargetFileMatch(e.Name, job.FileName))
                    {
                        job.Dirty = true;
                        job.LastChangeSignalUtc = DateTime.UtcNow;
                    }
                };
                RenamedEventHandler onRename = delegate(object s, RenamedEventArgs e)
                {
                    // Microsoft Excel faz Atomic Safe-Save: grava .tmp e renomeia para o nome final!
                    if (IsTargetFileMatch(e.Name, job.FileName))
                    {
                        job.Dirty = true;
                        job.LastChangeSignalUtc = DateTime.UtcNow;
                    }
                };
                watcher.Changed += onFs;
                watcher.Created += onFs;
                watcher.Renamed += onRename;
                watcher.EnableRaisingEvents = true;
                job.Watcher = watcher;
            }
            catch (Exception ex)
            {
                AgentLog.Write("FileSystemWatcher aviso ({0}): {1}", fileName, ex.Message);
            }

            try
            {
                job.SpawnedProcess = Process.Start(new ProcessStartInfo(localPath) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                AgentLog.Write("Falha ao abrir programa padrao para {0}: {1}", fileName, ex.Message);
                if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault", "Arquivo baixado, mas não há programa padrão para abrir '" + fileName + "'.", ToolTipIcon.Warning);
            }

            lock (_lock)
            {
                _jobs.Add(job);
                _lastStatusLine = "Editando '" + fileName + "' (v" + currentVersion + ") - Ctrl+S sincroniza no cofre";
            }
            AgentLog.Write("VaultSync aberto: {0} -> {1} (v{2}, {3} bytes)", fileName, localPath, currentVersion, fileBytes.Length);
            NotifyUi();
            if (_ui != null)
            {
                _ui.ShowVaultBalloon("Nexus Vault", "'" + fileName + "' aberto! Cada Ctrl+S salva automaticamente no cofre.", ToolTipIcon.Info);
            }
        }

        private static bool IsTargetFileMatch(string changedName, string targetFileName)
        {
            if (string.IsNullOrEmpty(changedName) || string.IsNullOrEmpty(targetFileName)) return false;
            if (changedName.StartsWith("~$", StringComparison.Ordinal)) return false;
            if (changedName.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase)) return false;
            return string.Equals(changedName, targetFileName, StringComparison.OrdinalIgnoreCase);
        }

        private void TickJobs()
        {
            List<VaultEditJob> snapshot;
            lock (_lock) snapshot = new List<VaultEditJob>(_jobs);
            if (snapshot.Count == 0) return;

            DateTime now = DateTime.UtcNow;
            List<VaultEditJob> finished = new List<VaultEditJob>();

            foreach (VaultEditJob job in snapshot)
            {
                if (job.Closed)
                {
                    // Sessão encerrada pelo servidor com o arquivo ainda aberto:
                    // avisa uma vez e espera o usuário fechar para guardar a cópia.
                    if (IsFileStillOpen(job))
                    {
                        if (!job.SessionLostNotified)
                        {
                            job.SessionLostNotified = true;
                            if (_ui != null)
                            {
                                _ui.ShowVaultBalloon("Nexus Vault - Edição encerrada", "A sessão de '" + job.FileName + "' expirou. Ao fechar o arquivo, suas alterações ficam guardadas em Documentos\\" + PendingFolderName + ".", ToolTipIcon.Warning);
                            }
                        }
                        continue;
                    }
                    finished.Add(job);
                    continue;
                }

                // Fallback polling de timestamp/tamanho (garante deteccao mesmo se o FSW perder evento)
                if (File.Exists(job.LocalPath))
                {
                    try
                    {
                        FileInfo fi = new FileInfo(job.LocalPath);
                        if (fi.LastWriteTimeUtc != job.LastWriteSeenUtc || fi.Length != job.LastLengthSeen)
                        {
                            job.LastWriteSeenUtc = fi.LastWriteTimeUtc;
                            job.LastLengthSeen = fi.Length;
                            job.Dirty = true;
                            job.LastChangeSignalUtc = now;
                        }
                    }
                    catch { }
                }

                // Debounce de 1200ms apos o Ctrl+S para aguardar o Excel finalizar gravacao atomica
                if (job.Dirty && !job.Uploading && (now - job.LastChangeSignalUtc).TotalMilliseconds >= 1200)
                {
                    UploadJobIfChanged(job);
                }

                // Heartbeat a cada 10 min para manter cadeado ativo na VPS enquanto edita
                if ((now - job.LastHeartbeatUtc).TotalMinutes >= 10)
                {
                    job.LastHeartbeatUtc = now;
                    SendHeartbeat(job);
                }

                // Deteccao inteligente de fechamento (apos pelo menos 15s de abertura)
                if ((now - job.OpenedUtc).TotalSeconds >= 15 && !job.Uploading)
                {
                    if (IsFileStillOpen(job))
                    {
                        job.ClosedStreakSeconds = 0;
                    }
                    else
                    {
                        job.ClosedStreakSeconds++;
                        if (job.ClosedStreakSeconds >= 7)
                        {
                            finished.Add(job);
                        }
                    }
                }
            }

            if (finished.Count > 0)
            {
                lock (_lock)
                {
                    foreach (VaultEditJob f in finished) _jobs.Remove(f);
                }
                foreach (VaultEditJob f in finished)
                {
                    FinalizeJob(f, false);
                }
                NotifyUi();
            }
        }

        private static bool IsFileStillOpen(VaultEditJob job)
        {
            // 1. Arquivo de bloqueio nativo do Office (~$Nome.xlsx / ~$Doc.docx)
            try
            {
                string ownerLock = Path.Combine(job.SessionDir, "~$" + job.FileName);
                if (File.Exists(ownerLock)) return true;
                string[] locks = Directory.GetFiles(job.SessionDir, "~$*");
                if (locks != null && locks.Length > 0) return true;
            }
            catch { }

            // 2. Processo filho ainda rodando (quando nao reaproveitou instancia existente)
            if (job.SpawnedProcess != null)
            {
                try
                {
                    if (!job.SpawnedProcess.HasExited) return true;
                }
                catch { }
            }

            // 3. Probe de lock exclusivo do sistema operacional (Excel, Word, CAD, PDF mantem handle aberto)
            if (!File.Exists(job.LocalPath)) return false;
            try
            {
                using (FileStream fs = new FileStream(job.LocalPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                {
                    return false;
                }
            }
            catch (IOException)
            {
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static byte[] ReadFileBytesWithRetry(string path)
        {
            for (int attempt = 0; attempt < 8; attempt++)
            {
                try
                {
                    if (!File.Exists(path)) return null;
                    using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                    using (MemoryStream ms = new MemoryStream())
                    {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = fs.Read(buf, 0, buf.Length)) > 0) ms.Write(buf, 0, n);
                        return ms.ToArray();
                    }
                }
                catch
                {
                    Thread.Sleep(400);
                }
            }
            return null;
        }

        private VaultUploadOutcome UploadJobIfChanged(VaultEditJob job)
        {
            job.Uploading = true;
            try
            {
                job.Dirty = false;
                byte[] bytes = ReadFileBytesWithRetry(job.LocalPath);
                if (bytes == null)
                {
                    // Arquivo existe mas nao pode ser lido agora (programa gravando): reagenda
                    if (File.Exists(job.LocalPath))
                    {
                        job.Dirty = true;
                        job.LastChangeSignalUtc = DateTime.UtcNow;
                        return VaultUploadOutcome.Failed;
                    }
                    return VaultUploadOutcome.Unchanged;
                }
                if (bytes.Length == 0) return VaultUploadOutcome.Unchanged;

                string hash = Crypto.Sha256HexBytes(bytes);
                if (string.Equals(hash, job.LastHash, StringComparison.OrdinalIgnoreCase)) return VaultUploadOutcome.Unchanged;

                string uploadUrl = job.ApiBase + "/api/v1/storage/desktop-sessions/" + Uri.EscapeDataString(job.SessionToken) + "/upload";
                HttpResult res = null;
                for (int attempt = 1; attempt <= 3; attempt++)
                {
                    res = Http.SendBytes("POST", uploadUrl, bytes, "application/octet-stream", null, 60000);
                    if (res.Status >= 200 && res.Status < 300) break;
                    if (res.Status == 410 || res.Status == 404 || res.Status == 423) break;
                    Thread.Sleep(attempt * 1500);
                }

                if (res != null && res.Status >= 200 && res.Status < 300)
                {
                    Dictionary<string, object> body = Json.ParseObject(res.Body);
                    int nextVer = (int)Json.Long(body, "version", job.CurrentVersion + 1);
                    job.CurrentVersion = nextVer;
                    job.LastHash = hash;
                    job.SyncCount++;
                    job.LastSyncedLocal = DateTime.Now;
                    WriteSessionMeta(job);
                    string summary = "Salvo no cofre: '" + job.FileName + "' (v" + nextVer + " as " + job.LastSyncedLocal.ToString("HH:mm:ss", CultureInfo.InvariantCulture) + ")";
                    lock (_lock) _lastStatusLine = summary;
                    AgentLog.Write("VaultSync {0}", summary);
                    NotifyUi();
                    if (_ui != null) _ui.ShowVaultBalloon("Salvo no Nexus Vault", "'" + job.FileName + "' sincronizado (versão " + nextVer + ").", ToolTipIcon.Info);
                    return VaultUploadOutcome.Uploaded;
                }
                if (res != null && (res.Status == 410 || res.Status == 404))
                {
                    job.Closed = true;
                    AgentLog.Write("VaultSync sessao encerrada no servidor para {0}.", job.FileName);
                    return VaultUploadOutcome.SessionGone;
                }
                if (res != null && res.Status == 423)
                {
                    AgentLog.Write("VaultSync {0} bloqueado por outra pessoa no servidor.", job.FileName);
                    return VaultUploadOutcome.Locked;
                }
                int st = res != null ? res.Status : 0;
                AgentLog.Write("VaultSync upload falhou ({0}) para {1}: {2}", st, job.FileName, res != null ? Http.Brief(res.Body) : "");
                if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault", "Falha ao salvar '" + job.FileName + "' no cofre (" + st + "). Será tentado novamente.", ToolTipIcon.Warning);
                job.Dirty = true;
                job.LastChangeSignalUtc = DateTime.UtcNow.AddSeconds(5);
                return VaultUploadOutcome.Failed;
            }
            finally
            {
                job.Uploading = false;
            }
        }

        private void SendHeartbeat(VaultEditJob job)
        {
            try
            {
                string url = job.ApiBase + "/api/v1/storage/desktop-sessions/" + Uri.EscapeDataString(job.SessionToken) + "/heartbeat";
                HttpResult r = Http.Send("POST", url, "{}", "application/json; charset=utf-8", null, 15000);
                if (r.Status == 410) job.Closed = true;
            }
            catch { }
        }

        private void FinalizeJob(VaultEditJob job, bool silent)
        {
            if (job.Watcher != null)
            {
                try { job.Watcher.EnableRaisingEvents = false; job.Watcher.Dispose(); } catch { }
                job.Watcher = null;
            }
            VaultUploadOutcome outcome = VaultUploadOutcome.Unchanged;
            if (!job.Closed)
            {
                outcome = UploadJobIfChanged(job);
                // Só encerra a sessão (e libera o bloqueio) se o conteúdo chegou ao
                // servidor; senão o bloqueio segura o arquivo até o reenvio.
                if (outcome == VaultUploadOutcome.Unchanged || outcome == VaultUploadOutcome.Uploaded)
                {
                    CloseServerSession(job.ApiBase, job.SessionToken);
                }
                job.Closed = true;
            }
            else if (HasUnsavedLocalChanges(job))
            {
                outcome = VaultUploadOutcome.SessionGone;
            }
            if (job.SpawnedProcess != null)
            {
                try { job.SpawnedProcess.Dispose(); } catch { }
                job.SpawnedProcess = null;
            }

            bool unsaved = outcome == VaultUploadOutcome.Failed || outcome == VaultUploadOutcome.Locked || outcome == VaultUploadOutcome.SessionGone;
            if (unsaved)
            {
                // Nunca apaga trabalho que não chegou ao servidor: guarda uma
                // cópia visível ao usuário antes de limpar a pasta temporária.
                string kept = KeepUnsavedCopy(job);
                if (kept == null)
                {
                    AgentLog.Write("VaultSync: nao foi possivel guardar copia de {0}; pasta da sessao mantida em {1}.", job.FileName, job.SessionDir);
                    if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault - Alterações não salvas", "'" + job.FileName + "' não foi salvo na nuvem. O arquivo continua em " + job.SessionDir + ".", ToolTipIcon.Error);
                    return;
                }
                if (outcome == VaultUploadOutcome.Failed)
                {
                    EnqueuePendingUpload(job, kept);
                    if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault - Envio pendente", "'" + job.FileName + "' ainda não foi salvo na nuvem (sem conexão?). Vamos tentar de novo sozinhos; uma cópia está em Documentos\\" + PendingFolderName + ".", ToolTipIcon.Warning);
                }
                else
                {
                    if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault - Alterações não salvas", "A sessão de '" + job.FileName + "' foi encerrada antes do envio. Suas alterações estão em Documentos\\" + PendingFolderName + ": envie pelo portal.", ToolTipIcon.Warning);
                }
            }

            // Limpeza segura do diretorio temporario de sessao
            try { if (Directory.Exists(job.SessionDir)) Directory.Delete(job.SessionDir, true); } catch { }

            if (unsaved)
            {
                lock (_lock) _lastStatusLine = "Pendente: '" + job.FileName + "' guardado em Documentos\\" + PendingFolderName;
                AgentLog.Write("VaultSync finalizado com pendencia: {0} ({1})", job.FileName, outcome);
                return;
            }

            string doneLine = "Edição finalizada: '" + job.FileName + "' (v" + job.CurrentVersion + ") desbloqueado no cofre";
            lock (_lock) _lastStatusLine = doneLine;
            AgentLog.Write("VaultSync finalizado: {0} (v{1}, {2} salvamento(s))", job.FileName, job.CurrentVersion, job.SyncCount);
            if (!silent && _ui != null)
            {
                _ui.ShowVaultBalloon("Nexus Vault - Concluído", "'" + job.FileName + "' salvo e desbloqueado no servidor.", ToolTipIcon.Info);
            }
        }

        // ---------------------------------------------------------------------
        // Proteção contra perda de edições: metadados da sessão, cópia de
        // segurança visível ao usuário e fila de reenvio persistente.
        // ---------------------------------------------------------------------
        private const string SessionMetaName = ".nexus-session.dat";
        private const string PendingFolderName = "Nexus Vault - Pendentes";
        private static readonly byte[] VaultEntropy = Encoding.UTF8.GetBytes("NexusVault.DesktopSync.v1");

        private class PendingVaultUpload
        {
            public string Token = "";
            public string ApiBase = "";
            public string FileName = "";
            public string KeptPath = "";
            public DateTime QueuedUtc = DateTime.UtcNow;
            public DateTime NextAttemptUtc = DateTime.UtcNow;
            public int Attempts;
        }

        private readonly List<PendingVaultUpload> _pending = new List<PendingVaultUpload>();

        private static string PendingQueueFile
        {
            get { return Path.Combine(AgentPaths.VaultSyncDir, "pending-uploads.dat"); }
        }

        private static string PendingFolder
        {
            get
            {
                string docs = "";
                try { docs = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments); } catch { }
                if (string.IsNullOrEmpty(docs)) docs = AgentPaths.VaultSyncDir;
                return Path.Combine(docs, PendingFolderName);
            }
        }

        // Token da sessão fica cifrado com DPAPI do usuário (não vai em texto puro para o disco)
        private static void WriteProtectedJson(string path, object value)
        {
            byte[] plain = Encoding.UTF8.GetBytes(Json.Serializer.Serialize(value));
            byte[] cipher = ProtectedData.Protect(plain, VaultEntropy, DataProtectionScope.CurrentUser);
            string tmp = path + ".tmp";
            File.WriteAllBytes(tmp, cipher);
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }

        private static object ReadProtectedJson(string path)
        {
            try
            {
                if (!File.Exists(path)) return null;
                byte[] plain = ProtectedData.Unprotect(File.ReadAllBytes(path), VaultEntropy, DataProtectionScope.CurrentUser);
                return Json.Serializer.DeserializeObject(Encoding.UTF8.GetString(plain));
            }
            catch
            {
                return null;
            }
        }

        private static void WriteSessionMeta(VaultEditJob job)
        {
            try
            {
                Dictionary<string, object> meta = new Dictionary<string, object>();
                meta["token"] = job.SessionToken;
                meta["apiBase"] = job.ApiBase;
                meta["fileName"] = job.FileName;
                meta["lastHash"] = job.LastHash;
                meta["currentVersion"] = job.CurrentVersion;
                WriteProtectedJson(Path.Combine(job.SessionDir, SessionMetaName), meta);
            }
            catch (Exception ex)
            {
                AgentLog.Write("VaultSync metadados aviso ({0}): {1}", job.FileName, ex.Message);
            }
        }

        private static bool HasUnsavedLocalChanges(VaultEditJob job)
        {
            byte[] bytes = ReadFileBytesWithRetry(job.LocalPath);
            if (bytes == null || bytes.Length == 0) return false;
            return !string.Equals(Crypto.Sha256HexBytes(bytes), job.LastHash, StringComparison.OrdinalIgnoreCase);
        }

        private static string KeepUnsavedCopy(VaultEditJob job)
        {
            try
            {
                if (!File.Exists(job.LocalPath)) return null;
                string folder = PendingFolder;
                Directory.CreateDirectory(folder);
                string baseName = Path.GetFileNameWithoutExtension(job.FileName);
                string ext = Path.GetExtension(job.FileName);
                string stamp = DateTime.Now.ToString("yyyy-MM-dd HHmm", CultureInfo.InvariantCulture);
                string target = Path.Combine(folder, baseName + " (nao sincronizado " + stamp + ")" + ext);
                int counter = 2;
                while (File.Exists(target))
                {
                    target = Path.Combine(folder, baseName + " (nao sincronizado " + stamp + " " + counter.ToString(CultureInfo.InvariantCulture) + ")" + ext);
                    counter++;
                }
                File.Copy(job.LocalPath, target, false);
                AgentLog.Write("VaultSync copia de seguranca: {0} -> {1}", job.FileName, target);
                return target;
            }
            catch (Exception ex)
            {
                AgentLog.Write("VaultSync falha ao guardar copia de {0}: {1}", job.FileName, ex.Message);
                return null;
            }
        }

        private static void CloseServerSession(string apiBase, string token)
        {
            try
            {
                string url = apiBase.TrimEnd('/') + "/api/v1/storage/desktop-sessions/" + Uri.EscapeDataString(token) + "/close";
                Http.Send("POST", url, "{}", "application/json; charset=utf-8", null, 15000);
            }
            catch { }
        }

        private void LoadPendingUploads()
        {
            object raw = ReadProtectedJson(PendingQueueFile);
            object[] list = raw as object[];
            if (list == null) return;
            lock (_lock)
            {
                _pending.Clear();
                foreach (object item in list)
                {
                    Dictionary<string, object> d = item as Dictionary<string, object>;
                    if (d == null) continue;
                    PendingVaultUpload p = new PendingVaultUpload();
                    p.Token = Json.Str(d, "token");
                    p.ApiBase = Json.Str(d, "apiBase");
                    p.FileName = Json.Str(d, "fileName");
                    p.KeptPath = Json.Str(d, "keptPath");
                    p.Attempts = (int)Json.Long(d, "attempts", 0);
                    DateTime? queued = Json.Time(Json.Str(d, "queuedUtc"));
                    p.QueuedUtc = queued.HasValue ? queued.Value : DateTime.UtcNow;
                    p.NextAttemptUtc = DateTime.UtcNow;
                    if (!string.IsNullOrEmpty(p.Token) && !string.IsNullOrEmpty(p.KeptPath)) _pending.Add(p);
                }
            }
        }

        private void SavePendingUploads()
        {
            try
            {
                List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
                lock (_lock)
                {
                    foreach (PendingVaultUpload p in _pending)
                    {
                        Dictionary<string, object> d = new Dictionary<string, object>();
                        d["token"] = p.Token;
                        d["apiBase"] = p.ApiBase;
                        d["fileName"] = p.FileName;
                        d["keptPath"] = p.KeptPath;
                        d["attempts"] = p.Attempts;
                        d["queuedUtc"] = p.QueuedUtc.ToString("o", CultureInfo.InvariantCulture);
                        list.Add(d);
                    }
                }
                Directory.CreateDirectory(AgentPaths.VaultSyncDir);
                WriteProtectedJson(PendingQueueFile, list);
            }
            catch (Exception ex)
            {
                AgentLog.Write("VaultSync fila pendente aviso: {0}", ex.Message);
            }
        }

        private void EnqueuePendingUpload(VaultEditJob job, string keptPath)
        {
            PendingVaultUpload p = new PendingVaultUpload();
            p.Token = job.SessionToken;
            p.ApiBase = job.ApiBase;
            p.FileName = job.FileName;
            p.KeptPath = keptPath;
            p.QueuedUtc = DateTime.UtcNow;
            p.NextAttemptUtc = DateTime.UtcNow.AddSeconds(30);
            lock (_lock) _pending.Add(p);
            SavePendingUploads();
        }

        // Reenvia o que ficou pendente enquanto a sessão do servidor ainda vale
        // (ela segura o bloqueio do arquivo). Recuo exponencial até 15 min; após
        // 4 h desiste e deixa a cópia em Documentos para envio manual.
        private void RetryPendingUploads()
        {
            List<PendingVaultUpload> snapshot;
            lock (_lock) snapshot = new List<PendingVaultUpload>(_pending);
            if (snapshot.Count == 0) return;

            DateTime now = DateTime.UtcNow;
            List<PendingVaultUpload> done = new List<PendingVaultUpload>();
            bool changed = false;
            foreach (PendingVaultUpload p in snapshot)
            {
                if (p.NextAttemptUtc > now) continue;
                if (!File.Exists(p.KeptPath))
                {
                    done.Add(p);
                    continue;
                }
                if (!TrustedHosts.IsTrustedUrl(AgentConfig.Load(null), p.ApiBase, true))
                {
                    done.Add(p);
                    continue;
                }
                byte[] bytes = ReadFileBytesWithRetry(p.KeptPath);
                HttpResult res = null;
                if (bytes != null && bytes.Length > 0)
                {
                    string url = p.ApiBase.TrimEnd('/') + "/api/v1/storage/desktop-sessions/" + Uri.EscapeDataString(p.Token) + "/upload";
                    res = Http.SendBytes("POST", url, bytes, "application/octet-stream", null, 120000);
                }
                if (res != null && res.Status >= 200 && res.Status < 300)
                {
                    CloseServerSession(p.ApiBase, p.Token);
                    try { File.Delete(p.KeptPath); } catch { }
                    done.Add(p);
                    AgentLog.Write("VaultSync pendente enviado: {0}", p.FileName);
                    if (_ui != null) _ui.ShowVaultBalloon("Salvo no Nexus Vault", "'" + p.FileName + "' que estava pendente foi salvo na nuvem.", ToolTipIcon.Info);
                }
                else if (res != null && (res.Status == 410 || res.Status == 404 || res.Status == 423 || res.Status == 400))
                {
                    done.Add(p);
                    AgentLog.Write("VaultSync pendente recusado ({0}) para {1}; copia mantida em {2}.", res.Status, p.FileName, p.KeptPath);
                    if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault - Envio manual necessário", "Não foi possível enviar '" + p.FileName + "' automaticamente. A cópia está em " + p.KeptPath + ": envie pelo portal.", ToolTipIcon.Warning);
                }
                else
                {
                    p.Attempts++;
                    changed = true;
                    if (now - p.QueuedUtc > TimeSpan.FromHours(4))
                    {
                        done.Add(p);
                        if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault - Envio manual necessário", "'" + p.FileName + "' continua sem conexão com a nuvem. A cópia está em " + p.KeptPath + ".", ToolTipIcon.Warning);
                    }
                    else
                    {
                        double waitSeconds = Math.Min(900.0, 30.0 * Math.Pow(2, Math.Min(5, p.Attempts)));
                        p.NextAttemptUtc = now.AddSeconds(waitSeconds);
                    }
                }
            }
            if (done.Count > 0)
            {
                lock (_lock)
                {
                    foreach (PendingVaultUpload p in done) _pending.Remove(p);
                }
                changed = true;
            }
            if (changed) SavePendingUploads();
        }

        // Ao iniciar, revisa pastas de sessão que ficaram para trás: o que foi
        // editado e não enviado vira cópia em Documentos + reenvio automático.
        private void RecoverOrphanSessions()
        {
            if (!Directory.Exists(AgentPaths.VaultSyncDir)) return;
            foreach (string dir in Directory.GetDirectories(AgentPaths.VaultSyncDir))
            {
                Dictionary<string, object> meta = ReadProtectedJson(Path.Combine(dir, SessionMetaName)) as Dictionary<string, object>;
                if (meta == null) continue;
                VaultEditJob job = new VaultEditJob();
                job.SessionToken = Json.Str(meta, "token");
                job.ApiBase = Json.Str(meta, "apiBase");
                job.FileName = Json.Str(meta, "fileName");
                job.LastHash = Json.Str(meta, "lastHash");
                job.CurrentVersion = (int)Json.Long(meta, "currentVersion", 1);
                job.SessionDir = dir;
                job.LocalPath = Path.Combine(dir, job.FileName);
                if (string.IsNullOrEmpty(job.SessionToken) || string.IsNullOrEmpty(job.FileName)) continue;

                if (HasUnsavedLocalChanges(job))
                {
                    string kept = KeepUnsavedCopy(job);
                    if (kept == null) continue; // mantém a pasta intacta
                    EnqueuePendingUpload(job, kept);
                    AgentLog.Write("VaultSync recuperado apos reinicio: {0}", job.FileName);
                    if (_ui != null) _ui.ShowVaultBalloon("Nexus Vault - Edição recuperada", "Alterações em '" + job.FileName + "' que não tinham sido enviadas foram recuperadas e serão salvas na nuvem.", ToolTipIcon.Info);
                }
                else if (TrustedHosts.IsTrustedUrl(AgentConfig.Load(null), job.ApiBase, true))
                {
                    CloseServerSession(job.ApiBase, job.SessionToken);
                }
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        // Mark-of-the-Web só para formatos que podem conter macros: o Office
        // abre no Modo Protegido e bloqueia macros de arquivos de terceiros.
        // Documentos sem macro continuam abrindo direto para edição.
        private static readonly HashSet<string> MacroCapableExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".xlsm", ".xlsb", ".xls", ".xltm", ".docm", ".doc", ".dotm", ".pptm", ".ppt", ".potm"
        };

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string fileName, uint desiredAccess, uint shareMode, IntPtr securityAttributes, uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

        private static void MarkAsDownloadedIfMacroCapable(string localPath, string apiBase)
        {
            if (!MacroCapableExtensions.Contains(Path.GetExtension(localPath) ?? "")) return;
            try
            {
                const uint GenericWrite = 0x40000000;
                const uint CreateAlways = 2;
                const uint FileAttributeNormal = 0x80;
                using (Microsoft.Win32.SafeHandles.SafeFileHandle handle = CreateFileW(localPath + ":Zone.Identifier", GenericWrite, 0, IntPtr.Zero, CreateAlways, FileAttributeNormal, IntPtr.Zero))
                {
                    if (handle.IsInvalid) return;
                    using (FileStream fs = new FileStream(handle, FileAccess.Write))
                    {
                        byte[] data = Encoding.ASCII.GetBytes("[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=" + apiBase + "\r\n");
                        fs.Write(data, 0, data.Length);
                    }
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("VaultSync Mark-of-the-Web aviso ({0}): {1}", Path.GetFileName(localPath), ex.Message);
            }
        }

        private void NotifyUi()
        {
            if (_ui == null) return;
            int count;
            string line;
            lock (_lock)
            {
                count = _jobs.Count;
                line = _lastStatusLine;
            }
            _ui.OnVaultSyncChanged(count, line);
        }
    }

    // -------------------------------------------------------------------------
    // Pasta do Nexus Vault no Explorer (arquivos sob demanda, como o OneDrive)
    //
    // Quem sincroniza e o NexusVaultSync.exe. A bandeja so o supervisiona: liga
    // escondido, le os eventos (uma linha JSON por evento) e manda ordens pela
    // entrada padrao. Se a bandeja fechar, a entrada acaba e ele encerra sozinho.
    // -------------------------------------------------------------------------

    internal sealed class VaultFolderEntry
    {
        public string Kind = "";
        public string Path = "";      // relativo a pasta
        public string Message = "";
        public DateTime At;           // hora local
    }

    /// <summary>Retrato da pasta para a tela. Depois de publicado nao muda.</summary>
    internal sealed class VaultFolderStatus
    {
        // disconnected, unavailable, blocked, busy ou o que o motor informa: starting,
        // up_to_date, syncing, paused, offline, attention, revoked, folder_missing, stopped
        public string State = "disconnected";
        public string BusyText = "";
        public string Error = "";
        public string PauseReason = "";
        public DateTime? PausedUntil;
        public string Root = "";
        public string Owner = "";
        public string DisplayName = "";
        public string Server = "";
        public string LogPath = "";
        public int Uploads;
        public int Downloads;
        public int Queued;
        public int Pending;
        public int Items;
        public long BytesDone;
        public long BytesTotal;
        public string CurrentFile = "";
        public int IssueCount;
        public long UsedBytes;
        public long QuotaBytes;
        public DateTime? LastSync;
        public VaultFolderEntry[] Issues = new VaultFolderEntry[0];
        public VaultFolderEntry[] Activity = new VaultFolderEntry[0];

        public bool Connected { get { return Root.Length > 0; } }

        /// <summary>O motor esta rodando e aceita ordens (pausar, sincronizar)?</summary>
        public bool Live
        {
            get
            {
                return State == "starting" || State == "up_to_date" || State == "syncing" || State == "paused" ||
                    State == "offline" || State == "attention" || State == "folder_missing";
            }
        }

        public VaultFolderStatus With(string state)
        {
            VaultFolderStatus s = (VaultFolderStatus)MemberwiseClone();
            s.State = state;
            return s;
        }
    }

    internal interface IVaultFolderUi
    {
        void OnVaultFolderChanged(VaultFolderStatus status);
        void ShowVaultBalloon(string title, string text, ToolTipIcon icon);
        void ShowVaultMessage(string text, MessageBoxIcon icon);
        void OpenInExplorer(string path, bool select);
        /// <summary>Mostra de quem e a conta e onde fica a pasta. Null: a pessoa desistiu.</summary>
        string ConfirmVaultConnect(string name, string email, string company);
    }

    internal sealed class VaultFolderManager
    {
        private const int ExitRevoked = 3;
        private const int ExitWiped = 4;
        private const int MaxActivity = 40;
        private static readonly int[] RestartSeconds = { 5, 30, 120, 600 };

        private readonly IVaultFolderUi _ui;
        private readonly Func<string> _tenantId;
        private readonly Func<bool> _vaultAuthorized;
        private readonly object _sync = new object();
        private readonly object _sendSync = new object();
        private readonly object _lifecycle = new object(); // quem liga e desliga o motor
        private readonly AutoResetEvent _wake = new AutoResetEvent(false);
        private readonly List<VaultFolderEntry> _activity = new List<VaultFolderEntry>();
        private VaultFolderStatus _status = new VaultFolderStatus();
        private Thread _thread;
        private Process _engine;
        private DateTime _startedAt = DateTime.MinValue;
        private DateTime _nextStartAt = DateTime.MinValue;
        private DateTime _nextLoadAt = DateTime.MinValue;
        private int _failures;
        private int _busy;
        private bool _loaded;
        private bool _revokedNotified;
        private volatile bool _muted;                      // eventos de um motor que esta saindo
        private volatile bool _running;

        public VaultFolderManager(IVaultFolderUi ui, Func<string> tenantId, Func<bool> vaultAuthorized)
        {
            _ui = ui;
            _tenantId = tenantId;
            _vaultAuthorized = vaultAuthorized;
        }

        public void NotifyAuthorizationChanged()
        {
            _nextLoadAt = DateTime.MinValue;
            _wake.Set();
        }

        public VaultFolderStatus Status
        {
            get { lock (_sync) return _status; }
        }

        private bool Busy { get { return Interlocked.CompareExchange(ref _busy, 0, 0) != 0; } }

        public void Start()
        {
            if (_running) return;
            _running = true;
            _thread = new Thread(Loop);
            _thread.IsBackground = true;
            _thread.Name = "VaultFolder";
            _thread.Start();
        }

        public void Stop()
        {
            if (!_running) return;
            _running = false;
            _wake.Set();
            if (_thread != null) _thread.Join(3000);
            StopEngine();
        }

        // ---- ordens da tela -------------------------------------------------

        public void SyncNow() { Send("sync"); }
        public void Pause(int minutes) { Send("pause " + minutes.ToString(CultureInfo.InvariantCulture)); }
        public void Resume() { Send("resume"); }
        public void RecreateFolder() { Send("recreate"); }

        public void OpenFolder()
        {
            Reveal("");
        }

        /// <summary>Abre a pasta do item no Explorer, com ele selecionado. Vazio: a propria pasta.</summary>
        public void Reveal(string relativePath)
        {
            string root = Status.Root;
            if (root.Length == 0) return;
            string full = string.IsNullOrEmpty(relativePath) ? root : root.TrimEnd('\\') + "\\" + relativePath;
            bool select = full.Length > root.Length && (File.Exists(full) || Directory.Exists(full));
            _ui.OpenInExplorer(select ? full : Directory.Exists(root) ? root : Path.GetDirectoryName(root), select);
        }

        /// <summary>Link nexusvault://connect, depois do clique em "Conectar" no portal.</summary>
        public void Connect(string apiBase, string code)
        {
            RunExclusive(delegate { ConnectCore(apiBase, code); });
        }

        public void Disconnect(bool deleteLocal)
        {
            RunExclusive(delegate { DisconnectCore(deleteLocal); });
        }

        // Conectar e desconectar mexem no motor por fora do laco: um de cada vez.
        private void RunExclusive(MethodInvoker action)
        {
            if (Interlocked.CompareExchange(ref _busy, 1, 0) != 0)
            {
                _ui.ShowVaultBalloon("Nexus Vault", "Já há uma operação em andamento nesta pasta.", ToolTipIcon.Info);
                return;
            }
            Thread t = new Thread((ThreadStart)delegate
            {
                try
                {
                    lock (_lifecycle) action();
                }
                catch (Exception ex)
                {
                    AgentLog.Write("Pasta do Nexus Vault: {0}", ex);
                    _ui.ShowVaultMessage("Não foi possível concluir: " + ex.Message, MessageBoxIcon.Warning);
                }
                finally
                {
                    if (Status.State == "busy") _loaded = false; // nao terminou: pergunta de novo ao motor
                    _nextLoadAt = DateTime.MinValue;
                    Interlocked.Exchange(ref _busy, 0);
                    _wake.Set();
                }
            });
            t.IsBackground = true;
            t.Name = "VaultFolderAction";
            t.Start();
        }

        // ---- supervisao -----------------------------------------------------

        private void Loop()
        {
            while (_running)
            {
                int waitMs = 5000;
                try
                {
                    if (!Busy)
                    {
                        lock (_lifecycle)
                        {
                            if (!Busy) waitMs = Tick();
                        }
                    }
                }
                catch (Exception ex)
                {
                    AgentLog.Write("Supervisao da pasta do Nexus Vault: {0}", ex.Message);
                }
                _wake.WaitOne(waitMs);
            }
        }

        private int Tick()
        {
            DateTime now = DateTime.UtcNow;
            if (LocalPolicy.DisableVaultSync)
            {
                if (_engine != null) StopEngine();
                VaultExplorerMenu.Unregister();
                Publish(new VaultFolderStatus().With("blocked"));
                _loaded = false;
                return 15000;
            }
            if (_vaultAuthorized != null && !_vaultAuthorized())
            {
                bool wasActive = _engine != null || Status.Connected;
                if (_engine != null) StopEngine();
                VaultExplorerMenu.Unregister();
                if (wasActive && Status.State != "unauthorized")
                {
                    AgentLog.Write("Pasta do Nexus Vault bloqueada: computador nao autorizado no console da TI.");
                    EventAudit.Write(EventAudit.VaultRefused, EventLogEntryType.Warning,
                        "Sincronizacao da pasta do Nexus Vault bloqueada: computador nao autorizado no console da TI.");
                }
                Publish(new VaultFolderStatus().With("unauthorized"));
                _loaded = false;
                return 5000;
            }
            if (!_loaded)
            {
                if (now < _nextLoadAt) return 5000;
                _nextLoadAt = now.AddSeconds(60); // o servico pode estar instalando o componente
                if (!LoadAccount()) return 5000;
            }
            if (!Status.Connected) return 5000;
            if (UninstallRequested())
            {
                AgentLog.Write("O agente esta sendo removido: a pasta do Nexus Vault vira arquivos comuns.");
                DisconnectCore(false);
                return 5000;
            }
            if (_engine != null)
            {
                if (!_engine.HasExited) return 1000;
                OnEngineExit();
            }
            if (Status.Connected && now >= _nextStartAt) StartEngine();
            return 1000;
        }

        private static bool UninstallRequested()
        {
            try
            {
                FileInfo flag = new FileInfo(AgentPaths.UninstallFlag);
                return flag.Exists && (DateTime.UtcNow - flag.LastWriteTimeUtc).TotalMinutes < 10;
            }
            catch
            {
                return false;
            }
        }

        /// <summary>Pergunta ao motor se este usuario tem a pasta conectada.</summary>
        private bool LoadAccount()
        {
            string exe = VaultEngine.Find();
            if (exe == null)
            {
                Publish(new VaultFolderStatus().With("unavailable"));
                return false;
            }
            string output, error;
            int code = RunTool(exe, "status", null, 30000, out output, out error);
            Dictionary<string, object> info = code == 0 ? Json.ParseObject(output) : null;
            if (info == null)
            {
                AgentLog.Write("Situacao da pasta do Nexus Vault nao lida ({0}): {1}", code, Http.Brief(error));
                return false;
            }
            _loaded = true;
            VaultFolderStatus s = new VaultFolderStatus();
            if (Json.Bool(info, "connected", false))
            {
                s.State = "starting";
                s.Root = Json.Str(info, "root");
                s.Owner = Json.Str(info, "owner");
                s.DisplayName = Json.Str(info, "displayName");
                s.Server = Json.Str(info, "server");
                s.LogPath = Json.Str(info, "logPath");
                VaultExplorerMenu.Register();
            }
            else
            {
                VaultExplorerMenu.Unregister();
            }
            Publish(s);
            return true;
        }

        private void StartEngine()
        {
            string exe = VaultEngine.Find();
            if (exe == null)
            {
                _nextStartAt = DateTime.UtcNow.AddSeconds(60);
                Publish(Status.With("unavailable"));
                return;
            }
            ProcessStartInfo psi = Hidden(exe, "run --events");
            psi.RedirectStandardInput = true;
            Process p = new Process();
            p.StartInfo = psi;
            p.EnableRaisingEvents = true;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { OnEngineLine(e.Data); };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) AgentLog.Write("NexusVaultSync: {0}", e.Data);
            };
            p.Exited += delegate { _wake.Set(); };
            _startedAt = DateTime.UtcNow;
            _muted = false;
            p.Start();
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            _engine = p;
            AgentLog.Write("Pasta do Nexus Vault iniciada (processo {0}).", p.Id);
        }

        private static ProcessStartInfo Hidden(string exe, string arguments)
        {
            ProcessStartInfo psi = new ProcessStartInfo(exe, (arguments + " " + VaultEngine.ExtraArguments).Trim());
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            // Fora da pasta sincronizada: um programa com ela aberta impede desconectar.
            psi.WorkingDirectory = Environment.SystemDirectory;
            return psi;
        }

        private void OnEngineExit()
        {
            Process p = _engine;
            p.WaitForExit(); // ate o ultimo evento
            int code = p.ExitCode;
            p.Dispose();
            _engine = null;
            DateTime now = DateTime.UtcNow;
            AgentLog.Write("Pasta do Nexus Vault encerrada (codigo {0}).", code);
            if (code == ExitWiped)
            {
                EventAudit.Write(EventAudit.VaultWiped, EventLogEntryType.Warning,
                    "Pasta do Nexus Vault de " + Status.Owner + " apagada deste computador a pedido da empresa.");
                Forget();
                return;
            }
            if (code == ExitRevoked)
            {
                // Volta a perguntar de tempos em tempos: a ordem de apagar pode vir depois.
                _nextStartAt = now.AddHours(1);
                Publish(Status.With("revoked"));
                if (!_revokedNotified)
                {
                    _revokedNotified = true;
                    _ui.ShowVaultBalloon("Acesso ao Nexus Vault encerrado",
                        "Este computador foi desconectado do cofre. Os arquivos já baixados continuam na pasta. Para voltar a sincronizar, conecte de novo pelo portal.", ToolTipIcon.Warning);
                }
                return;
            }
            _failures = (now - _startedAt).TotalMinutes >= 10 ? 0 : _failures;
            _nextStartAt = now.AddSeconds(RestartSeconds[Math.Min(_failures, RestartSeconds.Length - 1)]);
            _failures++;
            Publish(Status.With("stopped"));
        }

        private void StopEngine()
        {
            Process p = _engine;
            if (p == null) return;
            _muted = true;
            Send("stop");
            try
            {
                // A sincronizacao retoma de onde parou: encerrar a forca nao perde nada.
                if (!p.WaitForExit(8000)) p.Kill();
                p.Dispose();
            }
            catch (Exception ex)
            {
                AgentLog.Write("Encerrar a pasta do Nexus Vault: {0}", ex.Message);
            }
            _engine = null;
        }

        private void Send(string line)
        {
            Process p = _engine;
            if (p == null) return;
            lock (_sendSync)
            {
                try { p.StandardInput.WriteLine(line); }
                catch (Exception ex) { AgentLog.Write("Ordem '{0}' nao entregue a pasta do Nexus Vault: {1}", line, ex.Message); }
            }
        }

        // ---- eventos do motor -----------------------------------------------

        private void OnEngineLine(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            try
            {
                Dictionary<string, object> e = Json.ParseObject(line);
                switch (Json.Str(e, "event"))
                {
                    case "state":
                        if (!_muted) OnState(e);
                        break;
                    case "activity":
                        if (_muted) break;
                        lock (_sync)
                        {
                            _activity.Insert(0, ReadEntry(e, "at"));
                            if (_activity.Count > MaxActivity) _activity.RemoveRange(MaxActivity, _activity.Count - MaxActivity);
                            _status = _status.With(_status.State);
                            _status.Activity = _activity.ToArray();
                        }
                        _ui.OnVaultFolderChanged(Status);
                        break;
                    case "notify":
                        _ui.ShowVaultBalloon(Json.Str(e, "title"), Json.Str(e, "message"), ToolTipIcon.Info);
                        break;
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Evento da pasta do Nexus Vault ignorado: {0}", ex.Message);
            }
        }

        private static DateTime? Local(Dictionary<string, object> e, string key)
        {
            DateTime? utc = Json.Time(Json.Str(e, key));
            return utc.HasValue ? (DateTime?)utc.Value.ToLocalTime() : null;
        }

        private static VaultFolderEntry ReadEntry(Dictionary<string, object> e, string timeKey)
        {
            VaultFolderEntry entry = new VaultFolderEntry();
            entry.Kind = Json.Str(e, "kind");
            entry.Path = Json.Str(e, "path");
            entry.Message = Json.Str(e, "message");
            entry.At = Local(e, timeKey) ?? DateTime.Now;
            return entry;
        }

        private void OnState(Dictionary<string, object> e)
        {
            VaultFolderStatus s = new VaultFolderStatus();
            s.State = Json.Str(e, "state");
            s.Error = Json.Str(e, "error");
            s.PauseReason = Json.Str(e, "pauseReason");
            s.PausedUntil = Local(e, "pausedUntil");
            s.Root = Json.Str(e, "root");
            s.Owner = Json.Str(e, "owner");
            s.DisplayName = Json.Str(e, "displayName");
            s.Server = Json.Str(e, "server");
            s.Uploads = (int)Json.Long(e, "uploads", 0);
            s.Downloads = (int)Json.Long(e, "downloads", 0);
            s.Queued = (int)Json.Long(e, "queued", 0);
            s.Pending = (int)Json.Long(e, "pending", 0);
            s.Items = (int)Json.Long(e, "items", 0);
            s.BytesDone = Json.Long(e, "bytesDone", 0);
            s.BytesTotal = Json.Long(e, "bytesTotal", 0);
            s.CurrentFile = Json.Str(e, "currentFile");
            s.IssueCount = (int)Json.Long(e, "issueCount", 0);
            s.UsedBytes = Json.Long(e, "usedBytes", 0);
            s.QuotaBytes = Json.Long(e, "quotaBytes", 0);
            s.LastSync = Local(e, "lastSyncAt");
            object raw;
            object[] issues = e.TryGetValue("issues", out raw) ? raw as object[] : null;
            if (issues != null)
            {
                List<VaultFolderEntry> list = new List<VaultFolderEntry>();
                foreach (object o in issues)
                {
                    Dictionary<string, object> issue = o as Dictionary<string, object>;
                    if (issue != null) list.Add(ReadEntry(issue, "since"));
                }
                s.Issues = list.ToArray();
            }
            lock (_sync)
            {
                s.LogPath = _status.LogPath;
                s.Activity = _activity.ToArray();
                _status = s;
            }
            _ui.OnVaultFolderChanged(s);
        }

        private void Publish(VaultFolderStatus s)
        {
            lock (_sync)
            {
                if (s.State == _status.State && s.Root == _status.Root && s.BusyText == _status.BusyText) return;
                s.Activity = _activity.ToArray();
                _status = s;
            }
            _ui.OnVaultFolderChanged(s);
        }

        private void PublishBusy(string text)
        {
            VaultFolderStatus s = Status.With("busy");
            s.BusyText = text;
            Publish(s);
        }

        private void Forget()
        {
            lock (_sync) _activity.Clear();
            _failures = 0;
            _nextStartAt = DateTime.MinValue;
            _revokedNotified = false;
            VaultExplorerMenu.Unregister();
            Publish(new VaultFolderStatus());
        }

        // ---- conectar e desconectar -----------------------------------------

        private void ConnectCore(string apiBase, string code)
        {
            AgentConfig cfg = AgentConfig.Load(null);
            if (LocalPolicy.DisableVaultSync)
            {
                _ui.ShowVaultMessage("A TI desativou a pasta do Nexus Vault neste computador.", MessageBoxIcon.Information);
                return;
            }
            if (_vaultAuthorized != null && !_vaultAuthorized())
            {
                EventAudit.Write(EventAudit.VaultRefused, EventLogEntryType.Warning,
                    "Conexao da pasta do Nexus Vault recusada: computador nao autorizado no console da TI.");
                _ui.ShowVaultMessage(
                    "Este computador não está autorizado no console da TI para acessar o Nexus Vault.\r\n\r\n" +
                    "Solicite ao administrador a liberação deste equipamento no console (Frota ou Cloud Vault > Computadores).",
                    MessageBoxIcon.Information);
                return;
            }
            // A fila (vault-inbox) fica no perfil do usuario: confere de novo o host.
            if (!TrustedHosts.IsTrustedUrl(cfg, apiBase, true))
            {
                EventAudit.Write(EventAudit.VaultRefused, EventLogEntryType.Warning, "Pasta do Nexus Vault recusada: API fora dos hosts da empresa (" + apiBase + ").");
                return;
            }
            string exe = VaultEngine.Find();
            if (exe == null)
            {
                _ui.ShowVaultMessage(VaultFolderText.UnavailableHint, MessageBoxIcon.Information);
                return;
            }
            if (!_loaded) LoadAccount();
            VaultFolderStatus before = Status;
            if (before.Connected && before.State != "revoked")
            {
                _ui.ShowVaultMessage("Este computador já está conectado à conta " + before.Owner + ", na pasta\r\n" + before.Root +
                    "\r\n\r\nPara usar outra conta, desconecte esta primeiro (aba Nexus Vault do agente).", MessageBoxIcon.Information);
                return;
            }

            string api = apiBase.TrimEnd('/') + "/api/v1/auth/sync-devices";
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["code"] = code;
            HttpResult res = Post(api + "/pair/preview", body);
            Dictionary<string, object> account = Json.Map(Json.ParseObject(res.Body), "account");
            if (res.Status != 200 || account == null)
            {
                _ui.ShowVaultMessage(PairingProblem(res), MessageBoxIcon.Warning);
                return;
            }
            string email = Json.Str(account, "email");
            string company = Json.Str(account, "company");
            string tenant = _tenantId() ?? "";
            if (tenant.Length > 0 && !string.Equals(tenant, Json.Str(account, "tenantId"), StringComparison.Ordinal))
            {
                EventAudit.Write(EventAudit.VaultRefused, EventLogEntryType.Warning, "Pasta do Nexus Vault recusada: conta de outra empresa (" + email + ").");
                _ui.ShowVaultMessage("Esta conta é de outra empresa e não pode ser conectada a este computador.", MessageBoxIcon.Warning);
                return;
            }
            string root = _ui.ConfirmVaultConnect(Json.Str(account, "name"), email, company);
            if (root == null) return;

            PublishBusy("Conectando…");
            string output, error;
            // Acesso encerrado antes: solta a conexao antiga (o que foi baixado fica na pasta).
            if (before.Connected) RunTool(exe, "disconnect", null, 600000, out output, out error);

            body["name"] = Environment.MachineName;
            body["platform"] = "windows";
            res = Post(api + "/pair", body);
            string token = Json.Str(Json.ParseObject(res.Body), "refreshToken");
            if (res.Status != 201 || token.Length == 0)
            {
                _ui.ShowVaultMessage(PairingProblem(res), MessageBoxIcon.Warning);
                return;
            }
            string args = "connect --use-existing --server " + Quote(apiBase) + " --root " + Quote(root) +
                " --name " + Quote(Path.GetFileName(root)) + " --owner " + Quote(email);
            int exit = RunTool(exe, args, token, 120000, out output, out error);
            if (exit != 0)
            {
                // Nao deixa no portal um computador que nunca existiu
                Dictionary<string, object> undo = new Dictionary<string, object>();
                undo["refreshToken"] = token;
                Post(api + "/disconnect", undo);
                AgentLog.Write("Conectar a pasta do Nexus Vault falhou ({0}): {1}", exit, Http.Brief(error));
                _ui.ShowVaultMessage("Não foi possível conectar a pasta.\r\n\r\n" + error.Trim(), MessageBoxIcon.Warning);
                return;
            }
            EventAudit.Write(EventAudit.VaultConnected, EventLogEntryType.Information, "Pasta do Nexus Vault conectada: " + email + " em " + root + ".");
            lock (_sync) _activity.Clear();
            _failures = 0;
            _nextStartAt = DateTime.MinValue;
            _revokedNotified = false;
            LoadAccount();
            Reveal("");
            _ui.ShowVaultBalloon("Sua pasta do Nexus Vault está pronta",
                "Tudo aparece no Explorer, e cada arquivo só é baixado quando você abre. O que você salvar na pasta vai para o cofre.", ToolTipIcon.Info);
        }

        private static string PairingProblem(HttpResult res)
        {
            if (res.Status == 404) return "O pedido de conexão venceu ou já foi usado. Volte ao portal e clique em \"Conectar este computador\" de novo.";
            if (res.Status == 0) return "Não foi possível falar com o servidor do Nexus Vault. Verifique a internet e tente de novo.";
            string message = Json.Str(Json.ParseObject(res.Body), "message");
            return message.Length > 0 ? message : "O servidor recusou a conexão (código " + res.Status + ").";
        }

        private void DisconnectCore(bool deleteLocal)
        {
            VaultFolderStatus before = Status;
            string exe = VaultEngine.Find();
            if (!before.Connected || exe == null) return;
            _muted = true;
            PublishBusy(deleteLocal ? "Apagando a cópia deste computador…" : "Desconectando…");
            StopEngine();
            string output, error;
            int code = RunTool(exe, "disconnect" + (deleteLocal ? " --delete-local" : ""), null, 1800000, out output, out error);
            if (code != 0)
            {
                AgentLog.Write("Desconectar a pasta do Nexus Vault falhou ({0}): {1}", code, Http.Brief(error));
                LoadAccount();
                _ui.ShowVaultMessage("Não foi possível desconectar.\r\n\r\n" + error.Trim(), MessageBoxIcon.Warning);
                return;
            }
            AgentLog.Write("Pasta do Nexus Vault desconectada: {0}", Http.Brief(output));
            EventAudit.Write(EventAudit.VaultDisconnected, EventLogEntryType.Information,
                "Pasta do Nexus Vault desconectada: " + before.Owner + " em " + before.Root + (deleteLocal ? " (copia local apagada)." : "."));
            Forget();
        }

        private static HttpResult Post(string url, Dictionary<string, object> body)
        {
            return Http.Send("POST", url, Json.Serializer.Serialize(body), "application/json", null, 20000);
        }

        /// <summary>Aspas para a linha de comando do Windows (regras do CommandLineToArgvW).</summary>
        public static string Quote(string value)
        {
            string clean = Regex.Replace(value ?? "", "[\"\\x00-\\x1f]", "");
            Match tail = Regex.Match(clean, @"\\+$");
            return "\"" + clean + tail.Value + "\"";
        }

        public static int RunTool(string exe, string arguments, string refreshToken, int timeoutMs, out string output, out string error)
        {
            ProcessStartInfo psi = Hidden(exe, arguments);
            // O token do computador nao vai para a linha de comando, que outros programas leem.
            if (refreshToken != null) psi.EnvironmentVariables["NEXUS_SYNC_REFRESH_TOKEN"] = refreshToken;
            using (Process p = Process.Start(psi))
            {
                System.Threading.Tasks.Task<string> stdout = p.StandardOutput.ReadToEndAsync();
                System.Threading.Tasks.Task<string> stderr = p.StandardError.ReadToEndAsync();
                if (!p.WaitForExit(timeoutMs))
                {
                    try { p.Kill(); } catch { }
                    output = "";
                    error = "O Windows não respondeu a tempo.";
                    return -1;
                }
                output = stdout.Result;
                error = stderr.Result;
                return p.ExitCode;
            }
        }
    }

    /// <summary>
    /// "Nexus Vault" no menu do botao direito, so dentro da pasta sincronizada. No
    /// Windows 11 fica em "Mostrar mais opcoes" (o menu curto exige programa empacotado).
    /// </summary>
    internal static class VaultExplorerMenu
    {
        private const string KeyPath = @"Software\Classes\AllFilesystemObjects\shell\NexusVault";

        public static void Register()
        {
            try
            {
                string exe = Path.GetFullPath(Application.ExecutablePath);
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(KeyPath))
                {
                    key.SetValue("MUIVerb", "Nexus Vault");
                    key.SetValue("Icon", "\"" + (VaultEngine.Find() ?? exe) + "\",0");
                    // Pelo provedor, e nao pelo caminho: o Windows traduz o caminho de exibicao
                    // (C:\Usuarios\...) e um filtro por ele nunca casaria.
                    key.SetValue("AppliesTo", "System.StorageProviderId:=\"NexusVault\"");
                    key.SetValue("MultiSelectModel", "Single");
                    key.SetValue("SubCommands", "");
                    Verb(key, "1portal", "Ver no portal", exe, "view", null);
                    Verb(key, "2link", "Copiar link", exe, "link", null);
                    Verb(key, "3versoes", "Histórico de versões", exe, "history", "NOT System.ItemType:=\"Directory\"");
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Menu do Explorer: {0}", ex.Message);
            }
        }

        private static void Verb(RegistryKey parent, string id, string text, string exe, string action, string appliesTo)
        {
            using (RegistryKey verb = parent.CreateSubKey(@"shell\" + id))
            {
                verb.SetValue("MUIVerb", text);
                if (appliesTo != null) verb.SetValue("AppliesTo", appliesTo);
                using (RegistryKey command = verb.CreateSubKey("command"))
                {
                    command.SetValue("", "\"" + exe + "\" --vault-item " + action + " \"%1\"");
                }
            }
        }

        public static void Unregister()
        {
            try { Registry.CurrentUser.DeleteSubKeyTree(KeyPath, false); }
            catch (Exception ex) { AgentLog.Write("Menu do Explorer: {0}", ex.Message); }
        }

        /// <summary>Endereco do item no portal. Null: `problem` diz por que nao ha.</summary>
        public static string PortalUrlFor(string action, string path, out string problem)
        {
            problem = "";
            string exe = VaultEngine.Find();
            if (exe == null)
            {
                problem = VaultFolderText.UnavailableHint;
                return null;
            }
            string output, error;
            int code = VaultFolderManager.RunTool(exe, "info --path " + VaultFolderManager.Quote(path), null, 30000, out output, out error);
            Dictionary<string, object> info = code == 0 ? Json.ParseObject(output) : null;
            string nodeId = Json.Str(info, "nodeId");
            if (nodeId.Length > 0) return VaultFolderText.PortalItemUrl(nodeId, action == "history");
            if (info != null && Json.Str(info, "relativePath").Length == 0) return AgentInfo.PortalUrl + "/?tab=cloud";
            problem = code == 0
                ? "\"" + Path.GetFileName(path) + "\" ainda não foi enviado ao cofre. Tente de novo em instantes."
                : error.Trim();
            return null;
        }

        /// <summary>Clique no menu: abre o item no portal ou copia o link dele.</summary>
        public static int Run(string action, string path)
        {
            string problem;
            string url = PortalUrlFor(action, path, out problem);
            if (url == null)
            {
                MessageBox.Show(problem, "Nexus Vault", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 1;
            }
            if (action == "link")
            {
                Clipboard.SetDataObject(url, true, 5, 100);
                Dictionary<string, object> notice = new Dictionary<string, object>();
                notice["kind"] = "notice";
                notice["text"] = "Link de \"" + Path.GetFileName(path) + "\" copiado. Abre para quem já tem acesso ao item no cofre.";
                string ignored;
                ProtocolRegistrar.Enqueue(notice, out ignored);
                return 0;
            }
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            return 0;
        }
    }

    // -------------------------------------------------------------------------
    // Instalacao, matricula e remocao
    // -------------------------------------------------------------------------
    internal static class Installer
    {
        public static bool IsAdmin()
        {
            try { return new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator); }
            catch { return false; }
        }

        private static int Tool(string file, string args, out string output)
        {
            output = "";
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(file, args);
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = Process.Start(psi))
                {
                    output = p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd();
                    p.WaitForExit(60000);
                    return p.ExitCode;
                }
            }
            catch (Exception ex)
            {
                output = ex.Message;
                return -1;
            }
        }

        private static int Tool(string file, string args)
        {
            string ignored;
            return Tool(file, args, out ignored);
        }

        private static string Sys(string exe)
        {
            return Path.Combine(Environment.SystemDirectory, exe);
        }

        /// <summary>Matricula esta maquina (ou reaproveita a matricula valida) e tira o token do disco.</summary>
        public static int Enroll(AgentConfig cfg, out string error)
        {
            error = null;
            DeviceCredential existing = DeviceCredential.Load(AgentPaths.CredentialFile);
            if (existing != null && (string.IsNullOrEmpty(cfg.tenantId) || existing.tenantId == cfg.tenantId))
            {
                // Matricula revogada (apagada) nao serve: com token em maos, matricula de novo.
                int status;
                new CloudClient(cfg, existing).Get("agentEnrollments", existing.uid, out status);
                if (status != 404 || string.IsNullOrEmpty(cfg.agentToken))
                {
                    AgentLog.Write("Maquina ja matriculada na empresa {0}; matricula mantida ({1}).", existing.tenantId, status);
                    StripToken(cfg);
                    return 0;
                }
                AgentLog.Write("Matricula anterior foi revogada; matriculando de novo.");
            }
            string deviceKey = MachineIdentity.DeviceKey;
            DeviceCredential cred = Enrollment.Enroll(cfg, deviceKey, out error);
            if (cred == null)
            {
                AgentLog.Write("Matricula falhou: {0}", error);
                return 3;
            }
            if (!cred.Save(AgentPaths.CredentialFile))
            {
                error = "Nao foi possivel gravar a credencial em " + AgentPaths.CredentialFile;
                return 4;
            }
            AgentLog.Write("Maquina matriculada na empresa {0} (chave {1}).", cred.tenantId, cred.deviceKey);
            StripToken(cfg);
            return 0;
        }

        // Depois da matricula o token da empresa nao fica em lugar nenhum da maquina.
        private static void StripToken(AgentConfig cfg)
        {
            string source = cfg.LoadedFrom;
            cfg.agentToken = "";
            cfg.SaveTo(AgentPaths.ConfigFile);
            if (!string.IsNullOrEmpty(source) && !string.Equals(Path.GetFullPath(source), Path.GetFullPath(AgentPaths.ConfigFile), StringComparison.OrdinalIgnoreCase))
            {
                cfg.SaveTo(source);
            }
        }

        public static int Install(AgentConfig cfg, bool launchTray, out string error)
        {
            error = null;
            if (!IsAdmin())
            {
                error = "A instalacao precisa ser executada como administrador.";
                return 2;
            }
            AgentPaths.DataDir = AgentPaths.MachineDir;
            Directory.CreateDirectory(AgentPaths.MachineDir);

            string current = Application.ExecutablePath;
            string target = AgentPaths.InstalledExe;
            if (!string.Equals(Path.GetFullPath(current), Path.GetFullPath(target), StringComparison.OrdinalIgnoreCase))
            {
                Tool(Sys("sc.exe"), "stop " + AgentInfo.ServiceName);
                KillOthers();
                Thread.Sleep(1500);
                try
                {
                    if (File.Exists(target))
                    {
                        try { File.Delete(target + ".old"); } catch { }
                        try { File.Move(target, target + ".old"); } catch { }
                    }
                    File.Copy(current, target, true);
                    try { File.Delete(target + ".old"); } catch { }
                }
                catch (Exception ex)
                {
                    error = "Nao foi possivel copiar o executavel: " + ex.Message;
                    return 4;
                }
                string scriptBeside = Path.Combine(Path.GetDirectoryName(current), "NexusAgent.ps1");
                if (File.Exists(scriptBeside))
                {
                    File.Copy(scriptBeside, AgentPaths.CollectorScript, true);
                    // O administrador escolheu instalar este pacote: tira a marca "baixado da
                    // internet" da copia (o coletor roda com RemoteSigned, sem "Bypass").
                    NativeMethods.DeleteFile(AgentPaths.CollectorScript + ":Zone.Identifier");
                }
                VaultEngine.InstallFrom(Path.GetDirectoryName(current));
            }
            try { File.Delete(AgentPaths.UninstallFlag); } catch { }

            int enrolled = Enroll(cfg, out error);
            if (enrolled != 0) return enrolled;

            // Pasta da maquina: so SYSTEM/Administradores alteram; usuarios leem
            // (a bandeja usa a credencial). Logs: usuarios gravam.
            Tool(Sys("icacls.exe"), "\"" + AgentPaths.MachineDir + "\" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-32-545:(OI)(CI)RX");
            // Arquivo deixado antes da instalacao por um usuario comum (ex.: um
            // NexusAgent.ps1 para o servico rodar como SYSTEM) perde dono e permissoes.
            Tool(Sys("icacls.exe"), "\"" + AgentPaths.MachineDir + "\" /setowner *S-1-5-32-544 /T /C /Q");
            Tool(Sys("icacls.exe"), "\"" + Path.Combine(AgentPaths.MachineDir, "*") + "\" /reset /T /C /Q");
            Directory.CreateDirectory(Path.Combine(AgentPaths.MachineDir, "logs"));
            Tool(Sys("icacls.exe"), "\"" + Path.Combine(AgentPaths.MachineDir, "logs") + "\" /grant *S-1-5-32-545:(OI)(CI)M");
            TrustedFile.EnsurePrivateDir(AgentPaths.MachineScriptDir);
            TrustedFile.EnsurePrivateDir(AgentPaths.UpdateDir);
            EventAudit.EnsureSource();
            PowerManager.EnableNicWakeBestEffort();

            string binPath = "\"\\\"" + target + "\\\" --service\"";
            string output;
            int exists = Tool(Sys("sc.exe"), "query " + AgentInfo.ServiceName);
            if (exists == 0) Tool(Sys("sc.exe"), "config " + AgentInfo.ServiceName + " binPath= " + binPath + " start= auto", out output);
            else Tool(Sys("sc.exe"), "create " + AgentInfo.ServiceName + " binPath= " + binPath + " start= auto DisplayName= \"" + AgentInfo.ServiceDisplayName + "\"", out output);
            Tool(Sys("sc.exe"), "description " + AgentInfo.ServiceName + " \"Inventario, monitoramento e suporte remoto do Nexus ITAM.\"");
            Tool(Sys("sc.exe"), "failure " + AgentInfo.ServiceName + " reset= 86400 actions= restart/60000/restart/60000/restart/300000");
            int started = Tool(Sys("sc.exe"), "start " + AgentInfo.ServiceName, out output);
            AgentLog.Write("Servico {0}: {1}", AgentInfo.ServiceName, started == 0 ? "iniciado" : Http.Brief(output));

            // Coleta agendada antiga (2.x): o servico assume.
            Tool(Sys("schtasks.exe"), "/Delete /TN " + AgentInfo.LegacyTaskName + " /F");

            try
            {
                using (RegistryKey run = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Run", true))
                {
                    if (run != null) run.SetValue(AgentInfo.RunValueName, "\"" + target + "\" --tray");
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Inicializacao automatica da bandeja falhou: {0}", ex.Message);
            }

            CreateShortcut(target);
            ProtocolRegistrar.RegisterMachine(target);
            ProtocolRegistrar.RegisterUser(target);

            // Abre a bandeja SEM privilegios de administrador na sessao atual.
            if (launchTray && Environment.UserInteractive && !WindowsIdentity.GetCurrent().IsSystem)
            {
                try { Process.Start(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"), "\"" + target + "\""); } catch { }
            }
            AgentLog.Write("Instalacao {0} concluida.", AgentInfo.Version);
            return 0;
        }

        private static void CreateShortcut(string target)
        {
            try
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory);
                if (string.IsNullOrEmpty(desktop)) return;
                try { File.Delete(Path.Combine(desktop, AgentInfo.LegacyShortcutName)); } catch { }
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                object shell = Activator.CreateInstance(shellType);
                object link = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { Path.Combine(desktop, AgentInfo.ShortcutName) });
                Type linkType = link.GetType();
                linkType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, link, new object[] { target });
                linkType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, link, new object[] { Path.GetDirectoryName(target) });
                linkType.InvokeMember("Description", BindingFlags.SetProperty, null, link, new object[] { "ID de acesso remoto e pedido de suporte a TI" });
                linkType.InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
            }
            catch (Exception ex)
            {
                AgentLog.Write("Atalho nao criado: {0}", ex.Message);
            }
        }

        internal static bool StopServiceAndWait(int timeoutMs)
        {
            try
            {
                using (ServiceController sc = new ServiceController(AgentInfo.ServiceName))
                {
                    if (sc.Status != ServiceControllerStatus.Stopped && sc.Status != ServiceControllerStatus.StopPending) sc.Stop();
                    sc.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromMilliseconds(timeoutMs));
                    return true;
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Parar servico: {0}", ex.Message);
                return false;
            }
        }

        internal static bool StartServiceAndWait(int timeoutMs)
        {
            try
            {
                using (ServiceController sc = new ServiceController(AgentInfo.ServiceName))
                {
                    if (sc.Status != ServiceControllerStatus.Running && sc.Status != ServiceControllerStatus.StartPending) sc.Start();
                    sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromMilliseconds(timeoutMs));
                    sc.Refresh();
                    return sc.Status == ServiceControllerStatus.Running;
                }
            }
            catch (Exception ex)
            {
                AgentLog.Write("Iniciar servico: {0}", ex.Message);
                return false;
            }
        }

        internal static void KillOthers()
        {
            int self = Process.GetCurrentProcess().Id;
            foreach (Process p in Process.GetProcessesByName("NexusAgent"))
            {
                using (p)
                {
                    if (p.Id == self) continue;
                    try { p.Kill(); } catch { }
                }
            }
        }

        public static int Uninstall(AgentConfig cfg)
        {
            if (!IsAdmin()) return 2;
            AgentPaths.DataDir = AgentPaths.MachineDir;
            VaultEngine.WaitForUsersToDisconnect();
            DeviceCredential cred = DeviceCredential.Load(AgentPaths.CredentialFile);
            if (cred != null)
            {
                // A maquina sai da empresa: some do console como "removido" e perde o acesso.
                CloudClient cloud = new CloudClient(cfg, cred);
                Dictionary<string, object> f = new Dictionary<string, object>();
                f["tenantId"] = cred.tenantId;
                f["deviceKey"] = cred.deviceKey;
                f["status"] = "uninstalled";
                f["updatedAt"] = cloud.ServerNowUtc;
                int status;
                cloud.Patch("agentDevices", cred.tenantId + "_" + cred.deviceKey, f, new string[] { "tenantId", "deviceKey", "status", "updatedAt", "screenFrame" }, new string[] { "status" }, 10000, out status);
                cloud.Delete("agentEnrollments", cred.uid, out status);
                AgentLog.Write("Matricula removida ({0}).", status);
            }
            Tool(Sys("sc.exe"), "stop " + AgentInfo.ServiceName);
            Thread.Sleep(2000);
            Tool(Sys("sc.exe"), "delete " + AgentInfo.ServiceName);
            Tool(Sys("schtasks.exe"), "/Delete /TN " + AgentInfo.LegacyTaskName + " /F");
            try
            {
                using (RegistryKey run = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Run", true))
                {
                    if (run != null) run.DeleteValue(AgentInfo.RunValueName, false);
                }
            }
            catch { }
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory);
            foreach (string name in new string[] { AgentInfo.ShortcutName, AgentInfo.LegacyShortcutName })
            {
                try { File.Delete(Path.Combine(desktop, name)); } catch { }
            }
            AccessPolicyEnforcer.RemoveAll();
            ProtocolRegistrar.Unregister();
            KillOthers();
            // O executavel em uso so sai depois que este processo termina.
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(Sys("cmd.exe"), "/c ping 127.0.0.1 -n 4 > nul & rd /s /q \"" + AgentPaths.MachineDir + "\"");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                Process.Start(psi);
            }
            catch { }
            return 0;
        }
    }

    // -------------------------------------------------------------------------
    // Servico do Windows
    // -------------------------------------------------------------------------
    internal class AgentService : ServiceBase
    {
        private AgentEngine _engine;

        public AgentService()
        {
            ServiceName = AgentInfo.ServiceName;
            CanStop = true;
            CanShutdown = true;
        }

        protected override void OnStart(string[] args)
        {
            AgentPaths.DataDir = AgentPaths.MachineDir;
            _engine = new AgentEngine(true, AgentConfig.Load(null).HardenForService(), null);
            _engine.Start();
        }

        protected override void OnStop()
        {
            if (_engine != null) _engine.Stop();
        }

        protected override void OnShutdown()
        {
            OnStop();
        }
    }

    // -------------------------------------------------------------------------
    // Interface (bandeja e aplicativo desktop DPI-aware)
    // -------------------------------------------------------------------------
    internal sealed class CardPanel : Panel
    {
        public Color BorderColor = Ui.Border;
        public CardPanel()
        {
            DoubleBuffered = true;
            BackColor = Color.White;
        }
        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using (Pen p = new Pen(BorderColor, 1f))
            {
                e.Graphics.DrawRectangle(p, 0, 0, Width - 1, Height - 1);
            }
        }
    }

    internal static class Ui
    {
        public static readonly Color Ink = Color.FromArgb(15, 23, 42);
        public static readonly Color Slate = Color.FromArgb(51, 65, 85);
        public static readonly Color Muted = Color.FromArgb(100, 116, 139);
        public static readonly Color Canvas = Color.FromArgb(241, 245, 249);
        public static readonly Color Border = Color.FromArgb(226, 232, 240);
        public static readonly Color Brand = Color.FromArgb(37, 99, 235);
        public static readonly Color BrandSoft = Color.FromArgb(239, 246, 255);
        public static readonly Color BrandDark = Color.FromArgb(29, 78, 216);
        public static readonly Color Green = Color.FromArgb(16, 185, 129);
        public static readonly Color GreenText = Color.FromArgb(5, 150, 105);
        public static readonly Color GreenSoft = Color.FromArgb(236, 253, 245);
        public static readonly Color Amber = Color.FromArgb(245, 158, 11);
        public static readonly Color AmberText = Color.FromArgb(180, 83, 9);
        public static readonly Color AmberSoft = Color.FromArgb(255, 251, 235);
        public static readonly Color Red = Color.FromArgb(239, 68, 68);
        public static readonly Color RedText = Color.FromArgb(185, 28, 28);
        public static readonly Color RedSoft = Color.FromArgb(254, 242, 242);
        public static readonly Color Purple = Color.FromArgb(124, 58, 237);
        public static readonly Color Line = Color.FromArgb(203, 213, 225);

        private static float _dpiScale;

        public static float DpiScale
        {
            get
            {
                if (_dpiScale <= 0f)
                {
                    try
                    {
                        using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
                        {
                            _dpiScale = Math.Max(1.0f, Math.Min(2.5f, g.DpiX / 96f));
                        }
                    }
                    catch
                    {
                        _dpiScale = 1.0f;
                    }
                }
                return _dpiScale;
            }
        }

        public static int S(int px)
        {
            return (int)Math.Round(px * DpiScale);
        }

        public static Size Sz(int w, int h)
        {
            return new Size(S(w), S(h));
        }

        public static Point Pt(int x, int y)
        {
            return new Point(S(x), S(y));
        }

        public static CardPanel Card(int x, int y, int w, int h)
        {
            CardPanel p = new CardPanel();
            p.Location = Pt(x, y);
            p.Size = Sz(w, h);
            return p;
        }

        public static Button Flat(string text, Color back, Color fore, int x, int y, int w, int h, bool bold)
        {
            Button b = new Button();
            b.Text = text;
            b.Font = new Font("Segoe UI", 9f, bold ? FontStyle.Bold : FontStyle.Regular);
            b.BackColor = back;
            b.ForeColor = fore;
            b.UseVisualStyleBackColor = false;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderColor = back == Color.White ? Line : back;
            b.FlatAppearance.BorderSize = back == Color.White ? 1 : 0;
            b.Location = Pt(x, y);
            b.Size = Sz(w, h);
            b.Cursor = Cursors.Hand;
            b.TextAlign = ContentAlignment.MiddleCenter;
            return b;
        }

        public static Label Text(string text, float size, bool bold, Color color, int x, int y)
        {
            Label l = new Label();
            l.Text = text;
            l.Font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular);
            l.ForeColor = color;
            l.Location = Pt(x, y);
            l.AutoSize = true;
            return l;
        }

        public static Label BoxText(string text, float size, bool bold, Color color, int x, int y, int w, int h, ContentAlignment align)
        {
            Label l = new Label();
            l.Text = text;
            l.Font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular);
            l.ForeColor = color;
            l.Location = Pt(x, y);
            l.Size = Sz(w, h);
            l.TextAlign = align;
            l.AutoEllipsis = true;
            return l;
        }

        public static Color MetricColor(int pct, Color normal)
        {
            if (pct >= 90) return Red;
            if (pct >= 80) return Amber;
            return normal;
        }

        public static string FormatPolicyPt(string mode)
        {
            if (mode == "unattended") return "Acesso gerenciado pela TI";
            if (mode == "disabled") return "Acesso remoto desativado";
            return "Com seu consentimento";
        }

        public const string PrivacyText =
            "O que o Agente Nexus ITAM coleta neste computador:\r\n\r\n" +
            "- Inventário do equipamento: fabricante, modelo, número de série, processador, memória, discos, " +
            "monitores, rede, sistema operacional, programas instalados, antivírus, firewall e criptografia.\r\n" +
            "- Uso de recursos: CPU, memória, disco e os processos que mais consomem memória.\r\n" +
            "- O nome do usuário conectado, para vincular o equipamento ao responsável.\r\n\r\n" +
            "O que ele NÃO faz:\r\n" +
            "- Não lê seus arquivos pessoais, e-mails, conversas ou histórico de navegação.\r\n" +
            "- Na edição sincronizada do Nexus Vault (Excel/Word/apps), o agente acessa EXCLUSIVAMENTE o arquivo que você clicou para abrir pelo portal corporativo.\r\n" +
            "- Na pasta do Nexus Vault, se você a conectar, só o que está dentro dela vai para o cofre. A TI vê a situação e as quantidades, nunca os nomes dos arquivos.\r\n" +
            "- Não grava sua tela. A tela só é transmitida durante uma sessão de suporte remoto, " +
            "com aviso fixo no topo da tela; você pode encerrar a sessão a qualquer momento.\r\n\r\n" +
            "Os dados pertencem à empresa onde você trabalha, que define quem da equipe de TI pode acessá-los. " +
            "Dúvidas sobre seus dados: fale com a TI ou com o encarregado de dados (DPO) da empresa.";
    }

    public class ConsentDialog : Form
    {
        private readonly Label _timer;
        private int _seconds = 30;

        public ConsentDialog(string operatorName)
        {
            Text = "NexusDesk - Pedido de acesso remoto (Nexus ITAM)";
            AutoScaleMode = AutoScaleMode.None;
            ClientSize = Ui.Sz(480, 236);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            MinimizeBox = false;
            TopMost = true;
            ShowInTaskbar = true;
            BackColor = Ui.Ink;
            ForeColor = Color.White;

            Label title = Ui.Text("A equipe de TI pede acesso a esta tela", 13f, true, Color.FromArgb(56, 189, 248), 24, 18);
            Label body = Ui.BoxText(
                string.Format("{0} quer ver e controlar sua tela para prestar suporte. Enquanto a sessão durar, " +
                "um aviso fica no topo da tela e você pode encerrar a qualquer momento.", operatorName),
                9.5f, false, Color.FromArgb(203, 213, 225), 24, 54, 432, 62, ContentAlignment.TopLeft);

            _timer = Ui.Text("Recusa automática em 30 s", 9f, true, Color.FromArgb(251, 191, 36), 24, 126);

            Button allow = Ui.Flat("Permitir acesso", Ui.Green, Color.White, 24, 168, 210, 42, true);
            allow.Click += delegate { DialogResult = DialogResult.OK; Close(); };
            Button deny = Ui.Flat("Recusar", Ui.Red, Color.White, 246, 168, 210, 42, true);
            deny.Click += delegate { DialogResult = DialogResult.Cancel; Close(); };

            Controls.AddRange(new Control[] { title, body, _timer, allow, deny });
            AcceptButton = deny;
            CancelButton = deny;
            ActiveControl = deny;

            System.Windows.Forms.Timer countdown = new System.Windows.Forms.Timer();
            countdown.Interval = 1000;
            countdown.Tick += delegate
            {
                _seconds--;
                if (_seconds <= 0)
                {
                    countdown.Stop();
                    DialogResult = DialogResult.Cancel;
                    Close();
                }
                else
                {
                    _timer.Text = string.Format("Recusa automática em {0} s", _seconds);
                }
            };
            countdown.Start();
        }
    }

    /// <summary>Faixa fixa no topo da tela durante a sessao remota.</summary>
    public class SessionIndicator : Form
    {
        private readonly Label _label;

        public SessionIndicator(Action onEnd)
        {
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(126, 34, 206);
            Size = Ui.Sz(540, 42);
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(area.Left + (area.Width - Width) / 2, area.Top);

            _label = Ui.BoxText("", 9.5f, true, Color.White, 14, 9, 372, 24, ContentAlignment.MiddleLeft);
            Button end = Ui.Flat("Encerrar acesso", Ui.Red, Color.White, 394, 6, 136, 30, true);
            end.Click += delegate { onEnd(); };
            Controls.Add(_label);
            Controls.Add(end);
        }

        public void SetOperator(string name)
        {
            _label.Text = "NexusDesk ativo: " + name;
        }

        protected override bool ShowWithoutActivation { get { return true; } }
    }

    public class SupportDialog : Form
    {
        public string Issue { get; private set; }
        public string Priority { get; private set; }

        public SupportDialog()
        {
            Text = "Pedir suporte à TI - Nexus ITAM";
            AutoScaleMode = AutoScaleMode.None;
            ClientSize = Ui.Sz(460, 294);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Color.White;

            Label title = Ui.Text("Como a TI pode ajudar?", 11.5f, true, Ui.Ink, 20, 18);
            Label prioLabel = Ui.Text("Urgência:", 9f, true, Ui.Ink, 20, 54);
            ComboBox prio = new ComboBox();
            prio.DropDownStyle = ComboBoxStyle.DropDownList;
            prio.Font = new Font("Segoe UI", 9.5f);
            prio.Items.AddRange(new object[] { "Normal", "Alta - Trabalho impactado", "Crítica - Computador parado" });
            prio.SelectedIndex = 0;
            prio.Location = Ui.Pt(20, 76);
            prio.Size = Ui.Sz(420, 30);
            Label msgLabel = Ui.Text("Descreva o problema:", 9f, true, Ui.Ink, 20, 116);
            TextBox msg = new TextBox();
            msg.Multiline = true;
            msg.MaxLength = 1000;
            msg.Font = new Font("Segoe UI", 9.5f);
            msg.Location = Ui.Pt(20, 138);
            msg.Size = Ui.Sz(420, 86);

            Button send = Ui.Flat("Enviar para a TI", Ui.Brand, Color.White, 20, 238, 280, 38, true);
            send.Click += delegate
            {
                if (msg.Text.Trim().Length == 0)
                {
                    MessageBox.Show(this, "Descreva o problema para a equipe de TI.", "Nexus ITAM", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                Issue = msg.Text.Trim();
                Priority = Convert.ToString(prio.SelectedItem, CultureInfo.InvariantCulture);
                DialogResult = DialogResult.OK;
                Close();
            };
            Button cancel = Ui.Flat("Cancelar", Color.White, Ui.Ink, 310, 238, 130, 38, false);
            cancel.Click += delegate { DialogResult = DialogResult.Cancel; Close(); };
            Controls.AddRange(new Control[] { title, prioLabel, prio, msgLabel, msg, send, cancel });
        }
    }

    /// <summary>Primeiro uso do executavel avulso: dados da empresa para instalar.</summary>
    public class SetupDialog : Form
    {
        public string TenantId { get; private set; }
        public string Token { get; private set; }

        public SetupDialog(AgentConfig current)
        {
            Text = "Conectar este computador - Nexus ITAM";
            AutoScaleMode = AutoScaleMode.None;
            ClientSize = Ui.Sz(480, 264);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Color.White;

            Label intro = Ui.BoxText(
                "Copie o ID da empresa e o token em Agente ITAM > Instalar, no painel web. " +
                "A instalação pede permissão de administrador.",
                9f, false, Ui.Muted, 20, 14, 440, 38, ContentAlignment.TopLeft);
            Label l1 = Ui.Text("ID da empresa", 9f, true, Ui.Ink, 20, 60);
            TextBox tenant = new TextBox { Text = current.tenantId, Font = new Font("Consolas", 10f), Location = Ui.Pt(20, 82), Size = Ui.Sz(440, 28) };
            Label l2 = Ui.Text("Token do agente", 9f, true, Ui.Ink, 20, 120);
            TextBox token = new TextBox { Text = current.agentToken, Font = new Font("Consolas", 10f), Location = Ui.Pt(20, 142), Size = Ui.Sz(440, 28), UseSystemPasswordChar = true };

            Button ok = Ui.Flat("Instalar e conectar", Ui.Green, Color.White, 20, 196, 288, 40, true);
            ok.Click += delegate
            {
                if (tenant.Text.Trim().Length == 0 || token.Text.Trim().Length == 0)
                {
                    MessageBox.Show(this, "Informe o ID da empresa e o token do agente.", "Nexus ITAM", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                TenantId = tenant.Text.Trim();
                Token = token.Text.Trim();
                DialogResult = DialogResult.OK;
                Close();
            };
            Button cancel = Ui.Flat("Cancelar", Color.White, Ui.Ink, 318, 196, 142, 40, false);
            cancel.Click += delegate { DialogResult = DialogResult.Cancel; Close(); };
            Controls.AddRange(new Control[] { intro, l1, tenant, l2, token, ok, cancel });
        }
    }

    // -------------------------------------------------------------------------
    // Pasta do Nexus Vault: textos, icones e janelas
    // -------------------------------------------------------------------------
    internal static class VaultFolderText
    {
        public const string UnavailableHint =
            "O componente da pasta do Nexus Vault ainda não está neste computador.\r\n\r\n" +
            "Ele chega sozinho com a atualização do agente. Se continuar assim amanhã, fale com a TI.";

        public static string PortalItemUrl(string nodeId, bool history)
        {
            return AgentInfo.PortalUrl + "/?tab=cloud&item=" + Uri.EscapeDataString(nodeId) + (history ? "&ver=versoes" : "");
        }

        public static string Headline(VaultFolderStatus s)
        {
            switch (s.State)
            {
                case "busy": return s.BusyText;
                case "blocked": return "Desativado pela TI";
                case "unauthorized": return "Não autorizado pela TI";
                case "unavailable": return "Componente a caminho";
                case "disconnected": return "Nenhuma pasta conectada";
                case "starting": return "Preparando…";
                case "up_to_date": return "Tudo em dia";
                case "syncing":
                    int n = Math.Max(s.Uploads + s.Downloads + s.Queued, 1);
                    return n > 1 ? "Sincronizando " + n + " itens" : "Sincronizando";
                case "paused":
                    if (s.PauseReason == "metered") return "Pausado: rede limitada";
                    if (s.PauseReason == "battery_saver") return "Pausado: economia de bateria";
                    return s.PausedUntil.HasValue ? "Pausado até " + Clock(s.PausedUntil.Value) : "Pausado";
                case "offline": return "Sem conexão";
                case "attention":
                    if (s.IssueCount == 0) return "Tentando de novo";
                    return s.IssueCount == 1 ? "1 item precisa de atenção" : s.IssueCount + " itens precisam de atenção";
                case "revoked": return "Acesso encerrado";
                case "folder_missing": return "A pasta saiu do lugar";
                default: return "Reiniciando…";
            }
        }

        public static string Detail(VaultFolderStatus s)
        {
            switch (s.State)
            {
                case "busy": return "Isso pode levar alguns instantes.";
                case "blocked": return "A política deste computador não permite a pasta do Nexus Vault.";
                case "unauthorized": return "Somente notebooks autorizados no console podem acessar o Nexus Vault. Solicite liberação à TI.";
                case "unavailable": return "Ele chega sozinho com a atualização do agente.";
                case "disconnected": return "Conecte pelo portal para ver os arquivos da empresa no Explorer.";
                case "starting": return "Conferindo a pasta com o cofre.";
                case "up_to_date":
                    return s.LastSync.HasValue ? "Última conferência: " + Ago(s.LastSync.Value) : "";
                case "syncing":
                    if (s.CurrentFile.Length == 0) return "Conferindo as mudanças.";
                    string name = Path.GetFileName(s.CurrentFile);
                    return (s.Uploads > 0 ? "Enviando " : "Baixando ") + name +
                        (s.BytesTotal > 0 ? " · " + Bytes(s.BytesDone) + " de " + Bytes(s.BytesTotal) : "");
                case "paused":
                    if (s.PauseReason == "metered") return "Para não gastar seus dados. Retomar sincroniza mesmo assim.";
                    if (s.PauseReason == "battery_saver") return "Volta quando a economia de bateria for desligada. Retomar sincroniza agora.";
                    return "Os arquivos continuam abrindo. As mudanças sobem quando você retomar.";
                case "offline": return "Pode continuar trabalhando: tudo sobe quando a conexão voltar.";
                case "attention": return s.IssueCount > 0 ? "Veja abaixo o que falta em cada um." : s.Error;
                case "revoked": return "Este computador foi desconectado do cofre. O que já estava baixado continua na pasta.";
                case "folder_missing": return "Ela foi apagada, movida ou o disco está desconectado. Nada foi excluído do cofre.";
                default: return "";
            }
        }

        public static Color Tone(VaultFolderStatus s)
        {
            switch (s.State)
            {
                case "up_to_date": return Ui.Green;
                case "busy":
                case "starting":
                case "syncing": return Ui.Brand;
                case "attention": return Ui.Amber;
                case "revoked":
                case "folder_missing": return Ui.Red;
                default: return Color.FromArgb(148, 163, 184);
            }
        }

        public static string Activity(VaultFolderEntry e)
        {
            switch (e.Kind)
            {
                case "uploaded": return "Enviado";
                case "updated": return "Nova versão enviada";
                case "downloaded": return "Baixado";
                case "deleted": return "Movido para a lixeira do cofre";
                case "renamed": return "Renomeado ou movido";
                case "received": return "Recebido do cofre";
                case "removed": return "Saiu do cofre";
                case "conflict": return "Editado nos dois lados: as duas versões foram mantidas";
                default: return "Sincronizado";
            }
        }

        public static string Ago(DateTime local)
        {
            double minutes = (DateTime.Now - local).TotalMinutes;
            if (minutes < 1) return "agora mesmo";
            if (minutes < 60) return "há " + (int)minutes + " min";
            return Clock(local);
        }

        public static string Clock(DateTime local)
        {
            if (local.Date == DateTime.Now.Date) return local.ToString("HH:mm", CultureInfo.InvariantCulture);
            return local.ToString("dd/MM 'às' HH:mm", CultureInfo.InvariantCulture);
        }

        public static string Bytes(long value)
        {
            string[] units = { "B", "KB", "MB", "GB", "TB" };
            double v = value;
            int u = 0;
            while (v >= 1000 && u < units.Length - 1) { v /= 1024; u++; }
            return v.ToString(u == 0 || v >= 100 ? "0" : "0.#", CultureInfo.GetCultureInfo("pt-BR")) + " " + units[u];
        }

        public static string Storage(VaultFolderStatus s)
        {
            return s.QuotaBytes > 0 ? Bytes(s.UsedBytes) + " de " + Bytes(s.QuotaBytes) + " usados no cofre" : "";
        }
    }

    /// <summary>Desenhos da nuvem e dos sinais, em qualquer tamanho.</summary>
    internal static class VaultGlyph
    {
        public static void Cloud(Graphics g, RectangleF box, Color color)
        {
            float w = box.Width, x = box.X, y = box.Y + (box.Height - 0.68f * w) / 2f;
            using (GraphicsPath path = new GraphicsPath(FillMode.Winding))
            using (SolidBrush brush = new SolidBrush(color))
            {
                path.AddEllipse(x, y + 0.27f * w, 0.41f * w, 0.41f * w);
                path.AddEllipse(x + 0.19f * w, y, 0.53f * w, 0.53f * w);
                path.AddEllipse(x + 0.55f * w, y + 0.23f * w, 0.45f * w, 0.45f * w);
                path.AddRectangle(new RectangleF(x + 0.20f * w, y + 0.36f * w, 0.58f * w, 0.32f * w));
                g.FillPath(brush, path);
            }
        }

        /// <summary>check, sync, pause, alert, cross, minus, up, down ou move.</summary>
        public static void Sign(Graphics g, RectangleF box, string sign, Color color)
        {
            float w = box.Width, x = box.X, y = box.Y;
            using (Pen pen = new Pen(color, Math.Max(1.2f, w * 0.13f)))
            using (SolidBrush brush = new SolidBrush(color))
            {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                pen.LineJoin = LineJoin.Round;
                switch (sign)
                {
                    case "check":
                        g.DrawLines(pen, new PointF[] { P(x, y, w, 0.24f, 0.53f), P(x, y, w, 0.43f, 0.71f), P(x, y, w, 0.77f, 0.32f) });
                        break;
                    case "sync":
                        g.DrawArc(pen, x + 0.22f * w, y + 0.22f * w, 0.56f * w, 0.56f * w, 195, 130);
                        g.DrawArc(pen, x + 0.22f * w, y + 0.22f * w, 0.56f * w, 0.56f * w, 15, 130);
                        g.FillPolygon(brush, new PointF[] { P(x, y, w, 0.86f, 0.24f), P(x, y, w, 0.84f, 0.52f), P(x, y, w, 0.60f, 0.40f) });
                        g.FillPolygon(brush, new PointF[] { P(x, y, w, 0.14f, 0.76f), P(x, y, w, 0.16f, 0.48f), P(x, y, w, 0.40f, 0.60f) });
                        break;
                    case "pause":
                        g.DrawLine(pen, P(x, y, w, 0.38f, 0.30f), P(x, y, w, 0.38f, 0.70f));
                        g.DrawLine(pen, P(x, y, w, 0.62f, 0.30f), P(x, y, w, 0.62f, 0.70f));
                        break;
                    case "alert":
                        g.DrawLine(pen, P(x, y, w, 0.5f, 0.25f), P(x, y, w, 0.5f, 0.54f));
                        g.FillEllipse(brush, x + 0.42f * w, y + 0.67f * w, 0.16f * w, 0.16f * w);
                        break;
                    case "cross":
                        g.DrawLine(pen, P(x, y, w, 0.32f, 0.32f), P(x, y, w, 0.68f, 0.68f));
                        g.DrawLine(pen, P(x, y, w, 0.68f, 0.32f), P(x, y, w, 0.32f, 0.68f));
                        break;
                    case "up":
                    case "down":
                        bool up = sign == "up";
                        g.DrawLine(pen, P(x, y, w, 0.5f, 0.26f), P(x, y, w, 0.5f, 0.74f));
                        g.DrawLines(pen, up
                            ? new PointF[] { P(x, y, w, 0.30f, 0.46f), P(x, y, w, 0.5f, 0.26f), P(x, y, w, 0.70f, 0.46f) }
                            : new PointF[] { P(x, y, w, 0.30f, 0.54f), P(x, y, w, 0.5f, 0.74f), P(x, y, w, 0.70f, 0.54f) });
                        break;
                    case "minus":
                        g.DrawLine(pen, P(x, y, w, 0.28f, 0.5f), P(x, y, w, 0.72f, 0.5f));
                        break;
                    case "move":
                        g.DrawLine(pen, P(x, y, w, 0.24f, 0.5f), P(x, y, w, 0.74f, 0.5f));
                        g.DrawLines(pen, new PointF[] { P(x, y, w, 0.54f, 0.30f), P(x, y, w, 0.74f, 0.5f), P(x, y, w, 0.54f, 0.70f) });
                        break;
                }
            }
        }

        private static PointF P(float x, float y, float w, float px, float py)
        {
            return new PointF(x + px * w, y + py * w);
        }

        public static void Badge(Graphics g, RectangleF box, Color back, string sign)
        {
            using (SolidBrush b = new SolidBrush(back)) g.FillEllipse(b, box);
            Sign(g, box, sign, Color.White);
        }

        public static string SignFor(VaultFolderStatus s)
        {
            switch (s.State)
            {
                case "up_to_date": return "check";
                case "busy":
                case "starting":
                case "syncing": return "sync";
                case "paused": return "pause";
                case "attention": return "alert";
                case "revoked":
                case "folder_missing":
                case "offline":
                case "unauthorized":
                case "blocked": return "cross";
                default: return "minus";
            }
        }

        /// <summary>Icone da bandeja: nuvem azul quando ha conexao, cinza quando parado, com o sinal da situacao.</summary>
        public static Bitmap Tray(VaultFolderStatus s, int size)
        {
            bool alive = s.State == "up_to_date" || s.State == "syncing" || s.State == "attention" || s.State == "starting" || s.State == "busy";
            Bitmap bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                bool plain = s.State == "up_to_date";
                Cloud(g, plain ? new RectangleF(0, 0, size, size) : new RectangleF(0, 0, size * 0.88f, size * 0.70f), alive ? Color.FromArgb(59, 130, 246) : Color.FromArgb(148, 163, 184));
                if (!plain)
                {
                    float d = size * 0.62f;
                    RectangleF badge = new RectangleF(size - d, size - d, d, d);
                    g.CompositingMode = CompositingMode.SourceCopy; // recorta a nuvem em volta do sinal
                    using (SolidBrush clear = new SolidBrush(Color.Transparent))
                    {
                        float m = Math.Max(1f, size * 0.05f);
                        g.FillEllipse(clear, badge.X - m, badge.Y - m, d + 2 * m, d + 2 * m);
                    }
                    g.CompositingMode = CompositingMode.SourceOver;
                    Badge(g, badge, VaultFolderText.Tone(s), SignFor(s));
                }
            }
            return bmp;
        }
    }

    /// <summary>Janela pequena ao lado do relogio: situacao, itens com problema e atividade recente.</summary>
    internal sealed class VaultFlyout : Form
    {
        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        private const int W = 372;
        private const int H = 528;

        private readonly VaultFolderManager _folder;
        private readonly Panel _statusPanel;
        private readonly Label _owner;
        private readonly Label _headline;
        private readonly Label _detail;
        private readonly ListBox _list;
        private readonly Label _empty;
        private readonly Label _storage;
        private readonly Panel _footer;
        private readonly Button _open;
        private readonly Button _online;
        private readonly Button _action;
        private readonly ToolTip _tips = new ToolTip();
        private VaultFolderStatus _status = new VaultFolderStatus();
        private string _listKey = "";

        public DateTime HiddenAtUtc = DateTime.MinValue;

        public VaultFlyout(VaultFolderManager folder, Action<Control, Point> showMenu, Action openPortal, Action<VaultFolderStatus, Control> primary)
        {
            _folder = folder;
            Text = "Nexus Vault";
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            KeyPreview = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.White;
            ClientSize = Ui.Sz(W, H);

            Panel header = new Panel { Location = Point.Empty, Size = Ui.Sz(W, 64), BackColor = Ui.Ink };
            header.Paint += delegate(object sender, PaintEventArgs e)
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                VaultGlyph.Cloud(e.Graphics, new RectangleF(Ui.S(18), Ui.S(17), Ui.S(30), Ui.S(30)), Color.FromArgb(96, 165, 250));
            };
            Label title = Ui.BoxText("Nexus Vault", 10.5f, true, Color.White, 60, 11, 240, 22, ContentAlignment.MiddleLeft);
            _owner = Ui.BoxText("", 8.5f, false, Color.FromArgb(148, 163, 184), 60, 33, 250, 18, ContentAlignment.MiddleLeft);
            Button more = Ui.Flat("•••", Ui.Ink, Color.FromArgb(203, 213, 225), 322, 16, 36, 32, true);
            more.AccessibleName = "Mais opções";
            more.FlatAppearance.MouseOverBackColor = Color.FromArgb(30, 41, 59);
            more.Click += delegate { showMenu(more, new Point(0, more.Height)); };
            header.Controls.AddRange(new Control[] { title, _owner, more });

            _statusPanel = new Panel { Location = Ui.Pt(0, 64), Size = Ui.Sz(W, 84), BackColor = Color.White };
            _statusPanel.Paint += PaintStatus;
            _headline = Ui.BoxText("", 11f, true, Ui.Ink, 66, 13, 290, 24, ContentAlignment.MiddleLeft);
            _detail = Ui.BoxText("", 8.5f, false, Ui.Muted, 66, 37, 290, 36, ContentAlignment.TopLeft);
            _statusPanel.Controls.AddRange(new Control[] { _headline, _detail });

            _list = new ListBox
            {
                Location = Ui.Pt(8, 156),
                Size = Ui.Sz(W - 16, 282),
                BorderStyle = BorderStyle.None,
                DrawMode = DrawMode.OwnerDrawVariable,
                IntegralHeight = false,
                BackColor = Color.White,
                AccessibleName = "Atividade recente"
            };
            _list.MeasureItem += delegate(object sender, MeasureItemEventArgs e)
            {
                e.ItemHeight = Ui.S(((Row)_list.Items[e.Index]).Issue ? 62 : 47);
            };
            _list.DrawItem += PaintItem;
            _list.MouseClick += delegate(object sender, MouseEventArgs e)
            {
                int i = _list.IndexFromPoint(e.Location);
                if (e.Button == MouseButtons.Left && i >= 0 && _list.GetItemRectangle(i).Contains(e.Location)) RevealItem(i);
            };
            _list.KeyDown += delegate(object sender, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Enter && _list.SelectedIndex >= 0) RevealItem(_list.SelectedIndex);
            };
            _empty = Ui.BoxText("Nada por aqui ainda.\r\nO que você salvar na pasta aparece nesta lista.", 9f, false, Ui.Muted, 24, 262, W - 48, 48, ContentAlignment.MiddleCenter);

            _storage = Ui.BoxText("", 8f, false, Ui.Muted, 20, 442, W - 40, 20, ContentAlignment.MiddleLeft);

            _footer = new Panel { Location = Ui.Pt(0, 466), Size = Ui.Sz(W, 62), BackColor = Color.FromArgb(248, 250, 252) };
            _footer.Paint += delegate(object sender, PaintEventArgs e)
            {
                using (Pen p = new Pen(Ui.Border)) e.Graphics.DrawLine(p, 0, 0, _footer.Width, 0);
            };
            _open = Ui.Flat("Abrir pasta", Ui.Brand, Color.White, 16, 13, 110, 36, true);
            _open.Click += delegate { HideNow(); _folder.OpenFolder(); };
            _online = Ui.Flat("Ver no portal", Color.White, Ui.Ink, 134, 13, 110, 36, false);
            _online.Click += delegate { HideNow(); openPortal(); };
            _action = Ui.Flat("Pausar", Color.White, Ui.Ink, 252, 13, 104, 36, false);
            _action.Click += delegate { primary(_status, _action); };
            _footer.Controls.AddRange(new Control[] { _open, _online, _action });

            Controls.AddRange(new Control[] { header, _statusPanel, _empty, _list, _storage, _footer });

            System.Windows.Forms.Timer clock = new System.Windows.Forms.Timer();
            clock.Interval = 30000; // "ha 2 min"
            clock.Tick += delegate { if (Visible) Render(); };
            clock.Start();
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ClassStyle |= 0x00020000; // CS_DROPSHADOW
                cp.ExStyle |= 0x00000080;    // WS_EX_TOOLWINDOW: fora do Alt+Tab
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            int round = 2; // cantos arredondados no Windows 11; nos anteriores a chamada e ignorada
            try { DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int)); } catch { }
        }

        protected override void OnDeactivate(EventArgs e)
        {
            base.OnDeactivate(e);
            HideNow();
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (e.KeyCode == Keys.Escape) HideNow();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideNow();
            }
            base.OnFormClosing(e);
        }

        private void HideNow()
        {
            if (!Visible) return;
            HiddenAtUtc = DateTime.UtcNow;
            Hide();
        }

        /// <summary>Mostra no canto da barra de tarefas, na tela onde esta o ponteiro.</summary>
        public void ShowNear(Point cursor)
        {
            Rectangle area = Screen.FromPoint(cursor).WorkingArea;
            int margin = Ui.S(12);
            int x = Math.Min(cursor.X - Width / 2, area.Right - Width - margin);
            int y = cursor.Y < area.Top + area.Height / 2 ? area.Top + margin : area.Bottom - Height - margin;
            Location = new Point(Math.Max(x, area.Left + margin), Math.Max(y, area.Top));
            Render();
            Show();
            Activate();
            _open.Focus();
        }

        public void Follow(VaultFolderStatus s)
        {
            _status = s;
            if (Visible) Render();
        }

        private void Render()
        {
            VaultFolderStatus s = _status;
            _owner.Text = s.Owner;
            _headline.Text = VaultFolderText.Headline(s);
            _detail.Text = VaultFolderText.Detail(s);
            _tips.SetToolTip(_detail, _detail.Text);
            _storage.Text = VaultFolderText.Storage(s);
            _open.Enabled = s.Connected;
            string action = s.State == "paused" ? "Retomar"
                : s.State == "revoked" ? "Reconectar"
                : s.State == "folder_missing" ? "Recriar"
                : "Pausar";
            _action.Text = action;
            _action.Enabled = s.Live || s.State == "revoked";
            _statusPanel.Invalidate();

            // Problemas primeiro, depois o que aconteceu
            StringBuilder key = new StringBuilder();
            foreach (VaultFolderEntry i in s.Issues) key.Append('!').Append(i.Path).Append(i.Message);
            foreach (VaultFolderEntry a in s.Activity) key.Append('|').Append(a.Path).Append(a.At.Ticks);
            if (key.ToString() != _listKey)
            {
                _listKey = key.ToString();
                _list.BeginUpdate();
                _list.Items.Clear();
                foreach (VaultFolderEntry i in s.Issues) _list.Items.Add(new Row(i, true));
                foreach (VaultFolderEntry a in s.Activity) _list.Items.Add(new Row(a, false));
                _list.EndUpdate();
            }
            else
            {
                _list.Invalidate(); // o "ha 2 min" envelhece
            }
            _list.Visible = _list.Items.Count > 0;
            _empty.Visible = _list.Items.Count == 0;
        }

        /// <summary>Uma linha da lista. O ToString e o que o leitor de tela fala.</summary>
        private sealed class Row
        {
            public readonly VaultFolderEntry Entry;
            public readonly bool Issue;

            public Row(VaultFolderEntry entry, bool issue)
            {
                Entry = entry;
                Issue = issue;
            }

            public string Subtitle
            {
                get { return Issue ? Entry.Message : VaultFolderText.Activity(Entry) + " · " + VaultFolderText.Ago(Entry.At); }
            }

            public override string ToString()
            {
                return Path.GetFileName(Entry.Path) + ". " + Subtitle;
            }
        }

        private void RevealItem(int index)
        {
            Row row = _list.Items[index] as Row;
            if (row == null) return;
            HideNow();
            _folder.Reveal(row.Entry.Path);
        }

        private void PaintStatus(object sender, PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            VaultGlyph.Badge(g, new RectangleF(Ui.S(20), Ui.S(20), Ui.S(32), Ui.S(32)), VaultFolderText.Tone(_status), VaultGlyph.SignFor(_status));
            int y = _statusPanel.Height - Ui.S(3);
            using (SolidBrush track = new SolidBrush(Ui.Border)) g.FillRectangle(track, 0, _statusPanel.Height - 1, _statusPanel.Width, 1);
            if (_status.State == "syncing" && _status.BytesTotal > 0)
            {
                double part = Math.Max(0.02, Math.Min(1.0, (double)_status.BytesDone / _status.BytesTotal));
                using (SolidBrush bar = new SolidBrush(Ui.Brand)) g.FillRectangle(bar, 0, y, (int)(_statusPanel.Width * part), Ui.S(3));
            }
        }

        private static void Sign(VaultFolderEntry entry, bool issue, out string sign, out Color back, out Color fore)
        {
            if (issue || entry.Kind == "conflict")
            {
                sign = "alert"; back = Ui.AmberSoft; fore = Ui.AmberText;
                return;
            }
            switch (entry.Kind)
            {
                case "uploaded":
                case "updated": sign = "up"; back = Ui.BrandSoft; fore = Ui.BrandDark; return;
                case "deleted":
                case "removed": sign = "cross"; back = Ui.RedSoft; fore = Ui.RedText; return;
                case "renamed": sign = "move"; back = Ui.Canvas; fore = Ui.Slate; return;
                default: sign = "down"; back = Ui.GreenSoft; fore = Ui.GreenText; return;
            }
        }

        private void PaintItem(object sender, DrawItemEventArgs e)
        {
            if (e.Index < 0 || e.Index >= _list.Items.Count) return;
            Row row = (Row)_list.Items[e.Index];
            bool focused = (e.State & DrawItemState.Selected) != 0 && _list.Focused;
            using (SolidBrush bg = new SolidBrush(focused ? Ui.BrandSoft : Color.White)) e.Graphics.FillRectangle(bg, e.Bounds);
            string sign;
            Color back, fore;
            Sign(row.Entry, row.Issue, out sign, out back, out fore);
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            RectangleF circle = new RectangleF(e.Bounds.X + Ui.S(12), e.Bounds.Y + Ui.S(9), Ui.S(28), Ui.S(28));
            using (SolidBrush b = new SolidBrush(back)) e.Graphics.FillEllipse(b, circle);
            RectangleF inner = circle;
            inner.Inflate(-Ui.S(5), -Ui.S(5));
            VaultGlyph.Sign(e.Graphics, inner, sign, fore);

            int left = e.Bounds.X + Ui.S(52);
            int width = e.Bounds.Right - left - Ui.S(10);
            const TextFormatFlags flags = TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.Left;
            using (Font name = new Font("Segoe UI", 9f, FontStyle.Bold))
            using (Font sub = new Font("Segoe UI", 8.25f))
            {
                TextRenderer.DrawText(e.Graphics, Path.GetFileName(row.Entry.Path), name, new Rectangle(left, e.Bounds.Y + Ui.S(5), width, Ui.S(19)), Ui.Ink, flags);
                TextRenderer.DrawText(e.Graphics, row.Subtitle, sub, new Rectangle(left, e.Bounds.Y + Ui.S(25), width, Ui.S(row.Issue ? 33 : 17)), row.Issue ? Ui.AmberText : Ui.Muted,
                    row.Issue ? flags | TextFormatFlags.WordBreak : flags);
            }
        }
    }

    /// <summary>
    /// De quem e a conta e onde fica a pasta, antes de conectar. O link pode ter sido
    /// enviado por outra pessoa: sem esta tela, o computador se ligaria ao cofre dela.
    /// </summary>
    internal sealed class VaultConnectDialog : Form
    {
        private readonly string _folderName;
        private readonly Label _path;
        private readonly Label _note;
        private string _parent;

        public string Root { get { return Path.Combine(_parent, _folderName); } }

        public VaultConnectDialog(string name, string email, string company)
        {
            _folderName = FolderName(company);
            _parent = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

            Text = "Nexus Vault";
            AutoScaleMode = AutoScaleMode.None;
            ClientSize = Ui.Sz(500, 384);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            MinimizeBox = false;
            TopMost = true;
            ShowInTaskbar = true;
            BackColor = Color.White;

            Label title = Ui.BoxText("Conectar este computador ao Nexus Vault?", 13f, true, Ui.Ink, 24, 18, 452, 28, ContentAlignment.MiddleLeft);

            CardPanel who = Ui.Card(24, 58, 452, 74);
            who.BackColor = Color.FromArgb(248, 250, 252);
            who.Paint += delegate(object sender, PaintEventArgs e)
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                VaultGlyph.Cloud(e.Graphics, new RectangleF(Ui.S(18), Ui.S(18), Ui.S(38), Ui.S(38)), Ui.Brand);
            };
            who.Controls.Add(Ui.BoxText(string.IsNullOrEmpty(name) ? email : name, 10.5f, true, Ui.Ink, 72, 14, 366, 22, ContentAlignment.MiddleLeft));
            who.Controls.Add(Ui.BoxText(email + (string.IsNullOrEmpty(company) ? "" : " · " + company), 9f, false, Ui.Slate, 72, 38, 366, 20, ContentAlignment.MiddleLeft));

            Label where = Ui.Text("Pasta neste computador", 9f, true, Ui.Ink, 24, 148);
            _path = Ui.BoxText("", 9f, false, Ui.Slate, 24, 170, 330, 34, ContentAlignment.MiddleLeft);
            Button change = Ui.Flat("Mudar local…", Color.White, Ui.Ink, 362, 170, 114, 34, false);
            change.Click += delegate { ChooseParent(); };
            _note = Ui.BoxText("", 8.5f, false, Ui.Muted, 24, 208, 452, 36, ContentAlignment.TopLeft);

            Label warning = Ui.BoxText(
                "Continue só se foi você quem clicou em \"Conectar este computador\" no portal e se a conta acima é a sua. " +
                "O que for salvo nesta pasta vai para o cofre desta conta.",
                9f, false, Ui.AmberText, 24, 248, 452, 66, ContentAlignment.MiddleLeft);
            warning.BackColor = Ui.AmberSoft;
            warning.Padding = new Padding(Ui.S(10), 0, Ui.S(10), 0);

            Button cancel = Ui.Flat("Agora não", Color.White, Ui.Ink, 222, 330, 116, 38, false);
            cancel.Click += delegate { DialogResult = DialogResult.Cancel; Close(); };
            Button ok = Ui.Flat("Conectar", Ui.Brand, Color.White, 348, 330, 128, 38, true);
            ok.Click += delegate
            {
                string problem = LocationProblem(_parent);
                if (problem != null)
                {
                    MessageBox.Show(this, problem, "Nexus Vault", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                DialogResult = DialogResult.OK;
                Close();
            };

            Controls.AddRange(new Control[] { title, who, where, _path, change, _note, warning, cancel, ok });
            AcceptButton = cancel; // Enter sem ler nao conecta
            CancelButton = cancel;
            ActiveControl = cancel;
            Refresh(_parent);
        }

        internal static string FolderName(string company)
        {
            string clean = Regex.Replace(company ?? "", "[\\\\/:*?\"<>|%\\x00-\\x1f]", " ");
            clean = Regex.Replace(clean, @"\s+", " ").Trim().TrimEnd('.', ' ');
            if (clean.Length > 60) clean = clean.Substring(0, 60).TrimEnd('.', ' ');
            return clean.Length == 0 ? "Nexus Vault" : "Nexus Vault - " + clean;
        }

        // Como no OneDrive, a pessoa escolhe ONDE fica; a pasta em si e sempre a nossa.
        // Assim "Documentos" inteiro nunca vira a pasta sincronizada por engano.
        private void ChooseParent()
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "Onde criar a pasta \"" + _folderName + "\"?";
                dlg.SelectedPath = _parent;
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                string problem = LocationProblem(dlg.SelectedPath);
                if (problem != null)
                {
                    MessageBox.Show(this, problem, "Nexus Vault", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                Refresh(dlg.SelectedPath);
            }
        }

        private void Refresh(string parent)
        {
            _parent = parent;
            _path.Text = Root;
            bool hasFiles = false;
            try { hasFiles = Directory.Exists(Root) && Directory.GetFileSystemEntries(Root).Length > 0; } catch { }
            _note.Text = hasFiles
                ? "Esta pasta já existe e tem arquivos: o que for igual ao cofre é aproveitado, e o resto será enviado."
                : "Os arquivos aparecem no Explorer e só ocupam espaço no disco depois que você abre.";
            _note.ForeColor = hasFiles ? Ui.AmberText : Ui.Muted;
        }

        internal static string LocationProblem(string parent)
        {
            try
            {
                string full = Path.GetFullPath(parent);
                if (full.StartsWith(@"\\", StringComparison.Ordinal)) return "A pasta precisa ficar num disco deste computador, e não na rede.";
                DriveInfo drive = new DriveInfo(Path.GetPathRoot(full));
                if (drive.DriveType != DriveType.Fixed) return "Escolha um disco interno: num pendrive ou disco de rede a pasta pararia de funcionar ao desconectar.";
                if (!string.Equals(drive.DriveFormat, "NTFS", StringComparison.OrdinalIgnoreCase)) return "O disco escolhido usa " + drive.DriveFormat + ". A pasta precisa de um disco NTFS.";
                string oneDrive = Environment.GetEnvironmentVariable("OneDrive");
                foreach (string cloud in new string[] { oneDrive, Environment.GetEnvironmentVariable("OneDriveCommercial"), Environment.GetEnvironmentVariable("OneDriveConsumer") })
                {
                    if (string.IsNullOrEmpty(cloud)) continue;
                    if ((full.TrimEnd('\\') + "\\").StartsWith(cloud.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase))
                    {
                        return "Escolha um local fora do OneDrive: uma pasta não pode ser sincronizada por dois serviços.";
                    }
                }
                return null;
            }
            catch (Exception ex)
            {
                return "Este local não pode ser usado: " + ex.Message;
            }
        }
    }

    /// <summary>Desconectar: o que acontece com os arquivos fica claro antes.</summary>
    internal sealed class VaultDisconnectDialog : Form
    {
        private readonly RadioButton _delete;

        public bool DeleteLocal { get { return _delete.Checked; } }

        public VaultDisconnectDialog(VaultFolderStatus s)
        {
            Text = "Desconectar o Nexus Vault";
            AutoScaleMode = AutoScaleMode.None;
            ClientSize = Ui.Sz(480, 284);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Color.White;

            Label title = Ui.BoxText("Desconectar este computador do cofre?", 12f, true, Ui.Ink, 24, 18, 432, 26, ContentAlignment.MiddleLeft);
            Label body = Ui.BoxText("Nada é excluído do cofre: tudo continua no portal e nos seus outros computadores.", 9f, false, Ui.Slate, 24, 46, 432, 22, ContentAlignment.MiddleLeft);

            RadioButton keep = Option("Manter os arquivos já baixados", "Viram arquivos comuns. Os que estão só na nuvem saem desta pasta.", 80);
            _delete = Option("Apagar a cópia deste computador", "Use antes de devolver ou emprestar o equipamento.", 132);
            keep.Checked = true;

            bool unsent = s.Pending > 0 || s.IssueCount > 0;
            Label pending = Ui.BoxText(unsent
                ? "Há mudanças que ainda não subiram para o cofre. Se apagar a cópia, elas se perdem."
                : "", 9f, true, Ui.AmberText, 24, 186, 432, 36, ContentAlignment.MiddleLeft);

            Button cancel = Ui.Flat("Cancelar", Color.White, Ui.Ink, 206, 232, 116, 36, false);
            cancel.Click += delegate { DialogResult = DialogResult.Cancel; Close(); };
            Button ok = Ui.Flat("Desconectar", Ui.Red, Color.White, 332, 232, 124, 36, true);
            ok.Click += delegate { DialogResult = DialogResult.OK; Close(); };
            Controls.AddRange(new Control[] { title, body, pending, cancel, ok });
            AcceptButton = cancel;
            CancelButton = cancel;
            ActiveControl = cancel;
        }

        private RadioButton Option(string text, string hint, int y)
        {
            RadioButton r = new RadioButton
            {
                Text = text,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                ForeColor = Ui.Ink,
                Location = Ui.Pt(24, y),
                Size = Ui.Sz(432, 24),
                AccessibleDescription = hint
            };
            Controls.Add(r);
            Controls.Add(Ui.BoxText(hint, 8.5f, false, Ui.Muted, 42, y + 24, 414, 18, ContentAlignment.MiddleLeft));
            return r;
        }
    }

    internal class MainAgentForm : Form, IAgentUi, IVaultSyncUi, IVaultFolderUi
    {
        private readonly AgentConfig _config;
        private readonly AgentEngine _engine;
        private readonly VaultSyncManager _vaultSync;
        private readonly VaultFolderManager _vaultFolder;
        private readonly bool _startHidden;
        private NotifyIcon _tray;

        // Header & status
        private Label _headerSubtitle;
        private Panel _badgePanel;
        private Label _badge;
        private Color _badgeDotColor = Ui.Amber;
        private string _currentBadgeText = "INICIANDO";
        private Button _reconnectBtn;

        // Navegacao por abas
        private readonly List<Button> _tabButtons = new List<Button>();
        private readonly List<Panel> _tabPanels = new List<Panel>();
        private Panel _tabIndicator;
        private int _activeTab;
        private Font _tabFontActive;
        private Font _tabFontNormal;
        private string _lastTrayIconKey = "";

        // Aba Inicio
        private Label _policyPill;
        private Button _copyBtn;
        private Button _connectBtn;
        private Label _infoHostVal;
        private Label _infoUserVal;
        private Label _infoNetVal;
        private Label _infoPowerVal;
        private Label _infoSerialVal;
        private Label _svcStatusVal;
        private Label _cloudStatusVal;
        private Label _invStatusVal;
        private Label _vaultHomeVal;
        private Label _miniCpuVal;
        private Panel _miniCpuBar;
        private Label _miniRamVal;
        private Panel _miniRamBar;
        private Label _miniDiskVal;
        private Panel _miniDiskBar;

        // Aba Desempenho
        private Label _cpu;
        private Label _ram;
        private Label _disk;
        private Panel _cpuBar;
        private Panel _ramBar;
        private Panel _diskBar;
        private Label _perfHint;
        private Label _sync;
        private Label _statusLine;
        private Label _powerDetail;

        // Aba Nexus Vault
        private Label _vaultLine;
        private Button _vaultSyncNowBtn;
        private Button _vaultCloseAllBtn;
        private ListBox _vaultFileList;
        private Label _vaultEmptyHint;
        private Panel _folderGlyph;
        private Label _folderHeadline;
        private Label _folderDetail;
        private Label _folderPath;
        private Label _folderStorage;
        private Panel _folderBar;
        private Button _folderPrimary;
        private Button _folderOnline;
        private Button _folderSync;
        private Button _folderPause;
        private Button _folderDisconnect;

        // Aba Diagnostico
        private TextBox _diagBox;

        // Rodape & bandeja
        private Button _footerSyncBtn;
        private SessionIndicator _indicator;
        private MenuItem _endSessionItem;
        private MenuItem _vaultStatusItem;
        private MenuItem _vaultCloseItem;
        private NotifyIcon _cloudTray;
        private IntPtr _cloudIcon;
        private string _cloudIconKey = "";
        private VaultFlyout _flyout;
        private int _folderRenderQueued;
        private bool _started;
        private DateTime _copyResetAt = DateTime.MinValue;
        private readonly DateTime _binaryWriteUtc;

        public MainAgentForm(AgentConfig config, bool startHidden)
        {
            _config = config;
            _startHidden = startHidden;
            try { _binaryWriteUtc = File.GetLastWriteTimeUtc(Application.ExecutablePath); } catch { _binaryWriteUtc = DateTime.MinValue; }
            _engine = new AgentEngine(false, config, this);
            _vaultSync = new VaultSyncManager(this, delegate { return _engine.VaultAuthorized; });
            _vaultFolder = new VaultFolderManager(this, delegate { return _engine.TenantId; }, delegate { return _engine.VaultAuthorized; });
            DoubleBuffered = true;
            BuildUi();
            BuildTray();
            BuildCloudTray();
        }

        // O motor conversa com a tela via BeginInvoke: so depois que a janela existe.
        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            if (_started) return;
            _started = true;
            _engine.Start();
            _vaultSync.Start();
            _vaultFolder.Start();
        }

        private void StopBackground()
        {
            _vaultFolder.Stop();
            _vaultSync.Stop();
            _engine.Stop();
            if (_cloudTray != null) _cloudTray.Visible = false;
        }

        protected override void SetVisibleCore(bool value)
        {
            if (_startHidden && !IsHandleCreated)
            {
                CreateHandle();
                value = false;
            }
            base.SetVisibleCore(value);
        }

        private static Icon MakeIcon(Color bgColor, Color dotColor)
        {
            using (Bitmap bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                using (SolidBrush bg = new SolidBrush(bgColor))
                using (SolidBrush dot = new SolidBrush(dotColor))
                using (Font f = new Font("Segoe UI", 13f, FontStyle.Bold, GraphicsUnit.Pixel))
                {
                    g.FillEllipse(bg, 1, 1, 30, 30);
                    g.DrawString("NX", f, Brushes.White, new PointF(4f, 7f));
                    g.FillEllipse(dot, 20, 20, 10, 10);
                }
                return Icon.FromHandle(bmp.GetHicon());
            }
        }

        private static string SafeTrayTooltip(string text)
        {
            string clean = text ?? "Nexus ITAM";
            return clean.Length > 63 ? clean.Substring(0, 63) : clean;
        }

        private void UpdateTrayAppearance(string badgeText, Color badgeColor, bool remoteActive)
        {
            if (_tray == null) return;
            Color bg = remoteActive ? Color.FromArgb(147, 51, 234) : Ui.Ink;
            Color dot = remoteActive ? Color.FromArgb(250, 204, 21) : badgeColor;
            string iconKey = bg.ToArgb().ToString(CultureInfo.InvariantCulture) + ":" + dot.ToArgb().ToString(CultureInfo.InvariantCulture);
            try
            {
                if (iconKey != _lastTrayIconKey)
                {
                    _lastTrayIconKey = iconKey;
                    _tray.Icon = MakeIcon(bg, dot);
                }
                _tray.Text = SafeTrayTooltip("Nexus ITAM - " + badgeText + " (ID " + _engine.AccessId + ")");
            }
            catch { }
        }

        private void BuildUi()
        {
            Text = "Nexus ITAM - Agente, NexusDesk & Vault Sync";
            AutoScaleMode = AutoScaleMode.None;
            ClientSize = Ui.Sz(800, 596);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Ui.Canvas;
            Icon = MakeIcon(Ui.Ink, Ui.Green);

            // 1. HEADER SUPERIOR
            Panel header = new Panel { Location = Ui.Pt(0, 0), Size = Ui.Sz(800, 68), BackColor = Ui.Ink };
            Panel logoBox = new Panel { Location = Ui.Pt(18, 15), Size = Ui.Sz(38, 38), BackColor = Ui.Brand };
            logoBox.Paint += delegate(object sender, PaintEventArgs pe)
            {
                pe.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                pe.Graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                using (Font f = new Font("Segoe UI", 12f, FontStyle.Bold))
                using (StringFormat sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                {
                    pe.Graphics.DrawString("NX", f, Brushes.White, new RectangleF(0, 0, logoBox.Width, logoBox.Height), sf);
                }
            };
            header.Controls.Add(logoBox);
            header.Controls.Add(Ui.Text("NEXUS ITAM", 13.5f, true, Color.White, 66, 12));
            _headerSubtitle = Ui.BoxText(
                "Agente Corporativo · v" + AgentInfo.Version + " · " + (AgentEngine.ServiceRunning() ? "Serviço Windows" : "Modo Portátil"),
                8.5f, false, Color.FromArgb(148, 163, 184), 66, 37, 390, 20, ContentAlignment.MiddleLeft);
            header.Controls.Add(_headerSubtitle);

            _badgePanel = new Panel { Location = Ui.Pt(482, 18), Size = Ui.Sz(192, 32), BackColor = Color.FromArgb(30, 41, 59) };
            _badgePanel.Paint += delegate(object sender, PaintEventArgs pe)
            {
                pe.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                using (SolidBrush br = new SolidBrush(_badgeDotColor))
                {
                    int d = Ui.S(9);
                    pe.Graphics.FillEllipse(br, Ui.S(12), (_badgePanel.Height - d) / 2, d, d);
                }
            };
            _badge = Ui.BoxText("INICIANDO", 8.5f, true, Color.FromArgb(251, 191, 36), 28, 0, 156, 32, ContentAlignment.MiddleLeft);
            _badgePanel.Controls.Add(_badge);
            header.Controls.Add(_badgePanel);

            _reconnectBtn = Ui.Flat("Reconectar", Color.FromArgb(30, 41, 59), Color.FromArgb(226, 232, 240), 682, 18, 100, 32, true);
            _reconnectBtn.FlatAppearance.BorderSize = 1;
            _reconnectBtn.FlatAppearance.BorderColor = Color.FromArgb(71, 85, 105);
            _reconnectBtn.Click += delegate { _engine.ReconnectNow(); };
            header.Controls.Add(_reconnectBtn);

            // 2. BARRA DE ABAS
            Panel tabBar = new Panel { Location = Ui.Pt(0, 68), Size = Ui.Sz(800, 44), BackColor = Color.White };
            tabBar.Paint += delegate(object sender, PaintEventArgs pe)
            {
                using (Pen p = new Pen(Ui.Border, 1f))
                {
                    pe.Graphics.DrawLine(p, 0, tabBar.Height - 1, tabBar.Width, tabBar.Height - 1);
                }
            };
            string[] tabTitles = { "Início", "Desempenho", "Nexus Vault", "Diagnóstico" };
            _tabFontActive = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            _tabFontNormal = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            for (int t = 0; t < tabTitles.Length; t++)
            {
                int tabIdx = t;
                Button tb = new Button
                {
                    Text = tabTitles[t],
                    Font = t == 0 ? _tabFontActive : _tabFontNormal,
                    BackColor = Color.White,
                    ForeColor = t == 0 ? Ui.Brand : Ui.Muted,
                    UseVisualStyleBackColor = false,
                    FlatStyle = FlatStyle.Flat,
                    Location = Ui.Pt(18 + (t * 144), 0),
                    Size = Ui.Sz(140, 41),
                    Cursor = Cursors.Hand,
                    TextAlign = ContentAlignment.MiddleCenter
                };
                tb.FlatAppearance.BorderSize = 0;
                tb.FlatAppearance.MouseOverBackColor = Color.FromArgb(248, 250, 252);
                tb.Click += delegate { SelectTab(tabIdx); };
                _tabButtons.Add(tb);
                tabBar.Controls.Add(tb);
            }
            _tabIndicator = new Panel { Location = Ui.Pt(18, 41), Size = Ui.Sz(140, 3), BackColor = Ui.Brand };
            tabBar.Controls.Add(_tabIndicator);

            // 3. PAINEIS DAS 4 ABAS (y=112, h=422)
            Panel pHome = BuildHomeTab();
            Panel pPerf = BuildPerformanceTab();
            Panel pVault = BuildVaultTab();
            Panel pDiag = BuildDiagnosticsTab();
            _tabPanels.Add(pHome);
            _tabPanels.Add(pPerf);
            _tabPanels.Add(pVault);
            _tabPanels.Add(pDiag);

            // 4. RODAPE FIXO (ACOES PRINCIPAIS SEMPRE A 1 CLIQUE)
            Panel footer = new Panel { Location = Ui.Pt(0, 534), Size = Ui.Sz(800, 62), BackColor = Color.White };
            footer.Paint += delegate(object sender, PaintEventArgs pe)
            {
                using (Pen p = new Pen(Ui.Border, 1f))
                {
                    pe.Graphics.DrawLine(p, 0, 0, footer.Width, 0);
                }
            };
            Button supportBtn = Ui.Flat("Pedir suporte à TI", Ui.Brand, Color.White, 18, 11, 210, 40, true);
            supportBtn.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            supportBtn.Click += delegate { OpenSupport(); };

            Button portalBtn = Ui.Flat("Abrir Portal", Ui.BrandSoft, Ui.BrandDark, 238, 11, 140, 40, true);
            portalBtn.Click += delegate { OpenPortal(); };

            _footerSyncBtn = Ui.Flat("Enviar inventário", Color.White, Ui.Slate, 514, 11, 134, 40, true);
            _footerSyncBtn.Click += delegate { TriggerInventorySync(); };

            Button hideBtn = Ui.Flat("Minimizar", Color.White, Ui.Muted, 658, 11, 124, 40, false);
            hideBtn.Click += delegate { Hide(); };

            footer.Controls.AddRange(new Control[] { supportBtn, portalBtn, _footerSyncBtn, hideBtn });

            Controls.AddRange(new Control[] { header, tabBar, pHome, pPerf, pVault, pDiag, footer });
            SelectTab(0);

            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = 2000;
            timer.Tick += delegate { RefreshAllViews(); };
            timer.Start();
            RefreshAllViews();
        }

        private Panel CreateTabContainer()
        {
            return new Panel
            {
                Location = Ui.Pt(0, 112),
                Size = Ui.Sz(800, 422),
                BackColor = Ui.Canvas,
                Visible = false
            };
        }

        private Panel BuildHomeTab()
        {
            Panel page = CreateTabContainer();

            // Hero Card: ID NexusDesk + Politica de Acesso
            CardPanel hero = Ui.Card(18, 16, 764, 118);
            hero.Controls.Add(Ui.Text("SEU ID NEXUSDESK (ACESSO REMOTO)", 8.5f, true, Ui.Muted, 20, 14));
            Label idLabel = new Label
            {
                Text = _engine.AccessId,
                Font = new Font("Consolas", 23f, FontStyle.Bold),
                ForeColor = Ui.Brand,
                Location = Ui.Pt(16, 38),
                Size = Ui.Sz(250, 42),
                TextAlign = ContentAlignment.MiddleLeft
            };
            hero.Controls.Add(idLabel);

            _copyBtn = Ui.Flat("Copiar ID", Ui.BrandSoft, Ui.BrandDark, 276, 40, 116, 36, true);
            _copyBtn.Click += delegate
            {
                try
                {
                    Clipboard.SetText(_engine.AccessId);
                    _copyBtn.Text = "Copiado!";
                    _copyBtn.BackColor = Ui.GreenSoft;
                    _copyBtn.ForeColor = Ui.GreenText;
                    _copyResetAt = DateTime.UtcNow.AddSeconds(2.5);
                }
                catch { }
            };
            hero.Controls.Add(_copyBtn);

            _policyPill = Ui.BoxText("Com seu consentimento", 8.5f, true, Ui.GreenText, 418, 14, 326, 26, ContentAlignment.MiddleCenter);
            _policyPill.BackColor = Ui.GreenSoft;
            hero.Controls.Add(_policyPill);

            hero.Controls.Add(Ui.BoxText(
                "Informe o ID à equipe de TI quando precisar de atendimento remoto. Durante o acesso, um aviso permanece fixo no topo da tela.",
                8.5f, false, Ui.Muted, 418, 46, 326, 56, ContentAlignment.TopLeft));

            _connectBtn = Ui.Flat("Conectar este computador à empresa...", Ui.Green, Color.White, 20, 82, 372, 28, true);
            _connectBtn.Visible = !_engine.Enrolled;
            _connectBtn.Click += delegate { StartSetup(); };
            hero.Controls.Add(_connectBtn);

            // Card Esquerdo: Este Computador
            CardPanel devCard = Ui.Card(18, 148, 374, 184);
            devCard.Controls.Add(Ui.Text("ESTE COMPUTADOR", 8.5f, true, Ui.Muted, 18, 14));
            _infoHostVal = AddKeyValueRow(devCard, "Patrimônio / Host", 44);
            _infoUserVal = AddKeyValueRow(devCard, "Usuário", 71);
            _infoNetVal = AddKeyValueRow(devCard, "Rede (IPv4)", 98);
            _infoPowerVal = AddKeyValueRow(devCard, "Energia", 125);
            _infoSerialVal = AddKeyValueRow(devCard, "Número de série", 152);

            // Card Direito: Status dos Servicos
            CardPanel svcCard = Ui.Card(408, 148, 374, 184);
            svcCard.Controls.Add(Ui.Text("STATUS DO AGENTE", 8.5f, true, Ui.Muted, 18, 14));
            _svcStatusVal = AddKeyValueRow(svcCard, "Serviço Windows", 44);
            _cloudStatusVal = AddKeyValueRow(svcCard, "Nuvem Nexus", 71);
            _invStatusVal = AddKeyValueRow(svcCard, "Inventário", 98);
            _vaultHomeVal = AddKeyValueRow(svcCard, "Nexus Vault", 125);

            Button diagLink = Ui.Flat("Ver diagnóstico completo", Ui.Canvas, Ui.Slate, 18, 150, 338, 24, true);
            diagLink.Font = new Font("Segoe UI", 8f, FontStyle.Bold);
            diagLink.Click += delegate { SelectTab(3); };
            svcCard.Controls.Add(diagLink);

            // Faixa Compacta de Recursos em Tempo Real
            CardPanel miniCard = Ui.Card(18, 344, 764, 64);
            AddMiniMeter(miniCard, "CPU", 18, 200, Ui.Brand, out _miniCpuVal, out _miniCpuBar);
            AddMiniMeter(miniCard, "Memória", 238, 200, Ui.Green, out _miniRamVal, out _miniRamBar);
            AddMiniMeter(miniCard, "Disco", 458, 180, Ui.Amber, out _miniDiskVal, out _miniDiskBar);
            Button perfLink = Ui.Flat("Detalhes >", Ui.BrandSoft, Ui.BrandDark, 652, 16, 94, 32, true);
            perfLink.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            perfLink.Click += delegate { SelectTab(1); };
            miniCard.Controls.Add(perfLink);

            page.Controls.AddRange(new Control[] { hero, devCard, svcCard, miniCard });
            return page;
        }

        private Panel BuildPerformanceTab()
        {
            Panel page = CreateTabContainer();

            CardPanel left = Ui.Card(18, 16, 456, 390);
            left.Controls.Add(Ui.Text("RECURSOS EM TEMPO REAL", 8.5f, true, Ui.Muted, 20, 16));
            AddMeter(left, "Processador (CPU)", 54, 416, Ui.Brand, out _cpu, out _cpuBar);
            AddMeter(left, "Memória RAM", 128, 416, Ui.Green, out _ram, out _ramBar);
            AddMeter(left, "Disco do Sistema (C:)", 202, 416, Ui.Amber, out _disk, out _diskBar);

            _perfHint = Ui.BoxText(
                "Desempenho monitorado em tempo real. Os alertas de disco ou memória aparecem automaticamente no painel de TI.",
                8.5f, false, Ui.Slate, 20, 286, 416, 84, ContentAlignment.TopLeft);
            _perfHint.BackColor = Color.FromArgb(248, 250, 252);
            _perfHint.Padding = new Padding(Ui.S(10));
            left.Controls.Add(_perfHint);

            CardPanel right = Ui.Card(490, 16, 292, 390);
            right.Controls.Add(Ui.Text("INVENTÁRIO & ENERGIA", 8.5f, true, Ui.Muted, 18, 16));
            _sync = Ui.BoxText("Inventário automático ativo", 9f, true, Ui.Ink, 18, 48, 256, 40, ContentAlignment.TopLeft);
            right.Controls.Add(_sync);

            Button syncBtn = Ui.Flat("Sincronizar inventário agora", Ui.Brand, Color.White, 18, 96, 256, 38, true);
            syncBtn.Click += delegate { TriggerInventorySync(); };
            right.Controls.Add(syncBtn);

            _statusLine = Ui.BoxText("Verificando a conexão...", 8.5f, false, Ui.Muted, 18, 146, 256, 46, ContentAlignment.TopLeft);
            right.Controls.Add(_statusLine);

            Panel divider = new Panel { Location = Ui.Pt(18, 204), Size = Ui.Sz(256, 1), BackColor = Ui.Border };
            right.Controls.Add(divider);

            right.Controls.Add(Ui.Text("ENERGIA E WAKE-ON-LAN", 8.5f, true, Ui.Muted, 18, 220));
            _powerDetail = Ui.BoxText("", 8.5f, false, Ui.Slate, 18, 246, 256, 128, ContentAlignment.TopLeft);
            right.Controls.Add(_powerDetail);

            page.Controls.AddRange(new Control[] { left, right });
            return page;
        }

        private Panel BuildVaultTab()
        {
            Panel page = CreateTabContainer();

            // Pasta no Explorer (arquivos sob demanda)
            CardPanel top = Ui.Card(18, 16, 764, 216);
            top.Controls.Add(Ui.Text("PASTA DO NEXUS VAULT NO EXPLORER", 8.5f, true, Ui.Muted, 20, 14));
            _folderGlyph = new Panel { Location = Ui.Pt(20, 44), Size = Ui.Sz(44, 44), BackColor = Color.White };
            _folderGlyph.Paint += delegate(object sender, PaintEventArgs e)
            {
                VaultFolderStatus s = _vaultFolder.Status;
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                RectangleF box = new RectangleF(0, 0, Ui.S(43), Ui.S(43));
                if (s.State == "disconnected" || s.State == "unavailable") VaultGlyph.Cloud(e.Graphics, box, Color.FromArgb(148, 163, 184));
                else VaultGlyph.Badge(e.Graphics, box, VaultFolderText.Tone(s), VaultGlyph.SignFor(s));
            };
            _folderHeadline = Ui.BoxText("", 13f, true, Ui.Ink, 78, 38, 666, 28, ContentAlignment.MiddleLeft);
            _folderDetail = Ui.BoxText("", 9f, false, Ui.Slate, 78, 66, 666, 22, ContentAlignment.MiddleLeft);
            _folderPath = Ui.BoxText("", 9f, false, Ui.Muted, 78, 90, 666, 20, ContentAlignment.MiddleLeft);
            _folderStorage = Ui.BoxText("", 8.5f, false, Ui.Muted, 78, 116, 300, 18, ContentAlignment.MiddleLeft);
            Panel barBack = new Panel { Location = Ui.Pt(78, 138), Size = Ui.Sz(300, 6), BackColor = Ui.Border };
            _folderBar = new Panel { Location = Point.Empty, Size = Ui.Sz(0, 6), BackColor = Ui.Brand };
            barBack.Controls.Add(_folderBar);

            _folderPrimary = Ui.Flat("Conectar pelo portal", Ui.Brand, Color.White, 20, 164, 170, 36, true);
            _folderPrimary.Click += delegate { FolderPrimary(); };
            _folderOnline = Ui.Flat("Ver no portal", Color.White, Ui.Ink, 200, 164, 118, 36, false);
            _folderOnline.Click += delegate { OpenPortal("/?tab=cloud"); };
            _folderSync = Ui.Flat("Sincronizar agora", Color.White, Ui.Ink, 328, 164, 138, 36, false);
            _folderSync.Click += delegate { _vaultFolder.SyncNow(); };
            _folderPause = Ui.Flat("Pausar", Color.White, Ui.Ink, 476, 164, 118, 36, false);
            _folderPause.Click += delegate { PauseOrResume(_folderPause); };
            _folderDisconnect = Ui.Flat("Desconectar…", Color.White, Ui.RedText, 626, 164, 118, 36, false);
            _folderDisconnect.Click += delegate { AskDisconnect(); };
            top.Controls.AddRange(new Control[] {
                _folderGlyph, _folderHeadline, _folderDetail, _folderPath, _folderStorage, barBack,
                _folderPrimary, _folderOnline, _folderSync, _folderPause, _folderDisconnect });

            // "Editar no PC": um arquivo por vez, aberto pelo portal
            CardPanel listCard = Ui.Card(18, 244, 764, 162);
            listCard.Controls.Add(Ui.Text("EDITAR NO PC (ARQUIVOS ABERTOS PELO PORTAL)", 8.5f, true, Ui.Muted, 20, 12));
            _vaultLine = Ui.BoxText("", 9f, true, Ui.Ink, 20, 32, 724, 20, ContentAlignment.MiddleLeft);
            listCard.Controls.Add(_vaultLine);
            _vaultEmptyHint = Ui.BoxText(
                "Nenhum arquivo aberto agora. Ao clicar em \"Editar no PC\" no portal, o arquivo abre no Excel, no Word ou no programa dele, " +
                "e cada Ctrl+S vira uma versão nova no cofre.",
                9f, false, Ui.Muted, 20, 56, 724, 44, ContentAlignment.TopLeft);
            listCard.Controls.Add(_vaultEmptyHint);

            Button openFolder = Ui.Flat("Abrir pasta das edições", Color.White, Ui.Ink, 20, 118, 176, 32, false);
            openFolder.Click += delegate { _vaultSync.OpenSyncFolder(); };
            _vaultSyncNowBtn = Ui.Flat("Salvar agora", Color.White, Ui.Ink, 206, 118, 120, 32, false);
            _vaultSyncNowBtn.Enabled = false;
            _vaultSyncNowBtn.Click += delegate { _vaultSync.ForceSyncAll(); };
            _vaultCloseAllBtn = Ui.Flat("Encerrar e desbloquear", Color.White, Ui.RedText, 336, 118, 176, 32, false);
            _vaultCloseAllBtn.Enabled = false;
            _vaultCloseAllBtn.Click += delegate { _vaultSync.CloseAllSessions(false); };
            listCard.Controls.AddRange(new Control[] { openFolder, _vaultSyncNowBtn, _vaultCloseAllBtn });

            _vaultFileList = new ListBox
            {
                Location = Ui.Pt(20, 54),
                Size = Ui.Sz(724, 58),
                Font = new Font("Segoe UI", 9.5f),
                BorderStyle = BorderStyle.FixedSingle,
                ForeColor = Ui.Ink,
                BackColor = Color.FromArgb(248, 250, 252),
                Visible = false
            };
            listCard.Controls.Add(_vaultFileList);

            page.Controls.AddRange(new Control[] { top, listCard });
            return page;
        }

        private Panel BuildDiagnosticsTab()
        {
            Panel page = CreateTabContainer();

            CardPanel diagCard = Ui.Card(18, 16, 764, 294);
            diagCard.Controls.Add(Ui.Text("DIAGNÓSTICO DO AGENTE EM TEMPO REAL", 8.5f, true, Ui.Muted, 20, 14));
            _diagBox = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BorderStyle = BorderStyle.FixedSingle,
                BackColor = Color.FromArgb(248, 250, 252),
                ForeColor = Ui.Ink,
                Font = new Font("Consolas", 9f),
                Location = Ui.Pt(20, 42),
                Size = Ui.Sz(724, 234)
            };
            diagCard.Controls.Add(_diagBox);

            CardPanel tools = Ui.Card(18, 324, 764, 82);
            tools.Controls.Add(Ui.Text("FERRAMENTAS E PRIVACIDADE", 8.5f, true, Ui.Muted, 20, 10));

            Button recBtn = Ui.Flat("Reconectar agora", Ui.Brand, Color.White, 20, 34, 172, 36, true);
            recBtn.Click += delegate { _engine.ReconnectNow(); };

            Button logsBtn = Ui.Flat("Abrir pasta de logs", Color.White, Ui.Ink, 202, 34, 174, 36, true);
            logsBtn.Click += delegate
            {
                try
                {
                    Directory.CreateDirectory(AgentPaths.LogDir);
                    Process.Start(new ProcessStartInfo(AgentPaths.LogDir) { UseShellExecute = true });
                }
                catch { }
            };

            Button copyDiagBtn = Ui.Flat("Copiar diagnóstico", Color.White, Ui.Ink, 386, 34, 174, 36, true);
            copyDiagBtn.Click += delegate
            {
                try
                {
                    Clipboard.SetText(_diagBox.Text);
                    copyDiagBtn.Text = "Copiado!";
                }
                catch { }
            };

            Button privacyBtn = Ui.Flat("Privacidade (LGPD)", Color.White, Ui.Slate, 570, 34, 174, 36, true);
            privacyBtn.Click += delegate { ShowPrivacy(); };

            tools.Controls.AddRange(new Control[] { recBtn, logsBtn, copyDiagBtn, privacyBtn });

            page.Controls.AddRange(new Control[] { diagCard, tools });
            return page;
        }

        private void SelectTab(int index)
        {
            if (index < 0 || index >= _tabPanels.Count) return;
            _activeTab = index;
            for (int i = 0; i < _tabPanels.Count; i++)
            {
                _tabPanels[i].Visible = (i == index);
                _tabButtons[i].ForeColor = (i == index) ? Ui.Brand : Ui.Muted;
                _tabButtons[i].Font = (i == index) ? _tabFontActive : _tabFontNormal;
            }
            _tabIndicator.Location = Ui.Pt(18 + (index * 144), 41);
            RefreshAllViews();
        }

        private static Label AddKeyValueRow(Panel parent, string key, int y)
        {
            parent.Controls.Add(Ui.BoxText(key, 8.5f, false, Ui.Muted, 18, y, 134, 22, ContentAlignment.MiddleLeft));
            Label val = Ui.BoxText("-", 8.5f, true, Ui.Ink, 154, y, 202, 22, ContentAlignment.MiddleRight);
            parent.Controls.Add(val);
            return val;
        }

        private static void AddMiniMeter(Panel parent, string title, int x, int w, Color color, out Label value, out Panel bar)
        {
            parent.Controls.Add(Ui.BoxText(title, 8.5f, true, Ui.Slate, x, 12, w / 2, 18, ContentAlignment.MiddleLeft));
            value = Ui.BoxText("0%", 8.5f, true, color, x + (w / 2), 12, w / 2, 18, ContentAlignment.MiddleRight);
            Panel back = new Panel { Location = Ui.Pt(x, 36), Size = Ui.Sz(w, 10), BackColor = Ui.Border };
            bar = new Panel { Location = new Point(0, 0), Size = Ui.Sz(6, 10), BackColor = color };
            back.Controls.Add(bar);
            parent.Controls.Add(value);
            parent.Controls.Add(back);
        }

        private static void AddMeter(Panel parent, string title, int y, int barW, Color color, out Label value, out Panel bar)
        {
            parent.Controls.Add(Ui.BoxText(title, 9.5f, true, Ui.Ink, 20, y, 200, 22, ContentAlignment.MiddleLeft));
            value = Ui.BoxText("0%", 9.5f, true, color, 220, y, barW - 200, 22, ContentAlignment.MiddleRight);
            Panel back = new Panel { Location = Ui.Pt(20, y + 28), Size = Ui.Sz(barW, 14), BackColor = Ui.Border };
            bar = new Panel { Location = new Point(0, 0), Size = Ui.Sz(6, 14), BackColor = color };
            back.Controls.Add(bar);
            parent.Controls.Add(value);
            parent.Controls.Add(back);
        }

        private void TriggerInventorySync()
        {
            _sync.Text = "Solicitando coleta de inventário...";
            _invStatusVal.Text = "Coletando...";
            _invStatusVal.ForeColor = Ui.Brand;
            _engine.RequestInventory();
        }

        private void OpenPortal()
        {
            OpenPortal("");
        }

        private static void OpenPortal(string pathAndQuery)
        {
            try
            {
                Process.Start(new ProcessStartInfo(AgentInfo.PortalUrl + pathAndQuery) { UseShellExecute = true });
            }
            catch { }
        }

        private void RefreshAllViews()
        {
            if (_copyResetAt != DateTime.MinValue && DateTime.UtcNow >= _copyResetAt)
            {
                _copyResetAt = DateTime.MinValue;
                _copyBtn.Text = "Copiar ID";
                _copyBtn.BackColor = Ui.BrandSoft;
                _copyBtn.ForeColor = Ui.BrandDark;
            }

            // 1. Telemetria de hardware
            int cpu = Telemetry.CpuPercent();
            int ramPct, diskPct;
            double ramUsed, ramTotal, diskFree, diskTotal;
            Telemetry.Memory(out ramPct, out ramUsed, out ramTotal);
            Telemetry.SystemDrive(out diskPct, out diskFree, out diskTotal);

            Color cpuColor = Ui.MetricColor(cpu, Ui.Brand);
            Color ramColor = Ui.MetricColor(ramPct, Ui.Green);
            Color diskColor = Ui.MetricColor(diskPct, Ui.Amber);

            _miniCpuVal.Text = cpu + "%";
            _miniCpuVal.ForeColor = cpuColor;
            _miniCpuBar.BackColor = cpuColor;
            _miniCpuBar.Width = Math.Max(Ui.S(6), Ui.S(200) * Math.Min(100, cpu) / 100);

            _miniRamVal.Text = ramPct + "%";
            _miniRamVal.ForeColor = ramColor;
            _miniRamBar.BackColor = ramColor;
            _miniRamBar.Width = Math.Max(Ui.S(6), Ui.S(200) * Math.Min(100, ramPct) / 100);

            _miniDiskVal.Text = diskPct + "%";
            _miniDiskVal.ForeColor = diskColor;
            _miniDiskBar.BackColor = diskColor;
            _miniDiskBar.Width = Math.Max(Ui.S(6), Ui.S(180) * Math.Min(100, diskPct) / 100);

            _cpu.Text = cpu + "%";
            _cpu.ForeColor = cpuColor;
            _cpuBar.BackColor = cpuColor;
            _cpuBar.Width = Math.Max(Ui.S(6), Ui.S(416) * Math.Min(100, cpu) / 100);

            _ram.Text = string.Format(CultureInfo.CurrentCulture, "{0}% ({1}/{2} GB)", ramPct, ramUsed, ramTotal);
            _ram.ForeColor = ramColor;
            _ramBar.BackColor = ramColor;
            _ramBar.Width = Math.Max(Ui.S(6), Ui.S(416) * Math.Min(100, ramPct) / 100);

            _disk.Text = string.Format(CultureInfo.CurrentCulture, "{0}% ({1} GB livres)", diskPct, diskFree);
            _disk.ForeColor = diskColor;
            _diskBar.BackColor = diskColor;
            _diskBar.Width = Math.Max(Ui.S(6), Ui.S(416) * Math.Min(100, diskPct) / 100);

            if (ramPct >= 90 || diskPct >= 90)
            {
                _perfHint.Text = ramPct >= 90
                    ? string.Format(CultureInfo.CurrentCulture, "Atenção: memória RAM em {0}% ({1}/{2} GB). Feche abas ou programas em desuso se notar lentidão.", ramPct, ramUsed, ramTotal)
                    : string.Format(CultureInfo.CurrentCulture, "Atenção: disco em {0}% ({1} GB livres). Libere espaço ou acione a equipe de TI.", diskPct, diskFree);
                _perfHint.BackColor = Ui.AmberSoft;
                _perfHint.ForeColor = Ui.AmberText;
            }
            else
            {
                _perfHint.Text = "Equipamento operando dentro dos parâmetros normais. Os indicadores são enviados ao painel de TI para suporte proativo.";
                _perfHint.BackColor = Color.FromArgb(248, 250, 252);
                _perfHint.ForeColor = Ui.Slate;
            }

            // 2. Identidade, Servico e Saude
            string ip, mac;
            MachineIdentity.PrimaryNetwork(out ip, out mac);
            string patrimonyLabel = string.IsNullOrEmpty(_config.patrimony) ? Environment.MachineName : _config.patrimony;
            string powerSrc = PowerManager.PowerSourceLabel();
            string powerPt = powerSrc == "ac" ? "Na tomada (AC)" : (powerSrc == "battery" ? "Na bateria" : "Não identificada");

            ServiceHealthSnapshot health = _engine.CurrentHealth;
            bool svcUp = AgentEngine.ServiceRunning();
            bool svcFresh = health.IsFreshOnline(DateTime.UtcNow);
            string policyMode = svcUp && !string.IsNullOrEmpty(health.remoteAccess) ? health.remoteAccess : _engine.RemoteAccessPolicy;
            bool keepAc = svcUp ? health.keepAwakeOnAc : _engine.KeepAwakeOnAcEnabled;

            _headerSubtitle.Text = "Agente Corporativo · v" + AgentInfo.Version + " · " + (svcUp ? "Serviço Windows" : "Modo Portátil");
            _policyPill.Text = Ui.FormatPolicyPt(policyMode);
            if (policyMode == "disabled")
            {
                _policyPill.BackColor = Ui.RedSoft;
                _policyPill.ForeColor = Ui.RedText;
            }
            else if (policyMode == "unattended")
            {
                _policyPill.BackColor = Ui.AmberSoft;
                _policyPill.ForeColor = Ui.AmberText;
            }
            else
            {
                _policyPill.BackColor = Ui.GreenSoft;
                _policyPill.ForeColor = Ui.GreenText;
            }

            _infoHostVal.Text = patrimonyLabel;
            _infoUserVal.Text = Environment.UserName;
            _infoNetVal.Text = string.IsNullOrEmpty(ip) ? "Sem rede" : ip;
            _infoPowerVal.Text = powerPt;
            _infoSerialVal.Text = string.IsNullOrEmpty(MachineIdentity.SerialNumber) ? "-" : MachineIdentity.SerialNumber;

            _svcStatusVal.Text = svcUp ? "Ativo (SYSTEM)" : "Modo portátil";
            _svcStatusVal.ForeColor = svcUp ? Ui.GreenText : Ui.AmberText;

            DateTime? hbUtc = Json.Time(health.lastHeartbeatUtc);
            if (_engine.SessionActive)
            {
                _cloudStatusVal.Text = "Em acesso remoto";
                _cloudStatusVal.ForeColor = Ui.Purple;
            }
            else if (svcFresh || _currentBadgeText == "CONECTADO")
            {
                _cloudStatusVal.Text = hbUtc.HasValue
                    ? "Online · " + hbUtc.Value.ToLocalTime().ToString("HH:mm:ss", CultureInfo.InvariantCulture)
                    : "Online";
                _cloudStatusVal.ForeColor = Ui.GreenText;
            }
            else if (!_engine.Enrolled)
            {
                _cloudStatusVal.Text = "Não matriculado";
                _cloudStatusVal.ForeColor = Ui.AmberText;
            }
            else
            {
                _cloudStatusVal.Text = _currentBadgeText == "RECONECTANDO" ? "Reconectando..." : "Sem comunicação";
                _cloudStatusVal.ForeColor = _currentBadgeText == "RECONECTANDO" ? Ui.AmberText : Ui.RedText;
            }

            if (health.inventoryRunning)
            {
                _invStatusVal.Text = "Coletando agora...";
                _invStatusVal.ForeColor = Ui.Brand;
                _sync.Text = "Coletando inventário...";
            }
            else
            {
                DateTime? invUtc = Json.Time(health.lastInventoryUtc);
                if (invUtc.HasValue)
                {
                    DateTime loc = invUtc.Value.ToLocalTime();
                    string when = loc.Date == DateTime.Now.Date
                        ? "Hoje às " + loc.ToString("HH:mm", CultureInfo.InvariantCulture)
                        : loc.ToString("dd/MM HH:mm", CultureInfo.InvariantCulture);
                    _invStatusVal.Text = when;
                    _invStatusVal.ForeColor = Ui.Ink;
                    _sync.Text = "Último inventário: " + when;
                }
                else
                {
                    _invStatusVal.Text = "Automático ativo";
                    _invStatusVal.ForeColor = Ui.Muted;
                }
            }

            int vaultCount = _vaultSync.ActiveCount;
            RenderVaultFolder();
            _tabButtons[2].Text = vaultCount > 0 ? string.Format(CultureInfo.InvariantCulture, "Nexus Vault ({0})", vaultCount) : "Nexus Vault";

            _statusLine.Text = _engine.StatusText;
            _powerDetail.Text = string.Format(CultureInfo.InvariantCulture,
                "Fonte atual: {0}\r\nAnti-Standby (AC): {1}\r\nWake-on-LAN: Pronto (v{2})\r\nMAC principal: {3}",
                powerPt,
                keepAc ? "Ativo pela TI" : "Padrão do Windows",
                AgentInfo.Version,
                string.IsNullOrEmpty(mac) ? "-" : mac);

            // 3. Lista de arquivos Vault (se aba aberta)
            if (_activeTab == 2)
            {
                List<string> files = _vaultSync.GetActiveFileLines();
                _vaultEmptyHint.Visible = (files.Count == 0);
                _vaultLine.Visible = (files.Count > 0);
                _vaultFileList.Visible = (files.Count > 0);
                _vaultFileList.BeginUpdate();
                _vaultFileList.Items.Clear();
                foreach (string line in files) _vaultFileList.Items.Add(line);
                _vaultFileList.EndUpdate();
            }

            // 4. Texto de diagnostico (se aba aberta)
            if (_activeTab == 3)
            {
                StringBuilder sb = new StringBuilder();
                sb.AppendLine("NEXUS ITAM AGENT v" + AgentInfo.Version + "  —  DIAGNÓSTICO LOCAL");
                sb.AppendLine("--------------------------------------------------------------------");
                sb.AppendLine(string.Format(CultureInfo.InvariantCulture, "[{0}] Serviço Windows (NexusITAMAgent): {1}", svcUp ? "OK" : "AVISO", svcUp ? "Em execução (SYSTEM)" : "Não detectado (modo portátil)"));
                sb.AppendLine(string.Format(CultureInfo.InvariantCulture, "[{0}] Status na Nuvem: {1}", (svcFresh || _currentBadgeText == "CONECTADO") ? "OK" : "ALERTA", _engine.StatusText));
                sb.AppendLine(string.Format(CultureInfo.InvariantCulture, "     Último heartbeat do serviço: {0} (intervalo {1}s)", hbUtc.HasValue ? hbUtc.Value.ToLocalTime().ToString("dd/MM/yyyy HH:mm:ss", CultureInfo.InvariantCulture) : "aguardando", health.heartbeatSeconds));
                sb.AppendLine(string.Format(CultureInfo.InvariantCulture, "[{0}] Matricula: {1}  |  Empresa: {2}  |  ID: {3}", _engine.Enrolled ? "OK" : "PENDENTE", _engine.Enrolled ? "Ativa" : "Não matriculado", string.IsNullOrEmpty(_engine.TenantId) ? "-" : _engine.TenantId, _engine.AccessId));
                sb.AppendLine(string.Format(CultureInfo.InvariantCulture, "[OK] Equipamento: {0}  |  Patrimônio: {1}  |  Usuário: {2}", Environment.MachineName, patrimonyLabel, Environment.UserName));
                sb.AppendLine(string.Format(CultureInfo.InvariantCulture, "[{0}] Rede (IPv4 / MAC): {1} / {2}", string.IsNullOrEmpty(ip) ? "AVISO" : "OK", string.IsNullOrEmpty(ip) ? "sem IP" : ip, string.IsNullOrEmpty(mac) ? "sem MAC" : mac));
                bool accessCtrl = svcUp ? health.accessControlActive : _engine.AccessControlActive;
                int blockedDomCount = svcUp ? health.blockedDomainsCount : AccessPolicyEnforcer.LastBlockedDomainsCount;
                string accessCtrlText = LocalPolicy.DisableAccessControl
                    ? "Travado por GPO local"
                    : (accessCtrl ? string.Format(CultureInfo.InvariantCulture, "Ativo ({0} domínio(s) bloqueado(s))", blockedDomCount) : "Inativo");
                sb.AppendLine(string.Format(CultureInfo.InvariantCulture, "[OK] Política Remota: {0}  |  Anti-Standby AC: {1}  |  Restrição Web/Apps: {2}", Ui.FormatPolicyPt(policyMode), keepAc ? "Ativo" : "Inativo", accessCtrlText));
                sb.AppendLine(string.Format(CultureInfo.InvariantCulture, "[OK] Recursos: CPU {0}% | RAM {1}% ({2}/{3} GB) | Disco {4}% ({5} GB livres)", cpu, ramPct, ramUsed, ramTotal, diskPct, diskFree));
                string err = !string.IsNullOrEmpty(health.lastError) ? health.lastError : _engine.LastErrorMessage;
                if (!string.IsNullOrEmpty(err) && _currentBadgeText != "CONECTADO")
                {
                    sb.AppendLine();
                    sb.AppendLine("Último aviso técnico: " + err);
                }
                _diagBox.Text = sb.ToString();
            }

            CheckBinaryUpdated();
        }

        private void CheckBinaryUpdated()
        {
            if (_binaryWriteUtc == DateTime.MinValue) return;
            try
            {
                string installed = Path.GetFullPath(AgentPaths.InstalledExe);
                if (!File.Exists(installed)) return;
                DateTime latest = File.GetLastWriteTimeUtc(installed);
                if (latest > _binaryWriteUtc.AddSeconds(2))
                {
                    AgentLog.Write("Binario atualizado em disco detectado; reiniciando bandeja para versao nova.");
                    if (_tray != null) _tray.Visible = false;
                    StopBackground();
                    Program.ReleaseTrayLock();
                    try { Process.Start(installed, "--tray"); } catch { }
                    Application.Exit();
                }
            }
            catch { }
        }

        private void BuildTray()
        {
            ContextMenu menu = new ContextMenu();
            menu.MenuItems.Add("Abrir Nexus ITAM", delegate { ShowWindow(); });
            menu.MenuItems.Add("Copiar ID de acesso (" + _engine.AccessId + ")", delegate { try { Clipboard.SetText(_engine.AccessId); } catch { } });
            menu.MenuItems.Add("Abrir Portal do Colaborador", delegate { OpenPortal(); });
            menu.MenuItems.Add("-");
            menu.MenuItems.Add("Pedir suporte à TI...", delegate { OpenSupport(); });
            menu.MenuItems.Add("Sincronizar inventário", delegate { TriggerInventorySync(); });
            menu.MenuItems.Add("Reconectar agora", delegate { _engine.ReconnectNow(); });
            menu.MenuItems.Add("-");
            _vaultStatusItem = new MenuItem("Nexus Vault", delegate
            {
                if (_vaultFolder.Status.Connected) _vaultFolder.OpenFolder();
                else ShowVaultTab();
            });
            _vaultCloseItem = new MenuItem("Finalizar edições Vault e desbloquear", delegate { _vaultSync.CloseAllSessions(false); });
            _vaultCloseItem.Visible = false;
            menu.MenuItems.Add(_vaultStatusItem);
            menu.MenuItems.Add(_vaultCloseItem);
            _endSessionItem = new MenuItem("Encerrar acesso remoto", delegate { _engine.EndSessionByUser(); });
            _endSessionItem.Visible = false;
            menu.MenuItems.Add(_endSessionItem);
            menu.MenuItems.Add("Privacidade", delegate { ShowPrivacy(); });
            // Instalado, o servico segue rodando; a bandeja so sai no modo portatil.
            if (!AgentEngine.ServiceRunning())
            {
                menu.MenuItems.Add("-");
                menu.MenuItems.Add("Sair", delegate
                {
                    _tray.Visible = false;
                    StopBackground();
                    Application.Exit();
                });
            }

            _tray = new NotifyIcon();
            _tray.Icon = Icon;
            _tray.Text = SafeTrayTooltip("Nexus ITAM - ID " + _engine.AccessId);
            _tray.ContextMenu = menu;
            _tray.Visible = true;
            _tray.DoubleClick += delegate { ShowWindow(); };
        }

        // ---- pasta do Nexus Vault: segunda bandeja (nuvem) e janela pequena ----

        private void BuildCloudTray()
        {
            _flyout = new VaultFlyout(_vaultFolder,
                delegate(Control anchor, Point at) { CloudMenu().Show(anchor, at); },
                delegate { OpenPortal("/?tab=cloud"); },
                delegate(VaultFolderStatus s, Control anchor)
                {
                    if (s.State == "revoked" || s.State == "folder_missing") FolderPrimary();
                    else PauseOrResume(anchor);
                });
            _cloudTray = new NotifyIcon();
            _cloudTray.MouseUp += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                // O mesmo clique que fecha a janela (perda de foco) nao pode reabri-la.
                if ((DateTime.UtcNow - _flyout.HiddenAtUtc).TotalMilliseconds < 350) return;
                _flyout.ShowNear(Cursor.Position);
            };
            _cloudTray.DoubleClick += delegate { _vaultFolder.OpenFolder(); };
            _cloudTray.BalloonTipClicked += delegate { _flyout.ShowNear(Cursor.Position); };
            ContextMenu menu = new ContextMenu();
            menu.Popup += delegate { FillCloudMenu(menu); };
            menu.MenuItems.Add("-"); // sem itens o Popup nao dispara
            _cloudTray.ContextMenu = menu;
        }

        private ContextMenu CloudMenu()
        {
            ContextMenu menu = new ContextMenu();
            FillCloudMenu(menu);
            return menu;
        }

        private void FillCloudMenu(ContextMenu menu)
        {
            VaultFolderStatus s = _vaultFolder.Status;
            menu.MenuItems.Clear();
            menu.MenuItems.Add("Abrir a pasta", delegate { _vaultFolder.OpenFolder(); }).DefaultItem = true;
            menu.MenuItems.Add("Ver no portal", delegate { OpenPortal("/?tab=cloud"); });
            menu.MenuItems.Add("-");
            if (s.State == "folder_missing") menu.MenuItems.Add("Recriar a pasta", delegate { _vaultFolder.RecreateFolder(); });
            if (s.State == "revoked") menu.MenuItems.Add("Conectar de novo…", delegate { FolderPrimary(); });
            if (s.Live)
            {
                menu.MenuItems.Add("Sincronizar agora", delegate { _vaultFolder.SyncNow(); });
                if (s.State == "paused") menu.MenuItems.Add("Retomar a sincronização", delegate { _vaultFolder.Resume(); });
                else menu.MenuItems.Add("Pausar a sincronização", PauseOptions());
                menu.MenuItems.Add("-");
            }
            menu.MenuItems.Add("Configurações", delegate { ShowVaultTab(); });
            if (s.LogPath.Length > 0 && File.Exists(s.LogPath))
            {
                menu.MenuItems.Add("Registro para a TI", delegate
                {
                    try { Process.Start(new ProcessStartInfo(s.LogPath) { UseShellExecute = true }); } catch { }
                });
            }
            menu.MenuItems.Add("Desconectar este computador…", delegate { AskDisconnect(); }).Enabled = s.Connected && s.State != "busy";
        }

        private MenuItem[] PauseOptions()
        {
            List<MenuItem> items = new List<MenuItem>();
            foreach (int hours in new int[] { 2, 8, 24 })
            {
                int h = hours;
                items.Add(new MenuItem("Por " + h + " horas", delegate { _vaultFolder.Pause(h * 60); }));
            }
            return items.ToArray();
        }

        private void PauseOrResume(Control anchor)
        {
            if (_vaultFolder.Status.State == "paused")
            {
                _vaultFolder.Resume();
                return;
            }
            new ContextMenu(PauseOptions()).Show(anchor, new Point(0, anchor.Height));
        }

        private void FolderPrimary()
        {
            VaultFolderStatus s = _vaultFolder.Status;
            if (s.State == "blocked" || s.State == "unauthorized" || !_engine.VaultAuthorized) return;
            if (s.State == "folder_missing") _vaultFolder.RecreateFolder();
            else if (s.State == "revoked" || !s.Connected) OpenPortal("/?tab=cloud&conectar=1");
            else _vaultFolder.OpenFolder();
        }

        private void AskDisconnect()
        {
            VaultFolderStatus s = _vaultFolder.Status;
            if (!s.Connected) return;
            using (VaultDisconnectDialog dlg = new VaultDisconnectDialog(s))
            {
                if (dlg.ShowDialog(Visible ? this : null) == DialogResult.OK) _vaultFolder.Disconnect(dlg.DeleteLocal);
            }
        }

        private void ShowVaultTab()
        {
            SelectTab(2);
            ShowWindow();
        }

        private void RenderVaultFolder()
        {
            VaultFolderStatus s = _vaultFolder.Status;
            string headline = VaultFolderText.Headline(s);
            bool connected = s.Connected;
            int editing = _vaultSync.ActiveCount;

            bool vaultAllowed = _engine.VaultAuthorized;
            bool restricted = !vaultAllowed || s.State == "blocked" || s.State == "unauthorized";
            _vaultHomeVal.Text = restricted ? headline
                : connected ? headline
                : editing > 0 ? string.Format(CultureInfo.InvariantCulture, "{0} arquivo(s) aberto(s)", editing)
                : "Pasta não conectada";
            _vaultHomeVal.ForeColor = restricted ? Ui.Muted
                : !connected ? (editing > 0 ? Ui.Brand : Ui.Muted)
                : s.State == "up_to_date" ? Ui.GreenText
                : s.State == "attention" ? Ui.AmberText
                : s.State == "revoked" || s.State == "folder_missing" ? Ui.RedText
                : Ui.Brand;
            if (_vaultStatusItem != null)
            {
                _vaultStatusItem.Enabled = !restricted;
                _vaultStatusItem.Text = restricted
                    ? "Nexus Vault: " + headline.ToLowerInvariant()
                    : connected ? "Nexus Vault: " + headline.ToLowerInvariant() + " (abrir pasta)" : "Nexus Vault: conectar a pasta…";
            }

            _folderHeadline.Text = headline;
            _folderDetail.Text = VaultFolderText.Detail(s);
            _folderPath.Text = connected && !restricted ? s.Owner + " · " + s.Root : "";
            _folderStorage.Text = restricted ? "" : VaultFolderText.Storage(s);
            _folderBar.Parent.Visible = !restricted && s.QuotaBytes > 0;
            if (!restricted && s.QuotaBytes > 0)
            {
                double part = Math.Max(0.0, Math.Min(1.0, (double)s.UsedBytes / s.QuotaBytes));
                _folderBar.Width = (int)(_folderBar.Parent.Width * part);
                _folderBar.BackColor = part >= 0.9 ? Ui.Red : part >= 0.8 ? Ui.Amber : Ui.Brand;
            }
            _folderPrimary.Text = s.State == "unauthorized" ? "Aguardando liberação da TI"
                : s.State == "blocked" ? "Desativado pela TI"
                : s.State == "folder_missing" ? "Recriar a pasta"
                : s.State == "revoked" ? "Conectar de novo"
                : connected ? "Abrir a pasta"
                : "Conectar pelo portal";
            _folderPrimary.Enabled = !restricted && s.State != "busy" && s.State != "unavailable";
            _folderOnline.Visible = connected && !restricted;
            _folderSync.Visible = connected && !restricted;
            _folderSync.Enabled = s.Live && !restricted;
            _folderPause.Visible = connected && !restricted;
            _folderPause.Enabled = s.Live && !restricted;
            _folderPause.Text = s.State == "paused" ? "Retomar" : "Pausar";
            _folderDisconnect.Visible = connected && !restricted;
            _folderDisconnect.Enabled = s.State != "busy" && !restricted;
            _folderGlyph.Invalidate();

            if (_cloudTray != null)
            {
                string key = VaultGlyph.SignFor(s) + VaultFolderText.Tone(s).ToArgb().ToString(CultureInfo.InvariantCulture);
                if (key != _cloudIconKey)
                {
                    _cloudIconKey = key;
                    IntPtr old = _cloudIcon;
                    using (Bitmap bmp = VaultGlyph.Tray(s, Math.Max(16, SystemInformation.SmallIconSize.Width))) _cloudIcon = bmp.GetHicon();
                    _cloudTray.Icon = Icon.FromHandle(_cloudIcon);
                    if (old != IntPtr.Zero) NativeMethods.DestroyIcon(old);
                }
                _cloudTray.Text = SafeTrayTooltip((s.DisplayName.Length > 0 ? s.DisplayName : "Nexus Vault") + "\n" + headline);
                bool show = !restricted && (connected || s.State == "busy");
                if (_cloudTray.Visible != show) _cloudTray.Visible = show;
            }
            if (_flyout != null) _flyout.Follow(s);
        }

        private void ShowWindow()
        {
            RefreshAllViews();
            Show();
            WindowState = FormWindowState.Normal;
            Activate();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
                return;
            }
            if (_tray != null) _tray.Visible = false;
            _vaultFolder.Stop();
            _vaultSync.Stop();
            if (_cloudTray != null) _cloudTray.Visible = false;
            base.OnFormClosing(e);
        }

        private void OpenSupport()
        {
            if (!_engine.Enrolled)
            {
                MessageBox.Show(this, "Este computador ainda não está conectado à empresa.", "Nexus ITAM", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            using (SupportDialog dlg = new SupportDialog())
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                _engine.RequestSupport(dlg.Issue, dlg.Priority);
                _tray.ShowBalloonTip(4000, "Nexus ITAM", "Pedido enviado. A TI foi avisada e pode pedir acesso à sua tela.", ToolTipIcon.Info);
            }
        }

        private void ShowPrivacy()
        {
            MessageBox.Show(this, Ui.PrivacyText, "Nexus ITAM - Privacidade", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void StartSetup()
        {
            using (SetupDialog dlg = new SetupDialog(_config))
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                AgentConfig cfg = AgentConfig.Load(null);
                cfg.tenantId = dlg.TenantId;
                cfg.agentToken = dlg.Token;
                // Arquivo temporario no perfil do usuario: o token nao vai para a linha de comando.
                string temp = Path.Combine(AgentPaths.UserDir, "setup-" + Guid.NewGuid().ToString("N") + ".json");
                if (!cfg.SaveTo(temp))
                {
                    MessageBox.Show(this, "Não foi possível preparar a instalação.", "Nexus ITAM", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo(Application.ExecutablePath, "--install --no-tray --quiet --config=\"" + temp + "\"");
                    psi.UseShellExecute = true;
                    psi.Verb = "runas";
                    using (Process p = Process.Start(psi))
                    {
                        p.WaitForExit();
                        if (p.ExitCode == 0)
                        {
                            MessageBox.Show(this, "Computador conectado. O agente instalado já está em execução.", "Nexus ITAM", MessageBoxButtons.OK, MessageBoxIcon.Information);
                            _tray.Visible = false;
                            StopBackground();
                            // Esta bandeja (portatil) da lugar a instalada, sem privilegios elevados.
                            Program.ReleaseTrayLock();
                            try { Process.Start(AgentPaths.InstalledExe, "--tray"); } catch { }
                            Application.Exit();
                        }
                        else
                        {
                            MessageBox.Show(this, "A instalação falhou (código " + p.ExitCode + "). Detalhes em " +
                                Path.Combine(AgentPaths.MachineDir, "logs", "install.log"), "Nexus ITAM", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        }
                    }
                }
                catch (Win32Exception)
                {
                    MessageBox.Show(this, "A instalação precisa de permissão de administrador.", "Nexus ITAM", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                finally
                {
                    try { File.Delete(temp); } catch { }
                }
            }
        }

        // ---- IAgentUi -------------------------------------------------------

        private void OnUi(MethodInvoker action)
        {
            if (IsDisposed) return;
            try { BeginInvoke(action); } catch { }
        }

        public void SetStatus(string text, Color color)
        {
            OnUi(delegate
            {
                _currentBadgeText = text ?? "INICIANDO";
                _badgeDotColor = color;
                _badge.Text = _currentBadgeText;
                _badge.ForeColor = color;
                _badgePanel.Invalidate();
                _connectBtn.Visible = !_engine.Enrolled;
                UpdateTrayAppearance(_currentBadgeText, color, _engine.SessionActive);
            });
        }

        public void SetSyncText(string text)
        {
            OnUi(delegate
            {
                _sync.Text = text;
                if (_invStatusVal != null) _invStatusVal.Text = text;
            });
        }

        public bool AskConsent(string operatorName)
        {
            bool accepted = false;
            try
            {
                Invoke((MethodInvoker)delegate
                {
                    using (ConsentDialog dlg = new ConsentDialog(operatorName)) accepted = dlg.ShowDialog() == DialogResult.OK;
                });
            }
            catch { }
            return accepted;
        }

        public void ShowSession(bool active, string operatorName)
        {
            OnUi(delegate
            {
                UpdateTrayAppearance(active ? "EM ACESSO REMOTO" : _currentBadgeText, active ? Color.FromArgb(216, 180, 254) : _badgeDotColor, active);
                _endSessionItem.Visible = active;
                if (active)
                {
                    if (_indicator == null || _indicator.IsDisposed) _indicator = new SessionIndicator(delegate { _engine.EndSessionByUser(); });
                    _indicator.SetOperator(operatorName);
                    _indicator.Show();
                    _tray.ShowBalloonTip(4000, "Nexus ITAM - Acesso remoto", operatorName + " está conectado a este computador.", ToolTipIcon.Info);
                }
                else if (_indicator != null && !_indicator.IsDisposed)
                {
                    _indicator.Hide();
                }
            });
        }

        public void ShowMessage(string title, string text)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                MessageBox.Show(text, title, MessageBoxButtons.OK, MessageBoxIcon.Information, MessageBoxDefaultButton.Button1, MessageBoxOptions.DefaultDesktopOnly);
            });
        }

        public void LockScreen()
        {
            NativeMethods.LockWorkStation();
        }

        public void OnVaultAuthorizationChanged()
        {
            _vaultFolder.NotifyAuthorizationChanged();
            OnUi(delegate { RenderVaultFolder(); });
        }

        // ---- IVaultSyncUi ---------------------------------------------------

        public void OnVaultSyncChanged(int activeCount, string summaryLine)
        {
            OnUi(delegate
            {
                if (_vaultLine != null) _vaultLine.Text = summaryLine;
                if (_vaultSyncNowBtn != null) _vaultSyncNowBtn.Enabled = activeCount > 0;
                if (_vaultCloseAllBtn != null) _vaultCloseAllBtn.Enabled = activeCount > 0;
                if (_vaultCloseItem != null) _vaultCloseItem.Visible = activeCount > 0;
            });
        }

        public void ShowVaultBalloon(string title, string text, ToolTipIcon icon)
        {
            OnUi(delegate
            {
                NotifyIcon from = _cloudTray != null && _cloudTray.Visible ? _cloudTray : _tray;
                if (from != null && !string.IsNullOrEmpty(text)) from.ShowBalloonTip(5000, title, text, icon);
            });
        }

        public void OnVaultConnectRequested(string apiBase, string code)
        {
            _vaultFolder.Connect(apiBase, code);
        }

        // ---- IVaultFolderUi -------------------------------------------------

        public void OnVaultFolderChanged(VaultFolderStatus status)
        {
            // Uma copia de 500 arquivos gera centenas de eventos: um desenho pendente por vez.
            if (Interlocked.Exchange(ref _folderRenderQueued, 1) == 1) return;
            OnUi(delegate
            {
                Interlocked.Exchange(ref _folderRenderQueued, 0);
                RenderVaultFolder();
            });
        }

        public void ShowVaultMessage(string text, MessageBoxIcon icon)
        {
            OnUi(delegate
            {
                using (Form front = new Form())
                {
                    front.TopMost = true;
                    MessageBox.Show(front, text, "Nexus Vault", MessageBoxButtons.OK, icon);
                }
            });
        }

        public void OpenInExplorer(string path, bool select)
        {
            try
            {
                string explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
                Process.Start(explorer, (select ? "/select," : "") + "\"" + path + "\"");
            }
            catch (Exception ex)
            {
                AgentLog.Write("Abrir a pasta do Nexus Vault: {0}", ex.Message);
            }
        }

        public string ConfirmVaultConnect(string name, string email, string company)
        {
            string root = null;
            Invoke((MethodInvoker)delegate
            {
                using (VaultConnectDialog dlg = new VaultConnectDialog(name, email, company))
                {
                    dlg.Shown += delegate { dlg.Activate(); };
                    if (dlg.ShowDialog() == DialogResult.OK) root = dlg.Root;
                }
            });
            return root;
        }
    }

    // -------------------------------------------------------------------------
    // Entrada
    // -------------------------------------------------------------------------
    internal static class Program
    {
        private static Mutex _trayLock;

        public static void ReleaseTrayLock()
        {
            if (_trayLock == null) return;
            try { _trayLock.ReleaseMutex(); } catch { }
            _trayLock.Close();
            _trayLock = null;
        }

        private static string Arg(string[] args, string name)
        {
            foreach (string a in args)
            {
                if (a.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase)) return a.Substring(name.Length + 1).Trim('"', ' ');
            }
            return null;
        }

        private static bool Has(string[] args, string name)
        {
            foreach (string a in args)
            {
                if (string.Equals(a, name, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static void Override(string[] args, AgentConfig cfg)
        {
            string v;
            if ((v = Arg(args, "--tenantId")) != null) cfg.tenantId = v;
            if ((v = Arg(args, "--agentToken")) != null) cfg.agentToken = v;
            if ((v = Arg(args, "--projectId")) != null) cfg.projectId = v;
            if ((v = Arg(args, "--apiKey")) != null) cfg.apiKey = v;
            if ((v = Arg(args, "--patrimony")) != null) cfg.patrimony = v;
            if ((v = Arg(args, "--firestoreBase")) != null) cfg.firestoreBase = v;
            if ((v = Arg(args, "--authBase")) != null) cfg.authBase = v;
            if ((v = Arg(args, "--tokenBase")) != null) cfg.tokenBase = v;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            args = args ?? new string[0];
            Http.Configure();
            string dataDir = Arg(args, "--dataDir");
            if (!string.IsNullOrEmpty(dataDir)) AgentPaths.DataDir = Path.GetFullPath(dataDir);

            if (Has(args, "--service"))
            {
                AgentLog.Init("service");
                if (!Environment.UserInteractive)
                {
                    ServiceBase.Run(new AgentService());
                    return 0;
                }
                // Diagnostico em primeiro plano (sem SCM).
                AgentPaths.Resolve();
                AgentConfig cfg = AgentConfig.Load(null);
                Override(args, cfg);
                AgentEngine engine = new AgentEngine(true, cfg, null);
                if (Has(args, "--once")) return engine.RunOnce(Has(args, "--inventory"));
                engine.Start();
                Thread.Sleep(Timeout.Infinite);
                return 0;
            }

            // Executavel NOVO de uma atualizacao verificada (lancado pelo servico, como SYSTEM).
            for (int i = 0; i < args.Length; i++)
            {
                if (!string.Equals(args[i], "--apply-update", StringComparison.OrdinalIgnoreCase)) continue;
                AgentLog.Init("update");
                AgentPaths.DataDir = AgentPaths.MachineDir;
                return AgentUpdater.Apply(i + 1 < args.Length ? args[i + 1] : "");
            }

            if (Has(args, "--install") || Has(args, "--enroll"))
            {
                AgentLog.Init("install");
                if (Has(args, "--install")) AgentPaths.DataDir = AgentPaths.MachineDir;
                AgentConfig cfg = AgentConfig.Load(Arg(args, "--config"));
                Override(args, cfg);
                string temp = Arg(args, "--config");
                string error;
                int code = Has(args, "--install") ? Installer.Install(cfg, !Has(args, "--no-tray"), out error) : Installer.Enroll(cfg, out error);
                if (!string.IsNullOrEmpty(temp)) { try { File.Delete(temp); } catch { } }
                if (code != 0) AgentLog.Write("Falha ({0}): {1}", code, error);
                if (code != 0 && Environment.UserInteractive && !Has(args, "--quiet"))
                {
                    MessageBox.Show(error ?? ("Falha " + code), "Nexus ITAM", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return code;
            }

            if (Has(args, "--uninstall"))
            {
                AgentLog.Init("install");
                return Installer.Uninstall(AgentConfig.Load(null));
            }

            if (Has(args, "--register-protocol"))
            {
                AgentLog.Init("protocol");
                string targetExe = File.Exists(AgentPaths.InstalledExe) ? AgentPaths.InstalledExe : Application.ExecutablePath;
                if (Installer.IsAdmin()) ProtocolRegistrar.RegisterMachine(targetExe);
                ProtocolRegistrar.RegisterUser(targetExe);
                return 0;
            }

            // Menu do botao direito na pasta do Nexus Vault: --vault-item <acao> "<caminho>"
            int item = Array.FindIndex(args, delegate(string a) { return string.Equals(a, "--vault-item", StringComparison.OrdinalIgnoreCase); });
            if (item >= 0)
            {
                AgentLog.Init("vault-item-" + Environment.UserName);
                Application.EnableVisualStyles();
                return item + 2 < args.Length ? VaultExplorerMenu.Run(args[item + 1], args[item + 2]) : 2;
            }

            if (Has(args, "--vault-open"))
            {
                AgentLog.Init("vault-open-" + Environment.UserName);
                string uriArg = Arg(args, "--vault-open");
                if (string.IsNullOrEmpty(uriArg))
                {
                    for (int i = 0; i < args.Length; i++)
                    {
                        if (string.Equals(args[i], "--vault-open", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                        {
                            uriArg = args[i + 1];
                            break;
                        }
                    }
                }
                string err;
                if (!ProtocolRegistrar.EnqueueVaultRequest(uriArg, out err))
                {
                    AgentLog.Write("Vault-open recusado: {0}", err);
                    if (Environment.UserInteractive)
                    {
                        MessageBox.Show(err, "Nexus Vault Auto-Sync", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                    return 2;
                }
                // Se a bandeja ja estiver rodando, o evento VaultEventName ja disparou a abertura.
                // Caso contrario, inicia a bandeja silenciosamente para processar o arquivo agora.
                bool trayAlreadyRunning;
                using (Mutex probe = new Mutex(false, "Local\\NexusITAMAgentTray", out trayAlreadyRunning))
                {
                    // Se createdNew == true, nenhuma bandeja estava ativa nesta sessao.
                }
                if (trayAlreadyRunning)
                {
                    try
                    {
                        string launchExe = File.Exists(AgentPaths.InstalledExe) ? AgentPaths.InstalledExe : Application.ExecutablePath;
                        Process.Start(new ProcessStartInfo(launchExe, "--tray") { UseShellExecute = false });
                    }
                    catch { }
                }
                return 0;
            }

            // Bandeja: uma por sessao de usuario.
            AgentLog.Init("tray-" + Environment.UserName);
            AgentPaths.Resolve();
            ProtocolRegistrar.RegisterUser(Application.ExecutablePath);
            try { NativeMethods.SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            bool createdNew;
            _trayLock = new Mutex(true, "Local\\NexusITAMAgentTray", out createdNew);
            if (!createdNew) return 0;
            AgentConfig trayCfg = AgentConfig.Load(null);
            Override(args, trayCfg);
            bool hidden = Has(args, "--tray") || Has(args, "--silent");
            Application.Run(new MainAgentForm(trayCfg, hidden));
            ReleaseTrayLock();
            return 0;
        }
    }
}
