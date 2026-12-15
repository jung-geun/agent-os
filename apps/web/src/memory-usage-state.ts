import type {SystemMetrics} from '@agent-os/contracts/system-metrics';

export type HostMemory=SystemMetrics['host']['memory'];
export type MemorySegmentId='anonymous'|'wired'|'compressed'|'cached'|'free'|'other';
export interface MemorySegment {id:MemorySegmentId;label:string;bytes:number;group:'used'|'available'|'other'}
/** Available overlaps cached/free; used already includes wired/compressed. Never stack those totals again. */
export function memoryComposition(memory:HostMemory|undefined):MemorySegment[]|null {
 if(!memory||!memory.breakdown||!Number.isSafeInteger(memory.totalBytes)||memory.totalBytes<=0)return null;
 const b=memory.breakdown,total=memory.totalBytes;
 if(Object.values(b).some(value=>!Number.isSafeInteger(value)||value<0))return null;
 const anonymous=b.usedBytes-b.wiredBytes-b.compressedBytes;
 const classified=b.usedBytes+b.cachedBytes+b.freeBytes;
 if(anonymous<0||b.availableBytes!==b.cachedBytes+b.freeBytes||classified>total)return null;
 return [
  {id:'anonymous',label:'앱·익명',bytes:anonymous,group:'used'},
  {id:'wired',label:'Wired',bytes:b.wiredBytes,group:'used'},
  {id:'compressed',label:'압축',bytes:b.compressedBytes,group:'used'},
  {id:'cached',label:'캐시',bytes:b.cachedBytes,group:'available'},
  {id:'free',label:'여유',bytes:b.freeBytes,group:'available'},
  {id:'other',label:'기타',bytes:total-classified,group:'other'},
 ];
}
