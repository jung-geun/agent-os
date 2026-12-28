import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {createServer,type IncomingMessage} from 'node:http';
import {join} from 'node:path';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema,ListToolsRequestSchema,isInitializeRequest,isJSONRPCRequest,type CallToolResult,type Tool} from '@modelcontextprotocol/sdk/types.js';

export interface AgyReplyTools {
 tools:Tool[];
 instructions?:string;
 call(name:string,args:Record<string,unknown>,signal:AbortSignal,timeToWrapUp:()=>number):Promise<CallToolResult>;
}

export const agyMcpServer='agentos';
const header='x-agentos-reply-token';
const maxBody=128*1024,maxRequests=512;

async function readBody(request:IncomingMessage):Promise<unknown>{
 const chunks:Buffer[]=[];let size=0;
 // Leave the socket open long enough to reject an over-size request.
 for await(const chunk of request.iterator({destroyOnReturn:false})){
  size+=chunk.length;
  if(size>maxBody)return undefined;
  chunks.push(chunk);
 }
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;}catch{return undefined;}
}

export async function attachAgyMcp(cwd:string,reply:AgyReplyTools,signal:AbortSignal,timeoutMs:number,timeToWrapUp:()=>number):Promise<{close:()=>Promise<void>}>{
 signal.throwIfAborted();
 const token=randomBytes(32),lifetime=new AbortController(),live=AbortSignal.any([signal,lifetime.signal]);
 const requests=new Set<string|number>(),pending=new Set<Promise<CallToolResult>>();
 let claimed=false,retired=false;
 const protocol=new Server({name:agyMcpServer,version:'1.0.0'},{capabilities:{tools:{}}});
 const transport=new StreamableHTTPServerTransport({sessionIdGenerator:randomUUID,enableJsonResponse:true,onsessionclosed:()=>{retired=true;lifetime.abort();}});
 protocol.setRequestHandler(ListToolsRequestSchema,()=>({tools:reply.tools}));
 protocol.setRequestHandler(CallToolRequestSchema,async ({params},extra)=>{
  const name=params.name,callSignal=AbortSignal.any([live,extra.signal]);
  if(!reply.tools.some(tool=>tool.name===name))return {isError:true,content:[{type:'text',text:'Tool not available in this reply.'}]};
  callSignal.throwIfAborted();
  const result=reply.call(name,params.arguments??{},callSignal,timeToWrapUp);
  pending.add(result);
  try{
   const outcome=await result;
   return timeToWrapUp()>0?outcome:{...outcome,content:[...outcome.content,{type:'text',text:'[AgentOS] 이 답변의 CLI 제한 시간이 가깝습니다. 지금 답변을 마무리하세요. 분리 실행이 허용된 하위 에이전트는 계속 일하며, 끝나면 AgentOS가 이 대화를 깨웁니다.'}]};
  }finally{pending.delete(result);}
 });
 const http=createServer({requestTimeout:10_000,headersTimeout:5_000},(request,response)=>{
  const reject=(status:number)=>response.writeHead(status,{'cache-control':'no-store','connection':'close'}).end();
  void (async()=>{
   if(live.aborted||retired)return reject(401);
   const address=http.address();
   if(request.url!=='/mcp'||request.socket.remoteAddress!=='127.0.0.1'||!address||typeof address==='string'||request.headers.host!==`127.0.0.1:${address.port}`||request.headers.origin!==undefined)return reject(403);
   const supplied=request.headers[header];
   if(typeof supplied!=='string'||!/^[0-9a-f]{64}$/.test(supplied)||!timingSafeEqual(token,Buffer.from(supplied,'hex')))return reject(401);
   const session=request.headers['mcp-session-id'];
   if(claimed&&(!transport.sessionId||session!==transport.sessionId))return reject(401);
   if(!claimed&&(session!==undefined||request.method!=='POST'))return reject(401);
   const body=request.method==='POST'?await readBody(request):undefined;
   if(live.aborted||retired)return reject(401);
   if(isInitializeRequest(body)){
    if(claimed)return reject(401);
    claimed=true;
   }else if(!claimed||!transport.sessionId||session!==transport.sessionId){
    // Older Streamable HTTP clients fall back to initialize when discovery is unsupported.
    return reject(400);
   }
   if(request.method==='POST'&&(!body||Array.isArray(body)))return reject(400);
   if(isJSONRPCRequest(body)){
    if(requests.has(body.id))return reject(409);
    if(requests.size>=maxRequests)return reject(429);
    requests.add(body.id);
   }
   response.setHeader('cache-control','no-store');
   await transport.handleRequest(request,response,body);
  })().catch(()=>{if(response.headersSent)response.destroy();else reject(500);});
 });
 let closing:Promise<void>|undefined;
 const abort=()=>{void close();};
 const close=()=>closing??=(async()=>{
  signal.removeEventListener('abort',abort);
  lifetime.abort();token.fill(0);
  const closed=new Promise<void>(resolve=>http.close(()=>resolve()));
  http.closeAllConnections();
  await Promise.allSettled([closed,protocol.close(),...pending]);
 })();
 try{
  await protocol.connect(transport);
  await new Promise<void>((resolve,reject)=>{
   http.once('error',reject);
   http.listen(0,'127.0.0.1',()=>{http.removeListener('error',reject);resolve();});
  });
  signal.throwIfAborted();
  signal.addEventListener('abort',abort,{once:true});
  const {port}=http.address() as {port:number};
  const agents=join(cwd,'.agents');
  await mkdir(agents,{mode:0o700});
  await writeFile(join(agents,'mcp_config.json'),JSON.stringify({mcpServers:{[agyMcpServer]:{
   serverUrl:`http://127.0.0.1:${port}/mcp`,headers:{[header]:token.toString('hex')},
   // Permission cards and ask_user can legitimately wait until the CLI's deadline.
   timeoutSeconds:Math.max(30,Math.ceil(timeoutMs/1000)+15),
  }}}),{mode:0o600,flag:'wx'});
  live.throwIfAborted();
  return {close};
 }catch(error){await close();throw error;}
}
