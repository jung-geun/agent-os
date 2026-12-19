import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';

/*
 * The settings that left the agent chat (owner, 2026-12-19: "채팅창은 채팅과 히스토리만, 메신저·에이전트 설정은 설정에서") are all in the
 * 설정 app: 설정 › 에이전트 (the agent form, compaction, the catalogue's 에이전트 group, voice), 설정 › 메신저 연결 and
 * 설정 › AgentOS 업그레이드. Real routes and stylesheets in Chrome, fed the audit fixtures; every write is recorded.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('설정 app: the agent and messenger settings moved out of the chat',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:'/tmp/agentos-ui-audit-vite',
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

 it('설정 › 에이전트 gathers the agent-wide settings and saves each of them',async()=>{
  const page=await open('/agent-settings/agent','.agent-global-settings .chat-env');
  const pane=page.locator('.agent-global-settings');
  // Where it runs (was the chat settings view's strip), the form unfolded, compaction, voice and the catalogue's 에이전트 group.
  expect(await pane.locator('.chat-env').innerText()).toContain('베어메탈');
  const form=pane.locator('details.chat-panel',{has:page.locator('summary',{hasText:'에이전트 설정'})});
  expect(await form.getAttribute('open')).not.toBeNull();
  for(const label of ['에이전트 켜기','작업 폴더로 제한'])expect(await form.getByLabel(label).count(),label).toBe(1);
  expect(await pane.locator('summary',{hasText:/^음성/}).count()).toBe(1);
  // The form's own keys are not repeated in the catalogue rows below it; the rest of the 에이전트 group is.
  await pane.locator('.aos-item[data-key="agent.fast"]').waitFor();
  expect(await pane.locator('.aos-item').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('data-key')))).toEqual(['agent.fast','agent.permissionMode','agent.queueMode']);
  // 에이전트 설정: 추론 강도 and 저장 → the agent config.
  bodies.length=0;
  await form.getByLabel('추론 강도').selectOption('low');
  await form.getByRole('button',{name:'설정 저장'}).click();
  await expect.poll(()=>last('/api/native-agent/config')).toMatchObject({effort:'low',enabled:true});
  // 자동 압축 기준 (was a select in the chat's 컨텍스트 view): saved right away.
  bodies.length=0;
  await pane.getByRole('combobox',{name:'자동 압축 기준'}).selectOption('0.6');
  await expect.poll(()=>last('/api/native-agent/config')).toMatchObject({compactAt:0.6});
  // 빠른 모드 (was a switch in the chat's 세션 정보) and the permission and queue defaults: the AgentOS settings catalogue.
  bodies.length=0;
  await pane.getByRole('switch',{name:'agent.fast'}).click();
  await expect.poll(()=>last('/api/agentos-settings/agent.fast')).toEqual({value:true});
  await pane.getByRole('combobox',{name:'agent.queueMode'}).selectOption('followUp');
  await expect.poll(()=>last('/api/agentos-settings/agent.queueMode')).toEqual({value:'followUp'});
  // Links to the neighbouring items instead of copies of them.
  for(const [name,href] of [['메신저 연결','/agent-settings/messengers'],['AI 프로바이더','/model-connections'],['도구·스킬','/tools']] as const)
   expect(await pane.getByRole('link',{name,exact:true}).getAttribute('href'),name).toBe(href);
  expect(await page.locator('#audit-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.locator('#audit-window').screenshot({path:'/tmp/agentos-settings-agent.png'});
  await page.close();
 },90_000);

 it('설정 › 메신저 연결 has the Discord, Telegram and Slack cards and saves them; 설정 › AgentOS 업그레이드 has the release switch',async()=>{
  const page=await open('/agent-settings/messengers','.messenger-settings summary');
  const pane=page.locator('.messenger-settings');
  expect(await pane.locator('summary').allInnerTexts()).toEqual(expect.arrayContaining(['Discord 연결 · 연결됨',expect.stringMatching(/^Telegram 연결/),expect.stringMatching(/^Slack 연결/)]));
  expect(await pane.innerText()).not.toContain('에이전트 채팅');
  await pane.locator('summary',{hasText:'Discord 연결'}).click();
  bodies.length=0;
  await pane.getByRole('button',{name:'Discord 설정 저장'}).click();
  await expect.poll(()=>last('/api/native-agent/discord')).toMatchObject({enabled:true});
  await page.close();
  const upgrades=await open('/agent-settings/upgrades','.agent-upgrade-settings .upgrade-releases');
  expect(await upgrades.locator('.upgrade-releases-line').innerText()).toContain('자동 업그레이드: 켜짐');
  bodies.length=0;
  await upgrades.getByRole('switch').click();
  await expect.poll(()=>last('/api/upgrade/releases')).toEqual({auto:false});
  await upgrades.close();
 },90_000);

 it('설정 › AgentOS 업그레이드 on a release-bundle install: the installed versions, no "source (git) only" error (owner, 2026-12-20)',async()=>{
  override=path=>path==='/api/upgrade'?{status:404,body:{error:{code:'not_found',message:'업그레이드 기록은 소스(git) 설치에만 있습니다.'}}}
   :path==='/api/plugins/agent-update/status'?{status:200,body:{installMethod:'npm',applies:true,guidance:'',settings:{channel:'stable',auto:'apply'},checking:false,applyCommand:'agentos update',
     last:{at:'2026-12-19T15:59:52.367Z',channel:'stable',distTag:'latest',current:'0.1.40',latest:'0.1.41',available:true,downloaded:'0.1.41',error:null,source:'github'},
     installed:{releases:[{version:'0.1.40',installedAt:'2026-12-19T15:55:00.000Z'},{version:'0.1.39',installedAt:'2026-12-19T09:49:00.000Z'}],last:{at:'2026-12-19T15:55:00.000Z',from:'0.1.39',to:'0.1.40',outcome:'succeeded',error:null},rolledBack:{'0.1.18':1}}}}
   :null;
  try{
   const page=await open('/agent-settings/upgrades','.agent-upgrade-settings .upgrade-history');
   const pane=page.locator('.agent-upgrade-settings');
   await pane.getByRole('heading',{name:/버전별 업데이트 기록 · 2건/}).waitFor();
   const text=await pane.innerText();
   expect(text).not.toContain('소스(git) 설치에만');
   expect(text).not.toContain('받을 수 없습니다');
   expect(text).toContain('설치된 버전 0.1.40');
   expect(text).toContain('최신 릴리스 0.1.41');
   expect(await pane.locator('.installed-list li').allInnerTexts()).toEqual([expect.stringContaining('0.1.40'),expect.stringContaining('0.1.39')]);
   expect(await pane.locator('[role="alert"]').count()).toBe(0);
   await page.close();
   // The update window names where "latest" comes from and what auto=apply does with "check now".
   const update=await open('/agent-settings/update','.mac-group');
   const body=await update.locator('#audit-content').innerText();
   expect(body).toContain('릴리스 번들');expect(body).toContain('최신 릴리스');expect(body).not.toContain('레지스트리 최신');
   expect(await update.getByRole('button',{name:'지금 확인·적용'}).count()).toBe(1);
   await update.close();
  }finally{override=null;}
 },90_000);

 it('lists 에이전트 and AgentOS 업그레이드 in the settings sidebar next to 메신저 연결',async()=>{
  const page=await open('/agent-settings','a[href="/agent-settings/agent"]');
  for(const href of ['/agent-settings/agent','/agent-settings/upgrades','/agent-settings/messengers'])expect(await page.locator(`a[href="${href}"]`).count(),href).toBeGreaterThan(0);
  await page.close();
 },60_000);
});
