import {fileURLToPath} from 'node:url';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {answer,replyAuditAnswer,uuid} from './ui-window-audit-fixtures.ts';

const root=fileURLToPath(new URL('../..',import.meta.url));
const chrome=await chromium.launch({channel:'chrome',headless:true}).catch(()=>process.env.UI_AUDIT_CHROMIUM==='1'?chromium.launch({headless:true}):null);
const sessionId=uuid(800),runId=uuid(820),path='/api/native-agent/sessions/'+sessionId;
const model='gemini-4-neon-low',reason='다른 대화 4개가 실행 중이라 차례를 기다립니다 (한도 4개).';
const at='2026-12-26T05:00:00.000Z';
const envelope=(seq:number,type:string,payload:Record<string,unknown>)=>({seq,sessionId,runId,parentRunId:null,role:'main',type,payload,at});

describe.skipIf(chrome===null)('tarsus: Antigravity live chat and conversation admission',()=>{
 let server:ViteDevServer|undefined,browser:Browser,base:string;
 beforeAll(async()=>{
  browser=chrome!;
  server=await createServer({root,configFile:false,logLevel:'error',cacheDir:(process.env.TMPDIR??'/tmp')+'/tarsus-agy-vite',server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
  await server.listen();base=server.resolvedUrls!.local[0]!.replace(/\/$/,'');
 },180_000);
 afterAll(async()=>{await browser?.close();await server?.close();});
 async function open(page:Page,queued:boolean){
  await page.addInitScript(({path})=>{
   const feed=new EventTarget(),real=window.EventSource;
   // Drive the app's actual EventSource listeners without a timed HTTP response or a process fixture on the browser.
   window.EventSource=class extends EventTarget{
    constructor(url:string){
     super();
     if(!url.startsWith(path+'/events?'))return new real(url);
     feed.addEventListener('native',event=>this.dispatchEvent(new MessageEvent('native',{data:(event as MessageEvent).data})));
     queueMicrotask(()=>this.dispatchEvent(new Event('ready')));
    }
    close(){}
   } as unknown as typeof EventSource;
   Object.assign(window,{tarsusAgyEmit:(data:unknown)=>feed.dispatchEvent(new MessageEvent('native',{data:JSON.stringify(data)}))});
  },{path});
  await page.route(base+'/audit.html*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script></body></html>'}));
  await page.route(url=>/^\/(?:api|health)\//.test(url.pathname),async route=>{
   if((await route.request().headerValue('accept'))?.includes('text/event-stream'))return route.fulfill({status:200,contentType:'text/event-stream',body:'retry: 600000\n\n'});
   const url=new URL(route.request().url());
   if(url.pathname===path){
    const {body}=replyAuditAnswer('GET',path)!;
    const detail=body as {session:object};
    const run={id:runId,sessionId,parentRunId:null,role:'main',prompt:'tarsus: 파일을 확인해 주세요.',state:queued?'queued':'running',finalText:null,errorCode:null,errorMessage:null,model,totalTokens:0,turns:0,createdAt:at,startedAt:queued?null:at,finishedAt:null,
     ...queued?{waitReason:reason,waitSetting:'agent.limits.concurrentMainRuns'}:{}};
    return route.fulfill({json:{session:detail.session,runs:[run],events:[],lastSeq:0,truncated:false}});
   }
   const value=answer('GET',url.pathname,url.searchParams);
   return route.fulfill({status:value?.status??(value?200:404),json:value?.body??{}});
  });
  await page.goto(`${base}/audit.html?path=%2Ftask-console&width=390&height=844&mobile=1`);
  await page.getByText('tarsus: 파일을 확인해 주세요.').waitFor({timeout:60_000});
 }
 const send=(page:Page,...events:ReturnType<typeof envelope>[])=>page.evaluate(events=>{
  const emit=(window as unknown as {tarsusAgyEmit:(event:unknown)=>void}).tarsusAgyEmit;
  events.forEach(emit);
 },events);

 it('tarsus-live: shows deltas, a running CLI tool, its result and only the authoritative final answer',async()=>{
  const page=await browser.newPage({viewport:{width:390,height:844},locale:'ko-KR'});
  try{
   await open(page,false);
   await send(page,envelope(1,'message.delta',{text:'tarsus: 파일을 읽는 중입니다.'}));
   await page.getByText('tarsus: 파일을 읽는 중입니다.').waitFor();
   const tool={toolCallId:'tarsus-read',name:'read_file',source:'antigravity-cli'};
   const usage={contextTokens:112,contextWindow:1_000_000,totalTokens:112,turns:1,reply:{provider:'antigravity-cli',model,name:'Gemini 4 Neon',turn:1,tokens:{input:40,cacheRead:60,output:12,reasoning:8}}};
   await send(page,envelope(2,'message.interim',{text:'tarsus: 파일을 읽는 중입니다.'}),envelope(3,'tool.start',{...tool,input:'{"Path":"tarsus-example.txt"}'}),envelope(4,'run.usage',{...usage,provisional:true}));
   const row=page.locator('.chat-tool').filter({hasText:'Antigravity CLI'});
   await row.filter({hasText:'실행 중'}).waitFor();
   expect(await row.innerText()).toContain('tarsus-example.txt');
   await page.getByText('추론 8',{exact:false}).first().waitFor();
   await send(page,envelope(5,'tool.result',{...tool,summary:'1 lines, 5 bytes',isError:false,durationMs:300}),envelope(6,'message.delta',{text:'tarsus: 임시 결론'}));
   await page.getByText('tarsus: 임시 결론').waitFor();
   await row.getByRole('button').click();
   await row.getByText('1 lines, 5 bytes').waitFor();
   await send(page,envelope(7,'run.usage',{...usage,totalTokens:130,reply:{...usage.reply,tokens:{...usage.reply.tokens,reasoning:9}}}),envelope(8,'message.final',{text:'tarsus: 확정 답변'}));
   await page.getByText('tarsus: 확정 답변').waitFor();
   expect(await page.getByText('tarsus: 확정 답변',{exact:true}).count()).toBe(1);
   expect(await page.getByText('tarsus: 임시 결론',{exact:true}).count()).toBe(0);
  }finally{await page.close();}
 },120_000);

 it('tarsus-queue: shows the wait reason and owner settings link only while queued',async()=>{
  const page=await browser.newPage({viewport:{width:390,height:844},locale:'ko-KR'});
  try{
   await open(page,true);
   const line=page.getByRole('status').filter({hasText:reason}),link=line.getByRole('link',{name:'동시 실행 한도 설정'});
   await line.waitFor();
   expect(await line.count()).toBe(1);
   expect(await link.getAttribute('href')).toBe('/agent-settings/agentos-settings#agent.limits');
   await send(page,envelope(1,'run.started',{model}));
   await line.waitFor({state:'detached'});
  }finally{await page.close();}
 },120_000);
});
