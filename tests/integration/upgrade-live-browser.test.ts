import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {UpgradeProposal,UpgradeStatus,UpgradeStep} from '@agent-os/contracts/upgrade';

/*
 * A live (no restart) web upgrade in a real browser, against a scripted API: while it runs the desktop is not blocked; when it is
 * done and Control serves a different bundle than the page runs, a banner offers the reload instead of reloading behind the owner's
 * back; "나중에" hides it, "지금 새로고침" reloads.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
const id='5b8e3c71-0d0b-4c2c-9a59-3f1f2d7c0a11';
const step=(name:UpgradeStep['name'],state:UpgradeStep['state'],at:number):UpgradeStep=>({name,state,detail:'',at:new Date(at).toISOString()});
const proposal=(state:UpgradeProposal['state'],start:number,steps:UpgradeStep[]):UpgradeProposal=>({id,proposer:'agent',summary:'화면 수정',createdAt:new Date(start-60_000).toISOString(),expiresAt:new Date(start+3_600_000).toISOString(),decidedAt:new Date(start).toISOString(),files:[],totalBytes:0,migrations:[],reload:{mode:'web',reasons:['웹 화면 1개'],downtimeSeconds:0},manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state,steps,result:null});

describe.skipIf(chrome===null)('live web upgrade in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,page:Page,base:string;
 let scenario:'idle'|'running'|'succeeded'='idle',served='old',start=Date.now();
 const requests={document:0};
 const status=():UpgradeStatus=>{
  if(scenario==='running')return {busy:true,candidate:null,items:[proposal('running',start,[step('recheck','ok',start+1000),step('backup','ok',start+2000),step('verify','running',start+2000)])]};
  if(scenario==='succeeded')return {busy:false,candidate:null,items:[proposal('succeeded',start,[step('recheck','ok',start+1000),step('backup','ok',start+2000),step('verify','ok',start+15_000),step('build','ok',start+40_000),step('apply','ok',start+41_000),step('health','ok',Date.now())])]};
  return {busy:false,candidate:null,items:[]};
 };
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'live-upgrade-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    // The built bundle the page runs is named by its content-hashed entry script, as in production.
    if(request.headers['sec-fetch-dest']==='document')requests.document+=1;
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>t</title><script type="module" src="/assets/index-'+served+'.js"></script></head><body><div id="root"></div><script type="module" src="/tests/integration/upgrade-progress-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
  page=await browser.newPage({viewport:{width:1000,height:800}});
  await page.route('**/assets/index-*.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:''}));
  await page.route('**/api/upgrade',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(status())}));
  await page.route('**/api/health',route=>route.fulfill({status:200,contentType:'application/json',body:'{"status":"ok"}'}));
 },60_000);
 afterAll(async()=>{await page?.close();await server?.close();});
 const poke=()=>page.evaluate(()=>(window as unknown as {__client:{invalidateQueries:(filter:object)=>Promise<void>}}).__client.invalidateQueries({queryKey:['upgrade']}));
 const banner=()=>page.locator('.upgrade-live-banner');

 it('does not block the desktop while a live upgrade runs',async()=>{
  await page.goto(base+'/');
  await page.waitForResponse('**/api/upgrade');
  start=Date.now();scenario='running';
  await poke();await page.waitForTimeout(400);
  expect(await page.locator('dialog.upgrade-overlay').count()).toBe(0);
  expect(await banner().count()).toBe(0);
 });

 it('offers a reload once Control serves the new bundle (asking again while it lags) and hides it on "나중에"',async()=>{
  scenario='succeeded';
  // Done, but Control still serves the same bundle: nothing to offer yet.
  await poke();await page.waitForTimeout(400);
  expect(await banner().count()).toBe(0);
  // Control serves the new bundle a moment later (a lagging cache): the page asks again by itself, without a new status.
  served='new';
  await banner().waitFor({state:'visible',timeout:10_000});
  expect(await banner().innerText()).toContain('새 화면 버전이 적용되었습니다');
  expect(await page.locator('dialog.upgrade-overlay').count()).toBe(0);
  await banner().getByRole('button',{name:'나중에'}).click();
  expect(await banner().count()).toBe(0);
  await poke();await page.waitForTimeout(300);
  expect(await banner().count()).toBe(0);
 },20_000);

 it('reloads on "지금 새로고침" for the next live upgrade',async()=>{
  // The page now runs "new"; another live upgrade finishes and Control serves "newer".
  await page.goto(base+'/');await page.waitForResponse('**/api/upgrade');
  const before=requests.document;
  start=Date.now();scenario='succeeded';served='newer';
  await poke();
  await banner().waitFor({state:'visible',timeout:5000});
  await Promise.all([page.waitForEvent('load'),banner().getByRole('button',{name:'지금 새로고침'}).click()]);
  expect(requests.document).toBe(before+1);
 });
});
