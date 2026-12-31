import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';
import {automationList,ids} from './automation-ui-fixtures.ts';
import {answer,nowItems,uuid} from './ui-window-audit-fixtures.ts';

/** 진행 상황 (agent-chat-now.tsx) in Chrome on the audit fixtures: the chip, live updates, stopping, automations, wide and narrow. */
const root=fileURLToPath(new URL('../..',import.meta.url)),session='/api/native-agent/sessions/'+uuid(800);
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('진행 상황 beside the composer',()=>{
 let server:ViteDevServer|undefined,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();
  base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },180_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,theme:'light'|'dark',state:{items:typeof nowItems}){
  const page=await browser.newPage({viewport:{width,height:900},locale:'ko-KR',timezoneId:'Asia/Seoul'}),writes:{method:string;path:string;body:unknown}[]=[];
  await page.addInitScript(([key,value])=>localStorage.setItem(key!,value!),[colorSchemeStorageKey,theme]);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>/^\/(?:api|health)\//.test(url.pathname),async route=>{
   const request=route.request(),url=new URL(request.url());
   const json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   if((await request.headerValue('accept'))?.includes('text/event-stream')){await route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});return;}
   if(request.method()!=='GET'){
    writes.push({method:request.method(),path:url.pathname,body:request.postDataJSON() as unknown});
    await json(url.pathname.endsWith('/background/stop')?{stopped:true}:{});return;
   }
   if(url.pathname===session+'/activity'){await json({at:new Date().toISOString(),items:state.items});return;}
   if(url.pathname==='/api/automations'){await json({...automationList,approvals:[],...url.searchParams.get('session')?{madeHere:[ids.backup]}:{}});return;}
   const value=answer('GET',url.pathname,url.searchParams);
   await json(value?.body??{},value?.status??(value?200:404));
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${Math.min(width,1240)}&height=844${width<600?'&mobile=1':''}`);
  await page.locator('.chat-now-chip').waitFor({timeout:60_000});
  return {page,writes};
 }
 const fits=(page:Page)=>page.locator('.chat-now').evaluate(node=>node.scrollWidth<=node.clientWidth+1);

 it.each([[390,'light'],[390,'dark'],[1500,'light'],[1500,'dark']] as const)('lists what runs and waits, the conversation and every automation (%ipx, %s)',async(width,theme)=>{
  const state={items:nowItems},{page,writes}=await open(width,theme,state);
  try{
   const chip=page.locator('.chat-now-chip');
   await expect.poll(()=>chip.innerText()).toMatch(/진행\s*7/);
   await chip.click();
   const panel=page.locator('#chat-side-panel[data-view="now"]');
   await panel.locator('.chat-now-item').first().waitFor();
   expect(await panel.locator('.chat-now-item').count()).toBe(nowItems.length);
   // The card first, then what waits.
   expect(await panel.locator('.chat-now-item').evaluateAll(nodes=>nodes.slice(0,2).map(node=>node.getAttribute('data-kind')))).toEqual(['card','run']);
   const slot=panel.locator('.chat-now-item',{hasText:'neo-run.sh'});
   expect(await slot.locator('.chat-now-wait').innerText()).toContain('다른 작업이 끝나기를 기다립니다');
   expect(await slot.innerText()).toContain('neo에서 실행');
   expect(await fits(page)).toBe(true);
   const facts=await panel.getByRole('region',{name:'이 대화',exact:true}).innerText();
   for(const word of ['모델','추론 강도','권한 모드','프로젝트','실행 위치','이 컴퓨터','컨텍스트'])expect(facts).toContain(word);
   const automations=panel.getByRole('region',{name:'자동화',exact:true});
   await automations.locator('.automation-brief-item').first().waitFor();
   expect(await automations.locator('.automation-brief-item').first().innerText()).toMatch(/크론[\s\S]*평일 저녁 백업[\s\S]*이 대화에서 만듦/);
   expect(await automations.innerText()).toContain('훅 3 · 크론 2 · 웹훅 1');
   // Stopping goes to the routes that were there.
   await panel.locator('.chat-now-item',{hasText:'pnpm vite build'}).getByRole('button',{name:/중지$/}).click();
   await expect.poll(()=>writes).toContainEqual({method:'POST',path:session+'/background/stop',body:{runId:uuid(820),jobId:'j-0000a2'}});
   await panel.locator('.chat-now-item[data-kind="agent"]').getByRole('button',{name:/중지$/}).click();
   await expect.poll(()=>writes.map(({path})=>path)).toContain('/api/native-agent/runs/'+uuid(824)+'/cancel');
   await automations.getByRole('switch').first().click();
   await expect.poll(()=>writes).toContainEqual({method:'PATCH',path:'/api/automations/'+ids.backup,body:{enabled:false}});
   // It follows by itself.
   state.items=[];
   await expect.poll(()=>panel.locator('.chat-now-item').count(),{timeout:8000}).toBe(0);
   expect(await panel.getByRole('region',{name:'지금',exact:true}).innerText()).toContain('지금 실행 중이거나 기다리는 작업이 없습니다.');
  }finally{await page.close();}
 },90_000);
});
