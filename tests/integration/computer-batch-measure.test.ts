import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {describe,expect,it} from 'vitest';
import type {AgentBrowserAction} from '@agent-os/contracts/browser';
import type {VzInputRequest} from '../../packages/contracts/src/vz-sandbox.ts';
import {browserTool,type NativeToolContext} from '../../apps/control/src/native-agent-tools.ts';
import {guestInputAction,type GuestDisplay} from '../../apps/control/src/computer-guest.ts';
import {makePng} from './png-fixture.ts';

/*
 * Same task, old protocol against new: fill a five-step form (name, email, phone, consent, submit) and confirm the result.
 * A fake model decides nothing clever: it makes the calls each protocol needs (before: one action per call and a separate
 * screenshot to see it; after: the result carries the screen, and a batch carries the steps). Its latency is a fixed sleep; the
 * screen is a fake whose actions and captures take fixed times. The tools are the real ones (browserTool, guestInputAction).
 * COMPUTER_BATCH_REPORT=<file> writes the table as Markdown.
 */
const modelMs=150,actionMs=40,captureMs=60,projectedModelMs=4000;

class Meter {
 calls=0;images=0;started=Date.now();
 async model(){this.calls++;await delay(modelMs);}
 count(content:{type:string}[]){this.images+=content.filter(block=>block.type==='image').length;}
 result(){const ms=Date.now()-this.started,tools=ms-this.calls*modelMs;return {modelCalls:this.calls,images:this.images,ms,toolMs:tools,projectedS:+((this.calls*projectedModelMs+tools)/1000).toFixed(1)};}
}
const form=[{ref:'e3',text:'김민지'},{ref:'e4',text:'minji@example.com'},{ref:'e5',text:'010-1234-5678'}];

function fakePage(){
 let version=0;
 const browser:NonNullable<NativeToolContext['browser']>=async (input:AgentBrowserAction)=>{
  if(input.action==='screenshot'){await delay(captureMs);return {image:{mimeType:'image/png',data:makePng(320,200,()=>[version*40%256,90,90,255]).toString('base64'),width:320,height:200}};}
  await delay(actionMs);
  if(input.action==='snapshot')return {snapshot:'[e3] textbox "이름"\n[e4] textbox "이메일"\n[e5] textbox "전화"\n[e6] checkbox "동의"\n[e9] button "제출"'};
  version++;return {action:input.action,outcome:'dispatched'};
 };
 return browser;
}
function fakeGuest(){
 let version=0;
 const display:GuestDisplay<object>={
  input:async(_id,_body:VzInputRequest)=>{await delay(actionMs);version++;return {delivered:true};},
  screenshot:async()=>{await delay(captureMs);return {mimeType:'image/png',data:makePng(320,200,()=>[version*40%256,10,10,255]).toString('base64')};},
  controlMode:async()=>'agent',
 };
 return display;
}
const guestSteps:VzInputRequest['input'][]=[{kind:'click',x:400,y:200},{kind:'type',text:'김민지'},{kind:'key',key:'tab'},{kind:'type',text:'minji@example.com'},{kind:'click',x:400,y:520}];

describe('computer batch: model calls and time for the same task',()=>{
 it('needs far fewer model calls and less time than one action per call',async()=>{
  const rows:{target:string;protocol:string;modelCalls:number;images:number;ms:number;toolMs:number;projectedS:number}[]=[];

  // Native browser (ref-based), before: one step per call, then a screenshot to confirm.
  {
   const meter=new Meter(),tool=browserTool({scope:'host',root:'/tmp',protectedRoots:[],audit:async()=>{},browser:fakePage()});
   const calls:Record<string,unknown>[]=[{action:'snapshot'},...form.map(field=>({action:'fill',...field})),{action:'check',ref:'e6'},{action:'click',ref:'e9'},{action:'screenshot'}];
   for(const args of calls){await meter.model();meter.count((await tool.execute(randomUUID(),args)).content);}
   await meter.model();rows.push({target:'browser (native)',protocol:'before: 1 action/call + screenshot',...meter.result()});
  }
  // Native browser, after: snapshot, one batch that returns the screen.
  {
   const meter=new Meter(),tool=browserTool({scope:'host',root:'/tmp',protectedRoots:[],audit:async()=>{},browser:fakePage()});
   await meter.model();meter.count((await tool.execute(randomUUID(),{action:'snapshot'})).content);
   await meter.model();meter.count((await tool.execute(randomUUID(),{action:'batch',actions:[...form.map(field=>({action:'fill',...field})),{action:'check',ref:'e6'},{action:'click',ref:'e9'}]})).content);
   await meter.model();rows.push({target:'browser (native)',protocol:'after: batch',...meter.result()});
  }
  // Guest computer (coordinates), before: input returned only {delivered:true}, so every step needed a screenshot call.
  {
   const meter=new Meter(),display=fakeGuest(),id=randomUUID(),leaseId=randomUUID();
   await meter.model();await display.screenshot(id,leaseId,{});meter.images++;
   for(const input of guestSteps){await meter.model();await display.input(id,{leaseId,input},{});await meter.model();await display.screenshot(id,leaseId,{});meter.images++;}
   await meter.model();rows.push({target:'guest VM/Linux',protocol:'before: input, then screenshot',...meter.result()});
  }
  // Guest, after (no batch): each input returns the settled screen.
  {
   const meter=new Meter(),display=fakeGuest(),id=randomUUID(),leaseId=randomUUID();
   await meter.model();await display.screenshot(id,leaseId,{});meter.images++;
   for(const input of guestSteps){await meter.model();const result=await guestInputAction(display,{id,leaseId,input},{});if(result.screen?.image)meter.images++;}
   await meter.model();rows.push({target:'guest VM/Linux',protocol:'after: input with screen',...meter.result()});
  }
  // Guest, after: one batch.
  {
   const meter=new Meter(),display=fakeGuest(),id=randomUUID(),leaseId=randomUUID();
   await meter.model();await display.screenshot(id,leaseId,{});meter.images++;
   await meter.model();const result=await guestInputAction(display,{id,leaseId,actions:guestSteps},{});if(result.screen?.image)meter.images++;
   expect(result).toMatchObject({completed:5,total:5,stopped:null});
   await meter.model();rows.push({target:'guest VM/Linux',protocol:'after: batch',...meter.result()});
  }

  const table=['| 대상 | 방식 | 모델 호출 | 이미지 | 실측 ms | 도구 ms | 추정 초(모델 '+projectedModelMs/1000+'s/호출) |','|---|---|---|---|---|---|---|',
   ...rows.map(row=>`| ${row.target} | ${row.protocol} | ${row.modelCalls} | ${row.images} | ${row.ms} | ${row.toolMs} | ${row.projectedS} |`)].join('\n');
  console.log('\n'+table+'\n(가짜 모델 '+modelMs+'ms/호출, 가짜 화면 동작 '+actionMs+'ms·캡처 '+captureMs+'ms, 속도 normal)');
  if(process.env.COMPUTER_BATCH_REPORT)await writeFile(process.env.COMPUTER_BATCH_REPORT,table+'\n');

  const [browserBefore,browserAfter,guestBefore,guestSingle,guestBatch]=rows;
  expect(browserBefore!.modelCalls).toBe(8);expect(browserAfter!.modelCalls).toBe(3);
  expect(guestBefore!.modelCalls).toBe(12);expect(guestSingle!.modelCalls).toBe(7);expect(guestBatch!.modelCalls).toBe(3);
  expect(browserAfter!.ms).toBeLessThan(browserBefore!.ms);expect(guestBatch!.ms).toBeLessThan(guestBefore!.ms);
  expect(guestBatch!.images).toBeLessThan(guestBefore!.images);
 },60000);
});
