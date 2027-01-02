import {z} from 'zod';
import {PermissionMode} from './permission-mode.ts';

/*
 * AgentOS as an MCP server for external agents (apps/control/src/mcp-agent.ts, docs/mcp-server.md): another agent system (Claude
 * Code, Codex, any MCP client) lists AgentOS conversations ("tasks"), gives them instructions and reads their answers now or later.
 *
 * Every client holds a token the owner issued in 설정 → 외부 에이전트 연결 or with `agentos mcp token create`:
 * `aos_mcp_<id>_<secret>`, a 12-character public id and a 43-character secret; only a salted SHA-256 is stored (private/mcp-clients.json).
 *  - access `read`  (scope `agent:read`): list tasks and read their status, events, answers and questions.
 *  - access `agent` (scope `agent`):      also create tasks, send instructions, cancel and answer questions.
 *  - trust `standard` (default): the client's instructions are untrusted input; risky tool calls ask the owner with a confirmation
 *    card (default mode acceptEdits), and the client cannot approve a card itself.
 *  - trust `trusted`: the owner trusts it like their own requests for ordinary work: it may choose auto mode and approve cards of its
 *    own tasks. Owner-only tools (AgentOS settings, updates, remote VMs, remote agents) stay closed to every MCP client.
 */
export const mcpTokenPrefix='aos_mcp_';
export const mcpTokenPattern=/^aos_mcp_([A-Za-z0-9_-]{12})_([A-Za-z0-9_-]{43})$/;
export const McpAccess=z.enum(['read','agent']);
export type McpAccess=z.infer<typeof McpAccess>;
export const McpTrust=z.enum(['standard','trusted']);
export type McpTrust=z.infer<typeof McpTrust>;
/** The OAuth-style scope string a token's access stands for (shown to the owner and in tool errors). */
export const mcpScopeOf=(access:McpAccess)=>access==='agent'?'agent':'agent:read';
export const mcpLimits={maxActive:30,maxStored:100,defaultPerMinute:60,maxPerMinute:600,maxDays:3650,defaultConcurrent:2,maxConcurrent:10,globalConcurrent:8,maxRoots:20,
 /** wait:true holds the tool call at most this long (seconds); longer work is checked later with agentos_task_result. */
 maxWaitSec:600,defaultWaitSec:120,maxBody:1_048_576,auditKept:200,eventsPage:200} as const;
/** Modes an MCP client may ever choose (full applies only to the owner's and a manager's runs, so it is never offered). */
export const McpMode=PermissionMode.exclude(['full']);
export type McpMode=z.infer<typeof McpMode>;
/** The modes a client may choose when the owner did not list them: a standard client never runs without the owner's cards for commands. */
export const mcpDefaultModes:Record<McpTrust,McpMode[]>={standard:['acceptEdits','manual','plan'],trusted:['auto','acceptEdits','manual','plan']};
const AbsolutePath=z.string().trim().min(1).max(4096).refine(value=>value.startsWith('/'),{message:'절대 경로여야 합니다.'});

export const McpClientCreate=z.object({
 name:z.string().trim().min(1).max(80),
 access:McpAccess.default('agent'),
 trust:McpTrust.default('standard'),
 /** Working folders the client may name as `cwd` (and their subfolders); null or absent: any folder. */
 allowedRoots:z.array(AbsolutePath).max(mcpLimits.maxRoots).nullable().optional(),
 /** Permission modes the client may choose for its tasks; the first is its default. Absent: mcpDefaultModes[trust]. */
 allowedModes:z.array(McpMode).min(1).max(McpMode.options.length).optional(),
 expiresInDays:z.number().int().min(1).max(mcpLimits.maxDays).nullable().default(90),
 rateLimitPerMinute:z.number().int().min(1).max(mcpLimits.maxPerMinute).optional(),
 maxConcurrent:z.number().int().min(1).max(mcpLimits.maxConcurrent).optional(),
}).strict();
export type McpClientCreate=z.input<typeof McpClientCreate>;
export const McpClientUpdate=z.object({
 name:z.string().trim().min(1).max(80).optional(),
 access:McpAccess.optional(),trust:McpTrust.optional(),
 allowedRoots:z.array(AbsolutePath).max(mcpLimits.maxRoots).nullable().optional(),
 allowedModes:z.array(McpMode).min(1).max(McpMode.options.length).optional(),
 rateLimitPerMinute:z.number().int().min(1).max(mcpLimits.maxPerMinute).optional(),
 maxConcurrent:z.number().int().min(1).max(mcpLimits.maxConcurrent).optional(),
}).strict();
export const McpClientView=z.object({
 id:z.string(),name:z.string(),access:McpAccess,scope:z.string(),trust:McpTrust,
 /** `aos_mcp_<id>`: enough to recognise the token, never its secret. */
 prefix:z.string(),
 allowedRoots:z.array(z.string()).nullable(),allowedModes:z.array(McpMode),
 rateLimitPerMinute:z.number().int(),maxConcurrent:z.number().int(),
 createdAt:z.string(),expiresAt:z.string().nullable(),revokedAt:z.string().nullable(),lastUsedAt:z.string().nullable(),
 state:z.enum(['active','expired','revoked']),
 /** Tasks (conversations) this client created. */
 tasks:z.number().int().nonnegative(),
}).strict();
export type McpClientView=z.infer<typeof McpClientView>;
export const McpClientCreated=z.object({token:z.string(),item:McpClientView}).strict();
export type McpClientCreated=z.infer<typeof McpClientCreated>;
/** One MCP call as the owner's 최근 요청 list shows it (also journaled as `mcp_agent.call` in the audit events). */
export const McpAuditEntry=z.object({
 at:z.string(),clientId:z.string(),clientName:z.string(),
 /** A tool name, `resources/read`, `prompts/get`, or `auth` for a refused request. */
 tool:z.string(),taskId:z.string().nullable(),runId:z.string().nullable(),ok:z.boolean(),code:z.string().nullable(),
}).strict();
export type McpAuditEntry=z.infer<typeof McpAuditEntry>;
export const McpSettings=z.object({enabled:z.boolean()}).strict();
export type McpSettings=z.infer<typeof McpSettings>;
export const McpStatus=z.object({
 enabled:z.boolean(),
 /** The path of the MCP endpoint on Control (`/mcp/agent`); the web page puts the origin in front. */
 path:z.string(),
 /** Running configured public endpoint, not a pending origin change. */
 items:z.array(McpClientView),recent:z.array(McpAuditEntry),
 limits:z.object({maxActive:z.number(),maxWaitSec:z.number(),globalConcurrent:z.number()}).loose(),
 /** Network scope and addresses (absent from a Control older than the separate scopes). */
 connection:z.lazy(()=>ExternalAgentConnection).optional(),
 /** MCP only: OAuth sign-in (setting `mcp.taskOAuth`). `forced`: AGENTOS_MCP_AGENT_OAUTH=1. `url` is the one address OAuth accepts. */
 oauth:z.object({enabled:z.boolean(),forced:z.boolean(),url:z.string()}).strict().optional(),
}).strict();
export type McpStatus=z.infer<typeof McpStatus>;
export const mcpEndpointPath='/mcp/agent';
/** RFC 9728 metadata of the MCP endpoint (which header carries the token); follows the MCP connection's switch and scope. */
export const mcpResourceMetadataPath='/.well-known/oauth-protected-resource'+mcpEndpointPath;

/*
 * Inbound connections of external agents (apps/control/src/external-agent-access.ts, docs/mcp-server.md). MCP and A2A are two separate
 * connections: each has its own switch, its own network scope and its own tokens, and neither follows the API tokens' exposure
 * switches. Both start switched off and closed to everything but this Mac.
 */
export const ExternalAgentKind=z.enum(['mcp','a2a']);
export type ExternalAgentKind=z.infer<typeof ExternalAgentKind>;
/**
 * Who may connect besides this Mac. `external` (proxies but not the tailnet) only exists for an install whose old API setting was
 * exactly that when the MCP scope was split off; the settings offer the other three.
 */
export const ExternalAgentScope=z.enum(['local','tailnet','public','external']);
export type ExternalAgentScope=z.infer<typeof ExternalAgentScope>;
export const externalAgentScopeLabels:Record<ExternalAgentScope,string>={local:'이 Mac만',tailnet:'이 Mac + tailnet',public:'이 Mac + tailnet + 공개 주소(인터넷·LAN 프록시)',external:'이 Mac + 공개 주소 (tailnet 제외)'};
/** The owner's settings, by the name every refusal and screen uses. */
export const externalAgentScopeSetting:Record<ExternalAgentKind,string>={mcp:'설정 → 외부 에이전트 연결 → MCP 접속 범위',a2a:'설정 → 외부 에이전트 연결 → A2A 접속 범위'};
export const scopeOpens=(scope:ExternalAgentScope)=>({tailnet:scope==='tailnet'||scope==='public',external:scope==='public'||scope==='external'});
export const ExternalAgentScopeChange=z.object({scope:ExternalAgentScope.exclude(['external']),confirm:z.boolean().optional()}).strict();
export const ExternalAgentNetwork=z.object({
 network:z.enum(['local','tailnet','public']),
 /** Requests from there are answered now (the connection is on and its scope includes the network). */
 allowed:z.boolean(),
 /** The exact address a client there uses; null when this install has none (note says why). */
 url:z.string().nullable(),
 cardUrl:z.string().nullable(),
 note:z.string().nullable(),
}).strict();
export type ExternalAgentNetwork=z.infer<typeof ExternalAgentNetwork>;
export const ExternalAgentConnection=z.object({
 kind:ExternalAgentKind,scope:ExternalAgentScope,networks:z.array(ExternalAgentNetwork),
 /** Set while the MCP scope is the one taken over, once, from the API tokens' setting at the upgrade (cleared when the owner picks one). */
 migrated:z.object({at:z.string(),scope:ExternalAgentScope}).nullable(),
}).strict();
export type ExternalAgentConnection=z.infer<typeof ExternalAgentConnection>;
export const a2aTokenPrefix='aos_a2a_';
export const a2aTokenPattern=/^aos_a2a_([A-Za-z0-9_-]{12})_([A-Za-z0-9_-]{43})$/;
export const a2aEndpointPath='/a2a',a2aCardPath='/.well-known/agent-card.json',a2aProtocolVersion='1.0';

/** The owner's connection test: what was checked, in order; after a failed step the rest is `skipped`. */
export const ExternalAgentTestRequest=z.object({
 /** A token to check; without one a read-only token that lives only for the test is used. */
 token:z.string().trim().min(1).max(200).optional(),
 via:z.enum(['local','tailnet','public']).default('local'),
}).strict();
export const ExternalAgentTestStep=z.object({id:z.enum(['enabled','scope','token','card','initialize','tools']),label:z.string(),state:z.enum(['ok','warning','failed','skipped']),detail:z.string()}).strict();
export type ExternalAgentTestStep=z.infer<typeof ExternalAgentTestStep>;
export const ExternalAgentTestResult=z.object({ok:z.boolean(),kind:ExternalAgentKind,url:z.string().nullable(),steps:z.array(ExternalAgentTestStep)}).strict();
export type ExternalAgentTestResult=z.infer<typeof ExternalAgentTestResult>;


/** Task (conversation) states as the MCP tools report them. */
export const McpTaskState=z.enum(['idle','queued','running','waiting_for_answer','succeeded','failed','cancelled','interrupted']);
export type McpTaskState=z.infer<typeof McpTaskState>;

export const mcpDefaultEnv='AGENTOS_MCP_TOKEN';
export const mcpEnvHint='bearer_token_env_var에는 환경 변수 이름만 넣으세요 (예: AGENTOS_MCP_TOKEN). NAME=값, $NAME 또는 토큰 값 자체가 아닙니다.';
export const mcpProxyHint='Cloudflare 1010이 의심되면 Ray ID로 보안 이벤트를 확인하세요. 사이트 관리자가 차단 규칙을 확인한 뒤, 필요한 경우 이 호스트의 정확한 /mcp/agent 경로에만 Browser Integrity Check 예외를 적용하세요. 다른 보안 규칙과 MCP 인증은 유지하세요.';
export const mcpEnvNameOk=(name:string)=>/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)&&!name.toLowerCase().startsWith(mcpTokenPrefix);
export const mcpResponseHeader='x-agentos-mcp';

/** Accept HTTP only on loopback; never accept URL-embedded credentials or secrets. */
export function mcpConnectionUrl(input:string,setup=false):URL{
 let url:URL;
 try{url=new URL(input);}catch{throw new Error('올바른 MCP URL을 입력하세요.');}
 if(url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))
  throw new Error('MCP 주소는 HTTPS 또는 이 컴퓨터의 루프백 HTTP만 가능합니다. URL에 인증 정보, 쿼리, 프래그먼트를 넣지 마세요.');
 if(setup&&url.pathname==='/')url.pathname=mcpEndpointPath;
 return url;
}

/** Shell-safe command for the terminal running the actual client. */
export function mcpCheckCommand(url:string,env=mcpDefaultEnv):string{
 if(!mcpEnvNameOk(env))throw new Error(mcpEnvHint);
 return `agentos mcp check --url '${url.replaceAll("'", "'\\''")}' --env ${env}`;
}

/** Examples never contain an issued token. Claude Code expands ${VAR} in .mcp.json headers. */
export function mcpConnectExamples(url:string,env=mcpDefaultEnv){
 if(!mcpEnvNameOk(env))throw new Error(mcpEnvHint);
 const config=(bearer:string)=>JSON.stringify({mcpServers:{agentos:{type:'http',url,headers:{Authorization:`Bearer ${bearer}`}}}},null,2);
 return {
  claudeCode:config('${'+env+'}'),
  codex:`[mcp_servers.agentos]\nurl = ${JSON.stringify(url)}\nbearer_token_env_var = ${JSON.stringify(env)}`,
  json:config('<AOS_MCP_TOKEN>'),
 };
}

/** How each client signs in with OAuth (docs/mcp-server.md). No token appears anywhere: the client gets its own after the owner approves. */
export function mcpOAuthExamples(url:string):{client:string;note:string;text:string}[]{
 const quoted="'"+url.replaceAll("'","'\\''")+"'";
 return [
  {client:'Claude Code',note:'추가한 뒤 로그인합니다(대화형 세션의 /mcp에서도 됩니다). 기본은 읽기 전용입니다.',text:`claude mcp add --transport http agentos-tasks ${quoted}\nclaude mcp login agentos-tasks`},
  {client:'Codex CLI',note:'~/.codex/config.toml에 추가한 뒤 로그인합니다. 작업도 맡기려면 scopes = ["agent", "agent:read"].',text:`[mcp_servers.agentos_tasks]\nurl = ${JSON.stringify(url)}\nscopes = ["agent:read"]\n\n# 터미널에서\ncodex mcp login agentos_tasks`},
  {client:'oh-my-pi (omp)',note:'~/.omp/agent/mcp.json에 병합한 뒤 OMP 대화에서 /mcp reauth agentos-tasks.',text:JSON.stringify({mcpServers:{'agentos-tasks':{type:'http',url,oauth:{scope:'agent:read'}}}},null,2)},
  {client:'그 밖의 MCP 클라이언트',note:'Streamable HTTP 주소만 넣고 Authorization 헤더는 빼세요. 동적 등록, PKCE(S256), 루프백 콜백을 지원해야 합니다.',text:url},
 ];
}

export interface McpConnectionResult {code:string;hint:string;status?:number}
const checkResult=(code:string,hint:string,status?:number):McpConnectionResult=>({code,hint,...status===undefined?{}:{status}});
const refusalHints=new Map<string,string>(Object.entries({
 missing_token:'MCP 클라이언트 토큰이 전달되지 않았습니다. 클라이언트의 환경 변수와 프록시의 인증 헤더 전달을 확인하세요.',
 invalid_token:'토큰이 올바르지 않습니다. /mcp/agent용 클라이언트 토큰인지 확인하세요.',
 expired_token:'만료된 토큰입니다. 새 MCP 클라이언트 토큰을 발급하세요.',
 revoked_token:'폐기된 토큰입니다. 새 MCP 클라이언트 토큰을 발급하세요.',
 network_not_allowed:'이 네트워크에서의 접속이 거부됐습니다. 설정 → 외부 에이전트 연결 → MCP 접속 범위를 확인하세요.',
 host_not_allowed:'설정 → 원격 접속의 실행 중인 주소와 프록시의 Host 전달을 확인하세요.',
 origin_not_allowed:'같은 주소에서 검사하거나 Origin을 보내지 않는 네이티브 MCP 클라이언트를 쓰세요.',
 agent_forbidden_account_scope:'에이전트 자격 증명이 아닌 MCP 클라이언트 토큰을 쓰세요.',
 insufficient_scope:'요청에 필요한 MCP 토큰 범위가 없습니다.',
 mcp_disabled:'설정 → 외부 에이전트(MCP)에서 연결을 켜세요.',
 forbidden:'이 자격 증명은 MCP 경로를 쓸 수 없습니다. MCP 클라이언트 토큰을 쓰세요.',
 unauthorized:'인증이 거부됐습니다. MCP 클라이언트 토큰을 확인하세요.',
}));
/** POST initialize only; no agent work, cookies, redirects or raw proxy content in the output. */
export async function checkMcpConnection(url:URL,token?:string,fetcher:typeof fetch=fetch):Promise<McpConnectionResult>{
 if(url.pathname!==mcpEndpointPath)return checkResult('wrong_path','외부 에이전트의 주소는 /mcp/agent입니다. /mcp는 별도의 지식 MCP입니다.');
 try{
  const response=await fetcher(url,{method:'POST',redirect:'manual',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(8000),headers:{
   'content-type':'application/json',accept:'application/json, text/event-stream',...token?{authorization:'Bearer '+token}:{},
  },body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'agentos-connection-check',version:'1'}}})});
  const {status}=response;
  const type=response.headers.get('content-type')??'';
  const marked=response.headers.get(mcpResponseHeader)==='agent';
  const reader=response.body?.getReader();
  try{
   if((response.ok||marked)&&reader&&/^(application\/json|text\/event-stream)\b/i.test(type)){
    let text='';const decoder=new TextDecoder();
    const parse=(data:string):McpConnectionResult|undefined=>{
     let payload;try{payload=JSON.parse(data);}catch{return;}
     if(response.ok&&payload?.id===1&&payload.result?.serverInfo?.name==='agentos'&&typeof payload.result.protocolVersion==='string')return checkResult('connected','AgentOS MCP 초기화에 성공했습니다.',status);
     const code=payload?.error?.code;
     const hint=refusalHints.get(code);
     if(marked&&hint){
      const network=payload.error.network;
      return checkResult(code,code==='missing_token'&&!token?'AgentOS MCP에 도달했습니다. 토큰 없이 확인했으므로 인증은 아직 확인하지 않았습니다.':code==='network_not_allowed'&&(network==='tailnet'||network==='external')?network+' · '+hint:hint,status);
     }
    };
    while(text.length<16384){
     const {value,done}=await reader.read();
     if(value)text+=decoder.decode(value.subarray(0,16384-text.length),{stream:true});
     if(type.startsWith('text/event-stream')){
      const events=text.replace(/\r\n/g,'\n').split('\n\n');
      for(const event of events.slice(0,-1)){const result=parse(event.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n'));if(result)return result;}
     }else if(done){const result=parse(text);if(result)return result;}
     if(done)break;
    }
   }
   if(status===403&&!marked){
    const cf=response.headers.has('cf-ray')||response.headers.has('cf-mitigated')||response.headers.get('server')?.toLowerCase()==='cloudflare';
    return checkResult(cf?'possible_cloudflare_block':'unidentified_403',cf?'AgentOS 표시가 없는 HTTP 403이며 Cloudflare 헤더가 있습니다. '+mcpProxyHint:'AgentOS 표시가 없는 HTTP 403입니다. 프록시 차단 또는 이전 버전의 응답인지 확인하세요.',status);
   }
   if(status===401)return checkResult('unidentified_401','AgentOS MCP 인증 응답을 확인하지 못했습니다. 프록시 인증과 AgentOS 버전을 확인하세요.',status);
   if(status===404)return checkResult('not_found','이 주소에 MCP가 없습니다. /mcp/agent 경로, 프록시 전달 설정과 MCP 켜짐 상태를 확인하세요.',status);
   if(response.type==='opaqueredirect'||status>=300&&status<400)return checkResult('redirect','리디렉션을 따라가지 않았습니다. 최종 HTTPS /mcp/agent 주소를 직접 입력하세요.',status);
   return checkResult('unexpected_response','MCP 초기화 응답이 아닙니다. 주소와 프록시 설정을 확인하세요.',status);
  }finally{void reader?.cancel().catch(()=>{});}
 }catch{return checkResult('connection_failed','MCP 응답을 받지 못했습니다. DNS, TLS, 네트워크 또는 응답 시간 초과를 확인하세요.');}
}

/** An A2A client's connection details: the card, the endpoint and a first request. */
export function a2aConnectExamples(origin:string,token='<AOS_A2A_TOKEN>'){
 const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'SendMessage',params:{message:{messageId:'unique-id-1',role:'ROLE_USER',parts:[{text:'README를 요약해 줘'}]},configuration:{returnImmediately:true}}});
 return {
  card:origin+a2aCardPath,endpoint:origin+a2aEndpointPath,
  curl:`curl -s ${origin+a2aEndpointPath} -H "Authorization: Bearer ${token}" -H "A2A-Version: ${a2aProtocolVersion}" -H "Content-Type: application/json" -d '${body}'`,
 };
}
