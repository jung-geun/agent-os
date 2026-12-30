import {test} from 'vitest';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {request as httpRequest,type IncomingMessage} from 'node:http';
import Fastify,{type FastifyInstance} from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {SHARED_DESKTOP_MAX_BODY,SHARED_DESKTOP_MAX_EXTENT,SharedDesktopSnapshot,defaultSharedDesktopDocument,normalizeSharedPresentation,type SharedDesktopOperation} from '@agent-os/contracts/shared-desktop';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {SharedDesktopService} from '../../apps/control/src/shared-desktop.ts';
import {registerSharedDesktopRoutes} from '../../apps/control/src/shared-desktop-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

interface Harness {f:IntegrationFixture;app:FastifyInstance;principals:AgentPrincipalService;owner:Record<string,string>;cookie:string;port:number;close():Promise<void>}

/** Production-equivalent error mapping (apps/control/src/main.ts) including route body limits. */
function errors(app:FastifyInstance){
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});
  if(error instanceof Error&&'code' in error&&error.code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:{code:'payload_too_large'}});
  return reply.code(500).send({error:{code:'internal_error'}});
 });
}

async function harness(options:{presenceTtlMs?:number;ownerRecheckMs?:number}={}):Promise<Harness>{
 const f=await integrationFixture(),app=Fastify();
 try{
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));principals.install(app);errors(app);
  registerSharedDesktopRoutes(app,{shared:new SharedDesktopService(f.db,options.presenceTtlMs),auth,ownerRecheckMs:options.ownerRecheckMs});
  const password='fixture-'+randomUUID();
  await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const host=new URL(f.config.origin).host;
  const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));
  assert.equal(login.status,200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  const session=await auth.handler(new Request(f.config.origin+'/api/owner/session',{headers:{host,origin:f.config.origin,cookie}}));
  const {csrfToken}=await session.json() as {csrfToken:string};
  await app.listen({host:'127.0.0.1',port:0});const address=app.server.address();assert.ok(address&&typeof address!=='string');
  return {f,app,principals,cookie,port:address.port,owner:{cookie,host,origin:f.config.origin,'x-agent-os-csrf':csrfToken},async close(){await app.close();await f.close();}};
 }catch(error){await app.close();await f.close();throw error;}
}

async function ops(h:Harness,headers:Record<string,string>,operations:SharedDesktopOperation[],ids:{clientId?:string;operationId?:string}={}){
 return h.app.inject({method:'POST',url:'/api/shared-desktop/operations',headers,payload:{clientId:ids.clientId??randomUUID(),operationId:ids.operationId??randomUUID(),operations}});
}
async function applied(h:Harness,operations:SharedDesktopOperation[],ids:{clientId?:string;operationId?:string}={}){
 const response=await ops(h,h.owner,operations,ids);assert.equal(response.statusCode,200,response.body);
 return SharedDesktopSnapshot.parse(response.json());
}

interface Stream {events:{event:string;data:any}[];response:IncomingMessage;closed:Promise<void>;next(event:string,predicate?:(data:any)=>boolean,timeoutMs?:number):Promise<any>;close():void}
/** A real HTTP SSE client: frames are read from the socket exactly as a browser EventSource receives them. */
function stream(h:Harness,clientId:string,headers:Record<string,string>):Promise<Stream>{
 return new Promise((resolve,reject)=>{
  const request=httpRequest({host:'127.0.0.1',port:h.port,path:'/api/shared-desktop/events?clientId='+clientId,headers:{...headers,accept:'text/event-stream'}},response=>{
   if(response.statusCode!==200){let body='';response.on('data',chunk=>{body+=chunk;});response.on('end',()=>reject(Object.assign(new Error('SSE '+response.statusCode+' '+body),{status:response.statusCode})));return;}
   const events:{event:string;data:any}[]=[],waiters=new Set<()=>void>();let buffer='';
   const closed=new Promise<void>(done=>{response.once('close',()=>done());});
   response.setEncoding('utf8');
   response.on('data',(chunk:string)=>{
    buffer+=chunk;let index:number;
    while((index=buffer.indexOf('\n\n'))!==-1){
     const frame=buffer.slice(0,index);buffer=buffer.slice(index+2);
     const event=/^event: (.*)$/m.exec(frame)?.[1],data=/^data: (.*)$/m.exec(frame)?.[1];
     if(event&&data!==undefined)events.push({event,data:JSON.parse(data)});
    }
    for(const wake of [...waiters])wake();
   });
   let cursor=0;
   resolve({events,response,closed,close:()=>request.destroy(),next:(event,predicate=()=>true,timeoutMs=5000)=>new Promise((found,fail)=>{
    const check=()=>{
     while(cursor<events.length){const candidate=events[cursor++]!;if(candidate.event===event&&predicate(candidate.data)){waiters.delete(check);clearTimeout(timer);found(candidate.data);return;}}
    };
    const timer=setTimeout(()=>{waiters.delete(check);fail(new Error('Timed out waiting for '+event));},timeoutMs);
    waiters.add(check);check();
   })});
  });
  request.on('error',reject);request.end();
 });
}
const legacy=JSON.stringify({version:1,windows:[
 {app:'knowledge',path:'/knowledge?id=00000000-0000-4000-8000-000000000001&token=SECRET',rectangle:{x:2400,y:40,width:2600,height:700},maximized:false,minimized:false,scroll:{path:'/knowledge?id=00000000-0000-4000-8000-000000000001&token=SECRET',left:0,top:320}},
 {app:'control-panel',path:'/agent-settings/channels',rectangle:{x:100,y:90,width:990,height:720},maximized:true,minimized:false},
],order:['control-panel','knowledge'],activeApp:'knowledge',showingDesktop:false});

test('shared desktop is owner/screen only, seeds once, applies absolute per-app operations and idempotent retries',async()=>{
 const h=await harness();try{
  // Anonymous and tools principals cannot read or change the shared display.
  for(const [method,url] of [['GET','/api/shared-desktop'],['GET','/api/shared-desktop/events?clientId='+randomUUID()],['POST','/api/shared-desktop/operations'],['POST','/api/shared-desktop/presence']] as const){
   // Same-origin anonymous requests reach the session check; cross-origin writes are already refused earlier.
   const anonymous=await h.app.inject({method,url,headers:{host:h.owner.host!,origin:h.owner.origin!},...method==='POST'?{payload:{}}:{}});assert.equal(anonymous.statusCode,401,url);
  }
  const tools=await h.principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'}),bearer={authorization:'Bearer '+tools.token};
  assert.equal((await h.app.inject({url:'/api/shared-desktop',headers:bearer})).statusCode,403);
  assert.equal((await ops(h,bearer,[{op:'show-desktop'}])).statusCode,403);
  assert.equal((await h.app.inject({method:'POST',url:'/api/shared-desktop/presence',headers:bearer,payload:{clientId:randomUUID(),cursor:null}})).statusCode,403);
  // Owner writes require the CSRF token.
  const {['x-agent-os-csrf']:_csrf,...withoutCsrf}=h.owner;assert.equal((await ops(h,withoutCsrf,[{op:'show-desktop'}])).statusCode,403);
  assert.equal(agentRoutePolicy('POST','/api/shared-desktop/presence'),'deny');

  const empty=await h.app.inject({url:'/api/shared-desktop',headers:{cookie:h.cookie}});assert.equal(empty.statusCode,200);assert.equal(empty.headers['cache-control'],'no-store');
  assert.deepEqual(SharedDesktopSnapshot.parse(empty.json()),{revision:0,document:{version:1,canvas:{width:1600,height:900},windows:[],order:[],activeApp:null,showingDesktop:true,pins:['task-console','control-panel'],theme:'harbor'}});

  const seeded=await applied(h,[{op:'seed-once-if-absent',snapshot:legacy,pins:['docker','knowledge','memory','tasks','unknown','docker','approvals'],theme:'mist'}]);
  assert.equal(seeded.revision,1);
  assert.deepEqual(seeded.document.windows.map(window=>[window.app,window.path]),[['agent-vault','/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001'],['control-panel','/agent-settings/channels']],'the retired 지식 window migrates to the Agent Vault knowledge tab');
  const files=seeded.document.windows[0]!;
  assert.deepEqual(files.rectangle,{x:2400,y:40,width:2600,height:700},'legacy viewport geometry was already CSS pixels and stays inside the shared extent');
  assert.deepEqual(files.scroll,{path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',left:0,top:320});
  assert.deepEqual(seeded.document.pins,['docker','agent-vault'],'legacy 지식 pins become Agent Vault and the retired 승인 요청 pin is dropped');assert.equal(seeded.document.theme,'mist');
  assert.equal(seeded.document.activeApp,'agent-vault');assert.deepEqual(seeded.document.order,['control-panel','agent-vault']);
  assert.ok(!JSON.stringify(seeded.document).includes('SECRET'));
  // A second seed never overwrites the stored document.
  const reseed=await applied(h,[{op:'seed-once-if-absent',snapshot:JSON.stringify({version:1,windows:[],order:[],activeApp:null,showingDesktop:true}),theme:'slate'}]);
  assert.equal(reseed.revision,1);assert.deepEqual(reseed.document,seeded.document);

  // Explicit open, patch, maximize/minimize and focus.
  let snapshot=await applied(h,[{op:'open',app:'agents',path:'/agents/abc-123',rectangle:{x:300,y:100,width:700,height:500}}]);
  assert.equal(snapshot.revision,2);assert.equal(snapshot.document.activeApp,'agents');assert.deepEqual(snapshot.document.order,['control-panel','agent-vault','agents']);
  snapshot=await applied(h,[{op:'patch',app:'agents',minimized:true}]);
  assert.equal(snapshot.document.activeApp,'agent-vault','minimizing the active window activates the next visible one');
  snapshot=await applied(h,[{op:'focus',app:'agents'},{op:'patch',app:'agents',maximized:true}]);
  assert.deepEqual(snapshot.document.windows.find(window=>window.app==='agents'),{app:'agents',path:'/agents/abc-123',rectangle:{x:300,y:100,width:700,height:500},maximized:true,minimized:false});
  for(const [operation,code] of [[{op:'open',app:'agent-vault',path:'/sign-in?password=SECRET'},422],[{op:'patch',app:'agent-vault',path:'/agents'},422],[{op:'open',app:'tasks'},422],[{op:'pin',app:'tasks'},422]] as const){
   const refused=await ops(h,h.owner,[operation as SharedDesktopOperation]);assert.equal(refused.statusCode,code,JSON.stringify(operation));
  }
  const unknownApp=await h.app.inject({method:'POST',url:'/api/shared-desktop/operations',headers:h.owner,payload:{clientId:randomUUID(),operationId:randomUUID(),operations:[{op:'open',app:'terminal'}]}});assert.equal(unknownApp.statusCode,422);

  // Concurrent edits to different apps from different clients both survive; revisions serialize.
  const before=snapshot.revision;
  const [a,b]=await Promise.all([applied(h,[{op:'patch',app:'agent-vault',rectangle:{x:20,y:30,width:800,height:500}}]),applied(h,[{op:'patch',app:'control-panel',path:'/agent-settings/providers'}])]);
  assert.deepEqual([a.revision,b.revision].sort(),[before+1,before+2]);
  const merged=SharedDesktopSnapshot.parse((await h.app.inject({url:'/api/shared-desktop',headers:{cookie:h.cookie}})).json());
  assert.deepEqual(merged.document.windows.find(window=>window.app==='agent-vault')!.rectangle,{x:20,y:30,width:800,height:500});
  assert.equal(merged.document.windows.find(window=>window.app==='control-panel')!.path,'/agent-settings/providers');

  // A delayed move/scroll/focus after close never resurrects the window.
  const closed=await applied(h,[{op:'close',app:'agent-vault'}]);
  const stale=await applied(h,[{op:'patch',app:'agent-vault',rectangle:{x:1,y:1,width:400,height:300},scroll:{path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',left:0,top:10}},{op:'focus',app:'agent-vault'}]);
  assert.equal(stale.revision,closed.revision);assert.ok(!stale.document.windows.some(window=>window.app==='agent-vault'));

  // Lost-response retries reuse the operation id and do not reorder twice.
  const operationId=randomUUID();
  const focused=await applied(h,[{op:'focus',app:'control-panel'}],{operationId});
  await applied(h,[{op:'focus',app:'agents'}]);
  const retried=await applied(h,[{op:'focus',app:'control-panel'}],{operationId});
  assert.equal(retried.document.activeApp,'agents');assert.ok(retried.revision>focused.revision);
  const noOp=randomUUID();await applied(h,[{op:'focus',app:'agents'}],{operationId:noOp});
  await applied(h,[{op:'focus',app:'control-panel'}]);
  assert.equal((await applied(h,[{op:'focus',app:'agents'}],{operationId:noOp})).document.activeApp,'control-panel','a recorded no-op retry stays a no-op');
  assert.equal((await ops(h,h.owner,[{op:'show-desktop'}],{operationId})).statusCode,409,'an operation id cannot be reused for different operations');

  // Every current launcher can be pinned once; concurrent repeats preserve geometry edits.
  const pinned=await applied(h,(['agents','library','agent-vault','resource-monitor','macos-vm','external-agents','agent-screen','control-panel','task-console','model-connections'] as const).map(app=>({op:'pin' as const,app})));
  assert.equal(pinned.document.pins.length,11);
  const capped=await applied(h,[{op:'unpin',app:'docker'},{op:'pin',app:'docker'},{op:'pin',app:'external-agents'},{op:'patch',app:'agents',rectangle:{x:50,y:60,width:700,height:500}}]);
  assert.equal(capped.document.pins.length,11);assert.deepEqual(capped.document.windows.find(window=>window.app==='agents')!.rectangle,{x:50,y:60,width:700,height:500});
  const repeated=await applied(h,[{op:'pin',app:'control-panel'},{op:'patch',app:'agents',rectangle:{x:51,y:60,width:700,height:500}}]);
  assert.ok(repeated.document.pins.includes('control-panel'));assert.equal(new Set(repeated.document.pins).size,repeated.document.pins.length);assert.equal(repeated.document.windows.find(window=>window.app==='agents')!.rectangle.x,51);
  // Bounded input.
  const oversized=await h.app.inject({method:'POST',url:'/api/shared-desktop/operations',headers:{...h.owner,'content-type':'application/json'},payload:JSON.stringify({clientId:randomUUID(),operationId:randomUUID(),operations:[{op:'seed-once-if-absent',snapshot:'x'.repeat(SHARED_DESKTOP_MAX_BODY)}]})});
  assert.equal(oversized.statusCode,413);
  assert.equal((await ops(h,h.owner,Array.from({length:33},()=>({op:'show-desktop'} as const)))).statusCode,422);
  assert.equal((await h.app.inject({method:'POST',url:'/api/shared-desktop/presence',headers:h.owner,payload:{clientId:randomUUID(),cursor:{x:1,y:1},label:'x'.repeat(2048)}})).statusCode,413);
 }finally{await h.close();}
});

test('agent screens see redacted placeholders, cannot change owner-only apps, and cannot take another peer identity',async()=>{
 const h=await harness();try{
  await applied(h,[{op:'open',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001'},{op:'open',app:'docker'},{op:'open',app:'tasks',path:'/tasks/task-9'},{op:'open',app:'external-agents',path:'/external-agents?tab=remote&connection='+randomUUID()+'&session=main:private'},{op:'patch',app:'agent-vault',scroll:{path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001',left:0,top:44}},{op:'focus',app:'tasks'}]);
  const screen=await h.principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'screen'}),bearer={authorization:'Bearer '+screen.token};
  const seen=SharedDesktopSnapshot.parse((await h.app.inject({url:'/api/shared-desktop',headers:bearer})).json());
  assert.deepEqual(seen.document.windows.map(window=>[window.app,window.path,window.scroll]),[['agent-vault','/vault',undefined],['docker','/docker',undefined],['external-agents','/external-agents',undefined]]);
  assert.equal(seen.document.activeApp,'external-agents','a hidden task window is never reported active');
  assert.ok(!JSON.stringify(seen).includes('private'));
  for(const operation of [{op:'focus',app:'docker'},{op:'close',app:'external-agents'},{op:'open',app:'macos-vm'},{op:'open',app:'tasks',path:'/tasks/other'},{op:'theme',theme:'slate'},{op:'seed-once-if-absent',theme:'slate'}] as SharedDesktopOperation[]){
   assert.equal((await ops(h,bearer,[operation])).statusCode,403,JSON.stringify(operation));
  }
  const moved=await ops(h,bearer,[{op:'patch',app:'agent-vault',rectangle:{x:40,y:40,width:600,height:400}},{op:'focus',app:'agent-vault'}]);
  assert.equal(moved.statusCode,200);assert.equal(SharedDesktopSnapshot.parse(moved.json()).document.windows.find(window=>window.app==='agent-vault')!.path,'/vault','responses to screens stay redacted');
  const owner=SharedDesktopSnapshot.parse((await h.app.inject({url:'/api/shared-desktop',headers:{cookie:h.cookie}})).json());
  assert.equal(owner.document.activeApp,'agent-vault');assert.equal(owner.document.windows.find(window=>window.app==='agent-vault')!.path,'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000001','the owner route is untouched by a screen geometry edit');
  // The owner's live client id cannot be joined, written or reported by another principal.
  const ownerClient=randomUUID(),ownerStream=await stream(h,ownerClient,{cookie:h.cookie});
  try{
   await assert.rejects(stream(h,ownerClient,bearer),(error:{status?:number})=>error.status===403);
   assert.equal((await ops(h,bearer,[{op:'show-desktop'}],{clientId:ownerClient})).statusCode,403);
   const screenStream=await stream(h,randomUUID(),bearer);
   const redacted=await screenStream.next('snapshot');assert.ok(!JSON.stringify(redacted).includes('private'));
   await applied(h,[{op:'patch',app:'agent-vault',path:'/vault?tab=knowledge&id=00000000-0000-4000-8000-000000000002'}]);
   const live=await screenStream.next('snapshot',data=>data.revision>redacted.revision);assert.ok(!JSON.stringify(live).includes('secret'));
   screenStream.close();
  }finally{ownerStream.close();}
 }finally{await h.close();}
});

test('live SSE delivers snapshots and presence join/leave, expires idle cursors and stops after owner sign-out',async()=>{
 const h=await harness({presenceTtlMs:400,ownerRecheckMs:200});try{
  const first=randomUUID(),second=randomUUID();
  assert.equal((await h.app.inject({method:'POST',url:'/api/shared-desktop/presence',headers:h.owner,payload:{clientId:first,cursor:{x:5,y:5}}})).statusCode,409,'presence requires a live stream');
  const a=await stream(h,first,{cookie:h.cookie});
  const initial=await a.next('snapshot');assert.equal(initial.revision,0);
  await a.next('presence',data=>data.peers.some((peer:any)=>peer.clientId===first&&peer.kind==='owner'));
  const b=await stream(h,second,{cookie:h.cookie});
  await a.next('presence',data=>data.peers.length===2);
  await b.next('snapshot');
  // A's edit reaches B without polling.
  await applied(h,[{op:'open',app:'agent-vault'}],{clientId:first});
  const delivered=await b.next('snapshot',data=>data.revision===1);
  assert.deepEqual(delivered.document.windows.map((window:any)=>window.app),['agent-vault']);
  // Cursor presence in logical coordinates, identity bound server-side.
  const moved=await h.app.inject({method:'POST',url:'/api/shared-desktop/presence',headers:h.owner,payload:{clientId:first,cursor:{x:800,y:450}}});assert.equal(moved.statusCode,200);
  await b.next('presence',data=>data.peers.some((peer:any)=>peer.clientId===first&&peer.cursor?.x===800&&peer.cursor.y===450));
  assert.equal((await h.app.inject({method:'POST',url:'/api/shared-desktop/presence',headers:h.owner,payload:{clientId:first,cursor:{x:2400,y:1300}}})).statusCode,200,'large workspaces publish cursors beyond the retired 1600×900 canvas');
  assert.equal((await h.app.inject({method:'POST',url:'/api/shared-desktop/presence',headers:h.owner,payload:{clientId:first,cursor:{x:SHARED_DESKTOP_MAX_EXTENT+1,y:0}}})).statusCode,422);
  // Idle cursors expire; the peer itself stays while its stream is open.
  await b.next('presence',data=>data.peers.some((peer:any)=>peer.clientId===first&&peer.cursor===null),3000);
  // Leaving removes the peer for everyone.
  a.close();
  await b.next('presence',data=>!data.peers.some((peer:any)=>peer.clientId===first));
  // Sign-out revokes delivery: the stream is closed by the periodic owner recheck.
  await h.f.db.sql`DELETE FROM auth_session WHERE user_id=${h.f.ownerId}`;
  await Promise.race([b.closed,new Promise((_resolve,reject)=>setTimeout(()=>reject(new Error('stream outlived the owner session')),3000))]);
  assert.equal((await h.app.inject({url:'/api/shared-desktop',headers:{cookie:h.cookie}})).statusCode,401);
 }finally{await h.close();}
});

test('forward presentation migration prefers canonical windows, maps VM state and retires only files/voice presentation',async()=>{
 const f=await integrationFixture();
 try{
  const rectangle={x:120,y:80,width:800,height:600};
  const window=(app:string,path:string,x=120)=>({app,path,rectangle:{...rectangle,x},maximized:false,minimized:false,scroll:{path,left:12,top:90}});
  const document={...defaultSharedDesktopDocument(),windows:[
   window('workspace','/workspace?session=private',10),
   window('external-agents','/external-agents?tab=remote&connection=private',240),
   window('linux-computer','/linux-computer?session=private',400),
   window('files','/files?path=Documents'),
   window('voice-call','/voice'),
   window('control-panel','/agent-settings/voice'),
  ],order:['workspace','linux-computer','external-agents','files','voice-call','control-panel'],activeApp:'files',showingDesktop:false,pins:['workspace','external-agents','files','voice','linux-computer','macos-vm','agents']};
  const stored={document,recent:[{id:randomUUID(),hash:'a'.repeat(64)}]};
  await f.db.sql`INSERT INTO settings(key,value) VALUES('shared-desktop',${f.db.sql.json(stored)})`;
  // Through the migration runner, as an install applies it: SQLite 3.54 (Node 24.24+) refuses the file as written and gets its flattened form.
  const reapply=async()=>{await f.db.sql`DELETE FROM aos_migrations WHERE name='0016_shared_desktop_presentation.sql'`;await f.db.migrate();};
  await reapply();
  const [row]=await f.db.sql`SELECT value,revision FROM settings WHERE key='shared-desktop'`;
  const migrated=SharedDesktopSnapshot.parse({revision:Number(row!.revision),document:row!.value.document});
  assert.deepEqual(migrated.document,normalizeSharedPresentation(document));
  assert.deepEqual(migrated.document.windows.map(entry=>[entry.app,entry.path,entry.rectangle.x]),[['external-agents','/external-agents?tab=remote',240],['macos-vm','/macos-vm',400],['control-panel','/agent-settings',120]]);
  assert.deepEqual(migrated.document.order,['external-agents','macos-vm','control-panel']);
  assert.deepEqual(migrated.document.pins,['external-agents','macos-vm','agents']);
  assert.equal(migrated.document.activeApp,'control-panel');
  for(const entry of migrated.document.windows)assert.deepEqual(entry.scroll,{path:entry.path,left:12,top:90});
  assert.deepEqual(row!.value.recent,[]);
  await reapply();
  const [again]=await f.db.sql`SELECT value,revision FROM settings WHERE key='shared-desktop'`;
  assert.deepEqual(again,row,'the forward migration is idempotent');
  // Backup imports and the local seed apply the same one-way conversion.
  await f.db.sql`UPDATE settings SET value=${f.db.sql.json(stored)} WHERE key='shared-desktop'`;
  const service=new SharedDesktopService(f.db);
  try{assert.deepEqual((await service.load()).document,migrated.document);}finally{await service.close();}
 }finally{await f.close();}
});
