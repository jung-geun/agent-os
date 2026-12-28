import {z} from 'zod';
import {NativeStatusbarChannel} from './native-statusbar.ts';

/**
 * The agent chat's 대시보드 screen (GET /api/native-agent/dashboard, owner only, never for the agent): what the status bar does not
 * carry: what each running conversation or child agent is doing right now, how many runs ended today (and failed), conversations
 * waiting for an answer (`ask_user`), the newest errors, and activity per channel. MCP approvals and upgrades waiting are read by
 * the web from their own endpoints. `recent` (runs that ended lately) lets the browser notify about new endings.
 */
const count=z.number().int().nonnegative();
const id=z.string().min(1).max(64);
export const NativeDashboardQuery=z.object({tzOffset:z.coerce.number().int().min(-840).max(840).default(0),page:z.coerce.number().int().min(0).max(100_000).optional()});

export const NativeDashboardWork=z.object({
 sessionId:id,runId:id,parentSessionId:id.nullable(),role:z.enum(['main','coding','task']),title:z.string().max(200),channel:NativeStatusbarChannel,
 state:z.enum(['running','queued']),startedAt:z.string().nullable(),createdAt:z.string(),
 /** The newest step (tool call or answer) as one short line; null before the first. */
 doing:z.string().max(200).nullable(),
 activity:z.object({model:z.string().nullable(),effort:z.string().nullable(),account:z.string().nullable(),otherModels:count,turns:count,tokens:count,tools:z.array(z.string()),waitingFor:z.string().nullable()}).optional(),
}).strict();
export type NativeDashboardWork=z.infer<typeof NativeDashboardWork>;
export const NativeDashboardQuestion=z.object({sessionId:id,runId:id,title:z.string().max(200),channel:NativeStatusbarChannel,question:z.string().max(400),at:z.string()}).strict();
export type NativeDashboardQuestion=z.infer<typeof NativeDashboardQuestion>;
export const NativeDashboardError=z.object({
 sessionId:id,runId:id,role:z.enum(['main','coding','task']),title:z.string().max(200),channel:NativeStatusbarChannel,state:z.enum(['failed','interrupted']),message:z.string().max(300),at:z.string(),
}).strict();
export type NativeDashboardError=z.infer<typeof NativeDashboardError>;
export const NativeDashboardEnded=z.object({runId:id,sessionId:id,title:z.string().max(200),channel:NativeStatusbarChannel,state:z.enum(['succeeded','failed','cancelled','interrupted']),at:z.string()}).strict();
export type NativeDashboardEnded=z.infer<typeof NativeDashboardEnded>;
export const NativeDashboardChannel=z.object({active:count,finished:count,failed:count,lastAt:z.string().nullable()}).strict();
export type NativeDashboardChannel=z.infer<typeof NativeDashboardChannel>;

export const NativeDashboard=z.object({
 generatedAt:z.string(),since:z.string(),
 running:z.object({sessions:z.array(NativeDashboardWork).max(20),subagents:z.array(NativeDashboardWork).max(20),hasMore:z.boolean().optional()}).strict(),
 /** As NativeStatusbar.background, only for a client that asked (the macOS app's menu bar icon). */
 background:count.optional(),
 /** Main runs that ended since local midnight. */
 /** The last 24 hours (from `since`); the name stays for tabs that were open during an update. */
 today:z.object({finished:count,failed:count}).strict(),
 questions:z.array(NativeDashboardQuestion).max(20),
 errors:z.array(NativeDashboardError).max(5),
 recent:z.array(NativeDashboardEnded).max(30),
 channels:z.object({web:NativeDashboardChannel,discord:NativeDashboardChannel,telegram:NativeDashboardChannel,slack:NativeDashboardChannel,googlechat:NativeDashboardChannel.default({active:0,finished:0,failed:0,lastAt:null})}).strict(),
}).strict();
export type NativeDashboard=z.infer<typeof NativeDashboard>;

/** A browser notification worth showing: what happened and which conversation it opens. */
export interface DashboardNotice {key:string;kind:'finished'|'failed'|'question'|'approval'|'upgrade';title:string;body:string;sessionId:string|null}
/** Runs that ended in the last 30 minutes are `recent`; older ones are never announced. */
export const dashboardRecentMs=30*60_000;

/** 24h is the last 24 hours up to now; 7d and 30d are calendar days including today. */
export const DashboardUsagePeriod=z.enum(['24h','7d','30d']);
export type DashboardUsagePeriod=z.infer<typeof DashboardUsagePeriod>;
export const DashboardUsageQuery=NativeDashboardQuery.extend({// `today` is what CLIs and open tabs before 0.1.59 send.
 period:z.preprocess(value=>value==='today'?'24h':value,DashboardUsagePeriod.default('24h')),provider:z.string().max(256).optional(),model:z.string().max(600).optional(),tool:z.string().max(256).optional()});
export const UsageRow=z.object({key:z.string(),label:z.string(),requests:count,success:count,failure:count,refused:count,input:count,cached:count,output:count,tokens:count,averageMs:count.nullable(),p95Ms:count.nullable(),cost:z.number().nonnegative().nullable(),reasons:z.array(z.object({reason:z.string(),count}))});
export type UsageRow=z.infer<typeof UsageRow>;
export const DashboardUsage=z.object({period:DashboardUsagePeriod,since:z.string(),backfilling:z.boolean(),providers:z.array(UsageRow),models:z.array(UsageRow),tools:z.array(UsageRow),total:UsageRow,toolTotal:UsageRow,trend:z.array(z.object({date:z.string(),requests:count,toolCalls:count.default(0)}))});
export type DashboardUsage=z.infer<typeof DashboardUsage>;
