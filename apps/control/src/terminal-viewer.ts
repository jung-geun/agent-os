import {chmod,mkdtemp,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {AppError} from '@agent-os/contracts';

/*
 * Showing an agent terminal (herdr-core, `hc`) in a real macOS terminal app. The owner does not watch terminals in the web;
 * they attach from Ghostty, iTerm or Terminal.app. The window always opens on THIS Mac's screen, also when the owner
 * is connected to the web console remotely.
 *
 * Security: what runs is a fixed argv — the absolute hc path, `attach` and a terminal address of the form tN. No user text
 * reaches a shell. Terminal.app and iTerm get a throw-away .command file (0700, in a 0700 folder) whose only line is
 * `exec '<hc>' attach tN`; opening a file needs no Automation (AppleScript) permission, unlike `osascript`.
 */
/*
 * Linux: the same fixed argv runs in an installed terminal (foot, gnome-terminal, konsole, xterm, xdg-terminal-exec) on the graphical
 * session of this machine. Without DISPLAY or WAYLAND_DISPLAY (a headless VM) nothing can open: the error says why and names the
 * attach command to type in an ssh session.
 */
export const linuxViewerApps=['foot','gnome-terminal','konsole','xterm','xdg-terminal-exec'] as const;
export type LinuxViewerApp=typeof linuxViewerApps[number];
export const viewerChoices=['off','terminal','ghostty','iterm','auto',...linuxViewerApps] as const;
export type ViewerChoice=typeof viewerChoices[number];
export type MacViewerApp='ghostty'|'iterm'|'terminal';
export type ViewerApp=MacViewerApp|LinuxViewerApp;
export const viewerLabels:Record<ViewerApp,string>={ghostty:'Ghostty',iterm:'iTerm',terminal:'Terminal.app',foot:'foot','gnome-terminal':'GNOME Terminal',konsole:'Konsole',xterm:'xterm','xdg-terminal-exec':'xdg-terminal-exec'};
export const isLinuxViewerApp=(app:string):app is LinuxViewerApp=>(linuxViewerApps as readonly string[]).includes(app);
/** Where each app lives; ~/Applications is checked too. */
export const viewerPaths=(home:string):Record<MacViewerApp,string[]>=>({
 ghostty:['/Applications/Ghostty.app',join(home,'Applications','Ghostty.app')],
 iterm:['/Applications/iTerm.app',join(home,'Applications','iTerm.app')],
 terminal:['/System/Applications/Utilities/Terminal.app','/Applications/Utilities/Terminal.app'],
});
/** auto: the first installed of Ghostty, iTerm, Terminal.app. */
export const autoOrder:readonly ViewerApp[]=['ghostty','iterm','terminal','foot','gnome-terminal','konsole','xterm','xdg-terminal-exec'];
export type InstalledApps=Record<MacViewerApp,boolean>&Partial<Record<LinuxViewerApp,boolean>>;
/** The one address form a window may attach: hc's t<number>. Names are resolved to it first. */
export const launchAddressRule=/^t[0-9]{1,9}$/;
const installHint:Record<ViewerApp,string>={ghostty:'https://ghostty.org/download',iterm:'https://iterm2.com',terminal:'macOS에 기본으로 들어 있는 앱입니다',foot:'dnf/apt install foot',
 'gnome-terminal':'dnf/apt install gnome-terminal',konsole:'dnf/apt install konsole',xterm:'dnf/apt install xterm',
 'xdg-terminal-exec':'xdg-terminal-exec 패키지(또는 https://github.com/Vladimir-csp/xdg-terminal-exec)'};

export function isViewerChoice(value:unknown):value is ViewerChoice{return viewerChoices.includes(value as ViewerChoice);}

/** Which app opens the window; throws a Korean explanation when none can. */
export function pickViewer(choice:ViewerChoice,installed:InstalledApps):ViewerApp{
 if(choice==='off')throw new AppError('invalid_input','터미널 창 열기가 꺼져 있습니다(terminal.viewer=off). agentos settings set terminal.viewer auto 로 켜세요. 직접 붙으려면 터미널에서 `hc attach tN`.',422);
 if(choice==='auto'){
  const found=autoOrder.find(app=>installed[app]);
  if(found)return found;
  throw new AppError('invalid_input','열 수 있는 터미널 앱이 없습니다(Ghostty, iTerm, Terminal.app, foot, gnome-terminal, konsole, xterm, xdg-terminal-exec 모두 없음). 설치 안내: Mac은 Ghostty('+installHint.ghostty+'), Linux는 터미널 하나(예: sudo dnf install foot 또는 sudo apt install xterm).',422);
 }
 if(!installed[choice])throw new AppError('invalid_input',viewerLabels[choice]+'이(가) 설치되어 있지 않습니다('+installHint[choice]+'). terminal.viewer를 auto로 바꾸면 설치된 앱을 자동으로 고릅니다.',422);
 return choice;
}

export function launchAddress(address:string):string{
 if(!launchAddressRule.test(address))throw new AppError('invalid_input','창으로 붙일 수 있는 주소는 t3 같은 형식입니다: '+address.slice(0,40),422);
 return address;
}
export function hcLaunchPath(hc:string|null|undefined):string{
 if(!hc)throw new AppError('service_unavailable','herdr-core(hc)가 설치되어 있지 않습니다. https://herdr.dev 에서 설치하세요.',503);
 if(!/^\/[^\0\r\n]+$/.test(hc))throw new AppError('invalid_input','hc 경로가 절대 경로가 아닙니다.',422);
 return hc;
}
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
/** The whole content of the .command file. */
export const commandFileBody=(hc:string,address:string)=>'#!/bin/sh\nexec '+quote(hcLaunchPath(hc))+' attach '+launchAddress(address)+'\n';

export type ViewerAppPaths=Record<MacViewerApp,string>&Partial<Record<LinuxViewerApp,string>>;
export interface OpenPlan {command:string;args:string[];/** Linux: the terminal keeps running; start it detached and do not wait for it to end. */detached?:boolean}
/** The argv after the terminal program that runs `hc attach tN` (gnome-terminal wants `--`, konsole and xterm `-e`). */
export function linuxTerminalArgs(app:LinuxViewerApp,hc:string,address:string):string[]{
 const command=[hc,'attach',address];
 if(app==='gnome-terminal')return ['--',...command];
 if(app==='konsole'||app==='xterm')return ['-e',...command];
 return command;
}
/** True when a graphical session is reachable (DISPLAY for X11, WAYLAND_DISPLAY for Wayland). */
export const hasDisplay=(env:Record<string,string|undefined>=process.env)=>!!(env.DISPLAY||env.WAYLAND_DISPLAY);
/** The explanation for a machine without a screen, with the command that attaches by hand. */
export const headlessMessage=(address?:string)=>'이 컴퓨터에는 화면이 없어(DISPLAY/WAYLAND_DISPLAY 없음, 헤드리스) 터미널 창을 열 수 없습니다. 대신 ssh로 접속한 터미널에서 `hc attach '+(address??'tN')+'` 을 입력하세요.';
/** Starts a terminal program detached; it may keep running for hours, so only its start (or a quick failure) is awaited. */
export function launchDetached(plan:OpenPlan,settleMs=800):Promise<void>{
 return new Promise((done,fail)=>{
  const child=spawn(plan.command,plan.args,{detached:true,stdio:'ignore'});
  let settled=false;
  const finish=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);child.unref();if(error)fail(error);else done();};
  const timer=setTimeout(()=>finish(),settleMs);
  child.once('error',error=>finish(error));
  child.once('exit',code=>finish(code===0||code===null?undefined:new Error(plan.command+' exit '+code)));
 });
}
/** The fixed `open` argv for one app; `file` is the .command file (Terminal.app, iTerm); Linux terminals run hc directly. */
export function openPlan(app:ViewerApp,hc:string,address:string,file:string|null,appPaths:ViewerAppPaths):OpenPlan{
 launchAddress(address);hcLaunchPath(hc);
 if(isLinuxViewerApp(app))return {command:appPaths[app]??app,args:linuxTerminalArgs(app,hc,address),detached:true};
 if(app==='ghostty')return {command:'/usr/bin/open',args:['-na',appPaths.ghostty,'--args','-e',hc,'attach',address]};
 if(!file)throw new AppError('invalid_input','내부 오류: 실행 파일이 없습니다.',500);
 return {command:'/usr/bin/open',args:['-a',app==='iterm'?appPaths.iterm:'Terminal',file]};
}

export interface OpenViewerDeps {
 /** Linux without a screen: false makes every Linux terminal unusable with the headless explanation (default true). */
 display?:boolean;
 installed:()=>Promise<InstalledApps>;
 /** Runs the fixed `open` argv (tests inject a fake: never a real window). */
 launch:(plan:OpenPlan)=>Promise<void>;
 /** The app paths for the plan (found installs). */
 appPaths:ViewerAppPaths;
 tmp?:string;
 /** How long the .command file stays after `open` returned (Terminal.app reads it at launch). */
 cleanupMs?:number;
}
const prefix='agentos-term-';
/** Removes leftovers of earlier crashes (older than an hour). */
export async function sweepCommandFolders(tmp=tmpdir(),now=Date.now()){
 for(const name of await readdir(tmp).catch(()=>[] as string[])){
  if(!name.startsWith(prefix))continue;
  const path=join(tmp,name);
  const info=await stat(path).catch(()=>null);
  if(info&&now-info.mtimeMs>3_600_000)await rm(path,{recursive:true,force:true}).catch(()=>undefined);
 }
}
export async function openInViewer(choice:ViewerChoice,hc:string|null,address:string,deps:OpenViewerDeps):Promise<{app:ViewerApp;file:string|null;cleanup:Promise<void>}>{
 launchAddress(address);
 const path=hcLaunchPath(hc);
 const installed=await deps.installed();
 if(deps.display===false&&choice!=='off'&&(isLinuxViewerApp(choice)||(choice==='auto'&&!autoOrder.some(app=>!isLinuxViewerApp(app)&&installed[app as MacViewerApp]))))throw new AppError('service_unavailable',headlessMessage(address),422);
 const app=pickViewer(choice,installed);
 let dir:string|null=null,file:string|null=null;
 if(app!=='ghostty'&&!isLinuxViewerApp(app)){
  const base=deps.tmp??tmpdir();
  await sweepCommandFolders(base);
  dir=await mkdtemp(join(base,prefix));
  await chmod(dir,0o700);
  file=join(dir,'attach-'+address+'.command');
  await writeFile(file,commandFileBody(path,address),{mode:0o700});
  await chmod(file,0o700);
 }
 const remove=async()=>{if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>undefined);};
 try{await deps.launch(openPlan(app,path,address,file,deps.appPaths));}
 catch(error){await remove();throw new AppError('service_unavailable',viewerLabels[app]+' 창을 열지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,300),502);}
 const wait=deps.cleanupMs??30_000;
 const cleanup=wait<=0?remove():new Promise<void>(done=>{setTimeout(()=>{void remove().then(done);},wait).unref();});
 return {app,file,cleanup};
}
