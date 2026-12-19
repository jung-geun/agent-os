import {describe,expect,it} from 'vitest';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {imageBudgetView,prunedImageText} from '../../apps/control/src/native-request-repair.ts';
import {parseModelRequest} from '../../apps/control/src/model-auth-validation.ts';

const picture=(bytes:number)=>({type:'image',data:'A'.repeat(bytes),mimeType:'image/png'});
const result=(id:string,bytes:number)=>({role:'toolResult',toolCallId:id,toolName:'browser',content:[{type:'text',text:'shot '+id},picture(bytes)],isError:false,timestamp:1});
const count=(messages:AgentMessage[])=>JSON.stringify(messages).split('"type":"image"').length-1;

describe('request image budget (owner, 2026-12-19: "JSON input is too large" after many screenshots)',()=>{
 it('keeps the newest images within the budget and replaces older ones with a note; the transcript itself is not changed',()=>{
  const transcript=Array.from({length:10},(_,i)=>result('t'+i,1_000_000)) as unknown as AgentMessage[];
  const before=JSON.stringify(transcript);
  const view=imageBudgetView(transcript,{bytes:3_500_000,count:40});
  expect(count(view)).toBe(3);
  // The three kept are the newest ones.
  expect(JSON.stringify(view.slice(-3))).not.toContain(prunedImageText);
  expect(JSON.stringify(view.slice(0,7)).split(prunedImageText).length-1).toBe(7);
  expect(JSON.stringify(transcript)).toBe(before);
 });
 it('leaves a conversation within the budget as it is (the same array)',()=>{
  const transcript=[result('a',1000),result('b',1000)] as unknown as AgentMessage[];
  expect(imageBudgetView(transcript)).toBe(transcript);
 });
 it('caps the count too',()=>{
  const transcript=Array.from({length:50},(_,i)=>result('c'+i,10)) as unknown as AgentMessage[];
  expect(count(imageBudgetView(transcript,{bytes:1e9,count:40}))).toBe(40);
 });
 it('a request past the cap is refused with what to do, not "JSON input is too large"',()=>{
  const messages=Array.from({length:20},(_,i)=>({role:'user',content:[{type:'image',data:'A'.repeat(1_000_000),mimeType:'image/png'}],timestamp:i}));
  try{parseModelRequest({context:{messages},options:{}},1000);expect.unreachable();}
  catch(error){expect((error as {code:string}).code).toBe('request_too_large');expect(String((error as Error).message)).toContain('/compact');}
 });
});
