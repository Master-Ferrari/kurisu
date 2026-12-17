using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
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
        if (Mode < required) throw new Exception("нет доступа. выбери режим в панели на компьютере");
    }
}

class Companion : Form {
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h, int id, uint modifiers, uint vk);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int command);
    readonly Session session = new Session();
    readonly Button view = new Button(), control = new Button(), stop = new Button();
    readonly Label status = new Label();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    bool armed;
    readonly Desktop desktop;
    readonly FlameOverlay overlay;

    Companion() {
        overlay = new FlameOverlay(session,this);
        desktop = new Desktop(session,overlay);
        Font = new Font("Segoe UI", 10);
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        var panel = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.TopDown,
            WrapContents = false, Padding = new Padding(14), Dock = DockStyle.Fill };
        status.AutoSize = true;
        panel.Controls.Add(status);
        panel.Controls.Add(new Label { AutoSize = true, Padding = new Padding(0,8,0,8),
            Text = "агент может видеть все экраны, окна и уведомления.\n" +
                "управление разрешает действия мышью и клавиатурой.\n" +
                "доступ на 10 минут для чатов с этим MCP. остановка — F8." });
        var buttons = new FlowLayoutPanel { AutoSize = true, WrapContents = false };
        view.Text = "только просмотр";
        control.Text = "разрешить управление";
        stop.Text = "остановить";
        foreach (var b in new [] { view, control, stop }) {
            b.AutoSize = true;
            buttons.Controls.Add(b);
        }
        panel.Controls.Add(buttons);
        Controls.Add(panel);
        view.Click += delegate { Grant(false); };
        control.Click += delegate { Grant(true); };
        stop.Click += delegate { Halt(); };
        timer.Interval = 250;
        timer.Tick += delegate { if (armed && session.Mode == 0) Halt(); else Display(); };
        Display();
        Shown += delegate {
            // Amadeus hides console helpers at process startup. Show the consent panel without taking focus.
            if (!IsWindowVisible(Handle)) ShowWindow(Handle, 4); // SW_SHOWNOACTIVATE
            timer.Start();
            new Thread(Serve) { IsBackground = true }.Start();
        };
    }

    void Grant(bool input) {
        if (armed) return;
        if (!RegisterHotKey(Handle, 1, 0x4000, (uint)Keys.F8)) {
            MessageBox.Show("клавиша F8 занята. доступ остался закрыт");
            return;
        }
        armed = true;
        session.Start(input);
        Display();
        WindowState = FormWindowState.Minimized;
    }
    void Halt() {
        session.Stop();
        overlay.Clear();
        if (armed) UnregisterHotKey(Handle, 1);
        armed = false;
        Display();
    }
    void Display() {
        view.Enabled = control.Enabled = !armed;
        stop.Enabled = armed;
        string mode = new [] { "доступ закрыт", "просмотр", "управление" }[session.Mode];
        Text = "Amadeus · " + mode + (armed ? " · F8" : "");
        status.Text = mode + (armed ? " · осталось " + session.Seconds + " с" : "");
    }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x312 && m.WParam.ToInt32() == 1) Halt();
        base.WndProc(ref m);
    }
    protected override void OnFormClosing(FormClosingEventArgs e) {
        Halt();
        overlay.Dispose();
        base.OnFormClosing(e);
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
            case "ping": return "computer-use/3";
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
        BeginInvoke(new Action(Close));
    }
    [STAThread] static void Main() {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        Application.EnableVisualStyles();
        Application.Run(new Companion());
    }
}
