import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {approvalQuestion} from '../../apps/control/src/automation-approval.ts';
import type {NativeQueuedQuestion} from '@agent-os/contracts/native-agent';
import {draftAnswer,draftItem,draftReady,emptyDraft,resultSummary,sameAnswerFits,waitingCount} from '../../apps/web/src/agent-chat-questions-model.ts';
import {Markdown} from '../../apps/web/src/agent-chat-message.tsx';
import {OpenQuestionsContext} from '../../apps/web/src/agent-chat-questions.tsx';
import {answer} from './ui-window-audit-fixtures.ts';

const queued=(patch:Partial<NativeQueuedQuestion>&Pick<NativeQueuedQuestion,'question'>):NativeQueuedQuestion=>({askId:'q-000001',sessionId:'3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',sessionTitle:'대화',subAgent:null,runId:'abcd1234',kind:'question',askedAt:'2026-12-09T09:00:00.000Z',batchable:true,...patch});

describe('question queue model',()=>{
 it('shows the waiting line in the web as a link to the queue, with the channel wording gone',()=>{
  const text='정리했습니다.\n\n⏳ 답을 기다리는 질문 5개 — 웹 질문함이나 위 카드에서 답하세요';
  const html=renderToStaticMarkup(createElement(OpenQuestionsContext.Provider,{value:()=>undefined},createElement(Markdown,{text})));
  expect(html).toContain('⏳ 답을 기다리는 질문 5개');
  expect(html).toMatch(/<button[^>]*>질문함 열기<\/button>/);
  expect(html).not.toContain('위 카드에서 답하세요');
  // A sub-session has no queue: the same words, no button.
  const plain=renderToStaticMarkup(createElement(Markdown,{text}));
  expect(plain).toContain('질문함 열기');expect(plain).not.toContain('<button');
 });
 it('reads the waiting line the final answer ends with',()=>{
  expect(waitingCount('⏳ 답을 기다리는 질문 3개 — 웹 질문함이나 위 카드에서 답하세요')).toBe(3);
  expect(waitingCount('⏳ 답을 기다리는 질문 3개: "긴 질문"')).toBeNull();
  expect(waitingCount('그냥 문장')).toBeNull();
 });
 it('composes an answer from the chosen options and the typed text',()=>{
  const item=queued({question:{question:'어디로?',kind:'multi',options:[{label:'A'},{label:'B'},{label:'C'}],allowOther:true}});
  expect(draftReady(item,emptyDraft)).toBe(false);
  const draft={...emptyDraft,chosen:['C','A'],other:' 직접 '};
  expect(draftAnswer(item,draft)).toBe('A, C, 직접');
  expect(draftItem(item,draft)).toEqual({askId:'q-000001',answer:'A, C, 직접'});
  const survey=queued({kind:'form',question:{question:'설문',kind:'survey',fields:[{label:'가'},{label:'나'}]}});
  expect(draftReady(survey,{...emptyDraft,values:['x','']})).toBe(false);
  expect(draftItem(survey,{...emptyDraft,values:['x','y']})).toEqual({askId:'q-000001',values:['x','y']});
 });
 it('sends the same answer only where it fits, never to cards or surveys',()=>{
  const choice=queued({question:{question:'q',kind:'single',options:[{label:'예'},{label:'아니오'}]}}),text=queued({question:{question:'q',kind:'text'}});
  const card=queued({kind:'card',question:{question:'[안전 확인 a1b2c3] x',kind:'single',options:[{label:'한 번 허용'},{label:'거절'}]}});
  expect(sameAnswerFits(choice,'예')).toBe(true);expect(sameAnswerFits(choice,'모르겠음')).toBe(false);
  expect(sameAnswerFits(text,'아무거나')).toBe(true);expect(sameAnswerFits(card,'한 번 허용')).toBe(false);
  expect(sameAnswerFits(text,'  ')).toBe(false);
 });
 it('summarizes a batch in one line',()=>{
  expect(resultSummary('답함',[{ok:true},{ok:true},{ok:false,message:'이미 닫힌 질문입니다.'}],1)).toBe('답함 2개 · 실패 1개 (이미 닫힌 질문입니다.) · 건너뜀 1개(이 답이 맞지 않음)');
 });
});

const root=fileURLToPath(new URL('../..',import.meta.url));
let server:ViteDevServer|undefined;
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
describe.skipIf(chrome===null)('질문함 in the real chat',()=>{
 let browser:Browser,base:string,cacheDir:string|undefined;
 beforeAll(async()=>{
  browser=chrome!;
  // Another checkout's Vite server must not replace optimized dependencies while these pages are loading.
  cacheDir=await mkdtemp(join(tmpdir(),'ao-questions-'));
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir,
   server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },120_000);
 afterAll(async()=>{await browser?.close();await server?.close();if(cacheDir)await rm(cacheDir,{recursive:true,force:true});});

 const mcpId='ad5b07da-d883-4ea9-a370-221fea547477',planId='ad5b07da-d883-4ea9-a370-221fea547478',fixtureSession='b72dea03-140c-423f-8869-61d794adbeb6';
 const automationRows=(['enable','delete','change'] as const).map((operation,index)=>{
  const id=`a-${String(index+1).repeat(14)}`;
  return queued({askId:id,sessionId:fixtureSession,kind:'card',question:approvalQuestion({id,automationId:'ad5b07da-d883-4ea9-a370-221fea547479',name:`예약 작업 ${index+1}`,operation,ownerOnly:true,hash:String(index+1).repeat(64),expiresAt:'2099-12-31T00:00:00Z',details:`실행 정의 ${index+1}: 백업 기록 확인`,next:[],perDay:1})});
 });
 const extraTool=queued({askId:'q-a00006',sessionId:fixtureSession,kind:'card',question:{question:'[안전 확인 b2c3d4] 로그를 읽을까요?',kind:'single',options:[{label:'한 번 허용'},{label:'거절'}],call:{tool:'exec',input:'cat release.log'}}});
 type Post={path:string;body:{items:{askId:string;answer?:string}[]}};
 // A fresh list per test: a test that timed out goes on in the background, and what it still sends must not reach the next one.
 let posts:Post[]=[],externalPosts:{path:string;body:unknown}[]=[];
 beforeEach(()=>{posts=[];externalPosts=[];});
 async function open(width:number,mode:'light'|'dark'='light',withAsk=false,mixedInbox:boolean|'automation'=false):Promise<Page>{
  const sent=posts,sentOutside=externalPosts;
  const page=await browser.newPage({viewport:{width:1680,height:1000},deviceScaleFactor:1,locale:'ko-KR',timezoneId:'Asia/Seoul'});
  await page.clock.setFixedTime(new Date('2026-12-09T09:30:00.000Z'));
  await page.addInitScript(()=>localStorage.setItem('agentos.chat.side','closed'));
  const gone=new Set<string>();
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
   const request=route.request(),url=new URL(request.url());
   if(mixedInbox){
    const mcpPath='/api/mcp/approvals/'+mcpId+'/decision',planPath=`/api/native-agent/sessions/${fixtureSession}/neon/plan/run`;
    const result=(body:unknown)=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
    if(request.method()==='POST'&&(url.pathname===mcpPath||url.pathname===planPath)){
     sentOutside.push({path:url.pathname,body:request.postDataJSON()});return result({});
    }
    if(url.pathname==='/api/mcp/approvals')return result({items:sentOutside.some(row=>row.path===mcpPath)?[]:[{
     id:mcpId,runId:'run',sessionId:fixtureSession,server:'docs',tool:'read',args:'{"path":"release.md"}',requestedAt:'2026-12-09T09:24:00.000Z',expiresAt:'2026-12-09T10:00:00.000Z',origin:{kind:'owner'},status:'pending',decision:null,
    }],recent:[]});
    if(url.pathname==='/api/native-agent/dashboard/plans')return result({items:sentOutside.some(row=>row.path===planPath)?[]:[{
     sessionId:fixtureSession,title:'릴리스 준비',card:{id:planId,revision:2,state:'ready',goal:'릴리스 계획',draft:null,reason:null,startedAt:'2026-12-09T09:20:00.000Z',durationMs:6400,tokens:1800,
      plan:{assumptions:[],risks:[],nodes:[{id:'validate',title:'배포 목록 검증',task:'배포 목록을 읽고 검증합니다.',role:'task',dependsOn:[],check:'목록 검증 완료'}]}},
    }]});
   }
   if(request.method()==='POST'&&url.pathname.startsWith('/api/native-agent/questions/')){
    const body=JSON.parse(request.postData()??'{}') as {items:{askId:string;answer?:string}[]};
    sent.push({path:url.pathname,body});
    for(const item of body.items)gone.add(item.askId);
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({results:body.items.map(item=>({askId:item.askId,ok:true,status:200}))})});
   }
   if(request.method()==='POST'&&url.pathname.endsWith('/questions/close')){
    const body=JSON.parse(request.postData()??'{}') as {askIds?:string[]};
    sent.push({path:url.pathname,body:{items:(body.askIds??[]).map(askId=>({askId}))}});
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({results:(body.askIds??[]).map(askId=>({askId,ok:true,status:200}))})});
   }
   if(request.method()!=='GET')return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({runId:'3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',state:'running',position:0})});
   if((await request.headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const reply=answer('GET',url.pathname,url.searchParams);
   // The open conversation's run also asked an ask_user question that still waits (its card has 닫기).
   const detail=reply?.body as {events?:{seq:number;runId:string;sessionId:string;payload:Record<string,unknown>}[];lastSeq?:number}|undefined;
   if(withAsk&&detail?.events?.some(event=>event.payload.toolCallId==='t1')){
    const first=detail.events.find(event=>event.payload.toolCallId==='t1')!,question={question:'배포 대상은 어디로 할까요?',kind:'single',options:[{label:'스테이징'},{label:'운영'}]};
    const at='2026-12-09T09:29:00.000Z',event=(seq:number,type:string,payload:Record<string,unknown>)=>({...first,seq,type,payload,at});
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...detail,lastSeq:Math.max(detail.lastSeq??0,63),events:[...detail.events,event(60,'tool.start',{toolCallId:'qa1',name:'ask_user',input:question}),event(61,'run.question',{askId:'q-live01',state:'asked',toolCallId:'qa1',ask:question}),event(62,'tool.result',{toolCallId:'qa1',name:'ask_user',isError:false,durationMs:5,summary:'Question q-live01 is shown to the owner; your run goes on.'})]})});
   }
   if(reply&&url.pathname==='/api/native-agent/questions'){const body=reply.body as {questions:{askId:string}[]};return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...body,questions:[...body.questions,...(mixedInbox==='automation'?[extraTool,...automationRows]:[])].filter(item=>!gone.has(item.askId))})});}
   return route.fulfill({status:reply?200:404,contentType:'application/json',body:JSON.stringify(reply?reply.body:{error:{code:'unmocked',message:'없음'}})});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=${width}&height=820`);
  await page.waitForSelector('.chat-turn .chat-agent',{timeout:20_000});
  if(mode==='dark')await page.evaluate(()=>document.documentElement.setAttribute('data-color-scheme','dark'));
  await page.waitForTimeout(200);
  return page;
 }
 const panel=(page:Page)=>page.locator('#chat-side-panel');
 const lum=(css:string)=>{const [r,g,b]=(css.match(/[\d.]+/g)??['0','0','0']).slice(0,3).map(Number).map(v=>{const c=v/255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;});return 0.2126*r!+0.7152*g!+0.0722*b!;};
 const contrast=(fg:string,bg:string)=>(Math.max(lum(fg),lum(bg))+0.05)/(Math.min(lum(fg),lum(bg))+0.05);
 /** The background a node shows: its own, or the nearest ancestor's that is not transparent. */
 const shownBackground=(page:Page,selector:string)=>page.locator(selector).first().evaluate(node=>{let at:Element|null=node;while(at){const bg=getComputedStyle(at).backgroundColor;if(bg&&bg!=='transparent'&&!/rgba\(0, 0, 0, 0\)/.test(bg))return bg;at=at.parentElement;}return 'rgb(255, 255, 255)';});
 const shots=process.env.QC_SHOTS??'/tmp/qc-shots';

 it.each(['light','dark'] as const)('a waiting question card in the conversation has a small 닫기 that closes it by its id (%s)',async mode=>{
  const page=await open(1200,mode,true);
  const card=page.locator('form.chat-ask',{hasText:'배포 대상은 어디로 할까요?'});
  await card.waitFor({timeout:8000});
  const button=card.getByRole('button',{name:'답하지 않고 닫기'});
  expect(await button.isVisible()).toBe(true);
  // Apart from the options: below them, smaller than an option button.
  const [option,close]=[(await card.locator('.chat-ask-option').first().boundingBox())!,(await button.boundingBox())!];
  expect(close.y).toBeGreaterThan(option.y);
  expect(close.height).toBeLessThan(option.height);
  const [fg,bg]=[await button.evaluate(node=>getComputedStyle(node).color),await shownBackground(page,'form.chat-ask:has(.chat-ask-close)')];
  expect(contrast(fg,bg),mode).toBeGreaterThanOrEqual(4.5);
  const [cardFg,cardBg]=await card.evaluate(node=>[getComputedStyle(node.querySelector('legend')!).color,getComputedStyle(node).backgroundColor]);
  expect(contrast(cardFg!,cardBg!),mode+' card').toBeGreaterThanOrEqual(4.5);
  if(mode==='dark')expect(lum(cardBg!)).toBeLessThan(0.05);
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({path:shots+'/card-close-'+mode+'-1200.png'});
  await button.click();
  await expect.poll(()=>posts.length).toBe(1);
  expect(posts[0]!.path).toMatch(/^\/api\/native-agent\/sessions\/[0-9a-f-]+\/questions\/close$/);
  expect(posts[0]!.body.items).toEqual([{askId:'q-live01'}]);
  await page.close();
 },30_000);

 it.each([1200,420])('the whole 질문함 is dark on a dark host, the panel around the rows too (%ipx), with this conversation’s 모두 닫기',async width=>{
  for(const mode of ['light','dark'] as const){
   posts.length=0;
   const page=await open(width,mode);
   await page.locator('.chat-questions-chip').click();
   await page.locator('.chat-question-item').first().waitFor();
   await page.waitForTimeout(150);
   await page.screenshot({path:shots+'/questions-'+mode+'-'+width+'.png'});
   if(mode==='dark'){
    for(const selector of ['#chat-side-panel','#chat-side-panel .chat-side-top','.chat-questions-scope button:not([aria-pressed="true"])','.chat-questions-bar','.chat-question-item','.chat-questions .chat-q-btn','.chat-questions input[type="text"]'])
     expect(lum(await shownBackground(page,selector)),selector).toBeLessThan(0.05);
    const [titleFg,panelBg]=await panel(page).evaluate(node=>[getComputedStyle(node.querySelector('.chat-side-title')!).color,getComputedStyle(node).backgroundColor]);
    expect(contrast(titleFg!,panelBg!)).toBeGreaterThanOrEqual(4.5);
   }
   const all=panel(page).getByRole('button',{name:/^이 대화의 열린 질문 \d+개 모두 닫기$/});
   expect(await all.isVisible()).toBe(true);
   const [fg,bg]=[await all.evaluate(node=>getComputedStyle(node).color),await shownBackground(page,'.chat-questions-close-all')];
   expect(contrast(fg,bg),mode).toBeGreaterThanOrEqual(4.5);
   await all.click();
   await expect.poll(()=>posts.length).toBe(1);
   expect(posts[0]!.path).toMatch(/\/questions\/close$/);
   expect(posts[0]!.body.items).toEqual([]);
   await page.close();
  }
 },40_000);

 it('chip with the count opens the panel; selecting rows and pressing 닫기 closes them in one request',async()=>{
  const page=await open(1200);
  const chip=page.locator('.chat-questions-chip');
  await chip.waitFor({timeout:8000});
  expect(await chip.innerText()).toMatch(/질문\s*4/);
  expect(await chip.getAttribute('aria-label')).toContain('4개');
  await chip.click();
  await expect.poll(()=>panel(page).getAttribute('data-view')).toBe('questions');
  expect((await panel(page).locator('.chat-side-title').innerText()).replace(/\s+/g,'')).toBe('질문함');
  const rows=panel(page).locator('.chat-question-item');
  expect(await rows.count()).toBe(4);
  // Kind badges and the source line (conversation · sub-agent · run id).
  expect(await panel(page).locator('.chat-question-badge').allInnerTexts()).toEqual(['질문','질문','확인 카드','설문·투표']);
  expect(await rows.nth(2).locator('.chat-question-source').innerText()).toContain('하위 에이전트 「라이브러리 창 디자인 점검」');
  // One line each until it is unfolded: the long question shows whole, the card its call.
  const long=rows.nth(1).locator('.chat-question-line');
  expect(await long.getAttribute('aria-expanded')).toBe('false');
  await long.focus();await page.keyboard.press('Enter');
  expect(await long.getAttribute('aria-expanded')).toBe('true');
  expect(await rows.nth(1).locator('.chat-question-full').innerText()).toContain('저장 공간 증가량도 함께');
  await rows.nth(2).locator('.chat-question-line').click();
  expect(await rows.nth(2).locator('.chat-question-call pre').innerText()).toBe('pnpm test --maxWorkers=2');
  // Nothing is selected yet: batch buttons are off.
  const bar=panel(page).getByRole('toolbar',{name:'선택한 질문 처리'});
  expect(await bar.getByRole('button',{name:/^닫기/}).isDisabled()).toBe(true);
  expect(await bar.getByRole('button',{name:/^한 번 허용/}).isDisabled()).toBe(true);
  await rows.nth(0).getByRole('checkbox').check();
  await rows.nth(2).getByRole('checkbox').check();
  expect(await bar.getByRole('button',{name:'한 번 허용 1'}).isEnabled()).toBe(true);
  await bar.getByRole('button',{name:'닫기 2'}).click();
  await expect.poll(()=>posts.length).toBe(1);
  expect(posts[0]!.path).toBe('/api/native-agent/questions/dismiss');
  expect(posts[0]!.body.items.map(item=>item.askId)).toEqual(['q-a00001','q-a00003']);
  await expect.poll(()=>rows.count()).toBe(2);
  expect(await panel(page).locator('[role="status"]').innerText()).toBe('닫음 2개');
  await expect.poll(()=>page.locator('.chat-questions-chip b').innerText()).toBe('2');
  await page.close();
 });

 it('allows a card once in a batch, sends one answer to the selected, and switches the scope to every conversation',async()=>{
  const page=await open(1200);
  await page.locator('.chat-questions-chip').click();
  const rows=panel(page).locator('.chat-question-item');
  await rows.first().waitFor();
  await panel(page).getByRole('button',{name:'모든 대화'}).click();
  await expect.poll(()=>rows.count()).toBe(5);
  expect(await panel(page).getByRole('button',{name:'모든 대화'}).getAttribute('aria-pressed')).toBe('true');
  await panel(page).getByLabel('전체 선택').check();
  const bar=panel(page).getByRole('toolbar',{name:'선택한 질문 처리'});
  await bar.getByRole('button',{name:'한 번 허용 1'}).click();
  const review=panel(page).getByRole('region',{name:'일괄 허용 확인'});
  expect(await review.innerText()).toContain('pnpm test --maxWorkers=2');
  expect(posts).toHaveLength(0);
  await review.getByRole('button',{name:'확인 후 허용'}).click();
  await expect.poll(()=>posts.length).toBe(1);
  expect(posts[0]!.body.items).toEqual([{askId:'q-a00003',answer:'한 번 허용'}]);
  await expect.poll(()=>rows.count()).toBe(4);
  // Select the rest: "운영" fits the choice question only (the text one takes any text, the multi one an option).
  await panel(page).getByLabel('전체 선택').check();
  await bar.getByLabel('선택한 질문에 보낼 같은 답').fill('운영');
  await bar.getByRole('button',{name:'같은 답 보내기 2'}).click();
  await expect.poll(()=>posts.length).toBe(2);
  expect(posts[1]!.body.items.map(item=>item.askId)).toEqual(['q-a00001','q-a00002']);
  expect(await panel(page).locator('[role="status"]').innerText()).toContain('건너뜀 2개');
  await page.close();
 });

 it.each(['light','dark'] as const)('shows the dashboard at 390px in %s and confirms before running selected cards',async scheme=>{
  const page=await open(390,scheme);
  try{
   const opener=page.locator('.chat-dashboard-button');
   if(!await opener.isVisible())await page.getByRole('button',{name:'세션 목록',exact:true}).first().click();
   await opener.focus();await page.keyboard.press('Enter');
   const dashboard=page.getByRole('region',{name:'에이전트 대시보드'});
   const usage=dashboard.getByRole('article',{name:'사용량',exact:true});
   await usage.getByRole('button',{name:'Anthropic',exact:true}).click();
   await usage.getByRole('button',{name:'Claude Sonnet',exact:true}).waitFor();
   await usage.getByRole('button',{name:'7일',exact:true}).click();
   await usage.getByRole('button',{name:'도구',exact:true}).click();
   await usage.getByRole('region',{name:'도구 사용량 표'}).waitFor();
   expect(await usage.getByRole('region',{name:'도구 사용량 표'}).innerText()).toContain('권한 거절');
   const inbox=dashboard.getByRole('article',{name:'승인·질문 대기'});
   const card=inbox.locator('li[data-kind=card]');await card.waitFor();
   expect(await card.getByRole('checkbox').isChecked()).toBe(false);
   await card.getByRole('checkbox').check();
   await inbox.getByRole('toolbar').getByRole('button',{name:'한 번 허용 1'}).click();
   const review=inbox.getByRole('region',{name:'일괄 허용 확인'});
   expect(await review.innerText()).toContain('pnpm test --maxWorkers=2');
   expect(posts).toHaveLength(0);
   await review.getByRole('button',{name:'확인 후 허용'}).click();
   await expect.poll(()=>posts.length).toBe(1);
   await expect.poll(()=>card.count()).toBe(0);
   const overflow=await dashboard.evaluate(node=>{
    if(node.scrollWidth<=node.clientWidth+1)return [];
    const edge=node.getBoundingClientRect().right;
    return [...node.querySelectorAll('*')].filter(el=>!el.closest('.dash-table-scroll')&&el.getBoundingClientRect().right>edge+1).slice(0,15).map(el=>[el.tagName,el.className,el.textContent?.slice(0,50),el.getBoundingClientRect().right-edge]);
   });
   expect(overflow).toEqual([]);
   expect(await dashboard.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  }finally{await page.close();}
 },30_000);

 it('reviews a tool, MCP request and plan together, then uses their existing endpoints',async()=>{
  const page=await open(1200,'light',false,true);
  try{
   await page.locator('.chat-dashboard-button').click();
   const inbox=page.getByRole('article',{name:'승인·질문 대기'});
   const mcp=inbox.locator('li.chat-question-item').filter({hasText:'MCP 도구 승인'}),plan=inbox.locator('li.chat-question-item').filter({hasText:'Neon의 계획'}),tool=inbox.locator('li[data-kind=card]');
   await mcp.waitFor();await plan.waitFor();await tool.waitFor();
   await inbox.getByLabel('종류').selectOption('mcp');
   expect(await plan.count()).toBe(0);expect(await tool.count()).toBe(0);
   await inbox.getByLabel('종류').selectOption('');
   for(const row of [tool,mcp,plan]){expect(await row.getByRole('checkbox').isChecked()).toBe(false);await row.getByRole('checkbox').check();}
   await inbox.getByRole('toolbar').getByRole('button',{name:'한 번 허용 3'}).click();
   const review=inbox.getByRole('region',{name:'일괄 허용 확인'}),summary=await review.innerText();
   for(const text of ['pnpm test --maxWorkers=2','release.md','요청자 웹 콘솔','배포 목록 검증','할 일: 배포 목록을 읽고 검증합니다.','확인: 목록 검증 완료'])expect(summary).toContain(text);
   expect(posts).toHaveLength(0);expect(externalPosts).toHaveLength(0);
   await review.getByRole('button',{name:'확인 후 허용'}).click();
   await expect.poll(()=>externalPosts.length).toBe(2);
   expect(posts).toEqual([{path:'/api/native-agent/questions/answer',body:{items:[{askId:'q-a00003',answer:'한 번 허용'}]}}]);
   expect(externalPosts).toEqual([{path:`/api/mcp/approvals/${mcpId}/decision`,body:{decision:'approve-once'}},{path:`/api/native-agent/sessions/${fixtureSession}/neon/plan/run`,body:{planId,revision:2}}]);
   await expect.poll(()=>inbox.locator('li[data-kind=card],.mcp-approval,.neon-card').count()).toBe(0);
  }finally{await page.close();}
 },30_000);

 it('keeps tool, question, MCP and automation decisions separate in a mixed selection',async()=>{
  const page=await open(1200,'dark',false,'automation');
  try{
   await page.locator('.chat-dashboard-button').click();
   const inbox=page.getByRole('article',{name:'승인·질문 대기'}),bar=inbox.getByRole('toolbar');
   const tool1=inbox.getByRole('checkbox',{name:/웹에서 읽은 내용/}),tool2=inbox.getByRole('checkbox',{name:/로그를 읽을까요/});
   const question=inbox.getByRole('checkbox',{name:/배포 대상은 어디로/});
   const mcp=inbox.locator('li.chat-question-item').filter({hasText:'MCP 도구 승인'}).getByRole('checkbox');
   const automation=inbox.locator('li.chat-question-item').filter({has:page.locator('.automation-approval-card')});
   const schedule=(index:number)=>automation.nth(index).getByRole('checkbox');
   await expect.poll(()=>automation.count()).toBe(3);
   await inbox.getByLabel('질문 일괄 선택').check();
   expect(await question.isChecked()).toBe(true);
   for(const box of [tool1,tool2,mcp,schedule(0),schedule(1),schedule(2)])expect(await box.isChecked()).toBe(false);
   for(const box of [tool1,tool2,mcp,schedule(0),schedule(1),schedule(2)])await box.check();
   await bar.getByRole('button',{name:'한 번 허용 3'}).click();
   const ordinaryReview=inbox.getByRole('region',{name:'일괄 허용 확인'}),summary=await ordinaryReview.innerText();
   for(const text of ['pnpm test --maxWorkers=2','cat release.log','release.md'])expect(summary).toContain(text);
   for(const text of ['배포 대상은 어디로','실행 정의'])expect(summary).not.toContain(text);
   expect(posts).toEqual([]);expect(externalPosts).toEqual([]);
   await ordinaryReview.getByRole('button',{name:'확인 후 허용'}).click();
   await expect.poll(()=>externalPosts.length).toBe(1);
   expect(posts).toEqual([{path:'/api/native-agent/questions/answer',body:{items:[{askId:'q-a00003',answer:'한 번 허용'},{askId:'q-a00006',answer:'한 번 허용'}]}}]);
   expect(externalPosts).toEqual([{path:`/api/mcp/approvals/${mcpId}/decision`,body:{decision:'approve-once'}}]);
   expect(await automation.count()).toBe(3);
   await question.check();await schedule(0).check();
   await bar.getByRole('button',{name:'닫기 1',exact:true}).click();
   await schedule(0).check();
   await expect.poll(()=>posts.length).toBe(2);
   expect(posts[1]).toEqual({path:'/api/native-agent/questions/dismiss',body:{items:[{askId:'q-a00001'}]}});
   // Picked while the request ran: it stays picked once the request is done.
   await expect.poll(()=>question.count()).toBe(0);
   expect(await schedule(0).isChecked()).toBe(true);
   await inbox.getByLabel('종류').selectOption('automation');
   expect(await inbox.locator('li.chat-question-item').count()).toBe(3);
   expect(await bar.getByRole('button',{name:'닫기',exact:true}).isDisabled()).toBe(true);
   await schedule(0).check();await schedule(1).check();
   await bar.getByRole('button',{name:'선택한 자동화 2개 승인'}).click();
   const scheduleReview=inbox.getByRole('region',{name:'자동화 일괄 결정 확인'}),definition=await scheduleReview.innerText();
   for(const text of ['실행 정의 1','실행 정의 2'])expect(definition).toContain(text);
   expect(definition).not.toContain('실행 정의 3');
   expect(posts).toHaveLength(2);
   // A check made after review opened cannot add a new definition to the confirmed set.
   await schedule(2).check();
   await scheduleReview.getByRole('button',{name:'확인 후 승인'}).click();
   await expect.poll(()=>posts.length).toBe(3);
   expect(posts[2]).toEqual({path:'/api/native-agent/questions/answer',body:{items:[{askId:automationRows[0]!.askId,answer:'켜기'},{askId:automationRows[1]!.askId,answer:'삭제'}]}});
   await expect.poll(()=>automation.count()).toBe(1);
   await schedule(0).check();
   const refuse=bar.getByRole('button',{name:'선택한 자동화 거절'}),reason=bar.getByLabel('선택한 자동화의 거절 이유');
   expect(await refuse.isDisabled()).toBe(true);
   await reason.fill('실행 시간 변경 필요');await refuse.click();
   expect(await scheduleReview.innerText()).toContain('실행 시간 변경 필요');
   expect(posts).toHaveLength(3);
   await scheduleReview.getByRole('button',{name:'확인 후 거절'}).click();
   await expect.poll(()=>posts.length).toBe(4);
   expect(posts[3]).toEqual({path:'/api/native-agent/questions/answer',body:{items:[{askId:automationRows[2]!.askId,answer:'거절: 실행 시간 변경 필요'}]}});
   await expect.poll(()=>automation.count()).toBe(0);
  }finally{await page.close();}
 },30_000);

 it.each([420,760,1200,1600])('fits at %ipx in light and dark: no sideways scroll, controls inside the panel, readable colours',async width=>{
  for(const mode of ['light','dark'] as const){
   const page=await open(width,mode);
   await page.locator('.chat-questions-chip').click();
   await page.locator('.chat-question-item').first().waitFor();
   for(const line of await page.locator('.chat-question-line').all())await line.click();
   await page.waitForTimeout(150);
   const side=(await panel(page).boundingBox())!;
   expect(await panel(page).locator('.chat-panel-body').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
   for(const control of await panel(page).locator('.chat-q-btn,.chat-question-item,input').all()){const rect=await control.boundingBox();if(rect)expect(rect.x+rect.width).toBeLessThanOrEqual(side.x+side.width+0.5);}
   // Text and background of a row differ enough (WCAG contrast ≥ 4.5 for the question line).
   const [fg,bg]=await panel(page).locator('.chat-question-item').first().evaluate(row=>{const line=row.querySelector('.chat-question-line')!;return [getComputedStyle(line).color,getComputedStyle(row).backgroundColor];});
   const lum=(css:string)=>{const [r,g,b]=(css.match(/[\d.]+/g)??['0','0','0']).slice(0,3).map(Number).map(v=>{const c=v/255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;});return 0.2126*r!+0.7152*g!+0.0722*b!;};
   const ratio=(Math.max(lum(fg!),lum(bg!))+0.05)/(Math.min(lum(fg!),lum(bg!))+0.05);
   expect(ratio,mode+' '+width).toBeGreaterThanOrEqual(4.5);
   await page.close();
  }
 },30_000);
});
