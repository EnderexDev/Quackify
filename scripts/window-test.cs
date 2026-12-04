// Win32 and DevTools helpers for scripts/window-test.ps1. Nothing here moves the real mouse, sends
// a real key or brings a window forward: windows are reached by message (WM_NCHITTEST, PrintWindow,
// ShowWindow with a no-activate command) and the page through WebView2's DevTools port.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class QW
{
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    delegate bool EnumProc(IntPtr h, IntPtr l);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string name, IntPtr dev, IntPtr mode, int flags, uint access, IntPtr sa);
    [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr h);
    [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desk, EnumProc f, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc f, IntPtr l);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, int flags,
        IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
    [DllImport("user32.dll")] static extern IntPtr SendMessageW(IntPtr h, int m, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, int flags);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);

    const uint SWP_NOACTIVATE = 0x10, SWP_NOZORDER = 0x4, SWP_NOOWNERZORDER = 0x200;
    public const int SW_SHOWNOACTIVATE = 4, SW_SHOWMINNOACTIVE = 7, SW_SHOWNA = 8;

    [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, int m, IntPtr w, IntPtr l);

    /// Per-monitor DPI aware (v2), so window coordinates are physical pixels.
    public static void DpiAware() { SetProcessDpiAwarenessContext(new IntPtr(-4)); }

    // ---- The user's foreground window, sampled all along the test ----
    static Thread watcher;
    static volatile bool watching;
    static readonly Dictionary<int, int> seen = new Dictionary<int, int>();
    static readonly Dictionary<int, string> names = new Dictionary<int, string>();

    /// The process name of a PID sampled as foreground, read when first seen (it may exit later).
    public static string NameOf(int pid) { lock (seen) { string n; return names.TryGetValue(pid, out n) ? n : "?"; } }

    /// Samples the user desktop's foreground window every 50 ms, by owning process, until
    /// StopWatch. A test that takes the user's focus shows up here with the app's PID.
    public static void Watch()
    {
        watching = true;
        watcher = new Thread(() => {
            while (watching)
            {
                int pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid);
                lock (seen)
                {
                    int n; seen.TryGetValue(pid, out n); seen[pid] = n + 1;
                    if (n == 0) { try { names[pid] = System.Diagnostics.Process.GetProcessById(pid).ProcessName; } catch { names[pid] = "?"; } }
                }
                Thread.Sleep(50);
            }
        });
        watcher.IsBackground = true;
        watcher.Start();
    }

    /// Stops sampling; returns pid -> samples.
    public static Dictionary<int, int> StopWatch()
    {
        watching = false;
        if (watcher != null) watcher.Join();
        lock (seen) return new Dictionary<int, int>(seen);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WINDOWPLACEMENT { public int length, flags, showCmd; public POINT minPos, maxPos; public RECT normal; }
    [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);

    /// Windows' own record of the window: show state, flags and the rectangle it restores to.
    public static string Placement(IntPtr h)
    {
        return On(() => {
            var p = new WINDOWPLACEMENT(); p.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
            GetWindowPlacement(h, ref p);
            RECT c; GetClientRect(h, out c);
            return string.Format("show={0} flags={1} normal={2},{3},{4},{5} client={6}x{7}", p.showCmd, p.flags,
                p.normal.L, p.normal.T, p.normal.R, p.normal.B, c.R, c.B);
        });
    }

    /// What the taskbar does to a minimised window: WM_SYSCOMMAND SC_RESTORE (posted, no focus asked).
    public static bool SysRestore(IntPtr h) { return On(() => PostMessageW(h, 0x0112, new IntPtr(0xF120), IntPtr.Zero)); }

    // ---- A separate desktop: nothing on it ever shows on the user's screen or takes focus there. ----
    static IntPtr desk = IntPtr.Zero;
    public static string DeskName = null;

    public static bool OpenDesk(string name)
    {
        // DESKTOP_ALL_ACCESS
        desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x01FF, IntPtr.Zero);
        if (desk == IntPtr.Zero) return false;
        DeskName = name;
        return true;
    }

    public static void CloseDesk() { if (desk != IntPtr.Zero) { CloseDesktop(desk); desk = IntPtr.Zero; } DeskName = null; }

    /// Runs f on a thread of the test desktop (when there is one), as user32 expects of a caller
    /// that talks to that desktop's windows.
    public static T On<T>(Func<T> f)
    {
        if (desk == IntPtr.Zero) return f();
        T result = default(T); Exception err = null;
        var t = new Thread(() => {
            try {
                if (!SetThreadDesktop(desk)) throw new Exception("SetThreadDesktop failed: " + Marshal.GetLastWin32Error());
                DpiAware();
                result = f();
            } catch (Exception e) { err = e; }
        });
        t.Start(); t.Join();
        if (err != null) throw err;
        return result;
    }

    /// Starts exe with args, on the test desktop when one is open (the window station's
    /// "WinSta0\name"), with the environment of this process. Returns the PID.
    public static int Launch(string exe, string args)
    {
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        if (DeskName != null) si.lpDesktop = "WinSta0\\" + DeskName;
        PROCESS_INFORMATION pi;
        exe = System.IO.Path.GetFullPath(exe);
        var cmd = new StringBuilder("\"" + exe + "\" " + args);
        if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero,
                System.IO.Path.GetDirectoryName(exe), ref si, out pi))
            throw new Exception("CreateProcess failed: " + Marshal.GetLastWin32Error());
        CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        return pi.dwProcessId;
    }

    // ---- Windows of a process ----
    // Every call below runs on a thread of the test desktop (On), so PowerShell can call them directly.
    public static string ClassOf(IntPtr h) { return On(() => { var c = new StringBuilder(256); GetClassNameW(h, c, 256); return c.ToString(); }); }
    public static string TitleOf(IntPtr h) { return On(() => { var t = new StringBuilder(256); GetWindowTextW(h, t, 256); return t.ToString(); }); }
    public static string Describe(IntPtr h) { return On(() => DescribeHere(h)); }
    public static bool Visible(IntPtr h) { return On(() => IsWindowVisible(h)); }
    public static bool Minimized(IntPtr h) { return On(() => IsIconic(h)); }
    public static bool Maximized(IntPtr h) { return On(() => IsZoomed(h)); }
    public static bool Exists(IntPtr h) { return On(() => IsWindow(h)); }

    public static IntPtr[] TopWindows(int pid)
    {
        return On(() => {
            var list = new List<IntPtr>();
            EnumProc f = (h, l) => { int p; GetWindowThreadProcessId(h, out p); if (p == pid) list.Add(h); return true; };
            if (desk != IntPtr.Zero) EnumDesktopWindows(desk, f, IntPtr.Zero); else EnumWindows(f, IntPtr.Zero);
            GC.KeepAlive(f);
            return list.ToArray();
        });
    }

    public static IntPtr[] Children(IntPtr parent)
    {
        return On(() => {
            var list = new List<IntPtr>();
            EnumProc f = (h, l) => { list.Add(h); return true; };
            EnumChildWindows(parent, f, IntPtr.Zero);
            GC.KeepAlive(f);
            return list.ToArray();
        });
    }

    // ---- Geometry ----
    public static int[] Rect(IntPtr h) { return On(() => { RECT r; GetWindowRect(h, out r); return new[] { r.L, r.T, r.R, r.B }; }); }

    /// The visible frame (DWM extended frame bounds), without the invisible resize margin.
    public static int[] FrameRect(IntPtr h)
    {
        return On(() => {
            RECT r;
            int hr = DwmGetWindowAttribute(h, 9, out r, 16);
            if (hr != 0) throw new Exception(string.Format("DwmGetWindowAttribute failed: 0x{0:X8}", hr));
            return new[] { r.L, r.T, r.R, r.B };
        });
    }

    public static int[] ClientRect(IntPtr h)
    {
        return On(() => {
            RECT r; GetClientRect(h, out r);
            var p = new POINT(); ClientToScreen(h, ref p);
            return new[] { p.X, p.Y, p.X + r.R, p.Y + r.B };
        });
    }

    public static uint Dpi(IntPtr h) { return On(() => GetDpiForWindow(h)); }

    /// Moves and sizes without activating or changing the Z order.
    public static bool Place(IntPtr h, int x, int y, int w, int hh)
    {
        return On(() => SetWindowPos(h, IntPtr.Zero, x, y, w, hh, SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER));
    }

    public static bool Show(IntPtr h, int cmd) { return On(() => ShowWindow(h, cmd)); }

    /// The foreground window of the user desktop (this thread, never the test desktop).
    public static IntPtr Foreground() { return GetForegroundWindow(); }
    public static string DescribeHere(IntPtr h)
    {
        var t = new StringBuilder(256); GetWindowTextW(h, t, 256);
        var c = new StringBuilder(256); GetClassNameW(h, c, 256);
        RECT r; GetWindowRect(h, out r);
        return string.Format("0x{0:X} class={1} title=\"{2}\" visible={3} rect={4},{5} {6}x{7}",
            h.ToInt64(), c, t, IsWindowVisible(h), r.L, r.T, r.R - r.L, r.B - r.T);
    }

    // ---- Hit tests: what Windows asks a window under the cursor (WM_NCHITTEST) ----
    public static int HitTest(IntPtr h, int x, int y)
    {
        // Screen coordinates, signed 16 bits each, in the low 32 bits.
        int l = unchecked((y << 16) | (x & 0xFFFF));
        return On(() => (int)SendMessageW(h, 0x84, IntPtr.Zero, new IntPtr(l)).ToInt64());
    }

    /// The window the system would pick under a screen point (the deepest visible one).
    public static IntPtr Under(int x, int y) { return On(() => { var p = new POINT { X = x, Y = y }; return WindowFromPoint(p); }); }

    public static string HitName(int code)
    {
        switch (code)
        {
            case -1: return "TRANSPARENT"; case 0: return "NOWHERE"; case 1: return "CLIENT"; case 2: return "CAPTION";
            case 10: return "LEFT"; case 11: return "RIGHT"; case 12: return "TOP"; case 13: return "TOPLEFT";
            case 14: return "TOPRIGHT"; case 15: return "BOTTOM"; case 16: return "BOTTOMLEFT"; case 17: return "BOTTOMRIGHT";
            default: return code.ToString();
        }
    }

    // ---- Capture: PrintWindow with PW_RENDERFULLCONTENT, which works with the window covered or off screen ----
    public static string Shot(IntPtr h, string path) { return On(() => ShotHere(h, path)); }
    static string ShotHere(IntPtr h, string path)
    {
        RECT r; GetWindowRect(h, out r);
        int w = r.R - r.L, hh = r.B - r.T;
        if (w <= 0 || hh <= 0) return "empty rect";
        using (var bmp = new Bitmap(w, hh, PixelFormat.Format32bppArgb))
        {
            using (var g = Graphics.FromImage(bmp))
            {
                IntPtr dc = g.GetHdc();
                bool ok = PrintWindow(h, dc, 2);
                g.ReleaseHdc(dc);
                if (!ok) return "PrintWindow failed";
            }
            // The share of pixels that are not plain black: a page that never painted is all black.
            int lit = 0, n = 0;
            for (int y = 0; y < hh; y += 7) for (int x = 0; x < w; x += 7) { n++; var c = bmp.GetPixel(x, y); if (c.R + c.G + c.B > 24) lit++; }
            bmp.Save(path, ImageFormat.Png);
            return string.Format("{0}x{1} lit={2:0}%", w, hh, 100.0 * lit / n);
        }
    }
}

/// One DevTools session over a websocket: commands answered by id; events are read and dropped.
/// After a timeout the session is closed: the receive still pending on the socket would make the
/// next one throw, and its late answer would be read as another command's.
public class Cdp : IDisposable
{
    readonly ClientWebSocket ws = new ClientWebSocket();
    int next = 0;
    bool broken = false;

    public Cdp(string url)
    {
        ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(10);
        // Cancelled after 10 s, and the socket let go before any error leaves.
        using (var cts = new CancellationTokenSource(10000))
        {
            try { ws.ConnectAsync(new Uri(url), cts.Token).Wait(); }
            catch (AggregateException e) { Dispose(); throw new Exception("DevTools websocket " + url + ": " + e.GetBaseException().Message); }
        }
        if (ws.State != WebSocketState.Open) { Dispose(); throw new Exception("DevTools websocket did not open: " + url); }
    }

    /// Sends method with params (a JSON object; null or empty for none) and returns the raw JSON answer.
    public string Send(string method, string paramsJson, int timeoutMs = 20000)
    {
        if (broken) throw new Exception("DevTools: the session ended after a timeout; connect again");
        int id = ++next;
        string msg = "{\"id\":" + id + ",\"method\":\"" + method + "\",\"params\":" + (string.IsNullOrWhiteSpace(paramsJson) ? "{}" : paramsJson) + "}";
        var bytes = Encoding.UTF8.GetBytes(msg);
        ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None).Wait();
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        var buf = new byte[1 << 16];
        while (DateTime.UtcNow < deadline)
        {
            // Bytes first, decoded once: a character split between two reads stays whole.
            var whole = new System.IO.MemoryStream();
            WebSocketReceiveResult res;
            do
            {
                var task = ws.ReceiveAsync(new ArraySegment<byte>(buf), CancellationToken.None);
                if (!task.Wait(deadline - DateTime.UtcNow > TimeSpan.Zero ? deadline - DateTime.UtcNow : TimeSpan.Zero))
                    return Fail(method);
                res = task.Result;
                whole.Write(buf, 0, res.Count);
            } while (!res.EndOfMessage);
            string text = Encoding.UTF8.GetString(whole.ToArray());
            if (text.StartsWith("{\"id\":" + id + ",")) return text;
        }
        return Fail(method);
    }

    string Fail(string method)
    {
        broken = true;
        try { ws.Abort(); } catch { }
        throw new Exception("DevTools: no answer to " + method + " (session closed)");
    }

    public void Dispose() { try { ws.Abort(); ws.Dispose(); } catch { } }
}
