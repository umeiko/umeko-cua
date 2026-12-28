using System;
using UIA = Interop;
using System.Collections.Generic;
using System.Diagnostics;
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
    private static object Tree(Target target)
    {
        snapshot = null;
        var cache = AutomationClient().CreateCacheRequest();
        cache.AddProperty(AutomationElement.NameProperty.Id);
        cache.AddProperty(AutomationElement.ControlTypeProperty.Id);
        cache.AddProperty(AutomationElement.ProcessIdProperty.Id);
        cache.AddProperty(AutomationElement.NativeWindowHandleProperty.Id);
        cache.AddProperty(AutomationElement.IsPasswordProperty.Id);
        cache.AddProperty(AutomationElement.IsEnabledProperty.Id);
        cache.AddProperty(AutomationElement.IsTogglePatternAvailableProperty.Id);
        cache.AddProperty(AutomationElement.IsSelectionItemPatternAvailableProperty.Id);
        cache.AddProperty(TogglePattern.ToggleStateProperty.Id);
        cache.AddProperty(SelectionItemPattern.IsSelectedProperty.Id);
        var next = new Snapshot { Owner = target };
        var root = client.ElementFromHandleBuildCache(target.Hwnd, cache);
        next.Visit(root, null, 0, cache);
        target.Check();
        if (next.Items.Count == 0) throw new Failure("tree_unavailable", "No accessible root in this process.");
        snapshot = next;
        return new { snapshotId = next.Id, elements = next.Rows, truncated = next.Truncated };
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

        // Do not substitute a different pattern, click, or keyboard gesture.
        AutomationPattern pattern;
        switch (method)
        {
            case "invoke": pattern = InvokePattern.Pattern; break;
            case "setValue": pattern = ValuePattern.Pattern; break;
            case "toggle": pattern = TogglePattern.Pattern; break;
            case "select": pattern = SelectionItemPattern.Pattern; break;
            default: throw new Failure("unsupported", "Unknown accessibility action.");
        }
        object action = element.GetCurrentPattern(pattern.Id);
        if (action == null)
            throw new Failure("unsupported", "Requested accessibility pattern is unavailable.");
        string value = null;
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
        frame = null;
        switch (method)
        {
            case "invoke": ((UIA.IUIAutomationInvokePattern)action).Invoke(); break;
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
