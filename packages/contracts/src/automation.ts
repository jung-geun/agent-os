import {AutomationApprovalCard} from './automation-approval.ts';
import {z} from 'zod';
import {NativeEffort} from './native-agent.ts';
import {DestinationMetadata,ForwardDestination,ReportRoute,ReportRouteInEffect} from './report-route.ts';

/*
 * Automations of the native agent: cron jobs (a schedule) and hooks (an event that matches a filter) that run an agent prompt, a
 * skill, a shell command, a webhook or a Discord notice. The engine is apps/control/src/automation.ts; the web app is
 * apps/web/src/automation.tsx. The cron parser below is shared by both (the web previews a schedule while it is typed), uses Intl
 * for time zones and needs no dependency.
 */

export const automationEvents=[
 'run.started','run.finished','session.created','discord.message',
 'upgrade.proposed','upgrade.approved','upgrade.succeeded','upgrade.failed','upgrade.rolled_back','release.available','agentos.updated',
 'control.started','memory.recorded','skill.installed',
 'git.remote.opened','git.remote.approved','git.remote.merged','git.remote.closed','git.remote.conflict','git.remote.ci',
 'monitor.cpu','monitor.memory','monitor.disk_free',
] as const;
export const AutomationEventName=z.enum(automationEvents);
export type AutomationEventName=z.infer<typeof AutomationEventName>;
const remoteFields=['provider','host','repository','number','state','head'] as const;
export const automationEventLabels:Record<AutomationEventName,string>={
 'run.started':'에이전트 실행 시작','run.finished':'에이전트 실행 종료','session.created':'새 대화 생성','discord.message':'Discord 메시지 수신',
 'upgrade.proposed':'업그레이드 제안','upgrade.approved':'업그레이드 승인','upgrade.succeeded':'업그레이드·릴리스 적용 성공','upgrade.failed':'업그레이드 실패','upgrade.rolled_back':'업그레이드 롤백','release.available':'새 릴리스 발견','agentos.updated':'AgentOS 버전 변경(업데이트·되돌림)',
 'control.started':'AgentOS 시작','memory.recorded':'메모리 기록','skill.installed':'스킬 설치',
 'git.remote.opened':'PR/MR 열림','git.remote.approved':'PR/MR 승인','git.remote.merged':'PR/MR 병합','git.remote.closed':'PR/MR 닫힘','git.remote.conflict':'PR/MR 병합 충돌','git.remote.ci':'PR/MR CI 상태 변화',
 'monitor.cpu':'CPU 사용률(%)','monitor.memory':'메모리 사용률(%)','monitor.disk_free':'디스크 여유 공간(%)',
};
/**
 * The data fields each event carries: filters use them as `field` and templates as {{event.<field>}} (or {{event.data.<field>}}).
 * upgrade.*: kind is upgrade or release; summaryLine is the summary's first line; headline is one line such as
 * "AgentOS 업그레이드 1a2b3c4d: <summaryLine>" or "AgentOS 릴리스 v1.2.3: <summaryLine>" (a commit message).
 * agentos.updated (apps/control/src/agentos-status.ts): the running version changed or `agentos update` recorded a result, on every
 * install method; outcome succeeded | rolled_back | failed | downgraded, mode zero_downtime | restart | null (from the update record).
 */
export const automationEventFields:Record<AutomationEventName,readonly string[]>={
 'run.started':['runId','sessionId','parentRunId','role','channel','model'],
 'run.finished':['runId','sessionId','parentRunId','role','channel','state','excerpt'],
 'session.created':['sessionId','title','channel'],
 'discord.message':['channelId','guildId','dm','sender','userId','message','messageId'],
 'upgrade.proposed':['upgradeId','kind','summary','summaryLine','headline','proposer','files'],
 'upgrade.approved':['upgradeId','kind','state','summary','summaryLine','headline','proposer','version'],
 'upgrade.succeeded':['upgradeId','kind','state','summary','summaryLine','headline','proposer','version','liveRoot'],
 'upgrade.failed':['upgradeId','kind','state','summary','summaryLine','headline','proposer','version','message'],
 'upgrade.rolled_back':['upgradeId','kind','state','summary','summaryLine','headline','proposer','version','message'],
 'release.available':['version','state','message'],
 'agentos.updated':['from','to','outcome','mode','error','at','version'],
 'control.started':['at','version'],
 'memory.recorded':['kind','title','ref','runId','sessionId'],
 'skill.installed':['name','source','path','resourceId'],
 'git.remote.opened':remoteFields,'git.remote.approved':remoteFields,'git.remote.merged':remoteFields,'git.remote.closed':remoteFields,'git.remote.conflict':remoteFields,'git.remote.ci':[...remoteFields,'checkId','checkKind','result'],
 'monitor.cpu':['percent'],'monitor.memory':['percent','usedGb','totalGb'],'monitor.disk_free':['percent','freeGb','totalGb','path'],
};
export const isMonitorEvent=(event:string)=>event.startsWith('monitor.');
/** The event catalog (GET /api/automations/events). */
export const AutomationEventInfo=z.object({event:AutomationEventName,label:z.string(),fields:z.array(z.string()),monitor:z.boolean()}).strict();
export type AutomationEventInfo=z.infer<typeof AutomationEventInfo>;
export const AutomationEventCatalog=z.object({items:z.array(AutomationEventInfo),templates:z.array(z.string())}).strict();
export type AutomationEventCatalog=z.infer<typeof AutomationEventCatalog>;
export const automationEventCatalog=():AutomationEventCatalog=>({
 items:automationEvents.map(event=>({event,label:automationEventLabels[event],fields:[...automationEventFields[event]],monitor:isMonitorEvent(event)})),
 templates:['{{event.type}}','{{event.at}}','{{event.data}}','{{event.<field>}}','{{automation.name}}','{{automation.id}}','{{now}}'],
});

export const AutomationFilterOp=z.enum(['eq','ne','contains','regex','gt','gte','lt','lte']);
export type AutomationFilterOp=z.infer<typeof AutomationFilterOp>;
export const automationFilterLabels:Record<AutomationFilterOp,string>={eq:'같음',ne:'다름',contains:'포함',regex:'정규식',gt:'초과',gte:'이상',lt:'미만',lte:'이하'};
export const AutomationFilter=z.object({
 /** A data field of the event (dotted for nested values), e.g. state, percent, message. A leading `data.` is accepted too. */
 field:z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.]+$/),
 op:AutomationFilterOp,
 value:z.union([z.string().max(500),z.number()]),
}).strict();
export type AutomationFilter=z.infer<typeof AutomationFilter>;

export const CronTrigger=z.object({
 type:z.literal('cron'),
 /** 5 fields (minute hour day-of-month month day-of-week) or a preset: @hourly @daily @weekly @monthly @yearly, `every 15 minutes`, `@every 2h`. */
 expr:z.string().trim().min(1).max(120),
 /** IANA time zone (default: this Mac's, Asia/Seoul here). */
 timezone:z.string().trim().min(1).max(64),
 /** A run missed while AgentOS was down or the Mac slept: skipped (default) or run once when it is back. */
 missed:z.enum(['skip','run_once']).default('skip'),
}).strict();
export type CronTrigger=z.infer<typeof CronTrigger>;
export const EventTrigger=z.object({
 type:z.literal('event'),event:AutomationEventName,
 /** All must match. */
 filter:z.array(AutomationFilter).max(10).optional(),
 /** The filter must keep matching this long (monitor events, sampled each minute) before the automation runs. */
 forSec:z.number().int().min(0).max(86_400).optional(),
 /** At least this long between two runs started by this hook. */
 cooldownSec:z.number().int().min(0).max(7*86_400).optional(),
}).strict();
export type EventTrigger=z.infer<typeof EventTrigger>;
/** Signature checks of an inbound webhook: GitHub's X-Hub-Signature-256 or the generic X-Signature (HMAC-SHA256 of the raw body). */
export const WebhookSignature=z.enum(['none','github','generic']);
export type WebhookSignature=z.infer<typeof WebhookSignature>;
export const webhookSignatureLabels:Record<WebhookSignature,string>={none:'서명 없음',github:'GitHub (X-Hub-Signature-256)',generic:'일반 HMAC (X-Signature)'};
export const webhookLimits={bodyBytes:1_048_576,perHookPerMin:60,globalPerMin:600,failuresPerMin:30,replayWindowSec:300,idempotencyTtlSec:86_400,idempotencyMax:2000,hookIdPrefix:'/api/hooks/in/'} as const;
export const webhookPath=(hookId:string)=>webhookLimits.hookIdPrefix+hookId;
/**
 * An inbound webhook (POST /api/hooks/in/<hookId>, public, no owner session). hookId is made by the server (unguessable) and kept
 * when the trigger is edited. The shared secret is stored apart from the automation and shown once, when it is generated.
 * token: the caller sends it as `Authorization: Bearer` or `X-AgentOS-Token`; signature: HMAC of the raw body with the same secret.
 * When both are on, both must pass. The payload (body, query, safe headers) is the event data: {{event.body.x}} and filters on `body.x`.
 */
export const WebhookTrigger=z.object({
 type:z.literal('webhook'),
 hookId:z.string().regex(/^[A-Za-z0-9_-]{32,64}$/).optional(),
 token:z.boolean().default(true),
 signature:WebhookSignature.default('none'),
 filter:z.array(AutomationFilter).max(10).optional(),
 cooldownSec:z.number().int().min(0).max(7*86_400).optional(),
}).strict().refine(value=>value.token||value.signature!=='none',{message:'토큰이나 서명 중 하나는 켜야 합니다.'});
export type WebhookTrigger=z.infer<typeof WebhookTrigger>;
/**
 * A mailbox watched over IMAP (TLS on port 993 only, apps/control/src/imap-watch.ts). The password is write-only: it is sent when the
 * trigger is saved, kept in the private store apart from the automation and never listed (the view only says whether it is set).
 * mailId is made by the server. Mail is read with BODY.PEEK, so nothing is marked as read. Only mail that arrives after the trigger
 * was switched on is delivered. filter: every given part must match (from/subject: contains, case-insensitive; regex: on from, subject and text).
 * The event 'email' carries {from,subject,date,messageId,snippet}; the mail text is untrusted data.
 */
export const emailLimits={snippetChars:8192,minIntervalMin:1,defaultIntervalMin:5,maxIntervalMin:1440,port:993} as const;
export const EmailTrigger=z.object({
 type:z.literal('email'),
 mailId:z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).optional(),
 host:z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/,'호스트 이름이 올바르지 않습니다.'),
 port:z.literal(993).default(993),
 user:z.string().trim().min(1).max(320).regex(/^[^\r\n"\\]+$/,'사용자 이름에 쓸 수 없는 문자가 있습니다.'),
 /** Write-only: stored apart, removed from the saved trigger. Omit it when editing to keep the stored one. */
 password:z.string().min(1).max(500).regex(/^[^\r\n]+$/).optional(),
 folder:z.string().trim().min(1).max(200).regex(/^[^\r\n"\\]+$/).default('INBOX'),
 filter:z.object({from:z.string().trim().min(1).max(200).optional(),subject:z.string().trim().min(1).max(200).optional(),regex:z.string().trim().min(1).max(300).optional()}).strict().optional(),
 intervalMin:z.number().int().min(emailLimits.minIntervalMin).max(emailLimits.maxIntervalMin).default(emailLimits.defaultIntervalMin),
 cooldownSec:z.number().int().min(0).max(7*86_400).optional(),
}).strict();
export type EmailTrigger=z.infer<typeof EmailTrigger>;
export const AutomationTrigger=z.discriminatedUnion('type',[CronTrigger,EventTrigger,WebhookTrigger,EmailTrigger]);
export type AutomationTrigger=z.infer<typeof AutomationTrigger>;

const agentFields={
 /** dedicated: one conversation per automation (default) · new: a new one each run · fixed: the conversation in sessionId. */
 sessionMode:z.enum(['dedicated','new','fixed']).default('dedicated'),sessionId:z.uuid().optional(),
 /** A model for the automation's own conversation (both or neither); a fixed conversation keeps its model. */
 connectionId:z.uuid().optional(),model:z.string().trim().min(1).max(256).optional(),
 /** Reasoning effort for this run instead of the agent's setting. */
 effort:NativeEffort.optional(),
};
/** A prompt to the native agent; {{…}} templates are filled from the event. */
export const AgentAction=z.object({type:z.literal('agent'),prompt:z.string().trim().min(1).max(8000),...agentFields}).strict();
/** An agent run with the prompt "Use the skill <skill> to <task>". */
export const SkillAction=z.object({type:z.literal('skill'),skill:z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),task:z.string().trim().min(1).max(8000),...agentFields}).strict();
export const commandLimits={defaultTimeoutSec:120,maxTimeoutSec:1800,maxEnv:10} as const;
/** Environment names a command action may not set (the engine sets them, or they change how the shell starts). */
export const reservedCommandEnv=/^(PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|IFS|ENV|BASH_ENV|BASH_FUNC_.*|PS4|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|LD_.*|DYLD_.*|NODE_OPTIONS|AGENTOS_EVENT|AGENTOS_AUTOMATION_.*|AGENTOS_TRIGGER)$/;
/**
 * A shell command (`/bin/bash -c`), run in cwd (default: home) with a minimal environment. Event data never becomes part of the
 * command text: it arrives as JSON in $AGENTOS_EVENT, and `env` values (templates such as "{{event.summaryLine}}") are rendered into
 * environment variables only.
 */
export const CommandAction=z.object({
 type:z.literal('command'),command:z.string().trim().min(1).max(4000),cwd:z.string().trim().min(1).max(4096).optional(),
 timeoutSec:z.number().int().min(1).max(commandLimits.maxTimeoutSec).default(commandLimits.defaultTimeoutSec),
 env:z.record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/).refine(name=>!reservedCommandEnv.test(name),{message:'이 환경 변수 이름은 쓸 수 없습니다.'}),z.string().max(2000))
  .refine(value=>Object.keys(value).length<=commandLimits.maxEnv,{message:'환경 변수는 '+commandLimits.maxEnv+'개까지입니다.'}).optional(),
}).strict();
/** A JSON request: {automation:{id,name}, event:{type,data,at}|null, reason, at}. */
export const WebhookAction=z.object({
 type:z.literal('webhook'),url:z.url({protocol:/^https?$/}).max(2000),method:z.enum(['POST','PUT']).default('POST'),
 headers:z.record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/),z.string().max(1000)).refine(value=>Object.keys(value).length<=10,{message:'헤더는 10개까지입니다.'}).optional(),
 timeoutSec:z.number().int().min(1).max(120).default(30),
}).strict();
/** Only a Discord notice to the owner; the text may use {{…}} templates. */
export const NotifyAction=z.object({type:z.literal('notify'),message:z.string().trim().min(1).max(1800)}).strict();
export const AutomationAction=z.discriminatedUnion('type',[AgentAction,SkillAction,CommandAction,WebhookAction,NotifyAction]);
export type AutomationAction=z.infer<typeof AutomationAction>;
export type AutomationActionType=AutomationAction['type'];
export type AgentLikeAction=Extract<AutomationAction,{type:'agent'|'skill'}>;
export const isAgentAction=(action:AutomationAction):action is AgentLikeAction=>action.type==='agent'||action.type==='skill';
/** Actions that run code or reach the network: when the agent saves one, it stays off until the owner switches it on. */
export const ownerReviewedActions:readonly AutomationActionType[]=['command','webhook'];
/** Actions that can change something: an automation the agent saves with one runs only after an approval. A notification alone needs none. */
export const approvedActions:readonly AutomationActionType[]=[...ownerReviewedActions,'agent','skill'];
/** A webhook trigger opens an endpoint to the internet and an email trigger reads a mailbox: they always stay off when the agent saves them (and an email trigger when the owner saves it too, see AutomationService.create) until the owner has set the secret/password and switched it on. */
export const ownerReviewedTriggers:readonly AutomationTrigger['type'][]=['webhook','email'];
export const automationActionLabels:Record<AutomationActionType,string>={agent:'에이전트에게 지시',skill:'스킬 실행',command:'셸 명령',webhook:'웹훅 호출',notify:'Discord 알림'};
export const skillPrompt=(skill:string,task:string)=>'Use the skill '+skill+' to '+task;

/**
 * A result line in Discord after a run. when: always, only after a failed run, or only after a successful one. target dm: the
 * allowed users' DMs; origin: the channel of the discord.message event that started the run (the DMs when there is none).
 */
export const AutomationNotify=z.object({when:z.enum(['always','failure','success']),target:z.enum(['dm','origin']).default('dm')}).strict();
export type AutomationNotify=z.infer<typeof AutomationNotify>;
/**
 * Where its reports go (report-route.ts): absent — the project's route when it belongs to a project, else the managers' DM; `dm` —
 * the DM even when its project has a route. Set by the owner (web, CLI) or a manager's run (automation_save), checked on Discord
 * when saved. With a route, the result line, a notify action's message and an agent run's output go there and not to the DM.
 */
/** Separate owner-issued source grant: one exact channel, recent text only. */
export const AutomationContextSource=z.string().trim().max(80).regex(/^(?:discord:\d{5,25}|telegram:-\d{1,20}(?::\d{1,12})?|slack:[CG][A-Z0-9]{2,20}(?::\d{1,12}\.\d{1,8})?)$/);
export const AutomationDelivery=z.enum(['pending','delivered','undelivered']);
export const AutomationReportFields={
 report:ReportRoute.optional(),
 forwardTo:ForwardDestination.optional(),
 contextSource:AutomationContextSource.optional(),
 /** The project (orchestrator) it belongs to: its report route is the default. */
 projectId:z.uuid().optional(),
};
export const automationNotifyLabels:Record<AutomationNotify['when'],string>={always:'항상',failure:'실패했을 때',success:'성공했을 때'};
export const AutomationOverlap=z.enum(['skip','queue']);
export const AutomationDeferred=z.object({at:z.string(),reason:z.string()}).strict();
export const Automation=z.object({
 retryAfterQuotaReset:z.boolean().optional(),
 /** Owner opt-in; never sufficient by itself to replay a command. */
 retryOnFailure:z.boolean().optional(),
 id:z.uuid(),
 name:z.string().trim().min(1).max(120),
 enabled:z.boolean(),
 trigger:AutomationTrigger,
 action:AutomationAction,
 /** Absent: no Discord notice. */
 notify:AutomationNotify.optional(),
 ...AutomationReportFields,
 /** The route's name as checked when it was saved ("#채널 (서버)"); set by the server only. */
 reportLabel:z.string().max(200).optional(),
 createdBy:z.enum(['owner','agent','builtin']),
 /** Which built-in this is (built-ins are created once; a deleted one is never recreated). */
 builtin:z.string().max(60).optional(),
 /** A run that comes while the previous one is still going: skipped, or queued (at most automationLimits.maxQueued). */
 overlap:AutomationOverlap,
 createdAt:z.string(),
 updatedAt:z.string(),
}).strict();
export type Automation=z.infer<typeof Automation>;

/** What the owner (or the agent) sends to create one. */
export const AutomationInput=z.object({
 retryAfterQuotaReset:z.boolean().optional(),
 /** Owner opt-in; never sufficient by itself to replay a command. */
 retryOnFailure:z.boolean().optional(),
 name:z.string().trim().min(1).max(120),
 enabled:z.boolean().default(true),
 trigger:AutomationTrigger,
 action:AutomationAction,
 notify:AutomationNotify.optional(),
 ...AutomationReportFields,
 overlap:AutomationOverlap.default('skip'),
}).strict();
export type AutomationInput=z.input<typeof AutomationInput>;
/** PATCH: any part; notify null removes the notice, report null the own route (the project's or the DM again), projectId null the project. trigger and action are replaced whole. */
export const AutomationPatch=z.object({
 retryAfterQuotaReset:z.boolean(),retryOnFailure:z.boolean(),
 name:z.string().trim().min(1).max(120),enabled:z.boolean(),trigger:AutomationTrigger,action:AutomationAction,notify:AutomationNotify.nullable(),overlap:AutomationOverlap,
 report:ReportRoute.nullable(),forwardTo:ForwardDestination.nullable(),contextSource:AutomationContextSource.nullable(),projectId:z.uuid().nullable(),
}).partial().strict();
export type AutomationPatch=z.input<typeof AutomationPatch>;

/** running → ok | failed; skipped runs never started (overlap, rate limit, full queue). `detail` says why. */
export const AutomationRunStatus=z.enum(['running','ok','failed','skipped']);
export type AutomationRunStatus=z.infer<typeof AutomationRunStatus>;
export const automationStatusLabels:Record<AutomationRunStatus,string>={running:'실행 중',ok:'성공',failed:'실패',skipped:'건너뜀'};
export const AutomationRunDetail=z.enum(['timeout','cancelled','exit_code','error','overlap','rate_limited','queue_full','unavailable','filtered']);
export type AutomationRunDetail=z.infer<typeof AutomationRunDetail>;
export const AutomationFailureKind=z.enum(['connection','exit_code','queue_full','approval_refused','auth_expired','configuration']);
export type AutomationFailureKind=z.infer<typeof AutomationFailureKind>;
export const automationFailureLabels:Record<AutomationFailureKind,string>={connection:'접속 실패·시간 초과',exit_code:'종료 코드 오류',queue_full:'대기열 포화',approval_refused:'승인 거절',auth_expired:'인증 만료·실패',configuration:'설정·스크립트 오류'};
export const AutomationHistoryEntry=z.object({
 id:z.string(),automationId:z.uuid(),
 /** What started it: the schedule, a hook event, the owner (or agent) with "run now", or a run missed during downtime. */
 reason:z.enum(['cron','event','manual','missed','webhook','email']),
 /** The event name (reason event) and, for cron, the scheduled minute. */
 event:z.string().optional(),scheduledFor:z.string().optional(),
 startedAt:z.string(),endedAt:z.string().nullable(),
 status:AutomationRunStatus,detail:AutomationRunDetail.optional(),
 /** Output (command), answer (agent) or response (webhook), at most 4000 characters. */
 excerpt:z.string().max(4000),
 runId:z.string().optional(),sessionId:z.string().optional(),
 /** 1 for a run started by a schedule, the owner or an outside event; 2 for one started by an event of another automation's run. */
 depth:z.number().int().min(1).max(10).optional(),
 exitCode:z.number().int().optional(),
 delivery:AutomationDelivery.optional(),
 failure:AutomationFailureKind.optional(),
 /** A retry is a separate history entry linked to the original run. */
 recovery:z.object({originalId:z.string(),attempt:z.number().int().min(1)}).strict().optional(),
 diagnosis:z.string().max(2000).optional(),
}).strict();
export type AutomationHistoryEntry=z.infer<typeof AutomationHistoryEntry>;
export const automationLimits={historyPerAutomation:200,perHour:30,webhookPerHour:300,concurrency:4,maxDepth:2,maxAutomations:200,maxQueued:5,excerptChars:4000,tickMs:20_000,monitorMs:60_000,upgradePollMs:30_000} as const;

export const AutomationView=Automation.extend({deferred:AutomationDeferred.optional(),nextRun:z.string().nullable(),/** Where its reports go now (its own route, its project's, or the DM). */reportRoute:ReportRouteInEffect.optional(),/** The project it belongs to (absent: none, or the project is gone). */project:z.object({id:z.uuid(),slug:z.string(),name:z.string()}).nullable().optional(),last:AutomationHistoryEntry.nullable(),running:z.boolean(),/** Webhook triggers: whether a secret is set (never the secret itself). */webhook:z.object({hasSecret:z.boolean()}).optional(),/** Email triggers: whether a password is set, and the last check (never the password). */email:z.object({hasPassword:z.boolean(),lastCheckAt:z.string().nullable(),lastError:z.string().nullable()}).optional()});
export type AutomationView=z.infer<typeof AutomationView>;
/** GET /api/automations (with ?history=1 also `history`, the latest runs of all automations, newest first). */
export const AutomationList=z.object({approvals:z.array(AutomationApprovalCard).optional(),destinations:z.array(DestinationMetadata).optional(),items:z.array(AutomationView),timezone:z.string(),events:z.array(AutomationEventName),history:z.array(AutomationHistoryEntry).optional(),/** With ?session=<id>: the automations made in that conversation, or whose approval was asked from it. */madeHere:z.array(z.uuid()).optional(),/** The configured public HTTPS origin (webhook URLs are built from it); absent: use the page's own origin. */publicOrigin:z.string().optional()}).strict();
export type AutomationList=z.infer<typeof AutomationList>;
/** GET /api/automations/:id/history, newest first. */
export const AutomationHistory=z.object({items:z.array(AutomationHistoryEntry)}).strict();
export type AutomationHistory=z.infer<typeof AutomationHistory>;
/** POST /api/automations/:id/run → 202 (entry null: dropped). */
export const AutomationRunAccepted=z.object({entry:AutomationHistoryEntry.nullable()}).strict();
/** POST /api/automations/:id/webhook-secret → the new secret, shown once. */
export const WebhookSecretIssued=z.object({secret:z.string(),hookId:z.string(),url:z.string()}).strict();
export type WebhookSecretIssued=z.infer<typeof WebhookSecretIssued>;
export type AutomationRunAccepted=z.infer<typeof AutomationRunAccepted>;
export const AutomationPreviewInput=z.object({expr:z.string().max(120),timezone:z.string().max(64).optional(),count:z.number().int().min(1).max(20).default(5)}).strict();
export const AutomationPreview=z.object({valid:z.boolean(),error:z.string().nullable(),timezone:z.string(),expr:z.string(),next:z.array(z.string())}).strict();
export type AutomationPreview=z.infer<typeof AutomationPreview>;

// ---- cron ----
export const defaultTimezone=()=>{try{return Intl.DateTimeFormat().resolvedOptions().timeZone||'Asia/Seoul';}catch{return 'Asia/Seoul';}};
export function validTimezone(zone:string){if(!zone.trim())return false;try{new Intl.DateTimeFormat('en-US',{timeZone:zone});return true;}catch{return false;}}

const presets:Record<string,string>={'@hourly':'0 * * * *','@daily':'0 0 * * *','@midnight':'0 0 * * *','@weekly':'0 0 * * 0','@monthly':'0 0 1 * *','@yearly':'0 0 1 1 *','@annually':'0 0 1 1 *'};
const monthNames=['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
const dayNames=['SUN','MON','TUE','WED','THU','FRI','SAT'];
export interface CronSchedule {minutes:Set<number>;hours:Set<number>;days:Set<number>;months:Set<number>;weekdays:Set<number>;dayAny:boolean;weekdayAny:boolean}

function field(text:string,min:number,max:number,label:string,names?:readonly string[],nameBase=0):{values:Set<number>;any:boolean}{
 const values=new Set<number>();
 const value=(token:string)=>{
  const upper=token.toUpperCase(),named=names?.indexOf(upper)??-1;
  if(named>=0)return named+nameBase;
  if(!/^\d+$/.test(token))throw new Error(label+' 값 "'+token+'"을 이해하지 못했습니다.');
  return Number(token);
 };
 for(const part of text.split(',')){
  if(!part)throw new Error(label+'에 빈 항목이 있습니다.');
  const [range,stepText,extra]=part.split('/');
  if(extra!==undefined)throw new Error(label+' "'+part+'"의 / 가 여러 개입니다.');
  const step=stepText===undefined?1:/^\d+$/.test(stepText)?Number(stepText):NaN;
  if(!Number.isInteger(step)||step<1)throw new Error(label+' 간격 "'+stepText+'"이 올바르지 않습니다.');
  let from:number,to:number;
  if(range==='*'){from=min;to=max;}
  else if(range!.includes('-')){const [a,b,more]=range!.split('-');if(more!==undefined||!a||!b)throw new Error(label+' 범위 "'+range+'"가 올바르지 않습니다.');from=value(a);to=value(b);}
  else{from=value(range!);to=stepText===undefined?from:max;}
  if(from<min||to>max||from>to)throw new Error(label+' "'+part+'"는 '+min+'–'+max+' 범위를 벗어납니다.');
  for(let item=from;item<=to;item+=step)values.add(item);
 }
 // As in Vixie cron, a field that starts with * (also */2) counts as unrestricted for the day-of-month / day-of-week rule.
 return {values,any:text.startsWith('*')};
}

/**
 * Expands presets: @hourly, @daily, @weekly, @monthly, @yearly and `every 15 minutes` / `@every 15m` / `@every 2h` / `매 10분` (every
 * N minutes or hours, aligned to the hour or the day, so N must divide 60 or 24). Anything else is returned as given.
 */
export function expandCron(expression:string):string{
 const trimmed=expression.trim().replace(/\s+/g,' ');
 const preset=presets[trimmed.toLowerCase()];
 if(preset)return preset;
 const every=/^(?:@every|@?every|매) ?(\d+) ?(m|mins?|minutes?|h|hrs?|hours?|분|분마다|시간|시간마다)$/i.exec(trimmed);
 if(every){
  const count=Number(every[1]),hours=/^(h|시간)/i.test(every[2]!);
  if(hours){if(count<1||24%count)throw new Error('@every N시간의 N은 24의 약수(1, 2, 3, 4, 6, 8, 12)여야 합니다.');return count===24?'0 0 * * *':'0 '+(count===1?'*':'*/'+count)+' * * *';}
  if(count<1||60%count)throw new Error('@every N분의 N은 60의 약수(1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30)여야 합니다. 그 밖의 간격은 시간 단위나 크론 식으로 적으세요.');
  return count===60?'0 * * * *':(count===1?'*':'*/'+count)+' * * * *';
 }
 if(trimmed.startsWith('@')||/^every\b/i.test(trimmed))throw new Error('"'+trimmed+'"은 알 수 없는 프리셋입니다 (@hourly, @daily, @weekly, @monthly, every 15 minutes).');
 return trimmed;
}

/** Parses a 5-field expression (minute hour day-of-month month day-of-week) or a preset such as @daily. Throws with a Korean reason. */
export function parseCron(expression:string):CronSchedule{
 const parts=expandCron(expression).split(' ');
 if(parts.length!==5)throw new Error('크론 식은 "분 시 일 월 요일" 다섯 칸이어야 합니다 (예: 0 9 * * MON-FRI).');
 const [m,h,d,mo,w]=parts as [string,string,string,string,string];
 const minutes=field(m,0,59,'분'),hours=field(h,0,23,'시'),days=field(d,1,31,'일'),months=field(mo,1,12,'월',monthNames,1),weekdays=field(w,0,7,'요일',dayNames,0);
 if(weekdays.values.has(7)){weekdays.values.delete(7);weekdays.values.add(0);}
 return {minutes:minutes.values,hours:hours.values,days:days.values,months:months.values,weekdays:weekdays.values,dayAny:days.any,weekdayAny:weekdays.any};
}

const formatters=new Map<string,Intl.DateTimeFormat>();
const weekdayIndex:Record<string,number>={Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6};
/** Wall-clock parts of an instant in a time zone. */
export function zonedParts(at:Date,timeZone:string){
 let format=formatters.get(timeZone);
 if(!format){format=new Intl.DateTimeFormat('en-US',{timeZone,hourCycle:'h23',year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',weekday:'short'});formatters.set(timeZone,format);}
 const parts=Object.fromEntries(format.formatToParts(at).map(part=>[part.type,part.value]));
 return {year:Number(parts.year),month:Number(parts.month),day:Number(parts.day),hour:Number(parts.hour)%24,minute:Number(parts.minute),weekday:weekdayIndex[parts.weekday!]??0};
}

function dayMatches(schedule:CronSchedule,day:number,weekday:number){
 // Classic cron: when both day-of-month and day-of-week are restricted, either one matching is enough.
 if(!schedule.dayAny&&!schedule.weekdayAny)return schedule.days.has(day)||schedule.weekdays.has(weekday);
 return schedule.days.has(day)&&schedule.weekdays.has(weekday);
}

/**
 * The first matching minute strictly after `after`, or null when none comes within about five years (e.g. 31 FEB). Steps over
 * wall-clock time in the zone; a day that does not match is skipped two hours short of its midnight and then hour by hour, so a
 * daylight-saving change (a 23- or 25-hour day) never jumps over a match. A wall time that does not exist that day (02:30 on a
 * spring-forward day) is not run that day; a wall time that happens twice (01:30 on a fall-back day) runs once, at the first one,
 * unless the hour field is * (then every real hour runs, as in Vixie cron).
 */
export function nextCronRun(schedule:CronSchedule,after:Date,timeZone:string):Date|null{
 let at=Math.floor(after.getTime()/60_000)*60_000+60_000;
 const limit=at+5*366*86_400_000;
 const everyHour=schedule.hours.size===24;
 while(at<limit){
  const p=zonedParts(new Date(at),timeZone);
  if(!schedule.months.has(p.month)||!dayMatches(schedule,p.day,p.weekday)){const toMidnight=(23-p.hour)*60+(60-p.minute);at+=Math.max(60-p.minute,toMidnight-120)*60_000;continue;}
  if(!schedule.hours.has(p.hour)){at+=(60-p.minute)*60_000;continue;}
  if(!schedule.minutes.has(p.minute)){at+=60_000;continue;}
  if(!everyHour){
   // The same wall time an hour earlier: this is the repeated hour of a fall-back day, already run.
   const earlier=zonedParts(new Date(at-3_600_000),timeZone);
   if(earlier.day===p.day&&earlier.hour===p.hour&&earlier.minute===p.minute){at+=60_000;continue;}
  }
  return new Date(at);
 }
 return null;
}

export function cronPreview(expression:string,timeZone=defaultTimezone(),count=5,from=new Date()):AutomationPreview{
 if(!validTimezone(timeZone))return {valid:false,error:'시간대 "'+timeZone+'"를 알 수 없습니다.',timezone:timeZone,expr:expression,next:[]};
 try{
  const expanded=expandCron(expression),schedule=parseCron(expression),next:string[]=[];
  let cursor:Date|null=from;
  while(next.length<count&&cursor){cursor=nextCronRun(schedule,cursor,timeZone);if(cursor)next.push(cursor.toISOString());}
  if(!next.length)return {valid:false,error:'이 식은 실제로 실행되는 날이 없습니다.',timezone:timeZone,expr:expanded,next};
  return {valid:true,error:null,timezone:timeZone,expr:expanded,next};
 }catch(error){return {valid:false,error:error instanceof Error?error.message:'크론 식이 올바르지 않습니다.',timezone:timeZone,expr:expression,next:[]};}
}

/** Reads a dotted field (`data.percent`) of an event payload. */
export function eventField(data:unknown,path:string):unknown{
 let value:unknown=data;
 for(const key of path.split('.')){if(value===null||typeof value!=='object'||!Object.hasOwn(value,key))return undefined;value=(value as Record<string,unknown>)[key];}
 return value;
}
const numeric=(op:AutomationFilterOp)=>op==='gt'||op==='gte'||op==='lt'||op==='lte';
/**
 * Why a filter regex is refused, or null. Event text (a Discord message) reaches these patterns, so patterns that can backtrack
 * catastrophically (a quantified group that itself repeats, back-references) are refused up front.
 */
export function regexProblem(pattern:string):string|null{
 if(pattern.length>200)return '정규식은 200자까지입니다.';
 try{new RegExp(pattern);}catch{return '정규식 "'+pattern+'"이 올바르지 않습니다.';}
 if(/\\[1-9]|\\k</.test(pattern))return '정규식에 역참조는 쓸 수 없습니다.';
 if(/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,?\d*\})/.test(pattern))return '반복되는 묶음 안에 다시 반복(+, *)이 있는 정규식은 느려질 수 있어 쓸 수 없습니다.';
 return null;
}
export function filterMatches(filters:readonly AutomationFilter[]|undefined,data:unknown):boolean{
 return (filters??[]).every(({field,op,value})=>{
  const actual=eventField(data,field.startsWith('data.')&&eventField(data,field)===undefined?field.slice(5):field);
  if(actual===undefined||actual===null)return op==='ne';
  if(numeric(op)){
   const a=typeof actual==='number'?actual:typeof actual==='string'&&actual.trim()?Number(actual):NaN,b=typeof value==='number'?value:value.trim()?Number(value):NaN;
   if(!Number.isFinite(a)||!Number.isFinite(b))return false;
   return op==='gt'?a>b:op==='gte'?a>=b:op==='lt'?a<b:a<=b;
  }
  const text=typeof actual==='string'?actual:typeof actual==='object'?JSON.stringify(actual):String(actual);
  if(op==='eq')return text===String(value);
  if(op==='ne')return text!==String(value);
  if(op==='contains')return text.includes(String(value));
  if(regexProblem(String(value)))return false;
  try{return new RegExp(String(value)).test(text.slice(0,10_000));}catch{return false;}
 });
}

/**
 * Fills {{event.type}}, {{event.at}}, {{event.data}} (JSON), {{event.<field>}} / {{event.data.<field>}} (dotted paths into the event
 * data), {{automation.name}}, {{automation.id}} and {{now}} in an agent prompt, a notice or a command's env value. Unknown names
 * become empty; each value is cut to 2000 characters.
 */
export function renderTemplate(text:string,context:{event?:{event:string;data:Record<string,unknown>;at:string}|undefined;automation:{id:string;name:string};now:string}):string{
 return text.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g,(_match,name:string)=>{
  let value:unknown;
  if(name==='now')value=context.now;
  else if(name==='automation.name')value=context.automation.name;
  else if(name==='automation.id')value=context.automation.id;
  else if(name==='event.type'||name==='event.name')value=context.event?.event;
  else if(name==='event.at')value=context.event?.at;
  else if(name==='event.data')value=context.event?.data;
  else if(name.startsWith('event.data.'))value=eventField(context.event?.data,name.slice('event.data.'.length));
  else if(name.startsWith('event.'))value=eventField(context.event?.data,name.slice('event.'.length));
  if(value===undefined||value===null)return '';
  const out=typeof value==='string'?value:typeof value==='object'?JSON.stringify(value):String(value);
  return out.length>2000?out.slice(0,2000)+'…':out;
 });
}

const opSigns:Record<AutomationFilterOp,string>={eq:'=',ne:'≠',contains:'⊃',regex:'~',gt:'>',gte:'≥',lt:'<',lte:'≤'};
/** One line describing a trigger, for lists. */
export function triggerSummary(trigger:AutomationTrigger):string{
 if(trigger.type==='cron')return '크론 '+trigger.expr+' ('+trigger.timezone+')'+(trigger.missed==='run_once'?' · 놓친 실행 1회 보충':'');
 if(trigger.type==='email')return '새 메일 ('+trigger.user+'@'+trigger.host+' '+trigger.folder+', '+trigger.intervalMin+'분마다)';
 const filters=(trigger.filter??[]).map(item=>item.field+' '+opSigns[item.op]+' '+item.value).join(', ');
 if(trigger.type==='webhook')return '웹훅 수신'+(filters?' · '+filters:'')+(trigger.cooldownSec?' · 재실행 간격 '+trigger.cooldownSec+'초':'');
 return automationEventLabels[trigger.event]+(filters?' · '+filters:'')+(trigger.forSec?' · '+trigger.forSec+'초 지속':'')+(trigger.cooldownSec?' · 재실행 간격 '+trigger.cooldownSec+'초':'');
}
/** One line describing an action, for lists. */
export function actionSummary(action:AutomationAction):string{
 switch(action.type){
  case 'agent':return '에이전트: '+action.prompt;
  case 'skill':return '스킬 '+action.skill+': '+action.task;
  case 'command':return '명령: '+action.command;
  case 'webhook':return '웹훅 '+action.method+' '+action.url;
  case 'notify':return 'Discord 알림: '+action.message;
 }
}
