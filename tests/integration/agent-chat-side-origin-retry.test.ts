import {describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRun,NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {attemptLabel,composerRoute,originDetails,originLabel,sideTag,toolLabel} from '../../apps/web/src/agent-chat-model.ts';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent,parseSessionDetail,retrySummary,type ConsoleHistory,type ToolStep} from '../../apps/web/src/task-console-model.ts';

const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',main='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',child='bbbbbbbb-0f3b-4f43-8f1d-6b2f0e6f9a02';
const at='2026-12-06T10:00:00.000Z';
let seq=0;
const event=(type:string,payload:Record<string,unknown>,runId=main):NativeEvent=>({seq:++seq,sessionId:session,runId,parentRunId:runId===child?main:null,role:runId===child?'coding':'main',type,payload,at} as NativeEvent);
const run=(patch:Partial<NativeRun>={}):NativeRun=>({id:main,sessionId:session,parentRunId:null,role:'main',prompt:'지시',state:'running',finalText:null,errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:0,createdAt:at,startedAt:at,finishedAt:null,attachments:[],...patch});
const detail=(runs:NativeRun[],events:unknown[]):NativeSessionDetail=>({session:{id:session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at,updatedAt:at},runs,events,lastSeq:seq,truncated:false} as NativeSessionDetail);
const childRun=run({id:child,parentRunId:main,role:'coding'});
const apply=(history:ConsoleHistory|null,...events:NativeEvent[])=>events.reduce((state,next)=>{
 const parsed=ConsoleEvent.safeParse(next);
 return parsed.success?consoleHistoryReducer(state,{type:'event',event:parsed.data}):state;
},history);

describe('run.retry in the console model',()=>{
 it('folds a retry into the child run as a done step and keeps what the run works with for its card',()=>{
  seq=0;
  const history=apply(consoleHistoryReducer(null,{type:'snapshot',detail:detail([run(),childRun],[])}),
   event('run.started',{model:'claude-haiku-5',effort:'medium',tier:'light',connectionLabel:'개인 계정'},child),
   event('message.delta',{text:'반쯤 쓴 답'},child),
   event('run.retry',{attempt:2,of:3,reason:'x'.repeat(400),model:'Claude Sonnet 5.5',effort:'high',tier:'standard'},child),
  )!;
  const [root]=buildRunTree(history),[sub]=root!.children;
  const step=sub!.timeline.at(-1) as ToolStep;
  expect(step).toMatchObject({kind:'tool',name:'run_retry',state:'done',durationMs:null});
  expect(step.summary).toMatch(/^🔁 재시도 2\/3 · Claude Sonnet 5\.5 · effort high · standard · 이전 시도 실패: x+…$/);
  expect(step.summary!.split('이전 시도 실패: ')[1]).toHaveLength(200);
  expect(toolLabel(step).verb).toBe('재시도');
  // The failed attempt's half-written reply is not carried into the new attempt.
  expect(sub!.streaming).toBe('');
  expect(sub!.attempt).toEqual({model:'Claude Sonnet 5.5',effort:'high',tier:'standard',attempt:2,of:3});
  expect(attemptLabel(sub!.attempt)).toBe('Claude Sonnet 5.5 · high · standard · 시도 2/3');
  expect(root!.attempt).toBeUndefined();
 });
 it('shows the model, effort and tier a run started with',()=>{
  seq=0;
  const history=apply(consoleHistoryReducer(null,{type:'snapshot',detail:detail([run(),childRun],[])}),event('run.started',{model:'Sonnet 5.5',tier:'standard'},child))!;
  const sub=buildRunTree(history)[0]!.children[0]!;
  expect(attemptLabel(sub.attempt)).toBe('Sonnet 5.5 · standard');
  expect(history.runs.get(child)!.state).toBe('running');
 });
 it('is lenient with a malformed retry payload: the step stays, the bad fields are left out',()=>{
  seq=0;
  const snapshot=consoleHistoryReducer(null,{type:'snapshot',detail:detail([run(),childRun],[])});
  const bad=event('run.retry',{attempt:'two',of:-1,reason:42,model:null},child);
  expect(ConsoleEvent.safeParse(bad).success).toBe(true);
  const history=apply(snapshot,bad)!;
  const step=buildRunTree(history)[0]!.children[0]!.timeline[0] as ToolStep;
  expect(step.summary).toBe('🔁 재시도');
  expect(retrySummary({attempt:3,reason:'  시간 초과  '})).toBe('🔁 재시도 3 · 이전 시도 실패: 시간 초과');
 });
 it('skips an event type it does not know, in the stream and in a snapshot, without breaking either',()=>{
  seq=0;
  const unknown={...event('message.final',{text:'x'}),type:'run.teleported',payload:{where:'mars'}};
  expect(ConsoleEvent.safeParse(unknown).success).toBe(false);
  const started=event('run.started',{model:'m'}),final=event('message.final',{text:'답'});
  const parsed=parseSessionDetail(detail([run()],[started,unknown,final]));
  expect(parsed.events.map(item=>item.type)).toEqual(['run.started','message.final']);
  const history=consoleHistoryReducer(null,{type:'snapshot',detail:parsed})!;
  expect(buildRunTree(history)[0]!.timeline.map(step=>step.kind)).toEqual(['text']);
  // The stream path: an unparsable frame is dropped and the next one still applies.
  const after=apply(history,unknown as NativeEvent,event('message.final',{text:'둘째'}));
  expect(after!.events).toHaveLength(3);
 });
});

describe('session origin label',()=>{
 it('names a DM by the person',()=>{
  expect(originLabel({kind:'dm',channelId:'111122223333444455',userId:'999988887777666655',userName:'owner'})).toBe('Discord DM · owner');
  expect(originLabel({kind:'dm',channelId:'111122223333444455',userId:'999988887777666655'})).toBe('Discord DM · …666655');
 });
 it('names a server channel by server and channel, falling back to shortened ids',()=>{
  expect(originLabel({kind:'guild',channelId:'50000002',channelName:'agent',guildId:'31313131',guildName:'내 서버',userName:'kat'})).toBe('Discord · 내 서버 #agent');
  expect(originLabel({kind:'guild',channelId:'123456789012345678',guildId:'876543210987654321'})).toBe('Discord · …654321 #…345678');
 });
 it('says plain Discord when the origin is missing',()=>{
  expect(originLabel(undefined)).toBe('Discord');
  expect(originLabel(null)).toBe('Discord');
 });
 it('gives every detail for the tooltip',()=>{
  expect(originDetails({kind:'guild',channelId:'50000002',channelName:'agent',guildId:'31313131',guildName:'내 서버',userId:'77777',userName:'kat'}).split('\n'))
   .toEqual(['Discord 서버 채널','서버: 내 서버 (31313131)','채널: #agent (50000002)','마지막 작성자: kat (77777)']);
  expect(originDetails({kind:'dm',channelId:'5',userName:'kat'}).split('\n')).toEqual(['Discord DM','채널: (5)','상대: kat']);
 });
});

describe('composer routing of side commands',()=>{
 it('asks side commands beside the conversation',()=>{
  for(const draft of ['/usage','/help','  /btw 지금 몇 시야?  ','/model','/effort','/fast'])expect(composerRoute(draft)).toBe('side');
 });
 it('keeps commands that change something, and ordinary messages, in the conversation',()=>{
  // A setting changed with a value is a side command too (owner, 2026-12-18): answered beside, never kept as a chat message.
  for(const draft of ['/model gpt-6.1','/effort high','/fast on','/mode full 8h','/preset 계획','/style concise'])expect(composerRoute(draft)).toBe('side');
  for(const draft of ['/clear','/btw','/compact'])expect(composerRoute(draft)).toBe('command');
  for(const draft of ['디스크 확인해줘','/etc/hosts 열어줘','/usage 많이 썼어?','/clear the npm cache'])expect(composerRoute(draft)).toBe('chat');
  expect(composerRoute('   ')).toBe('empty');
 });
 it('tags side commands in the suggestion list',()=>{
  expect(sideTag('btw')).toBe('always');
  expect(sideTag('usage')).toBe('always');
  expect(sideTag('help')).toBe('always');
  expect(sideTag('model')).toBe('read');
  expect(sideTag('clear')).toBeNull();
 });
});
