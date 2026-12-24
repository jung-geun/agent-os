import {describe,expect,it} from 'vitest';
import {requestSummary} from '../../apps/control/src/native-compaction-log.ts';
import {CompactionBackoff,localDigest} from '../../apps/control/src/native-compaction-recovery.ts';


/*
 * The compaction summary: a reply cut off by the output limit ('length') is kept, marked as cut, instead of failing the
 * compaction (seen in Discord as "컨텍스트 압축 실패 (자동) · 컨텍스트 요약이 끝까지 쓰이지 않았습니다"). Other early stops still fail.
 */
const reply=(stopReason:string,text:string)=>({role:'assistant',content:text?[{type:'text',text}]:[],api:'x',provider:'x',model:'m',
 usage:{input:100,output:50,cacheRead:0,cacheWrite:0,totalTokens:150,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason,timestamp:Date.now()});
const deps=(message:unknown)=>({
 stream:async function*(){yield {type:'done',message};},
 note:async()=>({input:100,output:50,cacheRead:0,cacheWrite:0,totalTokens:150,durationMs:5}) as never,
}) as never;

describe('compaction summary',()=>{
 it('keeps a summary cut off by the output limit and marks it as cut',async()=>{
  const result=await requestSummary(deps(reply('length','## 목표\n- 긴 요약')),{text:'대화',maxTokens:100});
  expect(result.summary).toContain('## 목표');
  expect(result.summary).toContain('출력 한도에서 잘렸습니다');
 });
 it('still fails on an empty cut-off reply and on other early stops',async()=>{
  await expect(requestSummary(deps(reply('length','')),{text:'대화',maxTokens:100})).rejects.toThrow(/끝까지 쓰이지/);
  await expect(requestSummary(deps(reply('toolUse','부분')),{text:'대화',maxTokens:100})).rejects.toThrow(/끝까지 쓰이지/);
 });
 it('returns a complete summary unchanged',async()=>{
  const result=await requestSummary(deps(reply('stop','완성된 요약')),{text:'대화',maxTokens:100});
  expect(result.summary).toBe('완성된 요약');
 });
});

describe('deterministic local compaction fallback',()=>{
 it('keeps user requests, the last successful todos, and tracked paths within a bounded marked digest',()=>{
  const todo=(id:string,content:string)=>({role:'assistant',content:[{type:'toolCall',name:'todo_write',id,arguments:{todos:[{content,status:'in_progress'}]}}]});
  const result=(toolCallId:string,isError=false)=>({role:'toolResult',toolCallId,toolName:'todo_write',isError,content:[]});
  const messages=[
   {role:'user',content:'Keep edits in src/example.ts'},
   {role:'user',content:[{type:'text',text:'Check the output'},{type:'image',data:'fixture-image'}]},
   todo('a','Run tests'),result('a'),todo('b','Use an outdated list'),result('b',true),
   {role:'toolResult',content:[{type:'text',text:'가'.repeat(30_000)}]},
  ] as unknown as Parameters<typeof localDigest>[0];
  const files={read:['docs/fixture.md'],modified:['src/example.ts']};
  const summary=localDigest(messages,'Earlier decision.',files,200_000);
  expect(summary).toBe(localDigest(messages,'Earlier decision.',files,200_000));
  for(const text of ['Keep edits','Check the output','Run tests','Earlier decision.','<modified-files>\nsrc/example.ts','docs/fixture.md','일부 세부 내용'])expect(summary).toContain(text);
  expect(summary).not.toMatch(/outdated list|fixture-image/);
  expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(12_000);
 });
 it('backs off exponentially, coalesces an identical failure streak, and resets on success',()=>{
  const gate=new CompactionBackoff(),key='session/connection/model';
  expect(gate.failed(key,'sensitive',1000)).toBe(true);
  expect(gate.cooling(key,120_999)).toBe(true);
  expect(gate.cooling(key,121_000)).toBe(false);
  expect(gate.failed(key,'sensitive',121_000)).toBe(false);
  expect(gate.cooling(key,360_999)).toBe(true);
  expect(gate.cooling('another route',121_001)).toBe(false);
  expect(gate.failed(key,'overloaded',361_000)).toBe(true);
  gate.succeeded(key);
  expect(gate.cooling(key,361_001)).toBe(false);
  expect(gate.failed(key,'sensitive',361_002)).toBe(true);
 });
});
