import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRun,NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {chatItems,toolLabel,workSummary} from '../../apps/web/src/agent-chat-model.ts';
import {AgentMessage} from '../../apps/web/src/agent-chat-message.tsx';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent,type ConsoleHistory,type ThinkingStep} from '../../apps/web/src/task-console-model.ts';
import {answer} from './ui-window-audit-fixtures.ts';

/*
 * The 작업 내역 timeline shows what the agent is doing: each tool call with its key argument, live elapsed time, exit status and
 * (opened) its whole input and result; the reasoning as 💭 생각 blocks (the newest open while it streams); the narrative between steps.
 */
const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',main='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',child='bbbbbbbb-0f3b-4f43-8f1d-6b2f0e6f9a02';
const t0=Date.parse('2026-12-09T10:00:00.000Z'),at=(ms:number)=>new Date(t0+ms).toISOString();
let seq=0;
const event=(type:NativeEvent['type'],payload:Record<string,unknown>,ms=seq*1000,runId=main):NativeEvent=>({seq:++seq,sessionId:session,runId,parentRunId:runId===child?main:null,role:runId===child?'coding':'main',type,payload,at:at(ms)});
const run=(patch:Partial<NativeRun>={}):NativeRun=>({id:main,sessionId:session,parentRunId:null,role:'main',prompt:'서버 상태 점검해 줘',state:'running',finalText:null,errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:0,createdAt:at(0),startedAt:at(0),finishedAt:null,attachments:[],...patch});
const detail=(runs:NativeRun[]):NativeSessionDetail=>({session:{id:session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at(0),updatedAt:at(0)},runs,events:[],lastSeq:0,truncated:false});
const apply=(history:ConsoleHistory|null,...events:NativeEvent[])=>events.reduce((state,next)=>consoleHistoryReducer(state,{type:'event',event:ConsoleEvent.parse(next)}),history);
const start=(runs:NativeRun[])=>consoleHistoryReducer(null,{type:'snapshot',detail:detail(runs)})!;

/** A running reply: an older reasoning, a narrative line, a command that passed, a read that failed, the newest reasoning still streaming and a wait for a child. */
function running(){
 seq=0;
 const childRun=run({id:child,sessionId:'4f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a22',parentRunId:main,role:'coding',prompt:'GOAL: 로그인 버그 수정'});
 return apply(start([run(),childRun]),
  event('run.started',{model:'m'},0),
  event('message.thinking',{text:'먼저 컨트롤러 상태를 봐야 한다.\n'},500),
  event('message.thinking',{text:'로그를 보고 필터를 다시 뽑는다.',final:true},800),
  event('message.final',{text:'컨트롤러 3대와 컴퓨트 전체를 SSH로 직접 보겠습니다.'},1000),
  event('tool.start',{toolCallId:'a',name:'exec',input:{command:'ssh ctl-1 uptime\nssh ctl-2 uptime',timeoutMs:60000}},1100),
  event('tool.start',{toolCallId:'b',name:'read_file',input:{path:'/etc/agentos/cluster.yaml'}},1100),
  event('tool.result',{toolCallId:'a',name:'exec',isError:false,durationMs:41000,summary:'$ ssh ctl-1 uptime\nup 3 days\n[exit code 0]',exitCode:0},42_000),
  event('tool.result',{toolCallId:'b',name:'read_file',isError:true,durationMs:4,summary:'ENOENT: no such file or directory'},1200),
  event('run.started',{model:'m'},1300,child),
  event('message.thinking',{text:'',redacted:true,final:true},43_000),
  event('message.thinking',{text:'클러스터 설정 파일이 없다. 하위 에이전트 결과를'},44_000),
  event('message.thinking',{text:' 기다린 뒤 다시 확인한다.'},44_500),
 )!;
}

describe('the work timeline model',()=>{
 it('folds reasoning into steps: deltas join, final closes, hidden reasoning is marked, a tool call or message ends it',()=>{
  const [view]=buildRunTree(running());
  const thoughts=view!.timeline.filter((step):step is ThinkingStep=>step.kind==='thinking');
  expect(thoughts.map(step=>[step.text,step.live,step.hidden])).toEqual([
   ['먼저 컨트롤러 상태를 봐야 한다.\n로그를 보고 필터를 다시 뽑는다.',false,false],
   ['',false,true],
   ['클러스터 설정 파일이 없다. 하위 에이전트 결과를 기다린 뒤 다시 확인한다.',true,false],
  ]);
  // The narrative between steps is a message of its own; reasoning and tools form the 작업 내역 groups.
  const items=chatItems(view!.timeline);
  expect(items.map(item=>item.kind)).toEqual(['work','say','work']);
  expect(items[2]!.kind==='work'&&workSummary(items[2]!.steps)).toBe('2단계 · 실패 1 · 생각 2회');
  expect(items[0]!.kind==='work'&&workSummary(items[0]!.steps)).toBe('생각 1회');
  const tool=view!.timeline.find(step=>step.kind==='tool'&&step.name==='exec');
  expect(tool).toMatchObject({exitCode:0,startedAt:at(1100),state:'done'});
  expect(ConsoleEvent.safeParse(event('message.thinking',{text:'x',final:'yes'})).success).toBe(true);
 });

 it('names the key argument of every tool, children by title',()=>{
  expect(toolLabel({name:'wait_agent',input:{runIds:[child]}},{childTitle:id=>id===child?'로그인 버그 수정':undefined})).toEqual({verb:'하위 에이전트 대기',detail:'로그인 버그 수정'});
  expect(toolLabel({name:'agentos_upgrade',input:{action:'propose'}})).toEqual({verb:'AgentOS 업그레이드',detail:'propose'});
  expect(toolLabel({name:'memory_search',input:{query:'배포 결정'}})).toEqual({verb:'기억 검색',detail:'배포 결정'});
  expect(toolLabel({name:'spawn_agent',input:{role:'coding',tier:'heavy',task:'버그 수정'}}).detail).toBe('coding · 버그 수정');
 });

 it('renders tools with argument, live time and exit status, the newest reasoning open and older ones folded',()=>{
  const [view]=buildRunTree(running());
  const html=renderToStaticMarkup(createElement(AgentMessage,{view:view!,nowMs:t0+56_000,onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined,titleOf:item=>item.run.id===child?'로그인 버그 수정':'작업'}));
  // The work groups are open while the run works.
  expect(html.match(/class="chat-work" data-open="true"/g)).toHaveLength(2);
  expect(html).toContain('<span class="chat-tool-detail">ssh ctl-1 uptime</span>');
  expect(html).toContain('41초 · exit 0');
  expect(html).toContain('<span class="chat-tool-failed">실패</span>');
  // A failed call is open from the start: its input and its error.
  expect(html).toContain('/etc/agentos/cluster.yaml');
  expect(html).toContain('ENOENT: no such file or directory');
  // Older reasoning: its first line and 더 보기; hidden reasoning says so; the newest is open while it streams.
  expect(html).toContain('<span class="chat-think-first">먼저 컨트롤러 상태를 봐야 한다.</span>');
  expect(html).toContain('더 보기');
  expect(html).toContain('생각 중 (내용 비공개)');
  expect(html).toMatch(/<li class="chat-think" data-live="true" data-open="true">[\s\S]*클러스터 설정 파일이 없다\. 하위 에이전트 결과를 기다린 뒤 다시 확인한다\./);
  // The narrative line between steps.
  expect(html).toContain('컨트롤러 3대와 컴퓨트 전체를 SSH로 직접 보겠습니다.');
  // While the newest reasoning streams, the typing dots stay away.
  expect(html).not.toContain('chat-typing');
  // A wait names its children by title, with the time it has been waiting.
  const waiting=apply(running(),event('tool.start',{toolCallId:'w',name:'wait_agent',input:{runIds:[child]}},50_000))!;
  const [live]=buildRunTree(waiting);
  const more=renderToStaticMarkup(createElement(AgentMessage,{view:live!,nowMs:t0+62_000,onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined,titleOf:item=>item.run.id===child?'로그인 버그 수정':'작업'}));
  expect(more).toContain('<span class="chat-tool-detail">로그인 버그 수정</span>');
  expect(more).toContain('실행 중 · 12초');
 });
});

// The whole chat (real routes and stylesheets) in Chrome, fed the audit fixtures, whose finished reply has a reasoning and a narrative line.
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
describe.skipIf(chrome===null)('the work timeline in the real chat',()=>{
 let server:ViteDevServer|undefined,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number):Promise<Page>{
  const page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.clock.setFixedTime(new Date('2026-12-09T09:30:00.000Z'));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if(request.method()!=='GET')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(answer('GET','/api/native-agent',new URLSearchParams())!.body)});
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const reply=answer('GET',url.pathname,url.searchParams);
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820`);
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  await page.waitForTimeout(150);
  return page;
 }
 /** Every visible text inside `selector` against its background: the ones under 4.5:1. */
 const lowContrast=(page:Page,selector:string)=>page.evaluate(scope=>{
  const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
  const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
  const background=(element:Element|null)=>{for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}return {r:255,g:255,b:255,a:1};};
  const found:string[]=[];let checked=0;
  for(const container of document.querySelectorAll(scope)){
   const walker=document.createTreeWalker(container,NodeFilter.SHOW_TEXT);
   for(let node=walker.nextNode();node;node=walker.nextNode()){
    const text=node.textContent?.trim(),element=node.parentElement!;
    if(!text||element.closest('.chat-sr'))continue;
    const style=getComputedStyle(element);
    if(style.visibility==='hidden'||element.getClientRects().length===0)continue;
    checked++;
    const fg=rgba(style.color),bg=background(element),mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
    const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x),ratio=(a!+0.05)/(b!+0.05);
    if(ratio<4.5)found.push(ratio.toFixed(2)+' '+element.className+' '+text.slice(0,30));
   }
  }
  return {found,checked};
 },selector);

 it('opens the work timeline, a reasoning and a tool row by click and keyboard, readable and within 420px',async()=>{
  for(const width of [1200,420]){
   const page=await open(width);
   const reply=page.locator('.chat-agent').first();
   const history=reply.locator('.chat-run-history');
   await history.locator('summary').waitFor({state:'visible'});
   expect(await history.evaluate(node=>(node as HTMLDetailsElement).open)).toBe(false);
   expect(await history.locator('.chat-say').first().isVisible()).toBe(false);
   await reply.locator('.chat-say:visible').last().waitFor({state:'visible'});
   await history.locator('summary').press('Enter');
   expect(await history.evaluate(node=>(node as HTMLDetailsElement).open)).toBe(true);
   // The narrative before the first tool call remains available inside history.
   await expect.poll(()=>reply.locator('.chat-say').first().innerText()).toContain('마이그레이션 수를 세고 통합 테스트를 먼저 돌려 보겠습니다.');
   // A finished reply's work is folded: its reasoning (before the narrative) and its tool call (after it) are two groups.
   const heads=reply.locator('.chat-work-head');
   expect(await heads.count()).toBe(2);
   for(const head of await heads.all()){expect(await head.getAttribute('aria-expanded')).toBe('false');await head.click();}
   const think=reply.locator('.chat-think').first();
   expect(await think.locator('.chat-think-first').innerText()).toBe('릴리스 전에 마이그레이션 폴더부터 세어 봐야 한다. 롤백 파일이 짝지어 있는지 확인하고,');
   await think.getByRole('button',{name:'더 보기'}).click();
   expect(await think.locator('.chat-think-body').innerText()).toContain('그 다음 통합 테스트 전체를 돌려 실패가 없는지 본다.');
   expect(await think.getByRole('button',{name:'접기'}).getAttribute('aria-expanded')).toBe('true');
   // The tool row opens with Enter: the whole input as pretty JSON in code font, scrollable, and the result.
   const tool=reply.locator('.chat-tool').first(),row=tool.locator('button').first();
   // The fixture's call is of a tool this web has no name for: its own name, and the command it was given.
   expect(await row.innerText()).toMatch(/bash[\s\S]*ls packages\/control\/migrations[\s\S]*18초/);
   await row.focus();await page.keyboard.press('Enter');
   expect(await row.getAttribute('aria-expanded')).toBe('true');
   const [input,result]=await tool.locator('.chat-tool-more pre').all();
   expect(await input!.innerText()).toContain('"command": "ls packages/control/migrations | wc -l');
   expect(await input!.evaluate(node=>[getComputedStyle(node).fontFamily.includes('monospace'),getComputedStyle(node).overflow])).toEqual([true,'auto']);
   expect(await result!.innerText()).toContain('✓ 42 tests passed');
   expect(await tool.locator('.chat-tool-label').allInnerTexts()).toEqual(['입력','결과']);
   const contrast=await lowContrast(page,'.chat-work');
   expect(contrast.checked).toBeGreaterThan(5);
   expect(contrast.found).toEqual([]);
   expect(await page.locator('#audit-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
   expect(await reply.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
   await page.close();
  }
 },120_000);

 it('hides reasoning with the 생각 표시 switch, remembered in this browser',async()=>{
  const page=await open(1200);
  const reply=page.locator('.chat-agent').first();
  await reply.locator('.chat-run-history > summary').click();
  for(const head of await reply.locator('.chat-work-head').all())await head.click();
  expect(await reply.locator('.chat-think').count()).toBe(1);
  const panel=page.locator('#chat-side-panel');
  if(await panel.getAttribute('data-view')!=='session')await page.getByRole('button',{name:'세션 정보',exact:true}).click();
  const toggle=panel.getByRole('switch',{name:'생각 표시'});
  expect(await toggle.getAttribute('aria-checked')).toBe('true');
  await toggle.click();
  await expect.poll(()=>reply.locator('.chat-think').count()).toBe(0);
  expect(await toggle.getAttribute('aria-checked')).toBe('false');
  expect(await page.evaluate(()=>localStorage.getItem('agentos.chat.showThinking'))).toBe('off');
  // The tools stay; a group that held only reasoning is gone.
  expect(await reply.locator('.chat-tool').count()).toBeGreaterThan(0);
  await page.reload();await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  const again=page.locator('.chat-agent').first();
  await again.locator('.chat-run-history > summary').click();
  const heads=again.locator('.chat-work-head');
  for(let index=0;index<await heads.count();index++)if(await heads.nth(index).getAttribute('aria-expanded')==='false')await heads.nth(index).click();
  expect(await again.locator('.chat-think').count()).toBe(0);
  await panel.getByRole('switch',{name:'생각 표시'}).click();
  // Its group is back (folded, as the reply is finished).
  await expect.poll(()=>again.locator('.chat-work-head').count()).toBe(2);
  await again.locator('.chat-work-head').first().click();
  expect(await again.locator('.chat-think').count()).toBe(1);
  await page.close();
 },120_000);
});

 describe('completed run history disclosure',()=>{
  it('folds prior activity but leaves the final answer and late events outside',()=>{
   const [view]=buildRunTree(running());
   const completed={...view!,run:{...view!.run,state:'succeeded' as const,finalText:'최종 답변',finishedAt:at(60_000)},timeline:[...view!.timeline,{kind:'text' as const,id:'final',text:'최종 답변'},{kind:'notice' as const,id:'late',text:'늦은 알림',at:at(61_000)}]};
   const html=renderToStaticMarkup(createElement(AgentMessage,{view:completed,nowMs:t0+62_000,onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined}));
   expect(html).toContain('<details class="chat-run-history"><summary>작업 내역 · 1분');
   expect(html.indexOf('컨트롤러 3대')).toBeLessThan(html.indexOf('</details>'));
   expect(html.indexOf('최종 답변')).toBeGreaterThan(html.indexOf('</details>'));
   expect(html.indexOf('늦은 알림')).toBeGreaterThan(html.indexOf('최종 답변'));
  });
  it('does not fold failure diagnostics or a success without a final answer',()=>{
   const [view]=buildRunTree(running());
   for(const state of ['failed','cancelled','succeeded'] as const){
    const html=renderToStaticMarkup(createElement(AgentMessage,{view:{...view!,run:{...view!.run,state,finalText:null}},nowMs:t0+62_000,onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined}));
    expect(html).not.toContain('chat-run-history');
   }
  });
 });

describe('a run AgentOS started, seen live first',()=>{
 it('takes the reason from the snapshot with its text, so the notice never shows as a message somebody wrote',()=>{
  seq=10;
  const live=apply(start([]),event('run.queued',{position:0}))!;
  expect(live.runs.get(main)?.prompt).toBe('');
  const row=run({prompt:'[AgentOS] 모니터 j-1의 새 출력 1줄입니다\nok',sender:'AgentOS',wake:{kind:'monitor',name:'build'}});
  const merged=consoleHistoryReducer(live,{type:'snapshot',detail:detail([row])})!;
  expect(merged.runs.get(main)).toMatchObject({prompt:row.prompt,wake:{kind:'monitor',name:'build'}});
 });
});
