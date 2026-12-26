import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {registerAgentOSSettingsRoutes} from '../../apps/control/src/agentos-settings-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

/*
 * 설정 → AgentOS 설정 in a real browser against the real routes: the 작업 구간(턴 제한) card (switch and number reach the agent's
 * turn limit), a risky change asks first, search, JSON errors, and no sideways scroll at 420px.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const CSRF='csrf-settings-browser';
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).then(browser=>browser,()=>null);

describe.skipIf(chrome===null)('AgentOS 설정 in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string,f:IntegrationFixture,agent:NativeAgentService,app:FastifyInstance;
 const contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(()=>({text:'ok'})).api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const settings=installAgentOSSettings(agent,{agent,store:f.store,audit:async()=>{}});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message,details:error.details}});
   return reply.code(422).send({error:{code:'invalid_input',message:String(error)}});
  });
  registerAgentOSSettingsRoutes(app,{settings,auth:{ownerPrincipal:async()=>f.owner,requireOwnerMutation:async (headers:Headers)=>{if(headers.get('x-agent-os-csrf')!==CSRF)throw new AppError('forbidden','csrf',403);return f.owner;}} as never});
  await app.ready();
  server=await createServer({root,configFile:false,logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,hmr:false},
   plugins:[{name:'settings-page',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    if(request.url?.split('?')[0]!=='/')return next();
    const html=await vite.transformIndexHtml('/','<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/tests/integration/agentos-settings-entry.tsx"></script></body></html>');
    response.setHeader('content-type','text/html').end(html);
   });}}]});
  await server.listen();
  base='http://127.0.0.1:'+server.config.server.port;
 },60000);
 afterAll(async()=>{for(const context of contexts)await context.close();await server?.close();await app?.close();await agent?.close();await f?.close();});

 async function open(width:number):Promise<Page>{
  const context=await browser.newContext({viewport:{width,height:900},locale:'ko-KR'});
  contexts.push(context);
  const page=await context.newPage();
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.pathname==='/api/owner/session')return route.fulfill({contentType:'application/json',body:JSON.stringify({csrfToken:CSRF})});
   const csrf=await request.headerValue('x-agent-os-csrf');
   const reply=await app.inject({method:request.method() as 'GET',url:url.pathname+url.search,headers:{...csrf?{'x-agent-os-csrf':csrf}:{},...request.postData()?{'content-type':'application/json'}:{}},...request.postData()?{payload:request.postData()!}:{}});
   return route.fulfill({status:reply.statusCode,contentType:'application/json',body:reply.body});
  });
  await page.goto(base);
  await page.getByRole('heading',{name:'작업 구간(턴 제한)'}).waitFor();
  return page;
 }
 const overflow=(page:Page)=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);

 it('renders without sideways scroll at 420px and 1200px',async()=>{
  for(const width of [420,1200]){
   // Nothing differs from its default: no dot, and the button has nothing to do. One changed row: both show it.
   const plain=await open(width);
   expect(await plain.locator('.mac-dot').count()).toBe(0);
   expect(await plain.getByRole('button',{name:'기본값으로',exact:true}).isDisabled()).toBe(true);
   await agent.setTurnLimit({turns:180});
   const page=await open(width);
   await agent.setTurnLimit({turns:100});
   expect(await page.locator('.aos-item').count()).toBeGreaterThan(10);
   expect(await overflow(page),String(width)).toBeLessThanOrEqual(0);
   expect(await page.getByRole('button',{name:'기본값으로',exact:true}).isEnabled()).toBe(true);
   expect(await page.locator('.mac-dot').count()).toBeGreaterThan(0);
  }
 },60000);

 it('the turn limit card changes the unlimited switch and the number the agent uses',async()=>{
  const page=await open(1000);
  const number=page.getByLabel('계속할지 묻기 전 모델 호출 수');
  expect(await number.inputValue()).toBe('100');
  await number.fill('9');
  expect(await page.getByRole('button',{name:'저장'}).first().isDisabled()).toBe(true);
  await number.fill('180');
  await page.locator('.aos-card').getByRole('button',{name:'저장'}).click();
  await page.getByText('turns.turns: 100 → 180').waitFor();
  expect(agent.turnLimit().turns).toBe(180);
  await page.getByRole('switch',{name:'무제한'}).click();
  await page.getByText('turns.unlimited: false → true').waitFor();
  expect(agent.turnLimit().unlimited).toBe(true);
  await expect.poll(()=>number.isDisabled()).toBe(true);
  expect(await page.locator('.aos-card').innerText()).toContain('무제한이면 토큰 한도 가까이에서만 묻습니다');
  await page.getByRole('switch',{name:'무제한'}).click();
  await expect.poll(()=>agent.turnLimit().unlimited).toBe(false);
 },60000);

 it('resets a filtered changed setting using the catalogue default and existing save path',async()=>{
  await agent.setTurnLimit({turns:180});
  const page=await open(1000);
  await page.getByPlaceholder('키나 설명으로 찾기').fill('turns.turns');
  const reset=page.getByRole('button',{name:'기본값으로',exact:true});
  await expect.poll(()=>reset.isEnabled(),{timeout:10000}).toBe(true);
  page.once('dialog',dialog=>{expect(dialog.message()).toContain('180 → 100');void dialog.accept();});
  await reset.click();
  await expect.poll(()=>agent.turnLimit().turns,{timeout:10000}).toBe(100);
  await expect.poll(()=>reset.isDisabled(),{timeout:10000}).toBe(true);
 },60000);
 it('keeps a row whose risk confirmation is declined and still resets the others',async()=>{
  const page=await open(1000),put=(key:string,value:unknown)=>page.evaluate(async([name,body,csrf])=>(await fetch('/api/agentos-settings/'+name,{method:'PUT',headers:{'content-type':'application/json','x-agent-os-csrf':csrf},body})).status,[key,JSON.stringify({value,confirm:true}),CSRF] as const);
  expect(await put('agent.toolsDeny',['web_fetch'])).toBe(200);expect(await put('agent.queueMode','followUp')).toBe(200);
  await page.reload();
  await page.getByPlaceholder('키나 설명으로 찾기').fill('agent.');
  const reset=page.getByRole('button',{name:'기본값으로',exact:true});
  await expect.poll(()=>reset.isEnabled(),{timeout:10000}).toBe(true);
  const messages:string[]=[];
  page.on('dialog',dialog=>{messages.push(dialog.message());void (messages.length===1?dialog.accept():dialog.dismiss());});
  await reset.click();
  const value=(key:string)=>page.evaluate(async name=>((await (await fetch('/api/agentos-settings')).json()) as {groups:{items:{key:string;value:unknown}[]}[]}).groups.flatMap(group=>group.items).find(item=>item.key===name)?.value,key);
  await expect.poll(()=>messages.length,{timeout:10000}).toBe(2);
  expect(messages[1]).toContain('web_fetch');
  await expect.poll(()=>value('agent.queueMode'),{timeout:10000}).toBe('steer');
  expect(await value('agent.toolsDeny')).toEqual(['web_fetch']);
  expect(await put('agent.toolsDeny',[])).toBe(200);
 },60000);
 it('uses visual model cards and keeps lists, exclusions, pinned accounts and advanced values on PUT',async()=>{
  const page=await open(390);
  const saved=(key:string)=>page.evaluate(async name=>((await (await fetch('/api/agentos-settings')).json()) as {groups:{items:{key:string;value:unknown}[]}[]}).groups.flatMap(group=>group.items).find(item=>item.key===name)?.value,key);
  const put=(key:string,value:unknown)=>page.evaluate(async([name,body,csrf])=>(await fetch('/api/agentos-settings/'+name,{method:'PUT',headers:{'content-type':'application/json','x-agent-os-csrf':csrf},body})).status,[key,JSON.stringify({value}),CSRF] as const);
  const sub='agent.subagentModels',escalation='agent.modelEscalation',tiers='agent.modelTiers';
  const custom={mode:'spread',api:'fallback',ordered:['heavy','light'],light:['openai:luna','claude:haiku'],heavy:[{connectionId,model:'claude-opus-5-5',provider:'anthropic',billing:'subscription'}],exclude:['google','gpt-5.4-nano'],top:'allow'};
  const limits={mode:'progressive',maxAttempts:8,learn:false,deloadDays:12,deloadAfter:9,respectExplicit:false};
  const slots={anthropic:{light:['haiku'],standard:['sonnet','claude-sonnet-5-5']}};
  try{
   expect(await put(sub,custom)).toBe(200);
   expect(await put(escalation,limits)).toBe(200);
   expect(await put(tiers,slots)).toBe(200);
   await page.reload();
   const filter=page.getByPlaceholder('키나 설명으로 찾기');
   const row=page.locator(`[data-key="${sub}"]`),summary=row.locator('.aos-model-summary');
   await filter.fill(sub);
   expect(await row.locator('textarea').isVisible()).toBe(false);
   expect(await summary.innerText()).toMatch(/heavy → light[\s\S]*openai:luna[\s\S]*claude:haiku[\s\S]*claude-opus-5-5[\s\S]*고정 계정[\s\S]*google, gpt-5.4-nano/);
   const distributed=row.getByRole('radio',{name:/나눠 쓰기/});
   await distributed.focus();
   expect(await distributed.evaluate(node=>node.matches(':focus-visible'))).toBe(true);
   await page.keyboard.press('ArrowRight');
   await expect.poll(()=>saved(sub)).toEqual({...custom,mode:'ordered'});
   // The group label disambiguates it from the way providers are selected.
   const mixed=row.getByRole('group',{name:'API 키'}).getByRole('radio',{name:/^함께/});
   await mixed.click();
   await expect.poll(()=>saved(sub)).toEqual({...custom,mode:'ordered',api:'mix'});
   await expect.poll(()=>mixed.isChecked()).toBe(true);
   expect(await row.getByRole('radio',{name:/메인과 같은 프로바이더/}).count()).toBe(1);
   await row.getByText('JSON으로 편집',{exact:true}).click();
   expect(JSON.parse(await row.getByRole('textbox',{name:/agent.subagentModels/}).inputValue())).toEqual({...custom,mode:'ordered',api:'mix'});
   expect(await overflow(page)).toBeLessThanOrEqual(0);

   await filter.fill(escalation);
   const next=page.locator(`[data-key="${escalation}"]`);
   expect(await next.locator('textarea').isVisible()).toBe(false);
   expect(await next.locator('.model-ladder [data-step]').count()).toBe(4);
   expect(await next.locator('.aos-model-summary').innerText()).toMatch(/8회[\s\S]*9회 성공[\s\S]*12일/);
   await next.getByRole('radio',{name:/한 등급만 올림/}).click();
   await expect.poll(()=>saved(escalation)).toEqual({...limits,mode:'fixed'});
   expect(await next.locator('.model-ladder figcaption').innerText()).toContain('frontier에서 바로 시작할 수 있어요.');

   await filter.fill(tiers);
   const tier=page.locator(`[data-key="${tiers}"]`);
   expect(await tier.getByRole('link',{name:/모델 등급 열기/}).getAttribute('href')).toBe('/agent-settings/model-tiers');
   expect(await tier.locator('.aos-model-summary').innerText()).toContain('standard · sonnet, claude-sonnet-5-5');
   expect(await tier.locator('textarea').isVisible()).toBe(false);
   await tier.getByText('JSON으로 편집',{exact:true}).click();
   expect(JSON.parse(await tier.getByRole('textbox').inputValue())).toEqual(slots);
   await tier.getByRole('textbox').fill('"auto"');
   await tier.getByRole('button',{name:'저장',exact:true}).click();
   await expect.poll(()=>saved(tiers)).toBe('auto');
  }finally{
   await put(sub,'auto');await put(escalation,'progressive');await put(tiers,'auto');await page.close();
  }
 },60000);

 it('asks before a risky change, filters by search and shows JSON errors',async()=>{
  const page=await open(1000);
  const messages:string[]=[];
  page.on('dialog',dialog=>{messages.push(dialog.message());void dialog.dismiss();});
  await page.getByRole('switch',{name:'agent.enabled'}).click();
  await expect.poll(()=>messages.length).toBe(1);
  expect(messages[0]).toContain('에이전트를 끄면');
  expect((await agent.status()).config.enabled).toBe(true);
  await page.getByRole('switch',{name:'agent.enabled'}).waitFor();
  expect(await page.getByRole('switch',{name:'agent.enabled'}).isChecked()).toBe(true);
  await page.getByPlaceholder('키나 설명으로 찾기').fill('turns.');
  await expect.poll(()=>page.locator('.aos-item').count()).toBe(2);
  await page.getByPlaceholder('키나 설명으로 찾기').fill('agent.fallbacks');
  await expect.poll(()=>page.locator('.aos-item').count()).toBe(1);
  await page.getByLabel('agent.fallbacks').fill('{깨진 JSON');
  await page.locator('.aos-item').getByRole('button',{name:'저장'}).click();
  // "auto" is a string, so the text box sends it as typed and the server's own parser answers.
  await page.getByRole('alert').waitFor();
  expect(await page.getByRole('alert').innerText()).toMatch(/JSON.*읽지 못했습니다/);
  expect(await page.locator('body').innerText()).not.toContain('sk-');
 },60000);
});
