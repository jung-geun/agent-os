import {randomUUID} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import type {NativeEvent,NativeUsages} from '@agent-os/contracts/native-agent';
import {applyRunStatus,modelLabel,newRunStatus,resetClock,runStatusLine} from '@agent-os/contracts/native-run-status';
import {childLine,renderLive,RunFold} from '../../apps/control/src/discord-live.ts';

const at=Date.parse('2026-12-13T12:00:00');
const reset=Math.floor((at+3*3600_000)/1000);
const usages=(five=38,week=19):NativeUsages=>({checkedAt:new Date(at).toISOString(),providers:[{key:'a',name:'Claude',state:'ok',accounts:[{connectionId:'c1',label:'work@example.com',plan:null,state:'ok',checkedAt:null,preferred:true,cooling:false,windows:[{key:'fiveHour',label:'5h',usedPercent:five,resetsAt:reset},{key:'sevenDay',label:'7d',usedPercent:week,resetsAt:reset+86400}]}]}]});
const fold=(...events:[string,Record<string,unknown>][])=>{
 const run=new RunFold(randomUUID(),'main');let seq=0;
 for(const [type,payload] of events)run.apply({seq:++seq,sessionId:randomUUID(),runId:run.runId,parentRunId:null,role:'main',type,payload,at:new Date(at).toISOString()} as unknown as NativeEvent);
 return run;
};
const line=(run:RunFold,context={})=>runStatusLine(run.status,{now:at,...context});

describe('chat run status line',()=>{
 it('shows the remote location in both status lines and clears it on a local run',()=>{
  const status=newRunStatus();applyRunStatus(status,{type:'run.started',payload:{model:'fake',sandbox:'fake-box',sandboxState:'connected'}});
  for(const besideComposer of [true,false])expect(runStatusLine(status,{},{besideComposer})).toContain('🖥 fake-box (연결됨)');
  applyRunStatus(status,{type:'run.usage',payload:{sandbox:'fake-box',sandboxState:'reconnecting'}});expect(runStatusLine(status)).toContain('재연결 중');
  applyRunStatus(status,{type:'run.started',payload:{model:'fake'}});expect(runStatusLine(status)).not.toContain('🖥');
 });
 it('reads model names from ids',()=>{
  expect(modelLabel('claude-opus-4-5-20251101')).toBe('Opus 4.5');
  expect(modelLabel('claude-3-5-sonnet-latest')).toBe('Sonnet 3.5');
  expect(modelLabel('gpt-5.2')).toBe('GPT-5.2');
  expect(modelLabel('gemini-2.5-pro')).toBe('Gemini 2.5 Pro');
 });
 it('shows model, effort, turns, quota with reset time and the weekly window',()=>{
  const run=fold(['run.started',{model:'claude-opus-4-5',effort:'high',connectionLabel:'work@example.com'}],['run.usage',{turns:47,totalTokens:5000}]);
  const text=line(run,{usages:usages(),turnLimit:{turns:100,unlimited:true}});
  expect(text).toBe('🧠 Opus 4.5 · effort high · 턴 47/∞ · 쿼터 5h 62% 남음 (리셋 '+resetClock(reset)+') · 주간 81%');
  expect(text).not.toContain('example.com');
  expect(resetClock(reset)).toMatch(/^\d\d:\d\d$/);
 });
 it('shows the turn limit when there is one, and leaves what is unknown out',()=>{
  const run=fold(['run.started',{model:'claude-opus-4-5'}],['run.usage',{turns:7,totalTokens:1_200_000}]);
  expect(line(run,{turnLimit:{turns:100,unlimited:false}})).toBe('🧠 Opus 4.5 · 턴 7/100 · 토큰 1.2M');
  expect(line(run)).toBe('🧠 Opus 4.5 · 턴 7 · 토큰 1.2M');
  expect(line(fold(['run.queued',{}]))).toBe('');
  // An account the overview does not know (an API key) has no quota: tokens instead.
  expect(line(fold(['run.started',{model:'gpt-5.2',connectionLabel:'key'}],['run.usage',{turns:1,totalTokens:900}]),{usages:usages()})).toBe('🧠 GPT-5.2 · 턴 1 · 토큰 900');
 });
 it('says which model stands in after a failover, and ignores a plain account switch',()=>{
  const run=fold(['run.started',{model:'claude-opus-4-5',effort:'high'}],['run.failover',{from:{model:'claude-opus-4-5',name:'Claude Opus 5.5'},to:{model:'gpt-6.2',name:'GPT-6.2'},model:'gpt-6.2',kind:'quota',text:'x'}]);
  expect(line(run)).toBe('🧠 GPT-6.2 (⚠️ Opus 5.5 대신) · effort high');
  const same=fold(['run.started',{model:'claude-opus-4-5'}],['run.failover',{kind:'quota',change:'account',model:'claude-opus-4-5',text:'다른 계정'}]);
  expect(line(same)).toBe('🧠 Opus 4.5');
 });
 it('adds the line under the live view and the model to a child line',()=>{
  const run=fold(['run.started',{model:'claude-opus-4-5',effort:'high'}]);
  run.startedAt=at;
  const view=renderLive(run,[],{now:at,context:{turnLimit:{turns:100,unlimited:true}}});
  expect(view.split('\n').at(-1)).toBe('-# 🧠 Opus 4.5 · effort high · 턴 0/∞');
  expect(view).toContain('-# ⚡ 진행 중');
  const child=fold(['run.started',{model:'claude-sonnet-4-5'}]);child.state='running';
  expect(childLine({fold:child,index:1,threadId:null,title:'npm 패키지 확인'})).toBe('🧵 #1 npm 패키지 확인 · Sonnet 4.5 · ⚡ 진행 중');
  expect(childLine({fold:child,index:1,threadId:'9'})).toBe('🧵 <#9> · Sonnet 4.5 · ⚡ 진행 중');
  expect(renderLive(run,[{fold:child,index:1,threadId:null,title:'npm'}],{now:at}).length).toBeLessThan(2000);
 });
 it('beside the web composer leaves out the model and the effort it already shows, but keeps a stand-in model',()=>{
  const status=newRunStatus();
  applyRunStatus(status,{type:'run.started',payload:{model:'claude-opus-5-5',effort:'medium'}});
  applyRunStatus(status,{type:'run.usage',payload:{inputTokens:5_000_000,outputTokens:600_000}});
  const web=runStatusLine(status,{now:at,turnLimit:{turns:150,unlimited:true}},{besideComposer:true});
  expect(web).not.toMatch(/Opus|effort|🧠/);
  expect(web).toMatch(/^턴 \d+\/∞/);
  expect(runStatusLine(status,{now:at,turnLimit:{turns:150,unlimited:true}})).toMatch(/^🧠 .*Opus.*effort medium/);
 });
});
