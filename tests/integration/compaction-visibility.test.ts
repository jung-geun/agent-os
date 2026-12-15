import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {createElement,Fragment} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {chromium,type Browser} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {isSideCommand,nativeCommands,parseNativeCommand,type NativeEvent} from '@agent-os/contracts/native-agent';
import {compactionLiveLine,compactionLogText,compactionResultText,shortTokens,type NativeCompactionEntry,type NativeCompactionRecord} from '@agent-os/contracts/native-compaction';
import {CompactionNotice} from '../../apps/web/src/agent-chat-compaction.tsx';
import {AgentMessage} from '../../apps/web/src/agent-chat-message.tsx';
import {composerRoute} from '../../apps/web/src/agent-chat-model.ts';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent} from '../../apps/web/src/task-console-model.ts';
import {applicationCommands,commandMessage} from '../../apps/control/src/discord-commands.ts';
import {renderHead,renderLive,RunFold} from '../../apps/control/src/discord-live.ts';

const record:NativeCompactionRecord={summarizedMessages:84,contextBefore:142_000,contextAfter:38_000,contextWindow:200_000,trigger:'auto',at:'2026-12-09T06:12:00.000Z',savedPercent:73.2,windowBefore:71,windowAfter:19,messagesBefore:96,messagesAfter:13,summaryChars:5400,summaryTokens:2100,summaryExcerpt:'사용자는 결제 API의 재시도 로직을 고치고 있다. 엔드포인트 /v2/charges, 키 PAY_TOKEN. 남은 일: 타임아웃 테스트.',model:'claude-haiku-5-5',modelName:'Haiku 5.5',inputTokens:61_000,outputTokens:2100,cacheReadTokens:0,cost:0.0715,durationMs:3100};

describe('compaction texts',()=>{
 it('says what happened and how much it saved, in the words the owner asked for',()=>{
  expect(compactionResultText(record)).toBe('압축 완료 · 142k → 38k 토큰 (−73%) · 메시지 84개 요약 · 요약 모델 Haiku 5.5 · 3.1초');
  expect(compactionLiveLine(record)).toBe('🗜 컨텍스트 압축 · 142k→38k (−73%)');
  expect([shortTokens(850),shortTokens(9_540),shortTokens(1_250_000)]).toEqual(['850','9.5k','1.3M']);
  const entries:NativeCompactionEntry[]=[{kind:'done',at:record.at!,record},{kind:'failed',at:'2026-12-09T07:00:00.000Z',failure:{reason:'요약 요청이 실패했습니다.',trigger:'auto'}},{kind:'done',at:'2026-12-09T08:00:00.000Z',record:{...record,trigger:'manual',contextBefore:60_000,contextAfter:20_000,savedPercent:undefined,cost:0.01,durationMs:900}}];
  const log=compactionLogText(entries,iso=>iso.slice(11,16));
  expect(log).toContain('**컨텍스트 압축 기록** — 2회 (자동 1 · 수동 1) · 실패 1회');
  expect(log).toContain('- 06:12 · 자동 · 142k → 38k (−73%) · 메시지 84개 · Haiku 5.5 · 3.1초 · 입력 61k · 출력 2.1k · $0.07');
  expect(log).toContain('- 07:00 · 자동 · ❌ 실패: 요약 요청이 실패했습니다.');
  expect(log).toContain('- 08:00 · 수동 · 60k → 20k (−67%)');
  expect(log).toContain('합계: 줄인 컨텍스트 144k 토큰 · 요약한 메시지 168개 · 요약 요청 126k 토큰 · 4초 · $0.08');
 });
});

describe('/compact is a command everywhere',()=>{
 it('is registered with Discord with a free-text value, and only its log is answered beside the conversation',()=>{
  expect(nativeCommands.map(item=>item.name)).toContain('compact');
  const registered=applicationCommands().find(item=>item.name==='compact');
  expect(registered).toMatchObject({type:1,name:'compact',options:[{type:3,name:'value',required:false}]});
  expect(commandMessage({id:'1234567',token:'t',type:2,channel_id:'7654321',data:{name:'compact',options:[{name:'value',type:3,value:'log'}]}})).toBe('/compact log');
  for(const message of ['/compact log','/compact history','/compact 기록'])expect(isSideCommand(parseNativeCommand(message)!),message).toBe(true);
  for(const message of ['/compact','/compact API 세부 사항을 남겨'])expect(isSideCommand(parseNativeCommand(message)!),message).toBe(false);
  expect(composerRoute('/compact log')).toBe('side');
  expect(composerRoute('/compact')).toBe('command');
 });
});

describe('Discord live view',()=>{
 it('shows a line when the run compacts its context, and keeps it in the finished head',()=>{
  const runId=randomUUID(),fold=new RunFold(runId,'main');
  const event=(seq:number,type:NativeEvent['type'],payload:Record<string,unknown>):NativeEvent=>({seq,sessionId:randomUUID(),runId,parentRunId:null,role:'main',type,payload,at:'2026-12-09T06:12:00.000Z'});
  fold.apply(event(1,'run.started',{model:'m'}));
  fold.apply(event(2,'run.compacted',record));
  expect(renderLive(fold)).toContain('🗜 컨텍스트 압축 · 142k→38k (−73%)');
  fold.apply(event(3,'run.compaction_failed',{reason:'컨텍스트 요약 요청이 실패했습니다.',trigger:'manual'}));
  expect(renderLive(fold)).toContain('🗜 컨텍스트 압축 실패 (수동) · 컨텍스트 요약 요청이 실패했습니다.');
  fold.apply(event(4,'run.finished',{state:'succeeded',totalTokens:1,turns:1}));
  expect(renderHead(fold)).toContain('컨텍스트 압축 실패');
  // An old record (four counts only) still gives the line.
  const old=new RunFold(runId,'main');old.apply(event(5,'run.compacted',{summarizedMessages:3,contextBefore:92_000,contextAfter:31_000,contextWindow:200_000}));
  expect(renderLive(old)).toContain('🗜 컨텍스트 압축 · 92k→31k (−66%)');
 });
});

const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',main='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',at='2026-12-09T06:10:00.000Z';
/** A finished run whose timeline has work, then the compaction notice, then the answer: as the conversation shows it. */
function conversation(){
 const events=[
  {type:'run.started',payload:{model:'m'}},
  {type:'tool.start',payload:{toolCallId:'a',name:'exec',input:{command:'ls'}}},
  {type:'tool.result',payload:{toolCallId:'a',name:'exec',isError:false,durationMs:12,summary:'ok'}},
  {type:'run.compacted',payload:record},
  {type:'run.compaction_failed',payload:{reason:'컨텍스트 요약 요청이 실패했습니다: provider overloaded, please retry after a while with a smaller request',trigger:'auto',at:'2026-12-09T06:20:00.000Z'}},
  {type:'message.final',payload:{text:'끝났습니다.'}},
  {type:'run.finished',payload:{state:'succeeded',totalTokens:10,turns:2}},
 ].map((item,index)=>ConsoleEvent.parse({seq:index+1,sessionId:session,runId:main,parentRunId:null,role:'main',at,...item}));
 const start=consoleHistoryReducer(null,{type:'snapshot',detail:{session:{id:session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at,updatedAt:at},runs:[{id:main,sessionId:session,parentRunId:null,role:'main',prompt:'지시',state:'running',finalText:null,errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:0,createdAt:at,startedAt:at,finishedAt:null,attachments:[]}],events:[],lastSeq:0,truncated:false}});
 const history=events.reduce((state,event)=>consoleHistoryReducer(state,{type:'event',event}),start);
 return buildRunTree(history!)[0]!;
}
const noop=()=>undefined;

describe('web conversation notice',()=>{
 it('shows the compaction where it happened, between the work and the answer, with an expandable excerpt',()=>{
  const view=conversation();
  const html=renderToStaticMarkup(createElement(AgentMessage,{view,nowMs:Date.parse(at),onCancel:noop,onOpenSession:noop,onOpenSources:noop}));
  const work=html.indexOf('작업 내역'),notice=html.indexOf('컨텍스트 압축 (자동)'),answer=html.indexOf('끝났습니다.');
  expect(work).toBeGreaterThan(-1);
  expect(notice).toBeGreaterThan(work);
  expect(answer).toBeGreaterThan(notice);
  const single=renderToStaticMarkup(createElement(CompactionNotice,{step:view.timeline.find(step=>step.kind==='compaction')! as never}));
  expect(single).toContain('142k → 38k 토큰 (−73%)');
  expect(single).toContain('메시지 84개 요약');
  expect(single).toMatch(/<time dateTime="2026-12-09T06:12:00.000Z">(오전|오후) \d{1,2}:\d{2}<\/time>/);
  expect(single).toContain('<summary>요약 보기</summary>');
  expect(single).toContain('결제 API의 재시도 로직');
  expect(single).toContain('요약 모델 Haiku 5.5 · 3.1초');
  expect(html).toContain('컨텍스트 압축 실패 (자동)');
 });
});

// The real component with the real stylesheets in Chrome: every text at least 4.5:1, and nothing wider than a 420px window.
const chrome=await chromium.launch({channel:'chrome',headless:true}).then(browser=>browser,()=>null);
describe.skipIf(chrome===null)('compaction notice in a real browser',()=>{
 let browser:Browser,css:string;
 beforeAll(async()=>{
  browser=chrome!;
  const files=['style.css','layout.css','desktop.css','agent-chat.css','agent-chat-compaction.css'];
  css=(await Promise.all(files.map(file=>readFile(new URL('../../apps/web/src/'+file,import.meta.url),'utf8')))).join('\n');
 });
 afterAll(async()=>{await browser?.close();});

 it('is readable (4.5:1) with its excerpt open and fits a 420px window',async()=>{
  const view=conversation();
  const body=renderToStaticMarkup(createElement(Fragment,null,createElement(AgentMessage,{view,nowMs:Date.parse(at),onCancel:noop,onOpenSession:noop,onOpenSources:noop})));
  const tab=await browser.newPage({viewport:{width:420,height:900}});
  await tab.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style><div class="agent-chat"><section class="chat-main"><div class="chat-scroll">${body}</div></section></div>`);
  await tab.evaluate(()=>{for(const details of document.querySelectorAll('.chat-compaction details'))(details as HTMLDetailsElement).open=true;});
  const result=await tab.evaluate(()=>{
   const rgba=(value:string)=>{const parts=value.match(/[\d.]+/g)!.map(Number);return {r:parts[0]!,g:parts[1]!,b:parts[2]!,a:parts[3]??1};};
   const lum=({r,g,b}:{r:number;g:number;b:number})=>{const f=(c:number)=>{c/=255;return c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4;};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);};
   const background=(element:Element|null)=>{for(let node=element;node;node=node.parentElement){const color=rgba(getComputedStyle(node).backgroundColor);if(color.a>0.5)return color;}return {r:255,g:255,b:255,a:1};};
   const found:string[]=[];let checked=0;
   for(const root of document.querySelectorAll('.chat-compaction')){
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
     const text=node.textContent?.trim(),element=node.parentElement!;
     if(!text||element.getClientRects().length===0)continue;
     checked++;
     const style=getComputedStyle(element),fg=rgba(style.color),bg=background(element);
     const mix={r:fg.r*fg.a+bg.r*(1-fg.a),g:fg.g*fg.a+bg.g*(1-fg.a),b:fg.b*fg.a+bg.b*(1-fg.a)};
     const [a,b]=[lum(mix),lum(bg)].sort((x,y)=>y-x),ratio=(a!+0.05)/(b!+0.05);
     if(ratio<4.5)found.push(ratio.toFixed(2)+' '+text.slice(0,40));
    }
   }
   const wide=[...document.querySelectorAll('.chat-compaction, .chat-compaction *')].filter(element=>element.getBoundingClientRect().right>window.innerWidth+0.5).map(element=>element.tagName+'.'+element.className);
   return {found,checked,wide,scroll:document.documentElement.scrollWidth};
  });
  await tab.close();
  expect(result.checked).toBeGreaterThan(8);
  expect(result.found).toEqual([]);
  expect(result.wide).toEqual([]);
  expect(result.scroll).toBeLessThanOrEqual(420);
 });
});
