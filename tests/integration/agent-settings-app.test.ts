import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';
import {antigravityGemini} from '@agent-os/contracts/antigravity-gemini';
import {settingsCatalogue} from './settings-catalogue-fixtures.ts';

/*
 * The settings that left the agent chat (owner, 2026-12-19: "채팅창은 채팅과 히스토리만, 메신저·에이전트 설정은 설정에서") are all in the
 * 설정 app: 설정 › 에이전트 (the agent-wide settings as seven tabs, each row saved through the settings catalogue), 설정 › 메신저 연결 and
 * 설정 › AgentOS 업그레이드. Real routes and stylesheets in Chrome, fed the audit fixtures; every write is recorded.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('설정 app: the agent and messenger settings moved out of the chat',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 const bodies:{path:string;method:string;body:Record<string,unknown>}[]=[];
 /** Extra answers for one page (a release-bundle install: /api/upgrade is 404, the update plugin knows the versions). */
 let override:((path:string)=>{status:number;body:unknown}|null)|null=null;
 async function open(path:string,ready:string):Promise<Page>{
  const page=await browser.newPage({viewport:{width:1400,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.clock.setFixedTime(new Date('2026-12-09T09:30:00.000Z'));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if(request.method()!=='GET'){
    const body=JSON.parse(request.postData()??'{}') as Record<string,unknown>;
    bodies.push({path:url.pathname,method:request.method(),body});
    const saved=url.pathname.startsWith('/api/agentos-settings/')?{key:decodeURIComponent(url.pathname.split('/').at(-1)!),old:false,new:body.value,changed:true,message:'저장했습니다.'}:answer('GET',url.pathname,new URLSearchParams())?.body??{};
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(saved)});
   }
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const special=override?.(url.pathname);if(special)return route.fulfill({status:special.status,contentType:'application/json',body:JSON.stringify(special.body)});
   const reply=answer('GET',url.pathname,url.searchParams);
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=1200&height=900`);
  await page.waitForSelector(ready,{timeout:20_000});
  await page.waitForTimeout(300);
  return page;
 }
 const last=(path:string)=>bodies.filter(item=>item.path===path).at(-1)?.body;

 it('설정 › 에이전트 gathers the agent-wide settings in tabs and saves each row through the settings catalogue',async()=>{
  const page=await open('/agent-settings/agent','.agent-global-settings .chat-env');
  const pane=page.locator('.agent-global-settings'),shown=pane.locator('.mac-tab-panel:not([hidden])');
  const tabs=pane.getByRole('tablist',{name:'에이전트 설정 분류'}),tab=(name:string)=>tabs.getByRole('tab',{name:new RegExp('^'+name)});
  // Seven tabs (owner, 2026-12-20: "여러 탭으로 나눠서 가독성"); 기본 first, with where the agent runs and voice.
  expect(await tabs.getByRole('tab').allTextContents()).toEqual(['기본','모델·추론','장애 대비','권한·안전','컨텍스트·압축','도구','고급']);
  expect(await tab('기본').getAttribute('aria-selected')).toBe('true');
  expect(await shown.locator('.chat-env').innerText()).toContain('베어메탈');
  expect(await shown.locator('summary',{hasText:/^음성/}).count()).toBe(1);
  expect((await shown.locator('.aos-item').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('data-key')))).slice(0,2)).toEqual(['agent.enabled','agent.defaultModel']);
  expect(await shown.getByRole('switch',{name:'에이전트 켜기 (agent.enabled)'}).count()).toBe(1);
  // The 모델 등급 keys are that screen's, not rows here; a key the table does not name yet is under 고급 › 그 밖의 설정.
  expect(await pane.locator('[data-key="agent.modelEscalation"]').count()).toBe(0);
  expect(await pane.locator('.mac-group',{has:page.locator('[data-key="agent.experimentalReplay"]')}).locator('.mac-group-title').innerText()).toBe('그 밖의 설정');
  // 작업 중에 보낸 메시지 (기본): saved at once through the catalogue.
  bodies.length=0;
  await shown.getByRole('combobox',{name:'작업 중에 보낸 메시지 (agent.queueMode)'}).selectOption('followUp');
  await expect.poll(()=>last('/api/agentos-settings/agent.queueMode')).toEqual({value:'followUp'});
  // 모델·추론: 추론 강도 differs from its default (a dot on the row and on the tab), 빠른 모드 is a switch; ←/→ move between tabs.
  await tab('기본').focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(()=>tab('모델·추론').getAttribute('aria-selected')).toBe('true');
  expect(await tab('모델·추론').locator('.mac-dot').count()).toBe(1);
  expect(await shown.locator('[data-key="agent.effort"][data-changed]').count()).toBe(1);
  await shown.getByRole('combobox',{name:'추론 강도 (agent.effort)'}).selectOption('low');
  await expect.poll(()=>last('/api/agentos-settings/agent.effort')).toEqual({value:'low'});
  await shown.getByRole('switch',{name:'빠른 모드 (agent.fast)'}).click();
  await expect.poll(()=>last('/api/agentos-settings/agent.fast')).toEqual({value:true});
  // 기본값으로 puts this tab's changed rows back after a confirmation naming them.
  const dialogs:string[]=[];
  page.once('dialog',dialog=>{dialogs.push(dialog.message());void dialog.accept();});
  bodies.length=0;
  await shown.getByRole('button',{name:'기본값으로'}).click();
  await expect.poll(()=>last('/api/agentos-settings/agent.effort')).toEqual({value:'auto'});
  expect(dialogs[0]).toContain('추론 강도');
  // 컨텍스트·압축: 자동 압축 기준 (was a select in the chat's 컨텍스트 view).
  await tab('컨텍스트·압축').click();
  await shown.getByRole('combobox',{name:'자동 압축 기준 (agent.compactAt)'}).selectOption('0.6');
  await expect.poll(()=>last('/api/agentos-settings/agent.compactAt')).toEqual({value:0.6});
  // Links to the neighbouring items instead of copies of them.
  const links=pane.locator('.agent-global-links');
  for(const [name,href] of [['메신저 연결','/agent-settings/messengers'],['AI 프로바이더','/model-connections'],['모델 등급','/agent-settings/model-tiers'],['도구·스킬','/tools']] as const)
   expect(await links.getByRole('link',{name,exact:true}).getAttribute('href'),name).toBe(href);
  expect(await page.locator('#audit-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.locator('#audit-window').screenshot({path:'/tmp/agentos-settings-agent.png'});
  await page.close();
  // A #key link opens the tab holding that key and points at its row.
  const linked=await open('/agent-settings/agent#agent.compactFormat','.agent-global-settings .mac-tabs');
  await expect.poll(()=>linked.getByRole('tab',{name:/^컨텍스트·압축/}).getAttribute('aria-selected')).toBe('true');
  await expect.poll(()=>linked.locator('[data-key="agent.compactFormat"]').isVisible()).toBe(true);
  await linked.close();
 },90_000);

 it('기본 모델 keeps the Gemini API and the Antigravity CLI apart and saves the connection of the chosen one',async()=>{
  const api='00000000-0000-4000-8000-0000000000a1',cli='00000000-0000-4000-8000-0000000000a2',model='gemini-3.8-flash';
  const items=[{id:api,label:'Gemini API',providerId:'google',status:'configured',models:[{id:model,name:'Gemini Flash',reasoning:true}]},{id:cli,label:'Gemini (Antigravity CLI)',providerId:antigravityGemini.providerId,status:'configured',models:[{id:model,name:'Gemini Flash',reasoning:false}]}];
  override=path=>path==='/api/model-connections'?{status:200,body:{items}}:path==='/api/agentos-settings'?{status:200,body:settingsCatalogue({connectionId:cli,model})}:null;
  try{
   const page=await open('/agent-settings/agent','[data-key="agent.defaultModel"]');
   const picker=page.getByRole('combobox',{name:'기본 모델 (agent.defaultModel)'});
   await expect.poll(()=>picker.locator('option:checked').innerText()).toBe('Gemini Flash · Antigravity CLI');
   expect(await page.getByRole('combobox',{name:'프로바이더',exact:true}).locator('option').count()).toBe(2);
   bodies.length=0;
   await picker.selectOption({label:'Gemini Flash · Gemini API'});
   await expect.poll(()=>last('/api/agentos-settings/agent.defaultModel')).toEqual({value:{connectionId:api,model}});
   // The CLI model takes no effort level: only its own default is offered.
   await page.getByRole('tab',{name:/^모델·추론/}).click();
   const effort=page.getByRole('combobox',{name:'추론 강도 (agent.effort)'});
   expect(await effort.locator('option').first().innerText()).toContain('CLI 기본값');
   expect(await effort.locator('option').evaluateAll(options=>options.map(option=>(option as HTMLOptionElement).value))).toEqual(['auto']);
   await page.close();
  }finally{override=null;}
 },60_000);

 it('설정 › 메신저 연결 has the Discord, Telegram and Slack cards and saves them; 설정 › 업데이트 of a source install has the release switch',async()=>{
  const page=await open('/agent-settings/messengers','.messenger-settings summary');
  const pane=page.locator('.messenger-settings');
  expect(await pane.locator('summary').allInnerTexts()).toEqual(expect.arrayContaining(['Discord 연결 · 연결됨',expect.stringMatching(/^Telegram 연결/),expect.stringMatching(/^Slack 연결/)]));
  expect(await pane.innerText()).not.toContain('에이전트 채팅');
  await pane.locator('summary',{hasText:'Discord 연결'}).click();
  bodies.length=0;
  await pane.getByRole('button',{name:'Discord 설정 저장'}).click();
  await expect.poll(()=>last('/api/native-agent/discord')).toMatchObject({enabled:true});
  await page.close();
  override=path=>path==='/api/plugins/agent-update/status'?{status:200,body:{installMethod:'source',applies:true,guidance:'',settings:{channel:'stable',auto:'check'},last:null,checking:false,applyCommand:'upgrade.autoRelease',
    releases:{auto:true,intervalHours:6,remote:'origin',installedVersion:'v0.1.36',latestTag:'v0.1.36',lastCheckAt:'2026-12-09T08:00:00.000Z',nextCheckAt:null,checking:false,lastResult:{state:'up_to_date',message:'설치된 버전이 최신입니다.',tag:'v0.1.36',at:'2026-12-09T08:00:00.000Z'}}}}:null;
  try{
   const upgrades=await open('/agent-settings/update','.agent-update-panel .upgrade-history');
   const auto=upgrades.getByRole('switch',{name:/새 릴리스 태그 자동 적용/});
   expect(await auto.getAttribute('aria-checked')??String(await auto.isChecked())).toBe('true');
   // The switch is there once: the proposals under 고급 do not repeat it.
   expect(await upgrades.locator('.agent-update-panel').getByRole('switch').count()).toBe(1);
   bodies.length=0;
   await auto.click();
   await expect.poll(()=>last('/api/upgrade/releases')).toEqual({auto:false});
   await upgrades.close();
  }finally{override=null;}
 },90_000);

 it('설정 › 업데이트 on a release-bundle install: versions, history, automatic updates as stored, no "source (git) only" error (owner, 2026-12-20)',async()=>{
  override=path=>path==='/api/upgrade'?{status:404,body:{error:{code:'not_found',message:'업그레이드 기록은 소스(git) 설치에만 있습니다.'}}}
   :path==='/api/plugins/agent-update/progress'?{status:200,body:{format:1,now:'2026-12-20T00:00:00.000Z',running:'0.1.40',update:null,drain:null,blocked:null}}
   :path==='/api/plugins/agent-update/status'?{status:200,body:{installMethod:'npm',applies:true,guidance:'',settings:{channel:'stable',auto:'apply'},checking:false,applyCommand:'agentos update',
     last:{at:'2026-12-19T15:59:52.367Z',channel:'stable',distTag:'latest',current:'0.1.40',latest:'0.1.41',available:true,downloaded:'0.1.41',error:null,source:'github'},
     kept:{name:'agentos-fake',current:'0.1.40',previous:'0.1.39',rollbackTarget:'0.1.39',keep:3,items:[{version:'0.1.40',installedAt:'2026-12-19T15:55:00.000Z',current:true,previous:false,rolledBack:0,bundle:true,compat:null},{version:'0.1.39',installedAt:'2026-12-19T09:49:00.000Z',current:false,previous:true,rolledBack:0,bundle:true,compat:{downgrade:true,ok:true,reason:null,migrations:['0061_add.sql'],breaking:[]}}]},
     installed:{releases:[{version:'0.1.40',installedAt:'2026-12-19T15:55:00.000Z'},{version:'0.1.39',installedAt:'2026-12-19T09:49:00.000Z'}],last:{at:'2026-12-19T15:55:00.000Z',from:'0.1.39',to:'0.1.40',outcome:'succeeded',error:null},rolledBack:{'0.1.18':1}}}}
   :null;
  try{
   const page=await open('/agent-settings/update','.agent-update-history');
   const pane=page.locator('.agent-update-panel'),text=await pane.innerText();
   expect(text).not.toContain('소스(git) 설치에만');
   expect(text).not.toContain('받을 수 없습니다');
   expect(text).toContain('릴리스 번들');expect(text).toContain('최신 릴리스');expect(text).not.toContain('레지스트리 최신');
   expect(text).toMatch(/현재 버전\s*0\.1\.40/);expect(text).toContain('0.1.41');
   expect(await pane.locator('.agent-update-history li').allInnerTexts()).toEqual([expect.stringContaining('0.1.40'),expect.stringContaining('0.1.39')]);
   expect(await pane.locator('[role="alert"]').count()).toBe(0);
   // The stored choice is what the screen shows; looking never installs, so there is no "확인·적용".
   expect(await page.getByRole('combobox',{name:/^자동 업데이트/}).inputValue()).toBe('apply');
   expect(await page.getByRole('button',{name:'새 버전 확인',exact:true}).count()).toBe(1);
   expect(await page.getByRole('button',{name:/확인·적용/}).count()).toBe(0);
   // Going back starts only after the owner says the database is not migrated back.
   bodies.length=0;
   await page.getByRole('button',{name:'0.1.39(으)로 되돌리기'}).click();
   const ask=page.getByRole('group',{name:'0.1.39 되돌리기 확인'}),go=ask.getByRole('button',{name:'0.1.39(으)로 되돌리기'});
   expect(await ask.innerText()).toContain('DB 마이그레이션은 되돌리지 않습니다');
   expect(await go.isDisabled()).toBe(true);
   await ask.getByRole('checkbox').check();
   await go.click();
   await expect.poll(()=>last('/api/plugins/agent-update/rollback')).toEqual({version:'0.1.39',acknowledge:true});
   await page.close();
  }finally{override=null;}
 },90_000);

 it('lists 에이전트 and 업데이트 in the settings sidebar next to 메신저 연결',async()=>{
  const page=await open('/agent-settings','a[href="/agent-settings/agent"]');
  for(const href of ['/agent-settings/agent','/agent-settings/update','/agent-settings/messengers'])expect(await page.locator(`a[href="${href}"]`).count(),href).toBeGreaterThan(0);
  await page.close();
 },60_000);
});
