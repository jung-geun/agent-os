import {execFile} from 'node:child_process';
import {lstat,readFile} from 'node:fs/promises';
import {freemem,totalmem} from 'node:os';
import {promisify} from 'node:util';
import {UpdateSettings,updateSettingsFile} from '@agent-os/contracts/npm-package';
import {join} from 'node:path';
import {classifyMigrations,migrationsAllowCoexistence} from '../../apps/control/src/migration-compat.ts';
import {readGenerationsFile,supervisorSupportsGenerations} from '../control-generations.ts';

/*
 * May `agentos update` switch releases without stopping AgentOS (docs/zero-downtime-update.md)? Every condition below must hold;
 * each one that does not is a reason the update falls back to the stop-and-restart path, and the reasons are shown.
 */
export interface ZeroDowntimePlan {ok:boolean;reasons:string[];migrations:string[]}
export interface PlanInput {home:string;currentRoot:string;newRoot?:string|null;env?:NodeJS.ProcessEnv;added?:readonly string[];memory?:{free:number;total:number}}

const exists=(path:string)=>lstat(path).then(()=>true,()=>false);
const GiB=1024**3;

/**
 * Memory the system can give a second Control without swapping: macOS counts cached pages as used, so free + inactive + speculative +
 * purgeable pages (vm_stat); Linux MemAvailable. os.freemem() when neither can be read.
 */
export async function availableMemory(platform:NodeJS.Platform=process.platform):Promise<{free:number;total:number}>{
 const total=totalmem();
 try{
  if(platform==='darwin'){
   const {stdout}=await promisify(execFile)('/usr/bin/vm_stat',[],{timeout:5_000});
   const page=Number(/page size of (\d+) bytes/.exec(stdout)?.[1]??16384),pages=(name:string)=>Number(new RegExp('Pages '+name+':\\s+(\\d+)').exec(stdout)?.[1]??0);
   const free=(pages('free')+pages('inactive')+pages('speculative')+pages('purgeable'))*page;
   if(free>0)return {free,total};
  }
  if(platform==='linux'){const kb=Number(/MemAvailable:\s+(\d+) kB/.exec(await readFile('/proc/meminfo','utf8'))?.[1]??0);if(kb>0)return {free:kb*1024,total};}
 }catch{/* falls back */}
 return {free:freemem(),total};
}

/** The conditions that do not need the new release (checked before anything is downloaded). */
export async function zeroDowntimeAvailable(input:Omit<PlanInput,'newRoot'|'added'>):Promise<ZeroDowntimePlan>{
 const env=input.env??process.env,privateDir=join(input.home,'private'),reasons:string[]=[];
 if(env.AGENTOS_ZERO_DOWNTIME==='off')reasons.push('AGENTOS_ZERO_DOWNTIME=off');
 const settings=await readFile(join(privateDir,updateSettingsFile),'utf8').then(text=>UpdateSettings.parse(JSON.parse(text)),()=>null);
 if(settings?.zeroDowntime==='off')reasons.push('무중단 업데이트가 꺼져 있음 (agentos update --zero-downtime auto 로 켬)');
 if(env.AGENTOS_EDITION?.trim().toLowerCase()==='container')reasons.push('Docker 이미지 에디션은 이미지 교체로 업데이트');
 if(!await supervisorSupportsGenerations(privateDir))reasons.push('supervisor가 세대 모드(무중단 전환)로 실행 중이 아님 — 이 버전으로 한 번 재시작하면 다음 업데이트부터 가능');
 else if(!(await readGenerationsFile(privateDir))?.active)reasons.push('활성 Control 세대 기록(private/generations.json)이 없음');
 const memory=input.memory??await availableMemory();
 // Two Control processes live side by side for a while: less than 1 GB available (AGENTOS_GENERATION_MIN_FREE_MB) uses the old path (§8 Q10).
 const minFree=Number(env.AGENTOS_GENERATION_MIN_FREE_MB??1024)*1024*1024;
 if(memory.free<minFree)reasons.push('메모리 부족: 두 Control을 함께 띄울 여유 없음 (여유 '+Math.round(memory.free/1048576)+' MB, 전체 '+Math.round(memory.total/GiB)+' GB)');
 return {ok:!reasons.length,reasons,migrations:[]};
}

/** All conditions, with the new release in place: it supports generation mode and its new migrations are all additive. */
export async function planZeroDowntime(input:PlanInput):Promise<ZeroDowntimePlan>{
 const base=await zeroDowntimeAvailable(input),reasons=[...base.reasons];
 if(input.newRoot){
  if(!await exists(join(input.newRoot,'apps','control','src','control-generation.ts')))reasons.push('새 릴리스가 세대 모드를 지원하지 않음');
  const added=[...input.added??[]];
  if(added.length){
   const verdicts=await classifyMigrations(join(input.newRoot,'packages','db','migrations'),added);
   const allowed=migrationsAllowCoexistence(verdicts);
   if(!allowed.ok)reasons.push('이전 코드와 함께 쓸 수 없는 DB 마이그레이션: '+allowed.reasons.join(' / '));
  }
  return {ok:!reasons.length,reasons,migrations:added};
 }
 return {ok:!reasons.length,reasons,migrations:[]};
}

/** One Control generation as `agentos status` shows it (read-only from the database; empty outside generation mode). */
export interface GenerationLine {id:string;version:string;state:string;port:number;runs:number;alive:boolean;since:string|null}
export async function readGenerations(home:string,now=Date.now()):Promise<GenerationLine[]>{
 const {readDatabase}=await import('./update.ts');
 return await readDatabase(home,db=>{
  try{
   const rows=db.prepare(`SELECT g.id,g.version,g.state,g.port,g.heartbeat_at,g.promoted_at,g.drain_started_at,g.started_at,
    (SELECT count(*) FROM native_runs r WHERE r.owner_generation=g.id AND r.state IN ('queued','running')) AS runs
    FROM control_generations g WHERE g.state IN ('starting','standby','active','draining') ORDER BY g.started_at DESC LIMIT 8`).all() as Record<string,unknown>[];
   return rows.map(row=>({id:String(row.id),version:String(row.version),state:String(row.state),port:Number(row.port),runs:Number(row.runs??0),
    alive:now-Date.parse(String(row.heartbeat_at))<30_000,since:(row.state==='draining'?row.drain_started_at:row.state==='active'?row.promoted_at??row.started_at:row.started_at) as string|null}));
  }catch{return [];}
 })??[];
}
const stateWord:Record<string,string>={active:'활성',draining:'drain 중',standby:'대기',starting:'시작 중'};
/** Lines for `agentos status`, the TUI status screen and `agentos update status`. */
export function generationText(lines:readonly GenerationLine[]):string[]{
 return lines.map(line=>(line.state==='active'?'▶ ':line.state==='draining'?'⏳ ':'· ')+stateWord[line.state]+' '+line.version+' ('+line.id+', 포트 '+line.port+')'
  +(line.state==='draining'?' · 남은 실행 '+line.runs+'개':' · 실행 '+line.runs+'개')+(line.since?' · '+line.since.slice(0,16).replace('T',' '):'')+(line.alive?'':' · ⚠️ 응답 없음(heartbeat 끊김)'));
}
