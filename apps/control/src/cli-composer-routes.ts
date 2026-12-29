import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {CliComposerStatus,type CliComposerProvider,type CliComposerWindow} from '@agent-os/contracts/cli-composer';
import {antigravityGemini} from '@agent-os/contracts/antigravity-gemini';
import {groupProviders,providerOf} from '@agent-os/contracts/model-catalog';
import {ownWindows,windowLeft} from '@agent-os/contracts/stored-quota';
import type {NativeAgentService} from './native-agent.ts';
import {gitGuardFlags,parseStatus,runGit,type GitRun} from './git-repos.ts';
import {planName,usageOverview,type OverviewConnection} from './native-model-overview.ts';
import {payPerUse} from './native-model-router.ts';

/*
 * GET /api/cli/composer-status?session=<id>: everything the agent TUI (`agentos tui`, scripts/agentos-cli/tui-composer.ts) shows around
 * its input in one read — connected providers, the quota of the account in use, the context in use, the model and effort, the git
 * branch of the work folder with its changes, the work folder and the permission mode. Read-only and owner-only: the owner CLI token on
 * the loopback (cli-routes.ts authorizeCli); agents never reach it (agent-route-policy.ts: deny). No new event type and no new state:
 * every value comes from what Control already has —
 *   providers, quota   the central model connections through the `/usages` overview's pure functions (native-model-overview.ts); no
 *                      request to a provider here (a stale reading only wakes the agent's own quota refresh, at its own rate)
 *   context, model     NativeAgentService.context (the context report of the web side panel)
 *   effort             the effort view of a side `/model` (the level the model really gets)
 *   git                the work folder's repository (native-context gitInfo) and one `git status --porcelain=v2 --branch` with the
 *                      repository section's guard flags (git-repos.ts), at most 3 s
 *   cost               the request journal (native-stats.ts)
 * Each part is read on its own with a time limit: one that fails or is late is left out of the answer, never an error. The answer is
 * kept for 3 s per conversation, `git status` for 5 s, and the context report until the conversation moves on (at least 10 s).
 */

export const composerLimits={
 /** The whole answer, per conversation. */
 cacheMs:3000,
 /** One part's time limit; a part that is late is left out (it still finishes and is kept for the next read). */
 pieceMs:2500,
 gitMs:3000,gitCacheMs:5000,gitMaxBytes:2*1024*1024,
 /** The context report and the effort view: not read again sooner than `heavyMinMs` while only the conversation moved on, and kept at most `heavyMaxMs`. */
 heavyMinMs:10_000,heavyMaxMs:60_000,
 /** A quota reading older than `quotaStaleMs` wakes the agent's quota refresh, at most every `quotaKickMs`. */
 quotaStaleMs:10*60_000,quotaKickMs:120_000,
};
export type ComposerLimits={[K in keyof typeof composerLimits]:number};

type Agent=Pick<NativeAgentService,'getSession'|'status'|'lastSeq'|'sideCommand'>&Partial<Pick<NativeAgentService,'context'|'sessionUsage'|'stats'>>;
export interface CliComposerSource {
 agent:Agent;
 models?:{connections():Promise<{items:unknown[]}>}|undefined;
 git?:GitRun|undefined;
 now?:(()=>number)|undefined;
 limits?:Partial<ComposerLimits>|undefined;
}
export interface CliComposerDeps extends CliComposerSource {
 /** cli-routes.ts's check: loopback, no browser or proxy headers, the current CLI token. */
 local:(request:FastifyRequest)=>void;
}

type Report=Awaited<ReturnType<NonNullable<Agent['context']>>>;
interface Heavy {report:Report|undefined;effort:string|null|undefined}
type GitState=NonNullable<CliComposerStatus['git']>;
const whole=(value:number)=>Number.isFinite(value)?Math.max(0,Math.round(value)):0;
const money=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>0?value:0;
/** Service names only: a connection's own label is mostly an e-mail address, which this route never carries. */
const serviceName=(name:string,fallback:string)=>name.replace(/[^\s·]+@[^\s·]+/g,'').replace(/\s*·\s*$/,'').trim().slice(0,200)||fallback.slice(0,200);

/** `# branch.ab +3 -1` of `git status --porcelain=v2 --branch`: commits ahead of and behind the upstream; null without one. */
export function parseAheadBehind(text:string):{ahead:number;behind:number}|null{
 const match=/^# branch\.ab \+(\d+) -(\d+)\s*$/m.exec(text);
 return match?{ahead:Number(match[1]),behind:Number(match[2])}:null;
}

export class ComposerStatusReader {
 private readonly limits:ComposerLimits;
 private readonly answers=new Map<string,{at:number;value:Promise<CliComposerStatus>}>();
 private readonly heavies=new Map<string,{bind:string;seq:number;at:number;value:Promise<Heavy>}>();
 private readonly trees=new Map<string,{at:number;value:Promise<GitState>}>();
 private quotaKickedAt=0;
 constructor(private readonly source:CliComposerSource){this.limits={...composerLimits,...source.limits};}
 private now(){return this.source.now?.()??Date.now();}

 /** The answer for a conversation (null: no conversation yet), shared by reads that arrive within `cacheMs`. */
 read(sessionId:string|null):Promise<CliComposerStatus>{
  const key=sessionId??'',now=this.now(),held=this.answers.get(key);
  if(held&&now-held.at<this.limits.cacheMs)return held.value;
  for(const [name,entry] of this.answers)if(now-entry.at>=this.limits.cacheMs)this.answers.delete(name);
  const value=this.compose(sessionId);
  this.answers.set(key,{at:now,value});
  value.catch(()=>{if(this.answers.get(key)?.value===value)this.answers.delete(key);});
  return value;
 }

 /** A part within its time limit: undefined when it failed or is late. */
 private async part<T>(work:(()=>Promise<T>|T)|undefined,ms=this.limits.pieceMs):Promise<T|undefined>{
  if(!work)return undefined;
  let timer:NodeJS.Timeout|undefined;
  const late=new Promise<undefined>(done=>{timer=setTimeout(()=>done(undefined),ms);timer.unref?.();});
  try{return await Promise.race([Promise.resolve().then(work).catch(()=>undefined),late]);}
  finally{clearTimeout(timer);}
 }

 private async compose(sessionId:string|null):Promise<CliComposerStatus>{
  const {agent,models}=this.source,now=this.now();
  // An unknown conversation is the caller's mistake (404); everything after this is best effort.
  const session=sessionId?await agent.getSession(sessionId):null;
  const [status,seq]=await Promise.all([this.part(()=>agent.status(sessionId??undefined)),sessionId?this.part(()=>agent.lastSeq(sessionId)):0]);
  const config=status?.config;
  const bound={connectionId:session?.connectionId??config?.connectionId??null,model:session?.model??config?.model??null};
  const bind=JSON.stringify([bound,config?.effort??null,config?.compactAt??null]);
  const day=new Date(now);day.setHours(0,0,0,0);
  const month=new Date(day);month.setDate(1);
  const [heavy,connections,usage]=await Promise.all([
   this.part(()=>this.heavy(sessionId,bind,Number(seq??0))),
   this.part(models?async()=>(await models.connections()).items as OverviewConnection[]:undefined),
   this.part(sessionId&&agent.sessionUsage?()=>agent.sessionUsage!(new Set([sessionId]),{today:day.getTime(),month:month.getTime()}):undefined),
  ]);
  const report=heavy?.report;
  const out:CliComposerStatus={generatedAt:new Date(now).toISOString()};

  if(connections){
   const groups=groupProviders(connections,{first:providerOf(connections,bound.connectionId)});
   out.providers=groups.slice(0,50).map((group):CliComposerProvider=>({
    key:group.key.slice(0,200),name:serviceName(group.name,group.providerId??'연결'),
    plan:group.connections.length===1?planName(group.connections[0]!):null,
    accounts:group.connections.length,subscription:group.connections.some(connection=>!payPerUse(connection)),
    current:group.connections.some(connection=>connection.id===bound.connectionId),
   }));
   const quota=await this.quota(connections,bound,now);
   if(quota)out.quota=quota;
   this.kickQuota(connections,sessionId,now);
  }
  if(report&&report.contextWindow>0)out.context={tokens:whole(report.contextTokens),window:whole(report.contextWindow),compactAtTokens:whole(report.compaction.thresholdTokens),auto:report.compaction.auto};
  const model=report?.model??(bound.model?{id:bound.model,name:null}:null);
  if(model)out.model={id:model.id.slice(0,256),name:model.name?.slice(0,256)??null,effort:heavy?.effort??null};
  if(report){
   out.workspace={root:report.workspace.root.slice(0,4096),home:report.workspace.home?.slice(0,4096)??null};
   const repository=report.workspace.git;
   if(repository){
    // The branch is known from the repository's files; the counts need `git status`, which may be late in a large tree.
    const fallback:GitState={branch:repository.branch.slice(0,255),detached:repository.detached,dirty:null,untracked:null,ahead:null,behind:null};
    out.git=await this.part(()=>this.tree(repository.root,fallback),this.limits.gitMs+500)??fallback;
   }
  }
  if(session){
   if(session.permissionMode)out.mode=session.permissionMode;
   const entries=usage?.entries??null;
   out.session={createdAt:session.createdAt,cost:entries?entries.reduce((sum,entry)=>sum+money(entry.total.cost),0):null,billed:entries?.length?entries.some(entry=>entry.subscription===false):null};
  }
  return CliComposerStatus.parse(out);
 }

 /** The context report and the effort view: read again when the model or the settings changed, else no sooner than `heavyMinMs`. */
 private heavy(sessionId:string|null,bind:string,seq:number):Promise<Heavy>{
  const key=sessionId??'',now=this.now(),held=this.heavies.get(key);
  if(held&&held.bind===bind){
   const age=now-held.at;
   if(age<this.limits.heavyMinMs||held.seq===seq&&age<this.limits.heavyMaxMs)return held.value;
  }
  if(this.heavies.size>40)for(const [name,entry] of this.heavies)if(now-entry.at>=this.limits.heavyMaxMs)this.heavies.delete(name);
  const {agent}=this.source;
  const value=Promise.all([
   agent.context?Promise.resolve().then(()=>agent.context!(sessionId??undefined)).catch(()=>undefined):undefined,
   // A side `/model` without an argument only reads: its effort view is the level this conversation's model really gets.
   Promise.resolve().then(()=>agent.sideCommand({message:'/model',...sessionId?{sessionId}:{}})).then(answer=>answer.effort?(answer.effort.reasoning?answer.effort.effective:null):undefined,()=>undefined),
  ]).then(([report,effort]):Heavy=>({report,effort}));
  this.heavies.set(key,{bind,seq,at:now,value});
  return value;
 }

 /** The quota of the account the conversation's model runs on (with several accounts: the one the next run goes to). */
 private async quota(connections:readonly OverviewConnection[],bound:{connectionId:string|null;model:string|null},now:number):Promise<CliComposerStatus['quota']>{
  if(!bound.connectionId)return undefined;
  const overview=usageOverview(connections,{now,current:bound.model?{connectionId:bound.connectionId,model:bound.model}:null});
  const provider=overview.providers.find(item=>item.accounts.some(account=>account.connectionId===bound.connectionId));
  if(!provider)return undefined;
  // A family shows the Gemini API beside the Antigravity CLI, but the next run stays with accounts of the bound provider.
  const own=providerOf(connections,bound.connectionId),peers=provider.accounts.filter(item=>providerOf(connections,item.connectionId)===own);
  const account=(peers.length>1?peers.find(item=>item.preferred):undefined)??provider.accounts.find(item=>item.connectionId===bound.connectionId)!;
  const connection=connections.find(item=>item.id===account.connectionId);
  if(connection&&payPerUse(connection)){
   const stats=await this.part(this.source.agent.stats?()=>this.source.agent.stats!({range:'24h',tzOffset:new Date(now).getTimezoneOffset()}):undefined);
   if(!stats)return undefined;
   return {subscription:false,windows:[],cost24h:money(stats.accounts.find(item=>item.key===account.connectionId)?.cost)};
  }
  // The windows of the whole account ("5h", "7d"); per-model windows ("7d Opus") only when it reports nothing else.
  const known=ownWindows(account).filter(window=>windowLeft(account,window,now)!==null),plain=known.filter(window=>!window.label.includes(' '));
  const windows=(plain.length?plain:known).slice(0,3).map((window):CliComposerWindow=>({label:window.label,usedPercent:window.resetsAt!==null&&window.resetsAt*1000<=now?0:window.usedPercent,resetsAt:window.resetsAt}));
  return windows.length?{subscription:true,windows,cost24h:null}:undefined;
 }

 /** A subscription whose quota reading is old: `/usages` beside the conversation makes the agent read it again (it limits itself). */
 private kickQuota(connections:readonly OverviewConnection[],sessionId:string|null,now:number){
  if(now-this.quotaKickedAt<this.limits.quotaKickMs)return;
  const old=(connection:OverviewConnection)=>connection.providerId!==antigravityGemini.providerId&&now-(connection.account?.usage?Date.parse(connection.account.usage.checkedAt):0)>this.limits.quotaStaleMs;
  const stale=connections.some(connection=>connection.status==='configured'&&!payPerUse(connection)&&old(connection));
  if(!stale)return;
  this.quotaKickedAt=now;
  void Promise.resolve().then(()=>this.source.agent.sideCommand({message:'/usages',...sessionId?{sessionId}:{}})).catch(()=>undefined);
 }

 /** Branch, changed and untracked files, commits ahead of and behind the upstream: one `git status`, kept for `gitCacheMs`. */
 private tree(root:string,fallback:GitState):Promise<GitState>{
  const now=this.now(),held=this.trees.get(root);
  if(held&&now-held.at<this.limits.gitCacheMs)return held.value;
  if(this.trees.size>20)for(const [name,entry] of this.trees)if(now-entry.at>=this.limits.gitCacheMs)this.trees.delete(name);
  const git=this.source.git??runGit;
  const value=git([...gitGuardFlags,'status','--porcelain=v2','--branch','--untracked-files=normal','--ignore-submodules=all'],{cwd:root,timeoutMs:this.limits.gitMs,maxBytes:this.limits.gitMaxBytes}).then((result):GitState=>{
   if(result.code!==0||result.timedOut||result.truncated)return fallback;
   const status=parseStatus(result.stdout),counts=parseAheadBehind(result.stdout);
   return {branch:(status.head??fallback.branch).slice(0,255),detached:status.head?false:status.detached||fallback.detached,dirty:status.dirty,untracked:status.untracked,ahead:counts?.ahead??null,behind:counts?.behind??null};
  },()=>fallback);
  this.trees.set(root,{at:now,value});
  return value;
 }
}

export function registerCliComposerRoutes(app:FastifyInstance,deps:CliComposerDeps){
 const reader=new ComposerStatusReader(deps);
 const Query=z.object({session:z.uuid().optional()});
 app.get('/api/cli/composer-status',async request=>{
  deps.local(request);
  return reader.read(Query.parse(request.query??{}).session??null);
 });
}
