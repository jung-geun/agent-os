import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,type Browser} from 'playwright';
import {createServer,type ViteDevServer} from 'vite';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {pipelineFixture,pipelinePr,pipelineSession} from './dev-pipeline-fixtures.ts';

const root=fileURLToPath(new URL('../..',import.meta.url));
let browser:Browser,server:ViteDevServer,base:string;
beforeAll(async()=>{
 browser=await chromium.launch({channel:'chrome'}).catch(()=>chromium.launch());
 server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'tarsus-dev-pipeline-vite'),
  server:{host:'127.0.0.1',port:0,watch:null,hmr:false,fs:{allow:[root]}},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
 await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
},60_000);
afterAll(async()=>{await browser?.close();await server?.close();});
async function open(width:number,{denied=false,mobile=false}:{denied?:boolean;mobile?:boolean}={}){
 const page=await browser.newPage({viewport:{width,height:880},reducedMotion:'reduce',colorScheme:mobile?'dark':'light',hasTouch:mobile,timezoneId:'Asia/Seoul'});
 const requests:URLSearchParams[]=[],forks:{method:string;body:unknown}[]=[],errors:string[]=[],ticket=randomUUID();
 page.on('pageerror',error=>errors.push(error.message));
 await page.route(url=>url.pathname==='/audit.html',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></html>'}));
 await page.route('**/api/**',route=>{
  const url=new URL(route.request().url());
  if(url.pathname==='/api/me')return route.fulfill({json:{id:'owner'}});
  if(url.pathname==='/api/owner/session')return route.fulfill({json:{csrfToken:'test'}});
  const point=/^\/api\/dev-pipeline\/events\/(decision|pr.merged)\/fork$/.exec(url.pathname)?.[1];
  if(point){
   const method=route.request().method(),body=route.request().postDataJSON();forks.push({method,body});
   if(method==='POST')return route.fulfill({json:{sessionId:pipelineSession,runs:1,messages:1,git:null,gitWarning:null,gitFailed:false}});
   return route.fulfill({json:{eventId:point,at:'2026-01-20T00:00:00Z',notRestored:['보낸 메시지·배포·외부 효과는 되돌리지 않습니다.'],
    point:point==='decision'?{ready:true,sessionId:pipelineSession,runs:1,git:null,gitReason:'대화만 분기합니다.',token:ticket}:
      {ready:false,reason:'원본 대화가 삭제되었습니다.'}}});
  }
  if(url.pathname!=='/api/dev-pipeline')return route.fulfill({status:404,json:{}});
  requests.push(url.searchParams);
  if(denied)return route.fulfill({status:403,json:{error:{message:'no access'}}});
  return route.fulfill({json:pipelineFixture(url.searchParams)});
 });
 await page.goto(base+`/audit.html?path=/dev-pipeline&width=${width}&height=880${mobile?'&mobile=1':''}`);
 return {page,requests,forks,errors,ticket};
}

it('uses real horizontal spacing, opens a decision with attribution and filters by repo, PR, agent and period',async()=>{
 const {page,requests,errors}=await open(1120);
 try{
  const points=page.locator('.dev-pipeline-line i');await points.last().waitFor();
  const boxes=await points.evaluateAll(items=>items.map(item=>item.getBoundingClientRect().left));
  expect(boxes[6]!-boxes[5]!).toBeGreaterThan(5*(boxes[5]!-boxes[4]!));
  const decision=page.getByRole('button',{name:/결정$/});await decision.focus();await page.keyboard.press('Enter');
  const shown=page.getByRole('list',{name:'선택한 이벤트'});
  await shown.getByText('주체: 사용자 · release-manager · 관리자 · discord').waitFor();
  await shown.getByText('선택지: 스테이징에서 검증 · 검증하지 않음').waitFor();
  await shown.getByRole('link',{name:'대화 열기'}).click();
  expect(await page.evaluate(()=>(window as unknown as {__openedApps:string[][]}).__openedApps)).toContainEqual(['task-console','/task-console?session='+pipelineSession]);
  await page.getByRole('button',{name:/PR 열림$/}).click();
  const pr=shown.getByRole('link',{name:'PR #76 열기'});expect(await pr.getAttribute('href')).toBe(pipelinePr);expect(await pr.getAttribute('rel')).toBe('noopener noreferrer');
  await page.getByRole('button',{name:'일',exact:true}).click();
  await expect.poll(()=>+new Date(requests.at(-1)?.get('until')??0)-+new Date(requests.at(-1)?.get('since')??0)).toBe(86_400_000);
  await page.getByRole('button',{name:'이전',exact:true}).click();
  const form=page.getByRole('form',{name:'개발 타임라인 필터'});
  await form.getByLabel('저장소').fill('example');await form.getByLabel('에이전트 또는 모델').fill('tarsus');await form.getByLabel('PR 번호').fill('999');
  await form.getByRole('button',{name:'필터 적용'}).click();await page.getByText('조건에 맞는 이벤트가 없습니다.').waitFor();
  expect(Object.fromEntries(requests.at(-1)!)).toMatchObject({repo:'example',agent:'tarsus',pr:'999'});
  await form.getByRole('button',{name:'필터 초기화'}).click();await points.last().waitFor();
  expect(errors).toEqual([]);
 }finally{await page.close();}
},50_000);

it('uses a vertical axis on a touch viewport and shows grouped events and their unknown attribution',async()=>{
 const {page,errors}=await open(390,{mobile:true});
 try{
  const line=page.locator('.dev-pipeline-line');await line.waitFor();const box=await line.boundingBox();
  expect(box!.height).toBeGreaterThan(250);expect(box!.width).toBeLessThan(3);
  await page.getByRole('button',{name:/이벤트 2개/}).nth(1).tap();
  const shown=page.getByRole('list',{name:'선택한 이벤트'});await shown.getByText('충돌 해소 확인').waitFor();
  expect(await shown.getByText('알 수 없음',{exact:false}).count()).toBe(2);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);
  expect(errors).toEqual([]);
 }finally{await page.close();}
},45_000);

it('distinguishes denied access from an empty period',async()=>{
 const {page}=await open(760,{denied:true});
 try{await page.getByRole('alert').filter({hasText:'볼 권한이 없습니다'}).waitFor();expect(await page.getByRole('form').count()).toBe(0);}
 finally{await page.close();}
},30_000);

it('tarsus: previews before creating, supports cancel, and explains a refused point',async()=>{
 const {page,forks,errors,ticket}=await open(1120);
 try{
  await page.getByRole('button',{name:/결정$/}).click();
  await page.getByRole('button',{name:'이 지점으로 가기'}).click();
  await page.getByText('보낸 메시지·배포·외부 효과는 되돌리지 않습니다.').waitFor();
  expect(forks.map(item=>item.method)).toEqual(['GET']);
  await page.getByRole('button',{name:'취소',exact:true}).click();
  expect(forks.map(item=>item.method)).toEqual(['GET']);
  await page.getByRole('button',{name:'이 지점으로 가기'}).click();
  await page.getByRole('button',{name:'확인하고 새 분기 만들기'}).click();
  await page.getByRole('link',{name:'새 대화 열기'}).waitFor();
  expect(forks.map(item=>item.method)).toEqual(['GET','GET','POST']);
  expect(forks[2]?.body).toEqual({confirm:true,token:ticket});
  await page.getByRole('button',{name:/병합$/}).click();
  await page.getByText('주체: 알 수 없음').waitFor();
  await page.getByText('선택: PR 병합').waitFor();
  await page.getByRole('button',{name:'이 지점으로 가기'}).click();
  await page.getByText(/원본 대화가 삭제되었습니다/).waitFor();
  expect(await page.getByRole('button',{name:'확인하고 새 분기 만들기'}).count()).toBe(0);
  expect(errors).toEqual([]);
 }finally{await page.close();}
},50_000);
