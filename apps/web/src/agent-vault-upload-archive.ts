import {agentVaultArchiveLimits,type AgentVaultConflictChoice} from '@agent-os/contracts/agent-vault';
import {ApiError} from './api.ts';

const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
const encoder=new TextEncoder();

// ------------------------------------------------------------------ one archive instead of many files

/** A file to pack: read() returns its bytes, or null when it cannot be read any more (it is then left out). */
export interface PackFile {path:string;size:number;lastModified:number;read():Promise<Uint8Array|null>}
const writeAscii=(block:Uint8Array,offset:number,text:string)=>{for(let index=0;index<text.length;index++)block[offset+index]=text.charCodeAt(index)&0xff;};
function ustarBlock(name:Uint8Array,size:number,mtimeMs:number,type:'0'|'x'):Uint8Array{
 const block=new Uint8Array(512);
 block.set(name.subarray(0,100),0);
 writeAscii(block,100,'0000644\0');writeAscii(block,108,'0000000\0');writeAscii(block,116,'0000000\0');
 writeAscii(block,124,size.toString(8).padStart(11,'0')+'\0');
 writeAscii(block,136,Math.max(0,Math.floor(mtimeMs/1000)).toString(8).padStart(11,'0')+'\0');
 writeAscii(block,148,'        ');block[156]=type.charCodeAt(0);writeAscii(block,257,'ustar\0');writeAscii(block,263,'00');
 let sum=0;for(const byte of block)sum+=byte;
 writeAscii(block,148,sum.toString(8).padStart(6,'0')+'\0 ');
 return block;
}
/** The tar header of one file: plain ustar for short ASCII paths, with a pax `path=` record before it for long or non-ASCII ones. */
export function tarEntryHeader(path:string,size:number,mtimeMs:number):Uint8Array{
 const name=encoder.encode(path);
 if(name.length<=100&&/^[\x20-\x7e]*$/.test(path))return ustarBlock(name,size,mtimeMs,'0');
 const body=' path='+path+'\n',bodyLength=encoder.encode(body).length;
 let length=bodyLength+1;
 while(String(length).length+bodyLength!==length)length=String(length).length+bodyLength;
 const record=encoder.encode(String(length)+body),padded=Math.ceil(record.length/512)*512;
 const fallback=encoder.encode(path.replace(/[^\x20-\x7e]/g,'_').slice(-100));
 const out=new Uint8Array(512+padded+512);
 out.set(ustarBlock(encoder.encode('PaxHeader/'+path.replace(/[^\x20-\x7e]/g,'_').slice(-80)),record.length,mtimeMs,'x'),0);
 out.set(record,512);out.set(ustarBlock(fallback,size,mtimeMs,'0'),512+padded);
 return out;
}
/**
 * A tar stream of the files, built as it is read (a few files read ahead, never the whole folder in memory). A file whose read()
 * gives null is left out and reported through onFile(index, null).
 */
export function tarStream(files:readonly PackFile[],events:{onFile?:(index:number,bytes:number|null)=>void}={},readAhead=8):ReadableStream<Uint8Array>{
 let next=0,index=0;
 const pending:Promise<Uint8Array|null>[]=[];
 const fill=()=>{while(pending.length<readAhead&&next<files.length){const file=files[next++]!;pending.push(file.read().catch(()=>null));}};
 return new ReadableStream<Uint8Array>({
  async pull(controller){
   for(;;){
    fill();
    if(!pending.length){controller.enqueue(new Uint8Array(1024));controller.close();return;}
    const data=await pending.shift()!,position=index++,file=files[position]!;
    fill();
    if(!data){events.onFile?.(position,null);continue;}
    controller.enqueue(tarEntryHeader(file.path,data.length,file.lastModified));
    if(data.length)controller.enqueue(data);
    const pad=(512-data.length%512)%512;if(pad)controller.enqueue(new Uint8Array(pad));
    events.onFile?.(position,data.length);
    return;
   }
  },
 },{highWaterMark:4});
}
/** The folder as one tar.gz stream (the browser's own CompressionStream). */
export const gzipTar=(files:readonly PackFile[],events:{onFile?:(index:number,bytes:number|null)=>void}={})=>tarStream(files,events).pipeThrough(new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array,Uint8Array>);
/** A byte stream cut into pieces of exactly pieceBytes (the last one shorter). */
export async function* archivePieces(stream:ReadableStream<Uint8Array>,pieceBytes:number=agentVaultArchiveLimits.pieceBytes):AsyncGenerator<Uint8Array>{
 const reader=stream.getReader();
 let buffer=new Uint8Array(pieceBytes),used=0;
 try{
  for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   for(let offset=0;offset<value.length;){
    const take=Math.min(pieceBytes-used,value.length-offset);
    buffer.set(value.subarray(offset,offset+take),used);used+=take;offset+=take;
    if(used===pieceBytes){yield buffer;buffer=new Uint8Array(pieceBytes);used=0;}
   }
  }
  if(used)yield buffer.subarray(0,used);
 }finally{await reader.cancel().catch(()=>undefined);}
}
/** Sends a byte stream piece by piece, in order; returns the bytes sent. Stops early (returns -1) when `stopped` turns true. */
export async function sendArchive(stream:ReadableStream<Uint8Array>,send:(offset:number,piece:Uint8Array)=>Promise<unknown>,options:{pieceBytes?:number;stopped?:()=>boolean;onSent?:(bytes:number)=>void}={}):Promise<number>{
 let offset=0;
 for await(const piece of archivePieces(stream,options.pieceBytes)){
  if(options.stopped?.())return -1;
  await send(offset,piece);
  offset+=piece.length;options.onSent?.(offset);
 }
 return offset;
}
