import Fastify,{type FastifyInstance} from 'fastify';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {ApiExposure} from '@agent-os/contracts/api-tokens';
import {a2aCardPath,a2aTokenPattern,mcpResourceMetadataPath,scopeOpens,type ExternalAgentKind,type ExternalAgentTestResult,type McpClientCreated} from '@agent-os/contracts/mcp-agent';
import {permissionChoice} from '@agent-os/contracts/tool-permissions';
import {registerA2aRoutes} from '../../apps/control/src/a2a-agent.ts';
import {agentRoutePolicies,agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {ApiTokenService} from '../../apps/control/src/api-tokens.ts';
import {ExternalAgentAccess,type ExternalOrigins} from '../../apps/control/src/external-agent-access.ts';
import {ExternalAgentTester} from '../../apps/control/src/external-agent-test.ts';
import {McpAgentTasks,McpClientService,externalAgentOwner,externalRoster,mcpTaskChanged,registerExternalAgentOwnerRoutes,registerMcpAgentRoutes} from '../../apps/control/src/mcp-agent.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerOpenAiCompatRoutes} from '../../apps/control/src/openai-compat-routes.ts';
import {roleOf} from '../../apps/control/src/run-policy.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {a2aConnectText,networksText,testText} from '../../scripts/agentos-cli/mcp.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * The inbound connections of external agents (apps/control/src/external-agent-access.ts, a2a-agent.ts, external-agent-test.ts;
 * docs/mcp-server.md): MCP, A2A and the API tokens each with a switch, a network scope and tokens of their own, and the A2A 1.0 server
 * over a real socket with the scripted model. An outside caller is a request with the headers a local proxy adds. Every name, address
 * and token is a fake fixture.
 */
type Data=Record<string,any>;
/** GET /v1/models needs only a list of connections here: none. */
const apiModels={connections:async()=>({items:[]}),list:async()=>({items:[]})} as unknown as Parameters<typeof registerOpenAiCompatRoutes>[1]['models'];
const tailnetFrom={'x-forwarded-for':'100.100.1.2','x-forwarded-proto':'https'},publicFrom={'x-forwarded-for':'203.0.113.9','x-forwarded-proto':'https'};

describe('external agents',()=>{
 let f:IntegrationFixture,app:FastifyInstance,agent:NativeAgentService,access:ExternalAgentAccess,apiTokens:ApiTokenService,base:string,outside:string,origins:ExternalOrigins;
 let clients:Record<ExternalAgentKind,McpClientService>,signedIn=true,gate:PromiseWithResolvers<void>|null=null;
 const model=scriptedModel((request):Turn=>{
  const said=userTexts(request).join('\n'),last=userTexts(request).at(-1)??'',results=toolResults(request);
  if(results.length)return {text:'after tool: '+results.at(-1)!.text.slice(0,300)};
  if(said.includes('HOLD')&&gate)return {text:'working',hold:gate.promise};
  const write=/WRITE:(\S+)/.exec(last);
  if(write)return {tools:[{name:'write_file',args:{path:write[1]!,content:'fake-a2a-output'}}]};
  if(last.includes('ASK'))return {tools:[{name:'ask_user',args:{question:'어느 쪽으로 할까요?',kind:'single',options:[{label:'왼쪽'},{label:'오른쪽'}]}}]};
  if(last.includes('JSON'))return {text:'{"ok":true,"count":3}'};
  return {text:'done: '+(last.split('\n\n').at(-1)??'').slice(0,60)};
 });
 const makeAccess=(store=f.store)=>new ExternalAgentAccess({store,origins:async()=>origins});
 const legacy=()=>({enabled:()=>clients.mcp.olderEnabled(),setEnabled:(value:boolean)=>clients.mcp.setOlderEnabled(value),exposure:()=>apiTokens.exposure()});

 beforeEach(async()=>{
  safety.reset();signedIn=true;gate=null;model.requests.length=0;
  f=await integrationFixture();
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  outside=await mkdtemp(join(tmpdir(),'a2a-outside-'));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  access=makeAccess();
  clients={mcp:new McpClientService({access,store:f.store}),a2a:new McpClientService({kind:'a2a',access,store:f.store})};
  apiTokens=new ApiTokenService({store:f.store,aroundExposure:(next,commit)=>access.aroundApiExposure(next,commit)});
  await access.start(legacy());
  agent.mcpRoster=externalRoster(clients.mcp,clients.a2a);
  let current:McpAgentTasks|null=null;
  const mcpTasks=current=new McpAgentTasks({agent,clients:clients.mcp,otherTaskIds:()=>clients.a2a.allTaskIds(),changed:mcpTaskChanged(()=>current??void 0)});
  const a2aTasks=new McpAgentTasks({agent,clients:clients.a2a,otherTaskIds:()=>clients.mcp.allTaskIds()});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>{if(!signedIn)throw new AppError('unauthorized','Owner sign-in required',401);return f.owner;};
  registerMcpAgentRoutes(app,{clients:clients.mcp,tasks:mcpTasks,access});
  registerA2aRoutes(app,{clients:clients.a2a,tasks:a2aTasks,access,beatMs:300});
  const tester=new ExternalAgentTester(access);
  registerExternalAgentOwnerRoutes(app,{owners:{mcp:externalAgentOwner(clients.mcp,access,tester),a2a:externalAgentOwner(clients.a2a,access,tester)},auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  registerOpenAiCompatRoutes(app,{tokens:apiTokens,agent,models:apiModels});
  base=await app.listen({host:'127.0.0.1',port:0});
  origins={local:base,tailnet:'https://fake-mac.fake-tailnet.ts.net',public:['https://agentos.example.com']};
 },60_000);
 afterEach(async()=>{
  gate?.resolve();
  await app.close();await agent.close();await clients.mcp.settled();await clients.a2a.settled();await access.settled();await apiTokens.settled();await f.close();await rm(outside,{recursive:true,force:true});safety.reset();
 },60_000);

 const ownerCall=async(method:string,path:string,body:unknown=null)=>{
  const response=await fetch(base+path,{method,headers:body===null?{}:{'content-type':'application/json'},body:body===null?null:JSON.stringify(body)});
  return {status:response.status,json:await response.json() as Data};
 };
 const enable=(kind:ExternalAgentKind)=>ownerCall('PUT','/api/'+kind+'-agent/settings',{enabled:true});
 const scope=(kind:ExternalAgentKind,value:string)=>ownerCall('PUT','/api/'+kind+'-agent/scope',{scope:value,confirm:true});
 const issue=async(kind:ExternalAgentKind,extra:Data={})=>{
  const made=await ownerCall('POST','/api/'+kind+'-agent/clients',{name:'fake-'+kind,rateLimitPerMinute:600,...extra});
  expect(made.status).toBe(201);return made.json as unknown as McpClientCreated;
 };
 const signed=(value:string|null):Record<string,string>=>value===null?{}:{authorization:'Bearer '+value};
 const post=(path:string,value:string|null,body:unknown,extra:Record<string,string>={})=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-06-18','a2a-version':'1.0',...signed(value),...extra},body:typeof body==='string'?body:JSON.stringify(body)});
 let rpcId=0;
 const rpc=async(value:string,method:string,params:unknown={})=>{const response=await post('/a2a',value,{jsonrpc:'2.0',id:++rpcId,method,params}),json=await response.json() as Data;expect(json.id).toBe(rpcId);return json;};
 const good=async(value:string,method:string,params:unknown={})=>{const json=await rpc(value,method,params);expect(json.error,method+' '+JSON.stringify(json.error)).toBeFalsy();return json.result as Data;};
 let messages=0;
 const message=(text:string,extra:Data={})=>({messageId:'fake-message-'+(++messages),role:'ROLE_USER',parts:[{text}],...extra});
 /** Reads an SSE answer to its end; `onEvent` runs as each arrives. */
 const stream=async(value:string,method:string,params:unknown,onEvent?:(event:Data,all:Data[])=>void)=>{
  const response=await post('/a2a',value,{jsonrpc:'2.0',id:'s',method,params});
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const events:Data[]=[],decoder=new TextDecoder();let rest='';
  for await(const chunk of response.body!){
   rest+=decoder.decode(chunk,{stream:true});
   for(let at=rest.indexOf('\n\n');at>=0;at=rest.indexOf('\n\n')){const block=rest.slice(0,at);rest=rest.slice(at+2);if(block.startsWith('data: ')){const event=JSON.parse(block.slice(6)) as Data;events.push(event);onEvent?.(event,events);}}
  }
  return events;
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(done=>setTimeout(done,20));}throw new Error('timed out waiting for '+what);};

 it('keeps API, MCP and A2A apart: every scope × place × token',async()=>{
  await enable('mcp');await enable('a2a');
  const api=(await apiTokens.create({name:'fake-api',scope:'agent',expiresInDays:null,rateLimitPerMinute:600})).token;
  const live={mcp:(await issue('mcp')).token,a2a:(await issue('a2a')).token};
  expect(live.a2a).toMatch(a2aTokenPattern);
  const dead:Record<string,Record<ExternalAgentKind,string>>={revoked:{mcp:'',a2a:''},expired:{mcp:'',a2a:''}};
  for(const kind of ['mcp','a2a'] as const){
   const revoked=await issue(kind);await ownerCall('DELETE','/api/'+kind+'-agent/clients/'+revoked.item.id);dead.revoked![kind]=revoked.token;
   dead.expired![kind]=(await issue(kind,{expiresInDays:1})).token;
  }
  // The expired ones: a day and more later for them alone (their files say when they end).
  for(const kind of ['mcp','a2a'] as const){
   const service=clients[kind] as unknown as {data:{clients:{id:string;expiresAt:string|null}[]}},id=dead.expired![kind].slice(8,20);
   service.data.clients.find(item=>item.id===id)!.expiresAt=new Date(Date.now()-1000).toISOString();
  }
  const doors={
   api:(value:string|null,from:Record<string,string>)=>fetch(base+'/v1/models',{headers:{...signed(value),...from}}),
   mcp:(value:string|null,from:Record<string,string>)=>post('/mcp/agent',value,{jsonrpc:'2.0',id:1,method:'tools/list'},from),
   a2a:(value:string|null,from:Record<string,string>)=>post('/a2a',value,{jsonrpc:'2.0',id:1,method:'ListTasks',params:{}},from),
  };
  let checked=0;
  for(const openApi of [false,true])for(const openMcp of [false,true])for(const openA2a of [false,true]){
   await apiTokens.saveExposure({allowTailnet:openApi,allowExternal:openApi,confirm:true});
   await scope('mcp',openMcp?'public':'local');await scope('a2a',openA2a?'public':'local');
   // Changing one changed neither of the others.
   expect(await apiTokens.exposure()).toEqual({allowTailnet:openApi,allowExternal:openApi});
   expect([access.scope('mcp'),access.scope('a2a')]).toEqual([openMcp?'public':'local',openA2a?'public':'local']);
   const opened={api:openApi,mcp:openMcp,a2a:openA2a};
   for(const [place,from] of [['local',{}],['tailnet',tailnetFrom],['public',publicFrom]] as const)for(const door of ['api','mcp','a2a'] as const){
    const closed=place!=='local'&&!opened[door];
    const tokens:Record<string,string|null>={none:null,api,mcp:live.mcp,a2a:live.a2a,...door==='api'?{}:{revoked:dead.revoked![door],expired:dead.expired![door]}};
    for(const [name,value] of Object.entries(tokens)){
     const response=await doors[door](value,from),label=JSON.stringify(opened)+' '+door+' from '+place+' with '+name;
     expect(response.status,label).toBe(closed?403:name===door?200:401);
     const text=await response.text();checked++;
     if(door!=='api'&&closed)expect(text,label).toContain(door==='mcp'?'MCP 접속 범위':'A2A 접속 범위');
     if(door!=='api'&&response.status===401){
      const challenge=response.headers.get('www-authenticate')!;
      expect(challenge,label).toMatch(/^Bearer realm="agentos-/);expect(challenge.includes('error='),label).toBe(name!=='none');
      if(door==='mcp')expect(challenge,label).toContain(mcpResourceMetadataPath);
     }
     for(const secret of [api,live.mcp,live.a2a])expect(text,label).not.toContain(secret);
    }
   }
  }
  expect(checked).toBe(8*3*(4+6+6));
 },120_000);

 it('is closed and off by default, asks before going public, and answers only the owner about it',async()=>{
  const {token}=await issue('a2a');
  expect((await ownerCall('GET','/api/a2a-agent')).json).toMatchObject({enabled:false,path:'/a2a',connection:{scope:'local',migrated:null}});
  expect((await ownerCall('GET','/api/mcp-agent')).json).toMatchObject({enabled:false,connection:{scope:'local'}});
  // Off: no card, no endpoint, no metadata, whatever the token.
  expect((await fetch(base+a2aCardPath)).status).toBe(404);
  expect((await post('/a2a',token,{jsonrpc:'2.0',id:1,method:'ListTasks'})).status).toBe(404);
  expect((await fetch(base+mcpResourceMetadataPath)).status).toBe(404);
  await enable('a2a');
  expect((await post('/mcp/agent',token,{jsonrpc:'2.0',id:1,method:'tools/list'})).status).toBe(404);
  const asked=await ownerCall('PUT','/api/a2a-agent/scope',{scope:'public'});
  expect(asked).toMatchObject({status:409,json:{error:{code:'confirmation_required'}}});
  expect((await ownerCall('PUT','/api/a2a-agent/scope',{scope:'external',confirm:true})).status).toBe(422);
  await scope('a2a','tailnet');
  const connection=(await ownerCall('GET','/api/a2a-agent')).json.connection;
  expect(connection.networks).toMatchObject([{network:'local',allowed:true,url:base+'/a2a'},{network:'tailnet',allowed:true,url:'https://fake-mac.fake-tailnet.ts.net/a2a'},{network:'public',allowed:false,cardUrl:'https://agentos.example.com'+a2aCardPath}]);
  expect(networksText(connection).join('\n')).toMatch(/열림\s+tailnet[\s\S]*닫힘\s+공개 주소/);
  expect((await fetch(base+a2aCardPath,{headers:tailnetFrom})).status).toBe(200);
  expect((await fetch(base+a2aCardPath,{headers:publicFrom})).status).toBe(403);
  // Every route is the owner's alone, and denied to agents.
  signedIn=false;
  for(const kind of ['mcp','a2a'])for(const [method,path,body] of [['GET','',null],['PUT','/settings',{enabled:false}],['PUT','/scope',{scope:'local'}],['POST','/test',{}],['POST','/clients',{name:'x'}]] as const)
   expect((await ownerCall(method,'/api/'+kind+'-agent'+path,body)).status,kind+path).toBe(401);
  const rows=agentRoutePolicies.filter(([,url])=>/^\/(?:api\/(?:cli\/)?(?:mcp|a2a)(?:-agent)?(?:\/(?:settings|scope|test|clients.*))?|mcp\/agent|a2a|\.well-known\/(?:agent-card\.json|oauth-protected-resource\/mcp\/agent))$/.test(url));
  expect(rows.length).toBeGreaterThanOrEqual(34);
  for(const [method,url] of rows)expect(agentRoutePolicy(method,url),method+' '+url).toBe('deny');
 },60_000);

 it('takes over the MCP reach once at the upgrade, and an older version never gets further than the scope chosen here',async()=>{
  /** What a version before the separate scopes answers, from the files it knows. */
  const older=async()=>{
   const file=JSON.parse((await f.store.get('mcp-clients.json'))??'{"enabled":false}') as {enabled:boolean},api=await apiTokens.exposure();
   return {local:file.enabled,tailnet:file.enabled&&api.allowTailnet,external:file.enabled&&api.allowExternal};
  };
  const now=()=>({local:access.enabled('mcp'),tailnet:access.enabled('mcp')&&access.allows('mcp','tailnet'),external:access.enabled('mcp')&&access.allows('mcp','external')});
  const upgrade=async(enabled:boolean,exposure:ApiExposure)=>{
   await rm(join(f.config.privateDir,'external-agent-access.json'),{force:true});
   await f.store.set('mcp-clients.json',JSON.stringify({version:1,enabled,clients:[]}));
   (clients.mcp as unknown as {data:unknown}).data=null;
   access=makeAccess();
   await f.store.set('api-tokens.json',JSON.stringify({version:1,exposure,tokens:[]}));
   apiTokens=new ApiTokenService({store:f.store,aroundExposure:(next,commit)=>access.aroundApiExposure(next,commit)});
   await access.start(legacy());
  };
  for(const allowTailnet of [false,true])for(const allowExternal of [false,true]){
   await upgrade(true,{allowTailnet,allowExternal});
   // The same places as before, nothing more, and an untouched install may go back without a break.
   expect(now()).toEqual({local:true,tailnet:allowTailnet,external:allowExternal});expect(await older()).toEqual(now());
   expect((await access.connection('mcp')).migrated===null).toBe(!allowTailnet&&!allowExternal);
   expect([access.enabled('a2a'),access.scope('a2a')]).toEqual([false,'local']);
   // Decided once: the API switches move alone from here on, also after a restart.
   await apiTokens.saveExposure({allowTailnet:true,allowExternal:true,confirm:true});
   expect(now()).toEqual({local:true,tailnet:allowTailnet,external:allowExternal});
   const again=makeAccess();await again.start(legacy());
   expect([again.scope('mcp'),again.allows('mcp','external')]).toEqual([access.scope('mcp'),allowExternal]);
   await upgrade(false,{allowTailnet,allowExternal});
   expect(now()).toEqual({local:false,tailnet:false,external:false});expect(access.scope('mcp')).toBe('local');
  }
  // Every scope against every API setting: an older version is never more open than what is chosen here.
  await upgrade(true,{allowTailnet:true,allowExternal:false});
  for(const chosen of ['local','tailnet','public'] as const)for(const allowTailnet of [false,true])for(const allowExternal of [false,true])for(const scopeFirst of [false,true]){
   const steps=[()=>access.setScope('mcp',{scope:chosen,confirm:true}),()=>apiTokens.saveExposure({allowTailnet,allowExternal,confirm:true})];
   for(const step of scopeFirst?steps:steps.reverse())await step();
   const was=await older(),opens=scopeOpens(chosen);
   expect(!was.tailnet||opens.tailnet,chosen).toBe(true);expect(!was.external||opens.external,chosen).toBe(true);
   expect((await access.connection('mcp')).migrated).toBeNull();
  }
  // A2A tokens are in a file an older version never opens; a damaged access file closes both connections.
  await clients.a2a.create({name:'fake'});
  expect(await f.store.get('mcp-clients.json')).not.toContain('"name": "fake"');
  await f.store.set('external-agent-access.json','{"version":1,"mcp":{"enabled":true');
  const damaged=makeAccess();await damaged.start(legacy());
  expect([damaged.enabled('mcp'),damaged.enabled('a2a'),(await older()).local]).toEqual([false,false,false]);
 },60_000);

 it('serves a card with nothing about this install and the address the caller can use',async()=>{
  await enable('a2a');await scope('a2a','public');
  const local=await fetch(base+a2aCardPath),card=await local.json() as Data;
  expect(card).toMatchObject({name:'AgentOS',supportedInterfaces:[{url:base+'/a2a',protocolBinding:'JSONRPC',protocolVersion:'1.0'}],capabilities:{streaming:true,pushNotifications:false,extendedAgentCard:false},securityRequirements:[{schemes:{bearer:{list:[]}}}]});
  for(const field of ['description','version','defaultInputModes','defaultOutputModes','skills'])expect(card[field],field).toBeTruthy();
  const text=JSON.stringify(card);
  for(const secret of [f.config.home,nativeSpec.id,connectionId,'fake-a2a'])expect(text).not.toContain(secret);
  // The Host header picks among known addresses only; an invented one is not repeated.
  for(const [from,want] of [[tailnetFrom,'https://fake-mac.fake-tailnet.ts.net/a2a'],[publicFrom,'https://agentos.example.com/a2a']] as const)
   expect(((await (await fetch(base+a2aCardPath,{headers:from})).json()) as Data).supportedInterfaces[0].url).toBe(want);
  const etag=local.headers.get('etag')!;
  expect((await fetch(base+a2aCardPath,{headers:{'if-none-match':etag}})).status).toBe(304);
  expect(a2aConnectText(base,'fake-token')).toContain(base+a2aCardPath);
 },60_000);

 it('sends a message and waits, returns structured output as an artifact, lists, pages and goes on in the same conversation',async()=>{
  await enable('a2a');const {token,item}=await issue('a2a');
  const {task}=await good(token,'SendMessage',{message:message('README 정리해 줘')});
  expect(task).toMatchObject({status:{state:'TASK_STATE_COMPLETED'},artifacts:[{name:'answer',parts:[{text:'done: README 정리해 줘',mediaType:'text/plain'}]}]});
  expect(task.artifacts[0].metadata.agentos.reply).toMatchObject({model:nativeSpec.id,tokens:{input:10,output:5}});
  expect(JSON.stringify(task.artifacts[0].metadata)).not.toContain(connectionId);
  expect(task.id).not.toBe(task.contextId);
  // The same service as MCP: marked as untrusted, asked by this client, in the client's first mode, in the owner's list by its origin.
  expect(userTexts(model.requests[0]!).at(-1)).toContain('[외부 에이전트 지시 · 🔌 A2A: fake-a2a');
  expect((await agent.getSession(task.contextId)).permissionMode).toBe('acceptEdits');
  expect((await agent.getSession(task.contextId)).title).toMatch(/^🔌 A2A: fake-a2a · /);
  expect(roleOf({kind:'mcp',clientId:item.id,name:'x',trust:'trusted'},{mcp:externalRoster(clients.mcp,clients.a2a)})).toBe('system');
  const schema={type:'object',properties:{ok:{type:'boolean'},count:{type:'number'}},required:['ok','count']};
  const structured=(await good(token,'SendMessage',{message:message('JSON please'),metadata:{agentos:{outputSchema:schema}}})).task;
  expect(structured.artifacts).toContainEqual(expect.objectContaining({name:'output',parts:[{data:{ok:true,count:3},mediaType:'application/json'}]}));
  // A retry of the same message is the same task; the conversation goes on with its contextId.
  const once=message('once'),first=(await good(token,'SendMessage',{message:once})).task,retry=(await good(token,'SendMessage',{message:once})).task;
  expect(retry.id).toBe(first.id);
  const next=(await good(token,'SendMessage',{message:message('and now this',{contextId:task.contextId})})).task;
  expect(next.contextId).toBe(task.contextId);expect(next.id).not.toBe(task.id);expect(next.artifacts).toHaveLength(1);
  // A task that is over takes no more messages; the ids must belong together.
  expect((await rpc(token,'SendMessage',{message:message('more',{taskId:task.id})})).error).toMatchObject({code:-32004,data:[{reason:'UNSUPPORTED_OPERATION',domain:'a2a-protocol.org'}]});
  expect((await rpc(token,'SendMessage',{message:message('more',{taskId:task.id,contextId:first.contextId})})).error.code).toBe(-32602);
  expect((await good(token,'GetTask',{id:task.id,historyLength:0})).status.state).toBe('TASK_STATE_COMPLETED');
  const all=await good(token,'ListTasks',{});
  expect(all).toMatchObject({totalSize:4,pageSize:50,nextPageToken:''});
  expect(all.tasks.every((entry:Data)=>!('artifacts' in entry))).toBe(true);
  expect(all.tasks.map((entry:Data)=>entry.status.timestamp)).toEqual(all.tasks.map((entry:Data)=>entry.status.timestamp).toSorted().toReversed());
  const seen:string[]=[];let pageToken='';
  do{const page=await good(token,'ListTasks',{pageSize:1,...pageToken?{pageToken}:{}});seen.push(...page.tasks.map((entry:Data)=>entry.id));pageToken=page.nextPageToken;}while(pageToken);
  expect(seen).toEqual(all.tasks.map((entry:Data)=>entry.id));
  expect((await good(token,'ListTasks',{contextId:task.contextId})).totalSize).toBe(2);
  expect((await good(token,'ListTasks',{status:'TASK_STATE_WORKING'})).totalSize).toBe(0);
  expect((await good(token,'ListTasks',{includeArtifacts:true,pageSize:2})).tasks[0].artifacts).toHaveLength(1);
 },90_000);

 it('lists tasks that ended within one second by their milliseconds, not by their ids',async()=>{
  await enable('a2a');const {token}=await issue('a2a');
  const ids:string[]=[];for(const text of ['one','two','three'])ids.push((await good(token,'SendMessage',{message:message(text)})).task.id);
  // Both directions: an order by id alone can be right for one of them only.
  for(const order of [ids,ids.toReversed()]){
   for(const [index,id] of order.entries()){
    const [run]=await f.db.sql`UPDATE native_runs SET finished_at=${'2026-01-02T03:04:05.'+(9-index)+'00Z'} WHERE id=${id} RETURNING id`;expect(run?.id).toBe(id);
   }
   const {tasks}=await good(token,'ListTasks',{});
   expect(tasks.map((entry:Data)=>entry.id)).toEqual(order);
   expect(tasks.map((entry:Data)=>entry.status.timestamp)).toEqual(['2026-01-02T03:04:05.900Z','2026-01-02T03:04:05.800Z','2026-01-02T03:04:05.700Z']);
  }
 },60_000);

 it('streams a task from the first state to the last, takes a follow-up while it works, resubscribes and cancels',async()=>{
  await enable('a2a');const {token}=await issue('a2a');
  gate=Promise.withResolvers<void>();
  let taskId='';
  const running=stream(token,'SendStreamingMessage',{message:message('HOLD long work')},event=>{taskId||=event.result?.task?.id??'';});
  await until(()=>!!taskId,'the first event');
  await until(async()=>(await good(token,'GetTask',{id:taskId})).status.state==='TASK_STATE_WORKING','working');
  const second=stream(token,'SubscribeToTask',{id:taskId});
  const followed=(await good(token,'SendMessage',{message:message('then this',{taskId}),configuration:{returnImmediately:true}})).task;
  expect(followed).toMatchObject({id:taskId,status:{state:'TASK_STATE_WORKING'}});
  gate.resolve();
  for(const events of await Promise.all([running,second])){
   expect(events[0]!.result.task.id).toBe(taskId);
   for(const event of events)expect(Object.keys(event.result)).toHaveLength(1);
   expect(events.filter(event=>event.result.artifactUpdate)).toHaveLength(2);
   expect(events.at(-1)!.result.statusUpdate).toMatchObject({taskId,status:{state:'TASK_STATE_COMPLETED'}});
  }
  expect((await rpc(token,'SubscribeToTask',{id:taskId})).error.code).toBe(-32004);
  gate=Promise.withResolvers<void>();
  const held=(await good(token,'SendMessage',{message:message('HOLD to cancel'),configuration:{returnImmediately:true}})).task;
  await until(async()=>(await good(token,'GetTask',{id:held.id})).status.state==='TASK_STATE_WORKING','held working');
  expect((await good(token,'CancelTask',{id:held.id})).status.state).toBe('TASK_STATE_CANCELED');
  expect((await rpc(token,'CancelTask',{id:held.id})).error.code).toBe(-32002);
 },90_000);

 it('answers a question, and no standard client ever approves a confirmation card',async()=>{
  await enable('a2a');const {token}=await issue('a2a');
  const asking=(await good(token,'SendMessage',{message:message('ASK which side')})).task;
  expect(asking.status).toMatchObject({state:'TASK_STATE_INPUT_REQUIRED',message:{role:'ROLE_AGENT',metadata:{agentos:{canAnswer:true,options:['왼쪽','오른쪽']}}}});
  const reply=message('왼쪽',{taskId:asking.id,contextId:asking.contextId}),answered=(await good(token,'SendMessage',{message:reply})).task;
  expect(answered).toMatchObject({id:asking.id,status:{state:'TASK_STATE_COMPLETED'}});
  expect(answered.artifacts.at(-1).parts[0].text).toContain('왼쪽');
  // The same answer sent again (a lost response) changes nothing and is not refused as a message to a finished task.
  expect((await good(token,'SendMessage',{message:reply})).task).toMatchObject({id:asking.id,status:{state:'TASK_STATE_COMPLETED'}});
  // A card: the client may neither approve it nor get past it with other words; the owner does, and the waiting stream sees the end.
  const target=join(outside,'standard.txt'),card=(await good(token,'SendMessage',{message:message('WRITE:'+target)})).task;
  expect(card.status).toMatchObject({state:'TASK_STATE_INPUT_REQUIRED',message:{metadata:{agentos:{kind:'confirmation',canAnswer:false}}}});
  for(const words of ['approve',permissionChoice.once,'질문: x\n답변: '+permissionChoice.once])
   expect((await rpc(token,'SendMessage',{message:message(words,{taskId:card.id})})).error.data[0].reason).toBe('OWNER_APPROVAL_REQUIRED');
  const ask=agent.questions.open(card.contextId)[0]!;
  // Even as the next message of the conversation, in the exact words of the card.
  await rpc(token,'SendMessage',{message:message('질문: '+ask.question.question+'\n답변: '+permissionChoice.once,{contextId:card.contextId}),configuration:{returnImmediately:true}});
  expect(ask.state).toBe('waiting');await expect(readFile(target,'utf8')).rejects.toThrow();
  const waiting=stream(token,'SubscribeToTask',{id:card.id});
  await agent.submit(card.contextId,{message:'질문: '+ask.question.question+'\n답변: '+permissionChoice.once,idempotencyKey:'fake-owner-once'});
  expect((await waiting).at(-1)!.result.statusUpdate.status.state).toBe('TASK_STATE_COMPLETED');
  expect(await readFile(target,'utf8')).toBe('fake-a2a-output');
  // A client the owner trusts approves its own.
  const trusted=(await issue('a2a',{trust:'trusted'})).token,own=join(outside,'trusted.txt');
  const mine=(await good(trusted,'SendMessage',{message:message('WRITE:'+own),metadata:{agentos:{mode:'acceptEdits'}}})).task;
  expect((await good(trusted,'SendMessage',{message:message('approve',{taskId:mine.id})})).task.status.state).toBe('TASK_STATE_COMPLETED');
  expect(await readFile(own,'utf8')).toBe('fake-a2a-output');
 },90_000);

 it('keeps clients apart, read-only tokens reading, limits in force, and ends the stream of a revoked client',async()=>{
  await enable('a2a');
  const one=await issue('a2a',{maxConcurrent:1}),two=await issue('a2a',{trust:'trusted'}),reader=await issue('a2a',{access:'read'});
  const {task}=await good(one.token,'SendMessage',{message:message('mine')});
  for(const [method,params] of [['GetTask',{id:task.id}],['CancelTask',{id:task.id}],['SubscribeToTask',{id:task.id}],['SendMessage',{message:message('x',{taskId:task.id})}]] as const)
   expect((await rpc(two.token,method,params)).error,method).toMatchObject({code:-32001,data:[{reason:'TASK_NOT_FOUND'}]});
  expect((await rpc(two.token,'SendMessage',{message:message('x',{contextId:task.contextId})})).error.code).toBe(-32602);
  expect((await good(two.token,'ListTasks',{})).totalSize).toBe(0);
  expect((await good(reader.token,'ListTasks',{})).totalSize).toBe(0);
  for(const [method,params] of [['SendMessage',{message:message('x')}],['SendStreamingMessage',{message:message('x')}],['CancelTask',{id:task.id}]] as const){
   const refused=await post('/a2a',reader.token,{jsonrpc:'2.0',id:1,method,params});
   expect(refused.status,method).toBe(403);expect(refused.headers.get('www-authenticate')).toContain('scope="agent"');
  }
  gate=Promise.withResolvers<void>();
  const events:Data[]=[],held=stream(one.token,'SendStreamingMessage',{message:message('HOLD on')},event=>events.push(event));
  await until(()=>events.length>0,'the stream');
  expect((await rpc(one.token,'SendMessage',{message:message('one more')})).error.data[0].reason).toBe('TOO_MANY_TASKS');
  await ownerCall('DELETE','/api/a2a-agent/clients/'+one.item.id);
  expect((await held).at(-1)!.error.data[0].reason).toBe('REVOKED_TOKEN');
  gate.resolve();
  const tight=await issue('a2a',{rateLimitPerMinute:2});
  await good(tight.token,'ListTasks',{});await good(tight.token,'ListTasks',{});
  const limited=await post('/a2a',tight.token,{jsonrpc:'2.0',id:1,method:'ListTasks'});
  expect(limited.status).toBe(429);expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  // Every call is on this connection's own list, none on the other's.
  const recent=(await ownerCall('GET','/api/a2a-agent')).json.recent as Data[];
  expect(recent).toEqual(expect.arrayContaining([expect.objectContaining({tool:'SendMessage',ok:true,taskId:task.contextId}),expect.objectContaining({tool:'GetTask',ok:false,code:'TASK_NOT_FOUND'})]));
  expect((await ownerCall('GET','/api/mcp-agent')).json.recent).toEqual([]);
 },90_000);

 it('refuses what the protocol does not allow or AgentOS does not offer, with the protocol\'s own codes',async()=>{
  await enable('a2a');const {token}=await issue('a2a');
  const raw=async(body:unknown,extra:Record<string,string>={})=>(await (await post('/a2a',token,body,extra)).json() as Data).error.code;
  expect(await raw('{not json')).toBe(-32700);expect(await raw([{jsonrpc:'2.0',id:1,method:'ListTasks'}])).toBe(-32600);expect(await raw({id:1,method:'ListTasks'})).toBe(-32600);
  expect(await raw({jsonrpc:'2.0',id:1,method:'message/send'})).toBe(-32601);
  for(const version of ['0.3','2.0',''])expect(await raw({jsonrpc:'2.0',id:1,method:'ListTasks'},{'a2a-version':version}),version).toBe(-32009);
  const badCursor=Buffer.from('nonsense').toString('base64url');
  const code=async(method:string,params:unknown)=>(await rpc(token,method,params)).error?.code;
  for(const method of ['CreateTaskPushNotificationConfig','GetTaskPushNotificationConfig','ListTaskPushNotificationConfigs','DeleteTaskPushNotificationConfig'])expect(await code(method,{}),method).toBe(-32003);
  expect(await code('SendMessage',{message:message('x'),configuration:{taskPushNotificationConfig:{url:'http://127.0.0.1:1/hook'}}})).toBe(-32003);
  expect(await code('GetExtendedAgentCard',{})).toBe(-32004);
  for(const part of [{url:'http://127.0.0.1:1/file'},{raw:'aGk='}])expect(await code('SendMessage',{message:message('x',{parts:[part]})})).toBe(-32005);
  expect(await code('SendMessage',{message:message('x'),configuration:{acceptedOutputModes:['image/png']}})).toBe(-32005);
  for(const bad of [{parts:[]},{parts:[{text:'a',data:1}]},{role:'ROLE_AGENT'},{messageId:''}])expect(await code('SendMessage',{message:message('x',bad)}),JSON.stringify(bad)).toBe(-32602);
  expect(await code('SendMessage',{message:message('x'),metadata:{agentos:{mode:'full'}}})).toBe(-32602);
  expect(await code('GetTask',{id:'not-a-task'})).toBe(-32001);expect(await code('ListTasks',{pageSize:101})).toBe(-32602);expect(await code('ListTasks',{pageToken:badCursor})).toBe(-32602);
  expect(model.requests).toHaveLength(0);
 },60_000);

 it('tests a connection step by step and says where it stops',async()=>{
  const run=async(kind:ExternalAgentKind,body:Data={})=>(await ownerCall('POST','/api/'+kind+'-agent/test',body)).json as unknown as ExternalAgentTestResult;
  const states=(result:ExternalAgentTestResult)=>Object.fromEntries(result.steps.map(step=>[step.id,step.state]));
  for(const kind of ['mcp','a2a'] as const){
   const off=await run(kind);expect(off.ok).toBe(false);expect(states(off)).toMatchObject({enabled:'failed',scope:'skipped',tools:'skipped'});
   await enable(kind);
   // On, but no client could connect yet: everything works except that there is no token to hand out.
   const empty=await run(kind);expect(empty.ok).toBe(true);expect(states(empty)).toMatchObject({enabled:'ok',scope:'ok',tools:'ok'});
   const [offState,emptyState]=[states(off).token,states(empty).token];
   expect([offState,emptyState]).toEqual(['skipped','warning']);
   const made=await issue(kind);
   expect(states(await run(kind)).token).toBe('ok');
   expect((await run(kind,{token:made.token})).ok).toBe(true);
   await ownerCall('DELETE','/api/'+kind+'-agent/clients/'+made.item.id);
   const revoked=await run(kind,{token:made.token});
   expect(states(revoked).token).toBe('failed');expect(testText(revoked)).toContain('✗ 토큰');expect(JSON.stringify(revoked)).not.toContain(made.token);
   const outsideRun=await run(kind,{via:'tailnet'});
   expect(states(outsideRun).scope).toBe('failed');expect(outsideRun.steps.find(step=>step.id==='scope')!.detail).toContain('접속 범위');
   // The test's own token is gone afterwards and leaves no client or call behind.
   const {items,recent}=(await ownerCall('GET','/api/'+kind+'-agent')).json;
   expect(items).toHaveLength(1);expect(recent.some((entry:Data)=>entry.clientName==='연결 시험')).toBe(false);
  }
 },60_000);
});
