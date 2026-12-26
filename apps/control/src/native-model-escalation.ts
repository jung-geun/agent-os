import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NativeEffort,NativeTier,clampEffort} from '@agent-os/contracts/native-agent';
import {tierEntry} from './model-tiers.ts';
import {tierOrder} from './native-model-router.ts';

/*
 * Progressive model escalation for child agents (2026-12-19, owner request: "모델들은 기본적으로 낮은 모델(haiku < sonnet < opus <
 * fable 순)을 사용하고 실패하면 effort 를 low 나 medium 에서 high 나 xhigh 로 올리는식으로 점진적으로 올리면서 먼저 테스트하고 그걸
 * 다음에 모델을 다음 등급으로 올리는식으로 점진적 과부하를 하듯이 컨트롤하게 해. ai 성능이 좋아서 작은 모델을 써도 괜찮아.").
 *
 * The ladder has four tiers (light < standard < heavy < frontier, native-model-router `tierOrder`) of three stages each:
 *   stage 0  the tier's start effort (`ladderEffort`: light low, the others medium; the owner's `agent.modelTierEfforts`), clamped to what the model supports
 *   stage 1  high
 *   stage 2  the model's highest level (xhigh where it has it; a model whose highest is high skips it)
 * A child without a tier starts at light (spawn_agent `tier` is the start rung). A failed attempt (the run failed: an error, the time
 * limit, the tool or turn limit, or the child's own "FAILED:" report) first raises the effort on the same model up to its highest
 * level, then moves to the provider's model of the next tier that has one, at that tier's start effort, and so on, up to
 * `maxAttempts` attempts. Quota and rate limits are no escalation: the account balancer moves the run to another account.
 * A model the owner or the main agent named exactly (spawn_agent `model`, a definition's model) is kept: only its effort rises.
 *
 * Learning: per task kind (role, defined agent, tier asked) the rung the last success needed is kept in the private store
 * (`learnedFile`); the next child of that kind starts there. After `deloadAfter` successes in a row there, or `deloadDays` after it
 * was set, the next one starts one rung lower to test whether the lighter step does again (the deload); its success moves the
 * record down, its failure climbs back.
 *
 * `fixed` is the behaviour before: a child without a tier starts at standard with the tier's effort (native-model-router
 * `tierEffort`), a failure raises the effort once, then moves one tier up (heavy and frontier count as one, as when Fable and Astra
 * were heavy), three attempts at most, nothing learned.
 */

export const escalationModes=['progressive','fixed'] as const;
export const ModelEscalation=z.object({
 mode:z.enum(escalationModes).default('progressive'),
 /** Attempts per child, the first included (absent: 6 progressive, 3 fixed). */
 maxAttempts:z.number().int().min(1).max(12).optional(),
 /** Remember per task kind the rung that worked and start there (progressive only). */
 learn:z.boolean().default(true),
 /** Days after which a learned rung is tested one lower. */
 deloadDays:z.number().min(1).max(90).default(7),
 /** Successes in a row at a learned rung after which the next child tests one lower. */
 deloadAfter:z.number().int().min(1).max(100).default(5),
 /**
  * A model or tier the main agent names in spawn_agent is kept (default). false: the automatic choice by the task's difficulty and
  * importance (native-task-class.ts) is used instead, whatever was named; the reply says so (2026-12-20).
  */
 respectExplicit:z.boolean().default(true),
}).strict();
export type ModelEscalation=z.infer<typeof ModelEscalation>;
export const defaultModelEscalation:ModelEscalation=ModelEscalation.parse({});
export const escalationFile='model-escalation.json';
export const learnedFile='model-escalation-learned.json';
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};

export async function readModelEscalation(store:Pick<Store,'get'>|undefined):Promise<ModelEscalation>{
 // The per-tier start efforts (agent.modelTierEfforts) are read with it: every spawn and ladder step reads this first.
 await readStartEfforts(store);
 return storedModelEscalation(store);
}
/** Only what the store says, nothing put in force: the settings page also reads its rows over an empty store, for their defaults. */
async function storedModelEscalation(store:Pick<Store,'get'>|undefined):Promise<ModelEscalation>{
 try{const text=await store?.get(escalationFile);return text?ModelEscalation.parse(JSON.parse(text)):defaultModelEscalation;}catch{return defaultModelEscalation;}
}
/** Attempts a child gets, the first included. */
export const attemptsOf=(setting:ModelEscalation)=>setting.maxAttempts??(setting.mode==='fixed'?3:6);
/** The tier a child without one starts at. */
export const startTier=(setting:ModelEscalation):NativeTier=>setting.mode==='fixed'?'standard':'light';

// ---- the ladder ----
export const stagesPerTier=3;
export interface Rung {tier:NativeTier;stage:number}
/** The effort stage 0 of each tier asks for by default. */
export const ladderEffort:Record<NativeTier,NativeEffort>={light:'low',standard:'medium',heavy:'medium',frontier:'medium'};
/*
 * The owner's start effort per tier (2026-12-20, the 모델 등급 table of the settings app: "행마다 시작 effort"), `agent.modelTierEfforts`.
 * Kept in a file of its own: `ModelEscalation` is strict, so a new key in its file would make a generation from before this setting
 * read the whole file as the default. A generation that does not know this file keeps the defaults above.
 */
export const startEffortLevels=['low','medium','high'] as const;
export type StartEfforts=Record<NativeTier,NativeEffort>;
export const startEffortsFile='model-tier-efforts.json';
const StartEffortsSetting=z.object({light:z.enum(startEffortLevels).optional(),standard:z.enum(startEffortLevels).optional(),heavy:z.enum(startEffortLevels).optional(),frontier:z.enum(startEffortLevels).optional()}).strict();
let startEffortsNow:StartEfforts=ladderEffort;
/** The start efforts in force (the default, or the owner's once read). */
export const startEfforts=():StartEfforts=>startEffortsNow;
/** Puts the owner's start efforts in force (undefined: the default); tiers it leaves out keep the default. */
export function useStartEfforts(next?:Partial<StartEfforts>):void{startEffortsNow=next&&Object.keys(next).length?{...ladderEffort,...next}:ladderEffort;}
/** The owner's start efforts from the private store; the default when none or unreadable. Also puts them in force. */
export async function readStartEfforts(store:Pick<Store,'get'>|undefined):Promise<StartEfforts>{
 useStartEfforts(await storedStartEfforts(store));
 return startEffortsNow;
}
/** Only what the store says, nothing put in force (see storedModelEscalation). */
async function storedStartEfforts(store:Pick<Store,'get'>|undefined):Promise<Partial<StartEfforts>|undefined>{
 try{const text=await store?.get(startEffortsFile);return text?StartEffortsSetting.parse(JSON.parse(text)) as Partial<StartEfforts>:undefined;}catch{return undefined;}
}
const levels=NativeEffort.options;
const level=(effort:NativeEffort)=>levels.indexOf(effort);
export const rungIndex=(rung:Rung)=>tierOrder.indexOf(rung.tier)*stagesPerTier+Math.max(0,Math.min(stagesPerTier-1,rung.stage));
export function rungAt(index:number):Rung{
 const bounded=Math.max(0,Math.min(tierOrder.length*stagesPerTier-1,Math.trunc(index)));
 return {tier:tierOrder[Math.floor(bounded/stagesPerTier)]!,stage:bounded%stagesPerTier};
}
/** The model's highest level ('off' for a model that does not reason). */
export const maxEffort=(allowed:readonly NativeEffort[]):NativeEffort=>[...allowed].sort((a,b)=>level(b)-level(a))[0]??'off';
/** The effort a rung asks of a model supporting `allowed` (contracts `effortsOf`). */
export function rungEffort(rung:Rung,allowed:readonly NativeEffort[]):NativeEffort{
 if(!allowed.length)return 'off';
 if(rung.stage<=0)return clampEffort(startEffortsNow[rung.tier],allowed);
 if(rung.stage===1)return clampEffort('high',allowed);
 return maxEffort(allowed);
}
/** The stage an effort stands at on a model: 2 at its highest level (high or above), 1 at high or above, else 0. */
export function stageOf(effort:NativeEffort|undefined,allowed:readonly NativeEffort[]):number{
 if(!effort||level(effort)<level('high'))return 0;
 return effort===maxEffort(allowed)?2:1;
}
/** One rung of effort up on the same model: below high straight to high (or the nearest level above), then each level up to the highest; null at the top. */
export function raiseEffort(effort:NativeEffort,allowed:readonly NativeEffort[]):NativeEffort|null{
 const above=allowed.filter(item=>level(item)>level(effort)).sort((a,b)=>level(a)-level(b));
 if(!above.length)return null;
 if(level(effort)<level('high'))return above.find(item=>level(item)>=level('high'))??above.at(-1)!;
 return above[0]!;
}
/** The short name a ladder line uses: the tier table's family word (haiku, sonnet, astra), else the id without its provider. */
export const shortModel=(model:string)=>tierEntry({id:model})?.family??model.replace(/^.*\//,'');
/** "haiku·low" */
export const rungLabel=(model:string,effort:NativeEffort|undefined)=>shortModel(model)+(effort?'·'+effort:'');
/** "light·low" for a rung without a model. */
export const rungText=(rung:Rung)=>rung.tier+'·'+['start','high','max'][Math.max(0,Math.min(2,rung.stage))];
/** The ladder a run climbed, "haiku·low → effort high → sonnet·medium". */
export const ladderLine=(steps:readonly string[])=>steps.join(' → ');

/** A child's ladder while it runs (native-agent ActiveRun.escalation). */
export interface EscalationState {
 /** One exact binding, approved interactively for this child only. Never inherited or restored. */
 frontierApproval?:{connectionId:string;model:string};
 mode:ModelEscalation['mode'];
 /** Attempts it gets, the first included. */
 max:number;
 /** What it ran on and each change since: "haiku·low", "effort high", "sonnet·medium". */
 steps:string[];
 /** Its model was named exactly: only the effort rises. */
 pinned:boolean;
 /** Task kind (`taskKind`) and the rung it would start at without learning: for the record once it ends. */
 kind?:string|undefined;base?:Rung|undefined;
 /** It started one rung below the learned one, to test it (deload). */
 deload?:boolean|undefined;
 /** How the start was chosen from the task: "자동: 난이도 moderate · 중요도 high → sonnet·high" (native-task-class.ts); for the reply, list_agents and the chat cards. */
 auto?:string|undefined;
}

/** The task kind learning keys on: role, defined agent and the tier asked ("coding|-|auto", "task|agent:reviewer|heavy"). */
export function taskKind(input:{role:string;agent?:string|undefined;tier?:NativeTier|undefined}):string{
 return input.role+'|'+(input.agent?'agent:'+input.agent.trim().toLowerCase():'-')+'|'+(input.tier??'auto');
}

/** A child's final answer that reports it could not do the task (it is told to begin with "FAILED:"). */
export const reportsFailure=(text:string|null|undefined)=>!!text&&/^\s*(?:\*\*)?FAILED(?:\*\*)?\s*:/.test(text);
/** Appended to a progressive child's task. */
export const failureHint='\n\nIf you cannot complete this task, begin your final answer with "FAILED:" and say why; AgentOS then retries it with more reasoning effort or a stronger model.';

// ---- learning ----
const LearnedEntry=z.object({tier:NativeTier,stage:z.number().int().min(0).max(stagesPerTier-1),at:z.string(),streak:z.number().int().min(0)});
type LearnedEntry=z.infer<typeof LearnedEntry>;
const maxKinds=300;
export interface StartRung {rung:Rung;/** The learned rung when one applied. */learned?:Rung|undefined;/** One rung below the learned one, as a test. */deload:boolean}

/** The learned rungs per task kind, in the private store (`learnedFile`); writes go one at a time. */
export class EscalationMemory {
 #entries:Promise<Map<string,LearnedEntry>>|undefined;
 #writing:Promise<void>=Promise.resolve();
 constructor(private readonly store:Store){}
 #read():Promise<Map<string,LearnedEntry>>{
  return this.#entries??=(async()=>{
   const out=new Map<string,LearnedEntry>();
   try{
    const raw=JSON.parse(await this.store.get(learnedFile)??'{}') as Record<string,unknown>;
    for(const [key,value] of Object.entries(raw??{})){const parsed=LearnedEntry.safeParse(value);if(parsed.success)out.set(key,parsed.data);}
   }catch{/* an unreadable file starts empty */}
   return out;
  })();
 }
 /** What is kept for each kind (for checks and the settings view). */
 async entries():Promise<Record<string,LearnedEntry>>{return Object.fromEntries(await this.#read());}
 /** The rung a child of `kind` starts at: `base`, or the learned one above it, or – when it is time – one rung below that (deload). */
 async start(kind:string,base:Rung,setting:ModelEscalation,now=Date.now()):Promise<StartRung>{
  if(setting.mode!=='progressive'||!setting.learn)return {rung:base,deload:false};
  const entry=(await this.#read()).get(kind);
  if(!entry)return {rung:base,deload:false};
  const learned:Rung={tier:entry.tier,stage:entry.stage},at=rungIndex(learned),floor=rungIndex(base);
  if(at<=floor)return {rung:base,deload:false};
  const age=now-Date.parse(entry.at);
  const due=entry.streak>=setting.deloadAfter||Number.isFinite(age)&&age>=setting.deloadDays*86_400_000;
  return due?{rung:rungAt(Math.max(floor,at-1)),learned,deload:true}:{rung:learned,learned,deload:false};
 }
 /** A child of `kind` ended: a success at `rung` is remembered (a run that never succeeded teaches nothing). */
 async finished(kind:string,base:Rung,rung:Rung,succeeded:boolean,deload:boolean,setting:ModelEscalation,now=Date.now()):Promise<void>{
  if(setting.mode!=='progressive'||!setting.learn||!succeeded)return;
  const entries=await this.#read(),entry=entries.get(kind),at=new Date(now).toISOString();
  const reached=rungIndex(rung),floor=rungIndex(base),learned=entry?rungIndex(entry):floor;
  if(reached<=floor){if(!entry)return;entries.delete(kind);}
  else if(!entry||reached!==learned)entries.set(kind,{tier:rung.tier,stage:rungIndex(rung)%stagesPerTier,at,streak:1});
  // A test one rung lower failed and the run climbed back: the learned rung holds, and the next test waits again.
  else if(deload)entries.set(kind,{...entry,at,streak:0});
  else entries.set(kind,{...entry,streak:entry.streak+1});
  while(entries.size>maxKinds){
   const oldest=[...entries.entries()].sort((a,b)=>Date.parse(a[1].at)-Date.parse(b[1].at))[0];
   if(!oldest)break;entries.delete(oldest[0]);
  }
  const text=JSON.stringify(Object.fromEntries(entries));
  this.#writing=this.#writing.then(()=>this.store.set(learnedFile,text)).catch(()=>undefined);
  await this.#writing;
 }
}

// ---- the setting row (agentos_settings: agent.modelEscalation) ----
const invalid=(message:string)=>new AppError('invalid_input',message,422);
const format='"progressive" | "fixed" | {"mode":"progressive|fixed","maxAttempts":1~12,"learn":true|false,"deloadDays":1~90,"deloadAfter":1~100,"respectExplicit":true|false}';
function parseSetting(input:unknown):ModelEscalation{
 let raw=input;
 if(typeof raw==='string'){
  const word=raw.trim().toLowerCase();
  if(['progressive','auto','default','기본','점진','null',''].includes(word))return defaultModelEscalation;
  if(['fixed','고정','legacy','이전'].includes(word))return ModelEscalation.parse({mode:'fixed'});
  try{raw=JSON.parse(raw);}catch{throw invalid('형식: '+format);}
 }
 if(raw===null)return defaultModelEscalation;
 const parsed=ModelEscalation.safeParse(raw);
 if(!parsed.success)throw invalid('형식: '+format+' — '+parsed.error.issues.map(issue=>issue.path.join('.')+': '+issue.message).join('; '));
 return parsed.data;
}
const plain=(value:ModelEscalation)=>value.maxAttempts===undefined&&value.learn&&value.deloadDays===7&&value.deloadAfter===5&&value.respectExplicit;
const isDefault=(value:ModelEscalation)=>value.mode==='progressive'&&plain(value);
export function modelEscalationSettingRows(store:Store){
 return [{
  key:'agent.modelEscalation',group:'에이전트',
  description:'하위 에이전트 모델의 점진적 상향. progressive(기본): model·tier를 지정하지 않은(또는 tier auto) 하위 에이전트는 작업의 난이도·중요도로 시작 등급을 자동으로 고르고(docs/model-tiers.md의 표; 판정이 애매하면 가장 싼 모델에 한 번 묻습니다), 지정한 model·tier는 respectExplicit(기본 true)이면 그대로 두되 판정이 두 단계 이상 낮으면 응답에서 권고하고(false면 판정을 씁니다), 실패하면(실행 오류·시간 초과·도구 한도·하위가 "FAILED:"로 보고) 같은 모델에서 effort를 high → 모델 최대(xhigh)까지 먼저 올린 뒤 다음 등급(light < standard < heavy < frontier) 모델로 올립니다. maxAttempts(기본 6)회까지. 쿼터·요청 한도는 상향하지 않고 다른 계정으로 옮깁니다. 정확히 지정한 모델은 바꾸지 않고 effort만 올립니다. learn(기본 켜짐): 작업 종류(역할·정의 이름·tier)마다 성공한 단계를 기억해 다음엔 그 단계부터 시작하고, deloadAfter(기본 5)회 연속 성공하거나 deloadDays(기본 7)일이 지나면 한 단계 내려 다시 시험합니다. fixed: 이전 동작(기본 standard, effort 한 번 올린 뒤 한 등급 위, 3회). 메인 에이전트의 모델은 바꾸지 않습니다. 다음 spawn부터 적용.',
  values:format,
  who:'manager' as const,
  read:async()=>{const value=await storedModelEscalation(store);return plain(value)?value.mode:value;},
  parse:(input:unknown)=>parseSetting(input),
  write:async(value:unknown)=>{const item=value as ModelEscalation;await store.set(escalationFile,JSON.stringify(isDefault(item)?{}:item));},
 }];
}

// ---- the setting row (agentos_settings: agent.modelTierEfforts) ----
const effortsFormat='"auto" | {"light":"low|medium|high","standard":"low|medium|high","heavy":"low|medium|high","frontier":"low|medium|high"}';
const sameEfforts=(a:StartEfforts,b:StartEfforts)=>tierOrder.every(tier=>a[tier]===b[tier]);
export function startEffortSettingRows(store:Store){
 return [{
  key:'agent.modelTierEfforts',group:'에이전트',
  description:'등급별 시작 effort: 점진적 상향(agent.modelEscalation progressive)의 각 등급이 처음 쓰는 추론 강도. 기본(auto): light low, standard·heavy·frontier medium. 모델이 그 강도를 지원하지 않으면 가장 가까운 강도를 씁니다. 실패하면 여기서 high → 모델 최대로 올린 뒤 다음 등급으로 갑니다. fixed 모드와 직접 지정한 effort에는 쓰이지 않습니다. 설정 › 모델 등급 표의 "시작 effort" 열. 다음 spawn부터 적용.',
  values:effortsFormat,
  who:'manager' as const,
  defaultValue:()=>'auto',
  read:async()=>{const value:StartEfforts={...ladderEffort,...await storedStartEfforts(store)};return sameEfforts(value,ladderEffort)?'auto':{...value};},
  parse:(input:unknown):StartEfforts=>{
   let raw=input;
   if(typeof raw==='string'){
    const word=raw.trim().toLowerCase();
    if(['auto','자동','default','기본','null',''].includes(word))return {...ladderEffort};
    try{raw=JSON.parse(raw);}catch{throw invalid('형식: '+effortsFormat);}
   }
   if(raw===null)return {...ladderEffort};
   const parsed=StartEffortsSetting.safeParse(raw);
   if(!parsed.success)throw invalid('형식: '+effortsFormat+' — '+parsed.error.issues.map(issue=>issue.path.join('.')+': '+issue.message).join('; '));
   return {...ladderEffort,...parsed.data as Partial<StartEfforts>};
  },
  write:async(value:unknown)=>{
   const item=value as StartEfforts,changed=Object.fromEntries(tierOrder.filter(tier=>item[tier]!==ladderEffort[tier]).map(tier=>[tier,item[tier]]));
   await store.set(startEffortsFile,JSON.stringify(changed));useStartEfforts(changed as Partial<StartEfforts>);
  },
 }];
}
