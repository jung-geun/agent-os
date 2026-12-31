import {execFileSync} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {afterEach,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {pipelineRequestUrl} from '@agent-os/contracts/dev-pipeline';
import {Database} from '@agent-os/db';
import {appendPipeline,listDevPipeline,observeWorktreePipeline,pipelineText,recordPipelineDecision,worktreePipelineRepo} from '../../apps/control/src/dev-pipeline.ts';
import {recordPipelinePoll,recordPipelineRequest} from '../../apps/control/src/dev-pipeline-remote.ts';
import {registerDevPipelineCli,registerDevPipelineRoutes} from '../../apps/control/src/dev-pipeline-routes.ts';
import {authorizeCli} from '../../apps/control/src/cli-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import type {RequestState} from '../../apps/control/src/remote-watch-provider.ts';
import type {WorktreeRecord} from '../../apps/control/src/native-worktree.ts';

const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const clean of cleanups.splice(0).reverse())await clean();});
const fixture=async()=>{
 const dir=await mkdtemp(join(tmpdir(),'tarsus-dev-pipeline-'));
 cleanups.push(()=>rm(dir,{recursive:true,force:true}));
 const path=join(dir,'control.db'),db=new Database(path);
 cleanups.push(()=>db.close());await db.migrate();return {db,path,dir};
};
const at=(minute:number)=>new Date(Date.UTC(2026,0,20,0,minute)).toISOString();
const range={since:at(0),until:at(150)},repo={provider:'github' as const,host:'https://github.com',repository:'team/app'};
const key=repo.host+'/'+repo.repository,sha='a'.repeat(40),sessionId=randomUUID();
const request=(data:Partial<RequestState>={}):RequestState=>({number:8,state:'open',approved:false,conflict:false,head:sha,checks:null,...data});
const poll=(start:number,end:number,items:Parameters<typeof recordPipelinePoll>[1]['items'])=>({repo,revision:'watch-1',previousCheck:Date.parse(at(start)),checked:Date.parse(at(end)),items});

it('retains observed events after restart, joins the exact head in the same repo and dedupes before a checkpoint',async()=>{
 const {db,path}=await fixture();
 const task={id:'task',kind:'assigned' as const,at:at(1),sessionId,repo:key,details:{title:'릴리스 검증',agent:'코딩 담당',model:'test-model'}};
 await appendPipeline(db.sql,task);
 await appendPipeline(db.sql,{...task,details:{title:'should not overwrite'}});
 await appendPipeline(db.sql,{id:'commit',kind:'commit',at:at(16),sessionId,repo:key,sha});
 const opened=request({openedAt:at(20),draft:true,reviewers:[]});
 const problem=request({openedAt:at(20),updatedAt:at(26),draft:false,reviewers:['user:3'],conflict:true,approved:true,
  review:{id:88,at:at(26),actor:{name:'reviewer'}},checks:{test:{kind:'check',result:'failure',attempt:323,at:at(24)}}});
 await recordPipelinePoll(db,poll(15,21,[{now:opened}]),[]);
 const changed=poll(21,30,[{before:opened,now:problem}]);
 await recordPipelinePoll(db,changed,[]);
 // A failure to save the checkpoint would replay this batch on a fresh database connection.
 const restarted=new Database(path);cleanups.push(()=>restarted.close());
 await recordPipelinePoll(restarted,{...changed,checked:Date.parse(at(35))},[]);
 const resolved=request({updatedAt:at(36),approved:true,head:sha,checks:{test:{kind:'check',result:'success',attempt:324,at:at(40)}}});
 await recordPipelinePoll(restarted,poll(35,45,[{before:problem,now:resolved}]),[]);
 await recordPipelinePoll(restarted,poll(45,60,[{before:resolved,now:request({state:'merged',mergedAt:at(52),merger:{name:'maintainer'}})}]),[]);
 const view=await listDevPipeline(restarted,{...range,repo:'team/app',pr:8,agent:'test-model'});
 expect(view.lanes).toHaveLength(1);
 const [lane]=view.lanes;expect(lane).toMatchObject({sessionId,title:'릴리스 검증',requests:[{number:8,url:'https://github.com/team/app/pull/8'}]});
 expect(lane!.events.map(event=>event.kind)).toEqual(expect.arrayContaining(['assigned','commit','pr.opened','pr.updated','pr.review_requested','pr.ready','pr.approved','pr.conflict','pr.resolved','pr.merged']));
 expect(lane!.events.filter(event=>event.kind==='pr.conflict')).toMatchObject([{at:at(30),clock:'observed',actor:{kind:'unknown'}}]);
 expect(lane!.events.filter(event=>event.kind==='pr.approved')).toMatchObject([{at:at(26),actor:{kind:'unknown',channel:'github',name:'reviewer'}}]);
 expect(lane!.events.filter(event=>event.kind==='pr.ci')).toMatchObject([{at:at(24),result:'failure'},{at:at(40),result:'success'}]);
 expect((await listDevPipeline(restarted,{since:at(45),until:at(60),agent:'test-model'})).lanes[0]?.sessionId).toBe(sessionId);
 expect((await listDevPipeline(restarted,{since:at(15),until:at(19),pr:8})).lanes[0]).toMatchObject({sessionId,events:[{kind:'commit'}],requests:[{number:8}]});
 expect((await listDevPipeline(restarted,{...range,pr:9})).lanes).toEqual([]);
});

it('does not infer historical opens, transition through unknown, or link an ambiguous SHA',async()=>{
 const {db}=await fixture();
 for(const id of ['session-a','session-b'])await appendPipeline(db.sql,{id,kind:'commit',at:at(11),sessionId:id,repo:key,sha});
 const old=request({number:9,state:'merged',openedAt:at(1),mergedAt:at(8)});
 const open=request({openedAt:at(17),conflict:null}),unknown=request({conflict:null});
 await recordPipelinePoll(db,poll(14,20,[{now:old},{now:open}]),[]);
 await recordPipelinePoll(db,poll(20,21,[{before:open,now:unknown}]),[]);
 await recordPipelinePoll(db,poll(21,25,[{before:unknown,now:request({conflict:false,state:'closed',closedAt:at(24)})}]),[]);
 let {lanes}=await listDevPipeline(db,{...range,pr:8});
 expect(lanes[0]).toMatchObject({sessionId:null,events:[{kind:'pr.opened'},{kind:'pr.closed',actor:{kind:'unknown'}}]});
 expect((await listDevPipeline(db,{...range,pr:9})).lanes).toEqual([]);
 // A separate explicit origin survives even without the source conversation table.
 await recordPipelinePoll(db,poll(25,27,[{now:request({number:12,openedAt:at(26)})}]),[]);
 await recordPipelineRequest(db,repo,12,'explicit-session',[],at(28));
 ({lanes}=await listDevPipeline(db,{...range,pr:12}));
 expect(lanes[0]).toMatchObject({sessionId:'explicit-session',events:[{kind:'pr.opened',actor:{kind:'human',role:'owner'}}]});
});

it('uses only commit facts from an enrolled worktree and never copies local paths, subjects or credentials',async()=>{
 const {db,dir}=await fixture(),git=(...args:string[])=>execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trim();
 git('init','-q');git('config','user.name','testing');git('config','user.email','test@example.invalid');
 git('remote','add','origin','https://pipeline-test-account@github.com/team/app.git');
 git('commit','--allow-empty','-qm','baseline');const base=git('rev-parse','HEAD');
 git('checkout','-qb','testing-branch');git('commit','--allow-empty','-qm','private subject should not persist');const head=git('rev-parse','HEAD');
 const candidate={sessionId,kind:undefined,mode:'git',repo:dir,gitDir:join(dir,'.git'),branch:'testing-branch',base} as WorktreeRecord;
 const now=new Date(Date.now()+10_000).toISOString(),begin=new Date(Date.now()-10_000).toISOString();
 await observeWorktreePipeline(db,candidate,now);
 const repository=await worktreePipelineRepo(dir);expect(repository).toBe(key);
 await appendPipeline(db.sql,{id:'enroll',kind:'assigned',at:begin,repo:repository,sessionId});
 await observeWorktreePipeline(db,candidate,now);await observeWorktreePipeline(db,candidate,now);
 const view=await listDevPipeline(db,{since:begin,until:now});
 expect(view.lanes[0]?.events.filter(ev=>ev.kind==='commit')).toMatchObject([{sha:head,repo:key}]);
 const text=JSON.stringify(view);expect(text).not.toMatch(/private subject|pipeline-test-account|testing-branch|tarsus-dev-pipeline-/);
 expect(pipelineText('chosen test-secret-value\u001b[31m',['test-secret-value'])).not.toMatch(/test-secret-value|\u001b/);
 expect(pipelineRequestUrl('https://github.com@other.invalid/team/app','github',8)).toBeNull();
});

it('keeps reads private for the owner and local CLI, and rejects a member or delegated agent',async()=>{
 const {db}=await fixture(),app=Fastify();cleanups.push(()=>app.close());
 app.setErrorHandler((error,_request,reply)=>{reply.code(error instanceof AppError?error.status:500).send({error:String(error)});});
 let principal:Principal|undefined;
 const ownerPrincipal=async()=>{if(!principal)throw new AppError('unauthorized','login',401);return principal;};
 registerDevPipelineRoutes(app,db,{ownerPrincipal,requireOwnerMutation:ownerPrincipal});
 registerDevPipelineCli(app,db,request=>authorizeCli(request,'test-only-token',1234));
 const web=()=>app.inject({method:'GET',url:'/api/dev-pipeline'});
 expect((await web()).statusCode).toBe(401);
 principal={kind:'owner',id:'owner:test',delegated:true,permissions:['*'],prefixes:['']};expect((await web()).statusCode).toBe(403);
 principal={kind:'owner',id:'owner:test',permissions:['*'],prefixes:['']};const valid=await web();expect(valid.statusCode).toBe(200);expect(valid.headers['cache-control']).toBe('no-store');
 const cli=(authorization?:string)=>app.inject({method:'GET',url:'/api/cli/dev-pipeline',remoteAddress:'127.0.0.1',headers:{host:'127.0.0.1:1234',...authorization?{authorization}:{}}});
 expect((await cli()).statusCode).toBe(401);expect((await cli('Bearer test-only-token')).statusCode).toBe(200);
 expect(agentRoutePolicy('GET','/api/dev-pipeline')).toBe('deny');
});


it('records bounded decision evidence, masks secrets before clipping, and keeps its authenticated origin',async()=>{
 const {db}=await fixture(),testSecret=['denim','walnut','known'].join('-');
 const decision={id:'ask-12',sessionId,runId:randomUUID(),at:at(42),question:'어느 테스트? '+testSecret,options:['스테이징','취소'],answer:'스테이징 '+testSecret,
  actor:{kind:'human',role:'manager',channel:'discord',name:'tester'} as const};
 await recordPipelineDecision(db.sql,decision,[testSecret]);
 await recordPipelineDecision(db.sql,{...decision,answer:'a retry must not replace the accepted answer'},[testSecret]);
 const {lanes}=await listDevPipeline(db,range);
 expect(lanes[0]?.events).toMatchObject([{kind:'decision',actor:decision.actor,options:decision.options}]);
 expect(lanes[0]?.events[0]?.answer).toMatch(/^스테이징 /);
 expect(JSON.stringify(lanes)).not.toContain(testSecret);
});
