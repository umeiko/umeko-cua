using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

// Exercise the packaged renderer and a real, hidden HWND without screen capture or input.
internal static class CursorTest
{
    private const BindingFlags Private = BindingFlags.Static | BindingFlags.NonPublic;
    private static Type indicator;
    [DllImport("user32")] private static extern int GetWindowLong(IntPtr hwnd, int index);
    [StructLayout(LayoutKind.Sequential)]
    private struct Bounds { public int L, T, R, B; }
    [DllImport("user32")] private static extern bool GetWindowRect(IntPtr hwnd, out Bounds rect);

    private static void Check(bool ok, string message)
    {
        if (!ok) throw new Exception(message);
    }

    private static void TestRim(Rectangle target, int dpi, int expectedDepth)
    {
        var rim = (Form[])indicator.GetField("rim", Private).GetValue(null);
        var bounds = (Rectangle[])indicator.GetMethod("RimBounds", Private).Invoke(null, new object[] { target, dpi });
        var paint = indicator.GetMethod("PaintRim", Private);
        var present = indicator.GetMethod("PresentLayer", Private);
        Check(bounds[0].Height == expectedDepth, "Wrong rim width");
        using (var composite = new Bitmap(target.Width, target.Height))
        {
            for (int i = 0; i < rim.Length; i++)
            {
                var r = bounds[i];
                Check(target.Contains(r), "Rim outside target");
                for (int j = 0; j < i; j++) Check(!r.IntersectsWith(bounds[j]), "Double-blended corner");
                Check(!rim[i].Visible && rim[i].TransparencyKey.IsEmpty, "Rim uses a color key");
                Check((GetWindowLong(rim[i].Handle, -20) & 0x080800A0) == 0x080800A0, "Lost rim styles");
                using (var frame = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppPArgb))
                {
                    using (var g = Graphics.FromImage(frame))
                        paint.Invoke(null, new object[] { g, target, r, expectedDepth });
                    Check((bool)present.Invoke(null, new object[] { rim[i], frame, r.Location }), "Rim upload failed");
                    Bounds b;
                    Check(GetWindowRect(rim[i].Handle, out b) && Rectangle.FromLTRB(b.L, b.T, b.R, b.B) == r,
                        "Native edge window does not fit the target");
                    using (var g = Graphics.FromImage(composite))
                        g.DrawImageUnscaled(frame, r.X-target.X, r.Y-target.Y);
                }
            }
            var outer = composite.GetPixel(target.Width/2, 0);
            Check(outer.A > 200 && outer.A < 255 && outer.B > outer.G && outer.G > outer.R, "Missing blue edge");
            for (int i = 1; i <= expectedDepth; i++)
                Check(composite.GetPixel(target.Width/2, i).A <= composite.GetPixel(target.Width/2, i-1).A, "Uneven fade");
            if (expectedDepth >= 10)
            {
                int middle = composite.GetPixel(target.Width/2, expectedDepth/2).A;
                Check(middle > 10 && middle < 128, "Missing translucent gradient");
            }
            for (int y = 0; y < target.Height; y++)
            for (int x = 0; x < target.Width; x++)
            {
                int d = Math.Min(Math.Min(x, target.Width-1-x), Math.Min(y, target.Height-1-y));
                int alpha = d >= expectedDepth ? 0 : composite.GetPixel(target.Width/2, d).A;
                Check(composite.GetPixel(x,y).A == alpha, "Rim seam or obscured interior");
            }
        }
    }

    private static void TestStrip()
    {
        var strip = (Form)indicator.GetField("strip", Private).GetValue(null);
        Check(!strip.Visible && strip.TransparencyKey.IsEmpty, "Strip uses a color key");
        Check((GetWindowLong(strip.Handle, -20) & 0x080800A0) == 0x08080080,
            "Stop strip must receive clicks without activating");
        var paint = indicator.GetMethod("PaintStrip", Private);
        var present = indicator.GetMethod("PresentLayer", Private);
        foreach (string caption in new[] { "Umeko  ·  正在操作", "Umeko  ·  后台操作" })
        using (var frame = new Bitmap(strip.Width, strip.Height, PixelFormat.Format32bppPArgb))
        {
            using (var g = Graphics.FromImage(frame)) paint.Invoke(null, new object[] { g, caption });
            Check((bool)present.Invoke(null, new object[] { strip, frame, strip.Location }), "Strip upload failed");
            Check(frame.GetPixel(0, 0).A == 0, "Opaque strip corner");
            int edges = 0, label = 0, stop = 0;
            for (int y = 0; y < frame.Height; y++)
            for (int x = 0; x < frame.Width; x++)
            {
                var p = frame.GetPixel(x, y);
                if (p.A > 0 && p.A < 255)
                {
                    Check(p.R <= p.G && p.G <= p.B, "Purple fringe on strip");
                    edges++;
                }
                if (p.A == 255 && p.R > 180) { if (x < 175) label++; else stop++; }
            }
            Check(edges > 50 && label > 50 && stop > 10, "Missing antialiasing or text");
        }
    }

    private static void TestLayer()
    {
        var cursor = (Form)indicator.GetField("cursor", Private).GetValue(null);
        var portrait = (Bitmap)indicator.GetField("portrait", Private).GetValue(null);
        var paint = indicator.GetMethod("PaintCursor", Private);
        var present = indicator.GetMethod("PresentLayer", Private);
        Check(!cursor.Visible && cursor.TransparencyKey.IsEmpty, "Cursor must not use a color key");
        int style = GetWindowLong(cursor.Handle, -20);
        Check((style & 0x080800A0) == 0x080800A0, "Lost layered, tool, no-activate or pass-through style");
        using (var frame = new Bitmap(cursor.Width, cursor.Height, PixelFormat.Format32bppPArgb))
        {
            foreach (int radius in new[] { 0, 20, 30, 0 })
            {
                using (var g = Graphics.FromImage(frame))
                    paint.Invoke(null, new object[] { g, new Point(82, 82), radius });
                Check((bool)present.Invoke(null, new object[] { cursor, frame, cursor.Location }), "UpdateLayeredWindow failed");
                Check(frame.GetPixel(0, 0).A == 0, "Opaque background");
                if (radius != 0)
                {
                    var ring = frame.GetPixel(68-radius, 68);
                    Check(ring.B > ring.G && ring.G > ring.R && ring.A > 0 && ring.A < 255, "Missing blue pulse");
                    Check(radius == 20 ? ring.A > 128 : ring.A < 80, "Pulse does not fade");
                    continue;
                }
                int edges = 0, avatarEdges = 0;
                for (int y = 0; y < frame.Height; y++)
                for (int x = 0; x < frame.Width; x++)
                {
                    var p = frame.GetPixel(x, y);
                    // The arrow overlaps the portrait's transparent top-left corner.
                    var source = x >= 82 && y >= 82 && x < 132 && y < 132
                        ? portrait.GetPixel(x-82, y-82) : Color.Empty;
                    if (source.A != 0)
                    {
                        Check(p.A == source.A, "Portrait alpha changed");
                        if (p.A < 255) avatarEdges++;
                    }
                    else if (p.A != 0)
                    {
                        Check(p.R == p.G && p.G == p.B, "Tinted arrow or lingering click ring");
                        if (p.A < 255) edges++;
                    }
                }
                Check(edges > 20 && avatarEdges > 20, "Lost antialiased arrow or portrait");
                Check(frame.GetPixel(74, 74).ToArgb() == Color.Black.ToArgb(), "Missing arrow fill");
            }
            var display = new Rectangle(-1280, -720, 1280, 720);
            var clip = indicator.GetMethod("VisiblePoint", Private);
            foreach (var p in new[] { new Point(-1310, -735), new Point(20, 30), new Point(-40, -50) })
            {
                var visible = (Point)clip.Invoke(null, new object[] { display, p });
                Check(display.Contains(visible) && (!display.Contains(p) || p == visible),
                    "Travel overshoot left target or displaced an in-bounds hotspot");
            }
            foreach (int x in new[] { display.Left, display.Right-1 })
            foreach (int y in new[] { display.Top, display.Bottom-1 })
            {
                var offset = (Point)indicator.GetMethod("PortraitOffset", Private)
                    .Invoke(null, new object[] { display, new Point(x, y) });
                Check(display.Contains(new Rectangle(x-68+offset.X, y-68+offset.Y, 50, 50)),
                    "Portrait cut off at display edge");
                using (var g = Graphics.FromImage(frame))
                    paint.Invoke(null, new object[] { g, offset, 0 });
                Check(frame.GetPixel(68,68).A > 0, "Arrow lost hotspot");
                Check(frame.GetPixel(x == display.Left ? 74 : 62, y == display.Top ? 74 : 62)
                    .ToArgb() == Color.Black.ToArgb(), "Arrow cut off at corner");
            }
        }
        var target = new Rectangle(-330, 100, 321, 251);
        TestRim(target, 96, 20);
        TestRim(target, 144, 30);
        TestRim(target, 192, 40);
        TestRim(new Rectangle(5, 5, 36, 40), 192, 6);
        TestRim(new Rectangle(0, 0, 5, 5), 96, 1);
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            indicator = Assembly.LoadFile(args[0]).GetType("Indicator", true);
            indicator.GetMethod("Start", Private).Invoke(null, null);
            var strip = (Form)indicator.GetField("strip", Private).GetValue(null);
            strip.Invoke((Action)TestStrip);
            Console.WriteLine("PASS stop strip alpha, neutral corners, captions and interactive style");
            strip.Invoke((Action)TestLayer);
            Console.WriteLine("PASS layered cursor, neutral antialiasing, portrait alpha, corner hotspots and fading click ring");
            Console.WriteLine("PASS inward blue gradient, non-overlapping corners, DPI scaling, clear center and small targets");
            return 0;
        }
        catch (Exception e) { Console.Error.WriteLine(e); return 1; }
    }
}
