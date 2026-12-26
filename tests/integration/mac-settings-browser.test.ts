import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';

/*
 * 설정 (control-panel.tsx on the mac-app kit) in real Chrome, through the ui-window-audit harness (real routes and stylesheets,
 * fixture API): the sidebar (search, account card, the two areas as tabs, items), the detail pane with ‹ ›, keyboard movement in the sidebar, search
 * filtering with highlighted names, and the iOS-style list → detail navigation of a narrow window and the mobile shell.
 * Screenshots go to SETTINGS_SHOTS_DIR (default /tmp/agentos-settings-shots), with a few kit apps beside the settings.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const shots=process.env.SETTINGS_SHOTS_DIR??'/tmp/agentos-settings-shots';
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('설정 app (macOS System Settings layout)',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
  await mkdir(shots,{recursive:true});
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(path:string,width:number,{mobile=false,height=760}:{mobile?:boolean;height?:number}={}):Promise<Page>{
  const page=await browser.newPage({viewport:mobile?{width,height:width<=430?844:1024}:{width:Math.max(width+80,1280),height:height+80},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   return reply?route.fulfill({status:reply.status??200,contentType:'application/json',body:JSON.stringify(reply.body)}):route.fulfill({status:404,contentType:'application/json',body:JSON.stringify({error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width}&height=${height}${mobile?'&mobile=1':''}`);
  await page.waitForSelector('#audit-content .mac-app',{timeout:20_000});
  await page.waitForTimeout(600);
  return page;
 }
 const title=(page:Page)=>page.locator('.mac-toolbar h1').textContent();
 const shot=(page:Page,name:string,mobile=false)=>mobile?page.screenshot({path:`${shots}/${name}.png`}):page.locator('#audit-window').screenshot({path:`${shots}/${name}.png`});

 it('shows the sidebar beside the pane, moves with ‹ › and the arrow keys, and searches',async()=>{
  const page=await open('/agent-settings',1200);
  const sidebar=page.getByRole('navigation',{name:'설정 항목'});
  expect(await title(page)).toBe('설정');
  expect(await sidebar.isVisible()).toBe(true);
  expect(await page.locator('.mac-content').isVisible()).toBe(true);
  expect(await sidebar.locator('.settings-account-name').textContent()).toBe('소유자');
  // Two areas as tabs over the list (owner, 2026-12-20): 에이전트 (models, providers, the agent, tools) first, AgentOS beside it.
  const areas=sidebar.getByRole('tablist',{name:'설정 영역'});
  expect(await areas.getByRole('tab').allTextContents()).toEqual(['에이전트','AgentOS']);
  expect(await areas.getByRole('tab',{name:'에이전트'}).getAttribute('aria-selected')).toBe('true');
  // Each section of the area, each item a coloured icon and a name; the account sits in the card, not the list; the other area's
  // related items come last as links.
  expect(await sidebar.locator('.mac-source-group-title').allTextContents()).toEqual(['모델','에이전트','도구','다른 영역의 관련 항목']);
  expect((await sidebar.locator('.mac-source-group').first().locator('.mac-source-item').allTextContents()).map(text=>text.replace('↗','').trim())).toEqual(['AI 프로바이더','모델 등급','작업별 모델 표','CLI 계정']);
  expect(await sidebar.locator('.mac-source-item .mac-app-icon').count()).toBe(await sidebar.locator('.mac-source-item').count());
  // The overview names both areas.
  expect(await page.locator('.settings-overview .settings-area>h2').allTextContents()).toEqual(['에이전트','AgentOS']);
  await shot(page,'settings-1200-home');
  // ←/→ switch the area; its items replace the list.
  await areas.getByRole('tab',{name:'에이전트'}).focus();
  await page.keyboard.press('ArrowRight');
  expect(await areas.getByRole('tab',{name:'AgentOS'}).getAttribute('aria-selected')).toBe('true');
  expect(await sidebar.locator('.mac-source-group-title').allTextContents()).toEqual(['시스템','계정·보안','표시','저장소·지식','연결','자동화','실행 환경','진단','다른 영역의 관련 항목']);
  await shot(page,'settings-1200-agentos');
  const back=page.getByRole('button',{name:'뒤로'}),forward=page.getByRole('button',{name:'앞으로'});
  expect(await back.isDisabled()).toBe(true);
  await sidebar.getByRole('link',{name:'SSH 연결'}).click();
  await expect.poll(()=>title(page)).toBe('SSH 연결');
  expect(await sidebar.getByRole('link',{name:'SSH 연결'}).getAttribute('aria-current')).toBe('page');
  // Arrow keys move the selection in the sidebar and keep focus there.
  await sidebar.getByRole('link',{name:'SSH 연결'}).focus();
  await page.keyboard.press('ArrowDown');
  await expect.poll(()=>title(page)).toBe('Git 소스');
  await page.keyboard.press('ArrowDown');
  await expect.poll(()=>title(page)).toBe('실행 환경');
  expect(await page.evaluate(()=>document.activeElement?.getAttribute('data-mac-item'))).toBe('environment');
  expect(await page.locator('.mac-group .mac-row').count()).toBeGreaterThan(2);
  await shot(page,'settings-1200-environment');
  await page.keyboard.press('ArrowUp');
  await expect.poll(()=>title(page)).toBe('Git 소스');
  await back.click();
  await expect.poll(()=>title(page)).toBe('실행 환경');
  expect(await forward.isDisabled()).toBe(false);
  await forward.click();
  await expect.poll(()=>title(page)).toBe('Git 소스');
  // A cross-listed item opens in its own area: the list switches there with it.
  await areas.getByRole('tab',{name:'에이전트'}).click();
  await sidebar.getByRole('link',{name:/^고급 설정/}).click();
  await expect.poll(()=>title(page)).toBe('고급 설정');
  expect(await areas.getByRole('tab',{name:'AgentOS'}).getAttribute('aria-selected')).toBe('true');
  // Search looks in both areas at once, by name, summary and setting keys, and highlights the name; Enter opens the first result.
  const search=page.getByRole('searchbox',{name:'설정 검색'});
  await search.fill('hooks.enabled');
  await expect.poll(()=>sidebar.locator('.mac-source-item').allTextContents()).toEqual(['OpenClaw 웹훅']);
  await search.fill('웹훅');
  await expect.poll(()=>sidebar.locator('.mac-source-item').allTextContents()).toContain('OpenClaw 웹훅');
  expect(await sidebar.locator('.mac-source-item mark').first().textContent()).toBe('웹훅');
  await search.fill('tailscale');
  await expect.poll(()=>sidebar.locator('.mac-source-item').allTextContents()).toContain('원격 접속');
  // …and the tabs of the two tabbed pages and single setting keys, each opening the page on its tab.
  await search.fill('압축');
  await expect.poll(()=>sidebar.locator('.mac-source-group-title').allTextContents()).toEqual(expect.arrayContaining(['에이전트','탭','설정 키']));
  expect(await sidebar.locator('.mac-source-item').allTextContents()).toContain('에이전트 › 컨텍스트·압축');
  await shot(page,'settings-1200-search');
  await sidebar.getByRole('link',{name:'에이전트 › 컨텍스트·압축',exact:true}).click();
  await expect.poll(()=>title(page)).toBe('에이전트');
  await expect.poll(()=>page.getByRole('tab',{name:/^컨텍스트·압축/}).getAttribute('aria-selected')).toBe('true');
  await search.fill('agent.fast');
  await sidebar.getByRole('link',{name:/^빠른 모드/}).click();
  await expect.poll(()=>page.getByRole('tab',{name:/^모델·추론/}).getAttribute('aria-selected')).toBe('true');
  await expect.poll(()=>page.locator('[data-key="agent.fast"]').isVisible()).toBe(true);
  await search.fill('hooks.enabled');
  await search.press('Enter');
  await expect.poll(()=>title(page)).toBe('OpenClaw 웹훅');
  await search.press('Escape');
  expect(await search.inputValue()).toBe('');
  await page.close();
 },90_000);

 it('opens a saved or linked detail route in its own area, and a #tab link on that tab',async()=>{
  for(const [path,area,heading,tab] of [['/agent-settings/update','AgentOS','업데이트',null],['/agent-settings/model-tiers','에이전트','모델 등급',null],['/agent-settings/agent#safety','에이전트','에이전트','권한·안전'],['/agent-settings/agentos-settings#messengers','AgentOS','고급 설정','메신저']] as const){
   const page=await open(path,1200);
   await expect.poll(()=>title(page)).toBe(heading);
   expect(await page.getByRole('tablist',{name:'설정 영역'}).getByRole('tab',{name:area}).getAttribute('aria-selected'),path).toBe('true');
   if(tab)await expect.poll(()=>page.locator('.mac-content').getByRole('tab',{name:new RegExp('^'+tab)}).getAttribute('aria-selected')).toBe('true');
   await page.close();
  }
 },90_000);

 it('a narrow window and the mobile shell navigate list → detail like iOS Settings',async()=>{
  for(const [width,mobile] of [[420,false],[390,true],[768,true]] as const){
   const page=await open('/agent-settings',width,{mobile});
   const name=`settings-${width}${mobile?'m':''}`;
   const sidebar=page.getByRole('navigation',{name:'설정 항목'});
   expect(await sidebar.isVisible(),name).toBe(true);
   expect(await page.locator('.mac-content').isVisible(),name).toBe(false);
   await shot(page,name+'-list',mobile);
   await sidebar.getByRole('tab',{name:'AgentOS'}).click();
   await sidebar.getByRole('link',{name:'플러그인'}).click();
   await expect.poll(()=>title(page)).toBe('플러그인');
   expect(await sidebar.isVisible(),name).toBe(false);
   expect(await page.locator('.mac-content').isVisible(),name).toBe(true);
   const back=page.locator('.mac-back-link');
   expect(await back.isVisible(),name).toBe(true);
   expect(await page.evaluate(()=>document.activeElement?.classList.contains('mac-content')),name).toBe(true);
   await shot(page,name+'-detail',mobile);
   await back.click();
   await expect.poll(()=>title(page)).toBe('설정');
   expect(await sidebar.isVisible(),name).toBe(true);
   expect(await page.evaluate(()=>document.activeElement?.getAttribute('data-mac-item')),name).toBe('plugins');
   expect(await sidebar.getByRole('tab',{name:'AgentOS'}).getAttribute('aria-selected'),name).toBe('true');
   await page.close();
  }
 },120_000);

 it('apps on the kit: toolbar, source-list sidebar and content (screenshots)',async()=>{
  for(const [path,name,select] of [['/stats','usage-stats','모델'],['/projects','projects','활성'],['/vault','agent-vault','검색'],['/agent-settings/feeds','settings-feeds',null],['/agent-settings/plugins','settings-plugins',null]] as const){
   const page=await open(path,1200,{height:820});
   expect(await page.locator('.mac-toolbar h1').isVisible(),name).toBe(true);
   if(select){
    await page.locator('.mac-sidebar .mac-source-item',{hasText:select}).first().click();
    await page.waitForTimeout(400);
    expect(await page.locator('.mac-sidebar .mac-source-item',{hasText:select}).first().evaluate(node=>node.getAttribute('aria-current')??node.getAttribute('aria-selected')),name).toMatch(/true|page/);
   }
   await shot(page,name+'-1200');
   await page.close();
  }
 },120_000);
});
