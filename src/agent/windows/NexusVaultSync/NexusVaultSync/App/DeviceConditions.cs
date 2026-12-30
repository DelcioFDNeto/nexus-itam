using System.Runtime.InteropServices;
using NexusVaultSync.CloudFiles;
using Windows.Networking.Connectivity;

namespace NexusVaultSync.App;

/// <summary>Quando é melhor não gastar a rede ou a bateria da pessoa sem ela pedir.</summary>
internal static class DeviceConditions
{
    public const string Metered = "metered";
    public const string BatterySaver = "battery_saver";

    /// <summary>Motivo para pausar sozinho, ou null.</summary>
    public static string? ReasonToPause() => IsBatterySaverOn() ? BatterySaver : IsMetered() ? Metered : null;

    private static bool IsBatterySaverOn() => Native.GetSystemPowerStatus(out var s) && s.SystemStatusFlag == 1;

    private static bool IsMetered()
    {
        try
        {
            var cost = NetworkInformation.GetInternetConnectionProfile()?.GetConnectionCost();
            return cost is not null && (cost.NetworkCostType is NetworkCostType.Fixed or NetworkCostType.Variable || cost.Roaming || cost.OverDataLimit);
        }
        catch (COMException)
        {
            return false; // sem a informação, segue sincronizando
        }
    }
}
