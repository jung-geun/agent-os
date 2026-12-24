import {describe,expect,it} from 'vitest';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {compactedView,estimateContext,messageTokens,planCut,summaryNote,transcriptText,type Compaction} from '../../apps/control/src/native-compaction.ts';

const system={role:'system',content:'prompt',timestamp:0} as unknown as AgentMessage;
const user=(text:string):AgentMessage=>({role:'user',content:[{type:'text',text}],timestamp:1});
const assistant=(text:string,input=0,calls:string[]=[]):AgentMessage=>({role:'assistant',content:[{type:'text',text},...calls.map(id=>({type:'toolCall',id,name:'exec',arguments:{command:'ls'}}))],usage:{input,output:0,cacheRead:0,cacheWrite:0,totalTokens:input},stopReason:calls.length?'toolUse':'stop',timestamp:1}) as unknown as AgentMessage;
const result=(id:string,text:string):AgentMessage=>({role:'toolResult',toolCallId:id,toolName:'exec',content:[{type:'text',text}],isError:false,timestamp:1}) as unknown as AgentMessage;
const text=(message:AgentMessage)=>(message as {content:{text?:string}[]}).content.map(block=>block.text??'').join('');

describe('context compaction planning',()=>{
 const window=10_000,filler='가'.repeat(3000);

 it('keeps the newest messages that fit and cuts at a message that is not a tool result',()=>{
  // 1 000 tokens each; about 2 000 tokens (a fifth of the window) are kept.
  const messages=[system,user(filler),assistant(filler,0,['a']),result('a',filler),assistant(filler),user('새 요청')];
  const cut=planCut(messages,null,window);
  expect(cut).not.toBeNull();
  expect(messages[cut!]!.role).not.toBe('toolResult');
  expect(messages.slice(cut!)).toContain(messages.at(-1));
  // A tool call is never separated from its result: both are summarized or both kept.
  const kept=messages.slice(cut!);
  expect(kept.some(message=>message.role==='toolResult')).toBe(kept.some(message=>message===messages[2]));
 });

 it('always keeps the newest message, however large, and finds nothing to summarize in a short conversation',()=>{
  expect(planCut([system,user(filler.repeat(10)),],null,window)).toBeNull();
  const messages=[system,user('시작'),assistant('답'),user(filler.repeat(10))];
  expect(planCut(messages,null,window)).toBe(3);
  expect(planCut([system,user('안녕')],null,window)).toBeNull();
 });

 it('continues after an earlier summary instead of summarizing it away again',()=>{
  const messages=[system,user(filler),assistant(filler),user(filler),assistant(filler),user('끝')],before:Compaction={upTo:3,at:6,summary:'앞 요약'};
  const cut=planCut(messages,before,window);
  expect(cut===null||cut>before.upTo).toBe(true);
 });
});

describe('compacted view',()=>{
 const compaction:Compaction={upTo:3,at:0,summary:'요약문'};

 it('puts the summary into the first kept user message and keeps the system message in front',()=>{
  const messages=[system,user('옛날'),assistant('옛 답'),user('지금'),assistant('지금 답')];
  const view=compactedView(messages,compaction);
  expect(view.map(message=>message.role)).toEqual(['system','user','assistant']);
  expect(text(view[1]!)).toBe(summaryNote('요약문')+'지금');
 });

 it('drops binding-sensitive Anthropic thinking from the old kept turns, not newly generated replies or tool results',()=>{
  const withThinking={...assistant('Called a tool',0,['a']),api:'anthropic-messages',content:[{type:'thinking',thinking:'old',thinkingSignature:'signed'},
   {type:'redacted_thinking',data:'opaque'},...(assistant('Called a tool',0,['a']) as {content:unknown[]}).content]} as unknown as AgentMessage;
  const newReply={...withThinking,content:[{type:'thinking',thinking:'new',thinkingSignature:'new-signature'}]} as AgentMessage;
  const toolResult=result('a','still here');
  const messages=[system,user('old'),user('kept'),withThinking,toolResult,newReply];
  const view=compactedView(messages,{upTo:2,at:5,summary:'digest'});
  expect(view).toContain(toolResult);
  expect(view).toContain(newReply);
  expect((view[2] as {content:{type:string}[]}).content.map(block=>block.type)).toEqual(['text','toolCall']);
  expect(JSON.stringify(view)).not.toContain('opaque');
 });

 it('adds a user message of its own when the first kept message is a reply',()=>{
  const messages=[system,user('옛날'),user('옛날 2'),assistant('답',0,['a']),result('a','결과')];
  const view=compactedView(messages,{...compaction,upTo:3});
  expect(view.map(message=>message.role)).toEqual(['system','user','assistant','toolResult']);
  expect(text(view[1]!)).toBe(summaryNote('요약문'));
 });
});

describe('context size estimate',()=>{
 it('uses the provider count of the newest reply and adds what came after it',()=>{
  const messages=[system,user('a'),assistant('b',5000),user('c'.repeat(300))];
  expect(estimateContext(messages,null,100)).toBe(5000+messageTokens(messages[3]!));
 });

 it('ignores replies measured before the last compaction and guesses from sizes until a new reply is measured',()=>{
  const messages=[system,user('a'),assistant('b',90_000),user('c')];
  const compaction:Compaction={upTo:2,at:3,summary:'짧은 요약'};
  const guessed=estimateContext(messages,compaction,500);
  expect(guessed).toBeLessThan(2000);
  expect(estimateContext([...messages,assistant('d',1234)],compaction,500)).toBe(1234);
 });
});

describe('summarizer input',()=>{
 it('leaves out system messages and keeps the newest part when too long',()=>{
  const body=transcriptText([system,user('질문'),assistant('답'),result('a','x'.repeat(5000))],200);
  expect(body).not.toContain('prompt');
  expect(body.length).toBeLessThanOrEqual(220);
  expect(transcriptText([system,user('질문')],1000)).toBe('사용자: 질문');
 });
});
