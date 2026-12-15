import {describe,expect,it} from 'vitest';
import {requestSummary} from '../../apps/control/src/native-compaction-log.ts';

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
