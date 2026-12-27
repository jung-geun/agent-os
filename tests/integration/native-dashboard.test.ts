import {createHash,randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeDashboard} from '@agent-os/contracts/native-dashboard';
import type {NativeEvent,NativeRun,NativeSession} from '@agent-os/contracts/native-agent';
import {NativeDashboardService,doingLine} from '../../apps/control/src/native-dashboard.ts';
import {exportConversation,exportTrajectory,trajectorySteps} from '../../apps/control/src/native-export.ts';
import {newNotices,noticeMap,shouldNotify} from '../../apps/web/src/notification-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

const minute=60_000,now=Date.parse('2026-03-10T12:00:00.000Z'),kst=-540,iso=(at:number)=>new Date(at).toISOString();

describe('dashboard data',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await f.close();},60000);
 const session=async(title:string,channel:'console'|'discord'='console',ref:string|null=null,parent:string|null=null)=>{
  const id=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,external_ref,parent_session_id) VALUES(${id},${title},${channel},${ref},${parent})`;
  return id;
 };
 const run=async(sessionId:string,state:string,created:number,extra:{role?:string;parent?:string;finished?:number;error?:string}={})=>{
  const id=randomUUID(),prompt='요청 '+id;
  await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,error_message,created_at,started_at,finished_at)
   VALUES(${id},${sessionId},${extra.parent??null},${extra.role??'main'},${prompt},${createHash('sha256').update(prompt).digest('hex')},${state},${extra.error??null},${iso(created)},${state==='queued'?null:iso(created)},${extra.finished===undefined?null:iso(extra.finished)})`;
  return id;
 };
 const event=(sessionId:string,runId:string,type:string,payload:unknown,at:number)=>f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(${sessionId},${runId},${type},${f.db.sql.json(payload as never)},${iso(at)})`;

 it('counts runs that ended in the last 24 hours, also before midnight',async()=>{
  const id=await session('자정 전');
  await run(id,'succeeded',now-24*60*minute,{finished:now-23*60*minute});
  await run(id,'failed',now-26*60*minute,{finished:now-25*60*minute,error:'하루 전 오류'});
  const data=NativeDashboard.parse(await new NativeDashboardService({db:f.db,now:()=>now}).read({tzOffset:kst,page:0}));
  expect(data.today).toEqual({finished:1,failed:0});expect(data.channels.web).toMatchObject({finished:1,failed:0});
 });
 it('summarises work in progress, the last 24 hours, questions, errors and channels',async()=>{
  const web=await session('릴리스 준비'),webRun=await run(web,'running',now-10*minute);
  await event(web,webRun,'tool.start',{toolCallId:'1',name:'exec',input:{command:'npm test'}},now-minute);
  const sub=await session('하위 작업','console',null,web),subRun=await run(sub,'running',now-4*minute,{role:'task',parent:webRun});
  await event(sub,subRun,'tool.start',{toolCallId:'2',name:'read_file',input:{path:'/tmp/a.ts'}},now-minute);
  const tg=await session('텔레그램','discord','telegram:9');
  await run(tg,'failed',now-90*minute,{finished:now-80*minute,error:'모델 오류'});
  await run(tg,'succeeded',now-60*minute,{finished:now-50*minute});
  const asking=await session('질문 있는 대화'),askRun=await run(asking,'succeeded',now-40*minute,{finished:now-39*minute});
  await event(asking,askRun,'run.finished',{state:'succeeded',question:'어느 쪽으로 할까요?'},now-39*minute);
  // Answered (a newer run exists): not waiting any more.
  const answered=await session('답한 대화'),first=await run(answered,'succeeded',now-30*minute,{finished:now-29*minute});
  await event(answered,first,'run.finished',{state:'succeeded',question:'이미 답함'},now-29*minute);
  await run(answered,'succeeded',now-20*minute,{finished:now-19*minute});
  // Ended 29 hours ago: outside the last 24 hours.
  await run(await session('어제'),'failed',now-30*60*minute,{finished:now-29*60*minute,error:'어제 오류'});
  const data=NativeDashboard.parse(await new NativeDashboardService({db:f.db,now:()=>now}).read({tzOffset:kst}));
  expect(data.running.sessions).toMatchObject([{title:'릴리스 준비',channel:'web',state:'running',doing:'명령 실행: npm test'}]);
  expect(data.running.subagents).toMatchObject([{title:'하위 작업',role:'task',doing:'파일 읽기: /tmp/a.ts',parentSessionId:web}]);
  expect(data.today).toEqual({finished:5,failed:1});
  expect(data.questions).toMatchObject([{title:'질문 있는 대화',question:'어느 쪽으로 할까요?'}]);
  expect(data.errors.length).toBeLessThanOrEqual(5);
  expect(data.errors[0]).toMatchObject({title:'텔레그램',channel:'telegram',message:'모델 오류'});
  expect(data.channels.telegram).toMatchObject({finished:2,failed:1,active:0});
  expect(data.channels.web).toMatchObject({active:1});
  expect(data.recent.every(item=>now-Date.parse(item.at)<=30*minute)).toBe(true);
  expect(data.recent).toHaveLength(2);
 },60000);
 it('describes a step in one line',()=>{
  expect(doingLine('tool.start',{name:'exec',input:{command:'ls  -la\n/tmp'}})).toBe('명령 실행: ls -la /tmp');
  expect(doingLine('tool.result',{name:'exec',isError:true})).toBe('명령 실행 실패');
  expect(doingLine('message.final',{text:'x'})).toBe('답변 작성함');
  expect(doingLine(null,{})).toBeNull();
 });
});

describe('trajectory export',()=>{
 const id=()=>randomUUID(),sid=id(),main=id(),child=id(),csid=id();
 const session:NativeSession={id:sid,title:'궤적',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:iso(now),updatedAt:iso(now)};
 const runBase={errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:1,startedAt:null,finishedAt:null,finalText:null,attachments:[]};
 const runs:NativeRun[]=[
  {...runBase,id:main,sessionId:sid,parentRunId:null,role:'main',prompt:'점검해줘 token=sk-fake0abcdefghijklmnopqrstuvwxyz1234',state:'succeeded',createdAt:iso(now)},
  {...runBase,id:child,sessionId:csid,parentRunId:main,role:'task',prompt:'하위 조사',state:'succeeded',createdAt:iso(now+2000)},
 ];
 let seq=0;
 const ev=(runId:string,sessionId:string,type:NativeEvent['type'],payload:Record<string,unknown>,at:number,role:'main'|'task'='main'):NativeEvent=>({seq:++seq,sessionId,runId,parentRunId:role==='main'?null:main,role,type,payload,at:iso(at)});
 const events=[
  ev(main,sid,'message.thinking',{text:'생각 중'},now+100),
  ev(main,sid,'message.thinking',{text:' 계속',final:true},now+150),
  ev(main,sid,'tool.start',{toolCallId:'a',name:'exec',input:{command:'ls',apiKey:'supersecretvalue'}},now+200),
  ev(main,sid,'tool.result',{toolCallId:'a',name:'exec',isError:false,summary:'file1\nfile2'},now+300),
  ev(child,csid,'tool.start',{toolCallId:'b',name:'browser',input:{url:'https://example.com'}},now+2100,'task'),
  ev(child,csid,'tool.result',{toolCallId:'b',name:'browser',isError:true,summary:'timeout'},now+2200,'task'),
  ev(main,sid,'run.usage',{contextTokens:10,contextWindow:100,totalTokens:1234,turns:1},now+3000),
  ev(main,sid,'message.final',{text:'끝났습니다'},now+3100),
 ];
 it('writes one JSON object per step, with sub-agent steps in time order and secrets masked',async()=>{
  const lines=exportTrajectory({session,runs,events}).trimEnd().split('\n').map(line=>JSON.parse(line));
  expect(lines.map(line=>[line.step,line.role,line.type,line.name??null])).toEqual([
   [1,'user','message',null],[2,'assistant','thinking',null],[3,'assistant','tool_call','exec'],[4,'tool','tool_result','exec'],
   [5,'user','message',null],[6,'assistant','tool_call','browser'],[7,'tool','tool_result','browser'],[8,'assistant','message',null],
  ]);
  expect(lines[1].result).toBe('생각 중 계속');
  expect(lines[2].args).toMatchObject({command:'ls',apiKey:'***'});
  expect(JSON.stringify(lines)).not.toContain('supersecretvalue');
  expect(lines[0].result).not.toContain('sk-fake0abcdefghijklmnopqrstuvwxyz1234');
  expect(lines[6]).toMatchObject({isError:true,result:'timeout',agent:'task',parentRunId:main});
  expect(lines[7]).toMatchObject({tokens:1234,result:'끝났습니다',ts:iso(now+3100)});
  expect(trajectorySteps({session,runs,events})).toHaveLength(8);
  const file=await exportConversation({session,runs,events},'trajectory');
  expect(file.contentType).toContain('ndjson');
  expect(file.filename).toMatch(/\.trajectory\.jsonl$/);
 });
});

describe('notification conditions',()=>{
 const dashboard=(over:Record<string,unknown>)=>NativeDashboard.parse({generatedAt:iso(now),since:iso(now),running:{sessions:[],subagents:[]},today:{finished:0,failed:0},questions:[],errors:[],recent:[],
  channels:{web:{active:0,finished:0,failed:0,lastAt:null},discord:{active:0,finished:0,failed:0,lastAt:null},telegram:{active:0,finished:0,failed:0,lastAt:null},slack:{active:0,finished:0,failed:0,lastAt:null}},...over});
 const sessionId=randomUUID();
 it('shows only when enabled, permitted and the tab is hidden',()=>{
  expect(shouldNotify({enabled:true,permission:'granted',hidden:true})).toBe(true);
  expect(shouldNotify({enabled:false,permission:'granted',hidden:true})).toBe(false);
  expect(shouldNotify({enabled:true,permission:'granted',hidden:false})).toBe(false);
  expect(shouldNotify({enabled:true,permission:'denied',hidden:true})).toBe(false);
  expect(shouldNotify({enabled:true,permission:'default',hidden:true})).toBe(false);
  expect(shouldNotify({enabled:true,permission:'unsupported',hidden:true})).toBe(false);
 });
 it('notifies about new endings, questions and approvals once, never on the first reading',()=>{
  const ended=(runId:string,state:'succeeded'|'failed'|'cancelled')=>({runId,sessionId,title:'작업',channel:'web',state,at:iso(now)});
  const first=noticeMap(dashboard({recent:[ended('r1','succeeded')]}),[],[]);
  expect(newNotices(null,first)).toEqual([]);
  const approval={id:randomUUID(),runId:'x',sessionId,server:'github',tool:'create_issue',args:'{}',requestedAt:iso(now),expiresAt:iso(now),origin:{kind:'owner'},status:'pending'} as never;
  const second=noticeMap(dashboard({recent:[ended('r1','succeeded'),ended('r2','failed'),ended('r3','cancelled'),ended('r4','succeeded')],questions:[{sessionId,runId:'r4',title:'작업',channel:'web',question:'어느 쪽?',at:iso(now)}]}),[approval],[{id:'u1',state:'pending',summary:'# 새 버전',version:'1.2.3'}]);
  const fresh=newNotices(first,second);
  expect(fresh.map(item=>item.kind).sort()).toEqual(['approval','failed','question','upgrade']);
  expect(fresh.find(item=>item.kind==='question')?.body).toBe('어느 쪽?');
  expect(newNotices(second,second)).toEqual([]);
 });
});
