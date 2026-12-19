import {randomUUID} from 'node:crypto';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRun} from '@agent-os/contracts/native-agent';
import {applyRunStatus,newRunStatus,runStatusLine,runSummaryLine,shortDuration} from '@agent-os/contracts/native-run-status';
import {childLine,RunFold} from '../../apps/control/src/discord-live.ts';
import {applyEvent,chatFromDetail,emptyChat,renderChat} from '../../scripts/agentos-cli/chat-model.ts';
import {AgentMessage} from '../../apps/web/src/agent-chat-message.tsx';
import {TasksPanel} from '../../apps/web/src/agent-chat-task-panel.tsx';
import {taskStats} from '../../apps/web/src/agent-chat-tasks.ts';
import type {RunView} from '../../apps/web/src/task-console-model.ts';

const T0=Date.parse('2026-12-16T09:00:00Z'),iso=(ms:number)=>new Date(ms).toISOString();
const status=(model='claude-opus-5-5',turns=7,tokens=3_800_000)=>{
 const value=newRunStatus();
 applyRunStatus(value,{type:'run.started',payload:{model,effort:'high',modelName:'Claude Opus 5.5'}});
 applyRunStatus(value,{type:'run.usage',payload:{turns,totalTokens:tokens}});
 return value;
};

describe('child run summary (shared words)',()=>{
 it('uses the main status line\'s words and token format',()=>{
  const value=status();
  expect(runSummaryLine(value)).toBe('Claude Opus 5.5 · effort high · 턴 7 · 토큰 3.8M');
  expect(runSummaryLine(value,{turnLimit:{turns:50,unlimited:true},elapsedMs:192_000})).toBe('Claude Opus 5.5 · effort high · 턴 7/∞ · 토큰 3.8M · 3분 12초');
  expect(runSummaryLine(value,{turnLimit:{turns:50,unlimited:false},model:false})).toBe('effort high · 턴 7/50 · 토큰 3.8M');
  expect(runSummaryLine(value,{stats:false})).toBe('Claude Opus 5.5');
  // The same figures the main line prints.
  expect(runStatusLine(value,{turnLimit:{turns:50,unlimited:true}})).toBe('🧠 Claude Opus 5.5 · effort high · 턴 7/∞ · 토큰 3.8M');
  expect(runSummaryLine(newRunStatus())).toBe('');
  expect(shortDuration(58_000)).toBe('58초');expect(shortDuration(3_900_000)).toBe('1시간 5분');
 });
});

describe('Discord child line',()=>{
 const fold=(model:string,events:[string,Record<string,unknown>][])=>{
  const run=new RunFold(randomUUID(),'task');let seq=0;
  for(const [type,payload] of [['run.started',{model,effort:'high',modelName:'Claude Opus 5.5'}] as [string,Record<string,unknown>],...events])run.apply({seq:++seq,sessionId:randomUUID(),runId:run.runId,parentRunId:null,role:'task',type,payload,at:iso(T0)} as unknown as NativeEvent);
  return run;
 };
 it('adds effort, turns and tokens to the thread line, on a second line when long',()=>{
  const short=fold('claude-opus-5-5',[['run.usage',{turns:7,totalTokens:3_800_000}]]);
  const line=childLine({fold:short,index:1,threadId:'123456'});
  expect(line).toBe('🧵 <#123456> · Claude Opus 5.5 · effort high · 턴 7 · 토큰 3.8M · ⚡ 진행 중');
  // A long model name moves the figures to a second line.
  const wide=fold('x',[['run.started',{model:'gemini-2.5-pro-preview-long-name',modelName:'Gemini 2.5 Pro Preview Very Long Name'}],['run.usage',{turns:12,totalTokens:1_234_567}]]);
  expect(childLine({fold:wide,index:1,threadId:'7'})).toBe('🧵 <#7> · Gemini 2.5 Pro Preview Very Long Name · ⚡ 진행 중\n-# effort high · 턴 12 · 토큰 1.2M');
  const brief=new RunFold(randomUUID(),'task');brief.apply({seq:1,sessionId:randomUUID(),runId:brief.runId,parentRunId:null,role:'task',type:'run.started',payload:{model:'o3',effort:'low'},at:iso(T0)} as unknown as NativeEvent);
  expect(childLine({fold:brief,index:1,threadId:'9'})).toBe('🧵 <#9> · o3 · effort low · ⚡ 진행 중');
  expect(childLine({fold:short,index:2,threadId:null,title:'조사'})).toContain('#2 조사 · Claude Opus 5.5');
 });
});

const view=(row:Partial<NativeRun>,attempt?:RunView['attempt']):RunView=>({run:{id:'c1',sessionId:'s-c1',parentRunId:'main',role:'task',prompt:'작업',state:'running',finalText:null,errorCode:null,errorMessage:null,model:'claude-opus-5-5',totalTokens:3_800_000,turns:7,createdAt:iso(T0),startedAt:iso(T0),finishedAt:null,attachments:[],...row},timeline:[],streaming:'',children:[],...(attempt?{attempt}:{})});
describe('web sub-agent card',()=>{
 const child=view({},{model:'claude-opus-5-5',effort:'high',tier:'heavy'});
 const main:RunView={run:{...child.run,id:'main',sessionId:'s-main',parentRunId:null,role:'main',state:'running'},timeline:[],streaming:'',children:[child]};
 it('shows turns, tokens and elapsed time next to the model',()=>{
  expect(taskStats(child,T0+125_000)).toBe('effort high · 턴 7 · 토큰 3.8M · 2분 5초');
  const html=renderToStaticMarkup(createElement(AgentMessage,{view:main,nowMs:T0+125_000,onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined,onOpenTasks:()=>undefined,titleOf:()=>'제목'}));
  // One small line: model · effort · tier, then turns, tokens and elapsed time (its full text is the tooltip).
  expect(html).toMatch(/chat-thread-meta">claude-opus-5-5 · high · heavy · 턴 7 · 토큰 3.8M · 2분 5초</);
  expect(html).toContain('title="제목 · 작업 중 · claude-opus-5-5 · high · heavy · 턴 7 · 토큰 3.8M · 2분 5초"');
 });
 it('shows the same in the task panel',()=>{
  const html=renderToStaticMarkup(createElement(TasksPanel,{views:[child],titleOf:()=>'제목',nowMs:T0+125_000,onOpen:()=>undefined}));
  expect(html).toMatch(/chat-task-stats"[^>]*>턴 7 · 토큰 3.8M · 2분 5초</);
 });
});

describe('CLI chat sub-agent line',()=>{
 it('prints the summary under the sub-agent header, still counting while it runs',()=>{
  const main=randomUUID(),child=randomUUID(),sessionId=randomUUID();
  const model=emptyChat(sessionId);let seq=0;
  const event=(runId:string,type:string,payload:Record<string,unknown>,at=T0,role:'main'|'task'='task',parent:string|null=main):NativeEvent=>({seq:++seq,sessionId,runId,parentRunId:runId===main?null:parent,role:runId===main?'main':role,type,payload,at:iso(at)} as unknown as NativeEvent);
  applyEvent(model,event(main,'run.started',{model:'claude-opus-5-5'},T0,'main'));
  applyEvent(model,event(child,'run.started',{model:'claude-opus-5-5',effort:'high',modelName:'Claude Opus 5.5'}));
  applyEvent(model,event(child,'run.usage',{turns:7,totalTokens:3_800_000,contextTokens:1,contextWindow:2}));
  const text=renderChat(model,{width:100,showThinking:false,now:T0+60_000}).join('\n');
  // The context in use follows the tokens (0.1.34), then the elapsed time.
  expect(text).toMatch(/🧠 Claude Opus 5\.5 · effort high · 턴 7 · 토큰 3\.8M · 컨텍스트 [^·]+ · 1분 0초/);
  expect(chatFromDetail).toBeTypeOf('function');
 });
});
