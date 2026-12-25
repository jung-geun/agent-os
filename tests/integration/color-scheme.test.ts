import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {applyColorScheme,colorSchemeBootScript,colorSchemeStorageKey,parseColorSchemePreference,prefersDarkQuery,readColorSchemePreference,resolveColorScheme,themeColors} from '../../apps/web/src/color-scheme.ts';
import {colorSchemeStatus} from '../../apps/web/src/web-desktop-appearance.tsx';

const root=fileURLToPath(new URL('../..',import.meta.url));
const indexHtml=readFileSync(new URL('../../apps/web/index.html',import.meta.url),'utf8');

/** Runs index.html's inline script against a stand-in document: what <html data-color-scheme> is before the first paint. */
function boot(script:string,saved:string|null,systemDark:boolean,{storageThrows=false}={}){
 const attributes=new Map<string,string>(),meta={content:themeColors.light};
 const localStorage={getItem:(key:string)=>{if(storageThrows)throw new Error('denied');return key===colorSchemeStorageKey?saved:null;}};
 const matchMedia=(query:string)=>({matches:query===prefersDarkQuery&&systemDark});
 const document={documentElement:{setAttribute:(name:string,value:string)=>attributes.set(name,value)},querySelector:(selector:string)=>selector==='meta[name="theme-color"]'?meta:null};
 new Function('localStorage','matchMedia','document',script)(localStorage,matchMedia,document);
 return {scheme:attributes.get('data-color-scheme'),themeColor:meta.content};
}

describe('theme choice (color-scheme.ts)',()=>{
 it('reads only the three choices and resolves "system" from the media query',()=>{
  expect(['light','dark','system',null,'','sepia',42].map(parseColorSchemePreference)).toEqual(['light','dark','system','system','system','system','system']);
  expect([resolveColorScheme('system',true),resolveColorScheme('system',false),resolveColorScheme('light',true),resolveColorScheme('dark',false)]).toEqual(['dark','light','light','dark']);
  expect(readColorSchemePreference({getItem:()=>'dark'})).toBe('dark');
  expect(readColorSchemePreference({getItem:()=>{throw new Error('denied');}})).toBe('system');
  expect(readColorSchemePreference(null)).toBe('system');
  expect([colorSchemeStatus('system','dark'),colorSchemeStatus('light','light'),colorSchemeStatus('dark','dark')]).toEqual(['시스템 따라가기 (지금 다크)','라이트','다크']);
 });

 it('index.html carries the boot script verbatim, before any stylesheet or module, right after the theme-color meta',()=>{
  const inline=`<script>${colorSchemeBootScript}</script>`;
  expect(indexHtml).toContain(inline);
  const at=indexHtml.indexOf(inline);
  expect(indexHtml.indexOf('<meta name="theme-color"')).toBeLessThan(at);
  for(const later of ['<link rel="stylesheet"','<script type="module"','<body'])if(indexHtml.includes(later))expect(indexHtml.indexOf(later)).toBeGreaterThan(at);
 });

 it('the boot script resolves like the module: saved choice first, else the system scheme; storage errors fall back to the system',()=>{
  const cases:[string|null,boolean,string][]=[[null,false,'light'],[null,true,'dark'],['system',true,'dark'],['light',true,'light'],['dark',false,'dark'],['bogus',true,'dark']];
  for(const [saved,systemDark,expected] of cases){
   expect(boot(colorSchemeBootScript,saved,systemDark).scheme,`${saved} / system ${systemDark?'dark':'light'}`).toBe(resolveColorScheme(parseColorSchemePreference(saved),systemDark));
   expect(boot(colorSchemeBootScript,saved,systemDark)).toEqual({scheme:expected,themeColor:themeColors[expected as 'light'|'dark']});
  }
  // localStorage that throws (blocked storage): the script must not break the page; the attribute stays unset (light tokens).
  expect(boot(colorSchemeBootScript,'dark',true,{storageThrows:true}).scheme).toBeUndefined();
 });

 it('applyColorScheme writes the root attribute and the browser bar colour',()=>{
  const attributes=new Map<string,string>(),metas=[{content:''},{content:''}];
  const doc={documentElement:{getAttribute:(name:string)=>attributes.get(name)??null,setAttribute:(name:string,value:string)=>attributes.set(name,value)},querySelectorAll:()=>metas} as unknown as Document;
  applyColorScheme('dark',doc);
  expect(attributes.get('data-color-scheme')).toBe('dark');
  expect(metas.map(meta=>meta.content)).toEqual([themeColors.dark,themeColors.dark]);
  applyColorScheme('light',doc);
  expect(attributes.get('data-color-scheme')).toBe('light');
 });
});

// The 외형 page in a real browser (the ui-window-audit harness: real routes and stylesheets). Installed Chrome, else Playwright's
// Chromium with UI_AUDIT_CHROMIUM=1 (the dev server).
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.reject(new Error('no Chrome'))).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('theme setting in a real browser',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(context:BrowserContext,path='/appearance'):Promise<Page>{
  const page=await context.newPage(),errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="theme-color" content="#edf3f9"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),route=>{
   const url=new URL(route.request().url());
   if(url.pathname==='/api/me')return route.fulfill({contentType:'application/json',body:JSON.stringify({id:'owner:fake'})});
   return route.fulfill({status:404,contentType:'application/json',body:'{"error":{"code":"not_found","message":"-"}}'});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=1000&height=860`);
  await page.getByRole('radio',{name:/시스템 따라가기/}).waitFor({timeout:20_000});
  expect(errors).toEqual([]);
  return page;
 }
 const scheme=(page:Page)=>page.evaluate(()=>document.documentElement.getAttribute('data-color-scheme'));
 const surface=(page:Page)=>page.evaluate(()=>getComputedStyle(document.querySelector('.window-page')??document.body).getPropertyValue('--surface').trim());

 it('defaults to the system scheme and follows it live',async()=>{
  const context=await browser.newContext({colorScheme:'dark',viewport:{width:1280,height:900}});
  try{
   const page=await open(context);
   expect(await page.getByRole('radio',{name:/시스템 따라가기/}).isChecked()).toBe(true);
   expect(await scheme(page)).toBe('dark');
   expect(await surface(page)).toBe('#1b1e23');
   await page.emulateMedia({colorScheme:'light'});
   // The browser reports the change with a frame, which can take over a second on a busy machine.
   await expect.poll(()=>scheme(page),{timeout:10_000}).toBe('light');
   await expect.poll(()=>page.getByRole('status').filter({hasText:'테마를 사용 중'}).textContent(),{timeout:10_000}).toContain('시스템 따라가기 (지금 라이트)');
  }finally{await context.close();}
 },60_000);

 it('saves 다크 / 라이트 for every window of the browser and keeps it over a reload',async()=>{
  const context=await browser.newContext({colorScheme:'light',viewport:{width:1280,height:900}});
  try{
   const settings=await open(context),other=await open(context,'/appearance');
   await settings.getByText('다크',{exact:true}).click();
   expect(await scheme(settings)).toBe('dark');
   expect(await settings.evaluate(key=>localStorage.getItem(key),colorSchemeStorageKey)).toBe('dark');
   expect(await settings.evaluate(()=>document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content)).toBe(themeColors.dark);
   // The other window (a chat window of its own, a second tab) follows through the storage event.
   await expect.poll(()=>scheme(other)).toBe('dark');
   await expect.poll(()=>other.getByRole('radio',{name:/^다크/}).isChecked()).toBe(true);
   await other.reload();await other.getByRole('radio',{name:/시스템 따라가기/}).waitFor();
   expect(await scheme(other)).toBe('dark');
   // 라이트 wins over a dark system; 시스템 따라가기 removes the saved choice.
   await settings.emulateMedia({colorScheme:'dark'});
   await settings.getByText('라이트',{exact:true}).click();
   expect(await scheme(settings)).toBe('light');
   await settings.getByText('시스템 따라가기',{exact:true}).click();
   expect(await scheme(settings)).toBe('dark');
   expect(await settings.evaluate(key=>localStorage.getItem(key),colorSchemeStorageKey)).toBeNull();
   // Each preview is an island of its own scheme whatever the page uses.
   const previews=await settings.locator('.appearance-scheme-sample').evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).backgroundColor));
   expect(previews).toEqual(['rgb(255, 255, 255)','rgb(27, 30, 35)','rgb(255, 255, 255)','rgb(27, 30, 35)']);
  }finally{await context.close();}
 },60_000);
});
