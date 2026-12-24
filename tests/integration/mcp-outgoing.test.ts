import {createServer,type RequestListener,type Server as HttpServer} from 'node:http';
import {createServer as createTlsServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {connectionFailure,errorChain} from '../../apps/control/src/mcp-failure.ts';
import {McpServerService} from '../../apps/control/src/mcp-servers.ts';

/*
 * MCP servers AgentOS connects to, when they fail (apps/control/src/mcp-failure.ts, mcp-runtime.ts): every reason said in words with
 * the host alone, and the way back without a restart. Real sockets on the loopback; names and values are fake fixtures.
 */
const listen=(server:HttpServer,port=0)=>new Promise<number>(done=>server.listen(port,'127.0.0.1',()=>done((server.address() as AddressInfo).port)));
const stop=(server:HttpServer)=>new Promise<void>(done=>{server.closeAllConnections();server.close(()=>done());});

/** A stateful MCP server: it knows only the sessions it started, like most real ones; `calls` counts tools it ran. */
function mcpServer(){
 const sessions=new Map<string,StreamableHTTPServerTransport>(),state={calls:0,sessions};
 const listener:RequestListener=async(request,response)=>{
  const id=request.headers['mcp-session-id'];
  if(typeof id==='string'){
   const known=sessions.get(id);
   if(!known){response.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32001,message:'Session not found'}}));return;}
   await known.handleRequest(request,response);return;
  }
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:()=>randomUUID(),onsessioninitialized:value=>{sessions.set(value,transport);}});
  const server=new Server({name:'fake-remote',version:'1.0.0'},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'ping',inputSchema:{type:'object'}}]}));
  server.setRequestHandler(CallToolRequestSchema,async()=>{state.calls++;return {content:[{type:'text',text:'pong '+state.calls}]};});
  await server.connect(transport as never);
  await transport.handleRequest(request,response);
 };
 return {listener,state};
}

describe('outgoing MCP connections that fail',()=>{
 let dir='',service:McpServerService;const servers:HttpServer[]=[];
 beforeEach(async()=>{
  dir=await mkdtemp(join(tmpdir(),'mcp-out-'));const store=new PrivateStore(join(dir,'private'));await store.initialize();
  service=new McpServerService(store,{sweepMs:100});await service.start();
 });
 afterEach(async()=>{await service.close();for(const server of servers.splice(0))await stop(server);await rm(dir,{recursive:true,force:true});});
 const serve=async(listener:RequestListener,port=0)=>{const server=createServer(listener);servers.push(server);return {server,port:await listen(server,port)};};
 const marker='fake-query-value-do-not-show',headerValue='fake-header-do-not-show';
 const add=(name:string,url:string,extra:Record<string,unknown>={})=>service.create({name,transport:'http',url:url+'?key='+marker,headers:[{name:'x-fake',value:headerValue}],...extra});
 const call=async(name:string)=>{
  const {tools}=await service.runTools({runId:'r',sessionId:'s',role:'main'});
  const tool=tools.find(item=>item.name==='mcp__'+name+'__ping')!;
  return await tool.execute('t',{},void 0) as {content:{text:string}[];isError?:boolean};
 };
 const statusOf=(id:string)=>service.list().items.find(item=>item.id===id)!.status;

 it('names each reason with the host only, in the test, the list and never with the query, headers or the server\'s words',async()=>{
  const closedPort=(await serve(()=>undefined)).port;await stop(servers.pop()!);
  const answer=(status:number,type='application/json',body='{"error":"fake-body-do-not-show"}')=>async()=>(await serve((_request,response)=>{response.writeHead(status,{'content-type':type}).end(body);})).port;
  const silent=await serve(()=>undefined);
  const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','2','-subj','/CN=localhost'],{stdio:'ignore'});
  const tls=createTlsServer({key:await readFile(key),cert:await readFile(cert)},(_request,response)=>response.end());servers.push(tls as never);
  const tlsPort=await listen(tls as never);
  const cases=[
   ['refused','http://127.0.0.1:'+closedPort+'/mcp','refused',/거부/],
   ['nodns','http://no-such-host.invalid/mcp','name_not_found',/이름을 찾을 수 없습니다/],
   ['tls','https://127.0.0.1:'+tlsPort+'/mcp','tls',/TLS.*자체 서명/],
   ['slow','http://127.0.0.1:'+silent.port+'/mcp','timeout',/시간 제한/],
   ['http500','http://127.0.0.1:'+await answer(500)()+'/mcp','http_status',/HTTP 500/],
   ['http404','http://127.0.0.1:'+await answer(404)()+'/mcp','http_status',/HTTP 404/],
   ['login','http://127.0.0.1:'+await answer(401)()+'/mcp','sign_in',/로그인이 필요합니다.*401/],
   ['denied','http://127.0.0.1:'+await answer(403)()+'/mcp','sign_in',/403/],
   ['web','http://127.0.0.1:'+await answer(200,'text/html','<h1>fake-body-do-not-show</h1>')()+'/mcp','protocol',/MCP 형식/],
  ] as const;
  for(const [name,url,code,words] of cases){
   const server=await add(name,url,name==='slow'?{timeoutMs:1000}:{}),result=await service.test(server.id),status=statusOf(server.id);
   expect(result.ok,name).toBe(false);expect(result.error,name).toMatch(words);expect(result.error,name).toContain(new URL(url).host);
   expect(status,name).toMatchObject({state:'error',failure:{code}});
   // Trying again helps with everything but a missing login.
   expect(status.failure!.retryAt===null,name).toBe(code==='sign_in');
   for(const text of [result.error!,JSON.stringify(status)]){expect(text).not.toContain('do-not-show');expect(text).not.toContain('/mcp');expect(text).not.toContain('fetch failed');}
  }
 },60_000);

 it('reads the reason under fetch\'s error, through an AggregateError and a cause that points back',()=>{
  const refused=Object.assign(new Error('connect ECONNREFUSED'),{code:'ECONNREFUSED'}),outer=new TypeError('fetch failed',{cause:new AggregateError([refused])});
  expect(connectionFailure(outer,'https://fake.example.invalid:8443/a?b=c')).toMatchObject({code:'refused',host:'fake.example.invalid:8443'});
  const loop=new Error('fetch failed');loop.cause=loop;
  expect(errorChain(loop)).toHaveLength(1);expect(connectionFailure(loop,'https://fake.example.invalid')).toMatchObject({code:'unknown'});
  expect(connectionFailure(new Error('some tool problem'),'https://fake.example.invalid')).toBeNull();
 });

 it('renews a session the server forgot inside the same call, and runs the tool once',async()=>{
  const {listener,state}=mcpServer(),{port}=await serve(listener);
  const server=await add('fake','http://127.0.0.1:'+port+'/mcp');
  await service.test(server.id);
  expect((await call('fake')).content[0]!.text).toBe('pong 1');
  state.sessions.clear();
  const again=await call('fake');
  expect(again.isError).toBeFalsy();expect(again.content[0]!.text).toBe('pong 2');expect(state.calls).toBe(2);
  expect(statusOf(server.id)).toMatchObject({state:'connected',failure:null});
 },30_000);

 it('says why a lost server fails, comes back by itself once it returns, and a successful test ends the pause at once',async()=>{
  const first=mcpServer(),{server:http,port}=await serve(first.listener);
  const server=await add('fake','http://127.0.0.1:'+port+'/mcp');
  await service.test(server.id);await call('fake');
  const before=statusOf(server.id);expect(before.state).toBe('connected');expect(before.lastSuccessAt).toBeTruthy();
  await stop(http);servers.splice(servers.indexOf(http),1);
  const lost=await call('fake');
  expect(lost.isError).toBe(true);expect(lost.content[0]!.text).toMatch(/127\.0\.0\.1:\d+ — /);expect(lost.content[0]!.text).not.toMatch(/fetch failed|do-not-show/);
  const down=statusOf(server.id);expect(down).toMatchObject({state:'error',lastSuccessAt:expect.any(String)});expect(down.failure!.retryAt).toBeTruthy();
  // Back on the same port with no memory of the old session: AgentOS notices without anyone calling a tool.
  await serve(mcpServer().listener,port);
  for(const end=Date.now()+20_000;Date.now()<end&&statusOf(server.id).state!=='connected';)await new Promise(done=>setTimeout(done,50));
  expect(statusOf(server.id)).toMatchObject({state:'connected',failure:null});
  expect((await call('fake')).content[0]!.text).toBe('pong 1');
 },45_000);

 it('closing does not wait for a server that never answers',async()=>{
  const {port}=await serve(()=>undefined),server=await add('fake','http://127.0.0.1:'+port+'/mcp'),connection=service.runtime.get(server.id)!;
  const attempt=connection.connect({timeoutMs:30_000}).then(()=>'open',()=>'ended');
  await new Promise(done=>setTimeout(done,200));
  const from=Date.now();await connection.close();
  expect(Date.now()-from).toBeLessThan(3000);expect(await attempt).toBe('ended');
 },30_000);

 it('a successful test ends the pause after failures at once',async()=>{
  const {port,server:http}=await serve(()=>undefined);await stop(http);servers.splice(servers.indexOf(http),1);
  const server=await add('fake','http://127.0.0.1:'+port+'/mcp'),connection=service.runtime.get(server.id)!;
  for(let attempt=0;attempt<3;attempt++)await connection.tools({start:true,timeoutMs:2000}).catch(()=>null);
  await expect(connection.tools({start:true,timeoutMs:2000})).rejects.toThrow(/다시 시도까지/);
  await serve(mcpServer().listener,port);
  expect((await service.test(server.id)).ok).toBe(true);
  expect(statusOf(server.id).state).not.toBe('error');
  expect((await call('fake')).content[0]!.text).toBe('pong 1');
 },30_000);
});
