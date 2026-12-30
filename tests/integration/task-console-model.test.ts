import {foldRewound} from '../../apps/web/src/agent-chat-branch-model.ts';
import {describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRun,NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {chatItems,pendingQuestion} from '../../apps/web/src/agent-chat-model.ts';
import {asyncSummary} from '../../apps/web/src/agent-chat-message.tsx';
import {buildRunTree,consoleHistoryReducer,contextUsage,ConsoleEvent,foldQuietWakes,isBusy,maxConsoleEvents,needsSnapshot,sessionTitle,unreadRunsKey,type ConsoleHistory} from '../../apps/web/src/task-console-model.ts';

const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',main='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',child='bbbbbbbb-0f3b-4f43-8f1d-6b2f0e6f9a02';
const at='2026-12-06T10:00:00.000Z';
let seq=0;
const event=(type:NativeEvent['type'],payload:Record<string,unknown>,runId=main,sequence=++seq):NativeEvent=>({seq:sequence,sessionId:session,runId,parentRunId:runId===child?main:null,role:runId===child?'coding':'main',type,payload,at});
const run=(patch:Partial<NativeRun>={}):NativeRun=>({id:main,sessionId:session,parentRunId:null,role:'main',prompt:'지시',state:'running',finalText:null,errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:0,createdAt:at,startedAt:at,finishedAt:null,attachments:[],...patch});
const detail=(runs:NativeRun[],events:NativeEvent[],extra:Partial<NativeSessionDetail>={}):NativeSessionDetail=>({session:{id:session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at,updatedAt:at},runs,events,lastSeq:events.at(-1)?.seq??0,truncated:false,...extra});
const apply=(history:ConsoleHistory|null,...events:NativeEvent[])=>events.reduce((state,next)=>{const parsed=ConsoleEvent.parse(next);return consoleHistoryReducer(state,{type:'event',event:parsed});},history);
const start=(runs:NativeRun[]=[run()])=>consoleHistoryReducer(null,{type:'snapshot',detail:detail(runs,[])})!;
const finished=(state:string,extra:Record<string,unknown>={})=>({state,totalTokens:3,turns:1,...extra});

describe('task console history model',()=>{
 it('tarsus-quiet: groups only consecutive silent wake completions, keeping their journal views',()=>{
  const second='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a12',normal='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a13',last='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a14';
  const h=apply(start([run({wake:{kind:'monitor'},quiet:false}),run({id:second,wake:{kind:'job'},state:'succeeded',finalText:''}),run({id:normal,state:'succeeded'}),run({id:last,wake:{kind:'notice'},state:'succeeded',finalText:''})]),
   event('tool.start',{toolCallId:'a',name:'exec',input:{}}),event('tool.result',{toolCallId:'a',name:'exec',isError:false,durationMs:1,summary:'recorded output'}),event('run.finished',finished('succeeded',{quiet:true})))!;
  const roots=buildRunTree(h),groups=foldQuietWakes(foldRewound(roots));
  expect(groups.map(group=>group.kind)).toEqual(['quiet','turn','quiet']);
  expect(groups[0]).toMatchObject({views:[{run:{id:main,finalText:'',quiet:true}},{run:{id:second}}]});
  expect(roots[0]?.timeline.some(step=>step.kind==='text')).toBe(false);
  expect(JSON.stringify(roots[0]?.timeline)).toContain('recorded output');
 });
 it('tarsus-history: older pages and recent refetches keep a racing live finish exactly once',()=>{
  const newest='eeeeeeee-0f3b-4f43-8f1d-6b2f0e6f9a05';
  const recent={...detail([run({id:newest,createdAt:'2026-12-07T10:00:00.000Z'})],[],{lastSeq:20}),before:'older'};
  const earlier=event('run.started',{model:'m'},main,10),done=event('run.finished',finished('succeeded'),main,21);
  const first=consoleHistoryReducer(null,{type:'snapshot',detail:recent})!;
  const live=apply(first,done)!;
  const older={...detail([run({state:'running',prompt:'Earlier prompt'})],[earlier],{lastSeq:20}),before:null};
  const loaded=consoleHistoryReducer(live,{type:'older',requested:'older',detail:older})!;
  expect(loaded.runs.get(main)).toMatchObject({state:'succeeded',prompt:'Earlier prompt'});
  const refreshed=consoleHistoryReducer(loaded,{type:'snapshot',detail:{...recent,lastSeq:30}})!;
  expect(refreshed.page?.before).toBeNull();
  expect(buildRunTree(refreshed).map(view=>view.run.id)).toEqual([main,newest]);
  expect(apply(refreshed,done)?.events.map(item=>item.seq)).toEqual([10,21]);
  expect(consoleHistoryReducer(refreshed,{type:'older',requested:'older',detail:older})).toBe(refreshed);
 });
 it('ignores duplicate and older events so a replay or a racing snapshot cannot move the view backwards',()=>{
  seq=0;
  const started=event('run.started',{model:'m'}),delta=event('message.delta',{text:'안'}),done=event('run.finished',finished('succeeded'));
  let history=apply(start([run({state:'queued'})]),started,delta,done);
  expect(history!.lastSeq).toBe(3);
  expect(history!.runs.get(main)!.state).toBe('succeeded');
  const events=history!.events.length;
  history=apply(history,started,delta,done);
  expect(history!.events).toHaveLength(events);
  // A snapshot that was read before the last event does not replace newer state.
  const stale=consoleHistoryReducer(history,{type:'snapshot',detail:detail([run({state:'running'})],[started],{lastSeq:1})});
  expect(stale).toBe(history);
  const fresh=consoleHistoryReducer(history,{type:'snapshot',detail:detail([run({state:'succeeded'})],[started,delta,done])});
  expect(fresh!.lastSeq).toBe(3);
 });
 it('shows a message the owner sent while the run worked in order among its steps, and accepts a retitled conversation',()=>{
  seq=0;
  const started=event('run.started',{model:'m'}),before=event('tool.start',{toolCallId:'a',name:'exec',input:{command:'ls'}}),steered=event('run.steered',{text:'중간에 보낸 지시',key:'k',hash:'h'}),after=event('tool.start',{toolCallId:'b',name:'exec',input:{command:'pwd'}}),titled=event('session.titled',{title:'새 제목'});
  const history=apply(start(),started,before,steered,after,titled);
  const [view]=buildRunTree(history!);
  expect(view!.timeline.map(step=>step.kind+':'+('text' in step?step.text:'name' in step?step.name:''))).toEqual(['tool:exec','owner:중간에 보낸 지시','tool:exec']);
  expect(ConsoleEvent.safeParse(titled).success).toBe(true);
 });
 it('shows a context compaction as a notice where it happened, with the richer record when there is one, and drops one whose numbers are malformed',()=>{
  seq=0;
  // An older record (four counts only) still reads.
  const started=event('run.started',{model:'m'}),compacted=event('run.compacted',{summarizedMessages:12,contextBefore:92000,contextAfter:31000,contextWindow:200000});
  const tool=event('tool.start',{toolCallId:'a',name:'exec',input:{command:'ls'}});
  const rich=event('run.compacted',{summarizedMessages:84,contextBefore:142000,contextAfter:38000,contextWindow:200000,trigger:'manual',at:'2026-12-06T06:12:00.000Z',savedPercent:73.2,model:'claude-haiku-5-5',modelName:'Haiku 5.5',durationMs:3100,cost:'잘못된 값',summaryExcerpt:'요약 앞부분'});
  const failed=event('run.compaction_failed',{trigger:'auto',reason:'컨텍스트 요약 요청이 실패했습니다.'});
  const history=apply(start(),started,compacted,tool,rich,failed);
  const [view]=buildRunTree(history!);
  expect(view!.timeline[0]).toEqual({kind:'compaction',id:'compact-'+compacted.seq,at,record:{summarizedMessages:12,contextBefore:92000,contextAfter:31000,contextWindow:200000}});
  expect(view!.timeline.map(step=>step.kind)).toEqual(['compaction','tool','compaction','compaction']);
  // A malformed optional field is left out; the rest of the record is kept.
  expect(view!.timeline[2]).toMatchObject({kind:'compaction',at:'2026-12-06T06:12:00.000Z',record:{trigger:'manual',modelName:'Haiku 5.5',durationMs:3100,summaryExcerpt:'요약 앞부분'}});
  expect((view!.timeline[2] as {record:{cost?:number}}).record.cost).toBeUndefined();
  expect(view!.timeline[3]).toMatchObject({kind:'compaction',failure:{trigger:'auto',reason:'컨텍스트 요약 요청이 실패했습니다.'}});
  expect(ConsoleEvent.safeParse(event('run.compacted',{summarizedMessages:'많이'})).success).toBe(false);
 });
 it('follows a child agent recorded in a sub-session from its main session, and nothing unrelated',()=>{
  seq=0;
  const sub='cccccccc-0f3b-4f43-8f1d-6b2f0e6f9a03',other='dddddddd-0f3b-4f43-8f1d-6b2f0e6f9a04';
  const inSub=(type:NativeEvent['type'],payload:Record<string,unknown>):NativeEvent=>({...event(type,payload,child),sessionId:sub});
  // Snapshot: the main session's detail carries the child's run and events from its sub-session.
  const childRow=run({id:child,sessionId:sub,parentRunId:main,role:'coding',prompt:'하위 작업'});
  const started=inSub('run.started',{model:'m'});
  let history=consoleHistoryReducer(null,{type:'snapshot',detail:detail([run(),childRow],[started])})!;
  expect(history.events).toHaveLength(1);
  // Live: a new child's first step is accepted because its parent run is known; another session's run is not.
  history=apply(history,inSub('message.final',{text:'끝'}),{...event('message.final',{text:'남의 세션'},other),sessionId:sub,parentRunId:null})!;
  expect(history.events.map(item=>item.runId)).toEqual([child,child]);
  expect(buildRunTree(history)[0]!.children[0]!.timeline).toMatchObject([{kind:'text',text:'끝'}]);
 });
 it('asks for the prompts again when another run joins the ones still missing it',()=>{
  seq=0;
  const second='eeeeeeee-0f3b-4f43-8f1d-6b2f0e6f9a05';
  let history=apply(start(),event('run.started',{model:'m'},child));
  const first=unreadRunsKey(history);
  expect(first).toBe(child);
  history=apply(history,{...event('run.started',{model:'m'},second),parentRunId:main,role:'task'});
  expect(unreadRunsKey(history)).not.toBe(first);
  expect(unreadRunsKey(start())).toBe('');
 });
 it('fills in the prompt of a run the stream announced even when the snapshot is older than the stream',()=>{
  seq=0;
  let history=apply(start(),event('run.started',{model:'m'},child),event('message.delta',{text:'진행'},child));
  expect(needsSnapshot(history)).toBe(true);
  const childRow=run({id:child,parentRunId:main,role:'coding',prompt:'스크립트를 작성해줘',state:'queued'});
  // Read before the last two events, so the stream is ahead of it.
  const older=consoleHistoryReducer(history,{type:'snapshot',detail:detail([run(),childRow],[],{lastSeq:1})})!;
  expect(needsSnapshot(older)).toBe(false);
  expect(older.runs.get(child)).toMatchObject({prompt:'스크립트를 작성해줘',state:'running',role:'coding'});
  expect(older.lastSeq).toBe(history!.lastSeq);
  expect(older.events).toBe(history!.events);
  history=older;
  // Nothing missing: an older snapshot changes nothing at all.
  expect(consoleHistoryReducer(history,{type:'snapshot',detail:detail([run(),childRow],[],{lastSeq:1})})).toBe(history);
 });
 it('never reopens a terminal run and ignores events from another session',()=>{
  seq=0;
  const history=apply(start(),event('run.finished',finished('failed',{errorCode:'billing',errorMessage:'credit_balance_exhausted'})),event('run.started',{model:'m'}),event('message.final',{text:'늦은 응답'}));
  expect(history!.runs.get(main)).toMatchObject({state:'failed',errorCode:'billing',errorMessage:'credit_balance_exhausted',finalText:null});
  const foreign:NativeEvent={...event('run.started',{model:'m'}),sessionId:'9f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a99'};
  expect(apply(history,foreign)).toEqual(history);
  expect(isBusy(history)).toBe(false);
 });
 it('drops events whose payload does not match their type instead of rendering them',()=>{
  seq=0;
  expect(ConsoleEvent.safeParse(event('tool.result',{toolCallId:'t',name:'exec'})).success).toBe(false);
  expect(ConsoleEvent.safeParse(event('run.finished',finished('running'))).success).toBe(false);
  expect(ConsoleEvent.safeParse(event('message.delta',{text:'ok'})).success).toBe(true);
 });
 it('shows streamed text until the final message replaces it, and keeps text and tools in order across turns',()=>{
  seq=0;
  let history=apply(start(),event('message.delta',{text:'먼저 '}),event('message.delta',{text:'확인할게요'}));
  let [view]=buildRunTree(history!);
  expect(view!.streaming).toBe('먼저 확인할게요');
  history=apply(history,event('message.final',{text:'먼저 확인할게요'}),event('tool.start',{toolCallId:'t1',name:'exec',input:{command:'ls'}}),event('tool.result',{toolCallId:'t1',name:'exec',isError:false,durationMs:12,summary:'a.txt'}),event('message.delta',{text:'결과: '}));
  [view]=buildRunTree(history!);
  expect(view!.timeline.map(step=>step.kind)).toEqual(['text','tool']);
  expect(view!.timeline[1]).toMatchObject({name:'exec',state:'done',summary:'a.txt',input:{command:'ls'},durationMs:12});
  expect(view!.streaming).toBe('결과: ');
  history=apply(history,event('message.final',{text:'결과: a.txt'}),event('run.finished',finished('succeeded')));
  [view]=buildRunTree(history!);
  expect(view!.streaming).toBe('');
  expect(view!.timeline.map(step=>step.kind)).toEqual(['text','tool','text']);
 });
 it('pairs tool results with their start, accepts a result without a start, and marks failures',()=>{
  seq=0;
  const history=apply(start(),event('tool.start',{toolCallId:'a',name:'browser',input:{action:'open'}}),event('tool.result',{toolCallId:'b',name:'exec',isError:true,durationMs:null,summary:'exit code 1'}),event('tool.result',{toolCallId:'a',name:'browser',isError:false,durationMs:5,summary:'ok'}));
  const [view]=buildRunTree(history!);
  expect(view!.timeline).toHaveLength(2);
  expect(view!.timeline[0]).toMatchObject({id:'a',state:'done',input:{action:'open'}});
  expect(view!.timeline[1]).toMatchObject({id:'b',state:'failed',summary:'exit code 1'});
 });
 it('nests child agents under the run that started them and keeps their own steps',()=>{
  seq=0;
  const runs=[run(),run({id:child,parentRunId:main,role:'coding',prompt:'파일 만들기'})];
  const history=apply(start(runs),event('tool.start',{toolCallId:'s',name:'spawn_agent',input:{role:'coding'}}),event('tool.start',{toolCallId:'w',name:'write_file',input:{path:'a'}},child),event('message.final',{text:'자식 결과'},child),event('run.finished',finished('succeeded'),child));
  const roots=buildRunTree(history!);
  expect(roots).toHaveLength(1);
  expect(roots[0]!.children).toHaveLength(1);
  expect(roots[0]!.children[0]!.run).toMatchObject({role:'coding',state:'succeeded',finalText:'자식 결과'});
  expect(roots[0]!.children[0]!.timeline.map(step=>step.kind)).toEqual(['tool','text']);
  expect(roots[0]!.timeline.map(step=>step.kind)).toEqual(['tool']);
  // The main run is still running: the child finishing does not finish it.
  expect(isBusy(history)).toBe(true);
 });
 it('keeps the final answer from the run row even when its event was trimmed, without duplicating it',()=>{
  seq=0;
  const trimmed=consoleHistoryReducer(null,{type:'snapshot',detail:detail([run({state:'succeeded',finalText:'최종 답'})],[])})!;
  expect(buildRunTree(trimmed)[0]!.timeline).toEqual([{kind:'text',id:'final-'+main,text:'최종 답'}]);
  const complete=apply(consoleHistoryReducer(null,{type:'snapshot',detail:detail([run({state:'running'})],[])}),event('message.final',{text:'최종 답'}));
  expect(buildRunTree(complete!)[0]!.timeline).toHaveLength(1);
 });
 it('reports runs known only from events so the prompt can be read from the server',()=>{
  seq=0;
  const history=apply(start([]),event('run.queued',{position:0}));
  expect(needsSnapshot(history)).toBe(true);
  expect(isBusy(history)).toBe(true);
  const filled=consoleHistoryReducer(history,{type:'snapshot',detail:detail([run({state:'queued'})],[],{lastSeq:history!.lastSeq})});
  expect(needsSnapshot(filled)).toBe(false);
  expect(buildRunTree(filled!)[0]!.run.prompt).toBe('지시');
 });
 it('does not mark a run cancelled until the run.finished event says so',()=>{
  seq=0;
  const history=apply(start(),event('tool.start',{toolCallId:'t',name:'exec',input:{}}));
  expect(isBusy(history)).toBe(true);
  expect(apply(history,event('run.finished',finished('cancelled')))!.runs.get(main)!.state).toBe('cancelled');
 });
 it('bounds the retained events and says so',()=>{
  seq=0;
  let history:ConsoleHistory|null=start();
  for(let index=0;index<maxConsoleEvents+25;index++)history=apply(history,event('message.delta',{text:'x'}));
  expect(history!.events).toHaveLength(maxConsoleEvents);
  expect(history!.truncated).toBe(true);
  expect(history!.lastSeq).toBe(maxConsoleEvents+25);
 });
 it('titles a conversation from its first non-empty line',()=>{
  expect(sessionTitle('\n  첫 줄 지시  \n둘째')).toBe('첫 줄 지시');
  expect(sessionTitle('가'.repeat(80))).toHaveLength(60);
  expect(sessionTitle('   ')).toBe('새 대화');
 });
 it('keeps web sources reported with a tool result and drops only a malformed sources field',()=>{
  seq=0;
  const sources={page:{url:'https://example.com/',title:'Example'},links:[{url:'https://other.example/',title:'Other'}]};
  const history=apply(start(),
   event('tool.start',{toolCallId:'t1',name:'browser',input:{action:'snapshot'}}),
   event('tool.result',{toolCallId:'t1',name:'browser',isError:false,durationMs:5,summary:'url: https://example.com/',sources}),
   event('tool.start',{toolCallId:'t2',name:'browser',input:{action:'snapshot'}}),
   event('tool.result',{toolCallId:'t2',name:'browser',isError:false,durationMs:5,summary:'x',sources:{page:{url:''},links:'nope'}}));
  const [view]=buildRunTree(history!);
  expect(view!.timeline).toMatchObject([{kind:'tool',id:'t1',state:'done',sources},{kind:'tool',id:'t2',state:'done'}]);
  expect(view!.timeline[1]).not.toHaveProperty('sources');
 });
 it('keeps a question answerable after a reload, when the view is rebuilt from the session snapshot',()=>{
  seq=0;
  const question={question:'어떤 순서로 할까요?',kind:'single',options:[{label:'가'},{label:'나'}]};
  const events=[event('run.started',{model:'m'}),event('message.final',{text:'하나만 물어볼게요.'}),event('tool.start',{toolCallId:'q',name:'ask_user',input:question}),event('tool.result',{toolCallId:'q',name:'ask_user',isError:false,durationMs:1,summary:'shown'}),event('run.finished',finished('succeeded',{question:'어떤 순서로 할까요?'}))];
  const history=consoleHistoryReducer(null,{type:'snapshot',detail:detail([run({state:'succeeded',finalText:'하나만 물어볼게요.',finishedAt:at})],events)})!;
  const [view]=buildRunTree(history);
  expect(view!.timeline.map(step=>step.kind)).toEqual(['text','tool']);
  expect(pendingQuestion(view!)).toMatchObject({stepId:'q',question:{question:'어떤 순서로 할까요?'}});
 });
 it('follows a question asked without waiting and background jobs, and shows the final answer with its waiting line in place of the last message',()=>{
  seq=0;
  const question={question:'어느 리전?',kind:'text'};
  const asked=[event('run.started',{model:'m'}),event('tool.start',{toolCallId:'q',name:'ask_user',input:question}),event('tool.result',{toolCallId:'q',name:'ask_user',isError:false,durationMs:1,summary:'Question q-aaaaaa is shown'}),event('run.question',{askId:'q-aaaaaa',state:'asked',toolCallId:'q',ask:question}),
   event('run.job',{jobId:'j-000001',tool:'web_search',label:'web_search "리전 가격"',toolCallId:'s',state:'running'}),event('message.final',{text:'조사 중입니다.'})];
  let history=apply(start(),...asked);
  let [view]=buildRunTree(history!);
  // The card also keeps its question (and, for a confirmation card, the call) so a reloaded page can draw it.
  expect(view!.asks).toMatchObject({q:{askId:'q-aaaaaa',state:'waiting'}});
  expect(view!.jobs).toMatchObject([{jobId:'j-000001',tool:'web_search',state:'running'}]);
  expect(asyncSummary(view!,false)).toBe('질문 대기 1 · 백그라운드 작업 1');
  // The card stays in the conversation (a step done), and pendingQuestion (the run-ending kind) does not claim it.
  expect(chatItems(view!.timeline).map(item=>item.kind)).toEqual(['ask','say']);
  history=apply(history,event('run.question',{askId:'q-aaaaaa',state:'refused'}),event('run.job',{jobId:'j-000001',tool:'web_search',label:'web_search "리전 가격"',toolCallId:'s',state:'succeeded',durationMs:1500,summary:'결과'}));
  [view]=buildRunTree(history!);
  expect(view!.asks!.q).toMatchObject({state:'waiting',refused:1});
  expect(view!.jobs![0]).toMatchObject({state:'succeeded',durationMs:1500,summary:'결과'});
  expect(asyncSummary(view!,false)).toBe('질문 대기 1');
  history=apply(history,event('run.finished',finished('succeeded')));
  history=consoleHistoryReducer(history,{type:'snapshot',detail:detail([run({state:'succeeded',finalText:'조사 중입니다.\n\n⏳ 답을 기다리는 질문 1개: "어느 리전?". 답하면 이어서 진행합니다.',finishedAt:at})],[...history!.events],{lastSeq:history!.lastSeq})})!;
  [view]=buildRunTree(history);
  const texts=view!.timeline.filter(step=>step.kind==='text');
  expect(texts).toHaveLength(1);
  expect(texts[0]).toMatchObject({text:expect.stringContaining('⏳ 답을 기다리는 질문 1개')});
  expect(pendingQuestion(view!)).toBeNull();
  history=apply(history,event('run.question',{askId:'q-aaaaaa',state:'answered',delivered:'next'}));
  [view]=buildRunTree(history!);
  expect(view!.asks!.q).toMatchObject({state:'answered',delivered:'next'});
  expect(asyncSummary(view!,true)).toBe('');
 });
 it('reports the context of the conversation from its own runs, newest first, and keeps run totals current',()=>{
  seq=0;
  const usage=(contextTokens:number,runId=main)=>event('run.usage',{contextTokens,contextWindow:200000,totalTokens:contextTokens,turns:1},runId);
  let history=apply(start([run(),run({id:child,parentRunId:main,role:'coding'})]),event('run.started',{model:'m'}),usage(1200),usage(90000,child));
  // A child's own context is not the conversation's.
  expect(contextUsage(history)).toEqual({contextTokens:1200,contextWindow:200000});
  history=apply(history,usage(5400));
  expect(contextUsage(history)).toEqual({contextTokens:5400,contextWindow:200000});
  expect(history!.runs.get(main)).toMatchObject({totalTokens:5400,turns:1});
  expect(contextUsage(start())).toBeNull();
  // Viewed as its own sub-session, the child's run is the top level.
  const sub=consoleHistoryReducer(null,{type:'snapshot',detail:detail([run({id:child,parentRunId:main,role:'coding'})],[usage(777,child)])});
  expect(contextUsage(sub)).toEqual({contextTokens:777,contextWindow:200000});
 });
});

describe('reply attribution timeline',()=>{
 const counts={contextTokens:397200,contextWindow:1000000,totalTokens:397200,turns:1};
 const reply={provider:'anthropic',model:'claude-opus',name:'Claude Opus',connectionId:'claude-a',connectionLabel:'Claude Max 20x',effort:'medium',tokens:{input:16000,output:1200,cacheRead:380000},durationMs:2100,turn:1};
 it('keeps old events and ignores malformed optional reply data',()=>{
  const old=event('run.usage',counts),malformed=event('message.final',{text:'그대로 표시',reply:{model:0}});
  expect(ConsoleEvent.safeParse(old).success).toBe(true);
  const view=buildRunTree(apply(start(),old,malformed)!)[0]!;
  expect(view.timeline).toMatchObject([{kind:'text',text:'그대로 표시'}]);
 });
 it('attributes repeated turns, account-only quota failover, and the next model separately',()=>{
  const usage=(data:typeof reply)=>event('run.usage',{...counts,turns:data.turn,reply:data});
  const view=buildRunTree(apply(start(),usage(reply),usage({...reply,turn:2}),event('run.failover',{change:'account',kind:'quota',text:'한도'}),usage({...reply,turn:3,connectionId:'claude-b'}),event('run.failover',{change:'model',kind:'connection',text:'대체 모델'}),usage({...reply,model:'fallback',name:'Fallback',turn:4}))!)[0]!;
  expect(view.timeline.filter(step=>step.kind==='reply')).toMatchObject([
   {turns:[{model:'claude-opus',turn:1},{model:'claude-opus',turn:2}]},
   {reason:'한도',turns:[{model:'claude-opus',connectionId:'claude-b',turn:3}]},
   {reason:'대체 모델',turns:[{model:'fallback',turn:4}]},
  ]);
  expect(view.replies).toMatchObject([{model:'claude-opus',turns:3,tokens:{cacheRead:1140000}},{model:'fallback',turns:1}]);
 });
 it('folds Neon and MCP as different card kinds and keeps missing model information missing',()=>{
  const startTool=(id:string,name:string)=>event('tool.start',{toolCallId:id,name,input:{}});
  const doneTool=(id:string,name:string,extra:Record<string,unknown>={})=>event('tool.result',{toolCallId:id,name,isError:false,durationMs:10,summary:'<script>외부 값</script>',...extra});
  const history=apply(start(),startTool('n','neon_plan'),doneTool('n','neon_plan',{reply}),startTool('m','mcp__reports__lookup'),doneTool('m','mcp__reports__lookup'),startTool('n2','neon_plan'),doneTool('n2','neon_plan',{externalFailed:true}),event('run.advice',{text:'조언 본문'}));
  expect(buildRunTree(history!)[0]!.timeline).toMatchObject([
   {kind:'external',source:'neon',state:'done',reply:{model:reply.model}},
   {kind:'external',source:'mcp',state:'done',reply:undefined},
   {kind:'external',source:'neon',state:'failed',reply:undefined},
   {kind:'notice',fold:true,detail:'조언 본문',external:{source:'advisor',state:'done',reply:undefined,body:'조언 본문'}},
  ]);
 });
 it('folds A2A separately from generic MCP and keeps the block state and optional reports',()=>{
  const begin=(id:string)=>event('tool.start',{toolCallId:id,name:'a2a_send',input:{peer:id}});
  const end=(id:string,fields:Record<string,unknown>)=>event('tool.result',{toolCallId:id,name:'a2a_send',isError:false,durationMs:23,summary:'외부 메모',externalName:id,...fields});
  const history=apply(start(),begin('working'),begin('reported'),end('reported',{reportedReply:{model:'A2A Model',effort:'low',tokens:{input:21,output:3}}}),begin('legacy'),end('legacy',{}),begin('failed'),end('failed',{externalFailed:true,reportedReply:{model:42}}));
  expect(buildRunTree(history!)[0]!.timeline).toMatchObject([
   {kind:'external',source:'a2a',state:'running',sourceName:'working'},
   {kind:'external',source:'a2a',state:'done',sourceName:'reported',reported:{model:'A2A Model',effort:'low',tokens:{input:21,output:3}}},
   {kind:'external',source:'a2a',state:'done',sourceName:'legacy',reported:undefined},
   {kind:'external',source:'a2a',state:'failed',sourceName:'failed',reported:undefined},
  ]);
 });

});
