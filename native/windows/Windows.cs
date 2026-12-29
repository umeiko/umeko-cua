using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static partial class Program
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }

    [DllImport("user32")] private static extern IntPtr GetForegroundWindow();

    private delegate bool EnumProc(IntPtr hwnd, IntPtr data);
    [DllImport("user32")] private static extern bool EnumWindows(EnumProc callback, IntPtr data);
    [DllImport("user32")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32")] private static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("dwmapi")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int data, int size);
    [DllImport("kernel32")] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32")] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder image, ref int size);
    [DllImport("kernel32")] private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

    [DllImport("user32")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] private static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32")] private static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);

    private static void EnableDpiAwareness()
    {
        var perMonitorV2 = new IntPtr(-4);
        if (!SetProcessDpiAwarenessContext(perMonitorV2) &&
            SetThreadDpiAwarenessContext(perMonitorV2) == IntPtr.Zero)
            throw new InvalidOperationException("Per-monitor V2 DPI awareness required.");
    }

    private sealed class Target
    {
        internal string Id;
        internal IntPtr Hwnd;
        internal string App, ClassName;
        internal uint Pid, Thread;
        internal long StartTime;
        internal Target RedirectedFrom;
        internal ClientSpace Space;
        internal IntPtr LastChild;

        internal void Check(bool allowMinimized = false)
        {
            Target live = Identify(Hwnd, IsTaskbarClass(ClassName));
            if (live == null || live.Pid != Pid || live.Thread != Thread || live.StartTime != StartTime ||
                live.ClassName != ClassName || live.App != App) throw Stale();
            CheckRelationship(this);
            if (!allowMinimized && IsIconic(Hwnd)) throw new Failure("minimized", "Restore the target window first.");
        }
    }

    private static Failure Stale() { return new Failure("stale_window", "Refresh the application's windows."); }

    private static readonly uint Self = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    [DllImport("user32")] private static extern IntPtr GetShellWindow();
    private static bool IsTaskbarClass(string name)
    {
        return name == "Shell_TrayWnd" || name == "Shell_SecondaryTrayWnd";
    }

    private static bool ProtectedApp(string name)
    {
        return string.Equals(name,"LockApp",StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name,"LogonUI",StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name,"consent",StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsProtectedSurface(IntPtr hwnd)
    {
        uint pid;
        if (GetWindowThreadProcessId(hwnd,out pid) == 0) return true;
        try {
            using (var proc = System.Diagnostics.Process.GetProcessById((int)pid))
                return ProtectedApp(proc.ProcessName);
        }
        catch (System.ComponentModel.Win32Exception) { return true; }
        catch (ArgumentException) { return true; }
        catch (InvalidOperationException) { return true; }
    }

    private static Target Identify(IntPtr hwnd, bool displayInput = false)
    {
        int cloaked;
        const uint GA_ROOT = 2, PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        if (!IsWindowVisible(hwnd) || GetAncestor(hwnd, GA_ROOT) != hwnd ||
            DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) != 0 || cloaked != 0) return null;
        uint pid;
        uint thread = GetWindowThreadProcessId(hwnd, out pid);
        if (thread == 0 || pid == Self) return null;
        var name = new StringBuilder(256);
        if (GetClassName(hwnd, name, name.Capacity) == 0) return null;
        string className = name.ToString();
        if (className == "Progman" || className == "WorkerW") return null;
        // The taskbar is a display target only. Never grant it as an app window
        // or accept a look-alike from a process other than the current shell.
        if (IsTaskbarClass(className))
        {
            uint shell;
            if (!displayInput || GetWindowThreadProcessId(GetShellWindow(), out shell) == 0 || shell != pid)
                return null;
        }

        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (process == IntPtr.Zero) return null;
        try
        {
            int length = 1024;
            var path = new StringBuilder(length);
            long start, exit, kernel, user;
            uint code;
            if (!QueryFullProcessImageName(process, 0, path, ref length))
            {
                length = 32768;
                path = new StringBuilder(length);
                if (!QueryFullProcessImageName(process, 0, path, ref length)) return null;
            }
            if (!GetProcessTimes(process, out start, out exit, out kernel, out user) ||
                !GetExitCodeProcess(process, out code) || code != 259) return null; // STILL_ACTIVE
            if (ProtectedApp(Path.GetFileNameWithoutExtension(path.ToString()))) return null;
            return new Target { App = path.ToString(), StartTime = start, Pid = pid,
                Thread = thread, ClassName = className, Hwnd = hwnd };
        }
        finally { CloseHandle(process); }
    }

    // Never accept a caller-supplied HWND. Retain a bounded set of helper-local bindings.
    private static readonly Dictionary<string, Target> windows = new Dictionary<string, Target>();
    private static readonly Queue<string> order = new Queue<string>();

    // Bind to the same process launch, HWND, UI thread and class, never title or list index.
    private static Target Bind(Target next)
    {
        foreach (var known in windows.Values)
            if (known.Hwnd == next.Hwnd && known.Pid == next.Pid && known.Thread == next.Thread &&
                known.StartTime == next.StartTime && known.ClassName == next.ClassName && known.App == next.App)
                return known;
        next.Id = Token();
        if (order.Count >= 1024) windows.Remove(order.Dequeue());
        order.Enqueue(next.Id);
        windows.Add(next.Id, next);
        return next;
    }

    private static object Enumerate(string app)
    {
        var seen = new HashSet<string>();
        var result = new List<object>();
        // EnumWindows can omit the focused WinUI window (notably Windows
        // Search). Include that exact window under the usual identity checks.
        IntPtr foreground = GetForegroundWindow();
        EnumProc visit = delegate(IntPtr hwnd, IntPtr ignored) {
            var target = Identify(hwnd);
            if (target == null) return true;
            if (app == null)
            {
                if (seen.Add(target.App))
                    result.Add(new { id = target.App, name = Path.GetFileNameWithoutExtension(target.App) });
            }
            else if (app == target.App)
            {
                var title = new StringBuilder(1024);
                GetWindowText(hwnd, title, title.Capacity);
                target = Bind(target);
                seen.Add(target.Id);
                result.Add(new { id = target.Id, title = title.ToString(), minimized = IsIconic(hwnd) });
            }
            return result.Count < 512;
        };
        visit(foreground,IntPtr.Zero);
        bool completed = EnumWindows(delegate(IntPtr hwnd, IntPtr ignored) {
            return hwnd == foreground || visit(hwnd,ignored);
        }, IntPtr.Zero);
        if (!completed && result.Count < 512) throw new Failure("enumeration_failed", "Window enumeration failed.");
        if (app != null)
        {
            foreach (string key in order.ToArray())
            {
                Target bound;
                if (windows.TryGetValue(key, out bound) && bound.App == app && !seen.Contains(key))
                    windows.Remove(key);
            }
        }
        return result;
    }

    private static Target Resolve(string app, string id, bool input)
    {
        Target target;
        if (!windows.TryGetValue(id, out target) || target.App != app) throw Stale();
        target.Check(input);
        return target;
    }

    private sealed class Frame
    {
        internal readonly string Id = Token();
        internal Target Owner;
        internal int Width, Height;
        internal int Scale = 1;
        internal uint Dpi;
        internal Rectangle Region;
        internal byte[] Preview;
        internal Snapshot NumberedControls;

        internal void Check(Target target)
        {
            Rect rect;
            if (Owner != target || !GetClientRect(target.Hwnd, out rect) || rect.Right != Width ||
                rect.Bottom != Height || GetDpiForWindow(target.Hwnd) != Dpi) throw StaleFrame();
        }
    }

    private static Frame frame;
    private static Failure StaleFrame() { return new Failure("stale_frame", "The window changed during capture."); }

    // PrintWindow can report success without painting. Do not issue a frame
    // token for an all-black client, even if the app intentionally paints black.
    private static bool IsBlack(Bitmap image)
    {
        var area = new Rectangle(0, 0, image.Width, image.Height);
        var pixels = image.LockBits(area, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try
        {
            var row = new byte[image.Width * 3];
            for (int y = 0; y < image.Height; ++y)
            {
                Marshal.Copy(IntPtr.Add(pixels.Scan0, y * pixels.Stride), row, 0, row.Length);
                foreach (byte channel in row) if (channel != 0) return false;
            }
            return true;
        }
        finally { image.UnlockBits(pixels); }
    }

    private static Dictionary<string,object> Screenshot(Target target, Dictionary<string,object> p)
    {
        frame = null;
        Rect rect;
        uint dpi = GetDpiForWindow(target.Hwnd);
        if (!GetClientRect(target.Hwnd, out rect) || dpi == 0 || rect.Right < 1 || rect.Bottom < 1 ||
            (long)rect.Right * rect.Bottom > 12000000 || rect.Right > 32767 || rect.Bottom > 32767)
            throw new Failure("unsupported_size", "Invalid client size or more than 12 megapixels.");
        var next = new Frame { Owner = target, Width = rect.Right, Height = rect.Bottom, Dpi = dpi };
        var region = new Rectangle(0, 0, next.Width, next.Height);
        object raw;
        if (p.TryGetValue("region", out raw))
        {
            var r = raw as Dictionary<string,object>;
            if (r == null) throw new Failure("invalid_params","Expected a region.");
            region = new Rectangle(Number(r,"x"), Number(r,"y"), Number(r,"width"), Number(r,"height"));
            if (region.X < 0 || region.Y < 0 || region.Width <= 0 || region.Height <= 0 ||
                region.Width > next.Width - region.X || region.Height > next.Height - region.Y)
                throw new Failure("invalid_params","Region must be inside the client in native pixels.");
        }
        next.Region = region;
        using (var image = new Bitmap(next.Width, next.Height, PixelFormat.Format24bppRgb))
        using (var stream = new MemoryStream())
        {
            // Ask only this HWND to paint its client. Never fall back to desktop capture.
            using (var graphics = Graphics.FromImage(image))
            {
                graphics.Clear(Color.Black);
                var dc = graphics.GetHdc();
                try
                {
                    target.Check();
                    if (!PrintWindow(target.Hwnd, dc, 1 | 2)) // PW_CLIENTONLY | PW_RENDERFULLCONTENT
                        throw new Failure("capture_failed", "The target could not render its client.");
                }
                finally { graphics.ReleaseHdc(dc); }
            }
            target.Check();
            next.Check(target);
            if (IsBlack(image))
                throw new Failure("capture_blank", "All-black client. No coordinate frame available.");
            if (region.Size == image.Size) image.Save(stream, ImageFormat.Png);
            else using (var crop = image.Clone(region, image.PixelFormat)) crop.Save(stream, ImageFormat.Png);
            // Leave room for JSON metadata inside the host's 16 MiB line limit.
            if ((stream.Length + 2) / 3 * 4 > 15 * 1024 * 1024)
                throw new Failure("image_too_large", "PNG exceeds the inline limit. Resize the window.");
            next.Preview = stream.ToArray();
            frame = next;
            return new Dictionary<string,object> {
                {"data", Convert.ToBase64String(next.Preview)}, {"active", GetForegroundWindow() == target.Hwnd},
                {"mimeType", "image/png"}, {"width", region.Width}, {"height", region.Height}, {"frameId", next.Id}
            };
        }
    }
}
