import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {AppError,type ToolDescriptor} from '@agent-os/contracts';
import {LocalMemory} from './local-memory.ts';
import {ArtifactStore} from './artifacts.ts';
import {JournalStore} from './storage.ts';
export const localToolDescriptors:ToolDescriptor[]=[
 {id:'memory_local_read',description:'Read this agent private Markdown memory',location:'sandbox',requiredPermissions:['memory:local'],inputSchema:{type:'object',properties:{path:{type:'string'}},additionalProperties:false}},
 {id:'memory_local_write',description:'Compare-and-swap this agent private Markdown memory',location:'sandbox',requiredPermissions:['memory:local'],inputSchema:{type:'object',properties:{path:{type:'string'},expected_revision:{type:['string','null']},content:{type:'string'}},required:['path','expected_revision','content'],additionalProperties:false}},
 {id:'artifact_publish',description:'Publish an immutable regular workspace file snapshot',location:'sandbox',requiredPermissions:['artifact:publish'],inputSchema:{type:'object',properties:{path:{type:'string'},media_type:{type:'string'}},required:['path'],additionalProperties:false}}
];
export class RunTools{
 private serial:Promise<unknown>=Promise.resolve();
 constructor(readonly store:JournalStore,readonly catalog:ToolDescriptor[],readonly memory:LocalMemory,readonly artifacts:ArtifactStore,readonly signal:AbortSignal,readonly skillRead:(args:unknown)=>Promise<unknown>,readonly executables:Record<string,{path:string;args:string[]}>= {}){}
 private checkActive():void{
  if(this.signal.aborted||this.store.value.active.state!=='running')throw new AppError('stale_execution_epoch','Run tool capability is revoked',409);
 }
 private async authorize(requestId:string):Promise<void>{
  for(;;){
   this.checkActive();
   const authorization=this.store.value.tools.find(tool=>tool.requestId===requestId)!;
   if(authorization.state==='resolved'){
    if(authorization.error)throw new AppError(authorization.error.code,authorization.error.message);
    if(!z.object({authorized:z.literal(true)}).safeParse(authorization.result).success)throw new AppError('forbidden','Control did not authorize local tool',403);
    return;
   }
   await delay(50,undefined,{signal:this.signal});
  }
 }
 async invoke(name:string,args:unknown):Promise<unknown>{
  this.checkActive();
  // Reserved driver capability check; it is intentionally absent from MCP's
  // bound tool catalog and never executes a local or remote operation itself.
  const native=name==='native_authorize';
  if(native)z.object({harness:z.enum(['claude','codex']),tool:z.string().min(1).max(200)}).strict().parse(args);
  else{
   const tool=this.catalog.find(tool=>tool.id===name);
   if(!tool)throw new AppError('forbidden','Tool is not in this run catalog',403);
   z.fromJSONSchema(tool.inputSchema).parse(args);
  }
  const local=native||name==='memory_local_read'||name==='memory_local_write'||name==='artifact_publish'||name==='skill_read'||Boolean(this.executables[name]);
  const requestId=randomUUID();
  await this.store.update(j=>{this.checkActive();j.tools.push({requestId,runId:j.active.runId,leaseEpoch:j.active.leaseEpoch,name,args,phase:local?'authorize':'execute',state:'pending'});});
  this.checkActive();
  if(local){
   await this.authorize(requestId);
   this.checkActive();
   if(native)return {authorized:true};
   await this.store.update(j=>{this.checkActive();const tool=j.tools.find(tool=>tool.requestId===requestId)!;tool.phase='local';tool.state='dispatched';delete tool.result;});
   try{
    this.checkActive();
    let result:unknown;
    if(name.startsWith('memory_local_'))result=await this.memory.invoke(name,args,this.store.value.identity.agentId,()=>this.checkActive());
    else if(name==='artifact_publish'){
     const operation=this.serial.then(async()=>{
      this.checkActive();
      const artifact=await this.artifacts.publish(this.store.value.active.runId,args as {path:string;media_type?:string});
      await this.store.event({type:'artifact',payload:artifact});
      return artifact;
     });
     this.serial=operation.catch(()=>{});result=await operation;
    }else if(name==='skill_read')result=await this.skillRead(args);
    else result=await this.execute(this.executables[name]!,args);
    await this.store.update(j=>{const tool=j.tools.find(tool=>tool.requestId===requestId)!;tool.result=result;tool.state='resolved';});
    return result;
   }catch(error){
    await this.store.update(j=>{const tool=j.tools.find(tool=>tool.requestId===requestId)!;tool.error={code:error instanceof AppError?error.code:'tool_error',message:error instanceof Error?error.message:'Tool failed'};tool.state='resolved';});
    throw error;
   }
  }
  // Remote side effects are never retried here. Control must persist requestId before invocation.
  for(;;){
   this.checkActive();
   const request=this.store.value.tools.find(tool=>tool.requestId===requestId)!;
   if(request.state==='resolved'){if(request.error)throw new AppError(request.error.code,request.error.message);return request.result;}
   await delay(50,undefined,{signal:this.signal});
  }
 }
 private execute(executable:{path:string;args:string[]},args:unknown):Promise<unknown>{const {promise,resolve,reject}=Promise.withResolvers<unknown>();const child=spawn(executable.path,executable.args,{cwd:'/sandbox/work',shell:false,env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/sandbox/work/state/home',LANG:'C.UTF-8'},stdio:['pipe','pipe','pipe'],signal:this.signal});const chunks:Buffer[]=[];let bytes=0,stderr='';child.stdout.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>1024*1024){child.kill('SIGTERM');reject(new AppError('capacity_exceeded','Tool stdout exceeds 1 MiB'));}else chunks.push(chunk);});child.stderr.on('data',(chunk:Buffer)=>{if(stderr.length<65536)stderr+=chunk.toString();});const timer=setTimeout(()=>child.kill('SIGTERM'),60000);child.once('error',reject);child.once('close',(code,signal)=>{clearTimeout(timer);if(code!==0)return reject(new AppError('tool_failed','Registered tool failed',422,false,{exitCode:code,signal,stderr}));try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{reject(new AppError('invalid_tool_result','Registered tool did not return JSON'));}});child.stdin.end(JSON.stringify(args));return promise;}
}
