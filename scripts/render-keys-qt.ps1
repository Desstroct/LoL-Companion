# Draws every .svg of a folder with the Stream Deck app's own Qt library (<name>.qt.png next to it): what a key
# really looks like, unlike a browser (Qt ignores clip paths and font lists). Windows, Stream Deck installed. From Git Bash:
#   QT_PLUGIN_PATH='C:\Program Files\Elgato\StreamDeck' QT_FORCE_STDERR_LOGGING=1 \
#   PATH="/c/Program Files/Elgato/StreamDeck:$PATH" timeout 25 pwsh -NoProfile -STA -File scripts/render-keys-qt.ps1 "C:/folder"
# Without these variables Qt does not find its modules and waits for ever.
param([string]$dir)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.IO;
public static class Q {
  const string C="Qt6Core.dll", G="Qt6Gui.dll";
  [DllImport("kernel32",SetLastError=true,CharSet=CharSet.Unicode)] static extern IntPtr LoadLibraryEx(string f, IntPtr h, uint fl);
  [DllImport(G,EntryPoint="??0QGuiApplication@@QEAA@AEAHPEAPEADH@Z")] static extern IntPtr App(IntPtr t, IntPtr argc, IntPtr argv, int flags);
  [DllImport(C,EntryPoint="??0QString@@QEAA@PEBVQChar@@_J@Z",CharSet=CharSet.Unicode)] static extern IntPtr Str(IntPtr t, string s, long n);
  [DllImport(G,EntryPoint="??0QImage@@QEAA@AEBVQString@@PEBD@Z")] static extern IntPtr Img(IntPtr t, IntPtr s, IntPtr fmt);
  [DllImport(G,EntryPoint="?isNull@QImage@@QEBA_NXZ")] [return:MarshalAs(UnmanagedType.U1)] static extern bool IsNull(IntPtr t);
  [DllImport(G,EntryPoint="?save@QImage@@QEBA_NAEBVQString@@PEBDH@Z")] [return:MarshalAs(UnmanagedType.U1)] static extern bool Save(IntPtr t, IntPtr s, IntPtr fmt, int q);
  static IntPtr Z(int n){var p=Marshal.AllocHGlobal(n);for(int i=0;i<n;i++)Marshal.WriteByte(p,i,0);return p;}
  static IntPtr S(string s){var p=Z(64);Str(p,s,s.Length);return p;}
  public static void Run(string dir){
    foreach(var d in new[]{C,G}) if(LoadLibraryEx(@"C:\Program Files\Elgato\StreamDeck\"+d,IntPtr.Zero,8)==IntPtr.Zero) throw new Exception(d+" "+Marshal.GetLastWin32Error());
    var argc=Z(8);Marshal.WriteInt32(argc,1);var argv=Z(16);Marshal.WriteIntPtr(argv,Marshal.StringToHGlobalAnsi("x"));
    Console.WriteLine("libs loaded");App(Z(256),argc,argv,0x060000);Console.WriteLine("app ok");
    foreach(var f in Directory.GetFiles(dir,"*.svg")){var im=Z(128);Img(im,S(f.Replace('\\','/')),IntPtr.Zero);Console.Out.Flush();Console.WriteLine(Path.GetFileName(f)+" null="+IsNull(im)+" saved="+Save(im,S(f.Replace('\\','/').Replace(".svg",".qt.png")),IntPtr.Zero,-1));}
  }
}
'@
[Q]::Run($dir)
[Environment]::Exit(0)
