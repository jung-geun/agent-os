/** Opt-in, disposable Linux probe (~0.5 GiB for six seconds). Do not run on the owner's Mac.
 * A new gate with no in-memory PID registration must see the marked runner via the process table. */
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CommandAdmission} from '../../apps/control/src/exec-admission.ts';
import {spawnUnderRunner} from '../../apps/control/src/native-job-process.ts';
if(process.platform!=='linux'||!process.argv.includes('--disposable'))throw Error('requires --disposable on a test Linux host');
const root=await mkdtemp(join(tmpdir(),'slot-probe-'));try{
 const runner=spawnUnderRunner({token:randomUUID(),dir:join(root,'job'),keep:false,mask:()=>[],releasing:()=>false,started:()=>{}},
  {local:true,file:process.execPath,args:['-e',"const bytes=Buffer.alloc(400*2**20,1); console.log(process.memoryUsage().rss);setTimeout(()=>process.exit(bytes[0]-1),6400)"],cwd:root,env:{},stdin:'ignore',timeoutMs:12000});
 const closed=once(runner,'close');let ended=false;void closed.then(()=>{ended=true;});
 const [ready]=await once(runner.stdout!,'data'),rssBytes=Number(String(ready).trim());if(rssBytes<384*2**20)throw Error('expected resident pages');
 const at=performance.now(),notes:string[]=[];
 const release=await new CommandAdmission(undefined,()=>1).wait(AbortSignal.timeout(45000),n=>{if(n&&notes.at(-1)!==n)notes.push(n);},root);
 const waitedMs=Math.round(performance.now()-at);release();
 if(!ended||!(notes.includes('Waiting: local heavy-command slots occupied')))throw Error('new gate admitted too early or host pressure masked slot classification: '+notes);
 const [code]=await closed;if(code!==0)throw Error('existing runner was interrupted');console.log(JSON.stringify({rssBytes,waitedMs,notes,code}));
}finally{await rm(root,{recursive:true,force:true});}
