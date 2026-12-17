using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

class Tests {
    static void Expect(bool value, [System.Runtime.CompilerServices.CallerLineNumber] int line = 0) {
        if (!value) throw new Exception("assertion failed at line " + line);
    }
    static void Reject(Action action) {
        try { action(); } catch { return; }
        throw new Exception("expected rejection");
    }

    sealed class Sample : System.Windows.Forms.Form {
        protected override bool ShowWithoutActivation { get { return true; } }
    }
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("dwmapi.dll")] static extern int DwmFlush();
    static int SamplePixel(Rectangle bounds,Layout layout,int inset=12) {
        Expect(DwmFlush()>=0);
        var point = new Rectangle(bounds.X+inset,bounds.Y+bounds.Height/2,1,1);
        using (var pixel=new Bitmap(1,1,PixelFormat.Format24bppRgb)) {
            Desktop.Capture(pixel,point,layout);
            return pixel.GetPixel(0,0).ToArgb();
        }
    }
    static void CheckOverlay(Sample sample) {
        var grant = new Session();
        var atlas = new byte[8*16*14];
        for (int i=0; i<atlas.Length; i++) atlas[i]=255;
        var args = new System.Collections.Generic.Dictionary<string,object> {
            {"background",0x604020}, {"atlas",Convert.ToBase64String(atlas)}, {"w",8}, {"h",16},
            {"colors",System.Linq.Enumerable.Repeat(0xff88bb,16)}, {"light",false}
        };
        var style = new FlameStyle(args);
        Expect(FlameStyle.Pulse(0)==0 && FlameStyle.Pulse(0.15)==1 && FlameStyle.Pulse(1)==0);
        int[] pixels = new int[640*480];
        style.Draw(pixels,640,480,0,1.2);
        Expect(pixels[0]!=0 && pixels[240*640+40]==0);
        style.Draw(pixels,640,480,0,0.15);
        Expect(pixels[240*640+40]!=0 && pixels[240*640+320]==0);
        style.Draw(pixels,640,480,0,2);
        Expect(Array.TrueForAll(pixels,p => p==0));
        args["atlas"]=Convert.ToBase64String(new byte[atlas.Length]);
        new FlameStyle(args).Draw(pixels,640,480,0,1.1);
        Expect((pixels[0]&0xffffff)!=0 && (pixels[0]>>24 & 255)>(pixels[16*640+8]>>24 & 255));
        using (var owner = new System.Windows.Forms.Form())
        using (var overlay = new FlameOverlay(grant,owner)) {
            var handle = owner.Handle;
            IntPtr focus=GetForegroundWindow();
            overlay.SetStyle(style);
            overlay.PaintFrame();
            Expect(!IsWindowVisible(overlay.Handle));
            grant.Start(false);
            overlay.PaintFrame();
            Expect(!IsWindowVisible(overlay.Handle) && GetForegroundWindow()==focus);
            var layout = Layout.Current();
            var bounds = WindowTarget.Bounds(sample.Handle);
            var display = layout.Select(layout.Number(bounds));
            var other = focus!=IntPtr.Zero && !display.IntersectsWith(WindowTarget.Bounds(focus)) ? focus : IntPtr.Zero;
            var cursor = new Point(bounds.X+70,bounds.Y+90);
            Func<IntPtr> explicitWindow = () => sample.Handle;
            Expect(SamplePixel(bounds,layout)==Color.Magenta.ToArgb());
            for (int i=0; i<3; i++) {
                overlay.AroundCapture(() => {
                    overlay.PaintFrame();
                    Expect(!IsWindowVisible(overlay.Handle));
                    Expect(SamplePixel(bounds,layout)==Color.Magenta.ToArgb());
                    using (var raw=new Bitmap(bounds.Width,bounds.Height)) {
                        new WindowTarget(sample.Handle).Capture(raw,bounds,bounds);
                        Expect(raw.GetPixel(12,bounds.Height/2).ToArgb()==Color.Magenta.ToArgb());
                    }
                },grant.Generation,display,() => {
                    var selected = i==2 ? explicitWindow() :
                        WindowTarget.ForCapture(display,other,i==1 ? (Point?)cursor : null);
                    Expect(selected==sample.Handle);
                    return selected;
                });
                Expect(IsWindowVisible(overlay.Handle) && GetForegroundWindow()==focus);
                Expect(WindowTarget.Bounds(overlay.Handle)==bounds);
                Expect(SamplePixel(bounds,layout)!=Color.Magenta.ToArgb());
            }
            // Let the real WinForms timer move the pulse inward, then expire.
            var age = System.Diagnostics.Stopwatch.StartNew();
            bool pulse=false;
            while (age.ElapsedMilliseconds < 2250) {
                System.Windows.Forms.Application.DoEvents();
                if (!pulse && age.ElapsedMilliseconds>=100 && age.ElapsedMilliseconds<500)
                    pulse=SamplePixel(bounds,layout,32)!=Color.Magenta.ToArgb();
                System.Threading.Thread.Sleep(15);
            }
            Expect(pulse && !IsWindowVisible(overlay.Handle));
            Expect(SamplePixel(bounds,layout)==Color.Magenta.ToArgb());
            Reject(() => overlay.AroundCapture(() => { throw new Exception(); },grant.Generation,display,explicitWindow));
            Expect(!IsWindowVisible(overlay.Handle));
            overlay.AroundCapture(() => {},grant.Generation,display,explicitWindow);
            grant.Stop();
            overlay.PaintFrame();
            Expect(!IsWindowVisible(overlay.Handle));
        }
        Console.WriteLine("overlay focus, timed pulse and expiry, three screen pixel checks, failure recovery and stop passed");
    }
    static void CheckSample() {
        var layout = Layout.Current();
        using (var sample = new Sample()) {
            sample.Text = "тест окна Amadeus";
            sample.ShowInTaskbar = false;
            sample.TopMost = true;
            sample.FormBorderStyle = System.Windows.Forms.FormBorderStyle.None;
            sample.BackColor = Color.Magenta;
            sample.StartPosition = System.Windows.Forms.FormStartPosition.Manual;
            sample.Bounds = new Rectangle(layout.Work[0].X+20,layout.Work[0].Y+20,320,200);
            sample.Show();
            sample.Update();
            var target = new WindowTarget(sample.Handle);
            if (layout.Areas.Length > 1) target.Transfer(layout,2,() => {});
            if (layout.Areas.Length>1) sample.Location = new Point(layout.Work[1].X+40,layout.Work[1].Y+40);
            var bounds = target.Check();
            Expect(layout.Number(bounds) == Math.Min(layout.Areas.Length,2));
            using (var bitmap = new Bitmap(bounds.Width,bounds.Height)) {
                target.Capture(bitmap,bounds,bounds);
                Expect(bitmap.GetPixel(bounds.Width/2,bounds.Height/2).ToArgb() == Color.Magenta.ToArgb());
            }
            CheckOverlay(sample);
            Console.WriteLine("sample window rendered on monitor " + layout.Number(bounds) + " " + bounds);
        }
    }
    [STAThread] static void Main() {
        var grant = new Session();
        Reject(() => grant.Check(1));
        grant.Start(false);
        grant.Check(1);
        Reject(() => grant.Check(2));
        int old = grant.Generation;
        grant.Stop();
        Reject(() => grant.Check(1));
        grant.Start(true);
        Reject(() => grant.CheckGeneration(old, 1));
        grant.CheckGeneration(grant.Generation, 2);
        grant.Stop();

        Rectangle[] dual = { new Rectangle(0,0,1920,1080), new Rectangle(1920,-336,1024,1280) };
        var layout = new Layout(dual,dual);
        Expect(layout.Select(0) == new Rectangle(0,-336,2944,1416));
        Expect(layout.Select(2) == dual[1]);
        Reject(() => layout.Select(3));
        var panorama = new Frame(layout.Select(0),layout,IntPtr.Zero,0,0,0);
        Expect(panorama.PointAt(1200,100).Y < 0);
        panorama.CheckPoint(panorama.PointAt(1200,100));
        Reject(() => panorama.CheckPoint(panorama.PointAt(10,10)));
        Expect(panorama.Crop(0,0,1600,panorama.Size.Height) == layout.Select(0));
        var second = new Frame(dual[1],layout,IntPtr.Zero,0,0,2);
        Expect(second.PointAt(0,0) == new Point(1920,-336));
        Rectangle[] left = { dual[0], new Rectangle(-1024,0,1024,768) };
        Expect(new Layout(left,left).Select(0).X == -1024);
        CheckSample();

        Size size = new Size(3840,2160);
        var single = new Layout(new[] { new Rectangle(Point.Empty,size) },new[] { new Rectangle(Point.Empty,size) });
        Reject(() => single.Select(0));
        var frame = new Frame(single.Select(1), single, IntPtr.Zero, 0, 0);
        Expect(frame.Size == new Size(1600,900));
        Expect(frame.PointAt(800,450) == new Point(1921,1081));
        Expect(frame.Crop(0,0,1600,900) == frame.Area);
        Reject(() => frame.PointAt(-1,0));
        Reject(() => frame.PointAt(1600,0));
        Reject(() => frame.Crop(1,0,1600,1));
        var zoom = new Frame(frame.Crop(800,450,100,50), single, IntPtr.Zero, 0, 0);
        Expect(zoom.PointAt(5,6) == new Point(1925,1086));
        Expect(zoom.Size == new Size(240,120));

        using (var bitmap = new Bitmap(1600,900,PixelFormat.Format24bppRgb)) {
            var bits = bitmap.LockBits(new Rectangle(0,0,1600,900), ImageLockMode.WriteOnly, bitmap.PixelFormat);
            var data = new byte[bits.Stride * bits.Height];
            new Random(123).NextBytes(data);
            Marshal.Copy(data,0,bits.Scan0,data.Length);
            bitmap.UnlockBits(bits);
            var jpeg = frame.Encode(bitmap);
            Expect(jpeg.Length <= 960000);
            using (var stream = new MemoryStream(Convert.FromBase64String(jpeg)))
            using (var decoded = new Bitmap(stream)) Expect(decoded.Size == frame.Size);
        }

        Expect(Marshal.SizeOf(typeof(Event)) == 40);
        var keys = Input.Chord("ctrl+shift+a");
        Expect(keys.Length == 6 && keys[0].key == 17 && keys[2].key == 65 && keys[2].keyFlags == 0);
        Expect(keys[3].key == 65 && keys[5].key == 17 && keys[5].keyFlags == 2);
        Expect(Input.Chord("right")[0].keyFlags == 1);
        Reject(() => Input.Chord("ctrl+ctrl+x"));
        Reject(() => Input.Chord("a+b"));
        Reject(() => Input.Chord("F8"));
        Reject(() => Input.TextEvents("a\rb"));
        var text = Input.TextEvents("я😀");
        Expect(text.Length == 6 && text[0].code == 'я' && text[1].keyFlags == 6);
        Console.WriteLine("session, scaling, zoom, jpeg, input tests passed");
    }
}
