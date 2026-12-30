import type {BigIntStats} from 'node:fs';
import {setImmediate as yieldToIo} from 'node:timers/promises';

// Keep at most one warm file, never the full transcript set of a long-lived Control process.
export const nativeTranscriptCacheBytes=24*1024*1024;
export const transcriptVersion=(info:BigIntStats)=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
const fileIdentity=(info:BigIntStats)=>[info.dev,info.ino,info.size,info.mtimeNs].join(':');
export const sameTranscriptInode=(a:BigIntStats,b:BigIntStats)=>fileIdentity(a)===fileIdentity(b);

/** Parsed JSON/Zod objects only. Copy containers, not the (immutable) large strings in tool results. */
export function copyTranscript<T>(value:T):T{
 if(value===null||typeof value!=='object')return value;
 type JsonContainer=Record<string,unknown>;
 const empty=(item:object)=>(Array.isArray(item)?[]:{}) as JsonContainer;
 const result=empty(value),todo:[JsonContainer,JsonContainer][]=[[value as JsonContainer,result]];
 while(todo.length){
  const [source,target]=todo.pop()!;
  for(const key of Object.keys(source)){
   const item=source[key];let copy=item;
   if(item!==null&&typeof item==='object'){const nested=empty(item);todo.push([item as JsonContainer,nested]);copy=nested;}
   if(key==='__proto__')Object.defineProperty(target,key,{value:copy,writable:true,enumerable:true,configurable:true});
   else target[key]=copy;
  }
 }
 return result as T;
}

type RecordOf<T>={json?:string;item:T};
export type TranscriptVersion<T>={path:string;version:string;entries:RecordOf<T>[]};
const writeChunkBytes=512*1024;
const sliceMs=8;
/** Stream the original JSON array to the caller's temporary file. Keep exact JSON only within the warm-cache budget. */
export async function writeTranscript<T>(values:readonly unknown[],old:readonly RecordOf<T>[],parse:(raw:unknown)=>T,write:(chunk:string)=>Promise<void>):Promise<RecordOf<T>[]|null>{
 // Array-level toJSON receives the entry's index. Preserve that contract for unusual inputs.
 if(values.some(value=>value&&typeof value==='object'&&typeof (value as {toJSON?:unknown}).toJSON==='function')){
  await write(JSON.stringify(values));return null;
 }
 let chunk=['['],chunkBytes=1,totalBytes=2,cache:string[]|null=[];
 let started=performance.now();
 for(const [index,value] of values.entries()){
  const json=JSON.stringify(value)??'null',size=Buffer.byteLength(json)+(index?1:0);
  totalBytes+=size;chunkBytes+=size;
  if(totalBytes<=nativeTranscriptCacheBytes)cache?.push(json);else cache=null;
  if(index)chunk.push(',');
  chunk.push(json);
  if(chunkBytes>=writeChunkBytes||performance.now()-started>=sliceMs){
   await write(chunk.join(''));chunk=[];chunkBytes=0;
   if(performance.now()-started>=sliceMs){await yieldToIo();started=performance.now();}
  }
 }
 chunk.push(']');await write(chunk.join(''));
 if(!cache)return null;
 // The writer accepts values that the reader may reject; leave that outcome unchanged on a cache miss.
 const entries:RecordOf<T>[]=[];
 started=performance.now();
 try{
  for(const [index,json] of cache.entries()){
   const candidate=old[index];entries.push(candidate?.json===json?candidate:{json,item:parse(JSON.parse(json))});
   if(performance.now()-started>=sliceMs){await yieldToIo();started=performance.now();}
  }
 }catch{return null;}
 return entries;
}
