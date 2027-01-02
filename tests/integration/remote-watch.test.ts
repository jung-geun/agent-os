import type {PipelinePoll} from '../../apps/control/src/dev-pipeline-remote.ts';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {GitSourceService} from '../../apps/control/src/git-sources.ts';
import {RemoteWatch,discoverRemotes} from '../../apps/control/src/remote-watch.ts';
import {subscribe,type AutomationBusEvent} from '../../apps/control/src/automation-events.ts';

const mergeSha='b'.repeat(40),head='a'.repeat(40),remoteText='untrusted remote title';
const cleanups:(()=>Promise<unknown>|void)[]=[];
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
const memory=()=>{
 const state=new Map<string,string>();
 return {state,get:async(name:string)=>state.get(name),set:async(name:string,value:string)=>{state.set(name,value);}};
};
async function fixture(provider:'github'|'gitlab'){
 const github=provider==='github',requestPath=github?'/pulls':'/merge_requests';
 const authValue='fixture-only-not-a-real-auth-value';
 const dir=await mkdtemp(join(tmpdir(),'tarsus-git-watch-'));cleanups.push(()=>rm(dir,{recursive:true,force:true}));
 let mode:'initial'|'changed'|'conflict-unknown'|'done'|'limited'='initial',now=Date.parse('2026-12-29T15:00:00Z'),conditional=0;
 const requests:{path:string;method:string|undefined;authenticated:boolean}[]=[];
 const server=createServer((req,res)=>{
  const url=new URL(req.url??'/','http://fake'),prefix=github?'/api/v3/repos/team/app':'/api/v4/projects/team%2Fapp';
  const path=url.pathname.slice(prefix.length),authenticated=req.headers.authorization==='Bearer '+authValue;
  requests.push({path,method:req.method,authenticated});
  if(!authenticated||!url.pathname.startsWith(prefix)){res.writeHead(401).end();return;}
  if(mode==='limited'){res.writeHead(429,{'retry-after':'300'}).end(remoteText);return;}
  const request=(number:number)=>({number,iid:number,title:remoteText,head:{sha:head},sha:head,
   state:mode==='done'?(number===1?(github?'closed':'merged'):'closed'):(github?'open':'opened'),merged:mode==='done'&&number===1,
   ...mode==='done'?(number===1?{merged_at:new Date(now).toISOString(),merge_commit_sha:mergeSha,merged_by:{login:'maintainer'}}:
    {closed_at:new Date(now).toISOString()}):{},
   mergeable:mode==='conflict-unknown'?null:mode!=='changed',has_conflicts:mode==='changed',detailed_merge_status:mode==='conflict-unknown'?'checking':'mergeable'});
  let body:unknown;
  if(path===requestPath)body=(mode==='initial'?[1]:[2,1]).map(request);
  else if(path===requestPath+'/1'||path===requestPath+'/2')body=request(Number(path.at(-1)));
  else if(path==='/issues/2/events'||path===requestPath+'/2/resource_state_events')body=[
   {event:'closed',state:'closed',created_at:new Date(now-1000).toISOString(),actor:{login:'old-closer'},user:{username:'old-closer'}},
   {event:'closed',state:'closed',created_at:new Date(now).toISOString(),actor:{login:'actual-closer'},user:{username:'actual-closer'}},
  ];
  else if(path.endsWith('/reviews'))body=mode==='initial'?[]:[{user:{id:123},state:'APPROVED',body:remoteText}];
  else if(path.endsWith('/approvals'))body={approved_by:mode==='initial'?[]:[{user:{id:123}}]};
  else if(path.endsWith('/check-runs'))body={check_runs:[{id:7,app:{id:3},name:remoteText,conclusion:mode==='initial'?'success':'failure'}]};
  else if(path.endsWith('/statuses'))body=[];
  else if(path.endsWith('/pipelines'))body=[{id:42,status:mode==='initial'?'success':'failed',sha:head}];
  else {res.writeHead(404).end();return;}
  const etag='"'+Buffer.from(JSON.stringify(body)).toString('base64').slice(-36)+'-'+mode+'"';
  if(req.headers['if-none-match']===etag){conditional++;res.writeHead(304).end();return;}
  res.writeHead(200,{'content-type':'application/json',etag}).end(JSON.stringify(body));
 }).listen(0,'127.0.0.1');
 await once(server,'listening');cleanups.push(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
 const origin='http://127.0.0.1:'+(server.address() as {port:number}).port,remote=origin+'/team/app.git';
 const gitSources=await new GitSourceService({store:memory(),privateDir:dir}).load();
 cleanups.push(()=>gitSources.close());
 await gitSources.create({kind:github?'github-enterprise':'gitlab-self',method:'token',name:'test',host:origin,allowInsecureHttp:true,token:authValue,scopes:['team/app']});
 const store=memory(),events:AutomationBusEvent[]=[],wake=vi.fn(async(_session:string,_key:string,_text:string)=>{});
 cleanups.push(subscribe(event=>{if(event.event.startsWith('git.remote.'))events.push(event);}));
 const start=async(timeline?:(poll:PipelinePoll)=>Promise<void>)=>{
  const watch=await new RemoteWatch({store,api:url=>gitSources.repositoryApi(url,[provider]),discover:async()=>[remote,remote,origin+'/another/no.git','https://unregistered.invalid/team/app.git','https://bad.invalid/%xy'],
   now:()=>now,leader:()=>true,wake,...timeline?{timeline}:{}}).start(false);
  cleanups.push(()=>watch.close());return watch;
 };
 return {start,events,wake,requests,store,authValue,mode:(value:typeof mode)=>{mode=value;},advance:(n=120_001)=>{now+=n;},conditional:()=>conditional};
}

it.each(['github','gitlab'] as const)('%s polls read-only, emits transitions, and keeps a durable baseline',async provider=>{
 const f=await fixture(provider);let watch=await f.start();
 await watch.poll();expect(f.events).toEqual([]);
 const [repo]=watch.list().items;expect(repo).toMatchObject({provider,connected:true,enabled:true,error:null,open:1});
 await watch.bind(repo!.host,repo!.repository,provider,1,'originating-session');
 f.advance();await watch.poll();expect(f.conditional()).toBeGreaterThan(0);
 f.advance();f.mode('changed');await watch.poll();
 expect(f.events.map(item=>item.event)).toEqual(expect.arrayContaining(['git.remote.opened','git.remote.approved','git.remote.conflict','git.remote.ci']));
 expect(f.events.every(item=>item.untrusted===true)).toBe(true);
 expect(f.wake).toHaveBeenCalledTimes(1);
 expect(f.wake.mock.calls[0]).toEqual(['originating-session',expect.any(String),expect.stringContaining('CI가 실패했습니다')]);
 // The owner's screen shows the title; it stays out of the checkpoint, events and wakes (checked at the end).
 const review=watch.review();
 expect(review.failed).toEqual([]);expect(review.items.map(item=>item.number).sort()).toEqual([1,2]);
 expect(review.items[0]).toMatchObject({kind:'pr',title:remoteText,state:'waiting',reasons:expect.arrayContaining(['병합 충돌','검사 실패 1개'])});
 const recorded=f.events.length;
 f.advance();f.mode('conflict-unknown');await watch.poll();
 const polls:PipelinePoll[]=[];
 f.advance();f.mode('changed');await watch.close();watch=await f.start(async poll=>{polls.push(poll);});await watch.poll();
 expect(f.events).toHaveLength(recorded);
 expect(f.wake).toHaveBeenCalledTimes(1);
 f.advance();f.mode('done');await watch.poll();
 expect(f.events.slice(recorded).map(item=>item.event).sort()).toEqual(['git.remote.closed','git.remote.merged']);
 expect(f.wake).toHaveBeenCalledTimes(2);
 expect(f.wake.mock.calls[1]?.[2]).toContain('병합되었습니다');
 expect(polls.at(-1)?.items.map(item=>item.now)).toEqual(expect.arrayContaining([
  expect.objectContaining({number:1,state:'merged',mergedSha:mergeSha,merger:{name:'maintainer'}}),
  expect.objectContaining({number:2,state:'closed',closer:{name:'actual-closer'}}),
 ]));
 expect(watch.review().items).toEqual([]);
 expect(f.requests.every(req=>req.method==='GET'&&req.authenticated)).toBe(true);
 const serialized=JSON.stringify([f.events,[...f.store.state.values()],f.wake.mock.calls]);
 expect(serialized).not.toContain(remoteText);expect(serialized).not.toContain(f.authValue);
});

it('persists rate limiting and repository opt-out across a restart, then re-baselines',async()=>{
 const f=await fixture('gitlab');let watch=await f.start();
 await watch.poll();f.advance();f.mode('limited');await watch.poll();
 const [repo]=watch.list().items;expect(repo?.error).toContain('호출 한도');
 const calls=f.requests.length;
 await watch.close();watch=await f.start();f.advance();await watch.poll();expect(f.requests).toHaveLength(calls);
 await watch.setEnabled(repo!.id,false);f.advance(300_001);f.mode('changed');await watch.poll();expect(f.requests).toHaveLength(calls);
 await watch.close();watch=await f.start();await watch.poll();expect(watch.list().items[0]?.enabled).toBe(false);
 await watch.setEnabled(repo!.id,true);await watch.poll();expect(f.requests.length).toBeGreaterThan(calls);expect(f.events).toEqual([]);
});

it('discovers all local fetch remotes only, including workspace clones',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'tarsus-git-watch-discovery-'));cleanups.push(()=>rm(dir,{recursive:true,force:true}));
 const repo=join(dir,'repos','one');await mkdir(repo,{recursive:true});
 const git=(...args:string[])=>execFileSync('git',['-C',repo,...args],{stdio:'ignore'});
 git('init');git('remote','add','origin','git@github.com:team/app.git');git('remote','add','another','https://gitlab.example/team/sub/app.git');
 git('config','remote.origin.pushurl','https://should-not-be-read.example/team/app.git');
 expect((await discoverRemotes(dir,[repo])).sort()).toEqual(['git@github.com:team/app.git','https://gitlab.example/team/sub/app.git']);
});


it('commits the timeline before moving the checkpoint and retries the same predecessor after a failure',async()=>{
 const f=await fixture('github');let reject=true;
 const timeline=vi.fn(async(_batch:PipelinePoll)=>{if(reject)throw new Error('pipeline database unavailable');});
 const watch=await f.start(timeline);
 await watch.poll();expect(timeline).not.toHaveBeenCalled();
 const persisted=[...f.store.state];
 f.advance();f.mode('changed');await expect(watch.poll()).rejects.toThrow('pipeline database unavailable');
 expect([...f.store.state]).toEqual(persisted);expect(f.events).toEqual([]);
 reject=false;await watch.poll();expect(timeline).toHaveBeenCalledTimes(2);
 expect(timeline.mock.calls[0]?.[0]).toEqual(timeline.mock.calls[1]?.[0]);
 expect([...f.store.state]).not.toEqual(persisted);expect(f.events.length).toBeGreaterThan(0);
});
