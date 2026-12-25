param(
  [int]$TargetPid = 0,
  [string]$Action = 'bg-wheel',
  [string]$TargetTitle = ''
)

# ASCII-only PowerShell helper: sends a single safe scroll/swipe/key message to the
# visible WeChat mini-program drama window (WeChatAppEx* / Chrome_WidgetWin_*)
# without injecting code into WeChat.
#
# v3.2.0:
# - Default actions ('bg-wheel', 'bg-swipe', 'bg-down') post Win32 messages directly
#   to Chrome_RenderWidgetHostHWND via PostMessage: NEVER moves the physical mouse
#   cursor and NEVER steals foreground focus.
# - Physical fallback actions ('swipe', 'wheel', 'down') remain available only when
#   explicitly requested.

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class LvAutoInput {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr p);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hParent, EnumWindowsProc cb, IntPtr p);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT pt);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public InputUnion u;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    const uint INPUT_MOUSE = 0;
    const uint INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint KEYEVENTF_KEYUP = 0x0002;

    const uint WM_KEYDOWN = 0x0100;
    const uint WM_KEYUP = 0x0101;
    const uint WM_MOUSEMOVE = 0x0200;
    const uint WM_LBUTTONDOWN = 0x0201;
    const uint WM_LBUTTONUP = 0x0202;
    const uint WM_MOUSEWHEEL = 0x020A;

    public static void EnableDpiAwareness() {
        try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {
            try { SetProcessDPIAware(); } catch {}
        }
    }

    private static IntPtr MakeLParam(int lo, int hi) {
        uint v = (((uint)(hi & 0xFFFF)) << 16) | ((uint)(lo & 0xFFFF));
        return (IntPtr)(long)v;
    }

    private static IntPtr MakeWheelWParam(int delta) {
        uint v = ((uint)(delta & 0xFFFF)) << 16;
        return (IntPtr)(long)v;
    }

    private static void SendMouseFlag(uint flags, int mouseData) {
        INPUT[] arr = new INPUT[1];
        arr[0].type = INPUT_MOUSE;
        arr[0].u.mi.dwFlags = flags;
        arr[0].u.mi.mouseData = unchecked((uint)mouseData);
        SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
    }

    private static void SendKey(ushort vk) {
        INPUT[] arr = new INPUT[2];
        arr[0].type = INPUT_KEYBOARD;
        arr[0].u.ki.wVk = vk;
        arr[1].type = INPUT_KEYBOARD;
        arr[1].u.ki.wVk = vk;
        arr[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(2, arr, Marshal.SizeOf(typeof(INPUT)));
    }

    public static IntPtr FindWeChatWindow(int targetPid, string targetTitle) {
        IntPtr best = IntPtr.Zero;
        long bestScore = -1;
        string want = string.IsNullOrEmpty(targetTitle) ? "" : targetTitle.Trim();

        EnumWindows(delegate(IntPtr h, IntPtr p) {
            if (!IsWindowVisible(h)) return true;
            StringBuilder cls = new StringBuilder(128);
            GetClassName(h, cls, cls.Capacity);
            if (!cls.ToString().StartsWith("Chrome_WidgetWin")) return true;

            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            int w = r.Right - r.Left;
            int hh = r.Bottom - r.Top;
            if (w < 260 || hh < 360) return true;

            StringBuilder titleSb = new StringBuilder(256);
            GetWindowText(h, titleSb, titleSb.Capacity);
            string title = titleSb.ToString().Trim();
            if (title.Length == 0) return true;

            int pid = 0;
            GetWindowThreadProcessId(h, out pid);
            bool isWeChat = false;
            if (targetPid > 0 && pid == targetPid) {
                isWeChat = true;
            } else {
                try {
                    string pname = System.Diagnostics.Process.GetProcessById(pid).ProcessName;
                    if (pname.StartsWith("WeChatAppEx", StringComparison.OrdinalIgnoreCase)) isWeChat = true;
                } catch {}
            }
            if (!isWeChat) return true;

            long score = (long)w * (long)hh;
            if (targetPid > 0 && pid == targetPid) score += 100000000L;
            if (want.Length > 0 && title.Equals(want, StringComparison.OrdinalIgnoreCase)) score += 500000000L;
            else if (want.Length > 0 && title.IndexOf(want, StringComparison.OrdinalIgnoreCase) >= 0) score += 200000000L;
            if (score > bestScore) {
                bestScore = score;
                best = h;
            }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    public static IntPtr FindRenderChild(IntPtr topHwnd) {
        IntPtr bestRender = IntPtr.Zero;
        long bestArea = -1;
        EnumChildWindows(topHwnd, delegate(IntPtr ch, IntPtr p) {
            StringBuilder cls = new StringBuilder(128);
            GetClassName(ch, cls, cls.Capacity);
            string cname = cls.ToString();
            if (cname.IndexOf("RenderWidgetHost", StringComparison.OrdinalIgnoreCase) >= 0) {
                RECT cr;
                long area = 0;
                if (GetClientRect(ch, out cr)) area = (long)(cr.Right - cr.Left) * (long)(cr.Bottom - cr.Top);
                if (area > bestArea) {
                    bestArea = area;
                    bestRender = ch;
                }
            }
            return true;
        }, IntPtr.Zero);
        return bestRender != IntPtr.Zero ? bestRender : topHwnd;
    }

    public static bool FocusWindow(IntPtr h) {
        if (IsIconic(h)) ShowWindow(h, 9);
        IntPtr fg = GetForegroundWindow();
        if (fg == h) return true;
        uint curTid = GetCurrentThreadId();
        int dummy;
        uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
        uint targetTid = GetWindowThreadProcessId(h, out dummy);

        bool attachedFg = false;
        bool attachedTarget = false;
        try {
            if (fgTid != 0 && fgTid != curTid) attachedFg = AttachThreadInput(curTid, fgTid, true);
            if (targetTid != 0 && targetTid != curTid) attachedTarget = AttachThreadInput(curTid, targetTid, true);
            BringWindowToTop(h);
            SetForegroundWindow(h);
        } finally {
            if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
            if (attachedFg) AttachThreadInput(curTid, fgTid, false);
        }
        if (GetForegroundWindow() != h) {
            SendKey(0x12);
            System.Threading.Thread.Sleep(25);
            BringWindowToTop(h);
            SetForegroundWindow(h);
        }
        System.Threading.Thread.Sleep(70);
        return GetForegroundWindow() == h;
    }

    public static string NextEpisode(IntPtr h, string action) {
        if (h == IntPtr.Zero) return "window_not_found";
        if (action.StartsWith("bg-")) {
            // Pure background PostMessage: NEVER moves cursor, NEVER steals foreground focus
            if (IsIconic(h)) return "window_minimized";
            IntPtr target = FindRenderChild(h);
            RECT cr;
            if (!GetClientRect(target, out cr)) return "rect_failed";
            int cw = cr.Right - cr.Left;
            int ch = cr.Bottom - cr.Top;
            if (cw < 100 || ch < 100) {
                target = h;
                if (!GetClientRect(target, out cr)) return "rect_failed";
                cw = cr.Right - cr.Left;
                ch = cr.Bottom - cr.Top;
            }
            int cx = cw / 2;
            int cy = ch / 2;

            if (action == "bg-wheel") {
                POINT scr = new POINT { X = cx, Y = cy };
                ClientToScreen(target, ref scr);
                IntPtr lp = MakeLParam(scr.X, scr.Y);
                IntPtr wp = MakeWheelWParam(-120);
                for (int i = 0; i < 3; i++) {
                    PostMessage(target, WM_MOUSEWHEEL, wp, lp);
                    if (target != h) PostMessage(h, WM_MOUSEWHEEL, wp, lp);
                    System.Threading.Thread.Sleep(35);
                }
            } else if (action == "bg-swipe") {
                int startY = (int)(ch * 0.68);
                int endY = (int)(ch * 0.22);
                int steps = 12;
                PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, MakeLParam(cx, startY));
                System.Threading.Thread.Sleep(15);
                PostMessage(target, WM_LBUTTONDOWN, new IntPtr(1), MakeLParam(cx, startY));
                System.Threading.Thread.Sleep(20);
                for (int i = 1; i <= steps; i++) {
                    int y = startY + ((endY - startY) * i) / steps;
                    PostMessage(target, WM_MOUSEMOVE, new IntPtr(1), MakeLParam(cx, y));
                    System.Threading.Thread.Sleep(14);
                }
                System.Threading.Thread.Sleep(15);
                PostMessage(target, WM_LBUTTONUP, IntPtr.Zero, MakeLParam(cx, endY));
            } else {
                // bg-down: post VK_DOWN + VK_NEXT directly to render window
                PostMessage(target, WM_KEYDOWN, new IntPtr(0x28), new IntPtr(0x01500001));
                System.Threading.Thread.Sleep(25);
                PostMessage(target, WM_KEYUP, new IntPtr(0x28), unchecked((IntPtr)(long)0xC1500001));
                System.Threading.Thread.Sleep(30);
                PostMessage(target, WM_KEYDOWN, new IntPtr(0x22), new IntPtr(0x01510001));
                System.Threading.Thread.Sleep(25);
                PostMessage(target, WM_KEYUP, new IntPtr(0x22), unchecked((IntPtr)(long)0xC1510001));
            }
            return "ok|bg|" + cw + "x" + ch + "|" + (target != h ? "child" : "top");
        }

        // Optional physical fallback (only when explicitly requested)
        bool fg = FocusWindow(h);
        RECT r;
        if (!GetWindowRect(h, out r)) return "rect_failed";
        int w = r.Right - r.Left;
        int hh = r.Bottom - r.Top;
        int px = r.Left + (w / 2);
        int py = r.Top + (hh / 2);

        POINT savedPt;
        bool hasSaved = GetCursorPos(out savedPt);

        if (action == "down") {
            SetCursorPos(px, py);
            System.Threading.Thread.Sleep(40);
            SendKey(0x28);
            System.Threading.Thread.Sleep(45);
            SendKey(0x22);
        } else if (action == "wheel") {
            SetCursorPos(px, py);
            System.Threading.Thread.Sleep(50);
            SendMouseFlag(MOUSEEVENTF_WHEEL, -360);
            System.Threading.Thread.Sleep(60);
            SendMouseFlag(MOUSEEVENTF_WHEEL, -360);
        } else {
            int startY = r.Top + (int)(hh * 0.68);
            int endY = r.Top + (int)(hh * 0.22);
            int steps = 12;
            SetCursorPos(px, startY);
            System.Threading.Thread.Sleep(50);
            SendMouseFlag(MOUSEEVENTF_LEFTDOWN, 0);
            System.Threading.Thread.Sleep(25);
            for (int i = 1; i <= steps; i++) {
                int y = startY + ((endY - startY) * i) / steps;
                SetCursorPos(px, y);
                System.Threading.Thread.Sleep(16);
            }
            System.Threading.Thread.Sleep(20);
            SendMouseFlag(MOUSEEVENTF_LEFTUP, 0);
        }

        if (hasSaved) {
            System.Threading.Thread.Sleep(40);
            SetCursorPos(savedPt.X, savedPt.Y);
        }
        return "ok|" + (fg ? "fg1" : "fg0") + "|" + r.Left + "," + r.Top + "," + w + "x" + hh + "|phys";
    }
}
'@

[LvAutoInput]::EnableDpiAwareness()
$hwnd = [LvAutoInput]::FindWeChatWindow($TargetPid, $TargetTitle)
if ($hwnd -eq [IntPtr]::Zero) {
    Write-Output '{"ok":false,"reason":"window_not_found"}'
    exit 0
}
$res = [LvAutoInput]::NextEpisode($hwnd, $Action)
if ($res.StartsWith('ok|')) {
    $parts = $res.Split('|')
    $isBg = $parts[1] -eq 'bg'
    $fgBool = if ($parts[1] -eq 'fg1') { 'true' } else { 'false' }
    $bgBool = if ($isBg) { 'true' } else { 'false' }
    $tgt = if ($parts.Length -ge 4) { $parts[3] } else { 'top' }
    Write-Output ('{"ok":true,"action":"' + $Action + '","background":' + $bgBool + ',"foreground":' + $fgBool + ',"target":"' + $tgt + '","rect":"' + $parts[2] + '"}')
} else {
    Write-Output ('{"ok":false,"reason":"' + $res + '"}')
}
