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
    [DllImport("user32")] private static extern bool GetWindowRect(IntPtr hwnd, out Rect bounds);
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

    // Screenshots describe a coordinate space, not a one-shot input lease.
    // Retain coordinate transforms only, never screenshots or window handles.
    private sealed class DisplayFrame
    {
        internal readonly string Id = Token();
        internal string Display;
        internal Rectangle Area, Sample;
        internal Size Wire;
    }
    private static readonly Dictionary<string,DisplayFrame> displays = new Dictionary<string,DisplayFrame>();
    private static void ForgetDisplay() { displays.Clear(); }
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
            Indicator.WithoutCursor(r, delegate {
                using (var g = Graphics.FromImage(b)) g.CopyFromScreen(r.Location, System.Drawing.Point.Empty, r.Size);
            });
            return b;
        }
        catch { b.Dispose(); throw; }
    }
    private static Rectangle DisplayRegion(Rectangle display, Size wire, Params region)
    {
        int x = Number(region,"x"), y = Number(region,"y"), w = Number(region,"width"), h = Number(region,"height");
        if (x < 0 || y < 0 || w <= 0 || h <= 0 || (long)x+w > wire.Width || (long)y+h > wire.Height)
            throw new Failure("invalid_region","Use a region inside the display screenshot, in screenshot pixels.");
        return Rectangle.FromLTRB(display.Left + (int)((long)x*display.Width/wire.Width),
            display.Top + (int)((long)y*display.Height/wire.Height),
            display.Left + (int)Math.Ceiling((double)(x+w)*display.Width/wire.Width),
            display.Top + (int)Math.Ceiling((double)(y+h)*display.Height/wire.Height));
    }

    private static object ReadTaskbar(DisplayFrame f, Target front)
    {
        var taskbar = IntPtr.Zero;
        var barPoints = new HashSet<System.Drawing.Point>();
        Rect rect;
        EnumWindows(delegate(IntPtr hwnd, IntPtr state) {
            var cls = new System.Text.StringBuilder(128);
            if (GetClassName(hwnd,cls,cls.Capacity) == 0 || !IsTaskbarClass(cls.ToString()) ||
                Identify(hwnd,true) == null || !GetWindowRect(hwnd,out rect)) return true;
            var sample = Rectangle.Intersect(f.Area,Rectangle.FromLTRB(rect.Left,rect.Top,rect.Right,rect.Bottom));
            if (sample.Width < 8 || sample.Height < 8) return true;
            f.Sample = sample;
            taskbar = hwnd;
            return false;
        }, IntPtr.Zero);
        if (taskbar == IntPtr.Zero)
            throw new Failure("taskbar_unavailable",IsSearch(front) ?
                "Windows Search is already open. No click sent. Continue there or dismiss it before using the taskbar." :
                "No visible Explorer taskbar on this display. Is it auto-hidden?");
        f.Wire = f.Sample.Size;
        var automation = AutomationClient();
        var bar = automation.ElementFromHandle(taskbar);
        if (bar == null) throw new Failure("taskbar_unavailable","Taskbar disappeared. Refresh the display.");
        var buttons = new List<object>();
        var cache = automation.CreateCacheRequest();
        cache.AddProperty(AutomationElement.AutomationIdProperty.Id);
        cache.AddProperty(AutomationElement.ClassNameProperty.Id);
        cache.AddProperty(AutomationElement.NameProperty.Id);
        cache.AddProperty(AutomationElement.IsEnabledProperty.Id);
        cache.AddProperty(AutomationElement.IsOffscreenProperty.Id);
        cache.AddProperty(AutomationElement.BoundingRectangleProperty.Id);
        var elements = bar.FindAllBuildCache(Interop.TreeScope.TreeScope_Descendants,automation.CreateTrueCondition(),cache);
        int length = elements == null ? 0 : elements.Length;
        for (int i=0; i<length; i++)
        {
            var e = elements.GetElement(i);
            string id = e.CachedAutomationId ?? "";
            string kind = id == "StartButton" ? "start" : id == "SearchButton" ? "search" :
                id == "TaskViewButton" ? "tasks" :
                id.StartsWith("Appid:",StringComparison.OrdinalIgnoreCase) ||
                e.CachedClassName == "Taskbar.TaskListButtonAutomationPeer" ? "app" : "";
            if (kind.Length == 0 || e.CachedIsEnabled == 0 || e.CachedIsOffscreen != 0) continue;
            var bounds = e.CachedBoundingRectangle;
            if (bounds.right-bounds.left < 3 || bounds.bottom-bounds.top < 3) continue;
            int x = bounds.left+(bounds.right-bounds.left)/2-f.Sample.Left;
            int y = bounds.top+(bounds.bottom-bounds.top)/2-f.Sample.Top;
            var center = new System.Drawing.Point(x,y);
            if (x < 0 || x >= f.Wire.Width || y < 0 || y >= f.Wire.Height || !barPoints.Add(center)) continue;
            string name = e.CachedName ?? "";
            buttons.Add(new { kind, name = name.Substring(0,Math.Min(160,name.Length)), point=new[]{x,y} });
            if (buttons.Count == 96) break;
        }
        if (buttons.Count == 0)
            throw new Failure("taskbar_unavailable","No accessible taskbar buttons. Inspect a display screenshot.");
        return buttons;
    }

    private static bool IsSearch(Target front)
    {
        if (front == null) return false;
        string name = Path.GetFileNameWithoutExtension(front.App);
        return string.Equals(name,"SearchHost",StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name,"SearchApp",StringComparison.OrdinalIgnoreCase);
    }

    // Only the local JS cell gets the title. Do not attach it to general image output.
    private static string VisibleTitle(Target front, Rectangle area)
    {
        Rect bounds;
        if (front == null || !GetWindowRect(front.Hwnd,out bounds) ||
            !area.IntersectsWith(Rectangle.FromLTRB(bounds.Left,bounds.Top,bounds.Right,bounds.Bottom))) return null;
        var title = new System.Text.StringBuilder(256);
        GetWindowText(front.Hwnd,title,title.Capacity);
        return title.ToString();
    }

    private static object ObserveDisplay(Screen screen, Params p)
    {
        var r = screen.Bounds;
        var f = new DisplayFrame { Display = screen.DeviceName, Area = r, Sample = r, Wire = Wire(r) };
        var foreground = GetForegroundWindow();
        var front = Identify(foreground);
        if (front == null && (foreground == IntPtr.Zero || IsProtectedSurface(foreground)))
            throw new Failure("desktop_locked","Desktop locked or protected. Wait for the user to return before using the display.");
        object raw;
        if (Granted(p,"taskbar"))
        {
            var buttons = ReadTaskbar(f,front);
            Indicator.Show(IntPtr.Zero,f.Sample,null);
            displays[f.Display] = f;
            return new {frameId=f.Id,displayId=f.Display,buttons};
        }
        if (p.TryGetValue("region",out raw))
        {
            var region = raw as Params;
            if (region == null) throw new Failure("invalid_region","Invalid display region.");
            f.Sample = DisplayRegion(r,f.Wire,region);
            f.Wire = Wire(f.Sample);
        }
        Indicator.Show(IntPtr.Zero,f.Sample,null);
        using (var pixels = Capture(f.Sample))
        {
            if (IsBlack(pixels)) throw new Failure("capture_blank","No usable desktop image.");
            using (var preview = new Bitmap(pixels,f.Wire))
            using (var stream = new MemoryStream())
            {
                preview.Save(stream,ImageFormat.Png);
                displays[f.Display] = f;
                return new { frameId = f.Id, displayId = f.Display, width = f.Wire.Width, height = f.Wire.Height,
                    foreground = front == null ? null : Path.GetFileNameWithoutExtension(front.App),
                    foregroundTitle = VisibleTitle(front,f.Sample),
                    mimeType = "image/png", data = Convert.ToBase64String(stream.ToArray()) };
            }
        }
    }

    private static void Send(Input[] events)
    {
        Indicator.Check();
        if (events.Length > 0 && SendInput((uint)events.Length,events,Marshal.SizeOf(typeof(Input))) != events.Length)
            throw new Failure("dispatch_failed","Windows rejected part or all of the input. Verify before retrying.");
    }

    private static int AbsolutePixel(int value, int start, int length)
    {
        return (int)Math.Max(0,Math.Min(65535,((long)value-start+0.5)*65536/length));
    }

    private static void SendPointer(Point point, bool scroll, Params p)
    {
        var vs = SystemInformation.VirtualScreen;
        var move = new Input { X=AbsolutePixel(point.X,vs.X,vs.Width), Y=AbsolutePixel(point.Y,vs.Y,vs.Height),
            MouseFlags = 0xC001 }; // absolute + virtual desk + move
        Send(scroll ? new Input[] { move, new Input { MouseFlags=0x800, Delta=Number(p,"delta") } } :
            new Input[] { move, new Input { MouseFlags=2 }, new Input { MouseFlags=4 } });
        if (!scroll) Indicator.Click();
    }

    private static Point DisplayPoint(Rectangle area, DisplayFrame last, Params p)
    {
        int x = Number(p,"x"), y = Number(p,"y");
        object token;
        if (last != null && p.TryGetValue("frameId",out token) && last.Id.Equals(token))
        {
            // Rebase a cropped screenshot if the monitor moved in the virtual desktop.
            x = last.Sample.X-last.Area.X + (int)((x+0.5)*last.Sample.Width/last.Wire.Width);
            y = last.Sample.Y-last.Area.Y + (int)((y+0.5)*last.Sample.Height/last.Wire.Height);
        }
        return new Point { X=area.X+x, Y=area.Y+y };
    }

    private static object DesktopPointer(Screen screen, Params p, bool scroll)
    {
        DisplayFrame last;
        displays.TryGetValue(screen.DeviceName,out last);
        var point = DisplayPoint(screen.Bounds,last,p);
        Indicator.Show(IntPtr.Zero,screen.Bounds,new System.Drawing.Point(point.X,point.Y));
        SendPointer(point,scroll,p);
        if (scroll) return new { dispatched=true };
        return new { dispatched=true, snapped=false, x=Number(p,"x"), y=Number(p,"y"), verification="unknown" };
    }

    private static Input KeyEvent(int vk, bool up)
    {
        return new Input { Kind=1, Key=(ushort)vk, KeyFlags=(up ? 2u : 0u) | (vk >= 33 && vk <= 46 ? 1u : 0u) };
    }
    // SendInput only reports dispatch. Verify against the same, focused public
    // Search edit without ever returning the user's existing search text.
    private static bool VerifyQuery(Target target, Interop.IUIAutomationElement focused, string value)
    {
        var elapsed = Stopwatch.StartNew();
        try
        {
            if (focused.CurrentControlType != ControlType.Edit.Id) return false;
            var pattern = focused.GetCurrentPattern(ValuePattern.Pattern.Id) as Interop.IUIAutomationValuePattern;
            if (pattern == null) return false;
            do
            {
                if (GetForegroundWindow() != target.Hwnd || focused.CurrentHasKeyboardFocus == 0 ||
                    focused.CurrentIsPassword != 0 || focused.CurrentProcessId != target.Pid) return false;
                if (string.Equals(pattern.CurrentValue,value,StringComparison.Ordinal)) return true;
                System.Threading.Thread.Sleep(35);
            } while (elapsed.ElapsedMilliseconds < 600);
        }
        catch (ElementNotAvailableException) { }
        catch (InvalidOperationException) { }
        catch (System.Runtime.InteropServices.COMException) { }
        return false;
    }

    private static object DesktopKeys(Params p, bool text)
    {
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
            int vk = VirtualKey(p);
            var held = Modifiers(p);
            foreach (int code in held) events.Add(KeyEvent(code,false));
            events.Add(KeyEvent(vk,false));
            events.Add(KeyEvent(vk,true));
            held.Reverse();
            foreach (int mod in held) events.Add(KeyEvent(mod,true));
        }
        Send(events.ToArray());
        // Search feedback is optional and happens strictly after dispatch.
        if (text)
        {
            try
            {
                var target = Identify(GetForegroundWindow());
                if (IsSearch(target))
                {
                    var focused = AutomationClient().GetFocusedElement();
                    return new { dispatched=true, queryVerified=focused != null && VerifyQuery(target,focused,Read(p,"text")) };
                }
            }
            catch (Exception) { /* A readback failure must never cause input to be retried. */ }
        }
        return new { dispatched=true };
    }
    private static object DisplayCommand(string method, Params p)
    {
        if (!Granted(p,"screenControl") || !Granted(p,"continuousActivity"))
            throw new Failure("denied","Desktop consent required.");
        if (method == "displayAppCatalog") return AppCatalog();
        if (method == "displayActiveApp" || method == "displayOpenApp")
            return ResolveApp(Read(p,"name"),Read(p,"id"),method == "displayOpenApp");
        if (method == "listDisplays")
        {
            var items = new List<object>();
            foreach (var s in Screen.AllScreens)
            {
                var size = Wire(s.Bounds);
                items.Add(new { id=s.DeviceName, name=s.DeviceName, primary=s.Primary, width=size.Width, height=size.Height, pixelWidth=s.Bounds.Width, pixelHeight=s.Bounds.Height });
            }
            return items;
        }
        var screen = FindScreen(Read(p,"displayId"));
        switch (method)
        {
            case "displayScreenshot": return ObserveDisplay(screen,p);
            case "displayClick": case "displayScroll": return DesktopPointer(screen,p,method=="displayScroll");
            case "displayTypeText": case "displayPressKey":
                Indicator.Show(IntPtr.Zero,screen.Bounds,null);
                return DesktopKeys(p,method=="displayTypeText");
            default: throw new Failure("unsupported","Unknown display operation.");
        }
    }
}
