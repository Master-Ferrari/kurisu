using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

class Tests {
    static void Expect(bool value) {
        if (!value) throw new Exception("assertion failed");
    }
    static void Reject(Action action) {
        try { action(); } catch { return; }
        throw new Exception("expected rejection");
    }

    static void Main() {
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

        Size size = new Size(3840,2160);
        var frame = new Frame(new Rectangle(Point.Empty, size), size, IntPtr.Zero, 0, 0);
        Expect(frame.Size == new Size(1600,900));
        Expect(frame.PointAt(800,450) == new Point(1921,1081));
        Expect(frame.Crop(0,0,1600,900) == frame.Area);
        Reject(() => frame.PointAt(-1,0));
        Reject(() => frame.PointAt(1600,0));
        Reject(() => frame.Crop(1,0,1600,1));
        var zoom = new Frame(frame.Crop(800,450,100,50), size, IntPtr.Zero, 0, 0);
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
