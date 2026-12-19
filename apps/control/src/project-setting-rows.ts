import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ProjectTier,projectLimits} from '@agent-os/contracts/projects';

/*
 * Settings of projects and orchestrators (docs/orchestrators.md §6.6, owner decisions §11): one file in the private store, read by
 * ProjectService (projects.ts) and listed in the agentos_settings catalogue (web 설정, CLI `agentos settings`, chat), so all three edit
 * the same values.
 *  - projects.enabled: projects take new work (create, assign) — default on; off refuses both, runs already going finish.
 *  - projects.maxWorkers: sub-agents working at once for one project (D3: default and most 8).
 *  - orchestrator.tier: the model tier of a project's orchestrator when its conversation chose no model (D2: heavy).
 *  - orchestrator.mainTier: main conversations that follow the default model run on its provider's heavy model (D2: heavy), or on
 *    the default model itself (default). A conversation that chose its own model (/model) keeps it either way.
 *  - orchestrator.maxProjectRuns: projects' orchestrator runs going at once (step O2: their own slots, apart from the main
 *    conversations' 4, so projects woken by their workers never hold up a person's conversation). Default 2, at most 8.
 *  - projects.discordTaskForum: a project's Discord text channel gets the forum "<channel>-task" of the same category (found, else
 *    created by the bot) where its workers and hand-overs get posts (step O5). Off: the project works in its channel alone.
 *  - projects.checkMinutes: how often an active project's orchestrator is checked on (step O4, project-check.ts): a run only when
 *    there is something to look at (activity since the last check, an open hand-over, a failed run). Default 360 (6 hours), 0 off;
 *    a project may set its own (check_minutes).
 *  - projects.costAlertUsd: the owner is told once a day when a project's cost today (API-equivalent) passes this (step O3). 0
 *    (default): never. Only a notice: nothing is paused or refused for cost (owner decision D5).
 *  - projects.todoWake: whether a change of the project TODO board (project-todos.ts) wakes an orchestrator that is resting. The notice
 *    always reaches a working orchestrator run and is otherwise kept for its next run (a check or a worker's result); `blocked`
 *    (default) also starts a run for an item marked blocked, `all` for every proposal, completion and block, `off` never.
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
/** When a project TODO change wakes a resting orchestrator (projects.todoWake): never, only for a blocked item (default), or always. */
export const ProjectTodoWake=z.enum(['off','blocked','all']);
export type ProjectTodoWake=z.infer<typeof ProjectTodoWake>;
export const projectSettingsFile='projects-settings.json';
/** The most orchestrator runs of projects that may go at once (orchestrator.maxProjectRuns). */
export const projectRunsMax=8;
export const ProjectSettings=z.object({
 enabled:z.boolean().catch(true).default(true),
 maxWorkers:z.number().int().min(1).max(projectLimits.maxWorkers).catch(projectLimits.maxWorkers).default(projectLimits.maxWorkers),
 tier:ProjectTier.catch('heavy').default('heavy'),
 /**
  * Main conversations that follow the default model: 'default' runs them on that model itself (2026-12-20, owner: changing the default
  * model must reach every conversation that chose none, Discord included), 'heavy' on its provider's heavy model (D2, before). Only an
  * explicit choice counts as 'heavy' (`mainTierChosen`): a file written before it, whose 'heavy' was merely the old default, reads as 'default'.
  */
 mainTier:z.enum(['default','heavy']).catch('default').default('default'),
 mainTierChosen:z.boolean().catch(false).default(false),
 maxProjectRuns:z.number().int().min(1).max(projectRunsMax).catch(2).default(2),
 discordTaskForum:z.boolean().catch(true).default(true),
 checkMinutes:z.number().int().refine(value=>value===0||value>=projectLimits.checkMinMinutes&&value<=projectLimits.checkMaxMinutes).catch(projectLimits.checkDefaultMinutes).default(projectLimits.checkDefaultMinutes),
 costAlertUsd:z.number().min(0).max(100_000).catch(0).default(0),
 todoWake:ProjectTodoWake.catch('blocked').default('blocked'),
});
export type ProjectSettings=z.infer<typeof ProjectSettings>;
export const defaultProjectSettings:ProjectSettings=ProjectSettings.parse({});
/** The last value read or written per store, for synchronous readers (the sub-agent limit is checked before any await). */
const cached=new WeakMap<object,ProjectSettings>();
export function cachedProjectSettings(store:object):ProjectSettings{return cached.get(store)??defaultProjectSettings;}
export async function readProjectSettings(store:Pick<Store,'get'>):Promise<ProjectSettings>{
 let value=defaultProjectSettings;
 try{const text=await store.get(projectSettingsFile);if(text!==undefined){value=ProjectSettings.parse(JSON.parse(text));if(!value.mainTierChosen)value={...value,mainTier:'default'};}}catch{value=defaultProjectSettings;}
 cached.set(store,value);
 return value;
}
export async function writeProjectSettings(store:Store,change:Partial<ProjectSettings>):Promise<ProjectSettings>{
 const next=ProjectSettings.parse({...await readProjectSettings(store),...change,...'mainTier' in change?{mainTierChosen:true}:{}});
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
  row('orchestrator.tier','tier','프로젝트·오케스트레이터','프로젝트 오케스트레이터의 모델 등급. 프로젝트 대화가 모델을 따로 고르지 않았으면 기본 모델의 프로바이더에서 이 등급의 최신 모델을 씁니다(heavy는 그 프로바이더의 heavy 모델, 없으면 frontier 모델: OpenAI는 Astra). 기본 heavy.','light | standard | heavy',input=>{
   const parsed=ProjectTier.safeParse(typeof input==='string'?input.trim().toLowerCase():input);
   if(!parsed.success)throw invalid('light, standard, heavy 중 하나여야 합니다.');
   return parsed.data;
  }),
  row('orchestrator.mainTier','mainTier','프로젝트·오케스트레이터','메인 대화의 모델 등급. default(기본): 대화가 따로 고르지 않았으면 기본 모델(agent.defaultModel) 그대로 실행하므로 기본 모델을 바꾸면 Discord 같은 메신저 대화도 바로 따라갑니다. heavy: 기본 모델을 따르는 대화를 그 프로바이더의 heavy 모델(Claude면 Opus)로 실행합니다. 대화에서 /model·입력창 칩으로 고른 모델은 어느 쪽이든 그대로 씁니다. 프로젝트 대화는 orchestrator.tier를 따릅니다.','default | heavy',input=>{
   const parsed=z.enum(['default','heavy']).safeParse(typeof input==='string'?input.trim().toLowerCase():input);
   if(!parsed.success)throw invalid('default 또는 heavy여야 합니다.');
   return parsed.data;
  }),
  row('orchestrator.maxProjectRuns','maxProjectRuns','프로젝트·오케스트레이터','동시에 도는 프로젝트 오케스트레이터 실행 수. 메인 대화의 실행 한도(4)와 따로 셉니다: 작업자가 끝나 깨어난 프로젝트들이 사람의 대화를 막지 않습니다. 넘으면 차례를 기다립니다. 기본 2.','1 ~ '+projectRunsMax,input=>{
   const value=typeof input==='string'&&input.trim()!==''?Number(input):input;
   if(typeof value!=='number'||!Number.isInteger(value)||value<1||value>projectRunsMax)throw invalid('1~'+projectRunsMax+' 사이의 정수여야 합니다.');
   return value;
  },value=>typeof value==='number'&&value>2?'프로젝트 실행을 '+value+'개까지 동시에 돌리면 모델 구독 한도를 더 빨리 씁니다(heavy 모델).':null),
  row('projects.checkMinutes','checkMinutes','프로젝트·오케스트레이터','활성 프로젝트의 정기 점검 주기(분). 주기가 되면 오케스트레이터가 상태·열린 하달·작업자 결과·실패한 실행을 보고 다음 할 일을 정합니다. 지난 점검 뒤 아무 일도 없었거나, 이미 실행·작업자가 돌고 있거나, 시간당 실행 '+projectLimits.runsPerHour+'개를 넘으면 건너뜁니다(모델 호출 없음). 점검 실행은 자동화 권한(system)입니다. 프로젝트마다 따로 정할 수 있습니다(웹 프로젝트 앱, project update checkMinutes). 0이면 끔. 기본 '+projectLimits.checkDefaultMinutes+'(6시간).','0 | '+projectLimits.checkMinMinutes+' ~ '+projectLimits.checkMaxMinutes,input=>{
   const value=typeof input==='string'&&input.trim()!==''?Number(input):input;
   if(typeof value!=='number'||!Number.isInteger(value)||value!==0&&(value<projectLimits.checkMinMinutes||value>projectLimits.checkMaxMinutes))throw invalid('0(끄기) 또는 '+projectLimits.checkMinMinutes+'~'+projectLimits.checkMaxMinutes+' 사이의 정수(분)여야 합니다.');
   return value;
  },value=>typeof value==='number'&&value>0&&value<120?'점검을 '+value+'분마다 하면 할 일이 있을 때마다 heavy 모델 실행이 자주 시작되어 구독 한도를 빨리 씁니다.':null),
  row('projects.costAlertUsd','costAlertUsd','프로젝트·오케스트레이터','프로젝트 하나의 오늘 비용(API 환산, 미국 달러)이 이 값을 넘으면 소유자에게 하루 한 번 알립니다. 알림만 하고 실행을 멈추거나 거절하지 않습니다. 0이면 알리지 않음(기본).','0 ~ 100000 (달러)',input=>{
   const value=typeof input==='string'&&input.trim()!==''?Number(input.trim().replace(/^\$/,'')):input;
   if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>100_000)throw invalid('0~100000 사이의 금액(달러)이어야 합니다.');
   return Math.round(value*100)/100;
  }),
  row('projects.todoWake','todoWake','프로젝트·오케스트레이터','프로젝트 TODO(프로젝트의 모든 대화가 함께 쓰는 할 일 목록)에 새 항목 발의·완료·막힘이 생기면 오케스트레이터에게 알립니다. 오케스트레이터가 일하는 중이면 바로 전달하고, 쉬고 있으면 다음 실행(정기 점검·작업자 결과)이 읽도록 남깁니다. blocked(기본): 막힘은 쉬고 있어도 바로 깨웁니다. all: 발의·완료·막힘 모두 깨웁니다. off: 깨우지 않고 남기기만 합니다.','off | blocked | all',input=>{
   const parsed=ProjectTodoWake.safeParse(typeof input==='string'?input.trim().toLowerCase():input);
   if(!parsed.success)throw invalid('off, blocked, all 중 하나여야 합니다.');
   return parsed.data;
  },value=>value==='all'?'all이면 에이전트가 TODO를 발의·완료할 때마다 쉬고 있던 오케스트레이터 실행(heavy 모델)이 시작되어 구독 한도를 더 빨리 씁니다.':null),
  row('projects.discordTaskForum','discordTaskForum','프로젝트·오케스트레이터','Discord 채널에 연결된 프로젝트마다 같은 카테고리의 "<채널 이름>-task" 포럼을 작업 기록으로 씁니다: 있으면 그 포럼을, 없으면 봇이 채널과 같은 권한으로 만듭니다(채널 관리 권한 필요). 작업자·하달마다 게시물 하나. 끄면 채널만으로 동작합니다. 기본 켜짐.','true | false',bool),
 ];
}
