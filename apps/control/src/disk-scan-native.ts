import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {fsLimits} from '@agent-os/contracts/disk-explorer';

// Private child-process protocol, not an API. The public snapshot is built in DiskScan for both implementations.
export const diskScanBinary=fileURLToPath(new URL('../../../.build/disk-scan/agentos-diskscan',import.meta.url));
const count=z.number().int().nonnegative();
const path=z.string().startsWith('/').refine(p=>!p.includes('\0')&&!p.split('/').some(s=>s==='..'||s==='.'));
const name=z.string().min(1).refine(s=>s!=='.'&&s!=='..'&&!/[\0/]/.test(s));
const file=z.object({name,bytes:count,modified:z.number()});
const base=z.object({node:path,bytes:count,entries:count,hard:z.array(z.tuple([z.string(),count])).max(0),big:z.array(z.tuple([path,count,z.number()])).max(fsLimits.bigFiles)});
const record=z.discriminatedUnion('type',[
 base.extend({type:z.literal('listed'),denied:z.boolean(),dirs:z.array(file.extend({skip:z.boolean()})),files:z.array(file).max(fsLimits.folderFiles),
  others:z.array(file.extend({kind:z.enum(['symlink','other'])})).max(fsLimits.folderFiles),mounts:z.array(name),fileCount:count,otherFiles:z.object({count,bytes:count})}),
 base.extend({type:z.enum(['progress','walked']),files:count,dirs:count,mounts:count,denied:z.array(path)}),
 z.object({type:z.literal('end'),status:z.enum(['done','time','items','cancelled'])}),
]);
type Record=z.infer<typeof record>;
type End=Extract<Record,{type:'end'}>['status'];

export function startDiskScanChild(binary:string,args:string[],receive:(record:Exclude<Record,{type:'end'}>)=>void,end:(state:End)=>void,fallback:()=>void){
 // No shell, inherited descriptors, PATH lookup, or names from stderr in logs.
 const child=spawn(binary,args,{stdio:['pipe','pipe','ignore']});
 let closed=false,terminal:End|undefined,partial='',reap:NodeJS.Timeout|undefined;
 const close=()=>{
  closed=true;partial='';child.stdin.destroy();child.stdout.destroy();
  if(child.kill('SIGTERM'))reap=setTimeout(()=>child.kill('SIGKILL'),250).unref();
 };
 const failed=()=>{if(closed)return;close();fallback();};
 child.on('error',failed);child.stdin.on('error',failed);child.stdout.on('error',failed);
 child.stdout.setEncoding('utf8').on('data',(chunk:string)=>{
  if(closed)return;
  try{
   const lines=(partial+chunk).split('\n');partial=lines.pop()!;
   if(partial.length>8*1024*1024)throw Error();
   for(const line of lines){
    if(terminal||line.length>8*1024*1024)throw Error();
    const msg=record.parse(JSON.parse(line));
    if(msg.type==='end')terminal=msg.status;else receive(msg);
    if(closed)return;
   }
  }catch{failed();}
 });
 child.on('close',code=>{
  clearTimeout(reap);if(closed)return;
  if(code!==0||partial||!terminal){failed();return;}
  try{end(terminal);closed=true;}catch{failed();}
 });
 return close;
}
