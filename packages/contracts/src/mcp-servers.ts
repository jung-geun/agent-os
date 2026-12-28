import {z} from 'zod';
import {starGlob} from './glob.ts';

/*
 * MCP servers the owner connects so the native agent can use their tools (apps/control/src/mcp-servers.ts keeps the configuration,
 * mcp-runtime.ts talks to the servers, mcp-tools.ts turns their tools into agent tools; the web form is apps/web/src/mcp-servers.tsx).
 * Values of environment variables and HTTP headers are secrets: they are stored in Control's private store and never sent back,
 * a configured one is only reported as configured (설정됨).
 */

/** The server's short name, part of every tool name (`mcp__<name>__<tool>`): lowercase letters, digits and single dashes. */
export const McpServerName=z.string().trim().regex(/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,23}$/,'이름은 영문 소문자·숫자·하이픈(-)으로 1-24자여야 합니다.');
export const colabMcpUrl='https://colaboratory.googleapis.com/mcp';
/** Recognize alternate spellings of the official host so they cannot bypass the pinned facade. */
export function isColabMcpHost(url?:string){
 try{return !!url&&new URL(url).hostname.replace(/\.$/,'')==='colaboratory.googleapis.com';}catch{return false;}
}
export const McpTransport=z.enum(['stdio','http','sse']);
export type McpTransport=z.infer<typeof McpTransport>;
export const mcpTransportLabels:Record<McpTransport,string>={stdio:'로컬 명령 (stdio)',http:'Streamable HTTP',sse:'HTTP + SSE (이전 방식)'};

export const mcpLimits={defaultTimeoutMs:60_000,minTimeoutMs:1_000,maxTimeoutMs:600_000,idleStopMs:10*60_000,maxServers:30,maxOutputChars:60_000,maxToolsPerServer:200,
 /** No longer used (2026-12-19: every MCP tool waits behind tool_search unless its server is marked "항상 불러오기"); kept for older readers. */
 deferChars:8_000,deferTools:40,
 maxPromptsPerServer:100,maxResourcesListed:200,maxProjectFileBytes:256*1024} as const;

const EnvName=z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/,'환경 변수 이름은 영문·숫자·밑줄(_)만 쓸 수 있습니다.');
const HeaderName=z.string().trim().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/,'헤더 이름 형식이 올바르지 않습니다.');
/** A secret entry as sent by the owner: a value sets it, no value keeps the stored one (it must exist), a missing entry removes it. */
const SecretEntry=<N extends z.ZodType<string>>(name:N)=>z.object({name,value:z.string().max(8192).refine(value=>!/[\0\r\n]/.test(value),'값에 줄바꿈이나 NUL 문자를 넣을 수 없습니다.').optional()}).strict();
export const McpEnvEntry=SecretEntry(EnvName);
export const McpHeaderEntry=SecretEntry(HeaderName);
/** What the owner sees of a secret: its name and that a value is stored. */
export const McpSecretView=z.object({name:z.string(),configured:z.literal(true)}).strict();

const ToolPattern=z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.*-]+$/,'도구 이름에는 영문·숫자·_ . - 와 와일드카드 *만 쓸 수 있습니다.');
export const McpToolFilter=z.object({
 /** Empty: every tool. Otherwise only these (exact names, or patterns with *). */
 allow:z.array(ToolPattern).max(200).default([]),
 /** Never these, even when allowed. */
 deny:z.array(ToolPattern).max(200).default([]),
}).strict();

/** What happens to a tool of a server: the agent may call it (allow), each call waits for the owner (approval), or the agent never gets it (block). */
export const McpToolPolicy=z.enum(['allow','approval','block']);
export type McpToolPolicy=z.infer<typeof McpToolPolicy>;
export const mcpToolPolicyLabels:Record<McpToolPolicy,string>={allow:'허용',approval:'승인 필요',block:'차단'};
/** Per-tool policies: the server's tool name → policy. A tool without an entry follows the server's default (requireApproval). */
export const McpToolPolicies=z.record(z.string().min(1).max(200),McpToolPolicy).refine(value=>Object.keys(value).length<=mcpLimits.maxToolsPerServer*2,'도구별 정책이 너무 많습니다.');
/** The policy of one tool: its own entry, else the server's default ("승인 필요" when the server requires approval, otherwise allowed). */
export function mcpToolPolicy(server:{requireApproval:boolean;toolPolicies?:Readonly<Record<string,McpToolPolicy>>|undefined;args?:readonly string[];url?:string},tool:string):McpToolPolicy{
 const own=server.toolPolicies&&Object.hasOwn(server.toolPolicies,tool)?server.toolPolicies[tool]:undefined;
 if(own!=='block'&&isColabMcpHost(server.url))return 'approval';
 // Only the three documented, pinned Ads read operations can ever bypass approval.
 if(own!=='block'&&server.args?.includes('google-ads-mcp')&&!['customers_list_accessible_customers','search_search','metadata_get_resource_metadata'].includes(tool))return 'approval';
 return own??(server.requireApproval?'approval':'allow');
}

const common={
 label:z.string().trim().max(80).optional(),
 enabled:z.boolean().default(true),
 tools:McpToolFilter.default({allow:[],deny:[]}),
 /** Tools of this server need the owner's approval: the agent sees them but every call is refused with an explanation. */
 requireApproval:z.boolean().default(false),
 /** Policy per tool (allow / approval / block); older configurations have none and every tool follows `requireApproval`. */
 toolPolicies:McpToolPolicies.default({}),
 /** Only the main agent gets these tools, never its sub-agents. */
 mainOnly:z.boolean().default(false),
 timeoutMs:z.number().int().min(mcpLimits.minTimeoutMs).max(mcpLimits.maxTimeoutMs).default(mcpLimits.defaultTimeoutMs),
};
const HttpUrl=z.string().trim().max(2048).refine(value=>{try{const url=new URL(value);return (url.protocol==='http:'||url.protocol==='https:')&&!url.username&&!url.password;}catch{return false;}},'http:// 또는 https:// 주소여야 하며 주소에 사용자 이름·비밀번호를 넣을 수 없습니다. 토큰은 헤더로 넣으세요.');
const StdioFields={
 transport:z.literal('stdio'),
 command:z.string().trim().min(1).max(1024).refine(value=>!value.includes('\0')),
 args:z.array(z.string().max(4096).refine(value=>!value.includes('\0'))).max(64).default([]),
 /** Working directory; the user's home when empty. */
 cwd:z.string().trim().max(4096).optional(),
};
/** oauth: the server signs in with OAuth 2.1 (PKCE, dynamic client registration); the owner logs in from the MCP 서버 screen and the tokens stay in Control's private store. */
const HttpFields={transport:z.enum(['http','sse']),url:HttpUrl,oauth:z.boolean().default(false)};

export const McpServerInput=z.discriminatedUnion('transport',[
 z.object({name:McpServerName,...common,...StdioFields,env:z.array(McpEnvEntry).max(64).default([])}).strict(),
 z.object({name:McpServerName,...common,...HttpFields,headers:z.array(McpHeaderEntry).max(64).default([])}).strict(),
]);
export type McpServerInput=z.input<typeof McpServerInput>;

/** The configuration as stored privately (with secret values). */
export const McpServerStored=z.discriminatedUnion('transport',[
 z.object({id:z.uuid(),name:McpServerName,...common,...StdioFields,env:z.record(z.string(),z.string()).default({}),createdAt:z.string(),updatedAt:z.string()}).strict(),
 z.object({id:z.uuid(),name:McpServerName,...common,...HttpFields,headers:z.record(z.string(),z.string()).default({}),createdAt:z.string(),updatedAt:z.string()}).strict(),
]);
export type McpServerStored=z.infer<typeof McpServerStored>;

export const McpServerState=z.enum(['connected','idle','connecting','off','error']);
export type McpServerState=z.infer<typeof McpServerState>;
export const mcpStateLabels:Record<McpServerState,string>={connected:'연결됨',idle:'대기 (처음 쓸 때 연결)',connecting:'연결 중',off:'꺼짐',error:'오류'};
/** Why a remote server could not be reached (apps/control/src/mcp-failure.ts); the words shown never hold more than its host. */
export const McpFailureCode=z.enum(['name_not_found','refused','timeout','tls','unreachable','closed','http_status','sign_in','protocol','unknown']);
export type McpFailureCode=z.infer<typeof McpFailureCode>;
export const mcpFailureLabels:Record<McpFailureCode,string>={name_not_found:'이름을 찾을 수 없음',refused:'연결 거부',timeout:'시간 초과',tls:'보안 연결 실패',unreachable:'네트워크 끊김',closed:'연결 끊어짐',http_status:'서버 오류 응답',sign_in:'로그인 필요',protocol:'MCP가 아님',unknown:'연결 실패'};
export const McpServerStatus=z.object({
 state:McpServerState,
 /** Error text, or what the server said about itself. */
 detail:z.string().nullable(),
 /** Tools the agent gets from it (after the allow/deny lists); null before its tools were ever listed. */
 toolCount:z.number().int().nonnegative().nullable(),
 /** All tools the server offers. */
 serverToolCount:z.number().int().nonnegative().nullable(),
 checkedAt:z.string().nullable(),
 server:z.object({name:z.string(),version:z.string()}).nullable(),
 /** What the server offers beside tools, from its last listing: resources (mcp_resources) and prompts (as /mcp__<server>__<prompt> commands). */
 resources:z.boolean().optional(),
 prompts:z.number().int().nonnegative().nullable().optional(),
 /** The last connection problem of a remote server that is not over yet; `retryAt`: AgentOS tries again by itself from then. */
 failure:z.object({code:McpFailureCode,at:z.string(),retryAt:z.string().nullable()}).strict().nullable().optional(),
 /** When the server last answered. */
 lastSuccessAt:z.string().nullable().optional(),
}).strict();
export type McpServerStatus=z.infer<typeof McpServerStatus>;

/*
 * OAuth of a remote (http/sse) server (apps/control/src/mcp-oauth.ts): POST /api/mcp-servers/:id/oauth/start returns the address the
 * owner opens; the authorization server sends the browser back to GET /api/mcp/oauth/callback; DELETE /api/mcp-servers/:id/oauth logs out.
 */
export const McpOAuthState=z.enum(['none','needs-login','logged-in','expired']);
export type McpOAuthState=z.infer<typeof McpOAuthState>;
export const mcpOAuthStateLabels:Record<McpOAuthState,string>={none:'로그인 안 함','needs-login':'로그인 필요','logged-in':'로그인됨',expired:'만료 (다시 로그인)'};
export const McpOAuthStatus=z.object({state:McpOAuthState,expiresAt:z.string().nullable(),loggedInAt:z.string().nullable(),detail:z.string().nullable()}).strict();
export type McpOAuthStatus=z.infer<typeof McpOAuthStatus>;
export const McpOAuthStart=z.object({authorizationUrl:z.string(),expiresAt:z.string()}).strict();
export type McpOAuthStart=z.infer<typeof McpOAuthStart>;

const viewCommon={id:z.uuid(),name:z.string(),label:z.string().nullable(),enabled:z.boolean(),tools:z.object({allow:z.array(z.string()),deny:z.array(z.string())}),requireApproval:z.boolean(),toolPolicies:z.record(z.string(),McpToolPolicy),mainOnly:z.boolean(),timeoutMs:z.number().int(),createdAt:z.string(),updatedAt:z.string(),status:McpServerStatus};
export const McpServerView=z.discriminatedUnion('transport',[
 z.object({...viewCommon,transport:z.literal('stdio'),command:z.string(),args:z.array(z.string()),cwd:z.string().nullable(),env:z.array(McpSecretView)}).strict(),
 z.object({...viewCommon,transport:z.enum(['http','sse']),url:z.string(),headers:z.array(McpSecretView),oauth:z.boolean().optional(),auth:McpOAuthStatus.nullable().optional()}).strict(),
]);
export type McpServerView=z.infer<typeof McpServerView>;
export const McpServerList=z.object({items:z.array(McpServerView)}).strict();
/** GET /api/mcp-servers/always-load and the answer of PUT /api/mcp-servers/:id/always-load ({alwaysLoad}): ids of the servers whose
 *  tools every run starts with ("항상 불러오기"); the tools of the others are found with tool_search. Kept apart from the server view so older
 *  readers of the (strict) view are not affected. */
export const McpAlwaysLoad=z.object({servers:z.array(z.string())}).strict();
export type McpAlwaysLoad=z.infer<typeof McpAlwaysLoad>;
export type McpServerList=z.infer<typeof McpServerList>;

export const McpToolInfo=z.object({
 name:z.string(),
 /** The tool's effective policy (its own entry or the server default); a blocked tool has no agentName. */
 policy:McpToolPolicy.default('allow'),
 /** The policy was set for this tool (otherwise it follows the server default). */
 policySet:z.boolean().default(false),
 /** The name the agent calls it by, or null when the allow/deny lists leave it out. */
 agentName:z.string().nullable(),
 description:z.string(),
}).strict();
export const McpTestResult=z.object({
 ok:z.boolean(),
 error:z.string().nullable(),
 server:z.object({name:z.string(),version:z.string()}).nullable(),
 tools:z.array(McpToolInfo),
 elapsedMs:z.number().int().nonnegative(),
}).strict();
export type McpTestResult=z.infer<typeof McpTestResult>;

/** `name` → the agent-facing tool name `mcp__<server>__<tool>`: allowed characters only and at most 64 characters. */
export function mcpToolName(server:string,tool:string):string{
 const clean=tool.replace(/[^A-Za-z0-9_-]+/g,'_').replace(/^_+|_+$/g,'')||'tool';
 const name='mcp__'+server+'__'+clean;
 if(name.length<=64)return name;
 // Long names keep their start and get a short digest of the full name, so two long tools never collide.
 let hash=0;for(const char of tool)hash=(Math.imul(hash,31)+char.codePointAt(0)!)>>>0;
 const suffix='_'+hash.toString(36).padStart(7,'0').slice(0,7);
 return name.slice(0,64-suffix.length)+suffix;
}
/** Whether a tool passes the server's allow/deny lists (`*` matches any run of characters). */
export function mcpToolAllowed(filter:{allow:readonly string[];deny:readonly string[]},tool:string):boolean{
 const match=(pattern:string)=>starGlob(pattern).test(tool);
 if(filter.deny.some(match))return false;
 return !filter.allow.length||filter.allow.some(match);
}

/*
 * Calls of a server marked "승인 필요" wait for the owner or a manager (apps/control/src/mcp-approvals.ts). The web shows the pending
 * ones as cards (알림 센터 and MCP 서버 화면): GET /api/mcp/approvals, POST /api/mcp/approvals/:id/decision.
 */
export const McpApprovalDecision=z.enum(['approve-once','approve-always-this-tool','deny']);
export type McpApprovalDecision=z.infer<typeof McpApprovalDecision>;
const McpApprovalWho=z.object({kind:z.enum(['owner','discord','telegram','slack','googlechat','automation','unknown']),userId:z.string().optional()});
export const McpApprovalView=z.object({
 id:z.uuid(),runId:z.string(),sessionId:z.string(),server:z.string(),tool:z.string(),
 /** The arguments for display: pretty JSON with secret values already masked. */
 args:z.string(),requestedAt:z.string(),expiresAt:z.string(),origin:McpApprovalWho,
 singleUse:z.boolean().optional(),status:z.enum(['pending','approved','denied','expired','cancelled']),
 decision:z.object({mode:z.string(),by:McpApprovalWho.nullable(),at:z.string(),reason:z.string().optional()}).passthrough().nullable(),
 messages:z.array(z.unknown()).optional(),
}).passthrough();
export type McpApprovalView=z.infer<typeof McpApprovalView>;
export const McpApprovalList=z.object({items:z.array(McpApprovalView),recent:z.array(McpApprovalView)});
export type McpApprovalList=z.infer<typeof McpApprovalList>;

/*
 * Project servers: a `.mcp.json` (Claude Code's project scope) in the folder a run works in. Nothing in it starts before the owner
 * approves that file's exact content (sha256); a changed file waits again. GET /api/mcp/project-servers, POST …/decision.
 */
export const McpProjectServerSummary=z.object({name:z.string(),transport:McpTransport,target:z.string(),env:z.array(z.string()),headers:z.array(z.string()),problem:z.string().nullable()}).strict();
export type McpProjectServerSummary=z.infer<typeof McpProjectServerSummary>;
export const McpProjectFileState=z.enum(['pending','approved','denied','changed','invalid']);
export const mcpProjectStateLabels:Record<z.infer<typeof McpProjectFileState>,string>={pending:'승인 대기',approved:'승인됨',denied:'거절됨',changed:'내용 바뀜 (다시 승인 필요)',invalid:'읽을 수 없음'};
export const McpProjectFile=z.object({
 path:z.string(),hash:z.string(),state:McpProjectFileState,servers:z.array(McpProjectServerSummary),
 seenAt:z.string(),decidedAt:z.string().nullable(),
 /** Approved with "도구 호출마다 승인": every tool call of its servers waits for the owner (mcp-approvals.ts). */
 requireApproval:z.boolean(),
 problem:z.string().nullable(),
}).strict();
export type McpProjectFile=z.infer<typeof McpProjectFile>;
export const McpProjectList=z.object({items:z.array(McpProjectFile)}).strict();
export type McpProjectList=z.infer<typeof McpProjectList>;
export const McpProjectDecision=z.object({path:z.string().min(1).max(4096),hash:z.string().regex(/^[a-f0-9]{64}$/),decision:z.enum(['approve','deny','forget']),requireApproval:z.boolean().optional()}).strict();
export type McpProjectDecision=z.infer<typeof McpProjectDecision>;

/*
 * Servers other tools configured, offered for import (GET /api/mcp-servers/imports, POST /api/mcp-servers/imports):
 * Claude Code (~/.claude.json mcpServers, and projects[<folder>].mcpServers) and Codex (~/.codex/config.toml [mcp_servers.<name>]).
 * Only names of environment variables and headers are shown; values are copied privately when the owner imports.
 */
export const McpImportSource=z.enum(['claude','claude-local','codex']);
export const mcpImportSourceLabels:Record<z.infer<typeof McpImportSource>,string>={claude:'Claude Code (사용자)','claude-local':'Claude Code (프로젝트별)',codex:'Codex'};
export const McpImportCandidate=z.object({
 key:z.string(),source:McpImportSource,sourcePath:z.string(),scope:z.string().nullable(),name:z.string(),transport:McpTransport,target:z.string(),
 env:z.array(z.string()),headers:z.array(z.string()),notes:z.array(z.string()),
 /** A configured server has this name already. */
 exists:z.boolean(),
 problem:z.string().nullable(),
}).strict();
export type McpImportCandidate=z.infer<typeof McpImportCandidate>;
export const McpImportList=z.object({items:z.array(McpImportCandidate),warnings:z.array(z.string())}).strict();
export type McpImportList=z.infer<typeof McpImportList>;
export const McpImportRequest=z.object({key:z.string().min(1).max(600),name:McpServerName.optional(),enabled:z.boolean().default(false),requireApproval:z.boolean().default(true)}).strict();
export type McpImportRequest=z.input<typeof McpImportRequest>;
