import {readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {installRescue,withUpdateLock} from '../rescue-runtime.mjs';
import {readCurrent,readState} from './package-release.ts';

/** 0.1.60/61 do not know about rescue. Their new Control hands it off only after the old updater records a successful run. */
export async function watchRescueInstall(home:string,runningRoot:string,controlPort:number):Promise<void>{
 const root=await realpath(runningRoot);
 if(!root.startsWith(join(await realpath(home),'releases')+'/'))return;
 const check=async()=>{
  const active=await readCurrent(home);
  if(!active||active.root!==root)return false;
  const seeded=await readFile(join(home,'rescue','install.json'),'utf8').then(text=>JSON.parse(text) as {version?:string},()=>null);
  const state=await readState(home);
  if(state.successfulRuns[0]!==active.version||state.current!==active.version)return false;
  if(seeded?.version===active.version&&await readFile(join(home,'rescue','rescue.mjs')).then(()=>true,()=>false))return true;
  const health=await fetch('http://127.0.0.1:'+controlPort+'/health/ready',{signal:AbortSignal.timeout(1_000),redirect:'error'}).catch(()=>null);
  return Boolean(health?.ok)&&await withUpdateLock(home,()=>installRescue({home,root}));
 };
 let count=0;
 const again=async()=>{if(!await check().catch(()=>false)&&++count<300)setTimeout(()=>void again(),2_000).unref();};
 await again();
}
