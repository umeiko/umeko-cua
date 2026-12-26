using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Windows.Automation;
using Params = System.Collections.Generic.Dictionary<string, object>;

internal static partial class Program
{
    private sealed class Snapshot
    {
        internal readonly string Id = Token();
        internal Target Owner;
        internal readonly Dictionary<string, AutomationElement> Items = new Dictionary<string, AutomationElement>();
        internal readonly List<object> Rows = new List<object>();
        internal readonly Stopwatch Timer = Stopwatch.StartNew();
        private int visits;
        internal bool Truncated;

        internal void Visit(AutomationElement element, string parentId, int depth, CacheRequest cache)
        {
            if (++visits > 256 || Timer.ElapsedMilliseconds >= 3000) { Truncated = true; return; }
            var info = element.Cached;
            if (info.ProcessId != Owner.Pid) return;
            if (info.NativeWindowHandle != 0 && !InTarget(Owner, new IntPtr(info.NativeWindowHandle))) return;
            string id = Token();
            string role = info.ControlType.ProgrammaticName.Replace("ControlType.", "");
            bool password = info.IsPassword;
            string name = password ? "" : info.Name ?? "";
            if (name.Length > 256) name = name.Substring(0, 256);
            Items.Add(id, element);
            var row = new Params {
                { "id", id }, { "parentId", parentId }, { "name", name }, { "role", role },
                { "enabled", info.IsEnabled }, { "password", password }
            };
            Rows.Add(row);
            if (password) return;
            // Ignore UIA defaults: an unsupported property is not an observed off/false state.
            if (Equals(element.GetCachedPropertyValue(AutomationElement.IsTogglePatternAvailableProperty, true), true))
            {
                object state = element.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                if (state is ToggleState) row["toggleState"] = ((ToggleState)state).ToString().ToLowerInvariant();
            }
            if (Equals(element.GetCachedPropertyValue(AutomationElement.IsSelectionItemPatternAvailableProperty, true), true))
            {
                object selected = element.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
                if (selected is bool) row["selected"] = selected;
            }
            if (depth >= 32) { Truncated = true; return; }
            var walker = TreeWalker.ControlViewWalker;
            for (var child = walker.GetFirstChild(element, cache); child != null;
                 child = walker.GetNextSibling(child, cache))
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
        var cache = new CacheRequest { TreeScope = TreeScope.Element };
        cache.Add(AutomationElement.NameProperty);
        cache.Add(AutomationElement.ControlTypeProperty);
        cache.Add(AutomationElement.ProcessIdProperty);
        cache.Add(AutomationElement.NativeWindowHandleProperty);
        cache.Add(AutomationElement.IsPasswordProperty);
        cache.Add(AutomationElement.IsEnabledProperty);
        cache.Add(AutomationElement.IsTogglePatternAvailableProperty);
        cache.Add(AutomationElement.IsSelectionItemPatternAvailableProperty);
        cache.Add(TogglePattern.ToggleStateProperty);
        cache.Add(SelectionItemPattern.IsSelectedProperty);
        var next = new Snapshot { Owner = target };
        using (cache.Activate())
        {
            var root = AutomationElement.FromHandle(target.Hwnd);
            next.Visit(root, null, 0, cache);
        }
        target.Check();
        if (next.Items.Count == 0) throw new Failure("tree_unavailable", "No accessible root in this process.");
        snapshot = next;
        return new { snapshotId = next.Id, elements = next.Rows, truncated = next.Truncated };
    }

    private static Failure StaleSnapshot()
    {
        return new Failure("stale_snapshot", "Refresh the accessibility tree before acting.");
    }

    private static void CheckAncestry(Target target, AutomationElement item)
    {
        var root = AutomationElement.FromHandle(target.Hwnd);
        for (int depth = 0; item != null && depth < 64; depth++)
        {
            if (item.Current.ProcessId != target.Pid) break;
            if (item.Current.IsPassword) throw new Failure("protected_element", "Password field is protected.");
            if (Automation.Compare(item, root)) return;
            int handle = item.Current.NativeWindowHandle;
            if (handle != 0 && !InTarget(target, new IntPtr(handle))) break;
            item = TreeWalker.RawViewWalker.GetParent(item);
        }
        throw StaleSnapshot();
    }

    private static void AccessibleAction(Target target, string method, Params p)
    {
        IntPtr before = GetForegroundWindow();
        AutomationElement element;
        if (snapshot == null || snapshot.Owner != target || snapshot.Id != Read(p, "snapshotId") ||
            !snapshot.Items.TryGetValue(Read(p, "elementId"), out element)) throw StaleSnapshot();
        if (element.Cached.IsPassword)
            throw new Failure("protected_element", "Password field is protected.");
        CheckAncestry(target, element);
        if (!IsWindowEnabled(target.Hwnd) || !element.Current.IsEnabled)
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
        object action;
        if (!element.TryGetCurrentPattern(pattern, out action) || action == null)
            throw new Failure("unsupported", "Requested accessibility pattern is unavailable.");
        string value = null;
        if (method == "setValue")
        {
            value = Read(p, "value", true);
            if (((ValuePattern)action).Current.IsReadOnly)
                throw new Failure("read_only", "Element is read-only.");
        }

        // Pattern discovery may block while a provider replaces or moves a control.
        CheckAncestry(target, element);
        if (!IsWindowEnabled(target.Hwnd) || !element.Current.IsEnabled)
            throw new Failure("disabled", "Element is disabled.");
        target.Check();
        if (before != target.Hwnd && GetForegroundWindow() == target.Hwnd)
            throw new Failure("foreground_changed", "Target became active before dispatch. Stop and inspect.");
        frame = null;
        switch (method)
        {
            case "invoke": ((InvokePattern)action).Invoke(); break;
            case "setValue": ((ValuePattern)action).SetValue(value); break;
            case "toggle": ((TogglePattern)action).Toggle(); break;
            case "select": ((SelectionItemPattern)action).Select(); break;
        }
        // A provider may activate its own window. Never try to steal focus back.
        if (before != target.Hwnd && GetForegroundWindow() == target.Hwnd)
            throw new Failure("foreground_changed", "Target became active. Action may have completed. Stop and inspect.");
    }
}
