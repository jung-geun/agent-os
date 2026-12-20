import type {Database} from '@agent-os/db';
import type {Store} from './housekeeping.ts';
export interface Usage {calls:number;loads:number;last:string|null;loaded:string|null;success:string|null;failures:number}
interface Ledger {seq:number;first:Record<string,string>;usage:Record<string,Usage>}
export function countUsage(ledger:Pick<Ledger,'usage'>,key:string,at:string,event:'ok'|'failed'|'load'){
 const u=ledger.usage[key]??={calls:0,loads:0,last:null,loaded:null,success:null,failures:0};
 if(event==='load'){u.loads++;u.loaded=at;return;}u.calls++;u.last=at;if(event==='ok'){u.success=at;u.failures=0;}else u.failures++;
}
/** Project only operational metadata from the existing journal, never commands, arguments, or tool output. A bounded page and a durable cursor, as in native-stats. */
const file='housekeeping-usage.json';
async function readLedger(store:Store):Promise<Ledger>{const text=await store.get(file);return text?JSON.parse(text):{seq:0,first:{},usage:{}};}
function writeLedger(store:Store,state:Ledger){return store.setAtomic?store.setAtomic(file,JSON.stringify(state)):store.set(file,JSON.stringify(state));}
export async function collectUsage(db:Pick<Database,'sql'>,store:Store,keys:Set<string>,aliases:Map<string,[string,string]>,now:string){
 const state=await readLedger(store);
 const [top]=await db.sql`SELECT coalesce(max(seq),0) AS n FROM native_events`,end=Number(top?.n??0);
 for(const key of keys)state.first[key]??=now;
 while(state.seq<end){const rows=await db.sql`SELECT seq,created_at,type,payload->>'name' AS name,payload->>'isError' AS failed,payload->'loaded' AS loaded,payload->>'mcpFailed' AS mcp_failed,payload->>'mcpServerId' AS server_id,payload->>'mcpCalled' AS called,payload->>'mcpTool' AS tool,payload->>'devHost' AS dev_host FROM native_events WHERE seq>${state.seq} AND seq<=${end} AND type='tool.result' ORDER BY seq LIMIT 1000`;
  for(const r of rows){const at=new Date(r.created_at).toISOString(),name=String(r.name),status=r.failed==='true'||r.mcp_failed==='true'?'failed':'ok';
   if(keys.has('tool:'+name))countUsage(state,'tool:'+name,at,status);
   if(keys.has('host:'+r.dev_host))countUsage(state,'host:'+r.dev_host,at,status);
   // Older results have only the agent-facing name. New results identify the actual server even if its list later changed.
   const mcp=r.server_id?['mcp:'+r.server_id,`mtool:${r.server_id}:${r.tool}`]:aliases.get(name);if(mcp&&r.called!=='false'){for(const key of mcp)if(keys.has(key))countUsage(state,key,at,status);}
   if(Array.isArray(r.loaded))for(const n of r.loaded){const key=aliases.get(n)?.[1]??'tool:'+n;if(keys.has(key))countUsage(state,key,at,'load');}
  }state.seq=rows.length<1000?end:Number(rows.at(-1)!.seq);
 }
 for(const k of Object.keys(state.first))if(!keys.has(k)){delete state.first[k];delete state.usage[k];}
 await writeLedger(store,state);return state;
}

/** Serialize hook counter flushes with inspection cursors. Combine repeated calls per id before writing. */
export class UsageJournal {
 private queue:Promise<unknown>=Promise.resolve();private pending:{usage:Record<string,Usage>}={usage:{}};private timer?:NodeJS.Timeout;
 constructor(private store:Store,private onError:(e:unknown)=>void){}
 private serial<T>(fn:()=>Promise<T>){const work=this.queue.then(fn);this.queue=work.catch(()=>undefined);return work;}
 recordHook=(id:string,at:string,failed:boolean)=>{countUsage(this.pending,'lifecycle:'+id,at,failed?'failed':'ok');
  if(!this.timer){this.timer=setTimeout(()=>{this.timer=undefined;void this.serial(()=>this.flush()).catch(this.onError);},1000);this.timer.unref();}
 };
 private async flush(){const batch=this.pending;if(!Object.keys(batch.usage).length)return;this.pending={usage:{}};
  const merge=(base:Record<string,Usage>,next:Record<string,Usage>)=>{for(const [k,u] of Object.entries(next)){const prev=base[k];base[k]=prev?{...u,calls:prev.calls+u.calls,success:u.success??prev.success,failures:u.success?u.failures:prev.failures+u.failures}:u;}};
  try{const state=await readLedger(this.store);merge(state.usage,batch.usage);await writeLedger(this.store,state);}catch(e){merge(batch.usage,this.pending.usage);this.pending=batch;throw e;}
 }
 collect(db:Pick<Database,'sql'>,keys:Set<string>,aliases:Map<string,[string,string]>,now:string){return this.serial(async()=>{await this.flush();return collectUsage(db,this.store,keys,aliases,now);});}
 close(){clearTimeout(this.timer);return this.serial(()=>this.flush());}
}
