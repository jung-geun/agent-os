import {usageRemaining,usageResetIn,type NativeModelChoice,type NativeModelProvider,type NativeUsageAccount,type NativeUsageProvider,type NativeUsageState,type NativeUsageWindow,type NativeUsages} from '@agent-os/contracts/native-agent';
import {groupProviders,providerKey,type ProviderGroup} from '@agent-os/contracts/model-catalog';
import {exhaustedAt,rankAccounts,type RouterConnection} from './native-model-router.ts';
import type {AccountWeight,BalancerMode} from './native-account-balancer.ts';
import {healthText,quarantined} from './provider-health.ts';
import {readResetPasses,resetPassSummary} from '@agent-os/contracts/reset-passes';

/**
 * What `/model` offers as a form and what `/usages` shows, from the central model connections: pure functions over the same
 * connection list the router ranks accounts with.
 */

export type OverviewConnection=RouterConnection&{plan?:{name?:string;detail?:string;email?:string;known?:boolean}};
const clip=(value:string,max:number)=>{
 if(value.length<=max)return value;
 let out='';
 for(const point of value){if(out.length+point.length>max-1)break;out+=point;}
 return out+'…';
};

/** The provider part of a `/model <provider>/<model>` choice: its provider id, or the connection id when it names no provider. */
export const choiceScope=(group:Pick<ProviderGroup<RouterConnection>,'providerId'|'connections'>)=>group.providerId??group.connections[0]!.id;

/**
 * The choices of a model form (Discord's select menu takes at most 25): "follow the default" first, then each provider's models
 * in model-catalog order. When there are more models than room, every provider keeps an even share and the model in use always stays.
 */
export function modelChoices(groups:readonly ProviderGroup<OverviewConnection>[],{current,own,fallback,limit=25}:{current:{provider:string;model:string}|null;own:boolean;fallback:string;limit?:number}):NativeModelChoice[]{
 const room=limit-1,total=groups.reduce((sum,group)=>sum+group.models.length,0);
 const share=total<=room?Infinity:Math.max(1,Math.floor(room/Math.max(1,groups.length)));
 const picked=groups.map(group=>{
  const keep=group.models.slice(0,share===Infinity?undefined:share);
  const using=group.key===current?.provider?group.models.find(model=>model.id===current.model):undefined;
  if(using&&!keep.includes(using)){keep.pop();keep.push(using);}
  return {group,keep};
 });
 // Room a small provider left unused goes to the others, in provider order.
 let left=room-picked.reduce((sum,item)=>sum+item.keep.length,0);
 for(const item of picked){
  for(const model of item.group.models){if(left<=0)break;if(!item.keep.includes(model)){item.keep.push(model);left--;}}
  item.keep.sort((a,b)=>item.group.models.indexOf(a)-item.group.models.indexOf(b));
 }
 const choices:NativeModelChoice[]=[{value:'default',label:'기본 모델 따르기',group:'',description:clip('지금 기본: '+fallback,100),current:!own}];
 for(const {group,keep} of picked)for(const model of keep){
  const value=choiceScope(group)+'/'+model.id;
  if(value.length>100)continue;
  choices.push({value,label:clip(model.name??model.id,100),group:clip(group.label,100),description:clip(group.label+(model.name&&model.name!==model.id?' · '+model.id:''),100),current:own&&group.key===current?.provider&&model.id===current.model});
 }
 return choices.slice(0,limit);
}

/**
 * The two-step model form: one entry per provider (at most `limit`, the provider in use always kept), each with its models in
 * model-catalog order, at most 25 (Discord's select menu), the model in use always kept. Choices too long for Discord are left out.
 */
export function modelProviders(groups:readonly ProviderGroup<OverviewConnection>[],{current,own,limit=24}:{current:{provider:string;model:string}|null;own:boolean;limit?:number}):NativeModelProvider[]{
 const providers:NativeModelProvider[]=[];
 for(const group of groups){
  const scope=choiceScope(group);
  if(scope.length>98)continue;
  const usable=group.models.filter(model=>(scope+'/'+model.id).length<=100);
  const keep=usable.slice(0,25),using=group.key===current?.provider?usable.find(model=>model.id===current.model):undefined;
  if(using&&!keep.includes(using)){keep.pop();keep.push(using);}
  if(!keep.length)continue;
  const accounts=group.connections.length,inUse=group.key===current?.provider;
  const plan=accounts===1?planName(group.connections[0]!):null;
  providers.push({value:scope,label:clip(group.label,100),current:inUse,
   description:clip(['모델 '+group.models.length+'개',accounts>1?'계정 '+accounts+'개 자동 분산':plan,inUse&&using?(own?'사용 중: ':'기본: ')+(using.name??using.id):''].filter(Boolean).join(' · '),100),
   models:keep.map(model=>({value:scope+'/'+model.id,label:clip(model.name??model.id,100),group:clip(group.label,100),description:clip(model.name&&model.name!==model.id?model.id:group.label,100),current:own&&inUse&&model.id===current?.model}))});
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
 if(connection.account?.state==='rejected'||usage?.status==='rejected')return 'exhausted';
 if(!usage||!windows.length)return 'unknown';
 const live=windows.filter(window=>window.resetsAt===null||window.resetsAt*1000>now);
 if(live.some(window=>window.usedPercent>=exhaustedAt))return 'exhausted';
 if(usage.status==='allowed_warning'||live.some(window=>window.usedPercent>=80))return 'warn';
 return 'ok';
}
function providerState(accounts:readonly NativeUsageAccount[]):NativeUsageState{
 if(accounts.every(item=>item.state==='exhausted'))return 'exhausted';
 if(accounts.every(item=>item.state==='unknown'))return 'unknown';
 return accounts.some(item=>item.state==='warn'||item.state==='exhausted')?'warn':'ok';
}

/**
 * Every signed-in provider with its accounts: plan, each quota window, and how new runs of the model in use (the conversation's own
 * model for its provider, otherwise the provider's first model in catalog order) are spread over its accounts: each account's weight
 * and share from `balance` (native-account-balancer.ts), `preferred` the account with the largest share. Without `balance`,
 * `preferred` is the first account of the older priority order.
 */
export function usageOverview(connections:readonly OverviewConnection[],{now=Date.now(),current=null,cooling=new Map<string,number>(),first=null,balance}:{now?:number;current?:{connectionId:string;model:string}|null;cooling?:ReadonlyMap<string,number>;first?:string|null;balance?:(requested:{connectionId:string;model:string})=>{mode:BalancerMode;accounts:AccountWeight[]}}={}):NativeUsages{
 let mode:BalancerMode|undefined;
 const bound=current?connections.find(item=>item.id===current.connectionId):undefined,boundKey=bound?providerKey(bound):null;
 const providers:NativeUsageProvider[]=groupProviders(connections,{first}).map(group=>{
  const model=current&&boundKey===group.key&&group.models.some(item=>item.id===current.model)?current.model:group.models[0]?.id;
  const requested=model?{connectionId:group.models.find(item=>item.id===model)!.connectionIds[0]!,model}:null;
  const weighed=requested&&balance?balance(requested):undefined;
  if(weighed)mode??=weighed.mode;
  const rows=new Map((weighed?.accounts??[]).map(row=>[row.connectionId,row]));
  const top=weighed?.accounts.filter(row=>row.share>0).sort((a,b)=>b.share-a.share)[0]?.connectionId;
  const preferred=requested&&group.connections.length>1?(weighed?top:rankAccounts(connections,requested,{now,cooling})[0]?.id):undefined;
  const accounts=group.connections.map(connection=>{
   const windows=windowsOf(connection.account?.usage as Record<string,unknown>|undefined);
   const email=connection.plan?.email??/[^\s·]+@[^\s·]+/.exec(connection.label??'')?.[0];
   const issue=quarantined(connection,undefined,now)?healthText(connection.health):null;
   return {connectionId:connection.id,label:clip(email??connection.label??connection.id,200),plan:planName(connection),state:accountState(connection,windows,now),checkedAt:connection.account?.usage?.checkedAt??null,windows,preferred:connection.id===preferred,cooling:(cooling.get(connection.id)??0)>now,...balanceOf(rows.get(connection.id)),...issue?{issue:clip(issue,400)}:{}};
  });
  return {key:clip(group.key,200),name:clip(group.label,200),state:providerState(accounts),accounts};
 });
 return {checkedAt:new Date(now).toISOString(),providers,...mode?{balancer:mode}:{}};
}
const balanceOf=(row:AccountWeight|undefined)=>row?{weight:Math.round(row.weight*100)/100,share:row.share,manualWeight:row.factors.manual,tier:row.tier,...row.why?{why:row.why.slice(0,200)}:{}}:{};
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
/** The overview as text for a chat channel: one code block with a text bar per window; `notes` adds a line under an account (reset passes). */
export function usagesText(usages:NativeUsages,now=Date.parse(usages.checkedAt),notes?:ReadonlyMap<string,string>):string{
 if(!usages.providers.length)return '로그인된 AI 프로바이더가 없습니다. AI 프로바이더 앱에서 연결하세요.';
 const lines:string[]=[];
 for(const provider of usages.providers){
  lines.push(provider.name+' '+stateMarks[provider.state]);
  for(const account of provider.accounts){
   lines.push(' '+account.label+(account.plan?' ('+account.plan+')':'')+' '+stateMarks[account.state]+shareText(account,provider.accounts.length>1)+(account.cooling?' · 한도 오류로 잠시 쉼':''));
   if(account.issue)lines.push('  ⚠ '+account.issue);
   if(!account.windows.length)lines.push('  '+(account.state==='exhausted'?'프로바이더가 거부함':'한도 기록 없음 (아직 확인 전)'));
   const width=Math.max(3,...account.windows.map(window=>window.label.length));
   for(const window of account.windows){
    const passed=window.resetsAt!==null&&window.resetsAt*1000<=now,remaining=usageRemaining(window,now),reset=resetIn(window.resetsAt,now);
    lines.push('  '+window.label.padEnd(width)+' '+textBar(remaining)+' '+String(remaining).padStart(3)+'% 남음'+(passed?' · 초기화됨':reset?' · '+reset:''));
   }
   const note=notes?.get(account.connectionId);
   if(note)lines.push('  '+note);
  }
 }
 const checked=usages.providers.flatMap(provider=>provider.accounts.map(account=>account.checkedAt)).filter((value):value is string=>!!value).sort()[0];
 return '**연결된 프로바이더 사용량**\n```\n'+lines.join('\n')+'\n```\n-# ✓ 여유 · ! 80% 이상 사용 · ✗ 소진/거부 · ? 확인 전'+(checked?' · 가장 오래된 기록 '+new Date(checked).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'')+(usages.balancer==='priority'?' · 계정 분산: priority (한도 기간이 먼저 끝나는 계정에 몰아 씀)':usages.balancer?' · 분배 %는 새 실행·하위 에이전트가 각 계정에 가는 비율(가중치: 남은 한도·리셋 시각·플랜·수동 가중치·오류·진행 중 실행)':' · "← 다음 실행"은 계정 분산이 다음에 고를 계정');
}
