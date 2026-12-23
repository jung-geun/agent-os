import {z} from 'zod';
import type {Database} from '@agent-os/db';
import {AutomationDeferred} from '@agent-os/contracts/automation';

export const Deferred=z.object({
 ...AutomationDeferred.shape, id:z.uuid(), revision:z.string(),
 /** The only connection and model the retry may use; kept here, never in the run's recorded requester (older versions could not read it). */
 binding:z.object({connectionId:z.uuid(),model:z.string().min(1).max(256)}),
 occurredAt:z.string(),
 reasonKind:z.enum(['cron','missed','manual','event','webhook','email']),
 scheduledFor:z.string().optional(), depth:z.number(),
 event:z.object({event:z.string(),at:z.string(),data:z.record(z.string(),z.unknown())}).optional(),
});
export type Deferred=z.infer<typeof Deferred>;
export interface DeferredStore {
 list():Promise<Map<string,Deferred>>;
 add(automationId:string,item:Deferred):Promise<boolean>;
 take(automationId:string,id:string):Promise<boolean>;
 drop(automationId:string):Promise<void>;
}

/** A namespaced record per automation. DELETE with the attempt ID is the cross-generation claim. */
export function deferredStore({sql}:Database):DeferredStore{
 const prefix='automation.deferred.';
 return {
  async list(){
   const rows=await sql`SELECT key,value FROM settings WHERE key LIKE ${prefix+'%'}`;
   const result=new Map<string,Deferred>();
   for(const row of rows){
    let raw:unknown=row.value;
    if(typeof raw==='string'){try{raw=JSON.parse(raw);}catch{continue;}}
    const value=Deferred.safeParse(raw);
    if(value.success)result.set(String(row.key).slice(prefix.length),value.data);
   }
   return result;
  },
  async add(id,item){return (await sql`INSERT INTO settings(key,value) VALUES(${prefix+id},${JSON.stringify(item)}) ON CONFLICT(key) DO NOTHING RETURNING key`).length>0;},
  async take(id,attempt){return (await sql`DELETE FROM settings WHERE key=${prefix+id} AND json_extract(value,'$.id')=${attempt} RETURNING key`).length>0;},
  async drop(id){await sql`DELETE FROM settings WHERE key=${prefix+id}`;},
 };
}
