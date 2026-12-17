using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

class Layout {
    public readonly Rectangle[] Areas;
    public readonly Rectangle[] Work;
    public readonly string Signature;
    public static Layout Current() {
        var screens = Screen.AllScreens.OrderByDescending(s => s.Primary).ThenBy(s => s.DeviceName).ToArray();
        return new Layout(screens.Select(s => s.Bounds).ToArray(), screens.Select(s => s.WorkingArea).ToArray());
    }
    public Layout(Rectangle[] areas, Rectangle[] work) {
        Areas = areas;
        Work = work;
        Signature = String.Join(";", areas.Select(r => r.ToString()));
    }
    public Rectangle Select(int monitor) {
        if (monitor == 0 && Areas.Length > 1) return Areas.Aggregate(Rectangle.Union);
        if (monitor < 1 || monitor > Areas.Length) throw new Exception("нет такого монитора");
        return Areas[monitor-1];
    }
    public bool Contains(Point point) { return Areas.Any(r => r.Contains(point)); }
    public int Number(Rectangle window) {
        return Enumerable.Range(0, Areas.Length).OrderByDescending(i => {
            Rectangle part = Rectangle.Intersect(Areas[i], window);
            return part.Width * part.Height;
        }).First() + 1;
    }
    public object Describe() {
        return Areas.Select((r,i) => new { monitor = i+1, primary = i==0, x=r.X, y=r.Y,
            width=r.Width, height=r.Height }).ToArray();
    }
}

class WindowTarget {
    delegate bool Visitor(IntPtr h, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor cb, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder text, int count);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect rect);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, int flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int command);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
    struct Rect { public int left, top, right, bottom; }
    public static Rectangle Bounds(IntPtr h) {
        Rect r;
        if (!GetWindowRect(h, out r)) throw new Exception("окно недоступно");
        return Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom);
    }
    public readonly string Id = Guid.NewGuid().ToString("N");
    public readonly IntPtr Handle;
    readonly uint process;
    public WindowTarget(IntPtr h) {
        Handle = h;
        GetWindowThreadProcessId(h, out process);
    }
    bool Visible() {
        int hidden;
        uint pid;
        return IsWindowVisible(Handle) && !IsIconic(Handle) && Handle != GetShellWindow() &&
            GetWindowThreadProcessId(Handle, out pid) != 0 && pid == process &&
            (DwmGetWindowAttribute(Handle,14,out hidden,4) != 0 || hidden == 0);
    }
    public Rectangle Check() {
        if (!Visible() || IsHungAppWindow(Handle)) throw new Exception("окно недоступно или свёрнуто");
        return Bounds(Handle);
    }
    // Resolve the feedback target while the overlay is hidden. The user may
    // keep Amadeus focused on another display throughout a capture.
    public static IntPtr ForCapture(Rectangle area, IntPtr focus, Point? action) {
        if (action.HasValue && area.Contains(action.Value)) {
            IntPtr hit = GetAncestor(WindowFromPoint(action.Value),2);
            if (hit!=IntPtr.Zero && new WindowTarget(hit).Visible()) return hit;
        }
        Rect rect;
        if (focus!=IntPtr.Zero && GetWindowRect(focus,out rect) && new WindowTarget(focus).Visible()) {
            Rectangle bounds=Rectangle.FromLTRB(rect.left,rect.top,rect.right,rect.bottom);
            Rectangle overlap=Rectangle.Intersect(area,bounds);
            // Ignore invisible resize margins of maximized windows on adjacent displays.
            if (overlap.Width>16 && overlap.Height>16) return focus;
        }
        IntPtr result=IntPtr.Zero;
        EnumWindows((h,unused) => {
            Rect r;
            if (!GetWindowRect(h,out r)) return true;
            Rectangle part=Rectangle.Intersect(area,Rectangle.FromLTRB(r.left,r.top,r.right,r.bottom));
            if (part.Width<32 || part.Height<32 || !new WindowTarget(h).Visible()) return true;
            var title = new StringBuilder(2);
            if (GetWindowText(h,title,title.Capacity)==0) return true;
            result=h;
            return false;
        },IntPtr.Zero);
        return result;
    }
    public static object List(Layout layout, IntPtr active, Dictionary<string,WindowTarget> targets) {
        var rows = new List<object>();
        targets.Clear();
        uint self = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
        EnumWindows((h, unused) => {
            var target = new WindowTarget(h);
            if (target.process == self || !target.Visible()) return true;
            var title = new StringBuilder(180);
            if (GetWindowText(h,title,title.Capacity) == 0) return true;
            Rect rect;
            if (!GetWindowRect(h,out rect)) return true;
            var r = Rectangle.FromLTRB(rect.left,rect.top,rect.right,rect.bottom);
            if (r.Width <= 0 || r.Height <= 0 || !layout.Areas.Any(m => m.IntersectsWith(r))) return true;
            targets.Add(target.Id,target);
            rows.Add(new { window = target.Id, title = title.ToString(), active = h == active,
                monitor = layout.Number(r), x = r.X, y = r.Y, width = r.Width, height = r.Height });
            return rows.Count < 256;
        }, IntPtr.Zero);
        return rows;
    }
    public void CheckPoint(Point p) {
        if (GetAncestor(WindowFromPoint(p),2) != Handle)
            throw new Exception("точка перекрыта другим окном. запроси снимок монитора");
    }
    public void Capture(Bitmap raw, Rectangle area, Rectangle bounds) {
        if (Check() != bounds) throw new Exception("окно переместилось");
        // Print only this window. Never substitute screen pixels if rendering fails.
        using (var full = new Bitmap(bounds.Width,bounds.Height,PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(full)) {
                IntPtr dc = g.GetHdc();
                try {
                    if (!PrintWindow(Handle,dc,2)) throw new Exception("окно не поддерживает снимки");
                } finally { g.ReleaseHdc(dc); }
            }
            using (var g = Graphics.FromImage(raw))
                g.DrawImageUnscaled(full,bounds.X-area.X,bounds.Y-area.Y);
        }
    }
    public void Transfer(Layout layout, int monitor, Action check) {
        if (monitor < 1 || monitor > layout.Work.Length) throw new Exception("нет такого монитора");
        Rectangle to = layout.Work[monitor-1];
        Check();
        bool maximized = IsZoomed(Handle);
        check();
        if (maximized) ShowWindow(Handle,9);
        Rectangle r = Check();
        int w = Math.Min(r.Width,to.Width), h = Math.Min(r.Height,to.Height);
        check();
        if (!SetWindowPos(Handle,IntPtr.Zero,to.X+(to.Width-w)/2,to.Y+(to.Height-h)/2,w,h,0x14))
            throw new Exception("не удалось переместить окно");
        if (maximized) { check(); ShowWindow(Handle,3); }
        if (layout.Number(Check()) != monitor) throw new Exception("проверь расположение окна");
    }
}
