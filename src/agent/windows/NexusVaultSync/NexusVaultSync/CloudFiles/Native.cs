using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace NexusVaultSync.CloudFiles;

/// <summary>
/// As poucas chamadas do Windows de que o sincronizador precisa: Cloud Files API
/// (cldapi.dll) e sistema de arquivos. Valores e formatos de cfapi.h e winbase.h.
/// Escritas à mão para o programa não depender de nenhum pacote externo.
/// </summary>
internal static unsafe class Native
{
    // ------------------------------------------------------------------
    // Cloud Files: constantes
    // ------------------------------------------------------------------
    public const uint StatePlaceholder = 0x1, StateInSync = 0x8, StatePartiallyOnDisk = 0x20, StateInvalid = 0xFFFFFFFF;

    public const int CallbackFetchData = 0, CallbackCancelFetchData = 2, CallbackNotifyDelete = 9, CallbackNotifyRename = 11, CallbackNone = -1;
    public const uint ConnectRequireProcessInfo = 0x2, ConnectRequireFullFilePath = 0x4;
    public const uint DeleteFlagIsUndelete = 0x2;
    public const uint RenameFlagTargetInScope = 0x4;

    public const int OperationTransferData = 0, OperationRestartHydration = 3, OperationAckDelete = 6, OperationAckRename = 7;
    public const uint RestartHydrationMarkInSync = 0x1;

    public const uint CreateDisableOnDemandPopulation = 0x1, CreateMarkInSync = 0x2;
    public const uint UpdateVerifyInSync = 0x1, UpdateMarkInSync = 0x2, UpdateDehydrate = 0x4, UpdateDisableOnDemandPopulation = 0x10;
    public const uint ConvertMarkInSync = 0x1;
    public const int PinUnspecified = 0, PinPinned = 1;
    public const int PlaceholderInfoStandard = 1;

    public const uint ProviderIdle = 1, ProviderSyncIncremental = 4, ProviderConnectivityLost = 6;

    public const int StatusSuccess = 0;
    public const int StatusCloudFileNetworkUnavailable = unchecked((int)0xC000CF11);
    public const int StatusCloudFileUnsuccessful = unchecked((int)0xC000CF12);
    public const int StatusCloudFileAccessDenied = unchecked((int)0xC000CF18);

    public const int ErrorFileNotFound = 2, ErrorPathNotFound = 3, ErrorAccessDenied = 5, ErrorNoMoreFiles = 18, ErrorSharingViolation = 32;
    public const int HrNotACloudFile = unchecked((int)0x80070178);
    public const int HrNotInSync = unchecked((int)0x80070179);

    // ------------------------------------------------------------------
    // Cloud Files: estruturas
    // ------------------------------------------------------------------
    [StructLayout(LayoutKind.Sequential)]
    public struct CallbackRegistration
    {
        public int Type;
        public IntPtr Callback;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct CallbackInfo
    {
        public uint StructSize;
        public long ConnectionKey;
        public IntPtr CallbackContext;
        public char* VolumeGuidName;
        public char* VolumeDosName;
        public uint VolumeSerialNumber;
        public long SyncRootFileId;
        public IntPtr SyncRootIdentity;
        public uint SyncRootIdentityLength;
        public long FileId;
        public long FileSize;
        public byte* FileIdentity;
        public uint FileIdentityLength;
        public char* NormalizedPath;
        public long TransferKey;
        public byte PriorityHint;
        public IntPtr CorrelationVector;
        public ProcessInfo* Process;
        public long RequestKey;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct ProcessInfo
    {
        public uint StructSize;
        public uint ProcessId;
    }

    /// <summary>Parâmetros de NOTIFY_DELETE e NOTIFY_RENAME (a união começa em 8).</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct DeleteOrRenameParameters
    {
        public uint ParamSize;
        private readonly uint _padding;
        public uint Flags;
        public char* TargetPath;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct OperationInfo
    {
        public uint StructSize;
        public int Type;
        public long ConnectionKey;
        public long TransferKey;
        public IntPtr CorrelationVector;
        public IntPtr SyncStatus;
        public long RequestKey;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct TransferDataParameters
    {
        public uint ParamSize;
        private readonly uint _padding;
        public uint Flags;
        public int CompletionStatus;
        public byte* Buffer;
        public long Offset;
        public long Length;
    }

    /// <summary>Metadados e identidade nulos: recomeça do zero sem mudar o arquivo.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct RestartHydrationParameters
    {
        public uint ParamSize;
        private readonly uint _padding;
        public uint Flags;
        public FsMetadata* Metadata;
        public byte* FileIdentity;
        public uint FileIdentityLength;
    }

    /// <summary>ACK_DELETE e ACK_RENAME têm o mesmo formato.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct AckParameters
    {
        public uint ParamSize;
        private readonly uint _padding;
        public uint Flags;
        public int CompletionStatus;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct FileBasicInfo
    {
        public long CreationTime;
        public long LastAccessTime;
        public long LastWriteTime;
        public long ChangeTime;
        public uint FileAttributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct FsMetadata
    {
        public FileBasicInfo Basic;
        public long FileSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PlaceholderCreateInfo
    {
        public char* RelativeFileName;
        public FsMetadata Metadata;
        public byte* FileIdentity;
        public uint FileIdentityLength;
        public uint Flags;
        public int Result;
        public long CreateUsn;
    }

    /// <summary>CF_PLACEHOLDER_STANDARD_INFO; a identidade vem logo depois dos campos fixos.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct PlaceholderStandardInfo
    {
        public long OnDiskDataSize;
        public long ValidatedDataSize;
        public long ModifiedDataSize;
        public long PropertiesSize;
        public int PinState;
        public int InSyncState;
        public long FileId;
        public long SyncRootFileId;
        public uint FileIdentityLength;
        public byte FileIdentity;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    public delegate void Callback(CallbackInfo* info, void* parameters);

    // ------------------------------------------------------------------
    // Cloud Files: funções
    // ------------------------------------------------------------------
    [DllImport("cldapi.dll", CharSet = CharSet.Unicode)]
    public static extern int CfConnectSyncRoot(string syncRootPath, CallbackRegistration* table, IntPtr context, uint flags, out long connectionKey);

    [DllImport("cldapi.dll")]
    public static extern int CfDisconnectSyncRoot(long connectionKey);

    [DllImport("cldapi.dll")]
    public static extern int CfUpdateSyncProviderStatus(long connectionKey, uint status);

    [DllImport("cldapi.dll")]
    public static extern int CfReportProviderProgress(long connectionKey, long transferKey, long total, long completed);

    [DllImport("cldapi.dll")]
    public static extern int CfExecute(OperationInfo* info, void* parameters);

    [DllImport("cldapi.dll", CharSet = CharSet.Unicode)]
    public static extern int CfCreatePlaceholders(string baseDirectory, PlaceholderCreateInfo* placeholders, uint count, uint flags, out uint processed);

    [DllImport("cldapi.dll")]
    public static extern int CfUpdatePlaceholder(SafeFileHandle file, FsMetadata* metadata, byte* identity, uint identityLength, IntPtr dehydrateRanges, uint rangeCount, uint flags, IntPtr usn, IntPtr overlapped);

    [DllImport("cldapi.dll")]
    public static extern int CfConvertToPlaceholder(SafeFileHandle file, byte* identity, uint identityLength, uint flags, IntPtr usn, IntPtr overlapped);

    [DllImport("cldapi.dll")]
    public static extern int CfRevertPlaceholder(SafeFileHandle file, uint flags, IntPtr overlapped);

    [DllImport("cldapi.dll")]
    public static extern int CfHydratePlaceholder(SafeFileHandle file, long offset, long length, uint flags, IntPtr overlapped);

    [DllImport("cldapi.dll")]
    public static extern int CfDehydratePlaceholder(SafeFileHandle file, long offset, long length, uint flags, IntPtr overlapped);

    [DllImport("cldapi.dll")]
    public static extern int CfSetPinState(SafeFileHandle file, int state, uint flags, IntPtr overlapped);

    [DllImport("cldapi.dll")]
    public static extern int CfGetPlaceholderInfo(SafeFileHandle file, int infoClass, void* buffer, uint length, out uint returned);

    [DllImport("cldapi.dll")]
    public static extern uint CfGetPlaceholderStateFromAttributeTag(uint attributes, uint reparseTag);

    /// <summary>Sem isto o Windows pode esconder deste processo que um arquivo é sob demanda.</summary>
    [DllImport("ntdll.dll")]
    public static extern sbyte RtlSetProcessPlaceholderCompatibilityMode(sbyte mode);
    public const sbyte ExposePlaceholders = 2;

    // ------------------------------------------------------------------
    // Sistema de arquivos
    // ------------------------------------------------------------------
    public const uint FileReadAttributes = 0x80, FileWriteAttributes = 0x100, Delete = 0x10000, WriteDac = 0x40000;
    public const uint ShareRead = 1, ShareWrite = 2, ShareDelete = 4;
    public const uint FlagBackupSemantics = 0x02000000, FlagOpenReparsePoint = 0x00200000;
    public const uint AttributeReadOnly = 0x1, AttributeHidden = 0x2, AttributeSystem = 0x4, AttributeDirectory = 0x10, AttributeNormal = 0x80,
        AttributeReparsePoint = 0x400, AttributePinned = 0x80000, AttributeUnpinned = 0x100000;
    /// <summary>Junção ou link simbólico: aponta para outro lugar (as marcas da nuvem não têm este bit).</summary>
    public const uint TagNameSurrogate = 0x20000000;

    [StructLayout(LayoutKind.Sequential)]
    public struct FileStandardInfo
    {
        public long AllocationSize;
        public long EndOfFile;
        public uint NumberOfLinks;
        public byte DeletePending;
        public byte Directory;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct FileAttributeTagInfo
    {
        public uint FileAttributes;
        public uint ReparseTag;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct FileIdInfo
    {
        public ulong VolumeSerialNumber;
        public ulong FileIdLow;
        public ulong FileIdHigh;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct FindData
    {
        public uint Attributes;
        public uint CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint SizeHigh, SizeLow;
        public uint ReparseTag;
        public uint Reserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string FileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string AlternateFileName;
    }

    public sealed class SafeFindHandle() : SafeHandleZeroOrMinusOneIsInvalid(ownsHandle: true)
    {
        protected override bool ReleaseHandle() => FindClose(handle);
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, void* buffer, uint size);
    public const int FileBasicInfoClass = 0, FileStandardInfoClass = 1, FileAttributeTagInfoClass = 9, FileIdInfoClass = 18;

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetFileInformationByHandle(SafeFileHandle file, int infoClass, void* buffer, uint size);
    public const int FileDispositionInfoClass = 4;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern SafeFindHandle FindFirstFileExW(string pattern, int infoLevel, out FindData data, int searchOp, IntPtr filter, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool FindNextFileW(SafeFindHandle handle, out FindData data);

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FindClose(IntPtr handle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool MoveFileExW(string from, string to, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool RemoveDirectoryW(string path);

    // ------------------------------------------------------------------
    // Energia
    // ------------------------------------------------------------------
    [StructLayout(LayoutKind.Sequential)]
    public struct SystemPowerStatus
    {
        public byte AcLineStatus;
        public byte BatteryFlag;
        public byte BatteryLifePercent;
        /// <summary>1 = economia de bateria ligada.</summary>
        public byte SystemStatusFlag;
        public uint BatteryLifeTime;
        public uint BatteryFullLifeTime;
    }

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetSystemPowerStatus(out SystemPowerStatus status);

    // ------------------------------------------------------------------
    // Erros: sempre IOException ou UnauthorizedAccessException, que é o que o motor trata
    // ------------------------------------------------------------------
    public static Exception ToException(int win32Error, string what)
    {
        var message = $"{what}: {new Win32Exception(win32Error).Message}";
        return win32Error == ErrorAccessDenied
            ? new UnauthorizedAccessException(message)
            : new IOException(message, unchecked((int)0x80070000) | win32Error);
    }

    public static void Check(int hr, string what)
    {
        if (hr >= 0) return;
        throw (hr & 0xFFFF0000) == 0x80070000 ? ToException(hr & 0xFFFF, what) : new IOException($"{what} (0x{hr:X8}).", hr);
    }
}
