import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';
import {answer,uuid} from './ui-window-audit-fixtures.ts';

/*
 * 설정 › AI 프로바이더 in a real browser: registered providers as tiles on top, the others under 프로바이더 추가, the accounts table with
 * its bars and charts, and what must not show (disconnected connections, providers and kinds AgentOS cannot connect). The page runs in
 * the ui-window-audit harness and every answer is made here; nothing reaches a provider.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.resolve(null));
const key={id:'api-key',label:'API key',kind:'api_key'},login={id:'oauth',label:'Sign in',kind:'oauth'};
const provider=(id:string,label:string,authMethods:object[],chat=true)=>({id,label,chat,envVars:[],authMethods,models:[],source:'bundled'});
const providers={version:'t',items:[provider('anthropic','Anthropic',[login,key]),provider('openai','OpenAI',[login,key]),provider('google','Google',[key]),provider('groq','Groq',[key]),provider('openrouter','OpenRouter',[key]),
 provider('amazon-bedrock','Amazon Bedrock',[{id:'aws-credentials',label:'AWS',kind:'custom'}]),provider('apple-fm','Apple Foundation Models',[{id:'local',label:'on-device',kind:'custom'}]),provider('deepgram','Deepgram',[],false)]};
const at=new Date(Date.now()-300_000).toISOString(),soon=Math.round(Date.now()/1000)+7200;
const connection=(id:string,providerId:string,label:string,extra:object={})=>({id,providerId,label,methodId:'oauth',status:'configured',verification:'discovered',createdAt:at,models:[],...extra});
const max=uuid(1),spare=uuid(2),gone=uuid(3),paid=uuid(4),quiet=uuid(5),agy=uuid(6),local=uuid(7),unused=uuid(8);
const connections=()=>[
 connection(max,'anthropic','Claude Max',{plan:{name:'Claude Max',known:true},account:{state:'ok',checkedAt:at,usage:{checkedAt:at,fiveHour:{usedPercent:38,resetsAt:soon},sevenDay:{usedPercent:81,resetsAt:soon+86400}}}}),
 connection(spare,'anthropic','Claude 예비',{plan:{name:'Claude Pro',known:true},account:{state:'ok',checkedAt:at}}),
 connection(gone,'anthropic','옛 Claude 연결',{status:'disconnected'}),
 connection(paid,'openai','OpenAI 키',{methodId:'api-key'}),
 connection(quiet,'groq','옛 Groq 연결',{methodId:'api-key',status:'disconnected'}),
];
const extraConnections=()=>[
 connection(agy,'antigravity-cli','Gemini (Antigravity CLI)',{methodId:'cli-login',antigravityUsage:{available:true,checkedAt:at,lines:[
  'Gemini Models › Five Hour Limit Remaining (5h): 97% 남음', 'Gemini Models › Weekly Limit Remaining (weekly): 96% 남음',
  'Claude and GPT models › Five Hour Limit Remaining (5h): 89% 남음','Claude and GPT models › Weekly Limit Remaining (weekly): 87% 남음']}}),
 connection(local,'ollama','Ollama 로컬',{methodId:'no-auth'}),
 connection(unused,'google','사용량 없는 Gemini 키',{methodId:'api-key'}),
];
const statsBody=(query:URLSearchParams)=>{
 const stats=answer('GET','/api/native-agent/stats',query)!.body as {accounts:object[];series:object[]};
 const row=(id:string,extra:object)=>({...stats.accounts[0]!,key:id,label:'x',requests:4,failed:0,input:1200,output:300,cacheRead:0,cacheWrite:0,cost:1.25,unpriced:0,...extra});
 return {...stats,accounts:[row(max,{cost:99}),row(paid,{})],accountSeries:[max,paid].map(id=>({key:id,tokens:stats.series.map((_,index)=>index===0?1500:0)}))};
};

describe.skipIf(chrome===null)('AI 프로바이더 tiles and accounts table',()=>{
 let browser:Browser,base:string,close=async()=>{};
 beforeAll(async()=>{
  browser=chrome!;
  const vite=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await vite.listen();base=vite.resolvedUrls!.local[0]!.replace(/\/$/,'');close=()=>vite.close();
 },120_000);
 afterAll(async()=>{await browser?.close();await close();});

 async function open(path='/model-connections',width=1100,scheme:'light'|'dark'='light',extra=false){
  const page=await browser.newPage({viewport:{width:1680,height:1000},locale:'ko-KR',timezoneId:'Asia/Seoul'}),errors:string[]=[],posts:string[]=[];
  let items:Record<string,unknown>[]=extra?[...connections().filter(item=>item.id!==paid),...extraConnections()]:connections();
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(([name,value])=>{try{localStorage.setItem(name!,value!);}catch{/* no storage */}},[colorSchemeStorageKey,scheme]);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method(),json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(method==='POST'){
    posts.push(url.pathname);
    const target=/^\/api\/model-connections\/([^/]+)\/disconnect$/.exec(url.pathname)?.[1];
    if(target){items=items.map(item=>item.id===target?{...item,status:'disconnected'}:item);return json({});}
    return json({error:{code:'unmocked',message:'no fixture'}},409);
   }
   if(url.pathname==='/api/model-providers')return json(providers);
   if(url.pathname==='/api/model-connections')return json({items});
   if(url.pathname==='/api/native-agent/stats')return json(statsBody(url.searchParams));
   const reply=answer(method,url.pathname,url.searchParams);
   return reply?json(reply.body,reply.status??200):json({error:{code:'unmocked',message:'no fixture'}},404);
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width}&height=900`);
  await tiles(page).first().waitFor({timeout:20_000});
  return {page,errors,posts};
 }
 const tiles=(page:Page)=>page.getByRole('tablist',{name:'등록된 프로바이더'}).getByRole('tab');
 const addable=(page:Page)=>page.getByRole('group',{name:'추가할 프로바이더'}).getByRole('button');
 const names=(list:ReturnType<typeof tiles>)=>list.evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label')));
 const row=(page:Page,id:string)=>page.locator(`[data-connection="${id}"]`);

 it('shows registered providers on top and the rest under 프로바이더 추가, without disconnected or unsupported ones anywhere',async()=>{
  const {page,errors}=await open();
  expect(await names(tiles(page))).toEqual(['Claude (Anthropic), 등록된 계정 2개','ChatGPT · OpenAI, 등록된 계정 1개']);
  expect(await names(addable(page))).toEqual(['Gemini 추가','Amazon Bedrock 추가','Groq 추가','OpenRouter 추가']);
  const text=await page.locator('#model-connections').evaluate(node=>node.textContent!);
  for(const hidden of ['옛 Claude 연결','옛 Groq 연결','해제된 연결','Apple Foundation Models','Deepgram'])expect(text,hidden).not.toContain(hidden);
  // The tile carries the tightest window of its accounts; a key without a quota says so.
  expect(await tiles(page).nth(0).innerText()).toMatch(/계정 2개[\s\S]*7일[\s\S]*19% 남음/);
  expect(await tiles(page).nth(1).innerText()).toContain('남은 한도 알 수 없음');
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

 it('draws a bar per quota window and a token chart, keeps unknown apart from 0, and writes no money for a plan',async()=>{
  const {page}=await open();
  const five=row(page,max).getByRole('meter',{name:'5시간 남은 한도'});
  expect(await five.getAttribute('aria-valuenow')).toBe('62');
  expect(await row(page,max).getByRole('meter',{name:'7일 남은 한도'}).getAttribute('aria-valuetext')).toBe('19% 남음');
  const fill=await five.evaluate(node=>{const bar=node.querySelector('.provider-quota-bar')!,part=bar.firstElementChild!;return part.getBoundingClientRect().width/bar.getBoundingClientRect().width;});
  expect(fill).toBeCloseTo(0.62,2);
  expect(await row(page,max).locator('.provider-quota-row small').first().getAttribute('title')).toMatch(/초기화 \(\d+시간 \d+분 후\)/);
  await row(page,max).getByRole('button',{name:'Claude Max 상세'}).click();
  await page.locator('.account-detail').getByRole('img',{name:/^최근 7일 토큰 1\.5K/}).waitFor();
  expect(await row(page,max).innerText()).not.toContain('$');
  // Nothing read, nothing recorded: words, not zeros.
  const empty=await row(page,spare).innerText();
  expect(empty).toContain('한도 확인 전');expect(empty).not.toMatch(/\b0%|\$0|\b0\b 토큰/);
  await tiles(page).nth(1).click();
  await row(page,paid).getByRole('button',{name:'OpenAI 키 상세'}).click();
  await page.locator('.account-detail:visible').getByText(/추정 비용 \$1.25/).first().waitFor();
  await page.getByRole('region',{name:'토큰 사용량'}).getByText('이 AgentOS가 기록한 요청 기준',{exact:true}).waitFor();
  await page.close();
 },60_000);

 it('keeps every other function in the opened row, and a disconnected account leaves the table and the count',async()=>{
  const {page,posts}=await open();
  await row(page,max).getByRole('button',{name:'Claude Max 상세'}).click();
  const detail=page.locator('.account-detail');
  for(const name of ['다시 로그인','모델 목록 갱신','계정 다시 확인','이름 바꾸기','연결 해제'])expect(await detail.getByRole('button',{name}).isEnabled(),name).toBe(true);
  expect(await detail.getByRole('img',{name:/토큰/}).count()).toBe(2);
  await detail.getByRole('button',{name:'연결 해제'}).click();
  await expect.poll(()=>names(tiles(page))).toEqual(['Claude (Anthropic), 등록된 계정 1개','ChatGPT · OpenAI, 등록된 계정 1개']);
  expect(await row(page,max).count()).toBe(0);
  expect(posts).toEqual([`/api/model-connections/${max}/disconnect`]);
  await page.close();
 },60_000);

 it('finds a provider by name and opens its add flow with only the kinds it has; one that needs the advanced form gets that form',async()=>{
  const {page}=await open();
  const search=page.getByRole('searchbox',{name:'프로바이더 검색'});
  await search.fill('gem');
  await expect.poll(()=>names(addable(page))).toEqual(['Gemini 추가']);
  await addable(page).first().click();
  const panel=page.getByRole('region',{name:'Gemini 계정 추가'});
  // The kinds follow the panel by one render: wait for them, the expected list stays exact.
  await expect.poll(()=>panel.getByRole('tablist',{name:'계정 종류'}).getByRole('tab').allInnerTexts(),{timeout:10_000}).toEqual(['API 키','CLI 실행 · Antigravity CLI 구독']);
  expect(await panel.getByRole('radiogroup',{name:'무엇을 연결할까요'}).count()).toBe(0);
  expect(await panel.innerText()).not.toContain('프로바이더 선택 (0)');
  await search.fill('zzz');
  await page.getByText('"zzz"에 맞는 프로바이더가 없습니다.').waitFor();
  await search.fill('bedrock');await addable(page).first().click();
  await page.getByRole('region',{name:'Amazon Bedrock 계정 추가'}).getByRole('button',{name:'인증 시작'}).waitFor();
  await page.close();
 },60_000);

 it('opens a deep link on its provider: the accounts of a registered one, the add flow of another',async()=>{
  const first=await open('/model-connections?provider=openai');
  await expect.poll(()=>tiles(first.page).nth(1).getAttribute('aria-selected')).toBe('true');
  expect(await first.page.getByRole('region',{name:/계정 추가$/}).count()).toBe(0);
  await first.page.close();
  const second=await open('/model-connections?provider=openai&mode=api');
  expect(await second.page.getByRole('region',{name:'ChatGPT · OpenAI 계정 추가'}).getByRole('tab',{name:/^API 키/}).getAttribute('aria-selected')).toBe('true');
  await second.page.close();
  const third=await open('/model-connections?provider=groq');
  await third.page.getByRole('region',{name:'Groq 계정 추가'}).waitFor();
  await third.page.close();
 },90_000);

 it('has one tab stop per grid and moves with the arrow keys, Home and End',async()=>{
  const {page}=await open();
  const stops=(list:ReturnType<typeof tiles>)=>list.evaluateAll(nodes=>nodes.filter(node=>(node as HTMLElement).tabIndex===0).length);
  expect([await stops(tiles(page)),await stops(addable(page))]).toEqual([1,1]);
  const focused=()=>page.evaluate(()=>document.activeElement?.getAttribute('aria-label'));
  await tiles(page).nth(0).focus();await page.keyboard.press('ArrowRight');
  expect(await focused()).toBe('ChatGPT · OpenAI, 등록된 계정 1개');
  expect(await tiles(page).nth(1).getAttribute('aria-selected')).toBe('true');
  await addable(page).first().focus();await page.keyboard.press('End');
  expect(await focused()).toBe('OpenRouter 추가');
  await page.keyboard.press('ArrowRight');expect(await focused()).toBe('Gemini 추가');
  expect(await stops(addable(page))).toBe(1);
  await page.close();
 },60_000);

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
 it.each(['light','dark'] as const)('keeps every text at 4.5:1 or more in the %s theme, with a row opened and the add tiles shown',async scheme=>{
  const {page}=await open('/model-connections',1100,scheme);
  expect(await page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'))).toBe(scheme);
  await row(page,max).getByRole('button',{name:'Claude Max 상세'}).click();
  const result=await lowContrast(page,'#model-connections');
  expect(result).toMatchObject({found:[]});
  await page.close();
 },60_000);

 it.each([390,420,760])('fits the compact accounts without a sideways scroll at %ipx',async width=>{
  const {page}=await open('/model-connections',width);
  await row(page,max).getByRole('button',{name:'Claude Max 상세'}).click();
  const sizes=await page.evaluate(()=>{const content=document.getElementById('audit-content')!,frame=content.getBoundingClientRect();return {over:content.scrollWidth-content.clientWidth,out:[...document.querySelectorAll('.account-table td,.provider-tile,.provider-quota-row,.account-detail button')].filter(node=>node.getBoundingClientRect().right>frame.right+1).length,row:getComputedStyle(document.querySelector('.account-row')!).display};});
  expect(sizes).toEqual({over:0,out:0,row:'table-row'});
  await page.close();
 },60_000);
 it.each([['light',390],['dark',390],['light',1100],['dark',1100]] as const)('tarsus-shared-quota: keeps compact rows readable in %s at %ipx',async(scheme,width)=>{
  const {page,errors}=await open('/model-connections',width,scheme,true);
  const tab=(name:RegExp)=>page.getByRole('tab',{name});
  const shared=page.getByRole('region',{name:'Antigravity 공유 한도'});
  await tab(/^Claude/).click();
  expect(await shared.getByRole('meter').count()).toBe(2);
  await tab(/^ChatGPT · OpenAI/).click();
  expect(await shared.getByRole('meter').count()).toBe(2);
  expect(await page.locator('.provider-panel:visible .account-row').count()).toBe(0);
  await tab(/^Gemini/).click();
  expect(await shared.count()).toBe(0);
  expect(await row(page,agy).getByRole('meter').count()).toBe(2);
  expect(await row(page,unused).locator('.account-line').count()).toBe(1);
  expect(await row(page,unused).locator('.provider-quota-row').count()).toBe(0);
  expect(await row(page,agy).locator('.provider-quota-row').evaluateAll(rows=>rows.every(row=>{
   const parts=[...row.children].map(child=>child.getBoundingClientRect());
   return parts.every((part,index)=>part.height<=20&&(!index||part.left>=parts[index-1]!.right));
  }))).toBe(true);
  await tab(/^Ollama/).click();
  expect(await row(page,local).locator('.provider-quota-row').count()).toBe(0);
  expect(await page.locator('#audit-content').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
  expect(errors).toEqual([]);
  await page.close();
 },60_000);

});
