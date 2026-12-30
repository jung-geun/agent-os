import {readFile,rename,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {chatLoadServer,type ChatLoadServer} from './chat-load-fixture.ts';
import {writeTranscript,nativeTranscriptCacheBytes} from '../../apps/control/src/native-transcript-cache.ts';

let server:ChatLoadServer;
beforeAll(async()=>{server=await chatLoadServer({runs:4,tools:4,deltas:2,children:0,childEvents:0,others:0,otherEvents:0,transcript:40});},120_000);
afterAll(async()=>{await server?.close();});

it('tarsus-transcript: model history bytes match on warm and cold starts; replacement and deletion invalidate the cache',async()=>{
 const {f,service,seeded,requests}=server,id=seeded.sessionId,path=join(f.config.home,'native-agent','sessions',id+'.json');
 const transcript=service as unknown as {loadTranscript:(id:string)=>Promise<{role:string;content:unknown}[]>;warmTranscript:unknown};
 const run=async(key:string)=>{
  const {runId}=await service.submit(id,{message:'Continue this task.',idempotencyKey:key});
  expect((await service.completion(runId)).state).toBe('succeeded');
  const request=requests.at(-1)! as {context:{messages:Record<string,unknown>[]};options:{cacheRetention?:string}};
  const messages=request.context.messages.map((message,index,all)=>index===all.length-1?{...message,timestamp:0}:message);
  return {messages:JSON.stringify(messages),options:request.options};
 };
 await run('seed-cache');
 const saved=await readFile(path),asRead=JSON.stringify(await transcript.loadTranscript(id));
 expect(transcript.warmTranscript).toBeDefined();
 const copy=await transcript.loadTranscript(id);copy[0]!.content='caller-local change';copy.pop();
 expect(JSON.stringify(await transcript.loadTranscript(id))).toBe(asRead);
 const warm=await run('warm-cache');
 // Restore exactly the previous file by atomic rename, as another generation would. The inode changes even on byte-equal files.
 await writeFile(path+'.restore',saved);await rename(path+'.restore',path);
 const cold=await run('cold-cache');
 expect(warm.messages).toBe(cold.messages);
 expect(warm.options.cacheRetention).toBe('long');expect(warm.options.cacheRetention).toBe(cold.options.cacheRetention);
 await writeFile(path+'.restore','[]');await rename(path+'.restore',path);
 expect(await transcript.loadTranscript(id)).toEqual([]);
 await unlink(path);
 await expect(transcript.loadTranscript(id)).rejects.toMatchObject({code:'resume_state_missing'});
},120_000);

async function serialize(source:readonly unknown[],old:NonNullable<Awaited<ReturnType<typeof writeTranscript<unknown>>>>=[]){
 const chunks:string[]=[];
 const entries=await writeTranscript(source,old,value=>value,async chunk=>{chunks.push(chunk);});
 return {chunks,entries};
}

it('tarsus-transcript: warm entries reuse exact serialized JSON and preserve array bytes',async()=>{
 const source=[{role:'user',content:[{type:'text',text:'한글 / \u0000 / 😄'}]},{role:'assistant',optional:undefined,n:NaN},{role:'toolResult',details:{b:1,a:2}}];
 const first=await serialize(source);
 expect(first.chunks.join('')).toBe(JSON.stringify(source));
 const next=await serialize([...source,{role:'user',content:'new'}],first.entries!);
 expect(next.entries![0]).toBe(first.entries![0]);
 expect(next.chunks.join('')).toBe(JSON.stringify([...source,{role:'user',content:'new'}]));
 for(const input of [[],[undefined,{toJSON:(index:string)=>index}],Array(2)]){
  expect((await serialize(input)).chunks.join('')).toBe(JSON.stringify(input));
 }
});

it('tarsus-transcript: oversized UTF-8 records are streamed without retaining a warm copy',async()=>{
 const source=Array.from({length:9},()=>({role:'toolResult',content:'한'.repeat(1024*1024)}));
 const {chunks,entries}=await serialize(source);
 expect(chunks.length).toBeGreaterThan(1);
 expect(chunks.reduce((size,chunk)=>size+Buffer.byteLength(chunk),0)).toBeGreaterThan(nativeTranscriptCacheBytes);
 expect(entries).toBeNull();
 expect(chunks.join('')).toBe(JSON.stringify(source));
});
