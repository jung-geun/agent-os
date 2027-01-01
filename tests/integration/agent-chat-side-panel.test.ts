import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {ConsoleEvent} from '../../apps/web/src/task-console-model.ts';
import {changedFiles,contextVersion,koreanAgo,koreanCount,quotaState,share,shortPath} from '../../apps/web/src/agent-chat-panel-model.ts';
import {answer} from './ui-window-audit-fixtures.ts';

describe('side panel numbers, times, paths and changed files',()=>{
 it('writes token counts in Korean units like the reference panel',()=>{
  expect([180_000,400_000,24_000,4_700,850,0,1_000,12_345,99_999,1_000_000,123_000_000].map(koreanCount)).toEqual(['18만','40만','2.4만','4.7천','850','0','1천','1.2만','10만','100만','1.2억']);
  expect(share(48_210,200_000)).toBe('24%');expect(share(10,200_000)).toBe('<1%');expect(share(0,1)).toBe('0%');expect(share(5,0)).toBe('0%');
 });
 it('says when in words: 방금, minutes, hours, 어제, 그저께, days, then a date',()=>{
  const now=new Date(2026,11,10,15,0).getTime(),at=(days:number,hour:number)=>new Date(2026,11,10-days,hour,0).toISOString();
  expect(koreanAgo(new Date(now-20_000).toISOString(),now)).toBe('방금');
  expect(koreanAgo(new Date(now-12*60_000).toISOString(),now)).toBe('12분 전');
  expect(koreanAgo(at(0,9),now)).toBe('6시간 전');
  expect(koreanAgo(at(1,23),now)).toBe('어제');
  expect(koreanAgo(at(2,9),now)).toBe('그저께');
  expect(koreanAgo(at(4,9),now)).toBe('4일 전');
  expect(koreanAgo(at(12,9),now)).toMatch(/^11\. 28\.?$/);
 });
 it('shortens paths to the workspace or ~',()=>{
  const where={home:'/Users/k',root:'/Users/k/work'};
  expect(shortPath('/Users/k/work/src/a.ts',where)).toBe('src/a.ts');
  expect(shortPath('/Users/k/work',where)).toBe('.');
  expect(shortPath('/Users/k/notes/x.md',where)).toBe('~/notes/x.md');
  expect(shortPath('/Users/kim/x',where)).toBe('/Users/kim/x');
  expect(shortPath('docs/a.md',where)).toBe('docs/a.md');
 });
 it('lists files changed by write_file and edit_file, one per path, newest first, failures marked',()=>{
  const event=(seq:number,type:string,payload:Record<string,unknown>,role='main')=>ConsoleEvent.parse({seq,sessionId:'3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',runId:'aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',parentRunId:null,role,type,payload,at:new Date(Date.UTC(2026,11,10,0,seq)).toISOString()});
  const events=[
   event(1,'tool.start',{toolCallId:'a',name:'write_file',input:{path:'/w/a.ts',content:'x'}}),
   event(2,'tool.start',{toolCallId:'b',name:'read_file',input:{path:'/w/b.ts'}}),
   event(3,'tool.start',{toolCallId:'c',name:'edit_file',input:{path:'/w/c.ts'}}),
   event(4,'tool.result',{toolCallId:'c',name:'edit_file',isError:true,durationMs:1,summary:'no match'}),
   event(5,'tool.start',{toolCallId:'d',name:'edit_file',input:{path:'/w/a.ts'}}),
   event(6,'tool.start',{toolCallId:'e',name:'exec',input:{command:'touch /w/z'}}),
   event(7,'run.usage',{contextTokens:1,contextWindow:2,totalTokens:3,turns:1}),
  ];
  expect(changedFiles(events).map(file=>[file.path,file.tool,file.changes,file.failed])).toEqual([['/w/a.ts','edit_file',2,false],['/w/c.ts','edit_file',1,true]]);
  expect(contextVersion(events)).toBe(7);
  expect(quotaState([])).toBe('unknown');
  expect(quotaState([{account:{usage:{fiveHour:{usedPercent:100}}}},{account:{usage:{sevenDay:{usedPercent:20}}}}])).toBe('ok');
  expect(quotaState([{account:{usage:{fiveHour:{usedPercent:85}}}}])).toBe('warn');
  expect(quotaState([{account:{usage:{fiveHour:{usedPercent:100}}}}])).toBe('exhausted');
 });
});

// The whole chat (real routes and stylesheets) in Chrome, fed the audit fixtures: the side panel with a measured context of 48,210 / 200,000.
const root=fileURLToPath(new URL('../..',import.meta.url));
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
/** The content of each view, by a selector only that view renders: no view may carry another view's content. */
const marks={sources:'.chat-sources',tasks:'.chat-tasks,.chat-tasks-empty',context:'.chat-side-parts',session:'.chat-side-switch',browser:'.agent-screen-monitor'} as const;
/** What only 설정 shows (owner, 2026-12-19): none of it may be anywhere in the chat window. */
const settingsOnly='.chat-settings,.messenger-settings,.chat-panel,.chat-env,[aria-label="메신저 연결"]';
type View=keyof typeof marks;
describe.skipIf(chrome===null)('the side panel in the real chat: one view at a time',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 const requests:string[]=[],bodies:{path:string;method:string;body:Record<string,unknown>}[]=[];
 async function open(width:number,{stored={'agentos.chat.side':'session'},stream,path='/task-console'}:{stored?:Record<string,string>;stream?:string;path?:string}={}):Promise<Page>{
  const page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  // The fixtures are dated around 2026-12-09 18:30 KST; the page's clock is held there so "그저께" stays true on any day.
  await page.clock.setFixedTime(new Date('2026-12-09T09:30:00.000Z'));
  // Stored state from before the page loads (once: a reload keeps what the page wrote).
  if(stored)await page.addInitScript(values=>{if(!sessionStorage.getItem('seeded')){for(const [key,value] of Object.entries(values))localStorage.setItem(key,value);sessionStorage.setItem('seeded','1');}},stored);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   requests.push(request.method()+' '+url.pathname);
   if(request.method()!=='GET'){bodies.push({path:url.pathname,method:request.method(),body:JSON.parse(request.postData()??'{}') as Record<string,unknown>});return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(url.pathname.endsWith('/messages')?{runId:'3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',state:'running',position:0}:answer('GET','/api/native-agent',new URLSearchParams())!.body)});}
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'+(stream??'')});
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width}&height=820`);
  if(path==='/task-console')await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  await page.waitForTimeout(150);
  return page;
 }
 const resize=async(page:Page,width:number)=>{await page.evaluate(value=>document.getElementById('audit-window')!.style.setProperty('--window-w',value+'px'),width);await page.waitForTimeout(200);};
 const panel=(page:Page)=>page.locator('#chat-side-panel');
 const title=async(page:Page)=>(await panel(page).locator('.chat-side-title').innerText()).replace(/\s+/g,'');
 const button=(page:Page,name:'출처'|'태스크'|'세션 정보')=>page.locator('.chat-main-tools').getByRole('button',{name:new RegExp('^'+name)});
 /** The panel shows `view` and nothing of the other views. */
 async function only(page:Page,view:View){
  await expect.poll(()=>panel(page).getAttribute('data-view')).toBe(view);
  expect(await panel(page).isVisible()).toBe(true);
  for(const [other,selector] of Object.entries(marks)){
   if(other===view)continue;
   expect(await panel(page).locator(selector).count(),`${other} content inside the ${view} view`).toBe(0);
  }
  // No stacked collapsible sections and no headings of the other views.
  expect(await panel(page).locator('.chat-side-section,.chat-side-head').count()).toBe(0);
 }
 const pressed=(page:Page)=>Promise.all((['출처','태스크','세션 정보'] as const).map(async name=>await button(page,name).getAttribute('aria-pressed')));
 /** Neither the window nor the panel scrolls sideways, and every row stays inside the panel. */
 async function fits(page:Page){
  expect(await page.locator('#audit-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  if(await panel(page).isVisible()){
   expect(await panel(page).locator('.chat-panel-body').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
   const side=(await panel(page).boundingBox())!;
   for(const row of await panel(page).locator('.chat-side-row,.chat-side-part,.chat-side-files>li,.chat-side-toggle,.chat-task,.chat-source').all()){const rect=await row.boundingBox();if(rect)expect(rect.x+rect.width).toBeLessThanOrEqual(side.x+side.width+0.5);}
  }
 }
 const shot=(page:Page,view:View)=>page.locator('#audit-window').screenshot({path:`/tmp/agentos-side-${view}.png`});

 it('opens 세션 정보 beside a wide conversation: where it runs, one display switch, changes folded to one line, and no AgentOS-wide settings',async()=>{
  const page=await open(1200);
  await panel(page).waitFor();
  await only(page,'session');
  expect(await title(page)).toBe('세션정보');
  expect(await page.getByRole('complementary',{name:'세션 정보'}).count()).toBe(1);
  expect(await pressed(page)).toEqual(['false','false','true']);
  // A column beside the conversation, not over it.
  const main=(await page.locator('.chat-main').boundingBox())!,side=(await panel(page).boundingBox())!;
  expect(main.x+main.width).toBeLessThanOrEqual(side.x+0.5);
  expect(Math.round(side.width)).toBe(333);
  // 환경 (read-only: host, folder, git, model, instructions), 표시 (this browser's own option and the browser screen), 변경 사항.
  expect(await panel(page).locator('.chat-side-sub').allInnerTexts()).toEqual(['환경','표시','변경 사항']);
  await expect.poll(()=>panel(page).innerText()).toContain('owner-mac.local');
  const text=await panel(page).innerText();
  // (the closing note names where those settings went; it is not one of them)
  const own=text.replace(await panel(page).locator('.chat-side-settings-note').innerText(),'');
  expect(text).toContain('베어메탈');
  expect(text).toContain('~/Library/Application Support/AgentOS/native-workspace');
  expect(text).toContain('feature/claude-style-side-panel-with-a-long-branch-name');
  expect(text).toMatch(/Claude Sonnet 4\.5\s*추론 high/);
  expect(text).toMatch(/지침\s*AGENTS\.md/);
  // The AgentOS-wide settings moved to 설정 (owner, 2026-12-19): no global switches, no tool list, no Discord, no model accounts or quota.
  for(const gone of ['작업 폴더로 제한','빠른 모드','도구·연결','Discord','한도 확인','AI 프로바이더 열기','Agent Vault 연결됨'])expect(own,gone).not.toContain(gone);
  expect(await panel(page).getByRole('switch').count()).toBe(1);
  expect(await page.getByRole('button',{name:'에이전트 설정 열기'}).count()).toBe(0);
  expect(await page.locator(settingsOnly).count()).toBe(0);
  // The one switch (생각 표시, kept in this browser): small and horizontal, the knob on the left while off and on the right while on.
  const thinking=panel(page).getByRole('switch',{name:'생각 표시'});
  const box=(await thinking.boundingBox())!;
  expect(box.width).toBeGreaterThan(box.height);
  expect(Math.round(box.width)).toBe(36);expect(Math.round(box.height)).toBe(20);
  const knob=async()=>{const sw=(await thinking.boundingBox())!,dot=(await thinking.locator('i').boundingBox())!;return {left:dot.x-sw.x,top:dot.y-sw.y,size:dot.width,height:sw.height,color:await thinking.evaluate(node=>getComputedStyle(node).backgroundColor)};};
  const before=await thinking.getAttribute('aria-checked');
  if(before==='true')await thinking.click();
  await expect.poll(()=>thinking.getAttribute('aria-checked')).toBe('false');
  await expect.poll(async()=>(await knob()).left,{timeout:10_000}).toBeLessThan(4);
  const off=await knob();
  expect(off.top).toBeGreaterThan(0);expect(off.top+off.size).toBeLessThan(off.height);
  // Exercise the real switch; wait for the CSS transition rather than assuming a frame was painted within 250ms.
  await thinking.click();
  await expect.poll(()=>thinking.getAttribute('aria-checked')).toBe('true');
  await expect.poll(async()=>(await knob()).left-off.left,{timeout:10_000}).toBeGreaterThanOrEqual(14);
  await expect.poll(async()=>(await knob()).color,{timeout:10_000}).not.toBe(off.color);
  if(before==='false')await thinking.click();
  // Changes are one line until 자세히 opens them in place.
  const changes=panel(page).locator('.chat-side-fold').filter({hasText:'변경 사항'});
  expect(await changes.locator('.chat-side-fold-summary').innerText()).toBe('파일 3개 · 실패 1');
  expect(await panel(page).locator('.chat-side-files>li').count()).toBe(0);
  await changes.getByRole('button',{name:'자세히'}).click();
  const files=panel(page).locator('.chat-side-files>li');
  expect(await files.count()).toBe(3);
  expect(await files.evaluateAll(nodes=>nodes.map(node=>node.querySelector('strong')?.textContent))).toEqual(['hosts','2026-12.md','agent-chat-panel-with-a-long-file-name.tsx']);
  expect(await files.first().innerText()).toContain('실패');
  expect(await files.nth(2).locator('small').innerText()).toBe('agentos-next/apps/web/src');
  await changes.getByRole('button',{name:'접기'}).click();
  await fits(page);
  await shot(page,'session');
  // 생각 표시 is this browser's display option: switching it sends nothing to the server. Instructions open in place.
  bodies.length=0;
  await thinking.click();
  await expect.poll(()=>thinking.getAttribute('aria-checked')).toBe(before==='true'?'false':'true');
  expect(await page.evaluate(()=>localStorage.getItem('agentos.chat.showThinking'))).toBe(before==='true'?'off':'on');
  expect(bodies.filter(item=>item.path==='/api/native-agent/config')).toEqual([]);
  await thinking.click();
  await panel(page).getByRole('button',{name:'열기',exact:true}).first().click();
  expect(await panel(page).locator('.chat-side-preview pre').innerText()).toContain('테스트는 vitest로 돌립니다.');
  // The panel points to where the global settings are; the link opens 설정 › 에이전트 in its own window, the chat stays.
  const link=panel(page).getByRole('link',{name:'설정 › 에이전트 ↗'});
  expect(await link.getAttribute('href')).toBe('/agent-settings/agent');
  await link.click();
  expect(await page.evaluate(()=>(window as unknown as {__openedApps:unknown[]}).__openedApps.at(-1))).toEqual(['control-panel','/agent-settings/agent']);
  await only(page,'session');
  await page.close();
 },90_000);

 it('the thread list keeps the conversations and history; its 설정 ↗ opens the settings app instead of a settings view in the chat',async()=>{
  const page=await open(1200);
  await panel(page).waitFor();
  const sidebar=page.locator('.chat-sidebar');
  expect(await sidebar.getByRole('button',{name:'설정 · 메신저 연결'}).count()).toBe(0);
  const settings=sidebar.getByRole('link',{name:'설정 ↗'});
  expect(await settings.count()).toBe(1);
  expect(await settings.getAttribute('href')).toBe('/agent-settings/agent');
  // 대시보드, 보관함, 세션 가져오기 stay: the chat is for conversations and their history.
  for(const name of ['대시보드','보관함','세션 가져오기'])expect(await sidebar.getByRole('button',{name}).count(),name).toBe(1);
  await settings.click();
  expect(await page.evaluate(()=>(window as unknown as {__openedApps:unknown[]}).__openedApps)).toEqual([['control-panel','/agent-settings/agent']]);
  // Nothing of 설정 opened inside the chat: no settings view, no messenger or agent cards anywhere in the window.
  await only(page,'session');
  expect(await page.locator(settingsOnly).count()).toBe(0);
  expect(await page.locator('.chat-main').isVisible()).toBe(true);
  // A view stored by an older version ("settings") opens 세션 정보.
  await page.close();
  const old=await open(1200,{stored:{'agentos.chat.side':'settings'}});
  await only(old,'session');
  expect(await old.locator(settingsOnly).count()).toBe(0);
  await old.close();
 },60_000);

 it('each header button opens only its own view, switches between views and closes on a second press',async()=>{
  const page=await open(1200);
  await panel(page).waitFor();
  // 출처: only the sources, titled with their count.
  await button(page,'출처').click();
  await only(page,'sources');
  // Titled with the same count as the header button (none when the conversation has no sources yet).
  const headerCount=button(page,'출처').locator('.chat-count');
  expect(await title(page)).toBe('출처'+(await headerCount.count()?await headerCount.innerText():''));
  expect(await pressed(page)).toEqual(['true','false','false']);
  await fits(page);
  await shot(page,'sources');
  // 태스크 switches the view (no closing in between).
  await button(page,'태스크').click();
  await only(page,'tasks');
  expect(await title(page)).toBe('태스크4');
  expect(await panel(page).locator('.chat-task').count()).toBe(4);
  expect(await panel(page).innerText()).not.toContain('항목을 누르면 그 세션을 엽니다');
  expect(await pressed(page)).toEqual(['false','true','false']);
  await fits(page);
  await shot(page,'tasks');
  // A second press on the active button closes the panel, and that is remembered.
  await button(page,'태스크').click();
  expect(await panel(page).isVisible()).toBe(false);
  expect(await pressed(page)).toEqual(['false','false','false']);
  expect(await page.evaluate(()=>localStorage.getItem('agentos.chat.side'))).toBe('closed');
  expect((await page.locator('.chat-main').boundingBox())!.width).toBeGreaterThan(880);
  // The context indicator under the composer opens 컨텍스트 only: no popover of its own.
  const ring=page.locator('.chat-ring');
  expect(await ring.getAttribute('popovertarget')).toBeNull();
  expect(await page.locator('.chat-usage-panel').count()).toBe(0);
  await ring.click();
  await only(page,'context');
  expect(await title(page)).toBe('컨텍스트');
  expect(await ring.getAttribute('aria-pressed')).toBe('true');
  await expect.poll(()=>panel(page).locator('.chat-side-usage').innerText()).toMatch(/24% 사용됨\s*4\.8만 \/ 20만/);
  // The breakdown: one compact row per part (a colour dot, the name, tokens in 만/천 and the share), then the buffer and free room.
  const parts=await panel(page).locator('.chat-side-parts>li').evaluateAll(nodes=>nodes.map(node=>(node.textContent??'').replace(/\s+/g,' ').trim()));
  expect(parts).toEqual(['메시지 69.1천5%','도구 호출·결과 92.1만11%','요약(압축본)3.1천2%','시스템 프롬프트2.9천1%','기본 도구 137.4천4%','메모리 도구 (Agent Vault) 31.2천<1%','확장 도구 2980<1%','메모리 지침1.9천<1%','자동 압축 버퍼11만55%','여유 공간4.2만21%']);
  for(const row of await panel(page).locator('.chat-side-part').all())expect((await row.boundingBox())!.height).toBeLessThanOrEqual(24);
  expect(await panel(page).locator('.chat-side-bar i').count()).toBe(10);
  // No number twice: the notes no longer repeat the measured total or the threshold the select already shows.
  for(const note of await panel(page).locator('.chat-side-note').allInnerTexts()){expect(note).not.toContain('4.8만');expect(note).not.toContain('45%');}
  expect(await panel(page).innerText()).toMatch(/그저께 압축됨\s*·\s*자동\s*·\s*14만 → 3\.8만 \(−73%\)\s*·\s*모두 2회/);
  // The threshold is an AgentOS-wide setting: shown here, changed in 설정 › 에이전트 (no select in the chat).
  expect(await panel(page).getByRole('combobox').count()).toBe(0);
  expect((await panel(page).locator('.chat-side-threshold').innerText()).replace(/\s+/g,' ')).toMatch(/^자동 압축 기준 45% · 9만 설정에서 변경 ↗$/);
  expect(await panel(page).locator('.chat-side-threshold a').getAttribute('href')).toBe('/agent-settings/agent');
  await panel(page).locator('[data-part="tools"] button').click();
  expect(await panel(page).locator('[data-part="tools"] .chat-side-items li').count()).toBe(13);
  expect(requests.some(item=>/\/api\/native-agent\/sessions\/[^/]+\/context$/.test(item))).toBe(true);
  await panel(page).locator('[data-part="tools"] button').click();
  await fits(page);
  await shot(page,'context');
  bodies.length=0;
  await panel(page).getByRole('button',{name:'지금 압축'}).click();
  await expect.poll(()=>bodies.find(item=>item.path.endsWith('/messages'))?.body).toMatchObject({message:'/compact'});
  // The panel button switches to 세션 정보 and the ring is no longer pressed; the ring pressed while its view shows closes the panel.
  await button(page,'세션 정보').click();
  await only(page,'session');
  expect(await ring.getAttribute('aria-pressed')).toBe('false');
  await ring.click();await only(page,'context');
  await ring.click();
  expect(await panel(page).isVisible()).toBe(false);
  // 브라우저 is a view of its own, reached from 세션 정보's 표시.
  await button(page,'세션 정보').click();
  await panel(page).locator('.chat-side-row',{hasText:'브라우저 화면'}).getByRole('button',{name:'보기'}).click();
  await only(page,'browser');
  expect(await title(page)).toBe('브라우저');
  await page.waitForTimeout(300);
  await shot(page,'browser');
  // The last view is remembered across reloads (the keyboard works the buttons too).
  await button(page,'태스크').focus();
  await page.keyboard.press('Enter');
  await only(page,'tasks');
  expect(await page.evaluate(()=>localStorage.getItem('agentos.chat.side'))).toBe('tasks');
  await page.reload();await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});await page.waitForTimeout(150);
  await only(page,'tasks');
  // The old collapsed-sections state is gone: never written.
  expect(await page.evaluate(()=>localStorage.getItem('agentos.chat.side.sections'))).toBeNull();
  await page.close();
 },90_000);

 it('reads old stored state: "open" of the single-column panel shows 세션 정보 and a stale sections list is ignored',async()=>{
  const page=await open(1200,{stored:{'agentos.chat.side':'open','agentos.chat.side.sections':'["environment","context","sources"]'}});
  await only(page,'session');
  // Only 생각 표시 (작업 폴더로 제한 and 빠른 모드 are in 설정 › 에이전트).
  expect(await panel(page).locator('.chat-side-switch').count()).toBe(1);
  await page.close();
 },60_000);

 it('opens 브라우저 by itself when the agent uses the browser beside a closed wide panel, without remembering it',async()=>{
  // The fixture's first conversation and its main run, then a browser step arriving on the live stream.
  const sessions=answer('GET','/api/native-agent/sessions',new URLSearchParams())!.body as {items:{id:string;parentSessionId:string|null}[]};
  const session=sessions.items.find(item=>item.parentSessionId===null)!.id;
  const snapshot=answer('GET','/api/native-agent/sessions/'+session,new URLSearchParams())!.body as {runs:{id:string;parentRunId:string|null}[]};
  // The server only streams what is newer than the snapshot (its lastSeq is 40).
  const event={seq:41,sessionId:session,runId:snapshot.runs.find(run=>run.parentRunId===null)!.id,parentRunId:null,role:'main',type:'tool.start',payload:{toolCallId:'b1',name:'browser',input:{action:'open',url:'https://example.com'}},at:'2026-12-09T09:29:00.000Z'};
  const page=await open(1200,{stored:{'agentos.chat.side':'closed'},stream:'event: ready\ndata: {}\n\nevent: native\ndata: '+JSON.stringify(event)+'\n\n'});
  await only(page,'browser');
  expect(await title(page)).toBe('브라우저');
  expect(await page.evaluate(()=>localStorage.getItem('agentos.chat.side'))).toBe('closed');
  await page.close();
 },60_000);

 it('tarsus-header-icons: accessible symbols fit a 390px window in both themes',async()=>{
  const page=await open(390);
  for(const theme of ['light','dark']){
   await page.locator('#audit-window').evaluate((node,value)=>node.setAttribute('data-color-scheme',value),theme);
   const tools=page.locator('.chat-main-tools');
   for(const name of ['내보내기','출처','태스크','변경 사항','세션 정보']){
    const control=name==='내보내기'?tools.getByLabel(name,{exact:true}):tools.getByRole('button',{name:new RegExp('^'+name)});
    expect(await control.count()).toBe(1);
    expect(await control.getAttribute(name==='내보내기'?'title':'data-chat-tooltip')).toBeTruthy();
    expect(await control.locator('svg').count()).toBe(1);
   }
   const boxes=await tools.locator('.chat-header-symbol, .chat-side-toggle-button').evaluateAll(nodes=>nodes.map(node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};}));
   for(const box of boxes){expect(box.width).toBe(32);expect(box.height).toBe(32);}
   for(const [i,a] of boxes.entries())for(const b of boxes.slice(i+1))expect(Math.min(a.right,b.right)-Math.max(a.left,b.left)>0.5&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>0.5).toBe(false);
   await fits(page);
  }
  await page.close();
 },60_000);

 it('covers a narrow conversation only when asked, one view at a time, and never scrolls sideways at 420, 760 or 1200',async()=>{
  const page=await open(420);
  const frame=()=>page.locator('#audit-content').boundingBox();
  // Remembered open for wide windows, but a narrow window starts with the conversation.
  expect(await panel(page).isVisible()).toBe(false);
  await fits(page);
  const box=(await button(page,'세션 정보').boundingBox())!,content=(await frame())!;
  expect(box.x+box.width).toBeLessThanOrEqual(content.x+content.width+0.5);
  await button(page,'태스크').click();
  await only(page,'tasks');
  expect(await panel(page).evaluate(node=>getComputedStyle(node).position)).toBe('absolute');
  const side=(await panel(page).boundingBox())!;
  expect(side.x).toBeGreaterThanOrEqual(content.x-0.5);expect(side.x+side.width).toBeLessThanOrEqual(content.x+content.width+0.5);
  // The overlay takes the keyboard (its title); Escape closes it and gives the keyboard back to 태스크.
  await expect.poll(()=>page.evaluate(()=>document.activeElement?.classList.contains('chat-side-title'))).toBe(true);
  await fits(page);
  await page.locator('#audit-window').screenshot({path:'/tmp/agentos-sidebar-420.png'});
  await page.keyboard.press('Escape');
  expect(await panel(page).isVisible()).toBe(false);
  expect(await button(page,'태스크').evaluate(node=>node===document.activeElement)).toBe(true);
  // The context indicator opens 컨텍스트 over the conversation; the close button closes it.
  await page.locator('.chat-ring').click();
  await only(page,'context');
  await expect.poll(()=>panel(page).locator('.chat-side-usage').innerText()).toMatch(/24% 사용됨\s*4\.8만 \/ 20만/);
  await fits(page);
  await panel(page).getByRole('button',{name:'사이드 패널 닫기'}).click();
  expect(await panel(page).isVisible()).toBe(false);
  // 760: still an overlay; the panel button shows 세션 정보 there. 1200: a column again with the view picked last.
  await resize(page,760);
  expect(await panel(page).isVisible()).toBe(false);
  await button(page,'세션 정보').click();
  await only(page,'session');
  expect(await panel(page).evaluate(node=>getComputedStyle(node).position)).toBe('absolute');
  await fits(page);
  await resize(page,1200);
  await only(page,'session');
  expect(await panel(page).evaluate(node=>getComputedStyle(node).position)).not.toBe('absolute');
  await fits(page);
  await page.close();
 },60_000);

 it('drops the duplicated chrome: no 실시간 label, no environment chips, no composer footnote; Shift+Enter lives on the textarea',async()=>{
  const page=await open(1200);
  const head=await page.locator('.chat-main-head').innerText();
  expect(head).not.toContain('실시간');
  expect(head).not.toContain('베어메탈');
  expect(await page.locator('.chat-live,.chat-scope,.chat-composer-note').count()).toBe(0);
  const status=await page.locator('.chat-composer-status').innerText();
  for(const gone of ['베어메탈','호스트 전체','Shift+Enter','이 컴퓨터에서 실행'])expect(status).not.toContain(gone);
  // Short: "Sonnet 4.5 높음" and the ring; the context share is in the ring's name and tooltip.
  // The sub-agents at work are counted by the header's 태스크 button, not by a chip here as well.
  expect(status).toMatch(/^\s*❓\s*질문\s*4\s*(?:진행\s*(?:\d+\s*)?)?Sonnet 4\.5\s*높음/);
  expect(status).not.toContain('하위 에이전트');
  expect(status).not.toMatch(/Claude|추론|컨텍스트/);
  expect(await page.locator('.chat-ring').getAttribute('aria-label')).toMatch(/^컨텍스트 24% 사용/);
  // Fast mode is off in the fixture, so its chip is absent.
  expect(await page.locator('.chat-composer-status .chat-mode-chip').count()).toBe(0);
  expect(await page.locator('.chat-composer textarea').getAttribute('title')).toContain('Shift+Enter 줄바꿈');
  // The header keeps 내보내기, 출처, 태스크 and the panel button.
  expect(await page.locator('.chat-main-tools').getByLabel('내보내기',{exact:true}).count()).toBe(1);
  for(const name of ['출처','태스크','변경 사항'])expect(await page.locator('.chat-main-tools').getByRole('button',{name:new RegExp('^'+name)}).count()).toBe(1);
  expect(await button(page,'세션 정보').count()).toBe(1);
  await page.close();
 },60_000);
});
