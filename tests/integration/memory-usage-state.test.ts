import {describe,expect,it} from 'vitest';
import {memoryComposition,type HostMemory} from '../../apps/web/src/memory-usage-state.ts';
const GiB=1024**3;
const memory:HostMemory={totalBytes:8*GiB,freeBytes:GiB/4,breakdown:{usedBytes:6*GiB,availableBytes:1.25*GiB,cachedBytes:GiB,freeBytes:GiB/4,wiredBytes:GiB,compressedBytes:3*GiB}};
describe('one physical memory status bar',()=>{
 it('partitions used and available subcategories once and retains unclassified physical pages',()=>{
  const parts=memoryComposition(memory)!;
  expect(Object.fromEntries(parts.map(part=>[part.id,part.bytes]))).toEqual({anonymous:2*GiB,wired:GiB,compressed:3*GiB,cached:GiB,free:GiB/4,other:0.75*GiB});
  expect(parts.reduce((sum,part)=>sum+part.bytes,0)).toBe(memory.totalBytes);
  expect(parts.filter(part=>part.group==='used').reduce((sum,part)=>sum+part.bytes,0)).toBe(memory.breakdown!.usedBytes);
  expect(parts.filter(part=>part.group==='available').reduce((sum,part)=>sum+part.bytes,0)).toBe(memory.breakdown!.availableBytes);
 });
 it('shows genuinely zero categories without inventing used memory for an all-free sample',()=>{
  const parts=memoryComposition({totalBytes:GiB,freeBytes:GiB,breakdown:{usedBytes:0,availableBytes:GiB,cachedBytes:0,freeBytes:GiB,wiredBytes:0,compressedBytes:0}})!;
  expect(parts.filter(part=>part.bytes>0)).toEqual([{id:'free',label:'여유',bytes:GiB,group:'available'}]);
 });
 it.each([
  undefined,{...memory,breakdown:null},{...memory,totalBytes:0},{...memory,totalBytes:Number.POSITIVE_INFINITY},
  {...memory,breakdown:{...memory.breakdown!,usedBytes:3*GiB}},
  {...memory,breakdown:{...memory.breakdown!,availableBytes:2*GiB}},
  {...memory,totalBytes:7*GiB},
  {...memory,breakdown:{...memory.breakdown!,cachedBytes:-1}},
 ])('does not turn missing or inconsistent readings into a colored allocation',sample=>{
  expect(memoryComposition(sample)).toBeNull();
 });
});
