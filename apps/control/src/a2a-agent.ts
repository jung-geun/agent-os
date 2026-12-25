import {createHash} from 'node:crypto';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {McpMode,a2aCardPath,a2aEndpointPath,a2aProtocolVersion,mcpLimits} from '@agent-os/contracts/mcp-agent';
import {NativeEffort,type NativeEvent} from '@agent-os/contracts/native-agent';
import {toolBrief} from '@agent-os/contracts/native-activity';
import {currentAgentAuthority} from './agent-principal.ts';
import {classifyClient} from './compat-api-routes.ts';
import type {ExternalAgentAccess} from './external-agent-access.ts';
import {admitExternal,errorText,readOnlyRefusal,type McpAgentTasks,type McpClient,type McpClientService,type McpRunRow} from './mcp-agent.ts';

/*
 * AgentOS as an A2A server (docs/mcp-server.md): the Agent2Agent protocol 1.0, JSON-RPC over HTTP with SSE streams, on top of the same
 * task service as the MCP endpoint (McpAgentTasks). Nothing about running, asking, approving or limits is decided here; this file only
 * translates between A2A's shapes and that service, whose client holds an A2A token (never an MCP or API token).
 *
 * How the two models fit:
 *  - contextId is an AgentOS conversation. An A2A task is one piece of work in it, named by the run that started it.
 *  - A2A tasks are over once completed, failed or canceled: a message to one is refused (UnsupportedOperationError). A message with the
 *    contextId alone starts the next task in the same conversation, which remembers the ones before.
 *  - A message with the taskId of a working task is a follow-up; of a task that waits for input, the answer to its question.
 *  - Answers and follow-ups may be runs of their own (the owner can answer on the web too). They belong to the task they continue.
 *
 * Push notifications are not offered: calling an address a client names would let it reach the owner's network (SSRF).
 */
const rpc={parse:-32700,request:-32600,method:-32601,params:-32602,internal:-32603,agentos:-32000,taskNotFound:-32001,notCancelable:-32002,noPush:-32003,unsupported:-32004,contentType:-32005,version:-32009} as const;
const errorInfo='type.googleapis.com/google.rpc.ErrorInfo',badRequest='type.googleapis.com/google.rpc.BadRequest';
class A2aError extends Error {
 constructor(readonly code:number,message:string,readonly data:Record<string,unknown>[]=[]){super(message);}
}
/** An error the specification names; the reason is its name in capitals. */
const known=(code:number,reason:string,message:string,metadata:Record<string,string>={})=>new A2aError(code,message,[{'@type':errorInfo,reason,domain:'a2a-protocol.org',metadata}]);
const own=(code:number,reason:string,message:string)=>new A2aError(code,message,[{'@type':errorInfo,reason:reason.toUpperCase(),domain:'agentos',metadata:{}}]);
const invalid=(field:string,description:string)=>new A2aError(rpc.params,'Invalid parameters: '+field+' — '+description,[{'@type':badRequest,fieldViolations:[{field,description}]}]);
const taskNotFound=(id:string)=>known(rpc.taskNotFound,'TASK_NOT_FOUND','Task not found',id?{taskId:id.slice(0,100)}:{});
const noPush=()=>known(rpc.noPush,'PUSH_NOTIFICATION_NOT_SUPPORTED','Push notifications are not supported. Use SubscribeToTask or poll GetTask.');

const taskStates=['TASK_STATE_SUBMITTED','TASK_STATE_WORKING','TASK_STATE_COMPLETED','TASK_STATE_FAILED','TASK_STATE_CANCELED','TASK_STATE_INPUT_REQUIRED','TASK_STATE_REJECTED','TASK_STATE_AUTH_REQUIRED'] as const;
type TaskState=typeof taskStates[number];
const terminal=(state:TaskState)=>state==='TASK_STATE_COMPLETED'||state==='TASK_STATE_FAILED'||state==='TASK_STATE_CANCELED';

const Text=z.string().max(200);
const Metadata=z.record(z.string(),z.unknown());
const Part=z.object({text:z.string().optional(),raw:z.unknown().optional(),url:z.unknown().optional(),data:z.unknown().optional(),mediaType:Text.optional(),metadata:Metadata.optional()});
const Message=z.object({messageId:Text.min(1),contextId:Text.optional(),taskId:Text.optional(),role:z.literal('ROLE_USER'),parts:z.array(Part).min(1).max(100),metadata:Metadata.optional()});
const HistoryLength=z.number().int().min(0).optional();
const SendParams=z.object({message:Message,metadata:Metadata.optional(),configuration:z.object({acceptedOutputModes:z.array(Text).max(50).optional(),taskPushNotificationConfig:z.unknown().optional(),historyLength:HistoryLength,returnImmediately:z.boolean().optional()}).optional()});
const TaskParams=z.object({id:Text.min(1),historyLength:HistoryLength});
const ListParams=z.object({contextId:Text.optional(),status:z.enum(taskStates).optional(),pageSize:z.number().int().min(1).max(100).optional(),pageToken:z.string().max(300).optional(),historyLength:HistoryLength,
 statusTimestampAfter:z.iso.datetime({offset:true}).optional(),includeArtifacts:z.boolean().optional()});
/** What AgentOS takes beside the message, in `metadata.agentos` of the request or the message: the same choices as the MCP tools. */
const Options=z.object({
 title:z.string().trim().min(1).max(120).optional(),cwd:z.string().trim().min(1).max(4096).optional(),model:z.string().trim().min(1).max(200).optional(),
 effort:NativeEffort.optional(),mode:McpMode.optional(),outputSchema:Metadata.optional(),
 delivery:z.enum(['followUp','steer']).optional(),askId:z.string().min(1).max(100).optional(),values:z.array(z.string().max(2000)).max(30).optional(),
}).strict();
type Options=z.infer<typeof Options>;

interface Unit {id:string;contextId:string;runs:McpRunRow[]}
type Ask=Awaited<ReturnType<McpAgentTasks['status']>>['questions'][number];
interface A2aTask {id:string;contextId:string;status:{state:TaskState;timestamp:string;message?:Record<string,unknown>};artifacts?:Record<string,unknown>[];metadata?:Record<string,unknown>}
interface Following {signal:AbortSignal;/** The client as it is now; throws once its token or this connection is closed. */fresh:()=>Promise<McpClient>;beatMs:number;beat?:()=>void}

const keyHash=(value:string)=>createHash('sha256').update(value).digest('base64url');
const newKey=(messageId:string)=>'a2a:n:'+keyHash(messageId);
const nextKey=(taskId:string,messageId:string)=>'a2a:c:'+taskId+':'+keyHash(messageId).slice(0,24);
/** A run that carries on the work before it: an answer (from the client or the owner) or a continuation after a restart. */
const continues=(run:McpRunRow)=>/^mcp:[^:]+:answer:/.test(run.key)||/^(?:resume-notice|upgrade-resume|notice):/.test(run.key)||/^(?:\[AgentOS\] 질문 |\[(?:투표|설문) 결과\] |질문: )/.test(run.head);

/** Groups the runs of each conversation (oldest first) into A2A tasks. */
export function a2aUnits(runs:readonly McpRunRow[]):Map<string,Unit>{
 const units=new Map<string,Unit>(),latest=new Map<string,Unit>();
 for(const run of runs){
  const named=/^mcp:[^:]+:a2a:c:([0-9a-f-]{36}):/.exec(run.key)?.[1];
  const target=(named?units.get(named):null)??(continues(run)?latest.get(run.taskId):null);
  if(target&&target.contextId===run.taskId){target.runs.push(run);continue;}
  const unit:Unit={id:run.runId,contextId:run.taskId,runs:[run]};
  units.set(unit.id,unit);latest.set(run.taskId,unit);
 }
 return units;
}

export class A2aTasks {
 /** Messages that answered a question, newest last: their runs are keyed by the question, so a retry is recognised here. */
 private readonly answered=new Set<string>();
 constructor(private readonly tasks:McpAgentTasks){}

 private async units(client:McpClient){return a2aUnits(await this.tasks.runs(client));}
 private async unit(client:McpClient,id:string):Promise<Unit>{const unit=(await this.units(client)).get(id);if(!unit)throw taskNotFound(id);return unit;}
 private asksOf(unit:Unit,asks:readonly Ask[]){const ids=new Set(unit.runs.map(run=>run.runId));return asks.filter(ask=>ask.taskId===unit.contextId&&ids.has(ask.runId));}
 private stateOf(unit:Unit,asks:readonly Ask[]):{state:TaskState;timestamp:string}{
  const last=unit.runs.at(-1)!,busy=unit.runs.some(run=>run.state==='running'||run.state==='queued');
  if(asks.length&&(busy||last.state==='succeeded'))return {state:'TASK_STATE_INPUT_REQUIRED',timestamp:asks[0]!.askedAt};
  if(busy)return {state:unit.runs.length===1&&last.state==='queued'?'TASK_STATE_SUBMITTED':'TASK_STATE_WORKING',timestamp:last.startedAt??last.createdAt};
  return {state:last.state==='succeeded'?'TASK_STATE_COMPLETED':last.state==='cancelled'?'TASK_STATE_CANCELED':'TASK_STATE_FAILED',timestamp:last.finishedAt??last.createdAt};
 }
 private say(unit:Unit,id:string,text:string,metadata?:Record<string,unknown>){return {messageId:id,contextId:unit.contextId,taskId:unit.id,role:'ROLE_AGENT',parts:[{text,mediaType:'text/plain'}],...metadata?{metadata}:{}};}
 private question(unit:Unit,ask:Ask){
  const {fields,note,answers}=ask as {fields?:string[];note?:string;answers?:string[]};
  const lines=[ask.question,...ask.options.map(option=>'- '+option),...(fields??[]).map((field,index)=>(index+1)+'. '+field),...note?[note]:[]];
  return this.say(unit,ask.askId,lines.join('\n'),{agentos:{askId:ask.askId,kind:ask.kind,options:ask.options,canAnswer:ask.canAnswer,...answers?{answers}:{},...fields?{fields}:{}}});
 }
 private async view(client:McpClient,unit:Unit):Promise<A2aTask>{
  const last=unit.runs.at(-1)!,status=await this.tasks.status(client,{taskId:unit.contextId,runId:last.runId},{includeReply:true}),asks=this.asksOf(unit,status.questions),{state,timestamp}=this.stateOf(unit,asks);
  const artifacts:Record<string,unknown>[]=[];
  for(const run of unit.runs.filter(item=>item.state==='succeeded').slice(-10)){
   const one=run.runId===last.runId?status:await this.tasks.status(client,{taskId:unit.contextId,runId:run.runId},{includeReply:true});
   if(one.answer)artifacts.push({artifactId:'answer-'+run.runId,name:'answer',parts:[{text:one.answer,mediaType:'text/plain'}],...one.reportedReply?{metadata:{agentos:{reply:one.reportedReply}}}:{}});
   if('output' in one)artifacts.push({artifactId:'output-'+run.runId,name:'output',description:'The answer as JSON, checked against outputSchema',parts:[{data:one.output,mediaType:'application/json'}]});
  }
  const message=state==='TASK_STATE_INPUT_REQUIRED'?this.question(unit,asks[0]!):state==='TASK_STATE_FAILED'?this.say(unit,'error-'+last.runId,status.run?.error??(last.state==='interrupted'?'AgentOS가 다시 시작되어 작업이 멈췄습니다.':'작업이 실패했습니다.')):null;
  return {id:unit.id,contextId:unit.contextId,status:{state,timestamp,...message?{message}:{}},artifacts,
   metadata:{agentos:{title:status.title,runId:last.runId,turns:status.run?.turns??0,tokens:status.run?.tokens??0,progress:status.progress,...'outputErrors' in status?{outputErrors:status.outputErrors}:{},
    ...asks.length>1?{openQuestions:asks.map(ask=>({askId:ask.askId,question:ask.question,canAnswer:ask.canAnswer}))}:{}}}};
 }
 async get(client:McpClient,params:unknown){const {id}=TaskParams.parse(params);return this.view(client,await this.unit(client,id));}

 async list(client:McpClient,params:unknown){
  const input=ListParams.parse(params??{}),size=Math.min(input.pageSize??50,input.includeArtifacts?20:100);
  const {questions}=await this.tasks.questions(client,{}),after=input.statusTimestampAfter?Date.parse(input.statusTimestampAfter):null;
  const all=[...(await this.units(client)).values()].map(unit=>({unit,...this.stateOf(unit,this.asksOf(unit,questions))}))
   .filter(item=>(!input.contextId||item.unit.contextId===input.contextId)&&(!input.status||item.state===input.status)&&(after===null||Date.parse(item.timestamp)>=after))
   .sort((a,b)=>b.timestamp.localeCompare(a.timestamp)||b.unit.id.localeCompare(a.unit.id));
  let rest=all;
  if(input.pageToken){
   const [time,id]=Buffer.from(input.pageToken,'base64url').toString('utf8').split(' ');
   if(!time||!id||Number.isNaN(Date.parse(time)))throw invalid('pageToken','not a token from an earlier ListTasks answer');
   rest=all.filter(item=>item.timestamp<time||item.timestamp===time&&item.unit.id<id);
  }
  const page=rest.slice(0,size),last=page.at(-1);
  const tasks=await Promise.all(page.map(async({unit,state,timestamp})=>input.includeArtifacts?this.view(client,unit):{id:unit.id,contextId:unit.contextId,status:{state,timestamp}}));
  return {tasks,nextPageToken:last&&rest.length>size?Buffer.from(last.timestamp+' '+last.unit.id).toString('base64url'):'',pageSize:size,totalSize:all.length};
 }

 async cancel(client:McpClient,params:unknown){
  this.tasks.needAgent(client);
  const {id}=TaskParams.parse(params),unit=await this.unit(client,id),active=unit.runs.filter(run=>run.state==='running'||run.state==='queued');
  if(!active.length)throw known(rpc.notCancelable,'TASK_NOT_CANCELABLE','The task has no work to cancel.',{taskId:id});
  // Queued follow-ups first, so none starts when the working run ends.
  for(const run of active.reverse())await this.tasks.cancel(client,{taskId:unit.contextId,runId:run.runId});
  await this.tasks.result(client,{taskId:unit.contextId,runId:unit.runs.at(-1)!.runId,wait:true,timeoutSec:10});
  return this.view(client,await this.unit(client,id));
 }

 private read(params:unknown){
  const {message,metadata,configuration}=SendParams.parse(params);
  if(configuration?.taskPushNotificationConfig)throw noPush();
  const accepted=configuration?.acceptedOutputModes;
  if(accepted?.length&&!accepted.some(mode=>['text/plain','text/*','application/json','application/*','*/*'].includes(mode.toLowerCase())))throw known(rpc.contentType,'CONTENT_TYPE_NOT_SUPPORTED','AgentOS answers with text/plain and application/json.');
  const texts:string[]=[];let schema:unknown=null,values:string[]|null=null;
  for(const [index,part] of message.parts.entries()){
   const has=(['text','raw','url','data'] as const).filter(name=>name in part);
   if(has.length!==1)throw invalid('message.parts['+index+']','exactly one of text, raw, url and data');
   if(has[0]==='raw'||has[0]==='url')throw known(rpc.contentType,'CONTENT_TYPE_NOT_SUPPORTED','File parts are not supported. Send text or data; AgentOS does not fetch addresses from a message.');
   if(has[0]==='text')texts.push(part.text!);
   else{texts.push(JSON.stringify(part.data,null,1));if(Array.isArray(part.data)&&part.data.every(item=>typeof item==='string'))values=part.data as string[];}
   if(part.metadata?.schema)schema=part.metadata.schema;
  }
  const text=texts.join('\n\n').trim();
  if(!text)throw invalid('message.parts','the message is empty');
  const parsed=Options.safeParse({...(metadata?.agentos as object|null),...(message.metadata?.agentos as object|null)});
  if(!parsed.success)throw invalid('metadata.agentos',parsed.error.issues.slice(0,3).map(issue=>(issue.path.join('.')||'agentos')+': '+issue.message).join('; '));
  const options:Options=parsed.data;
  if(schema&&!options.outputSchema){const found=Metadata.safeParse(schema);if(!found.success)throw invalid('message.parts.metadata.schema','a JSON Schema object');options.outputSchema=found.data;}
  if(values&&!options.values)options.values=values;
  return {message,text,options,immediately:configuration?.returnImmediately===true};
 }
 /** Starts, continues or answers; returns the A2A task the message went into. */
 private async deliver(client:McpClient,params:unknown):Promise<{id:string;immediately:boolean}>{
  this.tasks.needAgent(client);
  const {message,text,options,immediately}=this.read(params);
  if(!message.taskId&&!message.contextId){
   const {title,cwd,model,effort,mode,outputSchema}=options;
   const made=await this.tasks.create(client,{instruction:text,title,cwd,model,effort,mode,outputSchema,idempotencyKey:newKey(message.messageId)});
   return {id:made.run!.runId,immediately};
  }
  for(const name of ['cwd','model','effort','mode','title','outputSchema'] as const)if(name in options)throw invalid('metadata.agentos.'+name,'only with the first message of a conversation');
  const units=await this.units(client);
  if(!message.taskId){
   if(![...units.values()].some(unit=>unit.contextId===message.contextId))throw invalid('message.contextId','unknown context');
   const sent=await this.tasks.send(client,{taskId:message.contextId!,instruction:text,delivery:'followUp',idempotencyKey:newKey(message.messageId)});
   return {id:sent.run!.runId,immediately};
  }
  const unit=units.get(message.taskId);
  if(!unit)throw taskNotFound(message.taskId);
  if(message.contextId&&message.contextId!==unit.contextId)throw invalid('message.contextId','does not match the task');
  // The same message again (a retry): what it did stands.
  const key=nextKey(unit.id,message.messageId),answerKey=client.id+':'+key;
  if(this.answered.has(answerKey)||unit.runs.some(run=>run.key.endsWith(':'+key)))return {id:unit.id,immediately};
  const asks=this.asksOf(unit,(await this.tasks.questions(client,{taskId:unit.contextId})).questions),{state}=this.stateOf(unit,asks);
  if(terminal(state))throw known(rpc.unsupported,'UNSUPPORTED_OPERATION','The task is over. Send the message with its contextId and no taskId to go on in the same conversation.',{taskId:unit.id,contextId:unit.contextId});
  if(state==='TASK_STATE_INPUT_REQUIRED'){
   const ask=options.askId?asks.find(item=>item.askId===options.askId):asks.find(item=>item.canAnswer)??asks[0];
   if(!ask)throw invalid('metadata.agentos.askId','no open question of this task');
   const values=options.values??(ask.kind==='survey'?text.split('\n').map(line=>line.trim()).filter(Boolean):null);
   // Confirmation cards included: McpAgentTasks.answer refuses them from anyone but a trusted client.
   await this.tasks.answer(client,{taskId:unit.contextId,askId:ask.askId,answer:text,...values?{values}:{}});
   this.answered.add(answerKey);
   if(this.answered.size>1000)this.answered.delete(this.answered.values().next().value!);
  }else await this.tasks.send(client,{taskId:unit.contextId,instruction:text,delivery:options.delivery??'followUp',idempotencyKey:key});
  return {id:unit.id,immediately};
 }

 /**
  * Follows a task until it is over or needs an answer, reading it anew after each event that can change it. A question that was already
  * open at the start is waited out: the owner may answer it. Every beat re-checks the token, so a revoked client's wait ends too.
  */
 private async track(client:McpClient,id:string,options:Following&{task?:(task:A2aTask)=>void;progress?:(unit:Unit,event:NativeEvent)=>void}):Promise<A2aTask>{
  const first=await this.unit(client,id);
  let current=client,dirty=false,wake=()=>{};
  const stop=await this.tasks.follow(client,first.contextId,event=>{
   if(event.type==='tool.start')options.progress?.(first,event);
   if(event.type.startsWith('run.')&&event.type!=='run.usage'){dirty=true;wake();}
  });
  const read=async()=>this.view(current,await this.unit(current,id));
  const aborted=()=>wake();
  options.signal.addEventListener('abort',aborted,{once:true});
  try{
   let task=await read(),beatAt=Date.now()+options.beatMs;
   options.task?.(task);
   const askedBefore=task.status.state==='TASK_STATE_INPUT_REQUIRED'?task.status.message?.messageId:null;
   while(!options.signal.aborted){
    const {state,message}=task.status;
    if(terminal(state)){
     // An answer given elsewhere may start the task's next run just after this one ended.
     await new Promise(done=>setTimeout(done,100));
     task=await read();
     if(terminal(task.status.state))return task;
     options.task?.(task);
     continue;
    }
    if(state==='TASK_STATE_INPUT_REQUIRED'&&message?.messageId!==askedBefore)return task;
    if(!dirty)await new Promise<void>(done=>{
     const timer=setTimeout(done,Math.max(1,beatAt-Date.now()));
     wake=()=>{clearTimeout(timer);done();};
    });
    if(options.signal.aborted)break;
    if(Date.now()>=beatAt){current=await options.fresh();options.beat?.();beatAt=Date.now()+options.beatMs;}
    dirty=false;
    task=await read();
    options.task?.(task);
   }
   return task;
  }finally{stop();options.signal.removeEventListener('abort',aborted);}
 }

 async send(client:McpClient,params:unknown,options:Following):Promise<A2aTask>{
  const {id,immediately}=await this.deliver(client,params);
  return immediately?this.view(client,await this.unit(client,id)):this.track(client,id,options);
 }

 /** SendStreamingMessage and SubscribeToTask: refusals come before the stream opens; then the task first and what changes, in order. */
 async open(client:McpClient,method:'SendStreamingMessage'|'SubscribeToTask',params:unknown){
  let id:string;
  if(method==='SubscribeToTask'){
   id=TaskParams.parse(params).id;
   if(terminal((await this.view(client,await this.unit(client,id))).status.state))throw known(rpc.unsupported,'UNSUPPORTED_OPERATION','The task is over. Read it with GetTask.',{taskId:id});
  }else id=(await this.deliver(client,params)).id;
  return async(write:(event:Record<string,unknown>)=>void,options:Following)=>{
   const sent=new Set<string>();let started=false,seen='',steps=0;
   const changes=(task:A2aTask)=>{
    const ids={taskId:task.id,contextId:task.contextId},mark=task.status.state+' '+String(task.status.message?.messageId??'');
    if(!started){started=true;seen=mark;for(const item of task.artifacts??[])sent.add(String(item.artifactId));write({task});return;}
    for(const artifact of task.artifacts??[])if(!sent.has(String(artifact.artifactId))){sent.add(String(artifact.artifactId));write({artifactUpdate:{...ids,artifact,append:false,lastChunk:true}});}
    if(mark!==seen){seen=mark;write({statusUpdate:{...ids,status:task.status}});}
   };
   const progress=(unit:Unit,event:NativeEvent)=>{
    if(!started)return;
    const payload=(typeof event.payload==='string'?JSON.parse(event.payload):event.payload) as {name?:unknown;input?:unknown},brief=toolBrief(String(payload.name??''),payload.input,{max:120});
    seen='TASK_STATE_WORKING ';
    write({statusUpdate:{taskId:id,contextId:unit.contextId,status:{state:'TASK_STATE_WORKING',timestamp:event.at,message:this.say(unit,'step-'+(++steps)+'-'+event.seq,this.tasks.guard(brief.arg?brief.name+' '+brief.arg:brief.name))}}});
   };
   const last=await this.track(client,id,{...options,task:changes,progress});
   if(!options.signal.aborted)changes(last);
  };
 }
}

/** The public card: what AgentOS does and how to sign in, and nothing about this install (no paths, projects, models, names, version). */
export const a2aCard=(origin:string)=>({
 name:'AgentOS',
 description:'A personal agent operating system. Hand it a task in plain language (coding, research, file work); it works on its own, asks when it needs something, and returns the result as an artifact.',
 supportedInterfaces:[{url:origin+a2aEndpointPath,protocolBinding:'JSONRPC',protocolVersion:a2aProtocolVersion}],
 version:'1.0.0',
 capabilities:{streaming:true,pushNotifications:false,extendedAgentCard:false},
 securitySchemes:{bearer:{httpAuthSecurityScheme:{scheme:'Bearer',description:'An A2A token issued by the owner of this AgentOS.'}}},
 securityRequirements:[{schemes:{bearer:{list:[]}}}],
 defaultInputModes:['text/plain','application/json'],defaultOutputModes:['text/plain','application/json'],
 skills:[
  {id:'coding',name:'Coding',description:'Reads, writes and tests code in a working folder the owner allows.',tags:['code','tests','refactoring'],examples:['Fix the failing tests and explain the cause.']},
  {id:'research',name:'Research',description:'Looks things up, compares sources and writes a summary.',tags:['research','web','summary'],examples:['Compare these two libraries and recommend one.']},
  {id:'files',name:'File work',description:'Organises, converts and summarises documents.',tags:['files','documents'],examples:['Summarise the notes in this folder.']},
 ],
});

export interface A2aRouteDeps {
 clients:McpClientService;tasks:McpAgentTasks;access:ExternalAgentAccess;onError?:(error:unknown)=>void;
 /** How often an open answer shows it is alive and re-checks the token. */
 beatMs?:number;
}
const RpcId=z.union([z.string().max(200),z.number(),z.null()]);
const Envelope=z.object({jsonrpc:z.literal('2.0'),id:RpcId,method:z.string().min(1).max(100),params:z.unknown().optional()});
const maxStreams=100,maxStreamsPerClient=10;

export function registerA2aRoutes(app:FastifyInstance,deps:A2aRouteDeps){
 const {clients,access}=deps,a2a=new A2aTasks(deps.tasks),beatMs=deps.beatMs??15_000;
 const streams=new Map<AbortController,string>();
 const bodyOf=(id:unknown,error:A2aError)=>({jsonrpc:'2.0',id,error:{code:error.code,message:error.message,...error.data.length?{data:error.data}:{}}});
 const translate=(error:unknown):{http:number;error:A2aError;code:string}=>{
  if(error instanceof A2aError)return {http:200,error,code:String(error.data[0]?.reason??error.code)};
  const {code,message}=errorText(error);
  if(code==='internal_error'){deps.onError?.(error);return {http:200,error:own(rpc.internal,code,'Internal error'),code};}
  if(code==='not_found')return {http:200,error:taskNotFound(''),code};
  if(code==='invalid_input'||code==='invalid_output_schema'||code==='model_not_found')return {http:200,error:new A2aError(rpc.params,message,[{'@type':badRequest,fieldViolations:[{field:'params',description:message}]}]),code};
  return {http:code===readOnlyRefusal?403:code==='revoked_token'?401:200,error:own(rpc.agentos,code,message),code};
 };
 app.get(a2aCardPath,async(request,reply)=>{
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new AppError('forbidden','에이전트 자격 증명으로는 쓸 수 없습니다.',403);
  const {network}=classifyClient(request);
  access.assert('a2a',network);
  const text=JSON.stringify(a2aCard(await access.originFor(network,request.headers.host))),etag='"'+keyHash(text).slice(0,27)+'"';
  // Private and short: the address in it depends on where the client is, and the owner may switch the connection off.
  reply.headers({'cache-control':'private, max-age=60',vary:'Host',etag});
  if(request.headers['if-none-match']===etag)return reply.code(304).send();
  return reply.type('application/json').send(text);
 });
 const answer=async(request:FastifyRequest,reply:FastifyReply)=>{
  reply.header('cache-control','no-store');
  const door=await admitExternal(request,{clients,access});
  if('refused' in door){const {status,code,message,headers}=door.refused;return reply.code(status).headers(headers).send(bodyOf(null,own(rpc.agentos,code,message)));}
  const {client,network}=door;let id:unknown=null,method='',taskId:string|null=null;
  const record=(ok:boolean,code:string|null)=>clients.record({clientId:client.id,clientName:client.name,tool:method||'a2a',taskId,runId:null,ok,code});
  const gone=new AbortController();
  reply.raw.once('close',()=>gone.abort());
  // The token, the switch and this network's place in the scope, as they are now.
  const following:Following={signal:gone.signal,beatMs,fresh:async()=>{const now=await clients.current(client.id);access.assert('a2a',network);return now;}};
  try{
   let json:unknown;
   try{json=JSON.parse(String(request.body??''));}catch{throw new A2aError(rpc.parse,'Invalid JSON payload');}
   const sentId=RpcId.safeParse((json as {id?:unknown}|null)?.id);
   if(sentId.success)id=sentId.data;
   const envelope=Envelope.safeParse(json);
   if(!envelope.success)throw new A2aError(rpc.request,Array.isArray(json)?'Batches are not supported.':'Request payload validation error');
   method=envelope.data.method;
   const wanted=String(request.headers['a2a-version']??(request.query as Record<string,unknown>|null)?.['A2A-Version']??'').trim();
   if(!/^1\.0(?:\.\d+)?$/.test(wanted))throw known(rpc.version,'VERSION_NOT_SUPPORTED','A2A version '+(wanted.slice(0,20)||'0.3 (no A2A-Version header)')+' is not supported. Send A2A-Version: '+a2aProtocolVersion+'.',{supportedVersions:a2aProtocolVersion});
   const {params}=envelope.data;
   const done=(result:unknown,task?:A2aTask)=>{taskId=task?.contextId??null;record(true,null);return reply.send({jsonrpc:'2.0',id,result});};
   switch(method){
    case 'SendMessage':{const task=await a2a.send(client,params,following);return done({task},task);}
    case 'GetTask':{const task=await a2a.get(client,params);return done(task,task);}
    case 'ListTasks':return done(await a2a.list(client,params));
    case 'CancelTask':{const task=await a2a.cancel(client,params);return done(task,task);}
    case 'SendStreamingMessage':case 'SubscribeToTask':{
     if(streams.size>=maxStreams||[...streams.values()].filter(owner=>owner===client.id).length>=maxStreamsPerClient)throw new AppError('too_many_streams','열어 둔 스트림이 너무 많습니다 (클라이언트당 '+maxStreamsPerClient+'개).',429,true);
     streams.set(gone,client.id);
     try{
      const stream=await a2a.open(client,method,params);
      record(true,null);
      reply.hijack();
      const send=(text:string)=>{if(!reply.raw.writableEnded&&!reply.raw.destroyed)reply.raw.write(text);};
      reply.raw.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','x-accel-buffering':'no'});
      try{await stream(event=>send('data: '+JSON.stringify({jsonrpc:'2.0',id,result:event})+'\n\n'),{...following,beat:()=>send(': alive\n\n')});}
      catch(error){send('data: '+JSON.stringify(bodyOf(id,translate(error).error))+'\n\n');}
      reply.raw.end();
      return reply;
     }finally{streams.delete(gone);}
    }
    case 'CreateTaskPushNotificationConfig':case 'GetTaskPushNotificationConfig':case 'ListTaskPushNotificationConfigs':case 'DeleteTaskPushNotificationConfig':throw noPush();
    case 'GetExtendedAgentCard':throw known(rpc.unsupported,'UNSUPPORTED_OPERATION','There is no extended agent card.');
    default:throw new A2aError(rpc.method,'Method not found');
   }
  }catch(error){
   const failed=translate(error);
   record(false,failed.code);
   if(failed.http===403)reply.header('www-authenticate','Bearer realm="agentos-a2a", error="'+readOnlyRefusal+'", scope="agent"');
   if(failed.http===401)reply.header('www-authenticate','Bearer realm="agentos-a2a", error="invalid_token"');
   return reply.code(failed.http).send(bodyOf(id,failed.error));
  }
 };
 app.register(async scope=>{
  // Read as text, so a body that is not JSON gets JSON-RPC's own error.
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser(['application/json','application/a2a+json'],{parseAs:'string',bodyLimit:mcpLimits.maxBody},(_request,body,done)=>done(null,body));
  scope.setErrorHandler((error,_request,reply)=>{
   const status=(error as {statusCode?:number}).statusCode??(error instanceof AppError?error.status:500),client=status>=400&&status<500;
   if(!client)deps.onError?.(error);
   return reply.code(client?status:500).header('cache-control','no-store').send(bodyOf(null,new A2aError(client?rpc.request:rpc.internal,status===413?'The request is larger than 1 MiB.':status===415?'Send Content-Type: application/json.':status===429?'Too many requests.':client?'Invalid request':'Internal error')));
  });
  scope.post(a2aEndpointPath,{bodyLimit:mcpLimits.maxBody},answer);
 });
 // A stream must not hold up a restart: the client reads the task again or follows it anew afterwards.
 app.addHook('preClose',async()=>{for(const stream of [...streams.keys()])stream.abort();deps.tasks.close();});
}
