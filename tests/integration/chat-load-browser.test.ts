import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {appendFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';
import {chatLoadServer,ownerSizedChat,type ChatLoadServer} from './chat-load-fixture.ts';

/**
 * The long conversation in the real agent chat in Chrome (the UI audit's window harness, Vite dev mode), with the agent API answered
 * by the real routes over the seeded database: it opens on its newest turns and draws older ones as the reader scrolls up.
 * With CHAT_LOAD_BENCH=<label>, also the time until the newest message is on screen, appended to /tmp/chat-load-bench-<label>.md.
 */
const label=process.env.CHAT_LOAD_BENCH;
const shape=label?ownerSizedChat:{runs:120,tools:120,deltas:4,children:4,childEvents:30,others:2,otherEvents:200,transcript:20};
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
describe.skipIf(chrome===null)('chat load in a real browser',()=>{
 let server:ChatLoadServer,vite:ViteDevServer,browser:Browser,base:string;
 beforeAll(async()=>{
  server=await chatLoadServer(shape);
  vite=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await vite.listen();
  base=vite.resolvedUrls!.local[0]!.replace(/\/$/,'');
  browser=chrome!;
 },300_000);
 afterAll(async()=>{await browser?.close();await vite?.close();await server?.close();},60_000);

 async function open(viewport:{width:number;height:number}){
   const page=await browser.newPage({viewport,deviceScaleFactor:1,locale:'ko-KR'});
   await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
   await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.pathname.startsWith('/api/native-agent')&&!url.pathname.endsWith('/statusbar')&&!url.pathname.endsWith('/dashboard')){
     if(url.pathname.endsWith('/events'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
     const response=await fetch(server.base+url.pathname+url.search,{method:request.method(),headers:{'content-type':'application/json'},...request.method()==='GET'?{}:{body:request.postData()??'{}'}});
     return route.fulfill({status:response.status,contentType:response.headers.get('content-type')??'application/json',body:Buffer.from(await response.arrayBuffer())});
    }
    const reply=answer(request.method(),url.pathname,url.searchParams);
    return route.fulfill({status:reply?.status??(reply?200:404),contentType:'application/json',body:JSON.stringify(reply?.body??{error:{code:'unmocked'}})});
   });
   // The conversation's snapshot request, timed in the page (Vite's modules fill the resource timing buffer).
   await page.addInitScript(()=>{
    const original=window.fetch.bind(window),marks:{start:number;end:number}[]=[];(window as unknown as {chatMarks:typeof marks}).chatMarks=marks;
    window.fetch=async(input,init)=>{
     const url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
     if(!/\/api\/native-agent\/sessions\/[0-9a-f-]{36}(\?|$)/.test(url))return original(input,init);
     const mark={start:performance.now(),end:0};marks.push(mark);
     const response=await original(input,init);const body=await response.clone().arrayBuffer();mark.end=performance.now();void body;
     return response;
    };
   });
   const mobile=viewport.width<500;
   const url=`${base}/audit.html?path=%2Ftask-console&width=${Math.min(viewport.width,1400)}&height=900${mobile?'&mobile=1':''}`;
   return {page,url};
 }

 it('opens on the newest turns and draws older ones when the reader scrolls up, keeping their place',async()=>{
  const {page,url}=await open({width:1680,height:1000});
  await page.goto(url);
  await page.locator('.chat-turn').first().waitFor({timeout:120_000});
  const timeline=page.getByRole('log');
  const turns=timeline.locator('.chat-turn');
  const older=timeline.getByRole('button',{name:'이전 메시지 30개 더 보기'});
  // Only the newest page is drawn, with the latest turn at the bottom.
  expect(await turns.count()).toBe(30);
  await expect.poll(()=>timeline.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight)).toBeLessThan(96);
  const prompt=(index:number)=>turns.nth(index).locator('.chat-owner-text').innerText();
  const anchor=await prompt(0);
  const newest=`질문 ${shape.runs-1}:`;
  expect(await prompt(29)).toContain(newest);
  await older.waitFor();
  // Scroll away from the bottom first. Wait for the app to stop following the newest turn
  // before reaching the top, so its initial layout cannot undo the simulated reader's scroll.
  await timeline.hover({position:{x:30,y:30}});
  await page.mouse.wheel(0,-500);
  await page.getByRole('button',{name:'새 활동 ↓'}).waitFor();
  expect(await turns.count()).toBe(30);
  await page.mouse.wheel(0,-await timeline.evaluate(el=>el.scrollHeight));
  await expect.poll(()=>turns.count(),{timeout:20_000}).toBe(60);
  expect(await prompt(59)).toContain(newest);
  // The turn that used to be first stays near the top of the viewport, not below all 30 prepended turns.
  const top=await timeline.evaluate(el=>el.getBoundingClientRect().top);
  const after=await turns.nth(30).evaluate(el=>el.getBoundingClientRect().top);
  expect(await prompt(30)).toBe(anchor);
  expect(after-top).toBeGreaterThanOrEqual(-5);expect(after-top).toBeLessThan(300);
  expect(await timeline.evaluate(el=>el.scrollTop)).toBeGreaterThan(200);
  // Activate the button without auto-scrolling it into view, which would trigger the observer instead.
  await older.evaluate(el=>el.focus({preventScroll:true}));
  await page.keyboard.press('Enter');
  await expect.poll(()=>turns.count()).toBe(90);
  await page.close();
 },300_000);

 it.skipIf(!label)('shows the newest message soon after the conversation opens',async()=>{
  const rows:string[]=[];
  for(const [name,viewport] of [['데스크톱 1400',{width:1680,height:1000}],['모바일 390',{width:390,height:844}]] as const){
   const {page,url}=await open(viewport);
   // Once to warm Vite's module transforms, then measured.
   await page.goto(url);await page.locator('.chat-turn').first().waitFor({timeout:120_000});
   const times:number[]=[],renders:number[]=[];let turns=0,nodes=0;
   for(let i=0;i<3;i++){
    await page.goto(url);
    await page.locator('.chat-turn').first().waitFor({timeout:120_000});
    const measured=await page.evaluate(async()=>{
     // The detail request's end, and the first frame with the conversation on screen.
     const entry=(window as unknown as {chatMarks:{start:number;end:number}[]}).chatMarks[0];
     await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
     const shown=performance.now();
     return {start:entry?.start??0,end:entry?.end??0,shown,turns:document.querySelectorAll('.chat-turn').length,nodes:document.querySelectorAll('.chat-timeline *').length};
    });
    times.push(measured.shown-measured.start);renders.push(measured.shown-measured.end);turns=measured.turns;nodes=measured.nodes;
   }
   const median=(list:number[])=>[...list].sort((a,b)=>a-b)[1]!;
   rows.push(`| 브라우저 ${name}: 스냅샷 요청→화면 | ${times[0]!.toFixed(0)} | ${median(times).toFixed(0)} |  |  |  | 응답 후 렌더 ${median(renders).toFixed(0)} ms, 턴 ${turns}개, 대화 DOM 노드 ${nodes}개 (Vite dev 모드) |`);
   await page.close();
  }
  console.log(rows.join('\n'));
  await appendFile('/tmp/chat-load-bench-'+label+'.md',rows.join('\n')+'\n');
  expect(rows.length).toBe(2);
 },600_000);
});
