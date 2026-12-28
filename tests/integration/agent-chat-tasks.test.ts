import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {NativeRun,NativeRunState,NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {fallbackTaskTitle,sortTasks,spawnPlacement,stripTaskBoilerplate,subAgentTitle,subAgentViews,taskDuration,taskModel,taskResult,taskSummary,toolCount,visibleSubsessions} from '../../apps/web/src/agent-chat-tasks.ts';
import {AgentMessage,Avatar,roleNames} from '../../apps/web/src/agent-chat-message.tsx';
import {recentDone,TasksPanel} from '../../apps/web/src/agent-chat-task-panel.tsx';
import {isLiveState} from '../../apps/web/src/agent-chat-model.ts';
import type {RunView} from '../../apps/web/src/task-console-model.ts';
import {answer,taskBoardAnswer} from './ui-window-audit-fixtures.ts';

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
 it('draws each sub-agent small under the spawn_agent call that started it, not at the bottom of the message',()=>{
  const spawn=(id:string,child:RunView|null)=>[
   {kind:'tool' as const,id:'sp-'+id,name:'spawn_agent',state:child?'done' as const:'running' as const,input:{role:'task',task:'작업 '+id},...child?{summary:'Started task agent '+child.run.id+' on gpt-5.1 (standard). Use wait_agent with this runId.'}:{}},
  ];
  const parent=view(run('main',{role:'main',parentRunId:null,state:'running',finishedAt:null}),{children:[old,live,failed,queued],timeline:[...spawn('old',old),...spawn('live',live),...spawn('failed',failed),...spawn('queued',queued)]});
  const html=renderToStaticMarkup(createElement(AgentMessage,{view:parent,nowMs:Date.parse(at(30)),onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined,titleOf:item=>'제목 '+item.run.id}));
  // Finished ones stay at their call too, each a one-line card; the open work list holds all four.
  expect(html.match(/class="chat-thread-card"/g)).toHaveLength(4);
  for(const id of ['old','live','failed','queued'])expect(html).toContain('제목 '+id);
  expect(html).not.toContain('chat-tasks-chip');
  // Each card sits inside its tool row, right after the call's own header button; nothing is left after the work list.
  expect(html).toMatch(/<li class="chat-tool"[^>]*>(?:(?!<\/li>).)*하위 에이전트 시작(?:(?!<\/li>).)*chat-thread-card[^>]*data-state="succeeded"(?:(?!<\/li>).)*제목 old/);
  expect(html.slice(html.lastIndexOf('</ol>'))).not.toContain('chat-thread-card');
  expect(html).toContain('열기 ›');
  // A call still running (no result yet) takes the oldest child nobody claimed.
  const pending=view(run('p2',{role:'main',parentRunId:null,state:'running',finishedAt:null}),{children:[queued],timeline:spawn('q',null)});
  expect(spawnPlacement(pending.timeline,pending.children).bySpawn.get('sp-q')).toBe(queued);
  // A child no call names follows the steps.
  expect(spawnPlacement([],[queued]).orphans).toEqual([queued]);
 });
 it('folds the sub-agent cards with the work list once the run is over',()=>{
  const done=view(run('main',{role:'main',parentRunId:null,state:'succeeded'}),{children:[live],timeline:[{kind:'tool',id:'sp1',name:'spawn_agent',state:'done',summary:'Started task agent '+live.run.id+'.'}]});
  const html=renderToStaticMarkup(createElement(AgentMessage,{view:done,nowMs:Date.parse(at(30)),onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined}));
  expect(html).not.toContain('chat-thread-card');
 });
 it('counts sub-agents at work (the header 태스크 button) and folds a long finished history to the newest few',()=>{
  expect(taskSummary(subAgentViews([main])).live).toBe(2);
  // 12 finished ones: the newest five are listed, the rest behind one button; the ones at work are never folded.
  const views=subAgentViews([main]),done=views.filter(view=>!isLiveState(view.run.state)),many=[...views.filter(view=>isLiveState(view.run.state)),...Array.from({length:12},(_,index)=>({...done[0]!,run:{...done[0]!.run,id:'d'+index,sessionId:'s'+index}}))];
  const html=renderToStaticMarkup(createElement(TasksPanel,{views:many,titleOf:item=>'제목 '+item.run.id,nowMs:Date.parse(at(30)),onOpen:()=>undefined}));
  expect(html).toContain('끝난 작업<span>12</span>');
  expect(html.match(/class="chat-task"/g)).toHaveLength(2+recentDone);
  expect(html).toMatch(/<button type="button" class="chat-tasks-more" aria-expanded="false">끝난 작업 7개 더 보기<\/button>/);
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
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).catch(()=>null);
describe.skipIf(chrome===null)('task panel in the real chat',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,board=false):Promise<Page>{
  const page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname==='/api/native-agent/import/candidates')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({items:Array.from({length:40},(_,index)=>({path:'/Users/owner/.claude/projects/-Users-owner--very-long-workspace-name-that-goes-on-and-on-'+index+'/'+'0123456789abcdef'.repeat(3)+'.jsonl',source:index%3?'claude-code':'codex',bytes:300_000+index*1000,modifiedAt:'2026-12-14T00:00:00Z',imported:false}))})});
   const reply=request.method()==='GET'?(board?taskBoardAnswer('GET',url.pathname):null)??answer('GET',url.pathname,url.searchParams):null;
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
 it('shows completion and verification separately without overflowing a 320px task panel',async()=>{
  const page=await open(1200,true);
  try{
   await page.locator('.chat-tasks-button').click();
   const panel=page.locator('#chat-side-panel[data-view="tasks"]'),board=page.getByRole('region',{name:'작업 보드'});
   await board.waitFor();
   await panel.evaluate(node=>{node.style.width='320px';node.style.minWidth='320px';node.style.maxWidth='320px';});
   expect((await panel.boundingBox())?.width).toBeCloseTo(320,0);
   expect(await board.innerText()).toContain('작업: 완료 · 검증 대기');
   expect(await board.innerText()).toContain('검증 확인');
   expect(await board.innerText()).toContain('exit 0 · 18 cases passed');
   expect(await board.evaluate(node=>[node,...node.querySelectorAll('li,code')].every(item=>item.scrollWidth<=item.clientWidth+1))).toBe(true);
  }finally{await page.close();}
 },35_000);
 it('shows running sub-agents inline, hides finished sub-sessions in the sidebar and lists every sub-agent in the 태스크 panel',async()=>{
  const page=await open(1200);
  // No composer chip repeats them: the header's 태스크 button carries the running mark; the cards sit at their spawn calls, inside the
  // folded 작업 내역.
  await page.locator('.chat-tasks-button[data-live="true"]').waitFor();
  expect(await page.locator('.chat-subs-chip').count()).toBe(0);
  expect(await page.locator('.chat-thread-card').count()).toBe(0);
  // A finished reply keeps its steps closed under 작업 내역 · 시간; opening it shows the work groups.
  for(const history of await page.locator('.chat-run-history:not([open]) > summary').all())await history.click();
  const folded=page.locator('.chat-work-head[aria-expanded="false"]');
  while(await folded.count())await folded.first().click();
  // Only the sub-agents at work keep a card (2026-12-20: the finished ones covered half of the conversation); the rest is one small chip
  // with their count that opens the 태스크 side panel.
  await expect.poll(()=>page.locator('.chat-tool .chat-thread-card').count()).toBe(2);
  expect(await page.locator('.chat-thread-card .chat-thread-prompt').allInnerTexts()).toContain('통합 테스트 결과 분석');
  const chip=page.locator('.chat-children-chip');
  expect(await chip.count()).toBeGreaterThan(0);
  expect(await chip.first().innerText()).toMatch(/하위 에이전트 2개 끝남/);
  expect(await page.locator('.chat-tasks-chip').count()).toBe(0);
  // Sidebar rows: every symbol on one line in its own place (none over another), the sub-agent count readable as a number. ⋯ is left
  // out: it takes the symbols' place on hover/focus by design (agent-chat-sidebar-rows.test.ts checks that swap).
  const clash=await page.locator('.chat-sidebar .chat-row').evaluateAll(rows=>rows.flatMap(row=>{
   const parts=[...row.querySelectorAll('.chat-fold,.chat-state-dot,.chat-thread-title,.chat-thread-pin,.chat-subagents,.chat-thread-ask,.chat-full-access,.chat-kind')].map(node=>({name:node.className.toString()||node.tagName,box:node.getBoundingClientRect()}));
   const out:string[]=[];
   for(const [i,a] of parts.entries())for(const b of parts.slice(i+1))if(a.box.width&&b.box.width&&Math.min(a.box.right,b.box.right)-Math.max(a.box.left,b.box.left)>0.5&&Math.min(a.box.bottom,b.box.bottom)-Math.max(a.box.top,b.box.top)>0.5)out.push(a.name+' × '+b.name);
   const middles=parts.map(part=>part.box.top+part.box.height/2);if(Math.max(...middles)-Math.min(...middles)>6)out.push('two lines');
   return out;
  }));
  expect(clash).toEqual([]);
  // "⧉ 1" at the row's right end (the one running sub-agent); the fold control in the left slot is a chevron only.
  expect((await page.locator('.chat-sidebar .chat-row-symbols .chat-subagents').first().innerText()).trim()).toBe('1');
  expect(await page.locator('.chat-sidebar .chat-fold').first().innerText()).toBe('');
  // The list's secondary buttons: one height and radius, text that differs from its background (no white-on-white).
  const sideButtons=await page.locator('.chat-sidebar .chat-side-button').evaluateAll(nodes=>nodes.map(node=>{const style=getComputedStyle(node),box=node.getBoundingClientRect();return {text:node.textContent,height:Math.round(box.height),radius:style.borderRadius,color:style.color,background:style.backgroundColor,clipped:node.scrollWidth>node.clientWidth+1};}));
  // The last one is a link to the 설정 app (AgentOS-wide settings left the chat), drawn like the buttons beside it.
  expect(sideButtons.map(item=>item.text)).toEqual(['대시보드','보관함','세션 가져오기','설정 ↗']);
  expect(new Set(sideButtons.map(item=>item.height+' '+item.radius)).size).toBe(1);
  for(const item of sideButtons){expect(item.color).not.toBe(item.background);expect(item.clipped).toBe(false);}
  // Sidebar: the running sub-session only.
  const subs=page.locator('.chat-subsessions .chat-thread');
  expect(await subs.count()).toBe(1);
  expect(await subs.first().innerText()).toContain('통합 테스트 결과 분석');
  expect(await page.locator('.chat-sidebar').innerText()).not.toContain('Working directory');
  // Header button: count and running mark, right after 출처, then the session changes and information buttons.
  const button=page.locator('.chat-tasks-button');
  expect(await button.getAttribute('aria-label')).toMatch(/^태스크/);
  expect(await button.locator('.chat-count').innerText()).toBe('4');
  expect(await button.getAttribute('data-live')).toBe('true');
  expect(await page.locator('.chat-main-tools > button.chat-icon-button').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label')?.split(/ [·0-9]/)[0]))).toEqual(['출처','태스크','변경 사항','세션 정보']);
  // The header button opens the task panel.
  await button.click();
  await page.locator('#chat-side-panel[data-view="tasks"]').waitFor();
  expect(await button.getAttribute('aria-pressed')).toBe('true');
  // 태스크 is its own view of the side panel: titled 태스크 with the count, the button pressed, nothing of the other views.
  const panel=page.locator('#chat-side-panel[data-view="tasks"]');
  await panel.waitFor();
  expect((await panel.locator('.chat-side-title').innerText()).replace(/\s+/g,'')).toBe('태스크4');
  expect(await button.getAttribute('aria-pressed')).toBe('true');
  expect(await panel.locator('.chat-sources,.chat-side-parts,.chat-side-switch,.chat-settings').count()).toBe(0);
  await headerFits(page);
  const items=panel.locator('.chat-task');
  expect(await items.count()).toBe(4);
  const texts=await items.allInnerTexts();
  expect(texts.slice(0,2).join('\n')).toMatch(/릴리스 노트 초안의 링크[\s\S]*작업 중/);
  expect(texts[0]+texts[1]).toMatch(/통합 테스트 결과 분석[\s\S]*작업 중[\s\S]*claude-sonnet-4-5-20250929 · high · standard[\s\S]*도구 1개[\s\S]*하위 세션 열기 ›/);
  // Finished ones, newest first: the failed one, then the one with an old raw-prompt title shown by its task.
  expect(texts[2]).toMatch(/마이그레이션 롤백 경로 조사[\s\S]*실패[\s\S]*모델 공급자가 요청을 거절했습니다/);
  expect(texts[3]).toMatch(/통합 테스트 전체를 돌리고 실패한 항목을 요약해 줘\.[\s\S]*완료[\s\S]*통합 테스트 42개가 모두 통과했습니다\./);
  expect(texts.join('\n')).not.toContain('Working directory');
  await page.locator('#audit-window').screenshot({path:'/tmp/agentos-task-panel.png'});
  // A finished one opens its sub-session, reachable although the sidebar no longer lists it.
  await items.nth(3).click();
  await page.locator('.chat-readonly').waitFor();
  expect(await page.locator('.chat-main-title h1').innerText()).toMatch(/^하위 에이전트 · /);
  expect(await page.locator('.chat-subsessions .chat-thread[aria-current="true"]').innerText()).toContain('통합 테스트 전체를 돌리고');
  await page.close();
 },60_000);

 for(const width of [1200,420])it(`세션 가져오기 can always be closed: the × stays in view over a long list, Esc and a click outside close it, nothing scrolls sideways (${width}px)`,async()=>{
  const page=await open(width);
  // The dialog covers the page, not the chat's own window: a narrow one needs a narrow browser.
  await page.setViewportSize({width,height:1000});
  const dialog=page.getByRole('dialog',{name:'세션 가져오기'});
  // A narrow window hides the session list behind ☰ (the dialog closes it, so it is opened again each time).
  const openIt=async()=>{if(width<700&&await page.locator('.agent-chat[data-list="closed"]').count())await page.getByRole('button',{name:'세션 목록',exact:true}).first().click();await page.locator('.chat-sidebar .chat-import-button').click();await dialog.waitFor();await dialog.locator('.session-dialog-list li').nth(39).waitFor();};
  await openIt();
  // Scroll the list to its end: the title row and its × stay visible, the dialog fits the window, no sideways scroll.
  await dialog.locator('.session-dialog-body').evaluate(node=>{node.scrollTop=node.scrollHeight;});
  const close=dialog.getByRole('button',{name:'닫기'}).first();
  const box=(await close.boundingBox())!,frame=(await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(frame.y-0.5);expect(box.x+box.width).toBeLessThanOrEqual(frame.x+frame.width+0.5);
  expect(frame.x).toBeGreaterThanOrEqual(0);expect(frame.x+frame.width).toBeLessThanOrEqual(width+0.5);
  expect(await dialog.locator('.session-dialog-body').evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
  // Every row's 가져오기 button is inside the dialog (a long path is cut, not pushing it out).
  const outside=await dialog.locator('.session-dialog-list li>button').evaluateAll((nodes,right)=>nodes.filter(node=>node.getBoundingClientRect().right>right+0.5).length,frame.x+frame.width);
  expect(outside).toBe(0);
  await close.click();await expect.poll(()=>dialog.count()).toBe(0);
  await openIt();await page.keyboard.press('Escape');await expect.poll(()=>dialog.count()).toBe(0);
  await openIt();await page.mouse.click(5,5);await expect.poll(()=>dialog.count()).toBe(0);
  await openIt();await dialog.getByRole('button',{name:'취소'}).click();await expect.poll(()=>dialog.count()).toBe(0);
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
  const visibleCards=await panel.locator('.chat-task:visible').evaluateAll(cards=>cards.map(card=>card.getBoundingClientRect().right));
  expect(visibleCards.length).toBeGreaterThan(0);
  for(const right of visibleCards)expect(right).toBeLessThanOrEqual(side.x+side.width+0.5);
  await page.locator('#audit-window').screenshot({path:'/tmp/agentos-task-panel-narrow.png'});
  await page.close();
 },60_000);
});
