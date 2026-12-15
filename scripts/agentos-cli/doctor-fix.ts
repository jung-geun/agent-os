import {chmod,lstat,readFile,rmdir,unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {UpgradeProposal,upgradeBusyStates} from '@agent-os/contracts/upgrade';
import {loadConfig,type AppConfig} from '../../apps/control/src/config.ts';
import {detectInstallMethod,hostEditionProbe} from '../../apps/control/src/edition.ts';
import {command} from '../doctor.ts';
import {installCli} from './install-cli.ts';
import {logPath} from './logs.ts';
import {pidDead,privatePermissionProblems,runDoctor,runnerRunning,serviceNames,serviceState,type DoctorFix,type DoctorOptions,type DoctorReport,type FixKind,type ServiceName} from './doctor.ts';

/*
 * The fixes `agentos doctor` offers. Each one checks its own precondition again right before acting (the report may be minutes old)
 * and refuses with FixRefused instead of doing something else:
 *  - never deletes user data: the only files removed are a process record whose pid is dead and an empty lock directory whose holder is
 *    gone; permissions are only tightened, on this account's own regular files and directories;
 *  - service start/restart and upgrade recovery run the existing scripts/services.ts and scripts/upgrade.ts functions, and only when
 *    the services of this home were started from this very install (another install's agentos must do it);
 *  - what interrupts work or rewrites installed files needs the word shown to be typed (FixConfirmation.word).
 * `agentos doctor --fix` applies only the fixes the report marks `safe` and lists the rest.
 */

export class FixRefused extends Error {constructor(message:string){super(message);this.name='FixRefused';}}
export interface FixResult {kind:FixKind;target?:string|undefined;applied:boolean;message:string}
export interface FixConfirmation {word?:string|undefined}
export interface FixDeps {
 home:string;root:string;userHome?:string|undefined;env?:NodeJS.ProcessEnv|undefined;now?:(()=>number)|undefined;
 processes?:(()=>Promise<string[]>)|undefined;
 /** scripts/services.ts and scripts/upgrade.ts by default; tests pass fakes. */
 services?:{up(config:AppConfig):Promise<unknown>;down(config:AppConfig,stopActive:boolean):Promise<unknown>}|undefined;
 recover?:((config:AppConfig,id:string)=>Promise<unknown>)|undefined;
}

/** The word a fix needs typed, whatever the report said. */
export const requiredWord=(kind:FixKind):string|null=>kind==='restart-services'?'재시작':kind==='recover-upgrade'?'복구':null;
const locks:Record<string,{stale:number}>={'supervisor.lock':{stale:60_000},'upgrades.lock':{stale:120_000}};
const psLines=async()=>{const result=await command('/bin/ps',['-axo','pid=,command='],{timeout:5000});return result.code===0?result.stdout.split('\n').map(line=>line.trim()).filter(Boolean):[];};

async function defaultServices(){const services=await import('../services.ts');return {up:services.up,down:services.down};}
async function defaultRecover(){return (await import('../upgrade.ts')).recoverUpgrade;}

/** Refuses unless every service record of this home was written by services of `root` (no record at all is fine). */
export async function requireOwnInstall(home:string,root:string){
 for(const name of serviceNames){
  const state=await serviceState(join(home,'private'),name,root);
  if(state.record&&!state.own)throw new FixRefused('이 홈의 서비스는 다른 설치('+state.record.entry+')에서 시작되었습니다. 그 설치의 agentos로 하세요. 아무것도 바꾸지 않았습니다.'+(detectInstallMethod({...hostEditionProbe(),installRoot:root})==='npm'?' 이 설치(릴리스 번들)로 옮기려면: agentos switch-install --dry-run':''));
 }
}
async function configFor(home:string){
 try{return await loadConfig(home);}catch(error){throw new FixRefused('설정을 읽지 못했습니다: '+(error instanceof Error?error.message:'알 수 없는 오류'));}
}

/** Runs one fix after checking its precondition again. Throws FixRefused when it may not run (nothing was changed then). */
export async function applyFix(fix:Pick<DoctorFix,'kind'|'target'>,deps:FixDeps,confirmation:FixConfirmation={}):Promise<FixResult>{
 const {home,root}=deps,privateDir=join(home,'private'),now=deps.now??Date.now;
 const word=requiredWord(fix.kind);
 if(word&&confirmation.word?.trim()!==word)throw new FixRefused('확인 단어 "'+word+'"를 입력해야 실행합니다. 아무것도 바꾸지 않았습니다.');
 const done=(message:string):FixResult=>({kind:fix.kind,...fix.target?{target:fix.target}:{},applied:true,message});
 switch(fix.kind){
  case 'fix-permissions':{
   const problems=await privatePermissionProblems(privateDir);
   if(problems===null)throw new FixRefused(privateDir+'가 없습니다.');
   const fixable=problems.filter(item=>item.fixable);
   for(const item of fixable){
    // lstat again: the entry must still be this account's own regular file or directory, never a link that appeared meanwhile.
    const info=await lstat(item.path);
    if(info.isSymbolicLink()||info.uid!==process.getuid?.()||!(info.isFile()||info.isDirectory()))continue;
    await chmod(item.path,info.isDirectory()?0o700:0o600);
   }
   const left=problems.length-fixable.length;
   return done(fixable.length?'권한을 고쳤습니다: '+fixable.length+'개'+(left?' (이 계정 소유가 아니어서 '+left+'개는 그대로)':''):'고칠 권한이 없습니다.');
  }
  case 'remove-stale-record':{
   const name=fix.target as ServiceName;
   if(!serviceNames.includes(name))throw new FixRefused('알 수 없는 서비스: '+String(fix.target));
   const state=await serviceState(privateDir,name,root);
   if(!state.record)return done('기록이 이미 없습니다.');
   if(state.alive||!pidDead(state.record.pid))throw new FixRefused(name+' 기록의 pid '+state.record.pid+'가 아직 살아 있어 지우지 않았습니다.');
   await unlink(join(privateDir,name+'-process.json'));
   return done('private/'+name+'-process.json (끝난 pid '+state.record.pid+')을 지웠습니다.');
  }
  case 'remove-stale-lock':{
   const name=fix.target??'',rule=locks[name];
   if(!rule)throw new FixRefused('알 수 없는 잠금: '+name);
   const path=join(privateDir,name),info=await lstat(path).catch(()=>undefined);
   if(!info)return done('잠금이 이미 없습니다.');
   if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid?.())throw new FixRefused(name+'가 예상한 잠금 폴더가 아니어서 지우지 않았습니다.');
   if(now()-info.mtimeMs<=rule.stale)throw new FixRefused(name+'가 최근에 갱신되었습니다(사용 중). 지우지 않았습니다.');
   if(name==='supervisor.lock'){
    const state=await serviceState(privateDir,'supervisor',root);
    if(state.alive||(state.record&&!pidDead(state.record.pid)))throw new FixRefused('감독 프로세스가 살아 있어 잠금을 지우지 않았습니다.');
   }else if(runnerRunning(await (deps.processes??psLines)()))throw new FixRefused('업그레이드 실행기가 돌고 있어 잠금을 지우지 않았습니다.');
   // rmdir, not rm -r: a lock directory is empty; anything inside means it is not what we think it is.
   try{await rmdir(path);}catch(error){throw new FixRefused(name+'를 지우지 못했습니다: '+(error as NodeJS.ErrnoException).code);}
   return done('private/'+name+'을(를) 지웠습니다.');
  }
  case 'install-cli':{
   const result=await installCli(root,{home:deps.userHome??homedir(),env:deps.env??process.env});
   return done(result.path+' → '+result.target+' ('+result.result+')'+('warning' in result&&result.warning?' — '+result.warning:''));
  }
  case 'open-log':{
   const name=fix.target==='host-bridge'||fix.target==='supervisor'||fix.target==='launchd'?fix.target:'control';
   return {kind:fix.kind,target:name,applied:false,message:'로그: '+logPath(home,name)+' (agentos logs '+name+')'};
  }
  case 'start-services':{
   await requireOwnInstall(home,root);
   const config=await configFor(home);
   await (deps.services??await defaultServices()).up(config);
   return done('서비스를 시작했습니다 (Control 준비됨).');
  }
  case 'restart-services':{
   await requireOwnInstall(home,root);
   const config=await configFor(home),services=deps.services??await defaultServices();
   // down refuses (and stops nothing) while isolated work is active; it never passes stop-active from here.
   await services.down(config,false);
   await services.up(config);
   return done('서비스를 다시 시작했습니다.');
  }
  case 'recover-upgrade':{
   const id=fix.target??'';
   if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))throw new FixRefused('업그레이드 ID가 올바르지 않습니다.');
   await requireOwnInstall(home,root);
   if(runnerRunning(await (deps.processes??psLines)()))throw new FixRefused('업그레이드 실행기가 아직 돌고 있습니다. 끝나기를 기다리세요.');
   const path=join(privateDir,'upgrades',id,'proposal.json');
   const proposal=await readFile(path,'utf8').then(text=>UpgradeProposal.parse(JSON.parse(text)),()=>{throw new FixRefused('업그레이드 '+id+'의 기록을 읽지 못했습니다.');});
   const age=now()-(await lstat(path)).mtimeMs;
   if(!(proposal.state==='uncertain'||(upgradeBusyStates.includes(proposal.state)&&age>45*60_000)))throw new FixRefused('이 업그레이드는 복구 대상이 아닙니다 (상태: '+proposal.state+').');
   const config=await configFor(home);
   await (deps.recover??await defaultRecover())(config,id);
   return done('업그레이드 '+id.slice(0,8)+'의 이전 파일을 되돌렸습니다. 이제 설치 폴더에서 pnpm build 후 agentos up(또는 restart)을 실행하세요.');
  }
 }
}

export interface AutoFixOutcome {before:DoctorReport;results:FixResult[];refused:{kind:FixKind;target?:string|undefined;message:string}[];remaining:{check:string;fix:DoctorFix}[];after:DoctorReport}
/** `agentos doctor --fix`: applies every fix the report marks safe, lists the rest, and checks again. */
export async function autoFix(options:DoctorOptions&{services?:FixDeps['services'];recover?:FixDeps['recover']}):Promise<AutoFixOutcome>{
 const before=await runDoctor(options);
 const results:FixResult[]=[],refused:AutoFixOutcome['refused']=[],remaining:AutoFixOutcome['remaining']=[];
 const deps:FixDeps={home:options.home,root:options.root,userHome:options.userHome,env:options.env,now:options.now,processes:options.processes,services:options.services,recover:options.recover};
 const seen=new Set<string>();
 for(const check of before.checks){
  const fix=check.fix;
  if(!fix||fix.kind==='open-log')continue;
  const key=fix.kind+':'+(fix.target??'');
  if(seen.has(key))continue;
  seen.add(key);
  if(!fix.safe||requiredWord(fix.kind)){remaining.push({check:check.title,fix});continue;}
  try{results.push(await applyFix(fix,deps));}
  catch(error){refused.push({kind:fix.kind,target:fix.target,message:error instanceof Error?error.message:'알 수 없는 오류'});}
 }
 const after=results.length?await runDoctor(options):before;
 return {before,results,refused,remaining,after};
}
