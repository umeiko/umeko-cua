using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using Params = System.Collections.Generic.Dictionary<string, object>;

internal static partial class Program
{
    // A numbered observation is still a window capture. Never sample the
    // desktop to resolve controls, including when another window covers it.
    private static Params ReadScreen(Target target, Params p)
    {
        int scale = p.ContainsKey("scale") ? Number(p,"scale") : 1;
        if (scale < 1 || scale > 4)
            throw new Failure("invalid_params","Use an integer scale between 1 and 4.");
        snapshot = null;
        var source = Screenshot(target,p);
        var image = frame;
        frame = null;
        var region = image.Region;
        int width = region.Width * scale, height = region.Height * scale;
        if (width > 32767 || height > 32767 || (long)width*height > 12000000)
            throw new Failure("image_too_large","Zoom a smaller region, up to 12 megapixels.");

        var origin = new Point { X = region.X, Y = region.Y };
        if (!ClientToScreen(target.Hwnd,ref origin)) throw StaleFrame();
        Snapshot access = null;
        try
        {
            Tree(target);
            access = snapshot;
        }
        catch (Failure e) { if (e.Code != "tree_unavailable") throw; }
        catch (COMException) { }
        catch (ElementNotAvailableException) { }
        catch (InvalidOperationException) { }
        catch (UnauthorizedAccessException) { }
        snapshot = null;
        // Preserve the image when a canvas exposes no UIA controls. The opaque
        // token still participates in invalidation but authorizes no actions.
        if (access == null) access = new Snapshot { Owner=target, Truncated=true };
        var labels = new List<object>();
        using (var input = new MemoryStream(image.Preview,false))
        using (var raw = new Bitmap(input))
        using (var output = new Bitmap(width,height,PixelFormat.Format24bppRgb))
        using (var stream = new MemoryStream())
        {
            using (var g = Graphics.FromImage(output))
            {
                // Repeat pixels exactly so local image coordinates map back by
                // integer division. Draw badges separately at a legible size.
                g.InterpolationMode = InterpolationMode.NearestNeighbor;
                g.PixelOffsetMode = PixelOffsetMode.Half;
                g.DrawImage(raw,new Rectangle(0,0,width,height),0,0,raw.Width,raw.Height,GraphicsUnit.Pixel);
                g.PixelOffsetMode = PixelOffsetMode.Default;
                DrawLabels(g,access,origin,region.Size,scale,labels,
                    Granted(p,"screenControl") && Granted(p,"continuousActivity") && GetForegroundWindow()==target.Hwnd);
            }
            output.Save(stream,ImageFormat.Png);
            if ((stream.Length+2)/3*4 > 10*1024*1024)
                throw new Failure("image_too_large","Use win.readScreen({region:{x,y,width,height}}) with a smaller region.");
            source["data"] = Convert.ToBase64String(stream.GetBuffer(),0,(int)stream.Length);
        }
        target.Check();
        image.Check(target);
        var now = new Point { X=region.X, Y=region.Y };
        if (!ClientToScreen(target.Hwnd,ref now) || now.X != origin.X || now.Y != origin.Y) throw StaleFrame();
        source["width"] = width;
        source["height"] = height;
        source["scale"] = scale;
        source["region"] = new { x=region.X,y=region.Y,width=region.Width,height=region.Height };
        source["labels"] = labels;
        source["truncated"] = access.Truncated;
        source["snapshotId"] = access.Id;
        snapshot = access;
        // Keep the unmarked native-resolution PNG for subsequent pixel checks.
        image.Scale = scale;
        image.NumberedControls = access;
        frame = image;
        return source;
    }

    private static void DrawLabels(Graphics g, Snapshot access, Point origin, Size size,
        int scale, List<object> labels, bool canFocus)
    {
        var canvas = new Rectangle(0,0,size.Width*scale,size.Height*scale);
        var used = new List<Rectangle>();
        using (var font = new Font("Segoe UI",12,FontStyle.Bold,GraphicsUnit.Pixel))
        using (var fill = new SolidBrush(Color.FromArgb(21,59,162)))
        using (var text = new StringFormat { Alignment=StringAlignment.Center,
            LineAlignment=StringAlignment.Center, FormatFlags=StringFormatFlags.NoWrap })
        {
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
            foreach (Params row in access.Rows)
            {
                if (labels.Count == 64) { access.Truncated = true; break; }
                string id = (string)row["id"];
                var item = access.Items[id];
                if (item.CachedIsPassword != 0 || item.CachedIsEnabled == 0 || item.CachedIsOffscreen != 0) continue;
                var click = ClickPattern(item);
                if (click == null || (click == "focusEdit" && !canFocus)) continue;
                var r = item.CachedBoundingRectangle;
                // Bounds are physical screen pixels. Restrict the controls
                // disclosed by a crop to those fully contained in its pixels.
                if (r.left < origin.X || r.top < origin.Y || r.right > origin.X + size.Width ||
                    r.bottom > origin.Y + size.Height || r.left >= r.right || r.top >= r.bottom) continue;
                var box = Rectangle.FromLTRB((r.left-origin.X)*scale,(r.top-origin.Y)*scale,
                    (r.right-origin.X)*scale,(r.bottom-origin.Y)*scale);
                int number = labels.Count+1;
                var badge = PlaceBadge(box,canvas,used,number < 10 ? 16 : 22);
                if (badge.IsEmpty) { access.Truncated = true; continue; }
                g.FillRectangle(fill,badge);
                g.DrawRectangle(Pens.White,badge.X,badge.Y,badge.Width-1,badge.Height-1);
                g.DrawString(number.ToString(),font,Brushes.White,badge,text);
                used.Add(Rectangle.Inflate(badge,1,1));
                var point = new[] { box.X+box.Width/2,box.Y+box.Height/2 };
                labels.Add(new { number,id,text=(string)row["name"],role=(string)row["role"],point });
            }
        }
    }

    // Prefer the upper-left corner of a control. Keep the number attached
    // to that control and leave the middle of the text and click point free.
    private static Rectangle PlaceBadge(Rectangle box, Rectangle canvas, List<Rectangle> used, int width)
    {
        const int height = 17;
        if (width > canvas.Width || height > canvas.Height) return Rectangle.Empty;
        int[] xs = {box.Left-width/2,box.Right-width/2,box.Left,box.Right-width};
        int[] ys = {box.Top-height/2,box.Bottom-height/2};
        foreach (var y in ys)
        foreach (var x in xs)
        {
            var badge = new Rectangle(Math.Max(0,Math.Min(canvas.Width-width,x)),
                Math.Max(0,Math.Min(canvas.Height-height,y)),width,height);
            if (badge.IntersectsWith(box) && !used.Exists(badge.IntersectsWith)) return badge;
        }
        return Rectangle.Empty;
    }
}
