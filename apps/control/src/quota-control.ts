import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ActiveHours,FirstChange,OpenChange,QuotaControlOverview,firstDurationOf,firstStateText,fiveHourFirstWait,openCaution,type FirstView,type QuotaControlAccount} from '@agent-os/contracts/quota-control';
import type {Database} from '@agent-os/db';
import type {AccountFirst} from './account-first.ts';
import {accountTier,firstEligible,whyOf,type AccountBalancer,type LiveBalancerSettings} from './native-account-balancer.ts';
import {isFable,payPerUse,type RouterConnection} from './native-model-router.ts';
import {modelUsage,providerName,windowOpenOrigin} from './native-stats.ts';
import {rowJson} from './settings-rows-common.ts';
import {usageHolder,type UsageHolder} from './usage-holder.ts';
import {fiveHourWindow,openLine,type WindowOpener,type WindowOpenerOptions} from './window-opener.ts';

/*
 * The owner's two controls over sign-in quota (docs/quota-control.md) as one service: the web API, the CLI, the settings rows and the
 * `/usages` lines all go through it. 먼저 쓰기 is account-first.ts applied by the balancer; 5시간 창 미리 열기 is window-opener.ts.
 * Owner only. Switching 미리 열기 on needs the caution confirmed, since AgentOS then sends requests by itself.
 */
export interface QuotaControlOptions {
 balancer:Pick<AccountBalancer,'settings'|'setFirst'|'clearFirst'|'weighWith'>;
 models:{connections():Promise<{items:readonly unknown[]}>};
 opener:WindowOpener;
 audit?:((type:string,payload:Record<string,unknown>)=>Promise<void>)|undefined;
 onError?:((error:unknown)=>void)|undefined;
}
const invalid=(message:string)=>new AppError('invalid_input',message,422);
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const iso=(seconds:number|undefined)=>typeof seconds==='number'&&Number.isFinite(seconds)?new Date(seconds*1000).toISOString():null;
type Shown=RouterConnection&{plan?:{email?:string;organization?:string}};
// One e-mail can sign in to several organizations: the organization comes first so that the accounts can be told apart.
const labelOf=(connection:Shown)=>clip([connection.plan?.organization,connection.plan?.email].filter(Boolean).join(' · ')||connection.label||connection.id,200);
/** The accounts the controls are about: signed-in ones. The Antigravity CLI is listed to say why it has no switch. */
const shown=(connection:RouterConnection)=>connection.status==='configured'&&!!connection.providerId&&!payPerUse(connection)&&connection.providerId!=='ollama'
 &&(connection.providerId==='antigravity-cli'||accountTier(connection)!=='api');

export class QuotaControlService {
 constructor(private readonly options:QuotaControlOptions){}
 get opener(){return this.options.opener;}
 private async list(){return (await this.options.models.connections()).items as Shown[];}
 private async audit(type:string,payload:Record<string,unknown>){await this.options.audit?.(type,payload).catch(error=>this.options.onError?.(error));}

 /** Whether the chosen account takes work now, and if not why, until when and who stands in. */
 private firstView(family:string,entry:AccountFirst,settings:LiveBalancerSettings,connections:readonly Shown[]):FirstView{
  const connection=connections.find(item=>item.id===entry.connectionId);
  const base={family,connectionId:entry.connectionId,label:connection?labelOf(connection):'삭제된 연결 ('+entry.connectionId.slice(0,8)+')',duration:entry.duration,until:entry.until,setAt:entry.setAt};
  const waiting=(reason:string,recoverAt:number|null=null,standIn:FirstView['standIn']=null):FirstView=>({...base,state:'waiting',reason,recoverAt:recoverAt===null?null:new Date(recoverAt).toISOString(),standIn});
  // Quota and sign-in are the account's own; a model only names what is weighed (a Fable-only limit does not make the account wait).
  const weighed=(from:Shown)=>{const model=from.models.find(item=>!isFable(item.id))??from.models[0];return model?this.options.balancer.weighWith(settings,connections,{connectionId:from.id,model:model.id}).accounts:[];};
  const other=(rows:ReturnType<typeof weighed>)=>{
   const row=rows.filter(item=>item.connectionId!==entry.connectionId&&item.blocked===null&&item.share>0).sort((a,b)=>b.share-a.share)[0],found=connections.find(item=>item.id===row?.connectionId);
   return found?{connectionId:found.id,label:labelOf(found)}:null;
  };
  if(!connection||connection.status!=='configured'){
   const sibling=connections.find(item=>item.id!==entry.connectionId&&item.status==='configured'&&item.providerId===family&&!payPerUse(item));
   return waiting(connection?'로그인이 끊겨 있음':'연결이 삭제됨',null,sibling?other(weighed(sibling)):null);
  }
  const rows=weighed(connection),row=rows.find(item=>item.connectionId===connection.id);
  if(connection.account?.state==='rejected'||connection.account?.state==='expired')return waiting('로그인이 거절됨 · 다시 로그인 필요',null,other(rows));
  if(!row)return waiting('쓸 수 있는 모델이 없음');
  if(row.blocked!==null||row.weight<=0){
   const fiveReset=fiveHourWindow(connection)?.resetsAt;
   const reason=row.blocked==='exhausted'&&fiveReset!==undefined&&row.recoverAt===fiveReset*1000
    ?fiveHourFirstWait:whyOf({...row,recoverAt:null},Date.now());
   return waiting(reason,row.recoverAt,other(rows));
  }
  return {...base,state:'active',reason:null,recoverAt:null,standIn:null};
 }
 async overview():Promise<QuotaControlOverview>{
  const connections=await this.list(),[settings,open]=await Promise.all([this.options.balancer.settings(),this.options.opener.views(connections)]);
  const accounts=connections.filter(shown).map((connection):QuotaControlAccount=>{
   const five=fiveHourWindow(connection),seven=connection.account?.usage?.sevenDay;
   return {connectionId:connection.id,label:labelOf(connection),family:connection.providerId!,provider:providerName(connection.providerId!),
    canFirst:firstEligible(connection)&&connections.filter(item=>item.providerId===connection.providerId&&firstEligible(item)).length>1,
    fiveHour:five?{usedPercent:five.usedPercent,resetsAt:iso(five.resetsAt)}:null,sevenDay:seven?{usedPercent:seven.usedPercent,resetsAt:iso(seven.resetsAt)}:null,
    open:open.views.get(connection.id)!};
  });
  return QuotaControlOverview.parse({first:Object.entries(settings.first??{}).map(([family,entry])=>this.firstView(family,entry,settings,connections)),accounts,
   activeHours:open.activeHours,timeZone:this.options.opener.timeZone,history:open.history});
 }

 // ---- 먼저 쓰기 ----
 async setFirst(input:unknown,by='owner'):Promise<QuotaControlOverview>{
  const parsed=FirstChange.safeParse(input);
  if(!parsed.success)throw invalid('계정(connectionId)과 기간(fiveHour·sevenDay·until+시각·manual)을 주세요.');
  const connection=(await this.list()).find(item=>item.id===parsed.data.connectionId);
  if(!connection||connection.status!=='configured')throw new AppError('not_found','로그인된 계정이 아닙니다.',404);
  const entry=await this.options.balancer.setFirst(connection,parsed.data,by);
  await this.audit('quota_control.first',{by,provider:connection.providerId,connectionId:connection.id,duration:entry.duration,until:entry.until});
  return this.overview();
 }
 async clearFirst(family:string,by='owner'):Promise<QuotaControlOverview>{
  await this.options.balancer.clearFirst(family);
  await this.audit('quota_control.first',{by,provider:family,connectionId:null});
  return this.overview();
 }

 // ---- 5시간 창 미리 열기 ----
 async setOpen(connectionId:string,input:unknown,by='owner'):Promise<QuotaControlOverview>{
  const parsed=OpenChange.safeParse(input);
  if(!parsed.success)throw invalid('enabled(true·false)를 주세요. 켤 때는 confirm:true가 함께 필요합니다.');
  if(parsed.data.enabled&&parsed.data.confirm!==true)throw new AppError('confirmation_required',openCaution,409,false,{risk:openCaution});
  await this.options.opener.setEnabled(connectionId,parsed.data.enabled,by);
  await this.audit('quota_control.window_open',{by,connectionId,enabled:parsed.data.enabled});
  return this.overview();
 }
 async setActiveHours(input:unknown,by='owner'):Promise<QuotaControlOverview>{
  const parsed=ActiveHours.nullable().safeParse(input);
  if(!parsed.success)throw invalid('시간대는 {"from":"08:00","to":"23:00"} 형태(24시간, 시작≠끝)이거나 null(하루 종일)이어야 합니다.');
  await this.options.opener.setActiveHours(parsed.data);
  await this.audit('quota_control.active_hours',{by,hours:parsed.data});
  return this.overview();
 }

 /** Lines under an account in `/usages` (chat, CLI, TUI), by connection id: only for accounts a control is in use on. */
 async notes():Promise<Map<string,string[]>>{
  const view=await this.overview(),notes=new Map<string,string[]>(),add=(id:string,line:string)=>{notes.set(id,[...notes.get(id)??[],line]);};
  for(const first of view.first)add(first.connectionId,'⭐ '+firstStateText(first));
  for(const account of view.accounts)if(account.open.enabled)add(account.connectionId,'⏱ 5시간 창 미리 열기: '+openLine(account.open));
  return notes;
 }
 /** The signed-in account `text` names: its id, or a part of its label or email that fits only one. */
 async find(text:string):Promise<{id:string;family:string;label:string}>{
  const word=text.trim().toLowerCase(),list=(await this.list()).filter(shown),exact=list.filter(item=>item.id.toLowerCase()===word);
  const matches=exact.length?exact:word?list.filter(item=>[item.label,item.plan?.email].some(value=>value?.toLowerCase().includes(word))):[];
  if(matches.length!==1)throw invalid('"'+clip(text,80)+'"에 맞는 로그인된 구독 계정이 '+(matches.length?'여러 개입니다. 연결 id로 지정하세요.':'없습니다.'));
  return {id:matches[0]!.id,family:matches[0]!.providerId!,label:labelOf(matches[0]!)};
 }
}

const usageTitle='5시간 창 미리 열기 사용량 (자동 기록)';
/** Journals an opener request as a `model.usage` record of its own source; its tokens are returned even when the journal cannot be written. */
export function windowOpenRecorder(db:Pick<Database,'sql'>,onError?:(error:unknown)=>void):WindowOpenerOptions['record']{
 let holder:Promise<UsageHolder>|undefined;
 return async({connectionId,label,spec,timer,message})=>{
  const usage=modelUsage({source:'side',origin:windowOpenOrigin,connectionId,connectionLabel:label,model:spec.id,provider:spec.provider,price:spec.cost,message,startedAt:timer.startedAt,firstAt:timer.firstAt,endedAt:Date.now()});
  try{
   const {sessionId,runId}=await (holder??=usageHolder(db.sql,usageTitle,{archived:true}));
   await db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${sessionId},${runId},'model.usage',${db.sql.json(usage)})`;
  }catch(error){holder=undefined;onError?.(error);}
  return {input:usage.input+usage.cacheRead+usage.cacheWrite,output:usage.output};
 };
}

// ---- agentos_settings rows (agentos-settings.ts) ----
const FirstRow=z.record(z.string().min(1).max(200),z.string().max(60).nullable());
const OpenRow=z.record(z.string().min(1).max(200),z.boolean());
type FirstWrite=readonly {connectionId:string;family:string;change:Pick<FirstChange,'duration'|'until'>|null}[];
const isOff=(value:string|null)=>value===null||/^(off|끄기|끔)$/i.test(value.trim());
/** Rows for the settings screen and `agentos settings`: the owner's own clients only, never an agent run (`ownerClientOnly`). */
export function quotaControlSettingRows(service:QuotaControlService){
 const base={group:'모델 계정 분산',who:'owner' as const,ownerClientOnly:true};
 return [
  {...base,key:'models.accountFirst',description:'먼저 쓰기: 프로바이더마다 구독 계정 하나를 초기화 시각과 관계없이 먼저 씁니다. 그 계정을 다 쓰거나 로그인이 끊기면 다른 구독으로 넘어가고, 다시 쓸 수 있으면 돌아옵니다. API 키는 고를 수 없습니다. 소유자의 설정 화면, 구독 한도 팝오버와 CLI에서만 바꿀 수 있습니다.',
   values:'{"<연결 id 또는 라벨·이메일>": "5h"(이번 5시간 창까지) | "7d"(이번 주간까지) | "on"(끌 때까지) | 날짜·시각 | null(끄기)}',
   read:async()=>(await service.overview()).first.map(item=>({provider:item.family,connectionId:item.connectionId,label:item.label,duration:item.duration,until:item.until,state:firstStateText(item)})),
   parse:async(input:unknown):Promise<FirstWrite>=>{
    const parsed=FirstRow.safeParse(rowJson(input));
    if(!parsed.success||!Object.keys(parsed.data).length)throw invalid('{"<계정>": "5h" | "7d" | "on" | "2026-12-31T18:00+09:00" | null} 형태여야 합니다.');
    const out:{connectionId:string;family:string;change:Pick<FirstChange,'duration'|'until'>|null}[]=[];
    for(const [key,value] of Object.entries(parsed.data)){
     const account=await service.find(key),change=isOff(value)?null:firstDurationOf(value!);
     if(!change&&!isOff(value))throw invalid('기간은 5h, 7d, on, 날짜·시각, null 중 하나입니다.');
     if(out.some(item=>item.family===account.family))throw invalid('프로바이더마다 한 계정만 먼저 쓸 수 있습니다.');
     out.push({connectionId:account.id,family:account.family,change});
    }
    return out;
   },
   write:async(value:unknown)=>{for(const item of value as FirstWrite){if(item.change)await service.setFirst({connectionId:item.connectionId,...item.change});else await service.clearFirst(item.family);}}},
  {...base,key:'models.windowOpen',description:'5시간 창 미리 열기(계정별, 기본 꺼짐): 5시간 한도가 초기화된 직후 짧은 요청 하나로 다음 창을 바로 시작합니다. 구독 계정만 되고 API 키는 되지 않습니다. 소유자의 설정 화면과 CLI에서만 바꿀 수 있습니다.',
   values:'{"<연결 id 또는 라벨·이메일>": true | false}',
   read:async()=>(await service.overview()).accounts.map(item=>({connectionId:item.connectionId,label:item.label,enabled:item.open.enabled,state:openLine(item.open)})),
   parse:async(input:unknown):Promise<Record<string,boolean>>=>{
    const parsed=OpenRow.safeParse(rowJson(input));
    if(!parsed.success||!Object.keys(parsed.data).length)throw invalid('{"<계정>": true | false} 형태여야 합니다.');
    const out:Record<string,boolean>={};
    for(const [key,value] of Object.entries(parsed.data))out[(await service.find(key)).id]=value;
    return out;
   },
   risk:(value:unknown)=>Object.values(value as Record<string,boolean>).some(Boolean)?openCaution:null,
   write:async(value:unknown)=>{for(const [id,enabled] of Object.entries(value as Record<string,boolean>))await service.setOpen(id,enabled?{enabled,confirm:true}:{enabled});}},
  {...base,key:'models.windowOpenHours',description:'5시간 창을 미리 여는 시간대(이 컴퓨터의 시간). 밖에서는 보내지 않고 시간대가 시작될 때 엽니다. null이면 하루 종일.',
   values:'{"from":"08:00","to":"23:00"} | null',defaultValue:()=>null,
   read:async()=>(await service.opener.settings()).activeHours,
   parse:(input:unknown)=>{const raw=rowJson(input),parsed=ActiveHours.nullable().safeParse(raw==='null'||raw==='off'?null:raw);if(!parsed.success)throw invalid('{"from":"08:00","to":"23:00"} 형태(시작≠끝)이거나 null이어야 합니다.');return parsed.data;},
   write:async(value:unknown)=>{await service.setActiveHours(value);}},
 ];
}
