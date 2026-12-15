import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {ActivityService,ActivitySpans} from '../../apps/control/src/activity.ts';
import {LinuxActivityProbe} from '../../apps/control/src/activity-probe.ts';
import {registerActivityRoutes} from '../../apps/control/src/activity-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {activityStatus,activitySummary} from './activity-ui-fixtures.ts';

/*
 * 활동 in a real browser against the real routes (answered in-process, seeded records, no collector running): the day and week views,
 * switching collection on item by item, agent access, exclusions, export, deleting, the focus timer, and the layout at 420, 1200 and
 * 1600 px (nothing scrolls sideways).
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const CSRF='csrf-activity-browser';
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
const min=60_000;

describe.skipIf(chrome===null)('활동 app in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string,f:IntegrationFixture,service:ActivityService,spans:ActivitySpans,app:FastifyInstance;
 const contexts:BrowserContext[]=[];
 const seed=async()=>{
  const today=new Date(),nine=new Date(today.getFullYear(),today.getMonth(),today.getDate(),9).getTime();
  const add=(start:number,end:number,extra:Record<string,unknown>)=>spans.insert({start:nine+start*min,end:nine+end*min,idle:false,app:null,bundleId:null,title:null,domain:null,...extra});
  await add(0,40,{app:'Code',bundleId:'com.microsoft.VSCode',title:'activity.tsx — agentos'});
  await add(40,55,{app:'Google Chrome',bundleId:'com.google.Chrome',domain:'github.com',title:'Pull request'});
  await add(55,62,{idle:true});
  await add(62,80,{app:'Terminal',bundleId:'com.apple.Terminal'});
  await add(-24*60,-24*60+30,{app:'Slack',bundleId:'com.tinyspeck.slackmacgap'});
 };
 beforeAll(async()=>{
  browser=chrome!;
  f=await integrationFixture();spans=new ActivitySpans(f.db.sql);
  // A probe that reads nothing: the page shows seeded records only. platform darwin so the page offers the settings.
  const probe=Object.assign(new LinuxActivityProbe(),{platform:'darwin',supported:true});
  service=new ActivityService({spans,store:f.store,probe,program:'/opt/homebrew/bin/node'});
  await seed();
  const owner=f.owner;
  const auth={ownerPrincipal:async()=>owner,requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-agent-os-csrf')!==CSRF)throw new AppError('forbidden','csrf',403);return owner;}} as never;
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.issues.map(issue=>issue.message).join(' ')}});
   return reply.code(500).send({error:{code:'internal',message:String(error)}});
  });
  registerActivityRoutes(app,{activity:service,auth});
  app.get('/api/me',async()=>({id:'owner'}));
  await app.ready();
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'activity-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/activity-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await browser?.close();await app?.close();service?.close();await f?.close();});

 async function open(width:number,route='/activity'):Promise<Page>{
  const context=await browser.newContext({viewport:{width,height:900},locale:'ko-KR'});
  contexts.push(context);
  const page=await context.newPage();
  page.on('dialog',dialog=>void dialog.accept());
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.pathname==='/api/owner/session')return route.fulfill({contentType:'application/json',body:JSON.stringify({csrfToken:CSRF})});
   const csrf=await request.headerValue('x-agent-os-csrf');
   const reply=await app.inject({method:request.method() as 'GET',url:url.pathname+url.search,headers:{...csrf?{'x-agent-os-csrf':csrf}:{},...request.postData()?{'content-type':'application/json'}:{}},...request.postData()?{payload:request.postData()!}:{}});
   const headers:Record<string,string>={};
   for(const name of ['content-disposition','cache-control'])if(reply.headers[name])headers[name]=String(reply.headers[name]);
   return route.fulfill({status:reply.statusCode,contentType:String(reply.headers['content-type']??'application/json'),headers,body:reply.body});
  });
  await page.goto(base+'#'+route);
  await page.getByRole('heading',{name:'활동',exact:true}).waitFor();
  return page;
 }
 const overflow=(page:Page)=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);

 it('shows the day and the week, switches collection on and manages the records',async()=>{
  const page=await open(1200);
  await page.getByText('활동 기록이 꺼져 있습니다.').waitFor();
  await page.getByRole('heading',{name:'앱별 사용 시간'}).waitFor();
  const apps=page.locator('.activity-bars').first();
  await apps.getByText('Code').waitFor();
  expect(await apps.locator('li').count()).toBe(3);
  await page.getByText('1시간 13분').first().waitFor();
  // Code 40 min + Chrome 15 min without an idle break is one 55-minute focus block; Terminal's 18 minutes are too short.
  await page.locator('.activity-stats dd',{hasText:/^55분$/}).waitFor();
  expect(await page.locator('.activity-seg').count()).toBe(4);
  await page.getByText('창 제목별 시간 (2)').click();
  await page.getByText('activity.tsx — agentos').waitFor();
  await page.getByRole('button',{name:'이전 날'}).click();
  await page.locator('.activity-bars').first().getByText('Slack').waitFor();
  await page.getByRole('button',{name:'오늘'}).click();

  await page.getByRole('tab',{name:'이번 주'}).click();
  await page.getByRole('heading',{name:'일별 사용'}).waitFor();
  expect(await page.locator('.activity-week li').count()).toBe(7);

  await page.getByRole('tab',{name:'설정'}).click();
  await page.getByRole('switch',{name:'활동 기록',exact:true}).check();
  await page.getByText('활동 기록을 켰습니다.').waitFor();
  await page.getByText('아래에서 ‘앱 사용 시간’이나').waitFor();
  expect(await page.getByRole('switch',{name:'창 제목 수집'}).isDisabled()).toBe(true);
  await page.getByRole('switch',{name:'앱 사용 시간 수집'}).check();
  await page.getByText('앱 사용 시간 수집을 켰습니다.').waitFor();
  await page.getByRole('switch',{name:'창 제목 수집'}).check();
  await page.getByText('/opt/homebrew/bin/node').waitFor();
  expect((await service.settings())).toMatchObject({enabled:true,collect:{apps:true,windowTitles:true,idle:false,browserDomains:false}});
  await page.getByLabel('에이전트 접근').selectOption('summary');
  await page.getByText('에이전트가 활동 요약을 읽을 수 있습니다.').waitFor();
  expect((await service.settings()).agentAccess).toBe('summary');
  const appsBox=page.getByLabel('앱 (이름 또는 번들 ID)');
  await appsBox.fill((await appsBox.inputValue())+'\nSlack');
  await page.getByRole('button',{name:'제외 목록 저장'}).click();
  await page.getByText('제외 목록을 저장했습니다.',{exact:false}).waitFor();
  expect((await service.settings()).exclude.apps).toContain('Slack');
  await page.getByLabel('보관 기간 (1~365일)').fill('14');
  await page.getByRole('button',{name:'저장',exact:true}).click();
  await page.getByText('시간 설정을 저장했습니다.').waitFor();
  expect((await service.settings()).retentionDays).toBe(14);

  const download=page.waitForEvent('download');
  await page.getByRole('button',{name:'CSV 내보내기'}).click();
  expect((await download).suggestedFilename()).toMatch(/^agentos-activity-\d{4}-\d{2}-\d{2}\.csv$/);
  await page.getByText('파일로 내보냈습니다.',{exact:false}).waitFor();
  await page.getByRole('button',{name:'모든 기록 지우기'}).click();
  await page.getByText('활동 기록 5개를 지웠습니다.').waitFor();
  expect((await spans.stats()).spans).toBe(0);
  await seed();

  await page.getByRole('tab',{name:'집중'}).click();
  await page.getByRole('button',{name:'50분'}).click();
  await page.getByLabel('무엇에 집중하나요? (선택)').fill('보고서');
  await page.getByRole('button',{name:'집중 시작'}).click();
  await page.getByRole('heading',{name:'집중 중: 보고서'}).waitFor();
  await expect.poll(()=>page.getByRole('timer').textContent()).toMatch(/^(49|50):\d\d$/);
  await page.getByRole('button',{name:'멈추기'}).click();
  await page.getByText('집중을 멈췄습니다.').waitFor();
  await page.locator('.activity-stopped').first().waitFor();
 },90_000);

 it('fits a busy install (activity-ui-fixtures.ts) at 420 and 1600 px',async()=>{
  for(const width of [420,1600])for(const route of ['/activity','/activity?tab=week','/activity?tab=focus','/activity?tab=settings']){
   const context=await browser.newContext({viewport:{width,height:900},locale:'ko-KR'});
   contexts.push(context);
   const page=await context.newPage();
   await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
    const url=new URL(route.request().url());
    const body=url.pathname==='/api/activity/status'?activityStatus:url.pathname==='/api/activity/summary'?activitySummary(url.searchParams):url.pathname==='/api/me'?{id:'owner'}:null;
    return route.fulfill({status:body?200:404,contentType:'application/json',body:JSON.stringify(body??{error:{code:'not_found',message:'x'}})});
   });
   await page.goto(base+'#'+route);
   await page.locator('.activity-panel').locator('h2').first().waitFor();
   await page.waitForTimeout(200);
   expect(await overflow(page),'busy '+width+' '+route).toBeLessThanOrEqual(0);
   await context.close();
  }
 },120_000);

 it('fits 420, 1200 and 1600 px on every tab',async()=>{
  for(const width of [420,1200,1600])for(const route of ['/activity','/activity?tab=week','/activity?tab=focus','/activity?tab=settings']){
   const page=await open(width,route);
   await page.locator('.activity-panel').locator('h2').first().waitFor();
   await page.waitForTimeout(200);
   expect(await overflow(page),width+' '+route).toBeLessThanOrEqual(0);
   await page.context().close();
  }
 },120_000);
});
