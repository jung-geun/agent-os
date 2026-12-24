import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {homedir,tmpdir,userInfo} from 'node:os';
import {hookLimits,type HookEvent,type HookHandler} from './hook-config.ts';
import type {HookExecution} from './hook-output.ts';

/*
 * Runs one command hook (lifecycle-hooks.ts, docs/hooks.md §4): the event as JSON on stdin, a minimal environment, its own process group,
 * a timeout and capped output. `args` present: the executable alone, no shell (Claude Code's exec form); else `/bin/sh -c`.
 */

/** The environment a hook gets: nothing of the service's own (keys, tokens, database urls), only what a shell needs. */
export function hookEnvironment(projectDir:string,event:HookEvent):Record<string,string>{
 let user='';try{user=userInfo().username;}catch{user=process.env.USER??'';}
 const lang=process.env.LANG&&/^[\w.@-]{1,40}$/.test(process.env.LANG)?process.env.LANG:'en_US.UTF-8';
 const path=(process.env.PATH??'').split(':').filter(part=>part.startsWith('/')).join(':')||'/usr/bin:/bin:/usr/sbin:/sbin';
 return {PATH:path,HOME:homedir(),USER:user,LOGNAME:user,SHELL:'/bin/sh',LANG:lang,TMPDIR:tmpdir(),CLAUDE_PROJECT_DIR:projectDir,AGENTOS_PROJECT_DIR:projectDir,AGENTOS_HOOK_EVENT:event};
}

export async function runHookCommand(handler:HookHandler,input:string,cwd:string,signal?:AbortSignal,projectDir=cwd):Promise<HookExecution>{
 const started=Date.now();
 const place=(text:string)=>text.replaceAll('${CLAUDE_PROJECT_DIR}',projectDir);
 const [file,args]=handler.args?[place(handler.command),handler.args.map(place)]:['/bin/sh',['-c',handler.command]];
 // A worktree may be gone by the time its last hook runs.
 const folder=[cwd,projectDir,homedir()].find(path=>existsSync(path))??tmpdir();
 return new Promise(done=>{
  let stdout='',stderr='',outBytes=0,errBytes=0,timedOut=false,settled=false,error:string|undefined,drain:NodeJS.Timeout|undefined;
  const finish=(exitCode:number|null)=>{
   if(settled)return;
   settled=true;clearTimeout(timer);clearTimeout(drain);signal?.removeEventListener('abort',stop);
   done({handler,exitCode:timedOut?null:exitCode,timedOut,durationMs:Date.now()-started,stdout,stderr,...error?{error}:{},...signal?.aborted&&!timedOut?{aborted:true}:{}});
  };
  if(signal?.aborted){settled=true;done({handler,exitCode:null,timedOut:false,durationMs:0,stdout:'',stderr:'',aborted:true});return;}
  let spawned:ReturnType<typeof spawn>|undefined;
  try{spawned=spawn(file,args,{cwd:folder,env:hookEnvironment(projectDir,handler.event),stdio:['pipe','pipe','pipe'],detached:true});}
  catch(caught){error=caught instanceof Error?caught.message:String(caught);}
  if(!spawned){settled=true;done({handler,exitCode:null,timedOut:false,durationMs:Date.now()-started,stdout:'',stderr:'',error:error??'spawn failed'});return;}
  const child=spawned;
  const kill=(sig:NodeJS.Signals)=>{try{if(child.pid)process.kill(-child.pid,sig);}catch{try{child.kill(sig);}catch{/* gone */}}};
  function stop(){kill('SIGTERM');setTimeout(()=>kill('SIGKILL'),1500).unref();}
  const timer=setTimeout(()=>{timedOut=true;stop();},handler.timeoutSec*1000);
  signal?.addEventListener('abort',stop,{once:true});
  child.stdout?.on('data',(chunk:Buffer)=>{if(outBytes<hookLimits.outputBytes)stdout+=chunk.subarray(0,hookLimits.outputBytes-outBytes).toString('utf8');outBytes+=chunk.length;});
  child.stderr?.on('data',(chunk:Buffer)=>{if(errBytes<hookLimits.outputBytes)stderr+=chunk.subarray(0,hookLimits.outputBytes-errBytes).toString('utf8');errBytes+=chunk.length;});
  child.on('error',caught=>{error=caught.message;finish(null);});
  // A program the hook left running may hold its output open: that is waited for a little, never until the timeout.
  child.on('exit',code=>{drain=setTimeout(()=>{child.stdout?.destroy();child.stderr?.destroy();finish(code);},hookLimits.drainMs);});
  child.on('close',code=>finish(code));
  child.stdin?.on('error',()=>undefined);
  child.stdin?.end(input);
 });
}
