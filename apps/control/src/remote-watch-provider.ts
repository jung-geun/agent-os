import {createHash} from 'node:crypto';
import type {RepositoryApi} from './git-sources.ts';
import {replyFields as obj,type GitHttpReply} from './git-sources-http.ts';
import {reviewLabels} from '@agent-os/contracts/remote-watch';
import type {OpenIssue,ShownText} from './remote-review.ts';

export type CheckResult='success'|'failure'|'cancelled'|'skipped'|'pending';
export interface Check {kind:'check'|'status'|'pipeline';result:CheckResult;at?:string;attempt?:number}
export interface RemoteActor {name:string}
export interface ReviewFact {id:number;at?:string;actor?:RemoteActor}
const time=(value:unknown)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(value)&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():undefined;
const actor=(value:unknown):RemoteActor|undefined=>{
 const row=obj(value),name=row.login??row.username;
 return typeof name==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)?{name}:undefined;
};
export interface RequestState {
 number:number;state:'open'|'closed'|'merged';approved:boolean|null;conflict:boolean|null;head:string|null;checks:Record<string,Check>|null;
 openedAt?:string;updatedAt?:string;mergedAt?:string;closedAt?:string;mergedSha?:string;opener?:RemoteActor;merger?:RemoteActor;closer?:RemoteActor;
 draft?:boolean;reviewers?:string[];review?:ReviewFact;
 /** For the owner's screen only: RemoteWatch takes it out before anything is stored or sent on. */shown?:ShownText;
}
const list=(value:unknown)=>{if(!Array.isArray(value))throw new PollError('응답 형식 오류');return value.map(obj);};
const id=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0?value:null;
const sha=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value)?value:null;
const digest=(...values:unknown[])=>createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0,24);
const result=(value:unknown):CheckResult|null=>{
 switch(value){
  case 'success':return 'success';
  case 'failure':case 'failed':case 'error':case 'timed_out':case 'startup_failure':case 'action_required':case 'stale':return 'failure';
  case 'cancelled':case 'canceled':return 'cancelled';
  case 'neutral':case 'skipped':return 'skipped';
  case 'pending':case 'queued':case 'in_progress':case 'running':case 'created':case 'waiting_for_resource':case 'preparing':case 'requested':case 'waiting':case 'scheduled':case 'manual':return 'pending';
  default:return null;
 }
};
function pipelineCheck(pipeline:Record<string,unknown>|undefined):Record<string,Check>|null{
 const pipelineId=id(pipeline?.id),status=result(pipeline?.status);
 const at=time(pipeline?.updated_at);
 return pipelineId&&status?{['pipeline-'+pipelineId]:{kind:'pipeline',result:status,attempt:pipelineId,...at?{at}:{}}}:null;
}
const plain=(value:unknown,max:number)=>typeof value==='string'?value.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim().slice(0,max):'';
const shownText=(row:Record<string,unknown>,base:unknown):ShownText=>({title:plain(row.title,200),base:plain(base,200)||null,
 labels:(Array.isArray(row.labels)?row.labels:[]).flatMap(item=>{const name=plain(typeof item==='string'?item:obj(item).name,100);return name?[name]:[];}).slice(0,50)});
export class PollError extends Error {constructor(message:string,readonly until=0){super(message);}}
const seconds=(value:string|undefined)=>value&&/^\d+$/.test(value)?Number(value):0;
export function rateLimit(reply:GitHttpReply,now:number):number{
 const {status,headers}=reply,retry=headers['retry-after'],empty=(headers['x-ratelimit-remaining']??headers['ratelimit-remaining'])==='0';
 if(status!==429&&!empty&&!(status===403&&retry))return 0;
 const reset=seconds(headers['x-ratelimit-reset']??headers['ratelimit-reset'])*1000;
 return Math.max(now+60_000,reset,retry?(seconds(retry)?now+seconds(retry)*1000:Date.parse(retry)||0):0);
}

/** Cache only parsed facts, never response bodies, logs, comments or error text. A title is one of them, in memory only. */
export class ConditionalReads{
 private readonly cache=new Map<string,{etag:string;value:unknown}>();
 constructor(private readonly observe:(api:RepositoryApi,reply?:GitHttpReply)=>void){}
 async get<T>(api:RepositoryApi,path:string,parse:(reply:GitHttpReply)=>T,signal:AbortSignal,optional=false):Promise<T|null>{
  const key=JSON.stringify([api.api,api.host,api.repo,path]),old=this.cache.get(key);
  this.observe(api);
  let reply:GitHttpReply;
  try{reply=await api.request(path,{signal,...old?{ifNoneMatch:old.etag}:{}});}catch{throw new PollError('Git API 연결 또는 인증 실패');}
  this.observe(api,reply);
  if(reply.status===304&&old)return old.value as T;
  if(optional&&(reply.status===403||reply.status===404))return null;
  if(reply.status!==200||reply.body===null)throw new PollError('Git API HTTP '+reply.status);
  const value=parse(reply);
  this.cache.delete(key);
  const etag=reply.headers.etag;
  if(etag&&etag.length<=512&&!/[\x00-\x1f\x7f]/.test(etag))this.cache.set(key,{etag,value});
  if(this.cache.size>4000)this.cache.delete(this.cache.keys().next().value!);
  return value;
 }
}
const pageSize=30,maxPages=5;
const next=(reply:GitHttpReply)=>!!reply.headers['x-next-page']||/<[^>]+>;\s*rel="next"/.test(reply.headers.link??'');

export async function readRequests(api:RepositoryApi,reads:ConditionalReads,signal:AbortSignal,previous:Record<string,RequestState>={},now=Date.now()):Promise<RequestState[]>{
 const github=api.api==='github',root=github?'/pulls':'/merge_requests';
 const get=<T>(path:string,parse:(reply:GitHttpReply)=>T,optional=false)=>reads.get(api,path,parse,signal,optional);
 async function pages<T>(path:string,parse:(reply:GitHttpReply)=>{items:T[];next:boolean},limit=maxPages,optional=false){
  const items:T[]=[];
  for(let page=1;page<=limit;page++){
   const result=await get(path+(path.includes('?')?'&':'?')+'per_page='+pageSize+'&page='+page,parse,optional);
   if(!result)return null;
   items.push(...result.items);if(!result.next)break;
  }
  return items;
 }
 const requests=(reply:GitHttpReply)=>({items:list(reply.body).flatMap(row=>{
  const number=id(github?row.number:row.iid);
  if(!number)return [];
  const terminal:RequestState['state']|null=row.state==='merged'||typeof row.merged_at==='string'?'merged':row.state==='closed'?'closed':null;
  return [{number,terminal,updated:typeof row.updated_at==='string'?Date.parse(row.updated_at)||0:0}];
 }),next:next(reply)});
 const order=github?'sort=updated&direction=desc':'scope=all&order_by=updated_at&sort=desc';
 const recent=await pages(root+'?'+(github?'state=all&':'')+order,requests,1);
 const open=await pages(root+'?state='+(github?'open':'opened')+'&'+order,requests);
 const candidates=new Map([...(recent??[]),...(open??[])].map(item=>[item.number,item]));
 for(const item of Object.values(previous))if(item.state==='open'&&!candidates.has(item.number))candidates.set(item.number,{number:item.number,terminal:null,updated:0});
 const snapshots:RequestState[]=[];
 for(const {number,terminal,updated} of candidates.values()){
  // Old terminal entries still baseline their lifecycle, but do not fetch decades of CI history.
  if(terminal&&updated>0&&updated<now-30*60_000&&previous[number]?.state!=='open'){
   snapshots.push(previous[number]?.state===terminal?previous[number]:{number,state:terminal,approved:null,conflict:null,head:null,checks:null});continue;
  }
  const path=root+'/'+number;
  const details=await get(path,reply=>{
   const data=obj(reply.body),state=data.merged===true||data.state==='merged'?'merged':data.state==='closed'?'closed':data.state==='open'||data.state==='opened'?'open':null;
   if(!state)throw new PollError('PR/MR 상태 응답을 읽지 못했습니다.');
   const conflict=github?(typeof data.mergeable==='boolean'?!data.mergeable:null):data.has_conflicts===true?true:
    data.has_conflicts===false&&!['unchecked','checking','preparing','approvals_syncing'].includes(String(data.detailed_merge_status))?false:null;
   const openedAt=time(data.created_at),updatedAt=time(data.updated_at),mergedAt=time(data.merged_at),closedAt=time(data.closed_at);
   const opener=actor(github?data.user:data.author),merger=actor(github?data.merged_by:data.merge_user??data.merged_by),closer=actor(data.closed_by);
   const mergedSha=state==='merged'?sha(data.merge_commit_sha)??(!github?sha(data.squash_commit_sha):null):null;
   const draft=typeof data.draft==='boolean'?data.draft:typeof data.work_in_progress==='boolean'?data.work_in_progress:undefined;
   const reviewers=github&&(Array.isArray(data.requested_reviewers)||Array.isArray(data.requested_teams))?
    [...new Set([...(Array.isArray(data.requested_reviewers)?data.requested_reviewers:[]).flatMap(row=>{const n=id(obj(row).id);return n?['user:'+n]:[];}),
     ...(Array.isArray(data.requested_teams)?data.requested_teams:[]).flatMap(row=>{const n=id(obj(row).id);return n?['team:'+n]:[];})])].sort():undefined;
   return {state,...state==='open'?{shown:shownText(data,github?obj(data.base).ref:data.target_branch)}:{},head:sha(github?obj(data.head).sha:data.sha),conflict,headPipeline:github?null:pipelineCheck(obj(data.head_pipeline)),
    ...openedAt?{openedAt}:{},...updatedAt?{updatedAt}:{},...mergedAt?{mergedAt}:{},...closedAt?{closedAt}:{},
    ...opener?{opener}:{},...merger?{merger}:{},...closer?{closer}:{},...mergedSha?{mergedSha}:{},...draft===undefined?{}:{draft},...reviewers?{reviewers}:{}} as const;
  });
  if(!details)continue;
  const {headPipeline,...item}=details;
  // GitHub pull details don't expose closed_by; some GitLab versions omit it too. Consult state events only for a fresh close.
  if(item.state==='closed'&&item.closedAt&&!item.closer&&previous[number]?.state!=='closed'){
   const closePath=github?'/issues/'+number+'/events':path+'/resource_state_events';
   const who=await pages(closePath,reply=>({next:next(reply),items:list(reply.body).flatMap(row=>{
    if((github?row.event:row.state)!=='closed'||time(row.created_at)!==item.closedAt)return [];
    const person=actor(github?row.actor:row.user);
    return person?[person]:[];
   })}),2,true);
   if(who?.length===1)item.closer=who[0]!;
  }
  let approved:boolean|null=null,checks:RequestState['checks']=null,review:ReviewFact|undefined;
  if(item.state==='open'){
   if(github){
    const reviews=await pages(path+'/reviews',reply=>({next:next(reply),items:list(reply.body).flatMap(row=>{
     const reviewer=id(obj(row.user).id),reviewId=id(row.id),at=time(row.submitted_at),who=actor(row.user);
     return reviewer&&['APPROVED','CHANGES_REQUESTED','DISMISSED'].includes(String(row.state))?[{reviewer,state:row.state,reviewId,at,who}]:[];
    })}),maxPages,true);
    if(reviews){
     const latest=new Map(reviews.map(row=>[row.reviewer,row])),accepted=[...latest.values()].filter(row=>row.state==='APPROVED');
     approved=accepted.length>0;
     const observed=accepted.filter(row=>row.reviewId).sort((a,b)=>(b.at??'').localeCompare(a.at??'')||b.reviewId!-a.reviewId!)[0];
     if(observed)review={id:observed.reviewId!,...observed.at?{at:observed.at}:{},...observed.who?{actor:observed.who}:{}};
    }
   }else approved=await get(path+'/approvals',reply=>{
    const value=obj(reply.body);return Array.isArray(value.approved_by)?value.approved_by.length>0:null;
   },true);
  }
  // Check terminal requests as well: the final run may finish in the same interval as the merge/close.
  if(item.head&&github){
   const commit='/commits/'+item.head;
   const runs=await pages(commit+'/check-runs?filter=latest',reply=>({next:next(reply),items:list(obj(reply.body).check_runs).flatMap(row=>{
    const status=result(row.conclusion??row.status);
    const attempt=id(row.id),at=status==='pending'?time(row.started_at):time(row.completed_at);
    return status&&typeof row.name==='string'?[{key:digest('check',id(obj(row.app).id),row.name),kind:'check' as const,result:status,...attempt?{attempt}:{},...at?{at}:{}}]:[];
   })}),maxPages,true);
   const statuses=await pages(commit+'/statuses',reply=>({next:next(reply),items:list(reply.body).flatMap(row=>{
    const status=result(row.state),attempt=id(row.id),at=time(row.created_at);
    return status&&typeof row.context==='string'?[{key:digest('status',row.context),kind:'status' as const,result:status,...attempt?{attempt}:{},...at?{at}:{}}]:[];
   })}),maxPages,true);
   if(runs||statuses){checks={};for(const {key,...check} of [...runs??[],...statuses??[]])checks[key]??=check;}
  }else if(headPipeline)checks=headPipeline;
  else if(item.head){
   const head=item.head;
   checks=await get(path+'/pipelines?per_page=30',reply=>{
    // GitLab returns the newest pipeline first; do not report a result for an old commit.
    const pipeline=list(reply.body).find(row=>sha(row.sha)===head);
    return pipelineCheck(pipeline)??{};
   },true);
  }
  snapshots.push({number,...item,approved,checks,...review?{review}:{}});
 }
 return snapshots;
}

/** Open issues marked for the owner's decision (reviewLabels.decide); null when this repository's issues cannot be read. */
export async function readDecisions(api:RepositoryApi,reads:ConditionalReads,signal:AbortSignal):Promise<OpenIssue[]|null>{
 const github=api.api==='github';
 return reads.get(api,'/issues?state='+(github?'open':'opened')+'&labels='+encodeURIComponent(reviewLabels.decide)+'&per_page='+pageSize,reply=>list(reply.body).flatMap(row=>{
  const number=id(github?row.number:row.iid),updatedAt=time(row.updated_at);
  return number&&!row.pull_request?[{number,...shownText(row,null),...updatedAt?{updatedAt}:{}}]:[];
 }),signal,true);
}
