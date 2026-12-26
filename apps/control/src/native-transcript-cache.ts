import type {BigIntStats} from 'node:fs';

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
/** Serialize in the original JSON-array order. On later saves, revalidate only entries whose exact JSON changed. */
export function transcriptEntries<T>(values:readonly unknown[],old:RecordOf<T>[],parse:(raw:unknown)=>T){
 // Container-level toJSON receives its array index, so use the original writer for unusual inputs.
 if(values.some(value=>value&&typeof value==='object'&&typeof (value as {toJSON?:unknown}).toJSON==='function'))return {bytes:Buffer.from(JSON.stringify(values)),entries:null};
 const json=values.map(value=>JSON.stringify(value));
 const bytes=Buffer.from('['+json.join(',')+']');
 let entries:RecordOf<T>[]|null=null;
 if(bytes.length<=nativeTranscriptCacheBytes){
  // The durable writer used to accept values the reader might reject; leave that outcome unchanged on a miss later.
  try{entries=json.map((text,index)=>{const candidate=old[index];return candidate?.json===text?candidate:{json:text,item:parse(JSON.parse(text))};});}catch{/* read and validate normally next time */}
 }
 return {bytes,entries};
}
