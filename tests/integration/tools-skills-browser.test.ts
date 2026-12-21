import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {AgentToolSettings,registerAgentToolRoutes} from '../../apps/control/src/agent-tools.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {McpServerService,registerMcpServerRoutes} from '../../apps/control/src/mcp-servers.ts';
import {registerSkillRoutes} from '../../apps/control/src/skill-import.ts';
import {SkillWorkshop,registerSkillWorkshopRoutes} from '../../apps/control/src/skill-workshop.ts';
import {registerToolProfileRoutes,toolRulesFor} from '../../apps/control/src/native-tools-openclaw/policy.ts';

/*
 * 도구·스킬 in a real browser against the real routes (answered in-process): the MCP tab shows the MCP server screen, a skill is
 * written, switched off and deleted, a folder on disk is scanned and imported, and a built-in tool is switched off (protected ones
 * cannot be). At 420px nothing scrolls sideways.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const CSRF='csrf-tools-browser';
// Without Chrome (the dev server), UI_AUDIT_CHROMIUM=1 uses Playwright's bundled Chromium, as the UI audit does.
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.reject(new Error('no Chrome'))).then(browser=>browser,()=>null);

describe.skipIf(chrome===null)('도구·스킬 app in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string,dir:string,store:PrivateStore,workshop:SkillWorkshop,mcp:McpServerService,app:FastifyInstance;
 const contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  dir=await mkdtemp(join(tmpdir(),'tools-browser-'));store=new PrivateStore(join(dir,'private'));await store.initialize();
  for(const name of ['alpha','beta'])await mkdir(join(dir,'skills',name),{recursive:true});
  await writeFile(join(dir,'skills','alpha','SKILL.md'),'---\nname: alpha\ndescription: 폴더에서 가져온 첫 스킬\n---\n\n1. 확인한다.\n2. 보고한다.\n');
  await writeFile(join(dir,'skills','beta','SKILL.md'),'---\nname: beta\ndescription: 폴더에서 가져온 둘째 스킬\n---\n\n1. 확인한다.\n2. 보고한다.\n');
  workshop=new SkillWorkshop({db:{} as never,store,agent:{} as never});await workshop.start();
  mcp=new McpServerService(store);await mcp.start();
  const settings=new AgentToolSettings(store);await settings.start();
  const agent={toolCatalog:()=>[{name:'exec',description:'Run a bash command. More.',roles:['main','coding','task'] as never},{name:'ask_user',description:'Ask the owner.',roles:['main'] as never},{name:'web_fetch',description:'Fetch a page.',roles:['main','task'] as never},{name:'apply_patch',description:'Apply a multi-file patch.',roles:['main','coding','task'] as never}]};
  const owner={kind:'owner',id:'owner',permissions:['*'],prefixes:[]} as never;
  const auth={ownerPrincipal:async()=>owner,requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-agent-os-csrf')!==CSRF)throw new AppError('forbidden','csrf',403);return owner;}} as never;
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.issues.map(issue=>issue.message).join(' ')}});
   return reply.code(500).send({error:{code:'internal',message:String(error)}});
  });
  registerSkillWorkshopRoutes(app,{workshop,auth});
  registerSkillRoutes(app,{workshop,auth,protectedRoots:[join(dir,'private')]});
  registerAgentToolRoutes(app,{auth,agent,settings,mcp});
  registerToolProfileRoutes(app,{auth,state:toolRulesFor(store),names:()=>agent.toolCatalog().map(tool=>tool.name)});
  registerMcpServerRoutes(app,{service:mcp,auth});
  app.get('/api/me',async()=>({id:'owner'}));
  await app.ready();
  server=await createServer({root,cacheDir:join(dir,'vite-cache'),configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'tools-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/tools-skills-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();await app?.close();await mcp?.close();await workshop?.close();if(dir)await rm(dir,{recursive:true,force:true});});

 async function open(width:number,route='/tools'):Promise<Page>{
  const context=await browser.newContext({viewport:{width,height:900},locale:'ko-KR'});
  contexts.push(context);
  const page=await context.newPage();
  page.on('dialog',dialog=>void dialog.accept());
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.pathname==='/api/owner/session')return route.fulfill({contentType:'application/json',body:JSON.stringify({csrfToken:CSRF})});
   const csrf=await request.headerValue('x-agent-os-csrf');
   const reply=await app.inject({method:request.method() as 'GET',url:url.pathname+url.search,headers:{...csrf?{'x-agent-os-csrf':csrf}:{},...request.postData()?{'content-type':'application/json'}:{}},...request.postData()?{payload:request.postData()!}:{}});
   return route.fulfill({status:reply.statusCode,contentType:'application/json',body:reply.body});
  });
  await page.goto(base+'#'+route);
  await page.getByRole('heading',{name:'도구·스킬',exact:true}).waitFor();
  return page;
 }
 const overflow=(page:Page)=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);

 it('shows the MCP server screen first, then manages skills and tools',async()=>{
  const page=await open(1100);
  await page.getByRole('heading',{name:'MCP 서버',exact:true}).waitFor();
  // The server list is on the 연결 panel's 관리 tab; adding opens a dialog (mcp-connectors.tsx, mcp-connector-modal.tsx).
  await page.getByRole('tablist',{name:'연결 보기'}).getByRole('tab',{name:'관리',exact:true}).click();
  await page.getByText('등록된 MCP 서버가 없습니다.').waitFor();
  expect(await page.getByText('file:/절대/경로').count()).toBe(0);
  await page.getByRole('button',{name:'MCP 서버 추가'}).click();
  await page.getByRole('button',{name:'환경 변수 추가'}).click();
  await page.getByText('file:/절대/경로').waitFor();
  await page.getByRole('dialog').getByRole('button',{name:'취소'}).click();
  await page.getByRole('dialog').waitFor({state:'detached'});

  // 스킬: write one, switch it off, delete it.
  await page.getByRole('tab',{name:'스킬'}).click();
  await page.getByText('아직 쓸 수 있는 스킬이 없습니다.').first().waitFor();
  await page.getByLabel('이름',{exact:true}).fill('release-check');
  await page.getByLabel('설명 (무엇을 하고 언제 쓰는지 한 문장)').fill('릴리스 전에 점검하는 절차');
  await page.getByLabel('SKILL.md 본문').fill('# 릴리스 점검\n\n1. git status를 본다.\n2. 테스트를 돌린다.');
  await page.getByRole('button',{name:'스킬 추가'}).click();
  await page.getByText('release-check 스킬을 추가했습니다.',{exact:false}).waitFor();
  const card=page.locator('.skill-card',{has:page.getByRole('heading',{name:'release-check'})});
  await card.getByText('직접 추가').waitFor();
  await card.getByRole('switch',{name:'release-check 사용'}).uncheck();
  await page.getByText('release-check 스킬을 껐습니다.',{exact:false}).waitFor();
  expect((await workshop.view({kind:'owner',id:'owner',permissions:['*'],prefixes:[]} as never)).items[0]).toMatchObject({enabled:false});
  await card.getByRole('button',{name:'SKILL.md 보기'}).click();
  await card.getByText('git status를 본다',{exact:false}).waitFor();
  await card.getByRole('button',{name:'삭제'}).click();
  await page.getByText('release-check 스킬을 삭제했습니다.').waitFor();

  // Import from a folder on disk.
  await page.getByRole('radio',{name:'로컬 폴더에서 가져오기'}).check();
  await page.getByLabel('폴더 경로').fill(join(dir,'skills'));
  await page.getByRole('button',{name:'폴더 검사'}).click();
  await page.getByText('SKILL.md 2개를 찾았습니다',{exact:false}).waitFor();
  await page.getByRole('button',{name:'선택한 2개 가져오기'}).click();
  await page.getByText('스킬 2개를 가져왔습니다.').waitFor();
  await page.locator('.skill-card',{has:page.getByRole('heading',{name:'beta'})}).getByText('가져옴').waitFor();

  // 도구: exec off; ask_user has no switch.
  await page.getByRole('tab',{name:'도구'}).click();
  await page.getByRole('switch',{name:'exec 사용'}).uncheck();
  await page.getByText('exec을(를) 껐습니다.',{exact:false}).waitFor();
  expect(await page.getByRole('switch',{name:'ask_user 사용'}).count()).toBe(0);
  await page.getByText('항상 켜짐').waitFor();
  expect(JSON.parse((await app.inject({method:'GET',url:'/api/tools'})).body).disabled).toEqual(['exec']);
  // OpenClaw parity: apply_patch starts off by default (with the reason and its OpenClaw group shown); its switch adds it to agent.toolsAllow.
  await page.getByText('기본 꺼짐 (OpenClaw 호환 도구)').waitFor();
  expect(await page.getByRole('switch',{name:'apply_patch 사용'}).isChecked()).toBe(false);
  await page.getByText('OpenClaw: bash',{exact:false}).waitFor();
  await page.getByRole('switch',{name:'apply_patch 사용'}).check();
  await page.getByText('apply_patch을(를) 켰습니다.',{exact:false}).waitFor();
  expect(JSON.parse((await app.inject({method:'GET',url:'/api/tools/profile'})).body)).toMatchObject({profile:'agentos',allow:['apply_patch']});
  // The profile panel: choosing a profile saves it.
  await page.getByText('도구 프로필 (OpenClaw 호환)',{exact:false}).click();
  await page.getByLabel('프로필').selectOption('coding');
  await page.getByText('도구 프로필을 coding (코딩)(으)로 바꿨습니다.',{exact:false}).waitFor();
  expect(JSON.parse((await app.inject({method:'GET',url:'/api/tools/profile'})).body).profile).toBe('coding');
 },60_000);

 it('fits a narrow window on every tab',async()=>{
  for(const route of ['/tools','/tools?tab=skills','/tools?tab=tools']){
   const page=await open(420,route);
   await page.waitForTimeout(300);
   expect(await overflow(page),route).toBeLessThanOrEqual(0);
  }
 },60_000);
});
