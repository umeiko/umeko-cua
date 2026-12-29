using System;
using System.Collections;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Params = System.Collections.Generic.Dictionary<string, object>;

internal static partial class Program
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Point { internal int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct GuiThread
    {
        internal int Size, Flags;
        internal IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        internal Rect CaretRect;
    }
    [DllImport("user32")] private static extern bool GetGUIThreadInfo(uint thread, ref GuiThread info);
    [DllImport("user32")] private static extern bool IsChild(IntPtr parent, IntPtr child);
    [DllImport("user32")] private static extern bool ClientToScreen(IntPtr hwnd, ref Point p);
    [DllImport("user32")] private static extern bool ScreenToClient(IntPtr hwnd, ref Point p);
    [DllImport("user32")] private static extern bool PhysicalToLogicalPointForPerMonitorDPI(IntPtr hwnd, ref Point p);
    [DllImport("user32")] private static extern IntPtr ChildWindowFromPointEx(IntPtr hwnd, Point point, uint skip);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern uint MapVirtualKey(uint code, uint mapping);

    // WebView2, Chromium and other embedded controls can own child HWNDs in
    // another process. Descend by HWND, never by the host process ID.
    private static bool InTarget(Target target, IntPtr hwnd)
    {
        return hwnd != IntPtr.Zero && GetAncestor(hwnd, 2) == target.Hwnd;
    }

    private static void Post(IntPtr child, uint msg, int key, int data)
    {
        Indicator.Check();
        if (!PostMessage(child, msg, new IntPtr(key), new IntPtr(data)))
            throw new Failure("dispatch_failed", "The application did not accept the message.");
    }

    private static int Pack(Point p)
    {
        if (p.X < short.MinValue || p.X > short.MaxValue || p.Y < short.MinValue || p.Y > short.MaxValue)
            throw new Failure("invalid_params", "Coordinates exceed message range.");
        return (p.X & 65535) | (p.Y << 16);
    }

    private static IntPtr WindowChildAt(Target target, Point screen)
    {
        IntPtr child = target.Hwnd;
        for (int depth = 0; depth < 32; depth++)
        {
            Point local = screen;
            if (!ScreenToClient(child, ref local)) break;
            IntPtr next = ChildWindowFromPointEx(child, local, 1 | 4);
            if (next == child || next == IntPtr.Zero) break;
            child = next;
        }
        return child;
    }

    // Keep just the transform on the stable window binding. A screenshot
    // can be reused across inputs and other windows' observations.
    private sealed class ClientSpace
    {
        internal string Id;
        internal int X, Y, Scale;
    }

    private static Point ClientPoint(ClientSpace space, Params p)
    {
        int x = Number(p,"x"), y = Number(p,"y");
        object token;
        if (space != null && p.TryGetValue("frameId",out token) && space.Id.Equals(token))
            return new Point { X=space.X+x/space.Scale, Y=space.Y+y/space.Scale };
        return new Point { X=x, Y=y };
    }

    private static bool ForegroundInput(Target target, Params p)
    {
        return Granted(p,"screenControl") && Granted(p,"continuousActivity") &&
            GetForegroundWindow() == target.Hwnd;
    }

    // WebView2 may retain DOM focus inside an iframe while its host owns
    // keyboard focus. Notify its renderer without activating the host.
    private static bool IsChromiumWidget(IntPtr hwnd)
    {
        var name = new System.Text.StringBuilder(128);
        return GetClassName(hwnd,name,name.Capacity) != 0 &&
            name.ToString().StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal);
    }

    private static Params Mouse(Target target, string method, Params p)
    {
        var screen = ClientPoint((target.RedirectedFrom ?? target).Space,p);
        if (!ClientToScreen(target.Hwnd, ref screen)) throw Stale();
        bool scroll = method == "scroll";
        var result = new Params { {"dispatched",true} };
        if (!scroll)
        {
            result["snapped"] = false;
            result["verification"] = "unknown";
            result["x"] = Number(p,"x");
            result["y"] = Number(p,"y");
        }
        if (Granted(p,"continuousActivity"))
            Indicator.Show(target.Hwnd,System.Drawing.Rectangle.Empty,new System.Drawing.Point(screen.X,screen.Y));
        if (ForegroundInput(target,p))
        {
            SendPointer(screen,scroll,p);
            return result;
        }
        // A covered window is deliberately targeted in the background.
        // Do not move the system cursor or click the covering window.
        var child = WindowChildAt(target,screen);
        var origin = new Point();
        if (!ClientToScreen(child, ref origin)) throw Stale();
        PhysicalToLogicalPointForPerMonitorDPI(child, ref screen);
        PhysicalToLogicalPointForPerMonitorDPI(child, ref origin);
        if (scroll)
        {
            Post(child, 0x020A, Number(p,"delta") << 16, Pack(screen));
        }
        else
        {
            target.LastChild = child;
            var name = new System.Text.StringBuilder(128);
            // WinForms tests the physical cursor position on WM_LBUTTONUP.
            // BM_CLICK targets the button even when the window is covered.
            if (GetClassName(child,name,name.Capacity) != 0 &&
                name.ToString().StartsWith("WindowsForms10.BUTTON.",StringComparison.OrdinalIgnoreCase))
                Post(child,0x00F5,0,0);
            else
            {
                int pos = Pack(new Point { X=screen.X-origin.X, Y=screen.Y-origin.Y });
                if (IsChromiumWidget(child))
                {
                    Post(child, 0x0007, 0, 0);
                    Post(child, 0x0200, 0, pos);
                }
                Post(child, 0x0201, 1, pos);
                Post(child, 0x0202, 0, pos);
            }
            if (Granted(p,"continuousActivity")) Indicator.Click();
        }
        return result;
    }

    private static IntPtr KeyRecipient(Target target, IntPtr focus)
    {
        // Browser hosts can keep focus on the shell even after their
        // renderer has received the mouse messages.
        if (InTarget(target, focus) && !IsChild(focus, target.LastChild)) return focus;
        return InTarget(target,target.LastChild) ? target.LastChild : target.Hwnd;
    }

    private static readonly Dictionary<string, int> keys = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) {
        { "Backspace", 8 }, { "Tab", 9 }, { "Enter", 13 }, { "Escape", 27 }, { "Space", 32 },
        { "PageUp", 33 }, { "PageDown", 34 }, { "End", 35 }, { "Home", 36 }, { "ArrowLeft", 37 },
        { "ArrowUp", 38 }, { "ArrowRight", 39 }, { "ArrowDown", 40 }, { "Insert", 45 }, { "Delete", 46 }
    };

    private static void Keyboard(Target target, string method, Params p)
    {
        if (ForegroundInput(target,p))
        {
            DesktopKeys(p,method=="typeText");
            return;
        }
        var info = new GuiThread { Size = Marshal.SizeOf(typeof(GuiThread)) };
        var child = KeyRecipient(target, GetGUIThreadInfo(target.Thread, ref info) ? info.Focus : IntPtr.Zero);
        if (IsChromiumWidget(child)) Post(child, 0x0007, 0, 0);
        if (method == "typeText")
        {
            foreach (char c in Read(p,"text")) Post(child, 0x0102, c, 1);
            return;
        }
        var modifiers = Modifiers(p);
        var key = VirtualKey(p);
        foreach (int code in modifiers) PostKey(child,code,false);
        PostKey(child,key,false);
        PostKey(child,key,true);
        modifiers.Reverse();
        foreach (int code in modifiers) PostKey(child,code,true);
    }

    private static void PostKey(IntPtr child, int vk, bool up)
    {
        int data = 1 | ((int)MapVirtualKey((uint)vk, 0) << 16);
        if (vk >= 33 && vk <= 46) data |= 1 << 24;
        if (up) data |= unchecked((int)0xC0000000);
        Post(child,up ? 0x0101u : 0x0100u,vk,data);
    }

    private static int VirtualKey(Params p)
    {
        string name = Read(p,"key").ToUpperInvariant();
        int vk;
        if (keys.TryGetValue(name,out vk)) return vk;
        if (name.Length == 1 && ((name[0] >= 'A' && name[0] <= 'Z') || (name[0] >= '0' && name[0] <= '9')))
            return name[0];
        int function;
        if (name.StartsWith("F") && int.TryParse(name.Substring(1),out function) && function >= 1 && function <= 24)
            return 111 + function;
        throw new Failure("invalid_params","Unknown key.");
    }

    private static List<int> Modifiers(Params p)
    {
        var result = new List<int>();
        object raw;
        if (!p.TryGetValue("modifiers",out raw)) return result;
        if (!(raw is IList)) throw new Failure("invalid_params","Invalid modifiers.");
        foreach (string item in (IList)raw)
        {
            string name = item.ToLowerInvariant();
            int code = name == "control" || name == "ctrl" ? 17 : name == "shift" ? 16 : name == "alt" ? 18 :
                name == "win" || name == "meta" ? 91 : 0;
            if (code == 0) throw new Failure("invalid_params","Unknown modifier.");
            if (!result.Contains(code)) result.Add(code);
        }
        return result;
    }
}
