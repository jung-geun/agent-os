import {open,lstat,watch} from 'node:fs/promises';
import {join} from 'node:path';
import type {LogName} from './args.ts';
import {redact} from './text.ts';

/*
 * Service logs of an AgentOS home (<home>/private/<service>.log, written by scripts/services.ts; launchd.log by the LaunchAgent).
 * Only the tail is read; every line shown is passed through `redact`, so a token or key that ended up in a log is not echoed.
 */

export const logPath=(home:string,name:LogName)=>join(home,'private',name+'.log');

/** The last `count` lines of a file, reading at most `maxBytes` from its end. Missing file: []. */
export async function tailLines(path:string,count:number,maxBytes=2*1024*1024):Promise<string[]>{
 let file;
 try{file=await open(path,'r');}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
 try{
  const {size}=await file.stat(),length=Math.min(size,maxBytes),buffer=Buffer.alloc(length);
  await file.read(buffer,0,length,size-length);
  const lines=buffer.toString('utf8').split('\n');
  if(size>length)lines.shift();
  if(lines.at(-1)==='')lines.pop();
  return lines.slice(-count);
 }finally{await file.close();}
}

/** One log line as text for the owner: pino JSON becomes "time LEVEL message (errorName)", anything else is kept; always redacted. */
export function formatLogLine(line:string):string{
 const parsed=parseJsonLine(line);
 if(!parsed)return redact(line);
 const time=typeof parsed.time==='number'?new Date(parsed.time).toISOString().slice(11,19):'';
 const level=levelName(parsed.level);
 const extra=[parsed.errorName,parsed.reason,parsed.req&&typeof parsed.req==='object'?(parsed.req as {method?:string;url?:string}).method+' '+(parsed.req as {url?:string}).url:undefined,parsed.res&&typeof parsed.res==='object'?'→ '+(parsed.res as {statusCode?:number}).statusCode:undefined].filter(value=>typeof value==='string'&&value).join(' ');
 return redact([time,level,typeof parsed.msg==='string'?parsed.msg:'',extra?'('+extra+')':''].filter(Boolean).join(' '));
}
function parseJsonLine(line:string):Record<string,unknown>|null{
 if(!line.startsWith('{'))return null;
 try{const value=JSON.parse(line) as unknown;return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;}catch{return null;}
}
function levelName(level:unknown){return typeof level!=='number'?'':level>=60?'FATAL':level>=50?'ERROR':level>=40?'WARN':level>=30?'INFO':'DEBUG';}

export interface ErrorSummary {total:number;errors:number;warnings:number;kinds:{signature:string;count:number;level:'error'|'warn'}[]}
/** Errors and warnings among log lines, grouped by a signature with ids, numbers and paths taken out (never the raw line). */
export function summarizeErrors(lines:readonly string[]):ErrorSummary{
 const kinds=new Map<string,{count:number;level:'error'|'warn'}>();let errors=0,warnings=0;
 for(const line of lines){
  const parsed=parseJsonLine(line);
  let level:'error'|'warn'|null=null,text='';
  if(parsed){
   const value=typeof parsed.level==='number'?parsed.level:0;
   level=value>=50?'error':value>=40?'warn':null;
   text=[typeof parsed.msg==='string'?parsed.msg:'',typeof parsed.errorName==='string'?'('+parsed.errorName+')':''].filter(Boolean).join(' ');
  }else if(/\b(error|failed|exception|panic|fatal)\b|오류|실패/i.test(line)){level=/\b(warn|warning)\b/i.test(line)?'warn':'error';text=line;}
  else if(/\b(warn|warning)\b|경고/i.test(line)){level='warn';text=line;}
  if(!level)continue;
  if(level==='error')errors++;else warnings++;
  const signature=redact(text)
   .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,'<id>')
   .replace(/(?:\/[^\s/:'"]+){2,}/g,'<경로>')
   .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g,'<시각>')
   .replace(/\b\d+(\.\d+)?\b/g,'<n>')
   .replace(/\s+/g,' ').trim().slice(0,100)||'(내용 없음)';
  const entry=kinds.get(signature)??{count:0,level};entry.count++;if(level==='error')entry.level='error';kinds.set(signature,entry);
 }
 return {total:lines.length,errors,warnings,kinds:[...kinds].map(([signature,value])=>({signature,...value})).sort((a,b)=>b.count-a.count)};
}

/** Calls `onLines` with lines appended to `path` until `signal` aborts (polling plus fs.watch; survives truncation). */
export async function followLog(path:string,onLines:(lines:string[])=>void,signal:AbortSignal):Promise<void>{
 let position=await lstat(path).then(info=>info.size,()=>0),rest='';
 const read=async()=>{
  const info=await lstat(path).catch(()=>undefined);if(!info)return;
  if(info.size<position){position=0;rest='';}
  if(info.size===position)return;
  const file=await open(path,'r');
  try{
   const length=Math.min(info.size-position,1024*1024),buffer=Buffer.alloc(length);
   await file.read(buffer,0,length,position);position+=length;
   const lines=(rest+buffer.toString('utf8')).split('\n');rest=lines.pop()??'';
   if(lines.length)onLines(lines);
  }finally{await file.close();}
 };
 const timer=setInterval(()=>{void read().catch(()=>{});},1000);
 try{
  for await(const _ of watch(path,{signal}))await read().catch(()=>{});
 }catch(error){if((error as Error).name!=='AbortError'&&!signal.aborted){await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));}}
 finally{clearInterval(timer);}
}
