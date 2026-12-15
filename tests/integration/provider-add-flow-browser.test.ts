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
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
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
  let count=0;
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),path=new URL(request.url()).pathname,body=request.postData()?JSON.parse(request.postData()!):undefined;
   const json=(value:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
   if(request.method()==='POST')log.push({path,body});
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
   const action=/^\/api\/model-connections\/([^/]+)\/(discover|rename)$/.exec(path);
   if(action?.[2]==='discover')return json({items:[model('gemini-4-hydrogen','google'),model('gemini-3.5-flash','google')],verification:'discovered'});
   if(action?.[2]==='rename'){const item=connections.find(entry=>entry.id===action[1]);if(item)item.label=body.name;return json({...item});}
   return json({error:{code:'not_found',message:'없음: '+path}},404);
  });
  await page.goto(base);
  await page.getByRole('group',{name:'자주 쓰는 프로바이더'}).waitFor();
  return {page,log};
 }
 const overflow=(page:Page)=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
 // The key field (its label 'API 키' is also the name of the tab panel around it).
 const keyField=(page:Page)=>page.locator('#provider-kind-panel input[type=password]');
 const tab=(page:Page,name:RegExp)=>page.getByRole('tablist',{name:'계정 종류'}).getByRole('tab',{name});

 it('connects a Gemini API key through select → kind → key → test → save, and adds a second account of the same provider',async()=>{
  const {page,log}=await open(1000);
  // Bedrock needs cloud credentials, so it is left to the advanced form instead of the picker.
  expect(await page.getByRole('combobox',{name:'프로바이더 선택'}).innerText()).not.toContain('Amazon Bedrock');
  await page.getByRole('button',{name:'Gemini (Google)'}).click();
  expect(await tab(page,/^구독 로그인/).isDisabled()).toBe(true);
  expect(await tab(page,/^구독 로그인/).innerText()).toContain('약관 위험');
  expect(await tab(page,/^웹 쿠키/).isDisabled()).toBe(true);
  expect(await tab(page,/^API 키/).getAttribute('aria-selected')).toBe('true');
  expect(await tab(page,/^CLI 실행/).isEnabled()).toBe(true);
  const off=page.getByRole('list',{name:'쓸 수 없는 계정 종류'});
  expect(await off.innerText()).toContain('Antigravity OAuth 토큰 직접 사용');
  expect(await off.innerText()).toContain('지원 안 함: 약관 위험');
  const table=page.getByRole('table',{name:/Gemini \(Google\) · API 키/});
  for(const label of ['도구 호출','스트리밍','이미지','웹 검색','남은 한도 조회'])expect(await table.innerText()).toContain(label);
  await keyField(page).fill(KEY);
  await page.getByRole('button',{name:'API 키로 연결'}).click();
  await page.getByRole('group',{name:'연결 테스트'}).waitFor();
  // The key is answered to the provider prompt only; the start request carries the method and name.
  const startBody=log.find(entry=>entry.path==='/api/model-connections')!.body;
  expect(startBody).toEqual({providerId:'google',methodId:'api-key',name:'Gemini API 키',config:{allowPrivateNetwork:false}});
  expect(JSON.stringify(startBody)).not.toContain(KEY);
  expect(log.find(entry=>entry.path.endsWith('/reply'))?.body).toEqual({promptId:'p1',value:KEY});
  await page.getByRole('button',{name:'연결 테스트'}).click();
  await page.getByText('연결 테스트 통과: 모델 2개를 확인했습니다.').waitFor();
  await page.getByRole('button',{name:'다음: 저장'}).click();
  await page.locator('.provider-save').getByLabel(/^연결 이름/).fill('Gemini 개인 키');
  await page.getByRole('button',{name:'저장',exact:true}).click();
  await page.locator('.provider-done').waitFor();
  expect(log.some(entry=>entry.path.endsWith('/rename')&&JSON.stringify(entry.body)==='{"name":"Gemini 개인 키"}')).toBe(true);
  expect(await page.locator('.provider-list').innerText()).toContain('Gemini 개인 키');
  // A second account of the same provider starts again on the same kind.
  await page.getByRole('button',{name:'같은 프로바이더에 계정 하나 더 추가'}).click();
  expect(await tab(page,/^API 키/).getAttribute('aria-selected')).toBe('true');
  expect(await keyField(page).inputValue()).toBe('');
 },60000);

 it('shows the CLI slot for Meta Muse and Gemini, and connects Ollama through its local endpoint',async()=>{
  const {page,log}=await open(1000);
  await page.getByRole('button',{name:'Meta Muse'}).click();
  expect(await page.getByRole('list',{name:'쓸 수 없는 계정 종류'}).innerText()).toContain('Muse Code 키 직접 사용');
  await tab(page,/^CLI 실행/).click();
  const slot=page.getByRole('group',{name:'Muse Code CLI로 연결'});
  expect(await slot.getAttribute('data-cli-engine')).toBe('muse-code');
  expect(await page.getByRole('table',{name:/CLI 실행/}).innerText()).toContain('버퍼링');
  await page.getByRole('button',{name:'Gemini (Google)'}).click();
  await tab(page,/^CLI 실행/).click();
  expect(await page.getByRole('group',{name:'Antigravity CLI로 연결'}).getAttribute('data-cli-engine')).toBe('antigravity');
  await page.getByRole('button',{name:'Ollama'}).click();
  expect(await tab(page,/^로컬/).getAttribute('aria-selected')).toBe('true');
  expect(await page.getByLabel(/서버 주소/).inputValue()).toBe('http://127.0.0.1:11434');
  await page.getByRole('button',{name:'로컬 서버 연결'}).click();
  await page.getByRole('group',{name:'연결 테스트'}).waitFor();
  expect(log.find(entry=>entry.path==='/api/model-connections')?.body).toEqual({providerId:'ollama',methodId:'no-auth',name:'Ollama (로컬)',config:{providerConfig:{baseUrl:'http://127.0.0.1:11434',models:[]},allowPrivateNetwork:true}});
  // The new connection is listed as a local one.
  await page.locator('.provider-list .provider-badge',{hasText:'로컬'}).waitFor();
 },60000);

 it('offers Claude as a subscription login with the API key next to it, and stays inside a 420px window',async()=>{
  const {page}=await open(420);
  await page.getByRole('button',{name:'Claude (Anthropic)'}).click();
  expect(await tab(page,/^구독 로그인/).getAttribute('aria-selected')).toBe('true');
  await page.getByRole('button',{name:'Claude 계정으로 로그인 (권장)'}).waitFor();
  expect(await page.getByRole('table',{name:/구독 로그인/}).innerText()).toContain('5시간·7일 한도');
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await page.getByRole('button',{name:'Gemini (Google)'}).click();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await page.screenshot({path:'/tmp/agentos-provider-add-420.png',fullPage:true});
 },60000);

 it('connects with a keychain reference instead of the key: the reference is checked first and only it reaches the provider prompt',async()=>{
  const {page,log}=await open(420);
  const tested:unknown[]=[];
  await page.route(url=>url.pathname==='/api/secrets/resolve-test',route=>{tested.push(JSON.parse(route.request().postData()!));return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ok:true,kind:'keychain'})});});
  await page.getByRole('button',{name:'Gemini (Google)'}).click();
  const panel=page.locator('#provider-kind-panel');
  await panel.getByRole('radio',{name:/^참조/}).check();
  await panel.getByRole('combobox',{name:'API 키 참조 종류'}).selectOption('keychain');
  await panel.getByRole('textbox',{name:'API 키 참조'}).fill('agentos-gemini/me');
  await panel.getByRole('button',{name:'참조 확인'}).click();
  await panel.getByText('참조를 읽을 수 있습니다 (keychain).').waitFor();
  expect(tested).toEqual([{ref:'keychain:agentos-gemini/me'}]);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await page.screenshot({path:'/tmp/agentos-provider-add-secret-ref-420.png',fullPage:true});
  await page.getByRole('button',{name:'API 키로 연결'}).click();
  await page.getByRole('group',{name:'연결 테스트'}).waitFor();
  expect(log.find(entry=>entry.path.endsWith('/reply'))?.body).toEqual({promptId:'p1',value:'keychain:agentos-gemini/me'});
 },60000);
});
