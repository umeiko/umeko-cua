using System;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using Params = System.Collections.Generic.Dictionary<string, object>;

internal sealed class Failure : Exception
{
    internal readonly string Code;
    internal Failure(string code, string message) : base(message) { Code = code; }
}

internal static partial class Program
{
    private const int RequestLimit = 1048576;

    private static string Token() { return Guid.NewGuid().ToString("N"); }

    private static string Read(Params p, string key, bool allowEmpty = false)
    {
        object value;
        string s = p.TryGetValue(key, out value) ? value as string : null;
        if (s == null || s.Length > 65536 || (!allowEmpty && s.Length == 0))
            throw new Failure("invalid_params", "Expected a string for " + key + ".");
        return s;
    }

    private static int Number(Params p, string key)
    {
        object value;
        if (!p.TryGetValue(key, out value) || !(value is int))
            throw new Failure("invalid_params", "Expected an integer for " + key + ".");
        return (int)value;
    }

    private static bool Granted(Params p, string name)
    {
        object value;
        return p.TryGetValue(name, out value) && object.Equals(value,true);
    }

    private static object Dispatch(string method, Params p)
    {
        if (method == "endActivity")
        {
            ForgetDisplay();
            Indicator.End();
            return new { ended=true, stopped=Indicator.Stopped };
        }
        Indicator.Check();
        if (method == "listDisplays" || method.StartsWith("display", StringComparison.Ordinal))
            return DisplayCommand(method,p);
        if (method == "listApps") return Enumerate(null);
        if (method == "getWindows") return Enumerate(Read(p, "appId"));
        Target target = Resolve(Read(p, "appId"), Read(p, "windowId"));
        if (method == "focus")
        {
            if (!Granted(p,"screenControl") || !Granted(p,"continuousActivity")) throw new Failure("denied","Desktop consent required.");
            if (GetForegroundWindow() != target.Hwnd && !SetForegroundWindow(target.Hwnd))
                throw new Failure("no_focus","Windows did not grant foreground focus. Use win.tree(), win.setValue(editId,text) or win.invoke(buttonId) without focus; do not send blind keys.");
            if (GetForegroundWindow() != target.Hwnd) throw Stale();
        }
        if (Granted(p,"continuousActivity") && method != "click" && method != "scroll")
            Indicator.Show(target.Hwnd,System.Drawing.Rectangle.Empty,null);
        if (method != "tree" && method != "screenshot") ForgetDisplay();
        switch (method)
        {
            case "focus": break;
            case "tree": return Tree(target);
            case "screenshot": return Screenshot(target,p);
            case "invoke": case "setValue": case "toggle": case "select":
                AccessibleAction(target, method, p);
                break;
            case "click": case "scroll": Mouse(target, method, p); break;
            case "typeText": case "pressKey": Keyboard(target, method, p); break;
            default: throw new Failure("unknown_method", "Method is not supported.");
        }
        return new { dispatched = true };
    }

    private static object Reply(string line)
    {
        object id = null;
        try
        {
            var json = new JavaScriptSerializer { RecursionLimit = 16, MaxJsonLength = RequestLimit };
            var request = json.DeserializeObject(line) as Params;
            object value;
            if (request == null || !request.TryGetValue("id", out value) || !(value is int || value is long))
                throw new Failure("invalid_request", "Expected a numeric request id.");
            id = value;
            var p = request.TryGetValue("params", out value) ? value as Params : new Params();
            if (p == null) throw new Failure("invalid_request", "Expected an object for params.");
            return new { id, result = Dispatch(Read(request, "method"), p) };
        }
        catch (Failure e) { return new { id, error = new { code = e.Code, message = e.Message } }; }
        catch (UnauthorizedAccessException)
        {
            return new { id, error = new { code = "permission_denied", message = "Windows denied access to the target." } };
        }
        catch (System.Runtime.InteropServices.COMException e)
        {
            string code;
            switch (unchecked((uint)e.ErrorCode))
            {
                case 0x80040200: code = "disabled"; break;
                case 0x80040201: code = "stale_snapshot"; break;
                case 0x80040204: code = "unsupported"; break;
                case 0x80070005: code = "permission_denied"; break;
                default: code = "native_error"; break;
            }
            return new { id, error = new { code, message = "UI Automation failed. Check the window before retrying." } };
        }
        catch (ElementNotEnabledException)
        {
            return new { id, error = new { code = "disabled", message = "Element is disabled." } };
        }
        catch (ElementNotAvailableException)
        {
            return new { id, error = new { code = "stale_snapshot", message = "Element disappeared. Refresh the tree." } };
        }
        catch (Exception e)
        {
            // Native exceptions can contain target text and other private data.
            return new { id, error = new { code = id == null ? "invalid_request" : "native_error",
                message = "Windows helper could not complete request (" + e.GetType().Name + ")." } };
        }
    }

    // Drain an oversized line as a single invalid request, without buffering its tail.
    private static string ReadRequest(StreamReader reader)
    {
        var line = new StringBuilder();
        int c;
        while ((c = reader.Read()) >= 0 && c != '\n')
            if (line.Length <= RequestLimit) line.Append((char)c);
        if (c < 0 && line.Length == 0) return null;
        return line.Length > RequestLimit ? "" : line.ToString();
    }

    [MTAThread]
    private static void Main()
    {
        EnableDpiAwareness();
        var utf8 = new UTF8Encoding(false);
        var json = new JavaScriptSerializer { MaxJsonLength = 64000000 };
        using (var reader = new StreamReader(Console.OpenStandardInput(), utf8))
        using (var writer = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true })
        {
            string line;
            while ((line = ReadRequest(reader)) != null)
            {
                // UIA and PrintWindow are synchronous. If the host itself dies
                // mid-call, its 15 s deadline cannot reap us. Never retry input.
                using (var watchdog = new System.Threading.Timer(
                    delegate(object state) { Environment.Exit(124); }, null, 20000, -1))
                {
                    writer.WriteLine(json.Serialize(Reply(line)));
                }
            }
        }
    }
}
