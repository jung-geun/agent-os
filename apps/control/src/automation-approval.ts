import {createHash,randomBytes} from 'node:crypto';
import {hostname,homedir} from 'node:os';
import {z} from 'zod';
import {Automation,actionSummary,cronPreview,expandCron,parseCron,nextCronRun,triggerSummary,approvedActions,ownerReviewedActions,ownerReviewedTriggers} from '@agent-os/contracts/automation';
import {AutomationApprovalCard,automationApprovalChoices,type AutomationApprovalOperation} from '@agent-os/contracts/automation-approval';
import {maskDestinationText} from './content-destinations.ts';
import type {ReportRouteInEffect} from '@agent-os/contracts/report-route';

/** Written for versions before 0.1.66 only: an approval request no longer expires. */
export const approvalTtlMs=7*24*3600_000;
export const approvalFile='automation-approvals.json';
export const approvalOrigin=z.object({sessionId:z.uuid(),runId:z.uuid()});
export type ApprovalOrigin=z.infer<typeof approvalOrigin>;
export const StoredApproval=z.object({card:AutomationApprovalCard,base:z.string(),candidate:Automation,origin:approvalOrigin});
export type StoredApproval=z.infer<typeof StoredApproval>;
export const ApprovalLedger=z.object({pending:z.array(StoredApproval),refused:z.array(z.string())});
/** Whether the agent needs an approval (the owner's or a manager's) to switch it on or change it; isOwnerReviewed: only the owner may give it. */
export const needsApproval=(item:Automation)=>approvedActions.includes(item.action.type)||ownerReviewedTriggers.includes(item.trigger.type);
export const isOwnerReviewed=(item:Automation)=>ownerReviewedActions.includes(item.action.type)||ownerReviewedTriggers.includes(item.trigger.type);

export function definitionHash(input:unknown):string{
 const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,v])=>[key,canonical(v)])):value;
 return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}
function definition(item:Automation){const {updatedAt:_,createdAt:__,...value}=item;return value;}
export const proposedHash=(operation:AutomationApprovalOperation,item:Automation,route:ReportRouteInEffect)=>definitionHash({operation,definition:definition(item),route:route.route});
// Same refusal even if an agent saves the same definition under a newly generated ID.
export function refusalHash(operation:AutomationApprovalOperation,item:Automation,route:ReportRouteInEffect){
 const {id:_,trigger,...value}=definition(item);
 const normalized=trigger.type==='webhook'?{...trigger,hookId:undefined}:trigger.type==='email'?{...trigger,mailId:undefined,password:undefined}:trigger;
 return definitionHash({operation:operation==='delete'?'delete':'apply',definition:{...value,trigger:normalized},route:route.route});
}
export const revisionHash=(item:Automation,route:ReportRouteInEffect)=>definitionHash({item,route:route.route});

function readableTrigger(item:Automation){
 const {trigger}=item;
 if(trigger.type==='cron'){
  const alias:Record<string,string>={'@hourly':'매시간 정각','@daily':'매일 자정','@midnight':'매일 자정','@weekly':'매주 일요일 자정','@monthly':'매월 1일 자정','@yearly':'매년 1월 1일 자정','@annually':'매년 1월 1일 자정'};
  const [minute,hour,day,month,weekday]=expandCron(trigger.expr).split(' ') as [string,string,string,string,string];
  const clock=/^\d+$/.test(minute)&&/^\d+$/.test(hour)?hour.padStart(2,'0')+':'+minute.padStart(2,'0'):null;
  const when=alias[trigger.expr.toLowerCase()]??(clock&&day==='*'&&month==='*'?(weekday==='*'?'매일 '+clock:/^(?:MON-FRI|1-5)$/i.test(weekday)?'평일 '+clock:'요일 '+weekday+'마다 '+clock):
   day==='*'&&month==='*'&&weekday==='*'&&hour==='*'?(minute==='*'?'매분':minute.startsWith('*/')?minute.slice(2)+'분 간격':'매시간 '+minute+'분'):
   `분 ${minute}, 시 ${hour}, 일 ${day}, 월 ${month}, 요일 ${weekday} 조건`);
  return when+' · '+triggerSummary(trigger);
 }
 return triggerSummary(trigger);
}
function visible(item:Automation,route:ReportRouteInEffect,model:string,cwd:string){
 const action=item.action,trigger=item.trigger;
 // Never expose stored inbound webhook secrets, hook IDs, mail credentials, outbound header values or command env values.
 return {
  '이름':item.name,'트리거':readableTrigger(item)+(trigger.type==='webhook'?` · 토큰 ${trigger.token?'필요':'없음'} · 서명 ${trigger.signature}`:''),
  '실행 내용':actionSummary(action),
  '폴더':cwd,'컴퓨터':hostname()+' (Control)',
  '권한':action.type==='command'?'Control OS 계정 (셸)':action.type==='webhook'?'Control 네트워크 (HTTP)':['agent','skill'].includes(action.type)?'자동화 에이전트 (소유자/관리자 권한 없음)':'자동화 알림만',
  '모델':model,'보고':item.forwardTo??`${route.label} (${route.route})${item.notify?' · 알림 '+item.notify.when:''}`,
  '실행 옵션':JSON.stringify({overlap:item.overlap,retryAfterQuotaReset:item.retryAfterQuotaReset??false,notify:item.notify,projectId:item.projectId,contextSource:item.contextSource,
   ...action.type==='command'?{timeoutSec:action.timeoutSec,env:Object.keys(action.env??{})}:action.type==='webhook'?{timeoutSec:action.timeoutSec,headers:Object.keys(action.headers??{})}:action.type==='agent'||action.type==='skill'?{sessionMode:action.sessionMode,sessionId:action.sessionId,connectionId:action.connectionId,effort:action.effort}:{}}),
 };
}
export function makeApproval(operation:AutomationApprovalOperation,current:Automation,candidate:Automation,now:Date,routeOf:(item:Automation)=>ReportRouteInEffect,modelOf:(item:Automation)=>string,cwdOf:(item:Automation)=>string,hash:string){
 const id='a-'+randomBytes(7).toString('hex');
 const trigger=candidate.trigger,fields=visible(candidate,routeOf(candidate),modelOf(candidate),cwdOf(candidate)),before=visible(current,routeOf(current),modelOf(current),cwdOf(current));
 const next=trigger.type==='cron'?cronPreview(trigger.expr,trigger.timezone,3,now).next:[];
 let perDay:number|null=null;
 if(trigger.type==='cron'){
  const cron=parseCron(trigger.expr),until=+now+86_400_000;let cursor:Date|null=now;perDay=0;
  while((cursor=nextCronRun(cron,cursor,trigger.timezone))&&+cursor<=until)perDay++;
 }
 const changes=Object.entries(fields).filter(([key,value])=>before[key as keyof typeof before]!==value).map(([key,value])=>`${key}: ${before[key as keyof typeof before]} → ${value}`);
 if(current.enabled!==candidate.enabled)changes.push('상태: '+(current.enabled?'켜짐 → 꺼짐':'꺼짐 → 켜짐'));
 // Detect changes even if their values are deliberately hidden (e.g. webhook headers).
 if(!changes.some(change=>change.startsWith('실행 내용:'))&&definitionHash(current.action)!==definitionHash(candidate.action)&&!changes.some(change=>change.startsWith('실행 옵션:')))changes.push('실행 설정이 달라졌습니다 (비밀 값은 표시하지 않음).');
 const details=maskDestinationText([...Object.entries(fields).map(([key,value])=>`${key}: ${value}`),`다음 실행: ${next.length?next.join(', '):'수신/이벤트에 따라 결정'}`,`예상 실행/일: ${perDay??'이벤트에 따라 달라짐'}`,`변경: ${changes.length?'\n'+changes.join('\n'):'없음'}`].join('\n'));
 return AutomationApprovalCard.parse({id,automationId:current.id,name:maskDestinationText(candidate.name),operation,hash,expiresAt:new Date(+now+approvalTtlMs).toISOString(),details,next,perDay,ownerOnly:isOwnerReviewed(current)||isOwnerReviewed(candidate)});
}
export const defaultApprovalCwd=(item:Automation,workspace?:string)=>item.action.type==='command'?item.action.cwd??homedir():item.action.type==='agent'||item.action.type==='skill'?workspace??'에이전트 기본 작업 폴더':'사용 안 함';
export const approvalQuestion=(card:z.infer<typeof AutomationApprovalCard>)=>({
 question:`[자동화 승인 ${card.id}] ${card.name} · ${card.operation==='delete'?'삭제':card.operation==='change'?'변경':'켜기'}`,
 kind:'single' as const,wait:false,allowOther:true,
 options:[{label:card.operation==='delete'?automationApprovalChoices.delete:automationApprovalChoices.enable},...card.operation==='delete'?[]:[{label:automationApprovalChoices.trial}],{label:automationApprovalChoices.refuse},{label:automationApprovalChoices.revise}],
 automation:card,
});

/** Answer text used by generic question surfaces. A rejection or revision always requires a human explanation. */
export function parseApprovalAnswer(text:string,hash:string){
 const {enable,trial,delete:remove,refuse,revise}=automationApprovalChoices;
 if(text===enable||text===remove)return {decision:'approve' as const,hash};
 if(text===trial)return {decision:'trial' as const,hash};
 for(const [label,decision] of [[refuse,'refuse'],[revise,'revise']] as const){
  if(text===label)return {decision,hash};
  if(text.startsWith(label+':'))return {decision,hash,reason:text.slice(label.length+1).trim()};
 }
 return null;
}
