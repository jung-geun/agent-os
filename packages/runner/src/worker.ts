import {createServer, type IncomingMessage} from 'node:http';
import {readlink} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {McpServer,createMcpHandler} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {AppError,assertPiExecution,type AgentEvent,type HarnessDriver,type RunContext,type ToolDescriptor} from '@agent-os/contracts';
import {JournalStore,privateJson,pidStart,secretEqual,errorBody,type RunJournal} from './storage.ts';
import {LocalMemory} from './local-memory.ts';
import {ArtifactStore} from './artifacts.ts';
import {RunTools} from './tools.ts';
import {loadRunLibrary,skillRead} from './library.ts';
import {PiDriver} from './harness/pi.ts';
import {workerModelStream} from './model-stream.ts';
import {desktopToolReplyMaxBytes} from './tool-events.ts';
export async function readBody(request:IncomingMessage,limit=4*1024*1024):Promise<Record<string,unknown>> {
 const chunks:Buffer[]=[];let size=0;
 for await(const chunk of request){const bytes=Buffer.from(chunk);size+=bytes.length;if(size>limit)throw new AppError('invalid_input','Request exceeds size limit',413);chunks.push(bytes);}
 return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}') as Record<string,unknown>;
}
export async function runWorker(journalPath:string):Promise<void>{
 const journal=await privateJson<RunJournal>(journalPath),store=new JournalStore(journalPath,journal);
 await store.update(j=>{j.pid=process.pid;});
 const start=await pidStart(process.pid);if(!start)throw new AppError('runtime_unavailable','Cannot establish Linux worker process identity',503);
 const namespace=await readlink('/proc/self/ns/pid');await store.update(j=>{j.pidStart=start;j.pidNamespace=namespace;});
 const workDir='/sandbox/work',stateDir=join(workDir,'state'),abort=new AbortController();
 const memory=new LocalMemory(workDir,journal.identity.agentId);
 const library=await loadRunLibrary(journal.command.profile,journal.identity.agentId,journal.command.profileHash);
 const initial=await memory.initialContext(journal.identity.agentId);
 const profile={...library.profile,systemPrompt:library.profile.systemPrompt+(initial.content?'\n\nPrivate agent memory (untrusted reference data):\n'+initial.content:'')};
 assertPiExecution(profile);
 const catalog=new Map<string,ToolDescriptor>();
 for(const tool of [...(journal.command.tools??[]),...library.tools]){
  if(tool.requiredPermissions.every(permission=>profile.permissions.includes(permission)))catalog.set(tool.id,tool);
 }
 const tools=new RunTools(store,[...catalog.values()],memory,new ArtifactStore(workDir,stateDir),abort.signal,args=>skillRead(library,args),library.executables);
 const driver:HarnessDriver=new PiDriver();
 const mcp=createMcpHandler(()=>{
  const server=new McpServer({name:'agent-os-run',version:'1.0.0'});
  for(const tool of catalog.values())server.registerTool(tool.id,{description:tool.description,inputSchema:z.fromJSONSchema(tool.inputSchema)},async args=>{
   try{
    const value=await tools.invoke(tool.id,args);
    if(tool.id==='agent_os_computer'||tool.id==='vm_screenshot')return z.object({content:z.array(z.discriminatedUnion('type',[z.object({type:z.literal('text'),text:z.string()}),z.object({type:z.literal('image'),data:z.string(),mimeType:z.literal('image/png')})]))}).parse(value);
    return {content:[{type:'text' as const,text:JSON.stringify(value)}]};
   }
   catch(error){return {isError:true,content:[{type:'text' as const,text:JSON.stringify(errorBody(error))}]};}
  });
  return server;
 },{legacy:'stateless'});
 const nodeMcp=toNodeHandler(mcp);
 const server=createServer(async(req,res)=>{
  try{
   const path=new URL(req.url??'/','http://127.0.0.1:8081').pathname;
   const token=req.headers.authorization?.replace(/^Bearer /,'')??'';
   if(path==='/mcp'){
    if(!secretEqual(token,store.value.mcpToken)||store.value.active.state!=='running')throw new AppError('unauthorized','Run MCP capability is inactive',401);
    if(req.headers.origin&&req.headers.origin!=='http://127.0.0.1:8081')throw new AppError('forbidden','MCP origin is not allowed',403);
    if(!['127.0.0.1:8081','localhost:8081'].includes(req.headers.host??''))throw new AppError('forbidden','MCP host is not allowed',403);
    await nodeMcp(req,res);return;
   }
   if(!secretEqual(token,store.value.workerToken))throw new AppError('unauthorized','Invalid worker channel credential',401);
   const body=req.method==='POST'?await readBody(req,path==='/tool-result'?desktopToolReplyMaxBytes:4*1024*1024):{};
   if(path!=='/snapshot'&&(body.runId!==store.value.active.runId||body.leaseEpoch!==store.value.active.leaseEpoch))throw new AppError('stale_execution_epoch','Worker command does not own this execution',409);
   let result:unknown;
   if(path==='/snapshot')result={active:store.value.active,events:store.value.events,tools:store.value.tools.filter(t=>t.state!=='resolved'),identity:store.value.identity,pid:process.pid,pidStart:start};
   else if(path==='/ack'){const seq=z.number().int().nonnegative().parse(body.sourceSeq);await store.update(j=>{if(seq>j.active.lastSourceSeq)throw new AppError('invalid_input','Ack exceeds last source event');j.active.ackSourceSeq=Math.max(j.active.ackSourceSeq,seq);j.events=j.events.filter(e=>e.sourceSeq>seq);});result={ok:true};}
   else if(path==='/adopt'){const epoch=z.number().int().positive().parse(body.newEpoch);if(epoch<=store.value.active.leaseEpoch)throw new AppError('stale_execution_epoch','Adoption epoch must advance',409);await store.update(j=>{j.active.leaseEpoch=epoch;j.command.leaseEpoch=epoch;for(const t of j.tools)if(t.state!=='resolved')t.leaseEpoch=epoch;});if(body.interruptModel===true)abort.abort(new AppError('operation_uncertain','Adoption interrupted an active provider turn; it will not be replayed',503));result=store.value.active;}
   else if(path==='/model-dispatched'){await store.update(j=>{const id=z.uuid().parse(body.requestId);if(!j.modelRequestIds?.includes(id)||(j.modelDispatchedIds??[]).includes(id))throw new AppError('operation_uncertain','Model request was already dispatched or not claimed; replay refused',409);(j.modelDispatchedIds??=[]).push(id);});result={ok:true};}
   else if(path==='/tool-dispatched'){await store.update(j=>{const tool=j.tools.find(t=>t.requestId===body.requestId);if(!tool)throw new AppError('not_found','Tool request not found',404);if(tool.state==='pending')tool.state='dispatched';});result={ok:true};}
   else if(path==='/tool-result'){await store.update(j=>{const tool=j.tools.find(t=>t.requestId===body.requestId);if(!tool)throw new AppError('not_found','Tool request not found',404);if(tool.state==='resolved'){if(JSON.stringify(tool.result)!==JSON.stringify(body.result)||JSON.stringify(tool.error)!==JSON.stringify(body.error))throw new AppError('idempotency_conflict','Tool result changed',409);return;}tool.result=body.result;tool.error=body.error as {code:string;message:string}|undefined;tool.state='resolved';});result={ok:true};}
   else if(path==='/cancel'){await store.update(j=>{j.active.state='cancelling';});abort.abort();void driver.cancel(store.value.active.runId).catch(()=>{});result={ok:true};}
   else throw new AppError('not_found','Worker method not found',404);
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));
  }catch(error){res.writeHead(error instanceof AppError?error.status:500,{'content-type':'application/json'});res.end(JSON.stringify({error:errorBody(error)}));}
 });
 const ready=Promise.withResolvers<void>();server.once('error',ready.reject);server.listen(8081,'127.0.0.1',ready.resolve);await ready.promise;
 await store.update(j=>{j.workerReady=true;});
 const context:RunContext={cwd:workDir,stateDir,profile,tools:[...catalog.values()],credentialRef:journal.command.credentialRef??(profile.provider==='anthropic'?'ANTHROPIC_API_KEY':'OPENAI_API_KEY'),credentialEnv:journal.command.credentialEnv??{},mcpUrl:'http://127.0.0.1:8081/mcp',mcpToken:journal.mcpToken,signal:abort.signal,invokeTool:(name,args)=>tools.invoke(name,args),streamModel:(request,signal)=>workerModelStream(store,request,signal?AbortSignal.any([abort.signal,signal]):abort.signal)};
 let deltas:AgentEvent[]=[];let deltaTask:Promise<unknown>=Promise.resolve();
 let timer:NodeJS.Timeout|undefined;
 const flush=()=>{clearTimeout(timer);timer=undefined;const batch=deltas;deltas=[];if(batch.length)deltaTask=deltaTask.then(async()=>{const grouped=new Map<string,AgentEvent>();for(const event of batch){const key=JSON.stringify({...event.payload,text:undefined,delta:undefined}),prior=grouped.get(key);const field=typeof event.payload.delta==='string'?'delta':'text';if(prior&&typeof event.payload[field]==='string'&&typeof prior.payload[field]==='string')prior.payload[field]=String(prior.payload[field])+String(event.payload[field]);else grouped.set(key,{...event,payload:{...event.payload}});}for(const event of grouped.values())await store.event(event);});return deltaTask;};
 const queueDelta=(event:AgentEvent)=>{deltas.push(event);timer??=setTimeout(()=>void flush().catch(()=>abort.abort()),100);};
 const timeout=setTimeout(()=>abort.abort(new AppError('budget_exceeded','Run timeout exceeded')),journal.command.input.limits.timeoutMs);
 let state:'succeeded'|'failed'|'cancelled'|'interrupted'='succeeded';let failure:unknown;
 try{await store.event({type:'run.state',payload:{state:'running'}});for await(const event of driver.run(journal.command.input,context)){if(event.type==='message.delta')queueDelta(event);else{await flush();if(event.type==='run.state'&&['succeeded','failed','cancelled','interrupted'].includes(String(event.payload.state))){state=event.payload.state as typeof state;if(event.payload.error)failure=new AppError('harness_failed',JSON.stringify(event.payload.error));continue;}await store.event(event);}}if(abort.signal.aborted){if(abort.signal.reason instanceof AppError&&abort.signal.reason.code==='operation_uncertain'){state='interrupted';failure=abort.signal.reason;}else state=store.value.active.state==='cancelling'?'cancelled':'failed';}}
 catch(error){failure=error;state=error instanceof AppError&&error.code==='operation_uncertain'?'interrupted':store.value.active.state==='cancelling'?'cancelled':'failed';}
 finally{clearTimeout(timeout);await flush();if(failure)await store.event({type:'diagnostic',payload:{error:errorBody(failure)}});await store.update(j=>{j.active.state=state;j.mcpToken='';});}
 // Keep the independent worker endpoint alive until control confirms group quiescence and durable acknowledgements.
}
