import {z} from 'zod';

/*
 * MCP servers the owner connects so the native agent can use their tools (apps/control/src/mcp-servers.ts keeps the configuration,
 * mcp-runtime.ts talks to the servers, mcp-tools.ts turns their tools into agent tools; the web form is apps/web/src/mcp-servers.tsx).
 * Values of environment variables and HTTP headers are secrets: they are stored in Control's private store and never sent back,
 * a configured one is only reported as configured (설정됨).
 */

/** The server's short name, part of every tool name (`mcp__<name>__<tool>`): lowercase letters, digits and single dashes. */
export const McpServerName=z.string().trim().regex(/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,23}$/,'이름은 영문 소문자·숫자·하이픈(-)으로 1-24자여야 합니다.');
export const McpTransport=z.enum(['stdio','http','sse']);
export type McpTransport=z.infer<typeof McpTransport>;
export const mcpTransportLabels:Record<McpTransport,string>={stdio:'로컬 명령 (stdio)',http:'Streamable HTTP',sse:'HTTP + SSE (이전 방식)'};

export const mcpLimits={defaultTimeoutMs:60_000,minTimeoutMs:1_000,maxTimeoutMs:600_000,idleStopMs:10*60_000,maxServers:30,maxOutputChars:60_000,maxToolsPerServer:200} as const;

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
export function mcpToolPolicy(server:{requireApproval:boolean;toolPolicies?:Readonly<Record<string,McpToolPolicy>>|undefined},tool:string):McpToolPolicy{
 const own=server.toolPolicies&&Object.hasOwn(server.toolPolicies,tool)?server.toolPolicies[tool]:undefined;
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
const HttpFields={transport:z.enum(['http','sse']),url:HttpUrl};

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
}).strict();
export type McpServerStatus=z.infer<typeof McpServerStatus>;

const viewCommon={id:z.uuid(),name:z.string(),label:z.string().nullable(),enabled:z.boolean(),tools:z.object({allow:z.array(z.string()),deny:z.array(z.string())}),requireApproval:z.boolean(),toolPolicies:z.record(z.string(),McpToolPolicy),mainOnly:z.boolean(),timeoutMs:z.number().int(),createdAt:z.string(),updatedAt:z.string(),status:McpServerStatus};
export const McpServerView=z.discriminatedUnion('transport',[
 z.object({...viewCommon,transport:z.literal('stdio'),command:z.string(),args:z.array(z.string()),cwd:z.string().nullable(),env:z.array(McpSecretView)}).strict(),
 z.object({...viewCommon,transport:z.enum(['http','sse']),url:z.string(),headers:z.array(McpSecretView)}).strict(),
]);
export type McpServerView=z.infer<typeof McpServerView>;
export const McpServerList=z.object({items:z.array(McpServerView)}).strict();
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
 const match=(pattern:string)=>new RegExp('^'+pattern.split('*').map(part=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$').test(tool);
 if(filter.deny.some(match))return false;
 return !filter.allow.length||filter.allow.some(match);
}

/*
 * Calls of a server marked "승인 필요" wait for the owner or a manager (apps/control/src/mcp-approvals.ts). The web shows the pending
 * ones as cards (알림 센터 and MCP 서버 화면): GET /api/mcp/approvals, POST /api/mcp/approvals/:id/decision.
 */
export const McpApprovalDecision=z.enum(['approve-once','approve-always-this-tool','deny']);
export type McpApprovalDecision=z.infer<typeof McpApprovalDecision>;
const McpApprovalWho=z.object({kind:z.enum(['owner','discord','telegram','slack','automation','unknown']),userId:z.string().optional()});
export const McpApprovalView=z.object({
 id:z.uuid(),runId:z.string(),sessionId:z.string(),server:z.string(),tool:z.string(),
 /** The arguments for display: pretty JSON with secret values already masked. */
 args:z.string(),requestedAt:z.string(),expiresAt:z.string(),origin:McpApprovalWho,
 status:z.enum(['pending','approved','denied','expired','cancelled']),
 decision:z.object({mode:z.string(),by:McpApprovalWho.nullable(),at:z.string(),reason:z.string().optional()}).passthrough().nullable(),
 messages:z.array(z.unknown()).optional(),
}).passthrough();
export type McpApprovalView=z.infer<typeof McpApprovalView>;
export const McpApprovalList=z.object({items:z.array(McpApprovalView),recent:z.array(McpApprovalView)});
export type McpApprovalList=z.infer<typeof McpApprovalList>;
