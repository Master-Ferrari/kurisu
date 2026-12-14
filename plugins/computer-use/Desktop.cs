using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

using Args = System.Collections.Generic.Dictionary<string, object>;

class Frame {
    public readonly string Id = Guid.NewGuid().ToString("N");
    public readonly Rectangle Area;
    public readonly Size Size;
    public readonly Size ScreenSize;
    public readonly IntPtr Focus;
    public readonly uint LastInput;
    public readonly int Generation;
    public readonly Stopwatch Age = Stopwatch.StartNew();

    public Frame(Rectangle area, Size screen, IntPtr focus, uint lastInput, int generation) {
        Area = area;
        ScreenSize = screen;
        Focus = focus;
        LastInput = lastInput;
        Generation = generation;
        double scale = Math.Min(1, Math.Min(1600.0 / area.Width, 1200.0 / area.Height));
        Size = new Size(Math.Max(1, (int)Math.Round(area.Width * scale)),
            Math.Max(1, (int)Math.Round(area.Height * scale)));
    }
    static int Map(int position, int source, int target) {
        if (position < 0 || position >= source) throw new Exception("точка за границей снимка");
        return (int)((position + 0.5) * target / source);
    }
    public Point PointAt(int x, int y) {
        return new Point(Area.X + Map(x, Size.Width, Area.Width), Area.Y + Map(y, Size.Height, Area.Height));
    }
    public Rectangle Crop(int x, int y, int w, int h) {
        if (x < 0 || y < 0 || w < 1 || h < 1 || w > Size.Width - x || h > Size.Height - y)
            throw new Exception("область за границей снимка");
        return Rectangle.FromLTRB(Area.X + x * Area.Width / Size.Width, Area.Y + y * Area.Height / Size.Height,
            Area.X + (x+w) * Area.Width / Size.Width, Area.Y + (y+h) * Area.Height / Size.Height);
    }
    public string Encode(Bitmap raw) {
        using (var image = new Bitmap(Size.Width, Size.Height, PixelFormat.Format24bppRgb))
        using (var g = Graphics.FromImage(image))
        using (var options = new EncoderParameters(1)) {
            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            g.DrawImage(raw, new Rectangle(Point.Empty, Size));
            var codec = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");
            foreach (long quality in new long[] {88, 68, 45, 24, 10}) {
                using (var stream = new MemoryStream())
                using (var option = new EncoderParameter(Encoder.Quality, quality)) {
                    options.Param[0] = option;
                    image.Save(stream, codec, options);
                    if (stream.Length <= 720000) return Convert.ToBase64String(stream.ToArray());
                }
            }
        }
        throw new Exception("кадр слишком большой");
    }
}

class Desktop {
    [StructLayout(LayoutKind.Sequential)] struct InputTime { public uint size, time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref InputTime value);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr handle, out Bounds bounds);
    struct Bounds { public int left, top, right, bottom; }
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h,
        IntPtr source, int left, int top, uint operation);

    // Include layered windows so the image reflects what is actually above the click target.
    static void Capture(Bitmap raw, Rectangle area) {
        IntPtr screen = GetDC(IntPtr.Zero);
        if (screen == IntPtr.Zero) throw new Exception("экран недоступен");
        try {
            using (var g = Graphics.FromImage(raw)) {
                IntPtr target = g.GetHdc();
                try {
                    const uint SRCCOPY = 0x00CC0020, CAPTUREBLT = 0x40000000;
                    if (!BitBlt(target,0,0,area.Width,area.Height,screen,area.X,area.Y,SRCCOPY | CAPTUREBLT))
                        throw new Exception("не удалось получить снимок");
                } finally { g.ReleaseHdc(target); }
            }
        } finally { ReleaseDC(IntPtr.Zero,screen); }
    }

    static uint Timestamp() {
        var info = new InputTime { size = 8 };
        if (!GetLastInputInfo(ref info)) throw new Exception("ввод недоступен");
        return info.time;
    }
    static Size Resolution() { return new Size(GetSystemMetrics(0), GetSystemMetrics(1)); }
    readonly Session session;
    Frame last;
    public Desktop(Session grant) { session = grant; }

    public object Run(string method, Args a) {
        bool read = method == "screenshot" || method == "zoom";
        session.Check(read ? 1 : 2);
        int generation = session.Generation;
        Size size = Resolution();
        Rectangle area = new Rectangle(Point.Empty, size);
        Frame previous = last;
        last = null;

        if (method != "screenshot") {
            if (previous == null || (string)a["frame"] != previous.Id || previous.Generation != generation ||
                previous.Age.Elapsed.TotalSeconds > 60 || size != previous.ScreenSize ||
                previous.Focus != GetForegroundWindow() || previous.LastInput != Timestamp())
                throw new Exception("кадр устарел или был ручной ввод. запроси screenshot");
            if (method == "zoom") {
                area = previous.Crop((int)a["x"], (int)a["y"], (int)a["width"], (int)a["height"]);
            } else {
                if (method == "type_text" || method == "hotkey") {
                    Bounds b;
                    if (!GetWindowRect(previous.Focus, out b) ||
                        !area.IntersectsWith(Rectangle.FromLTRB(b.left,b.top,b.right,b.bottom)))
                        throw new Exception("активное окно вне основного экрана");
                }
                new Input(session, generation).Execute(method, previous, a);
                Thread.Sleep(240);
            }
        }

        session.CheckGeneration(generation, 1);
        var next = new Frame(area, size, GetForegroundWindow(), Timestamp(), generation);
        Point cursor = Cursor.Position;
        string jpeg;
        using (var raw = new Bitmap(area.Width, area.Height, PixelFormat.Format24bppRgb)) {
            Capture(raw, area);
            jpeg = next.Encode(raw);
        }
        session.CheckGeneration(generation, 1);
        last = next;
        return new { frame = next.Id, width = next.Size.Width, height = next.Size.Height,
            cursor = area.Contains(cursor) ? new { x = (cursor.X-area.X)*next.Size.Width/area.Width,
                y = (cursor.Y-area.Y)*next.Size.Height/area.Height } : null, jpeg };
    }
}
