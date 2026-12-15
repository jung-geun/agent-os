import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from '@earendil-works/pi-ai';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ActivityToolInput} from '@agent-os/contracts/personal-activity';
import type {ActivityService} from './activity.ts';
import {requesterLabel,wasManager,type NativeRunContext} from './native-requester.ts';

/*
 * The main agent's `activity` tool: a SUMMARY of the owner's activity on this Mac (activity.ts) — today, yesterday or this week: time
 * per app, focus time, top domains. Never window titles, never the spans themselves, never the exclusion lists.
 *  - Offered only to main runs while the owner set activity.agentAccess to summary (default off); the setting is read again when the
 *    tool runs, so switching it off takes effect at once.
 *  - Only for a run the owner (web console) or a channel manager asked for, with no one else's message steered into it: a Discord,
 *    Telegram or Slack user who is not a manager, and automations, are refused. In a channel it answers only when asked.
 * Wiring (main.ts): installActivity(nativeAgent,activity) after the other runTools wrappers.
 */

export const activityToolDescription='Summary of the owner\'s own computer activity on this Mac (only when they switched it on): period today | yesterday | week; active, idle and focus time, time per app, top web domains (no window titles or raw records). Only when the owner asks about their own time; in a shared channel give the summary only.';

const text=(value:string)=>({content:[{type:'text' as const,text:value}],details:null});
const refused=(message:string)=>new AppError('forbidden',message,403);

export function activityTool(service:Pick<ActivityService,'settings'|'agentSummary'>,run:NativeRunContext):AgentTool{
 return {
  name:'activity',label:'activity',description:activityToolDescription,executionMode:'sequential',replay:'never',
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(ActivityToolInput,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();
   const input=ActivityToolInput.parse(args??{});
   if(run.role!=='main')throw refused('활동 요약은 메인 에이전트만 읽을 수 있습니다.');
   if((await service.settings()).agentAccess!=='summary')throw refused('소유자가 에이전트의 활동 기록 접근을 꺼 두었습니다 (설정 activity.agentAccess = off). 소유자가 활동 앱이나 제어판에서 summary로 바꾸면 요약을 읽을 수 있습니다.');
   const {requester,taintedBy}=run.authority();
   if(!wasManager(requester))throw refused('활동 요약은 소유자나 관리자가 요청한 실행에서만 읽을 수 있습니다 (요청자: '+requesterLabel(requester)+').');
   if(taintedBy!==undefined)throw refused('이 실행에 다른 사람('+requesterLabel(taintedBy)+')의 메시지가 들어와 활동 요약을 읽지 않습니다.');
   return text(await service.agentSummary(input.period));
  },
 };
}

/** Adds the tool to main runs while activity.agentAccess is summary (the cached setting; the tool checks again when it runs). */
export function installActivity(agent:{runTools:(run:NativeRunContext)=>AgentTool[]},service:Pick<ActivityService,'settings'|'cachedSettings'|'agentSummary'>){
 const tools=agent.runTools;
 agent.runTools=run=>{
  void service.settings().catch(()=>undefined);
  const offered=run.role==='main'&&service.cachedSettings().agentAccess==='summary';
  return [...tools(run),...offered?[activityTool(service,run)]:[]];
 };
}
