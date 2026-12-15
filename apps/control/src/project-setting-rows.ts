import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NativeTier} from '@agent-os/contracts/native-agent';
import {projectLimits} from '@agent-os/contracts/projects';

/*
 * Settings of projects and orchestrators (docs/orchestrators.md §6.6, owner decisions §11): one file in the private store, read by
 * ProjectService (projects.ts) and listed in the agentos_settings catalogue (web 설정, CLI `agentos settings`, chat), so all three edit
 * the same values.
 *  - projects.enabled: projects take new work (create, assign) — default on; off refuses both, runs already going finish.
 *  - projects.maxWorkers: sub-agents working at once for one project (D3: default and most 8).
 *  - orchestrator.tier: the model tier of a project's orchestrator when its conversation chose no model (D2: heavy).
 *  - orchestrator.mainTier: main conversations that follow the default model run on its provider's heavy model (D2: heavy), or on
 *    the default model itself (default). A conversation that chose its own model (/model) keeps it either way.
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
export const projectSettingsFile='projects-settings.json';
export const ProjectSettings=z.object({
 enabled:z.boolean().catch(true).default(true),
 maxWorkers:z.number().int().min(1).max(projectLimits.maxWorkers).catch(projectLimits.maxWorkers).default(projectLimits.maxWorkers),
 tier:NativeTier.catch('heavy').default('heavy'),
 mainTier:z.enum(['default','heavy']).catch('heavy').default('heavy'),
});
export type ProjectSettings=z.infer<typeof ProjectSettings>;
export const defaultProjectSettings:ProjectSettings=ProjectSettings.parse({});
/** The last value read or written per store, for synchronous readers (the sub-agent limit is checked before any await). */
const cached=new WeakMap<object,ProjectSettings>();
export function cachedProjectSettings(store:object):ProjectSettings{return cached.get(store)??defaultProjectSettings;}
export async function readProjectSettings(store:Pick<Store,'get'>):Promise<ProjectSettings>{
 let value=defaultProjectSettings;
 try{const text=await store.get(projectSettingsFile);if(text!==undefined)value=ProjectSettings.parse(JSON.parse(text));}catch{value=defaultProjectSettings;}
 cached.set(store,value);
 return value;
}
export async function writeProjectSettings(store:Store,change:Partial<ProjectSettings>):Promise<ProjectSettings>{
 const next=ProjectSettings.parse({...await readProjectSettings(store),...change});
 await store.set(projectSettingsFile,JSON.stringify(next));
 cached.set(store,next);
 return next;
}

const invalid=(message:string)=>new AppError('invalid_input',message,422);
function bool(input:unknown):boolean{
 if(typeof input==='boolean')return input;
 const text=typeof input==='string'?input.trim().toLowerCase():'';
 if(['true','on','yes','켜기','1'].includes(text))return true;
 if(['false','off','no','끄기','0'].includes(text))return false;
 throw invalid('true 또는 false여야 합니다.');
}
/** Rows for agentos-settings.ts: `...projectSettingRows(this.deps.store)`. */
export function projectSettingRows(store:Store){
 const row=<K extends keyof ProjectSettings>(key:string,field:K,group:string,description:string,values:string,parse:(input:unknown)=>ProjectSettings[K],risk?:(value:unknown)=>string|null)=>({
  key,group,description,values,who:'manager' as const,
  read:async()=>(await readProjectSettings(store))[field],
  parse,
  ...risk?{risk:(value:unknown)=>risk(value)}:{},
  write:async(value:unknown)=>{await writeProjectSettings(store,{[field]:value} as Partial<ProjectSettings>);},
 });
 return [
  row('projects.enabled','enabled','프로젝트·오케스트레이터','프로젝트(태스크 오케스트레이터)가 새 일을 받습니다: 생성과 하달(project create/assign). 끄면 둘 다 거절하고, 이미 진행 중인 실행은 끝까지 갑니다. 기본 켜짐.','true | false',bool,
   value=>value===false?'끄면 메인 에이전트와 관리자가 프로젝트를 만들거나 일을 하달할 수 없습니다.':null),
  row('projects.maxWorkers','maxWorkers','프로젝트·오케스트레이터','프로젝트 하나가 동시에 돌릴 수 있는 작업자(하위 에이전트) 수. 기본 8.','1 ~ '+projectLimits.maxWorkers,input=>{
   const value=typeof input==='string'&&input.trim()!==''?Number(input):input;
   if(typeof value!=='number'||!Number.isInteger(value)||value<1||value>projectLimits.maxWorkers)throw invalid('1~'+projectLimits.maxWorkers+' 사이의 정수여야 합니다.');
   return value;
  }),
  row('orchestrator.tier','tier','프로젝트·오케스트레이터','프로젝트 오케스트레이터의 모델 등급. 프로젝트 대화가 모델을 따로 고르지 않았으면 기본 모델의 프로바이더에서 이 등급의 최신 모델을 씁니다. 기본 heavy.','light | standard | heavy',input=>{
   const parsed=NativeTier.safeParse(typeof input==='string'?input.trim().toLowerCase():input);
   if(!parsed.success)throw invalid('light, standard, heavy 중 하나여야 합니다.');
   return parsed.data;
  }),
  row('orchestrator.mainTier','mainTier','프로젝트·오케스트레이터','메인 대화(메인 오케스트레이터)의 모델 등급. heavy: 기본 모델을 따르는 대화는 그 프로바이더의 heavy 모델로 실행합니다. default: 기본 모델 그대로. 대화에서 /model로 고른 모델은 어느 쪽이든 그대로 씁니다. 기본 heavy.','default | heavy',input=>{
   const parsed=z.enum(['default','heavy']).safeParse(typeof input==='string'?input.trim().toLowerCase():input);
   if(!parsed.success)throw invalid('default 또는 heavy여야 합니다.');
   return parsed.data;
  }),
 ];
}
