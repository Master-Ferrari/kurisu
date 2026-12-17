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
    public readonly Layout Layout;
    public readonly int Monitor;
    public readonly WindowTarget Window;
    public readonly Rectangle Source;
    public readonly IntPtr Focus;
    public readonly uint LastInput;
    public readonly int Generation;
    public readonly Stopwatch Age = Stopwatch.StartNew();

    public Frame(Rectangle area, Layout layout, IntPtr focus, uint lastInput, int generation,
        int monitor = 1, WindowTarget window = null, Rectangle? source = null) {
        Area = area;
        Layout = layout;
        Monitor = monitor;
        Window = window;
        Source = source ?? area;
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
    public void CheckPoint(Point p) {
        if (!Layout.Contains(p)) throw new Exception("точка между мониторами");
        if (Window != null) Window.CheckPoint(p);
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
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h,
        IntPtr source, int left, int top, uint operation);

    // Include layered windows so the image reflects what is actually above the click target.
    internal static void Capture(Bitmap raw, Rectangle area, Layout layout) {
        IntPtr screen = GetDC(IntPtr.Zero);
        if (screen == IntPtr.Zero) throw new Exception("экран недоступен");
        try {
            using (var g = Graphics.FromImage(raw)) {
                IntPtr target = g.GetHdc();
                try {
                    const uint SRCCOPY = 0x00CC0020, CAPTUREBLT = 0x40000000;
                    foreach (var monitor in layout.Areas) {
                        var part = Rectangle.Intersect(monitor, area);
                        if (part.Width <= 0 || part.Height <= 0) continue;
                        if (!BitBlt(target,part.X-area.X,part.Y-area.Y,part.Width,part.Height,
                            screen,part.X,part.Y,SRCCOPY | CAPTUREBLT))
                            throw new Exception("не удалось получить снимок");
                    }
                } finally { g.ReleaseHdc(target); }
            }
        } finally { ReleaseDC(IntPtr.Zero,screen); }
    }

    static uint Timestamp() {
        var info = new InputTime { size = 8 };
        if (!GetLastInputInfo(ref info)) throw new Exception("ввод недоступен");
        return info.time;
    }
    readonly Session session;
    readonly System.Collections.Generic.Dictionary<string,WindowTarget> windows =
        new System.Collections.Generic.Dictionary<string,WindowTarget>();
    int windowGeneration;
    Frame last;
    readonly FlameOverlay overlay;
    public Desktop(Session grant, FlameOverlay effect) { session = grant; overlay = effect; }

    static void Limit(Rectangle r) {
        if (r.Width < 1 || r.Height < 1 || r.Width > 32767 || r.Height > 32767 ||
            (long)r.Width*r.Height > 64000000) throw new Exception("слишком большая область снимка");
    }
    public object Run(string method, Args a) {
        bool read = method == "screenshot" || method == "zoom" || method == "windows" ||
            method == "window_screenshot" || method == "monitors";
        int generation = session.Generation;
        session.CheckGeneration(generation,read ? 1 : 2);
        Layout layout = Layout.Current();
        if (method == "monitors") return layout.Describe();
        if (method == "windows") {
            windowGeneration = generation;
            var rows = WindowTarget.List(layout,GetForegroundWindow(),windows);
            session.CheckGeneration(generation,1);
            return rows;
        }

        int monitor = 1;
        WindowTarget window = null;
        Frame previous = last;
        last = null;
        if (method == "screenshot") {
            if (a.ContainsKey("monitor")) monitor = (int)a["monitor"];
        } else if (method == "window_screenshot") {
            if (windowGeneration != generation || !windows.TryGetValue((string)a["window"],out window))
                throw new Exception("запроси список windows ещё раз");
        } else {
            if (previous == null || (string)a["frame"] != previous.Id || previous.Generation != generation ||
                previous.Age.Elapsed.TotalSeconds > 60 || layout.Signature != previous.Layout.Signature ||
                previous.Focus != GetForegroundWindow() || previous.LastInput != Timestamp())
                throw new Exception("кадр устарел или был ручной ввод. запроси новый снимок");
            monitor = previous.Monitor;
            window = previous.Window;
            if (window != null && window.Check() != previous.Source)
                throw new Exception("окно переместилось. запроси новый снимок");
            if (method == "move_window") {
                if (window == null) throw new Exception("сначала запроси window_screenshot");
                window.Transfer(layout,(int)a["monitor"],() => session.CheckGeneration(generation,2));
                Thread.Sleep(240);
            } else if (method != "zoom") {
                if (method == "type_text" || method == "hotkey") {
                    if (window != null ? previous.Focus != window.Handle :
                        !previous.Source.IntersectsWith(WindowTarget.Bounds(previous.Focus)))
                        throw new Exception("нужно активировать окно на выбранном экране");
                }
                new Input(session,generation).Execute(method,previous,a);
                Thread.Sleep(240);
            }
        }

        session.CheckGeneration(generation,1);
        Rectangle source = window == null ? layout.Select(monitor) : window.Check();
        if (window != null) monitor = layout.Number(source);
        Rectangle area = method == "zoom"
            ? previous.Crop((int)a["x"],(int)a["y"],(int)a["width"],(int)a["height"]) : source;
        Limit(source);
        Limit(area);
        if (window == null && !layout.Areas.Any(m => m.IntersectsWith(area)))
            throw new Exception("область между мониторами");
        var next = new Frame(area,layout,GetForegroundWindow(),Timestamp(),generation,monitor,window,source);
        Point cursor = Cursor.Position;
        bool pointer = !read && a.ContainsKey("x") && a.ContainsKey("y");
        Rectangle display = window!=null || monitor==0 ? SystemInformation.VirtualScreen : source;
        string jpeg;
        using (var raw = new Bitmap(area.Width,area.Height,PixelFormat.Format24bppRgb)) {
            overlay.AroundCapture(() => {
                session.CheckGeneration(generation,1);
                if (window == null) Capture(raw,area,layout);
                else window.Capture(raw,area,source);
            }, generation, display, () => window != null ? window.Handle :
                WindowTarget.ForCapture(area,next.Focus,pointer ? (Point?)cursor : null));
            jpeg = next.Encode(raw);
        }
        session.CheckGeneration(generation,1);
        last = next;
        return new { frame = next.Id, width = next.Size.Width, height = next.Size.Height,
            monitor, window = window == null ? null : window.Id, active = window != null && window.Handle == next.Focus,
            origin = new { x = area.X, y = area.Y }, physicalWidth = area.Width, physicalHeight = area.Height,
            cursor = area.Contains(cursor) ? new { x = (cursor.X-area.X)*next.Size.Width/area.Width,
                y = (cursor.Y-area.Y)*next.Size.Height/area.Height } : null, jpeg };
    }
}
