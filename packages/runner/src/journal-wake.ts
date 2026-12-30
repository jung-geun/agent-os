import {watch, type FSWatcher} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';

const notifyMs=50, minRetryMs=100, maxRetryMs=1000, idleMs=5000;

/** File notifications are hints only: the journal remains authoritative, and
 * bounded retries cover dropped notifications, detached worker exit and replay. */
export async function journalWake(stateDir:string, check:()=>Promise<boolean>){
 const root=join(stateDir,'runner'), runs=join(root,'runs');
 await mkdir(runs,{recursive:true,mode:0o700});
 const watchers:FSWatcher[]=[];
 let timer:NodeJS.Timeout|undefined, running=false, dirty=false, closed=false, retry=minRetryMs;
 const schedule=(ms:number)=>{
  timer=setTimeout(()=>{timer=undefined;void tick();},ms);
  timer.unref();
 };
 const wake=()=>{
  if(closed||dirty)return;
  dirty=true;
  if(running)return;
  clearTimeout(timer);
  schedule(notifyMs);
 };
 async function tick(){
  running=true;
  if(dirty)retry=minRetryMs;
  dirty=false;
  let pending=true;
  try{pending=await check();}catch{/* A failed read must still be retried. */}
  running=false;
  if(closed)return;
  if(dirty){schedule(notifyMs);return;}
  schedule(pending?retry:idleMs);
  retry=pending?Math.min(2*retry,maxRetryMs):minRetryMs;
 }
 for(const [dir,matches] of [[root,(name:string)=>name==='active.json'],[runs,(name:string)=>/^[0-9a-f-]{36}\.json$/i.test(name)]] as const){
  try{
   const watcher=watch(dir,{persistent:false},(_,name)=>{if(name===null||matches(name))wake();});
   watcher.on('error',()=>{watcher.close();wake();});
   watchers.push(watcher);
  }catch{/* Timer-only fallback, e.g. on a filesystem without inotify. */}
 }
 wake();
 return {wake,close(){closed=true;clearTimeout(timer);for(const watcher of watchers)watcher.close();}};
}
