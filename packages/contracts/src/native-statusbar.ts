import {z} from 'zod';
import {NativeUsages,type NativeUsageWindow} from './native-agent.ts';
import {ownWindows,windowLeft} from './stored-quota.ts';

/**
 * The agent part of the web desktop's top status bar (GET /api/native-agent/statusbar, owner only): what the agent is doing now
 * (conversations with a running or waiting main run, running sub-agents, today's activity), the tightest subscription quota over
 * every signed-in account (from the same reading `/usages` shows) and the tokens used in the last hour, today and the last 7 days
 * (from the 사용량 통계 aggregation). Control caches each part; the bar polls at most once a minute.
 */
const count=z.number().int().nonnegative();
const money=z.number().finite().nonnegative();
const id=z.string().min(1).max(64);

/** Where a conversation lives: the web console, or a chat channel (Telegram and Slack are stored as Discord sessions with a prefixed ref). */
export const NativeStatusbarChannel=z.enum(['web','discord','telegram','slack','googlechat']);
export type NativeStatusbarChannel=z.infer<typeof NativeStatusbarChannel>;
export const nativeStatusbarChannelLabels:Record<NativeStatusbarChannel,string>={web:'웹',discord:'Discord',telegram:'Telegram',slack:'Slack',googlechat:'Google Chat'};
/** The channel of a session row: `channel` is 'console' or 'discord'; a Discord-stored session whose ref starts with telegram:/slack: is that platform. */
export function statusbarChannel(channel:string,externalRef:string|null|undefined):NativeStatusbarChannel{
 if(channel!=='discord')return 'web';
 return externalRef?.startsWith('telegram:')?'telegram':externalRef?.startsWith('slack:')?'slack':externalRef?.startsWith('googlechat:')?'googlechat':'discord';
}

/** A conversation whose main run is running (or waiting its turn). `waiting` counts its further queued messages. */
export const NativeStatusbarSession=z.object({
 sessionId:id,runId:id,title:z.string().max(200),channel:NativeStatusbarChannel,model:z.string().max(256).nullable(),
 state:z.enum(['running','queued']),startedAt:z.string().nullable(),createdAt:z.string(),waiting:count,
}).strict();
export type NativeStatusbarSession=z.infer<typeof NativeStatusbarSession>;
/** A child agent at work: its sub-session (title), role, tier and model, and the conversation it belongs to. */
export const NativeStatusbarSubagent=z.object({
 waitReason:z.string().max(200).optional(),
 sessionId:id,runId:id,parentSessionId:id.nullable(),title:z.string().max(200),role:z.enum(['coding','task']),
 tier:z.string().max(20).nullable(),model:z.string().max(256).nullable(),state:z.enum(['running','queued']),startedAt:z.string().nullable(),createdAt:z.string(),
}).strict();
export type NativeStatusbarSubagent=z.infer<typeof NativeStatusbarSubagent>;
/** Today (from the owner's local midnight): main runs started and how long at least one main run was working (overlaps counted once). */
export const NativeStatusbarActivity=z.object({since:z.string(),runs:count,activeMs:count}).strict();
export type NativeStatusbarActivity=z.infer<typeof NativeStatusbarActivity>;

/** One quota window of one account, as picked for the bar. `remaining` is what is left now (a window whose reset passed is whole). */
export const NativeQuotaPick=z.object({
 provider:z.string().max(200),providerName:z.string().max(200),connectionId:z.string().max(100),account:z.string().max(200),
 label:z.string().max(40),remaining:z.number().int().min(0).max(100),resetsAt:z.number().nullable(),
}).strict();
export type NativeQuotaPick=z.infer<typeof NativeQuotaPick>;
export const NativeQuotaTone=z.enum(['ok','warn','bad','unknown','none']);
export type NativeQuotaTone=z.infer<typeof NativeQuotaTone>;
export const NativeStatusbarQuota=z.object({
 /** ok: more than 20% left everywhere; warn: 20% or less somewhere; bad: spent (2% or less); unknown: never read; none: no subscription. */
 tone:NativeQuotaTone,
 /** The tightest 5-hour and 7-day windows over every account, and the tightest window of any kind. */
 fiveHour:NativeQuotaPick.nullable(),sevenDay:NativeQuotaPick.nullable(),tightest:NativeQuotaPick.nullable(),
 accounts:count,
 /** The oldest provider reading in the overview, and when Control last read the overview. */
 checkedAt:z.string().nullable(),readAt:z.string().nullable(),
 error:z.string().max(300).nullable(),
 /** True until Control has read the overview once (the first answer does not wait long for it). */
 pending:z.boolean(),
 usages:NativeUsages.nullable(),
}).strict();
export type NativeStatusbarQuota=z.infer<typeof NativeStatusbarQuota>;

/** Tokens of a period; `cost` is the API-equivalent cost 사용량 통계 computed (a subscription is not billed per token). */
export const NativeStatusbarTokenTotals=z.object({requests:count,input:count,output:count,cacheRead:count,cacheWrite:count,cost:money}).strict();
export type NativeStatusbarTokenTotals=z.infer<typeof NativeStatusbarTokenTotals>;
export const NativeStatusbarTokens=z.object({
 /** The last 60 minutes, today since local midnight, and the last 7 days. */
 hour:NativeStatusbarTokenTotals,day:NativeStatusbarTokenTotals,week:NativeStatusbarTokenTotals,
 /** Tokens per local hour over the last 24 hours, oldest first (for a sparkline). */
 hourly:z.array(z.object({start:z.string(),tokens:count}).strict()).max(30),
 /** Requests of the last 7 days whose cost could not be priced (their tokens still count). */
 unpriced:count,
 error:z.string().max(300).nullable(),
}).strict();
export type NativeStatusbarTokens=z.infer<typeof NativeStatusbarTokens>;

export const NativeStatusbar=z.object({
 generatedAt:z.string(),
 /** Totals and at most 20 entries each, the longest working first. */
 sessions:z.object({count,items:z.array(NativeStatusbarSession).max(20)}).strict(),
 subagents:z.object({count,items:z.array(NativeStatusbarSubagent).max(20)}).strict(),
 /** Conversations without a run of their own whose terminals or jobs still work; only for a client that asked (`background=1`), as this schema is strict. */
 background:count.optional(),
 activity:NativeStatusbarActivity,
 quota:NativeStatusbarQuota,
 tokens:NativeStatusbarTokens,
}).strict();
export type NativeStatusbar=z.infer<typeof NativeStatusbar>;
export const NativeStatusbarQuery=z.object({waitReasons:z.enum(['0','1']).optional(),tzOffset:z.coerce.number().int().min(-840).max(840).default(0)});

/** Same thresholds as the `/usages` bars: orange from 80% used, red once spent (98%). */
export const quotaTone=(remaining:number):'ok'|'warn'|'bad'=>remaining<=2?'bad':remaining<=20?'warn':'ok';
/** "5h", "7d", "7d Opus" → its span ("5h", "7d"). */
export const windowSpan=(window:Pick<NativeUsageWindow,'label'>)=>/(?:^| )(\d+[hd])(?= |$)/.exec(window.label)?.[1]??window.label.split(' ')[0]!;
/** A window of a whole account ("5h"): not one model's share ("7d Opus"). */
const general=(label:string)=>/^\d+[hd](?: #\d+)?$/.test(label);
const tighter=(a:NativeQuotaPick|null,b:NativeQuotaPick)=>!a||b.remaining<a.remaining||b.remaining===a.remaining&&(b.resetsAt??Infinity)>(a.resetsAt??Infinity)?b:a;
/**
 * The bar's quota summary over every signed-in account: the window with the least left (overall, among 5-hour and among 7-day
 * windows; on a tie the one that resets last), and the tone of the tightest. Accounts that were never read leave it unknown.
 * A stored reading (the Antigravity CLI) counts with the windows AgentOS uses while their value is known (ownWindows, windowLeft); an old,
 * failed or already reset one is left out. For display only: nothing that chooses a model or an account reads this.
 */
export function quotaSummary(usages:NativeUsages|null,now:number,extra:{readAt?:string|null;error?:string|null}={}):NativeStatusbarQuota{
 let fiveHour:NativeQuotaPick|null=null,sevenDay:NativeQuotaPick|null=null,tightest:NativeQuotaPick|null=null,familyFive:NativeQuotaPick|null=null,familySeven:NativeQuotaPick|null=null,accounts=0;
 for(const provider of usages?.providers??[])for(const account of provider.accounts){
  accounts++;
  // An account the provider refused has no windows but nothing left; one never read stays unknown.
  const windows=ownWindows(account);
  if(!windows.length){if(account.state==='exhausted')tightest=tighter(tightest,{provider:provider.key,providerName:provider.name,connectionId:account.connectionId,account:account.label,label:'거부됨',remaining:0,resetsAt:null});continue;}
  for(const window of windows){
   const remaining=windowLeft(account,window,now);
   if(remaining===null)continue;
   const pick:NativeQuotaPick={provider:provider.key,providerName:provider.name,connectionId:account.connectionId,account:account.label,label:window.label,remaining,resetsAt:window.resetsAt};
   tightest=tighter(tightest,pick);
   const span=windowSpan(window),whole=general(window.label);
   if(span==='5h'){if(whole)fiveHour=tighter(fiveHour,pick);else familyFive=tighter(familyFive,pick);}
   else if(span==='7d'){if(whole)sevenDay=tighter(sevenDay,pick);else familySeven=tighter(familySeven,pick);}
  }
 }
 // Model-family windows ("7d Opus") stand for the span only when no account reports a general one.
 fiveHour??=familyFive;sevenDay??=familySeven;
 // A stored reading says its own age beside its account (it stays old while the CLI is signed out); this is the age of the others.
 const checkedAt=usages?.providers.flatMap(provider=>provider.accounts.map(account=>account.stored?null:account.checkedAt)).filter((value):value is string=>!!value).sort()[0]??null;
 const tone:NativeQuotaTone=!accounts?'none':tightest?quotaTone(tightest.remaining):'unknown';
 return {tone,fiveHour,sevenDay,tightest,accounts,checkedAt,readAt:extra.readAt??null,error:extra.error??null,pending:false,usages};
}

export {formatElapsed} from './stored-quota.ts';
/** "1:24": hours and minutes of activity. */
export const formatActiveTime=(ms:number)=>{const minutes=Math.max(0,Math.floor(ms/60_000));return Math.floor(minutes/60)+':'+String(minutes%60).padStart(2,'0');};
