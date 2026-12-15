import {fileURLToPath} from 'node:url';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {NativeRun,NativeRunState,NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {fallbackTaskTitle,sortTasks,stripTaskBoilerplate,subAgentTitle,subAgentViews,taskDuration,taskModel,taskResult,taskSummary,toolCount,visibleSubsessions} from '../../apps/web/src/agent-chat-tasks.ts';
import {AgentMessage,Avatar,roleNames} from '../../apps/web/src/agent-chat-message.tsx';
import {TasksPanel} from '../../apps/web/src/agent-chat-task-panel.tsx';
import type {RunView} from '../../apps/web/src/task-console-model.ts';
import {answer} from './ui-window-audit-fixtures.ts';

const at=(minute:number)=>new Date(Date.UTC(2026,11,9,9,minute)).toISOString();
const run=(id:string,patch:Partial<NativeRun>={}):NativeRun=>({id,sessionId:'s-'+id,parentRunId:'main',role:'task',prompt:'작업 '+id,state:'succeeded',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:at(0),startedAt:at(0),finishedAt:at(5),attachments:[],...patch});
const view=(row:NativeRun,patch:Partial<RunView>={}):RunView=>({run:row,timeline:[],streaming:'',children:[],...patch});
const summary=(id:string,lastState:NativeRunState|null,parentSessionId:string|null='main'):NativeSessionSummary=>({id,title:id,channel:'console',externalRef:null,parentSessionId,connectionId:null,model:null,createdAt:at(0),updatedAt:at(0),role:parentSessionId?'task':'main',lastState,preview:''});

describe('sub-agent titles',()=>{
 const raw='Working directory: /Users/owner/Library/Application Support/AgentOS/native-workspace/agentos-next\nYou work in a private working copy of AgentOS (TypeScript monorepo: apps/web = React UI (agent chat in apps/web/src/agent-chat*.tsx/css), apps/control = server).\n\n라이브러리 창 디자인을 점검하고 표 열 너비 문제를 고쳐 줘.';
 it('shows the session title as it is when the server gave a short one',()=>{
  expect(subAgentTitle('라이브러리 창 디자인 점검','Working directory: /x\n긴 지시')).toBe('라이브러리 창 디자인 점검');
 });
 it('takes the working-directory and working-copy boilerplate off an old raw-prompt title',()=>{
  expect(stripTaskBoilerplate(raw)).toBe('라이브러리 창 디자인을 점검하고 표 열 너비 문제를 고쳐 줘.');
  expect(subAgentTitle(raw)).toBe('라이브러리 창 디자인을 점검하고 표 열 너비 문제를 고쳐 줘.');
  // Either order, and the working copy sentence on the same line as the task.
  expect(subAgentTitle('You work in a private working copy of AgentOS (monorepo (web), server). 테스트 실행\nWorking directory: /tmp')).toBe('테스트 실행');
 });
 it('reads the full prompt when the title was cut inside the boilerplate, and says "하위 에이전트 작업" when nothing is left',()=>{
  expect(subAgentTitle('Working directory: /Users/owner/Library/Application Supp…',raw)).toBe('라이브러리 창 디자인을 점검하고 표 열 너비 문제를 고쳐 줘.');
  expect(subAgentTitle('You work in a private working copy of AgentOS (TypeScript m…')).toBe(fallbackTaskTitle);
  expect(subAgentTitle('Working directory: /tmp/work',' ')).toBe('하위 에이전트 작업');
  expect(subAgentTitle(null,null)).toBe('하위 에이전트 작업');
  expect(subAgentTitle('')).toBe('하위 에이전트 작업');
 });
 it('keeps one short line: Markdown marks dropped, long text clipped',()=>{
  expect(subAgentTitle('## **검색**: `AgentOS` 문서\n둘째 줄')).toBe('검색: AgentOS 문서');
  const long=subAgentTitle('가'.repeat(200));
  expect(long.length).toBe(72);expect(long.endsWith('…')).toBe(true);
 });
});

describe('sub-agents as background tasks',()=>{
 const live=view(run('live',{state:'running',finishedAt:null,createdAt:at(3),startedAt:at(3)}),{timeline:[{kind:'tool',id:'t',name:'exec',state:'running',input:{command:'pnpm test'}}],attempt:{model:'claude-sonnet-5',effort:'high',tier:'standard'}});
 const queued=view(run('queued',{state:'queued',finishedAt:null,startedAt:null,createdAt:at(4)}));
 const old=view(run('old',{finishedAt:at(10),finalText:'**결과**: 42개 통과\n자세히는…',model:'gpt-5.1'}),{timeline:[{kind:'tool',id:'a',name:'read_file',state:'done'},{kind:'tool',id:'r',name:'run_retry',state:'done'}]});
 const failed=view(run('failed',{state:'failed',finishedAt:at(20),errorCode:'provider_error',errorMessage:'rate limit\n상세'}));
 const nested=view(run('nested',{state:'cancelled',finishedAt:at(15),parentRunId:'old'}));
 old.children.push(nested);
 const main=view(run('main',{role:'main',parentRunId:null,state:'succeeded'}),{children:[old,live,failed,queued]});

 it('lists every sub-agent at any depth, never the conversation’s own runs',()=>{
  expect(subAgentViews([main]).map(item=>item.run.id).sort()).toEqual(['failed','live','nested','old','queued']);
  expect(taskSummary(subAgentViews([main]))).toEqual({total:5,live:2});
 });
 it('puts sub-agents still at work first, then finished ones newest first',()=>{
  expect(sortTasks(subAgentViews([main])).map(item=>item.run.id)).toEqual(['live','queued','failed','nested','old']);
 });
 it('says what each one works with, how long, how many tools and the first line of its outcome',()=>{
  expect(taskModel(live)).toBe('claude-sonnet-5 · high · standard');
  expect(taskModel(old)).toBe('gpt-5.1');
  expect(toolCount(old)).toBe(1);
  expect(taskDuration(old.run,0)).toBe('10분 0초');
  expect(taskDuration(live.run,Date.parse(at(4)))).toBe('1분 0초');
  expect(taskResult(old)).toEqual({text:'결과: 42개 통과',tone:'ok'});
  expect(taskResult(failed)).toEqual({text:'rate limit',tone:'bad'});
  expect(taskResult(nested)).toEqual({text:'취소되었습니다.',tone:'warn'});
  expect(taskResult(live)).toEqual({text:'명령 실행 · pnpm test',tone:'live'});
  expect(taskResult(queued)).toEqual({text:'시작을 기다리는 중',tone:'live'});
 });
 it('keeps only queued and running sub-agents inline under the message; finished ones become one link to the task panel',()=>{
  const html=renderToStaticMarkup(createElement(AgentMessage,{view:main,nowMs:Date.parse(at(30)),onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined,onOpenTasks:()=>undefined,titleOf:item=>'제목 '+item.run.id}));
  expect(html.match(/class="chat-thread-card"/g)).toHaveLength(2);
  expect(html).toContain('제목 live');expect(html).toContain('제목 queued');
  expect(html).not.toContain('제목 old');expect(html).not.toContain('제목 failed');
  expect(html).toMatch(/chat-tasks-chip[^>]*>하위 에이전트 2개 끝남<small>실패 1<\/small><span class="chat-sources-chip-open">태스크에서 보기 ›/);
 });
 it('lists all of them in the task panel with state, title, model, tools, duration, outcome and a link to the sub-session',()=>{
  const html=renderToStaticMarkup(createElement(TasksPanel,{views:subAgentViews([main]),titleOf:item=>'제목 '+item.run.id,nowMs:Date.parse(at(30)),onOpen:()=>undefined}));
  expect(html.match(/class="chat-task"/g)).toHaveLength(5);
  expect([...html.matchAll(/<strong title="제목 (\w+)"/g)].map(match=>match[1])).toEqual(['live','queued','failed','nested','old']);
  expect(html).toContain('진행 중<span>2</span>');expect(html).toContain('끝난 작업<span>3</span>');
  expect(html).toContain('claude-sonnet-5 · high · standard');expect(html).toContain('도구 1개');expect(html).toContain('10분 0초');
  expect(html).toContain('결과: 42개 통과');expect(html).toContain('rate limit');
  expect(html.match(/하위 세션 열기 ›/g)).toHaveLength(5);
  expect(renderToStaticMarkup(createElement(TasksPanel,{views:[],titleOf:()=>'',nowMs:0,onOpen:()=>undefined}))).toContain('하위 에이전트가 아직 없습니다');
 });
 it('names every sub-agent "하위 에이전트" with one neutral avatar, whatever its internal role',()=>{
  expect(roleNames.coding).toBe('하위 에이전트');expect(roleNames.task).toBe('하위 에이전트');expect(roleNames.main).toBe('에이전트');
  const coding=renderToStaticMarkup(createElement(Avatar,{who:'coding'})),task=renderToStaticMarkup(createElement(Avatar,{who:'task'}));
  expect(coding).toBe(task);expect(coding).toContain('data-who="sub"');expect(coding).toContain('<svg');
  expect(renderToStaticMarkup(createElement(Avatar,{who:'main'}))).toContain('>A<');
 });
 it('lists only queued and running sub-sessions under their main session, plus the one being read',()=>{
  const children=[summary('done','succeeded'),summary('run','running'),summary('wait','queued'),summary('bad','failed'),summary('none',null)];
  expect(visibleSubsessions(children,null).map(item=>item.id)).toEqual(['run','wait']);
  expect(visibleSubsessions(children,'bad').map(item=>item.id)).toEqual(['run','wait','bad']);
 });
});

// The whole chat (real routes and stylesheets) in Chrome, fed the audit fixtures: one running and two finished sub-agents.
const root=fileURLToPath(new URL('../..',import.meta.url));
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('task panel in the real chat',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:'/tmp/agentos-ui-audit-vite',
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number):Promise<Page>{
  const page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820`);
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  await page.evaluate(value=>document.getElementById('audit-window')!.style.setProperty('--window-w',value+'px'),width);
  await page.waitForTimeout(100);
  return page;
 }

 /** The conversation title stays readable and every header button stays inside the conversation column (they move to a second row instead). */
 async function headerFits(page:Page){
  const main=(await page.locator('.chat-main').boundingBox())!,title=(await page.locator('.chat-main-title h1').boundingBox())!;
  expect(title.width).toBeGreaterThan(120);
  for(const control of await page.locator('.chat-main-tools > *').all()){
   const rect=await control.boundingBox();
   if(rect){expect(rect.x).toBeGreaterThanOrEqual(main.x-0.5);expect(rect.x+rect.width).toBeLessThanOrEqual(main.x+main.width+0.5);}
  }
 }
 it('shows running sub-agents inline, hides finished sub-sessions in the sidebar and lists every sub-agent in the 태스크 panel',async()=>{
  const page=await open(1200);
  // Inline: only the running one, under its short title.
  await expect.poll(()=>page.locator('.chat-thread-card').count()).toBe(1);
  expect(await page.locator('.chat-thread-card .chat-thread-prompt').innerText()).toBe('통합 테스트 결과 분석');
  expect(await page.locator('.chat-tasks-chip').innerText()).toMatch(/하위 에이전트 2개 끝남\s*실패 1\s*태스크에서 보기/);
  expect(await page.locator('.chat-main').innerText()).not.toMatch(/코딩 에이전트|작업 에이전트/);
  // Sidebar: the running sub-session only.
  const subs=page.locator('.chat-subsessions .chat-thread');
  expect(await subs.count()).toBe(1);
  expect(await subs.first().innerText()).toContain('통합 테스트 결과 분석');
  expect(await page.locator('.chat-sidebar').innerText()).not.toContain('Working directory');
  // Header button: count and running mark, right after 출처, then the 세션 정보 panel button.
  const button=page.locator('.chat-tasks-button');
  expect(await button.innerText()).toMatch(/^태스크\s*3/);
  expect(await button.getAttribute('data-live')).toBe('true');
  expect(await page.locator('.chat-main-tools > button.chat-icon-button').evaluateAll(nodes=>nodes.map(node=>node.textContent?.trim().match(/^[^\d\s(]+/)?.[0]??node.getAttribute('aria-label')))).toEqual(['출처','태스크','세션 정보']);
  await button.click();
  // 태스크 is its own view of the side panel: titled 태스크 with the count, the button pressed, nothing of the other views.
  const panel=page.locator('#chat-side-panel[data-view="tasks"]');
  await panel.waitFor();
  expect((await panel.locator('.chat-side-title').innerText()).replace(/\s+/g,'')).toBe('태스크3');
  expect(await button.getAttribute('aria-pressed')).toBe('true');
  expect(await panel.locator('.chat-sources,.chat-side-parts,.chat-side-switch,.chat-settings').count()).toBe(0);
  await headerFits(page);
  const items=panel.locator('.chat-task');
  expect(await items.count()).toBe(3);
  const texts=await items.allInnerTexts();
  expect(texts[0]).toMatch(/통합 테스트 결과 분석[\s\S]*작업 중[\s\S]*claude-sonnet-4-5-20250929 · high · standard[\s\S]*도구 1개[\s\S]*하위 세션 열기 ›/);
  // Finished ones, newest first: the failed one, then the one with an old raw-prompt title shown by its task.
  expect(texts[1]).toMatch(/마이그레이션 롤백 경로 조사[\s\S]*실패[\s\S]*모델 공급자가 요청을 거절했습니다/);
  expect(texts[2]).toMatch(/통합 테스트 전체를 돌리고 실패한 항목을 요약해 줘\.[\s\S]*완료[\s\S]*통합 테스트 42개가 모두 통과했습니다\./);
  expect(texts.join('\n')).not.toContain('Working directory');
  await page.locator('#audit-window').screenshot({path:'/tmp/agentos-task-panel.png'});
  // A finished one opens its sub-session, reachable although the sidebar no longer lists it.
  await items.nth(2).click();
  await page.locator('.chat-readonly').waitFor();
  expect(await page.locator('.chat-main-title h1').innerText()).toMatch(/^하위 에이전트 · /);
  expect(await page.locator('.chat-subsessions .chat-thread[aria-current="true"]').innerText()).toContain('통합 테스트 전체를 돌리고');
  await page.close();
 },60_000);

 it('fits a narrow window: the header keeps its buttons on screen and the panel covers the conversation without sideways scrolling',async()=>{
  const page=await open(420);
  const frame=(await page.locator('#audit-content').boundingBox())!;
  const button=page.locator('.chat-tasks-button');
  const box=(await button.boundingBox())!;
  expect(box.x+box.width).toBeLessThanOrEqual(frame.x+frame.width+0.5);
  expect(await button.evaluate(node=>node.getClientRects().length)).toBe(1);
  await headerFits(page);
  await button.click();
  const panel=page.locator('#chat-side-panel[data-view="tasks"]');
  await panel.locator('.chat-task').first().waitFor();
  const side=(await panel.boundingBox())!;
  expect(side.x).toBeGreaterThanOrEqual(frame.x-0.5);expect(side.x+side.width).toBeLessThanOrEqual(frame.x+frame.width+0.5);
  expect(await panel.locator('.chat-panel-body').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  for(const item of await panel.locator('.chat-task').all()){const rect=(await item.boundingBox())!;expect(rect.x+rect.width).toBeLessThanOrEqual(side.x+side.width+0.5);}
  await page.locator('#audit-window').screenshot({path:'/tmp/agentos-task-panel-narrow.png'});
  await page.close();
 },60_000);
});
