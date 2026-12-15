import {spawn} from 'node:child_process';
import {lstat,access,readFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {userInfo} from 'node:os';
import {join,isAbsolute,dirname,delimiter} from 'node:path';
import {createConnection} from 'node:net';
import {defaultHome,xdgDir} from '../apps/control/src/config.ts';
import {z} from 'zod';
import {isSupportedNodeRuntime} from '@agent-os/contracts/node-runtime';
import {editionLabel,type EditionInfo} from '@agent-os/contracts/edition';
import {editionInfoForPlatform,parseBootcStatus,bootcSummary} from '../apps/control/src/edition.ts';
/** not_applicable: a macOS-only item on Linux (launchctl, VZ, sandbox-exec, PDFKit, Xcode). */
export interface Check {name:string;state:'ready'|'missing'|'error'|'occupied'|'not_applicable';detail:string}
export interface CommandResult {code:number;stdout:string;stderr:string}
export function hostEnvironment(extra:Record<string,string>={}):NodeJS.ProcessEnv{const env:NodeJS.ProcessEnv={};for(const key of ['PATH','HOME','USER','TMPDIR','LANG','LC_ALL','DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','SSH_AUTH_SOCK','AGENT_OS_SANDBOX_GATEWAY'])if(process.env[key])env[key]=process.env[key];return {...env,...extra};}
export async function command(program:string,args:string[],options:{env?:NodeJS.ProcessEnv;cwd?:string;timeout?:number;maxOutput?:number}={}):Promise<CommandResult>{const child=spawn(program,args,{shell:false,env:options.env??hostEnvironment(),cwd:options.cwd,stdio:['ignore','pipe','pipe']});const completion=Promise.withResolvers<CommandResult>();const output:{stdout:Buffer[];stderr:Buffer[]}={stdout:[],stderr:[]};let size=0,settled=false;const limit=options.maxOutput??1048576;const timer=setTimeout(()=>{child.kill('SIGTERM');setTimeout(()=>child.kill('SIGKILL'),1000).unref();},options.timeout??30000);for(const name of ['stdout','stderr'] as const)child[name].on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>limit){child.kill('SIGTERM');return;}output[name].push(chunk);});child.once('error',error=>{if(settled)return;settled=true;clearTimeout(timer);completion.reject(error);});child.once('close',code=>{if(settled)return;settled=true;clearTimeout(timer);completion.resolve({code:code??1,stdout:Buffer.concat(output.stdout).toString('utf8'),stderr:Buffer.concat(output.stderr).toString('utf8')});});return completion.promise;}
async function portState(port:number):Promise<'available'|'occupied'>{const result=Promise.withResolvers<'available'|'occupied'>();const socket=createConnection({port,host:'127.0.0.1'});const finish=(value:'available'|'occupied')=>{socket.destroy();result.resolve(value);};socket.setTimeout(2000,()=>finish('occupied'));socket.once('connect',()=>finish('occupied'));socket.once('error',error=>finish((error as NodeJS.ErrnoException).code==='ECONNREFUSED'?'available':'occupied'));return result.promise;}
export async function doctor(home=defaultHome(),options:DoctorHostOptions={}):Promise<Check[]>{const checks:Check[]=[];const platform=options.platform??process.platform,linux=platform==='linux';
 // First line: which edition this is (docs/editions.md); the checks below follow it.
 const edition=options.edition??editionInfoForPlatform(platform);checks.push(editionCheck(edition));checks.push(linux?linuxHostCheck(process.arch):{name:'host',state:process.platform==='darwin'&&process.arch==='arm64'?'ready':'error',detail:process.platform+'/'+process.arch+'; supported: darwin/arm64 only'});checks.push({name:'node',state:isSupportedNodeRuntime(process.versions.node)?'ready':'error',detail:process.versions.node+'; requires Node 24.22.1+ with safe bundled SQLite'});
 for(const [name,program,args]of (linux?hostTools.filter(([name])=>name!=='xcodebuild'):hostTools)){try{const r=await command(program,[...args]);checks.push({name,state:r.code===0?'ready':'error',detail:name==='docker'&&r.code===0?(()=>{const server=JSON.parse(r.stdout) as {Version:string;Os:string;Arch:string};return server.Version+' '+server.Os+'/'+server.Arch;})():r.code===0?r.stdout.trim().slice(0,512):r.stderr.trim().slice(0,512)});}catch{checks.push({name,state:'missing',detail:'Executable unavailable'});}}
 for(const image of ['agent-os-agent:0.1.0','agent-os-mem0:0.1.0']){try{const result=await command('docker',['image','inspect',image,'--format','{{.Os}}/{{.Architecture}}']);checks.push({name:'image:'+image,state:result.code!==0?'missing':result.stdout.trim()===(linux?imagePlatform(process.arch):'linux/arm64')?'ready':'error',detail:result.code===0?result.stdout.trim():'Run pnpm images:build'});}catch{checks.push({name:'image:'+image,state:'missing',detail:'Docker image inspection unavailable'});}}
 let config;try{config=z.object({vault:z.string(),controlPort:z.number().int(),postgresPort:z.number().int().optional(),mem0Port:z.number().int(),gatewayPort:z.number().int(),}).refine(value=>new Set([value.controlPort,value.mem0Port,value.gatewayPort]).size===3,'AgentOS service ports must be distinct').parse(JSON.parse(await readFile(join(home,'private','config.json'),'utf8')));checks.push({name:'configuration',state:'ready',detail:home});}catch(error){checks.push({name:'configuration',state:'missing',detail:(error as NodeJS.ErrnoException).code==='ENOENT'?'Setup required':'Configuration is invalid'});}
 const vault=config?.vault??process.env.AGENT_OS_VAULT;if(vault&&isAbsolute(vault)){try{const stat=await lstat(vault);await access(vault);checks.push({name:'vault',state:stat.isDirectory()&&!stat.isSymbolicLink()?'ready':'error',detail:vault});}catch{checks.push({name:'vault',state:'missing',detail:'Vault is unavailable: '+vault});}}else checks.push({name:'vault',state:'missing',detail:'Set AGENT_OS_VAULT to an absolute dedicated vault path'});
 const privateDir=join(home,'private');for(const name of ['auth-secret','bootstrap-secret','openai-api-key','anthropic-api-key','mem0-api-key']){try{const info=await lstat(join(privateDir,name));checks.push({name:'credential:'+name,state:info.isFile()&&!info.isSymbolicLink()&&(info.mode&0o777)===0o600?'ready':'error',detail:'Present; value not read'});}catch{checks.push({name:'credential:'+name,state:'missing',detail:'Not configured'});}}
 try{const info=await lstat(join(privateDir,'agent-os.db'));checks.push({name:'database:control',state:info.isFile()&&!info.isSymbolicLink()&&info.uid===process.getuid?.()&&(info.mode&0o777)===0o600?'ready':'error',detail:'SQLite '+join(privateDir,'agent-os.db')+'; contents not read'});}catch{checks.push({name:'database:control',state:'missing',detail:config?.postgresPort!==undefined?'Pre-SQLite installation: convert its PostgreSQL database with scripts/migrate-postgres-to-sqlite.ts before up':'Created and migrated by the first up'});}
 for(const [name,port]of [['control',config?.controlPort??4310],['mem0',config?.mem0Port??18888],['gateway',config?.gatewayPort??17671]] as const){const state=await portState(port);checks.push({name:'port:'+name,state:state==='available'?'ready':'occupied',detail:'127.0.0.1:'+port+' '+state+'; never terminate another port owner'});}
 if(linux)checks.push(...await linuxHostChecks(home,options.probe,edition.edition==='os'?'os':'linux'));
 return checks;
}

/** The first doctor line: "macOS 네이티브 (arm64)", "Linux 네이티브 (Ubuntu 24.04 LTS, x64)", "AgentOS OS (Fedora bootc 45, 이미지 …)". */
export const editionCheck=(edition:EditionInfo):Check=>({name:'edition',state:'ready',detail:editionLabel(edition)});
const hostTools=[['pnpm','pnpm',['--version']],['docker','docker',['version','--format','{{json .Server}}']],['xcodebuild','/usr/bin/xcodebuild',['-version']],['existing-openshell','openshell',['--version']]] as const;
export interface DoctorHostOptions {platform?:NodeJS.Platform;probe?:Partial<LinuxProbe>;
 /** The edition to check for (default: detected for `platform`, apps/control/src/edition.ts). */
 edition?:EditionInfo}

/*
 * Linux (roadmap 3a, Fedora first): what this host needs to run AgentOS, each item ready/missing/error. Only reads; tests inject a
 * fake probe. macOS-only items (launchctl, VZ, sandbox-exec, PDFKit) are reported as not_applicable instead of failing.
 */
export interface LinuxProbe {
 env:NodeJS.ProcessEnv;
 user:string;
 uid:number;
 readText(path:string):Promise<string>;
 /** lstat of a path, or undefined when it does not exist. */
 stat(path:string):Promise<{uid:number;mode:number;isDirectory:boolean;isSymbolicLink:boolean}|undefined>;
 /** An executable of that name on PATH (absolute path), or null. */
 which(name:string):Promise<string|null>;
 run(program:string,args:string[]):Promise<CommandResult>;
}
/** The environment that reaches the systemd user manager: the minimal host environment plus its runtime directory and bus. */
export function userManagerEnvironment(env:NodeJS.ProcessEnv=process.env):NodeJS.ProcessEnv{
 const result=hostEnvironment({LANG:'C',LC_ALL:'C'}),runtime=env.XDG_RUNTIME_DIR??(process.getuid?'/run/user/'+process.getuid():undefined);
 if(runtime)result.XDG_RUNTIME_DIR=runtime;
 if(env.DBUS_SESSION_BUS_ADDRESS)result.DBUS_SESSION_BUS_ADDRESS=env.DBUS_SESSION_BUS_ADDRESS;
 return result;
}
export const imagePlatform=(arch:string)=>'linux/'+(arch==='x64'?'amd64':arch);
export function linuxHostCheck(arch:string):Check{
 const ok=arch==='arm64'||arch==='x64';
 return {name:'host',state:ok?'ready':'error',detail:'linux/'+arch+'; supported: darwin/arm64, linux/arm64, linux/x64 (Linux port in progress: the host bridge, VZ and the sandbox gateway are macOS-only so far)'};
}
async function whichOnPath(name:string,env:NodeJS.ProcessEnv):Promise<string|null>{
 for(const dir of (env.PATH??'/usr/local/bin:/usr/bin:/bin').split(delimiter)){
  if(!isAbsolute(dir))continue;
  const candidate=join(dir,name);
  try{await access(candidate,constants.X_OK);if((await lstat(candidate)).isDirectory())continue;return candidate;}catch{/* next */}
 }
 return null;
}
function defaultProbe(env:NodeJS.ProcessEnv):LinuxProbe{
 let user='';try{user=userInfo().username;}catch{user=env.USER??'';}
 return {env,user,uid:process.getuid?.()??-1,
  readText:path=>readFile(path,'utf8'),
  stat:path=>lstat(path).then(info=>({uid:info.uid,mode:info.mode,isDirectory:info.isDirectory(),isSymbolicLink:info.isSymbolicLink()}),(error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return undefined;throw error;}),
  which:name=>whichOnPath(name,env),
  run:(program,args)=>command(program,args,{env:userManagerEnvironment(env),timeout:10000})};
}
export const macOnlyItems=[['launchctl','launchd LaunchAgent (on Linux: systemd user unit, see systemd-user)'],['vz','Virtualization.framework VMs (on Linux: KVM/QEMU, not yet)'],['sandbox-exec','macOS Seatbelt exec isolation (on Linux: Landlock, see landlock)'],['pdfkit','PDFKit PDF rendering (on Linux: poppler, see poppler)']] as const;
/**
 * edition 'os' (AgentOS OS, Fedora bootc): AgentOS is a system service of the image, so the systemd system manager and bootc are
 * checked instead of the user manager, and linger does not apply.
 */
export async function linuxHostChecks(home:string,overrides:Partial<LinuxProbe>={},edition:'linux'|'os'='linux'):Promise<Check[]>{
 const probe={...defaultProbe(overrides.env??process.env),...overrides},checks:Check[]=[];
 const guard=async(name:string,work:()=>Promise<Check>)=>{try{checks.push(await work());}catch(error){checks.push({name,state:'error',detail:'Check failed: '+(error instanceof Error?error.message:String(error)).slice(0,200)});}};
 if(edition==='os'){
  await guard('systemd-system',async()=>{
   const result=await probe.run('systemctl',['is-system-running']).catch(()=>undefined);
   if(!result)return {name:'systemd-system',state:'error',detail:'systemctl not found; AgentOS OS runs AgentOS as the system service agentos.service'};
   const state=result.stdout.trim().split('\n')[0]??'';
   return state==='running'||state==='degraded'?{name:'systemd-system',state:'ready',detail:'system manager '+state+(state==='degraded'?' (a unit failed: systemctl --failed)':'')}:{name:'systemd-system',state:'error',detail:'system manager '+(state||'unavailable (exit '+result.code+')')};
  });
  await guard('bootc',async()=>{
   const result=await probe.run('bootc',['status','--format','json']).catch(()=>undefined);
   if(!result)return {name:'bootc',state:'error',detail:'bootc not found; AgentOS OS is updated with bootc upgrade'};
   if(result.code!==0){const reason=(result.stderr||result.stdout).replace(/\s+/g,' ').trim().slice(0,160);return {name:'bootc',state:'missing',detail:/root|permission|privilege/i.test(reason)?'bootc status needs root (sudo bootc status); read-only check skipped':'bootc status failed: '+(reason||'exit '+result.code)};}
   let status;try{status=parseBootcStatus(result.stdout);}catch{return {name:'bootc',state:'error',detail:'bootc status output is not JSON'};}
   return {name:'bootc',state:status.available?'ready':'error',detail:bootcSummary(status)};
  });
  checks.push({name:'linger',state:'not_applicable',detail:'Not applicable on AgentOS OS: AgentOS is a system service, independent of login sessions'});
 }
 else await guard('systemd-user',async()=>{
  const result=await probe.run('systemctl',['--user','is-system-running']).catch(()=>undefined);
  if(!result)return {name:'systemd-user',state:'missing',detail:'systemctl not found; install-service needs the systemd user manager'};
  const state=result.stdout.trim().split('\n')[0]??'';
  if(state==='running'||state==='degraded')return {name:'systemd-user',state:'ready',detail:'user manager '+state+(state==='degraded'?' (a user unit failed: systemctl --user --failed)':'')};
  return {name:'systemd-user',state:'missing',detail:'user manager unavailable ('+(state||result.stderr.trim().slice(0,160)||'exit '+result.code)+'); install-service needs a systemd user session (systemctl --user)'};
 });
 if(edition==='linux')await guard('linger',async()=>{
  if(!probe.user)return {name:'linger',state:'missing',detail:'Account name unknown'};
  const flag=await probe.stat(join('/var/lib/systemd/linger',probe.user));
  return flag?{name:'linger',state:'ready',detail:'enabled for '+probe.user+': AgentOS keeps running without a login session'}:{name:'linger',state:'missing',detail:'off: AgentOS stops with the last login session. Optional: sudo loginctl enable-linger '+probe.user};
 });
 await guard('landlock',async()=>{
  let lsm:string;
  try{lsm=(await probe.readText('/sys/kernel/security/lsm')).trim();}
  catch{return {name:'landlock',state:'missing',detail:'/sys/kernel/security/lsm is unreadable (securityfs not mounted, or a container); exec isolation needs Landlock'};}
  return lsm.split(',').includes('landlock')?{name:'landlock',state:'ready',detail:'active LSMs: '+lsm}:{name:'landlock',state:'missing',detail:'Landlock is not an active LSM ('+lsm+'); enable it with the kernel parameter lsm=landlock,…'};
 });
 for(const [name,programs,purpose] of [['chromium',['chromium-browser','chromium','google-chrome-stable','google-chrome'],'browser engine / kiosk session'],['poppler',['pdftotext','pdftoppm'],'PDF text and pages'],['ffmpeg',['ffmpeg'],'audio/video conversion'],['espeak-ng',['espeak-ng'],'offline speech']] as const){
  await guard(name,async()=>{
   for(const program of programs){const found=await probe.which(program);if(found)return {name,state:'ready',detail:found};}
   return {name,state:'missing',detail:'Not installed (optional: '+purpose+'; Fedora: sudo dnf install '+({chromium:'chromium',poppler:'poppler-utils',ffmpeg:'ffmpeg-free','espeak-ng':'espeak-ng'} as Record<string,string>)[name]+')'};
  });
 }
 await guard('xdg-paths',async()=>{
  const problems:string[]=[],notes:string[]=[];
  for(const name of ['XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_STATE_HOME','XDG_RUNTIME_DIR'])if(probe.env[name]&&!isAbsolute(probe.env[name]))problems.push(name+' is not absolute (ignored)');
  // The AgentOS home and the folder it lives in: owned by this account and not writable by others. In the Docker image the home is
  // the /data volume (its parent is the image's root-owned /) and there is no systemd user session, so only the home itself counts.
  const container=probe.env.AGENTOS_EDITION?.trim().toLowerCase()==='container';
  for(const path of container?[home]:[dirname(home),home]){
   const info=await probe.stat(path);
   if(!info){notes.push(path+' not created yet');continue;}
   if(info.isSymbolicLink){notes.push(path+' is a symbolic link');continue;}
   if(info.uid!==probe.uid)problems.push(path+' is owned by uid '+info.uid);
   else if((info.mode&0o022)!==0)problems.push(path+' is writable by others ('+(info.mode&0o777).toString(8)+')');
  }
  const runtime=probe.env.XDG_RUNTIME_DIR&&isAbsolute(probe.env.XDG_RUNTIME_DIR)?probe.env.XDG_RUNTIME_DIR:'/run/user/'+probe.uid,info=await probe.stat(runtime);
  if(!info)(container?notes:problems).push('XDG_RUNTIME_DIR '+runtime+' missing (no systemd user session'+(container?' in the container)':')'));
  else if(info.uid!==probe.uid||(info.mode&0o077)!==0)problems.push('XDG_RUNTIME_DIR '+runtime+' must be 0700 and owned by this account');
  const data=xdgDir(probe.env.XDG_DATA_HOME,join(probe.env.HOME??'~','.local','share'));
  return {name:'xdg-paths',state:problems.length?'error':'ready',detail:(problems.length?problems.join('; '):'home '+home+' (data '+data+', runtime '+runtime+')')+(notes.length?' · '+notes.join('; '):'')};
 });
 for(const [name,detail] of [...macOnlyItems,['xcodebuild','Xcode (builds the macOS VZ runner)']] as const)checks.push({name,state:'not_applicable',detail:'macOS only — not applicable on Linux: '+detail});
 return checks;
}
