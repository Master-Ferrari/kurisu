using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

using Args = System.Collections.Generic.Dictionary<string, object>;

class Session {
    readonly Stopwatch clock = Stopwatch.StartNew();
    long deadline;
    volatile int mode;
    int generation;
    public int Generation { get { return Volatile.Read(ref generation); } }
    public void CheckGeneration(int before, int required) {
        Check(required);
        if (before != Generation) throw new Exception("сеанс изменился");
    }
    public int Mode { get { return clock.ElapsedMilliseconds < Interlocked.Read(ref deadline) ? mode : 0; } }
    public int Seconds { get { return (int)Math.Max(0, (Interlocked.Read(ref deadline) - clock.ElapsedMilliseconds + 999) / 1000); } }
    public void Start(bool input) {
        Interlocked.Increment(ref generation);
        Interlocked.Exchange(ref deadline, clock.ElapsedMilliseconds + 600000);
        mode = input ? 2 : 1;
    }
    public void Stop() {
        mode = 0;
        Interlocked.Increment(ref generation);
        Interlocked.Exchange(ref deadline, 0);
    }
    public void Check(int required) {
        if (Mode < required) throw new Exception("нет доступа. запроси разрешение в Amadeus");
    }
}

class Companion : Control {
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h, int id, uint modifiers, uint vk);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    readonly Session session = new Session();
    readonly Desktop desktop;
    readonly FlameOverlay overlay;
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval=500 };
    bool armed;

    // A message-only HWND receives F8 and dispatches IPC work on the UI thread.
    protected override CreateParams CreateParams {
        get {
            var cp = base.CreateParams;
            cp.Parent = new IntPtr(-3); // HWND_MESSAGE
            return cp;
        }
    }
    Companion() {
        var handle = Handle;
        overlay = new FlameOverlay(session,this);
        desktop = new Desktop(session,overlay);
        timer.Tick += delegate { if (armed && session.Mode==0) Halt(); };
    }
    void Grant(string mode) {
        if (mode != "view" && mode != "control") throw new Exception("неверный режим доступа");
        if (!armed && !RegisterHotKey(Handle,1,0x4000,(uint)Keys.F8))
            throw new Exception("клавиша F8 занята. доступ остался закрыт");
        armed = true;
        session.Start(mode=="control");
        timer.Start();
    }
    void Halt() {
        timer.Stop();
        session.Stop();
        overlay.Clear();
        if (armed) UnregisterHotKey(Handle,1);
        armed=false;
    }
    protected override void WndProc(ref Message m) {
        if (m.Msg==0x312 && m.WParam.ToInt32()==1) Halt();
        base.WndProc(ref m);
    }

    public class Request {
        public int v {get; set;}
        public long id {get; set;}
        public string method {get; set;}
        public Args @params {get; set;}
    }
    object Call(Request r) {
        if (r.v != 1) throw new Exception("неподдерживаемая версия");
        switch (r.method) {
            case "ping": return "computer-use/4";
            case "consent":
                Invoke(new Action(() => Grant((string)r.@params["mode"])));
                return true;
            case "appearance":
                var style = new FlameStyle(r.@params);
                Invoke(new Action(() => overlay.SetStyle(style)));
                return true;
            case "display_count": return global::Layout.Current().Areas.Length;
            case "stop": Invoke(new Action(Halt)); return "доступ закрыт";
            case "status": return new { mode = new [] {"off", "view", "control"}[session.Mode],
                seconds = session.Seconds, stop = "F8" };
            default: return desktop.Run(r.method, r.@params ?? new Args());
        }
    }
    void Serve() {
        var json = new JavaScriptSerializer();
        var utf = new UTF8Encoding(false);
        using (var reader = new StreamReader(Console.OpenStandardInput(), utf))
        using (var writer = new StreamWriter(Console.OpenStandardOutput(), utf) { NewLine = "\n", AutoFlush = true }) {
            string line;
            while ((line = reader.ReadLine()) != null) {
                long id = 0;
                try {
                    var r = json.Deserialize<Request>(line);
                    id = r.id;
                    var result = Call(r);
                    writer.WriteLine(json.Serialize(new { v = 1, id, result }));
                } catch (Exception ex) {
                    writer.WriteLine(json.Serialize(new { v = 1, id, error = ex.Message }));
                }
            }
        }
        BeginInvoke(new Action(Application.ExitThread));
    }
    [STAThread] static void Main() {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        Application.EnableVisualStyles();
        using (var host = new Companion()) {
            new Thread(host.Serve) { IsBackground=true }.Start();
            Application.Run();
            host.Halt();
            host.timer.Dispose();
            host.overlay.Dispose();
        }
    }
}
