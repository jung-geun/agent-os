import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,auditWindows} from './ui-window-audit-fixtures.ts';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';

/*
 * Opt-in companion of ui-window-audit.test.ts (runs only with UI_PROBE=1): what the audit does not look at in controls.
 * For every button, link-button, input and select of each window (one width, light or dark with UI_AUDIT_DARK=1) it records
 *  - the label contrast at rest, on hover (CDP forced :hover) and when disabled (a disabled label below 3:1 reads as missing),
 *  - the control's box (height, corner radius, font size, padding, background, border) so differing buttons can be listed,
 *  - in dark mode, opaque light boxes (a background brighter than 50% luminance over 1500px²) that stayed light.
 * UI_AUDIT_DIR receives probe.json. UI_AUDIT_ONLY / UI_PROBE_WIDTH as in the audit.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const outDir=process.env.UI_AUDIT_DIR??'/tmp/ui-probe';
const width=Number(process.env.UI_PROBE_WIDTH??1200);
const only=process.env.UI_AUDIT_ONLY?.split(',');
const dark=process.env.UI_AUDIT_DARK==='1';

interface Control {tag:string;cls:string;text:string;h:number;r:string;fs:string;pad:string;bg:string;fg:string;border:string;rest:number;hover?:number;disabled:boolean}
function collect(){
 const content=document.getElementById('audit-content')!;
 const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)?.map(Number)??[0,0,0,0];const scale=value.startsWith('color(')?255:1;return {r:parts[0]!*scale,g:parts[1]!*scale,b:parts[2]!*scale,a:parts[3]??1};};
 const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
 const backOf=(element:Element)=>{for(let up:Element|null=element;up;up=up.parentElement){const color=rgba(getComputedStyle(up).backgroundColor);if(color.a>0.5)return color;}return {r:255,g:255,b:255,a:1};};
 const ratio=(element:Element)=>{const style=getComputedStyle(element),bg=backOf(element),fg=rgba(style.color),mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x);const op=Number(style.opacity);return Math.round(((a!+0.05)/(b!+0.05))*100)/100*(op<1?op:1);};
 const shown=(element:Element)=>!element.closest('[hidden],[aria-hidden="true"]')&&element.getClientRects().length>0&&getComputedStyle(element).visibility!=='hidden';
 const controls=[...content.querySelectorAll('button,a.button,[role=button],input:not([type=hidden]):not([type=checkbox]):not([type=radio]),select')].filter(shown);
 controls.forEach((element,index)=>element.setAttribute('data-probe',String(index)));
 const out:Control[]=controls.map(element=>{
  const style=getComputedStyle(element),rect=element.getBoundingClientRect();
  return {tag:element.tagName.toLowerCase(),cls:[...element.classList].slice(0,3).join('.'),text:(element.textContent||element.getAttribute('aria-label')||(element as HTMLInputElement).placeholder||'').replace(/\s+/g,' ').trim().slice(0,40),
   h:Math.round(rect.height),r:style.borderTopLeftRadius,fs:style.fontSize,pad:style.paddingLeft,bg:style.backgroundColor,fg:style.color,border:style.borderTopWidth+' '+style.borderTopColor,
   rest:(element.textContent??'').trim()?ratio(element):0,disabled:(element as HTMLButtonElement).disabled||element.getAttribute('aria-disabled')==='true'};
 });
 const light:{el:string;text:string;area:number;bg:string}[]=[];
 for(const element of content.querySelectorAll('*')){
  if(!shown(element))continue;
  const style=getComputedStyle(element),color=rgba(style.backgroundColor);if(color.a<0.5)continue;
  const rect=element.getBoundingClientRect(),area=rect.width*rect.height;
  if(area>1500&&lum(color)>0.5)light.push({el:element.tagName.toLowerCase()+'.'+[...element.classList].slice(0,2).join('.'),text:(element.textContent??'').replace(/\s+/g,' ').trim().slice(0,40),area:Math.round(area),bg:style.backgroundColor});
 }
 return {controls:out,light};
}

let server:ViteDevServer|undefined;
const chrome=process.env.UI_PROBE==='1'?await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch({headless:true})).then(browser=>browser,()=>null):null;
describe.skipIf(chrome===null)('control probe',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
  await mkdir(outDir,{recursive:true});
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});
 it('collects controls',async()=>{
  const results:{window:string;controls:Control[];light:unknown[];error?:string}[]=[];
  for(const spec of auditWindows.filter(spec=>!only||only.includes(spec.id))){
   const page:Page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
   try{
    await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
    await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
     const request=route.request(),url=new URL(request.url()),method=request.method();
     if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
     const reply=method==='GET'?spec.answer?.(method,url.pathname,url.searchParams)??answer(method,url.pathname,url.searchParams):null;
     if(!reply)return route.fulfill({status:method==='GET'?404:409,contentType:'application/json',body:'{"error":{"code":"audit_unmocked","message":"-"}}'});
     return route.fulfill({status:reply.status??200,contentType:'application/json',body:JSON.stringify(reply.body)});
    });
    // The saved theme (color-scheme.ts) before the page loads, as the console applies it.
    await page.addInitScript(([key,value])=>{try{localStorage.setItem(key!,value!);}catch{/* checked below */}},[colorSchemeStorageKey,dark?'dark':'light']);
    await page.goto(`${base}/audit.html?path=${encodeURIComponent(spec.path)}&width=${width}&height=860`);
    await page.waitForSelector('#audit-content > *',{timeout:20_000});
    if(await page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'))!==(dark?'dark':'light'))throw new Error('theme not applied');
    await page.addStyleTag({content:'*,*::before,*::after{transition:none!important;animation-duration:0s!important}'});
    await page.waitForTimeout(1200);
    if(spec.prepare)await spec.prepare(page);
    await page.waitForTimeout(200);
    const found=await page.evaluate(collect);
    // Hover: force :hover on each button through CDP and measure its label again.
    const cdp=await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');await cdp.send('CSS.enable');
    const {root:doc}=await cdp.send('DOM.getDocument',{depth:-1});
    for(let index=0;index<found.controls.length;index++){
     const control=found.controls[index]!;if(control.tag!=='button'||!control.text||control.disabled)continue;
     const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:doc.nodeId,selector:`[data-probe="${index}"]`});if(!nodeId)continue;
     await cdp.send('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:['hover']});
     control.hover=await page.evaluate(selector=>{const element=document.querySelector(selector)!;
      const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)?.map(Number)??[0,0,0,0];const scale=value.startsWith('color(')?255:1;return {r:parts[0]!*scale,g:parts[1]!*scale,b:parts[2]!*scale,a:parts[3]??1};};
      const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
      let bg={r:255,g:255,b:255,a:1};for(let up:Element|null=element;up;up=up.parentElement){const color=rgba(getComputedStyle(up).backgroundColor);if(color.a>0.5){bg=color;break;}}
      const fg=rgba(getComputedStyle(element).color),mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x);return Math.round(((a!+0.05)/(b!+0.05))*100)/100;
     },`[data-probe="${index}"]`);
     await cdp.send('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:[]});
    }
    results.push({window:spec.id,...found});
   }catch(error){results.push({window:spec.id,controls:[],light:[],error:String(error).slice(0,200)});}
   await page.close();
  }
  await writeFile(`${outDir}/probe.json`,JSON.stringify(results,null,1));
  expect(results.length).toBeGreaterThan(0);
 },1_800_000);
});
