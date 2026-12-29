import {activeMaintenanceMarker} from '../../apps/control/src/operator.ts';
import {supervisorUpdateStatus} from './supervisor-status.ts';
import {constants,realpathSync} from 'node:fs';
import {access,lstat,readFile,readdir,statfs} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join,sep} from 'node:path';
import {entryEndsWith,entryForms} from '../entry-command.ts';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {UpgradeProposal,upgradeBusyStates} from '@agent-os/contracts/upgrade';
import {jobRunner} from '@agent-os/contracts/npm-package';
import {DiskScanDiagnostics} from '../../apps/control/src/disk-scan-setting.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {diskScanner} from '@agent-os/contracts/npm-package';
import {jobRunnerAvailable} from '../../apps/control/src/native-job-process.ts';
import {isSupportedNodeRuntime} from '@agent-os/contracts/node-runtime';
import type {CliOverview} from '@agent-os/contracts/local-cli';
import {editionLabel,editionProfiles,type BootcStatus,type EditionInfo} from '@agent-os/contracts/edition';
import {bootcStatus,bootcSummary,detectInstallMethod,editionInfoForPlatform,hostEditionProbe} from '../../apps/control/src/edition.ts';
import {inspectGateway} from '@agent-os/runtime';
import {defaultHomeLabel,loadConfig,readPrivateConfig,type AppConfig} from '../../apps/control/src/config.ts';
import {findVaultBundle} from '../../apps/control/src/native-memory.ts';
import {detectExecIsolation} from '../../apps/control/src/native-agent-tools.ts';
import {execSandboxStatus,sandboxHint} from '../../apps/control/src/native-exec-sandbox.ts';
import {SshAgentLocator,describeAgentSource} from '../../apps/control/src/ssh-agent-socket.ts';
import {command,doctor as hostDoctor,userManagerEnvironment} from '../doctor.ts';
import {gatewayConfiguration,processIdentity,systemdExecArg,systemdUnitName,systemdUnitPath} from '../services.ts';
import {supervisorImplementation} from '../rust-supervisor.ts';
import {ControlClient,ControlError} from './client.ts';
import {cliLinkState} from './install-cli.ts';
import {logPath,summarizeErrors,tailLines} from './logs.ts';
import {bytes,redact} from './text.ts';

/*
 * `agentos doctor`: what is wrong with this AgentOS installation, each problem with a fix when one is safe to offer.
 *
 * Every check only reads: files and permissions of the home, process records (is the recorded pid alive), the Control API (health and,
 * with the local CLI token, the overview), the AgentOS database through a read-only SQLite connection (PRAGMA quick_check) and the
 * tail of the service logs. No secret value is read into a result: credentials show as present or not; log lines are redacted.
 * Fixes are applied by doctor-fix.ts, which checks each precondition again right before acting.
 */

export type CheckState='ok'|'warn'|'error'|'info';
export type FixKind='start-services'|'restart-services'|'recover-upgrade'|'fix-permissions'|'remove-stale-record'|'remove-stale-lock'|'install-cli'|'open-log';
export interface DoctorFix {
 kind:FixKind;
 /** What the fix acts on (an upgrade id, a service name, a lock path, a log name). */
 target?:string;
 label:string;
 /** What the fix does and why, shown before it runs. */
 explain:string;
 /** Applied by `agentos doctor --fix` without asking (reversible, touches no user data, precondition re-checked). */
 safe:boolean;
 /** When set, the owner must type this word to run the fix (it interrupts work or rewrites installed files). */
 confirmWord?:string;
}
export interface DoctorCheck {id:string;group:string;title:string;state:CheckState;detail:string;fix?:DoctorFix|undefined}
export interface DoctorReport {
 home:string;root:string;at:string;
 /** The edition checked for (docs/editions.md); its one-line label is also the first check. */
 edition?:EditionInfo;
 /** Whether the services of this home were started from this install (null: no service record to tell). */
 ownInstall:boolean|null;
 checks:DoctorCheck[];
 summary:Record<CheckState,number>;
}
export interface DoctorOptions {
 home:string;
 /** The AgentOS install the CLI runs from (scripts/services.ts repoRoot). */
 root:string;
 /** The OS account's home (for ~/.local/bin/agentos, ~/.agents and LaunchAgents). */
 userHome?:string;
 env?:NodeJS.ProcessEnv;
 /** Skips the slow host tool checks of scripts/doctor.ts (docker, xcodebuild, images): tests. */
 skipHostTools?:boolean;
 now?:()=>number;
 client?:ControlClient;
 /** Running processes as "pid command" lines (default: ps). Tests pass a fake. */
 processes?:()=>Promise<string[]>;
 /** The operating system the checks are for (default: this process's). Linux checks the systemd user unit instead of the LaunchAgent. */
 platform?:NodeJS.Platform;
 /** `systemctl --user …` for the Linux service check (tests pass a fake). */
 systemctl?:(args:string[])=>Promise<{code:number;stdout:string;stderr:string}>;
 /** The edition to check for (default: detected for `platform`). AgentOS OS checks the system service and bootc instead. */
 edition?:EditionInfo;
 /** AgentOS OS: the read-only `bootc status` (tests pass a fake). */
 bootc?:()=>Promise<BootcStatus>;
}

export const serviceNames=['supervisor','control','host-bridge'] as const;
export type ServiceName=typeof serviceNames[number];
const ServiceRecord=z.object({pid:z.number().int().positive(),started:z.string(),command:z.string(),executable:z.string(),entry:z.string(),home:z.string(),supervision:z.enum(['standalone','foreground']).optional()}).loose();
export type ServiceRecord=z.infer<typeof ServiceRecord>;
export interface ServiceState {name:ServiceName;record:ServiceRecord|null;alive:boolean;problem:string|null;own:boolean|null}

/** One service's process record and whether that very process (same pid and start time) is still running. */
export async function serviceState(privateDir:string,name:ServiceName,root:string):Promise<ServiceState>{
 const path=join(privateDir,name+'-process.json');
 let record:ServiceRecord;
 try{
  const info=await lstat(path);
  if(!info.isFile()||info.isSymbolicLink()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0)return {name,record:null,alive:false,problem:'프로세스 기록 파일이 안전하지 않습니다 (소유자 전용 0600 일반 파일이어야 함)',own:null};
  record=ServiceRecord.parse(JSON.parse(await readFile(path,'utf8')));
 }catch(error){
  if((error as NodeJS.ErrnoException).code==='ENOENT')return {name,record:null,alive:false,problem:null,own:null};
  return {name,record:null,alive:false,problem:'프로세스 기록을 읽지 못했습니다'+unreadable(error),own:null};
 }
 const identity=await processIdentity(record.pid).catch(()=>undefined);
 const alive=Boolean(identity&&identity.started===record.started&&identity.command===record.command);
 return {name,record,alive,problem:null,own:ownsEntry(root,record)||name==='control'&&ownsGenerationEntry(privateDir,root,record)};
}
const withSep=(path:string)=>path.endsWith(sep)?path:path+sep;
/** Whether a process record was written by services started from `root` (the bridge executable and Node entries live under it). */
export const ownsEntry=(root:string,record:{entry:string})=>record.entry.startsWith(withSep(root));
/**
 * Generation mode (scripts/generation-supervisor.ts): the active Control of a release-bundle install may run from another release of
 * the same home (a zero-downtime update started it from <home>/releases/<version>); a CLI of any release of that home owns it.
 */
export function ownsGenerationEntry(privateDir:string,root:string,record:{entry:string}){
 if(!entryEndsWith(record.entry,'apps/control/src/main.ts'))return false;
 const home=dirname(privateDir),real=(path:string)=>{try{return realpathSync(path);}catch{return path;}};
 const releases=withSep(real(join(home,'releases'))),ownRoot=real(root);
 return real(record.entry).startsWith(releases)&&(ownRoot.startsWith(releases)||ownRoot===real(join(home,'current')));
}
/** Whether `pid` is gone (ESRCH). A pid that exists under another owner (EPERM) counts as alive. */
export function pidDead(pid:number):boolean{
 try{process.kill(pid,0);return false;}catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}
}
const psLines=async()=>{const result=await command('/bin/ps',['-axo','pid=,command='],{timeout:5000});return result.code===0?result.stdout.split('\n').map(line=>line.trim()).filter(Boolean):[];};
/** A running upgrade runner (scripts/agent-os.ts upgrade run|revert|recover) for any install. */
export const runnerRunning=(lines:readonly string[])=>lines.some(line=>/agent-os\.(ts|js) upgrade (run|revert|recover)\b/.test(line));

const tally=(checks:readonly DoctorCheck[])=>{const summary:Record<CheckState,number>={ok:0,warn:0,error:0,info:0};for(const check of checks)summary[check.state]++;return summary;};
const message=(error:unknown)=>redact(error instanceof Error?error.message:String(error)).slice(0,300);
async function withTimeout<T>(work:Promise<T>,ms:number,label:string):Promise<T>{
 let timer:NodeJS.Timeout|undefined;
 try{return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(label+': '+Math.round(ms/1000)+'초 안에 끝나지 않았습니다')),ms);timer.unref();})]);}
 finally{clearTimeout(timer);}
}

/** Runs every check. Never throws for a failing check: the failure is the check's result. */
export async function runDoctor(options:DoctorOptions):Promise<DoctorReport>{
 const {home,root}=options,userHome=options.userHome??homedir(),env=options.env??process.env,now=options.now??Date.now,platform=options.platform??process.platform,linux=platform==='linux';
 const edition=options.edition??editionInfoForPlatform(platform),imageEdition=edition.edition==='os';
 const privateDir=join(home,'private'),checks:DoctorCheck[]=[];
 const add=(check:DoctorCheck)=>{checks.push(check);return check;};
 const guard=async(id:string,group:string,title:string,work:()=>Promise<void>)=>{try{await work();}catch(error){add({id,group,title,state:'error',detail:'점검 중 오류: '+message(error)});}};
 /** A check that does not apply to this edition: shown as "해당 없음" so the owner sees it was not forgotten. */
 const notApplicable=(id:string,group:string,title:string,why:string)=>add({id,group,title,state:'info',detail:'해당 없음 ('+edition.name+'): '+why});

 // ── 에디션: 맨 위 한 줄 ──
 const installMethod=detectInstallMethod({...hostEditionProbe(env),installRoot:root});
 add({id:'edition',group:'기본',title:'에디션',state:'info',detail:editionLabel(edition)+' · 업데이트: '+(edition.updateMethod==='image'?'이미지 (bootc)':installMethod==='npm'?'npm 패키지 (agentos update)':installMethod==='container'?'Docker 이미지 (새 태그로 교체)':'소스 자체 업그레이드')});
 // npm package installs: integrity (manifest.json), the active release (current) and the native helpers (package-release.ts).
 if(installMethod==='npm')await guard('package','설치','패키지',async()=>{const {packageDoctorChecks}=await import('./package-release.ts');for(const check of await packageDoctorChecks({home,root,installMethod}))add({...check,group:'설치'});});

 // ── 기본: Node, 호스트 도구, 설정 ──
 await guard('node','기본','Node 버전',async()=>{
  const engines=await readFile(join(root,'package.json'),'utf8').then(text=>z.object({engines:z.object({node:z.string()}).partial().optional()}).loose().parse(JSON.parse(text)).engines?.node??null,()=>null);
  const ok=isSupportedNodeRuntime(process.versions.node);
  add({id:'node',group:'기본',title:'Node 버전',state:ok?'ok':'error',detail:process.versions.node+(engines?' (필요: '+engines+')':'')+(ok?'':' — AgentOS는 Node 24.22.1 이상 24.x에서만 안전하게 동작합니다. <home>/runtime/node의 고정 런타임이나 Node 24를 쓰세요.')});
 });
 const nativeRunner=jobRunnerAvailable(join(root,jobRunner.target));
 add({id:'job-runner',group:'기본',title:'백그라운드 명령 실행기',state:nativeRunner?'ok':'warn',detail:nativeRunner?'Rust 실행기를 사용할 수 있습니다.':'Rust 실행 파일이 없거나 실행 권한이 없어 Node 실행기를 사용합니다.'});
 if(!options.skipHostTools)await guard('host-tools','기본','호스트 도구',async()=>{
  for(const item of await withTimeout(linux?hostDoctor(home,{platform:'linux',edition}):hostDoctor(home,{edition}),60_000,'호스트 도구 점검')){
   // edition: the first line already; bootc: its own check in the upgrade group.
   if(item.name==='edition'||item.name==='bootc')continue;
   if(item.name==='node'||item.name.startsWith('port:')||item.name==='configuration'||item.name.startsWith('database:'))continue;
   const optional=item.name==='existing-openshell'||item.name.startsWith('image:')||(item.name==='xcodebuild'&&item.state!=='ready')||/credential:(openai|anthropic|mem0)-api-key|credential:bootstrap-secret/.test(item.name)||linuxOptional.includes(item.name);
   // Only the host itself is a hard failure here; Docker, Xcode (the VZ runner build) and images matter for some features only.
   // not_applicable: a macOS-only item on Linux (launchctl, VZ, sandbox-exec, PDFKit, Xcode).
   const state:CheckState=item.state==='ready'?'ok':item.state==='not_applicable'?'info':item.name==='host'||(item.name.startsWith('credential:')&&item.state==='error')||(item.name==='xdg-paths'&&item.state==='error')?'error':optional?'info':'warn';
   const note=item.name.startsWith('image:')&&item.state!=='ready'?' (예전 Docker 에이전트용 — 기본 네이티브 에이전트에는 필요 없음)':optional&&item.state==='missing'?' (선택 사항)':item.name==='xcodebuild'&&item.state!=='ready'?' (VZ 실행기 빌드에만 필요)':'';
   const detail=redact(item.detail.replace(/\s+/g,' ')).slice(0,200);
   add({id:'host:'+item.name,group:'기본',title:hostTitle(item.name),state,detail:item.state==='not_applicable'?'해당 없음 ('+edition.name+'): '+detail.replace(/^(macOS only — not applicable on Linux|Not applicable on AgentOS OS): /,''):detail+note});
  }
 });
 let config:AppConfig|null=null;
 await guard('config','기본','설정 파일',async()=>{
  try{
   const stored=await readPrivateConfig(home);
   try{config=await loadConfig(home);add({id:'config',group:'기본',title:'설정 파일',state:'ok',detail:join(privateDir,'config.json')+' 읽음 (Control 포트 '+stored.controlPort+')'});}
   catch(error){add({id:'config',group:'기본',title:'설정 파일',state:'error',detail:'config.json은 읽었지만 설치 정보가 완전하지 않습니다: '+message(error)});}
  }catch(error){
   const code=(error as {code?:string}).code;
   add({id:'config',group:'기본',title:'설정 파일',state:'error',detail:code==='setup_required'?'설정이 없습니다. pnpm agent-os setup --vault PATH 를 먼저 실행하세요.':'config.json을 읽지 못했습니다: '+message(error)});
  }
 });
 const port=config?(config as AppConfig).controlPort:await readPrivateConfig(home).then(value=>value.controlPort,()=>4310);

 // ── 데이터: 권한, 디스크, DB ──
 await guard('permissions','데이터','private 폴더 권한',async()=>{
  let problems:PermissionProblem[]|null;
  try{problems=await privatePermissionProblems(privateDir);}
  catch(error){add({id:'permissions',group:'데이터',title:'private 폴더 권한',state:'error',detail:privateDir+'를 읽을 수 없습니다'+unreadable(error)+' — 이 계정이 AgentOS를 설치한 계정인지, 폴더 소유자가 바뀌지 않았는지(sudo로 실행한 적이 있는지) 확인하세요.'});return;}
  if(problems===null){add({id:'permissions',group:'데이터',title:'private 폴더 권한',state:'error',detail:privateDir+'가 없습니다 (설정 전이거나 홈 경로가 잘못됨).'});return;}
  add({id:'permissions',group:'데이터',title:'private 폴더 권한',state:problems.length?'error':'ok',
   detail:problems.length?problems.slice(0,6).map(item=>(item.path===privateDir?'private/':item.path.slice(privateDir.length+1))+' ('+item.mode.toString(8)+')').join(', ')+(problems.length>6?' 외 '+(problems.length-6)+'개':'')+' — 다른 사용자가 읽을 수 있습니다':'폴더 0700, 파일 0600',
   ...problems.some(item=>item.fixable)?{fix:{kind:'fix-permissions',label:'권한 고치기',explain:'private 폴더를 0700, 그 안의 파일을 0600(실행 비트는 유지 안 함)으로 바꿉니다. 이 계정 소유의 일반 파일·폴더만 바꾸고 심볼릭 링크는 건드리지 않습니다. 내용은 바뀌지 않습니다.',safe:true}}:{}});
 });
 await guard('disk','데이터','디스크 여유 공간',async()=>{
  const info=await statfs(home);
  const free=Number(info.bavail)*Number(info.bsize),total=Number(info.blocks)*Number(info.bsize),ratio=total?free/total:1;
  const state:CheckState=free<2*1024**3||ratio<0.03?'error':free<10*1024**3||ratio<0.08?'warn':'ok';
  add({id:'disk',group:'데이터',title:'디스크 여유 공간',state,detail:bytes(free)+' 남음 / '+bytes(total)+' ('+Math.round(ratio*100)+'%)'+(state==='ok'?'':' — 업그레이드 백업과 데이터베이스에 공간이 필요합니다')});
 });
 await guard('database','데이터','데이터베이스 무결성',async()=>{
  const path=join(privateDir,'agent-os.db');
  let info;
  try{info=await lstat(path);}
  catch(error){
   if((error as NodeJS.ErrnoException).code==='ENOENT'){add({id:'database',group:'데이터',title:'데이터베이스 무결성',state:'info',detail:'agent-os.db가 아직 없습니다 (첫 up에서 만들어집니다).'});return;}
   add({id:'database',group:'데이터',title:'데이터베이스 무결성',state:'error',detail:'agent-os.db를 확인할 수 없습니다'+unreadable(error)});return;
  }
  if(!info.isFile()||info.isSymbolicLink()){add({id:'database',group:'데이터',title:'데이터베이스 무결성',state:'error',detail:'agent-os.db가 일반 파일이 아닙니다.'});return;}
  add({id:'database',group:'데이터',title:'데이터베이스 무결성',...quickCheck(path,info.size)});
 });

 // ── 서비스 ──
 const states=new Map<ServiceName,ServiceState>();
 for(const name of serviceNames)states.set(name,await serviceState(privateDir,name,root));
 const own=[...states.values()].filter(state=>state.record).map(state=>state.own);
 const ownInstall=own.length?own.every(Boolean):null;
 const foreignRoot=[...states.values()].find(state=>state.record&&!state.own)?.record?.entry;
 const paused=Boolean(await activeMaintenanceMarker(new PrivateStore(privateDir)));
 const health=await (options.client??new ControlClient(port,null)).health();
 const controlAlive=states.get('control')!.alive;
 const startFix=(why:string):DoctorFix=>({kind:'start-services',label:'서비스 시작',explain:'agent-os up과 같습니다: 감독 프로세스(supervisor)를 띄우고 gateway·host-bridge·Control을 시작한 뒤 Control이 준비될 때까지 기다립니다 (최대 3분). '+why,safe:!paused&&ownInstall!==false});
 for(const state of states.values()){
  const title=serviceTitle(state.name);
  if(state.problem){add({id:'service:'+state.name,group:'서비스',title,state:'error',detail:state.problem});continue;}
  if(!state.record){
   add({id:'service:'+state.name,group:'서비스',title,state:paused?'info':'error',detail:paused?'중지됨 (agent-os down으로 멈춤)':'실행 중이 아닙니다',...state.name==='control'||state.name==='supervisor'?{fix:startFix(paused?'down으로 멈춘 상태를 해제합니다.':'')}:{}});
   continue;
  }
  if(!state.alive){
   add({id:'service:'+state.name,group:'서비스',title,state:paused?'info':'error',detail:(paused?'중지됨 (down). ':'실행 중이 아닙니다. ')+'남은 기록: pid '+state.record.pid,
    fix:pidDead(state.record.pid)?{kind:'remove-stale-record',target:state.name,label:'남은 프로세스 기록 지우기',explain:'private/'+state.name+'-process.json은 이미 끝난 프로세스(pid '+state.record.pid+')의 기록입니다. 그 pid가 살아 있지 않음을 다시 확인한 뒤 이 기록 파일만 지웁니다.',safe:true}:startFix('')});
   continue;
  }
  add({id:'service:'+state.name,group:'서비스',title,state:state.own===false?'warn':'ok',
   detail:'실행 중 (pid '+state.record.pid+(state.name==='supervisor'?', '+(supervisorImplementation(state.record.command)==='rust'?'Rust':'TypeScript'):'')+(state.record.supervision?', '+(state.record.supervision==='standalone'?'백그라운드':linux?'systemd/포그라운드':'LaunchAgent/포그라운드'):'')+')'+(state.own===false?' — 다른 설치('+installOf(state.record.entry)+')에서 시작됨':'')});
 }
 if(installMethod==='npm')await guard('supervisor-update','서비스','Supervisor 릴리스',async()=>{
  const {readCurrent}=await import('./package-release.ts');
  const report=await supervisorUpdateStatus(home,await readCurrent(home),{platform,env});
  const startup=report.running?.startup;
  const started=startup?' · '+startup.kind+(startup.restarts===null?' (자동 재시작 확인 불가)':startup.restarts?' (자동 재시작)':' (자동 재시작 없음)'):'';
  add({id:'supervisor-update',group:'서비스',title:'Supervisor 릴리스',state:report.handover?.state==='failed'||report.handover?.state==='deferred'?'warn':'info',
   detail:(report.running?.version??'실제 버전 미확인')+started+(report.handover?' — '+report.handover.reason:'')});
  if(report.hostBridge?.reason)add({id:'host-bridge-update',group:'서비스',title:'Host bridge 릴리스',state:'info',detail:(report.hostBridge.version??'실제 버전 미확인')+' — '+report.hostBridge.reason});
 });
 if(ownInstall===false)add({id:'install',group:'서비스',title:'설치 위치',state:'warn',detail:'이 홈의 서비스는 '+installOf(foreignRoot??'')+'에서 시작되었습니다. 지금 agentos는 '+root+'에서 실행 중이라 서비스 시작·재시작·업그레이드 복구는 하지 않습니다. 그 설치의 agentos를 쓰세요.'+(installMethod==='npm'?' 이 릴리스 번들 설치로 옮기려면: agentos switch-install --dry-run':'')});
 add({id:'control:health',group:'서비스',title:'Control 응답 (/api/health)',state:health.ok?'ok':'error',
  detail:'127.0.0.1:'+port+' — '+health.detail+(!health.ok&&!controlAlive&&health.status>0?' (다른 프로그램이 이 포트를 쓰고 있습니다. 끄지 않으니 직접 확인하세요)':''),
  ...!health.ok&&controlAlive?{fix:{kind:'restart-services',label:'서비스 다시 시작',explain:'Control 프로세스는 있지만 응답하지 않습니다. agent-os down 후 up을 실행합니다. 진행 중인 격리 작업이 있으면 멈추지 않고 거절합니다. 실행 중인 대화가 끊길 수 있습니다.',safe:false,confirmWord:'재시작'}}:{}});
 if(health.ok){
  const ready=await (options.client??new ControlClient(port,null)).ready();
  add({id:'control:ready',group:'서비스',title:'Control 준비 (/health/ready)',state:ready.ok?'ok':'warn',detail:ready.ok?'준비됨':'아직 준비 중이거나 점검(maintenance) 상태입니다 (HTTP '+ready.status+')'});
 }
 if(imageEdition)await guard('systemd','서비스','시스템 서비스 (agentos.service)',async()=>{add(await systemServiceCheck(env,options.systemctl));});
 else if(linux)await guard('systemd','서비스','로그인 시 자동 시작 (systemd 사용자 유닛)',async()=>{add(await systemdUnitCheck(home,root,userHome,env,options.systemctl));});
 else await guard('launchagent','서비스','로그인 시 자동 시작 (LaunchAgent)',async()=>{
  const plist=join(userHome,'Library','LaunchAgents','ai.agent-os.control.plist');
  let text:string;
  try{text=await readFile(plist,'utf8');}
  catch(error){
   const missing=(error as NodeJS.ErrnoException).code==='ENOENT';
   add({id:'launchagent',group:'서비스',title:'로그인 시 자동 시작 (LaunchAgent)',state:missing?'info':'warn',detail:missing?'설치 안 됨 (선택: pnpm agent-os install-service)':'plist를 읽을 수 없습니다'+unreadable(error)});return;
  }
  const forHome=text.includes('<string>'+escapeXml(home)+'</string>'),forRoot=entryForms(join(root,'scripts/agent-os.ts')).some(form=>text.includes(escapeXml(form)));
  const loaded=process.platform==='darwin'?(await command('/bin/launchctl',['print','gui/'+process.getuid?.()+'/ai.agent-os.control'],{timeout:5000}).catch(()=>({code:1,stdout:'',stderr:''}))):{code:1,stdout:'',stderr:''};
  const stateLine=/^\s*state = (.*)$/m.exec(loaded.stdout)?.[1]??null;
  add({id:'launchagent',group:'서비스',title:'로그인 시 자동 시작 (LaunchAgent)',state:!forHome?'info':loaded.code===0?'ok':'warn',
   detail:!forHome?'다른 홈의 LaunchAgent입니다':(loaded.code===0?'등록됨'+(stateLine?' ('+stateLine+')':''):'plist는 있지만 launchd에 등록되어 있지 않습니다')+(forRoot?'':' — 다른 설치를 가리킵니다')});
 });
 if(!editionProfiles[edition.edition].capabilities.sandboxGateway)notApplicable('gateway','서비스','샌드박스 gateway','OpenShell 샌드박스 gateway는 macOS 에디션 전용입니다 (이 에디션의 exec 격리는 Landlock)');
 else await guard('gateway','서비스','샌드박스 gateway',async()=>{
  if(!config){add({id:'gateway',group:'서비스',title:'샌드박스 gateway',state:'info',detail:'설정을 읽지 못해 확인하지 않았습니다'});return;}
  const gateway=await withTimeout(inspectGateway(gatewayConfiguration(config)),10_000,'gateway 확인');
  add({id:'gateway',group:'서비스',title:'샌드박스 gateway',state:gateway.state==='running'?'ok':paused?'info':'warn',detail:gateway.state==='running'?'실행 중 (pid '+gateway.pid+')':'실행 중이 아닙니다 (격리 샌드박스 작업에만 필요)'});
 });
 await guard('host-bridge:socket','서비스','host-bridge 소켓',async()=>{
  if(!states.get('host-bridge')!.alive)return;
  const socket=await lstat(join(privateDir,'host-bridge.sock')).catch(()=>undefined);
  add({id:'host-bridge:socket',group:'서비스',title:'host-bridge 소켓',state:socket?.isSocket()?'ok':'error',detail:socket?.isSocket()?'private/host-bridge.sock 있음':'host-bridge는 실행 중인데 소켓이 없습니다'});
 });
 await guard('stale-locks','서비스','남은 잠금 파일',async()=>{
  const supervisorLock=join(privateDir,'supervisor.lock');
  const lock=await lstat(supervisorLock).catch(()=>undefined);
  if(lock){
   const old=now()-lock.mtimeMs>60_000,live=states.get('supervisor')!.alive;
   add({id:'lock:supervisor',group:'서비스',title:'감독 프로세스 잠금',state:!live&&old?'warn':'ok',detail:!live&&old?'supervisor.lock이 남아 있지만 감독 프로세스는 없습니다 ('+Math.round((now()-lock.mtimeMs)/60_000)+'분 전)':'사용 중',
    ...!live&&old&&lock.isDirectory()?{fix:{kind:'remove-stale-lock',target:'supervisor.lock',label:'남은 잠금 지우기',explain:'감독 프로세스가 없고 잠금이 1분 넘게 갱신되지 않았습니다. 다시 확인한 뒤 빈 잠금 폴더 private/supervisor.lock만 지웁니다.',safe:true}}:{}});
  }
 });

 // ── 업그레이드 ──
 const processes=await (options.processes??psLines)().catch(()=>[] as string[]);
 await guard('upgrade','업그레이드','업그레이드',async()=>{
  const dir=join(privateDir,'upgrades');
  const items:{proposal:UpgradeProposal;mtime:number;journal:string|null}[]=[];
  for(const id of await readdir(dir).catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return [] as string[];throw error;})){
   if(!/^[0-9a-f-]{36}$/.test(id))continue;
   const path=join(dir,id,'proposal.json');
   const parsed=await readFile(path,'utf8').then(text=>UpgradeProposal.safeParse(JSON.parse(text)),()=>null);
   if(!parsed?.success)continue;
   const mtime=(await lstat(path)).mtimeMs;
   const journal=await readFile(join(dir,id,'journal.json'),'utf8').then(text=>z.object({phase:z.string()}).loose().parse(JSON.parse(text)).phase,()=>null);
   items.push({proposal:parsed.data,mtime,journal});
  }
  items.sort((a,b)=>b.proposal.createdAt.localeCompare(a.proposal.createdAt));
  const runner=runnerRunning(processes);
  const stuck=items.filter(item=>item.proposal.state==='uncertain'||(upgradeBusyStates.includes(item.proposal.state)&&now()-item.mtime>45*60_000&&!runner));
  for(const item of stuck)add({id:'upgrade:'+item.proposal.id,group:'업그레이드',title:'중단된 업그레이드',state:'error',
   detail:item.proposal.id.slice(0,8)+' ('+item.proposal.state+(item.journal?', 파일 적용 단계: '+item.journal:'')+') '+clipLine(item.proposal.summary)+(item.proposal.result?.message?' — '+clipLine(item.proposal.result.message):''),
   ...runner?{}:{fix:{kind:'recover-upgrade',target:item.proposal.id,label:'업그레이드 복구',explain:'pnpm agent-os upgrade recover '+item.proposal.id+'와 같습니다: 업그레이드 전에 저장해 둔 파일을 설치 폴더에 되돌리고 이 업그레이드를 rolled_back으로 표시합니다. 데이터(private, 대화, 볼트)는 건드리지 않습니다. 끝나면 pnpm build 후 서비스를 다시 시작해야 합니다.',safe:false,confirmWord:'복구'}}});
  const busy=items.find(item=>upgradeBusyStates.includes(item.proposal.state)&&!stuck.includes(item));
  if(busy)add({id:'upgrade:busy',group:'업그레이드',title:'진행 중인 업그레이드',state:'info',detail:busy.proposal.id.slice(0,8)+' '+busy.proposal.state+' — '+clipLine(busy.proposal.summary)});
  const last=items.find(item=>!upgradeBusyStates.includes(item.proposal.state)&&!['pending','expired','rejected'].includes(item.proposal.state)&&!stuck.includes(item));
  if(last){
   // Records of the source-upgrade pipeline (this proposal list) are history on a release or npm install: updates there are `agentos update`.
   const historical=installMethod!=='source';
   const bad=!historical&&['failed','rolled_back','manual'].includes(last.proposal.state);
   add({id:'upgrade:last',group:'업그레이드',title:historical?'소스 업그레이드 기록 (과거)':'마지막 업그레이드',state:bad?'warn':historical?'info':'ok',detail:last.proposal.createdAt.slice(0,16).replace('T',' ')+' '+last.proposal.state+' — '+clipLine(last.proposal.result?.message??last.proposal.summary)});
  }else if(!stuck.length&&!busy)add({id:'upgrade:last',group:'업그레이드',title:'마지막 업그레이드',state:'info',detail:imageEdition?'해당 없음 ('+edition.name+'): 소스 업그레이드 대신 이미지로 업데이트합니다':'기록 없음'});
  const lock=await lstat(join(privateDir,'upgrades.lock')).catch(()=>undefined);
  if(lock){
   const stale=now()-lock.mtimeMs>120_000&&!runner;
   add({id:'lock:upgrade',group:'업그레이드',title:'업그레이드 잠금',state:stale?'warn':'info',detail:stale?'upgrades.lock이 남아 있지만 업그레이드 실행기가 없습니다':'업그레이드 실행기가 잠금을 잡고 있습니다',
    ...stale&&lock.isDirectory()?{fix:{kind:'remove-stale-lock',target:'upgrades.lock',label:'남은 잠금 지우기',explain:'업그레이드 실행기(agent-os.ts upgrade …) 프로세스가 없고 잠금이 2분 넘게 갱신되지 않았습니다. 다시 확인한 뒤 빈 잠금 폴더 private/upgrades.lock만 지웁니다.',safe:true}}:{}});
  }
 });

 if(imageEdition)await guard('bootc','업그레이드','이미지 (bootc)',async()=>{
  const status=await withTimeout((options.bootc??(()=>bootcStatus()))(),20_000,'bootc status');
  add({id:'bootc',group:'업그레이드',title:'이미지 (bootc)',state:status.available?(status.staged?'info':'ok'):/root/.test(status.error??'')?'info':'warn',
   detail:bootcSummary(status)+(edition.imageVersion?' · 이미지 버전 '+edition.imageVersion:'')+' — '+editionProfiles.os.updateHint});
 });

 // ── 연결: Control API를 통해 (토큰이 있을 때) ──
 const located=options.client?null:await ControlClient.forHome(home).catch(()=>null);
 const client=options.client??located?.client??new ControlClient(port,null);
 let overview:CliOverview|null=null;
 if(health.ok){
  const problem=located?.endpoint.tokenProblem;
  if(!client.hasToken)add({id:'cli-token',group:'연결',title:'agentos CLI 토큰',state:'warn',detail:problem&&!problem.startsWith('CLI 토큰이 없습니다')?problem:'Control은 응답하지만 CLI 토큰(private/cli-owner-token)이 없습니다. 이 기능이 없는 이전 버전의 Control입니다. 업그레이드 후 다시 시작하면 생깁니다.'});
  else try{overview=await client.overview();add({id:'cli-token',group:'연결',title:'agentos CLI 토큰',state:'ok',detail:'Control API에 연결됨'});}
  catch(error){add({id:'cli-token',group:'연결',title:'agentos CLI 토큰',state:'warn',detail:error instanceof ControlError?error.message:message(error)});}
 }
 await guard('disk-scan','기본','디스크 스캐너',async()=>{
  const status=overview?.diskScan??await new DiskScanDiagnostics().status(new PrivateStore(privateDir),join(root,diskScanner.target));
  add({id:'disk-scan',group:'기본',title:'디스크 스캐너',state:status.warning?'warn':'ok',detail:status.summary});
 });
 if(overview){
  const {agent,discord,models}=overview;
  add({id:'agent',group:'연결',title:'에이전트',state:agent.blocker?'error':agent.enabled?'ok':'warn',detail:(agent.enabled?'켜짐':'꺼짐')+' · 모델 '+(agent.model??'(선택 안 됨)')+(agent.blocker?' — '+agent.blocker:'')});
  if(!discord)add({id:'discord',group:'연결',title:'Discord',state:'info',detail:'Discord 기능 없음'});
  else add({id:'discord',group:'연결',title:'Discord',state:!discord.enabled?'info':!discord.tokenSet||discord.state==='error'?'error':discord.state==='ready'?'ok':'warn',
   detail:(!discord.enabled?'꺼짐':'켜짐')+' · 토큰 '+(discord.tokenSet?'설정됨':'없음')+' · 게이트웨이 '+discordState(discord.state)+(discord.botName?' ('+discord.botName+')':'')+(discord.error?' — '+redact(discord.error).slice(0,160):'')+(discord.warning?' — '+redact(discord.warning).slice(0,160):'')});
  const ready=models.filter(item=>item.status==='configured');
  add({id:'models',group:'연결',title:'모델 연결',state:!models.length?'error':ready.length===models.length?'ok':ready.length?'warn':'error',
   detail:models.length?models.map(item=>item.label+' ('+(item.status==='configured'?'로그인됨':item.status)+', 모델 '+item.models+'개)').join(', '):'모델 연결이 없습니다. 웹 콘솔에서 연결하세요.'});
  add({id:'memory',group:'연결',title:'기억 저장소 (Agent Vault)',state:agent.memory.state==='ready'?'ok':agent.memory.state==='off'?'info':'warn',detail:(({ready:'사용 중',off:'꺼짐',unavailable:'사용할 수 없음'} as Record<string,string>)[agent.memory.state]??agent.memory.state)+(agent.memory.detail?' — '+clipLine(agent.memory.detail):'')});
 }

 // ── 도구 ──
 await guard('vault-bundle','도구','Agent Vault 스킬',async()=>{
  const bundle=await findVaultBundle([env.AGENTOS_VAULT_BUNDLE??'',join(home,'tools','agent-vault'),join(userHome,'.agents','skills','agent-vault')].filter(Boolean));
  const vault=join(home,'native-agent','vault');
  const readable=await access(vault,constants.R_OK|constants.X_OK).then(()=>true,()=>false);
  add({id:'vault-bundle',group:'도구',title:'Agent Vault 스킬',state:bundle&&readable?'ok':bundle?'warn':'warn',
   detail:(bundle?'번들: '+bundle:'번들 없음 ('+defaultHomeLabel({platform:linux?'linux':'darwin',env})+'/tools/agent-vault 또는 ~/.agents/skills/agent-vault)')+' · 볼트 '+(readable?'읽을 수 있음':'없음/읽을 수 없음 ('+vault+')')});
 });
 await guard('browser','도구','Chrome / agent-browser',async()=>{
  const settings=await readFile(join(home,'browser','settings.json'),'utf8').then(text=>z.object({chromePath:z.string().optional(),agentBrowserPath:z.string().optional()}).loose().parse(JSON.parse(text)),()=>({} as {chromePath?:string;agentBrowserPath?:string}));
  const chrome=await firstExecutable(settings.chromePath?[settings.chromePath]:linux?linuxChromePaths:['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',join(userHome,'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]);
  const runtimes=join(home,'runtime','node');
  const candidates=settings.agentBrowserPath?[settings.agentBrowserPath]:[env.AGENTOS_AGENT_BROWSER??'',join(dirname(process.execPath),'agent-browser'),...(await readdir(runtimes).catch(()=>[] as string[])).map(entry=>join(runtimes,entry,'bin','agent-browser')),...(env.PATH??'').split(':').filter(Boolean).map(entry=>join(entry,'agent-browser'))];
  const binary=await firstExecutable(candidates);
  let version='';
  if(binary){const result=await command(binary,['--version'],{timeout:8000,env:{PATH:dirname(binary)+':/usr/bin:/bin',HOME:userHome,AGENT_BROWSER_NO_VERSION_CHECK:'1'}}).catch(()=>null);version=result?.code===0?result.stdout.trim().split('\n')[0]!.slice(0,60):'(버전 확인 실패)';}
  add({id:'browser',group:'도구',title:'Chrome / agent-browser',state:chrome&&binary?'ok':'warn',detail:'Chrome '+(chrome?'있음':'없음')+' · agent-browser '+(binary?version||'있음':'없음')+(chrome&&binary?'':' — 실제 Chrome 브라우저 엔진에 필요 (없으면 격리 Chromium을 씀)')});
 });
 await guard('exec-sandbox','도구','exec 격리',async()=>{
  // Control's own answer counts (it may run where this terminal's sandbox differs); without it, this terminal detects the same way.
  const reported=overview?.execSandbox??(options.skipHostTools?null:await withTimeout(execSandboxStatus(detectExecIsolation),40_000,'exec 격리 확인').then(status=>({...status,hint:sandboxHint(status)})));
  if(!reported)return;
  add({id:'exec-sandbox',group:'도구',title:'exec 격리',state:reported.active==='none'?'warn':'ok',
   detail:reported.summary+(overview?.execSandbox?'':' (이 터미널에서 감지)')+(reported.hint?' — 안내: '+reported.hint:'')+' · 바꾸기: agentos settings의 agent.execSandbox (auto|os|docker|lightvm)'});
 });
 await guard('ssh-agent','도구','ssh-agent',async()=>{
  const location=await withTimeout(new SshAgentLocator({home:userHome,env}).locate(),15_000,'ssh-agent 찾기');
  add({id:'ssh-agent',group:'도구',title:'ssh-agent',state:location.socket?'ok':'info',detail:location.socket?describeAgentSource(location.source!)+'에서 찾음':'찾지 못함 (SSH 원격 실행에만 필요)'+(location.rejected.length?' · 제외: '+location.rejected.length+'개':'')});
 });
 await guard('cli-link','도구','agentos 명령 링크',async()=>{
  const link=await cliLinkState(root,{home:userHome,env});
  // scripts/install.sh writes a small launcher file (not a link) that runs <home>/current on the home's pinned Node.
  if(link.state==='foreign-file'&&(await readFile(link.path,'utf8').catch(()=>'')).slice(0,400).includes('agentos-install-launcher')){
   add({id:'cli-link',group:'도구',title:'agentos 명령 링크',state:link.onPath?'ok':'warn',detail:link.path+' (install.sh 실행기 → <홈>/current)'+(link.onPath?'':' — 이 폴더가 PATH에 없습니다')});
   return;
  }
  const state:CheckState=link.state==='installed'?(link.onPath?'ok':'warn'):link.state==='missing'?'info':link.state==='broken'?'warn':'info';
  add({id:'cli-link',group:'도구',title:'agentos 명령 링크',state,
   detail:link.state==='installed'?link.path+(link.onPath?'':' — 이 폴더가 PATH에 없습니다'):link.state==='missing'?'설치 안 됨 (pnpm agent-os install-cli)':link.state==='broken'?link.path+'이(가) 없는 파일('+(link.points??'')+')을 가리킵니다':link.state==='other'?'다른 설치를 가리킵니다: '+link.points:link.path+'에 다른 파일이 있습니다',
   ...link.state==='broken'&&/(^|\/)scripts\/bin\/agentos$/.test(link.points??'')?{fix:{kind:'install-cli',label:'링크 다시 만들기',explain:'끊어진 '+link.path+' 링크를 이 설치의 '+link.target+'로 다시 만듭니다.',safe:true}}:
    link.state==='missing'?{fix:{kind:'install-cli',label:'링크 만들기',explain:link.path+'에 '+link.target+'를 가리키는 링크를 만듭니다 (pnpm agent-os install-cli와 같음).',safe:false}}:{}});
 });

 // ── 로그 ──
 await guard('logs','로그','최근 오류 (control.log)',async()=>{
  const lines=await tailLines(logPath(home,'control'),200);
  if(!lines.length){add({id:'logs',group:'로그',title:'최근 오류 (control.log)',state:'info',detail:'로그가 없습니다'});return;}
  const summary=summarizeErrors(lines);
  add({id:'logs',group:'로그',title:'최근 오류 (control.log)',state:summary.errors?'warn':'ok',
   detail:'최근 '+summary.total+'줄 중 오류 '+summary.errors+' · 경고 '+summary.warnings+(summary.kinds.length?' — '+summary.kinds.slice(0,3).map(kind=>kind.count+'× '+kind.signature).join(' | '):''),
   ...summary.errors||summary.warnings?{fix:{kind:'open-log',target:'control',label:'로그 열기',explain:'control.log의 마지막 부분을 봅니다 (토큰처럼 보이는 값은 가려서 보여 줍니다).',safe:false}}:{}});
 });

 return {home,root,at:new Date(now()).toISOString(),edition,ownInstall,checks,summary:tally(checks)};
}

/** " (EACCES)" style suffix for a file that exists but cannot be read. */
const unreadable=(error:unknown)=>{const code=(error as NodeJS.ErrnoException)?.code;return code?' ('+code+')':'';};
const escapeXml=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const clipLine=(text:string)=>{const line=redact(text.replace(/\s+/g,' ').trim());return line.length>120?line.slice(0,119)+'…':line;};
const installOf=(entry:string)=>entry.replace(/\/(apps\/control\/src\/main\.(?:ts|js)|scripts\/agent-os\.(?:ts|js)|\.build\/host-bridge\/host-bridge|apps\/host-bridge\/src\/main\.ts)$/,'');
const discordState=(state:string)=>({off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'} as Record<string,string>)[state]??state;
function serviceTitle(name:ServiceName){return {supervisor:'감독 프로세스 (supervisor)',control:'Control',['host-bridge']:'host-bridge'}[name];}
function hostTitle(name:string){
 const known:Record<string,string>={host:'운영체제/CPU',pnpm:'pnpm',docker:'Docker',xcodebuild:'Xcode',['existing-openshell']:'OpenShell (선택)',vault:'볼트 폴더',
  ['systemd-user']:'systemd 사용자 매니저',linger:'로그인 없이 실행 (linger)',landlock:'Landlock (exec 격리)',chromium:'Chromium (선택)',poppler:'poppler (선택)',ffmpeg:'ffmpeg (선택)',['espeak-ng']:'espeak-ng (선택)',['xdg-paths']:'XDG 경로 권한',
  launchctl:'launchd (macOS 전용)',vz:'VZ 가상 머신 (macOS 전용)',['sandbox-exec']:'sandbox-exec (macOS 전용)',pdfkit:'PDFKit (macOS 전용)'};
 if(known[name])return known[name];
 if(name.startsWith('image:'))return 'Docker 이미지 '+name.slice(6);
 if(name.startsWith('credential:'))return '비밀 파일 '+name.slice(11);
 return name;
}
async function firstExecutable(candidates:readonly string[]):Promise<string|null>{
 for(const candidate of candidates){if(!candidate.startsWith('/'))continue;try{await access(candidate,constants.X_OK);return candidate;}catch{/* next */}}
 return null;
}

/**
 * AgentOS OS: AgentOS is the system service agentos.service of the image. Stage-1 images still ship it as a global user unit
 * (infra/os/session/agentos.service), so a missing system unit falls back to the user unit before reporting a problem.
 */
async function systemServiceCheck(env:NodeJS.ProcessEnv,systemctl?:(args:string[])=>Promise<{code:number;stdout:string;stderr:string}>):Promise<DoctorCheck>{
 const base={id:'systemd',group:'서비스',title:'시스템 서비스 (agentos.service)'};
 const run=systemctl??((args:string[])=>command('systemctl',args,{env:userManagerEnvironment(env),timeout:5000}));
 const show=async(args:string[])=>{
  const query=await run([...args,'show','--property=LoadState,UnitFileState,ActiveState,SubState',systemdUnitName]).catch(()=>({code:1,stdout:'',stderr:''}));
  const field=(name:string)=>new RegExp('^'+name+'=(.*)$','m').exec(query.stdout)?.[1]??'';
  return {code:query.code,load:field('LoadState'),enabled:field('UnitFileState'),active:field('ActiveState'),sub:field('SubState')};
 };
 const describe=(unit:{enabled:string;active:string;sub:string})=>'등록 '+(unit.enabled||'?')+', 상태 '+(unit.active||'?')+(unit.sub?' ('+unit.sub+')':'');
 const system=await show([]);
 if(system.code===0&&system.load==='loaded'){
  const ok=system.active==='active';
  return {...base,state:ok?'ok':'error',detail:'시스템 유닛 '+describe(system)+(ok?'':' — sudo systemctl status agentos.service / journalctl -u agentos.service')};
 }
 const user=await show(['--user']);
 if(user.code===0&&user.load==='loaded')return {...base,state:user.active==='active'?'info':'warn',detail:'시스템 유닛이 없고 사용자 유닛으로 실행합니다 (이미지 1단계): '+describe(user)};
 return {...base,state:'error',detail:system.code!==0&&user.code!==0?'systemd에 연결하지 못했습니다 (systemctl)':'agentos.service가 이미지에 없습니다 — 이미지가 AgentOS OS 빌드인지 확인하세요 (bootc status)'};
}

/** Linux host items that only some features need: missing is information, not a warning. */
const linuxOptional=['linger','chromium','poppler','ffmpeg','espeak-ng'];
const linuxChromePaths=['/usr/bin/google-chrome-stable','/usr/bin/google-chrome','/opt/google/chrome/chrome','/usr/bin/chromium-browser','/usr/bin/chromium'];
/** Linux: the systemd user unit written by install-service (scripts/services.ts), for this home and this install, and its state. */
async function systemdUnitCheck(home:string,root:string,userHome:string,env:NodeJS.ProcessEnv,systemctl?:(args:string[])=>Promise<{code:number;stdout:string;stderr:string}>):Promise<DoctorCheck>{
 const base={id:'systemd',group:'서비스',title:'로그인 시 자동 시작 (systemd 사용자 유닛)'},path=systemdUnitPath({userHome,env});
 let text:string;
 try{text=await readFile(path,'utf8');}
 catch(error){
  const missing=(error as NodeJS.ErrnoException).code==='ENOENT';
  return {...base,state:missing?'info':'warn',detail:missing?'설치 안 됨 (선택: pnpm agent-os install-service)':path+'을(를) 읽을 수 없습니다'+unreadable(error)};
 }
 const forHome=text.includes(systemdExecArg(home)),forRoot=entryForms(join(root,'scripts/agent-os.ts')).some(form=>text.includes(systemdExecArg(form)));
 if(!forHome)return {...base,state:'info',detail:'다른 홈의 유닛입니다 ('+path+')'};
 const run=systemctl??((args:string[])=>command('systemctl',['--user',...args],{env:userManagerEnvironment(env),timeout:5000}));
 const query=await run(['show','--property=UnitFileState,ActiveState,SubState',systemdUnitName]).catch(()=>({code:1,stdout:'',stderr:''}));
 const field=(name:string)=>new RegExp('^'+name+'=(.*)$','m').exec(query.stdout)?.[1]??'';
 const enabled=field('UnitFileState'),active=field('ActiveState'),sub=field('SubState');
 const ok=query.code===0&&enabled==='enabled'&&active==='active';
 return {...base,state:ok?'ok':'warn',detail:(query.code!==0?'systemd 사용자 매니저에 연결하지 못했습니다 (systemctl --user)':'등록 '+(enabled||'?')+', 상태 '+(active||'?')+(sub?' ('+sub+')':''))+(forRoot?'':' — 다른 설치를 가리킵니다')+(query.code===0&&enabled!=='enabled'?' — systemctl --user enable agentos.service':'')};
}

export interface PermissionProblem {path:string;mode:number;kind:'file'|'dir';fixable:boolean}
/** Entries of the private directory (and the directory itself) that others could read: null when it does not exist; throws when unreadable. */
export async function privatePermissionProblems(privateDir:string):Promise<PermissionProblem[]|null>{
 const info=await lstat(privateDir).catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return undefined;throw error;});
 if(!info)return null;
 const uid=process.getuid?.(),problems:PermissionProblem[]=[];
 if((info.mode&0o077)!==0||info.isSymbolicLink())problems.push({path:privateDir,mode:info.mode&0o777,kind:'dir',fixable:info.isDirectory()&&!info.isSymbolicLink()&&info.uid===uid});
 if(!info.isDirectory())return problems;
 for(const name of await readdir(privateDir)){
  const path=join(privateDir,name),entry=await lstat(path).catch(()=>undefined);
  if(!entry||entry.isSocket()||entry.isSymbolicLink())continue;
  if((entry.mode&0o077)!==0)problems.push({path,mode:entry.mode&0o777,kind:entry.isDirectory()?'dir':'file',fixable:entry.uid===uid&&(entry.isFile()||entry.isDirectory())});
 }
 return problems;
}

/** PRAGMA quick_check through a read-only connection (Control may be writing; a read-only reader never checkpoints or writes). */
export function quickCheck(path:string,size:number):{state:CheckState;detail:string}{
 let db:DatabaseSync|undefined;
 const started=Date.now();
 try{
  db=new DatabaseSync(path,{readOnly:true});
  db.exec('PRAGMA busy_timeout=5000');
  const rows=db.prepare('PRAGMA quick_check(20)').all() as Record<string,unknown>[];
  const results=rows.map(row=>String(Object.values(row)[0]??''));
  const ok=results.length===1&&results[0]==='ok';
  return {state:ok?'ok':'error',detail:ok?'quick_check ok ('+bytes(size)+', '+(Date.now()-started)+'ms)':'quick_check 문제 '+results.length+'건: '+results.slice(0,3).map(item=>item.slice(0,100)).join(' | ')+' — 백업(pnpm exec tsx scripts/backup.ts)으로 복원을 검토하세요. 자동으로 고치지 않습니다.'};
 }catch(error){
  const text=message(error);
  return {state:/locked|busy/i.test(text)?'warn':'error',detail:'읽기 전용으로 열지 못했습니다: '+text};
 }finally{try{db?.close();}catch{/* closed */}}
}
