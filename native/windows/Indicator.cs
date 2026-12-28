using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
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
            DoubleBuffered = true;
            BackColor = TransparencyKey = Color.Fuchsia;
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
            cursor.Paint += PaintCursor;
            rim = new Panel[4];
            for (int i = 0; i < rim.Length; i++) rim[i] = new Panel(false) { BackColor = Color.FromArgb(64, 130, 255) };
            strip.CreateControl();
            using (var timer = new System.Windows.Forms.Timer { Interval = 60 })
            {
                timer.Tick += delegate {
                    if (!strip.Visible) return;
                    Rectangle rect;
                    if (clock.ElapsedMilliseconds >= expires) Hide();
                    else if (tracked != IntPtr.Zero)
                    {
                        if (!BoundsFor(tracked, out rect)) Hide();
                        else if (rect != box || background != (tracked != GetForegroundWindow()))
                        {
                            position.Offset(rect.X - box.X, rect.Y - box.Y);
                            Layout(rect, position);
                        }
                    }
                    if (pulse != 0)
                    {
                        if (pulse <= clock.ElapsedMilliseconds) pulse = 0;
                        cursor.Invalidate();
                    }
                };
                timer.Start();
                // Create the marshaling handle before the first Invoke.
                if (strip.Handle != IntPtr.Zero) ready.Set();
                Application.Run();
            }
        }
        catch { failed = true; stopped = true; ready.Set(); }
    }

    private static void PaintCursor(object sender, PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        if (pulse > clock.ElapsedMilliseconds)
        {
            int r = 26 - (int)(pulse - clock.ElapsedMilliseconds) / 15;
            using (var pen = new Pen(Color.HotPink, 3)) g.DrawEllipse(pen, 68-r, 68-r, r*2, r*2);
        }
        var display = Screen.FromPoint(position).Bounds;
        g.DrawImageUnscaled(portrait, position.X + 65 > display.Right ? 3 : 82, position.Y + 65 > display.Bottom ? 3 : 82);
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
    private static void Move(Point p)
    {
        position = p;
        cursor.Location = new Point(p.X - 68, p.Y - 68);
        cursor.Invalidate();
    }
    private static void Layout(Rectangle rect, Point avoid)
    {
        box = rect;
        rim[0].SetBounds(rect.Left, rect.Top, rect.Width, 3);
        rim[1].SetBounds(rect.Left, rect.Bottom-3, rect.Width, 3);
        rim[2].SetBounds(rect.Left, rect.Top, 3, rect.Height);
        rim[3].SetBounds(rect.Right-3, rect.Top, 3, rect.Height);
        foreach (var edge in rim) if (!edge.Visible) edge.Show();
        var area = Screen.FromRectangle(rect).WorkingArea;
        int x = Math.Max(area.Left, Math.Min(area.Right-strip.Width, rect.Left + (rect.Width-strip.Width)/2));
        int y = Math.Max(area.Top+4, rect.Top-strip.Height-4);
        var proposed = new Rectangle(x,y,strip.Width,strip.Height);
        proposed.Inflate(10,10);
        if (proposed.Contains(avoid)) y = area.Bottom-strip.Height-4;
        strip.Location = new Point(x, y);
        Move(position);
        if (!cursor.Visible) cursor.Show();
        if (!strip.Visible) strip.Show();
        Stack();
    }
    private static void Hide()
    {
        tracked = IntPtr.Zero;
        strip.Hide();
        cursor.Hide();
        foreach (var edge in rim) edge.Hide();
        pulse = 0;
    }
    internal static void End()
    {
        if (strip != null && thread.IsAlive && !failed) strip.Invoke((Action)Hide);
    }
    internal static void Click()
    {
        if (strip != null && !stopped) strip.Invoke((Action)delegate { pulse = clock.ElapsedMilliseconds + 270; cursor.Invalidate(); });
    }
    internal static void Show(IntPtr hwnd, Rectangle area, Point? point)
    {
        Start();
        Point from = Point.Empty;
        bool visible = false;
        strip.Invoke((Action)delegate {
            if (hwnd != IntPtr.Zero && !BoundsFor(hwnd, out area)) { Hide(); return; }
            if (!strip.Visible || tracked != hwnd || !area.Contains(position))
                position = new Point(area.Left + Math.Min(32,area.Width/2), area.Top + Math.Min(58,area.Height/2));
            tracked = hwnd;
            expires = clock.ElapsedMilliseconds + 60000;
            from = position;
            Layout(area, point ?? position);
            visible = true;
        });
        if (!point.HasValue || !visible) return;
        // Same fixed-step PID, decay and limits as macOS Indicator.swift.
        var goal = point.Value;
        double dx = goal.X - from.X, dy = goal.Y - from.Y;
        double d = Math.Sqrt(dx*dx + dy*dy), pos = 0, v = 0, sum = 0;
        int steps = 0;
        var elapsed = Stopwatch.StartNew();
        while (elapsed.ElapsedMilliseconds < 2500 && (Math.Abs(d-pos) >= 2.8 || Math.Abs(v) >= 18) && SystemInformation.IsMenuAnimationEnabled)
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
            var p = new Point(from.X + (int)Math.Round(dx*pos/d), from.Y + (int)Math.Round(dy*pos/d));
            strip.Invoke((Action)delegate { if (strip.Visible) Move(p); });
            Thread.Sleep(15);
        }
        Check();
        strip.Invoke((Action)delegate { if (strip.Visible) Move(goal); });
    }
    private static double Clamp(double n, double bound) { return Math.Min(bound, Math.Max(-bound,n)); }
}
