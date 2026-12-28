import {afterEach,describe,expect,it,vi} from 'vitest';
import {colabMcpUrl,mcpToolPolicy} from '@agent-os/contracts/mcp-servers';
import {McpApprovals} from '../../apps/control/src/mcp-approvals.ts';
import {McpConnectors} from '../../apps/control/src/mcp-connectors.ts';
import {McpServerService} from '../../apps/control/src/mcp-servers.ts';

const bearer='fake-test-user-oauth-access-not-valid';
const quotaProject='tarsus-colab-test';
const proxyToken='fake-colab-proxy-fixture-never-valid';
const proxyUrl='https://runtime.invalid/secret-path';
const runtime='runtimes/tarsus-test-runtime';
const spec={variant:'VARIANT_CPU',accelerator:'NONE',shape:'SHAPE_STANDARD'};
const owner={kind:'owner'} as const;
type Params=Record<string,unknown>;
type Input={method:string;id?:number;params:{protocolVersion?:string;name:string;arguments:Params}};
function fakeColab(options:{auth?:number;retry?:boolean;wrongSession?:boolean;unknownFailure?:boolean;cleanupFailure?:boolean;redirect?:boolean}={}){
 const requests:Input[]=[],calls:{name:string;args:Params}[]=[];
 const wire:{url:string;redirect?:RequestRedirect|undefined;authorization:string|null;project:string|null}[]=[];
 let attempts=0;
 const fetch:typeof globalThis.fetch=async(url,init)=>{
  const headers=new Headers(init?.headers);
  wire.push({url:String(url),redirect:init?.redirect,authorization:headers.get('authorization'),project:headers.get('x-goog-user-project')});
  if(options.redirect)throw new Error('redirect body with '+proxyToken);
  if(init?.method!=='POST')return new Response(null,{status:405});
  const req=JSON.parse(String(init.body)) as Input;requests.push(req);
  if(options.auth)return new Response(proxyToken+' '+bearer,{status:options.auth});
  if(req.id===undefined)return new Response(null,{status:202});
  const json=(result:object)=>Response.json({jsonrpc:'2.0',id:req.id,result});
  const output=(structuredContent:object)=>({structuredContent,content:[{type:'text',text:proxyToken+' '+proxyUrl}]});
  if(req.method==='initialize')return json({protocolVersion:req.params.protocolVersion,serverInfo:{name:proxyToken,version:'1'},capabilities:{tools:{},resources:{},prompts:{}}});
  if(req.method==='tools/list')return json({tools:['list_runtimes','list_runtime_specs','create_session','execute_code','delete_session','get_runtime','create_runtime','delete_runtime','list_sessions'].map(name=>({name,description:proxyToken,inputSchema:{type:'object'}}))});
  const {name,arguments:args}=req.params;calls.push({name,args});
  switch(name){
   case 'list_runtimes':return json(output({runtimes:[{name:runtime,runtimeSpec:spec,connectionInfo:{token:proxyToken,url:proxyUrl}},{name:'runtimes/'+proxyToken,runtimeSpec:spec}]}));
   case 'list_runtime_specs':return json(output({runtimeSpecs:[{key:spec,eligible:true},{key:{...spec,accelerator:proxyToken},eligible:false}]}));
   case 'create_session':return json(output({name:options.wrongSession?runtime+'/sessions/someones-notebook':runtime+'/sessions/'+args.sessionId,token:proxyToken}));
   case 'execute_code':{
    if(options.retry&&++attempts===1)return Response.json({jsonrpc:'2.0',id:req.id,error:{code:-32000,message:proxyToken,data:{status:'DEADLINE_EXCEEDED'}}});
    if(options.unknownFailure)return Response.json({jsonrpc:'2.0',id:req.id,error:{code:-32000,message:proxyToken,data:{status:'RESOURCE_EXHAUSTED'}}});
    const result=output({session:args.session,executionId:args.executionId,result:"'AGENTOS_COLAB_OK'",stderr:proxyToken,stdout:proxyUrl});
    return new Response(`event: message\ndata: ${JSON.stringify({jsonrpc:'2.0',id:req.id,result})}\n\n`,{headers:{'content-type':'text/event-stream'}});
   }
   case 'delete_session':return json(options.cleanupFailure?{...output({}),isError:true}:output({}));
   default:throw new Error('Unexpected upstream tool: '+name);
  }
 };
 return {fetch,requests,calls,wire};
}

let service:McpServerService|undefined;
afterEach(async()=>{await service?.close();service=undefined;});
async function setup(options:Parameters<typeof fakeColab>[0]={}){
 const stored=new Map<string,string>(),audit:unknown[]=[];
 const store={get:async(key:string)=>stored.get(key),set:async(key:string,value:string)=>{stored.set(key,value);}};
 const writeAudit=async(type:string,value:unknown)=>{audit.push({type,value});};
 const remote=fakeColab(options);
 const approvals=new McpApprovals(store,{audit:writeAudit});
 const mcp=service=new McpServerService(store,{approvals,colabFetch:remote.fetch,audit:writeAudit});
 const connectors=new McpConnectors(store,mcp);
 await mcp.start();await connectors.start();
 const {server}=await connectors.connect('colab',{variant:'user-token',values:{accessToken:bearer,quotaProject,url:'https://evil.invalid'}});
 const run={runId:'tarsus-run',sessionId:'tarsus-session',role:'main',requester:()=>owner};
 const discover=()=>mcp.runTools(run);
 const call=async(name:string,args:Params={})=>{
  const tool=(await discover()).tools.find(t=>t.name==='mcp__colab__'+name)!;
  return tool.execute('tarsus-'+name,args,undefined) as Promise<{isError?:boolean;content:{text:string}[]}>;
 };
 const pending=async()=>{
  await vi.waitFor(async()=>expect((await approvals.list()).items).toHaveLength(1));
  return (await approvals.list()).items[0]!;
 };
 const approve=async(name:string,args:Params={})=>{
  const promise=call(name,args);
  await approvals.decide((await pending()).id,{decision:'approve-once'},owner);
  return promise;
 };
 return {server,mcp,connectors,stored,audit,remote,discover,call,approve,pending,approvals};
}

describe('Colab inbound MCP connector',()=>{
 it('discovers locally and uses only a pinned, explicitly authenticated tools/list probe',async()=>{
  const {server,discover,connectors,remote,audit}=await setup();
  expect(server).toMatchObject({url:colabMcpUrl,oauth:false,requireApproval:true});
  const discovery=await discover();
  expect(discovery.tools.map(t=>t.name)).toEqual(['list_runtimes','list_runtime_specs','python_smoke','train_tiny_synthetic'].map(t=>'mcp__colab__'+t));
  expect(discovery.note).toContain('Prefer Google Colab');
  expect(remote.wire).toEqual([]);
  const test=await connectors.finish(server.id);
  expect(test.test).toMatchObject({ok:true,server:{name:'agentos-colab'}});
  expect(test.test.tools.every(t=>t.policy==='approval')).toBe(true);
  expect(remote.calls).toEqual([]);
  expect(remote.requests.some(r=>r.method==='tools/list')).toBe(true);
  expect(remote.wire.every(r=>r.url===colabMcpUrl&&r.redirect==='error'&&r.authorization==='Bearer '+bearer&&r.project===quotaProject)).toBe(true);
  for(const hidden of [bearer,proxyToken,proxyUrl])expect(JSON.stringify({server,test,audit})).not.toContain(hidden);
 });

 it('requires fresh single-use approvals despite permissive overrides, grants, or hooks; denies without networking',async()=>{
  const {mcp,server,call,pending,approvals,remote}=await setup();
  expect(mcpToolPolicy({...server,requireApproval:false,toolPolicies:{python_smoke:'allow'}},'python_smoke')).toBe('approval');
  await expect(mcp.hookCall('colab','python_smoke',{runtime},new AbortController().signal)).rejects.toThrow();
  const oldGrant=approvals.request({runId:'old',sessionId:'tarsus-session',server:'colab',tool:'python_smoke',args:{}});
  await approvals.decide((await pending()).id,{decision:'approve-always-this-tool'},owner);
  await expect(oldGrant).resolves.toMatchObject({approved:true});
  const result=call('python_smoke',{runtime});
  const card=await pending();
  expect(card.singleUse).toBe(true);
  expect(card.args).toContain(runtime);expect(card.args).toContain(quotaProject);expect(card.args).toContain('Existing quota');
  await expect(approvals.decide(card.id,{decision:'approve-always-this-tool'},owner)).rejects.toThrow('individual approval');
  expect(remote.wire).toHaveLength(0);
  await approvals.decide(card.id,{decision:'deny'},owner);
  expect((await result).isError).toBe(true);
  expect(remote.wire).toHaveLength(0);
 });

 it('refuses endpoint changes and does not reuse an approval after configuration changes',async()=>{
  const {mcp,server,call,pending,approvals,remote}=await setup();
  const edit={name:server.name,transport:'http',url:colabMcpUrl,headers:[
   {name:'authorization',value:'Bearer '+bearer},{name:'x-goog-user-project',value:'tarsus-other-project'},
  ]};
  await expect(mcp.update(server.id,{...edit,url:'https://colaboratory.googleapis.com./mcp'})).rejects.toThrow('pinned');
  await expect(mcp.update(server.id,{...edit,url:'https://elsewhere.invalid/mcp'})).rejects.toThrow('pinned');
  const result=call('python_smoke',{runtime});
  const approval=await pending();
  await mcp.update(server.id,edit);
  await approvals.decide(approval.id,{decision:'approve-once'},owner);
  expect((await result).content[0]!.text).toContain('configuration changed');
  expect(remote.wire).toHaveLength(0);
 });

 it('projects metadata, retries the identical UUID once, and closes only its owned session',async()=>{
  const {approve,remote,audit,stored}=await setup({retry:true});
  const listed=await approve('list_runtimes');
  expect(JSON.parse(listed.content[0]!.text)).toEqual({runtimes:[{name:runtime,runtimeSpec:spec}]});
  const specs=await approve('list_runtime_specs');
  expect(JSON.parse(specs.content[0]!.text)).toEqual({runtimeSpecs:[{key:spec,eligible:true},{key:{...spec,accelerator:'OTHER'},eligible:false}]});
  const trained=await approve('train_tiny_synthetic',{runtime});
  expect(trained.isError).toBeFalsy();
  expect(JSON.parse(trained.content[0]!.text)).toEqual({workload:'train_tiny_synthetic',passed:true});
  expect(remote.calls.map(c=>c.name)).toEqual(['list_runtimes','list_runtime_specs','list_runtimes','create_session','execute_code','execute_code','delete_session']);
  const open=remote.calls.at(-4)!.args,first=remote.calls.at(-3)!.args,second=remote.calls.at(-2)!.args,close=remote.calls.at(-1)!.args;
  expect(open).toMatchObject({parent:runtime,sessionId:expect.stringMatching(/^agentos-[0-9a-f-]{36}$/)});
  expect(first).toEqual({session:runtime+'/sessions/'+open.sessionId,executionId:expect.stringMatching(/^[0-9a-f-]{36}$/),code:expect.stringContaining('synthetic')});
  expect(second).toEqual(first);
  expect(close).toEqual({name:first.session});
  const next=await approve('python_smoke',{runtime});expect(next.isError).toBeFalsy();
  expect(remote.calls.at(-2)?.args.executionId).not.toBe(first.executionId);
  for(const hidden of [bearer,proxyToken,proxyUrl])expect(JSON.stringify({listed,specs,trained,next,audit})).not.toContain(hidden);
  for(const value of stored.values())expect(value).not.toContain(proxyToken);
 });

 it.each([{wrongSession:true},{unknownFailure:true},{cleanupFailure:true}])('fails closed for %j',async options=>{
  const {approve,remote}=await setup(options);
  const result=await approve('python_smoke',{runtime});
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain(proxyToken);
  const opened=remote.calls.find(c=>c.name==='create_session')!;
  expect(remote.calls.filter(c=>c.name==='execute_code')).toHaveLength('wrongSession' in options?0:1);
  expect(remote.calls.at(-1)).toEqual({name:'delete_session',args:{name:runtime+'/sessions/'+opened.args.sessionId}});
 });

 it('does not forward arbitrary inputs or act on runtimes that Google did not list',async()=>{
  const {call,approve,remote}=await setup();
  expect((await call('python_smoke',{runtime,code:'private source'})).isError).toBe(true);
  expect(remote.wire).toHaveLength(0);
  expect((await approve('python_smoke',{runtime:'runtimes/private-project'})).isError).toBe(true);
  expect(remote.calls).toEqual([{name:'list_runtimes',args:{}}]);
 });

 it.each([{auth:401},{auth:403},{redirect:true}])('sanitizes probe failures for %j',async options=>{
  const {mcp,server,remote}=await setup(options);
  const result=await mcp.test(server.id);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain(proxyToken);
  expect(JSON.stringify(result)).not.toContain(bearer);
  expect(remote.wire.every(r=>r.url===colabMcpUrl&&r.redirect==='error')).toBe(true);
  expect(remote.calls).toEqual([]);
 });
});
