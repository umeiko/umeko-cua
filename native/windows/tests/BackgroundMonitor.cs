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

    private static int Main()
    {
        var stop = new ManualResetEvent(false);
        var reader = new Thread(delegate() { Console.ReadLine(); stop.Set(); });
        reader.IsBackground = true;
        reader.Start();
        IntPtr previous = GetForegroundWindow();
        Point cursor;
        if (!GetPhysicalCursorPos(out cursor)) return 1;
        int samples = 1, foregroundChanges = 0, cursorChanges = 0;
        Console.WriteLine("ready");
        bool done;
        do
        {
            done = stop.WaitOne(2);
            IntPtr current = GetForegroundWindow();
            Point position;
            if (!GetPhysicalCursorPos(out position)) return 1;
            if (previous != current) foregroundChanges++;
            if (position.X != cursor.X || position.Y != cursor.Y) cursorChanges++;
            previous = current;
            cursor = position;
            samples++;
        } while (!done);
        Console.WriteLine("{\"samples\":" + samples + ",\"foregroundChanges\":" + foregroundChanges +
                          ",\"cursorChanges\":" + cursorChanges + "}");
        return 0;
    }
}
