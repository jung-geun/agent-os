import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

/*
 * 프로바이더 추가 in a real browser, against answers shaped like the control server's (model-connections.ts): pick a provider, see
 * the account kinds it offers with the terms-risk ones disabled and their reason, read the capability table, connect with an API key
 * (the key goes only to the provider prompt, never in the start request), test the connection, save it under a new name, and add a
 * second account of the same provider. A local server connects through the explicit no-auth endpoint; the CLI tab is a placeholder.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
const KEY='AIza-browser-test-key-123456';
const model=(id:string,provider:string)=>({id,name:id,api:'openai-completions',provider,contextWindow:128000,maxTokens:8192,reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},efforts:[]});
const catalog={version:'test',items:[
 {id:'anthropic',label:'Anthropic',chat:true,envVars:[],source:'bundled',models:[],authMethods:[{id:'setup-token',label:'Anthropic setup-token',kind:'token'},{id:'api-key',label:'Anthropic API key',kind:'api_key'}]},
 {id:'openai',label:'OpenAI',chat:true,envVars:[],source:'bundled',models:[],authMethods:[{id:'oauth',label:'ChatGPT',kind:'oauth'},{id:'device-code',label:'ChatGPT device code',kind:'device_code'},{id:'api-key',label:'OpenAI API key',kind:'api_key'}]},
 {id:'google',label:'Google',chat:true,envVars:[],source:'bundled',models:[],authMethods:[{id:'api-key',label:'Gemini API key',kind:'api_key'}]},
 {id:'meta',label:'Meta',chat:true,envVars:[],source:'external',models:[],authMethods:[{id:'api-key',label:'Meta API key',kind:'api_key'}]},
 {id:'ollama',label:'Ollama',chat:true,envVars:[],source:'bundled',models:[],authMethods:[{id:'no-auth',label:'Explicit local endpoint (no authentication)',kind:'custom'},{id:'local',label:'Ollama',kind:'custom'}]},
 {id:'amazon-bedrock',label:'Amazon Bedrock',chat:true,envVars:[],source:'bundled',models:[],authMethods:[{id:'aws-credentials',label:'AWS',kind:'custom'}]},
]};

describe.skipIf(chrome===null)('프로바이더 추가 in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 const contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'provider-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/provider-add-flow-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();});

 /** A fake control server: connections, provider login flows (an API key flow asks for the key once), discover and rename. */
 async function open(width:number){
  const context=await browser.newContext({viewport:{width,height:900},locale:'ko-KR'});
  contexts.push(context);
  const page=await context.newPage();
  const log:{path:string;body:unknown}[]=[];
  const connections:Record<string,unknown>[]=[];
  const flows=new Map<string,{state:string;providerId:string;name:string;methodId:string;connectionId:string}>();
  let count=0,billingConfigured=false;
  let geminiScope:{view:string;location:string}|null=null;
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),path=new URL(request.url()).pathname,body=request.postData()?JSON.parse(request.postData()!):undefined;
   const json=(value:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
   if(request.method()==='POST')log.push({path,body});
   if(path.startsWith('/api/provider-billing/gemini/')){
    log.push({path,body});
    if(path.endsWith('/settings')){
     if(request.method()==='PUT')geminiScope=body.config?{view:body.config.view,location:body.config.location}:null;
     return json({config:geminiScope,maximumBytesBilled:100_000_000});
    }
    return json({startDate:'2026-12-01',endDate:'2026-12-08',rows:[{currency:'USD',grossCost:3,appliedCredits:-1,netCost:2}]});
   }
   if(path.startsWith('/api/provider-billing/openai/')){
    log.push({path,body});
    if(path.endsWith('/settings')){
     if(request.method()==='PUT')billingConfigured=Boolean(body.adminKeyRef);
     return json({configured:billingConfigured,secretRefKind:billingConfigured?'keychain':null});
    }
    const projectId=new URL(request.url()).searchParams.get('projectId');
    return json({scope:{kind:projectId?'project':'organization',projectId},buckets:[{results:path.endsWith('/usage')?[{inputTokens:100,outputTokens:25,modelRequests:2}]:[{amount:{value:0.12,currency:'usd'}}]}]});
   }
   if(path==='/api/owner/session')return json({csrfToken:'t'});
   if(path==='/api/model-providers')return json(catalog);
   if(path==='/api/model-connections'&&request.method()==='GET')return json({items:connections});
   if(path==='/api/model-connections'){
    const id='flow-'+ ++count,connectionId='00000000-0000-4000-8000-00000000000'+count;
    flows.set(id,{state:body.methodId==='no-auth'?'succeeded':'waiting',providerId:body.providerId,name:body.name??body.providerId,methodId:body.methodId,connectionId});
    return json({id,flowId:id,connectionId,state:'running',expiresAt:new Date(Date.now()+600000).toISOString()},202);
   }
   const flowMatch=/^\/api\/model-auth\/flows\/([^/]+)(\/reply)?$/.exec(path);
   if(flowMatch){
    const flow=flows.get(flowMatch[1]!)!;
    if(flowMatch[2])flow.state='succeeded';
    if(flow.state==='succeeded'&&!connections.some(item=>item.id===flow.connectionId))connections.push({id:flow.connectionId,providerId:flow.providerId,label:flow.name,methodId:flow.methodId,status:'configured',verification:'unverified',createdAt:new Date().toISOString(),models:[]});
    return json({id:flowMatch[1],flowId:flowMatch[1],connectionId:flow.connectionId,state:flow.state,expiresAt:new Date(Date.now()+600000).toISOString(),
     ...(flow.state==='waiting'?{prompt:{id:'p1',kind:'password',label:'API key'}}:{connection:{id:flow.connectionId,label:flow.name}})});
   }
   const action=/^\/api\/model-connections\/([^/]+)\/(discover|rename|check)$/.exec(path);
   if(action?.[2]==='discover')return json({items:[model('gemini-4-hydrogen','google'),model('gemini-3.5-flash','google')],verification:'discovered'});
   // The check: a provider whose key has no credit fails on the short request (insufficient_quota), the others answer.
   if(action?.[2]==='check'){
    const item=connections.find(entry=>entry.id===action[1]);
    if(item){item.models=[model('gemini-4-hydrogen','google'),model('gemini-3.5-flash','google')];}
    if(item?.providerId==='openai'&&body?.inference!==false)return json({ok:false,stage:'inference',models:30,model:'gpt-mini',code:'provider_billing',message:'모델 공급자 오류: OpenAI: 크레딧·쿼터가 부족합니다 (429 insufficient_quota)',checkedAt:new Date().toISOString()});
    return json({ok:true,stage:body?.inference===false?'models':'done',models:2,...body?.inference===false?{}:{model:'gemini-3.5-flash',ms:640},checkedAt:new Date().toISOString()});
   }
   if(path==='/api/native-agent'&&request.method()==='GET')return json({config:{enabled:false,connectionId:null,model:null,effort:'auto',restrictToWorkspace:false}});
   if(path==='/api/native-agent/config'){log.push({path,body});return json({ok:true});}
   if(action?.[2]==='rename'){const item=connections.find(entry=>entry.id===action[1]);if(item)item.label=body.name;return json({...item});}
   return json({error:{code:'not_found',message:'없음: '+path}},404);
  });
  await page.goto(base);
  await page.getByRole('group',{name:'자주 쓰는 프로바이더'}).waitFor();
  return {page,log};
 }
 const overflow=(page:Page)=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
 // The key field (its label 'API 키' is also the name of the tab panel around it).
 const keyField=(page:Page)=>page.locator('.provider-kind-panel:visible input[type=password]');
 /** A provider chip of the wizard's step ②. */
 const chip=(page:Page,name:string)=>page.getByRole('group',{name:'자주 쓰는 프로바이더'}).getByRole('button',{name});
 const addTile=(page:Page,name:string)=>page.getByRole('group',{name:'추가할 프로바이더'}).getByRole('button',{name:name+' 추가',exact:true});
 const tab=(page:Page,name:RegExp)=>page.getByRole('tablist',{name:'계정 종류'}).getByRole('tab',{name});

 it('runs Gemini billing manually and distinguishes applied from remaining credits',async()=>{
  const {page,log}=await open(1000);
  const settings='/api/provider-billing/gemini/settings',report='/api/provider-billing/gemini/report';
  try{
   await addTile(page,'Gemini').click();
   expect(log.some(entry=>entry.path===settings)).toBe(false);
   await page.getByText('Gemini BigQuery 비용 보고',{exact:true}).click();
   await page.getByLabel('BigQuery 보고 뷰').fill('example-project.billing.gemini_report');
   await page.getByLabel('BigQuery 위치').fill('US');
   await page.getByLabel('Google OAuth 토큰 참조').fill('not-a-reference');
   expect(await page.getByRole('button',{name:'보고 연결 저장'}).isDisabled()).toBe(true);
   await page.getByLabel('Google OAuth 토큰 참조').fill('keychain:fixture/gemini');
   await page.getByRole('button',{name:'보고 연결 저장'}).click();
   await page.getByText(/쿼리당 최대 청구 바이트/).waitFor();
   expect(log.some(entry=>entry.path===report)).toBe(false);
   await page.getByRole('button',{name:'BigQuery 비용 보고서 조회'}).click();
   await page.getByText(/총비용 3 USD · 적용 크레딧 -1 USD · 크레딧 반영 비용 2 USD/).waitFor();
   expect(await page.getByText(/잔여 선불 크레딧과 API 키별 토큰/).isVisible()).toBe(true);
   expect(log).toContainEqual({path:report,body:{days:7}});
   expect(log).toContainEqual({path:settings,body:{config:{view:'example-project.billing.gemini_report',location:'US',accessTokenRef:'keychain:fixture/gemini'}}});
  }finally{await page.close();}
 },60_000);

 it('queries OpenAI reports only on request, using a reference and showing report scope',async()=>{
  const {page,log}=await open(1000);
  try{
   await addTile(page,'ChatGPT · OpenAI').click();
   expect(log.filter(x=>x.path.includes('/provider-billing/'))).toHaveLength(0);
   await page.getByText('OpenAI 조직·프로젝트 사용량 보고',{exact:true}).click();
   await page.getByLabel('관리자 키 참조').fill('not-a-reference');
   expect(await page.getByRole('button',{name:'참조 저장'}).isDisabled()).toBe(true);
   await page.getByLabel('관리자 키 참조').fill('keychain:fixture/owner');
   await page.getByRole('button',{name:'참조 저장'}).click();
   await page.getByLabel('보고 범위: 프로젝트 ID (비우면 조직 전체)').fill('proj_example');
   expect(log.filter(x=>x.path.endsWith('/usage')||x.path.endsWith('/costs'))).toHaveLength(0);
   await page.getByRole('button',{name:'공급자 보고서 조회'}).click();
   await page.getByText('프로젝트 proj_example · 최근 7일',{exact:true}).waitFor();
   expect(await page.getByText(/공급자 보고 비용:/).innerText()).toContain('0.12');
   expect(await page.getByText(/잔여 크레딧:/).innerText()).toContain('제공하지 않음');
   expect(log.find(x=>(x.body as {adminKeyRef?:string}|undefined)?.adminKeyRef==='keychain:fixture/owner')).toBeDefined();
   expect(await page.getByLabel('관리자 키 참조').inputValue()).toBe('');
  }finally{await page.close();}
 },60_000);

 it('connects a Gemini API key through select → kind → key → test → save, and adds a second account of the same provider',async()=>{
  const {page,log}=await open(1000);
  // Bedrock needs cloud credentials, so it is left to the advanced form instead of the picker.
  expect(await page.getByRole('combobox',{name:'프로바이더 선택'}).innerText()).not.toContain('Amazon Bedrock');
  await chip(page,'Gemini (Google)').click();
  // A kind Gemini cannot be connected with is not offered at all; the reason is one click away. Its plan goes through the Antigravity CLI.
  expect(await tab(page,/^구독 로그인|^웹 쿠키/).count()).toBe(0);
  expect(await tab(page,/^CLI 실행/).innerText()).toContain('Antigravity CLI 구독');
  expect(await tab(page,/^API 키/).getAttribute('aria-selected')).toBe('true');
  expect(await tab(page,/^CLI 실행/).isEnabled()).toBe(true);
  await page.getByText(/쓸 수 없는 방식과 이유/).click();
  const off=page.getByRole('list',{name:'쓸 수 없는 계정 종류'});
  expect(await off.innerText()).toContain('Antigravity OAuth 토큰 직접 사용');
  expect(await off.innerText()).toContain('지원 안 함: 약관 위험');
  await page.getByText('이 방식의 과금·기능 비교').click();
  const table=page.getByRole('table',{name:/Gemini \(Google\) · API 키/});
  for(const label of ['도구 호출','스트리밍','이미지','웹 검색','남은 한도 조회'])expect(await table.innerText()).toContain(label);
  await keyField(page).fill(KEY);
  await page.getByRole('button',{name:'API 키로 연결'}).click();
  await page.getByRole('group',{name:'연결 시험'}).waitFor();
  // The key is answered to the provider prompt only; the start request carries the method and name.
  const startBody=log.find(entry=>entry.path==='/api/model-connections')!.body;
  expect(startBody).toEqual({providerId:'google',methodId:'api-key',name:'Gemini API 키',config:{allowPrivateNetwork:false}});
  expect(JSON.stringify(startBody)).not.toContain(KEY);
  expect(log.find(entry=>entry.path.endsWith('/reply'))?.body).toEqual({promptId:'p1',value:KEY});
  await page.getByRole('group',{name:'연결 시험'}).getByRole('button',{name:'연결 시험',exact:true}).click();
  await page.getByText('연결됨 · 쓸 수 있는 모델 2개 · 짧은 질문 응답 0.6초 (gemini-3.5-flash)').waitFor();
  await page.getByRole('button',{name:'다음: 마무리'}).click();
  await page.locator('.provider-done').waitFor();
  await page.locator('.provider-save').getByLabel(/^연결 이름/).fill('Gemini 개인 키');
  await page.getByRole('button',{name:'이름 저장'}).click();
  await page.getByText('연결 이름을 저장했습니다: Gemini 개인 키').waitFor();
  await page.locator('.account-table',{hasText:'Gemini 개인 키'}).waitFor();
  expect(log.some(entry=>entry.path.endsWith('/rename')&&JSON.stringify(entry.body)==='{"name":"Gemini 개인 키"}')).toBe(true);
  expect(await page.locator('.account-table').innerText()).toContain('Gemini 개인 키');
  // A second account of the same provider starts again on the same kind.
  await page.getByRole('button',{name:'같은 프로바이더에 계정 하나 더 추가'}).click();
  expect(await tab(page,/^API 키/).getAttribute('aria-selected')).toBe('true');
  expect(await keyField(page).inputValue()).toBe('');
 },60000);

 it('shows the CLI slot for Meta Muse and Gemini, and connects Ollama through its local endpoint',async()=>{
  const {page,log}=await open(1000);
  await chip(page,'Meta Muse').click();
  await page.getByText(/쓸 수 없는 방식과 이유/).click();
  expect(await page.getByRole('list',{name:'쓸 수 없는 계정 종류'}).innerText()).toContain('Muse Code 키 직접 사용');
  await tab(page,/^CLI 실행/).click();
  const slot=page.getByRole('group',{name:'Muse Code CLI로 연결'});
  expect(await slot.getAttribute('data-cli-engine')).toBe('muse-code');
  await page.getByText('이 방식의 과금·기능 비교').click();
  expect(await page.getByRole('table',{name:/CLI 실행/}).innerText()).toContain('버퍼링');
  await chip(page,'Gemini (Google)').click();
  await tab(page,/^CLI 실행/).click();
  expect(await page.getByRole('group',{name:'Antigravity CLI로 연결'}).getAttribute('data-cli-engine')).toBe('antigravity');
  await chip(page,'Ollama').click();
  expect(await tab(page,/^로컬/).getAttribute('aria-selected')).toBe('true');
  expect(await page.getByLabel(/서버 주소/).inputValue()).toBe('http://127.0.0.1:11434');
  await page.getByRole('button',{name:'로컬 서버 연결'}).click();
  await page.getByRole('group',{name:'연결 시험'}).waitFor();
  expect(log.find(entry=>entry.path==='/api/model-connections')?.body).toEqual({providerId:'ollama',methodId:'no-auth',name:'Ollama (로컬)',config:{providerConfig:{baseUrl:'http://127.0.0.1:11434',models:[]},allowPrivateNetwork:true}});
  // The new connection is listed as a local one.
  await page.locator('.account-table .provider-badge',{hasText:'로컬'}).waitFor();
 },60000);

 it('offers Claude as a subscription login with the API key next to it, and stays inside a 420px window',async()=>{
  const {page}=await open(420);
  await chip(page,'Claude (Anthropic)').click();
  expect(await tab(page,/^구독 로그인/).getAttribute('aria-selected')).toBe('true');
  await page.getByRole('button',{name:'Claude 계정으로 로그인 (권장)'}).waitFor();
  await page.getByText('이 방식의 과금·기능 비교').click();
  expect(await page.getByRole('table',{name:/구독 로그인/}).innerText()).toContain('5시간·7일 한도');
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await chip(page,'Gemini (Google)').click();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await page.screenshot({path:'/tmp/agentos-provider-add-420.png',fullPage:true});
 },60000);

 it('connects with a keychain reference instead of the key: the reference is checked first and only it reaches the provider prompt',async()=>{
  const {page,log}=await open(420);
  const tested:unknown[]=[];
  await page.route(url=>url.pathname==='/api/secrets/resolve-test',route=>{tested.push(JSON.parse(route.request().postData()!));return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ok:true,kind:'keychain'})});});
  await chip(page,'Gemini (Google)').click();
  const panel=page.locator('.provider-kind-panel:visible');
  await panel.getByRole('radio',{name:/^참조/}).check();
  await panel.getByRole('combobox',{name:'API 키 참조 종류'}).selectOption('keychain');
  await panel.getByRole('textbox',{name:'API 키 참조'}).fill('agentos-gemini/me');
  await panel.getByRole('button',{name:'참조 확인'}).click();
  await panel.getByText('참조를 읽을 수 있습니다 (keychain).').waitFor();
  expect(tested).toEqual([{ref:'keychain:agentos-gemini/me'}]);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await page.screenshot({path:'/tmp/agentos-provider-add-secret-ref-420.png',fullPage:true});
  await page.getByRole('button',{name:'API 키로 연결'}).click();
  await page.getByRole('group',{name:'연결 시험'}).waitFor();
  expect(log.find(entry=>entry.path.endsWith('/reply'))?.body).toEqual({promptId:'p1',value:'keychain:agentos-gemini/me'});
 },60000);
 it('guides a first-time owner: kind (추천 구독) → providers of that kind → provider steps → failed check with the fix → default model',async()=>{
  const {page,log}=await open(1000);
  const kinds=page.getByRole('radiogroup',{name:'무엇을 연결할까요'});
  expect(await kinds.getByRole('radio').count()).toBe(3);
  expect(await kinds.getByRole('radio',{name:/^구독 로그인/}).innerText()).toMatch(/추천[\s\S]*추가 요금 없음/);
  // Subscription: only providers with a subscription sign-in are offered, and the blocked ones are explained.
  await kinds.getByRole('radio',{name:/^구독 로그인/}).click();
  const picker=page.getByRole('combobox',{name:'프로바이더 선택'});
  expect(await picker.innerText()).not.toContain('Gemini');
  expect(await page.locator('.connect-note').innerText()).toContain('Gemini (Google)');
  await chip(page,'ChatGPT · OpenAI').click();
  const steps=page.getByRole('region',{name:'구독 로그인 순서'});
  expect(await steps.innerText()).toContain('기기 코드로 로그인');
  // API key: the provider's own steps, the key shape, billing and its links.
  await kinds.getByRole('radio',{name:/^API 키/}).click();
  expect(await tab(page,/^API 키/).getAttribute('aria-selected')).toBe('true');
  const keySteps=page.getByRole('region',{name:'API 키 발급 순서'});
  expect(await keySteps.innerText()).toContain('sk-proj-');
  expect(await keySteps.innerText()).toContain('ChatGPT 구독과 별개로 결제');
  expect(await keySteps.getByRole('link',{name:'결제·크레딧 페이지 열기'}).getAttribute('href')).toBe('https://platform.openai.com/settings/organization/billing/overview');
  // A key of another provider is pointed out (never blocked, never echoed).
  await keyField(page).fill('AIzaNotAnOpenAiKey123');
  expect(await page.locator('.connect-key-warning').innerText()).toContain('Gemini (Google) 키처럼 보입니다');
  await keyField(page).fill('sk-proj-browser-test');
  await page.getByRole('button',{name:'API 키로 연결'}).click();
  await page.getByRole('group',{name:'연결 시험'}).waitFor();
  expect(await page.getByRole('list',{name:'진행 단계'}).locator('[aria-current=step]').innerText()).toBe('연결 시험');
  await page.screenshot({path:'/tmp/agentos-connect-shots/flow-test-1000.png',fullPage:true});
  await page.getByRole('group',{name:'연결 시험'}).getByRole('button',{name:'연결 시험',exact:true}).click();
  // insufficient_quota on the short request: the cause for this kind, the billing page, the subscription instead.
  const fix=page.getByRole('group',{name:'해결 방법: 크레딧·쿼터 부족'});
  await fix.waitFor();
  expect(await fix.innerText()).toContain('이 연결은 API 키(종량제)입니다');
  expect(await fix.getByRole('link',{name:'결제·크레딧 페이지 열기'}).getAttribute('href')).toBe('https://platform.openai.com/settings/organization/billing/overview');
  await fix.getByRole('button',{name:'구독 로그인 연결 추가'}).waitFor();
  await page.screenshot({path:'/tmp/agentos-connect-shots/flow-fix-1000.png',fullPage:true});
  await page.getByRole('button',{name:'시험 없이 다음'}).click();
  // ⑤ What next: the default model and where this connection sits in automatic choice.
  const next=page.getByRole('group',{name:'다음 할 일'});
  await next.waitFor();
  expect(await next.innerText()).toContain('API 키라 대체로만 쓰입니다');
  await next.getByRole('button',{name:'기본 모델로 지정'}).click();
  await next.getByText(/기본 모델을 .+\(으\)로 지정했습니다\. 에이전트도 켰습니다\./).waitFor();
  expect(log.find(entry=>entry.path==='/api/native-agent/config')?.body).toMatchObject({enabled:true,model:'gemini-4-hydrogen'});
  await page.screenshot({path:'/tmp/agentos-connect-shots/flow-next-1000.png',fullPage:true});
  // The connection card now carries the state badge.
  expect(await page.locator('.account-table .provider-state').first().innerText()).toBeTruthy();
 },60000);
});
