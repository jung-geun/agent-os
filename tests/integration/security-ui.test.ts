import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {exampleSecurityDetail,exampleSecurityList} from './security-ui-fixtures.ts';
import {answer} from './ui-window-audit-fixtures.ts';

/* 설정 › 보안 점검 in the browser, with the keyboard, from the narrowest to the widest window, light and dark. */
const root=fileURLToPath(new URL('../..',import.meta.url));let server:ViteDevServer,browser:Browser,base='';
beforeAll(async()=>{
 browser=await chromium.launch({channel:'chrome'}).catch(()=>chromium.launch());
 server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'tarsus-security-ui-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
 await server.listen();base=server.resolvedUrls!.local[0]!;
},120_000);
afterAll(async()=>{await browser?.close();await server?.close();});
async function open(width:number,reply:(method:string,path:string,body:unknown)=>unknown=()=>null,scheme:'light'|'dark'='light'):Promise<Page>{
 const page=await browser.newPage({viewport:{width:Math.max(width,400),height:900},colorScheme:scheme});
 await page.route(url=>url.pathname==='/audit.html',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><meta charset="utf-8"><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script>'}));
 await page.route(url=>url.pathname.startsWith('/api/'),route=>{
  const request=route.request(),url=new URL(request.url());
  const own=url.pathname.startsWith('/api/security-check')?reply(request.method(),url.pathname.slice('/api/security-check'.length),request.postDataJSON()):null;
  return route.fulfill({json:own??(url.pathname==='/api/owner/session'?{csrfToken:'fake'}:answer(request.method(),url.pathname,url.searchParams)?.body??{})});
 });
 await page.goto(base+'audit.html?path=/agent-settings/security-check&width='+width+'&height=880');
 await page.locator('.sec').waitFor({timeout:20_000}).catch(async error=>{throw new Error('화면: '+await page.locator('body').innerText(),{cause:error});});
 return page;
}
it('nothing is checked before a folder is picked; picking one says what leaves the computer',async()=>{
 const calls:unknown[]=[],page=await open(420,(method,path,body)=>{
  if(method==='POST'){calls.push([path,body]);return {id:exampleSecurityList().items[0]!.id};}
  return path===''?{...exampleSecurityList(),items:[],projects:[]}:exampleSecurityDetail();
 });
 try{
  await page.getByText('고른 대상이 없습니다').waitFor();expect(calls).toEqual([]);
  await page.getByRole('button',{name:'대상 추가'}).focus();await page.keyboard.press('Enter');
  await page.getByText('osv.dev로 보내').waitFor();await page.getByLabel('폴더 경로').fill('/home/example/app');await page.getByRole('checkbox',{name:/osv\.dev/}).uncheck();
  await page.getByRole('button',{name:'추가',exact:true}).press('Enter');
  await page.getByRole('heading',{name:/긴 이름을 가진/}).waitFor();expect(calls).toEqual([['/targets',{path:'/home/example/app',osv:false,github:true}]]);
 }finally{await page.close();}
},90_000);
it('a result by keyboard: what was not checked, evidence, accepting a risk, and back to where one was',async()=>{
 const calls:unknown[]=[],page=await open(420,(method,path,body)=>{if(method!=='GET'){calls.push([method,path,body]);return {};}return null;});
 try{
  const show=page.getByRole('button',{name:/긴 이름.*결과 보기/});await show.focus();await page.keyboard.press('Enter');
  const back=page.getByRole('button',{name:'← 목록'});await back.waitFor();expect(await back.evaluate(node=>node===document.activeElement)).toBe(true);
  // The back button is there while the result still loads.
  await expect.poll(()=>page.getByText('확인하지 못한 것 240개 · 안전하다는 뜻이 아닙니다').count()).toBe(1);
  const first=page.locator('.sec-item').first();await first.locator('summary').focus();await page.keyboard.press('Enter');
  await first.getByText('ref: ${{ github.event.pull_request.head.sha }}').waitFor();expect(await first.getByText('확인 안 됨').count()).toBe(1);
  await first.getByRole('button',{name:'위험 수용…'}).press('Enter');await page.keyboard.type('내부 저장소라 해당 없음');await page.keyboard.press('Enter');
  await expect.poll(()=>calls.length).toBe(1);expect(calls[0]).toMatchObject(['POST',expect.stringMatching(/^\/findings\/.+\/accept$/),{reason:'내부 저장소라 해당 없음',days:90}]);
  // A code review says how big it is before anything starts.
  await page.getByRole('button',{name:'예상 사용량 보기'}).press('Enter');await page.getByText(/예상 사용량 많음 \(약 350천 토큰\)/).waitFor();expect(calls).toHaveLength(1);
  await page.getByRole('button',{name:'검토 시작'}).press('Enter');await expect.poll(()=>calls.length).toBe(2);expect(calls[1]).toMatchObject(['POST',expect.stringMatching(/\/review$/),{}]);
  await page.getByRole('button',{name:/^고쳐짐 1$/}).click();await expect.poll(()=>page.locator('.sec-item').count()).toBe(1);
  await back.press('Enter');await show.waitFor();expect(await show.evaluate(node=>node===document.activeElement)).toBe(true);
 }finally{await page.close();}
},90_000);
it('a fix: says what happens first, shows the change and its tests, and opens the PR only on a click',async()=>{
 const calls:unknown[]=[],page=await open(420,(method,path,body)=>{if(method!=='GET'){calls.push([method,path,body]);return {};}return path.endsWith('/diff')?{diff:'+  "version": "1.0.5"',truncated:false}:path.endsWith('/advisory')?{text:'# 비공개'}:null;});
 try{
  await page.getByRole('button',{name:/긴 이름.*결과 보기/}).click();const item=(title:RegExp)=>page.locator('.sec-item').filter({hasText:title}).first();
  const workflow=item(/외부 PR의 코드를/);await workflow.locator('summary').press('Enter');await workflow.getByRole('button',{name:'고치기…'}).press('Enter');
  await workflow.getByText('병합하지 않습니다').waitFor();expect(calls).toEqual([]);const begin=workflow.getByRole('button',{name:'고치기 시작'});expect(await begin.evaluate(node=>node===document.activeElement)).toBe(true);
  await page.keyboard.press('Enter');await expect.poll(()=>calls.length).toBe(1);expect(calls[0]).toEqual(['POST',expect.stringMatching(/^\/findings\/.+\/fix$/),{}]);
  const ready=item(/^.*example-package 1\.0\.0: 예시 문제/);await ready.locator('summary').press('Enter');await expect.poll(()=>ready.getByText('테스트 통과').count()).toBe(1);
  await ready.getByRole('button',{name:'변경 보기'}).press('Enter');await ready.getByText('"version": "1.0.5"').waitFor();expect(calls).toHaveLength(1);
  await ready.getByRole('button',{name:'PR 만들기'}).press('Enter');await expect.poll(()=>calls.length).toBe(2);expect(calls[1]).toEqual(['POST',expect.stringMatching(/^\/fixes\/.+\/publish$/),{}]);
  await page.locator('details.sec-card').filter({hasText:'GitHub 보안 경고 읽기'}).locator('summary').press('Enter');await page.getByRole('checkbox',{name:/PR까지 만듭니다/}).press('Space');
  await expect.poll(()=>calls.length).toBe(3);expect(calls[2]).toEqual(['PUT',expect.stringMatching(/\/schedule$/),{enabled:true,autoFix:true}]);
 }finally{await page.close();}
},90_000);
it('never scrolls sideways from 320 to 1600px, light and dark, with everything open',async()=>{
 for(const [width,scheme] of [[320,'light'],[480,'dark'],[760,'light'],[1600,'dark']] as const){
  const page=await open(width,undefined,scheme);
  try{
   await page.getByRole('button',{name:/결과 보기/}).first().click();for(const item of await page.locator('.sec summary').all())await item.click();
   const wide=await page.locator('.sec').evaluate(node=>[node,...node.querySelectorAll('*')].filter(item=>item.scrollWidth>item.clientWidth+1&&getComputedStyle(item).display!=='inline'&&item.clientWidth>0).map(item=>item.className||item.tagName));
   expect(wide,width+' '+scheme).toEqual([]);
   if(process.env.TARSUS_SHOTS)await page.screenshot({path:join(process.env.TARSUS_SHOTS,'security-'+width+'-'+scheme+'.png')});
  }finally{await page.close();}
 }
},120_000);
