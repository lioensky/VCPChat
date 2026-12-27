use std::{io::Read, mem::{size_of, zeroed}, ptr::null_mut, sync::{OnceLock, atomic::{AtomicU32,Ordering::*}}, thread, time::{Duration,Instant}};
use windows_sys::Win32::{Foundation::*, Graphics::{Dwm::*,Gdi::*}, System::Threading::*, UI::{Accessibility::*,HiDpi::*,WindowsAndMessaging::*}};

const DIRTY:u32=1;
const MOVING:u32=2;
static FLAGS:AtomicU32=AtomicU32::new(0);
// Bounded interest mask. Collisions only cause extra scans. Publish after enumeration.
static INTEREST:[AtomicU32;128]=[const { AtomicU32::new(0) };128];
fn slot(h:HWND)->(usize,u32) {
    let n=(h as usize).wrapping_mul(2654435761)>>20;
    ((n>>5)&127,1<<(n&31))
}
static WORKER:OnceLock<thread::Thread>=OnceLock::new();
unsafe extern "system" fn event(_:HWINEVENTHOOK, kind:u32, hwnd:HWND, obj:i32, child:i32, _:u32, _:u32) {
    if obj!=0 || child!=0 {return;}
    if kind==EVENT_OBJECT_LOCATIONCHANGE {
        let (i,bit)=slot(hwnd);
        if INTEREST[i].load(Relaxed)&bit==0 {return;}
    }
    if FLAGS.load(Relaxed)&MOVING!=0 && kind!=EVENT_SYSTEM_MOVESIZEEND {return;}
    if kind==EVENT_SYSTEM_MOVESIZEEND {FLAGS.fetch_and(!MOVING,Release);}
    let bits=if kind==EVENT_SYSTEM_MOVESIZESTART {MOVING|DIRTY} else {DIRTY};
    if FLAGS.fetch_or(bits,Release)&DIRTY==0 {if let Some(w)=WORKER.get(){w.unpark();}}
}
struct Scan {interest:[u32;128],target:HWND, found:bool, origin:POINT, size:[i32;2], rects:Vec<[i32;4]>}
unsafe extern "system" fn visit(h:HWND, data:LPARAM)->BOOL {
    let s=&mut *(data as *mut Scan);
    if h==s.target {s.found=true;return 0;}
    if IsWindowVisible(h)==0 || IsIconic(h)!=0 {return 1;}
    let ex=GetWindowLongW(h,GWL_EXSTYLE) as u32;

    if ex & (WS_EX_LAYERED|WS_EX_TRANSPARENT|WS_EX_NOREDIRECTIONBITMAP)!=0 {return 1;}
    let mut r:RECT=zeroed();
    if DwmGetWindowAttribute(h,DWMWA_EXTENDED_FRAME_BOUNDS as u32,(&mut r as *mut RECT).cast(),size_of::<RECT>() as u32)<0 {return 1;}
    let (i,bit)=slot(h);s.interest[i]|=bit;
    let x=s.origin.x; let y=s.origin.y;
    let b=[(r.left-x+12).max(0),(r.top-y+12).max(0),(r.right-x-12).min(s.size[0]),(r.bottom-y-12).min(s.size[1])];
    if b[2]<=b[0] || b[3]<=b[1] {return 1;}
    let mut cloak=0u32;
    if DwmGetWindowAttribute(h,DWMWA_CLOAKED as u32,(&mut cloak as *mut u32).cast(),4)<0 || cloak!=0 {return 1;}
    let region=CreateRectRgn(0,0,0,0);
    if region.is_null(){return 1;}
    let shape=GetWindowRgn(h,region);
    DeleteObject(region);
    if shape!=0 {return 1;} // explicit custom regions: never infer opaque bounds
    if s.rects.len()<64 {s.rects.push(b);}
    1
}
unsafe fn sample(h:HWND)->String {
    let mut r:RECT=zeroed(); let mut p:POINT=zeroed();
    if IsWindowVisible(h)==0 || IsIconic(h)!=0 || GetClientRect(h,&mut r)==0 || ClientToScreen(h,&mut p)==0 {return "null".into();}
    let mut s=Scan{interest:[0;128],target:h,found:false,origin:p,size:[r.right,r.bottom],rects:Vec::new()};
    EnumWindows(Some(visit),(&mut s as *mut Scan) as isize);
    let (i,bit)=slot(h);s.interest[i]|=bit;
    for (cell,value) in INTEREST.iter().zip(s.interest){cell.store(value,Relaxed);}
    if !s.found || s.rects.is_empty(){return "null".into();}
    format!("[{}, {}, {:?}]",r.right,r.bottom,s.rects)
}
fn worker(id:usize) {
    unsafe{SetThreadPriority(GetCurrentThread(),THREAD_PRIORITY_BELOW_NORMAL);}
    WORKER.set(thread::current()).unwrap();
    let profile=std::env::var_os("VCP_VISIBILITY_PROFILE").is_some();
    let mut last=String::new(); let mut over=0; let mut sent=Instant::now();
    loop {
        let bits=FLAGS.fetch_and(!DIRTY,AcqRel);
        if bits&MOVING!=0 {
            if last!="null" {println!("null");last="null".into();}
            // Missed move-end is safe: stop freezing until a fresh transition.
            thread::sleep(Duration::from_millis(150));
            thread::park_timeout(Duration::from_secs(5)); continue;
        }
        let start=Instant::now();
        let mut next=unsafe{sample(id as HWND)};
        if profile {eprintln!("scan_us {}",start.elapsed().as_micros());}
        if start.elapsed()>Duration::from_millis(12) {over+=1;next="null".into();} else {over=0;}
        if over>=3 {return;}
        if FLAGS.load(Acquire)!=0 {next="null".into();}
        if next!=last || (next!="null" && sent.elapsed()>=Duration::from_secs(5)) {
            println!("{next}");last=next;sent=Instant::now();
        }
        thread::sleep(Duration::from_millis(150));
        if FLAGS.load(Acquire)==0 {thread::park_timeout(Duration::from_secs(5));}
    }
}
fn main(){unsafe{
    let id=std::env::args().nth(1).unwrap().parse::<usize>().unwrap();
    if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)==0 || IsWindow(id as HWND)==0 {return;}
    let mut hooks=Vec::new();
    for kind in [EVENT_SYSTEM_FOREGROUND,EVENT_SYSTEM_MOVESIZESTART,EVENT_SYSTEM_MOVESIZEEND,EVENT_SYSTEM_MINIMIZESTART,EVENT_SYSTEM_MINIMIZEEND,EVENT_OBJECT_SHOW,EVENT_OBJECT_HIDE,EVENT_OBJECT_DESTROY,EVENT_OBJECT_REORDER,EVENT_OBJECT_LOCATIONCHANGE] {
        let hook=SetWinEventHook(kind,kind,null_mut(),Some(event),0,0,WINEVENT_OUTOFCONTEXT);
        if hook.is_null(){return;} hooks.push(hook);
    }
    thread::spawn(||{let _=std::io::stdin().read(&mut [0]);std::process::exit(0)});
    thread::spawn(move||{worker(id);std::process::exit(1)});
    let mut msg:MSG=zeroed();
    while GetMessageW(&mut msg,null_mut(),0,0)>0 {DispatchMessageW(&msg);}
    for hook in hooks {UnhookWinEvent(hook);}
}}
