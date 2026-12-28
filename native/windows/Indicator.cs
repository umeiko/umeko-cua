using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// All windows live on one STA. The RPC thread waits for travel, not the UI thread.
internal static class Indicator
{
    [DllImport("user32")] private static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
    [DllImport("user32")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] private static extern bool GetWindowRect(IntPtr hwnd, out Bounds rect);
    [DllImport("user32")] private static extern int GetDpiForWindow(IntPtr hwnd);
    [StructLayout(LayoutKind.Sequential)]
    private struct Bounds { public int L, T, R, B; }

    private sealed class Panel : Form
    {
        private readonly bool interactive;
        internal Panel(bool stop)
        {
            interactive = stop;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            // TransparencyKey calls SetLayeredWindowAttributes, which prevents
            // UpdateLayeredWindow from supplying per-pixel alpha on this HWND.
            if (stop)
            {
                DoubleBuffered = true;
                BackColor = TransparencyKey = Color.Fuchsia;
            }
        }
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get
            {
                var p = base.CreateParams;
                p.ExStyle |= 0x08080080 | (interactive ? 0 : 0x20); // no activate, layered, tool, pass-through
                return p;
            }
        }
        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            SetWindowDisplayAffinity(Handle, 0x11); // WDA_EXCLUDEFROMCAPTURE, Win10 2004+
        }
    }

    private static Panel strip, cursor;
    private static Panel[] rim;
    private static int rimDpi;
    private static Bitmap portrait;
    private static IntPtr tracked;
    private static string caption = "Umeko  ·  正在操作";
    private static bool background;
    [DllImport("user32")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    // A covered target must never paint a fake cursor on an unrelated foreground app.
    // Keep the Stop strip accessible; position the other windows just above the target.
    private static void Stack()
    {
        background = tracked != IntPtr.Zero && tracked != GetForegroundWindow();
        string text = background ? "Umeko  ·  后台操作" : "Umeko  ·  正在操作";
        if (caption != text) { caption = text; strip.Invalidate(); }
        var after = new IntPtr(-1); // HWND_TOPMOST
        if (background)
        {
            after = GetWindow(tracked, 3); // GW_HWNDPREV
            while (after != IntPtr.Zero && Control.FromHandle(after) is Panel)
                after = GetWindow(after, 3);
        }
        foreach (var edge in rim) Place(edge, after);
        Place(cursor, after);
    }
    private static void Place(Panel panel, IntPtr after)
    {
        if (panel.TopMost == background) panel.TopMost = !background;
        if (background) SetWindowPos(panel.Handle, after, 0,0,0,0, 0x13); // no activate/move/size
    }
    private static Rectangle box;
    private static Point position;
    private static bool hasPosition, clickReady;
    private static System.Windows.Forms.Timer feedback;
    [DllImport("user32")] private static extern bool GetCursorPos(out Point point);
    private static long expires, pulse;
    private static readonly Stopwatch clock = Stopwatch.StartNew();
    private static volatile bool stopped;
    private static bool failed;
    private static readonly ManualResetEvent ready = new ManualResetEvent(false);
    private static Thread thread;
    internal static bool Stopped { get { return stopped; } }
    internal static void Check()
    {
        if (stopped) throw new Failure("denied", "Stopped. Reset this session.");
    }
    private static void Start()
    {
        if (thread == null)
        {
            thread = new Thread(Loop) { IsBackground = true };
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
        }
        if (!ready.WaitOne(2500) || failed || !thread.IsAlive)
            throw new Failure("indicator_failed", "Computer control indicator unavailable.");
        Check();
    }

    private static void Loop()
    {
        try
        {
            using (var stream = typeof(Indicator).Assembly.GetManifestResourceStream("Yanami.png"))
            using (var original = Image.FromStream(stream)) portrait = new Bitmap(original, 50, 50);
            strip = new Panel(true) { Size = new Size(240, 36), Cursor = Cursors.Hand };
            strip.MouseDown += delegate { stopped = true; Hide(); };
            strip.Paint += delegate(object s, PaintEventArgs e) {
                var g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (var brush = new SolidBrush(Color.FromArgb(23, 34, 71)))
                {
                    g.FillEllipse(brush, 0, 0, 36, 36);
                    g.FillEllipse(brush, 204, 0, 36, 36);
                    g.FillRectangle(brush, 18, 0, 204, 36);
                }
                using (var brush = new SolidBrush(Color.FromArgb(54, 68, 103))) g.FillRectangle(brush, 175, 5, 54, 26);
                TextRenderer.DrawText(g, caption, SystemFonts.MessageBoxFont, new Point(16, 9), Color.White);
                TextRenderer.DrawText(g, "停止", SystemFonts.MessageBoxFont, new Point(184, 9), Color.White);
            };
            cursor = new Panel(false) { Size = new Size(136, 136) };
            rim = new Panel[4];
            for (int i = 0; i < rim.Length; i++) rim[i] = new Panel(false);
            strip.CreateControl();
            using (feedback = new System.Windows.Forms.Timer { Interval = 16 })
            using (var timer = new System.Windows.Forms.Timer { Interval = 60 })
            {
                feedback.Tick += delegate {
                    if (pulse <= clock.ElapsedMilliseconds) ResetFeedback();
                    RefreshCursor();
                };
                timer.Tick += delegate {
                    if (!strip.Visible) return;
                    Rectangle rect;
                    if (clock.ElapsedMilliseconds >= expires) Hide();
                    else if (tracked != IntPtr.Zero)
                    {
                        if (!BoundsFor(tracked, out rect)) Hide();
                        else if (rect != box || background != (tracked != GetForegroundWindow()))
                        {
                            if (hasPosition) position.Offset(rect.X - box.X, rect.Y - box.Y);
                            Layout(rect, position);
                        }
                    }
                    if (strip.Visible && GetDpiForWindow(strip.Handle) != rimDpi) Layout(box, position);
                };
                timer.Start();
                // Create the marshaling handle before the first Invoke.
                if (strip.Handle != IntPtr.Zero) ready.Set();
                Application.Run();
            }
        }
        catch { failed = true; stopped = true; ready.Set(); }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Blend { public byte Op, Flags, Alpha, Format; }
    [DllImport("user32")] private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dstDC,
        ref Point dst, ref Size size, IntPtr srcDC, ref Point src, uint key, ref Blend blend, uint flags);
    [DllImport("gdi32")] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32")] private static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32")] private static extern bool DeleteDC(IntPtr dc);

    private static bool PresentLayer(Form panel, Bitmap frame, Point location)
    {
        var dc = CreateCompatibleDC(IntPtr.Zero);
        if (dc == IntPtr.Zero) return false;
        IntPtr bitmap = IntPtr.Zero, previous = IntPtr.Zero;
        try
        {
            bitmap = frame.GetHbitmap(Color.FromArgb(0));
            previous = SelectObject(dc, bitmap);
            if (previous == IntPtr.Zero) return false;
            var origin = Point.Empty;
            var size = frame.Size;
            var blend = new Blend { Alpha = 255, Format = 1 }; // AC_SRC_OVER, AC_SRC_ALPHA
            return UpdateLayeredWindow(panel.Handle, IntPtr.Zero, ref location, ref size,
                dc, ref origin, 0, ref blend, 2); // ULW_ALPHA
        }
        finally
        {
            if (previous != IntPtr.Zero) SelectObject(dc, previous);
            if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
            DeleteDC(dc);
        }
    }

    private static Point lastPortrait;
    private static int lastRadius;
    private static void ResetFeedback()
    {
        feedback.Stop();
        pulse = 0;
    }

    private static Point PortraitOffset(Rectangle bounds, Point p)
    {
        return new Point(p.X + 65 > bounds.Right ? 3 : 82, p.Y + 65 > bounds.Bottom ? 3 : 82);
    }

    private static void RefreshCursor()
    {
        var display = Screen.FromPoint(position).Bounds;
        var offset = PortraitOffset(display, position);
        long remaining = pulse - clock.ElapsedMilliseconds;
        int radius = remaining > 0 ? (SystemInformation.IsMenuAnimationEnabled ? 33 - (int)remaining / 15 : 9) : 0;
        // Windows retains the layer during ordinary motion. Redraw only when
        // the artwork changes, or before showing a previously hidden cursor.
        if (cursor.Visible && lastPortrait == offset && lastRadius == radius) return;
        using (var frame = new Bitmap(cursor.Width, cursor.Height, PixelFormat.Format32bppPArgb))
        {
            using (var g = Graphics.FromImage(frame)) PaintCursor(g, offset, radius);
            if (!PresentLayer(cursor, frame, cursor.Location)) { stopped = true; Hide(); return; }
        }
        lastPortrait = offset;
        lastRadius = radius;
    }

    private static void PaintCursor(Graphics g, Point offset, int radius)
    {
        g.Clear(Color.Transparent);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        if (radius > 0)
        {
            int alpha = Math.Min(230, (34-radius)*10);
            var circle = new Rectangle(68-radius, 68-radius, radius*2, radius*2);
            using (var halo = new Pen(Color.FromArgb(alpha/2, Color.White), 5))
            using (var ring = new Pen(Color.FromArgb(alpha, 48, 120, 255), 3))
            {
                g.DrawEllipse(halo, circle);
                g.DrawEllipse(ring, circle);
            }
        }
        g.DrawImageUnscaled(portrait, offset);
        using (var arrow = new GraphicsPath())
        using (var pen = new Pen(Color.White, 1.6f))
        {
            arrow.AddBezier(68,68,70,66,72,66,75,67);
            arrow.AddLine(75,67,87,71);
            arrow.AddBezier(87,71,92,73,92,79,87,80);
            arrow.AddBezier(87,80,82,81,81,82,80,87);
            arrow.AddBezier(80,87,79,92,73,92,71,87);
            arrow.AddLine(71,87,67,75);
            arrow.AddBezier(67,75,66,72,66,70,68,68);
            // Flip the arrow about its hotspot, never the portrait itself.
            bool left = offset.X < 68, above = offset.Y < 68;
            using (var transform = new Matrix(left ? -1 : 1, 0, 0, above ? -1 : 1,
                left ? 136 : 0, above ? 136 : 0)) arrow.Transform(transform);
            g.FillPath(Brushes.Black, arrow);
            g.DrawPath(pen, arrow);
        }
    }

    private static bool BoundsFor(IntPtr hwnd, out Rectangle rect)
    {
        Bounds b;
        rect = Rectangle.Empty;
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || !GetWindowRect(hwnd, out b)) return false;
        rect = Rectangle.Intersect(Rectangle.FromLTRB(b.L,b.T,b.R,b.B), SystemInformation.VirtualScreen);
        return rect.Width > 4 && rect.Height > 4;
    }
    // Keep PID momentum, but clip the displayed hotspot during overshoot.
    private static Point VisiblePoint(Rectangle area, Point p)
    {
        return new Point(Math.Max(area.Left, Math.Min(area.Right-1, p.X)),
            Math.Max(area.Top, Math.Min(area.Bottom-1, p.Y)));
    }

    private static void Move(Point p)
    {
        position = p;
        cursor.Location = new Point(p.X - 68, p.Y - 68);
        RefreshCursor();
    }
    private static Rectangle[] RimBounds(Rectangle rect, int dpi)
    {
        // The horizontal strips own all four corners. Never blend two layers
        // over the same pixel, and leave the middle of even a small target clear.
        int depth = Math.Max(1, Math.Min((20 * dpi + 48) / 96, Math.Min(rect.Width, rect.Height) / 6));
        return new[] {
            new Rectangle(rect.Left, rect.Top, rect.Width, depth),
            new Rectangle(rect.Left, rect.Bottom-depth, rect.Width, depth),
            new Rectangle(rect.Left, rect.Top+depth, depth, rect.Height-2*depth),
            new Rectangle(rect.Right-depth, rect.Top+depth, depth, rect.Height-2*depth)
        };
    }

    private static void PaintRim(Graphics g, Rectangle rect, Rectangle edge, int depth)
    {
        // Draw the same concentric outlines clipped to each narrow surface.
        // Keep a crisp 3 DIP edge, then taper the remaining 17 DIP inward.
        int core = Math.Max(1, (depth * 3 + 10) / 20);
        rect.Offset(-edge.X, -edge.Y);
        for (int i = 0; i < depth; i++)
        {
            double t = (double)(depth - i) / Math.Max(1, depth - core);
            int alpha = i < core ? 238 : (int)Math.Round(154 * t * t);
            using (var pen = new Pen(Color.FromArgb(alpha, 64, 130, 255)))
                g.DrawRectangle(pen, rect.Left, rect.Top, rect.Width-1, rect.Height-1);
            rect.Inflate(-1, -1);
        }
    }

    private static bool LayoutRim(Rectangle rect)
    {
        // The strip is on the chosen monitor and is per-monitor aware, even
        // when the application being controlled is DPI-unaware.
        rimDpi = GetDpiForWindow(strip.Handle);
        var bounds = RimBounds(rect, rimDpi);
        for (int i = 0; i < rim.Length; i++)
        {
            var edge = rim[i];
            var r = bounds[i];
            // WinForms clamps a one-pixel edge to two pixels. Use the native
            // bounds for these layers and reuse the surface on pure moves.
            Bounds b;
            if (edge.Visible && GetWindowRect(edge.Handle, out b) && b.R-b.L == r.Width && b.B-b.T == r.Height)
            {
                // SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
                if ((b.L != r.Left || b.T != r.Top) &&
                    !SetWindowPos(edge.Handle, IntPtr.Zero, r.X, r.Y, 0, 0, 0x15)) return false;
                continue;
            }
            using (var frame = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppPArgb))
            {
                using (var g = Graphics.FromImage(frame)) PaintRim(g, rect, r, bounds[0].Height);
                if (!PresentLayer(edge, frame, r.Location)) return false;
            }
            if (!edge.Visible) edge.Show();
        }
        return true;
    }

    private static void Layout(Rectangle rect, Point avoid)
    {
        box = rect;
        var area = Screen.FromRectangle(rect).WorkingArea;
        int x = Math.Max(area.Left, Math.Min(area.Right-strip.Width, rect.Left + (rect.Width-strip.Width)/2));
        int y = Math.Max(area.Top+4, rect.Top-strip.Height-4);
        var proposed = new Rectangle(x,y,strip.Width,strip.Height);
        proposed.Inflate(10,10);
        if (proposed.Contains(avoid)) y = area.Bottom-strip.Height-4;
        strip.Location = new Point(x, y);
        if (!LayoutRim(rect)) { stopped = true; Hide(); return; }
        if (hasPosition && rect.Contains(position))
        {
            Move(position);
            if (stopped) return;
            if (!cursor.Visible) cursor.Show();
        }
        else
        {
            ResetFeedback();
            cursor.Hide();
        }
        if (!strip.Visible) strip.Show();
        Stack();
    }
    private static void Hide()
    {
        tracked = IntPtr.Zero;
        strip.Hide();
        cursor.Hide();
        foreach (var edge in rim) edge.Hide();
        ResetFeedback();
        hasPosition = clickReady = false;
    }
    internal static void End()
    {
        if (strip != null && thread.IsAlive && !failed) strip.Invoke((Action)Hide);
    }
    internal static void Click()
    {
        if (strip != null && !stopped) strip.Invoke((Action)delegate {
            if (!clickReady || !cursor.Visible) return;
            clickReady = false;
            pulse = clock.ElapsedMilliseconds + 360;
            feedback.Start();
            RefreshCursor();
        });
    }
    internal static void Show(IntPtr hwnd, Rectangle area, Point? point)
    {
        Start();
        Point from = Point.Empty;
        bool visible = false;
        strip.Invoke((Action)delegate {
            if (hwnd != IntPtr.Zero && !BoundsFor(hwnd, out area)) { Hide(); return; }
            clickReady = false;
            if (tracked == hwnd && hwnd != IntPtr.Zero && hasPosition)
                position.Offset(area.X - box.X, area.Y - box.Y);
            if (point.HasValue || tracked != hwnd) ResetFeedback();
            // A capture or tree read has no hotspot. Keep the last real one if
            // in view. Never reposition the user's mouse to seed a movement.
            if (point.HasValue && !area.Contains(point.Value))
                hasPosition = false;
            else if (point.HasValue && (!hasPosition || !area.Contains(position)))
            {
                Point source;
                position = GetCursorPos(out source) && area.Contains(source) ? source : point.Value;
                hasPosition = true;
            }
            tracked = hwnd;
            expires = clock.ElapsedMilliseconds + 60000;
            from = position;
            Layout(area, point ?? position);
            visible = cursor.Visible;
        });
        Check();
        if (!point.HasValue || !visible) return;
        // Same fixed-step PID, decay and limits as macOS Indicator.swift.
        var goal = point.Value;
        double dx = goal.X - from.X, dy = goal.Y - from.Y;
        double d = Math.Sqrt(dx*dx + dy*dy), pos = 0, v = 0, sum = 0;
        int steps = 0;
        var elapsed = Stopwatch.StartNew();
        var previous = from;
        bool animate = SystemInformation.IsMenuAnimationEnabled;
        while (animate && elapsed.ElapsedMilliseconds < 2500 && (Math.Abs(d-pos) >= 2.8 || Math.Abs(v) >= 18))
        {
            Check();
            int n = (int)(elapsed.Elapsed.TotalSeconds*240);
            while (steps < n)
            {
                double error = d - pos;
                sum = Clamp(sum + error/240,60)*Math.Exp(-3.0/240);
                v = Clamp(v + Clamp(280*error + 60*sum - 20*v,30000)/240,1800);
                pos += v/240;
                steps++;
            }
            var p = VisiblePoint(area, new Point(from.X + (int)Math.Round(dx*pos/d),
                from.Y + (int)Math.Round(dy*pos/d)));
            if (p != previous)
            {
                strip.Invoke((Action)delegate { if (strip.Visible) Move(p); });
                previous = p;
            }
            Thread.Sleep(8);
        }
        Check();
        strip.Invoke((Action)delegate {
            if (!strip.Visible) return;
            Move(goal);
            clickReady = cursor.Visible;
        });
        Check();
    }
    private static double Clamp(double n, double bound) { return Math.Min(bound, Math.Max(-bound,n)); }
}
