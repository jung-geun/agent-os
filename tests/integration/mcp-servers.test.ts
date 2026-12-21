import {createServer,type Server as HttpServer} from 'node:http';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {SSEServerTransport} from '@modelcontextprotocol/sdk/server/sse.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {AppError} from '@agent-os/contracts';
import {mcpToolAllowed,mcpToolName} from '@agent-os/contracts/mcp-servers';
import {agentRoutePolicies,agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {installMcpServers,McpServerService,registerMcpServerRoutes} from '../../apps/control/src/mcp-servers.ts';
import {resultText,toolSchema} from '../../apps/control/src/mcp-tools.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts} from './native-model.ts';

const fixtureServer=fileURLToPath(new URL('./mcp-fixture-server.mjs',import.meta.url));
const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 if(kind==='delegated')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const errorHandler=(app:FastifyInstance)=>app.setErrorHandler((error,_request,reply)=>{
 if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
 if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.message}});
 return reply.code(500).send({message:String(error)});
});
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
const until=async(check:()=>boolean,ms=5000)=>{for(const end=Date.now()+ms;Date.now()<end;await new Promise(done=>setTimeout(done,50)))if(check())return true;return check();};
const stdio=(extra:Record<string,unknown>={})=>({name:'fixture',transport:'stdio',command:process.execPath,args:[fixtureServer],...extra});

let dir='',store:PrivateStore,app:FastifyInstance,service:McpServerService|undefined;
const call=(method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',url:string,whoIs:string|null,body?:unknown)=>app.inject({method,url,headers:whoIs?{'x-who':whoIs}:{},...body!==undefined?{payload:body as object}:{}});

describe('MCP server configuration routes',()=>{
 beforeEach(async()=>{
  dir=await mkdtemp(join(tmpdir(),'mcp-routes-'));store=new PrivateStore(join(dir,'private'));await store.initialize();
  service=new McpServerService(store);await service.start();
  app=Fastify();errorHandler(app);registerMcpServerRoutes(app,{service,auth});await app.ready();
 });
 afterEach(async()=>{await app.close();await service?.close();service=undefined;await rm(dir,{recursive:true,force:true});});

 it('are classified deny for agent credentials and refuse agents, delegated owners and anonymous callers',async()=>{
  const routes=agentRoutePolicies.filter(([,url])=>url.startsWith('/api/mcp-servers'));
  expect(routes.map(([method,url])=>method+' '+url).sort()).toEqual(['DELETE /api/mcp-servers/:id','DELETE /api/mcp-servers/:id/oauth','GET /api/mcp-servers','GET /api/mcp-servers/always-load','GET /api/mcp-servers/imports','PATCH /api/mcp-servers/:id','POST /api/mcp-servers','POST /api/mcp-servers/:id/oauth/start','POST /api/mcp-servers/:id/test','POST /api/mcp-servers/imports','PUT /api/mcp-servers/:id','PUT /api/mcp-servers/:id/always-load']);
  expect(routes.every(([,,policy])=>policy==='deny')).toBe(true);
  // Every route registered here is classified (Control refuses to start otherwise).
  const registered:string[]=[];
  const probe=Fastify();probe.addHook('onRoute',route=>{for(const method of [route.method].flat())if(method!=='HEAD')registered.push(method+' '+route.url);});
  registerMcpServerRoutes(probe,{service:service!,auth});await probe.ready();await probe.close();
  for(const route of registered){const [method,url]=route.split(' ');expect(agentRoutePolicy(method!,url!),route).toBe('deny');}
  const id='00000000-0000-4000-8000-0000000000aa';
  const requests:['GET'|'POST'|'PUT'|'PATCH'|'DELETE',string,unknown?][]=[['GET','/api/mcp-servers'],['GET','/api/mcp-servers/always-load'],['PUT','/api/mcp-servers/'+id+'/always-load',{alwaysLoad:true}],['POST','/api/mcp-servers',stdio()],['PUT','/api/mcp-servers/'+id,stdio()],['PATCH','/api/mcp-servers/'+id,{enabled:false}],['DELETE','/api/mcp-servers/'+id],['POST','/api/mcp-servers/'+id+'/test']];
  for(const [method,url,body] of requests){
   expect((await call(method,url,'agent',body)).statusCode,'agent '+method+' '+url).toBe(403);
   expect((await call(method,url,'delegated',body)).statusCode,'delegated '+method+' '+url).toBe(403);
   expect((await call(method,url,null,body)).statusCode,'anonymous '+method+' '+url).toBe(401);
  }
  expect(service!.configured()).toHaveLength(0);
 });

 it('stores env and header values privately and only ever reports them as configured',async()=>{
  const created=await call('POST','/api/mcp-servers','owner',stdio({env:[{name:'FIXTURE_SECRET',value:'sk-very-secret-value-123'},{name:'OTHER',value:'other-secret-xyz'}]}));
  expect(created.statusCode).toBe(201);
  expect(created.headers['cache-control']).toBe('no-store');
  const view=created.json();
  expect(view.env).toEqual([{name:'FIXTURE_SECRET',configured:true},{name:'OTHER',configured:true}]);
  expect(created.body).not.toContain('sk-very-secret');
  const listed=await call('GET','/api/mcp-servers','owner');
  expect(listed.body).not.toContain('sk-very-secret');expect(listed.body).not.toContain('other-secret');
  // An entry without a value keeps the stored one; a missing entry removes it.
  const kept=await call('PUT','/api/mcp-servers/'+view.id,'owner',stdio({env:[{name:'FIXTURE_SECRET'}]}));
  expect(kept.statusCode).toBe(200);expect(kept.json().env).toEqual([{name:'FIXTURE_SECRET',configured:true}]);
  const stored=await readFile(join(dir,'private','mcp-servers.json'),'utf8');
  expect(JSON.parse(stored).servers[0].env).toEqual({FIXTURE_SECRET:'sk-very-secret-value-123'});
  // A new name with no value is refused rather than stored empty.
  expect((await call('PUT','/api/mcp-servers/'+view.id,'owner',stdio({env:[{name:'NEW_ONE'}]}))).statusCode).toBe(422);
  // HTTP servers: headers the same way; a URL with credentials is refused.
  const http=await call('POST','/api/mcp-servers','owner',{name:'remote',transport:'http',url:'https://mcp.example.invalid/mcp',headers:[{name:'Authorization',value:'Bearer tok-abcdef-123456'}]});
  expect(http.statusCode).toBe(201);expect(http.json().headers).toEqual([{name:'Authorization',configured:true}]);expect(http.body).not.toContain('tok-abcdef');
  expect((await call('POST','/api/mcp-servers','owner',{name:'bad',transport:'http',url:'https://user:pw@mcp.example.invalid/'})).statusCode).toBe(422);
  expect((await call('POST','/api/mcp-servers','owner',stdio())).statusCode).toBe(409);
  expect((await call('POST','/api/mcp-servers','owner',stdio({name:'Bad__Name'}))).statusCode).toBe(422);
  expect((await call('GET','/api/mcp-servers','owner')).body).not.toContain('tok-abcdef');
  expect((await call('PATCH','/api/mcp-servers/'+view.id,'owner',{enabled:false})).json()).toMatchObject({enabled:false,status:{state:'off'}});
  expect((await call('DELETE','/api/mcp-servers/'+view.id,'owner')).json()).toEqual({deleted:true});
  expect((await call('GET','/api/mcp-servers','owner')).json().items.map((item:{name:string})=>item.name)).toEqual(['remote']);
 });

 it('tests a connection: lists the tools with the names the agent will use, and reports a broken command',async()=>{
  const created=(await call('POST','/api/mcp-servers','owner',stdio({tools:{allow:[],deny:['big']}}))).json();
  const tested=await call('POST','/api/mcp-servers/'+created.id+'/test','owner');
  expect(tested.statusCode).toBe(200);
  const result=tested.json();
  expect(result).toMatchObject({ok:true,error:null,server:{name:'fixture-mcp',version:'1.2.3'}});
  expect(result.tools.find((tool:{name:string})=>tool.name==='echo').agentName).toBe('mcp__fixture__echo');
  expect(result.tools.find((tool:{name:string})=>tool.name==='big').agentName).toBeNull();
  expect(result.tools.find((tool:{name:string})=>tool.name==='weird.name/with spaces').agentName).toBe('mcp__fixture__weird_name_with_spaces');
  const listed=(await call('GET','/api/mcp-servers','owner')).json().items[0];
  expect(listed.status).toMatchObject({toolCount:7,serverToolCount:8,server:{name:'fixture-mcp'},resources:true,prompts:2});
  const broken=(await call('POST','/api/mcp-servers','owner',{name:'broken',transport:'stdio',command:'/nonexistent/mcp-server-binary'})).json();
  const failed=(await call('POST','/api/mcp-servers/'+broken.id+'/test','owner')).json();
  expect(failed.ok).toBe(false);expect(failed.error).toMatch(/ENOENT/);
  const crashing=(await call('POST','/api/mcp-servers','owner',stdio({name:'crashing',env:[{name:'FIXTURE_CRASH',value:'1'}]}))).json();
  const crashed=(await call('POST','/api/mcp-servers/'+crashing.id+'/test','owner')).json();
  expect(crashed.ok).toBe(false);expect(crashed.error).toMatch(/종료|closed/i);
 },30000);
});

describe('MCP tool names, schemas and results',()=>{
 it('sanitises names to at most 64 characters without collisions',()=>{
  expect(mcpToolName('github','create_issue')).toBe('mcp__github__create_issue');
  const long=mcpToolName('a-very-long-server-name1','x'.repeat(80)),other=mcpToolName('a-very-long-server-name1','x'.repeat(79)+'y');
  expect(long.length).toBe(64);expect(other.length).toBe(64);expect(long).not.toBe(other);expect(long).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(mcpToolAllowed({allow:['get_*'],deny:['get_secret']},'get_issue')).toBe(true);
  expect(mcpToolAllowed({allow:['get_*'],deny:['get_secret']},'get_secret')).toBe(false);
  expect(mcpToolAllowed({allow:['get_*'],deny:[]},'delete_issue')).toBe(false);
 });
 it('keeps an object schema, drops $schema and replaces an unusable one',()=>{
  expect(toolSchema({name:'a',inputSchema:{type:'object',properties:{x:{type:'string'}},$schema:'x'} as never})).toEqual({type:'object',properties:{x:{type:'string'}}});
  expect(toolSchema({name:'b',inputSchema:{type:'array'} as never})).toMatchObject({type:'object',additionalProperties:true});
 });
 it('turns images into a note and cuts long output in the middle',()=>{
  const image=resultText({content:[{type:'text',text:'hi'},{type:'image',mimeType:'image/png',data:'A'.repeat(4000)}]});
  expect(image.media).toBe(1);expect(image.text).toContain('[image (image/png, ~3 KB)');expect(image.text).not.toContain('AAAA');
  const big=resultText({content:[{type:'text',text:'A'.repeat(70_000)+'MIDDLE'+'Z'.repeat(70_000)}]});
  expect(big.truncated).toBe(true);expect(big.text.length).toBeLessThan(61_000);expect(big.text).not.toContain('MIDDLE');expect(big.text).toContain('characters omitted');
  expect(resultText({content:[],structuredContent:{ok:1}}).text).toBe('{"ok":1}');
 });
});

describe('MCP runtime: lazy start, minimal environment, timeouts, process-tree stop',()=>{
 beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'mcp-runtime-'));store=new PrivateStore(join(dir,'private'));await store.initialize();});
 afterEach(async()=>{await service?.close();service=undefined;await rm(dir,{recursive:true,force:true});});

 it('starts on first use, runs with a minimal environment in the home directory and keeps Control secrets out',async()=>{
  process.env.AGENTOS_FAKE_CONTROL_SECRET='do-not-leak';
  try{
   service=new McpServerService(store);await service.start();
   const server=await service.create(stdio({env:[{name:'FIXTURE_SECRET',value:'abc'}]}));
   const connection=service.runtime.get(server.id)!;
   expect(connection.connected).toBe(false);
   const first=await service.runTools({runId:'r1',sessionId:'s1',role:'main'});
   expect(first.tools.map(tool=>tool.name)).toContain('mcp__fixture__echo');
   // Every tool waits behind tool_search; the prompt names the service only.
   expect(first.note).toContain('Connected services (MCP; find their tools with tool_search): fixture.');
   expect(first.deferred).toContain('mcp__fixture__echo');expect(first.direct).toEqual([]);
   const env=first.tools.find(tool=>tool.name==='mcp__fixture__environment')!;
   const out=await env.execute('t1',{},undefined) as {content:{text:string}[]};
   const seen=JSON.parse(out.content[0]!.text) as {names:string[];cwd:string};
   expect(seen.names).not.toContain('AGENTOS_FAKE_CONTROL_SECRET');
   expect(seen.names).toContain('FIXTURE_SECRET');expect(seen.names).toContain('PATH');expect(seen.names).toContain('HOME');
   expect(seen.names.length).toBeLessThan(15);
   expect(seen.cwd).toBe(await import('node:fs/promises').then(fs=>fs.realpath(homedir())));
   const echo=await first.tools.find(tool=>tool.name==='mcp__fixture__echo')!.execute('t2',{text:'hello'},undefined) as {content:{text:string}[]};
   expect(echo.content[0]!.text).toBe('echo: hello (secret 3 chars)');
   // The tool list is kept, so after a restart the next run gets the tools without starting the server.
   await service.close();
   service=new McpServerService(store);await service.start();
   const again=await service.runTools({runId:'r2',sessionId:'s1',role:'main'});
   expect(again.tools.map(tool=>tool.name)).toContain('mcp__fixture__echo');
   expect(service.runtime.get(server.id)!.connected).toBe(false);
   const lazily=await again.tools.find(tool=>tool.name==='mcp__fixture__echo')!.execute('t3',{text:'later'},undefined) as {content:{text:string}[]};
   expect(lazily.content[0]!.text).toContain('echo: later');
   expect(service.runtime.get(server.id)!.connected).toBe(true);
  }finally{delete process.env.AGENTOS_FAKE_CONTROL_SECRET;}
 },30000);

 it('stops a call at its time limit, and stopping a server kills its whole process group',async()=>{
  service=new McpServerService(store);await service.start();
  const server=await service.create(stdio({timeoutMs:1000}));
  const {tools}=await service.runTools({runId:'r1',sessionId:'s1',role:'main'});
  const started=Date.now();
  const slow=await tools.find(tool=>tool.name==='mcp__fixture__slow')!.execute('t1',{ms:8000},undefined) as {content:{text:string}[];isError?:boolean};
  expect(Date.now()-started).toBeLessThan(4000);
  expect(slow.isError).toBe(true);expect(slow.content[0]!.text).toMatch(/1초 안에 응답하지 않아/);
  const spawned=await tools.find(tool=>tool.name==='mcp__fixture__spawn_child')!.execute('t2',{},undefined) as {content:{text:string}[]};
  const grandchild=Number(spawned.content[0]!.text),serverPid=service.runtime.get(server.id)!.pid!;
  expect(alive(grandchild)).toBe(true);expect(alive(serverPid)).toBe(true);
  // Switching the server off stops it: the server and the process it started are gone.
  await service.setEnabled(server.id,false);
  expect(await until(()=>!alive(serverPid)&&!alive(grandchild))).toBe(true);
  expect(service.view(service.configured()[0]!).status.state).toBe('off');
  expect((await service.runTools({runId:'r2',sessionId:'s1',role:'main'})).tools).toHaveLength(0);
 },30000);

 it('closes idle servers, keeps main-only servers from sub-agents, refuses approval-marked tools, survives a broken server',async()=>{
  service=new McpServerService(store,{idleStopMs:1});await service.start();
  const server=await service.create(stdio({mainOnly:true}));
  await service.create(stdio({name:'guarded',requireApproval:true,tools:{allow:['echo'],deny:[]}}));
  await service.create({name:'broken',transport:'stdio',command:'/nonexistent/mcp-server-binary'});
  const main=await service.runTools({runId:'r1',sessionId:'s1',role:'main'});
  expect(main.tools.map(tool=>tool.name).filter(name=>name.startsWith('mcp__guarded'))).toEqual(['mcp__guarded__echo']);
  expect(main.note).toContain('broken');expect(main.note).toMatch(/not available/);
  const child=await service.runTools({runId:'r2',sessionId:'s2',role:'task'});
  expect(child.tools.some(tool=>tool.name.startsWith('mcp__fixture__'))).toBe(false);
  expect(child.tools.some(tool=>tool.name==='mcp__guarded__echo')).toBe(true);
  const refused=await main.tools.find(tool=>tool.name==='mcp__guarded__echo')!.execute('t1',{text:'x'},undefined) as {content:{text:string}[];isError?:boolean};
  expect(refused.isError).toBe(true);expect(refused.content[0]!.text).toContain('requiring approval');
  const picture=await main.tools.find(tool=>tool.name==='mcp__fixture__picture')!.execute('t2',{},undefined) as {content:{type:string;text:string}[]};
  expect(picture.content).toHaveLength(1);expect(picture.content[0]!.text).toContain('[image (image/png');
  const failed=await main.tools.find(tool=>tool.name==='mcp__fixture__weird_name_with_spaces')!.execute('t3',{},undefined) as {isError?:boolean;content:{text:string}[]};
  expect(failed.isError).toBe(true);expect(failed.content[0]!.text).toBe('weird failed on purpose');
  // A broken server is retried only after its backoff: the next run gets the note again quickly.
  const startedAt=Date.now();
  expect((await service.runTools({runId:'r3',sessionId:'s1',role:'main'})).note).toMatch(/broken \(.*다시 시도까지/);
  expect(Date.now()-startedAt).toBeLessThan(3000);
  const connection=service.runtime.get(server.id)!,pid=connection.pid!;
  expect(connection.connected).toBe(true);
  // A sweep in the same clock tick must leave the connection alone.
  await expect.poll(()=>connection.idleFor).toBeGreaterThanOrEqual(1);
  await service.runtime.stopIdle();
  expect(connection.connected).toBe(false);
  expect(await until(()=>!alive(pid))).toBe(true);
 },30000);
});

describe('MCP over HTTP',()=>{
 let http:HttpServer,base='';
 const makeServer=()=>{
  const server=new Server({name:'http-fixture',version:'0.9.0'},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'add',description:'Add two numbers.',inputSchema:{type:'object',properties:{a:{type:'number'},b:{type:'number'}},required:['a','b']}}]}));
  server.setRequestHandler(CallToolRequestSchema,async request=>{const args=request.params.arguments as {a:number;b:number};return {content:[{type:'text',text:'sum '+(args.a+args.b)}]};});
  return server;
 };
 const sse=new Map<string,SSEServerTransport>();
 beforeAll(async()=>{
  http=createServer(async(request,response)=>{
   if(request.headers.authorization!=='Bearer http-secret-token'){response.writeHead(401).end('unauthorized');return;}
   const url=new URL(request.url??'/','http://localhost');
   if(url.pathname==='/mcp'){
    const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined}),server=makeServer();
    response.on('close',()=>{void transport.close();void server.close();});
    await server.connect(transport);
    await transport.handleRequest(request,response,chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):undefined);
    return;
   }
   if(url.pathname==='/sse'&&request.method==='GET'){const transport=new SSEServerTransport('/messages',response);sse.set(transport.sessionId,transport);response.on('close',()=>sse.delete(transport.sessionId));await makeServer().connect(transport);return;}
   if(url.pathname==='/messages'&&request.method==='POST'){const transport=sse.get(url.searchParams.get('sessionId')??'');if(!transport){response.writeHead(404).end();return;}await transport.handlePostMessage(request,response);return;}
   response.writeHead(404).end();
  });
  await new Promise<void>(done=>http.listen(0,'127.0.0.1',()=>done()));
  base='http://127.0.0.1:'+(http.address() as {port:number}).port;
 });
 afterAll(async()=>{http.closeAllConnections();await new Promise(done=>http.close(done));});
 beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'mcp-http-'));store=new PrivateStore(join(dir,'private'));await store.initialize();service=new McpServerService(store);await service.start();});
 afterEach(async()=>{await service?.close();service=undefined;await rm(dir,{recursive:true,force:true});});

 for(const transport of ['http','sse'] as const)it('connects over '+transport+' with the configured header and calls a tool',async()=>{
  const server=await service!.create({name:'remote-'+transport,transport,url:base+(transport==='http'?'/mcp':'/sse'),headers:[{name:'Authorization',value:'Bearer http-secret-token'}]});
  const tested=await service!.test(server.id);
  expect(tested).toMatchObject({ok:true,server:{name:'http-fixture',version:'0.9.0'}});
  const {tools}=await service!.runTools({runId:'r1',sessionId:'s1',role:'main'});
  const add=tools.find(tool=>tool.name==='mcp__remote-'+transport+'__add')!;
  expect(((await add.execute('t1',{a:2,b:3},undefined)) as {content:{text:string}[]}).content[0]!.text).toBe('sum 5');
  // Without the header the server refuses, and the test says so.
  const bare=await service!.create({name:'bare-'+transport,transport,url:base+(transport==='http'?'/mcp':'/sse')});
  const refused=await service!.test(bare.id);
  expect(refused.ok).toBe(false);expect(refused.error).toMatch(/401|unauthorized|Unauthorized/i);
 },30000);
});

describe('MCP tools in a native run',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined,routes:FastifyInstance|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await routes?.close();routes=undefined;await agent?.close();agent=undefined;await f.close();},60000);

 it('offers the tools to the model, calls one and hands the result back',async()=>{
  const model=scriptedModel(request=>{
   const results=toolResults(request);
   if(results.length)return {text:'결과: '+results.at(-1)!.text};
   const [, tool,args]=/^CALL (\S+) (.*)$/.exec(userTexts(request).at(-1)??'')??[];
   return tool?{tools:[{name:tool,args:JSON.parse(args!)}]}:{text:'no call'};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  routes=Fastify();errorHandler(routes);
  const mcp=await installMcpServers(agent,{app:routes,auth,store:f.store});
  await routes.ready();
  await mcp.create(stdio());
  await mcp.create({name:'down',transport:'stdio',command:'/nonexistent/mcp-server-binary'});
  const session=await agent.createSession({});
  const accepted=await agent.submit(session.id,{message:'CALL mcp__fixture__echo {"text":"안녕"}',idempotencyKey:'mcp-1'});
  const done=await agent.completion(accepted.runId);
  expect(done.state).toBe('succeeded');
  expect(done.finalText).toBe('결과: echo: 안녕');
  const first=model.requests[0]!;
  // The message names echo, so the run starts with it; the server's other tools wait behind tool_search.
  expect(toolNamesOf(first)).toEqual(expect.arrayContaining(['mcp__fixture__echo','exec','tool_search']));
  expect(toolNamesOf(first)).not.toContain('mcp__fixture__slow');
  const echo=((first.context as {tools:{name:string;parameters:unknown}[]}).tools).find(tool=>tool.name==='mcp__fixture__echo')!;
  expect(echo.parameters).toMatchObject({type:'object',properties:{text:{type:'string'}},required:['text']});
  expect(systemPromptOf(first)).toContain('Connected services (MCP; find their tools with tool_search): fixture.');
  expect(systemPromptOf(first)).toMatch(/MCP servers not available in this run.*down/);
  // Control's own route for it is owner-only through the installer too.
  expect((await routes.inject({method:'GET',url:'/api/mcp-servers',headers:{'x-who':'agent'}})).statusCode).toBe(403);
 },60000);
});
