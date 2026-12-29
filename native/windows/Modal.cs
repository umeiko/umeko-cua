using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using UIA = Interop;
using Params = System.Collections.Generic.Dictionary<string, object>;

internal static partial class Program
{
    private const uint GW_OWNER = 4, GW_ENABLEDPOPUP = 6;
    [DllImport("user32")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32")] private static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("kernel32")] private static extern uint GetCurrentThreadId();

    private static Failure Blocked()
    {
        return new Failure("window_blocked",
            "Window disabled or its dialog changed. Inspect win.readScreen() or win.tree() for the current dialog. Do not retry an old click.");
    }

    // Windows chooses an enabled popup for a disabled owner. Sending a
    // coordinate or key does not depend on a prior dialog observation.
    private static Target MessageTarget(Target owner)
    {
        if (IsWindowEnabled(owner.Hwnd)) return owner;
        var popup = Identify(GetWindow(owner.Hwnd, GW_ENABLEDPOPUP));
        if (popup == null || popup.Hwnd == owner.Hwnd) return owner;
        popup.RedirectedFrom = owner;
        return popup;
    }

    // Resolve an owned, enabled dialog only when observing a disabled owner.
    // Never use a title, a guessed foreground window, or a caller-supplied HWND.
    // The unlisted Target preserves the logical owner separately so observing a
    // dialog through one window cannot authorize input through another.
    private static Target ObservationTarget(Target owner)
    {
        if (IsWindowEnabled(owner.Hwnd)) return owner;
        var popup = Identify(GetWindow(owner.Hwnd, GW_ENABLEDPOPUP));
        if (popup == null || popup.Hwnd == owner.Hwnd || !IsWindowEnabled(popup.Hwnd) ||
            popup.Pid != owner.Pid || popup.StartTime != owner.StartTime || popup.App != owner.App ||
            GetWindow(popup.Hwnd, GW_OWNER) != owner.Hwnd) throw Blocked();
        var desktop = GetThreadDesktop(GetCurrentThreadId());
        if (desktop == IntPtr.Zero || GetThreadDesktop(owner.Thread) != desktop ||
            GetThreadDesktop(popup.Thread) != desktop) throw Blocked();
        popup.RedirectedFrom = owner;
        popup.Check();
        return popup;
    }

    private static void CheckRelationship(Target popup)
    {
        var owner = popup.RedirectedFrom;
        if (owner == null) return;
        owner.Check();
        if (IsWindowEnabled(owner.Hwnd) || !IsWindowEnabled(popup.Hwnd) ||
            GetWindow(owner.Hwnd, GW_ENABLEDPOPUP) != popup.Hwnd ||
            GetWindow(popup.Hwnd, GW_OWNER) != owner.Hwnd) throw Blocked();
    }

    private static Target InputTarget(Target requested, Target observed)
    {
        if (observed == null || (observed.RedirectedFrom ?? observed) != requested)
            throw StaleSnapshot();
        if (!IsWindowEnabled(observed.Hwnd))
        {
            snapshot = null;
            throw Blocked();
        }
        observed.Check();
        return observed;
    }

    private static string ShortTitle(IntPtr window)
    {
        var buf = new StringBuilder(256);
        GetWindowText(window, buf, buf.Capacity);
        return buf.ToString();
    }

    private static Params DescribeTarget(Target target, Params result)
    {
        target.Check();
        if (!IsWindowEnabled(target.Hwnd)) throw Blocked();
        if (target.RedirectedFrom != null)
        {
            result["popup"] = true;
            result["popupTitle"] = ShortTitle(target.Hwnd);
        }
        return result;
    }

    // A receipt is evidence of an observed transition, never a claim of
    // business success. No extra input, no foreground manipulation and no
    // synchronous second PrintWindow on a potentially busy application.
    private sealed class ClickProbe
    {
        private readonly Target target, owner;
        private readonly IntPtr focus;
        private readonly string title;
        private Rect bounds;
        private UIA.IUIAutomationElement element;
        private object toggle, selected;

        private static IntPtr Control(Target t)
        {
            var info = new GuiThread { Size = Marshal.SizeOf(typeof(GuiThread)) };
            return GetGUIThreadInfo(t.Thread, ref info) && InTarget(t, info.Focus) ? info.Focus : IntPtr.Zero;
        }

        internal ClickProbe(Target t, Params action = null)
        {
            target = t;
            owner = t.RedirectedFrom;
            if (owner == null)
            {
                var parent = GetWindow(t.Hwnd,GW_OWNER);
                if (parent != IntPtr.Zero && !IsWindowEnabled(parent))
                {
                    var possible = Identify(parent);
                    if (possible != null && possible.Pid == t.Pid && possible.StartTime == t.StartTime)
                        owner = possible;
                }
            }
            focus = Control(t);
            title = ShortTitle(t.Hwnd);
            GetWindowRect(t.Hwnd,out bounds);
            if (action != null && snapshot != null && snapshot.Owner == t &&
                snapshot.Id == Read(action,"snapshotId") &&
                snapshot.Items.TryGetValue(Read(action,"elementId"),out element) && element.CachedIsPassword == 0)
            {
                if (Equals(element.GetCachedPropertyValueEx(AutomationElement.IsTogglePatternAvailableProperty.Id,1),true))
                    toggle = element.GetCachedPropertyValueEx(TogglePattern.ToggleStateProperty.Id,1);
                if (Equals(element.GetCachedPropertyValueEx(AutomationElement.IsSelectionItemPatternAvailableProperty.Id,1),true))
                    selected = element.GetCachedPropertyValueEx(SelectionItemPattern.IsSelectedProperty.Id,1);
            }
        }

        private string Status()
        {
            var timer = Stopwatch.StartNew();
            for (int i=0; i<3; ++i)
            {
                Thread.Sleep(i == 0 ? 45 : 55);
                if (!IsWindowVisible(target.Hwnd))
                {
                    if (owner == null) return "window_closed";
                    owner.Check();
                    if (IsWindowEnabled(owner.Hwnd)) return "dialog_closed";
                    if (i == 2) return "unknown";
                    continue;
                }
                target.Check();
                Rect current;
                if (!IsWindowEnabled(target.Hwnd) || title != ShortTitle(target.Hwnd) ||
                    focus != Control(target) || (GetWindowRect(target.Hwnd,out current) && !bounds.Equals(current)))
                    return "changed";
                if (timer.ElapsedMilliseconds >= 150) break;
            }
            if (!(toggle is int || selected is bool)) return "unchanged";

            // This helper serializes requests. Limit only this read-back, and
            // restore normal UIA timeouts before the next command.
            var automation = AutomationClient();
            var timeout = automation.TransactionTimeout;
            try
            {
                automation.TransactionTimeout = 200;
                var prior = toggle is int ? toggle : selected;
                var property = toggle is int ? TogglePattern.ToggleStateProperty : SelectionItemPattern.IsSelectedProperty;
                var value = element.GetCurrentPropertyValueEx(property.Id,1);
                if (value == null || value.GetType() != prior.GetType()) return "unknown";
                return prior.Equals(value) ? "unchanged" : "changed";
            }
            finally { automation.TransactionTimeout = timeout; }
        }

        internal Params Finish(Params result)
        {
            // Once input was sent, a readback failure must not look like a
            // failed dispatch or invite the caller to repeat the action.
            result["verification"] = "unknown";
            result["verificationScope"] = toggle is int || selected is bool ? "window_and_control" : "window_state";
            try { result["verification"] = Status(); }
            catch (Failure) { }
            catch (COMException) { }
            catch (ElementNotAvailableException) { }
            catch (InvalidOperationException) { }
            catch (ArgumentException) { }
            catch (UnauthorizedAccessException) { }
            return result;
        }
    }
}
