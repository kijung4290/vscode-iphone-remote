# Runs ELEVATED from the "VSCodeRemote-PressNo" scheduled task.
# AhnLab dialogs run as administrator, so Windows (UIPI) drops clicks and button
# messages from the normal-rights remote server. This script only presses the
# "No" button of visible AhnLab dialogs and does nothing else.
# Installed to C:\Program Files\VSCodeRemote so only admins can change it.

$code = @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class PressNo {
    public delegate bool EP(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EP cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EP cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
    static string T(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
    static string C(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }

    public static int Run(string noText) {
        var dialogs = new List<IntPtr>();
        EnumWindows((h, l) => {
            if (IsWindowVisible(h) && C(h) == "#32770" && T(h).StartsWith("AhnLab")) dialogs.Add(h);
            return true;
        }, IntPtr.Zero);
        int pressed = 0;
        foreach (var d in dialogs) {
            EnumChildWindows(d, (h, l) => {
                if (C(h) != "Button") return true;
                string t = T(h).Replace("&", "");
                if (t.StartsWith(noText) || t == "No") {
                    PostMessage(h, 0x00F5, IntPtr.Zero, IntPtr.Zero); // BM_CLICK
                    pressed++;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
        }
        return pressed;
    }
}
"@
Add-Type -TypeDefinition $code
# "아니오" written as char codes: Windows PowerShell 5.1 reads BOM-less scripts as ANSI
$noText = -join [char[]](0xC544, 0xB2C8, 0xC624)
[PressNo]::Run($noText) | Out-Null
