import {z} from 'zod';
import {arenaRevision} from '@agent-os/contracts/model-arena';

export const arenaConfigs=['agent','agent_capability','agent_task_outcome','agent_steerability','agent_bash_reliability','webdev','text','text_factuality'] as const;
export type ArenaConfig=typeof arenaConfigs[number];
const base=z.object({model_name:z.string().min(1).max(240),category:z.string().min(1).max(80),leaderboard_publish_date:z.iso.date()});
const count=z.number().int().nonnegative();
const score=base.extend({score:z.number(),score_ci_lower:z.number(),score_ci_upper:z.number(),session_count:count});
const index=base.extend({index_score:z.number(),index_score_ci_lower:z.number(),index_score_ci_upper:z.number(),session_count:count});
const rating=base.extend({rating:z.number(),rating_lower:z.number(),rating_upper:z.number(),vote_count:count});
const normalized=z.object({name:base.shape.model_name,category:base.shape.category,date:base.shape.leaderboard_publish_date,score:z.number(),lower:z.number(),upper:z.number(),samples:count,cost:z.number().nonnegative().nullable()}).refine(row=>row.lower<=row.score&&row.score<=row.upper,'Invalid confidence interval');
export type ArenaRow=z.infer<typeof normalized>;
function row(name: ArenaConfig,input:unknown):ArenaRow{
 if(name==='agent_capability'||name==='agent_task_outcome'){
  const v=index.parse(input);return normalized.parse({name:v.model_name,category:v.category,date:v.leaderboard_publish_date,score:v.index_score,lower:v.index_score_ci_lower,upper:v.index_score_ci_upper,samples:v.session_count,cost:null});
 }
 if(name==='webdev'||name==='text'||name==='text_factuality'){
  const v=rating.parse(input);return normalized.parse({name:v.model_name,category:v.category,date:v.leaderboard_publish_date,score:v.rating,lower:v.rating_lower,upper:v.rating_upper,samples:v.vote_count,cost:null});
 }
 const v=score.extend({cost_per_task_p50:z.number().nonnegative().nullish()}).parse(input);
 return normalized.parse({name:v.model_name,category:v.category,date:v.leaderboard_publish_date,score:v.score,lower:v.score_ci_lower,upper:v.score_ci_upper,samples:v.session_count,cost:name==='agent'?v.cost_per_task_p50??null:null});
}
const pageSize=100,maxRows=20000,maxTotalRows=50000,maxTotalBytes=64*1024*1024,maxPageBytes=512*1024,dayMs=86_400_000;
export {dayMs as arenaDayMs};
const page=z.object({num_rows_total:z.number().int().min(1).max(maxRows),rows:z.array(z.object({row_idx:z.number().int(),row:z.unknown()})).min(1).max(pageSize),truncated:z.boolean().optional()});
export const arenaSnapshot=z.object({revision:arenaRevision,rows:z.record(z.enum(arenaConfigs),z.array(normalized).min(1).max(maxRows))});
export type ArenaSnapshot=z.infer<typeof arenaSnapshot>;
const repo='lmarena-ai/leaderboard-dataset',metadata=`https://huggingface.co/api/datasets/${repo}`;
async function getJson(fetcher:typeof fetch,url:string,signal:AbortSignal,maxBytes:number,account?:(n:number)=>void){
 const requestSignal=AbortSignal.any([signal,AbortSignal.timeout(12_000)]);
 const response=await fetcher(url,{signal:requestSignal,redirect:'error',headers:{accept:'application/json'}});
 if(!response.ok||!response.body||Number(response.headers.get('content-length'))>maxBytes){await response.body?.cancel().catch(()=>{});throw new Error('Arena response rejected');}
 const chunks:Uint8Array[]=[];let size=0;
 const reader=response.body.getReader();
 try{
  for(;;){requestSignal.throwIfAborted();const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxBytes)throw new Error('Arena response too large');account?.(value.byteLength);chunks.push(value);}
 }finally{void reader.cancel().catch(()=>{});}
 requestSignal.throwIfAborted();
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size))) as unknown;
}
/** Never publishes a partial revision, including when upstream changes during pagination. */
export async function fetchArenaSnapshot(fetcher:typeof fetch,lastSha:string|null,abort:AbortSignal):Promise<ArenaSnapshot|null>{
 const stop=new AbortController();
 const signal=AbortSignal.any([abort,stop.signal,AbortSignal.timeout(240_000)]);
 const revision=arenaRevision.parse(await getJson(fetcher,metadata,signal,64*1024));
 if(revision.sha===lastSha)return null;
 let bytes=0,totalRows=0,active=0;
 const queue:(()=>void)[]=[];
 const acquire=async()=>{if(active>=8)await new Promise<void>(resolve=>queue.push(resolve));else active++;};
 const release=()=>{const next=queue.shift();if(next)next();else active--;};
 const account=(n:number)=>{bytes+=n;if(bytes>maxTotalBytes)throw new Error('Arena total response too large');};
 const getPage=async(config:ArenaConfig,offset:number)=>{
  await acquire();
  try{
   signal.throwIfAborted();
   const url=`https://datasets-server.huggingface.co/rows?dataset=${repo}&config=${config}&split=latest&offset=${offset}&length=${pageSize}`;
   return page.parse(await getJson(fetcher,url,signal,maxPageBytes,account));
  }finally{release();}
 };
 const entries=await Promise.all(arenaConfigs.map(async config=>{
  const first=await getPage(config,0),total=first.num_rows_total;
  totalRows+=total;if(totalRows>maxTotalRows)throw new Error('Arena total row limit exceeded');
  const offsets=Array.from({length:Math.ceil(total/pageSize)-1},(_,i)=>(i+1)*pageSize);
  const pages=[first,...await Promise.all(offsets.map(offset=>getPage(config,offset)))];
  const rows:ArenaRow[]=[];
  for(const result of pages){
   const offset=rows.length;
   if(total!==result.num_rows_total||result.truncated||result.rows.length!==Math.min(pageSize,total-offset))throw new Error('Arena pagination changed');
   for(const entry of result.rows){if(entry.row_idx!==rows.length)throw new Error('Arena row out of order');rows.push(row(config,entry.row));}
  }
  return [config,rows] as const;
 })).catch(error=>{stop.abort();throw error;});
 const current=arenaRevision.parse(await getJson(fetcher,metadata,signal,64*1024));
 if(current.sha!==revision.sha||current.lastModified!==revision.lastModified)throw new Error('Arena revision changed during fetch');
 return arenaSnapshot.parse({revision,rows:Object.fromEntries(entries)});
}
