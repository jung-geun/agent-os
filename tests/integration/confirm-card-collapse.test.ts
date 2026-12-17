import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRun,NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {confirmQuestion,callDetail} from '../../apps/control/src/native-safety.ts';
import {cardVerdict} from '../../apps/web/src/permission-card.tsx';
import {permissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent} from '../../apps/web/src/task-console-model.ts';
import {AgentMessage} from '../../apps/web/src/agent-chat-message.tsx';

/*
 * A confirmation card that was answered or closed folds to one line ("🛡️ exec 확인 · ✅ 한 번 허용 (소유자) · 펼치기 ▸") with no buttons;
 * an open one stays whole with its buttons. The card sits at the row of its tool call (a small badge there), the rest after the run
 * ended behind one "확인 카드 N개" line. A reload (snapshot) draws the same.
 */
const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',main='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',at='2026-12-17T10:00:00.000Z';
const mainRun=(state:NativeRun['state']):NativeRun=>({id:main,sessionId:session,parentRunId:null,role:'main',prompt:'고쳐 줘',state,finalText:null,errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:0,createdAt:at,startedAt:at,finishedAt:state==='running'?null:at,attachments:[]});
const ask=(command:string,id:string)=>confirmQuestion('신뢰할 수 없는 외부 내용(웹 페이지)을 읽은 뒤의 실행입니다. exec 명령을 실행할까요?',id,{rules:'exec(gh:*)',scopes:['session','project','global']},callDetail('exec',{command}));
type Item={type:NativeEvent['type'];payload:Record<string,unknown>};
const toolCall=(id:string,command:string):Item[]=>[{type:'tool.start',payload:{toolCallId:id,name:'exec',input:{command}}},{type:'run.question',payload:{askId:'q-'+id,state:'asked',toolCallId:id,ask:ask(command,id)}}];
const answered=(id:string,answer:string,by='소유자'):Item=>({type:'run.question',payload:{askId:'q-'+id,state:'answered',toolCallId:id,delivered:'run',answer,answeredBy:by}});
const toResult=(id:string):Item=>({type:'tool.result',payload:{toolCallId:id,name:'exec',isError:false,durationMs:5,summary:'ok',exitCode:0}});
const events=(items:Item[])=>items.map((item,index)=>ConsoleEvent.parse({seq:index+1,sessionId:session,runId:main,parentRunId:null,role:'main',type:item.type,payload:item.payload,at} as unknown));
const detail=(state:NativeRun['state'],list:NativeEvent[]):NativeSessionDetail=>({session:{id:session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at,updatedAt:at},runs:[mainRun(state)],events:list,lastSeq:list.length,truncated:false});
/** Live path: events arrive one by one. Reload path: the same events in one snapshot. */
const live=(state:NativeRun['state'],items:Item[])=>{let history=consoleHistoryReducer(null,{type:'snapshot',detail:detail(state,[])});events(items).forEach(event=>{history=consoleHistoryReducer(history,{type:'event',event});});return buildRunTree(history!)[0]!;};
const reload=(state:NativeRun['state'],items:Item[])=>buildRunTree(consoleHistoryReducer(null,{type:'snapshot',detail:detail(state,events(items) as unknown as NativeEvent[])})!)[0]!;
const send={send:()=>undefined,answered:new Set<string>(),sending:false,error:'',uncertain:false};
const draw=(view:ReturnType<typeof live>,withLive=true)=>renderToStaticMarkup(createElement(AgentMessage,{view,nowMs:Date.parse(at),onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined,...withLive?{live:send}:{}}));
const buttons=['perm-card-once','perm-card-refuse','perm-card-abort','perm-card-always','perm-card-reason-toggle','<fieldset'];

describe('confirmation card folds once answered or closed',()=>{
 it('an open card keeps its buttons, at the row of its tool call, with the work list open',()=>{
  const items=[...toolCall('c1','gh auth status')];
  const html=draw(live('running',items));
  for(const name of buttons.slice(0,5))expect(html).toContain(name);
  expect(html).toContain('도구 실행 확인');
  expect(html).not.toContain('perm-card-done');
  // At its tool row (inside 작업 내역), not after the whole run.
  expect(html.indexOf('chat-tool-card')).toBeGreaterThan(html.indexOf('chat-work'));
  expect(html).toContain('data-tone="waiting">⏳ 확인 대기');
  expect(html).toContain('data-open="true"');
  // A run that ended while a card still waits keeps the list open so the card can be answered.
  const done=draw(live('succeeded',items));
  expect(done).toContain('perm-card-once');
  expect(done).toContain('data-open="true"');
 });
 it.each([
  ['한 번 허용','✅ 한 번 허용 (소유자)','allow','✅ 허용됨'],
  ['항상 허용 · 전역','✅ 항상 허용 · 전역 (소유자)','allow','✅ 허용됨'],
  ['거절','⛔ 거절 (소유자)','refuse','⛔ 거절됨'],
  ['중단','⛔ 중단 (소유자)','refuse','⛔ 거절됨'],
  ['npm 대신 pnpm 써','⛔ 거절: npm 대신 pnpm 써 (소유자)','refuse','⛔ 거절됨'],
 ])('answered "%s": one line, no buttons, the call behind 펼치기; same after a reload',(answer,line,tone,badge)=>{
  const items=[...toolCall('c1','gh auth status'),answered('c1',answer),toResult('c1')];
  const first=draw(live('running',items)),again=draw(reload('running',items));
  expect(again).toBe(first);
  // After the run the work list is folded: its head says how many cards sit inside, and none has buttons.
  const ended=draw(live('succeeded',items));
  expect(ended).toContain('🛡️ 확인 1');
  for(const name of buttons)expect(ended).not.toContain(name);
  for(const html of [first]){
   for(const name of buttons)expect(html).not.toContain(name);
   expect(html).toContain('perm-card-done');
   expect(html).toContain('data-tone="'+tone+'"');
   expect(html).toContain(line);
   expect(html).toContain('펼치기 ▸');
   expect(html).toContain(badge);
   expect(html).toContain('<pre class="perm-card-input"');
   expect(html).toContain('항상 허용 규칙');
  }
 });
 it('closed: "⏹ 작업이 끝나 닫힘", no buttons, also after a reload',()=>{
  const items:Item[]=[...toolCall('c1','gh auth status'),{type:'run.question',payload:{askId:'q-c1',state:'closed',toolCallId:'c1'}}];
  expect(draw(live('cancelled',items))).toContain('🛡️ 확인 1');
  const html=draw(live('running',items));
  expect(html).toContain('⏹ 작업이 끝나 닫힘');
  expect(html).toContain('⏹ 닫힘');
  for(const name of buttons)expect(html).not.toContain(name);
  expect(draw(reload('running',items))).toBe(html);
 });
 it('cards of a finished run without a tool row of their own are bundled in one line with the counts',()=>{
  // The tool steps are absent (a worker\'s record): the cards stay under the run, behind one line.
  const items:Item[]=['a','b','c'].flatMap(id=>[{type:'run.question' as const,payload:{askId:'q-'+id,state:'asked',toolCallId:id,ask:ask('gh '+id,id)}}]);
  const all=[...items,answered('a','한 번 허용'),answered('b','거절'),{type:'run.question' as const,payload:{askId:'q-c',state:'closed',toolCallId:'c'}}];
  const html=draw(live('succeeded',all));
  expect(html).toContain('확인 카드 3개');
  expect(html).toContain('허용 1 · 거절 1 · 닫힘 1');
  expect(html).toContain('perm-card-bundle');
  for(const name of buttons)expect(html).not.toContain(name);
  expect(draw(reload('succeeded',all))).toBe(html);
  // While the run works they are single lines, not bundled.
  expect(draw(live('running',all))).not.toContain('perm-card-bundle');
 });
 it('cardVerdict: older answers and an answer without who',()=>{
  const choices=permissionCardChoices(ask('x','z'))!;
  expect(cardVerdict(choices,{state:'waiting'})).toBeNull();
  expect(cardVerdict(choices,{state:'answered',answer:'실행 허용'})?.text).toBe('✅ 한 번 허용 (소유자)');
  expect(cardVerdict(choices,{state:'answered',by:'Owner (Discord)',answer:'한 번 허용'})?.text).toBe('✅ 한 번 허용 (Owner (Discord))');
  expect(cardVerdict(choices,{state:'answered'})?.text).toBe('✅ 답변함 (소유자)');
  expect(cardVerdict(choices,{state:'sending'})?.tone).toBe('sending');
 });
});
