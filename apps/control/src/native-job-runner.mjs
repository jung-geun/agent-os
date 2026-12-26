// The process an exec of a native run starts under (native-job-process.ts), so a background job outlives Control: a restart,
// an update or a crash. It runs the command in its own process group, forwards the merged output to Control while Control
// listens, and, once told to keep the job, also writes a masked snapshot of the output and the exit record into the job's folder.
// Protocol on stdin: one JSON header line, then optionally "keep". The end of stdin means Control is gone: a kept job goes on
// until it ends or its time limit; a command that was not a job yet is stopped, as a restart stops it.
// Secrets arrive only over stdin (never argv or disk); what is written to disk is masked with them and with the shapes of
// secret-patterns.ts.
import {spawn} from 'node:child_process';
import {mkdirSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const headKept=64*1024,tailKept=192*1024,headRaw=2*headKept,tailRaw=tailKept+headKept;
let header,child,kept=false,keepAsked=false,controlGone=false,timedOut=false,ended=null,dirty=false,redact,replaceValues,redactorReady;
// A termination signal this process did not send itself (a shutdown of the computer signals every process).
let stopping=false,signalled=false,startedAt=0,snapshotTimer;
const head=[],tail=[];let headBytes=0,tailBytes=0,total=0;

const signalGroup=signal=>{try{process.kill(-process.pid,signal);}catch{}};
// The group is signalled as a whole (by Control or here); this process stays to record how the command ended.
for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.on(signal,()=>{if(!stopping)signalled=true;});
process.on('SIGPIPE',()=>{});
process.stdout.on('error',()=>{});process.stderr.on('error',()=>{});

/** Loaded only for a kept job: the emitted secret-patterns.js of a package, else the source. An installed release lives under node_modules, where Node does not strip types: tsx loads it there. */
const loadRedactor=()=>redactorReady??=(async()=>{
 try{({redactSecretText:redact,replaceValues}=await import('./secret-patterns.js'));}
 catch{try{({redactSecretText:redact,replaceValues}=await import('./secret-patterns.ts'));}
 catch{
  try{const {tsImport}=await import('tsx/esm/api');({redactSecretText:redact,replaceValues}=await tsImport('./secret-patterns.ts',import.meta.url));}
  // Without the shapes nothing is written that was not masked.
  catch{redact=()=>'[output not kept: it could not be masked]';}
 }}
})();
const file=name=>join(header.dir,name);
const writeAtomic=(name,text)=>{
 const temporary=file('.'+name+'.tmp');
 // One runner owns this folder: a file found here is what a killed one left. Removed, never followed or appended to.
 try{rmSync(temporary,{force:true});writeFileSync(temporary,text,{mode:0o600,flag:'wx'});renameSync(temporary,file(name));}
 catch(error){try{rmSync(temporary,{force:true});}catch{}throw error;}
};
function masked(){
 const clean=chunks=>{
  const text=Buffer.concat(chunks).toString('utf8');
  return redact(replaceValues?replaceValues(text,header.mask??[]):text);
 };
 if(total<=headKept+tailKept)return clean([...head,...tail]);
 // Cut after masking, so a secret is never split by the cut and left readable.
 const first=clean(head),last=tail.length?clean([Buffer.concat(tail).subarray(-tailRaw)]):'';
 return first.slice(0,headKept)+'\n[... output omitted ...]\n'+(last||first.slice(headKept)).slice(-tailKept);
}
function snapshot(){
 if(!kept||!dirty||!redact)return;
 dirty=false;
 try{writeAtomic('output.txt',masked());}catch(error){process.stderr.write('job output not saved: '+error.message+'\n');}
}
// A quiet kept command needs only its PID file and deadline. In particular, do not
// load TypeScript/tsx or wake once a second just to find there are no dirty bytes.
function outputChanged(){
 if(!kept||!total||snapshotTimer||ended)return;
 if(!redactorReady){void loadRedactor().then(snapshot);return;}
 snapshotTimer=setTimeout(()=>{snapshotTimer=undefined;snapshot();},1000);
 snapshotTimer.unref();
}
/** The last output and how the command ended, for the Control that takes the job over. */
async function record(){
 if(!kept||!ended)return;
 clearTimeout(snapshotTimer);
 if(total){await loadRedactor();dirty=true;snapshot();}
 const died=ended.signal!==null||ended.code>128;
 // A shutdown signals one process after the other: the signal to this one may follow the command's end.
 if(died&&!stopping&&!signalled)await new Promise(resolve=>setTimeout(resolve,200));
 // Cut off from outside before its time was up: not how the command ends, so the job counts as interrupted. (The last second is
 // left out: Control's own time limit stops the group with the same signal, on a clock that started a little earlier.)
 const cutOff=died&&signalled&&!ended.timedOut&&ended.finishedAt-startedAt<header.timeoutMs-1000;
 try{writeAtomic('exit.json',JSON.stringify(cutOff?{...ended,cutOff}:ended));}catch(error){process.stderr.write('job result not saved: '+error.message+'\n');}
}
function keep(){
 if(kept)return;
 kept=true;dirty=true;
 try{mkdirSync(header.dir,{recursive:true,mode:0o700});writeAtomic('pid.json',JSON.stringify({pid:process.pid}));}
 catch(error){process.stderr.write('job folder not writable: '+error.message+'\n');}
 outputChanged();
 if(ended)void record();
}
/** Records the outcome once. */
let recording;
function finish(code,signal){
 if(!ended){ended={code,signal,timedOut,finishedAt:Date.now()};recording=record();}
 return recording??Promise.resolve();
}
function cleanup(){
 const remove=header.remove;
 if(remove)try{spawn(remove.file,remove.args,{env:remove.env,stdio:'ignore',detached:true}).unref();}catch{}
}
/** Stops the command: SIGTERM to the group, SIGKILL (this process included) after three seconds. */
function terminate(){
 stopping=true;cleanup();signalGroup('SIGTERM');
 setTimeout(()=>{void finish(null,'SIGKILL').finally(()=>signalGroup('SIGKILL'));},3000);
}
let leaving=false;
function leave(code,signal){
 if(leaving)return;
 leaving=true;
 const end=()=>{
  if(signal){process.removeAllListeners(signal);try{process.kill(process.pid,signal);}catch{}setTimeout(()=>process.exit(1),500);return;}
  process.exit(code??1);
 };
 // Everything written is flushed to Control before leaving (when nobody reads, the write fails at once).
 void finish(code,signal).finally(()=>{if(controlGone||!process.stdout.writable)end();else process.stderr.write('',()=>process.stdout.end(end));});
}
const add=chunk=>{
 total+=chunk.length;dirty=true;
 if(headBytes<headRaw){head.push(chunk);headBytes+=chunk.length;}
 else{tail.push(chunk);tailBytes+=chunk.length;while(tail.length>1&&tailBytes-tail[0].length>=tailRaw)tailBytes-=tail.shift().length;}
 outputChanged();
};
function start(){
 if(header.keep||keepAsked)keep();
 startedAt=Date.now();
 child=spawn(header.file,header.args,{cwd:header.cwd,env:header.env,stdio:[header.stdin==='pipe'?'pipe':'ignore','pipe','pipe']});
 child.stdin?.on('error',()=>{});
 // A monitor reads stdout alone, so stderr stays apart; both are kept in the order they came.
 for(const [stream,out] of [[child.stdout,process.stdout],[child.stderr,process.stderr]])stream?.on('data',chunk=>{
  add(chunk);
  if(controlGone||!out.writable)return;
  if(!out.write(chunk)){stream.pause();const resume=()=>{out.off('drain',resume);out.off('error',resume);stream.resume();};out.once('drain',resume);out.once('error',resume);}
 });
 child.once('error',error=>{const text=Buffer.from(String(error.message)+'\n');add(text);if(!controlGone&&process.stdout.writable)process.stdout.write(text);leave(127,null);});
 child.once('close',(code,signal)=>leave(code,signal));
 // Also enforced here, so a job cannot run past its time while Control is away.
 setTimeout(()=>{timedOut=true;terminate();},header.timeoutMs+2000);
}
let buffer='';
process.stdin.setEncoding('utf8');
process.stdin.on('data',data=>{
 buffer+=data;
 for(;;){
  const at=buffer.indexOf('\n');
  if(at<0)return;
  const line=buffer.slice(0,at);buffer=buffer.slice(at+1);
  if(!header){header=JSON.parse(line);start();continue;}
  if(line==='keep'){keepAsked=true;keep();}
 }
});
const gone=()=>{
 if(controlGone)return;
 controlGone=true;
 if(!header)process.exit(0);
 if(!kept&&!header.keep&&!keepAsked)terminate();
};
process.stdin.on('end',gone);process.stdin.on('error',gone);
