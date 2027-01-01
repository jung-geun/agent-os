import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {NativeUsages} from '@agent-os/contracts/native-agent';
import {answer,uuid} from './ui-window-audit-fixtures.ts';

/*
 * The agent chat's composer in a real browser (the real route tree, components and stylesheets through the ui-window-audit
 * harness), with two Claude accounts and one Codex account signed in: the model picker first lists the providers (accounts of
 * one provider are one entry), then the chosen provider's models in catalog order with a way back; `/model` opens it instead of
 * printing a list, a choice is stored with one account of the provider, the reasoning effort is an optional setting under the
 * list ("자동" by default), and `/usages` shows every provider's accounts as bars beside the conversation, readable at 4.5:1.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const spec=(id:string,name:string,provider:string)=>({id,name,api:provider==='anthropic'?'anthropic-messages':'openai-codex-responses',provider,contextWindow:1000000,maxTokens:64000,reasoning:true,input:['text','image'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
const TEAM=uuid(700),MAX=uuid(703),CODEX=uuid(701);
const claude=[spec('claude-haiku-5-5','Claude Haiku 5.5','anthropic'),spec('claude-opus-5-5','Claude Opus 5.5','anthropic'),spec('claude-fable-5-1','Claude Fable 5.1','anthropic'),spec('claude-sonnet-5-5','Claude Sonnet 5.5','anthropic'),spec('claude-mythos-5','Claude Mythos 5','anthropic')];
const codex=[spec('gpt-daybreak-blue-latest','Daybreak Blue','openai-codex'),spec('gpt-6-astra','GPT-6 Astra','openai-codex'),spec('gpt-6.1-sol','GPT-6.1 Sol','openai-codex'),spec('gpt-5.4-mini','GPT-5.4 Mini','openai-codex')];
const reading=(used:number)=>({checkedAt:new Date().toISOString(),fiveHour:{usedPercent:used,resetsAt:Math.round(Date.now()/1000)+7200},sevenDay:{usedPercent:used/2,resetsAt:Math.round(Date.now()/1000)+3*86400}});
const connections={items:[
 {id:TEAM,providerId:'anthropic',label:'Claude Team 5x · team-owner@example.com',methodId:'import-oauth',status:'configured',verification:'inference_succeeded',createdAt:new Date().toISOString(),plan:{name:'Claude Team',detail:'5x',known:true},account:{state:'ok',checkedAt:new Date().toISOString(),usage:reading(40)},models:claude.filter(model=>model.id!=='claude-mythos-5')},
 {id:CODEX,providerId:'openai-codex',label:'Codex Pro',methodId:'oauth',status:'configured',verification:'discovered',createdAt:new Date().toISOString(),models:codex},
 {id:MAX,providerId:'anthropic',label:'Claude Max 20x · max-owner@example.com',methodId:'import-oauth',status:'configured',verification:'inference_succeeded',createdAt:new Date().toISOString(),plan:{name:'Claude Max',detail:'20x',known:true},account:{state:'ok',checkedAt:new Date().toISOString(),usage:reading(90)},models:claude},
]};
const now=Math.round(Date.now()/1000);
const usages:NativeUsages={checkedAt:new Date().toISOString(),providers:[
 {key:'anthropic',name:'Claude · 계정 2개',state:'warn',accounts:[
  {connectionId:TEAM,label:'team-owner@example.com',plan:'Team 5x',state:'ok',checkedAt:new Date().toISOString(),windows:[{key:'fiveHour',label:'5h',usedPercent:40,resetsAt:now+7200},{key:'sevenDay',label:'7d',usedPercent:15,resetsAt:now+3*86400}],preferred:false,cooling:false},
  {connectionId:MAX,label:'max-owner@example.com',plan:'Max 20x',state:'exhausted',checkedAt:new Date().toISOString(),windows:[{key:'fiveHour',label:'5h',usedPercent:85,resetsAt:now+3600},{key:'sevenDay',label:'7d',usedPercent:60,resetsAt:now+86400+11*3600},{key:'sevenDayFable',label:'7d Fable',usedPercent:99,resetsAt:now+86400}],preferred:true,cooling:true},
 ]},
 {key:'openai-codex',name:'Codex',state:'unknown',accounts:[{connectionId:CODEX,label:'Codex Pro',plan:'Pro',state:'unknown',checkedAt:null,windows:[],preferred:false,cooling:false}]},
]};

let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).catch(()=>null);
describe.skipIf(chrome===null)('the composer model picker and /usages in a real browser',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-model-picker-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(viewport={width:1400,height:900},fixture:unknown=connections,path='/task-console'){
  const calls:{method:string;path:string;body:unknown}[]=[],errors:string[]=[];
  const page=await browser.newPage({viewport,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const body=request.postData()?JSON.parse(request.postData()!) as unknown:undefined;
   if(method!=='GET')calls.push({method,path:url.pathname,body});
   const json=(value:unknown)=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(value)});
   if(url.pathname==='/api/model-connections')return json(fixture);
   if(url.pathname==='/api/owner/session')return json({csrfToken:'csrf-test'});
   if(url.pathname==='/api/native-agent/config'&&method==='PUT')return json(body);
   if(url.pathname==='/api/native-agent/side'&&method==='POST')return json((body as {message:string}).message==='/usages'?{command:'usages',text:'(텍스트)',usages}:{command:'model',text:'목록'});
   const session=/^\/api\/native-agent\/sessions\/([^/]+)\/model$/.exec(url.pathname);
   if(session&&method==='PUT'){const reply=answer('GET','/api/native-agent/sessions/'+session[1],new URLSearchParams());return json((reply?.body as {session:unknown}).session);}
   const reply=method==='GET'?answer(method,url.pathname,url.searchParams):null;
   return reply?json(reply.body):route.fulfill({status:404,contentType:'application/json',body:'{"error":{"code":"unmocked","message":"없음"}}'});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${viewport.width-100}&height=${viewport.height-40}`);
  if(path==='/task-console'){
   await page.waitForSelector('.chat-composer textarea',{timeout:20_000});
   await page.waitForFunction(()=>!(document.querySelector('.chat-model-button') as HTMLButtonElement|null)?.disabled);
  }
  return {page,calls,errors};
 }
 const pickerOpen=(page:Page)=>page.evaluate(()=>document.querySelector('.chat-model-picker')?.matches(':popover-open')??false);
 /** Text under `selector` below 4.5:1 against its background, and how many texts were checked. */
 const lowContrast=(page:Page,selector:string)=>page.evaluate(selector=>{
  const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
  const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
  const background=(element:Element|null)=>{for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}return {r:255,g:255,b:255,a:1};};
  const found:string[]=[];let checked=0;
  const walker=document.createTreeWalker(document.querySelector(selector)!,NodeFilter.SHOW_TEXT);
  for(let node=walker.nextNode();node;node=walker.nextNode()){
   const text=node.textContent?.trim(),element=node.parentElement!;
   if(!text||element.getClientRects().length===0||element.closest('option'))continue;
   checked++;
   const fg=rgba(getComputedStyle(element).color),bg=background(element);
   const mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
   const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x);
   const ratio=(a!+0.05)/(b!+0.05);
   if(ratio<4.5)found.push(ratio.toFixed(2)+' '+element.className+' '+text.slice(0,30));
  }
  return {found,checked};
 },selector);
 const providerRows=(page:Page)=>page.$$eval('.chat-model-providers li button',buttons=>buttons.map(button=>({name:button.querySelector('span')!.childNodes[0]!.textContent,detail:button.querySelector('span small')!.textContent,current:button.hasAttribute('aria-current')})));
 const modelNames=(page:Page)=>page.$$eval('.chat-model-step li button > span',spans=>spans.map(span=>span.textContent));

 it('shows one Gemini family, pins the chosen transport, and displays CLI quota on its standard card',async()=>{
  const cli=uuid(705),google=uuid(706),id='gemini-3.1-pro',name='Gemini 3.1 Pro';
  const baseConnection={status:'configured',verification:'discovered',createdAt:new Date().toISOString()};
  const quota='Gemini › Pro (5h): 71% 남음';
  const fixture={items:[...connections.items,
   {...baseConnection,id:google,label:'API 계정',providerId:'google',methodId:'api-key',models:[{...spec(id,name,'google'),api:'google-generative-ai'}]},
   {...baseConnection,id:cli,label:'CLI 계정',verification:'unverified',providerId:'antigravity-cli',methodId:'cli-login',plan:{name:'Antigravity 구독 (CLI)',known:true},models:[{...spec(id,name,'antigravity-cli'),api:'antigravity-cli',input:['text'],efforts:['low','high'],antigravityEffortAliases:{low:id+'-low',high:id+'-high'}}],antigravityUsage:{available:true,lines:[quota],checkedAt:new Date().toISOString()}},
  ]};
  const {page,calls}=await open(undefined,fixture);
  try{
   await page.locator('.chat-model-button').click();
   const family=page.locator('.chat-model-providers button',{hasText:'Gemini'});
   await family.waitFor();
   expect(await family.count()).toBe(1);
   await family.click();
   expect(await modelNames(page)).toEqual([name+' · Gemini API',name+' · Antigravity CLI']);
   await page.locator('.chat-model-step li button',{hasText:'Antigravity CLI'}).click();
   await page.waitForFunction(()=>!document.querySelector('.chat-model-picker')?.matches(':popover-open'));
   expect(calls.find(call=>call.method==='PUT'&&call.path.endsWith('/model'))?.body).toEqual({connectionId:cli,model:id});
  }finally{await page.close();}
  const cardPage=(await open(undefined,fixture,'/model-connections')).page;
  try{
   const geminiTab=cardPage.getByRole('tab',{name:'Gemini, 등록된 계정 2개',exact:true});
   await geminiTab.click();
   expect(await geminiTab.getAttribute('aria-selected')).toBe('true');
   const panel=cardPage.getByRole('tabpanel',{name:'Gemini, 등록된 계정 2개',exact:true});
   await panel.locator('.account-row',{hasText:'API 계정'}).waitFor();
   const card=panel.locator('.account-row',{hasText:'CLI 계정'});
   const meter=card.getByRole('meter',{name:'5시간 Pro 남은 한도'});
   await meter.waitFor();
   expect(await meter.getAttribute('aria-valuenow')).toBe('71');
   expect(await meter.getAttribute('aria-valuetext')).toBe('71% 남음');
   await card.getByText('71%',{exact:true}).waitFor();
   await card.getByText('미검증',{exact:true}).waitFor();
   expect(await card.getByText('미검증',{exact:true}).getAttribute('title')).toBe('모델 응답 미검증');
   // The reading's time and its refresh are one click away, under 상세.
   await card.getByRole('button',{name:'CLI 계정 상세',exact:true}).click();
   await panel.getByText(/기준 · 모델 응답 시험과 별개/).waitFor();
   expect(await panel.getByRole('button',{name:'새로고침',exact:true}).count()).toBe(1);
   expect(await card.locator('.provider-badge').allTextContents()).toContain('Antigravity CLI');
  }finally{await cardPage.close();}
 },30_000);

 it('opens the model picker for /model at the providers, lists only the chosen provider\'s models, goes back, and stores a choice',async()=>{
  const {page,calls,errors}=await open();
  const field=page.locator('.chat-composer textarea');
  await field.fill('/model');
  await field.press('Enter');
  await page.waitForFunction(()=>document.querySelector('.chat-model-picker')?.matches(':popover-open'));
  expect(await field.inputValue()).toBe('');
  // Nothing was sent: no side question, no message.
  expect(calls.filter(call=>call.method==='POST')).toEqual([]);
  // Step 1: the conversation follows the default, so the picker opens at the providers, with "기본 모델 따르기" in use.
  expect(await page.locator('.chat-model-picker > header span').textContent()).toBe('1/2 프로바이더');
  expect(await page.locator('.chat-model-default button[aria-current]').textContent()).toContain('기본 모델 따르기');
  expect(await providerRows(page)).toEqual([
   {name:'Claude',detail:' · 계정 2개 · 모델 5개',current:false},
   {name:'OpenAI',detail:' · 모델 4개',current:false},
  ]);
  expect(await page.locator('.chat-model-step').count()).toBe(0);
  expect(await page.locator('.chat-model-effort-control select').inputValue()).toBe('high');
  expect(await lowContrast(page,'.chat-model-picker')).toMatchObject({found:[]});
  await page.locator('.chat-model-picker').screenshot({path:'/tmp/agentos-model-picker-1.png'});
  // The keyboard goes on from here: focus is on the first provider (the default row is in use and disabled).
  expect(await page.evaluate(()=>document.activeElement?.getAttribute('data-provider'))).toBe('anthropic');
  await page.keyboard.press('Enter');
  // Step 2: only Claude's models, newest and most capable first, and the focus on the first of them.
  await page.waitForSelector('.chat-model-step');
  expect(await page.locator('.chat-model-picker > header span').textContent()).toBe('2/2 모델');
  expect(await page.locator('.chat-model-crumb h3').evaluate(element=>element.childNodes[0]!.textContent)).toBe('Claude · 계정 2개');
  expect(await modelNames(page)).toEqual(['Claude Opus 5.5','Claude Sonnet 5.5','Claude Haiku 5.5','Claude Fable 5.1','Claude Mythos 5']);
  expect(await page.evaluate(()=>document.activeElement?.closest('.chat-model-step li')?.textContent)).toContain('Claude Opus 5.5');
  expect(await lowContrast(page,'.chat-model-picker')).toMatchObject({found:[]});
  await page.locator('.chat-model-picker').screenshot({path:'/tmp/agentos-model-picker-2.png'});
  // Back: the providers again, the focus on the provider just left.
  await page.locator('.chat-model-back').click();
  await page.waitForSelector('.chat-model-providers');
  expect(await page.evaluate(()=>document.activeElement?.getAttribute('data-provider'))).toBe('anthropic');
  // OpenAI (the ChatGPT sign-in and the API are one entry) lists only its own models.
  await page.locator('.chat-model-providers button',{hasText:'OpenAI'}).click();
  await page.waitForSelector('.chat-model-step');
  expect(await modelNames(page)).toEqual(['GPT-6.1 Sol','GPT-6 Astra','GPT-5.4 Mini','Daybreak Blue']);
  // The effort is optional and global: "자동" names the level the model gets, and changing it keeps the picker open.
  const effort=page.locator('.chat-model-effort-control select');
  expect(await effort.locator('option[value="auto"]').textContent()).toBe('자동 (medium)');
  await effort.selectOption('auto');
  await page.waitForFunction(()=>!(document.querySelector('.chat-model-effort-control select') as HTMLSelectElement).disabled);
  expect(calls.find(call=>call.method==='PUT'&&call.path==='/api/native-agent/config')?.body).toMatchObject({effort:'auto',connectionId:TEAM});
  expect(await pickerOpen(page)).toBe(true);
  // Mythos is offered only by the Max account, so the choice is stored with it (the router still picks the account per run).
  await page.locator('.chat-model-back').click();
  await page.locator('.chat-model-providers button',{hasText:'Claude'}).click();
  await page.locator('.chat-model-step li button',{hasText:'Claude Mythos 5'}).click();
  await page.waitForFunction(()=>!document.querySelector('.chat-model-picker')?.matches(':popover-open'));
  expect(calls.find(call=>call.method==='PUT'&&call.path.endsWith('/model'))).toMatchObject({path:expect.stringMatching(/\/api\/native-agent\/sessions\/[^/]+\/model$/),body:{connectionId:MAX,model:'claude-mythos-5'}});
  // Choosing /model from the command list opens it too.
  await field.fill('/mo');
  await page.locator('.chat-commands li',{hasText:'/model'}).click();
  await page.waitForFunction(()=>document.querySelector('.chat-model-picker')?.matches(':popover-open'));
  expect(await pickerOpen(page)).toBe(true);
  expect(await field.inputValue()).toBe('');
  // "/model <name>" sets it beside the conversation (a side command, never a chat message).
  await page.keyboard.press('Escape');
  await field.fill('/model sonnet');
  await field.press('Enter');
  await page.waitForTimeout(300);
  expect(calls.some(call=>call.method==='POST'&&call.path.endsWith('/side')&&(call.body as {message:string}).message==='/model sonnet')).toBe(true);
  expect(calls.some(call=>call.method==='POST'&&call.path.endsWith('/messages')&&(call.body as {message:string}).message==='/model sonnet')).toBe(false);
  expect(errors).toEqual([]);
  await page.close();
 },90_000);

 it.each(['model','mode'] as const)('shows the chosen %s while PUT is pending and restores the confirmed choice on rejection',async kind=>{
  const {page}=await open();const release=Promise.withResolvers<void>(),received=Promise.withResolvers<void>();
  const model=kind==='model',chip=page.locator(model?'.chat-model-button':'.perm-mode-chip');
  try{
   // Intercept only the mutation; reads retain the fixture's confirmed state.
   await page.route(model?'**/sessions/*/model':'**/sessions/*/permission-mode',async route=>{
    if(route.request().method()!=='PUT')return route.fallback();
    received.resolve();await release.promise;await route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:{code:'conflict',message:'test rejection'}})});
   });
   await chip.click();const initial=await chip.getAttribute('aria-label');
   if(model){await page.locator('.chat-model-providers button',{hasText:'Claude'}).click();await page.locator('.chat-model-step li button',{hasText:'Claude Mythos 5'}).click();}
   else await page.locator('.perm-mode-menu button[data-mode="plan"]').click();
   await received.promise;
   if(model)expect(await chip.getAttribute('aria-label')).toContain('Claude Mythos 5');
   else expect(await chip.getAttribute('data-mode')).toBe('plan');
   release.resolve();await page.waitForSelector(model?'.chat-controls-error':'.perm-mode-error');expect(await chip.getAttribute('aria-label')).toBe(initial);
  }finally{release.resolve();await page.close();}
 },30_000);

 it('fits a narrow window: both steps stay inside the viewport without sideways scrolling',async()=>{
  const {page,errors}=await open({width:420,height:820});
  await page.locator('.chat-model-button').click();
  await page.waitForFunction(()=>document.querySelector('.chat-model-picker')?.matches(':popover-open'));
  const fits=()=>page.locator('.chat-model-picker').evaluate(element=>{const box=element.getBoundingClientRect();return box.left>=0&&box.right<=innerWidth&&element.scrollWidth<=element.clientWidth;});
  expect(await fits()).toBe(true);
  await page.locator('.chat-model-providers button',{hasText:'Claude'}).click();
  await page.waitForSelector('.chat-model-step');
  expect(await fits()).toBe(true);
  expect(await page.locator('.chat-model-back').isVisible()).toBe(true);
  expect(errors).toEqual([]);
  await page.close();
 },90_000);

 it('keeps the input box to attach/textarea/call-or-send and shows the right-aligned status row under it (420px and 1200px)',async()=>{
  for(const width of [420,760,1200]){
   const {page,errors}=await open({width,height:820});
   const m=await page.evaluate(()=>{
    const r=(selector:string)=>document.querySelector(selector)!.getBoundingClientRect();
    const composer=r('.chat-composer'),box=r('.chat-composer-box'),area=r('.chat-composer textarea'),status=r('.chat-composer-status'),model=r('.chat-model-button');
    const inBox=(selector:string)=>!!document.querySelector('.chat-composer-box '+selector);
    return {composer:box.width,area:area.width,boxBottom:box.bottom,statusTop:status.top,statusHeight:status.height,modelTop:model.top,
     controlsInBox:inBox('.chat-model-button')||inBox('.chat-ring')||inBox('.chat-mode-chip')||inBox('select'),boxChildren:[...document.querySelector('.chat-composer-box')!.children].map(c=>c.tagName).join(),rowTop:r('.chat-composer-icon').top,areaTop:area.top,sendTop:r('.chat-call').top,minTarget:Math.min(...[...document.querySelectorAll('.chat-composer-status > button')].map(b=>Math.min(b.getBoundingClientRect().height))),sendInBox:inBox('.chat-call')&&!inBox('.chat-send'),statusRight:status.right,lastRight:r('.chat-ring').right,ring:r('.chat-ring').width,scroll:document.documentElement.scrollWidth>innerWidth,
     nameClipped:getComputedStyle(document.querySelector('.chat-model-name')!).textOverflow};
   });
   expect(m.controlsInBox).toBe(false);
   expect(m.sendInBox).toBe(true);
   expect(m.boxChildren).toBe('SPAN,INPUT,TEXTAREA,DIV');
   // The text keeps at least 80% of a narrow box (420px, or 1200px beside the open side panel) and 85% of a wide one.
   expect(m.area/m.composer).toBeGreaterThanOrEqual(m.composer<600?0.8:0.85);
   expect(Math.abs(m.rowTop-m.sendTop)).toBeLessThan(40);
   expect(m.minTarget).toBeGreaterThanOrEqual(28);
   expect(m.statusTop).toBeGreaterThanOrEqual(m.boxBottom-0.5);
   expect(m.modelTop).toBeGreaterThanOrEqual(m.boxBottom);
   expect(m.scroll).toBe(false);
   expect(m.nameClipped).toBe('ellipsis');
   if(width===420)expect(m.statusHeight).toBeLessThanOrEqual(64);
   // The row is right-aligned: its last control (the context ring) ends at the row's right edge; a narrow window keeps only the ring.
   expect(m.statusRight-m.lastRight).toBeLessThan(12);
   if(width===420)expect(m.ring).toBeLessThan(40);
   // Tab order: attach, textarea, send (once there is text), then the status controls.
   await page.locator('.chat-composer-icon').focus();
   const order:string[]=[];
   await page.locator('.chat-composer textarea').fill('x');
   await page.locator('.chat-composer-icon').focus();
   for(let i=0;i<6;i++){order.push(await page.evaluate(()=>{const e=document.activeElement!;return e.classList[0]??e.tagName;}));await page.keyboard.press('Tab');}
   // The fixture's four waiting questions put their chip (left end of the row) before the model button. Its two running sub-agents
   // have no chip here any more: the header's 태스크 button shows them (one place for them, not three).
   // Beside it is the way to 진행 상황, which counts them.
   expect(order).toEqual(['chat-composer-icon','TEXTAREA','chat-send','chat-questions-chip','chat-now-chip','chat-model-button']);
   // Emptied again, the composer offers the voice call (no ⌃ beside it any more) instead of the send button.
   await page.locator('.chat-composer textarea').fill('');
   expect(await page.locator('.chat-composer-box .chat-send').count()).toBe(0);
   expect(await page.getByRole('button',{name:'음성 대화 시작'}).isVisible()).toBe(true);
   expect(await page.locator('.chat-call-more,.chat-call-group').count()).toBe(0);
   // Popovers open upward from the status line and stay inside the window.
   for(const [button,panel] of [['.chat-model-button','.chat-model-picker'],['.chat-composer-icon','.chat-plus-menu']] as const){
    await page.locator(button).click();
    await page.waitForFunction(p=>document.querySelector(p)?.matches(':popover-open'),panel);
    const fit=await page.evaluate(([b,p])=>{const x=document.querySelector(b!)!.getBoundingClientRect(),y=document.querySelector(p!)!.getBoundingClientRect();return {left:y.left>=0,right:y.right<=innerWidth,above:y.bottom<=x.top+1,top:y.top>=0};},[button,panel]);
    expect(fit).toEqual({left:true,right:true,above:true,top:true});
    await page.keyboard.press('Escape');
   }
   // The context indicator has no popover of its own: it opens the side panel's 컨텍스트 view (and closes it again).
   expect(await page.locator('.chat-usage-panel').count()).toBe(0);
   const ring=page.locator('.chat-ring');
   await ring.click();
   await page.waitForSelector('#chat-side-panel[data-view="context"]:not([hidden])');
   expect(await ring.getAttribute('aria-pressed')).toBe('true');
   // (Under 900px the open view covers the composer, so the second press is dispatched to the ring itself.)
   await ring.dispatchEvent('click');
   await page.waitForSelector('#chat-side-panel[hidden]',{state:'attached'});
   // The status line is only the model with its effort and the context ring (fast mode only while it is on): no environment chip, no
   // footnote, no "추론:"/"컨텍스트" words, and no voice buttons (they live in the voice menu of the call button).
   expect(await page.locator('.chat-composer-status').innerText()).not.toMatch(/베어메탈|호스트 전체|Shift\+Enter|이 컴퓨터에서 실행|추론|컨텍스트/);
   expect(await page.locator('.chat-composer-status .chat-voice-button,.chat-composer-status .chat-call').count()).toBe(0);
   await page.locator('.chat-composer').screenshot({path:'/tmp/agentos-composer-'+width+'.png'});
   expect(errors).toEqual([]);
   await page.close();
  }
 },90_000);

 it('shows /usages beside the conversation as bars per window, every text at least 4.5:1',async()=>{
  const {page,calls,errors}=await open();
  const field=page.locator('.chat-composer textarea');
  await field.fill('/usages');
  await field.press('Enter');
  await page.waitForSelector('.chat-side .chat-usages');
  expect(calls.find(call=>call.path==='/api/native-agent/side')?.body).toMatchObject({message:'/usages'});
  const view=await page.$$eval('.chat-usages-provider',sections=>sections.map(section=>({name:section.querySelector('header strong')!.textContent,accounts:[...section.querySelectorAll('li')].map(item=>({
   name:item.querySelector('.chat-usages-name')!.textContent,plan:item.querySelector('.chat-usages-plan')?.textContent??null,tags:[...item.querySelectorAll('.chat-usages-tag')].map(tag=>tag.textContent),
   bars:[...item.querySelectorAll('.chat-usages-bar')].map(bar=>[bar.getAttribute('aria-valuenow'),bar.getAttribute('data-tone')].join(':')),
  }))})));
  expect(view).toEqual([
   {name:'Claude · 계정 2개',accounts:[{name:'team-owner@example.com',plan:'Team 5x',tags:[],bars:['60:ok','85:ok']},{name:'max-owner@example.com',plan:'Max 20x',tags:['다음 실행','잠시 쉼'],bars:['15:warn','40:ok','1:bad']}]},
   {name:'Codex',accounts:[{name:'Codex Pro',plan:'Pro',tags:[],bars:[]}]},
  ]);
  expect(await page.locator('.chat-usages-window small').first().textContent()).toMatch(/^(2h|1h 59m) 뒤 초기화$/);
  const low=await page.evaluate(()=>{
   const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
   const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
   const background=(element:Element|null)=>{for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}return {r:255,g:255,b:255,a:1};};
   const found:string[]=[];let checked=0;
   const walker=document.createTreeWalker(document.querySelector('.chat-side')!,NodeFilter.SHOW_TEXT);
   for(let node=walker.nextNode();node;node=walker.nextNode()){
    const text=node.textContent?.trim(),element=node.parentElement!;
    if(!text||element.getClientRects().length===0)continue;
    checked++;
    const fg=rgba(getComputedStyle(element).color),bg=background(element);
    const mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
    const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x);
    const ratio=(a!+0.05)/(b!+0.05);
    if(ratio<4.5)found.push(ratio.toFixed(2)+' '+element.className+' '+text.slice(0,30));
   }
   return {found,checked};
  });
  expect(low.checked).toBeGreaterThan(20);
  expect(low.found).toEqual([]);
  expect(errors).toEqual([]);
  await page.close();
 },90_000);
});
