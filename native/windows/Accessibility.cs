using System;
using UIA = Interop;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using Params = System.Collections.Generic.Dictionary<string, object>;

internal static partial class Program
{
    // All pattern objects must come from this same client. The managed
    // AutomationElement API does not expose the automatic focus setting.
    private static UIA.IUIAutomation2 client;
    private static UIA.IUIAutomation2 AutomationClient()
    {
        if (client == null)
        {
            var instance = (UIA.IUIAutomation2)new UIA.CUIAutomation8();
            instance.AutoSetFocus = 0;
            if (instance.AutoSetFocus != 0)
                throw new Failure("unsupported", "Cannot disable automatic UIA focus.");
            client = instance;
        }
        return client;
    }

    private sealed class Snapshot
    {
        internal readonly string Id = Token();
        internal Target Owner;
        internal readonly Dictionary<string, UIA.IUIAutomationElement> Items = new Dictionary<string, UIA.IUIAutomationElement>();
        internal readonly List<object> Rows = new List<object>();
        internal readonly Stopwatch Timer = Stopwatch.StartNew();
        private int visits;
        internal bool Truncated;

        internal void Visit(UIA.IUIAutomationElement element, string parentId, int depth, UIA.IUIAutomationCacheRequest cache)
        {
            if (++visits > 256 || Timer.ElapsedMilliseconds >= 3000) { Truncated = true; return; }
            if (element.CachedProcessId != Owner.Pid) return;
            if (element.CachedNativeWindowHandle != IntPtr.Zero && !InTarget(Owner, element.CachedNativeWindowHandle)) return;
            string id = Token();
            var type = ControlType.LookupById(element.CachedControlType) ?? ControlType.Custom;
            string role = type.ProgrammaticName.Replace("ControlType.", "");
            bool password = element.CachedIsPassword != 0;
            string name = password ? "" : element.CachedName ?? "";
            if (name.Length > 256) name = name.Substring(0, 256);
            Items.Add(id, element);
            var row = new Params {
                { "id", id }, { "parentId", parentId }, { "name", name }, { "role", role },
                { "enabled", element.CachedIsEnabled != 0 }, { "password", password }
            };
            Rows.Add(row);
            if (password) return;
            if (type == ControlType.Edit || type == ControlType.ComboBox)
            {
                var value = element.GetCachedPropertyValueEx(ValuePattern.ValueProperty.Id, 1) as string;
                if (value != null) {
                    row["value"] = value.Substring(0,Math.Min(256,value.Length));
                    if (value.Length > 256) row["valueTruncated"] = true;
                }
            }
            // Ignore UIA defaults: an unsupported property is not an observed off/false state.
            if (Equals(element.GetCachedPropertyValueEx(AutomationElement.IsTogglePatternAvailableProperty.Id, 1), true))
            {
                object state = element.GetCachedPropertyValueEx(TogglePattern.ToggleStateProperty.Id, 1);
                if (state is int) row["toggleState"] = ((ToggleState)(int)state).ToString().ToLowerInvariant();
            }
            if (Equals(element.GetCachedPropertyValueEx(AutomationElement.IsSelectionItemPatternAvailableProperty.Id, 1), true))
            {
                object selected = element.GetCachedPropertyValueEx(SelectionItemPattern.IsSelectedProperty.Id, 1);
                if (selected is bool) row["selected"] = selected;
            }
            if (depth >= 32) { Truncated = true; return; }
            var walker = client.ControlViewWalker;
            for (var child = walker.GetFirstChildElementBuildCache(element, cache); child != null;
                 child = walker.GetNextSiblingElementBuildCache(child, cache))
            {
                Visit(child, id, depth + 1, cache);
                if (Truncated) break;
            }
        }
    }

    private static Snapshot snapshot;
    private static Params Tree(Target target)
    {
        snapshot = null;
        var cache = AutomationClient().CreateCacheRequest();
        cache.AddProperty(AutomationElement.NameProperty.Id);
        cache.AddProperty(AutomationElement.ControlTypeProperty.Id);
        cache.AddProperty(AutomationElement.ProcessIdProperty.Id);
        cache.AddProperty(AutomationElement.NativeWindowHandleProperty.Id);
        cache.AddProperty(AutomationElement.IsPasswordProperty.Id);
        cache.AddProperty(AutomationElement.IsEnabledProperty.Id);
        cache.AddProperty(AutomationElement.BoundingRectangleProperty.Id);
        cache.AddProperty(AutomationElement.IsOffscreenProperty.Id);
        cache.AddProperty(AutomationElement.IsKeyboardFocusableProperty.Id);
        cache.AddProperty(AutomationElement.IsInvokePatternAvailableProperty.Id);
        cache.AddProperty(AutomationElement.IsTogglePatternAvailableProperty.Id);
        cache.AddProperty(AutomationElement.IsSelectionItemPatternAvailableProperty.Id);
        cache.AddProperty(ValuePattern.ValueProperty.Id);
        cache.AddProperty(TogglePattern.ToggleStateProperty.Id);
        cache.AddProperty(SelectionItemPattern.IsSelectedProperty.Id);
        var next = new Snapshot { Owner = target };
        var root = client.ElementFromHandleBuildCache(target.Hwnd, cache);
        next.Visit(root, null, 0, cache);
        target.Check();
        if (next.Items.Count == 0) throw new Failure("tree_unavailable", "No accessible root in this process.");
        snapshot = next;
        return new Params { { "snapshotId", next.Id }, { "elements", next.Rows }, { "truncated", next.Truncated } };
    }

    private static Failure StaleSnapshot()
    {
        return new Failure("stale_snapshot", "Refresh the accessibility tree before acting.");
    }

    private static void CheckAncestry(Target target, UIA.IUIAutomationElement item)
    {
        var root = client.ElementFromHandle(target.Hwnd);
        for (int depth = 0; item != null && depth < 64; depth++)
        {
            if (item.CurrentProcessId != target.Pid) break;
            if (item.CurrentIsPassword != 0) throw new Failure("protected_element", "Password field is protected.");
            if (client.CompareElements(item, root) != 0) return;
            IntPtr handle = item.CurrentNativeWindowHandle;
            if (handle != IntPtr.Zero && !InTarget(target, handle)) break;
            item = client.RawViewWalker.GetParentElement(item);
        }
        throw StaleSnapshot();
    }

    // WinForms checks the physical mouse position on WM_LBUTTONUP. A background
    // click can therefore be delivered but ignored. Choose one dispatch path
    // before sending any input; never follow an uncertain click with a retry.
    private static bool InvokeFormsButton(Target target, IntPtr child, Point point)
    {
        var name = new System.Text.StringBuilder(256);
        if (child == target.Hwnd || GetClassName(child, name, name.Capacity) == 0 ||
            !name.ToString().StartsWith("WindowsForms10.BUTTON.", StringComparison.OrdinalIgnoreCase)) return false;
        var automation = AutomationClient();
        var element = automation.ElementFromHandle(child);
        if (element == null || element.CurrentControlType != ControlType.Button.Id) return false;
        CheckAncestry(target, element);
        var invoke = element.GetCurrentPattern(InvokePattern.Pattern.Id) as UIA.IUIAutomationInvokePattern;
        if (invoke == null) throw new Failure("unsupported", "Button cannot be invoked. Inspect the control tree.");
        var rect = element.CurrentBoundingRectangle;
        target.Check();
        frame.Check(target);
        if (element.CurrentNativeWindowHandle != child || !InTarget(target, child) ||
            !IsWindowEnabled(child) || !IsWindowEnabled(target.Hwnd) || !IsWindowVisible(child) ||
            element.CurrentIsEnabled == 0 || element.CurrentIsPassword != 0 ||
            point.X < rect.left || point.X >= rect.right || point.Y < rect.top || point.Y >= rect.bottom)
            throw StaleFrame();
        frame = null;
        invoke.Invoke();
        return true;
    }

    // A Win32 combo's popup list is its own top-level window. Resolve it
    // through the authenticated control instead of picking an untitled popup.
    [StructLayout(LayoutKind.Sequential)]
    private struct ComboInfo
    {
        internal int Size;
        internal Rect Item, Button;
        internal uint State;
        internal IntPtr Combo, Edit, List;
    }
    [DllImport("user32")]
    private static extern bool GetComboBoxInfo(IntPtr hwnd, ref ComboInfo info);
    private static IntPtr ComboList(Target target, UIA.IUIAutomationElement element)
    {
        var box = element.CurrentNativeWindowHandle;
        var info = new ComboInfo { Size = Marshal.SizeOf(typeof(ComboInfo)) };
        uint pid;
        if (element.CurrentControlType != ControlType.ComboBox.Id || !InTarget(target,box) ||
            !GetComboBoxInfo(box,ref info) || info.Combo != box || info.List == IntPtr.Zero ||
            GetWindowThreadProcessId(info.List,out pid) != target.Thread || pid != target.Pid)
            throw new Failure("unsupported","Not a standard Windows drop-down. Inspect the visible list.");
        return info.List;
    }

    [DllImport("user32", CharSet=CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam,
        IntPtr lParam, uint flags, uint timeout, out IntPtr result);

    // A native ComboBox may implement neither ExpandCollapse nor Invoke.
    // Ask that control to show its own list, without a system mouse click.
    private static void ShowCombo(UIA.IUIAutomationElement element, bool open)
    {
        IntPtr result;
        if (SendMessageTimeout(element.CurrentNativeWindowHandle,0x014F, // CB_SHOWDROPDOWN
                open ? new IntPtr(1) : IntPtr.Zero,IntPtr.Zero,2,1000,out result) == IntPtr.Zero)
            throw new Failure("unresponsive","The drop-down did not respond. Verify its state.");
    }
    private static void Choose(Target target, UIA.IUIAutomationElement element, string value)
    {
        var list = ComboList(target,element);
        var automation = AutomationClient();
        if (!IsWindowVisible(list)) ShowCombo(element,true);
        try
        {
            var walker = automation.ControlViewWalker;
            var root = automation.ElementFromHandle(list);
            if (root == null || root.CurrentProcessId != target.Pid || !IsWindowVisible(list))
                throw StaleSnapshot();
            UIA.IUIAutomationElement match = null;
            var timer = Stopwatch.StartNew();
            int visited = 0;
            for (var child = walker.GetFirstChildElement(root); child != null; child = walker.GetNextSiblingElement(child))
            {
                if (++visited > 256 || timer.ElapsedMilliseconds > 3000)
                    throw new Failure("unsupported","List too large. Inspect visible choices.");
                if (child.CurrentControlType != ControlType.ListItem.Id || child.CurrentIsPassword != 0 ||
                    child.CurrentProcessId != target.Pid || child.CurrentName != value) continue;
                if (match != null) throw new Failure("ambiguous","Multiple entries with this label.");
                match = child;
            }
            if (match == null) throw new Failure("not_found","No matching drop-down option. Inspect visible labels.");
            var selection = match.GetCurrentPattern(SelectionItemPattern.Pattern.Id) as UIA.IUIAutomationSelectionItemPattern;
            if (selection == null) throw new Failure("unsupported","Option cannot be selected.");
            target.Check();
            CheckAncestry(target,element);
            if (list != ComboList(target,element) || !IsWindowVisible(list) || match.CurrentIsEnabled == 0 ||
                match.CurrentName != value || element.CurrentIsEnabled == 0 || !IsWindowEnabled(target.Hwnd) ||
                automation.CompareElements(walker.GetParentElement(match),root) == 0) throw StaleSnapshot();
            Indicator.Check();
            selection.Select();
        }
        finally {
            if (IsWindowVisible(list) && ComboList(target,element) == list) ShowCombo(element,false);
        }
    }

    // Select a single advertised action before dispatch. Some controls expose
    // both Invoke and Select or Toggle. Respect their role, not DOM order.
    private static string ClickPattern(UIA.IUIAutomationElement item)
    {
        int type = item.CachedControlType;
        if (type == ControlType.Edit.Id)
            return item.CachedIsKeyboardFocusable != 0 ? "focusEdit" : null;
        bool toggle = Equals(item.GetCachedPropertyValueEx(AutomationElement.IsTogglePatternAvailableProperty.Id, 1), true);
        bool select = Equals(item.GetCachedPropertyValueEx(AutomationElement.IsSelectionItemPatternAvailableProperty.Id, 1), true);
        if (toggle && type == ControlType.CheckBox.Id) return "toggle";
        if (select && (type == ControlType.TabItem.Id || type == ControlType.RadioButton.Id ||
            type == ControlType.ListItem.Id || type == ControlType.TreeItem.Id)) return "select";
        if (Equals(item.GetCachedPropertyValueEx(AutomationElement.IsInvokePatternAvailableProperty.Id, 1), true))
            return "invoke";
        return toggle ? "toggle" : select ? "select" : null;
    }

    private static void CheckClickIdentity(UIA.IUIAutomationElement item)
    {
        if (item.CachedIsEnabled == 0 || item.CachedIsOffscreen != 0 || item.CurrentIsOffscreen != 0 ||
            item.CachedControlType != item.CurrentControlType || item.CachedName != item.CurrentName)
            throw StaleSnapshot();
    }

    // Calc accepts SelectionItem.Select for its sheet tabs without actually
    // switching sheets. For a click, choose *one* window-local mouse dispatch
    // after proving the live center still belongs to that exact tab.
    private static void ClickSheetTab(Target target, UIA.IUIAutomationElement item, Params p)
    {
        var box = item.CachedBoundingRectangle;
        if (box.left >= box.right || box.top >= box.bottom ||
            !box.Equals(item.CurrentBoundingRectangle)) throw StaleSnapshot();
        var screen = new Point { X=box.left+(box.right-box.left)/2, Y=box.top+(box.bottom-box.top)/2 };
        if (Granted(p,"continuousActivity"))
            Indicator.Show(target.Hwnd,System.Drawing.Rectangle.Empty,new System.Drawing.Point(screen.X,screen.Y));
        var hit = AutomationClient().ElementFromPoint(new UIA.tagPOINT { x=screen.X,y=screen.Y });
        if (hit == null || client.CompareElements(hit,item) == 0) throw StaleSnapshot();
        CheckAncestry(target,item);
        CheckClickIdentity(item);
        if (!box.Equals(item.CurrentBoundingRectangle) || item.CurrentIsEnabled == 0) throw StaleSnapshot();
        target.Check();
        var child = WindowChildAt(target,screen);
        var origin = new Point();
        if (!ClientToScreen(child,ref origin) || !PhysicalToLogicalPointForPerMonitorDPI(child,ref screen) ||
            !PhysicalToLogicalPointForPerMonitorDPI(child,ref origin)) throw StaleSnapshot();
        int pos = Pack(new Point { X=screen.X-origin.X,Y=screen.Y-origin.Y });
        Indicator.Check();
        Post(target,child,0x0201,1,pos);
        Post(target,child,0x0202,0,pos);
    }

    private static void AccessibleAction(Target target, string method, Params p)
    {
        IntPtr before = GetForegroundWindow();
        UIA.IUIAutomationElement element;
        if (snapshot == null || snapshot.Owner != target || snapshot.Id != Read(p, "snapshotId") ||
            !snapshot.Items.TryGetValue(Read(p, "elementId"), out element)) throw StaleSnapshot();
        if (element.CachedIsPassword != 0)
            throw new Failure("protected_element", "Password field is protected.");
        CheckAncestry(target, element);
        if (!IsWindowEnabled(target.Hwnd) || element.CurrentIsEnabled == 0)
            throw new Failure("disabled", "Element is disabled.");

        bool byId = method == "clickElement";
        if (byId)
        {
            CheckClickIdentity(element);
            method = ClickPattern(element);
            if (method == "select" && element.CachedControlType == ControlType.TabItem.Id &&
                target.App.EndsWith(@"\LibreOffice\program\soffice.bin",StringComparison.OrdinalIgnoreCase) &&
                ShortTitle(target.Hwnd).EndsWith(" LibreOffice Calc", StringComparison.OrdinalIgnoreCase))
            {
                ClickSheetTab(target,element,p);
                if (Granted(p,"continuousActivity")) Indicator.Click();
                return;
            }
            if (method == "focusEdit" && (before != target.Hwnd ||
                !Granted(p,"screenControl") || !Granted(p,"continuousActivity")))
                throw new Failure("no_focus", "Use win.setValue(id,text) for this edit field. No input sent.");
            if (method == null && element.CachedControlType == ControlType.Edit.Id)
                throw new Failure("unsupported", "This field cannot take focus. Use win.setValue(id,text).");
            if (method == null)
                throw new Failure("unsupported", "No clickable pattern. Inspect win.readScreen() or use win.setValue(id,text) for text.");
        }

        // Do not substitute a different pattern, click, or keyboard gesture.
        AutomationPattern pattern;
        switch (method)
        {
            case "invoke": pattern = InvokePattern.Pattern; break;
            case "focusEdit":
            case "choose": pattern = null; break;
            case "setValue": pattern = ValuePattern.Pattern; break;
            case "toggle": pattern = TogglePattern.Pattern; break;
            case "select": pattern = SelectionItemPattern.Pattern; break;
            default: throw new Failure("unsupported", "Unknown accessibility action.");
        }
        object action = pattern == null ? null : element.GetCurrentPattern(pattern.Id);
        if (pattern != null && action == null)
            throw new Failure("unsupported", "Requested accessibility pattern is unavailable.");
        string value = null;
        if (method == "choose") value = Read(p,"value");
        if (method == "setValue")
        {
            value = Read(p, "value", true);
            if (((UIA.IUIAutomationValuePattern)action).CurrentIsReadOnly != 0)
                throw new Failure("read_only", "Element is read-only.");
        }

        if (Granted(p,"continuousActivity"))
        {
            var rect = element.CurrentBoundingRectangle;
            if (rect.right > rect.left && rect.bottom > rect.top)
                Indicator.Show(target.Hwnd, System.Drawing.Rectangle.Empty,
                    new System.Drawing.Point(rect.left+(rect.right-rect.left)/2,rect.top+(rect.bottom-rect.top)/2));
        }

        // Pattern discovery may block while a provider replaces or moves a control.
        CheckAncestry(target, element);
        if (!IsWindowEnabled(target.Hwnd) || element.CurrentIsEnabled == 0)
            throw new Failure("disabled", "Element is disabled.");
        target.Check();
        if (before != target.Hwnd && GetForegroundWindow() == target.Hwnd)
            throw new Failure("foreground_changed", "Target became active before dispatch. Stop and inspect.");
        if (byId) CheckClickIdentity(element);
        Indicator.Check();
        frame = null;
        switch (method)
        {
            case "focusEdit":
                if (element.CurrentIsKeyboardFocusable == 0 || GetForegroundWindow() != target.Hwnd)
                    throw new Failure("no_focus", "Use win.setValue(id,text) for this field. No input sent.");
                element.SetFocus();
                break;
            case "invoke": ((UIA.IUIAutomationInvokePattern)action).Invoke(); break;
            case "choose": Choose(target,element,value); break;
            case "setValue": ((UIA.IUIAutomationValuePattern)action).SetValue(value); break;
            case "toggle": ((UIA.IUIAutomationTogglePattern)action).Toggle(); break;
            case "select": ((UIA.IUIAutomationSelectionItemPattern)action).Select(); break;
        }
        if (Granted(p,"continuousActivity")) Indicator.Click();
        // A provider may activate its own window. Never try to steal focus back.
        if (before != target.Hwnd && GetForegroundWindow() == target.Hwnd)
            throw new Failure("foreground_changed", "Target became active. Action may have completed. Stop and inspect.");
    }
}
