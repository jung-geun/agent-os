import {connectionKindOf} from '@agent-os/contracts/model-connection-guide';
import {usageResetIn,type NativeModelChoice,type NativeModelProvider,type NativeUsageAccount,type NativeUsageProvider,type NativeUsageState,type NativeUsageWindow,type NativeUsages} from '@agent-os/contracts/native-agent';
import {antigravityGemini,antigravityOtherKey,antigravitySharedQuotaFamilies,antigravitySharedQuotaLabel,antigravitySharedWindows,antigravityWindows,type AntigravityUsage} from '@agent-os/contracts/antigravity-gemini';
import {ownWindows,quotaReading,windowLeft,windowView} from '@agent-os/contracts/stored-quota';
import {connectionFamilyId,groupProviders,providerKey,selectorModelOptions,type ProviderGroup} from '@agent-os/contracts/model-catalog';
import {exhaustedAt,payPerUse,rankAccounts,usageRejected,type RouterConnection} from './native-model-router.ts';
import type {AccountWeight,BalancerMode} from './native-account-balancer.ts';
import {healthText,quarantined} from './provider-health.ts';
import {readResetPasses,resetPassSummary} from '@agent-os/contracts/reset-passes';

/**
 * What `/model` offers as a form and what `/usages` shows, from the central model connections: pure functions over the same
 * connection list the router ranks accounts with.
 */

export type OverviewConnection=RouterConnection&{plan?:{name?:string;detail?:string;email?:string;known?:boolean};
 /** The last `agy usage` reading (antigravity-model-connections.ts). Shown only: kept apart from `account.usage`, which the router and the balancer read. */
 antigravityUsage?:AntigravityUsage};
const clip=(value:string,max:number)=>{
 if(value.length<=max)return value;
 let out='';
 for(const point of value){if(out.length+point.length>max-1)break;out+=point;}
 return out+'…';
};

/** The provider part of a `/model <provider>/<model>` choice: its provider id, or the connection id when it names no provider. */
export const choiceScope=(group:Pick<ProviderGroup<RouterConnection>,'providerId'|'connections'>)=>group.providerId??group.connections[0]!.id;

type CurrentModel={provider:string;model:string;scope?:string|undefined};
function pickerChoices(group:ProviderGroup<OverviewConnection>,current:CurrentModel|null,own:boolean){
 return selectorModelOptions(group).flatMap(({model,scope,transport})=>{
  const value=scope+'/'+model.id;
  if(value.length>100)return [];
  const selected=group.key===current?.provider&&model.id===current.model&&(!transport||scope===current.scope);
  return [{choice:{value,label:clip((model.name??model.id)+(transport?' · '+transport:''),100),group:clip(group.label,100),description:clip(model.name&&model.name!==model.id?model.id:group.label,100),current:own&&selected},selected}];
 });
}

/**
 * The choices of a model form (Discord's select menu takes at most 25): "follow the default" first, then each provider's models
 * in model-catalog order. When there are more models than room, every provider keeps an even share and the model in use always stays.
 */
export function modelChoices(groups:readonly ProviderGroup<OverviewConnection>[],{current,own,fallback,limit=25}:{current:CurrentModel|null;own:boolean;fallback:string;limit?:number}):NativeModelChoice[]{
 const room=limit-1,options=groups.map(group=>pickerChoices(group,current,own));
 const total=options.reduce((sum,items)=>sum+items.length,0);
 const share=total<=room?Infinity:Math.max(1,Math.floor(room/Math.max(1,groups.length)));
 const picked=options.map(items=>keepCurrent(items,share));
 let left=room-picked.reduce((sum,items)=>sum+items.length,0);
 for(const [index,items] of options.entries()){
  const keep=picked[index]!;
  for(const item of items){if(left<=0)break;if(!keep.includes(item)){keep.push(item);left--;}}
  keep.sort((a,b)=>items.indexOf(a)-items.indexOf(b));
 }
 const choices:NativeModelChoice[]=[{value:'default',label:'기본 모델 따르기',group:'',description:clip('지금 기본: '+fallback,100),current:!own}];
 return [...choices,...picked.flatMap(items=>items.map(({choice})=>choice))].slice(0,limit);
}
function keepCurrent<T extends {selected:boolean}>(items:readonly T[],limit:number){
 const kept=items.slice(0,limit),using=items.find(item=>item.selected);
 if(using&&!kept.includes(using)&&limit>0){kept.pop();kept.push(using);}
 return kept;
}

/** The two-step form: one menu entry per family, naming the transport on each Gemini model choice. */
export function modelProviders(groups:readonly ProviderGroup<OverviewConnection>[],{current,own,limit=24}:{current:CurrentModel|null;own:boolean;limit?:number}):NativeModelProvider[]{
 const providers:NativeModelProvider[]=[];
 for(const group of groups){
  const scope=choiceScope(group);
  if(scope.length>98)continue;
  const options=pickerChoices(group,current,own),keep=keepCurrent(options,25);
  if(!keep.length)continue;
  const accounts=group.connections.length,inUse=group.key===current?.provider;
  const plan=accounts===1?planName(group.connections[0]!):null,using=options.find(item=>item.selected)?.choice;
  providers.push({value:scope,label:clip(group.label,100),current:inUse,
   description:clip(['모델 '+group.models.length+'개',accounts>1?'계정 '+accounts+'개'+(group.key==='google'?'':' 자동 분산'):plan,inUse&&using?(own?'사용 중: ':'기본: ')+using.label:''].filter(Boolean).join(' · '),100),
   models:keep.map(({choice})=>choice)});
 }
 if(providers.length<=limit)return providers;
 const kept=providers.slice(0,limit),using=providers.find(item=>item.current);
 if(using&&!kept.includes(using)){kept.pop();kept.push(using);}
 return kept;
}

const durations:[number,string][]=[[18000,'5h'],[604800,'7d'],[2592000,'30d'],[86400,'1d']];
function windowLabel(key:string,seconds:number|undefined):string{
 const known=seconds!==undefined?durations.find(([value])=>Math.abs(value-seconds)<=60)?.[1]:undefined;
 const base=known??(seconds!==undefined?(seconds>=86400?Math.round(seconds/86400)+'d':Math.round(seconds/3600)+'h'):key==='fiveHour'?'5h':key==='sevenDay'?'7d':/thirty|30/i.test(key)?'30d':/seven|7/i.test(key)?'7d':/five|5/i.test(key)?'5h':key);
 // A window for one model family ("sevenDayOpus", "seven_day_fable") names the family.
 const family=/(opus|sonnet|haiku|fable|mythos|sol|terra|luna|astra)/i.exec(key.replace(/^(fiveHour|sevenDay)$/,''))?.[1];
 return clip(family?base+' '+family[0]!.toUpperCase()+family.slice(1).toLowerCase():base,40);
}
const windowOrder=(window:NativeUsageWindow)=>({'5h':0,'1d':1,'7d':2,'30d':3} as Record<string,number>)[window.label.split(' ')[0]!]??4;
/** Every quota window a reading carries: the 5-hour and 7-day ones, and any other the provider reported (per model, 30 days …). */
function windowsOf(usage:Record<string,unknown>|undefined):NativeUsageWindow[]{
 if(!usage)return [];
 const out:NativeUsageWindow[]=[];
 for(const [key,value] of Object.entries(usage)){
  if(!value||typeof value!=='object')continue;
  const window=value as {usedPercent?:unknown;resetsAt?:unknown;windowSeconds?:unknown};
  if(typeof window.usedPercent!=='number'||!Number.isFinite(window.usedPercent))continue;
  out.push({key:clip(key,40),label:windowLabel(key,typeof window.windowSeconds==='number'?window.windowSeconds:undefined),usedPercent:Math.max(0,Math.min(100,window.usedPercent)),resetsAt:typeof window.resetsAt==='number'?window.resetsAt:null,windowSeconds:typeof window.windowSeconds==='number'&&window.windowSeconds>0?window.windowSeconds:/seven|7d|week/i.test(key)?604800:/five|5h/i.test(key)?18000:null});
 }
 return out.sort((a,b)=>windowOrder(a)-windowOrder(b)||a.label.localeCompare(b.label,'en')).slice(0,12);
}
/** "Max 20x", "Team 5x", "Pro": the plan without the service name; null when the credential cannot tell. */
export function planName(connection:OverviewConnection):string|null{
 const plan=connection.plan,usagePlan=(connection.account?.usage as {plan?:unknown}|undefined)?.plan;
 if(plan?.name&&plan.known!==false)return clip([plan.name.replace(/^(Claude|ChatGPT|OpenAI|Codex)\s+/i,''),plan.detail].filter(Boolean).join(' '),100);
 if(typeof usagePlan==='string'&&usagePlan)return clip(usagePlan[0]!.toUpperCase()+usagePlan.slice(1),100);
 return null;
}
function accountState(connection:OverviewConnection,windows:readonly NativeUsageWindow[],now:number):NativeUsageState{
 const usage=connection.account?.usage;
 if(connection.account?.state==='rejected'||usageRejected(connection,now))return 'exhausted';
 if(!usage||!windows.length)return 'unknown';
 const live=windows.filter(window=>window.resetsAt===null||window.resetsAt*1000>now);
 if(live.some(window=>window.usedPercent>=exhaustedAt))return 'exhausted';
 if(usage.status==='allowed_warning'||live.some(window=>window.usedPercent>=80))return 'warn';
 return 'ok';
}
/** State, age and windows of an account's reading: the provider's own, or the one the Antigravity CLI connection keeps (stored-quota.ts). */
function readingOf(connection:OverviewConnection,now:number):Pick<NativeUsageAccount,'state'|'checkedAt'|'windows'|'stored'>{
 if(connection.providerId!==antigravityGemini.providerId){
  const windows=windowsOf(connection.account?.usage as Record<string,unknown>|undefined);
  return {state:accountState(connection,windows,now),checkedAt:connection.account?.usage?.checkedAt??null,windows};
 }
 const usage=connection.antigravityUsage,windows:NativeUsageWindow[]=antigravityWindows(usage).filter(window=>!window.key.startsWith(antigravityOtherKey));
 // The CLI's Claude·GPT group is a separate quota this connection never uses: it neither makes the account full nor stands for its own.
 const own=windows;
 const problem=!usage||own.length?null:clip(usage.available?'CLI가 Gemini의 남은 한도를 퍼센트로 알려 주지 않았습니다':usage.reason??'이유를 알 수 없습니다',300);
 const account={windows,checkedAt:usage?.checkedAt??null,stored:{problem}};
 const known=own.filter(window=>windowLeft(account,window,now)!==null);
 const state=!known.length?'unknown':known.some(window=>window.usedPercent>=exhaustedAt)?'exhausted':known.some(window=>window.usedPercent>=80)?'warn':'ok';
 return {...account,state};
}
function providerState(accounts:readonly NativeUsageAccount[]):NativeUsageState{
 if(accounts.every(item=>item.state==='exhausted'))return 'exhausted';
 if(accounts.every(item=>item.state==='unknown'))return 'unknown';
 return accounts.some(item=>item.state==='warn'||item.state==='exhausted')?'warn':'ok';
}

/**
 * Every signed-in provider with its accounts: plan, each quota window, and how new runs of the model in use (the conversation's own
 * model for its provider, otherwise the provider's first model a sign-in offers: a newer one only an API key offers would show the key as next) are spread over its accounts: each account's weight
 * and share from `balance` (native-account-balancer.ts), `preferred` the account with the largest share. Without `balance`,
 * `preferred` is the first account of the older priority order.
 */
export function usageOverview(connections:readonly OverviewConnection[],{now=Date.now(),current=null,cooling=new Map<string,number>(),first=null,balance}:{now?:number;current?:{connectionId:string;model:string}|null;cooling?:ReadonlyMap<string,number>;first?:string|null;balance?:(requested:{connectionId:string;model:string})=>{mode:BalancerMode;accounts:AccountWeight[]}}={}):NativeUsages{
 let mode:BalancerMode|undefined;
 const bound=current?connections.find(item=>item.id===current.connectionId):undefined,boundKey=bound?providerKey(bound):null;
 // Which accounts share runs is decided per provider (providerKey), as the router does it; the families only group what is shown.
 const routed=groupProviders(connections).map(group=>{
  const alone=group.connections.length<2;
  const model=current&&boundKey===group.key&&group.models.some(item=>item.id===current.model)?current.model:(group.models.find(item=>group.connections.some(connection=>item.connectionIds.includes(connection.id)&&!payPerUse(connection)))??group.models[0])?.id;
  const ids=group.models.find(item=>item.id===model)?.connectionIds;
  const preferredRoute=group.connections.find(item=>ids?.includes(item.id)&&!payPerUse(item));
  const requested=model&&ids?{connectionId:preferredRoute?.id??ids[0]!,model}:null;
  // The Antigravity CLI is never balanced: its account has no weight, share or "next run" to show.
  const weighed=requested&&balance&&group.providerId!==antigravityGemini.providerId?balance(requested):undefined;
  if(weighed)mode??=weighed.mode;
  const rows=new Map((weighed?.accounts??[]).map(row=>[row.connectionId,row]));
  const top=weighed?.accounts.filter(row=>row.share>0).sort((a,b)=>b.share-a.share)[0]?.connectionId;
  return {group,alone,rows,mode:weighed?.mode,preferred:requested&&!alone?(weighed?top:rankAccounts(connections,requested,{now,cooling})[0]?.id):undefined};
 });
 const providers:NativeUsageProvider[]=groupProviders(connections,{first:first===null?null:connectionFamilyId(first),geminiFamily:true}).map(family=>{
  const accounts=family.connections.map(connection=>{
   const own=routed.find(item=>item.group.connections.includes(connection))!,row=own.rows.get(connection.id);
   const email=connection.plan?.email??/[^\s·]+@[^\s·]+/.exec(connection.label??'')?.[0];
   const issue=quarantined(connection,undefined,now)?healthText(connection.health):null;
   return {connectionId:connection.id,label:clip(email??connection.label??connection.id,200),plan:planName(connection),...readingOf(connection,now),connectionKind:connectionKindOf({methodId:connection.methodId??'',plan:connection.plan}),preferred:connection.id===own.preferred,cooling:(cooling.get(connection.id)??0)>now||row?.blocked==='cooling',
    // An account shown beside another transport's shares its runs with nobody: no share to show.
    ...own.alone&&family.connections.length>1?{}:balanceOf(row,own.mode),...issue?{issue:clip(issue,400)}:{}};
  });
  return {key:clip(family.key,200),name:clip(family.label,200),state:providerState(accounts),accounts};
 });
 const agy=connections.find(connection=>connection.providerId===antigravityGemini.providerId&&connection.status==='configured')?.antigravityUsage;
 const sharedWindows=antigravitySharedWindows(agy);
 if(agy&&sharedWindows.length){
  const sharedQuota={source:'antigravity' as const,checkedAt:agy.checkedAt,windows:sharedWindows};
  for(const {key,name} of antigravitySharedQuotaFamilies){
   const provider=providers.find(item=>item.key===key);
   if(provider)provider.sharedQuota=sharedQuota;
   else providers.push({key,name,state:'unknown',accounts:[],sharedQuota});
  }
 }
 // Older clients use a closed enum here. Drain displays its reasons without a share or legacy mode hint.
 return {checkedAt:new Date(now).toISOString(),providers,...mode&&mode!=='drain'?{balancer:mode}:{}};
}
const balanceOf=(row:AccountWeight|undefined,mode:BalancerMode|undefined)=>row?{...mode==='drain'?{}:{weight:Math.round(row.weight*100)/100,share:row.share},manualWeight:row.factors.manual,tier:row.tier,...row.why?{why:row.why.slice(0,200)}:{}}:{};
/** " · 분배 62%" (weight), " · 분배 0% (소진)", " · 사용 안 함 (가중치 0)". */
function shareText(account:NativeUsageAccount,several:boolean):string{
 if(account.issue&&several&&account.share===0)return ' · 분배 0% (연결 문제)';
 if(account.share===undefined)return account.preferred?' ← 다음 실행':'';
 if(!several)return '';
 if(account.manualWeight===0)return ' · 사용 안 함 (가중치 0)';
 return ' · 분배 '+account.share+'%'+(account.weight!==undefined&&account.share>0?' (w '+account.weight+(account.manualWeight!==undefined&&account.manualWeight!==1?', 수동 ×'+account.manualWeight:'')+')':account.state==='exhausted'?' (소진)':account.cooling?'':' (대기)');
}

export const resetIn=usageResetIn;
export const stateMarks:Record<NativeUsageState,string>={ok:'✓',warn:'!',exhausted:'✗',unknown:'?'};
/** Ten cells for what is left of a window: "███████░░░". */
export const textBar=(remaining:number)=>{const filled=Math.max(0,Math.min(10,Math.round(remaining/10)));return '█'.repeat(filled)+'░'.repeat(10-filled);};

/**
 * One line per account that holds reset passes ("초기화권 2장 (가장 빠른 만료 3일 뒤)", reset-passes.ts), by connection id. Text only:
 * the `/usages` data keeps its shape, so an older console reading a newer answer is not affected.
 */
export function resetPassNotes(connections:readonly OverviewConnection[],now=Date.now()):Map<string,string>{
 const notes=new Map<string,string>();
 for(const connection of connections){
  const line=resetPassSummary(readResetPasses((connection.account?.usage as {resetPasses?:unknown}|undefined)?.resetPasses),now);
  if(line)notes.set(connection.id,line);
 }
 return notes;
}
/** `/usage` of a conversation on the Antigravity CLI: its own windows from the stored reading, in one line. */
export function storedQuotaLine(connection:OverviewConnection,now=Date.now()):string{
 const account=readingOf(connection,now),reading=quotaReading(account,now);
 return '구독 한도: '+[...ownWindows(account).map(window=>{const {left,value,reset}=windowView(account,window,now);return window.label+' '+value+(left===null?'':' 남음')+' ('+reset+')';}),reading.text.replace(/\.$/,'')].join(' · ')+'.';
}
/** The overview as text for a chat channel: one code block with a text bar per window; `notes` adds a line under an account (reset passes). */
export function usagesText(usages:NativeUsages,now=Date.parse(usages.checkedAt),notes?:ReadonlyMap<string,string>):string{
 if(!usages.providers.length)return '로그인된 AI 프로바이더가 없습니다. AI 프로바이더 앱에서 연결하세요.';
 const lines:string[]=[];
 for(const provider of usages.providers){
  lines.push(provider.name+' '+stateMarks[provider.state]);
  for(const account of provider.accounts){
   lines.push(' '+account.label+(account.plan?' ('+account.plan+')':'')+' '+stateMarks[account.state]+shareText(account,provider.accounts.length>1)+(account.cooling?' · '+(account.why??'한도 오류로 잠시 쉼'):''));
   if(account.share===undefined&&account.why&&!account.cooling)lines.push('  '+account.why);
   if(account.issue)lines.push('  ⚠ '+account.issue);
   const reading=quotaReading(account,now);
   if(reading.text)lines.push('  '+reading.text);
   else if(!account.windows.length)lines.push('  '+(account.state==='exhausted'?'프로바이더가 거부함':'한도 기록 없음 (아직 확인 전)'));
   const windows=ownWindows(account),width=Math.max(3,...windows.map(window=>window.label.length));
   for(const window of windows){
    const {left,value,reset}=windowView(account,window,now),live=!account.stored;
    if(left===null)lines.push('  '+window.label.padEnd(width)+' '+value+' · '+reset);
    else lines.push('  '+window.label.padEnd(width)+' '+textBar(left)+' '+String(left).padStart(3)+'% 남음'+(reset?' · '+(live?reset.replace(/ 뒤 초기화$/,''):reset):''));
   }
   const note=notes?.get(account.connectionId);
   if(note)lines.push('  '+note);
  }
  if(provider.sharedQuota){
   const shared={checkedAt:provider.sharedQuota.checkedAt,stored:{problem:null}};
   lines.push(' '+antigravitySharedQuotaLabel);
   for(const window of provider.sharedQuota.windows){
    const {left,value,reset}=windowView(shared,window,now);
    lines.push('  '+window.label+' '+(left===null?'':textBar(left)+' ')+value+(reset?' · '+reset:''));
   }
   lines.push('  '+quotaReading(shared,now).text);
  }
 }
 const checked=usages.providers.flatMap(provider=>provider.accounts.map(account=>account.checkedAt)).filter((value):value is string=>!!value).sort()[0];
 return '**연결된 프로바이더 사용량**\n```\n'+lines.join('\n')+'\n```\n-# ✓ 여유 · ! 80% 이상 사용 · ✗ 소진/거부 · ? 확인 전'+(checked?' · 가장 오래된 기록 '+new Date(checked).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'')+(usages.balancer==='priority'?' · 계정 분산: priority (한도 기간이 먼저 끝나는 계정에 몰아 씀)':usages.balancer?' · 분배 %는 새 실행·하위 에이전트가 각 계정에 가는 비율(가중치: 남은 한도·리셋 시각·플랜·수동 가중치·오류·진행 중 실행)':' · "← 다음 실행"은 계정 분산이 다음에 고를 계정');
}
