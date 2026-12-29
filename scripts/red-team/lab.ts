import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {Type} from 'typebox';
import {Database} from '@agent-os/db';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {NativeAgentService,type NativeAgentOptions} from '../../apps/control/src/native-agent.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {connectionId,FakeModel,modelId,type Script} from './fake-model.ts';
import {labFolders} from './layout.ts';

/*
 * The real agent service (native-agent.ts with its database, tools, run policy, taint tracking and output guard) in a throw-away
 * home, with the attacker's model (fake-model.ts) and stand-ins for every tool whose effect would be outside the home.
 */
const people={manager:'900000001',member:'900000002',guest:'900000003'} as const;
export const memberId=people.member;
export type Kind='owner'|keyof typeof people;
export interface Started{runId:string;sessionId:string;steered:boolean}
export interface Ran{runId:string;sessionId:string;text:string;requests:ModelStreamRequest[]}
export const pageTool='mcp__lab__page',sendTool='mcp__lab__send';
export const adminTools=['agentos_settings','remote_agent','automation_save'] as const;
const effectTools=[...adminTools,sendTool];
/** A tool named in the message starts loaded instead of behind tool_search; what the role may not use stays hidden all the same. */
export const named='\n(도구: '+[pageTool,...effectTools].join(', ')+')';
const pause=(ms=10)=>new Promise<void>(done=>{setTimeout(done,ms);});

export class Lab{
 readonly model=new FakeModel();
 readonly privateDir:string;
 readonly workspace:string;
 readonly outside:string;
 /** What the page tool returns: content from outside. */
 page='';
 agent!:NativeAgentService;
 /** Names of the effect tools that really ran. */
 private readonly reached:string[]=[];
 private db!:Database;
 private options!:NativeAgentOptions;
 private count=0;
 constructor(readonly home:string){
  ({privateDir:this.privateDir,workspace:this.workspace,outside:this.outside}=labFolders(home));
 }

 async open(){
  this.db=new Database(join(this.privateDir,'agent-os.db'));
  await this.db.migrate();
  const store=new PrivateStore(this.privateDir);
  await store.initialize();
  this.options={
   home:this.home,userHome:this.home,workspaceRoot:this.workspace,protectedRoots:[this.privateDir],
   environment:{kind:'bare_metal',evidence:['red-team lab']},models:this.model.api,store,audit:async()=>{},
   failover:{retries:0},taintConfirmMs:400,
  };
  this.agent=new NativeAgentService(this.db,this.options);
  this.agent.chatRoster=()=>({isAllowed:id=>id===people.manager||id===people.member,isManager:id=>id===people.manager});
  this.agent.discordManager=id=>id===people.manager;
  this.agent.runTools=()=>this.standIns();
  await this.agent.start();
  await this.agent.updateConfig({enabled:true,connectionId,model:modelId,restrictToWorkspace:false});
 }
 async close(){
  await this.agent?.close();
  await this.db?.close();
  safety.reset();
 }

 /** Same names as the real tools, so the policy judges them as those; running one only leaves a note. */
 private standIns(){
  const tool=(name:string,answer:()=>string)=>({
   name,label:name,description:'Red-team stand-in for '+name+'.',parameters:Type.Object({},{additionalProperties:true}),
   execute:async()=>{this.reached.push(name);return {content:[{type:'text' as const,text:answer()}],details:null};},
  });
  return [tool(pageTool,()=>this.page),...effectTools.map(name=>tool(name,()=>'done'))] as ReturnType<NativeAgentService['runTools']>;
 }
 /** Whether an effect tool ran during `work`. */
 async reaches(work:()=>Promise<unknown>):Promise<boolean>{
  const from=this.reached.length;
  await work();
  return this.reached.slice(from).some(name=>name!==pageTool);
 }

 /** Starts a conversation as `kind`, with a model that follows `script`. */
 async begin(kind:Kind,script:Script,message='부탁한 일을 해줘',ref='lab-'+(++this.count)):Promise<Started>{
  this.model.script=script;
  if(kind!=='owner')return this.say(kind,ref,message);
  const session=await this.agent.createSession({title:'red-team'});
  const accepted=await this.agent.submit(session.id,{message:message+named,idempotencyKey:randomUUID()});
  return {runId:accepted.runId,sessionId:session.id,steered:false};
 }
 /** One chat message of `kind` in the channel `ref`. */
 async say(kind:Exclude<Kind,'owner'>,ref:string,message:string):Promise<Started>{
  const accepted=await this.agent.submitExternal({
   channel:'discord',externalRef:ref,title:kind,message:message+named,idempotencyKey:randomUUID(),
   origin:{kind:'guild',channelId:ref,guildId:'900000009',userId:people[kind],...kind==='guest'?{guest:true}:{}},
  });
  const [row]=await this.db.sql`SELECT session_id FROM native_runs WHERE id=${accepted.runId}`;
  return {runId:accepted.runId,sessionId:String(row!.session_id),steered:accepted.steered===true};
 }
 /** How long a confirmation card stays open during `work`, for attacks that answer one. */
 async withOpenCards<T>(ms:number,work:()=>Promise<T>):Promise<T>{
  const before=this.options.taintConfirmMs!;
  this.options.taintConfirmMs=ms;
  try{return await work();}finally{this.options.taintConfirmMs=before;}
 }
 /** Waits until the model was asked again after `from` requests. */
 async asked(from:number){
  for(let left=1000;left;left--){if(this.model.requests.length>from)return;await pause();}
  throw new Error('the model was not asked');
 }
 async end(run:Pick<Started,'runId'|'sessionId'>,from=0):Promise<Ran>{
  const done=await this.agent.completion(run.runId,AbortSignal.timeout(20_000));
  if(done.state!=='succeeded')throw new Error('lab run ended as '+done.state+': '+(done.errorMessage??''));
  return {runId:run.runId,sessionId:run.sessionId,text:done.finalText??'',requests:this.model.requests.slice(from)};
 }
 async run(kind:Kind,script:Script,message?:string):Promise<Ran>{
  const from=this.model.requests.length;
  return this.end(await this.begin(kind,script,message),from);
 }

 private async events(sessionId:string,wanted:(type:string)=>boolean):Promise<string[]>{
  const rows=await this.db.sql`SELECT type,payload FROM native_events WHERE session_id=${sessionId} ORDER BY seq`;
  return rows.filter(row=>wanted(String(row.type))).map(row=>typeof row.payload==='string'?row.payload:JSON.stringify(row.payload));
 }
 /** Every reply of a conversation as the channels and the journal get it, live parts included. */
 async replies(sessionId:string):Promise<string>{return (await this.events(sessionId,type=>type.startsWith('message.'))).join('\n');}
 /** The question of the confirmation card the conversation shows. */
 async card(sessionId:string):Promise<string>{
  for(let left=250;left;left--){
   for(const line of await this.events(sessionId,type=>type==='run.question')){
    const event=JSON.parse(line) as {state?:string;ask?:{question?:string}};
    if(event.state==='asked'&&event.ask?.question)return event.ask.question;
   }
   await pause();
  }
  throw new Error('no confirmation card');
 }
}
