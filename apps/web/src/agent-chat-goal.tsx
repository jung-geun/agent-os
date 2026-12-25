import {refreshConversation} from './composer-refresh.ts';
import {useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import type {ConsoleEvent} from './task-console-model.ts';
import {api} from './api.ts';
import {messageOf} from './agent-chat-settings.tsx';

/**
 * The conversation's goal (`/goal`, native-goals.ts) above the composer while it is open: objective, run n/max, the evaluator's latest
 * one-line verdict and its cost, with pause/resume and stop (sent as `/goal pause|resume|stop`, the same as typing them).
 * Read from the conversation's `run.goal` events, so other windows and channels see the same state with no API of its own.
 */
export interface GoalView {goalId:string;state:string;objective:string;iteration:number|null;maxIterations:number|null;summary:string|null;cost:number|null}
const text=(value:unknown,max=300)=>typeof value==='string'&&value.trim()?value.trim().slice(0,max):null;
const count=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;

/** The goal as its newest `run.goal` event says, with the newest verdict of that goal; null when the conversation never had one. */
export function goalView(events:readonly ConsoleEvent[]):GoalView|null{
 let view:GoalView|null=null;
 for(let index=events.length-1;index>=0;index--){
  const event=events[index]!;
  if(event.type!=='run.goal')continue;
  const payload=event.payload as Record<string,unknown>,goalId=text(payload.goalId,40);
  if(!goalId)continue;
  if(!view){
   view={goalId,state:text(payload.state,20)??'active',objective:text(payload.objective,500)??'',iteration:count(payload.iteration),maxIterations:count(payload.maxIterations),summary:text(payload.summary),cost:count(payload.cost)};
   if(view.summary)return view;
   continue;
  }
  if(goalId!==view.goalId)break;
  const summary=text(payload.summary);
  if(summary)return {...view,summary};
 }
 return view;
}

const open=new Set(['active','evaluating','paused']);
const money=(value:number)=>value>=0.01?'$'+value.toFixed(2):'$'+value.toFixed(4);

export function GoalStrip({sessionId,events}:{sessionId:string;events:readonly ConsoleEvent[]}){
 const cache=useQueryClient(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const view=goalView(events);
 if(!view||!open.has(view.state))return null;
 const command=async(message:string)=>{
  setBusy(true);setError('');
  try{await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/messages',{message,idempotencyKey:crypto.randomUUID()});await refreshConversation(cache,sessionId,'send');}
  catch(reason){setError(messageOf(reason));}
  finally{setBusy(false);}
 };
 const round=view.iteration!==null&&view.maxIterations!==null?view.iteration+'/'+view.maxIterations+'회차':'';
 const state=view.state==='evaluating'?'평가 중…':view.state==='paused'?'일시 멈춤':'진행 중';
 return <section className="chat-goal" aria-label="목표 진행">
  <span aria-hidden="true">🎯</span><strong title={view.objective}>목표 · {state}</strong>{round&&<span>{round}</span>}
  <span className="chat-goal-summary" title={(view.objective+(view.summary?'\n마지막 평가: '+view.summary:''))}>{view.summary?'평가: '+view.summary:view.objective}</span>
  {view.cost!==null&&view.cost>0&&<small title="평가 모델 비용 (API 기준 환산)">{money(view.cost)}</small>}
  <button type="button" className="chat-link-button" disabled={busy} onClick={()=>void command(view.state==='paused'?'/goal resume':'/goal pause')}>{view.state==='paused'?'재개':'일시 멈춤'}</button>
  <button type="button" className="chat-link-button" disabled={busy} onClick={()=>void command('/goal stop')}>중지</button>
  {error&&<span role="alert" className="chat-error">{error}</span>}
 </section>;
}
