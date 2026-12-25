/** Compare quiet, durable runner RSS before/after on Linux. Read only our own child. */
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
if(process.platform!=='linux')throw Error('requires Linux procfs');
const runner=resolve(process.argv[2]??'apps/control/src/native-job-runner.mjs');
for(let i=0;i<3;i++){
 const dir=await mkdtemp(join(tmpdir(),'quiet-bench-'));try{
  const child=spawn(process.execPath,[runner],{stdio:['pipe','ignore','inherit'],detached:true});
  const exit=new Promise(resolve=>child.once('close',resolve));
  child.stdin.end(JSON.stringify({keep:true,dir,file:'/bin/sleep',args:['2'],env:{},stdin:'ignore',timeoutMs:4000})+'\n');
  await pause(1200);const status=await readFile('/proc/'+child.pid+'/status','utf8');
  console.log(JSON.stringify({runner,sample:i,rssKiB:Number(/^VmRSS:\s+(\d+)/m.exec(status)![1])}));
  if(await exit!==0)throw Error('quiet runner failed');
 }finally{await rm(dir,{recursive:true,force:true});}
}
