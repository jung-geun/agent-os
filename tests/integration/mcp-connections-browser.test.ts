import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {McpConnectorList} from '@agent-os/contracts/mcp-connectors';
import type {McpServerView} from '@agent-os/contracts/mcp-servers';
import {mcpConnectorCloudCheck,mcpConnectorList,mcpImportAnswer,mcpRegistryItems,mcpRegistryList,mcpServers} from './mcp-ui-fixtures.ts';

/*
 * 도구·스킬 › MCP 서버 laid out like Notion's 연결 settings (apps/web/src/mcp-connectors.tsx, mcp-connector-modal.tsx, ui-modal.tsx)
 * in a real browser against a fake API (the fixtures of the UI audit, mcp-ui-fixtures.ts): the tabs, search and filters, a card's
 * dialog (opens, traps focus, Esc and the background close it, asks before dropping typed input), switching connection types, the
 * setup steps inside the dialog, the 연결됨 list with each server's state, and "+ 연결 추가하기".
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
const at='2026-12-19T10:00:00.000Z';
const newId='7c0a0099-1f2e-4a3b-8c4d-5e6f7a8b9c0d',registryId='7c0a0099-1f2e-4a3b-8c4d-5e6f7a8b9c0e';

describe.skipIf(chrome===null)('MCP 연결 화면 (찾아보기 · 연결됨 · 관리, dialogs)',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 const contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'mcp-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/mcp-servers-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();});

 /** The page with a fake API; `calls` records the changes it was asked for. */
 async function open(width:number,{inWindow=false,registryComplete=true,configure,colorScheme}:{inWindow?:boolean;registryComplete?:boolean;configure?:(servers:McpServerView[])=>void;colorScheme?:'light'|'dark'}={}){
  const context=await browser.newContext({viewport:{width,height:inWindow?760:844},locale:'ko-KR',reducedMotion:'reduce',...colorScheme?{colorScheme}:{}});
  contexts.push(context);
  const page=await context.newPage();
  const servers:McpServerView[]=structuredClone(mcpServers),connectors:McpConnectorList=structuredClone(mcpConnectorList);
  configure?.(servers);
  const calls:string[]=[],errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{(window as unknown as {__opened:string[]}).__opened=[];window.open=((url:string)=>{(window as unknown as {__opened:string[]}).__opened.push(String(url));return null;}) as typeof window.open;});
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),path=new URL(request.url()).pathname,method=request.method();
   const json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if(method!=='GET')calls.push(method+' '+path+' '+(request.postData()??''));
   if(path==='/api/owner/session')return json({csrfToken:'csrf'});
   if(path==='/api/mcp-servers'&&method==='GET')return json({items:servers});
   if(path==='/api/mcp-connectors')return json(connectors);
   if(path==='/api/mcp/approvals')return json({items:[],recent:[]});
   // GitHub MCP 레지스트리 (mcp-registry.tsx): the snapshot, searched; connecting makes a switched-off server.
   if(path==='/api/mcp-registry'){
    const list=mcpRegistryList(new URL(request.url()).searchParams.get('q')??'',registryComplete);
    return json({...list,items:list.items.map(item=>({...item,connections:[...item.connections,...servers.filter(made=>made.id===registryId&&item.id==='io.github.example/docs-search').map(made=>({serverId:made.id,name:made.name,endpoint:item.endpoints[0]!.key,linked:true}))]}))});
   }
   if(path==='/api/mcp-registry/connect'){
    const made:McpServerView={id:registryId,name:'docs-search',label:'Docs Search · GitHub MCP 레지스트리',enabled:false,transport:'http',url:'https://mcp.docs-search.example.invalid/mcp',headers:[{name:'Au'+'thorization',configured:true}],oauth:false,auth:null,
     tools:{allow:[],deny:[]},requireApproval:true,toolPolicies:{},mainOnly:false,timeoutMs:60000,createdAt:at,updatedAt:at,status:{state:'off',detail:null,toolCount:null,serverToolCount:null,checkedAt:null,server:null}};
    servers.push(made);
    return json({server:made,next:'test'},201);
   }
   if(path==='/api/mcp/project-servers')return json({items:[]});
   if(path==='/api/mcp-servers/imports')return json(mcpImportAnswer);
   if(/\/api\/mcp-connectors\/[^/]+\/check$/.test(path))return json({...mcpConnectorCloudCheck,ok:true,requirements:[{id:'endpoint',label:'서버 주소 응답',ok:true,detail:'HTTP 401 (로그인 필요 · 정상)',help:null}]});
   if(path==='/api/mcp-connectors/afterglow/connect'){
    const body=JSON.parse(request.postData()!) as {name?:string};
    const made:McpServerView={id:newId,name:body.name??'afterglow',label:'Afterglow · Afterglow MCP — OAuth 로그인',enabled:true,transport:'http',url:'https://cloud.example.invalid/api/v1/mcp',headers:[],oauth:true,
     auth:{state:'needs-login',expiresAt:null,loggedInAt:null,detail:null},tools:{allow:[],deny:[]},requireApproval:true,toolPolicies:{},mainOnly:false,timeoutMs:60000,createdAt:at,updatedAt:at,
     status:{state:'idle',detail:null,toolCount:null,serverToolCount:null,checkedAt:null,server:null}};
    servers.push(made);
    connectors.items.find(item=>item.id==='afterglow')!.servers.push({id:newId,name:made.name,variant:'oauth',enabled:true,state:'idle',auth:'needs-login'});
    return json({server:made,login:true},201);
   }
   if(path==='/api/mcp-servers/'+newId+'/oauth/start')return json({authorizationUrl:'https://cloud.example.invalid/oauth/authorize?state=fake',expiresAt:at});
   if(path==='/api/mcp-connectors/servers/'+newId+'/finish'){
    const made=servers.find(item=>item.id===newId)!;made.status={...made.status,state:'connected',toolCount:3,serverToolCount:3,checkedAt:at,server:{name:'afterglow-mcp',version:'2.4.0'}};
    return json({applied:3,test:{ok:true,error:null,server:{name:'afterglow-mcp',version:'2.4.0'},elapsedMs:420,tools:[
     {name:'list_servers',policy:'allow',policySet:true,agentName:'mcp__afterglow-2__list_servers',description:'List VMs.'},
     {name:'start_server',policy:'approval',policySet:true,agentName:'mcp__afterglow-2__start_server',description:'Start a VM.'},
     {name:'delete_server',policy:'approval',policySet:true,agentName:'mcp__afterglow-2__delete_server',description:'Delete a VM.'}]}});
   }
   return json({error:{code:'not_found',message:'가짜 API에 없는 경로: '+method+' '+path}},404);
  });
  await page.goto(base+(inWindow?'/?window=1':''));
  await page.getByRole('heading',{name:'MCP 서버',exact:true}).waitFor();
  await page.locator('.conn-card').first().waitFor();
  return {page,calls,errors};
 }
 const cards=(page:Page)=>page.locator('.conn-category:not(.conn-registry) .conn-cards').getByRole('button');
 const registryCards=(page:Page)=>page.locator('.conn-registry .conn-cards').getByRole('button');
 const cardNames=async(page:Page)=>(await cards(page).evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label')??'')));
 const overflow=(page:Page)=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);

 it('browses by category with search and filters, names services (not their tools) and switches tabs by keyboard',async()=>{
  const {page,errors}=await open(1200);
  expect(await page.locator('.conn-category h3').allInnerTexts()).toEqual(['생산성','개발·디자인','클라우드·인프라','광고·분석','스마트홈','직접 추가','GitHub MCP 레지스트리 · 원격 서버']);
  // Services by their own names: Google Workspace (gog is a type inside it), Afterglow is a third-party OpenStack management connector.
  expect(await cardNames(page)).toEqual(['Google Workspace 관리','Notion 관리','Figma 연결','Sentry 연결','Supabase 연결','Linear 연결','Cloudflare 연결','Google Cloud 연결','Afterglow 관리','Stripe 연결','Google AdSense 연결','Google Ads 연결','Google Home 관리','Apple Home 관리','원격 MCP 서버 (URL) 추가','로컬 명령 (stdio) 추가','설정 파일에서 가져오기 추가']);
  expect(await page.getByRole('tabpanel').innerText()).not.toMatch(/\bgog\b/);
  // Afterglow's server is failing in the fixture, so it has no connected check.
  expect(await page.locator('.conn-category:not(.conn-registry) .conn-card.is-connected').count()).toBe(3);
  expect(await page.locator('.conn-card',{hasText:'Google Home'}).innerText()).toContain('로그인 필요');
  expect(await page.locator('.conn-card',{hasText:'Afterglow'}).innerText()).toContain('오류');
  // Search: names, descriptions and the connection types (캘린더 finds Google Workspace through its Google 캘린더 type).
  await page.getByRole('searchbox',{name:'연결 검색'}).fill('캘린더');
  expect(await cardNames(page)).toEqual(['Google Workspace 관리']);
  await page.getByRole('searchbox',{name:'연결 검색'}).fill('없는 서비스');
  await page.getByText('찾는 연결이 없습니다.',{exact:false}).waitFor();
  await page.getByRole('searchbox',{name:'연결 검색'}).fill('');
  await page.getByRole('combobox',{name:'카테고리'}).selectOption({label:'스마트홈'});
  expect(await cardNames(page)).toEqual(['Google Home 관리','Apple Home 관리']);
  await page.getByRole('combobox',{name:'카테고리'}).selectOption({label:'모든 카테고리'});
  await page.getByRole('combobox',{name:'연결 방식'}).selectOption({label:'내장'});
  expect(await cardNames(page)).toEqual(['Google AdSense 연결','Apple Home 관리']);
  await page.getByRole('combobox',{name:'연결 방식'}).selectOption({label:'로컬 명령'});
  // A type is filed by how it signs in: Notion's local server with an integration token counts as 토큰, not 로컬 명령.
  expect(await cardNames(page)).toEqual(['Google Workspace 관리','Figma 연결','Google Cloud 연결','Google Ads 연결','로컬 명령 (stdio) 추가','설정 파일에서 가져오기 추가']);
  await page.getByRole('combobox',{name:'연결 방식'}).selectOption({label:'토큰'});
  expect(await cardNames(page)).toEqual(['Notion 관리','Afterglow 관리','원격 MCP 서버 (URL) 추가','설정 파일에서 가져오기 추가']);
  await page.getByRole('combobox',{name:'연결 방식'}).selectOption({label:'모든 연결 방식'});
  // Tabs: arrow keys move, the panel follows.
  const tablist=page.getByRole('tablist',{name:'연결 보기'});
  await tablist.getByRole('tab',{name:'연결 찾아보기'}).focus();
  await page.keyboard.press('ArrowRight');
  expect(await tablist.getByRole('tab',{selected:true}).innerText()).toBe('연결됨 ('+mcpServers.length+')');
  await page.locator('.conn-row').first().waitFor();
  await page.keyboard.press('ArrowRight');
  expect(await tablist.getByRole('tab',{selected:true}).innerText()).toBe('관리');
  await page.locator('.mcp-server').first().waitFor();
  // 관리 keeps the existing server cards and the Google OAuth client; no search there.
  expect(await page.getByRole('searchbox').count()).toBe(0);
  await page.locator('.mcp-google').waitFor();
  expect(errors).toEqual([]);
 },60000);

 it('lists every configured server on 연결됨 with its state, origin, tools and last test',async()=>{
  const {page}=await open(1200);
  await page.getByRole('tab',{name:/^연결됨/}).click();
  const rows=page.locator('.conn-row');
  await rows.first().waitFor();
  expect(await rows.count()).toBe(mcpServers.length);
  const row=async(name:string)=>(await page.locator('.conn-row',{has:page.getByRole('button',{name:name+' 관리',exact:true})}).innerText()).replace(/\s+/g,' ');
  // The owner's install: Notion, Google Workspace, Afterglow, Apple Home by service name, from the catalog (AgentOS 제공).
  expect(await row('Notion')).toMatch(/^연결됨 Notion AgentOS 제공 원격 서버 · .+ 도구 14개 마지막 시험/);
  expect(await row('Google Workspace')).toMatch(/^연결됨 Google Workspace AgentOS 제공 로컬 명령 · 별도 로그인 없음 도구 25개/);
  expect(await row('Google Workspace 2')).toMatch(/^꺼짐 Google Workspace 2 /);
  expect(await row('Afterglow')).toMatch(/^오류 Afterglow AgentOS 제공 원격 서버 · 토큰 \(HTTP 헤더\) afterglow\.example\.invalid — 서버가 HTTP 404\(으\)로 답했습니다\. MCP 주소가 맞는지 확인하세요\. 마지막 성공 .+ 마지막 시험 .+ 다시 시도 관리$/);
  expect(await row('Apple Home')).toMatch(/^연결됨 Apple Home AgentOS 제공 AgentOS 내장 · 별도 로그인 없음 도구 2개/);
  expect(await row('Google Home')).toMatch(/^로그인 필요 Google Home /);
  // Servers added by hand or imported keep their own label and say where they came from.
  expect(await row('GitHub 이슈·PR·코드 검색 (회사 조직 전용 토큰)')).toContain('직접 추가');
  expect(await row('Claude Code · 사용자')).toMatch(/^꺼짐 .*가져옴/);
  expect(await row('filesystem-documents-archive')).toMatch(/^연결됨 .*아직 시험 안 함|^연결됨 .*마지막 시험/);
  // No row of a catalog service is named for the tool behind it.
  // (A server's own error text may name it; the name and the connection columns do not.)
  for(const name of ['Notion','Google Workspace','Google Workspace 2','Afterglow','Apple Home']){
   const line=page.locator('.conn-row',{has:page.getByRole('button',{name:name+' 관리',exact:true})});
   const text=await line.evaluate(node=>[...node.querySelectorAll('.conn-row-name, .conn-row-detail')].map(part=>[...part.childNodes].filter(child=>!(child instanceof Element&&child.matches('.conn-row-error'))).map(child=>child.textContent).join(' ')).join(' '));
   expect(text).not.toMatch(/\bgog\b/);
  }
  // Filters apply here too.
  await page.getByRole('combobox',{name:'카테고리'}).selectOption({label:'직접 추가'});
  expect(await rows.count()).toBe(5);
  await page.getByRole('searchbox',{name:'연결 검색'}).fill('linear');
  expect(await rows.count()).toBe(1);
  // 관리 on a hand-added server opens its own dialog.
  await page.getByRole('button',{name:'Linear 작업 관리 관리'}).click();
  const dialog=page.getByRole('dialog',{name:'Linear 작업 관리'});
  await dialog.waitFor();
  expect(await dialog.innerText()).toContain('직접 추가');
  expect(await dialog.locator('.conn-state').innerText()).toBe('오류');
 },60000);

 it('keeps customized Afterglow labels and unrelated OpenStack servers distinct',async()=>{
  const {page,calls}=await open(1200,{configure:servers=>{
   const afterglow=servers.find(server=>server.name==='afterglow')!;
   afterglow.label='OpenStack · 내 맞춤 연결';
   servers.push({...afterglow,id:newId,name:'independent-openstack',label:'OpenStack 자체 서버'});
  }});
  await page.getByRole('tab',{name:/^연결됨/}).click();
  await page.getByRole('button',{name:'OpenStack · 내 맞춤 연결 관리',exact:true}).waitFor();
  await page.getByRole('button',{name:'OpenStack 자체 서버 관리',exact:true}).waitFor();
  expect(calls).toEqual([]);
 },60000);

 it('opens a card in a dialog inside the app window: focus trapped, Esc and the background close it, types switch',async()=>{
  const {page,errors}=await open(1200,{inWindow:true});
  const notion=cards(page).filter({hasText:'Notion'});
  await notion.click();
  const dialog=page.getByRole('dialog',{name:'Notion'});
  await dialog.waitFor();
  // Over the app window, centred in it (the window is 900×640 at 40,30), not over the whole page.
  const layer=await page.locator('.ui-modal-layer').boundingBox(),box=(await dialog.boundingBox())!;
  expect(layer).toEqual({x:40,y:30,width:900,height:640});
  expect(Math.abs(box.x+box.width/2-(40+450))).toBeLessThan(2);
  expect(Math.abs(box.y+box.height/2-(30+320))).toBeLessThan(2);
  expect(await dialog.innerText()).toContain('2개 유형 중 1개 연결됨');
  // Focus is inside the dialog, Tab never leaves it, the page behind is inert.
  expect(await page.evaluate(()=>!!document.activeElement?.closest('[role=dialog]'))).toBe(true);
  for(let i=0;i<40;i++){await page.keyboard.press('Tab');expect(await page.evaluate(()=>!!document.activeElement?.closest('[role=dialog]'))).toBe(true);}
  expect(await page.locator('.conn-tabs').evaluate(node=>!!node.closest('[inert]'))).toBe(true);
  // The connected type shows its server: state, tools, and the main action (연결 시험 when logged in).
  const types=dialog.getByRole('tablist',{name:'연결 방식'});
  expect(await types.getByRole('tab',{selected:true}).innerText()).toContain('공식 원격 서버 (OAuth)');
  expect(await dialog.locator('.conn-status-line').innerText()).toContain('도구 14개');
  await dialog.getByRole('button',{name:'다시 로그인'}).waitFor();
  await dialog.locator('.conn-pane-footer').getByRole('button',{name:'연결 시험'}).waitFor();
  // Another type: its overview (what it does, what it needs) and 연결; the arrow keys move between types.
  await types.getByRole('tab',{name:/통합 토큰/}).click();
  await dialog.getByRole('heading',{name:/통합 토큰 \(로컬 서버\)/}).waitFor();
  expect(await dialog.locator('.conn-checklist li').count()).toBeGreaterThan(1);
  expect(await dialog.locator('.conn-needs').innerText()).toContain('Node 패키지 실행기 (npx)');
  await page.keyboard.press('ArrowUp');
  expect(await types.getByRole('tab',{selected:true}).innerText()).toContain('공식 원격 서버');
  // Esc closes and focus returns to the card.
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'detached'});
  expect(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label'))).toBe('Notion 관리');
  expect(await page.locator('.conn-tabs').evaluate(node=>!!node.closest('[inert]'))).toBe(false);
  // A click on the dimmed background closes too, but first asks when something was typed.
  await cards(page).filter({hasText:'Google Cloud'}).click();
  const cloud=page.getByRole('dialog',{name:'Google Cloud'});
  await cloud.locator('.conn-pane-footer').getByRole('button',{name:'연결',exact:true}).click();
  await cloud.getByLabel('서버 이름').fill('gcloud-work');
  await page.mouse.click(50,40);
  await cloud.getByText('입력한 내용이 저장되지 않았습니다. 닫을까요?').waitFor();
  await cloud.getByRole('button',{name:'계속 입력'}).click();
  expect(await cloud.getByLabel('서버 이름').inputValue()).toBe('gcloud-work');
  await page.keyboard.press('Escape');
  await cloud.getByRole('button',{name:'버리고 닫기'}).click();
  await cloud.waitFor({state:'detached'});
  expect(errors).toEqual([]);
 },60000);

 it('connects Afterglow with OAuth inside the dialog: input and check, save, login, connection test',async()=>{
  const {page,calls,errors}=await open(1200,{inWindow:true});
  await cards(page).filter({hasText:'Afterglow'}).click();
  const dialog=page.getByRole('dialog',{name:'Afterglow'});
  // The token server exists and failed; the OAuth type is not connected yet.
  expect(await dialog.locator('.conn-state').innerText()).toBe('오류');
  await dialog.getByRole('tab',{name:/Afterglow MCP — OAuth/}).click();
  await dialog.locator('.conn-pane-footer').getByRole('button',{name:'연결',exact:true}).click();
  const step=()=>dialog.locator('.mcp-steps [aria-current=step]').innerText();
  await dialog.locator('.mcp-requirements').waitFor();
  expect(await step()).toBe('2. 입력·확인');
  await dialog.getByLabel('서버 이름').fill('afterglow-2');
  await dialog.getByLabel('Afterglow 주소').fill('https://cloud.example.invalid');
  await dialog.getByRole('button',{name:'필요 조건 확인'}).click();
  await expect.poll(()=>calls.filter(call=>call.includes('/afterglow/check')).length).toBe(2);
  expect(calls.at(-1)).toContain('"url":"https://cloud.example.invalid"');
  await dialog.getByRole('button',{name:'저장',exact:true}).click();
  await dialog.getByText('afterglow-2 서버를 추가했습니다.',{exact:false}).waitFor();
  expect(JSON.parse(calls.find(call=>call.includes('/afterglow/connect'))!.split(' ').slice(2).join(' '))).toEqual({variant:'oauth',values:{url:'https://cloud.example.invalid'},name:'afterglow-2'});
  await expect.poll(step).toBe('4. 로그인');
  // 로그인 opens the authorization page in a new window.
  await dialog.locator('.conn-pane-footer').getByRole('button',{name:'로그인',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {__opened:string[]}).__opened)).toEqual(['https://cloud.example.invalid/oauth/authorize?state=fake']);
  await dialog.locator('.conn-pane-footer').getByRole('button',{name:'연결 시험',exact:true}).click();
  await dialog.locator('.mcp-test').waitFor();
  expect(await dialog.locator('.mcp-test').innerText()).toContain('연결 성공 · afterglow-mcp 2.4.0 · 도구 3개 · 읽기 전용 1개는 자동 허용');
  await dialog.getByRole('button',{name:'완료',exact:true}).click();
  await dialog.getByText('2개 유형 중 2개 연결됨').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('tab',{name:'연결됨 ('+(mcpServers.length+1)+')'}).click();
  await page.getByRole('button',{name:'Afterglow 2 관리'}).waitFor();
  expect(errors).toEqual([]);
 },60000);

 it('"+ 연결 추가하기" offers a remote server, a local command and imports, each in a dialog',async()=>{
  const {page}=await open(1200);
  const add=page.getByRole('button',{name:'+ 연결 추가하기'});
  await add.click();
  const menu=page.getByRole('menu',{name:'연결 추가하기'});
  expect(await menu.getByRole('menuitem').evaluateAll(nodes=>nodes.map(node=>node.querySelector('strong')?.textContent))).toEqual(['원격 MCP 서버 (URL)','로컬 명령 (stdio)','설정 파일에서 가져오기']);
  expect(await page.evaluate(()=>document.activeElement?.getAttribute('role'))).toBe('menuitem');
  await page.keyboard.press('ArrowDown');
  expect(await page.evaluate(()=>document.activeElement?.textContent)).toContain('로컬 명령 (stdio)');
  await page.keyboard.press('Escape');
  await menu.waitFor({state:'detached'});
  expect(await add.evaluate(node=>node===document.activeElement)).toBe(true);
  await add.click();
  await menu.getByRole('menuitem',{name:/원격 MCP 서버/}).click();
  const remote=page.getByRole('dialog',{name:'원격 MCP 서버 추가'});
  await remote.waitFor();
  expect(await remote.getByLabel('주소').count()).toBe(1);
  await remote.getByRole('button',{name:'취소'}).click();
  await remote.waitFor({state:'detached'});
  await add.click();
  await page.getByRole('menuitem',{name:/설정 파일에서 가져오기/}).click();
  const imports=page.getByRole('dialog',{name:'설정 파일에서 가져오기'});
  await imports.locator('.mcp-import').first().waitFor();
  expect(await imports.locator('.mcp-import').count()).toBe(2);
  expect(await imports.getByRole('button',{name:'같은 이름이 이미 있음'}).count()).toBe(1);
  await imports.getByRole('button',{name:'닫기',exact:true}).last().click();
  await imports.waitFor({state:'detached'});
 },60000);

 it('shows the registry snapshot with its source, and makes a switched-off server from an endpoint the owner picks and signs in',async()=>{
  const {page,calls,errors}=await open(1200);
  const section=page.locator('.conn-registry');
  await registryCards(page).first().waitFor();
  // Where the list came from, when, and what it leaves out; the snapshot was validated, so no warning.
  const meta=await section.locator('.conn-registry-meta').innerText();
  expect(meta).toContain('api.mcp.github.com');expect(meta).toContain('등록 서버 1455개 중 원격 주소가 있는 1181개');expect(meta).toContain('HTTP 1219 · SSE 22');expect(meta).toContain('어떤 서버에도 접속하지 않습니다');
  expect(await section.getByRole('alert').count()).toBe(0);
  expect(await registryCards(page).evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label')))).toEqual(['Docs Search 연결','Loom 연결','Sentry 관리']);
  // The toolbar's search reaches the registry; local and built-in filters hide it (it is remote only).
  await page.getByRole('searchbox',{name:'연결 검색'}).fill('loom');
  await expect.poll(()=>registryCards(page).count()).toBe(1);
  await page.getByRole('searchbox',{name:'연결 검색'}).fill('');
  await expect.poll(()=>registryCards(page).count()).toBe(3);
  await page.getByRole('combobox',{name:'연결 방식'}).selectOption({label:'로컬 명령'});
  expect(await section.count()).toBe(0);
  await page.getByRole('combobox',{name:'연결 방식'}).selectOption({label:'모든 연결 방식'});
  await page.getByRole('combobox',{name:'카테고리'}).selectOption({label:'GitHub MCP 레지스트리'});
  expect(await cards(page).count()).toBe(0);
  await registryCards(page).first().waitFor();

  // A blocked endpoint (a secret in the address) cannot be added; a host variable is typed by the owner.
  await registryCards(page).filter({hasText:'Loom'}).click();
  const loom=page.getByRole('dialog',{name:'Loom'});
  await loom.getByRole('textbox',{name:'loom_host'}).waitFor();
  await loom.getByRole('radio',{name:/api_key/}).check();
  expect(await loom.innerText()).toContain('주소에 비밀 값이 들어가는 방식');
  expect(await loom.getByRole('button',{name:'연결 추가'}).isDisabled()).toBe(true);
  await loom.getByRole('button',{name:'닫기',exact:true}).last().click();
  await loom.waitFor({state:'detached'});

  await registryCards(page).filter({hasText:'Docs Search'}).click();
  const dialog=page.getByRole('dialog',{name:'Docs Search'});
  await dialog.waitFor();
  expect(await dialog.innerText()).toContain('AgentOS가 검증하지 않았습니다');
  // Nothing is chosen for the owner: no sign-in method is preselected and the form cannot be sent without one.
  expect(await dialog.locator('input[type=radio][name$="-auth"]').evaluateAll(nodes=>nodes.map(node=>(node as HTMLInputElement).checked))).toEqual([false,false,false]);
  expect(await dialog.getByRole('button',{name:'연결 추가'}).isDisabled()).toBe(true);
  // 인증 없음 offers only the non-secret header; 토큰·헤더 asks for the declared token.
  await dialog.getByRole('radio',{name:/인증 없음/}).check();
  expect(await dialog.getByLabel('token').count()).toBe(0);
  await dialog.getByRole('radio',{name:/토큰·헤더/}).check();
  await dialog.getByLabel('token').fill('fake-registry-token');
  expect(await dialog.getByLabel('token').getAttribute('type')).toBe('password');
  // Switching to the other endpoint drops what was typed for this one.
  await dialog.getByRole('radio',{name:/SSE/}).check();
  await dialog.getByRole('radio',{name:/Streamable HTTP/}).check();
  await dialog.getByRole('radio',{name:/토큰·헤더/}).check();
  expect(await dialog.getByLabel('token').inputValue()).toBe('');
  await dialog.getByLabel('token').fill('fake-registry-token');
  await dialog.getByRole('button',{name:'연결 추가'}).click();
  // The usual server dialog takes over: switched off, with 연결 시험 as the next step the owner takes.
  const made=page.getByRole('dialog',{name:'Docs Search · GitHub MCP 레지스트리'});
  await made.waitFor();
  expect(await made.getByRole('switch',{name:'docs-search 사용'}).isChecked()).toBe(false);
  await made.getByRole('button',{name:'연결 시험'}).waitFor();
  const sent=calls.filter(call=>call.startsWith('POST /api/mcp-registry/connect'));
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0]!.slice(sent[0]!.indexOf('{')))).toEqual({entry:'io.github.example/docs-search',endpoint:mcpRegistryItems[0]!.endpoints[0]!.key,auth:'headers',variables:{},headers:[{name:'Au'+'thorization',variables:{token:'fake-registry-token'}}]});
  // Adding did not test, log in or switch anything on.
  expect(calls.filter(call=>!call.startsWith('POST /api/mcp-registry/connect'))).toEqual([]);
  expect(await page.evaluate(()=>(window as unknown as {__opened:string[]}).__opened)).toEqual([]);
  await made.getByRole('button',{name:'닫기',exact:true}).first().click();
  await made.waitFor({state:'detached'});
  await page.getByText('아직 접속하지 않았습니다',{exact:false}).waitFor();
  await expect.poll(()=>registryCards(page).first().getAttribute('aria-label')).toBe('Docs Search 관리');
  expect(errors).toEqual([]);
 },60000);

 it('warns when the snapshot was not validated as the whole registry',async()=>{
  const {page}=await open(1200,{registryComplete:false});
  await page.locator('.conn-registry').getByRole('alert').waitFor();
  expect(await page.locator('.conn-registry').getByRole('alert').innerText()).toMatch(/전체 목록으로 검증되지 않았습니다.*page 7 failed/);
 },60000);

 it.each(['light','dark'] as const)('selects Workspace products with the keyboard in a 390px %s window',async colorScheme=>{
  const {page,errors}=await open(390,{colorScheme});
  await page.getByRole('button',{name:'Google Workspace 관리'}).click();
  const dialog=page.getByRole('dialog',{name:'Google Workspace'});
  await dialog.getByRole('button',{name:'Workspace 제품 선택'}).press('Enter');
  const gmail=dialog.getByRole('checkbox',{name:'Gmail',exact:true});
  await gmail.press('Space');
  expect(await gmail.isChecked()).toBe(true);
  expect(await dialog.getByRole('checkbox',{name:'Gmail 쓰기 허용'}).isChecked()).toBe(false);
  await dialog.getByRole('checkbox',{name:'Drive',exact:true}).press('Space');
  await dialog.getByRole('checkbox',{name:'Drive 쓰기 허용'}).press('Space');
  expect(await dialog.getByRole('checkbox',{name:'Drive 쓰기 허용'}).isChecked()).toBe(true);
  expect(await dialog.getByRole('textbox',{name:'리디렉션 URI'}).first().inputValue()).toBe(base+'/api/mcp/oauth/callback');
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  expect(errors).toEqual([]);
 },60000);

 it('tarsus-mcp-mobile-modal: fits inside the phone viewport without sideways scrolling',async()=>{
  const {page}=await open(390);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await cards(page).filter({hasText:'Google Workspace'}).click();
  const dialog=page.getByRole('dialog',{name:'Google Workspace'});
  await dialog.waitFor();
  await expect.poll(async()=>{
   const r=(await dialog.boundingBox())!;
   return Math.min(r.x,r.y,390-r.x-r.width,844-r.y-r.height);
  }).toBeGreaterThanOrEqual(15.5);
  // The types list and the server's pane both stay reachable; nothing sticks out sideways.
  const wide=await dialog.evaluate(node=>[...node.querySelectorAll('*')].filter(element=>element.getBoundingClientRect().right>391).map(element=>element.className||element.tagName).slice(0,5));
  expect(wide).toEqual([]);
  await dialog.getByRole('tab',{name:/Google 캘린더/}).click();
  await dialog.getByRole('heading',{name:/Google 캘린더/}).waitFor();
  await page.getByRole('button',{name:'닫기',exact:true}).first().click();
  await dialog.waitFor({state:'detached'});
  await page.getByRole('tab',{name:/^연결됨/}).click();
  await page.locator('.conn-row').first().waitFor();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
 },60000);
});
