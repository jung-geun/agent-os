/*
 * Measures the 디스크 탐색기 scan (apps/control/src/disk-scan.ts) against `du -sk` and an async fs walk on one folder.
 *   node --import ./node_modules/tsx/dist/loader.mjs scripts/disk-scan-bench.ts <folder> [threads,…] [--no-du] [--no-async] [--rust] [--details]
 * Prints elapsed time, bytes and entries per method. Run it twice: the first run reads from disk, later ones from the OS cache.
 */
import {execFile} from 'node:child_process';
import {lstat,opendir} from 'node:fs/promises';
import {promisify} from 'node:util';
import {DiskScan} from '../apps/control/src/disk-scan.ts';

const [folder='.',threadList='1,2,4,6',...flags]=process.argv.slice(2);
const gib=(bytes:number)=>(bytes/1024**3).toFixed(2)+' GiB';
// The scan's threads do not keep a process alive (the server has its own reasons to stay up); this one waits for them.
const keepAlive=setInterval(()=>{},1000);
const results:{method:string;ms:number;bytes:number;entries?:number}[]=[];

async function du(){
 const start=Date.now();
 const {stdout}=await promisify(execFile)('du',['-sk',folder],{maxBuffer:1<<26}).catch((error:{stdout?:string})=>({stdout:error.stdout??''}));
 const kb=Number(stdout.trim().split('\n').at(-1)!.split('\t')[0]);
 results.push({method:'du -sk',ms:Date.now()-start,bytes:kb*1024});
}
async function asyncWalk(limit=64){
 const start=Date.now(),seen=new Set<string>(),dev=(await lstat(folder)).dev;let bytes=(await lstat(folder)).blocks*512,entries=0,active=0;const queue=[folder];
 await new Promise<void>(resolve=>{
  const next=()=>{
   if(!queue.length&&!active)return resolve();
   while(active<limit&&queue.length){
    const dir=queue.pop()!;active++;
    (async()=>{
     try{
      const handle=await opendir(dir);
      const stats:Promise<void>[]=[];
      for await(const entry of handle){
       const path=dir+'/'+entry.name;entries++;
       stats.push(lstat(path).then(st=>{
        if(st.isDirectory()){if(st.dev!==dev)return;bytes+=st.blocks*512;queue.push(path);return;}
        if(st.nlink>1){const key=st.dev+':'+st.ino;if(seen.has(key))return;seen.add(key);}
        bytes+=st.blocks*512;
       },()=>{}));
      }
      await Promise.all(stats);
     }catch{/* unreadable */}
     active--;next();
    })();
   }
  };
  next();
 });
 results.push({method:'async opendir+lstat (64)',ms:Date.now()-start,bytes,entries});
}
async function scan(threads:number){
 const impl=flags.includes('--rust')?'rust':'ts',baseline=process.memoryUsage.rss();let peak=baseline;
 const sample=setInterval(()=>{peak=Math.max(peak,process.memoryUsage.rss());},50);
 const start=Date.now(),run=new DiskScan(folder,{protectedRoots:[],threads,impl,...impl==='rust'?{workerUrl:new URL('./missing-bench-worker.ts',import.meta.url)}:{}});
 await run.finished;clearInterval(sample);
 if(run.state!=='done')throw Error(`Scan did not complete (${run.state})`);
 if(flags.includes('--details'))console.log(JSON.stringify({impl,threads,ms:Date.now()-start,bytes:run.totals.bytes,entries:run.totals.entries,
  parentPeakRss:Math.max(peak,process.memoryUsage.rss()),baseline,top:run.snapshot().items.filter(i=>i.kind==='dir').slice(0,8).map(i=>[i.name,i.bytes])}));
 results.push({method:'DiskScan '+impl+' threads='+threads+' ('+run.state+')',ms:Date.now()-start,bytes:run.totals.bytes,entries:run.totals.entries});
}

if(!flags.includes('--no-du'))await du();
for(const threads of threadList.split(',').map(Number))await scan(threads);
if(!flags.includes('--no-async'))await asyncWalk();
const reference=results.find(result=>result.method==='du -sk')?.bytes;
for(const result of results)console.log([result.method.padEnd(34),(result.ms/1000).toFixed(2).padStart(7)+' s',gib(result.bytes).padStart(12),result.entries?String(result.entries).padStart(10)+' entries':''.padStart(18),reference?((result.bytes/reference-1)*100).toFixed(2)+'% vs du':''].join('  '));
clearInterval(keepAlive);
process.exit(0);
