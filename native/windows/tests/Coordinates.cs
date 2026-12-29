using System;
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Params = System.Collections.Generic.Dictionary<string, object>;

internal sealed class Coordinates : NativeWindow, IMessageFilter
{
    private static Type program;
    private const BindingFlags Fields = BindingFlags.NonPublic | BindingFlags.Instance;

    private static object Make(string name, params object[] fields)
    {
        var type = program.GetNestedType(name, BindingFlags.NonPublic);
        var item = Activator.CreateInstance(type, true);
        for (int i = 0; i < fields.Length; i += 2)
            type.GetField((string)fields[i], Fields).SetValue(item, fields[i + 1]);
        return item;
    }

    private static object Call(string name, params object[] args)
    {
        return program.GetMethod(name, BindingFlags.NonPublic | BindingFlags.Static).Invoke(null, args);
    }

    private static void ExpectPoint(object point, int x, int y)
    {
        if ((int)point.GetType().GetField("X", Fields).GetValue(point) != x ||
            (int)point.GetType().GetField("Y", Fields).GetValue(point) != y)
            throw new Exception("Incorrect pointer coordinates");
    }

    private static void MapPoints()
    {
        var area = new Rectangle(-1920, 0, 1920, 1080);
        var args = new Params { {"x",40}, {"y",10} };
        ExpectPoint(Call("DisplayPoint",area,null,args),-1880,10);
        var frame = Make("DisplayFrame","Area",area,"Sample",new Rectangle(-1820,40,800,400),"Wire",new Size(400,200));
        args["frameId"] = frame.GetType().GetField("Id",Fields).GetValue(frame);
        for (int i = 0; i < 2; ++i) ExpectPoint(Call("DisplayPoint",area,frame,args),-1739,61);
        var crop = Make("ClientSpace","Id","zoom","Scale",2,"X",20,"Y",10);
        args["frameId"] = "zoom";
        ExpectPoint(Call("ClientPoint",crop,args),40,15);
        args["frameId"] = "other";
        ExpectPoint(Call("ClientPoint",crop,args),40,10);
        ExpectPoint(Call("DisplayPoint",area,frame,args),-1880,10);
        for (int x = -1920; x < 1920; x++)
            if ((int)Call("AbsolutePixel",x,-1920,3840) * 3840 / 65536 != x+1920)
                throw new Exception("Absolute pixel mapping failed");
    }

    public bool PreFilterMessage(ref Message m)
    {
        if (m.HWnd != Handle) return false;
        switch (m.Msg)
        {
            case 0x201: Console.WriteLine("down " + m.LParam.ToInt32()); break;
            case 0x202: Console.WriteLine("up"); break;
            case 0x20A: Console.WriteLine("wheel"); break;
            case 0x102: Console.WriteLine("text " + m.WParam.ToInt32()); break;
            case 0x100: Console.WriteLine("key " + m.WParam.ToInt32()); break;
            default: return false;
        }
        return true;
    }

    private static void Expect(Process child, string expected)
    {
        var line = child.StandardOutput.ReadLineAsync();
        var wait = Stopwatch.StartNew();
        while (!line.IsCompleted && wait.ElapsedMilliseconds < 4000)
        {
            Application.DoEvents();
            Thread.Sleep(5);
        }
        if (!line.IsCompleted || line.Result != expected)
            throw new Exception("Expected " + expected + ", got " + (line.IsCompleted ? line.Result : "timeout"));
    }

    [STAThread]
    private static int Main(string[] args)
    {
        var host = new Coordinates();
        if (args.Length == 2)
        {
            host.CreateHandle(new CreateParams { Parent=new IntPtr(long.Parse(args[1])),
                Style=0x50000000, ExStyle=4, X=20, Y=10, Width=100, Height=100 });
            Console.WriteLine("ready");
            Application.AddMessageFilter(host);
            Application.Run();
            return 0;
        }
        try
        {
            program = Assembly.LoadFrom(args[0]).GetType("Program");
            Call("EnableDpiAwareness");
            MapPoints();
            // Offscreen, non-activating parent. The control is owned by a different process.
            host.CreateHandle(new CreateParams { Style=unchecked((int)0x90000000), ExStyle=0x08000080,
                X=-16000, Y=-16000, Width=180, Height=160 });
            var container = new Coordinates();
            container.CreateHandle(new CreateParams { Parent=host.Handle, Style=0x50000000, Width=170, Height=150 });
            using (var child = Process.Start(new ProcessStartInfo(Application.ExecutablePath,"child " + container.Handle.ToInt64()) {
                RedirectStandardOutput=true, UseShellExecute=false, CreateNoWindow=true }))
            {
                try
                {
                    Expect(child,"ready");
                    var target = Make("Target","Hwnd",host.Handle,"Thread",Call("GetCurrentThreadId"));
                    var p = new Params { {"x",40}, {"y",35}, {"delta",120} };
                    for (int i = 0; i < 2; i++)
                    {
                        Call("Mouse",target,"click",p);
                        Expect(child,"down " + ((25 << 16) + 20));
                        Expect(child,"up");
                        p["frameId"] = "expired";
                    }
                    Call("Mouse",target,"scroll",p);
                    Expect(child,"wheel");
                    var renderer = target.GetType().GetField("LastChild",Fields).GetValue(target);
                    if (!renderer.Equals(Call("KeyRecipient",target,container.Handle)))
                        throw new Exception("Focus on a host container must reach the last clicked child");
                    Call("Keyboard",target,"typeText",new Params { {"text","1871"} });
                    foreach (char c in "1871") Expect(child,"text " + (int)c);
                    Call("Keyboard",target,"pressKey",new Params { {"key","Enter"} });
                    Expect(child,"key 13");
                }
                finally { if (!child.HasExited) child.Kill(); child.WaitForExit(); }
            }
            container.DestroyHandle();
            Console.WriteLine("PASS raw and cropped coordinates, cross-process click x2, wheel, text and key without a screenshot");
            return 0;
        }
        catch (Exception ex) { Console.Error.WriteLine(ex); return 1; }
        finally { if (host.Handle != IntPtr.Zero) host.DestroyHandle(); }
    }
}
