import {randomUUID} from 'node:crypto';
import {pinBackgroundModel} from './background-model.ts';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {AutomationAgent} from './automation.ts';
import {externalBlock,oneLine} from './external-data.ts';
import {feedParseLimits,FeedParseError,itemKey,parseFeed,type FeedItem} from './feed-parse.ts';
import {guardedFetch,parseWebUrl,type GuardOptions} from './native-web-guard.ts';

/*
 * RSS / Atom tracking (the 피드 app, plugins/feeds). A list of feed addresses is checked on a timer (default 30 minutes, per feed
 * 5 minutes to 7 days) with ETag / If-Modified-Since, so an unchanged feed costs one 304. Entries are told apart by a hash of their
 * guid (else link, else title); the first check of a new feed only records what is there ("seen"), so adding a feed never floods the
 * owner. A new entry that passes the feed's keyword filter is announced to the owner (action notify) or handed to an agent run with
 * the feed's prompt (action agent). The addresses go through the web tools' SSRF guard (native-web-guard.ts) at every fetch and
 * redirect hop, and everything a feed says reaches an agent only as marked data (external-data.ts), by a run of role `system`.
 * Persisted as one JSON file in the plugin's data store.
 */
export const feedLimits={maxFeeds:100,minIntervalMin:5,maxIntervalMin:10_080,seen:2000,recent:300,perFeedRecent:40,promptChars:2000,keywords:20,backoffMaxMin:1440} as const;
export const FeedAction=z.enum(['notify','agent']);
const Keywords=z.array(z.string().trim().min(1).max(60)).max(feedLimits.keywords);
export const FeedInput=z.strictObject({
 url:z.string().trim().min(8).max(2000),
 title:z.string().trim().min(1).max(120).optional(),
 /** Minutes between checks; absent: the plugin setting defaultIntervalMin. */
 intervalMin:z.number().int().min(feedLimits.minIntervalMin).max(feedLimits.maxIntervalMin).nullable().optional(),
 action:FeedAction.default('notify'),
 /** Instruction for the agent when action is agent (the entries are appended as data). */
 prompt:z.string().trim().min(1).max(feedLimits.promptChars).optional(),
 /** Only entries whose title or summary contains one of these (case-insensitive) are announced. */
 keywords:Keywords.optional(),
 excludeKeywords:Keywords.optional(),
 enabled:z.boolean().default(true),
});
export type FeedInput=z.infer<typeof FeedInput>;
export const FeedPatch=FeedInput.omit({url:true}).partial().strict();

const Feed=z.object({
 id:z.uuid(),url:z.string(),title:z.string(),siteTitle:z.string().default(''),intervalMin:z.number().int().nullable(),action:FeedAction,prompt:z.string().optional(),
 keywords:Keywords.default([]),excludeKeywords:Keywords.default([]),enabled:z.boolean(),createdBy:z.enum(['owner','agent']).default('owner'),createdAt:z.string(),
 initialized:z.boolean(),etag:z.string().nullable().default(null),lastModified:z.string().nullable().default(null),
 lastCheckedAt:z.string().nullable().default(null),lastOkAt:z.string().nullable().default(null),lastError:z.string().nullable().default(null),
 failures:z.number().int().default(0),nextAt:z.number().default(0),seen:z.array(z.string()).default([]),newTotal:z.number().int().default(0),
});
type Feed=z.infer<typeof Feed>;
const Recent=z.object({feedId:z.uuid(),key:z.string(),title:z.string(),link:z.string(),published:z.string().nullable(),summary:z.string(),seenAt:z.string(),announced:z.boolean(),baseline:z.boolean().default(false)});
export type FeedRecentItem=z.infer<typeof Recent>;
const FileSchema=z.object({feeds:z.array(Feed),recent:z.array(Recent)});
const fileName='feeds.json';
export type FeedView=Omit<Feed,'seen'|'nextAt'>&{seenCount:number;effectiveIntervalMin:number;nextCheckAt:string|null};

export interface FeedDeps {
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 /** Absent: an agent action falls back to a plain announcement. */
 agent?:AutomationAgent|undefined;
 notify:(text:string)=>Promise<void>;
 settings?:(()=>{defaultIntervalMin:number;maxNewPerCheck:number})|undefined;
 /** Tests only: lets a local fixture server through the SSRF guard. */
 guard?:GuardOptions|undefined;
 now?:(()=>number)|undefined;
 onError?:((error:unknown)=>void)|undefined;
}
export interface CheckResult {feedId:string;status:'baseline'|'new'|'unchanged'|'not_modified'|'error';newItems:number;announced:number;error?:string}
const text=(value:string)=>value.toLowerCase();

export class FeedService {
 private data:z.infer<typeof FileSchema>={feeds:[],recent:[]};
 private writing:Promise<unknown>=Promise.resolve();
 private readonly running=new Set<string>();
 private readonly pending=new Set<Promise<unknown>>();
 private closed=false;
 constructor(private readonly deps:FeedDeps){}
 private now(){return this.deps.now?.()??Date.now();}
 private settings(){return this.deps.settings?.()??{defaultIntervalMin:30,maxNewPerCheck:10};}
 async start(){
  const raw=await this.deps.store.get(fileName);
  if(!raw)return;
  try{this.data=FileSchema.parse(JSON.parse(raw));}catch(error){this.deps.onError?.(error);}
 }
 async close(){this.closed=true;await Promise.allSettled([...this.pending]);}
 /** Resolves when the background agent runs started by checks have finished (tests, shutdown). */
 async settled(){await Promise.allSettled([...this.pending]);}
 private save(){
  const next=this.writing.then(()=>this.deps.store.set(fileName,JSON.stringify(this.data)));
  this.writing=next.catch(()=>undefined);
  return next;
 }
 private find(id:string){const feed=this.data.feeds.find(item=>item.id===id);if(!feed)throw new AppError('not_found','피드를 찾을 수 없습니다.',404);return feed;}
 private interval(feed:Feed){return feed.intervalMin??this.settings().defaultIntervalMin;}
 private view(feed:Feed):FeedView{
  const {seen,nextAt,...rest}=feed;
  return {...rest,seenCount:seen.length,effectiveIntervalMin:this.interval(feed),nextCheckAt:feed.enabled&&nextAt?new Date(nextAt).toISOString():null};
 }
 list():FeedView[]{return this.data.feeds.map(feed=>this.view(feed));}
 items(feedId?:string,limit=50):FeedRecentItem[]{
  return this.data.recent.filter(item=>!feedId||item.feedId===feedId).slice(-limit).reverse();
 }

 async add(input:unknown,by:'owner'|'agent'='owner'):Promise<FeedView>{
  const value=FeedInput.parse(input);
  const url=parseWebUrl(value.url).href;
  if(this.data.feeds.length>=feedLimits.maxFeeds)throw new AppError('capacity_exceeded','피드는 최대 '+feedLimits.maxFeeds+'개까지 등록할 수 있습니다.',409);
  if(this.data.feeds.some(feed=>feed.url===url))throw new AppError('conflict','이미 등록된 피드 주소입니다.',409);
  if(value.action==='agent'&&!this.deps.agent)throw new AppError('service_unavailable','에이전트를 쓸 수 없어 요약 작업을 만들 수 없습니다.',503);
  // An agent-made feed that starts agent runs waits for the owner's switch (like automations an agent saves).
  const enabled=by==='agent'&&value.action==='agent'?false:value.enabled;
  const feed:Feed={id:randomUUID(),url,title:value.title??url,siteTitle:'',intervalMin:value.intervalMin??null,action:value.action,...value.prompt?{prompt:value.prompt}:{},
   keywords:value.keywords??[],excludeKeywords:value.excludeKeywords??[],enabled,createdBy:by,createdAt:new Date(this.now()).toISOString(),initialized:false,
   etag:null,lastModified:null,lastCheckedAt:null,lastOkAt:null,lastError:null,failures:0,nextAt:0,seen:[],newTotal:0};
  // The first check records what the feed has today as seen (no announcement) and proves the address works.
  this.data.feeds.push(feed);
  const result=await this.checkFeed(feed,{baselineOnly:true});
  if(result.status==='error'){this.data.feeds=this.data.feeds.filter(item=>item.id!==feed.id);throw new AppError('invalid_input','피드를 읽지 못했습니다: '+result.error,422);}
  if(!value.title&&feed.siteTitle)feed.title=feed.siteTitle;
  await this.save();
  return this.view(feed);
 }
 async update(id:string,input:unknown):Promise<FeedView>{
  const patch=FeedPatch.parse(input),feed=this.find(id);
  if(patch.action==='agent'&&!this.deps.agent)throw new AppError('service_unavailable','에이전트를 쓸 수 없어 요약 작업을 만들 수 없습니다.',503);
  if(patch.title!==undefined)feed.title=patch.title;
  if(patch.intervalMin!==undefined)feed.intervalMin=patch.intervalMin;
  if(patch.action!==undefined)feed.action=patch.action;
  if(patch.prompt!==undefined)feed.prompt=patch.prompt;
  if(patch.keywords!==undefined)feed.keywords=patch.keywords;
  if(patch.excludeKeywords!==undefined)feed.excludeKeywords=patch.excludeKeywords;
  if(patch.enabled!==undefined){feed.enabled=patch.enabled;if(patch.enabled)feed.nextAt=0;}
  await this.save();
  return this.view(feed);
 }
 async remove(id:string){this.find(id);this.data.feeds=this.data.feeds.filter(feed=>feed.id!==id);this.data.recent=this.data.recent.filter(item=>item.feedId!==id);await this.save();return {removed:id};}
 /** Checks one feed now (owner's "지금 확인"). */
 async check(id:string):Promise<CheckResult>{
  const feed=this.find(id);
  const result=await this.checkFeed(feed,{});
  await this.save();
  return result;
 }
 /** Checks every enabled feed whose time has come (the timer calls this each minute). */
 async checkDue(){
  const at=this.now(),due=this.data.feeds.filter(feed=>feed.enabled&&feed.nextAt<=at&&!this.running.has(feed.id));
  const results:CheckResult[]=[];
  for(let index=0;index<due.length&&!this.closed;index+=2){
   results.push(...await Promise.all(due.slice(index,index+2).map(feed=>this.checkFeed(feed,{}))));
  }
  if(due.length)await this.save();
  return results;
 }

 private matches(feed:Feed,item:FeedItem){
  const hay=text(item.title+' '+item.summary);
  if(feed.excludeKeywords.some(word=>hay.includes(text(word))))return false;
  return !feed.keywords.length||feed.keywords.some(word=>hay.includes(text(word)));
 }
 private async checkFeed(feed:Feed,options:{baselineOnly?:boolean}):Promise<CheckResult>{
  if(this.running.has(feed.id))return {feedId:feed.id,status:'unchanged',newItems:0,announced:0};
  this.running.add(feed.id);
  const at=this.now(),stamp=new Date(at).toISOString();
  feed.lastCheckedAt=stamp;
  try{
   const headers:Record<string,string>={accept:'application/atom+xml, application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5','user-agent':'AgentOS-Feeds/1'};
   if(feed.etag)headers['if-none-match']=feed.etag;
   if(feed.lastModified)headers['if-modified-since']=feed.lastModified;
   const response=await guardedFetch(feed.url,{...this.deps.guard,headers,maxBytes:feedParseLimits.maxBytes,timeoutMs:15_000});
   if(response.status===304){this.succeed(feed,at);return {feedId:feed.id,status:'not_modified',newItems:0,announced:0};}
   if(response.status<200||response.status>=300)throw new Error('HTTP '+response.status);
   if(response.truncated)throw new Error('피드가 너무 큽니다 (최대 2MB).');
   const parsed=parseFeed(response.body);
   const etag=response.headers.etag,modified=response.headers['last-modified'];
   feed.etag=typeof etag==='string'?etag.slice(0,300):null;
   feed.lastModified=typeof modified==='string'?modified.slice(0,100):null;
   feed.siteTitle=parsed.title;
   const known=new Set(feed.seen),fresh:{item:FeedItem;key:string}[]=[],keys=new Set<string>();
   for(const item of parsed.items){const key=itemKey(item);if(known.has(key)||keys.has(key))continue;keys.add(key);fresh.push({item,key});}
   // Oldest first, so a batch reads in the order things happened.
   fresh.sort((a,b)=>(a.item.published??'').localeCompare(b.item.published??''));
   const baseline=!feed.initialized||options.baselineOnly===true;
   feed.initialized=true;
   for(const {key} of fresh)feed.seen.push(key);
   if(feed.seen.length>feedLimits.seen)feed.seen=feed.seen.slice(-feedLimits.seen);
   const chosen=baseline?[]:fresh.filter(entry=>this.matches(feed,entry.item));
   for(const {item,key} of fresh)this.remember(feed,item,key,stamp,chosen.some(entry=>entry.key===key),baseline);
   this.succeed(feed,at);
   if(!baseline&&fresh.length)feed.newTotal+=fresh.length;
   if(baseline)return {feedId:feed.id,status:'baseline',newItems:0,announced:0};
   if(!chosen.length)return {feedId:feed.id,status:fresh.length?'new':'unchanged',newItems:fresh.length,announced:0};
   const batch=chosen.slice(-this.settings().maxNewPerCheck).map(entry=>entry.item);
   this.announce(feed,batch,chosen.length-batch.length);
   return {feedId:feed.id,status:'new',newItems:fresh.length,announced:chosen.length};
  }catch(error){
   const message=error instanceof FeedParseError?'피드 형식 오류: '+error.message:error instanceof Error?error.message:'알 수 없는 오류';
   feed.lastError=message.slice(0,300);feed.failures+=1;
   feed.nextAt=at+Math.min(feedLimits.backoffMaxMin,this.interval(feed)*2**Math.min(feed.failures,5))*60_000;
   return {feedId:feed.id,status:'error',newItems:0,announced:0,error:feed.lastError};
  }finally{this.running.delete(feed.id);}
 }
 private succeed(feed:Feed,at:number){feed.lastOkAt=new Date(at).toISOString();feed.lastError=null;feed.failures=0;feed.nextAt=at+this.interval(feed)*60_000;}
 private remember(feed:Feed,item:FeedItem,key:string,seenAt:string,announced:boolean,baseline:boolean){
  this.data.recent.push({feedId:feed.id,key,title:item.title,link:item.link,published:item.published,summary:item.summary.slice(0,300),seenAt,announced,baseline});
  const own=this.data.recent.filter(entry=>entry.feedId===feed.id);
  if(own.length>feedLimits.perFeedRecent){const drop=new Set(own.slice(0,own.length-feedLimits.perFeedRecent));this.data.recent=this.data.recent.filter(entry=>!drop.has(entry));}
  if(this.data.recent.length>feedLimits.recent)this.data.recent=this.data.recent.slice(-feedLimits.recent);
 }

 private announce(feed:Feed,items:FeedItem[],more:number){
  const name=oneLine(feed.title,80);
  const lines=items.map(item=>'• '+oneLine(item.title||item.link||'(제목 없음)',160)+(item.link?'\n  '+item.link:''));
  const head='📰 '+name+' — 새 글 '+(items.length+more)+'건';
  const tail=more>0?'\n…외 '+more+'건':'';
  if(feed.action==='notify'||!this.deps.agent){void this.deps.notify(head+'\n'+lines.join('\n')+tail).catch(error=>this.deps.onError?.(error));return;}
  const job=this.summarize(feed,items,head+tail).catch(error=>{this.deps.onError?.(error);return this.deps.notify(head+' (요약 실패)\n'+lines.join('\n')+tail).catch(()=>undefined);});
  this.pending.add(job);void job.finally(()=>this.pending.delete(job));
 }
 private async summarize(feed:Feed,items:FeedItem[],head:string){
  const agent=this.deps.agent!;
  const instruction=feed.prompt??'아래 새 글들을 한국어로 항목마다 한 줄씩 요약하고, 중요한 것이 있으면 먼저 알려 주세요.';
  const data={feed:{title:feed.siteTitle||feed.title,url:feed.url},items:items.map(item=>({title:item.title,link:item.link,published:item.published,summary:item.summary}))};
  const message='[피드 "'+oneLine(feed.title,80)+'" · 새 글 '+items.length+'건]\n'+instruction+'\n\n'+externalBlock('feed:'+feed.id,data);
  const session=await agent.createSession({title:('피드: '+feed.title).slice(0,200)});
  await pinBackgroundModel(agent,this.deps.store,session.id);
  const accepted=await agent.submit(session.id,{message,idempotencyKey:'automation:feed:'+randomUUID()},{kind:'automation',id:'feed:'+feed.id,untrusted:true});
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),30*60_000);timer.unref();
  try{
   const outcome=await agent.completion(accepted.runId,controller.signal);
   const body=(outcome.finalText??'').trim();
   await this.deps.notify(outcome.state==='succeeded'&&body?head+'\n'+(body.length>1500?body.slice(0,1499)+'…':body):head+' (요약하지 못했습니다: '+outcome.state+')');
  }finally{clearTimeout(timer);}
 }
}
