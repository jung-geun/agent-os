import {randomUUID} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {McpError,type CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {colabMcpUrl} from '@agent-os/contracts/mcp-servers';
import {z} from 'zod';

const runtimeName=z.string().regex(/^runtimes\/[A-Za-z0-9_-]{1,128}$/);
const spec=z.object({variant:z.enum(['VARIANT_CPU','VARIANT_GPU','VARIANT_TPU']),shape:z.enum(['SHAPE_STANDARD','SHAPE_HIGHMEM']),
 accelerator:z.unknown().transform(v=>typeof v==='string'&&['NONE','T4','L4','A100','V100','P100','H100','H200','B200','v2-8','v5e-1','v6e-1'].includes(v)?v:'OTHER')});
const quotaProject=z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
export const colabBearer=z.string().regex(/^[A-Za-z0-9._~+/=-]{16,4096}$/);
export {quotaProject as colabQuotaProject};
const args=z.strictObject({runtime:runtimeName});
const noArgs=z.strictObject({});
export function parseColabArgs(name:string,value:unknown):Record<string,unknown>|null{
 const schema=name==='python_smoke'||name==='train_tiny_synthetic'?args:name==='list_runtimes'||name==='list_runtime_specs'?noArgs:null;
 const parsed=schema?.safeParse(value??{});
 return parsed?.success?parsed.data:null;
}
const readOnly={readOnlyHint:true,destructiveHint:false,openWorldHint:true};
const workloads={
 python_smoke:["assert sum(i * i for i in range(10)) == 285", "'AGENTOS_COLAB_OK'"].join('\n'),
 train_tiny_synthetic:[
  '# Fit y = 2x + 1 by batch gradient descent on nine synthetic samples.',
  'points = [(i / 4, 2 * (i / 4) + 1) for i in range(-4, 5)]',
  'w, b = 0.0, 0.0',
  'for _ in range(120):',
  '    errors = [(x, w * x + b - y) for x, y in points]',
  '    w -= 0.2 * sum(x * e for x, e in errors) / len(points)',
  '    b -= 0.2 * sum(e for _, e in errors) / len(points)',
  'assert abs(w - 2) < 0.001 and abs(b - 1) < 0.001',
  "'AGENTOS_COLAB_OK'",
 ].join('\n'),
} as const;
const upstreamTools=['list_runtimes','list_runtime_specs','create_session','execute_code','delete_session'] as const;
type UpstreamTool=typeof upstreamTools[number];
const success=(data:object):CallToolResult=>({content:[{type:'text',text:JSON.stringify(data)}]});
const failure=(text:string):CallToolResult=>({isError:true,content:[{type:'text',text}]});
const record=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};

// The Google reference says output is terminal structuredContent. Never serialize a remote response/error or its text blocks.
// Retry only explicit Google statuses, not local timeout, lost response, auth/rate limit or an unknown error shape.
function retryable(value:unknown):boolean{
 const data=record(value),code=data.status??data.code;
 return code==='DEADLINE_EXCEEDED'||code==='UNAVAILABLE'||code===4||code===14;
}
class ColabFailure extends Error {
 constructor(readonly retryable=false,readonly httpStatus?:number){super('Colab request failed.');}
}

/** Inbound SDK client. Test fetch injection cannot change the production URL, headers or redirect policy. */
export function colabClient(bearer:string,project:string,request:typeof fetch=fetch){
 if(!colabBearer.safeParse(bearer).success||!quotaProject.safeParse(project).success)throw new Error('Colab needs a user OAuth bearer and an explicit Google Cloud quota project.');
 const client=new Client({name:'AgentOS-Colab',version:'1.0.0'});
 let status:number|undefined;
 const transport=new StreamableHTTPClientTransport(new URL(colabMcpUrl),{fetch:async(url,init)=>{
  if(String(url)!==colabMcpUrl)throw new ColabFailure();
  // The SDK can send cancellation after a timeout. Google says cancellation can interrupt another kernel call.
  // Suppress it; the workflow closes only the session it generated instead.
  if(init?.method==='POST'&&typeof init.body==='string'&&JSON.parse(init.body).method==='notifications/cancelled')return new Response(null,{status:202});
  const headers=new Headers(init?.headers);
  headers.set('authorization','Bearer '+bearer);
  headers.set('x-goog-user-project',project);
  const response=await request(colabMcpUrl,{...init,headers,redirect:'error'});
  if(!response.ok&&(init?.method==='POST'))status=response.status;
  return response;
 }});
 return {
  async connect(){
   try{await client.connect(transport,{timeout:10_000});}
   catch{throw new ColabFailure(false,status);}
  },
  async check(){
   try{
    const found=new Set<string>();let cursor:string|undefined;
    for(let i=0;i<5;i++){
     const page=await client.listTools(cursor?{cursor}:undefined,{timeout:3000});
     for(const tool of page.tools)found.add(tool.name);
     if(upstreamTools.every(name=>found.has(name)))return;
     cursor=page.nextCursor;if(!cursor)break;
    }
   }catch{ /* Raw diagnostics stay inside the client. */ }
   throw new ColabFailure(false,status);
  },
  async call(name:UpstreamTool,parameters:Record<string,unknown>,timeout=10_000){
   status=undefined;
   try{
    const result=await client.callTool({name,arguments:parameters},undefined,{timeout});
    const data=record(result.structuredContent);
    if(result.isError||data.error)throw new ColabFailure(retryable(data)||retryable(data.error));
    if(name!=='delete_session'&&!result.structuredContent)throw new ColabFailure();
    return data;
   }catch(error){
    if(error instanceof ColabFailure)throw error;
    throw new ColabFailure(error instanceof McpError&&(retryable(error)||retryable(error.data)||retryable(record(error.data).error)),status);
   }
  },
  async close(){await client.close().catch(()=>undefined);},
 };
}

function listedRuntimes(data:Record<string,unknown>,bearer:string){
 const rows=z.array(z.unknown()).parse(data.runtimes??[]).map(record);
 const hidden=[bearer,...rows.flatMap(row=>{const info=record(row.connectionInfo);return [info.token,info.url].filter((v):v is string=>typeof v==='string'&&v.length>0);})];
 return rows.slice(0,100).flatMap(row=>{
  const name=runtimeName.safeParse(row.name),parsed=spec.safeParse(row.runtimeSpec);
  return name.success&&parsed.success&&!hidden.some(v=>name.data.includes(v))?[{name:name.data,runtimeSpec:parsed.data}]:[];
 });
}
export function colabErrorText(error:unknown){
 if(error instanceof ColabFailure&&error.httpStatus===401)return 'Colab authentication failed. Replace the expired user OAuth access token.';
 if(error instanceof ColabFailure&&error.httpStatus===403)return 'Colab access denied. Check the selected quota project, API/MCP setup and your existing account access.';
 return 'Colab did not complete the request. No raw upstream output is shown.';
}

/** Per-call upstream clients isolate state. The facade advertises no prompts, resources, arbitrary execution or proxy access. */
export function createColabServer(bearer:string,project:string,request:typeof fetch=fetch){
 const server=new McpServer({name:'agentos-colab',version:'1.0.0'});
 async function withClient(work:(api:ReturnType<typeof colabClient>)=>Promise<CallToolResult>){
  const api=colabClient(bearer,project,request);
  try{await api.connect();return await work(api);}
  catch(error){return failure(colabErrorText(error));}
  finally{await api.close();}
 }
 async function retryOnce<T>(call:()=>Promise<T>,signal:AbortSignal){
  try{return await call();}catch(error){if(signal.aborted||!(error instanceof ColabFailure)||!error.retryable)throw error;return call();}
 }
 server.registerTool('list_runtimes',{description:'List existing Google Colab runtimes and their specs; never shows runtime connection details. No runtime is created.',annotations:readOnly},()=>withClient(async api=>success({runtimes:listedRuntimes(await api.call('list_runtimes',{}),bearer)})));
 server.registerTool('list_runtime_specs',{description:'List Colab runtime specs and eligibility (informational only; does not provision anything).',annotations:readOnly},()=>withClient(async api=>{
  const data=await api.call('list_runtime_specs',{});
  const rows=z.array(z.unknown()).parse(data.runtimeSpecs??[]).slice(0,100);
  return success({runtimeSpecs:rows.flatMap(value=>{
   const row=record(value),key=spec.safeParse(row.key);
   return key.success?[{key:key.data,eligible:row.eligible===true}]:[];
  })});
 }));
 for(const [name,code] of Object.entries(workloads)){
  const description=name==='python_smoke'?'Run a fixed Python arithmetic smoke test':'Fit a tiny linear model on nine built-in synthetic samples';
  server.registerTool(name,{description:description+' on an existing Google Colab runtime. Sends only the selected runtime name, generated IDs and built-in Python to Google. No local data, user code, downloads, or new runtime; existing runtime usage quota may be consumed.',inputSchema:args},({runtime},{signal})=>withClient(async api=>{
   const runtimes=listedRuntimes(await api.call('list_runtimes',{}),bearer);
   if(!runtimes.some(entry=>entry.name===runtime))return failure('Select an existing runtime shown by Colab list_runtimes. No runtime was created.');
   if(signal.aborted)return failure('Colab workload cancelled before opening a session.');
   const sessionId='agentos-'+randomUUID(),session=runtime+'/sessions/'+sessionId,executionId=randomUUID();
   const creation={parent:runtime,sessionId},execution={session,executionId,code};
   let cleanup=true,result:CallToolResult;
   try{
    const opened=await retryOnce(()=>api.call('create_session',creation),signal);
    if(opened.name!==session||signal.aborted)throw new ColabFailure();
    const data=await retryOnce(()=>api.call('execute_code',execution,25_000),signal);
    const passed=data.session===session&&data.executionId===executionId&&!data.executionError&&!data.outputTruncated&&
     ["'AGENTOS_COLAB_OK'",'"AGENTOS_COLAB_OK"','AGENTOS_COLAB_OK'].includes(data.result as string);
    result=passed?success({workload:name,passed:true}):failure('Colab did not confirm success for the built-in workload.');
   }catch(error){result=failure(colabErrorText(error));}
   // Even if create timed out, it could have opened this random ID. Never act on a name returned by Google.
   try{await api.call('delete_session',{name:session});}catch{cleanup=false;}
   return cleanup?result:failure('Colab could not confirm cleanup of the connector-owned kernel. Inspect AgentOS-prefixed sessions on the selected runtime in Colab before retrying.');
  }));
 }
 return server;
}
