import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {parseGitRemote} from '@agent-os/contracts/git-sources';
import {pipelineRequestUrl,PipelineQuery,type PipelineActor,type PipelineDetails,type PipelineEvent,type PipelineKind,type PipelineLane,type PipelineRepo,type PipelineView} from '@agent-os/contracts/dev-pipeline';
import type {Database,Row,Sql} from '@agent-os/db';
import {gitGuardFlags,runGit} from './git-repos.ts';
import {hideSecrets} from './native-safety.ts';
import {redactSecretPatterns} from './secret-patterns.ts';
import type {WorktreeRecord} from './native-worktree.ts';

const day=86_400_000,limit=1500;
export const pipelineShaPattern=/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
export const pipelineId=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export function pipelineText(value:string,known:readonly string[],max=160):string{
 // Mask before clipping, so a partially cut key never slips past the matcher. Strip direction-changing and terminal controls.
 return redactSecretPatterns(hideSecrets(value,known).text).text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);
}
export const pipelineRepoKey=(repo:Pick<PipelineRepo,'host'|'repository'>)=>repo.host+'/'+repo.repository.toLowerCase();
type LinkMatch={bound:Set<string>;matched:Set<string>;localOpen:boolean;link:PipelineLane['requests'][number]|null};
type Input={id:string;kind:PipelineKind|'internal.pr-bound';at:string;observedAt?:string;sessionId?:string|null;runId?:string|null;repo?:string|null;request?:number;sha?:string|null;details?:PipelineDetails};
export async function appendPipeline(sql:Sql,input:Input){
 const {id,kind,at,observedAt=at,sessionId=null,runId=null,repo=null,request=null,sha=null,details={}}=input;
 await sql`INSERT INTO dev_pipeline_events(id,kind,at,observed_at,session_id,run_id,repo,request,sha,details)
  VALUES(${id},${kind},${at},${observedAt},${sessionId},${runId},${repo},${request},${sha},${sql.json(details)}) ON CONFLICT(id) DO NOTHING`;
}
// Set only after the Web or local CLI route has authenticated its caller. Never trust a channel supplied by the client.
const answerChannel=new AsyncLocalStorage<'web'|'cli'>();
export const pipelineAnswerChannel=()=>answerChannel.getStore()??null;
export const withPipelineAnswerChannel=<T>(channel:'web'|'cli',fn:()=>T)=>answerChannel.run(channel,fn);
export async function recordPipelineDecision(sql:Sql,input:{id:string;sessionId:string;runId:string|null;question:string;options?:readonly string[];answer:string;actor:PipelineActor;at?:string},known:readonly string[]){
 const {id,sessionId,runId,question,options,answer,actor,at=new Date().toISOString()}=input;
 await appendPipeline(sql,{id:pipelineId('decision',sessionId,id),kind:'decision',at,sessionId,runId,details:{actor,question:pipelineText(question,known,200),
  ...options?.length?{options:options.slice(0,12).map(option=>pipelineText(option,known,100))}:{},answer:pipelineText(answer,known,200)}});
}
const local=(repo:string)=>'local:'+pipelineId(repo).slice(0,12);
export async function worktreePipelineRepo(repo:string):Promise<string>{
 const output=await runGit([...gitGuardFlags,'config','--local','--no-includes','--get-all','remote.origin.url'],{cwd:repo,timeoutMs:3000,maxBytes:8192});
 if(output.code!==0)return local(repo);
 const values=output.stdout.trim().split('\n');
 if(values.length!==1)return local(repo);
 try{
  const place=parseGitRemote(values[0]!);
  if(!place||place.transport==='ssh'&&place.port&&place.port!==22)return local(repo);
  const host=place.transport==='http'?place.origin:'https://'+place.hostname;
  const key=host+'/'+place.path.replace(/\/+$/,'').replace(/\.git$/,'').toLowerCase();
  if(host&&pipelineRequestUrl(key,'github',1))return key;
 }catch{/* Never retain a raw remote (it might contain credentials). */}
 return local(repo);
}

/** Observe only the first-parent trajectory from the known base, not the ancestry of other merged branches. */
export async function observeWorktreePipeline(db:Database,record:WorktreeRecord,now=new Date().toISOString()){
 if(record.kind==='manual'||record.mode!=='git'||!record.branch||!pipelineShaPattern.test(record.base))return;
 // The enrollment records the moment collection starts and keeps repo identity stable across origin changes.
 const [assigned]=await db.sql`SELECT repo,observed_at FROM dev_pipeline_events WHERE session_id=${record.sessionId} AND kind='assigned' ORDER BY at LIMIT 1`;
 if(!assigned||typeof assigned.repo!=='string')return;
 const ref='refs/heads/'+record.branch;
 const opts={cwd:record.gitDir,timeoutMs:3000,maxBytes:96*1024,env:{GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_NO_REPLACE_OBJECTS:'1'}};
 const output=await runGit([...gitGuardFlags,'log','--first-parent','--ancestry-path','--format=%H%x09%cI','-n','300',record.base+'..'+ref,'--'],opts);
 if(output.code!==0)return;
 const facts=output.stdout.trim().split('\n').flatMap(line=>{
  const [sha,stamp]=line.split('\t');const ms=Date.parse(stamp??'');
  if(!sha||!pipelineShaPattern.test(sha)||!Number.isFinite(ms))return [];
  const at=new Date(ms).toISOString();
  return at.slice(0,19)>=String(assigned.observed_at).slice(0,19)&&at<=now?[{sha,at}]:[];
 });
 if(!facts.length)return;
 const seen=await db.sql`SELECT sha FROM dev_pipeline_events WHERE session_id=${record.sessionId} AND kind='commit'`;
 const have=new Set(seen.map(row=>row.sha)),fresh=facts.filter(fact=>!have.has(fact.sha));
 if(fresh.length)await db.tx(async sql=>{
  for(const {sha,at} of fresh)await appendPipeline(sql,{id:pipelineId('commit',record.sessionId,sha),kind:'commit',at,observedAt:now,sessionId:record.sessionId,repo:String(assigned.repo),sha});
 });
}

function details(row:Row):PipelineDetails{return (typeof row.details==='string'?JSON.parse(row.details):row.details) as PipelineDetails;}
function event(row:Row):PipelineEvent{
 const facts=details(row),kind=row.kind as PipelineKind;
 return {...facts,...!facts.actor&&['decision','pr.approved','pr.merged','pr.closed'].includes(kind)?{actor:{kind:'unknown'}}:{},id:String(row.id),kind:row.kind as PipelineKind,at:String(row.at),observedAt:String(row.observed_at),sessionId:row.session_id==null?null:String(row.session_id),runId:row.run_id==null?null:String(row.run_id),repo:row.repo==null?null:String(row.repo),request:row.request==null?null:Number(row.request),sha:row.sha==null?null:String(row.sha)};
}
const prKey=({repo,request}:{repo:unknown;request:unknown})=>JSON.stringify([repo,request]);
/** Resolve a single event without relying on a client-supplied lane or a truncated list. Same association priority as listing. */
export async function readPipelineEvent(db:Database,id:string):Promise<PipelineEvent>{
 return db.readSnapshot(async sql=>{
  const [row]=await sql`SELECT * FROM dev_pipeline_events WHERE id=${id} AND kind<>'internal.pr-bound'`;
  if(!row)throw new AppError('not_found','타임라인 이벤트를 찾을 수 없습니다.',404);
  const selected=event(row);
  if(!selected.request)return selected;
  const links=await sql`SELECT DISTINCT p.session_id AS bound,c.session_id AS matched,p.kind,p.details FROM dev_pipeline_events p
   LEFT JOIN dev_pipeline_events c ON c.repo=p.repo AND c.sha=p.sha AND c.kind='commit'
   WHERE p.repo=${selected.repo} AND p.request=${selected.request}`;
  const bound=new Set(links.flatMap(link=>link.bound?[String(link.bound)]:[]));
  const matches=bound.size?bound:new Set(links.flatMap(link=>link.matched?[String(link.matched)]:[]));
  const opening=selected.kind==='pr.opened'?links.find(link=>link.kind==='internal.pr-bound'):undefined;
  const pointSha=opening?details(opening).pointSha:undefined;
  return {...selected,...pointSha?{pointSha}:{},sessionId:matches.size===1?[...matches][0]!:null};
 });
}

export async function listDevPipeline(db:Database,raw:unknown,now=Date.now()):Promise<PipelineView>{
 const query=PipelineQuery.parse(raw);
 const until=query.until??new Date(now+1).toISOString(),since=query.since??new Date(Date.parse(until)-7*day).toISOString();
 if(since>=until||Date.parse(until)-Date.parse(since)>93*day)throw new AppError('invalid_input','기간은 최대 93일이며 시작은 종료보다 앞서야 합니다.',422);
 return db.readSnapshot(async sql=>{
  const rows=await sql`SELECT * FROM dev_pipeline_events WHERE at>=${since} AND at<${until} AND kind<>'internal.pr-bound' ORDER BY at DESC,id DESC LIMIT ${limit+1}`;
  const events=rows.slice(0,limit).map(event).reverse();
  // Resolve links against all retained observations, not just the selected days. A matching object ID is not proof of authorship.
  const prs=sql.json([...new Map(events.filter(e=>e.request&&e.repo).map(e=>[prKey(e),[e.repo,e.request]])).values()]);
  const visibleSessions=sql.json([...new Set(events.flatMap(e=>e.sessionId?[e.sessionId]:[]))]);
  const links=await sql`WITH visible AS (SELECT value AS session FROM json_each(${visibleSessions})), keys AS (
   SELECT json_extract(value,'$[0]') AS repo,json_extract(value,'$[1]') AS request FROM json_each(${prs})
   UNION SELECT p.repo,p.request FROM visible v JOIN dev_pipeline_events p ON p.session_id=v.session WHERE p.request IS NOT NULL
   UNION SELECT p.repo,p.request FROM visible v JOIN dev_pipeline_events c ON c.session_id=v.session AND c.kind='commit'
    JOIN dev_pipeline_events p ON p.repo=c.repo AND p.sha=c.sha WHERE p.request IS NOT NULL
  ) SELECT DISTINCT p.repo,p.request,p.session_id AS bound,c.session_id AS matched,json_extract(p.details,'$.provider') AS provider,p.kind='internal.pr-bound' AS local_open FROM keys k
   JOIN dev_pipeline_events p ON p.repo=k.repo AND p.request=k.request
   LEFT JOIN dev_pipeline_events c ON c.repo=p.repo AND c.sha=p.sha AND c.kind='commit'`;
  const matches=new Map<string,LinkMatch>();
  for(const row of links){
   const key=prKey({repo:row.repo,request:row.request}),match=matches.get(key)??{bound:new Set<string>(),matched:new Set<string>(),localOpen:false,link:null};
   if(row.bound)match.bound.add(String(row.bound));
   if(row.local_open)match.localOpen=true;
   if(row.matched)match.matched.add(String(row.matched));
   if(!match.link&&(row.provider==='github'||row.provider==='gitlab')){
    const repo=String(row.repo),number=Number(row.request),url=pipelineRequestUrl(repo,row.provider,number);
    if(url)match.link={repo,number,url};
   }
   matches.set(key,match);
  }
  const bySession=new Map<string,PipelineLane['requests']>();
  const uniqueSession=(match:LinkMatch)=>{
   const found=match.bound.size?match.bound:match.matched;
   return found.size===1?[...found][0]!:null;
  };
  for(const match of matches.values()){
   const session=uniqueSession(match);
   if(session&&match.link){const items=bySession.get(session)??[];items.push(match.link);bySession.set(session,items);}
  }
  const sessionOf=(e:PipelineEvent)=>{
   if(!e.request)return e.sessionId;
   const match=matches.get(prKey(e));if(!match)return null;
   return uniqueSession(match);
  };
  const sessions=sql.json([...new Set(events.map(sessionOf).filter(Boolean))]);
  const assigned=await sql`SELECT e.* FROM json_each(${sessions}) s JOIN dev_pipeline_events e ON e.session_id=s.value AND e.kind='assigned' ORDER BY e.at,e.id`;
  const metadata=new Map(assigned.map(row=>[String(row.session_id),event(row)]));
  const lanes=new Map<string,PipelineLane>();
  const match=(value:string,filter:string)=>value.toLocaleLowerCase().includes(filter.toLocaleLowerCase());
  const wanted=(pr:Pick<PipelineEvent,'request'|'repo'>)=>(!query.pr||pr.request===query.pr)&&(!query.repo||pr.repo!==null&&match(pr.repo,query.repo));
  for(const e of events){
   if(e.request&&!wanted(e))continue;
   const sessionId=sessionOf(e),id=sessionId?'task:'+sessionId:e.request?'pr:'+prKey(e):'event:'+e.id,task=sessionId?metadata.get(sessionId):undefined;
   let lane=lanes.get(id);
   if(!lane){
    const requests=(sessionId?bySession.get(sessionId)??[]:[]).filter(pr=>wanted({repo:pr.repo,request:pr.number}));
    lane={id,sessionId,title:task?.title??null,agent:task?.agent??null,model:task?.model??null,
     repos:[...new Set([...task?.repo?[task.repo]:[],...requests.map(pr=>pr.repo)])],requests,events:[]};
    lanes.set(id,lane);
   }
   const confirmed=e.kind==='pr.opened'&&matches.get(prKey(e))?.localOpen;
   lane.events.push({...e,sessionId,...confirmed?{actor:{kind:'human',role:'owner',channel:'web'}}:{}});
   if(e.repo&&!lane.repos.includes(e.repo))lane.repos.push(e.repo);
   if(e.repo&&e.request&&e.provider&&!lane.requests.some(pr=>pr.repo===e.repo&&pr.number===e.request)){
    const url=pipelineRequestUrl(e.repo,e.provider,e.request);
    if(url)lane.requests.push({repo:e.repo,number:e.request,url});
   }
  }
  return {since,until,truncated:rows.length>limit,lanes:[...lanes.values()].filter(lane=>(!query.repo||lane.repos.some(repo=>match(repo,query.repo!)))&&(!query.pr||lane.requests.some(pr=>pr.number===query.pr))&&(!query.agent||[lane.agent,lane.model].some(value=>value&&match(value,query.agent!))))};
 });
}
