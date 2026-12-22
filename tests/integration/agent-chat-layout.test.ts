import {readFile} from 'node:fs/promises';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {chromium,type Browser} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRunState,NativeSession,NativeTodo} from '@agent-os/contracts/native-agent';
import {runStopped,todoStatus} from '../../apps/web/src/agent-chat-model.ts';
import {withTitle} from '../../apps/web/src/agent-chat-session.ts';
import {TodoDock} from '../../apps/web/src/agent-chat-message.tsx';
import {ConsoleEvent} from '../../apps/web/src/task-console-model.ts';
import {renderTodos,todoIcons} from '../../apps/control/src/discord-live.ts';

const todos:NativeTodo[]=[{content:'끝난 일',status:'completed'},{content:'하는 일',status:'in_progress'},{content:'할 일',status:'pending'}];
const runStates:NativeRunState[]=['queued','running','succeeded','failed','cancelled','interrupted'];

describe('todo states are the same on the web and in Discord',()=>{
 it('shows waiting, in progress, done and not finished differently, and a run that ended badly leaves open items not finished',()=>{
  for(const state of runStates){
   const web=todos.map(todo=>todoStatus(todo,runStopped(state)));
   // Discord draws the same list for the same run state. Not finished is ❌ after a failure and ❄️ (frozen) after a cancel or restart.
   const stopped=state==='failed'?todoIcons.failed:todoIcons.frozen;
   const icons:Record<string,string>={completed:todoIcons.completed,in_progress:todoIcons.in_progress,pending:todoIcons.pending,stopped};
   const lines=renderTodos(todos,state).split('\n').slice(1);
   expect(lines.map(line=>line.split(' ')[0]),state).toEqual(web.map(status=>icons[status]));
  }
  expect(todos.map(todo=>todoStatus(todo,false))).toEqual(['completed','in_progress','pending']);
  expect(todos.map(todo=>todoStatus(todo,true))).toEqual(['completed','stopped','stopped']);
  expect(new Set(Object.values(todoIcons)).size).toBe(5);
 });
});

describe('conversation title follows its title event',()=>{
 const session:NativeSession={id:'3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',title:'처음 지시의 앞부분',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:'2026-12-09T00:00:00.000Z',updatedAt:'2026-12-09T00:00:00.000Z'};
 const event=(type:NativeEvent['type'],payload:Record<string,unknown>,sessionId=session.id)=>ConsoleEvent.parse({seq:1,sessionId,runId:'aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',parentRunId:null,role:'main',type,payload,at:'2026-12-09T00:00:01.000Z'});
 it('takes the new title at once, from its own conversation only',()=>{
  expect(withTitle(session,event('session.titled',{title:'CI 게이트 설계'}))).toMatchObject({title:'CI 게이트 설계',id:session.id});
  expect(withTitle(session,event('session.titled',{title:'다른 대화'},'4f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a22'))).toBe(session);
  expect(withTitle(session,event('run.started',{model:'m'}))).toBe(session);
  expect(withTitle(null,event('session.titled',{title:'x'}))).toBeNull();
  const same=withTitle(session,event('session.titled',{title:session.title}));
  expect(same).toBe(session);
 });
});

// The real component and the real stylesheet in Chrome: where things sit on the page, not what the source says.
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
describe.skipIf(chrome===null)('todo list placement in a real browser',()=>{
 let browser:Browser,css:string;
 beforeAll(async()=>{browser=chrome!;css=await readFile(new URL('../../apps/web/src/agent-chat.css',import.meta.url),'utf8');});
 afterAll(async()=>{await browser?.close();});
 /** The page layout the dock sits in: a column with the title row, the dock, then the conversation. */
 const page=(width:number,stopped:boolean)=>`<!doctype html><meta charset="utf-8"><style>${css}</style>
  <div style="container:app-window/inline-size;width:${width}px;height:600px">
   <section class="chat-main" style="height:600px">
    <header class="chat-main-head"><h1>제목</h1></header>
    ${renderToStaticMarkup(createElement(TodoDock,{todos,live:!stopped,stopped}))}
    <div class="chat-timeline-wrap"><div class="chat-timeline" id="timeline"><p style="margin:0;padding:8px 20px">대화 첫 줄</p></div></div>
   </section>
   <section class="chat-todos" data-inline="true" id="inline"><header><strong>할 일</strong></header></section>
  </div>`;
 const open=async(width:number,stopped=false)=>{const tab=await browser.newPage();await tab.setContent(page(width,stopped));return tab;};
 const box=(tab:Awaited<ReturnType<typeof open>>,selector:string)=>tab.locator(selector).first().boundingBox();

 it('keeps the closed list in the flow under the title, so it never covers the conversation, and the open list is a panel the reader opens',async()=>{
  const tab=await open(1352);
  const dock=(await box(tab,'.chat-todo-dock'))!,timeline=(await box(tab,'#timeline'))!,head=(await box(tab,'.chat-main-head'))!;
  expect(dock.y).toBeGreaterThanOrEqual(head.y+head.height-1);
  expect(dock.y+dock.height).toBeLessThanOrEqual(timeline.y+1);
  expect(dock.x+dock.width).toBeLessThanOrEqual(1352);
  // Opening it does not move the conversation.
  await tab.locator('.chat-todo-dock summary').click();
  expect((await box(tab,'#timeline'))!.y).toBe(timeline.y);
  const panel=(await box(tab,'.chat-todo-panel'))!;
  expect(panel.x).toBeGreaterThanOrEqual(0);expect(panel.x+panel.width).toBeLessThanOrEqual(1352);
  await tab.close();
 });

 it('shows the list under the message instead of the corner in a narrow window',async()=>{
  const tab=await open(640);
  expect(await tab.locator('.chat-todo-dock').isVisible()).toBe(false);
  expect(await tab.locator('#inline').isVisible()).toBe(true);
  await tab.close();
 });

 it('draws each todo state with its own colour and says how many are done and running (or not finished)',async()=>{
  const tab=await open(1352);
  await tab.locator('.chat-todo-dock summary').click();
  const look=(status:string)=>tab.locator(`.chat-todo-panel .chat-todo-mark[data-status="${status}"]`).first().evaluate(element=>{const style=getComputedStyle(element);return style.borderTopColor+'|'+style.backgroundColor;});
  const done=await look('completed'),running=await look('in_progress'),waiting=await look('pending');
  expect(new Set([done,running,waiting]).size).toBe(3);
  expect(await tab.locator('.chat-todo-dock summary').innerText()).toMatch(/세션 TODO\s*1\/3\s*진행 중 1/);
  await tab.close();
  const stopped=await open(1352,true);
  await stopped.locator('.chat-todo-dock summary').click();
  const red=await stopped.locator('.chat-todo-panel .chat-todo-mark[data-status="stopped"]').first().evaluate(element=>getComputedStyle(element).backgroundColor);
  expect(red).not.toBe(waiting.split('|')[1]);
  expect(await stopped.locator('.chat-todo-panel li[data-status="stopped"]').count()).toBe(2);
  expect(await stopped.locator('.chat-todo-dock summary').innerText()).toMatch(/1\/3\s*끝내지 못함 2/);
  await stopped.close();
 });
});
