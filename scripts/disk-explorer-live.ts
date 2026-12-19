/*
 * Live check of the 디스크 탐색기 on this machine: the real /api/fs routes on a local Fastify (owner sign-in replaced by a fixed owner,
 * no AgentOS state), a scan of one folder started with POST /api/fs/scan and followed with GET /api/fs/scan/:id like the web app,
 * then `du -sk` on the same folder and on its largest folders, to compare.
 *   node --import ./node_modules/tsx/dist/loader.mjs scripts/disk-explorer-live.ts [folder=~] [--top=8]
 */
import {execFile} from 'node:child_process';
import {homedir} from 'node:os';
import {promisify} from 'node:util';
import Fastify from 'fastify';
import {ZodError} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {FsScanResponse} from '@agent-os/contracts/disk-explorer';
import {DiskScans} from '../apps/control/src/disk-scan.ts';
import {DiskExplorer} from '../apps/control/src/disk-explorer.ts';
import {registerDiskExplorerRoutes} from '../apps/control/src/disk-explorer-routes.ts';

const args=process.argv.slice(2),folder=args.find(arg=>!arg.startsWith('--'))??homedir();
const top=Number(args.find(arg=>arg.startsWith('--top='))?.slice(6)??8);
const owner={kind:'owner',id:'owner-live',delegated:false};
const auth={ownerPrincipal:async()=>owner,requireOwnerMutation:async()=>owner} as never;
const scans=new DiskScans({protectedRoots:[]});
const explorer=new DiskExplorer({home:homedir(),privateRoots:[],keepRoots:[],scans,platform:process.platform});
const app=Fastify();
app.setErrorHandler((error,_request,reply)=>{
 if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
 if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
 return reply.code(500).send({error:{code:'internal',message:String(error)}});
});
registerDiskExplorerRoutes(app,{explorer,auth});
await app.listen({host:'127.0.0.1',port:0});
const base='http://127.0.0.1:'+(app.server.address() as {port:number}).port;
const gib=(bytes:number)=>(bytes/1024**3).toFixed(2)+' GiB';
const du=async(path:string)=>{
 const started=Date.now();
 const {stdout}=await promisify(execFile)('du',['-sk',path],{maxBuffer:1<<26}).catch((error:{stdout?:string})=>({stdout:error.stdout??''}));
 return {bytes:Number(stdout.trim().split('\n').at(-1)!.split('\t')[0])*1024,ms:Date.now()-started};
};

const started=Date.now();
const start=await (await fetch(base+'/api/fs/scan',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:folder})})).json() as {id:string};
let snapshot:FsScanResponse,polls=0,firstItems=0;
for(;;){
 snapshot=await (await fetch(base+'/api/fs/scan/'+start.id+'?path='+encodeURIComponent(folder))).json() as FsScanResponse;polls++;
 if(!firstItems&&snapshot.items.length)firstItems=Date.now()-started;
 if(snapshot.state!=='running')break;
 await new Promise(resolve=>setTimeout(resolve,900));
}
const scanMs=Date.now()-started;
console.log(`scan ${folder}: ${snapshot.state}${snapshot.reason?' ('+snapshot.reason+')':''} in ${(scanMs/1000).toFixed(1)} s (first items after ${(firstItems/1000).toFixed(1)} s, ${polls} polls)`);
console.log(`  ${gib(snapshot.totals.bytes)}, ${snapshot.totals.files} files, ${snapshot.totals.dirs} folders, ${snapshot.totals.denied} unreadable, ${snapshot.totals.mounts} mounts not crossed`);
const whole=await du(folder);
console.log(`du -sk ${folder}: ${gib(whole.bytes)} in ${(whole.ms/1000).toFixed(1)} s → difference ${((snapshot.totals.bytes/whole.bytes-1)*100).toFixed(2)}%`);
for(const item of snapshot.items.filter(item=>item.kind==='dir'&&!item.mount).slice(0,top)){
 const reference=await du(item.path);
 console.log(`  ${item.name.padEnd(28)} scan ${gib(item.bytes).padStart(11)}  du ${gib(reference.bytes).padStart(11)}  ${reference.bytes?((item.bytes/reference.bytes-1)*100).toFixed(2)+'%':'—'}`);
}
console.log('big files:',snapshot.bigFiles.slice(0,5).map(file=>file.name+' '+gib(file.bytes)).join(', '));
await app.close();scans.close();
process.exit(0);
