using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using Element = Interop.IUIAutomationElement;

internal static partial class Program
{
    private static Rectangle ClickPatch(Point a, Point b, Rectangle sample)
    {
        return Rectangle.Intersect(sample,Rectangle.FromLTRB(Math.Min(a.X,b.X)-8,Math.Min(a.Y,b.Y)-8,
            Math.Max(a.X,b.X)+9,Math.Max(a.Y,b.Y)+9));
    }

    private static void CheckClientPatch(Target target, Point a, Point b, Rectangle sample)
    {
        var patch = ClickPatch(a,b,sample);
        patch.Offset(-sample.X,-sample.Y);
        using (var input = new MemoryStream(frame.Preview,false))
        using (var before = new Bitmap(input))
        using (var now = new Bitmap(frame.Width,frame.Height,System.Drawing.Imaging.PixelFormat.Format24bppRgb))
        {
            using (var g = Graphics.FromImage(now))
            {
                var dc = g.GetHdc();
                try { if (!PrintWindow(target.Hwnd,dc,1 | 2)) throw StaleFrame(); }
                finally { g.ReleaseHdc(dc); }
            }
            for (int y=patch.Top;y<patch.Bottom;y++)
                for (int x=patch.Left;x<patch.Right;x++)
                    if (before.GetPixel(x,y) != now.GetPixel(x+frame.Region.X,y+frame.Region.Y)) throw StaleFrame();
        }
    }

    // Only correct an orthogonal miss just outside a straight edge. A second
    // nearby rectangle (even disabled or an unsupported role) vetoes the move.
    private sealed class HitTarget
    {
        internal Point Point;
        internal Element Source, Destination;
        internal Rectangle Bounds;
        internal string Name;
        internal Target Owner;
        internal int Role;

        internal enum Decision { Ignore, Reject, Snap }

        internal static Decision Consider(Point p, Rectangle b, Rectangle sample, bool alreadyChosen, out Point landing)
        {
            landing = p;
            const int radius = 5, inset = 2;
            int dx = Math.Max(b.Left - p.X, Math.Max(0, p.X - b.Right + 1));
            int dy = Math.Max(b.Top - p.Y, Math.Max(0, p.Y - b.Bottom + 1));
            if (dx > radius || dy > radius || dx*dx + dy*dy > radius*radius) return Decision.Ignore;
            if (alreadyChosen || b.Width < 12 || b.Height < 12) return Decision.Reject;
            if (dx > 0 && p.Y >= b.Top+inset && p.Y < b.Bottom-inset)
                landing.X = p.X < b.Left ? b.Left+inset : b.Right-1-inset;
            if (dy > 0 && p.X >= b.Left+inset && p.X < b.Right-inset)
                landing.Y = p.Y < b.Top ? b.Top+inset : b.Bottom-1-inset;
            return (landing.X == p.X && landing.Y == p.Y) || !sample.Contains(landing.X,landing.Y)
                ? Decision.Reject : Decision.Snap;
        }

        internal static bool SafeButton(string name)
        {
            switch ((name ?? "").Trim().ToLowerInvariant())
            {
                case "search": case "find": case "help": case "preview": case "refresh":
                case "back": case "forward": case "next": case "previous":
                case "搜索": case "查找": case "帮助": case "预览": case "刷新":
                case "后退": case "前进": case "下一页": case "上一页": return true;
                default: return false;
            }
        }

        private static bool Public(Target t, Element e)
        {
            if (e == null || e.CurrentProcessId != t.Pid || e.CurrentIsEnabled == 0 ||
                e.CurrentIsOffscreen != 0 || e.CurrentIsPassword != 0) return false;
            var handle = e.CurrentNativeWindowHandle;
            return handle == IntPtr.Zero || InTarget(t,handle);
        }

        // Keep hit tests on the same COM client as UIA actions. Even a read
        // with the managed FromPoint API can break later WinForms patterns.
        private static Element At(Point p)
        {
            return AutomationClient().ElementFromPoint(new Interop.tagPOINT { x=p.X, y=p.Y });
        }

        private static bool Has(Element e, AutomationProperty property)
        {
            return Equals(e.GetCurrentPropertyValue(property.Id),true);
        }

        internal static HitTarget Find(Target t, Point p, Rectangle sample)
        {
            if (t == null || IsTaskbarClass(t.ClassName) || !IsWindowEnabled(t.Hwnd) ||
                !InTarget(t,WindowFromPoint(p))) return null;
            try
            {
                var source = At(p);
                if (!Public(t,source)) return null;
                int role = source.CurrentControlType;
                if (role != ControlType.Window.Id && role != ControlType.Pane.Id && role != ControlType.Group.Id) return null;
                if (source.CurrentIsKeyboardFocusable != 0 && role != ControlType.Window.Id) return null;
                if (Has(source,AutomationElement.IsInvokePatternAvailableProperty) ||
                    Has(source,AutomationElement.IsTogglePatternAvailableProperty) ||
                    Has(source,AutomationElement.IsSelectionItemPatternAvailableProperty) ||
                    Has(source,AutomationElement.IsExpandCollapsePatternAvailableProperty)) return null;
                var automation = AutomationClient();
                var walker = automation.RawViewWalker;
                var root = automation.ElementFromHandle(t.Hwnd);
                if (root == null) return null;
                var parent = source;
                for (int i=0; automation.CompareElements(parent,root)==0; i++)
                {
                    if (i >= 12) return null;
                    parent = walker.GetParentElement(parent);
                    if (!Public(t,parent)) return null;
                }
                var cache = automation.CreateCacheRequest();
                cache.TreeFilter = automation.RawViewCondition;
                cache.AddProperty(AutomationElement.BoundingRectangleProperty.Id);
                HitTarget choice = null;
                int count = 0;
                for (var e = walker.GetFirstChildElementBuildCache(source,cache); e != null;
                    e = walker.GetNextSiblingElementBuildCache(e,cache))
                {
                    if (++count > 48) return null;
                    var r = e.CachedBoundingRectangle;
                    if (r.right <= r.left || r.bottom <= r.top) continue;
                    if (r.left < -1000000 || r.top < -1000000 || r.right > 1000000 || r.bottom > 1000000) return null;
                    var bounds = Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom);
                    Point landing;
                    var decision = Consider(p,bounds,sample,choice != null,out landing);
                    if (decision == Decision.Ignore) continue;
                    if (decision == Decision.Reject || !Public(t,e)) return null;
                    int type = e.CurrentControlType;
                    if (type != ControlType.Button.Id && type != ControlType.Edit.Id && type != ControlType.TabItem.Id) return null;
                    string name = e.CurrentName;
                    if (type == ControlType.Button.Id && (!SafeButton(name) ||
                        !Has(e,AutomationElement.IsInvokePatternAvailableProperty))) return null;
                    if (type == ControlType.Edit.Id && e.CurrentIsKeyboardFocusable == 0) return null;
                    if (type == ControlType.TabItem.Id && !Has(e,AutomationElement.IsSelectionItemPatternAvailableProperty)) return null;
                    choice = new HitTarget { Owner=t, Role=type, Source=source, Destination=e, Bounds=bounds, Point=landing, Name=name };
                }
                if (choice == null || !InTarget(t,WindowFromPoint(choice.Point))) return null;
                var hit = At(choice.Point);
                return hit != null && automation.CompareElements(hit,choice.Destination) != 0 ? choice : null;
            }
            catch (ElementNotAvailableException) { return null; }
            catch (InvalidOperationException) { return null; }
            catch (COMException) { return null; }
            catch (UnauthorizedAccessException) { return null; }
            catch (ArgumentException) { return null; }
        }

        internal void Check(Target t, Point original, Rectangle sample)
        {
            if (Owner.Hwnd != t.Hwnd || Owner.Pid != t.Pid || Owner.StartTime != t.StartTime) throw StaleFrame();
            var live = Find(t,original,sample);
            if (live == null || live.Role != Role || live.Bounds != Bounds || live.Name != Name ||
                AutomationClient().CompareElements(Source,live.Source)==0 ||
                AutomationClient().CompareElements(Destination,live.Destination)==0)
                throw StaleFrame();
        }
    }
}
