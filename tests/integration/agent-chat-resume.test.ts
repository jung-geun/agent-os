import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type {NativeRun} from '@agent-os/contracts/native-agent';
import {isResumable,looksLikeSessionId} from '@agent-os/contracts/native-resume';
import {AgentMessage} from '../../apps/web/src/agent-chat-message.tsx';
import {TasksPanel} from '../../apps/web/src/agent-chat-task-panel.tsx';
import {ResumeControl} from '../../apps/web/src/agent-chat-resume.tsx';
import {isAgentWork,resumableRunId} from '../../apps/web/src/agent-chat-resume-model.ts';
import {subAgentViews} from '../../apps/web/src/agent-chat-tasks.ts';
import {composerRoute,sideTag} from '../../apps/web/src/agent-chat-model.ts';
import type {RunView} from '../../apps/web/src/task-console-model.ts';
import {answer,auditWindows,uuid} from './ui-window-audit-fixtures.ts';

const at=(minute:number)=>new Date(Date.UTC(2026,11,10,9,minute)).toISOString();
const run=(id:string,patch:Partial<NativeRun>={}):NativeRun=>({id,sessionId:'main',parentRunId:null,role:'main',prompt:'작업 '+id,state:'succeeded',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:at(0),startedAt:at(0),finishedAt:at(5),attachments:[],...patch});
const view=(row:NativeRun,patch:Partial<RunView>={}):RunView=>({run:row,timeline:[],streaming:'',children:[],...patch});
const html=(element:Parameters<typeof renderToStaticMarkup>[0])=>renderToStaticMarkup(element);
const message=(item:RunView,resumable:boolean)=>html(createElement(AgentMessage,{view:item,nowMs:Date.parse(at(30)),onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined,resumable}));

describe('이어서 진행 in the web chat',()=>{
 it('offers it on the newest run of a session when it ended interrupted, failed or cancelled and nothing works now',()=>{
  expect(['failed','interrupted','cancelled'].every(state=>isResumable(state as NativeRun['state']))).toBe(true);
  expect(isResumable('succeeded')).toBe(false);
  const failed=view(run('a',{state:'failed',errorMessage:'Provider returned an error',createdAt:at(1)}));
  expect(resumableRunId([view(run('old')),failed])).toBe('a');
  expect(resumableRunId([failed,view(run('b',{createdAt:at(2)}))])).toBeNull();
  // A run at work (or waiting) comes first.
  expect(resumableRunId([failed,view(run('q',{state:'queued',finishedAt:null,createdAt:at(2)}))])).toBeNull();
  // A command answer or a resumed sub-agent's notice after it is not the agent's work: the failed run still offers it.
  const command=view(run('c',{prompt:'/model gpt-6',createdAt:at(3)})),notice=view(run('n',{prompt:'',finalText:'↩️ 이어서 실행한 하위 에이전트',createdAt:at(4)}));
  expect([command,notice].some(isAgentWork)).toBe(false);
  expect(resumableRunId([failed,command,notice])).toBe('a');
  // In a sub-session the sub-agent's own runs are the roots.
  expect(resumableRunId([view(run('child',{role:'task',parentRunId:'gone',sessionId:'sub',state:'interrupted'}))])).toBe('child');
 });

 it('shows the button with a note toggle next to the failure, only where offered',()=>{
  const failed=view(run('a',{state:'failed',errorCode:'service_unavailable',errorMessage:'Provider returned an error'}));
  const shown=message(failed,true);
  expect(shown).toContain('Provider returned an error');
  expect(shown).toContain('이어서 진행');
  expect(shown).toMatch(/<button type="button"[^>]*aria-expanded="false"[^>]*>메모 추가<\/button>/);
  expect(shown).toContain('aria-label="이 대화 이어서 진행"');
  expect(message(failed,false)).not.toContain('이어서 진행');
  const suspended=message(view(run('u',{state:'interrupted',errorCode:'upgrade_suspended',errorMessage:'AgentOS 업그레이드로 잠시 멈췄습니다. 재시작 뒤 이어서 진행합니다.'})),true);
  expect(suspended.indexOf('AgentOS 업그레이드로 잠시 멈췄습니다')).toBeLessThan(suspended.indexOf('chat-resume-button'));
  expect(message(view(run('x',{state:'cancelled'})),true)).toContain('chat-resume-button');
 });

 it('puts it under each ended sub-agent card in 태스크 (failed, interrupted, cancelled), never inside the card button',()=>{
  const child=(id:string,state:NativeRun['state'],minute=0)=>view(run(id,{role:'task',parentRunId:'main',sessionId:'s-'+id,state,createdAt:at(minute),finishedAt:state==='running'?null:at(minute+5)}));
  const main=view(run('main'),{children:[child('ok','succeeded'),child('bad','failed'),child('cut','interrupted'),child('stop','cancelled'),child('live','running')]});
  const panel=html(createElement(TasksPanel,{views:subAgentViews([main]),titleOf:item=>'제목 '+item.run.id,nowMs:Date.parse(at(30)),onOpen:()=>undefined}));
  expect(panel.match(/chat-resume-button/g)).toHaveLength(3);
  for(const id of ['bad','cut','stop'])expect(panel).toContain('aria-label="하위 에이전트 제목 '+id+' 이어서 진행"');
  // No button nested in a button.
  expect(panel).not.toMatch(/<button[^>]*class="chat-task"(?:(?!<\/button>).)*<button/s);
 });

 it('shows a resumed sub-agent as one task by its newest run',()=>{
  const first=view(run('first',{role:'task',parentRunId:'main',sessionId:'sub',state:'failed',createdAt:at(1)}));
  const again=view(run('again',{role:'task',parentRunId:'main',sessionId:'sub',state:'running',finishedAt:null,createdAt:at(9)}));
  const other=view(run('other',{role:'task',parentRunId:'main',sessionId:'sub2',state:'succeeded',createdAt:at(2)}));
  expect(subAgentViews([view(run('main'),{children:[first,other,again]})]).map(item=>item.run.id)).toEqual(['other','again']);
 });

 it('the control renders its buttons without a query client (as in the task panel)',()=>{
  const markup=html(createElement(ResumeControl,{sessionId:'11111111-1111-4111-8111-111111111111',runId:'r',subject:'하위 에이전트 X'}));
  expect(markup).toContain('aria-label="하위 에이전트 X 이어서 진행"');
  expect(markup).not.toContain('role="alert"');
 });

 it('/resume from the composer is answered beside the conversation; an id still picks a channel session',()=>{
  expect(composerRoute('/continue')).toBe('side');
  expect(composerRoute('/continue ab12cd34')).toBe('side');
  expect(sideTag('continue')).toBe('always');
  expect(composerRoute('/resume')).toBe('side');
  expect(composerRoute('/resume 테스트만 다시 돌려')).toBe('side');
  expect(sideTag('resume')).toBe('always');
  expect(looksLikeSessionId('ab12cd34')).toBe(true);
  expect(looksLikeSessionId('테스트만')).toBe(false);
  expect(looksLikeSessionId('11111111-1111-4111-8111-111111111111')).toBe(true);
 });
});

// The real chat in Chrome (audit fixtures): the conversation 라이브러리 창 디자인 점검 ended on a provider error, sub-agent 5 failed.
const root=fileURLToPath(new URL('../..',import.meta.url));
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
describe.skipIf(chrome===null)('이어서 진행 in the real chat',()=>{
 let browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'agentos-ui-audit-vite'),
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();});
 async function open(width:number,posted:{path:string;body:Record<string,unknown>}[]):Promise<Page>{
  const page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const resume=/^\/api\/native-agent\/sessions\/([^/]+)\/resume$/.exec(url.pathname);
   if(resume&&request.method()==='POST'){
    posted.push({path:url.pathname,body:request.postDataJSON() as Record<string,unknown>});
    // Answered slowly, so the progress line can be seen.
    await new Promise(resolve=>setTimeout(resolve,300));
    return route.fulfill({status:202,contentType:'application/json',body:JSON.stringify({runId:uuid(990),sessionId:resume[1],state:'queued',created:true,kind:resume[1]===uuid(802)?'main':'child',attached:false,text:'↩️ 이전 실행(실패(Provider returned an error))을 이어서 진행합니다.'})});
   }
   const reply=request.method()==='GET'?answer('GET',url.pathname,url.searchParams):null;
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820`);
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  return page;
 }

 it('continues a failed conversation from the keyboard, with a note, and says so inline (420px)',async()=>{
  const posted:{path:string;body:Record<string,unknown>}[]=[];
  const page=await open(420,posted);
  await auditWindows.find(spec=>spec.id==='task-console-resume')!.prepare!(page);
  const control=page.locator('.chat-timeline-resume .chat-resume');
  expect(await page.locator('.chat-agent[data-state="failed"] .chat-failure').innerText()).toContain('Provider returned an error');
  // Fits the narrow window.
  const frame=(await page.locator('.chat-main').boundingBox())!,box=(await control.boundingBox())!;
  expect(box.x+box.width).toBeLessThanOrEqual(frame.x+frame.width+0.5);
  const toggle=control.getByRole('button',{name:'메모 추가'});
  await toggle.focus();await page.keyboard.press('Enter');
  expect(await toggle.getAttribute('aria-expanded')).toBe('true');
  expect(await page.evaluate(()=>document.activeElement?.tagName)).toBe('TEXTAREA');
  await page.keyboard.type('테스트만 다시 돌려');
  // Escape closes the note and gives the keyboard back to its button; the note is kept.
  await page.keyboard.press('Escape');
  expect(await control.locator('textarea').count()).toBe(0);
  expect(await page.evaluate(()=>document.activeElement?.textContent)).toBe('메모 추가');
  await page.keyboard.press('Enter');
  expect(await control.locator('textarea').inputValue()).toBe('테스트만 다시 돌려');
  await page.keyboard.press('Control+Enter');
  await control.getByRole('status').filter({hasText:'요청하는 중'}).waitFor({timeout:5000});
  await page.locator('.chat-resume-status[data-tone="ok"]').waitFor({timeout:5000});
  expect(await page.locator('.chat-resume-status[data-tone="ok"]').innerText()).toContain('이어서 진행합니다');
  expect(posted).toHaveLength(1);
  expect(posted[0]!.path).toBe('/api/native-agent/sessions/'+uuid(802)+'/resume');
  expect(posted[0]!.body).toMatchObject({note:'테스트만 다시 돌려',idempotencyKey:expect.any(String)});
  await page.close();
 },60_000);

 it('continues a failed sub-agent from its card in 태스크',async()=>{
  const posted:{path:string;body:Record<string,unknown>}[]=[];
  const page=await open(1200,posted);
  await page.getByRole('button',{name:/^태스크/}).click();
  const panel=page.locator('#chat-side-panel[data-view="tasks"]');
  await panel.locator('.chat-task').first().waitFor();
  // Only the failed sub-agent offers it; the running and the finished one do not.
  expect(await panel.locator('.chat-resume-button').count()).toBe(1);
  const item=panel.locator('.chat-task-item').filter({hasText:'마이그레이션 롤백 경로 조사'});
  expect(await item.locator('.chat-resume-button').count()).toBe(1);
  await item.getByRole('button',{name:'이어서 진행'}).click();
  await item.locator('.chat-resume-status[data-tone="ok"]').waitFor({timeout:5000});
  expect(posted.map(item=>item.path)).toEqual(['/api/native-agent/sessions/'+uuid(805)+'/resume']);
  expect(posted[0]!.body).toMatchObject({idempotencyKey:expect.any(String),expectedRunId:expect.any(String)});
  await page.close();
 },60_000);
});
