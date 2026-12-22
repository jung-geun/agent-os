import {execFile} from 'node:child_process';
import {access,constants} from 'node:fs/promises';
import {homedir,userInfo} from 'node:os';
import {join} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {AgentTerminalCreate,AgentTerminalInput,type AgentTerminal,type AgentTerminalList,type AgentTerminalScreen} from '@agent-os/contracts/agent-terminals';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {redactSecretText} from './secret-patterns.ts';
import {hasDisplay,launchDetached,linuxViewerApps,openInViewer,pickViewer,viewerPaths,type InstalledApps,type MacViewerApp,type OpenPlan,type ViewerAppPaths,type ViewerChoice} from './terminal-viewer.ts';

/*
 * Agent terminals: long-lived terminal sessions the owner and the agents create, watch and drive, herdr style
 * (https://herdr.dev/docs/). The runtime is herdr-core (`hc`, https://github.com/herdrdev/herdr-core), whose terminals are
 * rendered by Ghostty's VT core (libghostty-vt; `hc get` reports identity "ghostty") and keep running in its own server
 * when nobody is attached. AgentOS never reimplements a terminal: it calls the `hc` CLI with --json and keeps no state of its
 * own beyond labels on each terminal:
 *   agentos=1                 made through AgentOS
 *   agentos.kind=shell|agent|agentos
 *   agentos.by=owner|<sessionId>  who made it (an agent session, or the owner in the web)
 * Every terminal on this Mac's hc server is listed (the owner may have made some in Ghostty or herdr itself); agents may
 * read and type into any of them only when the owner allows it (terminal.agents setting), and end only the ones they made.
 * The owner does not watch terminals in the web: terminal.viewer (terminal-viewer.ts) opens a window of a real macOS terminal app
 * (Ghostty, iTerm, Terminal.app) attached with `hc attach tN`, on this Mac's screen.
 */

/**
 * How a terminal's program starts. hc runs it with the environment of the hc server, whose PATH comes from macOS path_helper:
 * no ~/.local/bin (claude, codex, hc), no nvm node. The owner's PATH lives in the login shell's files (~/.zprofile, ~/.zshrc),
 * so every program goes through that shell as a login, interactive shell (`zsh -l -i -c`), with the usual tool folders put first
 * in case those files fail. An empty shell terminal is that login shell itself instead of hc's default (bash 3.2 on macOS).
 */
export function loginShell(home=homedir()):string{
 const fromUser=(()=>{try{return userInfo().shell??'';}catch{return '';}})();
 const shell=process.env.AGENTOS_TERMINAL_SHELL||fromUser||process.env.SHELL||'/bin/zsh';
 return /^\/[A-Za-z0-9_./-]+$/.test(shell)?shell:'/bin/zsh';
}
export function terminalArgv(kind:'shell'|'agent'|'agentos',command:string|undefined,agentosCli:string,session?:string,home=homedir(),shell=loginShell(home)):string[]{
 const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 const prefix='export PATH='+quote(join(home,'.local','bin'))+':/opt/homebrew/bin:/usr/local/bin:"$PATH"; ';
 const interactive=/(?:^|\/)(?:zsh|bash)$/.test(shell)?['-l','-i']:['-l'];
 if(kind==='agentos')return [shell,...interactive,'-c',prefix+'exec '+[agentosCli,'chat',...session?['--session',session]:['--new']].map(quote).join(' ')];
 if(kind==='shell'&&!command?.trim())return [shell,'-l'];
 return [shell,...interactive,'-c',prefix+(command??'')];
}
export const hcCandidates=(home=homedir())=>[process.env.AGENTOS_HC??'',join(home,'.local','bin','hc'),'/opt/homebrew/bin/hc','/usr/local/bin/hc'].filter(Boolean);
const defaultLaunch=(plan:OpenPlan)=>plan.detached?launchDetached(plan):new Promise<void>((done,fail)=>execFile(plan.command,plan.args,{timeout:15_000},error=>error?fail(error):done()));
const exists=(path:string)=>access(path).then(()=>true,()=>false);
/** An executable on PATH (and the usual system folders), or null. */
async function findOnPath(name:string):Promise<string|null>{
 for(const dir of new Set([...(process.env.PATH??'').split(':').filter(Boolean),'/usr/local/bin','/usr/bin','/bin'])){
  const file=join(dir,name);
  if(await access(file,constants.X_OK).then(()=>true,()=>false))return file;
 }
 return null;
}
const nameRule=/^[a-z0-9_-]{1,32}$/;
const addressRule=/^(?:[a-z0-9_-]{1,32}\/)?[a-z0-9_-]{1,32}$/;
/** Keys `keys` may press: the same words hc accepts. Anything else (raw escape sequences) is refused. */
export const allowedKeys=new Set(['enter','esc','tab','backspace','up','down','left','right','home','end','pageup','pagedown','space','ctrl+c','ctrl+d','ctrl+z','ctrl+l','ctrl+r','ctrl+a','ctrl+e','ctrl+u','ctrl+k','ctrl+w','y','n','1','2','3','4','5','6','7','8','9']);
const screenLimit=200_000;

export interface HcRunner {(args:string[],options?:{timeoutMs?:number;input?:string}):Promise<{stdout:string;stderr:string;code:number}>}
interface RawTerminal {address:string;name?:string|null;agent?:string|null;cwd?:string|null;state:string;turn?:number;status?:string|{state?:string|null;app?:string|null}|null;status_ms?:number|null;labels?:Record<string,string>;exit_code?:number|null;created_ms?:number;finished_ms?:number|null;argv?:string[];title?:string|null;cols?:number;rows?:number;
 /** The program in the terminal's foreground now (hc get; absent in older hc). */
 foreground?:{argv?:string[]|null;cwd?:string|null;name?:string|null;pid?:number|null}|null;pid?:number|null}

export function systemHc(path:string):HcRunner{
 return (args,options={})=>new Promise(done=>{
  const child=execFile(path,args,{timeout:options.timeoutMs??20_000,maxBuffer:4*1024*1024,env:{HOME:homedir(),PATH:'/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:'+join(homedir(),'.local','bin'),LANG:process.env.LANG??'en_US.UTF-8',TERM:'xterm-256color'}},(error,stdout,stderr)=>{
   const code=error?(typeof (error as NodeJS.ErrnoException&{code?:unknown}).code==='number'?Number((error as {code:number}).code):1):0;
   done({stdout:String(stdout),stderr:String(stderr),code});
  });
  if(options.input!==undefined){child.stdin?.end(options.input);}
 });
}

/** The working/blocked/idle words herdr shows; finished terminals are "exited". */
/** `hc ls` reports status as a word, `hc get` as {app,state} (OSC 7501): both end up as the state word. */
const statusWord=(status:RawTerminal['status']):string|null=>typeof status==='string'?status:typeof status?.state==='string'?status.state:null;
const programName=(value:string)=>(value.split('/').pop()??'').replace(/^-/,'');
const isShell=(program:string)=>/^(?:ba|z|k|da|a|tc|c|fi)?sh$/.test(programName(program));
/** Whether an argv is a shell at its prompt: no `-c <command>` and no script to run. */
export function bareShell(argv:readonly string[]):boolean{
 const [program,...rest]=argv;
 if(!program||!isShell(program))return false;
 for(let index=0;index<rest.length;index++){
  const arg=rest[index]!;
  if(arg==='--')return index+1>=rest.length;
  if(/^[-+][oO]$/.test(arg)||arg==='--rcfile'||arg==='--init-file'){index++;continue;}
  if(arg.startsWith('--'))continue;
  if(/^-[A-Za-z]*c[A-Za-z]*$/.test(arg))return false;
  if(!/^[-+]/.test(arg))return false;
 }
 return true;
}
/**
 * A state the program reports wins (an agent CLI that says idle or blocked is not running work). hc reports none for plain programs
 * (`status` null), so those are read from what runs: a terminal made with a command works while it is live, an interactive shell only
 * while something other than a shell at its prompt is in the foreground. The pid tells nothing (a script `zsh -c` exec'ed has the
 * terminal's own pid); a terminal kept open after its command (hc --keep) is a bare shell again and idle. An agent CLI without a report
 * is idle, as before: it usually sits at its prompt, and nothing says otherwise. Without `foreground` (older hc) only argv decides.
 */
export function terminalState(raw:RawTerminal):AgentTerminal['state']{
 if(raw.state!=='live')return 'exited';
 const status=(statusWord(raw.status)??'').toLowerCase();
 if(/block|wait|input|ask|permission/.test(status))return 'blocked';
 if(/work|busy|run|think/.test(status))return 'working';
 const kind=raw.labels?.['agentos.kind'];
 if(status||kind==='agent'||kind==='agentos')return 'idle';
 const command=!!raw.argv?.length&&!bareShell(raw.argv),front=raw.foreground;
 if(front?.argv?.length)return bareShell(front.argv)?'idle':'working';
 if(command)return 'working';
 return front?.name&&!isShell(front.name)?'working':'idle';
}
/** One masked line of at most 120 characters: command lines can hold secrets, so masking comes before cutting. */
export function terminalLabel(raw:Pick<RawTerminal,'address'|'name'|'argv'>):string{
 const argv=raw.argv??[],script=isShell(argv[0]??'')?argv[argv.findIndex((arg,index)=>index>0&&/^-[A-Za-z]*c[A-Za-z]*$/.test(arg))+1]:undefined;
 // terminalArgv puts the tool folders on PATH first: not part of what was asked for.
 const command=(script&&script!==argv[0]?script:argv.join(' ')).replace(/^export PATH=[^;]*"\$PATH"; /,'');
 const text=redactSecretText(raw.name||command||raw.address).replace(/\s+/g,' ').trim()||raw.address;
 return text.length>120?text.slice(0,119)+'…':text;
}
/** A terminal an agent session made (agentos.by=<sessionId>) that works now, for the background summary (native-background.ts). */
export interface TerminalWork {address:string;label:string;createdBy:string;startedAt:string|null;attach:string}
const sessionRule=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function toTerminal(raw:RawTerminal):AgentTerminal{
 const labels=raw.labels??{};
 return {address:raw.address,name:raw.name??null,program:raw.agent??raw.argv?.[0]??null,cwd:raw.cwd??null,state:terminalState(raw),status:statusWord(raw.status),
  statusAt:raw.status_ms?new Date(raw.status_ms).toISOString():null,turn:raw.turn??0,exitCode:raw.exit_code??null,
  createdAt:raw.created_ms?new Date(raw.created_ms).toISOString():null,finishedAt:raw.finished_ms?new Date(raw.finished_ms).toISOString():null,
  agentos:labels.agentos==='1',kind:labels['agentos.kind']==='agent'||labels['agentos.kind']==='agentos'?labels['agentos.kind']:labels['agentos.kind']==='shell'?'shell':null,
  createdBy:labels['agentos.by']??null,title:raw.title||null,attach:'hc attach '+raw.address};
}

export interface AgentTerminalOptions {
 /** Finds hc (default: ~/.local/bin, Homebrew); tests inject a runner. */
 hc?:HcRunner|null;
 /** The AgentOS install root, for `scripts/bin/agentos chat` sessions. */
 root?:string;
 /** Absolute path of hc for attach windows (found automatically; tests inject one). */
 hcPath?:string|null;
 /** Runs the fixed `open` argv of a viewer window (default /usr/bin/open); tests inject a fake so no window opens. */
 launch?:(plan:OpenPlan)=>Promise<void>;
 /** Which viewer apps are installed (default: look in /Applications). */
 installedApps?:()=>Promise<InstalledApps>;
 /** Linux port: the platform, environment (DISPLAY / WAYLAND_DISPLAY) and the program finder (absolute path or null); tests inject fakes. */
 platform?:NodeJS.Platform;
 env?:Record<string,string|undefined>;
 which?:(name:string)=>Promise<string|null>;
 /** Kept for older callers: Ghostty installed? */
 ghosttyInstalled?:()=>Promise<boolean>;
 /** Folder for the .command files (default os.tmpdir()) and how long they stay (default 30 s). */
 commandDir?:string;
 cleanupMs?:number;
 /** The clock and times of the shared snapshot `working` reads: how long it is fresh, how long the last good one outlives failing reads, how long a caller waits. */
 now?:()=>number;
 workMs?:{fresh?:number;keep?:number;wait?:number;command?:number};
}

export class AgentTerminals {
 #hc:Promise<HcRunner|null>;
 constructor(readonly options:AgentTerminalOptions={}){
  this.#hc=options.hc!==undefined?Promise.resolve(options.hc):AgentTerminals.findHc();
 }
 static async findHcPath():Promise<string|null>{
  for(const path of hcCandidates()){try{await access(path,constants.X_OK);return path;}catch{/* next */}}
  return null;
 }
 static async findHc():Promise<HcRunner|null>{const path=await AgentTerminals.findHcPath();return path?systemHc(path):null;}
 #viewer:()=>Promise<ViewerChoice>=async()=>'auto';
 /** Where the terminal.viewer setting is read from (installAgentTerminals sets it; default auto). */
 setViewerSource(read:()=>Promise<ViewerChoice>){this.#viewer=read;}
 async installedApps():Promise<InstalledApps>{
  if(this.options.installedApps)return this.options.installedApps();
  if(this.#platform==='linux'){
   const display=hasDisplay(this.#env),entries=await Promise.all(linuxViewerApps.map(async app=>[app,display&&!!await this.#which(app)] as const));
   return {ghostty:false,iterm:false,terminal:false,...Object.fromEntries(entries)};
  }
  const paths=viewerPaths(homedir()),found=async(app:MacViewerApp)=>(await Promise.all(paths[app].map(exists))).some(Boolean);
  const [ghostty,iterm,terminal]=await Promise.all([this.options.ghosttyInstalled?this.options.ghosttyInstalled():found('ghostty'),found('iterm'),found('terminal')]);
  return {ghostty,iterm,terminal};
 }
 get #platform(){return this.options.platform??process.platform;}
 get #env(){return this.options.env??process.env;}
 get #which(){return this.options.which??findOnPath;}
 async #run(args:string[],options?:{timeoutMs?:number;input?:string}){
  const hc=await this.#hc;
  if(!hc)throw new AppError('service_unavailable','herdr-core(hc)가 설치되어 있지 않습니다. https://herdr.dev 에서 설치하세요.',503);
  const result=await hc(args,options);
  if(result.code!==0){const message=(result.stderr||result.stdout).trim().split('\n').slice(-3).join(' ').slice(0,400);throw new AppError('invalid_input','터미널 명령이 실패했습니다: '+(message||'hc exit '+result.code),422);}
  return result.stdout;
 }
 #json<T>(text:string):T{try{return JSON.parse(text) as T;}catch{throw new AppError('service_unavailable','hc가 JSON이 아닌 응답을 돌려주었습니다.',502);}}
 static address(value:string){if(!addressRule.test(value))throw new AppError('invalid_input','터미널 주소는 t3 같은 주소나 이름입니다.',422);return value;}

 async status(){
  const hc=await this.#hc;
  const installed=await this.installedApps(),ghostty=installed.ghostty,viewer=await this.#viewer().catch(()=>'auto' as ViewerChoice);
  const viewerApp=(()=>{try{return pickViewer(viewer,installed);}catch{return null;}})();
  if(!hc)return {available:false as const,reason:'herdr-core(hc)가 설치되어 있지 않습니다.',version:null,ghostty,viewer,viewerApp};
  const version=(await hc(['--version'])).stdout.trim().replace(/^hc\s*/,'')||null;
  return {available:true as const,reason:null,version,ghostty,viewer,viewerApp};
 }
 async list(all=true):Promise<AgentTerminalList>{
  const status=await this.status();
  if(!status.available)return {...status,terminals:[]};
  const raw=this.#json<{terminals:RawTerminal[]}>(await this.#run(['ls','--json',...all?['--all']:[]]));
  const details=await Promise.all(raw.terminals.map(item=>this.#run(['get',item.address,'--json']).then(text=>({...item,...this.#json<RawTerminal>(text)}),()=>item)));
  return {...status,terminals:details.map(toTerminal)};
 }
 /** The last good snapshot, each terminal with when it was last read. */
 #work=new Map<string,{work:TerminalWork;seenAt:number}>();
 #workAt=-Infinity;#workReading:Promise<void>|undefined;#workEpoch=0;
 /** A terminal was made, typed into or ended here: the next `working` reads again. */
 #workChanged(){this.#workEpoch++;this.#workAt=-Infinity;}
 /**
  * The terminals agent sessions made that work now. Every caller shares one snapshot (5 s) and one read; a caller waits 1.5 s at
  * most and then gets the last known answer while the read goes on. A failing hc keeps the last known terminals for a minute (never "all
  * ended" because of one failed read); it never throws. The owner's own terminals (agentos.by=owner, no label) are never included.
  */
 async working():Promise<TerminalWork[]>{
  const now=this.options.now??Date.now,{fresh=5_000,keep=60_000,wait=1_500}=this.options.workMs??{};
  if(now()-this.#workAt>=fresh){
   this.#workReading??=this.#readWork(now).finally(()=>{this.#workReading=undefined;});
   let timer:NodeJS.Timeout|undefined;
   await Promise.race([this.#workReading,new Promise<void>(done=>{timer=setTimeout(done,wait);})]);clearTimeout(timer);
  }
  return [...this.#work.values()].filter(item=>now()-item.seenAt<=keep).map(item=>item.work);
 }
 async #readWork(now:()=>number){
  const epoch=this.#workEpoch,timeoutMs=this.options.workMs?.command??3_000;
  try{
   if(!await this.#hc)return;
   const {terminals}=this.#json<{terminals:RawTerminal[]}>(await this.#run(['ls','--json','--all'],{timeoutMs}));
   if(!Array.isArray(terminals))throw new Error('hc ls: no terminals');
   const mine=(raw:RawTerminal)=>sessionRule.test(raw.labels?.['agentos.by']??''),next=new Map<string,{work:TerminalWork;seenAt:number}>();
   await Promise.all(terminals.filter(raw=>raw.state==='live'&&(!raw.labels||mine(raw))).map(async listed=>{
    let raw=listed;
    try{raw={...listed,...this.#json<RawTerminal>(await this.#run(['get',listed.address,'--json'],{timeoutMs}))};}
    catch{const before=this.#work.get(listed.address);if(before){next.set(listed.address,before);return;}}
    if(!mine(raw)||terminalState(raw)!=='working')return;
    next.set(raw.address,{seenAt:now(),work:{address:raw.address,label:terminalLabel(raw),createdBy:raw.labels!['agentos.by']!.toLowerCase(),startedAt:raw.created_ms?new Date(raw.created_ms).toISOString():null,attach:'hc attach '+raw.address}});
   }));
   this.#work=next;
  }catch{/* the last known terminals stay until `keep` is over */}
  finally{this.#workAt=epoch===this.#workEpoch?now():-Infinity;}
 }
 async get(address:string):Promise<AgentTerminal>{return toTerminal(this.#json<RawTerminal>(await this.#run(['get',AgentTerminals.address(address),'--json'])));}
 async create(input:unknown,by:string):Promise<AgentTerminal>{
  const spec=AgentTerminalCreate.parse(input);
  if(spec.name&&!nameRule.test(spec.name))throw new AppError('invalid_input','이름은 a-z 0-9 - _ 로 1~32자입니다.',422);
  const argv=terminalArgv(spec.kind,spec.command,join(this.options.root??process.cwd(),'scripts','bin','agentos'),spec.session);
  if(spec.kind==='agent'&&!spec.command)throw new AppError('invalid_input','에이전트 터미널에는 실행할 명령(예: claude, codex)이 필요합니다.',422);
  const args=['run','--bg','--json','--no-parent','--outlive-parent','--label','agentos=1','--label','agentos.kind='+spec.kind,'--label','agentos.by='+by,...spec.name?['--name',spec.name]:[],...spec.cwd?['--cwd',spec.cwd]:[],...spec.keep?['--keep']:[],...argv.length?['--',...argv]:[]];
  const started=this.#json<RawTerminal>(await this.#run(args,{timeoutMs:30_000}));
  this.#workChanged();
  return this.get(started.address).catch(()=>toTerminal(started));
 }
 async screen(address:string,lines=200):Promise<AgentTerminalScreen>{
  const text=await this.#run(['read',AgentTerminals.address(address)]);
  const all=text.split('\n');
  const kept=all.slice(-Math.max(1,Math.min(5000,lines))).join('\n');
  return {address,text:kept.length>screenLimit?kept.slice(-screenLimit):kept,lines:all.length};
 }
 async input(address:string,body:unknown):Promise<{ok:true}>{
  const input=AgentTerminalInput.parse(body);
  AgentTerminals.address(address);
  if(input.text!==undefined){
   // `send` pastes and presses Enter. It refuses to type into a blocked program (a permission dialog) unless force says so.
   await this.#run(['send',address,input.text,...input.force?['--force']:[]]);
  }
  if(input.keys?.length){
   const bad=input.keys.find(key=>!allowedKeys.has(key.toLowerCase()));
   if(bad)throw new AppError('invalid_input','허용되지 않은 키입니다: '+bad,422);
   await this.#run(['keys',address,...input.keys.map(key=>key.toLowerCase())]);
  }
  this.#workChanged();
  return {ok:true};
 }
 async interrupt(address:string){await this.#run(['interrupt',AgentTerminals.address(address)]);this.#workChanged();return {ok:true as const};}
 /** Waits until it stops working (hc wait), at most timeoutSec; it keeps running either way. */
 async wait(address:string,timeoutSec=60):Promise<AgentTerminal>{
  const seconds=Math.max(1,Math.min(600,Math.round(timeoutSec)));
  await this.#run(['wait',AgentTerminals.address(address),'--timeout',String(seconds)],{timeoutMs:(seconds+15)*1000}).catch(()=>undefined);
  return this.get(address);
 }
 async kill(address:string){await this.#run(['kill',AgentTerminals.address(address)]);this.#workChanged();return {ok:true as const};}
 async remove(address:string){await this.#run(['rm',AgentTerminals.address(address)]);this.#workChanged();return {ok:true as const};}
 async #appPaths():Promise<ViewerAppPaths>{
  const paths=viewerPaths(homedir()),pick=async(app:MacViewerApp)=>{for(const path of paths[app])if(await exists(path))return path;return paths[app][0]!;};
  const linux=Object.fromEntries(await Promise.all(linuxViewerApps.map(async app=>[app,this.#platform==='linux'?await this.#which(app)??app:app] as const))) as Record<typeof linuxViewerApps[number],string>;
  return {ghostty:await pick('ghostty'),iterm:await pick('iterm'),terminal:await pick('terminal'),...linux};
 }
 /**
  * Opens a window of the configured viewer (terminal.viewer, or `choice`) attached to the terminal, on this Mac's screen.
  * A name is resolved to its tN address first; only that fixed form reaches the launcher.
  */
 async openViewer(address:string,choice?:ViewerChoice){
  const item=await this.get(AgentTerminals.address(address));
  if(item.state==='exited')throw new AppError('invalid_input','이미 끝난 터미널은 창으로 붙일 수 없습니다: '+item.address,422);
  const hcPath=this.options.hcPath!==undefined?this.options.hcPath:await AgentTerminals.findHcPath();
  const result=await openInViewer(choice??await this.#viewer(),hcPath,item.address,{
   installed:()=>this.installedApps(),display:this.#platform==='linux'?hasDisplay(this.#env):true,launch:this.options.launch??defaultLaunch,appPaths:await this.#appPaths(),
   ...this.options.commandDir?{tmp:this.options.commandDir}:{},...this.options.cleanupMs!==undefined?{cleanupMs:this.options.cleanupMs}:{},
  });
  return {ok:true as const,app:result.app,address:item.address,cleanup:result.cleanup};
 }
 /** Kept for the old route: Ghostty only. */
 async openInGhostty(address:string){const {cleanup:_cleanup,...rest}=await this.openViewer(address,'ghostty');return rest;}
}

/** Owner routes (the dashboard summary and the CLI; there is no web app any more). Agents use the `terminal` tool instead; the route policy denies these to them. */
export function registerAgentTerminalRoutes(app:FastifyInstance,{terminals,auth}:{terminals:AgentTerminals;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation:boolean)=>{
  if(currentAgentAuthority())throw new AppError('forbidden','소유자만 터미널을 관리할 수 있습니다.',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated)throw new AppError('forbidden','소유자만 터미널을 관리할 수 있습니다.',403);
 };
 const param=(request:FastifyRequest)=>AgentTerminals.address(String((request.params as {address?:string}).address??''));
 app.get('/api/agent-terminals',async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,false);return terminals.list(true);});
 app.post('/api/agent-terminals',async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,true);return terminals.create(request.body,'owner');});
 app.get('/api/agent-terminals/:address/screen',async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,false);const lines=Number((request.query as {lines?:string}).lines??200);return terminals.screen(param(request),Number.isFinite(lines)?lines:200);});
 app.post('/api/agent-terminals/:address/input',async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,true);return terminals.input(param(request),request.body);});
 app.post('/api/agent-terminals/:address/interrupt',async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,true);return terminals.interrupt(param(request));});
 app.post('/api/agent-terminals/:address/kill',async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,true);return terminals.kill(param(request));});
 app.delete('/api/agent-terminals/:address',async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,true);return terminals.remove(param(request));});
 // Route name kept (the route policy lists it): it opens the window of the configured viewer (terminal.viewer), not only Ghostty.
 app.post('/api/agent-terminals/:address/ghostty',async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,true);const {cleanup:_cleanup,...rest}=await terminals.openViewer(param(request));return rest;});
}
