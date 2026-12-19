import {z} from 'zod';
import {PermissionMode} from './permission-mode.ts';

/*
 * AgentOS as an MCP server for external agents (apps/control/src/mcp-agent.ts, docs/mcp-server.md): another agent system (Claude
 * Code, Codex, any MCP client) lists AgentOS conversations ("tasks"), gives them instructions and reads their answers now or later.
 *
 * Every client holds a token the owner issued in 설정 → 외부 에이전트(MCP) or with `agentos mcp token create`:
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
 allowedModes:z.array(McpMode).min(1).max(4).optional(),
 expiresInDays:z.number().int().min(1).max(mcpLimits.maxDays).nullable().default(90),
 rateLimitPerMinute:z.number().int().min(1).max(mcpLimits.maxPerMinute).optional(),
 maxConcurrent:z.number().int().min(1).max(mcpLimits.maxConcurrent).optional(),
}).strict();
export type McpClientCreate=z.input<typeof McpClientCreate>;
export const McpClientUpdate=z.object({
 name:z.string().trim().min(1).max(80).optional(),
 access:McpAccess.optional(),trust:McpTrust.optional(),
 allowedRoots:z.array(AbsolutePath).max(mcpLimits.maxRoots).nullable().optional(),
 allowedModes:z.array(McpMode).min(1).max(4).optional(),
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
 items:z.array(McpClientView),recent:z.array(McpAuditEntry),
 limits:z.object({maxActive:z.number(),maxWaitSec:z.number(),globalConcurrent:z.number()}).loose(),
}).strict();
export type McpStatus=z.infer<typeof McpStatus>;
export const mcpEndpointPath='/mcp/agent';

/** Task (conversation) states as the MCP tools report them. */
export const McpTaskState=z.enum(['idle','queued','running','waiting_for_answer','succeeded','failed','cancelled','interrupted']);
export type McpTaskState=z.infer<typeof McpTaskState>;

/** The ready-made connection examples (`agentos mcp connect`, the settings page). `token` may be a placeholder. */
export function mcpConnectExamples(url:string,token='<AOS_MCP_TOKEN>',env='AGENTOS_MCP_TOKEN'){
 return {
  claudeCode:`claude mcp add --transport http agentos ${url} --header "Authorization: Bearer ${token}"`,
  codex:`# ~/.codex/config.toml\n[mcp_servers.agentos]\nurl = "${url}"\nbearer_token_env_var = "${env}"\n# 셸에서: export ${env}=${token}`,
  json:JSON.stringify({mcpServers:{agentos:{type:'http',url,headers:{Authorization:`Bearer ${token}`}}}},null,2),
 };
}
