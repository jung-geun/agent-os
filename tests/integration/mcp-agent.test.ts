import Fastify,{type FastifyInstance} from 'fastify';
import {mkdir,mkdtemp,readFile,rm,stat,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {auth as sdkAuth,type OAuthClientProvider} from '@modelcontextprotocol/sdk/client/auth.js';
import type {OAuthClientInformationMixed,OAuthTokens} from '@modelcontextprotocol/sdk/shared/auth.js';
import {Client as LegacyClient} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport as LegacyTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {AppError,type ModelStreamRequest} from '@agent-os/contracts';
import {checkMcpConnection,mcpConnectExamples,mcpTokenPattern,type McpClientCreated} from '@agent-os/contracts/mcp-agent';
import {permissionChoice} from '@agent-os/contracts/tool-permissions';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {McpAgentTasks,McpClientService,externalAgentOwner,mcpTaskChanged,registerExternalAgentOwnerRoutes,registerMcpAgentRoutes} from '../../apps/control/src/mcp-agent.ts';
import {taskOAuthRegistrationLimits} from '../../apps/control/src/mcp-agent-oauth.ts';
import {ExternalAgentAccess} from '../../apps/control/src/external-agent-access.ts';
import {ExternalAgentTester} from '../../apps/control/src/external-agent-test.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {roleOf} from '../../apps/control/src/run-policy.ts';
import {mayAnswer} from '../../apps/control/src/native-async.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {clientsTable,connectText,mcpCommand} from '../../scripts/agentos-cli/mcp.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {permissionModeFile} from '../../apps/control/src/native-permission-mode.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';

import {settingTier} from '../../apps/control/src/agentos-setting-tiers.ts';
import type {AgentOSSettings} from '../../apps/control/src/agentos-settings.ts';

/*
 * AgentOS as an MCP server for external agents (apps/control/src/mcp-agent.ts, docs/mcp-server.md): a real Fastify server and socket,
 * real SQLite, the real native agent driven by the scripted model, and the official MCP clients (v2 @modelcontextprotocol/client and
 * the 2025-era v1 SDK client most agent CLIs ship today) over Streamable HTTP. Every name and token here is a fake fixture.
 */
type Request=ModelStreamRequest;
const lastUser=(request:Request)=>userTexts(request).at(-1)??'';

describe('AgentOS MCP server for external agents',()=>{
 let f:IntegrationFixture,app:FastifyInstance,agent:NativeAgentService,clients:McpClientService,tasks:McpAgentTasks,base:string,outside:string;
 let signedIn=true,gate:PromiseWithResolvers<void>|undefined;
 const audits:{type:string;payload:Record<string,unknown>}[]=[];
 const open:{close():Promise<void>}[]=[];
 // The scripted agent: HOLD waits for the gate, WRITE:<path> writes a file there, ASK asks the requester, SETTINGS tries an owner-only
 // change, JSON answers structured; anything else answers "done: <instruction>".
 const model=scriptedModel((request):Turn=>{
  const said=userTexts(request).join('\n'),results=toolResults(request);
  if(results.length)return {text:'after tool: '+results.at(-1)!.text.slice(0,300)};
  if(said.includes('HOLD')&&gate)return {text:'working',hold:gate.promise};
  const write=/WRITE:(\S+)/.exec(lastUser(request));
  if(write)return {tools:[{name:'write_file',args:{path:write[1]!,content:'fake-mcp-output'}}]};
  if(lastUser(request).includes('ASK'))return {tools:[{name:'ask_user',args:{question:'어느 쪽으로 할까요?',kind:'single',options:[{label:'왼쪽'},{label:'오른쪽'}]}}]};
  if(lastUser(request).includes('SETTINGS'))return {tools:[{name:'agentos_settings',args:{action:'set',key:'agent.permissionMode',value:'full',reason:'fake'}}]};
  if(lastUser(request).includes('JSON'))return {text:'{"ok":true,"count":3}'};
  const instruction=lastUser(request).split('\n\n').at(-1)??'';
  return {text:'done: '+instruction.slice(0,60)};
 });

 let principals:AgentPrincipalService;
 let tokenClock=0;
 // AGENTOS_MCP_AGENT_OAUTH: forced on for the older tests; the setting's own tests turn it off.
 let oauthForced=true,settings:AgentOSSettings;
 let access:ExternalAgentAccess;
 const publicOrigin='https://mcp.example.invalid';
 const tailnetOrigin='https://fixture.tail.test.ts.net';
 beforeEach(async()=>{
  tokenClock=0;oauthForced=true;
  safety.reset();signedIn=true;gate=undefined;audits.length=0;model.requests.length=0;
  f=await integrationFixture();
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  outside=await mkdtemp(join(tmpdir(),'mcp-agent-outside-'));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  access=new ExternalAgentAccess({get oauthForced(){return oauthForced;},store:f.store,origins:async()=>({local:base,tailnet:tailnetOrigin,public:[publicOrigin]}),audit:async(type,payload)=>{audits.push({type,payload});}});
  clients=new McpClientService({access,oauthEnabled:()=>access.oauthEnabled(),oauthResource:publicOrigin+'/mcp/agent',now:()=>Date.now()+tokenClock,store:f.store,audit:async(type,payload)=>{audits.push({type,payload});}});
  await clients.load();
  await access.start({enabled:()=>clients.olderEnabled(),setEnabled:value=>clients.setOlderEnabled(value),exposure:async()=>({allowTailnet:true,allowExternal:false})});
  agent.mcpRoster=clients.roster();
  settings=installAgentOSSettings(agent,{agent,mcpOAuth:access,store:f.store,audit:async()=>{}});
  let current:McpAgentTasks|undefined;
  tasks=current=new McpAgentTasks({agent,clients,changed:mcpTaskChanged(()=>current),projects:{list:async()=>({items:[
   {id:'own',slug:'own',name:'own',workDir:workspace,state:'active'},{id:'other',slug:'other',name:'other',workDir:outside,state:'active'},
  ]})}});
  app=Fastify({trustProxy:'127.0.0.1'});
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>{if(!signedIn)throw new AppError('unauthorized','Owner sign-in required',401);return f.owner;};
  principals=new AgentPrincipalService(f.db,publicOrigin);
  principals.install(app);
  app.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string'},(_r,body,done)=>done(null,body));
  registerMcpAgentRoutes(app,{clients,tasks,access,oauthOwner:{ownerPrincipal:async headers=>{if(!headers.get('cookie')?.includes('test-owner=1'))throw new AppError('unauthorized','Sign in',401);return owner();}}});
  const connection=externalAgentOwner(clients,access,new ExternalAgentTester(access));
  registerExternalAgentOwnerRoutes(app,{owners:{mcp:connection,a2a:connection},auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },60_000);
 afterEach(async()=>{
  gate?.resolve();
  for(const item of open.splice(0))await item.close().catch(()=>undefined);
  await agent.close();await app.close();await clients.settled();await f.close();await rm(outside,{recursive:true,force:true});safety.reset();
 },60_000);

 const resource=publicOrigin+'/mcp/agent',issuer=resource+'/oauth';
 const oauthMeta=publicOrigin+'/.well-known/oauth-authorization-server/mcp/agent/oauth';
 const fakeHttp:typeof fetch=async(input,init)=>{
  const request=new Request(input instanceof URL?input.href:input,init),url=new URL(request.url);
  // Only the in-process server is reachable; the fake callback is inspected, never fetched.
  expect(url.origin).toBe(publicOrigin);
  const response=await app.inject({method:request.method as 'GET'|'POST',url:url.pathname+url.search,headers:{'x-forwarded-proto':'https',...Object.fromEntries(request.headers),host:url.host},
   payload:request.body?await request.text():undefined});
  const headers=new Headers();for(const [key,value] of Object.entries(response.headers))if(value!==undefined)headers.set(key,String(value));
  return new Response(response.body||null,{status:response.statusCode,headers});
 };
 const browser={cookie:'test-owner=1'};
 const callbackUri='http://127.0.0.1:23119/callback';
 const approval=(page:string)=>/name="flow" value="([^"]+)"/.exec(page)?.[1]??'';
 const protocolPost=(path:string,body:Record<string,string>,headers:Record<string,string>={})=>fakeHttp(issuer+path,{method:'POST',body:new URLSearchParams(body),headers});
 const register=(values:Record<string,unknown>={},ip?:string)=>fakeHttp(issuer+'/register',{method:'POST',headers:{'content-type':'application/json',...ip?{'x-forwarded-for':ip}:{}},body:JSON.stringify({redirect_uris:[callbackUri],token_endpoint_auth_method:'none',...values})});
 const fakeProvider=(scope:string)=>{
  let info:OAuthClientInformationMixed|undefined,tokens:OAuthTokens|undefined,verifier='',login:URL|undefined;
  const provider:OAuthClientProvider={redirectUrl:callbackUri,clientMetadata:{redirect_uris:[callbackUri],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],client_name:'<fake SDK client>'},
   state:()=> 'fake-session-state',clientInformation:()=>info,saveClientInformation:value=>{info=value;},tokens:()=>tokens,saveTokens:value=>{tokens=value;},
   redirectToAuthorization:url=>{login=url;},saveCodeVerifier:value=>{verifier=value;},codeVerifier:()=>verifier};
  const auth=(code?:string)=>sdkAuth(provider,{serverUrl:resource,authorizationCode:code,scope,fetchFn:fakeHttp});
  return {auth,login:()=>login!,info:()=>info!,tokens:()=>tokens!,verifier:()=>verifier};
 };
 const openOAuth=async()=>{
  await enable();
  expect((await ownerCall('PUT','/api/mcp-agent/scope',{scope:'public',confirm:true})).status).toBe(200);
 };

 it('tarsus-task-oauth: MCP SDK discovery, restricted registration, owner consent, exact audience and one-use PKCE',async()=>{
  expect((await fakeHttp(oauthMeta)).status).toBe(404);
  await enable();expect((await fakeHttp(oauthMeta)).status).toBe(403);
  await openOAuth();
  expect((await fakeHttp(oauthMeta,{headers:{'x-forwarded-proto':'http'}})).status).toBe(404);
  const local=await fetch(base+'/.well-known/oauth-protected-resource/mcp/agent');
  expect(await local.json()).not.toHaveProperty('authorization_servers');
  expect((await fakeHttp(resource)).headers.get('www-authenticate')).toContain('scope="agent:read"');
  const meta=await fakeHttp(oauthMeta);expect(await meta.json()).toMatchObject({issuer,token_endpoint:issuer+'/token',code_challenge_methods_supported:['S256']});
  expect((await register({redirect_uris:['https://client.example.invalid/callback']})).status).toBe(400);
  expect((await register({redirect_uris:['http://localhost:1234/callback#fragment']})).status).toBe(400);
  expect((await register({token_endpoint_auth_method:'client_secret_post'})).status).toBe(400);
  const sdk=fakeProvider('agent:read');expect(await sdk.auth()).toBe('REDIRECT');
  expect(sdk.login().searchParams.get('resource')).toBe(resource);
  const wrong=new URL(sdk.login());wrong.searchParams.set('redirect_uri','http://127.0.0.1:23119/other');
  expect((await fakeHttp(wrong,{headers:browser})).status).toBe(400);
  wrong.searchParams.set('redirect_uri',callbackUri);wrong.searchParams.set('resource',publicOrigin+'/mcp');
  const rejected=new URL((await fakeHttp(wrong,{headers:browser})).headers.get('location')!);
  expect(rejected.searchParams.get('error')).toBe('invalid_target');
  wrong.searchParams.set('resource',resource);wrong.searchParams.set('code_challenge_method','plain');
  expect(new URL((await fakeHttp(wrong,{headers:browser})).headers.get('location')!).searchParams.get('error')).toBe('invalid_request');
  expect((await fakeHttp(sdk.login())).status).toBe(401);
  const deniedFlow=approval(await (await fakeHttp(sdk.login(),{headers:browser})).text());
  const denied=await protocolPost('/authorize',{flow:deniedFlow,decision:'deny'},{...browser,origin:publicOrigin});
  expect(new URL(denied.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
  const consent=await fakeHttp(sdk.login(),{headers:{...browser,'sec-fetch-site':'cross-site'}});
  expect(consent.status).toBe(200);expect(consent.headers.get('cache-control')).toBe('no-store');
  expect(consent.headers.get('content-security-policy')).toContain(new URL(callbackUri).origin);
  expect(consent.headers.get('referrer-policy')).toBe('strict-origin');
  const page=await consent.text();expect(page).toContain('&lt;fake SDK client&gt;');expect(page).not.toContain('value="work"');
  const flow=approval(page),data={flow,decision:'read'},sameOrigin={...browser,origin:publicOrigin};
  expect((await protocolPost('/authorize',data,{...browser,origin:'https://elsewhere.invalid'})).status).toBe(403);
  expect((await protocolPost('/authorize',{flow,decision:'work'},sameOrigin)).status).toBe(400);
  const finish=await protocolPost('/authorize',data,sameOrigin);
  expect(finish.status).toBe(303);const result=new URL(finish.headers.get('location')!);
  expect(result.searchParams.get('iss')).toBe(issuer);expect(result.searchParams.get('state')).toBe('fake-session-state');
  expect((await protocolPost('/authorize',data,sameOrigin)).status).toBe(403);
  const code=result.searchParams.get('code')!;
  const exchange={grant_type:'authorization_code',code,redirect_uri:callbackUri,resource,client_id:sdk.info().client_id,code_verifier:sdk.verifier()};
  const other=await (await register()).json() as {client_id:string};
  for(const fields of [{client_id:other.client_id},{code_verifier:'z'.repeat(43)},{redirect_uri:'http://127.0.0.1:23118/callback'},{resource:publicOrigin+'/mcp'}]){
   expect((await protocolPost('/token',{...exchange,...fields})).status).toBe(400);
  }
  expect(await sdk.auth(code)).toBe('AUTHORIZED');
  expect(sdk.tokens()).toMatchObject({scope:'agent:read',expires_in:3600});
  expect((await protocolPost('/token',exchange)).status).toBe(400);
  const token=sdk.tokens().access_token;
  expect((await rawPost(token,{jsonrpc:'2.0',id:1,method:'tools/list'})).status).toBe(401); // Non-canonical local audience.
  expect(await clients.verify('Bearer '+token,resource)).toMatchObject({access:'read',trust:'standard',allowedRoots:[]});
  const mcp=new LegacyClient({name:'tarsus-task-oauth',version:'1.0'});
  open.push(mcp);
  await mcp.connect(new LegacyTransport(new URL(resource),{fetch:fakeHttp,requestInit:{headers:{authorization:'Bearer '+token}}}));
  expect((await mcp.listTools()).tools.map(tool=>tool.name)).toContain('agentos_tasks_list');
  expect((await mcp.listTools()).tools.map(tool=>tool.name)).not.toContain('agentos_task_create');
  const scoped=await fakeHttp(resource,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream'},
   body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'agentos_task_create',arguments:{instruction:'fake'}}})});
  expect(scoped.status).toBe(403);expect(scoped.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp/agent');
  expect((await protocolPost('/revoke',{client_id:'wrong-client',token})).status).toBe(200);
  expect((await fakeHttp(resource,{headers:{authorization:'Bearer '+token}})).status).not.toBe(401);
  expect((await protocolPost('/revoke',{client_id:sdk.info().client_id,token})).status).toBe(200);
  expect((await fakeHttp(resource,{headers:{authorization:'Bearer '+token}})).status).toBe(401);
  expect(JSON.stringify(audits)).not.toContain(token);
  expect(JSON.stringify(audits)).not.toContain(code);
 });

 it('tarsus-task-oauth: bounds pending registrations per caller and reclaims expired and evicted entries',async()=>{
  await openOAuth();
  const limits=taskOAuthRegistrationLimits, caller='192.0.2.1';
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  const registration=async(ip:string)=>{
   const response=await register({},ip);
   expect(response.status).toBe(201);
   return (await response.json() as {client_id:string}).client_id;
  };
  const authorize=(id:string)=>fakeHttp(issuer+'/authorize?'+new URLSearchParams({client_id:id,redirect_uri:callbackUri}),{headers:browser});
  try{
   const abandoned=await registration(caller);
   for(let n=1;n<limits.pendingPerCaller;n++)await registration(caller);
   expect((await register({},caller)).status).toBe(429);
   await registration('192.0.2.2');
   now+=limits.pendingMs+1;
   expect((await authorize(abandoned)).status).toBe(400);
   const oldest=await registration(caller);
   // Spread the registrations across source IPs and rate-limit windows, keeping the oldest unexpired.
   for(let n=0;n<limits.capacity-1;n++){
    if(n&&n%128===0)now+=60_001;
    await registration('198.51.100.'+(1+Math.floor(n/limits.pendingPerCaller)));
   }
   const newest=await registration('192.0.2.3');
   expect((await authorize(oldest)).status).toBe(400);
   expect((await authorize(newest)).status).toBe(303);
  }finally{clock.mockRestore();}
 },45_000);

 it('tarsus-task-oauth: work grants keep owner privileges and roots closed, expire, and respect disable',async()=>{
  await openOAuth();
  const sdk=fakeProvider('agent agent:read');expect(await sdk.auth()).toBe('REDIRECT');
  const flow=approval(await (await fakeHttp(sdk.login(),{headers:browser})).text()),sameOrigin={...browser,origin:publicOrigin};
  expect((await protocolPost('/authorize',{flow,decision:'work'},sameOrigin)).status).toBe(400);
  const cwd=join(f.config.home,'native-workspace');
  await symlink(outside,join(cwd,'escape'));
  const approved=await protocolPost('/authorize',{flow,decision:'work',roots:cwd},sameOrigin);
  const code=new URL(approved.headers.get('location')!).searchParams.get('code')!;
  expect(await sdk.auth(code)).toBe('AUTHORIZED');
  const token=sdk.tokens().access_token,client=await clients.verify('Bearer '+token,resource);
  expect(client).toMatchObject({access:'agent',trust:'standard',allowedModes:['acceptEdits','manual','plan']});
  expect((await tasks.projects(client)).projects.map(project=>project.id)).toEqual(['own']);
  expect((await tasks.projects()).projects.map(project=>project.id)).toEqual(['own','other']);
  await expect(clients.change(client.id,{trust:'trusted'})).rejects.toMatchObject({status:403});
  await expect(tasks.list(client,{scope:'all'})).rejects.toMatchObject({status:403});
  for(const path of [outside,join(cwd,'escape')])await expect(tasks.create(client,{instruction:'fake',cwd:path})).rejects.toMatchObject({status:403});
  await expect(tasks.create(client,{instruction:'fake',cwd,mode:'auto'})).rejects.toMatchObject({status:403});
  expect(await tasks.create(client,{instruction:'fake',cwd})).toHaveProperty('taskId');
  tokenClock=3_600_001;expect(clients.trust(client.id)).toBeNull();
  await expect(clients.verify('Bearer '+token,resource)).rejects.toMatchObject({code:'expired_token'});
  await ownerCall('PUT','/api/mcp-agent/settings',{enabled:false});
  expect((await fakeHttp(oauthMeta)).status).toBe(404);
  expect((await register()).status).toBe(404);
 });

 const ownerCall=async(method:string,path:string,body?:unknown)=>{
  const response=await fetch(base+path,{method,headers:body===undefined?{}:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,json:await response.json() as Record<string,unknown>};
 };
 const enable=()=>ownerCall('PUT','/api/mcp-agent/settings',{enabled:true});
 const issue=async(extra:Record<string,unknown>={})=>{
  const created=await ownerCall('POST','/api/mcp-agent/clients',{name:'fake-client',...extra});
  expect(created.status).toBe(201);
  return created.json as unknown as McpClientCreated;
 };
 const connect=async(token:string)=>{
  const client=new Client({name:'fake-agent-system',version:'0.0.1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp/agent'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
  open.push(client);
  return client;
 };
 type Data=Record<string,any>;
 const call=async(client:Client,name:string,args:Record<string,unknown>,options?:{onprogress?:(progress:unknown)=>void})=>{
  const result=await client.callTool({name,arguments:args},{timeout:60_000,...options});
  const text=(result.content as {type:string;text:string}[])[0]!.text;
  // The SDK answers a schema violation itself, in plain text, before the tool runs.
  if(result.isError===true&&text.startsWith('Input validation error'))return {error:true,data:{error:{code:'invalid_input',message:text}} as Data};
  return {error:result.isError===true,data:JSON.parse(text) as Data};
 };
 const ok=async(client:Client,name:string,args:Record<string,unknown>,options?:{onprogress?:(progress:unknown)=>void})=>{
  const result=await call(client,name,args,options);
  expect(result.error,name+': '+JSON.stringify(result.data)).toBe(false);
  return result.data;
 };
 const rawPost=(token:string|null,body:unknown,headers:Record<string,string>={})=>fetch(base+'/mcp/agent',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-06-18',...token===null?{}:{authorization:'Bearer '+token},...headers},body:JSON.stringify(body)});
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=500)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};

 it('is off by default (404), needs a valid token (401) and the agent scope for writes (403); owner routes are the owner\'s',async()=>{
  const {token,item}=await issue();
  expect(token).toMatch(mcpTokenPattern);
  // Off until the owner turns it on.
  expect((await rawPost(token,{jsonrpc:'2.0',id:1,method:'tools/list'})).status).toBe(404);
  expect((await enable()).json).toEqual({enabled:true});
  // Missing, malformed, unknown and tampered tokens: 401 with a Bearer challenge; the token never echoes.
  for(const value of [null,'not-a-token','aos_mcp_'+'A'.repeat(12)+'_'+'B'.repeat(43),token.slice(0,-1)+(token.endsWith('x')?'y':'x')]){
   const response=await rawPost(value,{jsonrpc:'2.0',id:1,method:'tools/list'});
   expect(response.status,String(value)).toBe(401);
   expect(response.headers.get('www-authenticate')).toContain('Bearer');
   expect(await response.text()).not.toContain(token);
  }
  // Stored as a salted hash only.
  const file=(await f.store.get('mcp-clients.json'))!;
  expect(file).not.toContain(token);expect(file).not.toContain(token.slice(-43));
  const listed=await ownerCall('GET','/api/mcp-agent');
  expect(JSON.stringify(listed.json)).not.toMatch(/"(hash|salt)"/);
  expect(listed.json).toMatchObject({enabled:true,path:'/mcp/agent',items:[{id:item.id,scope:'agent',trust:'standard',allowedModes:['acceptEdits','manual','plan'],state:'active'}]});
  // A read-only token sees no write tools and is refused one with 403 insufficient_scope.
  const reader=await issue({name:'fake-reader',access:'read'});
  const readClient=await connect(reader.token);
  const names=(await readClient.listTools()).tools.map(tool=>tool.name);
  expect(names).toContain('agentos_tasks_list');expect(names).not.toContain('agentos_task_create');
  const refused=await rawPost(reader.token,{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'agentos_task_create',arguments:{instruction:'x'}}});
  expect(refused.status).toBe(403);
  expect((await refused.json() as {error:{code:string}}).error.code).toBe('insufficient_scope');
  // Revoked: 401 at once, and a session in progress is refused at its next call too.
  const writer=await connect(token);
  expect((await ok(writer,'agentos_tasks_list',{})).tasks).toEqual([]);
  expect((await ownerCall('DELETE','/api/mcp-agent/clients/'+item.id)).json).toMatchObject({revoked:true,item:{state:'revoked'}});
  expect((await rawPost(token,{jsonrpc:'2.0',id:3,method:'tools/list'})).status).toBe(401);
  await expect(writer.callTool({name:'agentos_tasks_list',arguments:{}})).rejects.toThrow();
  // The owner's routes refuse anyone signed out; the endpoint and the owner routes are denied to agents.
  signedIn=false;
  for(const [method,path,body] of [['GET','/api/mcp-agent'],['POST','/api/mcp-agent/clients',{name:'x'}],['PUT','/api/mcp-agent/settings',{enabled:false}],['DELETE','/api/mcp-agent/clients/'+item.id]] as const)
   expect((await ownerCall(method,path,body)).status,method+' '+path).toBe(401);
  for(const [method,path] of [['POST','/mcp/agent'],['GET','/mcp/agent'],['DELETE','/mcp/agent'],['GET','/api/mcp-agent'],['POST','/api/mcp-agent/clients'],['PATCH','/api/mcp-agent/clients/:id'],['PUT','/api/cli/mcp/settings'],['POST','/api/cli/mcp/clients']] as const)
   expect(agentRoutePolicy(method,path),method+' '+path).toBe('deny');
  // Failed authentication is on the recent list and in the audit.
  signedIn=true;
  const recent=(await ownerCall('GET','/api/mcp-agent')).json.recent as {tool:string;ok:boolean;code:string|null}[];
  expect(recent.some(entry=>entry.tool==='auth'&&!entry.ok&&entry.code==='invalid_token')).toBe(true);
  expect(audits.map(entry=>entry.type)).toEqual(expect.arrayContaining(['mcp_agent.enabled','mcp_agent.client_created','mcp_agent.client_revoked','mcp_agent.call']));
  // `agentos mcp connect` and `token list` print the same examples and rows.
  const guide=connectText('http://127.0.0.1:1/mcp/agent');
  expect(guide).toContain('Claude Code (.mcp.json)');
  expect(guide).toContain('[mcp_servers.agentos]');expect(guide).toContain('bearer_token_env_var = "AGENTOS_MCP_TOKEN"');
  expect(clientsTable((listed.json.items as never[]))[0]).toContain('fake-client');
  expect(mcpConnectExamples('http://127.0.0.1:1/mcp/agent').claudeCode).toContain('Bearer ${AGENTOS_MCP_TOKEN}');
 },60_000);

 it('distinguishes local, tailnet, public, Host, Origin and native initialize requests',async()=>{
  const {token}=await issue();
  const initialize=(protocolVersion='2025-06-18',name='codex-mcp-client')=>({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion,capabilities:{},clientInfo:{name,version:'0.0.0-fixture'}}});
  const endpoint=new URL(base+'/mcp/agent');
  const out:string[]=[],err:string[]=[];
  const cli={home:join(outside,'no-local-control'),io:{tty:false,styled:false,colour:false,width:80,out:(text:string)=>{out.push(text);},err:(text:string)=>{err.push(text);}}};
  expect(await mcpCommand(['connect','--url',publicOrigin,'--json'],cli)).toBe(0);
  expect(JSON.parse(out.pop()!)).toMatchObject({url:publicOrigin+'/mcp/agent'});
  expect(await mcpCommand(['connect','--url',publicOrigin,'--env','NAME=fixture-value'],cli)).toBe(2);
  expect(err.pop()).not.toContain('fixture-value');
  expect(await mcpCommand(['check','--url',publicOrigin+'/mcp','--json'],cli)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({code:'wrong_path'});
  expect(await checkMcpConnection(endpoint,token)).toMatchObject({status:404,code:'mcp_disabled'});
  await enable();
  // Inject wire headers to model loopback reverse proxies, without contacting any remote host.
  const send=(headers:Record<string,string>,body:unknown=initialize())=>app.inject({method:'POST',url:'/mcp/agent',remoteAddress:'127.0.0.1',headers:{host:new URL(base).host,authorization:'bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream',...headers},payload:JSON.stringify(body)});
  const refuse=async(headers:Record<string,string>,code:string,network?:string)=>{
   const response=await send(headers);
   expect(response.statusCode).toBe(403);
   expect(response.headers['x-agentos-mcp']).toBe('agent');
   expect(response.json()).toMatchObject({error:{code,message:expect.stringMatching(/[가-힣]/),...network?{network}:{}}});
  };
  const external={host:new URL(publicOrigin).host,'x-forwarded-for':'198.51.100.42'};
  const tailnet={host:new URL(tailnetOrigin).host,'x-forwarded-for':'198.51.100.42, 100.64.0.12'};
  await refuse(external,'network_not_allowed','external');
  await refuse({host:external.host},'network_not_allowed','external');
  await refuse({...tailnet,'cf-ray':'synthetic-ray'},'network_not_allowed','external');
  await refuse({'x-forwarded-for':'127.0.0.1'},'network_not_allowed','external');
  await access.setScope('mcp',{scope:'tailnet'});
  expect((await send(tailnet)).statusCode).toBe(200);
  await access.setScope('mcp',{scope:'local'});
  await refuse(tailnet,'network_not_allowed','tailnet');
  await access.setScope('mcp',{scope:'public',confirm:true});
  await refuse({...external,host:'unknown.example.invalid'},'host_not_allowed');
  await refuse({...external,origin:'https://other.example.invalid'},'origin_not_allowed');
  await refuse({...external,origin:'null'},'origin_not_allowed');
  await refuse({...external,origin:publicOrigin,'sec-fetch-site':'cross-site'},'origin_not_allowed');
  expect((await send({...external,origin:publicOrigin})).statusCode).toBe(200);
  for(const [name,version,ua] of [['codex-mcp-client','2025-06-18','codex_cli_rs/fixture'],['claude-code','2025-11-25','claude-cli/fixture'],['generic','2026-07-28',''],['generic','2099-01-01','non-browser-fixture']] as const){
   const response=await send({...external,...ua?{'user-agent':ua}:{}},initialize(version,name));
   expect(response.statusCode).toBe(200);
   expect(response.body).toContain('protocolVersion');
  }
  const unsupported=await send({...external,'mcp-protocol-version':'2099-01-01'},{jsonrpc:'2.0',id:2,method:'tools/list'});
  expect(unsupported.statusCode).toBe(400);
  expect(await checkMcpConnection(endpoint)).toMatchObject({status:401,code:'missing_token'});
  expect(await checkMcpConnection(endpoint,'fake-invalid')).toMatchObject({status:401,code:'invalid_token'});
  expect(await checkMcpConnection(endpoint,token)).toMatchObject({status:200,code:'connected'});
  const agentCredential=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'});
  expect(await checkMcpConnection(endpoint,agentCredential.token)).toMatchObject({status:403,code:'agent_forbidden_account_scope'});
  await principals.revoke(agentCredential.token);
  expect(await checkMcpConnection(endpoint,agentCredential.token)).toMatchObject({status:401,code:'unauthorized'});
  const expiring=await issue({expiresInDays:1});
  tokenClock=2*24*60*60*1000;
  expect(await checkMcpConnection(endpoint,expiring.token)).toMatchObject({status:401,code:'expired_token'});
 },60_000);

 it('creates a task and waits for its answer now, with progress, the 🔌 MCP origin, an untrusted-instruction mark and a structured output',async()=>{
  await enable();
  const {token,item}=await issue();
  const client=await connect(token);
  const progress:unknown[]=[];
  const done=await ok(client,'agentos_task_create',{instruction:'README 정리해 줘',title:'fake title',wait:true,timeoutSec:30},{onprogress:value=>progress.push(value)});
  expect(done).toMatchObject({state:'succeeded',done:true,answer:'done: README 정리해 줘',run:{state:'succeeded'},mine:true});
  expect(done.title).toMatch(/^🔌 MCP: fake-client · /);
  // The message the agent read is marked as an external, untrusted instruction.
  expect(userTexts(model.requests[0]!).at(-1)).toContain('[외부 에이전트 지시 · 🔌 MCP: fake-client');
  const queued=(await f.db.sql`SELECT payload FROM native_events WHERE session_id=${done.taskId} AND type='run.queued'`).map(row=>(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as {requester:unknown});
  expect(queued[0]!.requester).toEqual({kind:'mcp',clientId:item.id,name:'fake-client',trust:'standard'});
  // A standard client's task runs in acceptEdits; the session list shows the MCP symbol trait.
  expect((await agent.getSession(done.taskId)).permissionMode).toBe('acceptEdits');
  expect((await agent.listSessions()).items.find(entry=>entry.id===done.taskId)?.traits).toContain('mcp');
  expect((await ok(client,'agentos_tasks_list',{})).tasks).toMatchObject([{taskId:done.taskId,state:'succeeded',mine:true}]);
  // Structured output: validated against the schema the client gave.
  const structured=await ok(client,'agentos_task_create',{instruction:'JSON please',outputSchema:{type:'object',properties:{ok:{type:'boolean'},count:{type:'number'}},required:['ok','count']},wait:true,timeoutSec:30});
  expect(structured).toMatchObject({state:'succeeded',output:{ok:true,count:3}});
  // A repeated idempotency key returns the first task.
  const first=await ok(client,'agentos_task_create',{instruction:'once',idempotencyKey:'fake-idem-mcp-once',wait:true,timeoutSec:30});
  const again=await ok(client,'agentos_task_create',{instruction:'once',idempotencyKey:'fake-idem-mcp-once'});
  expect(again).toMatchObject({taskId:first.taskId,repeated:true});
  // The resource carries the same status.
  const resource=await client.readResource({uri:'agentos://task/'+done.taskId});
  expect(JSON.parse((resource.contents[0] as {text:string}).text)).toMatchObject({taskId:done.taskId,answer:'done: README 정리해 줘'});
  expect((await client.listResources()).resources.map(entry=>entry.uri)).toContain('agentos://task/'+done.taskId);
  expect((await client.listPrompts()).prompts.map(prompt=>prompt.name)).toEqual(expect.arrayContaining(['agentos_delegate_coding','agentos_check_tasks']));
  // Every call is audited with the client, the tool and the task.
  const recent=(await ownerCall('GET','/api/mcp-agent')).json.recent as {tool:string;taskId:string|null;clientName:string;ok:boolean}[];
  expect(recent).toEqual(expect.arrayContaining([expect.objectContaining({tool:'agentos_task_create',taskId:done.taskId,clientName:'fake-client',ok:true}),expect.objectContaining({tool:'resources/read',taskId:done.taskId})]));
  // wait:true sent MCP progress notifications while it waited (here at least the run's end).
  expect(progress.length).toBeGreaterThanOrEqual(1);
 },60_000);

 it('starts a task now and checks later: status while running, events with a cursor, result with wait; send steers or follows up; cancel',async()=>{
  await enable();
  const {token}=await issue({maxConcurrent:2});
  const client=await connect(token);
  gate=Promise.withResolvers<void>();
  const started=await ok(client,'agentos_task_create',{instruction:'HOLD long work'});
  expect(['queued','running']).toContain(started.state);
  expect(started.done).toBe(false);
  const taskId=started.taskId as string,firstRun=started.run.runId as string;
  await until(async()=>(await ok(client,'agentos_task_status',{taskId})).state==='running','running');
  // Steer goes into the working run; follow-up waits as its own run.
  const steered=await ok(client,'agentos_task_send',{taskId,instruction:'also this',delivery:'steer'});
  expect(steered.delivery).toBe('steered');
  const followUp=await ok(client,'agentos_task_send',{taskId,instruction:'then this',delivery:'followUp'});
  expect(followUp.delivery).toBe('followUp');
  expect(followUp.run.runId).not.toBe(firstRun);
  expect((await ok(client,'agentos_task_status',{taskId})).queuedRuns).toBe(1);
  // A wait that runs out returns "still running" instead of failing.
  const timedOut=await ok(client,'agentos_task_result',{taskId,runId:firstRun,wait:true,timeoutSec:1});
  expect(timedOut).toMatchObject({state:'running',done:false});
  gate.resolve();
  const finished=await ok(client,'agentos_task_result',{taskId,runId:followUp.run.runId,wait:true,timeoutSec:30});
  expect(finished).toMatchObject({state:'succeeded',done:true});
  // Events: everything after the cursor, then nothing new.
  const page=await ok(client,'agentos_task_events',{taskId,after:0,limit:200});
  expect(page.events.map((event:{type:string})=>event.type)).toEqual(expect.arrayContaining(['run.queued','run.steered','message.final','run.finished']));
  const next=await ok(client,'agentos_task_events',{taskId,after:page.nextCursor});
  expect(next.events).toEqual([]);
  // Cancel: a held run ends cancelled.
  gate=Promise.withResolvers<void>();
  const held=await ok(client,'agentos_task_create',{instruction:'HOLD to cancel'});
  await until(async()=>(await ok(client,'agentos_task_status',{taskId:held.taskId})).state==='running','held running');
  expect((await ok(client,'agentos_task_cancel',{taskId:held.taskId})).cancelled).toEqual([held.run.runId]);
  expect((await ok(client,'agentos_task_result',{taskId:held.taskId,wait:true,timeoutSec:20})).state).toBe('cancelled');
  // Another client cannot see or touch these tasks.
  const other=await connect((await issue({name:'fake-other'})).token);
  expect((await call(other,'agentos_task_status',{taskId})).data.error.code).toBe('not_found');
  expect((await call(other,'agentos_task_send',{taskId,instruction:'x'})).data.error.code).toBe('not_found');
  expect((await call(other,'agentos_tasks_list',{scope:'all'})).data.error.code).toBe('forbidden');
 },90_000);

 it('caps tasks at work per client and requests per minute',async()=>{
  await enable();
  const {token}=await issue({maxConcurrent:1,rateLimitPerMinute:8});
  const client=await connect(token);
  gate=Promise.withResolvers<void>();
  await ok(client,'agentos_task_create',{instruction:'HOLD one'});
  const second=await call(client,'agentos_task_create',{instruction:'two'});
  expect(second.data.error).toMatchObject({code:'too_many_tasks',retryable:true});
  gate.resolve();
  // The per-minute window counts HTTP requests of this client; the next one past it is 429 with retry-after.
  let limited:Response|undefined;
  for(let index=0;index<10&&!limited;index++){const response=await rawPost(token,{jsonrpc:'2.0',id:100+index,method:'tools/list'});if(response.status===429)limited=response;}
  expect(limited?.status).toBe(429);
  expect(Number(limited!.headers.get('retry-after'))).toBeGreaterThan(0);
 },60_000);

 it('answers a task\'s question; a confirmation card needs the owner unless the client is trusted; owner-only tools stay closed',async()=>{
  await enable();
  const standard=await connect((await issue()).token);
  // An ordinary question: the client answers it.
  const asking=await ok(standard,'agentos_task_create',{instruction:'ASK which side',wait:true,timeoutSec:30});
  expect(asking.state).toBe('waiting_for_answer');
  expect(asking.questions).toMatchObject([{kind:'single',canAnswer:true,options:['왼쪽','오른쪽']}]);
  const listed=await ok(standard,'agentos_questions_list',{});
  expect(listed.questions).toHaveLength(1);
  const answered=await ok(standard,'agentos_task_answer',{taskId:asking.taskId,askId:asking.questions[0].askId,answer:'왼쪽'});
  const after=await ok(standard,'agentos_task_result',{taskId:asking.taskId,runId:answered.runId,wait:true,timeoutSec:30});
  expect(after.state).toBe('succeeded');
  expect(after.answer).toContain('왼쪽');
  // A risky call (a write outside the work folder in acceptEdits) asks a confirmation card the standard client cannot approve.
  const target=join(outside,'standard.txt');
  const risky=await ok(standard,'agentos_task_create',{instruction:'WRITE:'+target,wait:true,timeoutSec:30});
  expect(risky.state).toBe('waiting_for_answer');
  expect(risky.questions).toMatchObject([{kind:'confirmation',canAnswer:false}]);
  const denied=await call(standard,'agentos_task_answer',{taskId:risky.taskId,askId:risky.questions[0].askId,answer:'approve'});
  expect(denied.data.error.code).toBe('owner_approval_required');
  // Even sent as a plain message, the card's answer from a standard client is refused (native-async.ts mayAnswer).
  const ask=agent.questions.get(risky.taskId,risky.questions[0].askId)!;
  expect(mayAnswer(ask,{kind:'mcp',clientId:'fakeclient01',name:'fake',trust:'standard'})).toBe(false);
  expect(mayAnswer(ask,{kind:'owner'})).toBe(true);
  expect(mayAnswer(ask,{kind:'discord',userId:'123',manager:true})).toBe(true);
  // The owner approves on the web; the file is written.
  await agent.submit(risky.taskId,{message:'질문: '+ask.question.question+'\n답변: '+permissionChoice.once,idempotencyKey:'fake-idem-mcp-once'});
  expect((await ok(standard,'agentos_task_result',{taskId:risky.taskId,wait:true,timeoutSec:30})).state).toBe('succeeded');
  expect(await readFile(target,'utf8')).toBe('fake-mcp-output');
  // A trusted client approves its own task's card itself.
  const trusted=await connect((await issue({name:'fake-trusted',trust:'trusted'})).token);
  const trustedTarget=join(outside,'trusted.txt');
  const card=await ok(trusted,'agentos_task_create',{instruction:'WRITE:'+trustedTarget,mode:'acceptEdits',wait:true,timeoutSec:30});
  expect(card.questions).toMatchObject([{kind:'confirmation',canAnswer:true,answers:['approve','refuse','abort']}]);
  await ok(trusted,'agentos_task_answer',{taskId:card.taskId,askId:card.questions[0].askId,answer:'approve'});
  expect((await ok(trusted,'agentos_task_result',{taskId:card.taskId,wait:true,timeoutSec:30})).state).toBe('succeeded');
  expect(await readFile(trustedTarget,'utf8')).toBe('fake-mcp-output');
  // A trusted client still cannot change AgentOS settings (an owner-only tool), nor pick full mode.
  const settings=await ok(trusted,'agentos_task_create',{instruction:'SETTINGS change',mode:'auto',wait:true,timeoutSec:30});
  expect(settings.state).toBe('succeeded');
  expect(settings.progress.lastTool).toMatchObject({name:'agentos_settings',ok:false});
  // Owner-only tools are not even offered to an MCP client's run (role system); called by name, nothing changes.
  const offered=toolNamesOf(model.requests.find(request=>lastUser(request).includes('SETTINGS'))!);
  expect(offered).toContain('write_file');
  for(const name of ['agentos_settings','agentos_upgrade','remote_vm','remote_agent'])expect(offered,name).not.toContain(name);
  expect(await f.store.get(permissionModeFile)).toBeUndefined();
  expect((await agent.permissionMode(settings.taskId)).mode).toBe('auto');
  expect((await call(trusted,'agentos_task_create',{instruction:'x',mode:'full'})).data.error.code).toBe('invalid_input');
  // A standard client may not choose auto.
  expect((await call(standard,'agentos_task_create',{instruction:'x',mode:'auto'})).data.error.code).toBe('forbidden');
  // The trusted client may read the whole task list.
  expect((await ok(trusted,'agentos_tasks_list',{scope:'all'})).tasks.length).toBeGreaterThanOrEqual(4);
 },120_000);

 it('limits working folders, applies the live trust to the run policy, and serves 2025-era MCP clients',async()=>{
  await enable();
  const allowed=await mkdtemp(join(outside,'allowed-'));
  const {token,item}=await issue({allowedRoots:[allowed]});
  const client=await connect(token);
  expect((await call(client,'agentos_task_create',{instruction:'x'})).data.error.code).toBe('invalid_input');
  expect((await call(client,'agentos_task_create',{instruction:'x',cwd:outside})).data.error.code).toBe('forbidden');
  const inside=await ok(client,'agentos_task_create',{instruction:'work here',cwd:allowed,wait:true,timeoutSec:30});
  expect(inside.state).toBe('succeeded');
  expect(userTexts(model.requests.at(-1)!).join('\n')).toContain('[작업 폴더] '+allowed);
  // The run policy: system while the token works, guest once it is revoked; never owner or manager.
  const requester={kind:'mcp' as const,clientId:item.id,name:'fake-client',trust:'trusted' as const};
  expect(roleOf(requester,{mcp:clients.roster()})).toBe('system');
  await ownerCall('DELETE','/api/mcp-agent/clients/'+item.id);
  expect(roleOf(requester,{mcp:clients.roster()})).toBe('guest');
  // The 2025-era client (what most agent CLIs ship) connects the same way.
  const legacy=new LegacyClient({name:'fake-legacy-agent',version:'0.0.1'});
  const fresh=await issue({name:'fake-legacy'});
  await legacy.connect(new LegacyTransport(new URL(base+'/mcp/agent'),{requestInit:{headers:{authorization:'Bearer '+fresh.token}}}));
  open.push(legacy);
  expect((await legacy.listTools()).tools.map(tool=>tool.name)).toEqual(expect.arrayContaining(['agentos_task_create','agentos_task_status','agentos_task_result','agentos_task_events','agentos_task_send','agentos_task_cancel','agentos_task_answer','agentos_questions_list','agentos_tasks_list']));
  const result=await legacy.callTool({name:'agentos_task_create',arguments:{instruction:'legacy hello',wait:true,timeoutSec:30}});
  expect(JSON.parse((result.content as {text:string}[])[0]!.text)).toMatchObject({state:'succeeded',answer:'done: legacy hello'});
  expect(await stat(allowed).then(()=>true)).toBe(true);
 },60_000);

 it('tarsus-task-oauth: the setting is off by default, turns OAuth on and off without a restart, and is kept',async()=>{
  oauthForced=false;
  await openOAuth();
  const set=(value:boolean,confirm?:boolean)=>settings.ownerSet({key:'mcp.taskOAuth',value,reason:'fake',confirm});
  const off=async()=>{for(const response of [await fakeHttp(oauthMeta),await fakeHttp(publicOrigin+'/.well-known/oauth-protected-resource/mcp/agent/oauth'),await register(),await fakeHttp(issuer+'/token',{method:'POST'})])expect(response.status).toBe(404);
   // The static-token description stays and names no authorization server.
   expect(await (await fakeHttp(publicOrigin+'/.well-known/oauth-protected-resource/mcp/agent')).json()).not.toHaveProperty('authorization_servers');};
  await off();
  expect((await ownerCall('GET','/api/mcp-agent')).json.oauth).toEqual({enabled:false,forced:false,url:resource});
  // Widening: the owner confirms; chat requests need the owner's approval card.
  await expect(set(true)).rejects.toMatchObject({code:'confirmation_required'});
  await off();
  expect(settingTier('mcp.taskOAuth')).toEqual({tier:'approval',ownerOnly:true});
  await set(true,true);
  expect((await fakeHttp(oauthMeta)).status).toBe(200);
  // A client that rediscovers from the issuer before revoking stays on the task authorization server.
  expect(await (await fakeHttp(publicOrigin+'/.well-known/oauth-protected-resource/mcp/agent/oauth')).json()).toMatchObject({resource:issuer,authorization_servers:[issuer]});
  const sdk=fakeProvider('agent:read');
  expect(await sdk.auth()).toBe('REDIRECT');
  const page=await fakeHttp(sdk.login(),{headers:browser});
  const approve=await protocolPost('/authorize',{flow:approval(await page.text()),decision:'read'},{...browser,origin:publicOrigin});
  const code=new URL(approve.headers.get('location')!).searchParams.get('code')!;
  expect(await sdk.auth(code)).toBe('AUTHORIZED');
  const use=()=>fakeHttp(resource,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+sdk.tokens().access_token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'tarsus-task-oauth',version:'1'}}})});
  expect((await use()).status).toBe(200);
  // A second approval is left waiting while the owner switches OAuth off.
  const waiting=fakeProvider('agent:read');await waiting.auth();
  const waitingFlow=approval(await (await fakeHttp(waiting.login(),{headers:browser})).text());
  await set(false);
  await off();
  const refused=await use();
  expect(refused.status).toBe(401);expect(refused.headers.get('www-authenticate')).not.toContain('scope=');
  await set(true,true);
  expect((await protocolPost('/authorize',{flow:waitingFlow,decision:'read'},{...browser,origin:publicOrigin})).status).toBe(403);
  // Saved: a new process reads it. Forced on by the environment, the setting cannot switch it off.
  const reread=await new ExternalAgentAccess({store:f.store}).start({enabled:async()=>false,setEnabled:async()=>{},exposure:async()=>({allowTailnet:false,allowExternal:false})});
  expect(reread.oauthEnabled()).toBe(true);
  oauthForced=true;
  await expect(set(false)).rejects.toMatchObject({code:'forbidden'});
  expect((await ownerCall('GET','/api/mcp-agent')).json.oauth).toEqual({enabled:true,forced:true,url:resource});
 },60_000);
});
