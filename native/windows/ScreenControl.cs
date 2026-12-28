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
        internal Rectangle Area, Sample;
        internal IntPtr Taskbar;
        internal readonly HashSet<System.Drawing.Point> BarPoints = new HashSet<System.Drawing.Point>();
        internal Size Wire;
        internal IntPtr Front, Focused;
        internal Bitmap Pixels;
        public void Dispose() { if (Pixels != null) Pixels.Dispose(); }
        internal void Check()
        {
            if (GetForegroundWindow() != Front)
                throw new Failure("stale_frame","Foreground changed. Stop and check the active window before input.");
            if (Age.ElapsedMilliseconds >= 60000 || FindScreen(Display).Bounds != Area)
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

    private static object ReadTaskbar(DisplayFrame f)
    {
        Rect rect;
        EnumWindows(delegate(IntPtr hwnd, IntPtr state) {
            var cls = new System.Text.StringBuilder(128);
            if (GetClassName(hwnd,cls,cls.Capacity) == 0 || !IsTaskbarClass(cls.ToString()) ||
                Identify(hwnd,true) == null || !GetWindowRect(hwnd,out rect)) return true;
            var sample = Rectangle.Intersect(f.Area,Rectangle.FromLTRB(rect.Left,rect.Top,rect.Right,rect.Bottom));
            if (sample.Width < 8 || sample.Height < 8) return true;
            f.Sample = sample;
            f.Taskbar = hwnd;
            return false;
        }, IntPtr.Zero);
        if (f.Taskbar == IntPtr.Zero)
            throw new Failure("taskbar_unavailable",IsSearch(Identify(f.Front)) ?
                "Windows Search is already open. No click sent. Continue there or dismiss it before using the taskbar." :
                "No visible Explorer taskbar on this display. Is it auto-hidden?");
        f.Wire = f.Sample.Size;
        var automation = AutomationClient();
        var bar = automation.ElementFromHandle(f.Taskbar);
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
            if (x < 0 || x >= f.Wire.Width || y < 0 || y >= f.Wire.Height || !f.BarPoints.Add(center)) continue;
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
        ForgetDisplay();
        var r = screen.Bounds;
        var f = new DisplayFrame { Display = screen.DeviceName, Area = r, Sample = r, Wire = Wire(r), Front = GetForegroundWindow() };
        try
        {
            var front = Identify(f.Front);
            if (front == null && (f.Front == IntPtr.Zero || IsProtectedSurface(f.Front)))
                throw new Failure("desktop_locked","Desktop locked or protected. Wait for the user to return before using the display.");
            if (front != null)
            {
                try { f.Focused = Focus(front); } catch (Failure) { }
            }
            object raw, buttons = null;
            if (Granted(p,"taskbar"))
            {
                try { buttons = ReadTaskbar(f); }
                catch (ElementNotAvailableException) {
                    throw new Failure("stale_frame", "Taskbar changed. Inspect screen.taskbar() again.");
                }
            }
            else if (p.TryGetValue("region",out raw))
            {
                var region = raw as Params;
                if (region == null) throw new Failure("invalid_region","Invalid display region.");
                f.Sample = DisplayRegion(r,f.Wire,region);
                f.Wire = Wire(f.Sample);
            }
            Indicator.Show(IntPtr.Zero,f.Sample,null);
            f.Pixels = Capture(f.Sample);
            f.Check();
            if (buttons != null)
            {
                desktop = f;
                return new {frameId=f.Id,displayId=f.Display,buttons};
            }
            if (IsBlack(f.Pixels)) throw new Failure("capture_blank","No usable desktop image.");
            using (var preview = new Bitmap(f.Pixels,f.Wire))
            using (var stream = new MemoryStream())
            {
                preview.Save(stream,ImageFormat.Png);
                var result = new { frameId = f.Id, displayId = f.Display, width = f.Wire.Width, height = f.Wire.Height,
                    foreground = front == null ? null : Path.GetFileNameWithoutExtension(front.App),
                    foregroundTitle = VisibleTitle(front,f.Sample),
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
    private static bool SamePatch(DisplayFrame f, Rectangle patch)
    {
        using (var fresh = Capture(patch))
            for (int j=0;j<patch.Height;j++)
                for (int i=0;i<patch.Width;i++)
                    if (fresh.GetPixel(i,j) != f.Pixels.GetPixel(patch.Left-f.Sample.X+i,patch.Top-f.Sample.Y+j))
                        return false;
        return true;
    }

    private static object DesktopPointer(DisplayFrame f, Params p, bool scroll)
    {
        int x = Number(p,"x"), y = Number(p,"y");
        if (x < 0 || y < 0 || x >= f.Wire.Width || y >= f.Wire.Height) throw StaleFrame();
        var r = f.Sample;
        if (f.Taskbar != IntPtr.Zero && (scroll || !f.BarPoints.Contains(new System.Drawing.Point(x,y))))
            throw new Failure("invalid_target","Use the exact taskbar button point from screen.taskbar().");
        var point = new System.Drawing.Point(r.X + (int)((x+0.5)*r.Width/f.Wire.Width), r.Y + (int)((y+0.5)*r.Height/f.Wire.Height));
        var hit = new Point { X = point.X, Y = point.Y };
        var original = hit;
        var snap = scroll || f.Taskbar != IntPtr.Zero ? null :
            HitTarget.Find(Identify(GetAncestor(WindowFromPoint(hit),2)),hit,r);
        if (snap != null)
        {
            hit = snap.Point;
            point = new System.Drawing.Point(hit.X,hit.Y);
        }
        // Move the stop pill away from the destination before hit testing.
        Indicator.Show(IntPtr.Zero,r,point);
        var root = GetAncestor(WindowFromPoint(hit),2);
        if (f.Taskbar != IntPtr.Zero && root != f.Taskbar)
            throw new Failure("stale_frame","Taskbar moved or is covered. Inspect screen.taskbar() again.");
        var target = Identify(root,true);
        if (target == null || !IsWindowEnabled(target.Hwnd))
            throw new Failure("unsupported_target","This desktop surface cannot receive pointer input. Choose a visible app or taskbar button.");
        if (snap != null) snap.Check(target,original,r);
        var patch = ClickPatch(original,hit,r);
        if (!SamePatch(f,patch))
            throw f.Taskbar == IntPtr.Zero ? StaleFrame() :
                new Failure("stale_frame","Taskbar button changed before dispatch. No click sent. Locate it again with screen.taskbar().");
        int delta = scroll ? Number(p,"delta") : 0;
        if (scroll && (delta == 0 || Math.Abs((long)delta) > 12000)) throw new Failure("invalid_params","Invalid wheel delta.");
        var vs = SystemInformation.VirtualScreen;
        var move = new Input { X=(int)((point.X-vs.X+0.5)*65536/vs.Width), Y=(int)((point.Y-vs.Y+0.5)*65536/vs.Height),
            MouseFlags = 0xC001 }; // absolute + virtual desk + move
        var probe = scroll ? null : new ClickProbe(target);
        target.Check();
        f.Check();
        if (!InTarget(target,WindowFromPoint(hit)) || !InTarget(target,WindowFromPoint(original))) throw StaleFrame();
        Send(scroll ? new Input[] { move, new Input { MouseFlags=0x800, Delta=delta } } :
            new Input[] { move, new Input { MouseFlags=2 }, new Input { MouseFlags=4 } });
        if (scroll) return new { dispatched=true };
        Indicator.Click();
        var receipt = probe.Finish(new Params {
            {"dispatched",true}, {"snapped",snap != null},
            {"x",snap == null ? x : (int)((point.X-r.X+0.5)*f.Wire.Width/r.Width)},
            {"y",snap == null ? y : (int)((point.Y-r.Y+0.5)*f.Wire.Height/r.Height)}
        });
        // Compare only the already observed patch, only with desktop consent.
        // A hover or animation can also change pixels. Never repeat a click.
        if (Equals(receipt["verification"],"unchanged"))
        {
            try
            {
                if (GetForegroundWindow() != f.Front || !InTarget(target,WindowFromPoint(hit)))
                    receipt["verification"] = "changed";
                else
                {
                    target.Check();
                    f.Check();
                    receipt["verificationScope"] = "window_and_pixels";
                    if (!SamePatch(f,patch)) receipt["verification"] = "changed";
                }
            }
            catch (Failure) { receipt["verification"] = "unknown"; }
            catch (System.ComponentModel.Win32Exception) { receipt["verification"] = "unknown"; }
            catch (ExternalException) { receipt["verification"] = "unknown"; }
        }
        return receipt;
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

    private static object DesktopKeys(DisplayFrame f, Params p, bool text)
    {
        if (f.Taskbar != IntPtr.Zero) throw new Failure("invalid_target","Observe the focused application before typing.");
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
        var focused = AutomationClient().GetFocusedElement();
        if (focused == null || focused.CurrentProcessId != target.Pid || focused.CurrentIsPassword != 0 ||
            focused.CurrentIsEnabled == 0 || focused.CurrentHasKeyboardFocus == 0)
            throw new Failure("no_focus","Focus a public editable control on the selected display first.");
        target.Check();
        f.Check();
        if (Focus(target) != f.Focused) throw StaleFrame();
        Send(events.ToArray());
        if (text && IsSearch(target))
            return new { dispatched=true, queryVerified=VerifyQuery(target,focused,Read(p,"text")) };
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
                items.Add(new { id=s.DeviceName, name=s.DeviceName, primary=s.Primary, width=size.Width, height=size.Height });
            }
            return items;
        }
        var screen = FindScreen(Read(p,"displayId"));
        if (method == "displayScreenshot") return ObserveDisplay(screen,p);
        using (var f = desktop)
        {
            desktop = null;
            if (f == null || f.Display != screen.DeviceName || f.Id != Read(p,"frameId")) throw StaleFrame();
            f.Check();
            frame = null;
            switch (method)
            {
                case "displayClick": case "displayScroll": return DesktopPointer(f,p,method=="displayScroll");
                case "displayTypeText": case "displayPressKey": return DesktopKeys(f,p,method=="displayTypeText");
                default: throw new Failure("unsupported","Unknown display operation.");
            }
        }
    }
}
