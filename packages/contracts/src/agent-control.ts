import {z} from 'zod';

/*
 * AgentOS tool grants of an existing local control connection (apps/control/src/standalone-control.ts). Moved here from the removed
 * host-runtime contracts: AgentOS no longer installs or connects host agents (OpenClaw/Hermes), but connections recorded earlier keep
 * working until the owner revokes them, so their stored capabilities must still parse.
 */

/** AgentOS tool grants for a LOCAL agent only. External (non-loopback) agents never receive any of these. agent:spawn and source:develop are OpenClaw-only.
 * ssh:use lists owner-approved SSH aliases and requests per-call owner-approved ssh_exec; agents:propose lists server-derived connection candidates and files owner-approved proposals.
 * memory:manage makes the connection the Main memory manager: read the whole wiki (except owner-private ontology), link pages to sub-agents, and promote or reject their proposals.
 * source:develop lets Main delegate AgentOS source edits to a Pi child on a read-only snapshot and propose its patch; only the owner approves and Control applies. */
export const AgentControlCapability = z.enum(['shell:read','shell:command','resources:read','screen:use','vm:use','browser:use','agent:spawn','ssh:use','agents:propose','memory:manage','source:develop']);
export type AgentControlCapability=z.infer<typeof AgentControlCapability>;
export const AgentControlInput=z.object({capabilities:z.array(AgentControlCapability).max(AgentControlCapability.options.length)}).strict();
export type AgentControlInput=z.infer<typeof AgentControlInput>;
