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
    [DllImport("user32")] private static extern bool ClientToScreen(IntPtr hwnd, ref Point p);
    [DllImport("user32")] private static extern bool ScreenToClient(IntPtr hwnd, ref Point p);
    [DllImport("user32")] private static extern bool PhysicalToLogicalPointForPerMonitorDPI(IntPtr hwnd, ref Point p);
    [DllImport("user32")] private static extern IntPtr ChildWindowFromPointEx(IntPtr hwnd, Point point, uint skip);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern uint MapVirtualKey(uint code, uint mapping);

    private static bool InTarget(Target target, IntPtr hwnd)
    {
        uint pid;
        return hwnd != IntPtr.Zero && GetAncestor(hwnd, 2) == target.Hwnd &&
            GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == target.Pid;
    }

    private static void Post(Target target, IntPtr child, uint msg, int key, int data)
    {
        if (!InTarget(target, child) || !IsWindowEnabled(child) || !IsWindowEnabled(target.Hwnd) ||
            !IsWindowVisible(child)) throw Stale();
        // Even a partially delivered sequence can change the window's contents.
        frame = null;
        if (!PostMessage(child, msg, new IntPtr(key), new IntPtr(data)))
            throw new Failure("dispatch_failed", "The application did not accept the message.");
    }

    private static int Pack(Point p)
    {
        if (p.X < short.MinValue || p.X > short.MaxValue || p.Y < short.MinValue || p.Y > short.MaxValue)
            throw new Failure("invalid_params", "Coordinates exceed message range.");
        return (p.X & 65535) | (p.Y << 16);
    }

    private static void Mouse(Target target, string method, Params p)
    {
        if (frame == null || Read(p, "frameId") != frame.Id) throw StaleFrame();
        frame.Check(target);
        var screen = new Point { X = Number(p, "x"), Y = Number(p, "y") };
        if (screen.X < 0 || screen.Y < 0 || screen.X >= frame.Region.Width || screen.Y >= frame.Region.Height)
            throw new Failure("invalid_params", "Point lies outside the captured client.");
        screen.X += frame.Region.X;
        screen.Y += frame.Region.Y;
        var child = target.Hwnd;
        if (!ClientToScreen(child, ref screen)) throw Stale();
        if (Granted(p,"continuousActivity"))
        {
            Indicator.Show(target.Hwnd,System.Drawing.Rectangle.Empty,new System.Drawing.Point(screen.X,screen.Y));
            var check = new Point { X = Number(p,"x") + frame.Region.X, Y = Number(p,"y") + frame.Region.Y };
            if (!ClientToScreen(child,ref check) || check.X != screen.X || check.Y != screen.Y) throw StaleFrame();
        }
        // Hit-test only descendants, without consulting the desktop's z-order.
        for (int depth = 0; depth < 32; depth++)
        {
            Point local = screen;
            if (!ScreenToClient(child, ref local)) throw Stale();
            var next = ChildWindowFromPointEx(child, local, 1 | 4); // skip invisible or transparent
            if (next == child) break;
            if (next == IntPtr.Zero || !InTarget(target, next) || depth == 31)
                throw new Failure("unsupported", "Cannot resolve a child within this client.");
            child = next;
        }
        if (method == "click" && InvokeFormsButton(target, child, screen))
        {
            if (Granted(p,"continuousActivity")) Indicator.Click();
            return;
        }
        var origin = new Point();
        if (!ClientToScreen(child, ref origin) || !PhysicalToLogicalPointForPerMonitorDPI(child, ref screen) ||
            !PhysicalToLogicalPointForPerMonitorDPI(child, ref origin)) throw StaleFrame();
        target.Check();
        frame.Check(target);
        if (method == "scroll")
        {
            int delta = Number(p, "delta");
            if (delta == 0 || delta < short.MinValue || delta > short.MaxValue)
                throw new Failure("invalid_params", "Expected a non-zero signed 16-bit wheel delta.");
            Post(target, child, 0x020A, delta << 16, Pack(screen)); // WM_MOUSEWHEEL
        }
        else
        {
            int lParam = Pack(new Point { X = screen.X - origin.X, Y = screen.Y - origin.Y });
            Post(target, child, 0x0201, 1, lParam); // WM_LBUTTONDOWN / UP
            Post(target, child, 0x0202, 0, lParam);
        }
        if (Granted(p,"continuousActivity")) Indicator.Click();
    }

    private static IntPtr Focus(Target target)
    {
        var info = new GuiThread { Size = Marshal.SizeOf(typeof(GuiThread)) };
        if (!GetGUIThreadInfo(target.Thread, ref info) || !InTarget(target, info.Focus))
            throw new Failure("no_focus", "The application has no focused control in this window.");
        return info.Focus;
    }

    private static readonly Dictionary<string, int> keys = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) {
        { "Backspace", 8 }, { "Tab", 9 }, { "Enter", 13 }, { "Escape", 27 }, { "Space", 32 },
        { "PageUp", 33 }, { "PageDown", 34 }, { "End", 35 }, { "Home", 36 }, { "ArrowLeft", 37 },
        { "ArrowUp", 38 }, { "ArrowRight", 39 }, { "ArrowDown", 40 }, { "Insert", 45 }, { "Delete", 46 }
    };

    private static void Keyboard(Target target, string method, Params p)
    {
        if (method == "typeText")
        {
            string text = Read(p, "text");
            if (text.Length > 4096) throw new Failure("invalid_params", "Text exceeds 4096 UTF-16 units.");
            var child = Focus(target);
            foreach (char c in text)
            {
                if (Focus(target) != child) throw new Failure("focus_changed", "Text entry stopped after a focus change.");
                Post(target, child, 0x0102, c, 1); // WM_CHAR, UTF-16
            }
            return;
        }
        object modifiers;
        if (p.TryGetValue("modifiers", out modifiers) && (!(modifiers is IList) || ((IList)modifiers).Count > 0))
            throw new Failure("unsupported", "Modifier chords require keyboard state and are unavailable in background mode.");
        string key = Read(p, "key");
        int vk;
        if (!keys.TryGetValue(key, out vk))
        {
            char ch = char.ToUpperInvariant(key[0]);
            if (key.Length != 1 || !(ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9'))
                throw new Failure("unsupported", "Key is not supported in background mode.");
            vk = ch;
        }
        var focused = Focus(target);
        int data = 1 | ((int)MapVirtualKey((uint)vk, 0) << 16);
        if (vk >= 33 && vk <= 46) data |= 1 << 24;
        Post(target, focused, 0x0100, vk, data); // WM_KEYDOWN / UP
        Post(target, focused, 0x0101, vk, data | unchecked((int)0xC0000000));
    }
}
