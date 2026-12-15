import {z} from 'zod';
import {McpToolPolicy} from './mcp-servers.ts';
import {NativeRole} from './native-agent.ts';

/*
 * The native agent's tools (도구·스킬 app → 도구, apps/control/src/agent-tools.ts). GET /api/tools lists every tool a new native
 * run gets, read from the real tool assembly of NativeAgentService (built-in tools per role, skill_read) and the MCP servers' last
 * known tool lists with their policies. The owner may switch individual built-in tools off (PUT /api/tools/disabled): they are taken
 * out of the tool list of every new native run, main and sub-agents alike. A few tools the run itself depends on cannot be switched off.
 */
export const AgentToolSource=z.enum(['builtin','skill','mcp']);
export type AgentToolSource=z.infer<typeof AgentToolSource>;
export const agentToolSourceLabels:Record<AgentToolSource,string>={builtin:'기본',skill:'스킬',mcp:'MCP'};
/**
 * Never switched off: ask_user is the only way a run can stop to ask the owner (agentos_settings needs it before any confirm:true
 * change, and channel questions end on it); todo_write carries the run's todo list that the checkpoint reminders and the chat's task
 * panel are built on.
 */
export const agentToolsProtected=['ask_user','todo_write'] as const;
export const agentToolNamePattern=/^[a-z][a-z0-9_]{0,63}$/;
export const agentToolLimits={maxDisabled:100} as const;

export const AgentToolInfo=z.object({
 name:z.string(),
 /** First sentence of the tool's description. */
 description:z.string(),
 source:AgentToolSource,
 /** Native roles whose runs get it (main agent, task and coding sub-agents). */
 roles:z.array(NativeRole),
 /** Switched off by the owner (built-in tools only). */
 disabled:z.boolean(),
 /** Cannot be switched off. */
 protected:z.boolean(),
 /** For an MCP tool: its server, the server's own tool name, its policy and whether the server is on. */
 mcp:z.object({serverId:z.string(),server:z.string(),tool:z.string(),policy:McpToolPolicy,serverEnabled:z.boolean(),mainOnly:z.boolean()}).nullable(),
}).strict();
export type AgentToolInfo=z.infer<typeof AgentToolInfo>;
export const AgentToolCatalog=z.object({
 items:z.array(AgentToolInfo),
 /** Built-in tool names the owner switched off (also names not installed right now). */
 disabled:z.array(z.string()),
 protected:z.array(z.string()),
 /** MCP servers whose tools were never listed (run 연결 테스트 to see them). */
 unlistedMcpServers:z.array(z.string()),
}).strict();
export type AgentToolCatalog=z.infer<typeof AgentToolCatalog>;
export const AgentToolsDisabledInput=z.object({disabled:z.array(z.string().regex(agentToolNamePattern)).max(agentToolLimits.maxDisabled)}).strict();
export type AgentToolsDisabledInput=z.infer<typeof AgentToolsDisabledInput>;
