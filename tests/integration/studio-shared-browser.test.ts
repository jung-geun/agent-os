import {mkdtemp,rm} from 'node:fs/promises';
import {createServer as createHttpServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import staticFiles from '@fastify/static';
import {chromium,firefox,webkit,type Browser,type BrowserContext,type Page} from 'playwright';
import {build} from 'vite';
import {afterAll,afterEach,beforeAll,describe,expect,it} from 'vitest';
import {StudioInvite} from '@agent-os/contracts/studio-share';
import {hostilePage} from './studio-hostile-page.ts';
import {phrase,shareHarness,type ShareHarness} from './studio-share-harness.ts';
import {studioContents,studioNames} from './studio-ui-fixtures.ts';

/*
 * The viewers' page as it is built and served, with its real policy, in every engine that can be started (docs/artifacts.md "Sharing"):
 * from the invite to the artifact, what the browser sends, and what stays on the screen when access ends.
 */
const chrome=()=>chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.reject(new Error('no Chrome')));
const wanted=(process.env.STUDIO_ENGINES??'').split(',').map(name=>name.trim()).filter(Boolean);
const engines:readonly (readonly [string,Browser|null])[]=await Promise.all(([['chromium',chrome],['webkit',()=>webkit.launch({headless:true})],['firefox',()=>firefox.launch({headless:true})]] as const).map(async([name,start])=>[
 name,wanted.length&&!wanted.includes(name)?null:await start().catch((error:unknown)=>{if(wanted.includes(name))throw error;return null;}),
] as const));
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const root=fileURLToPath(new URL('../..',import.meta.url));

describe.skipIf(engines.every(([,browser])=>browser===null))('the viewers\' page',()=>{
 let h:ShareHarness,dir='',base='',evilServer:Server,evil='',viewer='';
 const evilHits:string[]=[],sent:{path:string;cookie:string;referer:string}[]=[],contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  dir=await mkdtemp(join(tmpdir(),'studio-shared-'));
  await build({configFile:join(root,'apps/web/vite.config.ts'),logLevel:'silent',build:{outDir:dir,emptyOutDir:true}});
  evilServer=createHttpServer((request,response)=>{evilHits.push(String(request.url));response.writeHead(200,{'access-control-allow-origin':'*'}).end('x');});
  await new Promise<void>(resolve=>evilServer.listen(0,'127.0.0.1',()=>resolve()));
  evil='http://localhost:'+(evilServer.address() as AddressInfo).port;
  const free=createHttpServer();await new Promise<void>(resolve=>free.listen(0,'127.0.0.1',()=>resolve()));
  const {port}=free.address() as AddressInfo;await new Promise<void>(resolve=>free.close(()=>resolve()));
  base='http://127.0.0.1:'+port;
  h=await shareHarness({origin:()=>base,webRoot:dir,install:app=>{
   app.addHook('onRequest',async request=>{sent.push({path:request.url,cookie:request.headers.cookie??'',referer:request.headers.referer??''});});
   void app.register(staticFiles,{root:dir,prefix:'/',wildcard:false});
   app.get('/api/secret',async()=>({value:'console only'}));
  }});
  await h.app.listen({host:'127.0.0.1',port});
  viewer=await h.account('viewer@example.com');
 },180_000);
 afterEach(async()=>{for(const context of contexts.splice(0))await context.close();evilHits.length=0;sent.length=0;h.clock.ahead+=16*60_000;});
 afterAll(async()=>{for(const [,browser] of engines)await browser?.close();await h?.close();evilServer?.close();if(dir)await rm(dir,{recursive:true,force:true});},60_000);

 const open=async(browser:Browser,options:{dark?:boolean;width?:number}={})=>{
  const context=await browser.newContext({colorScheme:options.dark?'dark':'light',viewport:{width:options.width??1100,height:800}});contexts.push(context);
  const page=await context.newPage(),outside:string[]=[],problems:string[]=[];
  page.on('request',request=>{const url=request.url();if(!url.startsWith(base+'/')&&!/^(?:data|blob|about):/.test(url))outside.push(url);});
  page.on('pageerror',error=>problems.push(error.message));
  page.on('console',message=>{if(message.type()==='error'&&/content security|refused to|blocked by/i.test(message.text()))problems.push(message.text());});
  return {context,page,outside,problems};
 };
 const signIn=async(page:Page,typed=phrase)=>{await page.getByLabel('로그인 이름').fill('viewer@example.com');await page.getByLabel('비밀번호').fill(typed);await page.getByRole('button',{name:'로그인'}).click();};
 const shared=async(content:Record<string,unknown>={})=>{const id=await h.artifact({title:'함께 볼 것',...content});return {id,url:base+'/shared/'+(await h.share(id,[viewer])).id};};
 const inner=(page:Page)=>page.frameLocator('.studio-frame').frameLocator('#artifact');

 for(const [engine,browser] of engines)describe.skipIf(browser===null)(engine,()=>{
  it('invite, password, sign-in, the artifact in its sandbox, sign-out',async()=>{
   const {page,context,outside,problems}=await open(browser!),login='new-'+engine+'@example.com';
   const invite=StudioInvite.parse((await h.owner('POST','/api/studio/viewers',{login})).json()),artifact=await h.artifact({title:'초대한 문서',content:'<h1 id="hello">안녕하세요</h1><script>document.body.dataset.ran="1"</script>'}),share=await h.share(artifact,[invite.viewer.id]);
   await page.goto(invite.url);
   await page.getByRole('heading',{name:'비밀번호 정하기'}).waitFor();
   expect(page.url()).toBe(base+'/shared/invite');
   await page.getByLabel('새 비밀번호').fill('short');await page.getByLabel('한 번 더').fill('short');await page.getByRole('button',{name:'비밀번호 정하기'}).click();
   await page.getByRole('alert').filter({hasText:'12자'}).waitFor();
   await page.getByLabel('새 비밀번호').fill(phrase);await page.getByLabel('한 번 더').fill(phrase);await page.keyboard.press('Enter');
   await page.getByRole('heading',{name:'로그인'}).waitFor();
   await page.goto(share.url);
   await page.getByLabel('로그인 이름').fill(login);await page.getByLabel('비밀번호').fill('a wrong sentence');await page.keyboard.press('Enter');
   await page.getByRole('alert').filter({hasText:'올바르지 않습니다'}).waitFor();
   expect(await page.locator('h1').innerText()).not.toContain('초대한');
   await page.getByLabel('비밀번호').fill(phrase);await page.keyboard.press('Enter');
   await inner(page).locator('#hello').waitFor();
   expect(await inner(page).locator('body').getAttribute('data-ran')).toBe('1');
   expect(await page.locator('.studio-frame').getAttribute('sandbox')).toBe('allow-scripts');
   expect(await page.title()).toBe('공유된 아티팩트');
   // The cookie is not for scripts, and the browser sends it under /shared only: not even for this page's own files.
   const [cookie]=await context.cookies();
   expect(cookie).toMatchObject({name:'agentos_viewer',path:'/shared',httpOnly:true,sameSite:'Strict'});
   expect(await page.evaluate(()=>document.cookie)).toBe('');
   await page.evaluate(()=>fetch('/api/secret'));
   for(const request of sent)if(!request.path.startsWith('/shared'))expect(request.cookie,request.path).toBe('');
   expect(sent.some(request=>request.path.startsWith('/assets/'))).toBe(true);
   expect(sent.map(request=>request.path).join(' ')).not.toContain('aos_invite_');
   for(const request of sent)expect(request.referer,request.path).toBe('');
   expect(outside).toEqual([]);expect(problems).toEqual([]);
   await page.getByRole('button',{name:'로그아웃'}).click();
   await page.getByRole('heading',{name:'로그인'}).waitFor();
   expect(await page.locator('.studio-frame').count()).toBe(0);
   expect(await context.cookies()).toEqual([]);
  },60_000);

  it('shows every kind with the console\'s renderers and asks nobody else for anything',async()=>{
   const {page,outside,problems}=await open(browser!);
   let first=true;
   for(const name of studioNames){
    const content=studioContents[name],{url}=await shared({title:content.title,kind:content.kind,files:content.files,entry:content.entry,content:undefined});
    await page.goto(url);if(first)await signIn(page);first=false;
    await page.getByRole('heading',{level:1,name:content.title}).waitFor({timeout:10_000});
    const stage=page.locator('.viewer-stage');
    await stage.locator('.studio-frame,.studio-area').first().waitFor();
    if(await stage.locator('.studio-diagram,.studio-paper').count())await expect.poll(()=>stage.innerText(),{timeout:15_000}).not.toContain('그리는 중');
    const text=await stage.innerText();
    expect(text,name).not.toMatch(/그리지 못했습니다|형식에 맞지 않아/);
    expect(await stage.locator('.studio-frame').count()+text.trim().length+await stage.locator('svg,table').count(),name).toBeGreaterThan(0);
   }
   expect(outside).toEqual([]);expect(problems).toEqual([]);expect(evilHits).toEqual([]);
  },180_000);

  it('hides everything at once when the share is revoked, and says no more than for a link that never was',async()=>{
   const {page}=await open(browser!),{id,url}=await shared({content:'<h1 id="hello">곧 사라질 것</h1>'});
   await page.goto(url);await signIn(page);await inner(page).locator('#hello').waitFor();
   await wait(500);
   const from=performance.now();
   await h.owner('DELETE','/api/studio/artifacts/'+id+'/share');
   await page.locator('.studio-frame').waitFor({state:'detached',timeout:3000});
   expect(performance.now()-from).toBeLessThan(1500);
   await page.getByRole('heading',{name:'링크를 열 수 없습니다'}).waitFor();
   const revoked=await page.locator('main').innerText();
   expect(revoked).not.toContain('사라질');
   await page.goto(base+'/shared/'+crypto.randomUUID());
   await page.getByRole('heading',{name:'링크를 열 수 없습니다'}).waitFor();
   expect(await page.locator('main').innerText()).toBe(revoked);
  },60_000);

  it('a disabled viewer is signed out on the open page; a new version appears by itself; a lost server hides the page',async()=>{
   const {page,context}=await open(browser!),{id,url}=await shared({content:'<h1 id="hello">첫 버전</h1>'});
   await page.goto(url);await signIn(page);await inner(page).locator('#hello').waitFor();await wait(500);
   await h.studio.update(id,{content:'<h1 id="hello">둘째 버전</h1>'},{author:'agent'});
   await inner(page).getByText('둘째 버전').waitFor({timeout:8000});
   await context.setOffline(true);await h.shares.changed();
   await h.owner('POST','/api/studio/viewers/'+viewer+'/sign-out');
   await page.locator('.studio-frame').waitFor({state:'detached',timeout:5000});
   await context.setOffline(false);
   await page.getByRole('heading',{name:'로그인'}).waitFor({timeout:10_000});
   await signIn(page);await inner(page).locator('#hello').waitFor();await wait(500);
   await h.owner('PATCH','/api/studio/viewers/'+viewer,{disabled:true});
   await page.locator('.studio-frame').waitFor({state:'detached',timeout:3000});
   await page.getByRole('heading',{name:'로그인'}).waitFor();
   await h.owner('PATCH','/api/studio/viewers/'+viewer,{disabled:false});
  },60_000);

  it('a hostile artifact gets nothing from the viewer: no session, no network, no window, and the tab stays',async()=>{
   const {page,context}=await open(browser!),{url}=await shared({content:hostilePage(evil,base)});
   sent.length=0;
   await page.goto(url);await signIn(page);
   const frame=await (await page.waitForSelector('.studio-frame')).contentFrame();
   await expect.poll(()=>frame!.childFrames()[0]?.evaluate(()=>!!(window as unknown as {finished?:unknown}).finished).catch(()=>false),{timeout:20_000}).toBe(true);
   await wait(1000);
   const results=await frame!.childFrames()[0]!.evaluate(()=>(window as unknown as {finished:Record<string,string>}).finished);
   for(const [name,result] of Object.entries(results))expect(result,name).toMatch(name==='cookie'&&engine==='webkit'?/^(?:refused:\w+|ok:)$/:/^refused:/);
   expect(evilHits).toEqual([]);
   expect(sent.filter(request=>request.path.startsWith('/api/'))).toEqual([]);
   expect(page.isClosed()).toBe(false);expect(page.url()).toBe(url);expect(context.pages()).toHaveLength(1);
   expect((await context.cookies()).map(cookie=>cookie.name)).toEqual(['agentos_viewer']);
  },60_000);

  it('gives an old browser without Trusted Types no page to run, and says why',async()=>{
   const {page}=await open(browser!),{url}=await shared({content:'<h1 id="hello">hello</h1>'});
   await page.addInitScript(()=>{Reflect.deleteProperty(window,'trustedTypes');});
   await page.goto(url);await signIn(page);
   await page.getByRole('alert').filter({hasText:'업데이트'}).waitFor();
   expect(await page.locator('.studio-frame').count()).toBe(0);
   expect(sent.some(request=>request.path.includes('/frame'))).toBe(false);
  },60_000);
 });
});
