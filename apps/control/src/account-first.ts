import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {FirstChange,FirstDuration} from '@agent-os/contracts/quota-control';
import {liveWindow,quotaWindows,type RouterConnection} from './native-model-router.ts';

/*
 * 먼저 쓰기 (docs/quota-control.md): the one sign-in of a provider the owner wants consumed first, however near or far its reset is.
 *
 * native-account-balancer.ts applies it: a new run, a new sub-agent and a title or summary request of that provider go to the chosen
 * sign-in while it can serve the model, before every weight (plan, urgency, load, the conversation's last account). What it never does:
 *  - move a run that is working (the account a run holds stays until the run ends, or until that account runs out of quota);
 *  - override an exact account pinned for a run (Choice.pinned) or an automation's named account;
 *  - open a way to a pay-per-use key: only sign-ins can be chosen, and while the chosen one is spent the existing order applies.
 * While it is exhausted, refused or signed out the other sign-ins stand in, and the next run after it can serve again returns to it.
 *
 * Reasoning blocks: newer Claude models can only read those the same account made. A change therefore never reaches a run at work: it
 * holds its account, so its tool loop keeps its reasoning. Between runs nothing is lost by moving: the stored transcript never holds
 * reasoning (pi-state.ts durableMessages, native-agent.ts withoutSignedReasoning), whichever account the next run goes to; only the
 * provider's prompt cache starts again. When the chosen account runs out in the middle of a run, failover moves it as it always did:
 * the reasoning so far is left out and the tool loop is written out as text (native-failover.ts carryOver).
 *
 * Kept in a file of its own: an older generation (zero-downtime update, rollback) rewrites native-account-balancer.json without
 * fields it does not know. One entry per provider (`providerId`), read again at every choice so both generations follow a change.
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
export const accountFirstFile='native-account-first.json';
export const AccountFirst=z.object({connectionId:z.string().min(1).max(100),duration:FirstDuration,until:z.string().datetime({offset:true}).nullable(),setAt:z.string().max(40),by:z.string().max(120)});
export type AccountFirst=z.infer<typeof AccountFirst>;
/** Provider id → the sign-in used first. */
export type AccountFirsts=Readonly<Record<string,AccountFirst>>;

export const firstLive=(entry:Pick<AccountFirst,'until'>,now:number)=>entry.until===null||Date.parse(entry.until)>now;
/** The choices still in force at `now`; unreadable entries are left out. */
export async function readAccountFirsts(store:Pick<Store,'get'>|undefined,now=Date.now()):Promise<AccountFirsts>{
 const text=await store?.get(accountFirstFile);
 if(!text)return {};
 let raw:unknown;
 try{raw=JSON.parse(text);}catch{return {};}
 const out:Record<string,AccountFirst>={};
 for(const [family,value] of raw&&typeof raw==='object'&&!Array.isArray(raw)?Object.entries(raw):[]){
  const entry=AccountFirst.safeParse(value);
  if(entry.success&&family.length<=100&&firstLive(entry.data,now))out[family]=entry.data;
 }
 return out;
}

const invalid=(message:string)=>new AppError('invalid_input',message,422);
/** The reset (ms) of the account's running 5-hour or weekly window, or null when none is known. Model-family windows do not count. */
export function windowReset(connection:RouterConnection,which:'fiveHour'|'sevenDay',now:number):number|null{
 const wanted=which==='fiveHour'?18000:604800;
 const window=quotaWindows(connection,'account').find(item=>Math.abs(item.seconds-wanted)<=wanted*0.05&&item.resetsAt!==undefined&&liveWindow(item,now));
 return window?.resetsAt===undefined?null:window.resetsAt*1000;
}
/** The entry for a change, with the time it ends taken from the account's window as it is now. */
export function accountFirstOf(connection:RouterConnection,input:FirstChange,{now,by}:{now:number;by:string}):AccountFirst{
 const change=FirstChange.parse(input);
 let until:string|null=null;
 if(change.duration==='until'){
  until=new Date(change.until!).toISOString();
  if(Date.parse(until)<=now)throw invalid('이미 지난 시각입니다. 앞으로의 날짜·시각을 고르세요.');
 }else if(change.duration!=='manual'){
  const reset=windowReset(connection,change.duration,now);
  if(reset===null)throw invalid((change.duration==='fiveHour'?'열려 있는 5시간 창':'주간 한도')+'의 초기화 시각을 모릅니다. 한도를 새로고침하거나 날짜·시각으로 정하세요.');
  until=new Date(reset).toISOString();
 }
 return {connectionId:connection.id,duration:change.duration,until,setAt:new Date(now).toISOString(),by};
}
/** Sets (or with null clears) the sign-in used first of one provider; entries that ended are dropped with it. */
export async function writeAccountFirst(store:Store,family:string,entry:AccountFirst|null,now=Date.now()):Promise<AccountFirsts>{
 const next:Record<string,AccountFirst>={...await readAccountFirsts(store,now)};
 if(entry)next[family]=AccountFirst.parse(entry);else delete next[family];
 await store.set(accountFirstFile,JSON.stringify(next));
 return next;
}
