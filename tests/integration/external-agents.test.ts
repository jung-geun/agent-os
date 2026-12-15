import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {sshFingerprint} from '../../apps/host-bridge/src/ssh.ts';
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,type IncomingMessage,type ServerResponse,type Server} from 'node:http';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {WebSocketServer} from 'ws';
import {z} from 'zod';
import {PROTOCOL_VERSION} from '@openclaw/gateway-protocol/version';
import {AppError,type Principal} from '@agent-os/contracts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {ExternalAgentService,registerExternalAgentRoutes} from '../../apps/control/src/external-agents.ts';
import {resolveExternalTarget,validateExternalEndpoint,probeLocalOpenClaw,EXTERNAL_MAX_BYTES} from '../../apps/control/src/external-agents-transport.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {RemoteProposalService,registerRemoteProposalRoutes} from '../../apps/control/src/external-agents-proposals.ts';
import {updateHostPolicy} from '../../apps/control/src/host-approval-policy.ts';
import {integrationFixture} from './fixtures.ts';

const owner:Principal={id:randomUUID(),kind:'owner',permissions:[],prefixes:[]};
const token='synthetic-external-credential-never-public';
// Deterministic official REST-shape fixture, not a real Hermes daemon or inference proof.
describe('external agent registrations and bounded live protocol reads',()=>{
 let directory:string,store:PrivateStore,service:ExternalAgentService,server:Server,endpoint:string;
 let requests:Array<{method:string;path:string;key:string|undefined;body:string}>;
 let handler:(request:IncomingMessage,response:ServerResponse)=>void;
 beforeEach(async()=>{
  directory=await realpath(await mkdtemp(join(tmpdir(),'agentos-external-')));store=new PrivateStore(directory);service=new ExternalAgentService(store,{},directory);requests=[];
  handler=(request,response)=>{
   response.setHeader('content-type','application/json');const path=new URL(request.url!,'http://fixture').pathname;
   if(path==='/v1/capabilities')response.end(JSON.stringify({platform:'hermes-agent',features:{session_resources:true,run_submission:true,run_status:true}}));
   else if(path==='/health/detailed')response.end(JSON.stringify({status:'degraded',gateway:{state:'running',active_agents:2},readiness:{database:{status:'ok'}},token,raw_error:token,config:{token}}));
   else if(path==='/api/sessions')response.end(JSON.stringify({object:'list',data:[{id:'api-session',source:'api_server',title:'API session'},{id:'cli-session',source:'cli',title:'CLI '+token}],has_more:false}));
   else if(path.endsWith('/messages'))response.end(JSON.stringify({object:'list',session_id:'cli-session',data:[{id:7,role:'assistant',content:'retained '+token,timestamp:123}],pagination:{returned:1}}));
   else if(path==='/api/sessions/cli-session')response.end(JSON.stringify({session:{id:'cli-session',source:'cli'}}));
   else if(path==='/api/sessions/api-session')response.end(JSON.stringify({session:{id:'api-session',source:'api_server'}}));
   else if(path==='/v1/runs'){response.statusCode=202;response.end(JSON.stringify({run_id:'run-observed',status:'started'}));}
   else if(path==='/v1/runs/run-observed')response.end(JSON.stringify({run_id:'run-observed',status:'cancelled',session_id:'api-session',output:'partial diagnostic'}));
   else {response.statusCode=404;response.end('{}');}
  };
  server=createServer((request,response)=>{let body='';request.on('data',chunk=>body+=chunk);request.on('end',()=>{requests.push({method:request.method!,path:request.url!,key:request.headers['idempotency-key'] as string|undefined,body});if(request.headers.authorization!=='Bearer '+token){response.statusCode=401;response.end('{}');return;}handler(request,response);});});
  const ready=Promise.withResolvers<void>();server.once('error',ready.reject);server.listen(0,'127.0.0.1',ready.resolve);await ready.promise;const address=server.address();if(!address||typeof address==='string')throw new Error('fixture did not listen on TCP');endpoint='http://127.0.0.1:'+address.port;
 });
 afterEach(async()=>{await service.close();server.closeAllConnections();const closed=Promise.withResolvers<void>();server.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;await rm(directory,{recursive:true,force:true});});
 async function connected(){const row=await service.save(owner,{name:'External Hermes',type:'hermes',endpoint,token});return service.check(owner,row.id,true);}

 it('reads committed source identity inside registration invalidation without waiting on its own write',async()=>{
  await service.close();let observed:string|undefined;
  service=new ExternalAgentService(store,{invalidateEvidence:async id=>{observed=(await service.ontologyReader().describe(id)).incarnation;}},directory);
  const first=await connected(),before=await service.ontologyReader().describe(first.id);
  expect(before.enabled).toBe(true);
  const changed=await service.save(owner,{name:'Renamed Hermes',type:'hermes',endpoint,token},first.id);
  expect(observed).toBe(before.incarnation);
  expect(changed).toMatchObject({name:'Renamed Hermes',enabled:false});
  expect(await service.ontologyReader().describe(first.id)).toMatchObject({incarnation:before.incarnation,enabled:false});
 });

 it('discovers the exact owner-local config without credentials and connects only after explicit approval',async()=>{
  const gateway=new WebSocketServer({port:0,host:'127.0.0.1'}),ready=Promise.withResolvers<void>();
  gateway.once('listening',ready.resolve);gateway.once('error',ready.reject);await ready.promise;
  const address=gateway.address();if(!address||typeof address==='string')throw new Error('expected TCP gateway');
  const sourceDirectory=join(directory,'.openclaw'),sourcePath=join(sourceDirectory,'openclaw.json'),calls:string[]=[];
  await mkdir(sourceDirectory,{mode:0o700});
  const source=JSON.stringify({gateway:{mode:'local',bind:'loopback',port:address.port,auth:{mode:'token',token}},agents:{unchanged:true}});
  await writeFile(sourcePath,source,{mode:0o600});
  gateway.on('connection',socket=>{
   socket.send(JSON.stringify({type:'event',event:'connect.challenge',payload:{nonce:randomUUID(),ts:Date.now()}}));
   socket.on('message',raw=>{
    const request=JSON.parse(raw.toString()) as {id:string;method:string;params:Record<string,unknown>};calls.push(request.method);
    if(request.method==='connect'){expect(request.params.auth).toMatchObject({token});socket.send(JSON.stringify({type:'res',id:request.id,ok:true,payload:{type:'hello-ok',protocol:PROTOCOL_VERSION,server:{version:'2026.10.9',connId:randomUUID()},features:{methods:['status','sessions.list','chat.history','chat.send'],events:[]},snapshot:{presence:[],health:{},stateVersion:{presence:1,health:1},uptimeMs:1},auth:{role:'operator',scopes:['operator.read','operator.write']},policy:{maxPayload:EXTERNAL_MAX_BYTES,maxBufferedBytes:EXTERNAL_MAX_BYTES,tickIntervalMs:30000}}}));}
    else if(request.method==='status')socket.send(JSON.stringify({type:'res',id:request.id,ok:true,payload:{state:'running'}}));
    else throw new Error('unexpected local connection mutation '+request.method);
   });
  });
  try{
   await expect(service.discover({...owner,kind:'agent'})).rejects.toMatchObject({status:403});
   const discovered=await service.discover(owner);expect(discovered).toMatchObject({detected:true,endpoint:'ws://127.0.0.1:'+address.port+'/'});
   expect(JSON.stringify(discovered)).not.toContain(token);expect(calls).toEqual([]);expect((await service.list(owner)).items).toEqual([]);
   await expect(service.connectLocalOpenClaw(owner,{endpoint:'ws://127.0.0.1:1/'})).rejects.toMatchObject({status:409});expect(calls).toEqual([]);
   const row=await service.connectLocalOpenClaw(owner,{endpoint:discovered.endpoint});expect(row).toMatchObject({health:'ready',level:'local',managedRuntime:null});
   expect(calls).toEqual(['connect','status']);expect(JSON.stringify(row)).not.toContain(token);
   await expect(service.connectLocalOpenClaw(owner,{endpoint:discovered.endpoint})).rejects.toMatchObject({status:409});
   await expect(service.discover(owner)).rejects.toMatchObject({status:409});
   await service.disconnect(owner,row.id);
   await expect(service.discover(owner)).rejects.toMatchObject({status:409});
   await expect(service.disconnect(owner,row.id,true,'not '+row.name)).rejects.toMatchObject({status:422});
   expect((await service.list(owner)).items).toHaveLength(1);
   await service.disconnect(owner,row.id,true,row.name);
   expect((await service.discover(owner)).detected).toBe(true);
   expect(await readFile(sourcePath,'utf8')).toBe(source);expect((await stat(sourcePath)).mode&0o777).toBe(0o600);
  }finally{for(const socket of gateway.clients)socket.terminate();const closed=Promise.withResolvers<void>();gateway.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;}
 });
 it('refuses symlink, public credential files and non-loopback or indirect-token configurations',async()=>{
  const sourceDirectory=join(directory,'.openclaw'),sourcePath=join(sourceDirectory,'openclaw.json');
  await mkdir(sourceDirectory,{mode:0o700});
  for(const gateway of [
   {bind:'lan',auth:{mode:'token',token}},
   {bind:'loopback',mode:'remote',auth:{mode:'token',token}},
   {bind:'loopback',auth:{mode:'password',password:token}},
   {bind:'loopback',auth:{mode:'token',token:'${OPENCLAW_GATEWAY_TOKEN}'}},
   {bind:'loopback',tls:{enabled:true},auth:{mode:'token',token}},
  ]){await writeFile(sourcePath,JSON.stringify({gateway}),{mode:0o600});await expect(service.discover(owner)).rejects.toMatchObject({status:422});}
  await writeFile(sourcePath,JSON.stringify({gateway:{bind:'loopback',auth:{mode:'token',token}}}),{mode:0o600});await chmod(sourcePath,0o644);
  await expect(service.discover(owner)).rejects.toMatchObject({status:403});await chmod(sourcePath,0o600);
  const other=join(directory,'other-config.json');await writeFile(other,await readFile(sourcePath),{mode:0o600});await rm(sourcePath);await symlink(other,sourcePath);
  await expect(service.discover(owner)).rejects.toMatchObject({code:'external_unavailable'});expect((await service.list(owner)).items).toEqual([]);
  for(const endpoint of ['ws://192.168.1.1:18789','wss://127.0.0.1:18789','ws://localhost:18789'])await expect(probeLocalOpenClaw(endpoint,AbortSignal.timeout(1000))).rejects.toMatchObject({status:422});
 });
 it('fails closed before probing or importing credentials when native includes can change the effective Gateway',async()=>{
  const sourceDirectory=join(directory,'.openclaw'),sourcePath=join(sourceDirectory,'openclaw.json');
  await mkdir(sourceDirectory,{mode:0o700});
  await writeFile(join(sourceDirectory,'included.json'),JSON.stringify({gateway:{port:18888}}),{mode:0o600});
  for(const config of [
   {$include:'./included.json',gateway:{bind:'loopback',auth:{mode:'token',token}}},
   {gateway:{$include:'./included.json',bind:'loopback',auth:{mode:'token',token}}},
   {gateway:{bind:'loopback',auth:{$include:'./included.json',mode:'token',token}}},
  ]){
   await writeFile(sourcePath,JSON.stringify(config),{mode:0o600});
   await expect(service.discover(owner)).rejects.toMatchObject({code:'invalid_input',status:422});
   await expect(service.connectLocalOpenClaw(owner,{endpoint:'ws://127.0.0.1:18789/'})).rejects.toMatchObject({code:'invalid_input',status:422});
   expect((await service.list(owner)).items).toEqual([]);
  }
 });
 it('keeps every external route denied to delegated agent principals in the central inventory',async()=>{
  const app=Fastify();app.addHook('onRoute',route=>{for(const method of Array.isArray(route.method)?route.method:[route.method])expect(agentRoutePolicy(method,route.url)).toBe('deny');});
  try{registerExternalAgentRoutes(app,{externalAgents:service,auth:{} as AuthService});await app.ready();}finally{await app.close();}
 });
 it('persists owner-private credentials but never returns or probes them on configuration/list reads',async()=>{
  const row=await service.save(owner,{name:'Hermes',type:'hermes',endpoint,token});expect(row.health).toBe('disconnected');expect(requests).toHaveLength(0);
  expect(JSON.stringify(await service.list(owner))).not.toContain(token);expect((await stat(join(directory,'external-agents.json'))).mode&0o777).toBe(0o600);
  const restored=new ExternalAgentService(store);try{expect((await restored.list(owner)).items[0]?.id).toBe(row.id);}finally{await restored.close();}
  await expect(service.save({...owner,kind:'agent'},{name:'bad',type:'hermes',endpoint,token})).rejects.toMatchObject({status:403});
 });
 it('samples authenticated documented endpoints without inference and preserves degraded readiness',async()=>{
  const row=await connected();expect(row.health).toBe('degraded');expect(row.capabilities).toEqual({sessions:true,history:true,message:true,create:false});expect(row.checkedAt).not.toBeNull();
  expect(row.monitor).toMatchObject({gateway:{state:'running',active_agents:2}});expect(JSON.stringify(row)).not.toContain(token);expect(requests.map(item=>item.path)).toEqual(['/v1/capabilities','/health/detailed']);
  await service.list(owner);expect(requests).toHaveLength(2);
 });
 it('reads remote session IDs/history and refuses foreign CLI session mutation before admission',async()=>{
  const row=await connected(),sessions=await service.sessions(owner,row.id,{});expect(sessions.items.map(item=>[item.key,item.canMessage])).toEqual([['api-session',true],['cli-session',false]]);
  expect(JSON.stringify(sessions)).not.toContain(token);const history=await service.history(owner,row.id,{session:'cli-session'});expect(history.items[0]).toMatchObject({id:'7',role:'assistant',text:'retained [redacted]'});
  expect(requests.at(-1)?.path).toContain('inline_images=false');expect(requests.at(-1)?.path).toContain('order=latest');
  await expect(service.message(owner,row.id,{session:'cli-session',message:'Do not run',idempotencyKey:randomUUID()})).rejects.toMatchObject({status:403});expect(requests.some(item=>item.path==='/v1/runs')).toBe(false);
  expect((await service.list(owner)).items[0]?.health).toBe('degraded');
 });
 it('submits only explicit API-session messages with caller idempotency identity and retains terminal run status',async()=>{
  const row=await connected(),idempotencyKey=randomUUID(),receipt=await service.message(owner,row.id,{session:'api-session',message:'explicit owner request',idempotencyKey});
  expect(receipt).toEqual({accepted:true,runId:'run-observed',status:'started'});expect(requests.at(-1)).toMatchObject({method:'POST',path:'/v1/runs',key:idempotencyKey});expect(JSON.parse(requests.at(-1)!.body)).toEqual({session_id:'api-session',input:'explicit owner request'});
  expect(await service.run(owner,row.id,receipt.runId)).toMatchObject({status:'cancelled',output:'partial diagnostic'});
 });
 it('clears observed authority after update/disconnect and never stops an external daemon',async()=>{
  const row=await connected();await service.disconnect(owner,row.id);await expect(service.sessions(owner,row.id,{})).rejects.toMatchObject({status:409});
  const updated=await service.save(owner,{name:'Renamed',type:'hermes',endpoint},row.id);expect(updated).toMatchObject({enabled:false,credentialConfigured:true,health:'disconnected'});expect(requests.every(item=>item.method==='GET')).toBe(true);
  await service.disconnect(owner,row.id,true);expect((await service.list(owner)).items).toEqual([]);
 });
 it('requires explicit credentials and a fresh identity when the configured target changes',async()=>{
  const row=await service.save(owner,{name:'Original',type:'openclaw',endpoint:'ws://127.0.0.1:18789',token});
  const before=z.array(z.object({identity:z.object({deviceId:z.string()})}).passthrough()).parse(JSON.parse((await store.get('external-agents.json'))!));
  await expect(service.save(owner,{name:'Changed',type:'openclaw',endpoint:'ws://127.0.0.1:18790'},row.id)).rejects.toMatchObject({status:422});
  expect((await service.list(owner)).items[0]?.endpoint).toBe('ws://127.0.0.1:18789/');
  await service.save(owner,{name:'Changed',type:'openclaw',endpoint:'ws://127.0.0.1:18790',token:'explicit-new-system-credential'},row.id);
  const after=z.array(z.object({identity:z.object({deviceId:z.string()})}).passthrough()).parse(JSON.parse((await store.get('external-agents.json'))!));expect(after[0]!.identity.deviceId).not.toBe(before[0]!.identity.deviceId);expect(requests).toHaveLength(0);
 });
 it('does not follow redirects or reveal upstream response/error content',async()=>{
  handler=(_request,response)=>{response.statusCode=302;response.setHeader('location',endpoint+'/exfiltrate?secret='+token);response.end(token);};
  const row=await connected();expect(row.health).toBe('unavailable');expect(JSON.stringify(row)).not.toContain(token);expect(requests).toHaveLength(1);
 });
 it('rejects oversized payloads rather than buffering an unbounded remote history',async()=>{
  const row=await connected();handler=(_request,response)=>response.end(JSON.stringify({data:'x'.repeat(EXTERNAL_MAX_BYTES+1)}));
  await expect(service.sessions(owner,row.id,{})).rejects.toMatchObject({code:'external_unavailable'});
 });
 it('uses the public OpenClaw SDK challenge/device auth and native session/history/send methods',async()=>{
  const gateway=new WebSocketServer({port:0,host:'127.0.0.1'}),ready=Promise.withResolvers<void>();
  gateway.once('listening',ready.resolve);gateway.once('error',ready.reject);await ready.promise;const address=gateway.address();if(!address||typeof address==='string')throw new Error('expected TCP gateway');
  const calls:Array<{method:string;params:Record<string,unknown>}>=[];const nonce=randomUUID();
  gateway.on('connection',socket=>{socket.send(JSON.stringify({type:'event',event:'connect.challenge',payload:{nonce,ts:Date.now()}}));socket.on('message',raw=>{
   const request=z.object({type:z.literal('req'),id:z.string(),method:z.string(),params:z.record(z.string(),z.unknown())}).parse(JSON.parse(raw.toString()));calls.push({method:request.method,params:request.params});let payload:unknown;
   if(request.method==='connect'){
    expect(request.params.auth).toMatchObject({token});expect(request.params.device).toMatchObject({nonce});expect(request.params.scopes).toEqual(['operator.read','operator.write']);
    payload={type:'hello-ok',protocol:PROTOCOL_VERSION,server:{version:'2026.10.9',connId:randomUUID()},features:{methods:['status','sessions.list','chat.history','chat.send'],events:[]},snapshot:{presence:[],health:{},stateVersion:{presence:1,health:1},uptimeMs:1},auth:{role:'operator',scopes:['operator.read','operator.write']},policy:{maxPayload:EXTERNAL_MAX_BYTES,maxBufferedBytes:EXTERNAL_MAX_BYTES,tickIntervalMs:30000}};
   }else if(request.method==='status')payload={activeAgents:1,state:'running'};
   else if(request.method==='sessions.list')payload={sessions:[{key:'agent:main:remote',sessionId:'native-session',label:'Remote'}]};
   else if(request.method==='chat.history'){z.object({sessionKey:z.string(),limit:z.number(),maxBytes:z.number()}).strict().parse(request.params);payload={sessionKey:'agent:main:remote',sessionId:'native-session',messages:[{id:'message-native',role:'assistant',content:[{type:'text',text:'native history'}]}]};}
   else if(request.method==='chat.send')payload={runId:'native-input',status:'started'};
   else throw new Error('unexpected method '+request.method);
   socket.send(JSON.stringify({type:'res',id:request.id,ok:true,payload}));
  });});
  try{
   const saved=await service.save(owner,{name:'External OpenClaw',type:'openclaw',endpoint:'ws://127.0.0.1:'+address.port,token}),row=await service.check(owner,saved.id,true);expect(row.health).toBe('ready');
   const list=await service.sessions(owner,row.id,{});expect(list.items[0]).toMatchObject({key:'agent:main:remote',canMessage:true});
   expect((await service.history(owner,row.id,{session:list.items[0]!.key,sessionId:list.items[0]!.id})).items[0]).toMatchObject({text:'native history'});
   await expect(service.history(owner,row.id,{session:'agent:main:remote',sessionId:'replaced-incarnation'})).rejects.toMatchObject({code:'revision_conflict',status:409});
   expect((await service.list(owner)).items.find(item=>item.id===row.id)?.health).toBe('ready');
   const idempotencyKey=randomUUID();expect(await service.message(owner,row.id,{session:'agent:main:remote',sessionId:'native-session',message:'explicit test fixture input',idempotencyKey})).toEqual({accepted:true,runId:'native-input',status:'started'});
   expect(calls.find(call=>call.method==='chat.history')?.params).not.toHaveProperty('sessionId');expect(calls.find(call=>call.method==='chat.send')?.params).toMatchObject({sessionKey:'agent:main:remote',sessionId:'native-session',idempotencyKey});expect(calls.every(call=>['connect','status','sessions.list','chat.history','chat.send'].includes(call.method))).toBe(true);
  }finally{for(const socket of gateway.clients)socket.terminate();const closed=Promise.withResolvers<void>();gateway.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;}
 });
 it('bounds concurrent operations and disconnect joins only its owned outbound request',async()=>{
  const row=await connected(),observed=Promise.withResolvers<void>();
  handler=(_request,_response)=>observed.resolve();
  const reading=service.sessions(owner,row.id,{});const outcome=reading.catch(error=>error);await observed.promise;
  await expect(service.sessions(owner,row.id,{})).rejects.toMatchObject({status:409});
  await service.disconnect(owner,row.id);expect(await outcome).toMatchObject({code:'external_unavailable'});
  expect((await service.list(owner)).items[0]).toMatchObject({enabled:false,health:'disconnected'});
  expect(requests.every(item=>item.method==='GET')).toBe(true);
 });
 it('permits loopback and explicitly approved LAN but rejects metadata/link-local/public plaintext',async()=>{
  for(const value of ['http://169.254.169.254','http://100.100.100.200','http://[fd00:ec2::254]','http://[fe80::1]','http://[::ffff:127.0.0.1]','http://metadata.google.internal'])await expect(resolveExternalTarget({endpoint:value,type:'hermes',allowInsecureLan:true},AbortSignal.timeout(1000))).rejects.toMatchObject({code:'invalid_input'});
  await expect(resolveExternalTarget({endpoint:'http://192.168.1.10',type:'hermes',allowInsecureLan:false},AbortSignal.timeout(1000))).rejects.toMatchObject({code:'invalid_input'});
  await expect(resolveExternalTarget({endpoint:'http://192.168.1.10',type:'hermes',allowInsecureLan:true},AbortSignal.timeout(1000))).resolves.toMatchObject({address:'192.168.1.10'});
  await expect(resolveExternalTarget({endpoint:'http://8.8.8.8',type:'hermes',allowInsecureLan:true},AbortSignal.timeout(1000))).rejects.toMatchObject({code:'invalid_input'});
  for(const value of ['file:///tmp/token','http://user:secret@localhost','http://localhost/?token=secret','http://localhost/#secret'])expect(()=>validateExternalEndpoint(value,'hermes')).toThrow();
 });
 it('applies owner authentication, mutation CSRF and no-store headers to registered HTTP routes',async()=>{
  const app=Fastify();app.setErrorHandler((error,_request,reply)=>{const failure=error as AppError;reply.code(failure.status??500).send({error:failure.code});});
  const auth={ownerPrincipal:async(headers:Headers)=>{if(headers.get('x-owner')!=='yes')throw new AppError('unauthorized','owner required',401);return owner;},requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-owner')!=='yes'||headers.get('x-csrf')!=='yes')throw new AppError('forbidden','csrf required',403);return owner;}} as unknown as AuthService;
  registerExternalAgentRoutes(app,{externalAgents:service,auth});try{
   const denied=await app.inject({method:'GET',url:'/api/external-agents'});expect(denied.statusCode).toBe(401);expect(denied.headers['cache-control']).toBe('no-store');
   expect((await app.inject({method:'POST',url:'/api/external-agents',headers:{'x-owner':'yes'},payload:{name:'Hermes',type:'hermes',endpoint,token}})).statusCode).toBe(403);
   for(const action of ['discover','connect-local-openclaw']){
    const blocked=await app.inject({method:'POST',url:'/api/external-agents/'+action,headers:{'x-owner':'yes'},payload:{}});
    expect(blocked.statusCode).toBe(403);expect(blocked.headers['cache-control']).toBe('no-store');expect(blocked.body).not.toContain(token);
   }
   const unavailable=await app.inject({method:'POST',url:'/api/external-agents/discover',headers:{'x-owner':'yes','x-csrf':'yes'},payload:{}});
   expect(unavailable.statusCode).toBe(404);expect(unavailable.headers['cache-control']).toBe('no-store');
   const created=await app.inject({method:'POST',url:'/api/external-agents',headers:{'x-owner':'yes','x-csrf':'yes'},payload:{name:'Hermes',type:'hermes',endpoint,token}});expect(created.statusCode).toBe(200);expect(created.body).not.toContain(token);expect(created.headers['cache-control']).toBe('no-store');
   const url='/api/external-agents/'+created.json().id,headers={'x-owner':'yes','x-csrf':'yes'};
   expect((await app.inject({method:'DELETE',url,headers:{'x-owner':'yes'},payload:{confirm:'Hermes'}})).statusCode).toBe(403);
   expect((await app.inject({method:'DELETE',url,headers,payload:{confirm:'Other Hermes'}})).statusCode).toBe(422);
   expect((await service.list(owner)).items).toHaveLength(1);
   const removed=await app.inject({method:'DELETE',url,headers,payload:{confirm:'Hermes'}});
   expect(removed.statusCode).toBe(200);expect(removed.headers['cache-control']).toBe('no-store');expect((await service.list(owner)).items).toEqual([]);
  }finally{await app.close();}
 });
 it('agent proposals reference only server-derived candidates and connect only after the exact owner approval',async()=>{
  const f=await integrationFixture(),proposals=new RemoteProposalService(f.db,service);
  const gateway=new WebSocketServer({port:0,host:'127.0.0.1'}),ready=Promise.withResolvers<void>();
  gateway.once('listening',ready.resolve);gateway.once('error',ready.reject);await ready.promise;
  const address=gateway.address();if(!address||typeof address==='string')throw new Error('expected TCP gateway');
  const calls:string[]=[];
  gateway.on('connection',socket=>{
   socket.send(JSON.stringify({type:'event',event:'connect.challenge',payload:{nonce:randomUUID(),ts:Date.now()}}));
   socket.on('message',raw=>{
    const request=JSON.parse(raw.toString()) as {id:string;method:string};calls.push(request.method);
    if(request.method==='connect')socket.send(JSON.stringify({type:'res',id:request.id,ok:true,payload:{type:'hello-ok',protocol:PROTOCOL_VERSION,server:{version:'2026.10.9',connId:randomUUID()},features:{methods:['status'],events:[]},snapshot:{presence:[],health:{},stateVersion:{presence:1,health:1},uptimeMs:1},auth:{role:'operator',scopes:['operator.read']},policy:{maxPayload:EXTERNAL_MAX_BYTES,maxBufferedBytes:EXTERNAL_MAX_BYTES,tickIntervalMs:30000}}}));
    else if(request.method==='status')socket.send(JSON.stringify({type:'res',id:request.id,ok:true,payload:{state:'running'}}));
   });
  });
  try{
   await mkdir(join(directory,'.openclaw'),{mode:0o700});
   await writeFile(join(directory,'.openclaw','openclaw.json'),JSON.stringify({gateway:{mode:'local',bind:'loopback',port:address.port,auth:{mode:'token',token}}}),{mode:0o600});
   const actor={kind:'main' as const,id:'external:'+randomUUID()},authority={actor,connectionId:actor.id.slice(9)};
   const listed=await proposals.candidates();
   expect(JSON.stringify(listed)).not.toContain(token);
   expect(listed.items).toHaveLength(1);const local=listed.items[0]!;
   expect(local).toMatchObject({kind:'local-openclaw',type:'openclaw',endpoint:'ws://127.0.0.1:'+address.port+'/',level:'local'});
   // The agent can only reference a server-derived candidate: no destination, credential or invented identifier.
   await expect(proposals.propose(authority,{candidateId:'f'.repeat(64)})).rejects.toMatchObject({code:'proposal_candidate_not_found'});
   for(const extra of [{endpoint:'ws://192.0.2.66:18789/'},{token:'agent-supplied'},{type:'hermes'}])await expect(proposals.propose(authority,{candidateId:local.candidateId,...extra})).rejects.toThrow();
   expect((await f.db.sql`SELECT id FROM remote_connection_proposals`).length).toBe(0);
   await f.db.tx(sql=>updateHostPolicy(sql,{mode:'automatic',revision:1},f.owner.id));
   const proposed=await proposals.propose(authority,{candidateId:local.candidateId,reason:'Main needs the existing local gateway'});
   expect(proposed.state).toBe('pending');expect((await proposals.propose(authority,{candidateId:local.candidateId})).proposalId).toBe(proposed.proposalId);
   const [event]=await f.db.sql`SELECT payload FROM events WHERE type='remote.connection_proposed'`;expect(event!.payload).toMatchObject({id:proposed.proposalId,endpoint:local.endpoint,fingerprint:local.candidateId,type:'openclaw'});
   expect(JSON.stringify(event!.payload)).not.toContain(token);
   // Even automatic mode never approves or connects a proposal.
   expect(calls).toEqual([]);expect((await service.list(owner)).items).toEqual([]);
   await expect(proposals.list({...owner,kind:'agent'})).rejects.toMatchObject({status:403});
   expect((await proposals.list(owner)).pending.map(item=>item.id)).toEqual([proposed.proposalId]);
   await expect(proposals.decide(owner,proposed.proposalId,{decision:'approve',fingerprint:'e'.repeat(64)})).rejects.toMatchObject({code:'revision_conflict'});
   const approved=await proposals.decide(owner,proposed.proposalId,{decision:'approve',fingerprint:local.candidateId});
   expect(approved).toMatchObject({state:'approved',connection:{health:'ready',level:'local',endpoint:local.endpoint}});expect(calls).toEqual(['connect','status']);
   if(!('connection' in approved)||!approved.connection)throw new Error('approval must return the connected registration');const connectionId=approved.connection.id;
   expect((await f.db.sql`SELECT state,connection_id FROM remote_connection_proposals WHERE id=${proposed.proposalId}`)[0]).toMatchObject({state:'approved',connection_id:connectionId});
   await expect(proposals.decide(owner,proposed.proposalId,{decision:'approve',fingerprint:local.candidateId})).rejects.toMatchObject({code:'stale_approval'});
   // A disconnected registration becomes the only candidate; the one-local-host rule removes the config candidate.
   await service.disconnect(owner,connectionId);
   const after=await proposals.candidates();expect(after.items.map(item=>item.kind)).toEqual(['registered']);expect(after.unavailable.map(item=>item.kind)).toEqual(['local-openclaw']);
   const registered=after.items[0]!;expect(registered).toMatchObject({type:'openclaw',endpoint:local.endpoint});
   const reconnect=await proposals.propose(authority,{candidateId:registered.candidateId});
   expect(await proposals.decide(owner,reconnect.proposalId,{decision:'approve',fingerprint:registered.candidateId})).toMatchObject({state:'approved',connection:{id:connectionId,enabled:true,health:'ready'}});
   expect(calls).toEqual(['connect','status','connect','status']);
   // Any endpoint change after the proposal invalidates it.
   await service.disconnect(owner,connectionId);
   const changing=await proposals.propose(authority,{candidateId:registered.candidateId});
   await service.save(owner,{name:'기존 로컬 OpenClaw',type:'openclaw',endpoint:'ws://127.0.0.1:'+(address.port===65535?65534:address.port+1)+'/',token},connectionId);
   await expect(proposals.decide(owner,changing.proposalId,{decision:'approve',fingerprint:registered.candidateId})).rejects.toMatchObject({code:'revision_conflict'});
   expect((await f.db.sql`SELECT state FROM remote_connection_proposals WHERE id=${changing.proposalId}`)[0]!.state).toBe('invalidated');
   expect((await service.get(owner,connectionId)).enabled).toBe(false);expect(calls).toHaveLength(4);
   // Expired proposals cannot be approved; rejection never connects.
   const moved=(await proposals.candidates()).items.find(item=>item.kind==='registered')!;expect(moved.candidateId).not.toBe(registered.candidateId);
   const expiring=await proposals.propose(authority,{candidateId:moved.candidateId});
   await f.db.sql`UPDATE remote_connection_proposals SET expires_at=now()-interval '1 second' WHERE id=${expiring.proposalId}`;
   await expect(proposals.decide(owner,expiring.proposalId,{decision:'approve',fingerprint:moved.candidateId})).rejects.toMatchObject({code:'stale_approval'});
   const rejecting=await proposals.propose(authority,{candidateId:moved.candidateId});
   expect(await proposals.decide(owner,rejecting.proposalId,{decision:'reject',fingerprint:moved.candidateId})).toEqual({id:rejecting.proposalId,state:'rejected'});
   expect((await service.get(owner,connectionId)).enabled).toBe(false);expect(calls).toHaveLength(4);
   expect((await f.db.sql`SELECT state FROM remote_connection_proposals ORDER BY created_at`).map(row=>row.state)).toEqual(['approved','approved','invalidated','expired','rejected']);
  }finally{for(const socket of gateway.clients)socket.terminate();const closed=Promise.withResolvers<void>();gateway.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;await f.close();}
 });
 it('derives new remote-agent candidates from owner-approved SSH hosts and takes their token only from the owner at approval',async()=>{
  const f=await integrationFixture(),proposals=new RemoteProposalService(f.db,service);
  try{
   const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
   const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
   const configuration={kind:'ssh',alias:'edge',label:'Edge',user:'deploy',host:'192.0.2.10',port:22,source:'manual',hostKey:{type:'ssh-ed25519',key,fingerprint:sshFingerprint(key)}};
   const [host]=await f.db.sql`INSERT INTO host_resources(name,kind,configuration,content_hash,created_by) VALUES('SSH edge','ssh',${f.db.sql.json(configuration)},${'a'.repeat(64)},${owner.id}) RETURNING id`;
   const ssh=(await proposals.candidates()).items.filter(item=>item.kind==='ssh-host');
   expect(ssh.map(item=>item.endpoint).sort()).toEqual(['ws://192.0.2.10:18789/','wss://192.0.2.10:18789/']);
   expect(ssh.every(item=>item.ownerTokenRequired&&item.type==='openclaw'&&item.level==='external')).toBe(true);
   const plain=ssh.find(item=>item.endpoint.startsWith('ws://'))!,secure=ssh.find(item=>item.endpoint.startsWith('wss://'))!;
   const actor={kind:'main' as const,id:'external:'+randomUUID()},authority={actor,connectionId:actor.id.slice(9)},ownerToken='owner-typed-gateway-token';
   const proposed=await proposals.propose(authority,{candidateId:plain.candidateId});
   await expect(proposals.decide(owner,proposed.proposalId,{decision:'approve',fingerprint:plain.candidateId})).rejects.toMatchObject({code:'invalid_input'});
   await expect(proposals.decide(owner,proposed.proposalId,{decision:'reject',fingerprint:plain.candidateId,token:ownerToken})).rejects.toMatchObject({code:'invalid_input'});
   expect((await f.db.sql`SELECT state FROM remote_connection_proposals WHERE id=${proposed.proposalId}`)[0]!.state).toBe('pending');
   // The owner's token goes through the normal save + connect path, so plaintext to a non-private address is still refused.
   await expect(proposals.decide(owner,proposed.proposalId,{decision:'approve',fingerprint:plain.candidateId,token:ownerToken})).rejects.toMatchObject({code:'invalid_input'});
   expect((await f.db.sql`SELECT state FROM remote_connection_proposals WHERE id=${proposed.proposalId}`)[0]!.state).toBe('failed');
   const saved=(await service.list(owner)).items.find(item=>item.endpoint===plain.endpoint);expect(saved).toMatchObject({type:'openclaw',level:'external',credentialConfigured:true});
   const audit=JSON.stringify([await f.db.sql`SELECT * FROM remote_connection_proposals`,await f.db.sql`SELECT payload FROM events WHERE type LIKE 'remote.%'`,await service.list(owner)]);
   expect(audit).not.toContain(ownerToken);
   // Re-registering or removing the SSH host invalidates proposals derived from its earlier record.
   const stale=await proposals.propose(authority,{candidateId:secure.candidateId});
   await f.db.sql`UPDATE host_resources SET revision=revision+1 WHERE id=${host!.id}`;
   await expect(proposals.decide(owner,stale.proposalId,{decision:'approve',fingerprint:secure.candidateId,token:ownerToken})).rejects.toMatchObject({code:'revision_conflict'});
   expect((await f.db.sql`SELECT state FROM remote_connection_proposals WHERE id=${stale.proposalId}`)[0]!.state).toBe('invalidated');
   expect((await service.list(owner)).items.some(item=>item.endpoint===secure.endpoint)).toBe(false);
  }finally{await f.close();}
 });
 it('keeps proposal owner routes denied to delegated agents in the central inventory',async()=>{
  const app=Fastify();app.addHook('onRoute',route=>{for(const method of Array.isArray(route.method)?route.method:[route.method])expect(agentRoutePolicy(method,route.url)).toBe('deny');});
  try{registerRemoteProposalRoutes(app,{proposals:{} as RemoteProposalService,auth:{} as AuthService});await app.ready();}finally{await app.close();}
 });
 it('streams sanitized live session events over one read-only Gateway observer and ends them on disconnect',async()=>{
  const gateway=new WebSocketServer({port:0,host:'127.0.0.1'}),ready=Promise.withResolvers<void>();
  gateway.once('listening',ready.resolve);gateway.once('error',ready.reject);await ready.promise;const address=gateway.address();if(!address||typeof address==='string')throw new Error('expected TCP gateway');
  const connects:Array<Record<string,unknown>>=[],subscriptions:Array<Record<string,unknown>>=[],calls:string[]=[];
  const frame=(seq:number,event:string,payload:Record<string,unknown>)=>JSON.stringify({type:'event',event,seq,payload});
  gateway.on('connection',socket=>{socket.send(JSON.stringify({type:'event',event:'connect.challenge',payload:{nonce:randomUUID(),ts:Date.now()}}));socket.on('message',raw=>{
   const request=z.object({type:z.literal('req'),id:z.string(),method:z.string(),params:z.record(z.string(),z.unknown())}).parse(JSON.parse(raw.toString()));calls.push(request.method);let payload:unknown;
   if(request.method==='connect'){connects.push(request.params);payload={type:'hello-ok',protocol:PROTOCOL_VERSION,server:{version:'2026.10.9',connId:randomUUID()},features:{methods:['status','sessions.list','chat.history','chat.send','sessions.create','sessions.messages.subscribe'],events:[]},snapshot:{presence:[],health:{},stateVersion:{presence:1,health:1},uptimeMs:1},auth:{role:'operator',scopes:request.params.scopes},policy:{maxPayload:EXTERNAL_MAX_BYTES,maxBufferedBytes:EXTERNAL_MAX_BYTES,tickIntervalMs:30000}};}
   else if(request.method==='status')payload={state:'running'};
   else if(request.method==='sessions.messages.subscribe'){subscriptions.push(request.params);payload={subscribed:true,key:'agent:main:remote',agentId:'main'};}
   else if(request.method==='sessions.create')payload={ok:true,key:'agent:main:created',sessionId:'created-session'};
   else throw new Error('unexpected method '+request.method);
   socket.send(JSON.stringify({type:'res',id:request.id,ok:true,payload}));
   if(request.method==='sessions.messages.subscribe'){
    socket.send(frame(1,'session.message',{sessionKey:'agent:main:remote',sessionId:'native-session',messageId:'m-1',messageSeq:3,message:{role:'assistant',content:[{type:'text',text:'live '+token}],timestamp:5},owner:{secret:token}}));
    socket.send(frame(2,'session.message',{sessionKey:'agent:main:other',sessionId:'other',messageId:'m-x',message:{role:'user',content:'foreign session text'}}));
    socket.send(frame(3,'chat',{sessionKey:'agent:main:remote',runId:'run-1',state:'delta',message:{role:'assistant',content:[{type:'text',text:'partial'}]}}));
    // Sequence 4 is the failed run; the gap comes after it because the client stops reading frames once it reports a gap.
    socket.send(frame(4,'chat',{sessionKey:'agent:main:remote',runId:'run-2',state:'error',errorMessage:'All models failed (4): openai/gpt-6-astra: credit_balance_exhausted key='+token,errorKind:'rate_limit',errorDetail:{provider:'openai',model:'gpt-6-astra',failoverReason:'billing',httpStatus:402,providerErrorMessagePreview:'You have no credits remaining'},usage:{note:'USAGE-MARKER'}}));
    socket.send(frame(6,'chat',{sessionKey:'agent:main:remote',runId:'run-1',state:'final'}));
   }
  });});
  const app=Fastify(),headers={'x-owner':'yes'};app.setErrorHandler((error,_request,reply)=>{const failure=error as AppError;reply.code(failure.status??500).send({error:failure.code});});
  const auth={ownerPrincipal:async(request:Headers)=>{if(request.get('x-owner')!=='yes')throw new AppError('unauthorized','owner required',401);return request.get('x-delegated')?{...owner,delegated:true as const}:owner;},requireOwnerMutation:async(request:Headers)=>{if(request.get('x-owner')!=='yes'||request.get('x-csrf')!=='yes')throw new AppError('forbidden','csrf required',403);return owner;}} as unknown as AuthService;
  registerExternalAgentRoutes(app,{externalAgents:service,auth});
  try{
   await app.listen({port:0,host:'127.0.0.1'});const base='http://127.0.0.1:'+(app.server.address() as {port:number}).port;
   const saved=await service.save(owner,{name:'Local OpenClaw',type:'openclaw',endpoint:'ws://127.0.0.1:'+address.port,token}),row=await service.check(owner,saved.id,true);
   expect(row.capabilities).toEqual({sessions:true,history:true,message:true,create:true});
   const url=base+'/api/external-agents/'+row.id+'/sessions/'+encodeURIComponent('agent:main:remote')+'/events?sessionId=native-session';
   expect((await fetch(url)).status).toBe(401);
   expect((await fetch(url,{headers:{...headers,'x-delegated':'1'}})).status).toBe(403);
   expect(connects).toHaveLength(1);
   const response=await fetch(url,{headers});expect(response.status).toBe(200);
   expect(response.headers.get('content-type')).toBe('text/event-stream');expect(response.headers.get('cache-control')).toBe('no-store');
   const reader=response.body!.getReader(),decoder=new TextDecoder(),events:Array<{event:string;data:Record<string,unknown>}>=[];let buffer='',raw='';
   const until=async(done:()=>boolean)=>{while(!done()){const {value,done:ended}=await reader.read();if(ended)return;const text=decoder.decode(value,{stream:true});raw+=text;buffer+=text;for(let index=buffer.indexOf('\n\n');index!==-1;index=buffer.indexOf('\n\n')){const block=buffer.slice(0,index);buffer=buffer.slice(index+2);const event=/^event: (.+)$/m.exec(block)?.[1];if(event)events.push({event,data:JSON.parse(/^data: (.+)$/m.exec(block)?.[1]??'{}') as Record<string,unknown>});}}};
   await until(()=>events.filter(item=>item.event==='run').length>=2);
   expect(connects[1]?.scopes).toEqual(['operator.read']);expect(subscriptions).toEqual([expect.objectContaining({key:'agent:main:remote'})]);
   expect(events.find(item=>item.event==='transcript')?.data).toMatchObject({id:'m-1',role:'assistant',text:'live [redacted]',seq:3});
   expect(events.find(item=>item.event==='delta')?.data).toEqual({runId:'run-1',text:'partial'});
   expect(events.some(item=>item.event==='refresh'&&item.data.reason==='gap')).toBe(true);
   expect(events.find(item=>item.event==='run'&&item.data.runId==='run-1')?.data).toEqual({runId:'run-1',state:'final'});
   // A failed run says why: bounded, token-redacted reason and typed diagnostics only, never the raw error object.
   expect(events.find(item=>item.event==='run'&&item.data.runId==='run-2')?.data).toEqual({runId:'run-2',state:'error',failure:{reason:'All models failed (4): openai/gpt-6-astra: credit_balance_exhausted key=[redacted]',kind:'rate_limit',provider:'openai',model:'gpt-6-astra',failoverReason:'billing',httpStatus:402}});
   expect(raw).not.toContain('USAGE-MARKER');
   expect(events.some(item=>item.event==='ready')).toBe(true);
   expect(raw).not.toContain(token);expect(raw).not.toContain('foreign session text');expect(raw).not.toContain('owner');
   // Disconnecting the registration ends every live observer before the change is persisted.
   await service.disconnect(owner,row.id);await until(()=>false);
   expect(events.at(-1)?.event).toBe('closed');
   await expect(service.liveSession(owner,row.id,'agent:main:remote',{})).rejects.toMatchObject({status:409});
   expect(calls.filter(method=>method==='sessions.messages.unsubscribe')).toEqual([]);
  }finally{await app.close();for(const socket of gateway.clients)socket.terminate();const closed=Promise.withResolvers<void>();gateway.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;}
 });
 it('creates OpenClaw sessions only through native sessions.create with caller identity and refuses Hermes live streams',async()=>{
  const hermes=await connected();
  await expect(service.liveSession(owner,hermes.id,'api-session',{})).rejects.toMatchObject({code:'external_unavailable',status:409});
  await expect(service.createSession(owner,hermes.id,{idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'external_unavailable'});
  expect(requests.some(item=>item.method==='POST')).toBe(false);
  await expect(service.createSession(owner,hermes.id,{idempotencyKey:'not-a-uuid'})).rejects.toThrow();
  await expect(service.createSession({...owner,kind:'agent'},hermes.id,{idempotencyKey:randomUUID()})).rejects.toMatchObject({status:403});
  // One local host registration at a time: remove the loopback Hermes fixture before registering the loopback Gateway.
  await service.disconnect(owner,hermes.id,true);
  const gateway=new WebSocketServer({port:0,host:'127.0.0.1'}),ready=Promise.withResolvers<void>();
  gateway.once('listening',ready.resolve);gateway.once('error',ready.reject);await ready.promise;const address=gateway.address();if(!address||typeof address==='string')throw new Error('expected TCP gateway');
  const created:Array<Record<string,unknown>>=[];
  gateway.on('connection',socket=>{socket.send(JSON.stringify({type:'event',event:'connect.challenge',payload:{nonce:randomUUID(),ts:Date.now()}}));socket.on('message',raw=>{
   const request=JSON.parse(raw.toString()) as {id:string;method:string;params:Record<string,unknown>};let payload:unknown;
   if(request.method==='connect')payload={type:'hello-ok',protocol:PROTOCOL_VERSION,server:{version:'2026.10.9',connId:randomUUID()},features:{methods:['status','sessions.list','chat.history','chat.send','sessions.create'],events:[]},snapshot:{presence:[],health:{},stateVersion:{presence:1,health:1},uptimeMs:1},auth:{role:'operator',scopes:['operator.read','operator.write']},policy:{maxPayload:EXTERNAL_MAX_BYTES,maxBufferedBytes:EXTERNAL_MAX_BYTES,tickIntervalMs:30000}};
   else if(request.method==='status')payload={state:'running'};
   else if(request.method==='sessions.create'){created.push(request.params);payload={ok:true,key:'agent:main:dashboard:'+token,sessionId:'created-session'};}
   socket.send(JSON.stringify({type:'res',id:request.id,ok:true,payload}));
  });});
  try{
   const saved=await service.save(owner,{name:'Remote OpenClaw',type:'openclaw',endpoint:'ws://127.0.0.1:'+address.port,token}),row=await service.check(owner,saved.id,true);
   const idempotencyKey=randomUUID(),result=await service.createSession(owner,row.id,{idempotencyKey,title:'Web chat'});
   expect(created).toEqual([{idempotencyKey,displayName:'Web chat'}]);expect(result).toEqual({created:true,key:'agent:main:dashboard:[redacted]',id:'created-session'});
  }finally{for(const socket of gateway.clients)socket.terminate();const closed=Promise.withResolvers<void>();gateway.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;}
 });
});
