using System;
using System.Runtime.InteropServices;
using System.Threading;

// Never export coordinates, handles, window captions or process identities.
internal static class BackgroundMonitor
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool GetPhysicalCursorPos(out Point position);

    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

    private static int Main(string[] args)
    {
        var stop = new ManualResetEvent(false);
        var reader = new Thread(delegate() { Console.ReadLine(); stop.Set(); });
        reader.IsBackground = true;
        reader.Start();
        IntPtr previous = GetForegroundWindow();
        Point cursor;
        if (!GetPhysicalCursorPos(out cursor)) return 1;
        uint target = args.Length == 0 ? 0 : uint.Parse(args[0]);
        int targetForeground = 0;
        int samples = 1, foregroundChanges = 0, cursorChanges = 0;
        Console.WriteLine("ready");
        bool done;
        do
        {
            done = stop.WaitOne(2);
            IntPtr current = GetForegroundWindow();
            Point position;
            if (!GetPhysicalCursorPos(out position)) return 1;
            uint pid;
            if (target != 0 && GetWindowThreadProcessId(current, out pid) != 0 && pid == target)
                targetForeground++;
            if (previous != current) foregroundChanges++;
            if (position.X != cursor.X || position.Y != cursor.Y) cursorChanges++;
            previous = current;
            cursor = position;
            samples++;
        } while (!done);
        Console.WriteLine("{\"samples\":" + samples + ",\"foregroundChanges\":" + foregroundChanges +
                          ",\"cursorChanges\":" + cursorChanges + ",\"targetForeground\":" + targetForeground + "}");
        return 0;
    }
}
