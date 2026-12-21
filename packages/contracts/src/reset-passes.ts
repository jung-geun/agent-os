import {z} from 'zod';

/*
 * Reset passes ("초기화권") of a subscription connection, as Control and the web console see them: the reading the provider
 * package attaches to a quota reading (packages/providers/src/reset-passes.ts), the four modes, and the words both sides show.
 * Everything is read loosely: a reading written by a newer or older generation must never fail a list.
 */

/**
 * What AgentOS does with the reset passes of an account (agent.resetPassMode, docs/reset-passes.md):
 *  - `auto-on-exhausted`  uses one when the account is out of quota and no other subscription of the provider can take the run.
 *  - `before-expiry`      uses one when it expires within agent.resetPassExpiryMinutes (30), whatever quota is left (if the provider allows).
 *  - `notify-only`        never uses one; tells the owner once (default).
 *  - `ignore`             never uses one and never tells; the passes are only shown.
 */
export const resetPassModes=['auto-on-exhausted','before-expiry','notify-only','ignore'] as const;
export type ResetPassMode=typeof resetPassModes[number];
export const ResetPassModeSchema=z.enum(resetPassModes);
export const resetPassDefaultMode:ResetPassMode='notify-only';
export const resetPassAutoModes:readonly ResetPassMode[]=['auto-on-exhausted','before-expiry'];
/** Kept for the hour-based setting and files older generations read (agent.resetPassExpiryHours); the lead time is kept in minutes. */
export const resetPassExpiryHours={min:1,max:336,default:24} as const;
/** How long before a pass expires it counts as "about to expire" (owner, 2026-12-21: use it 30 minutes before it expires). */
export const resetPassExpiryMinutes={min:1,max:20160,default:30} as const;
/** "30분", "2시간", "1시간 30분": the lead time in words. */
export const resetPassLeadLabel=(minutes:number)=>{const total=Math.max(0,Math.round(minutes)),h=Math.floor(total/60),m=total%60;return h&&m?h+'시간 '+m+'분':h?h+'시간':total+'분';};
export const resetPassModeLabels:Record<ResetPassMode,string>={'auto-on-exhausted':'한도 소진 시 자동 사용','before-expiry':'만료 임박 시 자동 사용','notify-only':'알림만','ignore':'무시'};
export const resetPassModeHelp:Record<ResetPassMode,string>={
 'auto-on-exhausted':'이 계정의 한도가 다 닳고 같은 프로바이더의 다른 구독 계정으로도 넘길 수 없을 때 초기화권을 자동으로 쓰고 실행을 이어 갑니다.',
 'before-expiry':'초기화권이 곧 만료되면(기본 만료 30분 전) 남은 한도와 관계없이 자동으로 씁니다. 서비스가 지금은 쓸 수 없다고 하면 알리기만 합니다.',
 'notify-only':'자동으로 쓰지 않습니다. 초기화권이 생기거나 만료가 가까워지면 한 번씩 알립니다.',
 'ignore':'자동으로 쓰지 않고 알리지도 않습니다. 이 화면에만 표시합니다.',
};

export const ResetPassKind=z.enum(['five_hour','weekly','full','unknown']);
export type ResetPassKind=z.infer<typeof ResetPassKind>;
export const resetPassKindLabels:Record<ResetPassKind,string>={five_hour:'5시간 한도 초기화',weekly:'주간 한도 초기화',full:'전체 초기화(5시간+주간)',unknown:'초기화(종류 알 수 없음)'};
export const ResetPassSupport=z.enum(['ok','none','ineligible','no_scope','unsupported','unknown']);
export type ResetPassSupport=z.infer<typeof ResetPassSupport>;
const text=(max:number)=>z.string().max(max).optional().catch(undefined),flag=z.boolean().optional().catch(undefined);
export const ResetPass=z.looseObject({id:z.string().min(1).max(120),kind:ResetPassKind.catch('unknown'),label:text(200),count:z.number().int().min(0).max(999).catch(0),expiresAt:text(40),usableNow:flag,requiresLimit:flag,
 clears:z.array(z.string().max(60)).max(20).optional().catch(undefined),blockedBy:text(60)});
export type ResetPass=z.infer<typeof ResetPass>;
export const ResetPassReading=z.looseObject({checkedAt:z.string().max(40),support:ResetPassSupport.catch('unknown'),
 // One unreadable row is left out; it never empties the list.
 passes:z.array(z.unknown()).max(50).catch([]).transform(rows=>rows.flatMap(row=>{const parsed=ResetPass.safeParse(row);return parsed.success?[parsed.data]:[];})),
 total:z.number().int().min(0).max(9999).optional().catch(undefined),next:text(120),atLimit:flag,cooldownUntil:text(40),reason:text(60)});
export type ResetPassReading=z.infer<typeof ResetPassReading>;
/** The reading a connection carries (`account.usage.resetPasses`), or null when there is none or it cannot be read. */
export function readResetPasses(value:unknown):ResetPassReading|null{
 if(value===undefined||value===null)return null;
 const parsed=ResetPassReading.safeParse(value);
 return parsed.success?parsed.data:null;
}
/** The passes that still hold a reset and have not expired at `now`. */
export const liveResetPasses=(reading:ResetPassReading|null|undefined,now:number):ResetPass[]=>(reading?.passes??[]).filter(pass=>pass.count>0&&!(pass.expiresAt&&Date.parse(pass.expiresAt)<=now));
/** Resets available in total: the rows' sum, or the provider's own count when it lists no rows. */
export function resetPassCount(reading:ResetPassReading|null|undefined,now:number):number{
 if(!reading||reading.support!=='ok')return 0;
 const live=liveResetPasses(reading,now);
 return live.length?live.reduce((sum,pass)=>sum+pass.count,0):reading.passes.length?0:reading.total??0;
}
/** The soonest expiry among the live passes (epoch ms), or null when none names one. */
export function resetPassSoonest(reading:ResetPassReading|null|undefined,now:number):number|null{
 const times=liveResetPasses(reading,now).map(pass=>pass.expiresAt?Date.parse(pass.expiresAt):NaN).filter(Number.isFinite);
 return times.length?Math.min(...times):null;
}
/** "3일 뒤", "5시간 뒤", "40분 뒤", "곧". */
export function resetPassIn(at:number,now:number):string{
 const minutes=Math.round((at-now)/60000);
 if(minutes<=1)return '곧';
 if(minutes<60)return minutes+'분 뒤';
 const hours=Math.round(minutes/60);
 if(hours<48)return hours+'시간 뒤';
 return Math.round(hours/24)+'일 뒤';
}
/** "2장 (가장 빠른 만료 3일 뒤)", "2장", "없음", or why it is not known. Without the leading word. */
export function resetPassState(reading:ResetPassReading|null|undefined,now:number):string{
 if(!reading)return '아직 확인하지 않았습니다';
 switch(reading.support){
  case 'no_scope':return '조회 권한 없음 (로그인에 user:profile 권한이 없습니다 — 구독 로그인으로 다시 연결하면 보입니다)';
  case 'unsupported':return '이 연결은 초기화권을 지원하지 않습니다';
  case 'ineligible':return '이 계정은 초기화권 대상이 아닙니다'+(reading.reason?' ('+reading.reason+')':'');
  case 'none':return '없음 (프로바이더가 이 계정에 초기화권 정보를 주지 않았습니다)';
  case 'unknown':return '알 수 없음'+(reading.reason?' ('+reading.reason+')':'');
  default:{
   const count=resetPassCount(reading,now);
   if(!count)return '없음';
   const soonest=resetPassSoonest(reading,now);
   return count+'장'+(soonest===null?'':' (가장 빠른 만료 '+resetPassIn(soonest,now)+')');
  }
 }
}
/** "초기화권 2장 (가장 빠른 만료 3일 뒤)" for a status line; null when there is nothing to hold (none, unknown, never read). */
export function resetPassSummary(reading:ResetPassReading|null|undefined,now:number):string|null{
 return reading?.support==='ok'&&resetPassCount(reading,now)>0?'초기화권 '+resetPassState(reading,now):null;
}

/** GET /api/reset-passes: the settings, each subscription account's passes and mode, and the latest uses. */
export const ResetPassAccountView=z.looseObject({connectionId:z.string(),label:z.string(),providerId:z.string(),mode:ResetPassModeSchema,own:ResetPassModeSchema.nullable(),
 /** True when the default is an automatic mode but this account was connected after the owner chose it: it only notifies until switched on here. */
 held:z.boolean(),reading:ResetPassReading.nullable(),summary:z.string()});
export type ResetPassAccountView=z.infer<typeof ResetPassAccountView>;
export const ResetPassAuditEntry=z.looseObject({at:z.string(),connectionId:z.string(),label:z.string(),passId:z.string(),kind:z.string(),trigger:z.string(),by:z.string(),outcome:z.string(),consumed:z.string().optional(),detail:z.string().optional(),requestId:z.string().optional()});
export type ResetPassAuditEntry=z.infer<typeof ResetPassAuditEntry>;
export const ResetPassOverview=z.looseObject({settings:z.looseObject({mode:ResetPassModeSchema,expiryHours:z.number(),expiryMinutes:z.number().optional(),accounts:z.record(z.string(),ResetPassModeSchema)}),accounts:z.array(ResetPassAccountView),audit:z.array(ResetPassAuditEntry),
 /** What the owner was told lately (also sent to the owner's chat channel), newest first. */
 notices:z.array(z.looseObject({at:z.string(),text:z.string()})).optional().catch(undefined)});
export type ResetPassOverview=z.infer<typeof ResetPassOverview>;
export const resetPassOutcomeLabels:Record<string,string>={reset:'초기화됨',already_used:'이미 사용된 초기화권',not_needed:'지금은 초기화할 한도가 없음',cooldown:'대기 시간 중',ineligible:'대상 아님',unavailable:'사용할 수 없음',rate_limited:'요청이 너무 많음',auth_error:'로그인 문제',error:'결과를 확인하지 못함',skipped:'사용하지 않음'};
