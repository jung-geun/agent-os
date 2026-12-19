import {AppError} from '@agent-os/contracts';

/*
 * The model AgentOS's own background work runs on (owner, 2026-12-20: "백그라운드 자동화 처리는 haiku 나 luna 같은 초소형 모델로
 * 기본적으로 동작하게 해"). Titles, side requests, the skill workshop, the memory cleanup and the next-input suggestions already use
 * the light-tier model (light-model.ts); this covers what runs as an agent turn on its own: an automation's agent or skill action
 * (cron, hooks, webhooks, mail) and a feed's summary. Their new conversations are pinned to the light-tier model of the default
 * model's family (Haiku, Luna, …) unless the action names a model itself; a conversation that already exists keeps its model.
 *
 * `agent.backgroundModel`: `light` (default) or `default` (the conversation's default model, as before).
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
export const backgroundModelFile='native-background-model.json';
export const backgroundModelModes=['light','default'] as const;
export type BackgroundModelMode=typeof backgroundModelModes[number];

export async function readBackgroundModelMode(store:Pick<Store,'get'>|undefined):Promise<BackgroundModelMode>{
 try{
  const text=await store?.get(backgroundModelFile);
  if(text===undefined)return 'light';
  return (JSON.parse(text) as {mode?:unknown}).mode==='default'?'default':'light';
 }catch{return 'light';}
}

const words:Record<string,BackgroundModelMode>={light:'light','작은':'light','초소형':'light','소형':'light',default:'default','기본':'default'};
/** Row for agentos-settings.ts: `...backgroundModelSettingRows(this.deps.store)`. */
export function backgroundModelSettingRows(store:Store){
 return [{
  key:'agent.backgroundModel',group:'에이전트',
  description:'자동화(크론·훅·웹훅·메일)의 에이전트·스킬 동작과 피드 요약처럼 사람이 지켜보지 않는 백그라운드 처리가 쓰는 모델. light(기본): 기본 모델 계열의 가장 작은 모델(Haiku·Luna 등)로 새 대화를 시작합니다. 동작에 모델을 직접 지정했거나 이미 만들어진 대화는 그 모델을 그대로 씁니다. default: 기본 모델을 씁니다.',
  values:'light | default',who:'manager' as const,
  read:async()=>readBackgroundModelMode(store),
  parse:(input:unknown):BackgroundModelMode=>{
   const mode=words[String(input).trim().toLowerCase()];
   if(!mode)throw new AppError('invalid_input','light 또는 default여야 합니다.',422);
   return mode;
  },
  write:async(value:unknown)=>{await store.set(backgroundModelFile,JSON.stringify({mode:value==='default'?'default':'light'}));},
 }];
}

export interface BackgroundModelAgent {
 setSessionModel?(sessionId:string,input:{connectionId:string;model:string}):Promise<unknown>;
 /** The light-tier model of the default model's family, or null when none is connected (NativeAgentService.lightSessionModel). */
 lightSessionModel?():Promise<{connectionId:string;model:string}|null>;
}
/**
 * Pins a new background conversation to the light-tier model (mode `light`, no model of the action's own). Never throws: a failure
 * leaves the conversation on the default model, as before. Returns the model name when it was set.
 */
export async function pinBackgroundModel(agent:BackgroundModelAgent,store:Pick<Store,'get'>|undefined,sessionId:string):Promise<string|null>{
 try{
  if(!agent.setSessionModel||!agent.lightSessionModel||await readBackgroundModelMode(store)!=='light')return null;
  const light=await agent.lightSessionModel();
  if(!light)return null;
  await agent.setSessionModel(sessionId,light);
  return light.model;
 }catch{return null;}
}
