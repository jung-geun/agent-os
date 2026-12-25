import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {colorSchemeStorageKey} from '../../apps/web/src/color-scheme.ts';
import {answer,uuid,workAuditAnswer} from './ui-window-audit-fixtures.ts';

/** Background work in the conversation and its side panel (agent-chat-work.tsx, agent-chat-work-panel.tsx), in Chrome on the audit fixtures. */
const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);

describe.skipIf(chrome===null)('background work: rows, reports and the side panel',()=>{
 let server:ViteDevServer|undefined,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:(process.env.TMPDIR??'/tmp')+'/work-vite',server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },180_000);
 afterAll(async()=>{await browser?.close();await server?.close();});

 async function open(width:number,theme:'light'|'dark'){
  const page=await browser.newPage({viewport:{width,height:900},locale:'ko-KR'}),posts:{path:string;body:Record<string,unknown>}[]=[],reply={status:202,text:'✅ 진행 중인 하위 에이전트에 전달했습니다.'};
  await page.addInitScript(([key,value])=>localStorage.setItem(key!,value!),[colorSchemeStorageKey,theme]);
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>/^\/(?:api|health)\//.test(url.pathname),async route=>{
   const request=route.request(),url=new URL(request.url());
   if((await request.headerValue('accept'))?.includes('text/event-stream')){await route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});return;}
   if(request.method()==='POST'&&/\/(?:child-message|background\/stop)$/.test(url.pathname)){
    posts.push({path:url.pathname,body:request.postDataJSON() as Record<string,unknown>});
    await route.fulfill({status:reply.status,contentType:'application/json',body:JSON.stringify(reply.status>=400?{error:{code:'conflict',message:'시험 거절'}}:url.pathname.endsWith('/stop')?{stopped:true}:{text:reply.text})});return;
   }
   const value=workAuditAnswer('GET',url.pathname)??answer('GET',url.pathname,url.searchParams);
   await route.fulfill({status:value?.status??(value?200:404),contentType:'application/json',body:JSON.stringify(value?.body??{})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${Math.min(width,1240)}&height=844${width<600?'&mobile=1':''}`);
  await page.locator('.chat-wake').first().waitFor({timeout:60_000});
  return {page,posts,reply};
 }
 const fits=(page:Page,selector:string)=>page.locator(selector).evaluateAll(nodes=>nodes.length>0&&nodes.every(node=>node.scrollWidth<=node.clientWidth+1));

 it.each([[390,'light'],[390,'dark'],[1500,'light'],[1500,'dark']] as const)('says why it woke, unfolds rows, and shows one sub-agent and one command beside the chat (%ipx, %s)',async(width,theme)=>{
  const {page,posts}=await open(width,theme);
  try{
   expect(await page.locator('html').getAttribute('data-color-scheme')).toBe(theme);
   // Why it went on; the notice itself is a report from somebody, never the owner's words and never raw.
   const woke=page.locator('.chat-wake').first();
   expect(await woke.locator('.chat-wake-line').innerText()).toContain('하위 에이전트가 끝나 다시 시작했습니다 · 통합 테스트 결과 분석');
   const report=woke.locator('.chat-report');
   expect(await report.locator('summary').innerText()).toMatch(/하위 에이전트의 보고[\s\S]*보낸 사람: 통합 테스트 결과 분석[\s\S]*더 보기/);
   expect(await report.getByText('마지막 줄까지 읽을 수 있어야 합니다.').isVisible()).toBe(false);
   await report.locator('summary').focus();await page.keyboard.press('Enter');
   expect(await report.locator('> p').innerText()).toContain('마지막 줄까지 읽을 수 있어야 합니다.');
   const log=page.getByRole('log');
   expect(await log.innerText()).not.toMatch(/\[AgentOS\]|tool-result/);
   expect(await log.innerText()).toContain('모니터에 새 출력이 있습니다 · monitor "tail -n0 -F build.log"');
   expect(await page.locator('.chat-wake img').count()).toBe(0);
   expect(await page.locator('.chat-live-meter').innerText()).toMatch(/^\d+(?:시간|분|초).* · 토큰 5\.2만개$/);
   // A row unfolds with the keyboard to what it does now.
   const row=page.locator('.chat-work-item',{hasText:'통합 테스트 결과 분석'}).first(),fold=row.locator('.chat-work-fold');
   await fold.focus();await page.keyboard.press('Enter');
   expect(await fold.getAttribute('aria-expanded')).toBe('true');expect(await row.locator('.chat-work-now').innerText()).toContain('하위 에이전트 실행 중');
   expect(await page.locator('.chat-work-item',{hasText:'monitor "tail'}).count()).toBe(1);
   expect(await fits(page,'.chat-message-body')).toBe(true);
   // The side panel: instruction, folded groups, totals, a message into the running sub-agent.
   await row.getByRole('button',{name:'통합 테스트 결과 분석 열기'}).click();
   const work=page.locator('.chat-work-view');await work.waitFor();
   expect(await work.locator('h3').evaluate(node=>node===document.activeElement)).toBe(true);
   expect(await work.locator('.chat-work-task').innerText()).toContain('느린 테스트 5개를 찾아');
   const group=work.locator('.chat-work-group',{hasText:'가져옴 페이지 3개'}),toggle=group.locator('> button');
   expect(await toggle.getAttribute('aria-expanded')).toBe('false');
   await toggle.focus();await page.keyboard.press('Enter');expect(await group.locator('ol > li').count()).toBe(3);
   expect(await work.locator('[data-total]').innerText()).toMatch(/^도구 호출 4회 · 토큰 15만개 · .+[초분시간]/);
   const box=work.getByLabel('이 에이전트에게 메시지 보내기');
   expect(await work.locator('.chat-work-send').innerText()).toContain('일하는 중입니다');
   await box.fill('업로드 테스트부터 고쳐 줘');await box.press('Enter');
   await work.locator('.chat-work-send [role="status"]').waitFor();
   expect(posts).toEqual([{path:'/api/native-agent/sessions/'+uuid(804)+'/child-message',body:{message:'업로드 테스트부터 고쳐 줘',idempotencyKey:expect.any(String)}}]);
   expect(await box.inputValue()).toBe('');
   expect(await fits(page,'.chat-work-view')).toBe(true);
   // Back to the list, then a command: its state and 멈추기.
   await work.getByRole('button',{name:'작업 목록으로'}).click();
   await page.getByRole('button',{name:'exec "npm test" 자세히'}).click();
   await work.getByRole('button',{name:'멈추기'}).click();
   await expect.poll(()=>posts.at(-1)).toEqual({path:'/api/native-agent/sessions/'+uuid(800)+'/background/stop',body:{runId:uuid(820),jobId:'j-aaaaaa'}});
   await work.getByRole('button',{name:'작업 목록으로'}).click();
   await page.getByRole('button',{name:'monitor "tail -n0 -F build.log" 자세히'}).click();
   expect(await work.innerText()).toMatch(/맞은 줄 12 · 전달 8 · 전달을 줄임[^\n]* · 필터 ERROR\|DONE/);
   expect(await work.locator('img').count()).toBe(0);expect(await fits(page,'.chat-work-view')).toBe(true);
  }finally{await page.close();}
 },120_000);

 it('says a finished sub-agent is finished and goes on with it; a refusal keeps the text and a retry keeps its key only when unanswered',async()=>{
  const {page,posts,reply}=await open(1500,'light');
  try{
   await page.locator('.chat-children-chip').first().click();
   await page.locator('details').evaluateAll(nodes=>nodes.forEach(node=>{(node as HTMLDetailsElement).open=true;}));
   await page.getByRole('button',{name:/한 일 보기·메시지 보내기$/}).last().click();
   const work=page.locator('.chat-work-view');await work.waitFor();
   expect(await work.innerText()).toContain('통합 테스트 42개가 모두 통과했습니다.');
   const send=work.locator('.chat-work-send');
   expect(await send.innerText()).toContain('이 에이전트는 끝났습니다. 메시지를 보내면 지금까지의 기록에서 이어서 일합니다.');
   const button=send.getByRole('button',{name:'이어서 시키기'}),box=work.getByLabel('이 에이전트에게 메시지 보내기');
   expect(await button.isDisabled()).toBe(true);
   reply.status=503;await box.fill('한 번 더 돌려 줘');await button.click();await send.getByRole('alert').waitFor();
   expect(await box.inputValue()).toBe('한 번 더 돌려 줘');
   reply.status=202;reply.text='이어서 시작했습니다.';await button.click();await send.getByRole('status').waitFor();
   expect(posts.map(post=>post.path)).toEqual([1,2].map(()=>'/api/native-agent/sessions/'+uuid(803)+'/child-message'));
   expect(posts[1]!.body.idempotencyKey).toBe(posts[0]!.body.idempotencyKey);
   expect(await send.getByRole('status').innerText()).toBe('이어서 시작했습니다.');
  }finally{await page.close();}
 },120_000);
});
