import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,panelViews} from './ui-window-audit-fixtures.ts';

/** The width of the chat's side panel (docs/ui-tokens.md 적응형 레이아웃 4): from the chat's, or chosen at the separator. */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
describe.skipIf(chrome===null)('the width of the chat side panel',()=>{
 let server:ViteDevServer|undefined,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});
 async function open(width:number):Promise<Page>{
  const page=await browser.newPage({viewport:{width:2100,height:900},locale:'ko-KR'});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream')){await route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});return;}
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   await route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?.body??{})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width+2}&height=700`);
  await page.locator('.chat-turn .chat-agent').first().waitFor({timeout:30_000});await page.waitForTimeout(300);
  return page;
 }
 /** `width` is the chat's: the window frame adds its 1px borders. */
 const resize=async(page:Page,width:number)=>{await page.evaluate(value=>document.getElementById('audit-window')!.style.setProperty('--window-w',value+'px'),width+2);await page.waitForTimeout(250);};
 const widthOf=async(page:Page,selector:string)=>Math.round((await page.locator(selector).boundingBox())!.width);
 const atEnd=(page:Page)=>page.locator('.chat-timeline').evaluate(node=>node.scrollHeight-node.scrollTop-node.clientHeight<4);

 it('follows the chat between 320 and 480px, leaves the conversation 400px, and is a sheet under 1000px',async()=>{
  const page=await open(1000);
  try{
   for(const [width,side] of [[1000,320],[1200,334],[1400,406],[1760,480],[2000,480]] as const){
    await resize(page,width);
    expect(await widthOf(page,'#chat-side-panel'),`side at ${width}`).toBe(side);
    expect(await widthOf(page,'.chat-main:visible'),`conversation at ${width}`).toBeGreaterThanOrEqual(400);
    await expect.poll(()=>atEnd(page),{message:`the conversation stays at its end at ${width}`}).toBe(true);
   }
   await resize(page,999);
   expect(await page.locator('#chat-side-panel').isVisible()).toBe(false);
   expect(await page.locator('.chat-side-separator').count()).toBe(0);
  }finally{await page.close();}
 },90_000);

 it('is resized with the keyboard and by dragging, remembered, limited by a narrower window, and reset with a double click',async()=>{
  const page=await open(1760);
  try{
   const line=page.getByRole('separator',{name:'사이드 패널 너비'}),kept=()=>page.evaluate(()=>localStorage.getItem('agentos.chat.side-width'));
   await expect.poll(()=>line.getAttribute('aria-valuenow')).toBe('480');expect(await line.getAttribute('aria-valuemax')).toBe('640');
   await line.focus();await page.keyboard.press('ArrowLeft');
   await expect.poll(()=>line.getAttribute('aria-valuenow')).toBe('496');expect(await kept()).toBe('496');
   await page.keyboard.press('Home');await expect.poll(()=>widthOf(page,'#chat-side-panel')).toBe(320);
   await page.keyboard.press('End');await expect.poll(()=>widthOf(page,'#chat-side-panel')).toBe(640);
   await expect.poll(()=>atEnd(page)).toBe(true);
   await resize(page,1100);expect(await widthOf(page,'#chat-side-panel')).toBe(428);
   await resize(page,1760);expect(await widthOf(page,'#chat-side-panel')).toBe(640);
   const box=(await line.boundingBox())!;
   await page.mouse.move(box.x+2,300);await page.mouse.down();await page.mouse.move(box.x+102,300,{steps:4});await page.mouse.up();
   await expect.poll(()=>widthOf(page,'#chat-side-panel')).toBe(540);
   await page.reload();await page.locator('.chat-turn .chat-agent').first().waitFor({timeout:30_000});
   await expect.poll(()=>widthOf(page,'#chat-side-panel')).toBe(540);
   await line.dblclick();await expect.poll(()=>widthOf(page,'#chat-side-panel')).toBe(480);expect(await kept()).toBeNull();
  }finally{await page.close();}
 },90_000);
 it('gives the title of a background task the whole row, folds a long instruction, and stacks the message box until 480px',async()=>{
  const page=await open(1760),view=panelViews().find(item=>item.id==='tarsus-panel-work')!;
  try{
   await page.route(url=>url.pathname.startsWith('/api/native-agent/sessions'),async route=>{
    const url=new URL(route.request().url()),reply=route.request().headers().accept?.includes('text/event-stream')?null:view.answer!('GET',url.pathname,url.searchParams);
    if(reply)await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(reply.body)});else await route.fallback();
   });
   await page.reload();await page.locator('.chat-work-item').first().waitFor({timeout:30_000});await view.prepare!(page);
   const box=async(selector:string)=>(await page.locator('.chat-work-view '+selector).first().boundingBox())!;
   for(const width of [320,359,360,479,480,640]){
    await page.evaluate(value=>{document.querySelector<HTMLElement>('.agent-chat')!.style.gridTemplateColumns=`272px minmax(0,1fr) ${value}px`;},width);await page.waitForTimeout(200);
    const all=(await page.locator('.chat-work-view').boundingBox())!,title=await box('h3'),back=await box('.chat-work-back'),link=await box('header .chat-link-button'),field=await box('textarea'),send=await box('.chat-work-send button');
    expect(Math.round(title.width),`title at ${width}`).toBe(Math.round(all.width));expect(title.height).toBeLessThanOrEqual(41);
    expect(title.y).toBeGreaterThanOrEqual(Math.max(back.y+back.height,link.y+link.height)-0.5);
    if(width<480){expect(Math.round(field.width),`field at ${width}`).toBe(Math.round(all.width));expect(send.y).toBeGreaterThanOrEqual(field.y+field.height);}
    else expect(send.x).toBeGreaterThanOrEqual(field.x+field.width);
    expect(Math.round(send.width)===Math.round(all.width),`button at ${width}`).toBe(width<360);
   }
   const task=page.locator('.chat-work-task'),more=page.getByRole('button',{name:'맡긴 일 더 보기'}),before=(await task.boundingBox())!.height;
   expect(before).toBeLessThanOrEqual(161);await more.focus();await page.keyboard.press('Enter');
   expect(await task.evaluate(node=>node.scrollHeight<=node.clientHeight+1)).toBe(true);expect((await task.boundingBox())!.height).toBeGreaterThan(before);
   expect(await page.getByRole('button',{name:'맡긴 일 접기'}).getAttribute('aria-expanded')).toBe('true');
  }finally{await page.close();}
 },90_000);
});
