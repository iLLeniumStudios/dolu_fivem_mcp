// Windows helper compiled at runtime by PowerShell's Add-Type (C# 5, .NET
// Framework): FXServer cannot load native Node addons, so window lookup,
// SendInput and window capture run in one persistent powershell.exe child that
// speaks JSON lines on stdin/stdout. Both directions stay pure ASCII (non-ASCII
// is \u-escaped), so console code pages never matter.

/** Bootstrap run with -EncodedCommand: reads the base64 C# source from the first stdin line. */
export const WINHOST_BOOTSTRAP = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))",
  "Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies System.Drawing, System.Web.Extensions",
  "[DoluFivemMcp.WinHostHelper]::Run()",
].join("\n");

export const WINHOST_CSHARP = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace DoluFivemMcp
{
  public static class WinHostHelper
  {
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }
    delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr hwnd, bool altTab);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint attachTo, bool doAttach);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_UNICODE = 0x4, KEYEVENTF_SCANCODE = 0x8;
    const uint MOUSEEVENTF_MOVE = 0x1, MOUSEEVENTF_WHEEL = 0x800, MOUSEEVENTF_VIRTUALDESK = 0x4000, MOUSEEVENTF_ABSOLUTE = 0x8000;
    const int SW_RESTORE = 9;
    const uint GW_OWNER = 4;
    const uint PW_CLIENTONLY_RENDERFULLCONTENT = 3;
    const ushort VK_MENU = 0x12;

    static readonly Regex GameProcess = new Regex("^FiveM_(?:b\\d+_)?GTAProcess$", RegexOptions.IgnoreCase);
    // Fallback only for FiveM-owned processes: "FiveM - File Explorer" or a
    // browser tab must never be mistaken for the game.
    static readonly Regex FiveMProcess = new Regex("^FiveM", RegexOptions.IgnoreCase);
    static readonly Regex GameTitle = new Regex("^FiveM(?:\u00ae|\\s+by\\s+Cfx\\.re|$)", RegexOptions.IgnoreCase);
    static readonly HashSet<int> HeldKeys = new HashSet<int>();
    static readonly HashSet<string> HeldButtons = new HashSet<string>();
    static IntPtr previousForeground = IntPtr.Zero;
    static StreamWriter output;

    class Window
    {
      public IntPtr Hwnd; public int Pid; public string ProcessName; public string Title; public string ClassName; public int Rank; public long Area;
    }

    public static void Run()
    {
      string dpi = "unchanged";
      try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) dpi = "per-monitor-v2"; }
      catch (EntryPointNotFoundException) { if (SetProcessDPIAware()) dpi = "system"; }
      output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
      output.AutoFlush = true;
      output.NewLine = "\n";
      JavaScriptSerializer serializer = new JavaScriptSerializer();
      serializer.MaxJsonLength = int.MaxValue;
      Write(Obj("ready", true, "pid", Process.GetCurrentProcess().Id, "dpi", dpi, "pointerSize", IntPtr.Size));
      string line;
      while ((line = Console.In.ReadLine()) != null)
      {
        if (line.Trim().Length == 0) continue;
        object id = null;
        try
        {
          Dictionary<string, object> request = serializer.DeserializeObject(line) as Dictionary<string, object>;
          if (request == null) throw new ArgumentException("request must be a JSON object");
          request.TryGetValue("id", out id);
          object result = Dispatch(Str(request, "op", null), request);
          Write(Obj("id", id, "ok", true, "result", result));
        }
        catch (Exception error)
        {
          Write(Obj("id", id, "ok", false, "error", error.Message));
        }
      }
      try { Release(null); } catch (Exception) { }
    }

    static object Dispatch(string op, Dictionary<string, object> request)
    {
      switch (op)
      {
        case "window": return Describe(Find(request));
        case "focus": return FocusResult(RequireGame());
        case "restoreFocus": return RestoreFocus();
        case "key": return Key(request);
        case "text": return Text(Str(request, "text", ""));
        case "mouse": return Mouse(request);
        case "screenshot": return Screenshot(request);
        case "release": return Release(request);
        default: throw new ArgumentException("unknown op " + op);
      }
    }

    // ---- window lookup ----
    static Window Find(Dictionary<string, object> request)
    {
      Dictionary<string, object> target = request == null ? null : Get(request, "target") as Dictionary<string, object>;
      Regex processFilter = null, titleFilter = null;
      if (target != null)
      {
        string process = Str(target, "process", null), title = Str(target, "title", null);
        if (process != null) processFilter = new Regex(process, RegexOptions.IgnoreCase);
        if (title != null) titleFilter = new Regex(title, RegexOptions.IgnoreCase);
      }
      Dictionary<int, string> names = new Dictionary<int, string>();
      Window best = null;
      EnumWindows(delegate (IntPtr hwnd, IntPtr lParam)
      {
        if (!IsWindowVisible(hwnd) || GetWindow(hwnd, GW_OWNER) != IntPtr.Zero) return true;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        string processName;
        if (!names.TryGetValue((int)pid, out processName))
        {
          try { processName = Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { processName = ""; }
          names[(int)pid] = processName;
        }
        string title = WindowText(hwnd), className = ClassName(hwnd);
        int rank;
        if (target != null)
          rank = (processFilter == null || processFilter.IsMatch(processName)) && (titleFilter == null || titleFilter.IsMatch(title)) ? 1 : 0;
        else if (GameProcess.IsMatch(processName)) rank = 3;
        else if (!FiveMProcess.IsMatch(processName)) rank = 0;
        else if (className == "grcWindow") rank = 2;
        else rank = GameTitle.IsMatch(title) ? 1 : 0;
        if (rank == 0) return true;
        RECT rect;
        GetWindowRect(hwnd, out rect);
        long area = IsIconic(hwnd) ? 1 : (long)(rect.Right - rect.Left) * (rect.Bottom - rect.Top);
        if (area <= 0) return true;
        if (best == null || rank > best.Rank || (rank == best.Rank && area > best.Area))
          best = new Window { Hwnd = hwnd, Pid = (int)pid, ProcessName = processName, Title = title, ClassName = className, Rank = rank, Area = area };
        return true;
      }, IntPtr.Zero);
      return best;
    }

    static Window RequireGame()
    {
      Window window = Find(null);
      if (window == null) throw new InvalidOperationException("FiveM game window not found (is the game running?)");
      return window;
    }

    static string WindowText(IntPtr hwnd)
    {
      StringBuilder text = new StringBuilder(512);
      GetWindowTextW(hwnd, text, text.Capacity);
      return text.ToString();
    }

    static string ClassName(IntPtr hwnd)
    {
      StringBuilder text = new StringBuilder(256);
      GetClassNameW(hwnd, text, text.Capacity);
      return text.ToString();
    }

    static Dictionary<string, object> RectObj(int x, int y, int width, int height)
    {
      return Obj("x", x, "y", y, "width", width, "height", height);
    }

    static Rectangle ClientArea(IntPtr hwnd)
    {
      RECT client;
      GetClientRect(hwnd, out client);
      POINT origin = new POINT();
      ClientToScreen(hwnd, ref origin);
      return new Rectangle(origin.X, origin.Y, client.Right - client.Left, client.Bottom - client.Top);
    }

    static object Describe(Window window)
    {
      if (window == null) return Obj("found", false);
      RECT rect;
      GetWindowRect(window.Hwnd, out rect);
      Rectangle client = ClientArea(window.Hwnd);
      return Obj(
        "found", true, "hwnd", window.Hwnd.ToInt64(), "pid", window.Pid, "processName", window.ProcessName,
        "title", window.Title, "className", window.ClassName,
        "rect", RectObj(rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top),
        "client", RectObj(client.X, client.Y, client.Width, client.Height),
        "foreground", GetForegroundWindow() == window.Hwnd, "minimized", IsIconic(window.Hwnd), "visible", IsWindowVisible(window.Hwnd));
    }

    // ---- focus ----
    static bool WaitForeground(IntPtr hwnd, int timeoutMs)
    {
      Stopwatch watch = Stopwatch.StartNew();
      while (GetForegroundWindow() != hwnd)
      {
        if (watch.ElapsedMilliseconds >= timeoutMs) return false;
        Thread.Sleep(15);
      }
      return true;
    }

    static bool BringToFront(IntPtr hwnd)
    {
      if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
      if (GetForegroundWindow() == hwnd) return true;
      if (SetForegroundWindow(hwnd) && WaitForeground(hwnd, 200)) return true;
      IntPtr foreground = GetForegroundWindow();
      uint ignored;
      uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out ignored);
      uint self = GetCurrentThreadId();
      if (foregroundThread != 0 && foregroundThread != self && AttachThreadInput(self, foregroundThread, true))
      {
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        AttachThreadInput(self, foregroundThread, false);
        if (WaitForeground(hwnd, 200)) return true;
      }
      // The foreground lock is lifted for the process that sent the last input.
      SendKeyboard(VK_MENU, 0, 0);
      SetForegroundWindow(hwnd);
      SendKeyboard(VK_MENU, 0, KEYEVENTF_KEYUP);
      if (WaitForeground(hwnd, 300)) return true;
      SwitchToThisWindow(hwnd, true);
      return WaitForeground(hwnd, 500);
    }

    static bool FocusWindow(Window window)
    {
      IntPtr foreground = GetForegroundWindow();
      bool changed = foreground != window.Hwnd;
      if (changed && foreground != IntPtr.Zero) previousForeground = foreground;
      bool focused = BringToFront(window.Hwnd);
      // Let the game process WM_ACTIVATE before it receives input.
      if (focused && changed) Thread.Sleep(100);
      return focused;
    }

    static object FocusResult(Window window)
    {
      IntPtr before = GetForegroundWindow();
      bool focused = FocusWindow(window);
      return Obj("focused", focused, "changed", before != window.Hwnd, "hwnd", window.Hwnd.ToInt64(), "title", window.Title);
    }

    static Window FocusGame()
    {
      Window window = RequireGame();
      if (!FocusWindow(window)) throw new InvalidOperationException("Could not bring the game window to the foreground");
      return window;
    }

    static object RestoreFocus()
    {
      IntPtr target = previousForeground;
      previousForeground = IntPtr.Zero;
      if (target == IntPtr.Zero || !IsWindow(target)) return Obj("restored", false, "reason", "no previous foreground window");
      bool restored = BringToFront(target);
      return Obj("restored", restored, "hwnd", target.ToInt64(), "title", WindowText(target));
    }

    // ---- input ----
    static void Send(INPUT[] inputs)
    {
      if (inputs.Length == 0) return;
      uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
      if (sent != inputs.Length)
        throw new InvalidOperationException("SendInput delivered " + sent + "/" + inputs.Length + " events (error " + Marshal.GetLastWin32Error() + "; an elevated game ignores input from a non-elevated server)");
    }

    static INPUT KeyboardInput(ushort vk, ushort scan, uint flags)
    {
      INPUT input = new INPUT();
      input.type = INPUT_KEYBOARD;
      input.u.ki.wVk = vk;
      input.u.ki.wScan = scan;
      input.u.ki.dwFlags = flags;
      return input;
    }

    static void SendKeyboard(ushort vk, ushort scan, uint flags)
    {
      Send(new INPUT[] { KeyboardInput(vk, scan, flags) });
    }

    static void SendScan(int code, bool up)
    {
      uint flags = KEYEVENTF_SCANCODE | ((code & 0xE000) != 0 ? KEYEVENTF_EXTENDEDKEY : 0) | (up ? KEYEVENTF_KEYUP : 0);
      SendKeyboard(0, (ushort)(code & 0xFF), flags);
    }

    static int ScanCode(Dictionary<string, object> source)
    {
      int scan = (int)Num(source, "scan", -1);
      if (scan <= 0 || scan > 0xFF) throw new ArgumentException("invalid scan code");
      return scan | (Bool(source, "extended", false) ? 0xE000 : 0);
    }

    static object Key(Dictionary<string, object> request)
    {
      int code = ScanCode(request);
      string action = Str(request, "action", "press");
      Window window = FocusGame();
      if (action == "down") { SendScan(code, false); HeldKeys.Add(code); }
      else if (action == "up") { SendScan(code, true); HeldKeys.Remove(code); }
      else if (action == "press")
      {
        SendScan(code, false);
        Thread.Sleep((int)Num(request, "holdMs", 50));
        SendScan(code, true);
        HeldKeys.Remove(code);
      }
      else throw new ArgumentException("unknown key action " + action);
      return Obj("hwnd", window.Hwnd.ToInt64(), "heldKeys", HeldKeys.Count);
    }

    static object Text(string text)
    {
      Window window = FocusGame();
      for (int start = 0; start < text.Length; start += 8)
      {
        int end = Math.Min(text.Length, start + 8);
        INPUT[] inputs = new INPUT[(end - start) * 2];
        for (int index = start; index < end; index++)
        {
          inputs[(index - start) * 2] = KeyboardInput(0, text[index], KEYEVENTF_UNICODE);
          inputs[(index - start) * 2 + 1] = KeyboardInput(0, text[index], KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
        }
        Send(inputs);
        Thread.Sleep(8);
      }
      return Obj("hwnd", window.Hwnd.ToInt64(), "units", text.Length);
    }

    static INPUT MouseInput(int dx, int dy, uint data, uint flags)
    {
      INPUT input = new INPUT();
      input.type = INPUT_MOUSE;
      input.u.mi.dx = dx;
      input.u.mi.dy = dy;
      input.u.mi.mouseData = data;
      input.u.mi.dwFlags = flags;
      return input;
    }

    static uint ButtonFlag(string button, bool up)
    {
      switch (button)
      {
        case "left": return up ? 0x4u : 0x2u;
        case "right": return up ? 0x10u : 0x8u;
        case "middle": return up ? 0x40u : 0x20u;
        default: throw new ArgumentException("unknown mouse button " + button);
      }
    }

    static Dictionary<string, object> MoveAbsolute(Window window, int x, int y)
    {
      Rectangle client = ClientArea(window.Hwnd);
      if (x < 0 || y < 0 || x >= client.Width || y >= client.Height)
        throw new ArgumentException("point " + x + "," + y + " is outside the " + client.Width + "x" + client.Height + " game client area");
      int screenX = client.X + x, screenY = client.Y + y;
      int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
      int nx = (int)Math.Round((screenX - left) * 65535.0 / Math.Max(1, width - 1));
      int ny = (int)Math.Round((screenY - top) * 65535.0 / Math.Max(1, height - 1));
      Send(new INPUT[] { MouseInput(nx, ny, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK) });
      return Obj("x", x, "y", y, "screenX", screenX, "screenY", screenY);
    }

    static object Mouse(Dictionary<string, object> request)
    {
      string action = Str(request, "action", null), button = Str(request, "button", "left");
      Window window = FocusGame();
      Dictionary<string, object> position = null;
      if (Get(request, "x") != null && Get(request, "y") != null)
      {
        position = MoveAbsolute(window, (int)Num(request, "x", 0), (int)Num(request, "y", 0));
        if (action != "move") Thread.Sleep(30);
      }
      switch (action)
      {
        case "move":
          if (position == null) Send(new INPUT[] { MouseInput((int)Num(request, "dx", 0), (int)Num(request, "dy", 0), 0, MOUSEEVENTF_MOVE) });
          break;
        case "click":
          Send(new INPUT[] { MouseInput(0, 0, 0, ButtonFlag(button, false)) });
          Thread.Sleep(30);
          Send(new INPUT[] { MouseInput(0, 0, 0, ButtonFlag(button, true)) });
          HeldButtons.Remove(button);
          break;
        case "down":
          Send(new INPUT[] { MouseInput(0, 0, 0, ButtonFlag(button, false)) });
          HeldButtons.Add(button);
          break;
        case "up":
          Send(new INPUT[] { MouseInput(0, 0, 0, ButtonFlag(button, true)) });
          HeldButtons.Remove(button);
          break;
        case "scroll":
          Send(new INPUT[] { MouseInput(0, 0, unchecked((uint)((int)Num(request, "amount", 0) * 120)), MOUSEEVENTF_WHEEL) });
          break;
        default: throw new ArgumentException("unknown mouse action " + action);
      }
      return Obj("hwnd", window.Hwnd.ToInt64(), "position", position);
    }

    static object Release(Dictionary<string, object> request)
    {
      HashSet<int> keys = new HashSet<int>(HeldKeys);
      HashSet<string> buttons = new HashSet<string>(HeldButtons);
      if (request != null)
      {
        object[] listed = Get(request, "keys") as object[];
        if (listed != null) foreach (object entry in listed) keys.Add(ScanCode((Dictionary<string, object>)entry));
        object[] listedButtons = Get(request, "buttons") as object[];
        if (listedButtons != null) foreach (object entry in listedButtons) buttons.Add((string)entry);
      }
      if (keys.Count + buttons.Count > 0)
      {
        Window window = Find(null);
        if (window != null) FocusWindow(window);
        foreach (int code in keys) SendScan(code, true);
        foreach (string button in buttons) Send(new INPUT[] { MouseInput(0, 0, 0, ButtonFlag(button, true)) });
      }
      HeldKeys.Clear();
      HeldButtons.Clear();
      return Obj("keys", keys.Count, "buttons", buttons.Count);
    }

    // ---- capture ----
    static double Brightness(Bitmap bitmap)
    {
      int lit = 0, samples = 0;
      for (int gy = 0; gy < 24; gy++)
        for (int gx = 0; gx < 40; gx++)
        {
          Color color = bitmap.GetPixel(Math.Min(bitmap.Width - 1, (gx * bitmap.Width + bitmap.Width / 2) / 40), Math.Min(bitmap.Height - 1, (gy * bitmap.Height + bitmap.Height / 2) / 24));
          samples++;
          if (color.R + color.G + color.B > 30) lit++;
        }
      return samples == 0 ? 0 : (double)lit / samples;
    }

    static object Screenshot(Dictionary<string, object> request)
    {
      Window window = Get(request, "target") != null ? Find(request) : Find(null);
      if (window == null) throw new InvalidOperationException("Window not found (is the game running?)");
      if (Bool(request, "focus", false)) FocusWindow(window);
      if (IsIconic(window.Hwnd)) throw new InvalidOperationException("Window is minimized; capture with focus:true to restore it");
      Rectangle client = ClientArea(window.Hwnd);
      if (client.Width <= 0 || client.Height <= 0) throw new InvalidOperationException("Window has an empty client area");
      Rectangle region = new Rectangle(0, 0, client.Width, client.Height);
      Dictionary<string, object> crop = Get(request, "crop") as Dictionary<string, object>;
      if (crop != null)
      {
        region = new Rectangle((int)Num(crop, "x", 0), (int)Num(crop, "y", 0), (int)Num(crop, "w", 0), (int)Num(crop, "h", 0));
        if (region.Width <= 0 || region.Height <= 0 || region.X < 0 || region.Y < 0 || region.Right > client.Width || region.Bottom > client.Height)
          throw new ArgumentException("crop exceeds the " + client.Width + "x" + client.Height + " client area");
      }
      string method = "printwindow";
      Bitmap captured = null;
      double brightness = 0;
      using (Bitmap full = new Bitmap(client.Width, client.Height, PixelFormat.Format24bppRgb))
      {
        bool printed;
        using (Graphics graphics = Graphics.FromImage(full))
        {
          IntPtr hdc = graphics.GetHdc();
          try { printed = PrintWindow(window.Hwnd, hdc, PW_CLIENTONLY_RENDERFULLCONTENT); }
          finally { graphics.ReleaseHdc(hdc); }
        }
        if (printed)
        {
          captured = full.Clone(region, PixelFormat.Format24bppRgb);
          brightness = Brightness(captured);
        }
      }
      if (captured == null || brightness < 0.02)
      {
        // Flip-model swapchains can hand PrintWindow a black frame; the screen copy
        // shows what is visible, so it needs the window unoccluded.
        Bitmap screen = new Bitmap(region.Width, region.Height, PixelFormat.Format24bppRgb);
        using (Graphics graphics = Graphics.FromImage(screen))
          graphics.CopyFromScreen(client.X + region.X, client.Y + region.Y, 0, 0, region.Size, CopyPixelOperation.SourceCopy);
        double screenBrightness = Brightness(screen);
        if (captured == null || screenBrightness > brightness)
        {
          if (captured != null) captured.Dispose();
          captured = screen;
          brightness = screenBrightness;
          method = "screen";
        }
        else screen.Dispose();
      }
      using (captured)
      {
        int maxSide = (int)Num(request, "maxSide", 1280);
        double scale = Math.Min(1.0, (double)maxSide / Math.Max(region.Width, region.Height));
        int width = Math.Max(1, (int)Math.Round(region.Width * scale)), height = Math.Max(1, (int)Math.Round(region.Height * scale));
        using (Bitmap scaled = new Bitmap(width, height, PixelFormat.Format24bppRgb))
        {
          using (Graphics graphics = Graphics.FromImage(scaled))
          {
            graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
            graphics.DrawImage(captured, 0, 0, width, height);
          }
          string format = Str(request, "format", "jpeg");
          using (MemoryStream stream = new MemoryStream())
          {
            if (format == "png") scaled.Save(stream, ImageFormat.Png);
            else
            {
              ImageCodecInfo codec = Array.Find(ImageCodecInfo.GetImageEncoders(), delegate (ImageCodecInfo info) { return info.MimeType == "image/jpeg"; });
              EncoderParameters parameters = new EncoderParameters(1);
              parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Num(request, "quality", 80));
              scaled.Save(stream, codec, parameters);
            }
            return Obj(
              "data", Convert.ToBase64String(stream.ToArray()), "mimeType", format == "png" ? "image/png" : "image/jpeg",
              "width", width, "height", height, "sourceWidth", region.Width, "sourceHeight", region.Height,
              "method", method, "brightness", Math.Round(brightness, 3),
              "hwnd", window.Hwnd.ToInt64(), "title", window.Title, "foreground", GetForegroundWindow() == window.Hwnd);
          }
        }
      }
    }

    // ---- JSON helpers ----
    static object Get(Dictionary<string, object> source, string key)
    {
      object value;
      return source.TryGetValue(key, out value) ? value : null;
    }

    static string Str(Dictionary<string, object> source, string key, string fallback)
    {
      object value = Get(source, key);
      return value == null ? fallback : Convert.ToString(value, CultureInfo.InvariantCulture);
    }

    static double Num(Dictionary<string, object> source, string key, double fallback)
    {
      object value = Get(source, key);
      return value == null ? fallback : Convert.ToDouble(value, CultureInfo.InvariantCulture);
    }

    static bool Bool(Dictionary<string, object> source, string key, bool fallback)
    {
      object value = Get(source, key);
      return value is bool ? (bool)value : fallback;
    }

    static Dictionary<string, object> Obj(params object[] pairs)
    {
      Dictionary<string, object> result = new Dictionary<string, object>();
      for (int index = 0; index + 1 < pairs.Length; index += 2) result[(string)pairs[index]] = pairs[index + 1];
      return result;
    }

    static void Write(object value)
    {
      StringBuilder builder = new StringBuilder();
      Json(builder, value);
      output.WriteLine(builder.ToString());
    }

    static void Json(StringBuilder builder, object value)
    {
      if (value == null) builder.Append("null");
      else if (value is string)
      {
        builder.Append('"');
        foreach (char c in (string)value)
        {
          if (c == '"') builder.Append("\\\"");
          else if (c == '\\') builder.Append("\\\\");
          else if (c < 0x20 || c > 0x7e) builder.Append("\\u").Append(((int)c).ToString("x4"));
          else builder.Append(c);
        }
        builder.Append('"');
      }
      else if (value is bool) builder.Append((bool)value ? "true" : "false");
      else if (value is IDictionary<string, object>)
      {
        builder.Append('{');
        bool first = true;
        foreach (KeyValuePair<string, object> pair in (IDictionary<string, object>)value)
        {
          if (!first) builder.Append(',');
          first = false;
          Json(builder, pair.Key);
          builder.Append(':');
          Json(builder, pair.Value);
        }
        builder.Append('}');
      }
      else if (value is IEnumerable)
      {
        builder.Append('[');
        bool first = true;
        foreach (object item in (IEnumerable)value)
        {
          if (!first) builder.Append(',');
          first = false;
          Json(builder, item);
        }
        builder.Append(']');
      }
      else if (value is double)
      {
        double number = (double)value;
        builder.Append(double.IsNaN(number) || double.IsInfinity(number) ? "null" : number.ToString("R", CultureInfo.InvariantCulture));
      }
      else builder.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
    }
  }
}
`;
