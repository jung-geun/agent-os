import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AutomationEventName,AutomationFilter,AutomationNotify,NotifyAction,ownerReviewedActions,ownerReviewedTriggers,triggerSummary,automationActionLabels,type Automation} from '@agent-os/contracts/automation';
import {reportRouteText} from '@agent-os/contracts/report-route';
import type {AutomationService} from './automation.ts';
import {requesterLabel,wasManager,type NativeRunContext} from './native-requester.ts';

/*
 * The native agent's automation tools. One flat parameter object (providers keep only top-level properties, so a union schema would
 * reach the model empty); the input is turned into the engine's model and validated there. Commands and webhooks the agent saves
 * stay disabled until the owner switches them on in the 자동화 app (the engine enforces this too).
 */
export const SaveInput=z.object({
 id:z.uuid().optional(),
 name:z.string().trim().min(1).max(120).optional(),
 enabled:z.boolean().optional(),
 trigger:z.enum(['cron','event','webhook']).optional(),
 signature:z.enum(['none','github','generic']).optional(),
 tokenAuth:z.boolean().optional(),
 cron:z.string().trim().min(1).max(120).optional(),
 timezone:z.string().trim().min(1).max(64).optional(),
 missed:z.enum(['skip','run_once']).optional(),
 event:AutomationEventName.optional(),
 filter:z.array(AutomationFilter).max(10).optional(),
 forSec:z.number().int().min(0).max(86_400).optional(),
 cooldownSec:z.number().int().min(0).max(604_800).optional(),
 action:z.enum(['agent','skill','command','webhook','notify']).optional(),
 prompt:z.string().trim().min(1).max(8000).optional(),
 skill:z.string().trim().min(1).max(120).optional(),
 task:z.string().trim().min(1).max(8000).optional(),
 sessionMode:z.enum(['dedicated','new']).optional(),
 command:z.string().trim().min(1).max(4000).optional(),
 cwd:z.string().trim().min(1).max(4096).optional(),
 timeoutSec:z.number().int().min(1).max(1800).optional(),
 url:z.string().max(2000).optional(),
 message:NotifyAction.shape.message.optional(),
 notify:AutomationNotify.nullable().optional(),
 // The route's format is checked by AutomationInput/AutomationPatch (ReportRoute); its long pattern stays out of the tool schema.
 report:z.string().trim().max(100).nullable().optional(),
 project:z.string().trim().min(1).max(80).nullable().optional(),
 overlap:z.enum(['skip','queue']).optional(),
 retryAfterQuotaReset:z.boolean().optional().describe('Once, same plan; default off'),
}).strict();

const text=(value:string)=>({content:[{type:'text' as const,text:value}],details:null});
const line=(item:Automation&{nextRun?:string|null;deferred?:{at:string};last?:{status:string}|null;reportRoute?:Parameters<typeof reportRouteText>[0];project?:{slug:string}|null})=>item.id+'  '+(item.enabled?'켜짐':'꺼짐')+'  '+item.name+'  ['+triggerSummary(item.trigger)+' → '+automationActionLabels[item.action.type]+']'+(item.nextRun?'  다음 '+item.nextRun:'')+(item.deferred?'  한도 초기화 후 재시도 '+item.deferred.at:'')+(item.last?'  최근 '+item.last.status:'')+(item.reportRoute&&item.reportRoute.from!=='default'?'  '+reportRouteText(item.reportRoute)+(item.reportRoute.route!=='dm'?' ['+item.reportRoute.route+']':''):'')+(item.project?'  프로젝트 '+item.project.slug:'')+'  ('+item.createdBy+')';
export const reviewNotice='This automation runs code, reaches the network or opens a public webhook endpoint, so it is saved DISABLED: tell the owner to review it, set its webhook secret if it has one, and switch it on in the 자동화 app.';

/** Turns the flat tool input (and the automation it changes) into the body of AutomationInput / AutomationPatch. */
export function saveBody(input:z.infer<typeof SaveInput>,current:Automation|undefined,timezone:string):Record<string,unknown>{
 const body:Record<string,unknown>={};
 if(input.name!==undefined)body.name=input.name;
 if(input.enabled!==undefined)body.enabled=input.enabled;
 if(input.notify!==undefined)body.notify=input.notify;
 if(input.report!==undefined)body.report=input.report;
 if(input.overlap!==undefined)body.overlap=input.overlap;
 const previous=current?.trigger,triggerType=input.trigger??previous?.type;
 if(input.trigger||input.signature||input.tokenAuth!==undefined||input.cron||input.timezone||input.missed||input.event||input.filter||input.forSec!==undefined||input.cooldownSec!==undefined){
  if(triggerType==='cron'){
   const old=previous?.type==='cron'?previous:undefined;
   body.trigger={type:'cron',expr:input.cron??old?.expr??'',timezone:input.timezone??old?.timezone??timezone,missed:input.missed??old?.missed??'skip'};
  }else if(triggerType==='webhook'){
   const old=previous?.type==='webhook'?previous:undefined,filter=input.filter??old?.filter,cooldownSec=input.cooldownSec??old?.cooldownSec;
   body.trigger={type:'webhook',token:input.tokenAuth??old?.token??true,signature:input.signature??old?.signature??'none',...filter?{filter}:{},...cooldownSec!==undefined?{cooldownSec}:{}};
  }else{
   const old=previous?.type==='event'?previous:undefined,filter=input.filter??old?.filter,forSec=input.forSec??old?.forSec,cooldownSec=input.cooldownSec??old?.cooldownSec;
   body.trigger={type:'event',event:input.event??old?.event,...filter?{filter}:{},...forSec!==undefined?{forSec}:{},...cooldownSec!==undefined?{cooldownSec}:{}};
  }
 }
 const previousAction=current?.action;
 if(input.action||input.prompt||input.skill||input.task||input.command||input.cwd||input.timeoutSec||input.sessionMode||input.url||input.message){
  const type=input.action??previousAction?.type??'agent';
  const old=previousAction?.type===type?previousAction:undefined;
  const mode=(old&&'sessionMode' in old&&old.sessionMode!=='fixed'?old.sessionMode:undefined)??'dedicated';
  if(type==='command'){const o=old as Extract<typeof old,{type:'command'}>|undefined;body.action={type,command:input.command??o?.command??'',...(input.cwd??o?.cwd)?{cwd:input.cwd??o?.cwd}:{},timeoutSec:input.timeoutSec??o?.timeoutSec??120,...o?.env?{env:o.env}:{}};}
  else if(type==='webhook'){const o=old as Extract<typeof old,{type:'webhook'}>|undefined;body.action={type,url:input.url??o?.url??'',method:o?.method??'POST',timeoutSec:input.timeoutSec??o?.timeoutSec??30,...o?.headers?{headers:o.headers}:{}};}
  else if(type==='notify')body.action={type,message:input.message??(old as Extract<typeof old,{type:'notify'}>|undefined)?.message??''};
  else if(type==='skill'){const o=old as Extract<typeof old,{type:'skill'}>|undefined;body.action={type,skill:input.skill??o?.skill??'',task:input.task??o?.task??'',sessionMode:input.sessionMode??mode};}
  else{const o=old as Extract<typeof old,{type:'agent'}>|undefined;body.action={type:'agent',prompt:input.prompt??o?.prompt??'',sessionMode:input.sessionMode??mode};}
 }
 return body;
}

/**
 * Setting where an automation reports (its route or its project) is for managers: a run started by the console owner or a chat
 * manager with no one else's message steered in. The run policy already keeps automation_save to such runs; this holds without it.
 */
export function routeRefusal(run:Pick<NativeRunContext,'authority'>|undefined):string|null{
 if(!run)return 'Report routes can only be set from a manager\'s conversation.';
 const {requester,taintedBy}=run.authority();
 if(taintedBy!==undefined)return 'Report routes can only be set when a manager asked for it: a message from '+requesterLabel(taintedBy)+' came into this run.';
 if(!wasManager(requester))return 'Report routes can only be set when the owner or a manager asked for it (requester: '+requesterLabel(requester)+').';
 return null;
}

export function automationTools(automations:AutomationService,run?:Pick<NativeRunContext,'authority'>):AgentTool[]{
 const tool=<S extends z.ZodType>(name:string,description:string,schema:S,run:(input:z.infer<S>)=>Promise<string>):AgentTool=>({
  name,label:name,description,parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(schema,{io:'input'})),executionMode:'sequential',replay:'never',
  execute:async(_id,args,signal)=>{signal?.throwIfAborted();return text(await run(schema.parse(args)));},
 });
 return [
  tool('automation_list','List AgentOS automations (cron jobs and hooks) with their trigger, action, on/off state, next run and last result.',z.object({}).strict(),async()=>{
   const list=automations.list();
   return list.items.length?list.items.map(line).join('\n')+'\n(timezone '+list.timezone+')':'No automations yet.';
  }),
  tool('automation_save','Create or update (id) an AgentOS automation. trigger cron {cron like "0 9 * * MON-FRI" or @daily, timezone, missed}; event {event, filter [{field, op, value}] over the event data (monitor.*: field percent; run.finished: state, role, sessionId, excerpt), forSec/cooldownSec}; webhook (POST /api/hooks/in/<id>, signature, tokenAuth). action agent {prompt} or skill {skill, task}: you get it in a dedicated conversation; notify {message}: Discord message to the owner; command {command, cwd} (event JSON in $AGENTOS_EVENT) or webhook {url}. report: where its result lines and the output of its runs go instead of the DM of the managers — "discord:<guildId>/<channelId>" (or /<threadId>), "telegram:<chatId>", "slack:<channelId>", "dm" (the DM even if its project has a route), null (inherit: the route of its project, else the DM); checked on Discord when saved; only when the owner or a manager asked. project: slug of the project it belongs to (its report route is the default), null to detach. Command, webhook-action and webhook-trigger automations are always saved DISABLED: tell the owner to review and switch them on in the 자동화 app. You can only change automations you created.',SaveInput,async input=>{
   const current=input.id?automations.get(input.id):undefined;
   if(input.report!==undefined||input.project!==undefined){const refusal=routeRefusal(run);if(refusal)throw new Error(refusal);}
   const projectId=input.project===undefined?undefined:input.project===null?null:automations.projectIdOf(input.project);
   // Only where it reports (a manager asked, checked above): allowed on any automation, the owner's too; nothing it runs changes.
   const onlyRoute=!!input.id&&Object.entries(input).every(([key,value])=>value===undefined||key==='id'||key==='report'||key==='project');
   if(onlyRoute&&(input.report!==undefined||input.project!==undefined)){
    const saved=await automations.setReport(input.id!,{report:input.report,projectId});
    return 'Updated: '+line(saved)+'\n'+reportRouteText(saved.reportRoute);
   }
   const body=saveBody(input,current,automations.timezone);
   if(typeof input.retryAfterQuotaReset==='boolean')body.retryAfterQuotaReset=input.retryAfterQuotaReset;
   if(projectId!==undefined)body.projectId=projectId;
   const saved=input.id?await automations.update(input.id,body,'agent'):await automations.create(body,'agent');
   return (input.id?'Updated: ':'Created: ')+line(saved)+(input.report!==undefined||input.project!==undefined?'\n'+reportRouteText(saved.reportRoute):'')+((ownerReviewedActions.includes(saved.action.type)||ownerReviewedTriggers.includes(saved.trigger.type))&&!saved.enabled?'\n'+reviewNotice:'');
  }),
 ];
}
