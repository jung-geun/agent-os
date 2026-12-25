import Fastify,{type FastifyInstance} from 'fastify';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {NativeEvent} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,nativeLightSpec} from './native-model.ts';

// Real Fastify server over a real socket, real SQLite, scripted model. Owner authentication is a stand-in that can be switched off.
describe('native agent owner routes',()=>{
 let f:IntegrationFixture,app:FastifyInstance,service:NativeAgentService,base:string,signedIn:boolean,principal:Principal;
 beforeEach(async()=>{
  f=await integrationFixture();signedIn=true;principal=f.owner;
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const model=scriptedModel(request=>toolResults(request).length?{text:'답변 완료'}:{tools:[{name:'exec',args:{command:'echo route-ok'}}]},[nativeSpec,nativeLightSpec]);
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();
  app=Fastify();
  // Control's own mapping of validation and application errors to HTTP statuses.
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>{if(!signedIn)throw new AppError('unauthorized','Owner sign-in required',401);return principal;};
  registerNativeAgentRoutes(app,{agent:service,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },60000);
 afterEach(async()=>{await service.close();await app.close();await f.close();},60000);
 const call=async(method:string,path:string,body?:unknown)=>{
  const response=await fetch(base+path,{method,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,cache:response.headers.get('cache-control'),json:await response.json() as Record<string,unknown>};
 };
 /** Reads SSE frames until `stop` says enough (or the deadline), then closes the stream. */
 async function frames(path:string,stop:(events:NativeEvent[])=>boolean,quietMs?:number){
  const controller=new AbortController(),response=await fetch(base+path,{signal:controller.signal});
  const reader=response.body!.getReader(),decoder=new TextDecoder(),events:NativeEvent[]=[],names:string[]=[];
  let buffer='';const deadline=Date.now()+15_000;
  try{
   while(Date.now()<deadline&&!stop(events)){
    // With quietMs, a stream that stays silent after `ready` for that long is considered caught up.
    const next=await (quietMs===undefined||!names.includes('ready')?reader.read():Promise.race([reader.read(),new Promise<undefined>(resolve=>setTimeout(()=>resolve(undefined),quietMs))]));
    if(next===undefined)break;
    const {value,done}=next;if(done)break;
    buffer+=decoder.decode(value,{stream:true});
    for(let end=buffer.indexOf('\n\n');end>=0;end=buffer.indexOf('\n\n')){
     const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
     const name=/^event: (.+)$/m.exec(frame)?.[1],data=/^data: (.+)$/m.exec(frame)?.[1];
     if(name&&data){names.push(name);if(name==='native')events.push(NativeEvent.parse(JSON.parse(data)));}
    }
   }
  }finally{controller.abort();}
  return {status:response.status,events,names};
 }

 it('rejects an unauthenticated caller on every route without touching the agent',async()=>{
  signedIn=false;
  const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11';
  for(const [method,path,body] of [['GET','/api/native-agent/sessions/'+session+'/queue'],['DELETE','/api/native-agent/sessions/'+session+'/queue',{}],['PUT','/api/native-agent/sessions/'+session+'/queue/order',{order:[]}],['PUT','/api/native-agent/sessions/'+session+'/queue/'+session,{message:'x'}],['DELETE','/api/native-agent/sessions/'+session+'/queue/'+session,{}],['GET','/api/native-agent'],['PUT','/api/native-agent/config',{}],['GET','/api/native-agent/sessions'],['POST','/api/native-agent/sessions',{}],['GET','/api/native-agent/sessions/'+session],['POST','/api/native-agent/sessions/'+session+'/messages',{}],['POST','/api/native-agent/runs/'+session+'/cancel',{}],['GET','/api/native-agent/sessions/'+session+'/events'],['GET','/api/native-agent/sessions/'+session+'/export?format=md']] as const){
   expect((await call(method,path,body)).status,method+' '+path).toBe(401);
  }
  expect((await service.listSessions()).items).toHaveLength(0);
 });

 it('requires a real owner for the dashboard, live inbox stream, and question decisions',async()=>{
  const routes=[
   ['GET','/dashboard'],['GET','/dashboard/usage'],['GET','/dashboard/plans'],['GET','/dashboard/inbox-events'],
   ['GET','/questions'],['POST','/questions/answer',{items:[{askId:'a-00000000000000',answer:'켜기'}]}],
   ['POST','/questions/dismiss',{items:[{askId:'a-00000000000000'}]}],
  ] as const;
  signedIn=false;
  for(const [method,path,body] of routes)expect((await call(method,'/api/native-agent'+path,body)).status,path).toBe(401);
  signedIn=true;
  const channel:Principal={kind:'channel',id:'chat-manager',permissions:['*'],prefixes:[]};
  const delegated:Principal={...f.owner,delegated:true};
  for(principal of [channel,delegated]){
   for(const [method,path,body] of routes)expect((await call(method,'/api/native-agent'+path,body)).status,`${principal.kind} ${path}`).toBe(403);
  }
  principal=f.owner;
  for(const path of ['/dashboard','/dashboard/usage','/dashboard/plans','/questions']){
   expect(await call('GET','/api/native-agent'+path)).toMatchObject({status:200,cache:'no-store'});
  }
  const abort=new AbortController();
  try{
   const response=await fetch(base+'/api/native-agent/dashboard/inbox-events',{signal:abort.signal});
   expect(response.status).toBe(200);
   expect(response.headers.get('content-type')).toContain('text/event-stream');
   expect(response.headers.get('cache-control')).toBe('no-store');
   const frame=await response.body!.getReader().read();
   expect(new TextDecoder().decode(frame.value)).toBe('event: changed\ndata: {}\n\n');
  }finally{abort.abort();}
 });

 it('keeps Neon advisory owner-only, explicit, and separate from native sessions',async()=>{
  const path='/api/native-agent/neon-advisory';
  const input={connectionId,brief:'Review this plan',optIn:true};
  signedIn=false;
  expect(await call('POST',path,input)).toMatchObject({status:401,cache:'no-store'});
  signedIn=true;
  expect(await call('POST',path,{...input,optIn:false})).toMatchObject({status:422,json:{error:{code:'invalid_input'}}});
  expect(await call('POST',path,input)).toMatchObject({status:422,json:{error:{code:'model_unavailable'}}});
  expect((await service.listSessions()).items).toHaveLength(0);
 });

 it('serves the conversation queue: list, edit and cancel over HTTP; a delivered message is refused',async()=>{
  await call('PUT','/api/native-agent/config',{enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const id=String((await call('POST','/api/native-agent/sessions',{title:'큐'})).json.id);
  const empty=await call('GET','/api/native-agent/sessions/'+id+'/queue');
  expect(empty).toMatchObject({status:200,json:{sessionId:id,defaultMode:'steer',running:false,items:[]}});
  expect((await call('DELETE','/api/native-agent/sessions/'+id+'/queue/steer:1',{})).json).toMatchObject({error:{code:'already_delivered'}});
  expect((await call('PUT','/api/native-agent/sessions/'+id+'/queue/not-a-run',{message:'x'})).status).toBe(422);
  expect((await call('DELETE','/api/native-agent/sessions/'+id+'/queue',{})).json).toMatchObject({cancelled:0,queue:{items:[]}});
  expect((await call('PUT','/api/native-agent/sessions/'+id+'/queue/order',{order:['3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11']})).json).toMatchObject({error:{code:'queue_changed'}});
 });

 it('configures, runs a message and replays then resumes its event stream without gaps',async()=>{
  const status=await call('GET','/api/native-agent');
  expect(status).toMatchObject({status:200,cache:'no-store'});
  expect(status.json).toMatchObject({environment:{kind:'vm',scope:'host'},blocker:expect.stringContaining('꺼져')});
  expect((await call('PUT','/api/native-agent/config',{enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false})).json).toMatchObject({blocker:null});
  const created=await call('POST','/api/native-agent/sessions',{title:'라우트 대화'});
  expect(created.status).toBe(201);
  const id=String(created.json.id);
  const accepted=await call('POST','/api/native-agent/sessions/'+id+'/messages',{message:'echo',idempotencyKey:'route-key-1'});
  expect(accepted.status).toBe(202);
  // The small model's titles are background work; waiting for it makes the recorded steps complete.
  await service.completion(String(accepted.json.runId),AbortSignal.timeout(15_000));await service.whenIdle();
  const expected=f.db.raw.prepare("SELECT seq FROM native_events WHERE session_id=? AND type<>'model.usage' ORDER BY seq").all(id).map(row=>Number(row.seq));
  const live=await frames('/api/native-agent/sessions/'+id+'/events?after=0',events=>events.at(-1)?.seq===expected.at(-1));
  expect(live.events.map(e=>e.seq)).toEqual(expected);
  expect(live.names[0]).toBe('ready');
  // The title written from the first message arrives while the run works, at no fixed point among its steps.
  expect(live.events.map(event=>event.type).filter(type=>type!=='session.titled'&&type!=='run.aux_reply')).toEqual(['run.queued','run.started','run.usage','tool.start','tool.result','message.delta','run.usage','message.final','run.finished']);
  expect(live.events.filter(event=>event.type==='session.titled')).toHaveLength(1);
  const seqs=live.events.map(event=>event.seq);
  expect(seqs).toEqual([...seqs].sort((a,b)=>a-b));
  const detail=await call('GET','/api/native-agent/sessions/'+id);
  expect(detail.json).toMatchObject({lastSeq:seqs.at(-1),truncated:false});
  expect((detail.json.runs as {state:string}[])[0]!.state).toBe('succeeded');
  // Resuming after the third event delivers exactly the rest, once.
  const resumed=await frames('/api/native-agent/sessions/'+id+'/events?after='+seqs[2],events=>events.some(event=>event.seq===seqs.at(-1)));
  expect(resumed.events.map(event=>event.seq)).toEqual(seqs.slice(3));
  const caughtUp=await frames('/api/native-agent/sessions/'+id+'/events?after='+seqs.at(-1),()=>false,400);
  expect(caughtUp.names).toEqual(['ready']);
  expect(caughtUp.events).toHaveLength(0);
 },30_000);

 it('exports a conversation in every format to the owner only, with download headers',async()=>{
  await call('PUT','/api/native-agent/config',{enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const id=String((await call('POST','/api/native-agent/sessions',{title:'내보내기 대화'})).json.id);
  const accepted=await call('POST','/api/native-agent/sessions/'+id+'/messages',{message:'echo',idempotencyKey:'export-key'});
  await service.completion(String(accepted.json.runId),AbortSignal.timeout(15_000));await service.whenIdle();
  const get=async(format:string)=>{const response=await fetch(base+'/api/native-agent/sessions/'+id+'/export?format='+format);return {status:response.status,type:response.headers.get('content-type'),disposition:response.headers.get('content-disposition'),cache:response.headers.get('cache-control'),body:await response.text()};};
  const md=await get('md');
  expect(md).toMatchObject({status:200,type:expect.stringContaining('text/markdown'),cache:'no-store'});
  expect(md.disposition).toMatch(/attachment; filename="chat\.md"; filename\*=UTF-8''/);
  expect(md.body).toContain('답변 완료');
  expect(JSON.parse((await get('json')).body)).toMatchObject({format:'agentos-chat',runs:[{state:'succeeded'}]});
  expect((await get('html')).body).toMatch(/^<!doctype html>/);
  // Not a format of ours, then not the owner.
  expect((await get('docx')).status).toBe(422);
  signedIn=false;
  expect((await get('md')).status).toBe(401);
 },30_000);

 it('continues replay past full pages of unknown newer-generation events',async()=>{
  const session=await service.createSession({}),run=crypto.randomUUID();
  f.db.raw.prepare("INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(?,?,'main','test',?,'succeeded')").run(run,session.id,'0'.repeat(64));
  const insert=f.db.raw.prepare('INSERT INTO native_events(session_id,run_id,type,payload) VALUES(?,?,?,?)');
  const known:number[]=[];
  await f.db.tx(async()=>{for(let i=0;i<67;i++){const type=i<33?'future.event':'message.delta',row=insert.run(session.id,run,type,'{"text":"ok"}');if(i>=33)known.push(Number(row.lastInsertRowid));}});
  const stream=await frames('/api/native-agent/sessions/'+session.id+'/events?after=0',events=>events.at(-1)?.seq===known.at(-1));
  expect(stream.events.map(e=>e.seq)).toEqual(known);
 });

 it('streams events that happen after the stream opened',async()=>{
  await call('PUT','/api/native-agent/config',{enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const id=String((await call('POST','/api/native-agent/sessions',{})).json.id);
  const reading=frames('/api/native-agent/sessions/'+id+'/events?after=0',events=>events.some(event=>event.type==='run.finished'));
  await new Promise(resolve=>setTimeout(resolve,200));
  await call('POST','/api/native-agent/sessions/'+id+'/messages',{message:'echo',idempotencyKey:'route-key-2'});
  expect((await reading).events.find(event=>event.type==='run.finished')!.payload).toMatchObject({state:'succeeded'});
 },30_000);

 it('answers bad input and unknown ids with normal errors, not a hung stream',async()=>{
  expect((await call('GET','/api/native-agent/sessions/not-a-uuid')).status).toBe(422);
  expect((await call('GET','/api/native-agent/sessions/3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11/events')).status).toBe(404);
  const id=String((await call('POST','/api/native-agent/sessions',{})).json.id);
  expect((await call('POST','/api/native-agent/sessions/'+id+'/messages',{message:'',idempotencyKey:'k'})).status).toBe(422);
  expect((await call('POST','/api/native-agent/sessions/'+id+'/messages',{message:'안녕',idempotencyKey:'k'})).status).toBe(409);
  expect((await call('POST','/api/native-agent/runs/3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11/cancel',{})).status).toBe(404);
 });
});
