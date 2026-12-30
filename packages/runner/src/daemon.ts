import {desktopToolReplyMaxBytes} from './tool-events.ts';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {readFile,readdir,readlink} from 'node:fs/promises';
import {join} from 'node:path';
/** The worker's own entry: the emitted main.js of a package (this file is then .js too), else the TypeScript through the tsx loader. */
const workerEntry=()=>import.meta.url.endsWith('.js')?['--enable-source-maps',fileURLToPath(new URL('./main.js',import.meta.url))]:['--import','/opt/agent-os/node_modules/tsx/dist/loader.mjs',fileURLToPath(new URL('./main.ts',import.meta.url))];
import {fileURLToPath} from 'node:url';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer,WebSocket} from 'ws';
import {z} from 'zod';
import {AppError,RunInput,AgentProfile,RunnerFrame,assertPiExecution} from '@agent-os/contracts';
import {isMediatedCredential} from '@agent-os/contracts/provider-auth';
import type {RunnerIdentity,RunnerActiveRun} from '@agent-os/contracts/runtime';
import {atomicJson,privateJson,pidStart,secretEqual,errorBody,runJournalPath,JournalStore,type RunJournal,type StartCommand} from './storage.ts';
import {LocalMemory} from './local-memory.ts';
import {ArtifactStore} from './artifacts.ts';
import {NativeAuthService} from './native-auth.ts';
import {nativeTrustEnvironment} from './native-auth/environment.ts';
import {journalWake} from './journal-wake.ts';
import {ModelRelay} from './model-relay.ts';
import {ModelRequestSchema} from './model-stream.ts';
import {listenSandboxDocker} from '../../runtime/src/docker-stream.ts';
const nilRun='00000000-0000-0000-0000-000000000000';
async function body(request:AsyncIterable<unknown>){const chunks:Buffer[]=[];let size=0;for await(const value of request){const chunk=Buffer.from(value as Uint8Array);size+=chunk.length;if(size>4*1024*1024)throw new AppError('invalid_input','Runner request is too large',413);chunks.push(chunk);}return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}') as Record<string,unknown>;}
export class RunnerDaemon{
 private activePath:string;private identityPath:string;private current:RunJournal|null=null;private serial:Promise<unknown>=Promise.resolve();private connections=new Set<WebSocket>();private connectionCredentials=new WeakMap<WebSocket,string>();private wakeJournal?:()=>void;
 readonly memory:LocalMemory;readonly artifacts:ArtifactStore;readonly nativeAuth:NativeAuthService;private readonly models:ModelRelay;
 constructor(public identity:RunnerIdentity,readonly workDir='/sandbox/work',readonly stateDir=join(workDir,'state')){this.activePath=join(stateDir,'runner','active.json');this.identityPath=join(stateDir,'runner-bootstrap.json');this.memory=new LocalMemory(workDir,identity.agentId);this.artifacts=new ArtifactStore(workDir,stateDir);this.models=new ModelRelay(identity);this.nativeAuth=new NativeAuthService({workDir,stateDir,assertIdle:async()=>{await this.locked(async()=>{await this.reconcile();if(this.current&&!this.current.active.quiescent)throw new AppError('capacity_exceeded','Native authentication requires an idle agent',409);});}});}
 private locked<T>(fn:()=>Promise<T>):Promise<T>{const operation=this.serial.then(fn);this.serial=operation.catch(()=>{});return operation;}
 private async load(){let pointer:{runId:string};try{pointer=await privateJson(this.activePath);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){this.current=null;return;}throw error;}const journal=await privateJson<RunJournal>(runJournalPath(this.stateDir,pointer.runId));if(journal.identity.agentId!==this.identity.agentId||journal.identity.sandboxId!==this.identity.sandboxId||journal.identity.generation!==this.identity.generation)throw new AppError('runtime_identity_mismatch','Runner journal identity mismatch',409);this.current=journal;}
 private async worker(path:string,payload:Record<string,unknown>={},journal=this.current){if(!journal)throw new AppError('not_found','No active run',404);if(!journal.pid||!journal.pidStart||await pidStart(journal.pid)!==journal.pidStart)throw new AppError('operation_uncertain','Recorded worker is not available',503);const response=await fetch('http://127.0.0.1:8081'+path,{method:'POST',headers:{authorization:'Bearer '+journal.workerToken,'content-type':'application/json'},body:JSON.stringify({runId:journal.active.runId,leaseEpoch:journal.active.leaseEpoch,...payload}),signal:AbortSignal.timeout(5000)});const result=await response.json() as {error?:{code:string;message:string}};if(!response.ok)throw new AppError(result.error?.code??'runner_error',result.error?.message??'Worker RPC failed',response.status);return result;}
 private async members(pgid:number){const members:{pid:number;start:string}[]=[];for(const name of await readdir('/proc')){if(!/^\d+$/.test(name))continue;try{const raw=await readFile('/proc/'+name+'/stat','utf8'),fields=raw.slice(raw.lastIndexOf(')')+2).split(' ');if(Number(fields[2])===pgid&&fields[0]!=='Z')members.push({pid:Number(name),start:fields[19]!});}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}return members;}
 private async stopGroup(journal:RunJournal){
  if(!journal.pid||!journal.pidStart)throw new AppError('operation_uncertain','Worker identity was not durably established',503);
  const stamp=await pidStart(journal.pid);if(stamp!==null&&stamp!==journal.pidStart)throw new AppError('operation_uncertain','Worker PID was reused; refusing process-group signal',503);
  const send=async(signal:NodeJS.Signals)=>{for(const member of await this.members(journal.pid!)){if(await pidStart(member.pid)!==member.start)throw new AppError('operation_uncertain','Run member identity changed before signal',503);try{process.kill(member.pid,signal);}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}}};
  const waitForExit=async(limit:number)=>{
   const deadline=performance.now()+limit;let interval=50;
   while((await this.members(journal.pid!)).length){
    const remaining=deadline-performance.now();if(remaining<=0)return;
    await delay(Math.min(interval,remaining));interval=Math.min(250,interval*2);
   }
  };
  if((await this.members(journal.pid)).length){
   await send('SIGTERM');await waitForExit(5000);
   if((await this.members(journal.pid)).length){await send('SIGKILL');await waitForExit(2000);}
  }
  if((await this.members(journal.pid)).length)throw new AppError('operation_uncertain','Run process group termination could not be confirmed',503);
 }
 private async reconcile(){await this.load();const journal=this.current;if(!journal||journal.active.quiescent)return;
  if(journal.pidNamespace&&journal.pidNamespace!==await readlink('/proc/self/ns/pid')){const store=new JournalStore(runJournalPath(this.stateDir,journal.active.runId),journal);await store.update(j=>{j.active.state='interrupted';j.active.quiescent=true;j.mcpToken='';for(const tool of j.tools)if(tool.state!=='resolved'){tool.state='resolved';tool.error={code:'operation_uncertain',message:'Sandbox process namespace restarted before durable tool completion'};}});await store.event({type:'run.state',payload:{state:'interrupted',quiescent:true,reason:'sandbox_restarted'}});this.current=store.value;return;}
  if(!journal.pid||!journal.pidStart){if(Date.now()-Date.parse(journal.startedAt)<10000)return;throw new AppError('operation_uncertain','Run worker launch identity is ambiguous',503);}
  const stamp=await pidStart(journal.pid);
  const timedOut=journal.active.state==='running'&&Date.now()>Date.parse(journal.startedAt)+journal.command.input.limits.timeoutMs+5000;
  if(stamp===journal.pidStart&&journal.active.state==='running'&&!timedOut)return;
  if(stamp!==null&&stamp!==journal.pidStart)throw new AppError('operation_uncertain','Worker identity cannot be proved',503);
  if(timedOut)await this.worker('/cancel').catch(()=>{});
  await this.stopGroup(journal);await this.load();const store=new JournalStore(runJournalPath(this.stateDir,journal.active.runId),this.current!);await store.update(j=>{if(timedOut)j.active.state='failed';else if(j.active.state==='cancelling')j.active.state='cancelled';else if(j.active.state==='running')j.active.state='interrupted';j.active.quiescent=true;j.mcpToken='';for(const tool of j.tools)if(tool.state!=='resolved'){tool.state='resolved';tool.error={code:'operation_uncertain',message:'Tool completion was not durably observed; automatic replay is forbidden'};}});if(timedOut)await store.event({type:'diagnostic',payload:{error:{code:'budget_exceeded',message:'Run deadline exceeded and its worker process group was terminated'}}});await store.event({type:'run.state',payload:{state:store.value.active.state,quiescent:true}});this.current=store.value;
 }
 async inspect():Promise<RunnerActiveRun|null>{return this.locked(async()=>{await this.reconcile();return this.current?.active??null;});}
 async start(command:StartCommand){return this.locked(async()=>{
  RunInput.parse(command.input);command={...command,profile:AgentProfile.parse(command.profile)};assertPiExecution(command.profile);z.number().int().nonnegative().parse(command.leaseEpoch);await this.reconcile();
  this.nativeAuth.assertRunAllowed();
  // Only authenticated control commands supply freshly gateway-resolved aliases.
  // The daemon's startup environment may predate provider attachment and is never a fallback.
  if(process.platform!=='linux'||process.getuid?.()!==1000)throw new AppError('runtime_qualification_failed','Runner daemon requires the qualified Linux sandbox identity',503);
  const aliases=command.profile.modelEndpoint||command.profile.provider==='openai'?['OPENAI_API_KEY','CODEX_API_KEY']:command.profile.provider==='anthropic'?['ANTHROPIC_API_KEY','CLAUDE_API_KEY']:[];
  const credentialEnv:Record<string,string>={};
  for(const [name,value]of Object.entries(command.credentialEnv??{})){
   if(command.profile.authMode!=='api_key')throw new AppError('forbidden','Host connections and native subscriptions do not accept model API credentials',403);
   if(!aliases.includes(name)||!isMediatedCredential(name,value))throw new AppError('forbidden','Run credentials must be profile-family-matched OpenShell placeholders',403);
   credentialEnv[name]=value;
  }
  command={...command,credentialEnv};
  if(this.current?.active.runId===command.input.runId){if(JSON.stringify(this.current.command.input)!==JSON.stringify(command.input)||this.current.active.leaseEpoch!==command.leaseEpoch)throw new AppError('idempotency_conflict','Run start payload differs',409);return;}
  if(this.current&&(!this.current.active.quiescent||this.current.active.ackSourceSeq<this.current.active.lastSourceSeq))throw new AppError('operation_uncertain','Previous execution or event delivery is not quiescent',409);
  const known=runJournalPath(this.stateDir,command.input.runId);try{await privateJson(known);throw new AppError('idempotency_conflict','Terminal run cannot be revived',409);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const trustEnv=await nativeTrustEnvironment();
  const journal:RunJournal={version:1,identity:{agentId:this.identity.agentId,sandboxId:this.identity.sandboxId,generation:this.identity.generation},active:{runId:command.input.runId,sessionId:command.input.sessionId,leaseEpoch:command.leaseEpoch,state:'running',lastSourceSeq:0,ackSourceSeq:0,quiescent:false},command,workerToken:randomBytes(32).toString('base64url'),mcpToken:randomBytes(32).toString('base64url'),events:[],tools:[],startedAt:new Date().toISOString()};
  await atomicJson(known,journal);await atomicJson(this.activePath,{runId:command.input.runId});this.current=journal;
  const child=spawn(process.execPath,[...workerEntry(),'--worker',known],{detached:true,stdio:'ignore',cwd:this.workDir,env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:join(this.stateDir,'home'),LANG:'C.UTF-8',NODE_ENV:'production',DOCKER_HOST:'unix:///sandbox/work/state/docker.sock',DOCKER_BUILDKIT:'0',...trustEnv}});const wake=()=>this.wakeJournal?.();child.once('error',wake);child.once('exit',wake);child.unref();wake();
  const deadline=Date.now()+10000;let interval=50;while(Date.now()<deadline){await this.load();if(this.current?.workerReady){await this.worker('/snapshot');return;}if(this.current&&this.current.active.state!=='running'){await this.reconcile();return;}await delay(Math.min(interval,Math.max(0,deadline-Date.now())));interval=Math.min(250,interval*2);}throw new AppError('operation_uncertain','Worker startup not confirmed; execution remains reserved',503);
 });}
 private assertRun(runId:string,epoch:number){if(!this.current||this.current.active.runId!==runId||this.current.active.leaseEpoch!==epoch)throw new AppError('stale_execution_epoch','Command does not own current execution',409);}
 async adopt(runId:string,expectedEpoch:number,newEpoch:number,credential:string){return this.locked(async()=>{await this.reconcile();this.assertRun(runId,expectedEpoch);if(newEpoch<=expectedEpoch||credential.length<32)throw new AppError('invalid_input','Adoption requires a new epoch and strong credential');const interruptModel=this.models.active;this.models.abortAll();if(this.current!.active.quiescent){const store=new JournalStore(runJournalPath(this.stateDir,runId),this.current!);await store.update(j=>{j.active.leaseEpoch=newEpoch;});}else await this.worker('/adopt',{newEpoch,interruptModel});this.identity={...this.identity,credential};await atomicJson(this.identityPath,this.identity);await this.load();this.wakeJournal?.();return this.current!.active;});}
 async cancel(runId:string,epoch:number){return this.locked(async()=>{await this.reconcile();this.assertRun(runId,epoch);if(this.current!.active.quiescent)return;this.models.abortAll();await this.worker('/cancel').catch(()=>{});await this.load();const journal=this.current!;await this.stopGroup(journal);await this.load();const store=new JournalStore(runJournalPath(this.stateDir,runId),this.current!);await store.update(j=>{j.active.state='cancelled';j.active.quiescent=true;j.mcpToken='';for(const tool of j.tools)if(tool.state!=='resolved'){tool.state='resolved';tool.error={code:'operation_uncertain',message:'Run cancelled before durable tool completion; no side effect replay is permitted'};}});await store.event({type:'run.state',payload:{state:'cancelled',quiescent:true}});this.current=store.value;});}
 async ack(runId:string,sourceSeq:number){return this.locked(async()=>{await this.load();if(!this.current||this.current.active.runId!==runId)throw new AppError('not_found','Run is not current',404);if(!this.current.active.quiescent){await this.worker('/ack',{sourceSeq});return;}const store=new JournalStore(runJournalPath(this.stateDir,runId),this.current);await store.update(j=>{if(!Number.isSafeInteger(sourceSeq)||sourceSeq<0||sourceSeq>j.active.lastSourceSeq)throw new AppError('invalid_input','Invalid event acknowledgement');j.active.ackSourceSeq=Math.max(j.active.ackSourceSeq,sourceSeq);j.events=j.events.filter(e=>e.sourceSeq>sourceSeq);});this.current=store.value;});}
 async listen(){
  const server=createServer(async(req,res)=>{try{if(!secretEqual(req.headers.authorization?.replace(/^Bearer /,'')??'',this.identity.credential))throw new AppError('unauthorized','Invalid runner credential',401);const path=new URL(req.url??'/','http://127.0.0.1:8080').pathname;
   if(req.method==='GET'&&path.startsWith('/artifacts/')){const {metadata,file}=await this.artifacts.get(path.slice('/artifacts/'.length));res.writeHead(200,{'content-type':metadata.mediaType,'content-length':metadata.size,'x-artifact-sha256':metadata.sha256});file.createReadStream({autoClose:true}).pipe(res);return;}
   if(req.method==='POST'&&(path==='/owner/memory/read'||path==='/owner/memory/write')){const input=await body(req);if(input.agentId!==this.identity.agentId)throw new AppError('forbidden','Private memory belongs to another agent',403);const result=path.endsWith('/read')?await this.memory.read(this.identity.agentId,input.input):await this.memory.write(this.identity.agentId,input.input);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));return;}
   if(req.method==='POST'&&path.startsWith('/owner/auth/')){const input=await body(req);if(input.agentId!==this.identity.agentId)throw new AppError('forbidden','Native auth belongs to another agent',403);const harness=z.enum(['claude','codex']).parse(input.harness),operation=z.enum(['status','start','input','cancel','logout','models']).parse(path.slice('/owner/auth/'.length));const result=operation==='input'||operation==='cancel'?await this.nativeAuth[operation](harness,input.input):await this.nativeAuth[operation](harness);res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(result));return;}
   throw new AppError('not_found','Runner resource not found',404);
  }catch(error){res.writeHead(error instanceof AppError?error.status:500,{'content-type':'application/json'});res.end(JSON.stringify({error:errorBody(error)}));}});
  const wss=new WebSocketServer({noServer:true,maxPayload:desktopToolReplyMaxBytes}),modelWss=new WebSocketServer({noServer:true,maxPayload:4*1024*1024});
  const localCredentials=new WeakMap<WebSocket,string>();
  server.on('upgrade',(req,socket,head)=>{void this.locked(async()=>{
   await this.load();const token=req.headers.authorization?.replace(/^Bearer /,'')??'';
   if(req.headers.origin)throw new AppError('forbidden','Runner WebSocket Origin is not allowed',403);
   if(req.url==='/model'){
    if(!this.current||this.current.active.state!=='running'||!secretEqual(token,this.current.workerToken))throw new AppError('unauthorized','Invalid model worker credential',401);
    modelWss.handleUpgrade(req,socket,head,ws=>{localCredentials.set(ws,token);modelWss.emit('connection',ws);});return;
   }
   if(req.url!=='/control'||!secretEqual(token,this.identity.credential))throw new AppError('unauthorized','Invalid runner credential',401);
   wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws));
  }).catch(()=>{socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');socket.destroy();});});
  modelWss.on('connection',local=>{
   const deadline=setTimeout(()=>local.terminate(),5000);deadline.unref();local.on('error',()=>{});local.once('close',()=>clearTimeout(deadline));
   local.once('message',bytes=>{clearTimeout(deadline);void this.locked(async()=>{
    await this.load();
    if(!this.current||!secretEqual(localCredentials.get(local)??'',this.current.workerToken))throw new AppError('unauthorized','Worker model credential expired',401);
    const input=z.object({requestId:z.uuid(),runId:z.uuid(),leaseEpoch:z.number().int().nonnegative(),context:z.unknown(),options:ModelRequestSchema.shape.options}).strict().parse(JSON.parse(bytes.toString()));
    this.assertRun(input.runId,input.leaseEpoch);
    if(this.current.active.state!=='running'||this.current.command.profile.authMode!=='connection')throw new AppError('forbidden','This run cannot request host model access',403);
    const control=[...this.connections].find(ws=>ws.readyState===WebSocket.OPEN&&secretEqual(this.connectionCredentials.get(ws)??'',this.identity.credential));
    if(!control||control.bufferedAmount>4*1024*1024)throw new AppError('operation_uncertain','No live host model authority',503);
    if(this.models.active)throw new AppError('capacity_exceeded','A model turn is already active',409);
    await this.worker('/model-dispatched',{requestId:input.requestId});
    if(local.readyState!==WebSocket.OPEN||control.readyState!==WebSocket.OPEN)throw new AppError('operation_uncertain','Model transport lost before dispatch',503);
    this.models.attach(input.requestId,local,control,input.runId,input.leaseEpoch);
    control.send(JSON.stringify({protocol:1,sandboxId:this.identity.sandboxId,generation:this.identity.generation,runId:input.runId,leaseEpoch:input.leaseEpoch,sourceSeq:0,type:'model.request',payload:{requestId:input.requestId,context:input.context,options:input.options}}));
   }).catch(()=>local.terminate());});
  });
  wss.on('connection',ws=>{this.connections.add(ws);const credential=this.identity.credential;this.wakeJournal?.();this.connectionCredentials.set(ws,credential);let chain:Promise<unknown>=Promise.resolve();ws.on('close',()=>{this.connections.delete(ws);this.models.abortAll(ws);});ws.on('message',bytes=>{let candidate:unknown;try{candidate=JSON.parse(bytes.toString());}catch{ws.close(1008);return;}if(candidate&&typeof candidate==='object'&&'type'in candidate&&candidate.type==='model.event'){void(async()=>{const frame=RunnerFrame.parse(candidate);try{if(!secretEqual(credential,this.identity.credential)||frame.sandboxId!==this.identity.sandboxId||frame.generation!==this.identity.generation)throw new AppError('forbidden','Model frame identity mismatch',403);await this.locked(async()=>{await this.load();this.assertRun(frame.runId,frame.leaseEpoch);});await this.models.deliver(ws,frame);if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({...frame,payload:{replyTo:frame.payload.requestId,result:{ok:true}}}));}catch(error){if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({...frame,payload:{replyTo:frame.payload.requestId,error:errorBody(error)}}));}})().catch(()=>ws.close(1008));return;}chain=chain.then(async()=>{let frame;try{if(!secretEqual(credential,this.identity.credential))throw new AppError('unauthorized','Connection credential was rotated',401);frame=RunnerFrame.parse(candidate);if(frame.sandboxId!==this.identity.sandboxId||frame.generation!==this.identity.generation)throw new AppError('runtime_identity_mismatch','Frame sandbox identity mismatch',409);let result:unknown;
   if(frame.type==='run.inspect')result=await this.inspect();else if(frame.type==='run.start'){const command=frame.payload as unknown as StartCommand;if(command.input.runId!==frame.runId||command.leaseEpoch!==frame.leaseEpoch)throw new AppError('stale_execution_epoch','Start frame and command identity differ',409);result=await this.start(command);}else if(frame.type==='run.adopt')result=await this.adopt(frame.runId,frame.leaseEpoch,Number(frame.payload.newEpoch),String(frame.payload.credential));else if(frame.type==='run.cancel')result=await this.cancel(frame.runId,frame.leaseEpoch);else if(frame.type==='event.ack'){await this.load();this.assertRun(frame.runId,frame.leaseEpoch);result=await this.ack(frame.runId,Number(frame.payload.sourceSeq));}else if(frame.type==='tool.result'||frame.type==='tool.request'){await this.load();this.assertRun(frame.runId,frame.leaseEpoch);result=await this.worker(frame.type==='tool.result'?'/tool-result':'/tool-dispatched',{...frame.payload,requestId:frame.payload.toolRequestId});}else throw new AppError('invalid_input','Unsupported control frame');if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({...frame,payload:{replyTo:frame.payload.requestId,result}}));
  }catch(error){if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({protocol:1,sandboxId:this.identity.sandboxId,generation:this.identity.generation,runId:frame?.runId??nilRun,leaseEpoch:frame?.leaseEpoch??0,sourceSeq:0,type:frame?.type??'run.inspect',payload:{replyTo:frame?.payload.requestId,error:errorBody(error)}}));}}).catch(()=>ws.close(1011));});});

  const ready=Promise.withResolvers<void>();server.once('error',ready.reject);server.listen(8080,'127.0.0.1',ready.resolve);await ready.promise;
  const docker=await listenSandboxDocker(()=>this.identity.credential);
  const journal=await journalWake(this.stateDir,()=>this.locked(async()=>{
   await this.reconcile();if(!this.current)return false;const journal=this.current;const pendingTools=journal.tools.filter(tool=>tool.state!=='resolved'&&tool.phase!=='local');for(const ws of this.connections){if(ws.readyState!==WebSocket.OPEN)continue;if(!secretEqual(this.connectionCredentials.get(ws)??'',this.identity.credential)){ws.close(1008,'Runner credential rotated');continue;}if(ws.bufferedAmount>8*1024*1024){ws.close(1013,'Control backpressure limit');continue;}for(const record of journal.events)ws.send(JSON.stringify({protocol:1,...record,leaseEpoch:journal.active.leaseEpoch,type:'event',payload:{event:record.event}}));for(const tool of pendingTools){ws.send(JSON.stringify({protocol:1,sandboxId:this.identity.sandboxId,generation:this.identity.generation,runId:journal.active.runId,leaseEpoch:journal.active.leaseEpoch,sourceSeq:0,type:'tool.request',payload:tool}));}}
   return !journal.active.quiescent||(this.connections.size>0&&(journal.events.length>0||pendingTools.length>0));
  }));
  this.wakeJournal=journal.wake;
  return {close:async()=>{journal.close();this.wakeJournal=undefined;await docker.close();this.models.abortAll();await this.nativeAuth.close();for(const ws of this.connections)ws.close();wss.close();modelWss.close();const done=Promise.withResolvers<void>();server.close(error=>error?done.reject(error):done.resolve());await done.promise;}};
 }
}
