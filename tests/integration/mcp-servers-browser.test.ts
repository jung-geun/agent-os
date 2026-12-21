import {chmod,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {build,preview,type PreviewServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {McpServerService,registerMcpServerRoutes} from '../../apps/control/src/mcp-servers.ts';
import {McpConnectors,registerMcpConnectorRoutes} from '../../apps/control/src/mcp-connectors.ts';

/*
 * 설정 → MCP 서버 in a real browser against the real routes (mcp-servers.ts, answered in-process) and a real stdio MCP server
 * (mcp-fixture-server.mjs): add a server with a secret, test the connection, switch it off, edit it without retyping the secret,
 * delete it; the secret never reaches the page. At 420px nothing scrolls sideways and every text stands out from its background.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const fixtureServer=fileURLToPath(new URL('./mcp-fixture-server.mjs',import.meta.url));
const SECRET='sk-browser-secret-value-9876';
const CSRF='csrf-mcp-browser';
const GOG_ACCOUNT='fake.owner@example.invalid';
const GOOGLE_SECRET='fake-browser-google-secret-31f0';
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('MCP 서버 settings in a real browser',()=>{
 let server:PreviewServer,browser:Browser,pageUrl:URL,dir:string,store:PrivateStore,service:McpServerService,app:FastifyInstance;
 const contexts:BrowserContext[]=[];
 const bodies:string[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  dir=await mkdtemp(join(tmpdir(),'mcp-browser-'));store=new PrivateStore(join(dir,'private'));await store.initialize();
  service=new McpServerService(store);await service.start();
  // The owner's session: reads need it, changes need the CSRF token the page fetched from /api/owner/session.
  const owner={kind:'owner',id:'owner',permissions:['*'],prefixes:[]} as never;
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.issues.map(issue=>issue.message).join(' ')}});
   return reply.code(500).send({error:{code:'internal',message:String(error)}});
  });
  const ownerAuth={ownerPrincipal:async()=>owner,requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-agent-os-csrf')!==CSRF)throw new AppError('forbidden','csrf',403);return owner;}};
  registerMcpServerRoutes(app,{service,auth:ownerAuth});
  // The connector catalog with a fake gog: one account, and `gog mcp` runs the fixture MCP server (fake values only).
  const gog=join(dir,'gog');
  await writeFile(gog,['#!/bin/sh','case "$1" in',' --version) echo "v0.47.1-fake";;',` auth) echo '{"accounts":[{"email":"${GOG_ACCOUNT}","services":["calendar","gmail"],"auth":"oauth"}]}';;`,
   ' mcp) for a in "$@"; do case "$a" in --help) echo "Usage: gog mcp"; exit 0;; --list-tools) echo \'{"tools":[{"name":"calendar_events","service":"calendar","risk":"read","description":"List events."}]}\'; exit 0;; esac; done',
   `  exec "${process.execPath}" "${fixtureServer}";;`,' *) exit 2;;','esac',''].join('\n'));
  await chmod(gog,0o755);
  const connectors=new McpConnectors(store,service,{platform:'darwin',commands:{gog,npx:'/fake/bin/npx',gcloud:null}});await connectors.start();
  registerMcpConnectorRoutes(app,{connectors,auth:ownerAuth});
  await app.ready();
  // Build the real settings entry once before opening Chrome. The first browser must not race
  // Vite's dev dependency discovery or receive module URLs invalidated by re-optimization.
  const entry='tests/integration/mcp-servers-browser.html';
  const config={root,configFile:false as const,logLevel:'error' as const,build:{outDir:join(dir,'web'),emptyOutDir:true,rolldownOptions:{input:join(root,entry)}}};
  await build(config);
  server=await preview({...config,preview:{host:'127.0.0.1',port:0}});
  pageUrl=new URL(entry,server.resolvedUrls!.local[0]!);
 },60_000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();await app?.close();await service?.close();if(dir)await rm(dir,{recursive:true,force:true});});

 async function open(width:number):Promise<Page>{
  const context=await browser.newContext({viewport:{width,height:900},locale:'ko-KR'});
  contexts.push(context);
  const page=await context.newPage();
  const failures:string[]=[];
  page.on('pageerror',error=>failures.push('pageerror: '+error.message));
  page.on('requestfailed',request=>failures.push('requestfailed: '+request.url()+' '+request.failure()?.errorText));
  page.on('response',response=>{if(response.status()>=400)failures.push('HTTP '+response.status()+': '+response.url());});
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.pathname==='/api/owner/session')return route.fulfill({contentType:'application/json',body:JSON.stringify({csrfToken:CSRF})});
   const csrf=await request.headerValue('x-agent-os-csrf');
   const reply=await app.inject({method:request.method() as 'GET',url:url.pathname+url.search,headers:{...csrf?{'x-agent-os-csrf':csrf}:{},...request.postData()?{'content-type':'application/json'}:{}},...request.postData()?{payload:request.postData()!}:{}});
   bodies.push(reply.body);
   return route.fulfill({status:reply.statusCode,contentType:'application/json',body:reply.body});
  });
  try{
   expect((await page.goto(pageUrl.href))?.status()).toBe(200);
   await page.getByRole('heading',{name:'MCP 서버',exact:true}).waitFor();
   await page.getByRole('tab',{name:'관리',exact:true}).waitFor();
  }catch(error){throw new Error('MCP page did not render; browser failures: '+JSON.stringify(failures),{cause:error});}
  return page;
 }
 const overflow=(page:Page)=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
 const card=(page:Page,name:string)=>page.locator('.mcp-server',{has:page.getByRole('heading',{name,exact:true})});
 const manageTab=(page:Page)=>page.getByRole('tablist',{name:'연결 보기'}).getByRole('tab',{name:'관리',exact:true}).click();

 it('adds a stdio server with a secret, tests it, switches it off, edits it without retyping the secret and deletes it',async()=>{
  const page=await open(1000);
  // The server cards are on the 관리 tab; "MCP 서버 추가" opens the 로컬 명령 dialog (mcp-connector-modal.tsx AddServerModal).
  await manageTab(page);
  await page.getByText('등록된 MCP 서버가 없습니다.').waitFor();
  await page.getByRole('button',{name:'MCP 서버 추가'}).click();
  await page.getByRole('dialog').waitFor();
  await page.getByLabel('이름',{exact:true}).fill('fixture');
  await page.getByLabel('명령',{exact:true}).fill(process.execPath);
  await page.getByLabel('인자 (한 줄에 하나)').fill(fixtureServer);
  await page.getByLabel('제외할 도구').fill('big');
  await page.getByRole('button',{name:'환경 변수 추가'}).click();
  const row=page.locator('.mcp-secret-row').first();
  await row.getByLabel('변수 이름').fill('FIXTURE_SECRET');
  await row.getByLabel('변수 값').fill(SECRET);
  expect(await row.getByLabel('변수 값').getAttribute('type')).toBe('password');
  await page.getByRole('button',{name:'추가',exact:true}).click();
  await page.getByText('fixture 서버를 추가했습니다.').waitFor();
  const item=card(page,'fixture');
  expect(await item.innerText()).toContain('FIXTURE_SECRET: 설정됨');
  expect(await item.locator('.mcp-status').innerText()).toBe('대기 (처음 쓸 때 연결)');
  expect(await item.innerText()).toContain('도구 확인 전');

  // 연결 테스트: the real fixture server answers with its 8 tools, 7 of them offered (big is left out); it also offers resources and 2 prompts.
  await item.getByRole('button',{name:'연결 테스트'}).click();
  await item.locator('.mcp-test').waitFor({timeout:20000});
  const tested=await item.locator('.mcp-test').innerText();
  expect(tested).toContain('연결 성공 · fixture-mcp 1.2.3');
  expect(tested).toContain('도구 8개 중 7개를 에이전트에게 제공');
  expect(tested).toContain('mcp__fixture__echo');
  expect(tested).toContain('mcp__fixture__weird_name_with_spaces');
  expect(await item.locator('.mcp-tool-list li',{hasText:'big'}).innerText()).toContain('제외됨');
  await expect.poll(()=>item.locator('.mcp-count').innerText()).toBe('도구 7개');
  await expect.poll(()=>item.locator('.mcp-flags').innerText()).toContain('프롬프트 2개 (/mcp__fixture__…)');
  expect(await item.locator('.mcp-flags').innerText()).toContain('리소스 제공');

  // 도구별 정책: block `slow`, require approval for `picture`; the blocked tool leaves the agent's list.
  await item.locator('.mcp-policy-row',{hasText:'slow'}).getByRole('combobox').selectOption('block');
  await item.locator('.mcp-policy-row',{hasText:'picture'}).getByRole('combobox').selectOption('approval');
  await item.getByRole('button',{name:'정책 저장'}).click();
  await expect.poll(()=>JSON.stringify(service.configured()[0]!.toolPolicies)).toBe(JSON.stringify({slow:'block',picture:'approval'}));
  await expect.poll(()=>item.locator('.mcp-tool-list li',{hasText:'slow'}).innerText()).toContain('차단됨');
  await expect.poll(()=>item.locator('.mcp-count').innerText()).toBe('도구 6개');

  // The switch turns it off; the badge says so.
  await item.getByRole('switch',{name:'fixture 사용'}).uncheck();
  await expect.poll(()=>item.locator('.mcp-status').innerText()).toBe('꺼짐');
  expect(service.configured()[0]!.enabled).toBe(false);

  // Editing shows the secret only as stored; saving with the field empty keeps it.
  await item.getByRole('button',{name:'편집',exact:true}).click();
  const value=page.locator('.mcp-secret-row').first().getByLabel('변수 값');
  expect(await value.inputValue()).toBe('');
  expect(await value.getAttribute('placeholder')).toBe('설정됨 · 비워 두면 유지');
  await page.getByLabel('설명 (선택)').fill('테스트용 서버');
  await page.getByRole('button',{name:'저장',exact:true}).click();
  await page.getByText('fixture 설정을 저장했습니다.').waitFor();
  const stored=JSON.parse(await readFile(join(dir,'private','mcp-servers.json'),'utf8'));
  expect(stored.servers[0]).toMatchObject({name:'fixture',label:'테스트용 서버',env:{FIXTURE_SECRET:SECRET},tools:{deny:['big']}});

  // A broken name is refused with the server's message, in the form.
  await card(page,'fixture').getByRole('button',{name:'편집',exact:true}).click();
  await page.getByLabel('이름',{exact:true}).evaluate(node=>node.removeAttribute('pattern'));
  await page.getByLabel('이름',{exact:true}).fill('Bad Name');
  await page.getByRole('button',{name:'저장',exact:true}).click();
  expect(await page.locator('.mcp-form [role=alert]').innerText()).toContain('이름은 영문 소문자');
  await page.getByRole('button',{name:'취소',exact:true}).click();

  // Delete asks once more.
  await card(page,'fixture').getByRole('button',{name:'삭제',exact:true}).click();
  await card(page,'fixture').getByRole('button',{name:'삭제 확인'}).click();
  await page.getByText('fixture 서버를 삭제했습니다.').waitFor();
  await page.getByText('등록된 MCP 서버가 없습니다.').waitFor();
  expect(service.configured()).toHaveLength(0);
  // The secret value never travelled back to the page.
  expect(bodies.length).toBeGreaterThan(5);
  for(const body of bodies)expect(body).not.toContain(SECRET);
  expect(await page.content()).not.toContain(SECRET);
 },60_000);

 it('connects Google Workspace (gog) from its dialog: account from the check, read-only by default, then a connection test',async()=>{
  const page=await open(1000);
  // The card is named for the service; gog is only the connection type inside the dialog.
  const workspace=page.locator('.conn-cards').getByRole('button',{name:'Google Workspace 연결'});
  await workspace.click();
  const dialog=page.getByRole('dialog',{name:'Google Workspace'});
  await dialog.getByRole('tab',{name:/gog CLI/}).waitFor();
  expect(await dialog.getByRole('tab',{selected:true}).innerText()).toContain('gog CLI — 이 Mac에 로그인한 계정');
  await dialog.locator('.conn-pane-footer').getByRole('button',{name:'연결',exact:true}).click();
  const setup=dialog.locator('.mcp-connector-setup');
  // The check runs on its own and fills the account list.
  await setup.locator('.mcp-requirements').waitFor({timeout:20000});
  await setup.getByLabel('gog 계정').selectOption(GOG_ACCOUNT);
  await setup.getByRole('checkbox',{name:'Gmail',exact:true}).uncheck();
  expect(await setup.getByRole('checkbox',{name:'쓰기 도구도 허용'}).isChecked()).toBe(false);
  await dialog.getByRole('button',{name:'필요 조건 확인'}).click();
  await expect.poll(()=>setup.locator('.mcp-preview summary').innerText().catch(()=>'')).toContain('노출될 도구 미리 보기 (1개)');
  expect(await setup.locator('.mcp-preview code').first().innerText()).not.toContain('gmail');
  await dialog.getByRole('button',{name:'저장',exact:true}).click();
  await dialog.getByText('gog 서버를 추가했습니다.').waitFor();
  // The stored server keeps the name gog (its tools stay mcp__gog__…).
  const stored=service.configured().find(item=>item.name==='gog')!;
  expect(stored).toMatchObject({transport:'stdio',requireApproval:true,args:['mcp','--account',GOG_ACCOUNT,'--no-input','--wrap-untrusted','--allow-tool=calendar,drive,docs,sheets','--readonly','--gmail-no-send']});
  await dialog.getByRole('button',{name:'연결 시험',exact:true}).click();
  await dialog.locator('.mcp-test').waitFor({timeout:20000});
  expect(await dialog.locator('.mcp-test').innerText()).toContain('연결 성공 · fixture-mcp 1.2.3');
  // No annotations on the fixture's tools: every tool waits for approval.
  expect(Object.values(service.configured().find(item=>item.name==='gog')!.toolPolicies).every(policy=>policy==='approval')).toBe(true);
  await dialog.getByRole('button',{name:'완료',exact:true}).click();
  // 완료 shows the server in the dialog; the card now says 관리 with the connected badge.
  await dialog.locator('.conn-status-line').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'detached'});
  await expect.poll(()=>page.locator('.conn-cards').getByRole('button',{name:'Google Workspace 관리'}).count()).toBe(1);
  // 연결됨 lists it under the service name, and its 관리 opens the same dialog where 연결 끊기 removes it.
  await page.getByRole('tab',{name:'연결됨 (1)'}).click();
  const row=page.locator('.conn-row',{hasText:'Google Workspace'});
  expect(await row.innerText()).not.toMatch(/\bgog\b/);
  expect(await row.innerText()).toContain('AgentOS 제공');
  await row.getByRole('button',{name:'Google Workspace 관리'}).click();
  await dialog.getByRole('button',{name:'연결 끊기'}).click();
  await dialog.getByRole('button',{name:'끊기 확인'}).click();
  await expect.poll(()=>service.configured().some(item=>item.name==='gog'),{timeout:5000}).toBe(false);
  await page.keyboard.press('Escape');
  await page.getByRole('tab',{name:'연결됨 (0)'}).waitFor();
  await page.getByRole('tab',{name:'연결 찾아보기'}).click();
  await page.locator('.conn-cards').getByRole('button',{name:'Google Workspace 연결'}).waitFor();

  // The Google OAuth client (관리 tab): the redirect URI to copy, the secret sent once and never shown.
  await manageTab(page);
  await page.locator('.mcp-google').getByRole('button',{name:'설정'}).click();
  expect(await page.getByLabel('리디렉션 URI').inputValue()).toBe(pageUrl.origin+'/api/mcp/oauth/callback');
  await page.getByLabel('클라이언트 ID').fill('fake-browser-client.apps.googleusercontent.com');
  await page.getByLabel('클라이언트 보안 비밀번호').fill(GOOGLE_SECRET);
  await page.locator('.mcp-google').getByRole('button',{name:'저장',exact:true}).click();
  await expect.poll(()=>page.locator('.mcp-google .mcp-connector-state').innerText()).toBe('설정됨');
  for(const body of bodies)expect(body).not.toContain(GOOGLE_SECRET);
  expect(await page.content()).not.toContain(GOOGLE_SECRET);
 },60_000);

 it('fits a 420px window with readable colours',async()=>{
  for(const input of [
   {name:'narrow-stdio-server-name',transport:'stdio',command:process.execPath,args:[fixtureServer,'--a-very-long-argument-that-has-to-wrap-in-a-narrow-window=/Users/owner/Documents/very/deep/path'],env:[{name:'API_KEY_WITH_A_LONG_NAME',value:'x'}],requireApproval:true,mainOnly:true},
   {name:'remote',transport:'http',url:'https://mcp.example.invalid/mcp?with=a-long-query-string-that-must-wrap-somewhere',headers:[{name:'Authorization',value:'Bearer y'}],enabled:false},
  ])await service.create(input);
  const page=await open(420);
  await manageTab(page);
  await card(page,'remote').waitFor();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await card(page,'narrow-stdio-server-name').getByRole('button',{name:'연결 테스트'}).click();
  await card(page,'narrow-stdio-server-name').locator('.mcp-test').waitFor({timeout:20000});
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  expect(await card(page,'remote').locator('.mcp-status').innerText()).toBe('꺼짐');
  expect(await card(page,'narrow-stdio-server-name').innerText()).toContain('API_KEY_WITH_A_LONG_NAME: 설정됨');
  await card(page,'remote').getByRole('button',{name:'편집',exact:true}).click();
  await page.locator('.mcp-form').waitFor();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  // Contrast of every text against the first opaque background behind it (WCAG AA: 4.5:1).
  const low=await page.evaluate(()=>{
   const rgb=(color:string)=>(color.match(/[\d.]+/g)??[]).map(Number);
   const lum=(color:string)=>{const [r,g,b]=rgb(color).slice(0,3).map(value=>{const v=value/255;return v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4;});return 0.2126*r!+0.7152*g!+0.0722*b!;};
   const background=(node:Element|null):string=>{for(let el=node;el;el=el.parentElement){const color=getComputedStyle(el).backgroundColor,alpha=rgb(color)[3];if(alpha===undefined||alpha>0.9)return color;}return 'rgb(255,255,255)';};
   const out:string[]=[];
   for(const el of document.querySelectorAll('.mcp-servers *')){
    const text=[...el.childNodes].filter(node=>node.nodeType===3).map(node=>node.textContent??'').join('').trim();
    if(!text||(el as HTMLElement).offsetParent===null)continue;
    const style=getComputedStyle(el),a=lum(style.color),b=lum(background(el)),ratio=(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
    if(ratio<4.5&&!(el as HTMLButtonElement).disabled)out.push(text.slice(0,40)+' '+ratio.toFixed(2));
   }
   return out;
  });
  expect(low).toEqual([]);
  // The edit form keeps its controls inside the window: no field or button wider than the page.
  const wide=await page.evaluate(()=>[...document.querySelectorAll('.mcp-form input,.mcp-form select,.mcp-form textarea,.mcp-form button')].filter(node=>node.getBoundingClientRect().right>document.documentElement.clientWidth+1).map(node=>node.outerHTML.slice(0,80)));
  expect(wide).toEqual([]);
 },60_000);
});
