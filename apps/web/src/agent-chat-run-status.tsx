import {useMemo} from 'react';
import {useQuery} from '@tanstack/react-query';
import {accountWindows,applyRunStatus,compactTokens,newRunStatus,quotaText,runStatusLine,statusModelName,type RunStatusContext} from '@agent-os/contracts/native-run-status';
import {api} from './api.ts';
import {useAgentBar} from './statusbar-agent-query.tsx';
import type {ConsoleHistory} from './task-console-model.ts';

/** The status of the conversation's newest main run, folded from its events: model, effort, turns, tokens (native-run-status.ts). */
export function mainRunStatus(history:ConsoleHistory|null){
 if(!history)return null;
 let newest:string|null=null,at='';
 for(const run of history.runs.values()){
  if(run.parentRunId!==null&&history.runs.has(run.parentRunId))continue;
  if(newest===null||run.createdAt>=at){newest=run.id;at=run.createdAt;}
 }
 if(newest===null)return null;
 const status=newRunStatus();
 for(const event of history.events)if(event.runId===newest)applyRunStatus(status,{type:event.type,payload:event.payload as Record<string,unknown>});
 return status;
}

/** What the composer's bottom row shows about the newest main run (beside the context ring and the model name). */
export interface RunUsage {
 turns:number;tokens:number;
 /** The checkpoint setting: turns per stretch, or unlimited. */
 turnLimit:{turns:number;unlimited:boolean}|null;
 /** "5h 62% 남음 (리셋 21:40) · 주간 81%" of the account serving the run; '' when unknown. */
 quota:string;
 /** Another model answering after a failover, and the one it replaced. */
 standIn:{name:string;replaced:string}|null;
 /** The model id the run works on now, and a model chosen while it works that waits for its next turn (run.model_changed). */
 model?:string|null;pending?:{model:string;name:string}|null;
 /** The whole line for the ring's tooltip: "턴 47/∞ · 쿼터 5h 62% 남음 …" (runStatusLine beside the composer). */
 line:string;
}

/**
 * The newest main run's turns, tokens, quota and stand-in model for the composer's bottom row (the strip that used to sit above the
 * composer). Quota from the status bar, turn limit from the settings; both are only fetched while the conversation works.
 */
export function useRunUsage(history:ConsoleHistory|null,busy:boolean):RunUsage|null{
 const status=useMemo(()=>mainRunStatus(history),[history]);
 const bar=useAgentBar(busy),settings=useQuery({queryKey:['agentos-settings'],queryFn:()=>api<{groups:{items:{key:string;value:unknown}[]}[]}>('/api/agentos-settings'),enabled:busy,retry:false,refetchOnWindowFocus:false});
 if(!status)return null;
 const items=settings.data?.groups.flatMap(group=>group.items)??[];
 const turns=items.find(item=>item.key==='turns.turns')?.value,unlimited=items.find(item=>item.key==='turns.unlimited')?.value;
 const turnLimit=typeof unlimited==='boolean'&&typeof turns==='number'?{turns,unlimited}:null;
 const context:RunStatusContext={usages:bar.data?.quota.usages??null,turnLimit};
 const name=statusModelName(status),quota=quotaText(accountWindows(context.usages,status.connection),Date.now());
 // The line names the quota instead of the tokens when it knows it; the tooltip keeps both.
 const line=runStatusLine(status,context,{besideComposer:true})+(quota&&status.tokens>0?' · 토큰 '+compactTokens(status.tokens):'');
 return {
  turns:status.turns,tokens:status.tokens,turnLimit,
  quota,
  standIn:name&&status.replaced?{name,replaced:status.replaced}:null,
  model:status.model,pending:busy&&status.pending&&status.pending.model!==status.model?status.pending:null,
  line,
 };
}
