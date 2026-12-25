import {heavySlots} from './exec-load.ts';
import {hostProfile} from './machine-profile.ts';
import {budgetSeconds,foregroundFiles,foregroundPolicy} from './native-foreground.ts';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';

/*
 * How many agents AgentOS starts and runs (the agent.limits setting, agentos_settings). Two numbers are kept apart:
 * - how many sub-agents one run may CREATE (childrenPerRun; resume_agent continuing one is not a new one), and
 * - how many agents RUN at once (activeAgents, and per provider account perAccount). A spawn over the running limit is not refused:
 *   the child is recorded as queued and starts by itself when a slot frees (native-agent.ts childSlot).
 * Main conversations have their own slots (concurrentMainRuns). The owner may raise every number up to its cap: the caps keep the
 * Mac's memory and the provider accounts' concurrent request limits safe.
 */

export const agentLimitsFile='native-agent-limits.json';
export const agentLimitRanges={
 childrenPerRun:{min:1,max:256,default:hostProfile.childrenPerRun},
 activeAgents:{min:2,max:128,default:hostProfile.activeAgents},
 concurrentMainRuns:{min:1,max:32,default:hostProfile.concurrentMainRuns},
 heavyCommandSlots:{min:1,max:32,default:heavySlots()},
 backgroundJobs:{min:1,max:32,default:hostProfile.backgroundJobs},
 perAccount:{min:1,max:64,default:hostProfile.perAccount},
} as const;
/** Children waiting for a slot across all runs at most: past it a spawn is refused (each one is a recorded run and a prompt in memory). */
export const maxQueuedChildren=256;

const range=(key:keyof typeof agentLimitRanges)=>z.number().int().min(agentLimitRanges[key].min).max(agentLimitRanges[key].max);
export const AgentLimits=z.object({
 childrenPerRun:range('childrenPerRun').default(agentLimitRanges.childrenPerRun.default),
 activeAgents:range('activeAgents').default(agentLimitRanges.activeAgents.default),
 concurrentMainRuns:range('concurrentMainRuns').default(agentLimitRanges.concurrentMainRuns.default),
 heavyCommandSlots:range('heavyCommandSlots').default(agentLimitRanges.heavyCommandSlots.default),
 backgroundJobs:range('backgroundJobs').default(agentLimitRanges.backgroundJobs.default),
 perAccount:range('perAccount').default(agentLimitRanges.perAccount.default),
});
export type AgentLimits=z.infer<typeof AgentLimits>;
export const defaultAgentLimits:AgentLimits=AgentLimits.parse({});

/** Confirmation card before an agent writes into a conversation outside its own tree (pane send/interrupt/cancel; agent.paneConfirm). */
export const PaneSettings=z.object({confirmOther:z.boolean().default(true)});
export type PaneSettings=z.infer<typeof PaneSettings>;
export const paneSettingsFile='native-panes.json';

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}

/** agent.limits from the settings store: each number that is missing or out of range falls back to its default (never refused at start). */
export async function readAgentLimits(store:{get(name:string):Promise<string|undefined>}|undefined):Promise<AgentLimits>{
 let raw:Record<string,unknown>={};
 try{const text=await store?.get(agentLimitsFile);raw=text?JSON.parse(text) as Record<string,unknown>:{};}catch{raw={};}
 const out={...defaultAgentLimits};
 for(const key of Object.keys(agentLimitRanges) as (keyof AgentLimits)[]){const value=range(key).safeParse(raw[key]);if(value.success)out[key]=value.data;}
 return out;
}
export async function readPaneSettings(store:{get(name:string):Promise<string|undefined>}|undefined):Promise<PaneSettings>{
 try{const text=await store?.get(paneSettingsFile);return PaneSettings.parse(text?JSON.parse(text):{});}catch{return PaneSettings.parse({});}
}

export const detachedChildrenFile='native-detached-children.json';
export async function readDetachedChildren(store:Pick<Store,'get'>){try{return (await store.get(detachedChildrenFile))!=='off';}catch{return false;}}

/** Parses a change of agent.limits: a JSON object (or its text) of some of the numbers; null for a key puts it back to its default. */
export function parseAgentLimits(input:unknown,current:AgentLimits):AgentLimits{
 let value=input;
 if(typeof value==='string'){try{value=JSON.parse(value);}catch{throw new AppError('invalid_input','agent.limits는 {"childrenPerRun":64,"activeAgents":64,"concurrentMainRuns":8,"perAccount":12} 같은 JSON 객체여야 합니다.',422);}}
 if(value===null)return {...defaultAgentLimits};
 if(!value||typeof value!=='object'||Array.isArray(value))throw new AppError('invalid_input','agent.limits는 JSON 객체여야 합니다.',422);
 const next={...current};
 for(const [key,item] of Object.entries(value as Record<string,unknown>)){
  if(!Object.hasOwn(agentLimitRanges,key))throw new AppError('invalid_input','agent.limits에 없는 항목입니다: '+key+' (childrenPerRun, activeAgents, concurrentMainRuns, perAccount, backgroundJobs, heavyCommandSlots)',422);
  const name=key as keyof AgentLimits,bounds=agentLimitRanges[name];
  if(item===null){next[name]=bounds.default;continue;}
  const parsed=range(name).safeParse(typeof item==='string'?Number(item):item);
  if(!parsed.success)throw new AppError('invalid_input','agent.limits.'+name+'는 '+bounds.min+'~'+bounds.max+' 사이의 정수여야 합니다(안전 상한 '+bounds.max+').',422);
  next[name]=parsed.data;
 }
 return next;
}

/** Rows for the agentos_settings catalogue (spread into its list). Owner only: more agents at once cost more and load the Mac. */
export function agentLimitSettingRows(store:Store,changed?:()=>void){
 const ranges=Object.entries(agentLimitRanges).map(([key,item])=>key+' '+item.min+'~'+item.max+'(기본 '+item.default+')').join(', ');
 return [{
  key:'agent.limits',group:'에이전트',
  description:(hostProfile.small?'8 GiB 이하: 메모리 압축·스왑을 줄이는 소형 컴퓨터 기본값. 저장한 값 우선. ':'')+'heavyCommandSlots: 이 컴퓨터 전체의 고부하 명령 슬롯(코어·RAM 기준). backgroundJobs: 실행 하나의 동시 백그라운드 작업 수. 에이전트 수 한도. childrenPerRun: 한 실행이 만들 수 있는 하위 에이전트 수(이어서 진행은 새로 세지 않음). activeAgents: 동시에 실제로 도는 에이전트 수(넘으면 거절하지 않고 대기열에서 기다렸다 자동 시작). concurrentMainRuns: 동시에 도는 대화 수. perAccount: 모델 계정 하나에서 동시에 도는 하위 에이전트 수(계정 동시 요청 한도 보호. 대화와 대기 중인 것은 세지 않음). 다음 시작부터 적용.',
  values:'JSON 객체 — '+ranges+'. null은 기본값',who:'owner' as const,
  read:async()=>readAgentLimits(store),
  parse:async(input:unknown)=>parseAgentLimits(input,await readAgentLimits(store)),
  write:async(value:unknown)=>{await store.set(agentLimitsFile,JSON.stringify(value));changed?.();},
 },{
  key:'agent.foregroundBudgetSeconds',group:'에이전트',who:'owner' as const,
  description:'대화형 실행의 전경 예산(초). 긴 명령은 jobs로 넘기고 대기는 짧게 반환합니다. 다음 실행부터 적용.',values:'0~900 (기본 10, 0=자동 예산 끄기)',
  read:async()=>(await foregroundPolicy(store)).budgetMs/1000,parse:(value:unknown)=>budgetSeconds.parse(value),
  write:async(value:unknown)=>{await store.set(foregroundFiles.budget,String(budgetSeconds.parse(value)));},
 },{
  key:'agent.blockingGuard',group:'에이전트',who:'owner' as const,
  description:'대화형 전경 exec의 순수 지연·폴링을 막습니다. background:true는 허용합니다. 다음 실행부터 적용.',values:'on | off (기본 on)',
  read:async()=>(await foregroundPolicy(store)).guard?'on':'off',parse:(value:unknown)=>z.enum(['on','off']).parse(value),
  write:async(value:unknown)=>{await store.set(foregroundFiles.guard,z.enum(['on','off']).parse(value));},
 },{
  key:'agent.detachedChildren',group:'에이전트',who:'owner' as const,
  description:'부모 응답이 끝난 뒤에도 하위와 안전한 백그라운드 작업을 계속하고 완료하면 대화를 깨웁니다.',values:'on | off (기본 on)',
  read:async()=>await readDetachedChildren(store)?'on':'off',
  parse:(input:unknown)=>z.enum(['on','off']).parse(input),
  write:async(value:unknown)=>{await store.set(detachedChildrenFile,z.enum(['on','off']).parse(value));changed?.();},
 },{
  key:'agent.paneConfirm',group:'에이전트',
  description:'에이전트가 자기 대화 트리(자기·상위·하위) 밖의 다른 대화에 지시를 넣거나(pane send) 멈출 때 확인 카드를 띄웁니다. 끄면 소유자 대화끼리는 카드 없이 됩니다(게스트·멤버 대화는 늘 불가). 읽기·기다리기는 늘 허용.',
  values:'true | false (기본 true)',who:'owner' as const,
  read:async()=>(await readPaneSettings(store)).confirmOther,
  parse:(input:unknown)=>{
   if(input===true||input==='true')return true;
   if(input===false||input==='false')return false;
   throw new AppError('invalid_input','true 또는 false여야 합니다.',422);
  },
  write:async(value:unknown)=>{await store.set(paneSettingsFile,JSON.stringify({confirmOther:value===true}));changed?.();},
 }];
}

/** What a child waiting for a slot needs to start: a free running slot, and room on the account it is to run on. */
export function slotFree(input:{running:number;limits:AgentLimits;accountRunning?:number|undefined}):boolean{
 if(input.running>=input.limits.activeAgents)return false;
 return input.accountRunning===undefined||input.accountRunning<input.limits.perAccount;
}
