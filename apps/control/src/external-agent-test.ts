import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {ExternalAgentTestRequest,a2aCardPath,a2aEndpointPath,a2aProtocolVersion,externalAgentScopeLabels,externalAgentScopeSetting,mcpEndpointPath,type ExternalAgentTestResult,type ExternalAgentTestStep} from '@agent-os/contracts/mcp-agent';
import type {ExternalAgentAccess} from './external-agent-access.ts';
import type {McpClientService} from './mcp-agent.ts';
import {connectionFailure} from './mcp-failure.ts';

/*
 * The owner's connection test of an inbound connection (설정 → 외부 에이전트 연결, `agentos mcp test`, `agentos a2a test`): goes through
 * the same door as a client, over a real socket to an address this install has, and says at which step it stops. It only reads: without
 * a token from the owner it uses a read-only one that lives in memory for the test. The address is picked from the known ones by name,
 * never taken from the request.
 */
type Step=ExternalAgentTestStep;
const labels:Record<Step['id'],string>={enabled:'연결 켜짐',scope:'접속 범위',token:'토큰',card:'에이전트 카드',initialize:'초기화(initialize)',tools:'도구 목록'};
const timeoutMs=10_000;
const bearerHeader=(value:string)=>({authorization:'Bearer '+value});
const networkName={local:'이 Mac',tailnet:'tailnet',public:'공개 주소'} as const;

export class ExternalAgentTester {
 constructor(private readonly access:ExternalAgentAccess,private readonly options:{fetch?:typeof fetch}={}){}

 async run(clients:McpClientService,input:unknown):Promise<ExternalAgentTestResult>{
  const {token:given,via}=ExternalAgentTestRequest.parse(input??{}),kind=clients.kind;
  const order:Step['id'][]=kind==='mcp'?['enabled','scope','token','initialize','tools']:['enabled','scope','card','token','tools'];
  const names={...labels,...kind==='a2a'?{tools:'작업 목록(ListTasks)'}:{}};
  const steps:Step[]=[];
  const add=(id:Step['id'],state:Step['state'],detail:string)=>{steps.push({id,label:names[id],state,detail});};
  const origins=await this.access.origins();
  const origin=via==='local'?origins.local:via==='tailnet'?origins.tailnet:origins.public[0]??null;
  const url=origin?origin+(kind==='mcp'?mcpEndpointPath:a2aEndpointPath):null;
  const finish=(note='앞 단계에서 멈춰 확인하지 않았습니다.'):ExternalAgentTestResult=>{
   for(const id of order)if(!steps.some(step=>step.id===id))add(id,'skipped',note);
   return {ok:steps.every(step=>step.state==='ok'||step.state==='warning'),kind,url,steps};
  };
  if(!this.access.enabled(kind)){add('enabled','failed',clients.label+' 연결이 꺼져 있습니다. 이 화면의 스위치나 agentos '+kind+' enable로 켜세요.');return finish();}
  add('enabled','ok','켜져 있습니다.');
  const scope=externalAgentScopeLabels[this.access.scope(kind)];
  if(!this.access.allows(kind,via==='public'?'external':via)){add('scope','failed',networkName[via]+'에서 온 요청은 닫혀 있습니다 (지금: '+scope+'). '+externalAgentScopeSetting[kind]+'에서 여세요.');return finish();}
  if(!origin||!url){add('scope','failed',networkName[via]+' 주소가 없습니다. 설정 → 원격 접속을 확인하세요.');return finish();}
  add('scope','ok','지금 연결할 수 있는 곳: '+scope+'.');
  const probe=given?null:clients.probe();
  let bearer=probe?.token??'';
  if(given)bearer=given;
  try{
   return kind==='mcp'?await this.mcp(clients,url,bearer,!!given,add,finish):await this.a2a(clients,origin,url,bearer,!!given,add,finish);
  }finally{probe?.end();}
 }
 private reason(error:unknown,url:string){return connectionFailure(error,url)?.message??'요청을 처리하지 못했습니다.';}
 /** The token step's words: a given token was accepted, or the test's own; the latter also says when no client could connect yet. */
 private async tokenOk(clients:McpClientService,given:boolean,add:(id:Step['id'],state:Step['state'],detail:string)=>void){
  if(given)return add('token','ok','입력한 토큰이 통과했습니다.');
  const active=(await clients.status()).items.filter(item=>item.state==='active').length;
  if(active)add('token','ok','시험용 읽기 전용 토큰이 통과했습니다. 사용 중인 '+clients.label+' 토큰: '+active+'개.');
  else add('token','warning','인증은 정상이지만 발급한 '+clients.label+' 토큰이 없습니다. 클라이언트를 연결하려면 토큰을 발급하세요.');
 }
 private async refused(response:Response,fallback:string){
  const body=await response.json().catch(()=>null) as {error?:{message?:unknown}}|null;
  return typeof body?.error?.message==='string'?body.error.message.slice(0,400):fallback+' (HTTP '+response.status+')';
 }
 private async mcp(clients:McpClientService,url:string,token:string,given:boolean,add:(id:Step['id'],state:Step['state'],detail:string)=>void,finish:()=>ExternalAgentTestResult){
  const send=this.options.fetch??fetch,headers=bearerHeader(token);
  // The door by itself first: the SDK would only say that the connection failed.
  try{
   const response=await send(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),headers:{...headers,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:0,method:'ping'})});
   if([401,403,404,429].includes(response.status)){add('token','failed',await this.refused(response,'거절되었습니다'));return finish();}
   await response.body?.cancel().catch(()=>undefined);
  }catch(error){add('token','failed',this.reason(error,url));return finish();}
  await this.tokenOk(clients,given,add);
  const client=new Client({name:'agentos-connection-test',version:'1'});
  try{
   try{await client.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers},...this.options.fetch?{fetch:this.options.fetch}:{}}),{timeout:timeoutMs});}
   catch(error){add('initialize','failed',this.reason(error,url));return finish();}
   add('initialize','ok','서버 '+(client.getServerVersion()?.name??'agentos')+'가 응답했습니다.');
   try{const {tools}=await client.listTools(undefined,{timeout:timeoutMs});add('tools',tools.length?'ok':'failed','도구 '+tools.length+'개'+(given?'':' (읽기 전용 토큰에 보이는 것)'));}
   catch(error){add('tools','failed',this.reason(error,url));}
   return finish();
  }finally{await client.close().catch(()=>undefined);}
 }
 private async a2a(clients:McpClientService,origin:string,url:string,token:string,given:boolean,add:(id:Step['id'],state:Step['state'],detail:string)=>void,finish:()=>ExternalAgentTestResult){
  const send=this.options.fetch??fetch;
  try{
   const response=await send(origin+a2aCardPath,{redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
   if(!response.ok){add('card','failed',await this.refused(response,'에이전트 카드를 받지 못했습니다'));return finish();}
   const card=await response.json() as {supportedInterfaces?:{url?:unknown;protocolVersion?:unknown}[]},entry=card.supportedInterfaces?.[0];
   if(typeof entry?.url!=='string'){add('card','failed','이 주소가 A2A 에이전트 카드가 아닌 것을 돌려줍니다. 프록시가 경로를 바꾸는지 확인하세요.');return finish();}
   add('card',entry.url===url?'ok':'warning',entry.url===url?'A2A '+String(entry.protocolVersion)+' 카드를 받았습니다.':'카드가 다른 주소를 안내합니다: '+entry.url);
  }catch(error){add('card','failed',this.reason(error,url));return finish();}
  let passed=false;
  try{
   const response=await send(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),headers:{...bearerHeader(token),'content-type':'application/json','a2a-version':a2aProtocolVersion},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'ListTasks',params:{pageSize:1}})});
   if(!response.ok){add('token','failed',await this.refused(response,'거절되었습니다'));return finish();}
   await this.tokenOk(clients,given,add);
   passed=true;
   const body=await response.json() as {result?:{totalSize?:unknown}};
   if(typeof body.result?.totalSize==='number')add('tools','ok','응답했습니다. 이 토큰의 작업: '+body.result.totalSize+'개');
   else add('tools','failed','작업 목록을 받지 못했습니다.');
  }catch(error){add(passed?'tools':'token','failed',this.reason(error,url));}
  return finish();
 }
}
