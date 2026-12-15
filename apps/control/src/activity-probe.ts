import {execFile} from 'node:child_process';

/*
 * What the activity collector (activity.ts) reads from the host, one call per item so it reads only what the owner switched on.
 *
 * macOS (MacActivityProbe), chosen to work without permission prompts where possible:
 *  - Front app: `lsappinfo front` prints the ASN of the front application, `lsappinfo info -only name -only bundleid -only pid <ASN>`
 *    its display name, bundle id and pid (lsappinfo(8): "front  Show the front application", "info [-only information-item-key]").
 *    lsappinfo asks LaunchServices of the login session, so it needs no TCC permission (unlike `osascript` → System Events, which
 *    raises an Automation prompt). loginwindow / ScreenSaverEngine in front means the screen is locked.
 *  - Idle time: `ioreg -c IOHIDSystem -d 4 -r -k HIDIdleTime` (ioreg(8)) prints the IOHIDSystem property HIDIdleTime, the nanoseconds
 *    since the last HID (keyboard, mouse, trackpad) event. It is the registry value behind CGEventSourceSecondsSinceLastEventType
 *    (Apple: Quartz Event Services, https://developer.apple.com/documentation/coregraphics/cgeventsource/secondssincelasteventtype(_:_:)),
 *    readable without permission. Only the number is read: never which key or where.
 *  - Window title: the Accessibility API, AXUIElementCreateApplication(pid) → kAXFocusedWindowAttribute → kAXTitleAttribute
 *    (https://developer.apple.com/documentation/applicationservices/1462085-axuielementcopyattributevalue) through JXA
 *    (`osascript -l JavaScript`, ObjC bridge). It needs the Accessibility permission of the program running Control
 *    (AXIsProcessTrusted, https://developer.apple.com/documentation/applicationservices/1460720-axisprocesstrusted); without it the
 *    script answers needs_accessibility and the web app explains where to allow it. CGWindowListCopyWindowInfo is not used: window
 *    names there need the Screen Recording permission, which would also expose screen contents.
 *  - Browser tab: Chromium browsers answer `mode of front window` ('normal' | 'incognito') and `URL of active tab of front window`
 *    over AppleScript (Chrome's scripting.sdef). Apple Events to another app need the Automation permission
 *    (https://developer.apple.com/documentation/bundleresources/information-property-list/nsappleeventsusagedescription): macOS asks
 *    once per browser; a refusal (-1743) is reported as needs, and the collector waits before asking again. Only the host name is kept.
 *    Safari and Firefox are not asked: Safari's AppleScript cannot tell a private window apart, Firefox has no URL scripting.
 *
 * Linux (LinuxActivityProbe): see its comment: logind idle hint, X11 front window through xprop, nothing on Wayland / headless.
 */

export interface FrontApp {name:string;bundleId:string|null;pid:number|null}
export interface WindowTitleResult {title:string|null;permission:'granted'|'needed'|'unknown'}
export interface BrowserTabResult {url:string|null;private:boolean|null;permission:'granted'|'needed'|'unknown'}
export interface ActivityProbe {
 readonly platform:string;
 readonly supported:boolean;
 /** Why nothing or only part is collected (shown in the collector status), when known. */
 readonly unsupportedReason?:string|null;
 frontApp():Promise<FrontApp|null>;
 /** Seconds since the last keyboard/mouse input, or null when unknown. */
 idleSeconds():Promise<number|null>;
 windowTitle(pid:number):Promise<WindowTitleResult>;
 /** The active tab of a Chromium browser's front window (`bundleId` must be one of chromiumBrowsers). */
 browserTab(bundleId:string):Promise<BrowserTabResult>;
}
/** Runs a program without a shell and returns its standard output. */
export type CommandRunner=(file:string,args:readonly string[],timeoutMs:number)=>Promise<string>;

/** Browsers whose AppleScript dictionary has `mode` and `URL of active tab` (Chrome's scripting.sdef). */
export const chromiumBrowsers=new Set(['com.google.Chrome','com.google.Chrome.beta','com.google.Chrome.dev','com.google.Chrome.canary','com.brave.Browser','com.microsoft.edgemac','org.chromium.Chromium','com.vivaldi.Vivaldi']);
/** Browsers whose private windows can only be recognised by title (Firefox) or not at all (Safari). */
export const otherBrowsers=new Set(['com.apple.Safari','com.apple.SafariTechnologyPreview','org.mozilla.firefox','org.mozilla.firefoxdeveloperedition','company.thebrowser.Browser','com.operasoftware.Opera']);
/** Apps in front while the screen is locked or the screen saver runs. */
export const lockApps=new Set(['com.apple.loginwindow','com.apple.ScreenSaver.Engine','loginwindow','ScreenSaverEngine']);

const unquote=(value:string|undefined)=>value===undefined||/^\[\s*NULL\s*\]$/.test(value)?null:value.replace(/^"|"$/g,'');
/** Parses `lsappinfo info -only name -only bundleid -only pid <ASN>`: `"Name" ASN:…: (in front)`, `bundleID="…"`, `pid = 123`. */
export function parseLsappinfo(text:string):FrontApp|null{
 const name=/^\s*"((?:[^"\\]|\\.)*)"\s+ASN:/m.exec(text)?.[1]??null;
 const bundle=/bundleID=("[^"\n]*"|\[\s*NULL\s*\])/.exec(text)?.[1];
 const pid=/\bpid\s*=\s*(\d+)/.exec(text)?.[1];
 const bundleId=unquote(bundle);
 if(!name&&!bundleId)return null;
 return {name:name??bundleId!,bundleId,pid:pid?Number(pid):null};
}
/** The ASN `lsappinfo front` printed (`ASN:0x0-0x1001:`), or null. */
export function parseFrontAsn(text:string):string|null{return /ASN:0x[0-9a-f]+-0x[0-9a-f]+:/i.exec(text)?.[0]??null;}
/** Seconds from `ioreg … -k HIDIdleTime` (`"HIDIdleTime" = 123456789` in nanoseconds), or null. */
export function parseHidIdle(text:string):number|null{
 const match=/"HIDIdleTime"\s*=\s*(\d+)/.exec(text);
 if(!match)return null;
 const ns=Number(match[1]);
 return Number.isFinite(ns)?Math.floor(ns/1e9):null;
}

/** JXA: the focused window's title of app `pid`, or needs_accessibility. Prints JSON. */
export const windowTitleScript='function run(argv){ObjC.import("ApplicationServices");if(!$.AXIsProcessTrusted())return JSON.stringify({status:"needs_accessibility"});var app=$.AXUIElementCreateApplication(parseInt(argv[0],10));var w=Ref();if($.AXUIElementCopyAttributeValue(app,"AXFocusedWindow",w)!==0)return JSON.stringify({status:"ok",title:null});var t=Ref();if($.AXUIElementCopyAttributeValue(w[0],"AXTitle",t)!==0)return JSON.stringify({status:"ok",title:null});var s=ObjC.castRefToObject(t[0]);return JSON.stringify({status:"ok",title:s?s.js:null});}';
/** AppleScript for a Chromium browser (bundle id from chromiumBrowsers only): mode, newline, URL of the active tab. */
export const browserTabScript=(bundleId:string)=>'tell application id "'+bundleId+'"\nif (count of windows) is 0 then return ""\nset w to front window\nreturn (mode of w) & linefeed & (URL of active tab of w)\nend tell';
/** Parses browserTabScript's answer. */
export function parseBrowserTab(text:string):{url:string|null;private:boolean|null}{
 const [mode='',url='']=text.trim().split(/\r?\n/);
 if(!mode&&!url)return {url:null,private:null};
 return {url:url.trim()||null,private:mode.trim()==='normal'?false:true};
}

const defaultRunner:CommandRunner=(file,args,timeoutMs)=>new Promise((resolve,reject)=>{
 execFile(file,[...args],{timeout:timeoutMs,maxBuffer:256*1024,encoding:'utf8',env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'}},(error,stdout,stderr)=>{
  if(error)reject(Object.assign(error,{stderr:String(stderr??'')}));else resolve(String(stdout));
 });
});
const automationRefused=(error:unknown)=>{const text=error instanceof Error?error.message+' '+String((error as {stderr?:string}).stderr??''):String(error);return /-1743|not authori[sz]ed|Not allowed to send Apple events/i.test(text);};

export class MacActivityProbe implements ActivityProbe {
 readonly platform='darwin';readonly supported=true;
 constructor(private readonly run:CommandRunner=defaultRunner){}
 async frontApp():Promise<FrontApp|null>{
  const asn=parseFrontAsn(await this.run('/usr/bin/lsappinfo',['front'],5000));
  if(!asn)return null;
  return parseLsappinfo(await this.run('/usr/bin/lsappinfo',['info','-only','name','-only','bundleid','-only','pid',asn],5000));
 }
 async idleSeconds():Promise<number|null>{return parseHidIdle(await this.run('/usr/sbin/ioreg',['-c','IOHIDSystem','-d','4','-r','-k','HIDIdleTime'],5000));}
 async windowTitle(pid:number):Promise<WindowTitleResult>{
  if(!Number.isInteger(pid)||pid<=0)return {title:null,permission:'unknown'};
  const answer=JSON.parse(await this.run('/usr/bin/osascript',['-l','JavaScript','-e',windowTitleScript,String(pid)],5000)) as {status?:string;title?:unknown};
  if(answer.status==='needs_accessibility')return {title:null,permission:'needed'};
  return {title:typeof answer.title==='string'?answer.title:null,permission:'granted'};
 }
 async browserTab(bundleId:string):Promise<BrowserTabResult>{
  if(!chromiumBrowsers.has(bundleId))return {url:null,private:null,permission:'unknown'};
  try{return {...parseBrowserTab(await this.run('/usr/bin/osascript',['-e',browserTabScript(bundleId)],5000)),permission:'granted'};}
  catch(error){if(automationRefused(error))return {url:null,private:null,permission:'needed'};throw error;}
 }
}

/** Parses `xprop -root _NET_ACTIVE_WINDOW`: the window id (`0x3a00007`), or null when no window is active (0x0). */
export function parseActiveWindow(text:string):string|null{
 const id=/window id # (0x[0-9a-f]+)/i.exec(text)?.[1];
 return id&&!/^0x0+$/i.test(id)?id.toLowerCase():null;
}
/** Parses `xprop -id <id> _NET_WM_PID WM_CLASS _NET_WM_NAME WM_NAME`. The class (second WM_CLASS string) is the app name. */
export function parseXprop(text:string):{pid:number|null;name:string|null;wmClass:string|null;title:string|null}{
 const pid=/^_NET_WM_PID\(CARDINAL\)\s*=\s*(\d+)/m.exec(text)?.[1];
 const classes=/^WM_CLASS\(STRING\)\s*=\s*(.*)$/m.exec(text)?.[1]?.match(/"((?:[^"\\]|\\.)*)"/g)?.map(value=>value.slice(1,-1))??[];
 const title=/^_NET_WM_NAME\(UTF8_STRING\)\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(text)?.[1]??/^WM_NAME\([A-Z0-9_]+\)\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(text)?.[1]??null;
 const wmClass=classes.at(-1)??classes[0]??null;
 return {pid:pid?Number(pid):null,name:wmClass,wmClass,title:title?title.replace(/\\(["\\])/g,'$1'):null};
}
/** Parses `loginctl show-session -p IdleHint -p IdleSinceHint` (microseconds since the epoch): seconds idle, 0 when active, null when unknown. */
export function parseLogindIdle(text:string,nowMs:number):number|null{
 const value=(key:string)=>new RegExp('^'+key+'=(.*)$','m').exec(text)?.[1]?.trim();
 const hint=value('IdleHint');
 if(hint==='no')return 0;
 if(hint!=='yes')return null;
 const since=Number(value('IdleSinceHint')??0);
 if(!Number.isFinite(since)||since<=0)return null;
 return Math.max(0,Math.floor((nowMs-since/1000)/1000));
}

export interface LinuxSession {x11:boolean;wayland:boolean;graphical:boolean}
/** Which kind of graphical session the environment points at. XWayland also sets DISPLAY, so a Wayland session wins. */
export function linuxSession(env:Record<string,string|undefined>):LinuxSession{
 const type=(env.XDG_SESSION_TYPE??'').toLowerCase();
 const wayland=type==='wayland'||!!env.WAYLAND_DISPLAY;
 const x11=!wayland&&(type==='x11'||!!env.DISPLAY);
 return {x11,wayland,graphical:x11||wayland};
}
const linuxInstallHint='sudo dnf install xorg-x11-utils (Debian/Ubuntu: sudo apt install x11-utils)';
/** A runner for Linux that passes the variables xprop and loginctl need to reach the session. */
export function linuxRunner(env:Record<string,string|undefined>=process.env):CommandRunner{
 const pass=Object.fromEntries(['DISPLAY','XAUTHORITY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','XDG_SESSION_ID','DBUS_SESSION_BUS_ADDRESS'].flatMap(key=>env[key]?[[key,env[key]!]]:[]));
 return (file,args,timeoutMs)=>new Promise((resolve,reject)=>{
  execFile(file,[...args],{timeout:timeoutMs,maxBuffer:256*1024,encoding:'utf8',env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin',LANG:'C.UTF-8',...pass}},(error,stdout,stderr)=>{
   if(error)reject(Object.assign(error,{stderr:String(stderr??'')}));else resolve(String(stdout));
  });
 });
}

/**
 * Linux. Idle time comes from logind (`loginctl show-session -p IdleHint -p IdleSinceHint`; the desktop sets the hint, GNOME/KDE do).
 * The front window is read on X11 only (`xprop -root _NET_ACTIVE_WINDOW`, then `xprop -id`): Wayland compositors (labwc, sway, wlroots
 * in general) give other clients no API for the focused window, so on Wayland only the idle time is recorded. Without a graphical
 * session (DISPLAY / WAYLAND_DISPLAY unset: a headless VM or server) nothing is collected and `unsupportedReason` says why.
 */
export class LinuxActivityProbe implements ActivityProbe {
 readonly platform:string='linux';
 readonly supported:boolean;
 /** Why nothing (or only part) is collected here; null when everything works. */
 readonly unsupportedReason:string|null;
 readonly session:LinuxSession;
 private lastWindow:{id:string;pid:number|null;title:string|null}|null=null;
 constructor(private readonly run:CommandRunner=linuxRunner(),env:Record<string,string|undefined>=process.env,private readonly now:()=>number=Date.now){
  this.session=linuxSession(env);
  this.sessionId=env.XDG_SESSION_ID||'auto';
  this.supported=this.session.graphical;
  this.unsupportedReason=!this.session.graphical?'화면이 없는 환경입니다(DISPLAY/WAYLAND_DISPLAY 없음: 헤드리스 VM·서버). 사용 중인 앱과 자리 비움을 읽을 화면 세션이 없어 활동 기록을 끕니다.'
   :this.session.wayland?'Wayland 세션이라 앞 창(앱 이름·창 제목)은 읽을 수 없습니다(wlroots 계열 labwc·sway 등은 다른 프로그램에 앞 창을 알려 주는 표준 API가 없음). 자리 비움 시간만 기록합니다.':null;
 }
 private readonly sessionId:string;
 async frontApp():Promise<FrontApp|null>{
  this.lastWindow=null;
  if(!this.session.x11)return null;
  const id=parseActiveWindow(await this.xprop(['-root','_NET_ACTIVE_WINDOW']));
  if(!id)return null;
  const info=parseXprop(await this.xprop(['-id',id,'_NET_WM_PID','WM_CLASS','_NET_WM_NAME','WM_NAME']));
  this.lastWindow={id,pid:info.pid,title:info.title};
  const name=info.name??info.title;
  return name?{name,bundleId:info.wmClass,pid:info.pid}:null;
 }
 private async xprop(args:string[]):Promise<string>{
  try{return await this.run('xprop',args,5000);}
  catch(error){
   if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Error('xprop 프로그램이 없어 앞 창을 읽을 수 없습니다: '+linuxInstallHint);
   throw error;
  }
 }
 async idleSeconds():Promise<number|null>{
  if(!this.session.graphical)return null;
  try{return parseLogindIdle(await this.run('loginctl',['show-session',this.sessionId,'-p','IdleHint','-p','IdleSinceHint'],5000),this.now());}
  catch(error){
   if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Error('loginctl(systemd-logind)이 없어 자리 비움 시간을 읽을 수 없습니다.');
   return null;
  }
 }
 async windowTitle(pid:number):Promise<WindowTitleResult>{
  const window=this.lastWindow;
  if(!this.session.x11||!window||window.pid!==pid)return {title:null,permission:'unknown'};
  return {title:window.title,permission:'granted'};
 }
 async browserTab(_bundleId?:string):Promise<BrowserTabResult>{return {url:null,private:null,permission:'unknown'};}
}
class UnsupportedProbe implements ActivityProbe {
 readonly supported=false;readonly unsupportedReason:string;
 constructor(readonly platform:string){this.unsupportedReason=platform+'에서는 활동 기록을 지원하지 않습니다.';}
 async frontApp(){return null;}
 async idleSeconds(){return null;}
 async windowTitle(){return {title:null,permission:'unknown' as const};}
 async browserTab(){return {url:null,private:null,permission:'unknown' as const};}
}

/** The probe for this host (main.ts); tests always pass their own. */
export function createActivityProbe(platform:string=process.platform,run?:CommandRunner,env:Record<string,string|undefined>=process.env):ActivityProbe{
 if(platform==='darwin')return new MacActivityProbe(run);
 if(platform==='linux')return new LinuxActivityProbe(run,env);
 return new UnsupportedProbe(platform);
}
