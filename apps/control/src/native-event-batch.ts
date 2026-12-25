import type {Database} from '@agent-os/db';
import {setImmediate as yieldTurn} from 'node:timers/promises';

type Write=()=>Promise<(()=>void)|void>;
type Entry={write:Write;resolve:()=>void;reject:(e:unknown)=>void};
/** One WAL commit for up to 16 pending inserts. Never combine a caller's already-open
 * transaction with another caller. The callback returned by write publishes after commit. */
export class NativeEventBatch {
 private tail:Promise<void>=Promise.resolve();private open:Entry[]|null=null;
 constructor(private readonly database:()=>Database){}
 idle(){return this.tail;}
 add(write:Write):Promise<void>{
  const db=this.database(),single=db.raw.isTransaction;
  const {promise,resolve,reject}=Promise.withResolvers<void>();
  if(single||!this.open){
   const batch:Entry[]=[];this.open=single?null:batch;
   this.tail=this.tail.then(async()=>{
    if(!single)await yieldTurn();if(this.open===batch)this.open=null;
    if(batch.length===1){const item=batch[0]!;try{const notify=await item.write();notify?.();item.resolve();}catch(error){item.reject(error);}return;}
    const notifications:(()=>void)[]=[];
    try{
     await db.tx(async()=> {for(const item of batch){try{const notify=await db.tx(()=>item.write());notifications.push(()=>{try{notify?.();item.resolve();}catch(error){item.reject(error);}});}catch(error){notifications.push(()=>item.reject(error));}}});
     for(const notify of notifications)notify();
    }catch(error){for(const item of batch)item.reject(error);}
   });
   batch.push({write,resolve,reject});
  }else{this.open.push({write,resolve,reject});if(this.open.length===16)this.open=null;}
  return promise;
 }
}
