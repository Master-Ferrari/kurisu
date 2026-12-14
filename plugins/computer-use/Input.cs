using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

using Args = System.Collections.Generic.Dictionary<string, object>;

// Windows x64 INPUT. Mouse and keyboard share a union at offset 8.
[StructLayout(LayoutKind.Explicit, Size = 40)]
struct Event {
    [FieldOffset(0)] public uint kind;
    [FieldOffset(8)] public ushort key;
    [FieldOffset(10)] public ushort code;
    [FieldOffset(12)] public uint keyFlags;
    [FieldOffset(16)] public int wheel;
    [FieldOffset(20)] public uint mouseFlags;
}

class Input {
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Event[] events, int size);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();

    readonly Session session;
    readonly int generation;
    public Input(Session s, int epoch) { session = s; generation = epoch; }
    void Check() { session.CheckGeneration(generation, 2); }

    static void Send(params Event[] events) {
        if (SendInput((uint)events.Length, events, 40) != events.Length)
            throw new Exception("windows отклонила ввод. проверь состояние экрана");
    }
    void Move(Point p) {
        Check();
        Point actual;
        if (!SetCursorPos(p.X, p.Y) || !GetCursorPos(out actual) || actual != p)
            throw new Exception("курсор не в заданной точке");
    }
    static readonly Dictionary<string,ushort> Keys = new Dictionary<string,ushort> {
        {"ctrl",17},{"shift",16},{"alt",18},{"enter",13},{"tab",9},{"esc",27},{"space",32},
        {"backspace",8},{"delete",46},{"left",37},{"up",38},{"right",39},{"down",40},
        {"home",36},{"end",35},{"pageup",33},{"pagedown",34}
    };
    public static Event[] Chord(string keys) {
        if (String.IsNullOrEmpty(keys) || keys.Length > 32) throw new Exception("неверная комбинация");
        var parts = keys.ToLowerInvariant().Split('+');
        var down = new List<Event>();
        for (int i=0; i<parts.Length; i++) {
            string part = parts[i];
            ushort vk;
            if (part.Length == 1 && (part[0] >= 'a' && part[0] <= 'z' || part[0] >= '0' && part[0] <= '9'))
                vk = Char.ToUpperInvariant(part[0]);
            else if (!Keys.TryGetValue(part, out vk)) throw new Exception("неизвестная клавиша");
            if ((vk >= 16 && vk <= 18) != (i < parts.Length - 1) || down.Any(e => e.key == vk))
                throw new Exception("неверная комбинация");
            down.Add(new Event { kind = 1, key = vk, keyFlags = vk >= 33 && vk <= 46 ? 1u : 0u });
        }
        return down.Concat(down.AsEnumerable().Reverse().Select(e =>
            new Event { kind = 1, key = e.key, keyFlags = e.keyFlags | 2 })).ToArray();
    }
    public static Event[] TextEvents(string text) {
        if (String.IsNullOrEmpty(text) || text.Length > 512 || text.Any(Char.IsControl))
            throw new Exception("нужна одна строка до 512 символов");
        var result = new List<Event>();
        foreach (char c in text) {
            result.Add(new Event { kind = 1, code = c, keyFlags = 4 });
            result.Add(new Event { kind = 1, code = c, keyFlags = 6 });
        }
        return result.ToArray();
    }
    public void Execute(string method, Frame frame, Args a) {
        Check();
        foreach (int key in new [] { 1, 2, 4, 16, 17, 18, 91, 92 })
            if (GetAsyncKeyState(key) < 0) throw new Exception("отпусти кнопки мыши и клавиши");
        if (method == "hotkey" || method == "type_text") {
            Event[] keys = method == "hotkey" ? Chord((string)a["keys"]) : TextEvents((string)a["text"]);
            Check();
            if (GetForegroundWindow() != frame.Focus) throw new Exception("сменилось активное окно");
            Send(keys);
            return;
        }
        Point p = frame.PointAt((int)a["x"], (int)a["y"]);
        frame.CheckPoint(p);
        switch (method) {
            case "move": Move(p); return;
            case "scroll":
                int steps = (int)a["steps"];
                if (steps == 0 || steps < -10 || steps > 10) throw new Exception("неверное число шагов");
                Move(p);
                frame.CheckPoint(p);
                Check();
                Send(new Event { mouseFlags = 0x800, wheel = steps * 120 });
                return;
            case "click": case "double_click": case "right_click":
                bool right = method == "right_click";
                var down = new Event { mouseFlags = right ? 8u : 2u };
                var up = new Event { mouseFlags = right ? 16u : 4u };
                Move(p);
                frame.CheckPoint(p);
                Check();
                if (method == "double_click") Send(down, up, down, up);
                else Send(down, up);
                return;
            case "drag":
                var end = frame.PointAt((int)a["endX"], (int)a["endY"]);
                frame.CheckPoint(end);
                var path = Enumerable.Range(1,24).Select(i =>
                    new Point(p.X + (end.X-p.X)*i/24, p.Y + (end.Y-p.Y)*i/24)).ToArray();
                foreach (Point step in path) frame.CheckPoint(step);
                Move(p);
                frame.CheckPoint(p);
                Check();
                Send(new Event { mouseFlags = 2 });
                try {
                    foreach (Point step in path) {
                        Thread.Sleep(12);
                        Move(step);
                    }
                } finally { Send(new Event { mouseFlags = 4 }); }
                return;
            default: throw new Exception("неизвестная команда");
        }
    }
}
