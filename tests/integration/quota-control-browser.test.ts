import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import Fastify from 'fastify';
import {createServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {quotaSummary} from '@agent-os/contracts/native-statusbar';
import type {NativeUsages} from '@agent-os/contracts/native-agent';
import {openCaution,quotaTime} from '@agent-os/contracts/quota-control';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';
import {AccountBalancer} from '../../apps/control/src/native-account-balancer.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {QuotaControlService} from '../../apps/control/src/quota-control.ts';
import {registerQuotaControlRoutes} from '../../apps/control/src/quota-control-routes.ts';
import {WindowOpener} from '../../apps/control/src/window-opener.ts';
import {statusbarFixture} from './statusbar-fixtures.ts';
import {answer,uuid} from './ui-window-audit-fixtures.ts';

/*
 * 먼저 쓰기 and 5시간 창 미리 열기 on the web (docs/quota-control.md) in a real browser: 설정 › AI 프로바이더 and the chat's /usages card. The page
 * talks to the real routes and service over fake accounts, so the state shown is what Control works out. The opener never leads here and
 * has no way to send; nothing reaches a provider.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.resolve(null));
const key={id:'api-key',label:'API key',kind:'api_key'},login={id:'oauth',label:'Sign in',kind:'oauth'},csrf='csrf-of-test';
const provider=(id:string,label:string)=>({id,label,chat:true,envVars:[],authMethods:[login,key],models:[],source:'bundled'});
const providers={version:'t',items:[provider('anthropic','Anthropic'),provider('openai','OpenAI')]};
const MAX=uuid(1),SPARE=uuid(2),KEY=uuid(3),GPT=uuid(4);
const hour=3600_000,second=(ms:number)=>Math.round(ms/1000),flat=(text:string)=>text.split(/\s+/).join(' ');
type Item=RouterConnection&Record<string,unknown>;
type Extra={five?:number|null;seven?:number|null;fiveReset?:number;sevenReset?:number}&Record<string,unknown>;
const model=(id:string,name:string)=>({id,name,contextWindow:200_000});
function account(id:string,label:string,{five=10,seven=20,fiveReset=2,sevenReset=72,...extra}:Extra={}):Item{
 const now=Date.now(),usage={checkedAt:new Date(now).toISOString(),...five===null?{}:{fiveHour:{usedPercent:five,resetsAt:second(now+fiveReset*hour),windowSeconds:18000}},...seven===null?{}:{sevenDay:{usedPercent:seven,resetsAt:second(now+sevenReset*hour),windowSeconds:604800}}};
 return {id,label,providerId:'anthropic',methodId:'oauth',status:'configured',verification:'discovered',createdAt:new Date(now).toISOString(),models:[model('claude-opus-5-5','Claude Opus 5.5')],account:{state:'ok',checkedAt:usage.checkedAt,usage},...extra} as unknown as Item;
}
const max=(extra:Extra={})=>account(MAX,'Claude Max',extra),spare=(extra:Extra={})=>account(SPARE,'Claude 예비 계정',extra);
const apiKey=()=>account(KEY,'Claude API 키',{methodId:'api-key',account:undefined}),gpt=()=>account(GPT,'ChatGPT Pro',{providerId:'openai-codex',models:[model('gpt-6-astra','GPT-6 Astra')]});
const fiveReset=(item:Item)=>(item.account!.usage as unknown as {fiveHour:{resetsAt:number}}).fiveHour.resetsAt*1000;

/** The real service and routes over `list`, which a test may change between two readings. */
function control(list:Item[]){
 const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}},balancer=new AccountBalancer({store}),models={connections:async()=>({items:list})},audits:string[]=[];
 const opener=new WindowOpener({store,models:models as never,claims:null as never,record:async()=>({input:0,output:0}),leader:()=>false,timeZone:'Asia/Seoul'});
 const app=Fastify(),who={kind:'owner' as string};
 app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):reply.code(500).send({error:{code:'error',message:'서버 오류'}}));
 registerQuotaControlRoutes(app,{quotaControl:new QuotaControlService({balancer,models,opener,audit:async type=>{audits.push(type);}}),auth:{ownerPrincipal:async()=>who,requireOwnerMutation:async()=>who} as never});
 return {app,who,list,audits,balancer,opener};
}
type Control=ReturnType<typeof control>;
const usagesOf=(list:readonly Item[]):NativeUsages=>({checkedAt:new Date().toISOString(),providers:[
 {key:'anthropic',name:'Claude · 계정 2개',state:'ok',accounts:list.filter(item=>item.providerId==='anthropic').map(item=>({connectionId:item.id,label:item.label!,plan:null,state:'ok',checkedAt:new Date().toISOString(),windows:[{key:'fiveHour',label:'5h',usedPercent:10,resetsAt:second(Date.now()+hour)}],preferred:false,cooling:false}))},
 {key:'openai-codex',name:'Codex',state:'ok',accounts:[{connectionId:GPT,label:'ChatGPT Pro',plan:null,state:'ok',checkedAt:null,windows:[],preferred:false,cooling:false}]},
]});

describe.skipIf(chrome===null)('먼저 쓰기 and 5시간 창 미리 열기 on the web',()=>{
 let browser:Browser,base:string,close=async()=>{};
 beforeAll(async()=>{
  browser=chrome!;
  const vite=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-quota-control-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await vite.listen();base=vite.resolvedUrls!.local[0]!.replace(/\/$/,'');close=()=>vite.close();
 },120_000);
 afterAll(async()=>{await browser?.close();await close();});

 async function open(w:Control,{path='/model-connections',width=1100,scheme='light',mobile=false,fail}:{path?:string;width?:number;scheme?:'light'|'dark';/** The mobile shell at the screen's width, instead of a window that wide. */mobile?:boolean;/** Answers GET /api/quota-control with a server error while on. */fail?:{on:boolean}}={}){
  const page=await browser.newPage({viewport:mobile?{width,height:844}:{width:1680,height:1000},locale:'ko-KR',timezoneId:'America/New_York'}),errors:string[]=[],posts:{path:string;body:unknown;csrf:string|null}[]=[];
  page.setDefaultTimeout(10_000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(([name,value])=>{try{localStorage.setItem(name!,value!);}catch{/* no storage */}},[colorSchemeStorageKey,scheme]);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method(),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   const accept=await request.headerValue('accept');
   if(accept?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname.startsWith('/api/quota-control')){
    if(method==='GET'&&fail?.on)return json({error:{code:'internal',message:'서버가 답하지 못했습니다'}},500);
    const body=request.postData();
    if(method==='POST')posts.push({path:url.pathname.slice('/api/quota-control'.length),body:JSON.parse(body!) as unknown,csrf:await request.headerValue('x-agent-os-csrf')});
    const reply=await w.app.inject({method:method as 'GET'|'POST',url:url.pathname,...body?{payload:JSON.parse(body) as object}:{}});
    return route.fulfill({status:reply.statusCode,contentType:'application/json',body:reply.body});
   }
   if(path==='/__status/bar'&&url.pathname==='/api/native-agent/statusbar'){
    const now=Date.now();return json({...statusbarFixture(now),quota:quotaSummary(usagesOf(w.list),now,{readAt:new Date(now).toISOString()})});
   }
   if(url.pathname==='/api/owner/session')return json({csrfToken:csrf});
   if(url.pathname==='/api/model-providers')return json(providers);
   if(url.pathname==='/api/model-connections')return json({items:w.list});
   if(url.pathname==='/api/native-agent/side'&&method==='POST')return json({command:'usages',text:'(텍스트)',usages:usagesOf(w.list)});
   const reply=method==='GET'?answer(method,url.pathname,url.searchParams):null;
   return reply?json(reply.body,reply.status??200):json({error:{code:'unmocked',message:'no fixture'}},404);
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width}&height=900${mobile?'&mobile=1':''}`);
  await page.locator(path==='/__status/bar'?'.menubar-item[data-group=agent]':path==='/task-console'?'.chat-composer textarea':'[data-connection]').first().waitFor({timeout:20_000});
  return {page,errors,posts};
 }
 /** The 먼저 쓰기 line under an account: the row after the account's own. */
 const line=(page:Page,id:string)=>page.locator(`[data-connection="${id}"] + tr[data-extra="first"]`);
 const start=(page:Page,id:string)=>line(page,id).getByRole('button',{name:/^이 계정 먼저 쓰기/});
 const badge=(page:Page,id:string)=>line(page,id).locator('.account-first-badge');
 const focused=(page:Page)=>page.evaluate(()=>document.activeElement?.getAttribute('aria-label')??document.activeElement?.getAttribute('value')??null);

 it('chooses an account from the keyboard, until it is turned off, and turns it off again',async()=>{
  const w=control([max(),spare()]),{page,posts,errors}=await open(w);
  await start(page,MAX).focus();await page.keyboard.press('Enter');
  // The form opens on "끌 때까지"; nothing is sent before it is confirmed.
  const form=line(page,MAX).getByRole('form',{name:'Claude Max 먼저 쓰기'});
  await expect.poll(()=>focused(page)).toBe('manual');
  expect(await form.getByRole('radio').evaluateAll(nodes=>nodes.map(node=>[node.parentElement!.querySelector('span')!.firstChild!.textContent,(node as HTMLInputElement).checked]))).toEqual([['끌 때까지',true],['이번 5시간 창까지',false],['이번 주간 한도까지',false],['날짜·시각까지',false]]);
  expect(posts).toEqual([]);
  expect(await form.locator('.account-first-replace').count()).toBe(0);
  await page.keyboard.press('Enter');
  await badge(page,MAX).waitFor();
  expect(await badge(page,MAX).textContent()).toBe('먼저 쓰는 중 · 끌 때까지');
  expect(posts).toEqual([{path:'/first',body:{connectionId:MAX,duration:'manual'},csrf}]);
  expect((await w.balancer.firsts()).anthropic?.connectionId).toBe(MAX);
  expect(await badge(page,SPARE).count()).toBe(0);
  await expect.poll(()=>focused(page)).toBe('기간 바꾸기: Claude Max');
  await page.keyboard.press('Tab');expect(await focused(page)).toBe('끄기: Claude Max 먼저 쓰기');
  await page.keyboard.press('Enter');
  await line(page,MAX).getByText('먼저 쓰기를 껐습니다.').waitFor();
  expect(await badge(page,MAX).count()).toBe(0);
  expect(posts[1]).toMatchObject({path:'/first/clear',body:{family:'anthropic'}});
  await expect.poll(()=>focused(page)).toBe('이 계정 먼저 쓰기: Claude Max');
  expect(await w.balancer.firsts()).toEqual({});
  expect(w.audits).toEqual(['quota_control.first','quota_control.first']);
  // Escape leaves without a change.
  await page.keyboard.press('Enter');await expect.poll(()=>focused(page)).toBe('manual');await page.keyboard.press('Escape');
  await expect.poll(()=>focused(page)).toBe('이 계정 먼저 쓰기: Claude Max');
  expect([posts.length,errors]).toEqual([2,[]]);
  await page.close();await w.app.close();
 },60_000);

 it('replaces the chosen account of the provider and says so, with the reset of the window as the end',async()=>{
  const w=control([max(),spare()]);
  await w.balancer.setFirst(w.list[0]!,{connectionId:MAX,duration:'manual'});
  const {page,posts}=await open(w);
  await badge(page,MAX).waitFor();
  await start(page,SPARE).click();
  expect(await line(page,SPARE).locator('.account-first-replace').innerText()).toBe('프로바이더마다 하나만 고를 수 있습니다. 지금 고른 Claude Max 대신 이 계정을 먼저 씁니다.');
  await line(page,SPARE).getByRole('radio',{name:/이번 5시간 창까지/}).check();
  await line(page,SPARE).getByRole('button',{name:'먼저 쓰기',exact:true}).click();
  await badge(page,SPARE).waitFor();
  const until=new Date(fiveReset(w.list[1]!)).toISOString();
  expect(await badge(page,SPARE).textContent()).toBe('먼저 쓰는 중 · '+quotaTime(until)+'까지');
  await line(page,SPARE).getByText('Claude Max 대신 이 계정을 먼저 씁니다.').waitFor();
  expect(await badge(page,MAX).count()).toBe(0);
  expect(posts.map(post=>post.body)).toEqual([{connectionId:SPARE,duration:'fiveHour'}]);
  expect(await w.balancer.firsts()).toMatchObject({anthropic:{connectionId:SPARE,duration:'fiveHour',until}});
  await page.close();await w.app.close();
 },60_000);

 it('takes a date and time as Korean time wherever the browser is, and refuses one that has passed',async()=>{
  const w=control([max(),spare()]),{page,posts}=await open(w);
  await start(page,MAX).click();
  const form=line(page,MAX).getByRole('form'),save=form.getByRole('button',{name:'먼저 쓰기',exact:true}),field=form.getByLabel(/끝나는 날짜·시각/);
  await form.getByRole('radio',{name:'날짜·시각까지'}).check();
  expect(await save.isDisabled()).toBe(true);
  await field.fill('2020-01-01T09:00');
  await form.getByText('이미 지난 시각입니다. 앞으로의 시각을 고르세요.').waitFor();
  expect(await save.isDisabled()).toBe(true);
  const until=new Date(Math.ceil((Date.now()+30*hour)/60_000)*60_000);
  await field.fill(new Date(until.getTime()+9*hour).toISOString().slice(0,16));
  await save.click();
  await badge(page,MAX).waitFor();
  expect(await badge(page,MAX).textContent()).toBe('먼저 쓰는 중 · '+quotaTime(until.toISOString())+'까지');
  expect(posts.map(post=>post.body)).toEqual([{connectionId:MAX,duration:'until',until:until.toISOString()}]);
  await page.close();await w.app.close();
 },60_000);

 it('does not offer a window whose reset is unknown or over, and says why',async()=>{
  const w=control([max({five:null,sevenReset:-1}),spare()]),{page}=await open(w);
  await start(page,MAX).click();
  const form=line(page,MAX).getByRole('form');
  const five=form.getByRole('radio',{name:/이번 5시간 창까지/}),week=form.getByRole('radio',{name:/이번 주간 한도까지/});
  expect([await five.isDisabled(),await week.isDisabled()]).toEqual([true,true]);
  await form.getByText('열린 창이 없거나 초기화 시각을 모릅니다. 한도를 새로고침하세요.').waitFor();
  await form.getByText('읽어 둔 창이 이미 끝났습니다. 한도를 새로고침하세요.').waitFor();
  // The arrow keys go over what cannot be chosen.
  await form.getByRole('radio',{name:'끌 때까지'}).focus();await page.keyboard.press('ArrowDown');
  expect(await focused(page)).toBe('until');
  await page.close();await w.app.close();
 },60_000);

 it('stops showing a choice as in use once its time is over',async()=>{
  const w=control([max(),spare()]);
  await w.balancer.setFirst(w.list[0]!,{connectionId:MAX,duration:'until',until:new Date(Date.now()+15_000).toISOString()});
  const {page}=await open(w);
  await badge(page,MAX).waitFor();
  await expect.poll(()=>badge(page,MAX).count(),{timeout:25_000}).toBe(0);
  await start(page,MAX).waitFor();
  await page.close();await w.app.close();
 },60_000);

 it('shows why the chosen account waits, when it comes back and who stands in',async()=>{
  const w=control([max(),spare({five:100,fiveReset:3})]);
  await w.balancer.setFirst(spare(),{connectionId:SPARE,duration:'manual'});
  const {page}=await open(w),state=async()=>flat(await line(page,SPARE).locator('.account-first-waiting').innerText());
  await badge(page,SPARE).waitFor();
  expect(await badge(page,SPARE).textContent()).toBe('먼저 쓰기 대기 · 끌 때까지');
  expect(await state()).toMatch(/이유 5시간 한도 초기화 대기 · \d{2}:\d{2}에 다시 사용/);
  expect(await state()).toContain('대신 쓰는 계정 Claude Max');
  // A refused sign-in has no time to come back at.
  w.list[1]=spare({account:{state:'rejected',checkedAt:new Date().toISOString()}});
  await page.reload();await badge(page,SPARE).waitFor();
  expect(await state()).toMatch(/이유 로그인이 거절됨 · 다시 로그인 필요 다시 쓰는 때 쓸 수 있게 되면 바로 대신 쓰는 계정 Claude Max/);
  // Signed out, it is in no table: it stays named above it and can be turned off there.
  w.list[1]=spare({status:'disconnected'});
  await page.reload();
  const gone=page.getByRole('group',{name:'먼저 쓰기: Claude 예비 계정'});
  await gone.waitFor();
  expect(flat(await gone.innerText())).toContain('이유 로그인이 끊겨 있음');
  expect(await page.locator(`[data-connection="${SPARE}"]`).count()).toBe(0);
  await gone.getByRole('button',{name:/^끄기/}).click();
  await expect.poll(()=>gone.count()).toBe(0);
  expect(await w.balancer.firsts()).toEqual({});
  await page.close();await w.app.close();
 },60_000);

 it('gives an API key and a single sign-in no control, and shows nothing to anyone but the owner',async()=>{
  const w=control([max(),apiKey(),gpt()]),{page}=await open(w);
  await page.getByText('같은 프로바이더의 구독 계정을 하나 더 연결하면 먼저 쓸 계정을 고를 수 있습니다.').first().waitFor();
  expect(await page.locator('[data-extra="first"]').count()).toBe(0);
  w.list.push(spare());await page.reload();
  await start(page,MAX).waitFor();await start(page,SPARE).waitFor();
  expect([await page.locator(`[data-connection="${KEY}"]`).count(),await line(page,KEY).count(),await page.locator(`[data-window-open="${KEY}"]`).count()]).toEqual([1,0,0]);
  w.who.kind='member';await page.reload();
  await page.locator(`[data-connection="${MAX}"]`).waitFor();
  await page.waitForTimeout(500);
  expect(await page.locator('[data-extra="first"],.window-open,.account-first-failed').count()).toBe(0);
  await page.close();await w.app.close();
 },60_000);

 it('keeps the form and shows the reason when the server refuses, and offers a retry when the state cannot be read',async()=>{
  const fail={on:true},w=control([max(),spare()]),{page}=await open(w,{fail});
  const failed=page.locator('.account-first-failed');
  await failed.waitFor();
  expect(await failed.innerText()).toContain('먼저 쓰기 상태를 읽지 못했습니다: 서버가 답하지 못했습니다');
  fail.on=false;await failed.getByRole('button',{name:'다시 시도'}).click();
  await start(page,MAX).waitFor();expect(await failed.count()).toBe(0);
  await start(page,MAX).click();
  fail.on=true;w.list[0]=max({status:'disconnected'});
  await line(page,MAX).getByRole('button',{name:'먼저 쓰기',exact:true}).click();
  await line(page,MAX).getByText('바꾸지 못했습니다: 로그인된 계정이 아닙니다.').waitFor();
  expect(await line(page,MAX).getByRole('form').count()).toBe(1);
  expect(await badge(page,MAX).count()).toBe(0);
  await page.close();await w.app.close();
 },60_000);

 it('opens windows early only after the caution is confirmed, per account, and keeps the hours',async()=>{
  const w=control([max(),spare(),gpt()]),{page,posts}=await open(w),section=page.getByRole('region',{name:'5시간 창 미리 열기'}),row=section.locator(`[data-window-open="${MAX}"]`);
  await section.waitFor();
  expect(await section.locator('.window-open-what>span').allTextContents()).toEqual(['꺼짐','꺼짐','꺼짐']);
  expect(await section.locator(`[data-window-open="${GPT}"]`).innerText()).toContain('공식 문서에 없음');
  await row.getByRole('button',{name:/^켜기/}).click();
  const ask=row.getByRole('group',{name:/확인$/});
  expect(await ask.locator('p').first().textContent()).toBe(openCaution);
  await ask.getByRole('button',{name:'취소'}).click();
  expect([await ask.count(),posts.length]).toEqual([0,0]);
  await expect.poll(()=>focused(page)).toBe('켜기: Claude Max 5시간 창 미리 열기');
  await page.keyboard.press('Enter');await ask.getByRole('button',{name:'확인했고 켜기'}).click();
  await expect.poll(()=>row.locator('.window-open-what>span').textContent()).toMatch(/^켜짐 · /);
  expect(posts).toEqual([{path:'/open/'+MAX,body:{enabled:true,confirm:true},csrf}]);
  expect(Object.keys((await w.opener.settings()).accounts)).toEqual([MAX]);
  await section.getByRole('radio',{name:'정한 시간에만'}).check();
  const save=section.getByRole('button',{name:'시간대 저장'}),end=section.getByLabel('끝');
  await end.fill('08:00');await section.getByText('시작과 끝이 같을 수 없습니다.').waitFor();expect(await save.isDisabled()).toBe(true);
  await end.fill('02:00');await section.getByText('다음 날 02:00까지').waitFor();await save.click();
  await section.getByText('저장했습니다.').waitFor();
  expect((await w.opener.settings()).activeHours).toEqual({from:'08:00',to:'02:00'});
  await section.getByRole('radio',{name:'하루 종일'}).check();await save.click();
  await expect.poll(async()=>(await w.opener.settings()).activeHours).toBeNull();
  await row.getByRole('button',{name:/^끄기/}).click();
  await expect.poll(()=>row.locator('.window-open-what>span').textContent()).toBe('꺼짐');
  expect(posts.at(-1)).toMatchObject({path:'/open/'+MAX,body:{enabled:false}});
  await page.close();await w.app.close();
 },60_000);

 async function openPopover(w:Control,scheme:'light'|'dark'){
  const opened=await open(w,{path:'/__status/bar',scheme,width:420,mobile:true}),{page}=opened;
  const response=page.waitForResponse(res=>new URL(res.url()).pathname==='/api/quota-control');
  await page.locator('.menubar-item[data-group="agent"]').click();
  const popover=page.locator('.menubar-popover');
  await popover.getByRole('tab',{name:'한도',exact:true}).click();
  await popover.getByRole('heading',{name:'구독 한도',exact:true}).waitFor();
  return {...opened,popover,status:(await response).status()};
 }
 for(const scheme of ['light','dark'] as const)it(`tarsus-quota-popover: toggles a weekly pin by keyboard without overflow in ${scheme}`,async()=>{
  const spent=spare({five:100});spent.account!.usage!.status='rejected';
  const w=control([max(),spent,apiKey(),gpt()]),{page,popover,posts,errors}=await openPopover(w,scheme);
  try{
   const button=popover.getByRole('button',{name:'먼저 쓰기: Claude 예비 계정',exact:true});
   await button.waitFor();await button.focus();await page.keyboard.press('Enter');
   const form=popover.getByRole('form',{name:'Claude 예비 계정 먼저 쓰기'});
   await expect.poll(()=>focused(page)).toBe('sevenDay');
   expect(await form.getByRole('radio').count()).toBe(4);
   expect(posts).toEqual([]);
   await form.getByRole('radio',{name:'날짜·시각까지'}).check();
   expect(await popover.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
   await form.getByRole('radio',{name:/이번 주간 한도까지/}).focus();
   await page.keyboard.press('Space');await page.keyboard.press('Enter');
   await expect.poll(()=>button.getAttribute('aria-pressed')).toBe('true');
   await popover.getByText(/5시간 한도 초기화 대기 · \d{2}:\d{2}에 다시 사용/).waitFor();
   expect(posts).toEqual([{path:'/first',body:{connectionId:SPARE,duration:'sevenDay'},csrf}]);
   expect(await popover.getByRole('button',{name:/먼저 쓰기: (Claude API 키|ChatGPT Pro)/}).count()).toBe(0);
   await expect.poll(()=>focused(page)).toBe('먼저 쓰기: Claude 예비 계정');
   await page.keyboard.press('Enter');
   await expect.poll(()=>button.getAttribute('aria-pressed')).toBe('false');
   expect(posts[1]).toEqual({path:'/first/clear',body:{family:'anthropic'},csrf});
   expect(errors).toEqual([]);
  }finally{await page.close();await w.app.close();}
 },60_000);

 it('tarsus-quota-popover: does not show owner controls to a non-owner',async()=>{
  const w=control([max(),spare()]);w.who.kind='agent';
  const {page,popover,posts,status}=await openPopover(w,'light');
  try{
   expect(status).toBe(403);
   expect(await popover.getByRole('button',{name:/^먼저 쓰기:/}).count()).toBe(0);
   expect(posts).toEqual([]);
  }finally{await page.close();await w.app.close();}
 },60_000);

 async function openChat(w:Control,options:{width?:number;scheme?:'light'|'dark';mobile?:boolean}={}){
  const opened=await open(w,{path:'/task-console',width:1200,...options}),{page}=opened,field=page.locator('.chat-composer textarea');
  await field.fill('/usages');await field.press('Enter');
  await page.locator('.chat-usages').waitFor();
  return opened;
 }
 it('chooses, replaces and turns off in the chat\'s /usages card, and links to the settings for a time limit',async()=>{
  const w=control([max(),spare(),gpt()]),{page,posts,errors}=await openChat(w),claude=page.locator('.chat-usages-provider',{hasText:'Claude · 계정 2개'}),pick=claude.getByRole('combobox',{name:'먼저 쓰기'});
  await pick.waitFor();
  expect(await page.locator('.chat-usages-first').count()).toBe(1);
  expect(await pick.locator('option').allTextContents()).toEqual(['고르지 않음 (자동 분산)','Claude Max','Claude 예비 계정']);
  await pick.selectOption(MAX);await claude.getByText('먼저 쓰는 중 · 끌 때까지',{exact:true}).waitFor();
  await pick.selectOption(SPARE);await expect.poll(async()=>(await w.balancer.firsts()).anthropic?.connectionId).toBe(SPARE);
  await expect.poll(()=>pick.inputValue()).toBe(SPARE);
  await claude.getByRole('link',{name:'기간 정하기'}).click();
  expect(await page.evaluate(()=>(window as unknown as {__openedApps:unknown[]}).__openedApps)).toEqual([['model-connections','/model-connections?provider=anthropic']]);
  await pick.selectOption('');await expect.poll(()=>w.balancer.firsts()).toEqual({});
  await expect.poll(()=>claude.locator('p[data-state]').count()).toBe(0);
  expect(posts.map(post=>post.path)).toEqual(['/first','/first','/first/clear']);
  // A refusal is said where the choice was made.
  w.who.kind='member';
  await pick.selectOption(MAX);
  await page.locator('.chat-usages').getByText(/^바꾸지 못했습니다: /).waitFor();
  expect(errors).toEqual([]);
  await page.close();await w.app.close();
 },60_000);

 /** Text below 4.5:1 under `selector`, what sticks out of the window or its own box, and any sideways scroll. */
 const measure=(page:Page,selector:string)=>page.evaluate(selector=>{
  const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
  const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
  const background=(element:Element|null)=>{for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}return {r:255,g:255,b:255,a:1};};
  const content=document.getElementById('audit-content')!,edge=content.getBoundingClientRect().right+1,low:string[]=[],out:string[]=[];let checked=0;
  for(const box of document.querySelectorAll(selector)){
   for(const node of [box,...box.querySelectorAll('*')])if(node.getBoundingClientRect().right>edge||node.scrollWidth>node.clientWidth+1&&!['SELECT','INPUT','OPTION'].includes(node.tagName)&&getComputedStyle(node).display!=='inline')out.push(node.tagName+'.'+node.className);
   const walker=document.createTreeWalker(box,NodeFilter.SHOW_TEXT);
   for(let node=walker.nextNode();node;node=walker.nextNode()){
    const text=node.textContent?.trim(),element=node.parentElement!;
    if(!text||!element.getClientRects().length||element.closest('option,:disabled'))continue;
    checked++;
    const [a,b]=[lum(rgba(getComputedStyle(element).color)),lum(background(element))].sort((x,y)=>y-x),ratio=(a!+0.05)/(b!+0.05);
    if(ratio<4.5)low.push(ratio.toFixed(2)+' '+element.className+' '+text.slice(0,30));
   }
  }
  return {low,out,over:content.scrollWidth-content.clientWidth,checked,width:Math.round(content.getBoundingClientRect().width)};
 },selector);
 it.each([[340,'light','window'],[320,'dark','mobile'],[390,'light','mobile'],[480,'dark','window'],[720,'light','window'],[1000,'dark','window'],[1600,'light','window'],[1600,'dark','window']] as const)('fits at %ipx in the %s theme (%s) with everything open',async(width,scheme,shell)=>{
  const mobile=shell==='mobile',real=(value:number)=>expect(Math.abs(value-width),'measured at '+value+'px').toBeLessThanOrEqual(2);
  const long='a.very.long.owner.address.for.testing@subdomain.example.invalid',w=control([max({plan:{name:'Claude Max',known:true,email:long}}),spare({five:100}),gpt()]);
  await w.balancer.setFirst(spare(),{connectionId:SPARE,duration:'manual'});
  const {page,errors}=await open(w,{width,scheme,mobile});
  await start(page,MAX).click();
  await line(page,MAX).getByRole('radio',{name:'날짜·시각까지'}).check();await line(page,MAX).getByLabel(/끝나는/).fill('2020-01-01T09:00');
  await page.locator(`[data-window-open="${GPT}"]`).getByRole('button',{name:/^켜기/}).click();
  await page.getByRole('radio',{name:'정한 시간에만'}).check();
  const result=await measure(page,'.account-first,.window-open');
  real(result.width);expect(result).toMatchObject({low:[],out:[],over:0});expect(result.checked).toBeGreaterThan(25);expect(errors).toEqual([]);
  await page.close();
  const chat=await openChat(w,{width,scheme,mobile});
  await chat.page.locator('.chat-usages-first p[data-state="waiting"]').waitFor();
  const card=await measure(chat.page,'.chat-usages-first');
  real(card.width);expect(card).toMatchObject({low:[],out:[],over:0});
  await chat.page.close();await w.app.close();
 },90_000);
});
