import {mkdir,mkdtemp,rm,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page,type Route} from 'playwright';
import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {UpdateProgressRecorder,updateProgressView} from '../../apps/control/src/update-progress.ts';

/*
 * An update of a package install as the owner's open console sees it, in a real browser against a scripted Control whose progress is the
 * real one: the updater's recorder writes into a temporary home and the route answers with the real view of it. Control goes down
 * (connection refused, then 502 of a proxy) and comes back as another version, with another or the same web build; the page must follow
 * the stages, never show a percentage that is not measured, say that it reconnects, load itself again exactly once, say what was
 * updated, and keep what is being typed. Also a way back, an updater of an older version, and a Control without the route.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
// Installed Chrome first, else Playwright's own Chromium (the build server has no Chrome).
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).then(browser=>browser,()=>null);
const shots=process.env.UPDATE_PROGRESS_SHOTS;

interface Fake {mode:'up'|'down'|'gateway';version:string;installed:string;build:string;/** An older Control: no progress route. */old:boolean;operation:unknown;documents:number}
let fake:Fake,home='';
const status=()=>({installMethod:'npm',applies:true,guidance:'',settings:{channel:'stable',auto:'apply',keepReleases:3,watchMinutes:10,periodicCheck:true},intervalHours:24,checking:false,applyCommand:'agentos update',operation:fake.operation,
 last:{at:'2026-12-24T00:00:00.000Z',channel:'stable',distTag:'latest',current:'1.0.0',latest:'1.1.0',available:true,downloaded:null,error:null},installed:{releases:[],last:null,rolledBack:{}},
 kept:{name:'x',current:fake.installed,previous:'0.9.0',rollbackTarget:'0.9.0',keep:3,items:[{version:fake.installed,installedAt:null,current:true,previous:false,rolledBack:0,bundle:false,compat:null},{version:'0.9.0',installedAt:null,current:false,previous:true,rolledBack:0,bundle:false,compat:{downgrade:true,ok:true,reason:null,migrations:[],breaking:[]}}]}});
const releases=()=>({source:'npm',from:'registry.test',items:['1.1.0','1.0.0'].map(version=>({version,publishedAt:null,prerelease:false,notes:null,current:version===fake.installed,kept:false,newer:version>fake.installed,rolledBack:0,installable:true}))});

describe.skipIf(chrome===null)('the update screen through an update',()=>{
 let server:ViteDevServer,browser:Browser,context:BrowserContext|undefined,page:Page,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',cacheDir:join(tmpdir(),'agentos-update-progress-vite'),server:{host:'127.0.0.1',port:0,hmr:false,watch:null,fs:{allow:[root]}},optimizeDeps:{entries:['tests/integration/update-progress-app-entry.tsx']}});
  await server.listen();base='http://127.0.0.1:'+server.config.server.port;
  const address=server.httpServer!.address();if(address&&typeof address==='object')base='http://127.0.0.1:'+address.port;
 },60_000);
 afterAll(async()=>{await context?.close();await server?.close();await browser?.close();if(home)await rm(home,{recursive:true,force:true});});
 beforeEach(async()=>{
  if(home)await rm(home,{recursive:true,force:true});
  home=await mkdtemp(join(tmpdir(),'aos-update-page-'));await mkdir(join(home,'update'),{recursive:true});
  fake={mode:'up',version:'1.0.0',installed:'1.0.0',build:'AAAA1111',old:false,operation:null,documents:0};
 });
 const gate=(route:Route)=>fake.mode==='down'?route.abort('connectionrefused').then(()=>true):fake.mode==='gateway'?route.fulfill({status:502,contentType:'text/html',body:'<h1>502 Bad Gateway</h1>'}).then(()=>true):Promise.resolve(false);
 async function open(options:{width?:number;dark?:boolean}={}){
  await context?.close();
  context=await browser.newContext({viewport:{width:options.width??900,height:1000},locale:'ko-KR',timezoneId:'Asia/Seoul',colorScheme:options.dark?'dark':'light'});
  await context.route(url=>new URL(url).pathname==='/',async route=>{
   if(await gate(route))return;
   fake.documents+=1;
   await route.fulfill({status:200,contentType:'text/html',body:await server.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title><script type="module" crossorigin src="/assets/index-'+fake.build+'.js"></script></head><body><div id="root"></div><script type="module" src="/tests/integration/update-progress-app-entry.tsx"></script></body></html>')});
  });
  await context.route('**/assets/index-*.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:'export {};'}));
  await context.route('**/api/**',async route=>{
   if(await gate(route))return;
   const path=new URL(route.request().url()).pathname,json=(code:number,body:unknown)=>route.fulfill({status:code,contentType:'application/json',headers:{'x-agentos-web':'assets/index-'+fake.build+'.js'},body:JSON.stringify(body)});
   if(path==='/api/plugins/agent-update/progress')return fake.old?json(404,{error:{code:'not_found',message:'없음'}}):json(200,await updateProgressView(home,{running:fake.version}));
   if(path==='/api/plugins/agent-update/status')return json(200,status());
   if(path==='/api/plugins/agent-update/releases')return json(200,releases());
   return json(404,{error:{code:'unmocked',message:path}});
  });
  page=await context.newPage();
  await page.goto(base+'/');
  await page.getByRole('button',{name:'1.1.0 설치'}).or(page.getByText('지금 버전').first()).first().waitFor({timeout:20_000});
 }
 const card=()=>page.getByRole('region',{name:'업데이트 진행 상황'}),bar=()=>card().getByRole('progressbar'),item=()=>page.locator('.update-indicator');
 const stage=(name:string,state:string,timeout=9_000)=>page.waitForSelector('.update-stages li[data-stage="'+name+'"][data-state="'+state+'"]',{timeout,state:'attached'});
 const loads=()=>page.evaluate(()=>Number(sessionStorage.getItem('test:documents')??'0')).catch(()=>-1);
 const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
 const begin=(trigger:'automatic'|'screen'|'terminal'='automatic')=>UpdateProgressRecorder.begin(home,{kind:'apply',trigger,from:'1.0.0',to:'1.1.0'});
 const wide=()=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);

 it('an automatic update with a restart: stages, a measured percentage only, buttons off with the reason, one reload, what was updated',async()=>{
  await open();
  expect(await card().count()).toBe(0);expect(await item().count()).toBe(0);
  expect(await page.getByRole('button',{name:'1.1.0 설치'}).isEnabled()).toBe(true);
  const progress=await begin();progress.stage('check');progress.plan('restart');progress.stage('download');progress.download(54*1048576,120*1048576);
  await stage('download','active');
  await expect.poll(()=>bar().getAttribute('aria-valuenow')).toBe('45');
  expect(await card().innerText()).toMatch(/1\.0\.0 → 1\.1\.0 업데이트 중/);expect(await card().innerText()).toMatch(/자동 업데이트 · 서비스 재시작 · \d+초 지남/);
  expect(await card().innerText()).toContain('45% (54 / 120 MB)');
  await expect.poll(()=>item().getAttribute('aria-label')).toContain('다운로드 45%');
  // Said beside the buttons, not after a click.
  expect(await page.getByRole('button',{name:'1.1.0 설치'}).isDisabled()).toBe(true);
  expect(await page.getByRole('button',{name:'0.9.0(으)로 되돌리기'}).isDisabled()).toBe(true);
  expect(await page.locator('.agent-update-blocked').first().innerText()).toMatch(/1\.1\.0 설치가 진행 중입니다\(다운로드 45%/);
  await item().click();expect(await page.evaluate(()=>(window as unknown as {__opened:string[]}).__opened)).toEqual(['control-panel /agent-settings/update']);
  for(const name of ['verify','install','self_check'] as const){
   progress.stage(name);await stage(name,'active');
   // Nothing is measured here, so nothing claims a percentage.
   expect(await bar().getAttribute('aria-valuenow')).toBeNull();expect(await card().innerText()).not.toMatch(/\d+%/);
  }
  progress.stage('restart');await stage('restart','active');
  fake.mode='down';
  await card().getByText(/다시 연결하는 중… \d+초/).waitFor({timeout:9_000});
  expect(await item().getAttribute('aria-label')).toContain('다시 연결하는 중');
  expect(await page.locator('.agent-update-blocked').first().innerText()).toContain('다시 연결되면');
  progress.stage('start');fake.mode='gateway';await pause(2_500);
  expect(await card().innerText()).toMatch(/다시 연결하는 중/);expect(await loads()).toBe(1);
  // Back as the new version with a new page while the updater still checks it: the page loads itself again and goes on where it was.
  progress.stage('health');fake.version='1.1.0';fake.installed='1.1.0';fake.build='BBBB2222';fake.mode='up';
  await expect.poll(loads,{timeout:20_000}).toBe(2);
  await stage('health','active',20_000);expect(await card().innerText()).toMatch(/1\.0\.0 → 1\.1\.0 업데이트 중/);
  await progress.finish('succeeded');
  await card().getByText('1.0.0 → 1.1.0 업데이트했습니다').waitFor({timeout:9_000});
  expect(await card().innerText()).toContain('지금 1.1.0이(가) 실행 중입니다.');
  await expect.poll(()=>item().getAttribute('data-tone')).toBe('good');
  await expect.poll(()=>page.locator('.agent-update-blocked').count()).toBe(0);
  await pause(4_000);expect(await loads()).toBe(2);expect(fake.documents).toBe(2);
  // Looked at: the menu bar is quiet again; closed: so is the screen, also after a reload by hand.
  await item().click();expect(await item().count()).toBe(0);
  await card().getByRole('button',{name:'닫기'}).click();expect(await card().count()).toBe(0);
  await page.reload();await page.getByText('지금 버전').first().waitFor();await pause(1_000);expect(await card().count()).toBe(0);
 },120_000);

 it('the same web build in both versions: reloads once when the new version is confirmed — not when the updater only says so',async()=>{
  await open();
  const progress=await begin('terminal');progress.plan('zero_downtime');progress.stage('switch');await stage('switch','active');
  await progress.finish('succeeded');
  await card().getByText(/새 버전이 응답하는지 확인하는 중/).waitFor({timeout:9_000});
  await pause(2_000);expect(await loads()).toBe(1);
  fake.version='1.1.0';fake.installed='1.1.0';
  await expect.poll(loads,{timeout:20_000}).toBe(2);
  await card().getByText('1.0.0 → 1.1.0 업데이트했습니다').waitFor({timeout:20_000});
  await pause(4_000);expect(await loads()).toBe(2);
 },60_000);

 for(const field of ['#draft','#password'])it('keeps what is being typed ('+field+'): asks for the reload instead',async()=>{
  await open();
  await page.locator(field).fill('아직 보내지 않은 글');
  const progress=await begin();progress.plan('restart');progress.stage('restart');await stage('restart','active');
  fake.mode='down';await card().getByText(/^서버가 다시 시작하는 중입니다\. 다시 연결하는 중… \d+초/).waitFor({timeout:9_000});
  fake.version='1.1.0';fake.installed='1.1.0';fake.build='CCCC3333';fake.mode='up';progress.stage('health');await progress.finish('succeeded');
  await page.locator('#agentos-new-build').waitFor({timeout:9_000});
  await pause(3_000);
  expect(await loads()).toBe(1);expect(await page.locator(field).inputValue()).toBe('아직 보내지 않은 글');expect(await page.locator('#agentos-new-build').count()).toBe(1);
  await page.locator('#agentos-new-build button').click();
  await expect.poll(loads,{timeout:20_000}).toBe(2);
 },60_000);

 it('taken back: the reason and the stage that failed, no reload, and the buttons work again',async()=>{
  await open();
  const progress=await begin('screen');progress.plan('restart');progress.stage('restart');await stage('restart','active');
  fake.mode='down';await card().getByText(/^서버가 다시 시작하는 중입니다\. 다시 연결하는 중… \d+초/).waitFor({timeout:9_000});
  progress.stage('health');progress.fail();progress.stage('rollback');fake.mode='up';
  await stage('rollback','active');expect(await card().innerText()).toContain('이전 버전으로 되돌리기');
  await progress.finish('rolled_back','헬스 확인 실패: /health/ready 503 '+home+'/releases/1.1.0 — 이전 버전 정상 동작',{recovered:true});
  await card().getByText('1.1.0 업데이트에 실패해 1.0.0(으)로 되돌렸습니다').waitFor({timeout:9_000});
  const text=await card().innerText();expect(text).toContain('/health/ready 503');expect(text).toContain('<홈>/releases/1.1.0');expect(text).not.toContain(home);
  await stage('health','failed');await stage('rollback','done');
  expect(await item().getAttribute('data-tone')).toBe('bad');
  await expect.poll(()=>page.getByRole('button',{name:'1.1.0 설치'}).isEnabled()).toBe(true);
  await pause(3_000);expect(await loads()).toBe(1);
 },60_000);

 it('an updater of an older version: running without stages, then its result',async()=>{
  const lock=join(home,'update','update.lock'),old=new Date(Date.now()-20_000);await writeFile(lock,String(process.pid));await utimes(lock,old,old);
  await open();
  await card().getByText(/단계를 알려 주지 않습니다/).waitFor({timeout:9_000});
  expect(await bar().getAttribute('aria-valuenow')).toBeNull();expect(await page.locator('.update-stages').count()).toBe(0);
  expect(await page.getByRole('button',{name:'1.1.0 설치'}).isDisabled()).toBe(true);
  await rm(lock);await writeFile(join(home,'update','state.json'),JSON.stringify({current:'1.1.0',last:{at:new Date().toISOString(),from:'1.0.0',to:'1.1.0',outcome:'succeeded',error:null}}));
  fake.version='1.1.0';fake.installed='1.1.0';
  await expect.poll(loads,{timeout:20_000}).toBe(2);
  await card().getByText('1.0.0 → 1.1.0 업데이트했습니다').waitFor({timeout:20_000});
 },60_000);

 it('a Control without the route (an older version during a switch): what its status tells, no error, buttons off with a reason',async()=>{
  fake.old=true;fake.operation={kind:'apply',version:'1.1.0',startedAt:new Date().toISOString(),running:true,finished:false,log:null};
  await open();
  await page.locator('.agent-update-operation[data-state="running"]').waitFor({timeout:9_000});
  expect(await card().count()).toBe(0);expect(await item().count()).toBe(0);expect(await page.getByRole('alert').count()).toBe(0);
  expect(await page.getByRole('button',{name:'1.1.0 설치'}).isDisabled()).toBe(true);
  expect(await page.locator('.agent-update-blocked').first().innerText()).toBe('1.1.0 설치가 진행 중입니다. 끝난 뒤에 고를 수 있습니다.');
 },40_000);

 for(const [width,dark] of [[390,false],[390,true],[900,true]] as const)it('fits '+width+'px in '+(dark?'dark':'light')+', running and failed',async()=>{
  const progress=await begin();progress.stage('check');progress.plan('zero_downtime');progress.stage('download');progress.download(54*1048576,120*1048576);
  await open({width,dark});await stage('download','active',20_000);
  expect(await wide()).toBeLessThanOrEqual(0);
  if(shots)await page.screenshot({path:join(shots,'update-running-'+width+(dark?'-dark':'')+'.png')});
  await progress.finish('failed','agentos-1.1.0-darwin-arm64.tar.gz 체크섬이 다릅니다 (기대 0123456789ab…, 실제 ba9876543210…) — 받은 파일은 버렸습니다');
  await card().getByText('1.1.0 업데이트에 실패했습니다').waitFor({timeout:9_000});expect(await wide()).toBeLessThanOrEqual(0);
  if(shots)await page.screenshot({path:join(shots,'update-failed-'+width+(dark?'-dark':'')+'.png')});
 },60_000);
});
