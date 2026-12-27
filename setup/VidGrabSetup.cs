// VidGrab-Setup.exe: installs VidGrab for the current user, then helps to put the
// extension into the browser, which Chrome does not let a program do by itself.
//
//   VidGrab-Setup.exe                      the window
//   VidGrab-Setup.exe /silent              install without a window (exit code 0 = fine)
//   VidGrab-Setup.exe /dir=C:\some\folder  somewhere else than %USERPROFILE%\VidGrab
//   VidGrab.exe /guide                     only the part about the browser
//   VidGrab.exe /uninstall [/silent]
//
// build_setup.py puts a zip behind this program. The copy that is left in the
// installed folder (VidGrab.exe) is the program without the zip.
//
// Compiled by the compiler inside Windows, so this is C# 5.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class Program
{
    public static string Target;
    public static bool Turkish = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "tr";
    public static string T(string tr, string en) { return Turkish ? tr : en; }

    [STAThread]
    static int Main(string[] args)
    {
        bool silent = false, uninstall = false, guide = false;
        foreach (string a in args)
        {
            string l = a.ToLowerInvariant();
            if (l == "/silent") silent = true;
            else if (l == "/uninstall") uninstall = true;
            else if (l == "/guide") guide = true;
            else if (l == "/lang=en") Turkish = false;
            else if (l == "/lang=tr") Turkish = true;
            else if (l.StartsWith("/dir=")) Target = Path.GetFullPath(a.Substring(5).Trim('"'));
        }
        string here = Path.GetDirectoryName(Application.ExecutablePath);
        bool installed = File.Exists(Path.Combine(here, "native", "install_host.py")) && !Payload.Exists;
        if (Target == null)
            Target = installed ? here
                   : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "VidGrab");

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        bool first;
        using (new Mutex(true, "Local\\VidGrabSetup", out first))
        {
            if (!first && !uninstall)
            {
                if (!silent) MessageBox.Show(T("VidGrab kurulumu zaten açık.", "VidGrab Setup is already open."), "VidGrab");
                return 2;
            }
            if (uninstall) return Uninstaller.Run(silent);
            if (!Payload.Exists && !installed)
            {
                if (!silent) MessageBox.Show(T("Bu dosya eksik inmiş. VidGrab-Setup.exe'yi tekrar indir.",
                                               "This file is incomplete. Download VidGrab-Setup.exe again."), "VidGrab");
                return 3;
            }
            if (silent)
            {
                try { new Installer(delegate { }).Run(); return 0; }
                catch (Exception e) { Log.Write("FAILED: " + e); return 1; }
            }
            Application.Run(new Wizard(guide || !Payload.Exists));
            return 0;
        }
    }
}

static class Log
{
    static readonly object Gate = new object();
    public static string File { get { return Path.Combine(Program.Target, "setup.log"); } }
    public static void Write(string text)
    {
        lock (Gate)
        {
            try
            {
                Directory.CreateDirectory(Program.Target);
                System.IO.File.AppendAllText(File, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ", CultureInfo.InvariantCulture) + text + "\r\n");
            }
            catch (Exception) { }
        }
    }
}

// ---------------------------------------------------------------------------
// What is behind the program: zip, its length (8 bytes), "VGSETUP1"
// ---------------------------------------------------------------------------

static class Payload
{
    static long start = -1, length;

    static Payload()
    {
        try
        {
            using (FileStream f = Open())
            {
                byte[] tail = new byte[16];
                f.Seek(-16, SeekOrigin.End);
                if (f.Read(tail, 0, 16) != 16 || Encoding.ASCII.GetString(tail, 8, 8) != "VGSETUP1") return;
                length = BitConverter.ToInt64(tail, 0);
                long at = f.Length - 16 - length;
                if (length > 0 && at > 0) start = at;
            }
        }
        catch (IOException) { }
    }

    static FileStream Open()
    {
        return new FileStream(Application.ExecutablePath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
    }

    public static bool Exists { get { return start > 0; } }

    public static ZipArchive Zip() { return new ZipArchive(new Slice(Open(), start, length), ZipArchiveMode.Read); }

    // The program alone, for the installed folder.
    public static void WriteProgram(string path)
    {
        using (FileStream f = Open())
        {
            byte[] data = new byte[start];
            int have = 0, n;
            while (have < data.Length && (n = f.Read(data, have, data.Length - have)) > 0) have += n;
            System.IO.File.WriteAllBytes(path, data);
        }
    }

    class Slice : Stream
    {
        readonly Stream s; readonly long from, size; long pos;
        public Slice(Stream s, long from, long size) { this.s = s; this.from = from; this.size = size; }
        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return size; } }
        public override long Position { get { return pos; } set { pos = value; } }
        public override void Flush() { }
        public override int Read(byte[] b, int o, int c)
        {
            if (pos >= size) return 0;
            s.Position = from + pos;
            int n = s.Read(b, o, (int)Math.Min(c, size - pos));
            pos += n;
            return n;
        }
        public override long Seek(long o, SeekOrigin w)
        {
            pos = w == SeekOrigin.Begin ? o : w == SeekOrigin.Current ? pos + o : size + o;
            return pos;
        }
        public override void SetLength(long v) { throw new NotSupportedException(); }
        public override void Write(byte[] b, int o, int c) { throw new NotSupportedException(); }
        protected override void Dispose(bool d) { if (d) s.Dispose(); base.Dispose(d); }
    }
}

// ---------------------------------------------------------------------------
// Installing
// ---------------------------------------------------------------------------

class Installer
{
    public const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\VidGrab";
    const long Needed = 1500L << 20;   // while both the packed and the unpacked files are there

    readonly Action<int, string> tell;
    readonly string home = Program.Target;
    public Installer(Action<int, string> tell) { this.tell = tell; }

    static string T(string tr, string en) { return Program.T(tr, en); }

    // Where files are unpacked first, and where the old ones go.
    string Fresh { get { return Path.Combine(home, "setup-new"); } }
    string Old { get { return Path.Combine(home, "setup-old"); } }

    public void Run()
    {
        Directory.CreateDirectory(home);
        Log.Write("installing " + Assembly.GetExecutingAssembly().GetName().Version + " to " + home + ", " + Environment.OSVersion);
        if (Directory.Exists(Path.Combine(home, ".git")))
            throw new Exception(T("Bu klasör VidGrab'ın geliştirme klasörü, üstüne kurulmaz.", "This folder is a VidGrab source checkout."));
        if (!Environment.Is64BitOperatingSystem)
            throw new Exception(T("VidGrab 64 bit Windows istiyor.", "VidGrab needs 64-bit Windows."));
        DriveInfo drive = new DriveInfo(Path.GetPathRoot(home));
        if (drive.AvailableFreeSpace < Needed)
            throw new Exception(T("Diskte yer yok: " + drive.Name + " sürücüsünde 1,5 GB boş yer gerekiyor.",
                                  "Not enough space: 1.5 GB must be free on " + drive.Name));
        Files.Delete(Fresh);
        Files.Delete(Old);
        try
        {
            Unpack();
            tell(72, T("Dosyalar yerine konuyor...", "Putting the files in place..."));
            Replace();
            tell(80, T("Tarayıcılara tanıtılıyor...", "Registering with the browsers..."));
            Python("native\\install_host.py", "--offline");
            tell(86, T("Deneniyor...", "Trying it out..."));
            string answer = Python("native\\vidgrab_host.py", "--selftest");
            if (answer.Replace(" ", "").IndexOf("\"ffmpeg\":true", StringComparison.Ordinal) < 0)
                throw new Exception(T("Yardımcı program ffmpeg'i bulamadı.", "The helper did not find ffmpeg."));
        }
        finally
        {
            Files.Delete(Fresh);
            Files.Delete(Old);
        }
        Register();
        Log.Write("installed");
        tell(100, T("Kuruldu.", "Installed."));
    }

    void Unpack()
    {
        string root = Path.GetFullPath(Fresh) + Path.DirectorySeparatorChar;
        using (ZipArchive zip = Payload.Zip())
        {
            long total = 0, done = 0;
            foreach (ZipArchiveEntry e in zip.Entries) total += e.CompressedLength;
            foreach (ZipArchiveEntry e in zip.Entries)
            {
                string path = Path.GetFullPath(Path.Combine(Fresh, e.FullName));
                if (!path.StartsWith(root, StringComparison.OrdinalIgnoreCase)) throw new Exception("unexpected path " + e.FullName);
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                using (Stream from = e.Open())
                using (FileStream to = File.Create(path))
                {
                    byte[] part = new byte[1 << 20];
                    int n; long wrote = 0;
                    while ((n = from.Read(part, 0, part.Length)) > 0)
                    {
                        to.Write(part, 0, n);
                        wrote += n;
                        if (e.CompressedLength == e.Length) Show(done + wrote, total);   // the big ones are stored
                    }
                    if (wrote != e.Length) throw new Exception(T("Dosya bozuk inmiş, tekrar indir.", "The file is damaged. Download it again."));
                }
                done += e.CompressedLength;
                Show(done, total);
            }
        }
        // The big programs are packed harder than Windows can unpack, so Python does it.
        string parts = Path.Combine(Fresh, "parts");
        using (new System.Threading.Timer(delegate { Creep(); }, null, 500, 500))
            Start(Path.Combine(Fresh, "runtime", "python.exe"), "-I \"" + Path.Combine(parts, "unpack.py") + "\" \"" + parts + "\" \"" + Fresh + "\"");
        Files.Delete(parts);
    }

    int shown;
    void Show(long done, long total)
    {
        shown = (int)(20 * done / Math.Max(1, total));
        tell(shown, T("Dosyalar çıkarılıyor...", "Unpacking..."));
    }
    void Creep() { if (shown < 70) tell(++shown, T("Dosyalar çıkarılıyor...", "Unpacking...")); }

    void Replace()
    {
        Files.StopHelper(home);
        Directory.CreateDirectory(Old);
        // These are ours entirely. In native/ there are also the log, the settings and yt-dlp's updates.
        foreach (string name in new[] { "runtime", "bin", "licenses", "chrome-extension" })
            Files.Swap(Path.Combine(Fresh, name), Path.Combine(home, name), Path.Combine(Old, name), home);
        string ytdlp = Path.Combine(home, "native", "ytdlp");
        Directory.CreateDirectory(ytdlp);
        foreach (string dir in Directory.GetDirectories(Path.Combine(Fresh, "native", "ytdlp")))
        {
            string to = Path.Combine(ytdlp, Path.GetFileName(dir));
            if (!Directory.Exists(to)) Directory.Move(dir, to);
        }
        foreach (string file in Directory.GetFiles(Path.Combine(Fresh, "native")))
            File.Copy(file, Path.Combine(home, "native", Path.GetFileName(file)), true);
        foreach (string file in Directory.GetFiles(Fresh))
            File.Copy(file, Path.Combine(home, Path.GetFileName(file)), true);
        Payload.WriteProgram(Path.Combine(home, "VidGrab.exe"));
    }

    string Python(string script, string argument)
    {
        return Start(Path.Combine(home, "runtime", "python.exe"), "-u \"" + Path.Combine(home, script) + "\" " + argument);
    }

    public static string Start(string program, string arguments)
    {
        ProcessStartInfo info = new ProcessStartInfo(program, arguments);
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardOutput = info.RedirectStandardError = true;
        info.StandardOutputEncoding = info.StandardErrorEncoding = Encoding.UTF8;
        info.EnvironmentVariables.Remove("PYTHONHOME");
        info.EnvironmentVariables.Remove("PYTHONPATH");
        info.EnvironmentVariables["PYTHONUTF8"] = "1";
        StringBuilder errors = new StringBuilder();
        using (Process p = new Process())
        {
            p.StartInfo = info;
            p.ErrorDataReceived += delegate(object o, DataReceivedEventArgs e) { if (e.Data != null) errors.AppendLine(e.Data); };
            p.Start();
            p.BeginErrorReadLine();
            string text = p.StandardOutput.ReadToEnd();
            p.WaitForExit();
            Log.Write(Path.GetFileName(program) + " " + arguments + " -> " + p.ExitCode + "\r\n" + text + errors);
            if (p.ExitCode != 0)
            {
                string[] lines = errors.ToString().Trim().Split('\n');
                throw new Exception(lines[lines.Length - 1].Trim() + " (" + p.ExitCode + ")");
            }
            return text;
        }
    }

    void Register()
    {
        string exe = Path.Combine(home, "VidGrab.exe");
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallKey))
        {
            Version v = Assembly.GetExecutingAssembly().GetName().Version;
            key.SetValue("DisplayName", "VidGrab");
            key.SetValue("DisplayVersion", v.ToString(3));
            key.SetValue("DisplayIcon", exe);
            key.SetValue("Publisher", "VidGrab");
            key.SetValue("InstallLocation", home);
            key.SetValue("URLInfoAbout", "https://github.com/yuganasan/vidgrab");
            key.SetValue("UninstallString", "\"" + exe + "\" /uninstall");
            key.SetValue("QuietUninstallString", "\"" + exe + "\" /uninstall /silent");
            key.SetValue("NoModify", 1);
            key.SetValue("NoRepair", 1);
            key.SetValue("EstimatedSize", (int)(Files.Size(home) >> 10));
        }
        try
        {
            Type type = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(type);
            object link = type.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { Files.Shortcut });
            Set(link, "TargetPath", exe);
            Set(link, "Arguments", "/guide");
            Set(link, "WorkingDirectory", home);
            Set(link, "Description", Program.T("VidGrab'ı tarayıcıya ekle", "Add VidGrab to a browser"));
            link.GetType().InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
        }
        catch (Exception e) { Log.Write("no shortcut: " + e.Message); }
    }

    static void Set(object o, string name, string value)
    {
        o.GetType().InvokeMember(name, BindingFlags.SetProperty, null, o, new object[] { value });
    }
}

static class Files
{
    public static string Shortcut
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "VidGrab.lnk"); }
    }

    public static void Delete(string dir)
    {
        for (int i = 0; Directory.Exists(dir) && i < 10; i++)
        {
            try { Directory.Delete(dir, true); return; }
            catch (IOException) { }
            catch (UnauthorizedAccessException)
            {
                foreach (string f in Directory.GetFiles(dir, "*", SearchOption.AllDirectories))
                    try { File.SetAttributes(f, FileAttributes.Normal); } catch (Exception) { }
            }
            Thread.Sleep(200);
        }
    }

    // The browser starts the helper again when it wants something, so be quick and try more than once.
    public static void Swap(string fresh, string place, string old, string home)
    {
        for (int i = 0; ; i++)
        {
            try
            {
                if (Directory.Exists(place)) Directory.Move(place, old);
                break;
            }
            catch (IOException)
            {
                if (i == 20)
                    throw new Exception(Program.T("Eski VidGrab dosyaları kullanımda. Tarayıcıyı tamamen kapatıp tekrar dene.",
                                                  "The old VidGrab files are in use. Close the browser completely and try again."));
            }
            StopHelper(home);
            Thread.Sleep(250);
        }
        Directory.Move(fresh, place);
    }

    // Only programs that run from inside VidGrab's own folder.
    public static void StopHelper(string home)
    {
        string[] ours = { Path.Combine(home, "runtime") + "\\", Path.Combine(home, "bin") + "\\" };
        foreach (string name in new[] { "python", "pythonw", "ffmpeg", "ffprobe", "node" })
            foreach (Process p in Process.GetProcessesByName(name))
                using (p)
                    try
                    {
                        string path = p.MainModule.FileName;
                        if (path.StartsWith(ours[0], StringComparison.OrdinalIgnoreCase) ||
                            path.StartsWith(ours[1], StringComparison.OrdinalIgnoreCase))
                        {
                            Log.Write("stopping " + path);
                            p.Kill();
                            p.WaitForExit(3000);
                        }
                    }
                    catch (Exception) { }   // of another user, or gone already
    }

    public static long Size(string dir)
    {
        long sum = 0;
        foreach (FileInfo f in new DirectoryInfo(dir).GetFiles("*", SearchOption.AllDirectories)) sum += f.Length;
        return sum;
    }
}

static class Uninstaller
{
    public static int Run(bool silent)
    {
        string home = Program.Target;
        string self = Application.ExecutablePath;
        // A running program cannot be deleted, so a copy does the work.
        if (self.StartsWith(home.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase))
        {
            if (!silent && MessageBox.Show(
                    Program.T("VidGrab kaldırılsın mı?\n\nİndirdiğin videolar kalır.", "Remove VidGrab?\n\nThe videos you downloaded stay."),
                    "VidGrab", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return 1;
            string copy = Path.Combine(Path.GetTempPath(), "VidGrab-uninstall-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".exe");
            File.Copy(self, copy);
            ProcessStartInfo info = new ProcessStartInfo(copy, "/uninstall " + (silent ? "/silent " : "") + "\"/dir=" + home + "\"");
            info.UseShellExecute = false;
            info.WorkingDirectory = Path.GetTempPath();
            Process.Start(info);
            return 0;
        }
        if (!File.Exists(Path.Combine(home, "native", "install_host.py")) || Directory.Exists(Path.Combine(home, ".git"))) return 1;
        try
        {
            try { Installer.Start(Path.Combine(home, "runtime", "python.exe"), "\"" + Path.Combine(home, "native", "install_host.py") + "\" --uninstall"); }
            catch (Exception e) { Log.Write("install_host.py --uninstall: " + e.Message); }
            Files.StopHelper(home);
            // By name: whatever else somebody put into this folder is not ours to delete.
            foreach (string name in new[] { "runtime", "bin", "licenses", "chrome-extension", "native", "setup-new", "setup-old" })
                Files.Delete(Path.Combine(home, name));
            foreach (string name in new[] { "VidGrab.exe", "vidgrab.xpi", "LICENSE", "Setup.bat", "setup.ps1", "setup.log" })
            {
                string path = Path.Combine(home, name);
                for (int i = 0; File.Exists(path) && i < 20; i++)
                    try { File.Delete(path); } catch (Exception) { Thread.Sleep(200); }
            }
            if (File.Exists(Files.Shortcut)) File.Delete(Files.Shortcut);
            Registry.CurrentUser.DeleteSubKeyTree(Installer.UninstallKey, false);
            if (Directory.Exists(home) && Directory.GetFileSystemEntries(home).Length == 0) Directory.Delete(home);
        }
        catch (Exception e)
        {
            if (!silent) MessageBox.Show(e.Message, "VidGrab");
            return 1;
        }
        if (!silent)
            MessageBox.Show(Program.T("VidGrab kaldırıldı. Tarayıcıdaki eklentiyi de tarayıcının eklentiler sayfasından kaldır.",
                                      "VidGrab is removed. Remove the extension on the browser's extensions page too."), "VidGrab");
        return 0;
    }
}

// ---------------------------------------------------------------------------
// Browsers
// ---------------------------------------------------------------------------

class Browser
{
    public string Name, Exe, Page;
    public string To, It, In;   // Turkish: "Chrome'a", "Chrome'u", "Chrome'da"
    public bool Chrome { get { return Page != null; } }

    static readonly string[,] Known = {
        { "chrome.exe", "Chrome", "chrome://extensions", "a", "u", "da" },
        { "msedge.exe", "Edge", "edge://extensions", "e", "i", "de" },
        { "brave.exe", "Brave", "brave://extensions", "e", "i", "de" },
        { "vivaldi.exe", "Vivaldi", "vivaldi://extensions", "ye", "yi", "de" },
        { "zen.exe", "Zen", null, "e", "i", "de" } };

    public static List<Browser> Find()
    {
        Dictionary<string, string> found = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (RegistryHive hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
            foreach (RegistryView view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
                try
                {
                    using (RegistryKey root = RegistryKey.OpenBaseKey(hive, view))
                    using (RegistryKey list = root.OpenSubKey(@"Software\Clients\StartMenuInternet"))
                    {
                        if (list == null) continue;
                        foreach (string name in list.GetSubKeyNames())
                            using (RegistryKey key = list.OpenSubKey(name + @"\shell\open\command"))
                            {
                                string exe = key == null ? null : key.GetValue(null) as string;
                                if (exe == null) continue;
                                exe = exe.Trim().TrimStart('"');
                                int end = exe.IndexOf(".exe", StringComparison.OrdinalIgnoreCase);
                                if (end < 0) continue;
                                exe = exe.Substring(0, end + 4);
                                string file = Path.GetFileName(exe);
                                // Several browsers call their program chrome.exe.
                                if (file.Equals("chrome.exe", StringComparison.OrdinalIgnoreCase) &&
                                    exe.IndexOf(@"\Google\", StringComparison.OrdinalIgnoreCase) < 0) continue;
                                if (File.Exists(exe) && !found.ContainsKey(file)) found[file] = exe;
                            }
                    }
                }
                catch (Exception e) { Log.Write("browsers: " + e.Message); }
        List<Browser> result = new List<Browser>();
        for (int i = 0; i < Known.GetLength(0); i++)
            if (found.ContainsKey(Known[i, 0]))
            {
                string n = Known[i, 1] + "'";
                result.Add(new Browser { Name = Known[i, 1], Exe = found[Known[i, 0]], Page = Known[i, 2],
                                         To = n + Known[i, 3], It = n + Known[i, 4], In = n + Known[i, 5] });
            }
        return result;
    }

    public void Open(string argument)
    {
        ProcessStartInfo info = new ProcessStartInfo(Exe, argument);
        info.UseShellExecute = false;
        try { using (Process.Start(info)) { } }
        catch (Exception e) { Log.Write("cannot start " + Exe + ": " + e.Message); }
    }
}

// ---------------------------------------------------------------------------
// The window
// ---------------------------------------------------------------------------

static class Look
{
    public static readonly Color Back = Color.FromArgb(0x17, 0x18, 0x1b), Card = Color.FromArgb(0x1f, 0x20, 0x24),
        Raised = Color.FromArgb(0x2a, 0x2c, 0x31), Edge = Color.FromArgb(0x45, 0x47, 0x4e),
        Text = Color.FromArgb(0xee, 0xee, 0xf0), Dim = Color.FromArgb(0xa5, 0xa7, 0xb0),
        Accent = Color.FromArgb(0x6f, 0x9d, 0xff), Solid = Color.FromArgb(0x3b, 0x71, 0xe8),
        SolidHover = Color.FromArgb(0x4b, 0x80, 0xf3), Good = Color.FromArgb(0x62, 0xcf, 0x97), Bad = Color.FromArgb(0xf2, 0x8b, 0x87);

    public static float Scale = 1;
    public static int S(double v) { return (int)Math.Round(v * Scale); }
    public static Font Font(float size, FontStyle style) { return new Font("Segoe UI", size, style); }

    public static GraphicsPath Round(RectangleF r, float radius)
    {
        GraphicsPath p = new GraphicsPath();
        float d = radius * 2;
        p.AddArc(r.X, r.Y, d, d, 180, 90);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }

    public static void Fill(Graphics g, Color c, double x, double y, double w, double h, double radius)
    {
        using (GraphicsPath p = Round(new RectangleF(S(x), S(y), S(w), S(h)), S(radius)))
        using (SolidBrush b = new SolidBrush(c)) g.FillPath(b, p);
    }

    public static void Write(Graphics g, string text, Font font, Color c, double x, double y)
    {
        TextRenderer.DrawText(g, text, font, new Point(S(x), S(y)), c, TextFormatFlags.NoPadding);
    }

    public static Image Icon()
    {
        using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("icon.png")) return new Bitmap(s);
    }
}

class PillButton : Button
{
    readonly bool primary;
    bool over;
    public PillButton(string text, bool primary)
    {
        this.primary = primary;
        Text = text;
        Font = Look.Font(10, primary ? FontStyle.Bold : FontStyle.Regular);
        Cursor = Cursors.Hand;
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
        Size = new Size(TextRenderer.MeasureText(text, Font).Width + Look.S(30), Look.S(38));
    }
    protected override void OnMouseEnter(EventArgs e) { over = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { over = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Parent.BackColor);
        RectangleF r = new RectangleF(1, 1, Width - 3, Height - 3);
        using (GraphicsPath p = Look.Round(r, Look.S(9)))
        {
            using (SolidBrush b = new SolidBrush(primary ? (over ? Look.SolidHover : Look.Solid) : Look.Raised)) g.FillPath(b, p);
            if (Focused && ShowFocusCues) using (Pen pen = new Pen(Look.Text, Look.S(2))) g.DrawPath(pen, p);
            else if (over && !primary) using (Pen pen = new Pen(Look.Edge)) g.DrawPath(pen, p);
        }
        TextRenderer.DrawText(g, Text, Font, ClientRectangle, primary ? Color.White : Look.Text,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
    }
}

// A picture of a step, or anything else that is drawn.
class Drawing : Control
{
    public Action<Graphics> Draw;
    public Drawing()
    {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
        SetStyle(ControlStyles.Selectable, false);
        TabStop = false;
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.Clear(Parent.BackColor);
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
        if (Draw != null) Draw(e.Graphics);
    }
}

class Wizard : Form
{
    const int W = 520, H = 640, Pad = 32;
    readonly Image icon = Look.Icon();
    readonly System.Windows.Forms.Timer clock = new System.Windows.Forms.Timer();
    Action tick;
    bool installing;

    static string T(string tr, string en) { return Program.T(tr, en); }
    static int S(double v) { return Look.S(v); }

    public Wizard(bool guide)
    {
        using (Graphics g = CreateGraphics()) Look.Scale = g.DpiX / 96f;
        Text = "VidGrab";
        Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Look.Back;
        ForeColor = Look.Text;
        Font = Look.Font(10, FontStyle.Regular);
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        ClientSize = new Size(S(W), S(H));
        StartPosition = FormStartPosition.CenterScreen;
        clock.Interval = 500;
        clock.Tick += delegate { if (tick != null) tick(); };
        clock.Start();
        FormClosing += delegate(object o, FormClosingEventArgs e) { if (installing) e.Cancel = true; };
        if (guide) PickPage(); else StartPage();
    }

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr window, int what, ref int value, int size);
    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int on = 1;
        try { DwmSetWindowAttribute(Handle, 20, ref on, 4); } catch (Exception) { }   // dark title bar
    }

    // ---- building blocks ----

    int y;
    void Clear()
    {
        tick = null;
        SuspendLayout();
        while (Controls.Count > 0) Controls[0].Dispose();
        ResumeLayout();
        y = Pad;
    }

    T1 Put<T1>(T1 c, int x, int top) where T1 : Control
    {
        c.Location = new Point(S(x), S(top));
        Controls.Add(c);
        return c;
    }

    Label Say(string text, float size, FontStyle style, Color color, int gap)
    {
        Label l = new Label();
        l.Text = text;
        l.UseMnemonic = false;
        l.Font = Look.Font(size, style);
        l.ForeColor = color;
        l.AutoSize = true;
        l.MaximumSize = new Size(S(W - 2 * Pad), 0);
        Put(l, Pad - 3, y);
        y += (int)Math.Ceiling(l.PreferredHeight / Look.Scale) + gap;
        return l;
    }

    void Picture(int height, int gap, Action<Graphics> draw)
    {
        Drawing d = new Drawing();
        d.Size = new Size(S(W - 2 * Pad), S(height));
        d.Draw = draw;
        Put(d, Pad, y);
        y += height + gap;
    }

    void Logo()
    {
        Picture(72, 18, delegate(Graphics g) { g.DrawImage(icon, new Rectangle(0, 0, S(72), S(72))); });
    }

    PillButton Foot(string text, bool primary, bool right, Action click)
    {
        PillButton b = new PillButton(text, primary);
        b.Click += delegate { click(); };
        Controls.Add(b);
        b.Location = new Point(right ? ClientSize.Width - S(Pad) - b.Width : S(Pad), ClientSize.Height - S(28) - b.Height);
        if (primary) { AcceptButton = b; ActiveControl = b; }
        return b;
    }

    // ---- 1: start ----

    void StartPage()
    {
        Clear();
        bool again = File.Exists(Path.Combine(Program.Target, "native", "install_host.py"));
        Logo();
        Say(again ? T("VidGrab'ı güncelle", "Update VidGrab") : T("VidGrab'ı kur", "Install VidGrab"), 20, FontStyle.Bold, Look.Text, 10);
        Say(T("Tarayıcıda izlediğin videoları tek tıkla MP4 veya MP3 olarak indirir.",
              "Saves the videos you watch in your browser as MP4 or MP3 with one click."), 11, FontStyle.Regular, Look.Text, 22);
        Say(T("Gereken her şey bu dosyanın içinde. Yönetici izni istemez.",
              "Everything it needs is in this file. It does not ask for administrator rights."), 10, FontStyle.Regular, Look.Dim, 8);
        Say(T("Kurulacağı yer: ", "Folder: ") + Program.Target, 10, FontStyle.Regular, Look.Dim, 8);
        if (again) Say(T("Şu an inen bir video varsa durur, sonra devam ettirebilirsin.",
                         "A download that is running now will pause. You can resume it afterwards."), 10, FontStyle.Regular, Look.Dim, 8);
        Foot(again ? T("Güncelle", "Update") : T("Kur", "Install"), true, true, WorkPage);
    }

    // ---- 2: installing ----

    void WorkPage()
    {
        Clear();
        Logo();
        Say(T("Kuruluyor", "Installing"), 20, FontStyle.Bold, Look.Text, 14);
        int percent = 0;
        string step = T("Başlıyor...", "Starting...");
        Label text = Say(step, 11, FontStyle.Regular, Look.Dim, 14);
        Drawing bar = new Drawing();
        bar.Size = new Size(S(W - 2 * Pad), S(10));
        bar.Draw = delegate(Graphics g)
        {
            Look.Fill(g, Look.Raised, 0, 0, W - 2 * Pad - 1, 8, 4);
            if (percent > 1) Look.Fill(g, Look.Solid, 0, 0, Math.Max(8, (W - 2 * Pad - 1) * percent / 100.0), 8, 4);
        };
        Put(bar, Pad, y);
        y += 28;
        Say(T("Bir dakika kadar sürebilir.", "This can take about a minute."), 10, FontStyle.Regular, Look.Dim, 0);

        installing = true;
        bool before = File.Exists(Marker(true)) || File.Exists(Marker(false));
        Thread t = new Thread(delegate()
        {
            Exception problem = null;
            try
            {
                new Installer(delegate(int p, string s)
                {
                    BeginInvoke((Action)delegate { if (bar.IsDisposed) return; percent = p; text.Text = s; bar.Invalidate(); });
                }).Run();
            }
            catch (Exception e) { problem = e; Log.Write("FAILED: " + e); }
            BeginInvoke((Action)delegate
            {
                installing = false;
                if (problem != null) FailPage(problem.Message);
                else if (before) DonePage(true);
                else PickPage();
            });
        });
        t.IsBackground = true;
        t.Start();
    }

    void FailPage(string message)
    {
        Clear();
        Logo();
        Say(T("Kurulamadı", "It did not work"), 20, FontStyle.Bold, Look.Bad, 12);
        Say(message, 11, FontStyle.Regular, Look.Text, 20);
        Say(T("Ayrıntılar: ", "Details: ") + Log.File, 10, FontStyle.Regular, Look.Dim, 0);
        Foot(T("Günlüğü aç", "Show the log"), false, false, delegate { try { Process.Start("notepad.exe", "\"" + Log.File + "\""); } catch (Exception) { } });
        Foot(T("Tekrar dene", "Try again"), true, true, WorkPage);
    }

    // ---- 3: which browser ----

    void PickPage()
    {
        TopMost = false;
        List<Browser> all = Browser.Find();
        if (all.Count == 1) { Guide(all[0], false); return; }
        Clear();
        Logo();
        Say(all.Count == 0 ? T("Desteklenen tarayıcı yok", "No supported browser")
                           : T("Son adım: hangi tarayıcı?", "Last step: which browser?"), 20, FontStyle.Bold, Look.Text, 10);
        Say(all.Count == 0
              ? T("VidGrab Chrome, Edge, Brave, Vivaldi ve Zen'de çalışır. Birini kurduktan sonra Başlat menüsünden VidGrab'ı aç.",
                  "VidGrab works in Chrome, Edge, Brave, Vivaldi and Zen. Install one of them, then open VidGrab from the Start menu.")
              : T("Birden fazla kullanıyorsan sonra Başlat menüsündeki VidGrab'dan diğerini de eklersin.",
                  "If you use more than one, add the others later through VidGrab in the Start menu."), 10, FontStyle.Regular, Look.Dim, 20);
        foreach (Browser found in all)
        {
            Browser b = found;
            PillButton button = new PillButton(b.Name, false);
            button.Font = Look.Font(12, FontStyle.Bold);
            button.Size = new Size(S(W - 2 * Pad), S(52));
            button.Click += delegate { Guide(b, true); };
            Put(button, Pad, y);
            y += 62;
        }
        if (all.Count == 0) Foot(T("Kapat", "Close"), true, true, Close);
    }

    // ---- 4: how to add it ----

    static string Marker(bool chrome) { return Path.Combine(Program.Target, "native", chrome ? "connected-chrome" : "connected-firefox"); }

    void Guide(Browser b, bool choice)
    {
        Clear();
        y = 20;
        // Beside the browser and above it, because the last step is a drag from here to there.
        TopMost = true;
        Rectangle area = Screen.FromControl(this).WorkingArea;
        Location = new Point(area.Right - Width - S(16), area.Bottom - Height - S(16));
        Say(T(b.To + " ekle", "Add it to " + b.Name), 17, FontStyle.Bold, Look.Text, 10);

        if (b.Chrome) ChromeSteps(b); else ZenSteps(b);

        DateTime since = DateTime.UtcNow;
        string marker = Marker(b.Chrome);
        int beat = 0;
        Label wait = new Label();
        wait.AutoSize = true;
        wait.ForeColor = Look.Dim;
        wait.Text = T("Eklenmesi bekleniyor", "Waiting for it");
        Controls.Add(wait);
        wait.Location = new Point(S(Pad - 3), ClientSize.Height - S(28) - S(29));
        if (choice) Foot(T("Geri", "Back"), false, true, PickPage);
        else Foot(T("Sonra yaparım", "Later"), false, true, Close);
        tick = delegate
        {
            wait.Text = T("Eklenmesi bekleniyor", "Waiting for it") + new string('.', beat++ % 4);
            if (File.Exists(marker) && File.GetLastWriteTimeUtc(marker) >= since) DonePage(false);
        };
    }

    void Step(int number, string text)
    {
        Drawing d = new Drawing();
        d.Size = new Size(S(26), S(26));
        d.Draw = delegate(Graphics g)
        {
            Look.Fill(g, Look.Solid, 0, 0, 25, 25, 12);
            TextRenderer.DrawText(g, number.ToString(), Look.Font(10, FontStyle.Bold), new Rectangle(0, 0, S(26), S(25)), Color.White,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
        };
        Put(d, Pad, y);
        Label l = new Label();
        l.Text = text;
        l.UseMnemonic = false;
        l.Font = Look.Font(10.5f, FontStyle.Regular);
        l.AutoSize = true;
        l.MaximumSize = new Size(S(W - 2 * Pad - 36), 0);
        Put(l, Pad + 34, y + 2);
        y += Math.Max(26, (int)Math.Ceiling(l.PreferredHeight / Look.Scale) + 2) + 8;
    }

    void Copy(string text)
    {
        try { Clipboard.SetDataObject(text, true, 5, 100); } catch (Exception) { }   // another program is using it
    }

    void ChromeSteps(Browser b)
    {
        const int inner = W - 2 * Pad;
        Font small = Look.Font(9, FontStyle.Regular);

        Step(1, T("Butona bas. " + b.Name + " açılınca adres çubuğuna yapıştır (Ctrl+V), Enter'a bas.",
                  "Press the button. In " + b.Name + ", paste into the address bar (Ctrl+V) and press Enter."));
        PillButton open = new PillButton(T("Adresi kopyala ve " + b.It + " aç", "Copy the address and open " + b.Name), true);
        open.Click += delegate { Copy(b.Page); b.Open("--new-window about:blank"); };
        Put(open, Pad + 34, y);
        y += 52;

        bool left = b.Name == "Edge";
        Step(2, left ? T("Sol taraftaki \"Geliştirici modu\"nu aç. Hep açık kalsın.", "Turn on \"Developer mode\" on the left. Leave it on.")
                     : T("Sağ üstteki \"Geliştirici modu\"nu aç. Hep açık kalsın.", "Turn on \"Developer mode\" at the top right. Leave it on."));
        int frame = 0;
        Drawing page = new Drawing();
        page.Size = new Size(S(inner), S(92));
        page.Draw = delegate(Graphics g)
        {
            bool on = frame % 6 >= 2;
            Look.Fill(g, Look.Card, 0, 0, inner - 1, 91, 10);
            Look.Fill(g, Look.Raised, 12, 10, inner - 25, 20, 10);
            Look.Write(g, b.Page, small, Look.Dim, 24, 12);
            string mode = T("Geliştirici modu", "Developer mode");
            int wide = (int)(TextRenderer.MeasureText(mode, small).Width / Look.Scale);
            int x = left ? 16 : inner - wide - 60;
            using (GraphicsPath p = Look.Round(new RectangleF(S(x - 6), S(40), S(wide + 52), S(28)), S(8)))
            using (Pen pen = new Pen(Look.Accent, S(2))) g.DrawPath(pen, p);
            Look.Write(g, mode, small, Look.Text, x + 2, 46);
            Look.Fill(g, on ? Look.Solid : Look.Edge, x + wide + 8, 46, 30, 16, 8);
            Look.Fill(g, Color.White, x + wide + (on ? 24 : 10), 48, 12, 12, 6);
            for (int i = 0; i < 3; i++) Look.Fill(g, Look.Raised, left ? 220 + i * 78 : 16 + i * 78, 44, 68, 36, 6);
        };
        Put(page, Pad, y);
        y += 92 + 16;
        System.Windows.Forms.Timer blink = new System.Windows.Forms.Timer();
        blink.Interval = 450;
        blink.Tick += delegate { frame++; page.Invalidate(); };
        blink.Start();
        page.Disposed += delegate { blink.Dispose(); };

        Step(3, T("Bu kutuyu tut, " + b.In + "ki o sayfanın üstüne sürükleyip bırak.",
                  "Grab this box, drag it onto that page in " + b.Name + " and let go."));
        string folder = Path.Combine(Program.Target, "chrome-extension");
        bool over = false;
        Drawing tile = new Drawing();
        tile.Size = new Size(S(inner), S(84));
        tile.Cursor = Cursors.Hand;
        tile.Draw = delegate(Graphics g)
        {
            Look.Fill(g, over ? Look.Raised : Look.Card, 1, 1, inner - 3, 81, 12);
            using (GraphicsPath p = Look.Round(new RectangleF(S(1), S(1), S(inner - 3), S(81)), S(12)))
            using (Pen pen = new Pen(Look.Accent, S(2))) { pen.DashStyle = DashStyle.Dash; g.DrawPath(pen, p); }
            g.DrawImage(icon, new Rectangle(S(20), S(17), S(48), S(48)));
            Look.Write(g, "VidGrab", Look.Font(13, FontStyle.Bold), Look.Text, 84, 18);
            Look.Write(g, T("Beni " + b.To + " sürükle", "Drag me to " + b.Name), Look.Font(10, FontStyle.Regular), Look.Dim, 84, 44);
        };
        tile.MouseEnter += delegate { over = true; tile.Invalidate(); };
        tile.MouseLeave += delegate { over = false; tile.Invalidate(); };
        tile.MouseDown += delegate(object o, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            // What Explorer would hand over for this folder.
            DataObject data = new DataObject(DataFormats.FileDrop, new[] { folder });
            tile.DoDragDrop(data, DragDropEffects.Copy | DragDropEffects.Link | DragDropEffects.Move);
        };
        Put(tile, Pad, y);
        y += 84 + 10;

        LinkLabel other = new LinkLabel();
        other.Text = T("Sürüklemek olmuyor mu?", "Dragging does not work?");
        other.LinkColor = other.ActiveLinkColor = Look.Accent;
        other.AutoSize = true;
        other.Font = Look.Font(9.5f, FontStyle.Regular);
        other.LinkClicked += delegate
        {
            Copy(folder);
            MessageBox.Show(this, T("O sayfada \"Paketlenmemiş öğe yükle\"ye bas. Açılan pencerede \"Klasör\" kutusuna yapıştır (Ctrl+V) ve \"Klasör Seç\"e bas.\n\nKlasörün yolu kopyalandı:\n",
                                    "Press \"Load unpacked\" on that page. In the window that opens, paste into the \"Folder\" box (Ctrl+V) and press \"Select Folder\".\n\nThe folder's path is copied:\n") + folder, "VidGrab");
        };
        Put(other, Pad - 3, y);
    }

    void ZenSteps(Browser b)
    {
        const string setting = "xpinstall.signatures.required";
        Step(1, T("Butona bas. Zen açılınca adres çubuğuna yapıştır (Ctrl+V), Enter'a bas. Uyarı çıkarsa kabul et.",
                  "Press the button. In Zen, paste into the address bar (Ctrl+V) and press Enter. Accept the warning if there is one."));
        PillButton first = new PillButton(T("Adresi kopyala ve Zen'i aç", "Copy the address and open Zen"), true);
        first.Click += delegate { Copy("about:config"); b.Open("-new-window about:blank"); };
        Put(first, Pad + 34, y);
        y += 56;
        Step(2, T("Oradaki arama kutusuna şunu yapıştır:", "Paste this into the search box there:") + "\n" + setting + "\n" +
                T("Yanında \"true\" yazıyorsa üstüne çift tıkla, \"false\" olsun.", "If it says \"true\", double-click it so that it says \"false\"."));
        PillButton second = new PillButton(T("Ayarın adını kopyala", "Copy the name of the setting"), false);
        second.Click += delegate { Copy(setting); };
        Put(second, Pad + 34, y);
        y += 56;
        Step(3, T("Butona bas, Zen'de çıkan pencerede \"Ekle\"ye bas.", "Press the button, then press \"Add\" in the window that Zen shows."));
        PillButton third = new PillButton(T("VidGrab'ı Zen'e gönder", "Send VidGrab to Zen"), true);
        third.Click += delegate { b.Open("\"" + Path.Combine(Program.Target, "vidgrab.xpi") + "\""); };
        Put(third, Pad + 34, y);
    }

    // ---- 5: done ----

    void DonePage(bool updated)
    {
        Clear();
        TopMost = false;
        Picture(72, 18, delegate(Graphics g)
        {
            Look.Fill(g, Color.FromArgb(40, Look.Good), 0, 0, 71, 71, 35);
            using (Pen p = new Pen(Look.Good, S(6)))
            {
                p.StartCap = p.EndCap = LineCap.Round;
                p.LineJoin = LineJoin.Round;
                g.DrawLines(p, new[] { new Point(S(21), S(37)), new Point(S(32), S(48)), new Point(S(51), S(25)) });
            }
        });
        Say(T("Tamam, VidGrab hazır", "VidGrab is ready"), 20, FontStyle.Bold, Look.Text, 12);
        if (updated)
            Say(T("Güncellendi. Tarayıcıyı tamamen kapatıp aç, yeni sürüm öyle başlar.",
                  "It is updated. Close the browser completely and open it again to start the new version."), 11, FontStyle.Regular, Look.Text, 14);
        else
        {
            Say(T("Açık olan video sayfalarını yenile. Fareyi videonun üstüne getirince sağ üstünde indirme butonu çıkar.",
                  "Reload the pages with videos you already have open. Point at a video and the download button appears at its top right."), 11, FontStyle.Regular, Look.Text, 14);
            Say(T("Videolar İndirilenler klasöründeki VidGrab klasörüne iner.", "Videos are saved in the VidGrab folder inside Downloads."), 11, FontStyle.Regular, Look.Text, 14);
        }
        Say(T("Bu klasörü silme veya taşıma: ", "Do not delete or move this folder: ") + Program.Target, 10, FontStyle.Regular, Look.Dim, 0);
        Foot(T("Başka tarayıcıya ekle", "Add to another browser"), false, false, PickPage);
        Foot(T("Bitir", "Finish"), true, true, Close);
    }
}
