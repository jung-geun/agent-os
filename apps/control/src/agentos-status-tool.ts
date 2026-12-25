import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import {requesterLabel,wasManager,type NativeRunContext} from './native-requester.ts';
import type {AgentOSStatus} from './agentos-status.ts';

/*
 * The read-only tool `agentos_status` (docs/agentos-status.md): AgentOS's own version, generations, services, channels, counts,
 * update history and changelog, as Control sees them (the agent cannot read <home>/private itself). Optional (tool_search), for runs
 * of the owner, a manager or an automation; run-policy.ts hides it from members and guests and the tool refuses them again.
 */
export const StatusInput=z.object({
 action:z.enum(['summary','history','changes']).optional(),
 from:z.string().trim().min(1).max(40).optional(),
}).strict();
export const statusDescription='AgentOS\'s own state, read-only. summary (default): running and installed version, newest release and auto-apply, zero-downtime generations (active/draining, runs left), services, uptime, DB migration, channels, runs and queue, local command CPU/RSS and heavy-slot waits, open confirm cards, collector, recent errors. history: updates (from → to, result, rollback), generation switches, restarts. changes {from?}: CHANGELOG since the previous version. Use it to check whether an update was applied instead of exec into private/.';
/** The system prompt line (main runs). */
export const statusGuide='AgentOS\'s own version, state and whether an update was applied: agentos_status (never exec into private/).';

const text=(value:string)=>({content:[{type:'text' as const,text:value}],details:null});
const refused=(message:string)=>new AppError('forbidden',message,403);

/** Whether the run may read AgentOS's state: owner, manager or a trusted automation, nobody less steered in. */
export function mayReadStatus(run:NativeRunContext):{ok:true}|{ok:false;reason:string}{
 const role=run.runRole?.();
 if(role!==undefined)return role==='owner'||role==='manager'||role==='system'?{ok:true}:{ok:false,reason:'AgentOS 상태는 소유자·관리자(또는 자동화) 실행에서만 볼 수 있습니다.'};
 const {requester,taintedBy}=run.authority();
 const trusted=(who:typeof requester)=>wasManager(who)||(who?.kind==='automation'&&who.untrusted!==true)||(who?.kind==='orchestrator'&&wasManager(who.on));
 if(!trusted(requester))return {ok:false,reason:'AgentOS 상태는 소유자·관리자가 요청한 실행에서만 볼 수 있습니다 (요청자: '+requesterLabel(requester)+').'};
 if(taintedBy!==undefined)return {ok:false,reason:'이 실행에 다른 사람('+requesterLabel(taintedBy)+')의 메시지가 들어와 AgentOS 상태를 보여 주지 않습니다.'};
 return {ok:true};
}

export function statusTool(status:AgentOSStatus,run:NativeRunContext):AgentTool{
 return {
  name:'agentos_status',label:'agentos_status',executionMode:'parallel',replay:'never',
  description:statusDescription,
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(StatusInput,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();
   const input=StatusInput.parse(args??{});
   const allowed=mayReadStatus(run);
   if(!allowed.ok)throw refused(allowed.reason);
   const action=input.action??'summary';
   if(action==='history')return text(await status.history());
   if(action==='changes')return text(await status.changes(input.from));
   const {requester,taintedBy}=run.authority();
   return text(await status.summary(requester?.kind==='owner'&&!taintedBy&&(run.runRole?.()??'owner')==='owner'));
  },
 };
}

interface StatusHost {runTools:(run:NativeRunContext)=>AgentTool[];extraGuide:(role:NativeRole)=>string}
/** Adds the tool to every run (optional: native-prompt.ts optionalTools) and the one prompt line to main runs. Call after installAgentOSSettings. */
export function installAgentOSStatus(host:StatusHost,status:AgentOSStatus){
 const tools=host.runTools,guide=host.extraGuide;
 host.runTools=run=>[...tools(run),statusTool(status,run)];
 host.extraGuide=role=>guide(role)+(role==='main'?'\n'+statusGuide:'');
}
