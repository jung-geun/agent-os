import type {AutomationApprovalCard} from '@agent-os/contracts/automation-approval';
import type {AutomationTrigger,AutomationView} from '@agent-os/contracts/automation';

/* Pure helpers of the short automation list (automation-brief.tsx) and the 자동화 window's tabs and project filter. */

export type TriggerType=AutomationTrigger['type'];
export const triggerTypes:readonly TriggerType[]=['event','cron','webhook','email'];
export const triggerTypeLabels:Record<TriggerType,string>={event:'훅',cron:'크론',webhook:'웹훅',email:'메일'};
export function typeCounts(items:readonly Pick<AutomationView,'trigger'>[]):Record<TriggerType,number>{
 const counts:Record<TriggerType,number>={event:0,cron:0,webhook:0,email:0};
 for(const item of items)counts[item.trigger.type]++;
 return counts;
}
/** "크론 3 · 웹훅 1": the types that have any, without `except`. */
export const countsText=(counts:Record<TriggerType,number>,except?:TriggerType)=>triggerTypes.filter(type=>type!==except&&counts[type]>0).map(type=>triggerTypeLabels[type]+' '+counts[type]).join(' · ');

/** What the project filter chose: every automation, those of no project, or one project's (its id). */
export type ProjectChoice='all'|'none'|(string&{});
export const inProject=(item:Pick<AutomationView,'projectId'>,choice:ProjectChoice)=>choice==='all'||(choice==='none'?!item.projectId:item.projectId===choice);
export interface ProjectOption {id:string;name:string;count:number}
/** The projects the listed automations belong to, by name; one that is gone keeps its automations findable. */
export function projectOptions(items:readonly Pick<AutomationView,'projectId'|'project'>[]):ProjectOption[]{
 const found=new Map<string,ProjectOption>();
 for(const item of items){
  if(!item.projectId)continue;
  const known=found.get(item.projectId);
  if(known)known.count++;else found.set(item.projectId,{id:item.projectId,name:item.project?.name??'삭제된 프로젝트',count:1});
 }
 return [...found.values()].sort((a,b)=>a.name.localeCompare(b.name,'ko'));
}

/** Waiting for approval first, then what this conversation made, what runs, what is on, and what is off; the next one due first in each. */
export function briefOrder(items:readonly AutomationView[],approvals:readonly Pick<AutomationApprovalCard,'automationId'>[],madeHere:readonly string[]):AutomationView[]{
 const pending=new Set(approvals.map(card=>card.automationId)),made=new Set(madeHere);
 const rank=(item:AutomationView)=>pending.has(item.id)?0:made.has(item.id)?1:item.running?2:item.enabled?3:4;
 const due=(item:AutomationView)=>item.enabled&&item.nextRun?Date.parse(item.nextRun):Number.MAX_SAFE_INTEGER;
 return [...items].sort((a,b)=>rank(a)-rank(b)||due(a)-due(b)||a.name.localeCompare(b.name,'ko'));
}
/** When it runs next: a time only a schedule has; the others say what they wait for. */
export function nextText(item:Pick<AutomationView,'enabled'|'trigger'|'nextRun'|'deferred'>,format:(iso:string,timezone?:string)=>string):string{
 if(item.deferred)return format(item.deferred.at)+' 재시도';
 if(!item.enabled)return '꺼져 있음';
 if(item.trigger.type==='cron')return item.nextRun?format(item.nextRun,item.trigger.timezone):'예정 없음';
 return item.trigger.type==='webhook'?'요청이 오면 실행':item.trigger.type==='email'?'새 메일이 오면 실행':'사건이 조건에 맞으면 실행';
}
