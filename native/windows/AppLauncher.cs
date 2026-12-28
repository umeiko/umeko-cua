using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal static partial class Program
{
    // AppsFolder includes localized Store apps as well as desktop shortcuts.
    // Read names and identities only. Never execute a supplied path or URI.
    private static Dictionary<string,string> launchCatalog;
    private static IntPtr catalogFront;

    private static object AppCatalog()
    {
        launchCatalog = null;
        catalogFront = GetForegroundWindow();
        if (catalogFront == IntPtr.Zero || IsProtectedSurface(catalogFront))
            throw new Failure("desktop_locked","Desktop locked or protected. Wait for the user.");
        var items = new List<object>();
        var catalog = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application", true));
        try
        {
            dynamic folder = shell.NameSpace("shell:AppsFolder");
            if (folder == null) throw new Failure("catalog_unavailable","Windows could not list installed apps.");
            foreach (dynamic item in folder.Items())
            {
                Indicator.Check();
                try
                {
                    string name = item.Name, id = item.Path;
                    if (String.IsNullOrWhiteSpace(name) || name.Length > 128 ||
                        name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                        String.IsNullOrWhiteSpace(id) || id.Length > 4096 || catalog.ContainsKey(id)) continue;
                    catalog.Add(id,name);
                    items.Add(new { name, id });
                    if (items.Count >= 4096) break;
                }
                catch (COMException) { } // A shortcut can disappear while enumerating.
                finally { Marshal.ReleaseComObject(item); }
            }
        }
        finally { Marshal.ReleaseComObject(shell); }
        launchCatalog = catalog;
        return items;
    }

    [DllImport("kernel32", CharSet=CharSet.Unicode)]
    private static extern int GetApplicationUserModelId(IntPtr process,ref uint size,System.Text.StringBuilder id);

    private static bool MatchesApp(Target target, string name, string id, string path)
    {
        if (target == null || IsSearch(target)) return false;
        if (id.Contains("!"))
        {
            var process = OpenProcess(0x1000,false,target.Pid);
            if (process == IntPtr.Zero) return false;
            try
            {
                uint size=512;
                var actual = new System.Text.StringBuilder((int)size);
                return GetApplicationUserModelId(process,ref size,actual)==0 &&
                    String.Equals(actual.ToString(),id,StringComparison.OrdinalIgnoreCase);
            }
            finally { CloseHandle(process); }
        }
        if (String.IsNullOrEmpty(path) || !Path.IsPathRooted(path)) return false;
        if (!String.Equals(Path.GetDirectoryName(target.App),Path.GetDirectoryName(path),StringComparison.OrdinalIgnoreCase)) return false;
        if (String.Equals(target.App,path,StringComparison.OrdinalIgnoreCase) &&
            !String.Equals(Path.GetFileName(path),"soffice.exe",StringComparison.OrdinalIgnoreCase)) return true;
        string title = VisibleTitle(target,SystemInformation.VirtualScreen);
        if (String.IsNullOrEmpty(title)) return false;
        foreach (string separator in new string[]{" - "," — "," – "," | "})
            if (title.EndsWith(separator+name,StringComparison.OrdinalIgnoreCase)) return true;
        return String.Equals(title,name,StringComparison.OrdinalIgnoreCase);
    }

    private static object AppResult(Target target, string name, string status)
    {
        var window = Bind(target);
        return new { status, opened=true, name, app=Path.GetFileNameWithoutExtension(target.App),
            appId=target.App, windowId=window.Id };
    }

    private static object NotLaunched(string status, string hint)
    {
        return new { status, opened=false, hint };
    }

    // Opening by name invokes the installed AppsFolder item, not a path,
    // a search result, a command line or a user-supplied verb. Revalidate
    // the catalog identity immediately before invoking the single action.
    private static object ResolveApp(string name, string id, bool launch)
    {
        var catalog = launchCatalog;
        launchCatalog = null;
        string label;
        if (catalog == null || !catalog.TryGetValue(id,out label) || label != name)
            throw new Failure("unknown_app","Choose an installed application.");
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application",true));
        dynamic folder = null, item = null;
        string path = null;
        bool dispatched = false;
        try
        {
            folder = shell.NameSpace("shell:AppsFolder");
            if (folder != null) item = folder.ParseName(id);
            if (item == null || (string)item.Name != name || (string)item.Path != id)
                return NotLaunched("stale_app","The installed application changed. No input sent.");
            path = item.ExtendedProperty("System.Link.TargetParsingPath") as string;
            if (!id.Contains("!") && (String.IsNullOrEmpty(path) || !Path.IsPathRooted(path) ||
                !String.Equals(Path.GetExtension(path),".exe",StringComparison.OrdinalIgnoreCase)))
                return NotLaunched("unsupported_app","Cannot verify an executable application.");
            var initial = Identify(catalogFront);
            if (MatchesApp(initial,name,id,path) && catalogFront == GetForegroundWindow())
            {
                Indicator.Show(initial.Hwnd,System.Drawing.Rectangle.Empty,null);
                return AppResult(initial,name,"already_active");
            }
            if (!launch) return NotLaunched("not_active","Not the foreground app.");
            ForgetDisplay();
            frame = null;
            Indicator.Show(IntPtr.Zero,Screen.FromHandle(catalogFront).Bounds,null);
            Indicator.Check();
            if (catalogFront != GetForegroundWindow() || IsProtectedSurface(catalogFront))
                return NotLaunched("focus_changed","Foreground changed before launch. No input sent.");
            dispatched = true;
            item.InvokeVerb("open");
        }
        catch (COMException)
        {
            if (!dispatched) return NotLaunched("stale_app","The application entry is unavailable.");
            // The shell may have accepted the request. Never dispatch twice.
        }
        finally
        {
            if (item != null) Marshal.ReleaseComObject(item);
            if (folder != null) Marshal.ReleaseComObject(folder);
            Marshal.ReleaseComObject(shell);
        }

        var timer = Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < 11000)
        {
            Indicator.Check();
            var target = Identify(GetForegroundWindow());
            if (MatchesApp(target,name,id,path) && GetForegroundWindow() == target.Hwnd)
            {
                Indicator.Show(target.Hwnd,System.Drawing.Rectangle.Empty,null);
                return AppResult(target,name,"opened");
            }
            Thread.Sleep(125);
        }
        return new { status="unconfirmed", opened=(bool?)null, name,
            hint="Requested launch once. Check cua.getApp(name) before continuing. Do not launch again." };
    }
}
