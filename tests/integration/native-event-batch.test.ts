import {it,expect} from 'vitest';
import {Database} from '@agent-os/db';
import {NativeEventBatch} from '../../apps/control/src/native-event-batch.ts';
it('publishes committed rows in enqueue order across batches; a bad row affects only itself',async()=>{
 const db=new Database(':memory:'),batch=new NativeEventBatch(()=>db),seen:number[]=[];db.raw.exec('CREATE TABLE sample(i INTEGER UNIQUE)');
 try{const writes=[...Array.from({length:17},(_,i)=>i),16,17].map(i=>batch.add(async()=>{await db.sql`INSERT INTO sample(i) VALUES(${i})`;return ()=>{expect(db.raw.isTransaction).toBe(false);seen.push(i);};}));
 const results=await Promise.allSettled(writes);await batch.idle();expect(results.filter(x=>x.status==='rejected')).toHaveLength(1);expect(seen).toEqual(Array.from({length:18},(_,i)=>i));expect(db.raw.prepare('SELECT count(*) AS n FROM sample').get()?.n).toBe(18);
 }finally{await db.close();}
});
