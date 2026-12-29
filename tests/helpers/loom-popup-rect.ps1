param([int]$TestProcess)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class LoomRects {
 public delegate bool Callback(IntPtr w,IntPtr arg);
 [DllImport("user32.dll")] static extern bool EnumWindows(Callback cb,IntPtr a);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
 [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr w,out int id);
 [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w,out Rect r);
 [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr a);
 [DllImport("user32.dll")] static extern int GetClassName(IntPtr w,StringBuilder name,int size);
 struct Rect { public int x,y,right,bottom; }
 public static void Read(int pid){
 SetThreadDpiAwarenessContext(new IntPtr(-4));
 EnumWindows(delegate(IntPtr w,IntPtr arg){int id; Rect r; GetWindowThreadProcessId(w,out id);
 if(id==pid && IsWindowVisible(w) && GetWindowRect(w,out r)){var s=new StringBuilder(128);GetClassName(w,s,128);Console.WriteLine("{0} {1} {2} {3} {4}",s,r.x,r.y,r.right-r.x,r.bottom-r.y);}return true;},IntPtr.Zero);
 }
}
'@
[LoomRects]::Read($TestProcess)
