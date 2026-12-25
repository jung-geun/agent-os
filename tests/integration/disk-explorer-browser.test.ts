import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type BrowserContext,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer} from './ui-window-audit-fixtures.ts';
import {fakeFsAnswer,fakeFsHome} from './disk-explorer-ui-fixtures.ts';

/*
 * 디스크 탐색기 and 파일 탐색기 in a real browser, inside the UI audit's window frame (ui-window-audit-harness.ts), against fake /api/fs
 * answers (disk-explorer-ui-fixtures.ts): opening a folder from the list and from a treemap cell, Backspace and the breadcrumb, the
 * 큰 파일 tab, the group cell of small items, a protected folder that does not open, the Trash with its confirmation; the file list
 * sorted by size, the preview of a text file and an image, hidden files; and at 420px nothing scrolls sideways.
 */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):Promise.reject(new Error('no Chrome'))).then(browser=>browser,()=>null);
const html='<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>';

describe.skipIf(chrome===null)('파일 탐색기 · 디스크 탐색기 in a real browser',()=>{
 let server:ViteDevServer,browser:Browser,base:string;
 const contexts:BrowserContext[]=[];
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{for(const context of contexts)await context.close();await browser?.close();await server?.close();});

 /** Opens one app route at a window width; every /api/fs request (method, path, query, body) is recorded. */
 async function open(path:string,width=1280){
  const context=await browser.newContext({viewport:{width:Math.max(width,420)+40,height:900},locale:'ko-KR',timezoneId:'Asia/Seoul'});contexts.push(context);
  const page=await context.newPage(),requests:{method:string;path:string;query:URLSearchParams;body:unknown}[]=[],errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:html}));
  await page.route(url=>url.pathname.startsWith('/api/')||url.pathname.startsWith('/health/'),async route=>{
   const request=route.request(),url=new URL(request.url()),method=request.method();
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   if(url.pathname.startsWith('/api/fs/')){
    const body=request.postData()?JSON.parse(request.postData()!):undefined;requests.push({method,path:url.pathname,query:url.searchParams,body});
    const reply=fakeFsAnswer(method,url.pathname,url.searchParams,body);
    if(Buffer.isBuffer(reply))return route.fulfill({contentType:'image/png',body:reply});
    return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply??{error:{code:'not_found',message:'없음'}})});
   }
   const reply=method==='GET'?answer(method,url.pathname,url.searchParams):null;
   return route.fulfill({status:reply?.status??(reply?200:404),contentType:'application/json',body:JSON.stringify(reply?.body??{error:{code:'not_found',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=${encodeURIComponent(path)}&width=${width}&height=820`);
  await page.waitForSelector('#audit-content > *',{timeout:20_000});
  return {page,requests,errors};
 }
 const list=(page:Page)=>page.getByRole('list',{name:'현재 폴더 항목'});
 const row=(page:Page,name:string)=>list(page).getByRole('button',{name:new RegExp('^'+name.replace(/[.]/g,'\\.')+',')});
 const cell=(page:Page,name:string)=>page.getByRole('group',{name:/트리맵$/}).getByRole('button',{name:new RegExp('^'+name.replace(/[.]/g,'\\.')+', ')});
 /** Waits until the locator's text matches (Playwright's expect matchers are not in vitest); on timeout the window's text is in the error. */
 async function hasText(locator:import('playwright').Locator,text:string|RegExp,timeout=10_000){
  const until=Date.now()+timeout;let last='';
  while(Date.now()<until){last=(await locator.first().textContent({timeout:1000}).catch(()=>''))??'';if(typeof text==='string'?last.includes(text):text.test(last))return;await new Promise(resolve=>setTimeout(resolve,150));}
  throw new Error('text '+String(text)+' not found; last: '+last.slice(0,300)+' | window: '+(await locator.page().locator('#audit-content').innerText().catch(()=>'')).slice(0,600));
 }
 async function shown(locator:import('playwright').Locator,timeout=10_000){
  try{await locator.first().waitFor({state:'visible',timeout});}
  catch(error){throw new Error(String(error).split('\n')[0]+' | window: '+(await locator.page().locator('#audit-content').innerText().catch(()=>'')).slice(0,800));}
 }
 const sideways=(page:Page)=>page.evaluate(()=>{const content=document.getElementById('audit-content')!;return [...content.querySelectorAll<HTMLElement>('*')].some(element=>element.scrollWidth>element.clientWidth+1&&['auto','scroll'].includes(getComputedStyle(element).overflowX)&&!element.closest('pre,.dx-crumbs,.fx-pathbar,table'))||document.documentElement.scrollWidth>document.documentElement.clientWidth+1;});

 it('opens folders from the list and the treemap, goes back with Backspace and the breadcrumb, and shows big files',async()=>{
  const {page,requests,errors}=await open('/disk');
  await shown(row(page,'Movies'),15_000);
  // The scan starts for the home folder; the folder still being counted says so, sizes carry "≥".
  expect(requests.find(request=>request.method==='POST'&&request.path==='/api/fs/scan')?.body).toMatchObject({path:fakeFsHome});
  expect(await row(page,'Library').getAttribute('aria-label')).toMatch(/계산 중/);
  await hasText(page.locator('.dx-summary'),'≥');
  await hasText(page.locator('.dx-summary'),'1개 계산 중');
  // As in mole, the list scrolls inside its column and the treemap fills the rest of the window, never taller than it.
  const geometry=await page.evaluate(()=>{
   const map=document.querySelector('.dx-treemap')!.getBoundingClientRect(),content=document.querySelector('.mac-content')!,list=document.querySelector('.dx-list')!;
   return {mapBottom:map.bottom,contentBottom:content.getBoundingClientRect().bottom,mapHeight:map.height,listScrolls:list.scrollHeight>list.clientHeight+1,pageScrolls:content.scrollHeight>content.clientHeight+1};
  });
  expect(geometry.mapBottom).toBeLessThanOrEqual(geometry.contentBottom+1);
  expect(geometry.mapHeight).toBeGreaterThan(400);
  expect(geometry.listScrolls).toBe(true);
  expect(geometry.pageScrolls).toBe(false);
  // Many small files become one group cell.
  await hasText(page.locator('.dx-cell.is-rest'),/개 항목/);
  // The treemap cells are in proportion: Movies (312GB) is larger than Downloads (42GB).
  const area=async(name:string)=>{const box=(await cell(page,name).boundingBox())!;return box.width*box.height;};
  expect(await area('Movies')).toBeGreaterThan(await area('Downloads')*4);
  await cell(page,'code').click();
  await shown(row(page,'agentos-next'));
  expect(requests.some(request=>request.path.startsWith('/api/fs/scan/')&&request.query.get('path')===fakeFsHome+'/code')).toBe(true);
  expect(await page.getByRole('navigation',{name:'경로'}).getByRole('button',{name:'code'}).getAttribute('aria-current')).toBe('page');
  await row(page,'agentos-next').focus();await page.keyboard.press('Backspace');
  await shown(row(page,'Movies'));
  await row(page,'Downloads').click();
  await shown(row(page,'a'));
  await page.getByRole('navigation',{name:'경로'}).getByRole('button',{name:'owner'}).click();
  await shown(row(page,'Movies'));
  // A protected folder is listed with its size but does not open.
  await row(page,'AgentOS-private').click();
  await shown(page.getByRole('status').filter({hasText:'보호 경로'}));
  await page.getByRole('tab',{name:'큰 파일'}).click();
  const big=page.getByRole('list',{name:'큰 파일'}).locator('.dx-row-main');
  await shown(big);expect(await big.first().getAttribute('aria-label')).toMatch(/^vm\.img,/);
  expect(await big.count()).toBe(6);
  expect(errors).toEqual([]);
 },90_000);

 it('moves an item to the Trash only after the confirmation',async()=>{
  const {page,requests}=await open('/disk');
  await shown(row(page,'Downloads'),15_000);
  await page.getByRole('button',{name:'Downloads 메뉴'}).click();
  await shown(page.getByRole('menuitem',{name:'Finder에서 보기'}));
  await page.getByRole('menuitem',{name:'휴지통으로 이동…'}).click();
  const dialog=page.getByRole('dialog',{name:'휴지통으로 옮길까요?'});
  await hasText(dialog,fakeFsHome+'/Downloads');
  await dialog.getByRole('button',{name:'취소'}).click();
  expect(requests.some(request=>request.path==='/api/fs/trash')).toBe(false);
  // Right click on a treemap cell opens the same menu.
  await cell(page,'Downloads').click({button:'right'});
  await page.getByRole('menuitem',{name:'휴지통으로 이동…'}).click();
  await page.getByRole('dialog',{name:'휴지통으로 옮길까요?'}).getByRole('button',{name:'휴지통으로 이동'}).click();
  await shown(page.getByRole('status').filter({hasText:'휴지통으로 옮겼습니다'}));
  expect(requests.filter(request=>request.path==='/api/fs/trash').map(request=>request.body)).toEqual([{path:fakeFsHome+'/Downloads'}]);
  // The protected folder's menu offers no Trash.
  await page.getByRole('button',{name:'AgentOS-private 메뉴'}).click();
  expect(await page.getByRole('menuitem',{name:'휴지통으로 이동…'}).isDisabled()).toBe(true);
 },90_000);

 it('sorts the file list, previews text and images, shows hidden files and counts folder sizes',async()=>{
  const {page,requests,errors}=await open('/files');
  const table=page.getByRole('grid',{name:/의 항목$/});
  await shown(table.getByRole('row',{name:/notes\.md/}),15_000);
  const names=async()=>(await table.locator('tbody tr .fx-name-text').allTextContents());
  expect((await names()).includes('.cache')).toBe(false);
  await table.getByRole('button',{name:'크기'}).click();
  await table.getByRole('button',{name:'크기'}).click();
  // Files by size, largest first (folders have no size until counted).
  const files=(await names()).filter(name=>/\.(dmg|zip|png|md)$/.test(name));
  expect(files.slice(0,4)).toEqual(['backup-2025.dmg','archive.zip','photo.png','notes.md']);
  await table.getByRole('row',{name:/notes\.md/}).click();
  await hasText(page.getByLabel('텍스트 미리보기'),'메모 (fake)');
  await table.getByRole('row',{name:/photo\.png/}).click();
  await shown(page.locator('.fx-preview img'));
  expect(await page.locator('.fx-preview img').evaluate(image=>(image as HTMLImageElement).naturalWidth)).toBe(1);
  await page.getByRole('button',{name:'숨김 파일 보기'}).click();
  await shown(table.getByRole('row',{name:/\.cache/}));
  await page.getByRole('button',{name:'폴더 크기 계산'}).click();
  await hasText(table.getByRole('row',{name:/Movies/}),'GB');
  expect(requests.find(request=>request.method==='POST'&&request.path==='/api/fs/scan')?.body).toMatchObject({path:fakeFsHome});
  await table.locator('tbody tr').filter({has:page.locator('.fx-name-text',{hasText:/^code$/})}).dblclick();
  await shown(table.getByRole('row',{name:/agentos-next/}));
  expect(errors).toEqual([]);
 },90_000);

 it('fits a 420px window without sideways scrolling',async()=>{
  for(const path of ['/disk','/files']){
   const {page}=await open(path,420);
   await page.locator(path==='/disk'?'.dx-row':'.fx-table tbody tr').first().waitFor({timeout:15_000});
   await page.waitForTimeout(400);
   expect(await sideways(page),path).toBe(false);
  }
 },90_000);
});
