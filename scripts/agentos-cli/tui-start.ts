import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {updateAtTuiStart,type UpdateDeps} from './update.ts';

/** Replaces the CLI process, not the supervisor. The launcher's parent keeps the terminal attached. */
export async function restartUpdatedTui(argv:readonly string[],deps:UpdateDeps,options:{
 discoveryMs?:number;
 exec?: (file:string,args:string[],env:NodeJS.ProcessEnv)=>void;
}={}):Promise<boolean>{
 if(!await updateAtTuiStart(deps,options.discoveryMs))return false;
 const env={...(deps.env??process.env),AGENT_OS_HOME:deps.home,AGENTOS_LAUNCHER_HOP:'1',AGENTOS_TUI_REEXEC:'1'};
 const args=[join(deps.home,'current','bin','agentos.mjs'),...argv];
 const exec=options.exec??process.execve;
 if(exec)exec(process.execPath,[process.execPath,...args],env);
 else await new Promise<void>(resolve=>{
  const child=spawn(process.execPath,args,{env,stdio:'inherit'});
  child.once('error',()=>{deps.io.err('새 버전으로 TUI를 열지 못했습니다. agentos를 다시 실행하세요.');resolve();});
  child.once('close',()=>resolve());
 });
 return true;
}
