/** One completed image-heavy request per conversation, no retained caller references, no disk or network. */
import assert from 'node:assert/strict';
import {LlmRedaction} from '../../apps/control/src/llm-redaction.ts';
const scopes=Number(process.argv[2]);assert(Number.isInteger(scopes)&&scopes>=1&&scopes<=160&&global.gc);
const service=new LlmRedaction(undefined);
async function visit(i:number){
 const r=await service.forScope('synthetic-'+i);assert(r);
 // The base64 block is inert, never decoded. Fresh string for each conversation, six MiB on the wire.
 const data=Buffer.alloc(4608*1024,i).toString('base64');
 const reply=await r.request({context:{messages:[{role:'user',content:[{type:'image',mimeType:'image/png',data}]}]},options:{}});
 assert.equal((reply.context as {messages:{content:{data:string}[]}[]}).messages[0]!.content[0]!.data,data);
}
global.gc();const start=process.memoryUsage();for(let i=0;i<scopes;i++){await visit(i);if(i%10===9)global.gc();}global.gc();
console.log(JSON.stringify({scopes,start,end:process.memoryUsage(),maxRssKiB:process.resourceUsage().maxRSS}));
