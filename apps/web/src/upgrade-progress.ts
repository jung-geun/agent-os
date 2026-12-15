import type {UpgradeProposal,UpgradeReload,UpgradeReloadMode,UpgradeState,UpgradeStep} from '@agent-os/contracts/upgrade';

/**
 * The logic behind the AgentOS upgrade progress screen (like a router's firmware update page): which steps an upgrade has, how long
 * each took and is expected to take, what the overlay should show while Control is restarting, and what to remember in
 * sessionStorage so a page reload during the restart still shows it. No React and no network here, so it can be unit tested.
 */
export type StepName=UpgradeStep['name'];
export type PlanKind='upgrade'|'revert';
export type StepViewState='done'|'active'|'pending'|'failed'|'skipped';

export const stepLabels:Record<StepName,string>={drain:'실행 중인 작업 정리',recheck:'소스 확인',backup:'백업',stop:'AgentOS 중지',apply:'파일 적용',verify:'타입 검사',build:'웹 빌드',start:'다시 시작',health:'정상 확인',rollback:'이전 버전 복구',revert:'되돌리기'};
export const upgradePlan:readonly StepName[]=['recheck','backup','stop','apply','verify','build','start','health'];
export const revertPlan:readonly StepName[]=['stop','revert'];
/**
 * Seconds per step when there is no history yet; the real history is backup ~35s, stop ~5s, verify ~4s, build ~1s, start ~5-8s.
 * The drain waits for running agent work to reach a safe point (up to 90 s grace plus 15 s, see NativeAgent.drainForRestart).
 */
export const defaultStepSeconds:Record<StepName,number>={drain:30,recheck:1,backup:35,stop:5,apply:1,verify:4,build:1,start:7,health:2,rollback:30,revert:20};
/**
 * Estimates never go below these. A drain with nothing to tidy takes a second, so its history says "1 s"; with work running it takes
 * a minute or more, and "예상 1초" next to a drain that has been running for a minute (upgrade 7a072782) is wrong.
 */
export const minimumStepSeconds:Partial<Record<StepName,number>>={drain:30};

/**
 * Live upgrades (no restart, see apps/control/src/upgrade-live.ts): the same step names, a different plan. The sources are checked
 * on a separate copy (verify) and the web app is built next to the served bundle (build) before anything live changes; 'apply' also
 * switches the bundle and 'health' also checks that Control serves it. Nothing blocks the desktop meanwhile.
 */
export const liveModes:readonly UpgradeReloadMode[]=['none','web','worker'];
export const isLiveUpgrade=(item:{reload?:UpgradeReload|undefined}|null|undefined)=>!!item?.reload&&liveModes.includes(item.reload.mode);
export const livePlans:Record<Exclude<UpgradeReloadMode,'restart'>,readonly StepName[]>={web:['recheck','backup','verify','build','apply','health'],worker:['recheck','backup','verify','apply','health'],none:['recheck','backup','verify','apply','health']};
export const liveRevertPlan:readonly StepName[]=['revert'];
/** A live upgrade's steps take this long without history: a light snapshot, a type check and (web) a build, no stop or start. */
export const liveStepSeconds:Partial<Record<StepName,number>>={backup:1,verify:15,build:30,apply:1,health:2,revert:10};
export const reloadLabels:Record<UpgradeReloadMode,string>={none:'재시작 없음 · 문서·테스트만',web:'웹만 즉시 반영',worker:'워커만 교체(다음 요청부터)',restart:'전체 재시작'};
/** "중단 없음 …" or "약 1분 05초 중단 …": what the owner should expect while it is applied. */
export function downtimeText(reload:UpgradeReload|undefined):string{
 if(!reload||reload.mode==='restart')return '예상 중단 '+(reload?'약 '+formatSeconds(reload.downtimeSeconds):'약 1분')+' (백업·정지·시작 동안 AgentOS가 응답하지 않으며, 진행 중인 에이전트 작업은 정리했다가 이어서 합니다)';
 if(reload.mode==='web')return '예상 중단 없음 · Control은 계속 실행되고, 열린 화면은 새로고침하면 새 버전이 됩니다';
 if(reload.mode==='worker')return '예상 중단 없음 · 진행 중인 모델 요청은 이전 코드로 끝까지, 다음 요청부터 새 코드';
 return '예상 중단 없음 · 실행 중인 서비스에 영향이 없습니다';
}
export const reloadCountdownSeconds=3;
/** How often the overlay asks Control while an upgrade is under way, whatever the last answer was. */
export const upgradePollMs=1500;
export const healthTimeoutMs=2000;
/** While Control answers but not with a readable status, how often the page checks whether a new build is already being served. */
export const buildCheckMs=5000;
/** After this long without any news about the upgrade (a new step or state) the overlay offers a reload and shows what it knew last. */
export const stuckAfterSeconds=3*60;
export const recordKey='agentos:upgrade-progress';
const recordMaxAgeMs=30*60*1000;
/** A duration outside this range is a clock or bookkeeping artefact, not something to learn estimates from. */
const sane=(seconds:number)=>Number.isFinite(seconds)&&seconds>=0&&seconds<=1800;

export const busyStates:readonly UpgradeState[]=['approved','running'];
/** States an upgrade ends in. `pending`, `rejected` and `expired` never ran. */
export const endedStates:readonly UpgradeState[]=['succeeded','rolled_back','failed','uncertain','reverted'];
/** The new (or restored) version is live, so the page should load its assets again. */
export const reloadStates:readonly UpgradeState[]=['succeeded','reverted'];

export interface ProgressSource {id?:string;state:UpgradeState;decidedAt:string|null;steps:readonly UpgradeStep[];reload?:UpgradeReload|undefined}
export interface StepView {name:StepName;label:string;state:StepViewState;/** Seconds taken (done/failed), elapsed (active) or null. */seconds:number|null;estimate:number;/** Guessed from the clock because Control cannot be asked. */estimated:boolean;detail:string}
export interface ProgressView {kind:PlanKind;steps:StepView[];elapsed:number;estimatedTotal:number;remaining:number;percent:number;ended:boolean;current:StepView|null;failed:StepView|null}

const time=(value:string|null|undefined)=>{const parsed=value?Date.parse(value):NaN;return Number.isFinite(parsed)?parsed:null;};
export function planKind(steps:readonly Pick<UpgradeStep,'name'>[]):PlanKind{return steps.some(step=>step.name==='revert')||steps[0]?.name==='stop'?'revert':'upgrade';}

export function median(values:readonly number[]):number|null{
 if(values.length===0)return null;
 const sorted=[...values].sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
 return sorted.length%2?sorted[mid]!:(sorted[mid-1]!+sorted[mid]!)/2;
}

/** Seconds each finished step took: from the previous step's finish (or the decision) to its own finish. */
export function stepDurations(source:Pick<ProgressSource,'decidedAt'|'steps'>):Partial<Record<StepName,number>>{
 const result:Partial<Record<StepName,number>>={};
 let previous=time(source.decidedAt);
 for(const step of source.steps){
  const at=time(step.at);
  if(at===null)continue;
  if(step.state!=='running'&&previous!==null)result[step.name]=Math.max(0,(at-previous)/1000);
  previous=at;
 }
 return result;
}

/** Per-step estimate: the median of what that step took in earlier successful runs of the same kind, else the default. */
export function stepEstimates(history:readonly Pick<UpgradeProposal,'state'|'decidedAt'|'steps'|'reload'>[],kind:PlanKind='upgrade',live=false):Record<StepName,number>{
 const samples=new Map<StepName,number[]>();
 for(const item of history.slice(0,40)){
  // A live upgrade's backup is a second, a full one's is half a minute: each learns only from its own kind.
  if(item.state!==(kind==='revert'?'reverted':'succeeded')||planKind(item.steps)!==kind||isLiveUpgrade(item)!==live)continue;
  const okNames=new Set(item.steps.filter(step=>step.state==='ok').map(step=>step.name));
  for(const [name,seconds] of Object.entries(stepDurations(item)) as [StepName,number][])
   if(okNames.has(name)&&sane(seconds)&&seconds>0)samples.set(name,[...(samples.get(name)??[]),seconds]);
 }
 const result={...defaultStepSeconds,...live?liveStepSeconds:{}};
 for(const [name,values] of samples){const value=median(values);if(value!==null)result[name]=Math.max(1,minimumStepSeconds[name]??1,Math.round(value));}
 return result;
}

/** "45초", "1분 05초". */
export function formatSeconds(value:number){
 const total=Math.max(0,Math.round(value));
 if(total<60)return total+'초';
 const minutes=Math.floor(total/60),seconds=total%60;
 return minutes+'분 '+String(seconds).padStart(2,'0')+'초';
}

/**
 * The ordered step list with times and an overall estimate. `unreachable` means Control is down (the runner stopped it), so the
 * steps after the last one we saw are advanced by the clock from the per-step estimates instead of being read from the server.
 */
export function buildProgress(source:ProgressSource,now:number,options:{estimates?:Partial<Record<StepName,number>>;unreachable?:boolean;startedAt?:number|null;kind?:PlanKind}={}):ProgressView{
 const kind=options.kind??planKind(source.steps),live=isLiveUpgrade(source),estimates={...defaultStepSeconds,...live?liveStepSeconds:{},...options.estimates};
 for(const [name,least] of Object.entries(minimumStepSeconds) as [StepName,number][])estimates[name]=Math.max(least,estimates[name]);
 const busy=busyStates.includes(source.state),ended=!busy;
 const byName=new Map<StepName,UpgradeStep>();
 for(const step of source.steps)byName.set(step.name,step);
 const durations=stepDurations(source);
 // The drain step (work tidied up before the restart) shows once it was recorded; older records have none.
 const plan=live&&source.reload&&source.reload.mode!=='restart'?(kind==='revert'?liveRevertPlan:livePlans[source.reload.mode]):kind==='revert'?revertPlan:upgradePlan;
 const names:StepName[]=[...byName.has('drain')?['drain' as StepName]:[],...plan];
 if(byName.has('rollback'))names.push('rollback');
 const failedAny=source.steps.some(step=>step.state==='failed');
 const decided=time(source.decidedAt),lastAt=time(source.steps.at(-1)?.at);
 // A decision time hours ago for something running now is leftover bookkeeping (e.g. a revert of an old upgrade).
 const start=(decided!==null&&!(busy&&now-decided>6*3600_000)?decided:options.startedAt??decided)??time(source.steps[0]?.at)??now;
 // When a running step began: when the step before it finished (or the start). Its own time is that of its latest progress note,
 // which the drain rewrites ("실행 중인 작업 1개 정리 중…"), so counting from it would restart the clock with every note.
 const began=new Map<StepName,number>();
 let finishedBefore=start;
 for(const step of source.steps){
  const at=time(step.at);
  if(step.state==='running')began.set(step.name,Math.min(finishedBefore,at??finishedBefore));
  else if(at!==null)finishedBefore=at;
 }
 const steps:StepView[]=names.map(name=>{
  const record=byName.get(name),estimate=estimates[name];
  const base={name,label:stepLabels[name],estimate,estimated:false,detail:record?.detail??''};
  if(!record)return {...base,state:ended||failedAny?'skipped':'pending',seconds:null} as StepView;
  if(record.state==='running')return {...base,state:'active',seconds:Math.max(0,(now-(began.get(name)??time(record.at)??now))/1000)} as StepView;
  const state=record.state==='ok'?'done':record.state==='failed'?'failed':'skipped';
  return {...base,state,seconds:state==='skipped'?null:durations[name]??null} as StepView;
 });
 let activeStart=lastAt??start;
 let current=steps.find(step=>step.state==='active')??null;
 if(!current&&!ended&&!failedAny){
  current=steps.find(step=>step.state==='pending')??null;
  if(current){current.state='active';current.seconds=Math.max(0,(now-activeStart)/1000);}
 }else if(current){activeStart=began.get(current.name)??time(byName.get(current.name)?.at)??activeStart;}
 if(options.unreachable&&current&&!ended){
  // Control cannot answer, so walk forward through the estimates by the clock; the last step stays current until it is back.
  let left=(now-activeStart)/1000,index=steps.indexOf(current);
  while(left>=current.estimate&&index<steps.length-1&&steps[index+1]!.state==='pending'){
   left-=current.estimate;current.state='done';current.seconds=current.estimate;current.estimated=true;
   index+=1;current=steps[index]!;current.state='active';
  }
  current.seconds=Math.max(0,left);current.estimated=true;
 }
 const finishedAt=ended?(lastAt??now):now,elapsed=Math.max(0,(finishedAt-start)/1000);
 const remaining=ended?0:Math.max(1,steps.reduce((sum,step)=>step.state==='pending'?sum+step.estimate:step.state==='active'?sum+Math.max(0,step.estimate-(step.seconds??0)):sum,0));
 const estimatedTotal=elapsed+remaining;
 const percent=ended?(source.state==='succeeded'||source.state==='reverted'?100:Math.min(99,Math.round(elapsed/Math.max(1,estimatedTotal)*100))):Math.min(99,Math.round(elapsed/Math.max(1,estimatedTotal)*100));
 return {kind,steps,elapsed,estimatedTotal,remaining,percent,ended,current:steps.find(step=>step.state==='active')??null,failed:steps.find(step=>step.state==='failed')??null};
}

export function isUnreachableError(error:unknown){
 if(!error||typeof error!=='object')return false;
 const status=(error as {status?:unknown}).status;
 if(typeof status==='number')return status===0||status===502||status===503||status===504;
 const name=(error as {name?:unknown}).name;
 return error instanceof TypeError||name==='AbortError'||name==='TimeoutError';
}

/**
 * Why Control answered but the upgrade status could not be read, in a few words. These answers (a rate limit, a lost session, a
 * response a page of the previous version cannot parse) are not a restart; the overlay keeps asking and says so.
 */
export function describeProblem(error:unknown):string{
 const status=error&&typeof error==='object'?(error as {status?:unknown}).status:undefined;
 if(status===429)return '요청 한도 초과 · HTTP 429';
 if(status===401||status===403)return '로그인 상태를 확인하지 못함 · HTTP '+status;
 if(typeof status==='number'&&status>0)return 'HTTP '+status;
 if(error&&typeof error==='object'&&(error as {name?:unknown}).name==='ZodError')return '알 수 없는 응답 형식';
 return '응답 오류';
}

/**
 * The content-hashed entry script of a built page (`/assets/index-<hash>.js` in Vite's index.html), or null (a dev server has none).
 * A different one from Control means a new build is being served, so this page is out of date whatever the upgrade API says.
 */
export function assetSignature(html:string):string|null{
 for(const match of html.matchAll(/<script\b[^>]*>/gi)){
  const tag=match[0];
  if(!/\btype\s*=\s*["']?module\b/i.test(tag))continue;
  const src=/\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
  if(!src)continue;
  let path:string;
  try{path=new URL(src,'http://page.invalid/').pathname;}catch{continue;}
  if(path.startsWith('/assets/'))return path;
 }
 return null;
}

/** What the overlay knew last about an upgrade: its newest step, or its decision. For "nothing new for 3 minutes" and its message. */
export function lastNews(source:Pick<ProgressSource,'decidedAt'|'steps'>):{at:number|null;step:UpgradeStep|null}{
 const step=source.steps.at(-1)??null;
 return {at:time(step?.at)??time(source.decidedAt),step};
}
/** Changes whenever Control reports something new about the upgrade (a step, a progress note or the state). */
export function newsKey(source:Pick<ProgressSource,'id'|'state'|'steps'>){
 return (source.id??'')+'|'+source.state+'|'+source.steps.map(step=>step.name+':'+step.state+':'+step.at+':'+step.detail).join(',');
}
export const stepStateWords:Record<UpgradeStep['state'],string>={running:'진행 중',ok:'완료',failed:'실패',skipped:'건너뜀'};

/** What survives a reload during the restart. Small: no file lists. */
export interface UpgradeRecord {upgradeId:string;startedAt:number;kind:PlanKind;steps:UpgradeStep[];estimates:Partial<Record<StepName,number>>}
export function serializeRecord(record:UpgradeRecord){return JSON.stringify(record);}
export function parseRecord(raw:string|null|undefined,now:number):UpgradeRecord|null{
 if(!raw)return null;
 try{
  const value=JSON.parse(raw) as Partial<UpgradeRecord>;
  if(typeof value.upgradeId!=='string'||typeof value.startedAt!=='number'||!Number.isFinite(value.startedAt)||now-value.startedAt>recordMaxAgeMs||value.startedAt-now>60_000)return null;
  const steps=Array.isArray(value.steps)?value.steps.filter((step):step is UpgradeStep=>!!step&&typeof step.at==='string'&&typeof step.name==='string'&&typeof step.state==='string'):[];
  const estimates=value.estimates&&typeof value.estimates==='object'?Object.fromEntries(Object.entries(value.estimates).filter(([,seconds])=>typeof seconds==='number'&&sane(seconds))) as UpgradeRecord['estimates']:{};
  return {upgradeId:value.upgradeId,startedAt:value.startedAt,kind:value.kind==='revert'?'revert':'upgrade',steps:steps.map(step=>({name:step.name,state:step.state,detail:String(step.detail??'').slice(0,300),at:step.at})),estimates};
 }catch{return null;}
}
export function recordFor(item:UpgradeProposal,history:readonly UpgradeProposal[],now:number):UpgradeRecord{
 const kind=planKind(item.steps);
 return {upgradeId:item.id,startedAt:time(item.decidedAt)??now,kind,steps:item.steps.map(step=>({...step,detail:step.detail.slice(0,300)})),estimates:stepEstimates(history.filter(entry=>entry.id!==item.id),kind,isLiveUpgrade(item))};
}
const sourceFromRecord=(record:UpgradeRecord):ProgressSource=>({id:record.upgradeId,state:'running',decidedAt:new Date(record.startedAt).toISOString(),steps:record.steps});

export type OverlayPhase=
 |{kind:'idle'}
 |{kind:'running';source:ProgressSource;estimates:Partial<Record<StepName,number>>}
 |{kind:'restarting';source:ProgressSource;estimates:Partial<Record<StepName,number>>;startedAt:number}
 |{kind:'finished';source:ProgressSource;item:UpgradeProposal;startedAt:number};

/** Which screen the overlay shows, from the last status we have, whether Control is answering, and what we remembered. */
export function decidePhase(input:{items:readonly UpgradeProposal[]|undefined;unreachable:boolean;record:UpgradeRecord|null;now:number;
 /** Also live upgrades (the upgrade window shows their progress; the blocking overlay does not, since nothing stops). */includeLive?:boolean}):OverlayPhase{
 const items=input.items??[],record=input.record,active=items.find(item=>busyStates.includes(item.state)&&(input.includeLive||!isLiveUpgrade(item)));
 const estimatesFor=(item:UpgradeProposal)=>stepEstimates(items.filter(entry=>entry.id!==item.id),planKind(item.steps),isLiveUpgrade(item));
 if(input.unreachable){
  if(active)return {kind:'restarting',source:active,estimates:estimatesFor(active),startedAt:time(active.decidedAt)??record?.startedAt??input.now};
  if(record)return {kind:'restarting',source:sourceFromRecord(record),estimates:record.estimates,startedAt:record.startedAt};
  return {kind:'idle'};
 }
 if(active)return {kind:'running',source:active,estimates:estimatesFor(active)};
 if(record){
  const item=items.find(entry=>entry.id===record.upgradeId);
  if(item&&endedStates.includes(item.state))return {kind:'finished',source:item,item,startedAt:record.startedAt};
 }
 return {kind:'idle'};
}

/** How a finished upgrade is described, for the headline and the actions. */
export function outcomeOf(item:Pick<UpgradeProposal,'state'|'result'>):{tone:'success'|'warning'|'error';title:string;reload:boolean}{
 switch(item.state){
  case 'succeeded':return {tone:'success',title:'업데이트 완료',reload:true};
  case 'reverted':return {tone:'success',title:'이전 버전으로 되돌렸습니다',reload:true};
  case 'rolled_back':return {tone:'warning',title:'업데이트에 실패해 이전 버전으로 복구했습니다',reload:false};
  case 'uncertain':return {tone:'error',title:'복구까지 실패했습니다. 확인이 필요합니다',reload:false};
  default:return {tone:'error',title:'업데이트하지 못했습니다',reload:false};
 }
}
