import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {chromium,type Browser,type Page} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>null);
describe.skipIf(!chrome)('tarsus chat toolbar tooltips and menubar dwell',()=>{
 let browser:Browser,server:ViteDevServer,base:string;
 beforeAll(async()=>{browser=chrome!;server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'tarsus-tooltip-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null}});await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');},120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});
 async function open(mobile=false){
  const page=await browser.newPage({viewport:{width:mobile?390:1200,height:700},reducedMotion:'reduce',hasTouch:mobile});
  await page.route(base+'/tarsus-tooltip.html*',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}.desktop-topbar{position:fixed;top:0;height:40px;width:100%;background:#ccc}.desktop-taskbar{position:fixed;bottom:0;height:50px;width:100%;background:#ccc}main{position:absolute;top:60px;right:0;width:${mobile?390:600}px}.chat-main-tools{display:flex;gap:6px}</style><div id="root"></div><script type="module" src="/tests/integration/tarsus-chat-tooltip-entry.tsx"></script>`}));
  await page.goto(base+'/tarsus-tooltip.html'+(mobile?'?mobile':''));await page.locator('.chat-main-tools button[data-chat-tooltip]').first().waitFor();return page;
 }
 const tip=(page:Page)=>page.getByRole('tooltip');
 it('delays first hover, switches immediately, expires grace and supports focus, escape and press',async()=>{
  const page=await open(),buttons=page.locator('.chat-main-tools button[data-chat-tooltip]'),a=buttons.nth(0),b=buttons.nth(1);
  await a.hover();await page.waitForTimeout(350);expect(await tip(page).count()).toBe(0);await tip(page).waitFor({state:'visible',timeout:5000});expect(await tip(page).count()).toBe(1);
  const id=await tip(page).getAttribute('id');expect(await a.getAttribute('aria-describedby')).toContain(id);expect(await a.getAttribute('title')).toBeNull();
  await b.hover();await page.waitForTimeout(60);expect(await tip(page).textContent()).toContain('하위 에이전트');
  await page.mouse.move(5,300);await page.waitForTimeout(450);await a.hover();await page.waitForTimeout(250);expect(await tip(page).count()).toBe(0);await tip(page).waitFor({state:'visible',timeout:5000});expect(await tip(page).count()).toBe(1);
  await page.keyboard.press('Escape');expect(await tip(page).count()).toBe(0);
  await b.focus();expect(await tip(page).count()).toBe(1);await b.click();expect(await tip(page).count()).toBe(0);await page.close();
 },20_000);
 it('allows a pointer to reach the tooltip and a touch hold to reveal it',async()=>{
  const page=await open(true),button=page.locator('.chat-main-tools button[data-chat-tooltip]').first();
  await button.hover();await tip(page).waitFor({state:'visible',timeout:5000});const box=(await tip(page).boundingBox())!;await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.waitForTimeout(160);expect(await tip(page).count()).toBe(1);
  await page.mouse.move(5,300);await page.waitForTimeout(450);await button.dispatchEvent('pointerdown',{pointerType:'touch',bubbles:true});await tip(page).waitFor({state:'visible',timeout:5000});expect(await tip(page).count()).toBe(1);await button.dispatchEvent('pointerup',{pointerType:'touch',bubbles:true});expect(await tip(page).count()).toBe(0);await page.close();
 },20_000);
 it('keeps tooltip inside the viewport and between bars on the mobile icon toolbar without shifting it',async()=>{
  const page=await open(true),button=page.locator('.chat-main-tools button[data-chat-tooltip]').first(),before=await button.boundingBox();await button.focus();
  const box=(await tip(page).boundingBox())!,after=await button.boundingBox();expect(box.x).toBeGreaterThanOrEqual(16);expect(box.x+box.width).toBeLessThanOrEqual(374);expect(box.y).toBeGreaterThanOrEqual(56);expect(box.y+box.height).toBeLessThanOrEqual(634);expect(after).toEqual(before);await page.close();
 },20_000);
 it('does not open on hover, ignores a fast crossing and retains keyboard switching',async()=>{
  const page=await open(),cpu=page.locator('.menubar-item[data-item=cpu]'),memory=page.locator('.menubar-item[data-item=memory]'),popover=page.locator('.menubar-popover');
  const start=new Date();await page.clock.install({time:start});await page.clock.pauseAt(new Date(start.getTime()+60_000));
  // Advance browser time, not wall time: a busy worker must not turn a crossing into a dwell.
  await cpu.hover({force:true});await page.clock.runFor(220);expect(await cpu.getAttribute('aria-expanded')).toBe('false');await cpu.click({force:true});expect(await popover.getAttribute('data-item')).toBe('cpu');
  await memory.hover({force:true});await page.clock.runFor(60);await page.mouse.move(5,300);await page.clock.runFor(220);expect(await popover.getAttribute('data-item')).toBe('cpu');
  await memory.hover({force:true});await page.clock.runFor(220);await expect.poll(()=>popover.getAttribute('data-item'),{timeout:5000}).toBe('memory');
  await memory.focus();await page.keyboard.press('ArrowLeft');expect(await popover.getAttribute('data-item')).toBe('cpu');await page.keyboard.press('Escape');expect(await cpu.getAttribute('aria-expanded')).toBe('false');await page.close();
 },20_000);
});
