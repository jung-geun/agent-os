import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>null);
describe.skipIf(!chrome)('tarsus-overlay-placement browser geometry',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 beforeAll(async()=>{browser=chrome!;server=await createServer({root,configFile:false,logLevel:'error',server:{host:'127.0.0.1',port:0,hmr:false,watch:null}});await server.listen();base=server.resolvedUrls!.local[0]!;});
 afterAll(async()=>{await browser?.close();await server?.close();});
 async function fixture(width:number,height:number):Promise<Page>{
  const page=await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});
  await page.route(base+'tarsus-placement.html',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}.desktop-topbar{position:fixed;inset:0 0 auto;height:40px}.mobile-tabbar-area{position:fixed;inset:auto 0 0;height:40px}#trigger{position:fixed;width:24px;height:24px}#panel{position:fixed;width:220px;background:white;overflow:auto;box-sizing:border-box}#content{height:950px}</style><div class="web-desktop"><header class="desktop-topbar"></header><button id="trigger">x</button><div id="panel"><div id="content"></div></div><footer class="mobile-tabbar-area"></footer></div><script type="module">import {trackOverlay} from '/apps/web/src/overlay-placement.ts'; window.track=trackOverlay;</script>`}));
  await page.goto(base+'tarsus-placement.html');await page.waitForFunction(()=>!!Reflect.get(window,'track'));return page;
 }
 for(const width of [390,1280])it(`tarsus flip, shift, cap and resize at ${width}px`,async()=>{
  const page=await fixture(width,width===390?300:800);
  try{
   await page.evaluate(()=>{const t=document.querySelector<HTMLElement>('#trigger')!,p=document.querySelector<HTMLElement>('#panel')!;t.style.left=(innerWidth-30)+'px';t.style.top=(innerHeight-80)+'px';(Reflect.get(window,'track') as Function)(p,t,{side:'below',align:'left'});});
   const geometry=()=>page.locator('#panel').evaluate(el=>{const r=el.getBoundingClientRect(),t=document.querySelector('#trigger')!.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,triggerTop:t.top,scroll:el.scrollHeight>el.clientHeight};});
   let box=await geometry();expect(box.left).toBeGreaterThanOrEqual(8);expect(box.right).toBeLessThanOrEqual(width-8);expect(box.top).toBeGreaterThanOrEqual(48);expect(box.bottom).toBeLessThanOrEqual(box.triggerTop-7);expect(box.scroll).toBe(true);
   await page.evaluate(()=>{document.querySelector<HTMLElement>('#trigger')!.style.top='50px';window.dispatchEvent(new Event('resize'));});
   await expect.poll(async()=> (await geometry()).top).toBeGreaterThanOrEqual(82);
   box=await geometry();expect(box.bottom).toBeLessThanOrEqual((width===390?300:800)-48);
   await page.evaluate(()=>{document.querySelector<HTMLElement>('#content')!.style.height='30px';});
   await expect.poll(async()=> (await geometry()).scroll).toBe(false);
  }finally{await page.close();}
 });
 it('tarsus re-anchors on ancestor scroll and hides a clipped trigger',async()=>{
  const page=await fixture(390,420);
  try{
   await page.evaluate(()=>{
    const trigger=document.querySelector<HTMLElement>('#trigger')!,panel=document.querySelector<HTMLElement>('#panel')!;
    const scroller=document.createElement('div');scroller.id='scroller';scroller.style.cssText='margin-top:64px;height:160px;overflow:auto';
    trigger.style.cssText='position:relative;top:80px;left:150px';
    scroller.append(trigger);const content=document.createElement('div');content.style.height='400px';scroller.append(content);panel.before(scroller);
    document.querySelector<HTMLElement>('#content')!.style.height='40px';
    (Reflect.get(window,'track') as Function)(panel,trigger,{closeOnOutsideScroll:()=>{panel.dataset.dismissed='';}});
   });
   const panel=page.locator('#panel'),top=()=>panel.evaluate(el=>el.getBoundingClientRect().top);
   const original=await top();
   await page.locator('#scroller').evaluate(el=>el.scrollTop=30);
   await expect.poll(top).toBe(original-30);
   await panel.dispatchEvent('wheel');expect(await panel.getAttribute('data-dismissed')).toBeNull();
   await page.locator('#trigger').dispatchEvent('wheel');expect(await panel.getAttribute('data-dismissed')).toBe('');
   await page.locator('#scroller').evaluate(el=>el.scrollTop=140);
   await panel.waitFor({state:'hidden'});
  }finally{await page.close();}
 });

});
