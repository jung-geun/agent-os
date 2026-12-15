import{test}from'vitest';
import assert from'node:assert/strict';
import{parseDarwinHostMemory}from'../../apps/control/src/host-memory-admission.ts';
const vm=(free=100,speculative=10,files=100,purgeable=5)=>`Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${free}.\nPages speculative: ${speculative}.\nFile-backed pages: ${files}.\nPages purgeable: ${purgeable}.\nPages wired down: 900000.\nPages occupied by compressor: 900000.\n`;
test('warning headroom counts free once plus file/purgeable cache, never wired, compressed or swap',()=>{
 assert.deepEqual(parseDarwinHostMemory('2\n8589934592\n',vm()),{level:2,availableBytes:195*16384});
 assert.deepEqual(parseDarwinHostMemory('2\n8589934592\n',vm(100,100,0,0)),{level:2,availableBytes:0});
});
test('normal and critical retain their distinct levels without requiring a cache estimate',()=>{
 assert.deepEqual(parseDarwinHostMemory('1\n8589934592'),{level:1,availableBytes:null});assert.deepEqual(parseDarwinHostMemory('4\n8589934592'),{level:4,availableBytes:null});
});
test('unknown, missing, negative, duplicate and impossible memory counters fail closed',()=>{
 for(const [level,text]of [['3\n8589934592',vm()],['2\n0',vm()],['2\n8589934592',''],['2\n8589934592',vm(1,2)],['2\n8589934592',vm(-1)],['2\n1024',vm()],['2\n8589934592',vm()+'Pages free: 1.\n'],['2\n8589934592',vm().replace('16384','123')]])assert.throws(()=>parseDarwinHostMemory(level!,text!),{code:'service_unavailable'});
});
