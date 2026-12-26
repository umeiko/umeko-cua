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
            Rows.Add(new { id, parentId, name, role, enabled = info.IsEnabled, password });
            if (password) return;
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
            if (Automation.Compare(item, root)) return;
            int handle = item.Current.NativeWindowHandle;
            if (handle != 0 && !InTarget(target, new IntPtr(handle))) break;
            item = TreeWalker.RawViewWalker.GetParent(item);
        }
        throw StaleSnapshot();
    }

    private static void AccessibleAction(Target target, string method, Params p)
    {
        AutomationElement element;
        if (snapshot == null || snapshot.Owner != target || snapshot.Id != Read(p, "snapshotId") ||
            !snapshot.Items.TryGetValue(Read(p, "elementId"), out element)) throw StaleSnapshot();
        CheckAncestry(target, element);
        if (!IsWindowEnabled(target.Hwnd) || !element.Current.IsEnabled)
            throw new Failure("disabled", "Element is disabled.");
        if (element.Current.IsPassword) throw new Failure("protected_element", "Password field is protected.");

        object action;
        var pattern = method == "invoke" ? InvokePattern.Pattern : ValuePattern.Pattern;
        if (!element.TryGetCurrentPattern(pattern, out action))
            throw new Failure("unsupported", "Requested accessibility pattern is unavailable.");
        if (method == "invoke")
        {
            target.Check();
            frame = null;
            ((InvokePattern)action).Invoke();
        }
        else
        {
            string value = Read(p, "value", true);
            var writer = (ValuePattern)action;
            if (writer.Current.IsReadOnly) throw new Failure("read_only", "Element is read-only.");
            target.Check();
            frame = null;
            writer.SetValue(value);
        }
    }
}
