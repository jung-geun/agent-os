import {mkdir,realpath,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {AppError} from '@agent-os/contracts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {installMcpServers} from '../../apps/control/src/mcp-servers.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {optionalTools} from '../../apps/control/src/native-prompt.ts';
import {installSkillWorkshop,SkillWorkshop} from '../../apps/control/src/skill-workshop.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,type Turn} from './native-model.ts';

/*
 * MCP tools, skills and optional tools are loaded only when needed (native-prompt.ts OptionalTools, mcp-tools.ts): a run starts with
 * no MCP definition, no skill list and no optional-tool list, one tool_search finds and loads them, the older enable_tools and
 * mcp_tool_search still run, switched-off tools are never found, a server marked "항상 불러오기" and a sub-agent definition's tools
 * start loaded, and what a conversation used carries into its next run. The stdio MCP server is mcp-fixture-server.mjs.
 */

const fixtureServer=fileURLToPath(new URL('./mcp-fixture-server.mjs',import.meta.url));
const auth={
 ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers),
};
const who=(headers:Headers)=>{
 if(headers.get('x-who')==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
type Request=ModelStreamRequest;
const isChild=(request:Request)=>systemPromptOf(request).includes('agent started by AgentOS Agent');

describe('tools, MCP tools and skills loaded only when needed',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined,routes:FastifyInstance|undefined,workspace:string;
 let script:(request:Request)=>Turn=()=>({text:'ok'});
 const model=scriptedModel(request=>script(request));
 beforeEach(async()=>{f=await integrationFixture();workspace=join(await realpath(f.config.home),'native-workspace');await mkdir(workspace,{recursive:true});model.requests.length=0;script=()=>({text:'ok'});},60000);
 afterEach(async()=>{await routes?.close();routes=undefined;await agent?.close();agent=undefined;await f.close();},60000);
 async function make(){
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  installSkillWorkshop(agent,new SkillWorkshop({db:f.db,store:f.store,agent:agent as unknown as ConstructorParameters<typeof SkillWorkshop>[0]['agent']}));
  routes=Fastify();
  routes.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{message:String(error)}}));
  const mcp=await installMcpServers(agent,{app:routes,auth,store:f.store});
  await routes.ready();
  const server=await mcp.create({name:'fixture',label:'Fixture Notes · 테스트 서버',transport:'stdio',command:process.execPath,args:[fixtureServer]});
  await mcp.test(server.id);
  return {mcp,server};
 }
 const ask=async(message:string,sessionId?:string)=>{
  const session=sessionId??(await agent!.createSession({})).id,before=model.requests.length;
  const run=await agent!.submit(session,{message,idempotencyKey:message});
  const done=await agent!.completion(run.runId,AbortSignal.timeout(30_000));
  expect(done.state).toBe('succeeded');
  return {session,done,requests:model.requests.slice(before).filter(request=>!isChild(request))};
 };

 it('starts with no MCP definitions or lists, then searches, loads and calls an MCP tool from the next step',async()=>{
  await make();
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'tool_search',args:{query:'echo text back',load:true,limit:3}}]};
   if(results.length===1)return {tools:[{name:'mcp__fixture__echo',args:{text:'안녕'}}]};
   return {text:'done: '+results.at(-1)!.text};
  };
  const {done,requests}=await ask('SEARCH please');
  const [first,second]=requests;
  // Nothing listed: no MCP tool, no optional tool, no skill name; one line names the service, one points to tool_search.
  expect(toolNamesOf(first!).filter(name=>name.startsWith('mcp__'))).toEqual([]);
  expect(toolNamesOf(first!)).toContain('tool_search');
  for(const name of ['enable_tools','mcp_tool_search','mcp_resources',...Object.keys(optionalTools)])expect(toolNamesOf(first!),name).not.toContain(name);
  const system=systemPromptOf(first!);
  expect(system).toContain('Connected services (MCP; find their tools with tool_search): Fixture Notes.');
  expect(system).toContain('find it with tool_search');
  expect(system).not.toMatch(/mcp__fixture|echo|Skills \(read one|adversarial-review|approval required/);
  for(const summary of Object.values(optionalTools))expect(system).not.toContain(summary);
  // The search found and loaded echo; the next request declares it, and the call ran.
  // load:true loads the strong matches only: big and read_pdf share just the word "text" and are listed, not loaded.
  const found=toolResults(second!).at(-1)!.text;
  expect(found).toMatch(/^- mcp__fixture__echo \[MCP fixture, loaded\] \{text\} — Echo the text back\./);
  expect(found).toMatch(/\nLoaded: mcp__fixture__echo\. Use them from your next step\./);
  expect(toolNamesOf(second!)).not.toContain('read_pdf');
  expect(toolNamesOf(second!)).toContain('mcp__fixture__echo');
  expect(toolNamesOf(second!)).not.toContain('mcp__fixture__slow');
  expect(done.finalText).toBe('done: echo: 안녕');
  // Skills are found the same way (here the built-in ones a main run has), and read with skill_read.
  script=request=>toolResults(request).length?{text:'found'}:{tools:[{name:'tool_search',args:{query:'adversarial review of a code change'}}]};
  const skills=await ask('SKILL find');
  expect(toolResults(skills.requests.at(-1)!).at(-1)!.text).toMatch(/- adversarial-review \[skill\][\s\S]*skill_read/);
 },60000);

 it('never finds what the owner switched off, keeps the older loader names working, and carries used tools into the next run',async()=>{
  await make();
  agent!.disabledTools=()=>new Set(['mcp__fixture__slow','read_pdf']);
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'tool_search',args:{query:'slow wait milliseconds pdf'}},{name:'tool_search',args:{names:['mcp__fixture__slow','read_pdf']}}]};
   if(results.length===2)return {tools:[{name:'enable_tools',args:{names:['mcp__fixture__echo']}},{name:'mcp_tool_search',args:{query:'environment variables'}}]};
   if(results.length===4)return {tools:[{name:'mcp__fixture__echo',args:{text:'old names'}}]};
   return {text:'done: '+results.at(-1)!.text};
  };
  const {session,done,requests}=await ask('OFF try');
  const after=requests[1]!;
  const [query,named]=toolResults(after);
  expect(query!.text).not.toMatch(/mcp__fixture__slow|read_pdf/);
  expect(named!.text).toMatch(/^Not available in this run: mcp__fixture__slow, read_pdf/);
  // enable_tools and mcp_tool_search run (earlier conversations, definitions) but are never declared to the model.
  const loaded=requests[2]!;
  expect(toolResults(loaded).slice(-2).map(item=>item.text.split('\n').at(-1))).toEqual(['Loaded: mcp__fixture__echo. Use them from your next step.',expect.stringMatching(/^Loaded: .*mcp__fixture__environment/)]);
  for(const request of requests)for(const name of ['enable_tools','mcp_tool_search'])expect(toolNamesOf(request),name).not.toContain(name);
  expect(toolNamesOf(loaded)).toEqual(expect.arrayContaining(['mcp__fixture__echo','mcp__fixture__environment']));
  expect(done.finalText).toBe('done: echo: old names');
  // The next run of the conversation starts with what this one used (its history calls it), and nothing switched off.
  script=()=>({text:'again'});
  const next=await ask('NEXT run',session);
  expect(toolNamesOf(next.requests[0]!)).toEqual(expect.arrayContaining(['mcp__fixture__echo','mcp__fixture__environment']));
  expect(toolNamesOf(next.requests[0]!)).not.toContain('mcp__fixture__slow');
  // A new conversation starts without them.
  const fresh=await ask('FRESH run');
  expect(toolNamesOf(fresh.requests[0]!).filter(name=>name.startsWith('mcp__'))).toEqual([]);
 },60000);

 it('starts with the tools of a server marked 항상 불러오기, set on its owner-only route',async()=>{
  const {mcp,server}=await make();
  expect(agentRoutePolicy('GET','/api/mcp-servers/always-load')).toBe('deny');
  expect(agentRoutePolicy('PUT','/api/mcp-servers/:id/always-load')).toBe('deny');
  expect((await routes!.inject({method:'GET',url:'/api/mcp-servers/always-load'})).statusCode).toBe(401);
  expect((await routes!.inject({method:'GET',url:'/api/mcp-servers/always-load',headers:{'x-who':'owner'}})).json()).toEqual({servers:[]});
  const put=await routes!.inject({method:'PUT',url:'/api/mcp-servers/'+server.id+'/always-load',headers:{'x-who':'owner'},payload:{alwaysLoad:true}});
  expect(put.json()).toEqual({servers:[server.id]});
  expect((await routes!.inject({method:'PUT',url:'/api/mcp-servers/'+server.id+'/always-load',headers:{'x-who':'owner'},payload:{alwaysLoad:'yes'}})).statusCode).not.toBe(200);
  // The server view is unchanged (older readers parse it strictly).
  expect(Object.keys((await mcp.list()).items[0]!)).not.toContain('alwaysLoad');
  script=request=>toolResults(request).length?{text:'done: '+toolResults(request).at(-1)!.text}:{tools:[{name:'mcp__fixture__echo',args:{text:'at once'}}]};
  const {done,requests}=await ask('ALWAYS go');
  expect(toolNamesOf(requests[0]!)).toEqual(expect.arrayContaining(['mcp__fixture__echo','mcp__fixture__slow']));
  expect(systemPromptOf(requests[0]!)).toContain('Connected services (MCP; their tools are loaded): Fixture Notes.');
  expect(done.finalText).toBe('done: echo: at once');
  // Off again: deferred again (the default), and smaller by the whole catalog of the server.
  await mcp.setAlwaysLoad(server.id,false);
  expect(mcp.alwaysLoaded().size).toBe(0);
  script=()=>({text:'deferred'});
  const deferred=(await ask('DEFERRED go')).requests[0]!;
  expect(toolNamesOf(deferred).filter(name=>name.startsWith('mcp__'))).toEqual([]);
  const size=(request:Request)=>{const tools=(request.context as {tools?:unknown[]}).tools??[];return {system:systemPromptOf(request).length,tools:tools.length,toolChars:JSON.stringify(tools).length};};
  const loadedSize=size(requests[0]!),deferredSize=size(deferred);
  expect(deferredSize.toolChars).toBeLessThan(loadedSize.toolChars);
  console.log('MCP fixture server (8 tools): all loaded (the old way under the budget) '+JSON.stringify(loadedSize)+' → deferred '+JSON.stringify(deferredSize));
 },60000);

 it('gives a defined sub-agent the tools its definition names from the start',async()=>{
  await mkdir(join(f.config.home,'agents'),{recursive:true});
  await writeFile(join(f.config.home,'agents','echoer.md'),'---\nname: echoer\ndescription: echoes\ntools: Read, mcp__fixture__echo\n---\nEcho what you are told.\n');
  await make();
  const children:Request[]=[];
  script=request=>{
   if(isChild(request)){children.push(request);return {text:'child done'};}
   const results=toolResults(request);
   const id=/agent ([0-9a-f-]{36})/.exec(results.find(item=>item.name==='spawn_agent')?.text??'')?.[1];
   if(!results.length)return {tools:[{name:'spawn_agent',args:{agent:'echoer',role:'task',task:'echo hi'}}]};
   if(id&&!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:[id],timeoutMs:20000}}]};
   return {text:'done'};
  };
  await ask('DEFINED child');
  const first=children[0]!,names=toolNamesOf(first);
  // Named by the definition: loaded at once (echo; read_pdf through Read). Not named: not offered at all (the limit), so here
  // nothing is left to find and the child gets no tool_search either.
  expect(names).toEqual(expect.arrayContaining(['read_file','mcp__fixture__echo','read_pdf','todo_write']));
  expect(names).not.toContain('mcp__fixture__slow');
  expect(names).not.toContain('tool_search');
  expect(systemPromptOf(first)).not.toContain('find it with tool_search');
  // Nothing of the service waits, so the line says its tools are loaded (not "find them with tool_search").
  expect(systemPromptOf(first)).toContain('Connected services (MCP; their tools are loaded): Fixture Notes.');
 },60000);
});
