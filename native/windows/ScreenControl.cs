using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using System.Windows.Forms;
using Params = System.Collections.Generic.Dictionary<string, object>;

internal static partial class Program
{
    [DllImport("user32")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32")] private static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32")] private static extern uint SendInput(uint count, Input[] inputs, int size);
    [StructLayout(LayoutKind.Explicit, Size = 40)] // x64 INPUT union
    private struct Input
    {
        [FieldOffset(0)] public uint Kind;
        [FieldOffset(8)] public int X;
        [FieldOffset(12)] public int Y;
        [FieldOffset(16)] public int Delta;
        [FieldOffset(20)] public uint MouseFlags;
        [FieldOffset(8)] public ushort Key;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint KeyFlags;
    }

    private sealed class DisplayFrame : IDisposable
    {
        internal readonly string Id = Token();
        internal readonly Stopwatch Age = Stopwatch.StartNew();
        internal string Display;
        internal Rectangle Area;
        internal Size Wire;
        internal IntPtr Front, Focused;
        internal Bitmap Pixels;
        public void Dispose() { if (Pixels != null) Pixels.Dispose(); }
        internal void Check()
        {
            if (Age.ElapsedMilliseconds >= 60000 || GetForegroundWindow() != Front || FindScreen(Display).Bounds != Area)
                throw StaleFrame();
            Indicator.Check();
        }
    }
    private static DisplayFrame desktop;
    private static void ForgetDisplay()
    {
        if (desktop != null) desktop.Dispose();
        desktop = null;
    }
    private static Screen FindScreen(string id)
    {
        foreach (var s in Screen.AllScreens) if (s.DeviceName == id) return s;
        throw new Failure("stale_display", "Select a connected display.");
    }
    private static Size Wire(Rectangle r)
    {
        double scale = Math.Min(1,1024.0/Math.Max(r.Width,r.Height));
        return new Size(Math.Max(1,(int)Math.Round(r.Width*scale)), Math.Max(1,(int)Math.Round(r.Height*scale)));
    }
    private static Bitmap Capture(Rectangle r)
    {
        if (r.Width <= 0 || r.Height <= 0 || (long)r.Width*r.Height > 36000000)
            throw new Failure("unsupported_size","Invalid display size.");
        var b = new Bitmap(r.Width,r.Height,PixelFormat.Format24bppRgb);
        try
        {
            // SRCCOPY without CAPTUREBLT excludes our layered indicator windows.
            using (var g = Graphics.FromImage(b)) g.CopyFromScreen(r.Location, System.Drawing.Point.Empty, r.Size);
            return b;
        }
        catch { b.Dispose(); throw; }
    }
    private static object ObserveDisplay(Screen screen)
    {
        ForgetDisplay();
        var r = screen.Bounds;
        var f = new DisplayFrame { Display = screen.DeviceName, Area = r, Wire = Wire(r), Front = GetForegroundWindow() };
        try
        {
            var front = Identify(f.Front);
            if (front != null)
            {
                try { f.Focused = Focus(front); } catch (Failure) { }
            }
            Indicator.Show(IntPtr.Zero,r,null);
            f.Pixels = Capture(r);
            f.Check();
            if (IsBlack(f.Pixels)) throw new Failure("capture_blank","No usable desktop image.");
            using (var preview = new Bitmap(f.Pixels,f.Wire))
            using (var stream = new MemoryStream())
            {
                preview.Save(stream,ImageFormat.Png);
                var result = new { frameId = f.Id, displayId = f.Display, width = f.Wire.Width, height = f.Wire.Height,
                    mimeType = "image/png", data = Convert.ToBase64String(stream.ToArray()) };
                desktop = f;
                return result;
            }
        }
        catch { f.Dispose(); throw; }
    }

    private static void Send(Input[] events)
    {
        Indicator.Check();
        foreach (int key in new int[] { 1,2,4,16,17,18,91,92 })
            if (GetAsyncKeyState(key) < 0) throw new Failure("busy","Release the mouse buttons and modifier keys first.");
        if (SendInput((uint)events.Length,events,Marshal.SizeOf(typeof(Input))) != events.Length)
            throw new Failure("dispatch_failed","Windows rejected part or all of the input. Verify before retrying.");
    }
    private static void DesktopPointer(DisplayFrame f, Params p, bool scroll)
    {
        int x = Number(p,"x"), y = Number(p,"y");
        if (x < 0 || y < 0 || x >= f.Wire.Width || y >= f.Wire.Height) throw StaleFrame();
        var r = f.Area;
        var point = new System.Drawing.Point(r.X + (int)((x+0.5)*r.Width/f.Wire.Width), r.Y + (int)((y+0.5)*r.Height/f.Wire.Height));
        var hit = new Point { X = point.X, Y = point.Y };
        // Move the stop pill away from the destination before hit testing.
        Indicator.Show(IntPtr.Zero,r,point);
        var target = Identify(GetAncestor(WindowFromPoint(hit),2));
        if (target == null || !IsWindowEnabled(target.Hwnd)) throw StaleFrame();
        var patch = Rectangle.Intersect(new Rectangle(point.X-8,point.Y-8,17,17),r);
        using (var fresh = Capture(patch))
            for (int j=0;j<patch.Height;j++)
                for (int i=0;i<patch.Width;i++)
                    if (fresh.GetPixel(i,j) != f.Pixels.GetPixel(patch.Left-r.X+i,patch.Top-r.Y+j)) throw StaleFrame();
        int delta = scroll ? Number(p,"delta") : 0;
        if (scroll && (delta == 0 || Math.Abs((long)delta) > 12000)) throw new Failure("invalid_params","Invalid wheel delta.");
        var vs = SystemInformation.VirtualScreen;
        var move = new Input { X=(int)((point.X-vs.X+0.5)*65536/vs.Width), Y=(int)((point.Y-vs.Y+0.5)*65536/vs.Height),
            MouseFlags = 0xC001 }; // absolute + virtual desk + move
        target.Check();
        f.Check();
        if (!InTarget(target,WindowFromPoint(hit))) throw StaleFrame();
        Send(scroll ? new Input[] { move, new Input { MouseFlags=0x800, Delta=delta } } :
            new Input[] { move, new Input { MouseFlags=2 }, new Input { MouseFlags=4 } });
        Indicator.Click();
    }
    private static Input KeyEvent(int vk, bool up)
    {
        return new Input { Kind=1, Key=(ushort)vk, KeyFlags=(up ? 2u : 0u) | (vk >= 33 && vk <= 46 ? 1u : 0u) };
    }
    private static void DesktopKeys(DisplayFrame f, Params p, bool text)
    {
        var target = Identify(f.Front);
        if (target == null || f.Focused == IntPtr.Zero || Focus(target) != f.Focused ||
            Screen.FromHandle(f.Focused).DeviceName != f.Display) throw StaleFrame();
        var events = new List<Input>();
        if (text)
        {
            string value = Read(p,"text");
            if (value.Length > 4096) throw new Failure("invalid_params","Text too long.");
            foreach (char c in value)
            {
                events.Add(new Input { Kind=1, Scan=c, KeyFlags=4 });
                events.Add(new Input { Kind=1, Scan=c, KeyFlags=6 });
            }
        }
        else
        {
            string name = Read(p,"key").ToUpperInvariant();
            int vk;
            if (!keys.TryGetValue(name,out vk))
            {
                if (name.Length != 1 || !(name[0] >= 'A' && name[0] <= 'Z' || name[0] >= '0' && name[0] <= '9'))
                    throw new Failure("unsupported","Use a letter, digit or navigation key.");
                vk = name[0];
            }
            object mods;
            var held = new List<int>();
            if (p.TryGetValue("modifiers",out mods))
            {
                if (!(mods is IList)) throw new Failure("invalid_params","Invalid modifiers.");
                foreach (string item in (IList)mods)
                {
                    var m = item.ToLowerInvariant();
                    int code = m == "control" || m == "ctrl" ? 17 : m == "shift" ? 16 : m == "alt" ? 18 : 0;
                    if (code == 0 || held.Contains(code)) throw new Failure("unsupported","Use Control, Shift or Alt.");
                    held.Add(code);
                    events.Add(KeyEvent(code,false));
                }
            }
            events.Add(KeyEvent(vk,false));
            events.Add(KeyEvent(vk,true));
            held.Reverse();
            foreach (int mod in held) events.Add(KeyEvent(mod,true));
        }
        var focused = AutomationElement.FocusedElement;
        if (focused == null || focused.Current.ProcessId != target.Pid || focused.Current.IsPassword ||
            !focused.Current.IsEnabled || !focused.Current.HasKeyboardFocus)
            throw new Failure("no_focus","Focus a public editable control on the selected display first.");
        target.Check();
        f.Check();
        if (Focus(target) != f.Focused) throw StaleFrame();
        Send(events.ToArray());
    }
    private static object DisplayCommand(string method, Params p)
    {
        if (!Granted(p,"screenControl") || !Granted(p,"continuousActivity"))
            throw new Failure("denied","Desktop consent required.");
        if (method == "listDisplays")
        {
            var items = new List<object>();
            foreach (var s in Screen.AllScreens)
            {
                var size = Wire(s.Bounds);
                items.Add(new { id=s.DeviceName, name=s.DeviceName, primary=s.Primary, width=size.Width, height=size.Height });
            }
            return items;
        }
        var screen = FindScreen(Read(p,"displayId"));
        if (method == "displayScreenshot") return ObserveDisplay(screen);
        using (var f = desktop)
        {
            desktop = null;
            if (f == null || f.Display != screen.DeviceName || f.Id != Read(p,"frameId")) throw StaleFrame();
            f.Check();
            frame = null;
            switch (method)
            {
                case "displayClick": case "displayScroll": DesktopPointer(f,p,method=="displayScroll"); break;
                case "displayTypeText": case "displayPressKey": DesktopKeys(f,p,method=="displayTypeText"); break;
                default: throw new Failure("unsupported","Unknown display operation.");
            }
            return new { dispatched=true };
        }
    }
}
