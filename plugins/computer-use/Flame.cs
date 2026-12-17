using System;
using System.Collections;
using System.Diagnostics;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Args = System.Collections.Generic.Dictionary<string, object>;

sealed class FlameStyle {
    public readonly int W,H;
    readonly byte[] alpha;
    readonly int[] colors;
    readonly bool light;
    readonly int background;

    public FlameStyle(Args a) {
        background = (int)a["background"];
        W = (int)a["w"];
        H = (int)a["h"];
        alpha = Convert.FromBase64String((string)a["atlas"]);
        colors = ((IEnumerable)a["colors"]).Cast<int>().ToArray();
        light = (bool)a["light"];
        if (W < 2 || W > 160 || H < 3 || H > 256 || alpha.Length != W*H*14 ||
            colors.Length != 16 || colors.Any(c => c < 0 || c > 0xffffff))
            throw new Exception("неверные параметры шрифта или темы");
    }

    // Port of the splash's lattice, value noise and smooth transition in kas1.js.
    static double Ease(double x) {
        x = Math.Max(0, Math.Min(1,x));
        return x*x*(3-2*x);
    }
    static double Lattice(int x,int y) {
        unchecked {
            uint n = (uint)x*0x8da6b343u ^ (uint)y*0xd8163841u;
            n ^= n >> 16;
            n *= 0x7feb352du;
            n ^= n >> 15;
            return (n >> 8) / 16777215.0;
        }
    }
    static double Noise(double x,double y) {
        int i = (int)Math.Floor(x), j = (int)Math.Floor(y);
        double u = Ease(x-i), v = Ease(y-j);
        return (Lattice(i,j)*(1-u)+Lattice(i+1,j)*u)*(1-v) +
               (Lattice(i,j+1)*(1-u)+Lattice(i+1,j+1)*u)*v;
    }
    public static double Pulse(double age) {
        return Ease(age/0.10) * Ease((1-age)/0.72);
    }

    public void Draw(int[] pixels, int width, int height, double seconds, double age) {
        Array.Clear(pixels,0,pixels.Length);
        if (age<0 || age>=2) return;
        double visibility = Ease((2-age)/0.4);
        double pulse = Pulse(age);
        int cols = (width+W-1)/W, rows = (height+H-1)/H;
        int reach = (int)Math.Ceiling(3 + 14*pulse);
        for (int y=0; y<rows; y++) {
            int vertical = Math.Min(y,rows-1-y);
            for (int x=0; x<cols; x++) {
                if (vertical>=reach && x>=reach && x<cols-reach) x=cols-reach;
                int horizontal = Math.Min(x,cols-1-x);
                bool side = horizontal < vertical;
                int distance = Math.Min(horizontal,vertical);
                double along = side ? y : x;
                int seed = side ? (x<cols/2 ? 17 : 109) : (y<rows/2 ? 43 : 79);
                double t = seconds*0.9;
                double wave = Noise(along*0.085+t,seed+0.63*t);
                double flow = Noise(along*0.23-t*1.3,seed+distance*0.29-seconds*3);
                double depth = 2.05+0.95*wave + pulse*(3+6*wave+5*flow);
                double inward = (distance+0.35)/depth;
                if (inward>=1) continue;
                double fade = 1-Ease(inward);
                double opacity = fade*visibility;
                double energy = 0.12 + 0.38*fade + 0.25*flow + 0.25*pulse;
                int shade = Math.Min(15,(int)(energy*16));
                int glyph = Math.Min(9,1+(int)((0.4*energy+0.6*flow)*9));
                if (flow < 0.23) glyph = side ? 10 : 11;
                else if (flow > 0.72 && flow < 0.81) glyph = wave < 0.5 ? 12 : 13;
                if (light && glyph<10) glyph = Math.Max(1,9-glyph);
                // Stops already run from paper to ink in light themes.
                int rgb = colors[shade];
                int px = x<cols/2 ? x*W : width-(cols-x)*W;
                int py = y<rows/2 ? y*H : height-(rows-y)*H;
                Stamp(pixels,width,height,px,py,glyph,rgb,opacity);
            }
        }
    }
    void Stamp(int[] pixels,int width,int height,int px,int py,int glyph,int rgb,double opacity) {
        int red=rgb>>16, green=(rgb>>8)&255, blue=rgb&255;
        int br=background>>16, bg=(background>>8)&255, bb=background&255;
        int a=(int)(opacity*235);
        if (a==0) return;
        for (int y=Math.Max(0,-py); y<H && py+y<height; y++) {
            int dst=(py+y)*width+px, src=(y*14+glyph)*W;
            for (int x=Math.Max(0,-px); x<W && px+x<width; x++) {
                // Mix the glyph into the theme paper, then fade the whole cell.
                int ink=(alpha[src+x]*a+127)/255, paper=a-ink;
                pixels[dst+x]=(a<<24) | (((red*ink+br*paper)/255)<<16)
                    | (((green*ink+bg*paper)/255)<<8) | ((blue*ink+bb*paper)/255);
            }
        }
    }
}

// UpdateLayeredWindow takes premultiplied BGRA. Reuse one top-down DIB until resize.
sealed class FlameSurface : IDisposable {
    [StructLayout(LayoutKind.Sequential)]
    struct Header {
        public int size,width,height;
        public short planes,bits;
        public int compression,bytes,x,y,used,important;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Blend { public byte operation,flags,opacity,alpha; }
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc,ref Header header,uint usage,out IntPtr bits,IntPtr file,uint offset);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc,IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd,IntPtr dest,ref Point origin,ref Size size,
        IntPtr src,ref Point from,int key,ref Blend blend,int flags);
    readonly IntPtr dc,bitmap,old,data;
    readonly int[] pixels;
    public readonly Size Size;
    public FlameSurface(Size size) {
        Size=size;
        pixels=new int[checked(size.Width*size.Height)];
        dc=CreateCompatibleDC(IntPtr.Zero);
        var header=new Header {size=40,width=size.Width,height=-size.Height,planes=1,bits=32};
        bitmap=CreateDIBSection(dc,ref header,0,out data,IntPtr.Zero,0);
        if (dc==IntPtr.Zero || bitmap==IntPtr.Zero || data==IntPtr.Zero) {
            Dispose();
            throw new InvalidOperationException();
        }
        old=SelectObject(dc,bitmap);
    }
    public bool Render(IntPtr hwnd,Point origin,FlameStyle style,double time,double age) {
        style.Draw(pixels,Size.Width,Size.Height,time,age);
        Marshal.Copy(pixels,0,data,pixels.Length);
        var blend=new Blend {opacity=255,alpha=1};
        Point from=Point.Empty;
        Size size=Size;
        return UpdateLayeredWindow(hwnd,IntPtr.Zero,ref origin,ref size,dc,ref from,0,ref blend,2);
    }
    public void Dispose() {
        if (old!=IntPtr.Zero) SelectObject(dc,old);
        if (bitmap!=IntPtr.Zero) DeleteObject(bitmap);
        if (dc!=IntPtr.Zero) DeleteDC(dc);
    }
}

sealed class FlameOverlay : NativeWindow, IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h,int command);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h,int attr,out Rect bounds,int bytes);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();
    readonly Timer timer = new Timer { Interval=75 };
    readonly Stopwatch clock = Stopwatch.StartNew();
    readonly Session session;
    readonly Control owner;
    FlameSurface surface;
    FlameStyle style;
    bool suspended;
    double flash = -2;
    IntPtr target;
    Rectangle display;
    public FlameOverlay(Session grant,Control host) {
        session=grant;
        owner=host;
        // Layered, transparent to input, tool window, no activation.
        CreateHandle(new CreateParams { Caption="", Style=unchecked((int)0x80000000), ExStyle=0x080800a0 });
        timer.Tick += delegate { PaintFrame(); };
    }
    public void SetStyle(FlameStyle next) {
        style=next;
    }
    public void Clear() {
        timer.Stop();
        ShowWindow(Handle,0);
        flash=-2;
        target=IntPtr.Zero;
        if (surface!=null) { surface.Dispose(); surface=null; }
    }
    internal void PaintFrame() {
        if (suspended || style==null) return;
        if (clock.Elapsed.TotalSeconds-flash>=2 || session.Mode==0 || target==owner.Handle) {
            Clear();
            return;
        }
        var bounds=display;
        if (target!=IntPtr.Zero) {
            Rect rect;
            if (!IsWindowVisible(target) || IsIconic(target) ||
                DwmGetWindowAttribute(target,9,out rect,16)!=0) {
                Clear();
                return;
            }
            bounds=Rectangle.Intersect(display,Rectangle.FromLTRB(rect.left,rect.top,rect.right,rect.bottom));
        }
        int w=bounds.Width, h=bounds.Height;
        if (w<=0 || h<=0 || (long)w*h>32000000) { Clear(); return; }
        double now=clock.Elapsed.TotalSeconds;
        timer.Interval = now-flash < 1 ? 33 : 80;
        try {
            if (surface==null || surface.Size!=bounds.Size) {
                if (surface!=null) surface.Dispose();
                surface=null;
                surface=new FlameSurface(bounds.Size);
            }
            if (!surface.Render(Handle,bounds.Location,style,now,now-flash)) { Clear(); return; }
            if (!IsWindowVisible(Handle))
                SetWindowPos(Handle,new IntPtr(-1),bounds.X,bounds.Y,w,h,0x50); // show topmost without activating
        } catch (InvalidOperationException) { Clear(); }
    }
    // Called from the IPC thread. Wait for composition, keeping the UI free to handle F8.
    public void AroundCapture(Action capture,int generation,Rectangle clip,Func<IntPtr> selectTarget) {
        IntPtr captured=IntPtr.Zero;
        bool ok=false;
        owner.Invoke(new Action(() => {
            suspended=true;
            ShowWindow(Handle,0);
        }));
        try {
            if (IsWindowVisible(Handle) || DwmFlush()<0) throw new Exception("композитор экрана недоступен");
            captured=selectTarget();
            capture();
            ok=true;
        } finally {
            owner.Invoke(new Action(() => {
                suspended=false;
                if (!ok || session.Generation!=generation || style==null) { Clear(); return; }
                flash=clock.Elapsed.TotalSeconds;
                target=captured;
                display=clip;
                timer.Start();
                PaintFrame();
            }));
        }
    }
    public void Dispose() {
        timer.Dispose();
        Clear();
        DestroyHandle();
    }
}
