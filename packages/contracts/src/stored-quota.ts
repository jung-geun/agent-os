import {antigravityOtherKey} from './antigravity-gemini.ts';
import {usageRemaining,usageResetIn,type NativeUsageAccount,type NativeUsageWindow,type NativeUsages} from './native-agent.ts';

/*
 * Quota figures that come from a stored reading (NativeUsageAccount.stored): what the Antigravity CLI said last. Control reads it again in
 * the background without waiting for a quota view (the Control leader's quota polling), and the owner can also request a reading.
 * No view
 * waits for it, and it fails while the CLI is signed out, so what is shown may be old. Every view and the menu bar's summary go
 * through these functions, so an old, failed or already reset reading never counts as what is left now.
 */

/** "12분", "1시간 5분", "40초": how long something has been running, or how old it is. */
export function formatElapsed(ms:number):string{
 const seconds=Math.max(0,Math.floor(ms/1000));
 if(seconds<60)return seconds+'초';
 const minutes=Math.floor(seconds/60);
 if(minutes<60)return minutes+'분';
 const hours=Math.floor(minutes/60);
 if(hours<24)return hours+'시간'+(minutes%60?' '+minutes%60+'분':'');
 return Math.floor(hours/24)+'일'+(hours%24?' '+hours%24+'시간':'');
}

/** A stored reading older than this no longer says what is left now (the shortest window is five hours). */
export const storedQuotaMaxAgeMs=60*60_000;
type Account=Pick<NativeUsageAccount,'stored'|'checkedAt'>;
/** `live`: read by the overview itself. `text`: the line shown under the account ('' when there is nothing to add). */
export type QuotaReading={state:'live'|'fresh'|'stale'|'failed'|'unread';text:string};
export function quotaReading(account:Account,now:number):QuotaReading{
 if(!account.stored)return {state:'live',text:''};
 const at=account.checkedAt===null?NaN:Date.parse(account.checkedAt),age=now-at;
 const ago=Number.isFinite(age)?(age<60_000?'방금':formatElapsed(age)+' 전'):'';
 if(account.stored.problem!==null)return {state:'failed',text:'한도를 읽지 못했습니다'+(ago?' ('+ago+')':'')+': '+account.stored.problem};
 if(account.checkedAt===null)return {state:'unread',text:'아직 한도를 읽지 않았습니다.'};
 // A clock that runs a little apart is no reason to distrust a reading; a time far ahead is.
 if(!Number.isFinite(age)||age>storedQuotaMaxAgeMs||age<-5*60_000)return {state:'stale',text:'오래된 기록'+(ago&&age>0?' ('+ago+')':'')+' · 자동으로 다시 읽습니다'};
 return {state:'fresh',text:ago+(ago==='방금'?' 읽음':'에 읽음')};
}
/** Whole percent left of a window now; null when that is not known (an old or failed stored reading, or one from before the reset). */
export function windowLeft(account:Account,window:NativeUsageWindow,now:number):number|null{
 const state=quotaReading(account,now).state;
 if(state==='live')return usageRemaining(window,now);
 if(state!=='fresh'||window.resetsAt!==null&&window.resetsAt*1000<=now)return null;
 return usageRemaining(window,now);
}
const resetText=(resetsAt:number,now:number)=>{const left=usageResetIn(resetsAt,now);return left==='지금'?'곧 초기화':left+' 뒤 초기화';};
/** How a window reads: what is left (`left` null: unknown), its text, and when it resets. */
export function windowView(account:Account,window:NativeUsageWindow,now:number):{left:number|null;value:string;reset:string}{
 const left=windowLeft(account,window,now),passed=window.resetsAt!==null&&window.resetsAt*1000<=now;
 if(!account.stored)return {left,value:left+'%',reset:passed?'초기화됨':window.resetsAt===null?'':resetText(window.resetsAt,now)};
 return {left,value:left!==null?left+'%':passed?'알 수 없음':'이전 '+usageRemaining(window,now)+'%',
  reset:window.resetsAt===null?'초기화 시각 알 수 없음':passed?'초기화됨 · 곧 다시 읽습니다':resetText(window.resetsAt,now)};
}
const otherGroup=(window:NativeUsageWindow)=>window.key.startsWith(antigravityOtherKey);
/** The windows the account's own runs use: AgentOS runs only Gemini through the Antigravity CLI, which also reports a Claude·GPT group. */
export function ownWindows(account:Pick<NativeUsageAccount,'stored'|'windows'>):NativeUsageWindow[]{
 return account.stored?account.windows.filter(window=>!otherGroup(window)):account.windows;
}
/** One line on the quota groups AgentOS never uses, for the views with room for it; '' when there are none or what is left is not known. */
export function otherQuotaText(account:Pick<NativeUsageAccount,'stored'|'checkedAt'|'windows'>,now:number):string{
 const known=account.stored?account.windows.filter(otherGroup).flatMap(window=>{const left=windowLeft(account,window,now);return left===null?[]:[window.label+' '+left+'% 남음'];}):[];
 return known.length?'AgentOS가 쓰지 않는 별도 한도: '+known.join(' · '):'';
}
/**
 * The overview for a client from before `stored`, which refuses unknown fields and reads every window as current: the field is left out
 * with the windows whose value is not known, so such a client says "아직 한도를 읽지 않았습니다" instead of an old number, and with the
 * groups AgentOS never uses, which it could not tell from the account's own.
 */
export function withoutStored(usages:NativeUsages,now:number):NativeUsages{
 return {...usages,providers:usages.providers.filter(provider=>!provider.sharedQuota||provider.accounts.length>0).map(({sharedQuota:_shared,...provider})=>({...provider,accounts:provider.accounts.map(account=>{
  if(!account.stored)return account;
  const {stored:_stored,...rest}=account,windows=ownWindows(account).filter(window=>windowLeft(account,window,now)!==null);
  return {...rest,windows,state:windows.length?account.state:'unknown' as const};
 })}))};
}
