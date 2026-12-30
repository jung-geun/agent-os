import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,expect,it,vi} from 'vitest';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {AppError,type Principal} from '@agent-os/contracts';
import {PipelineForkPreview,PipelineForkResult,pipelineActorLabel,pipelineChoice} from '@agent-os/contracts/dev-pipeline';
import {cliTokenFile} from '@agent-os/contracts/local-cli';
import {Database} from '@agent-os/db';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {authorizeCli} from '../../apps/control/src/cli-routes.ts';
import {appendPipeline,pipelineId,worktreePipelineRepo} from '../../apps/control/src/dev-pipeline.ts';
import {DevPipelineForks,type PipelineForkHost} from '../../apps/control/src/dev-pipeline-fork.ts';
import {registerDevPipelineCli,registerDevPipelineRoutes} from '../../apps/control/src/dev-pipeline-routes.ts';
import {NativeBranches,type BranchHost} from '../../apps/control/src/native-branch.ts';
import {NativeWorktrees} from '../../apps/control/src/native-worktree.ts';
import {pipelineCommand} from '../../scripts/agentos-cli/dev-pipeline.ts';

const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{vi.restoreAllMocks();for(const clean of cleanups.splice(0).reverse())await clean();});
const stamp=(seconds:number)=>new Date(Date.UTC(2026,0,1,0,0,seconds)).toISOString();
const owner:Principal={id:'owner:one',kind:'owner',permissions:['*'],prefixes:['']};
async function fixture(){
 const dir=await mkdtemp(join(tmpdir(),'tarsus-timeline-rewind-')),db=new Database(join(dir,'control.db'));
 cleanups.push(()=>rm(dir,{recursive:true,force:true}),()=>db.close());await db.migrate();
 const transcripts=new Map<string,AgentMessage[]>(),audit=vi.fn(async()=>{});
 const branchHost:BranchHost={db,workspaceRoot:dir,loadTranscript:async id=>transcripts.get(id)??[],saveTranscript:async(id,items)=>{transcripts.set(id,items);},
  sessionFile:id=>join(dir,id+'.json'),held:async(_sid,_except,fn)=>fn(),copyRedaction:async()=>{},attachments:{forRun:async()=>[],bindRun:async()=>{}},audit};
 const branches=new NativeBranches(branchHost);
 const host:PipelineForkHost={timelinePoint:branches.timelinePoint.bind(branches),forkTimeline:branches.forkTimeline.bind(branches),
  timelineGitTarget:async()=>null,openTimelineWorktree:async()=>{throw new Error('no checkout expected');}};
 const app=Fastify();cleanups.push(()=>app.close());
 app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'error',message:(error as Error).message}}));
 const sessionId=randomUUID(),id=pipelineId('fixture',sessionId);
 await db.sql`INSERT INTO native_sessions(id,title,channel,created_at) VALUES(${sessionId},'타임라인 검증','console',${stamp(0)})`;
 const addRun=async(n:number,session=sessionId,{state='succeeded',parent=null,finished=n+2}:{state?:string;parent?:string|null;finished?:number|null}={})=>{
  const run=randomUUID(),prompt='prompt '+n;
  await db.sql`INSERT INTO native_runs(id,session_id,role,parent_run_id,prompt,prompt_hash,state,final_text,created_at,started_at,finished_at)
   VALUES(${run},${session},${parent?'coding':'main'},${parent},${prompt},${pipelineId(prompt)},${state},${'answer '+n},${stamp(n)},${stamp(n)},${finished===null?null:stamp(finished)})`;
  return run;
 };
 return {dir,db,host,app,branches,transcripts,sessionId,id,addRun};
}
const route=(id:string,cli=false)=>'/api/'+(cli?'cli/':'')+'dev-pipeline/events/'+id+'/fork';

it('tarsus: requires non-delegated owner or local operator plus explicit, matching, single-use confirmation',async()=>{
 const {app,db,host,sessionId,id,addRun}=await fixture(),runId=await addRun(2),other=pipelineId('other');
 for(const eventId of [id,other])await appendPipeline(db.sql,{id:eventId,kind:'decision',sessionId,runId,at:stamp(6)});
 const forks=new DevPipelineForks(db,host);let principal:Principal|null=null;
 const auth=async()=>{if(!principal)throw new AppError('unauthorized','sign in',401);return principal;};
 registerDevPipelineRoutes(app,db,{ownerPrincipal:auth,requireOwnerMutation:async headers=>{
  const actor=await auth();if(headers.get('x-agent-os-csrf')!=='tarsus-decision-test')throw new AppError('forbidden','missing CSRF',403);return actor;
 }},forks);
 const localKey=randomUUID(),headers={host:'127.0.0.1:34231',authorization:'Bearer '+localKey};
 registerDevPipelineCli(app,db,req=>authorizeCli(req,localKey,34231),forks);
 const web=()=>app.inject({method:'GET',url:route(id)}),post=(payload:object,which=id,csrf=true)=>app.inject({method:'POST',url:route(which),payload,
  headers:csrf?{'x-agent-os-csrf':'tarsus-decision-test'}:{}});
 expect((await web()).statusCode).toBe(401);expect((await post({})).statusCode).toBe(401);
 for(const actor of [{...owner,kind:'channel' as const},{...owner,delegated:true as const},{...owner,kind:'agent' as const}]){
  principal=actor;expect((await web()).statusCode).toBe(403);expect((await post({})).statusCode).toBe(403);
 }
 principal=owner;
 expect((await post({confirm:true,token:randomUUID()})).statusCode).toBe(409);
 const preview=async()=>{const value=await web();expect(value.headers['cache-control']).toBe('no-store');return PipelineForkPreview.parse(value.json());};
 const {point,notRestored}=await preview();expect(point.ready).toBe(true);
 if(!point.ready)throw new Error(point.reason);
 expect(notRestored.join(' ')).toMatch(/보낸 메시지.*배포.*외부 서비스/);
 expect((await post({confirm:true,token:point.token},id,false)).statusCode).toBe(403);
 expect((await post({confirm:false,token:point.token})).statusCode).toBe(409);
 expect((await post({confirm:true,token:point.token,sha:'f'.repeat(40)})).statusCode).toBe(409);
 expect((await post({confirm:true,token:point.token},other)).statusCode).toBe(409);
 principal={...owner,id:'owner:two'};expect((await post({confirm:true,token:point.token})).statusCode).toBe(409);principal=owner;
 const cli=(payload?:object,remoteAddress='127.0.0.1',more:Record<string,string>={})=>app.inject({method:payload?'POST':'GET',url:route(id,true),remoteAddress,
  headers:{...headers,...more},...payload?{payload}:{}});
 expect((await cli(undefined,'192.0.2.2')).statusCode).toBe(403);
 expect((await cli(undefined,'127.0.0.1',{origin:'http://127.0.0.1:34231'})).statusCode).toBe(403);
 expect((await cli({confirm:true,token:point.token})).statusCode).toBe(409);
 expect((await db.sql`SELECT id FROM native_sessions`)).toHaveLength(1);
 const result=await Promise.all([post({confirm:true,token:point.token}),post({confirm:true,token:point.token})]);
 expect(result.map(reply=>reply.statusCode).sort()).toEqual([200,409]);
 expect(PipelineForkResult.parse(result.find(reply=>reply.statusCode===200)!.json())).toMatchObject({runs:1,git:null});
 expect((await db.sql`SELECT id FROM native_sessions`)).toHaveLength(2);
 const fresh=(await preview()).point;if(!fresh.ready)throw new Error(fresh.reason);
 vi.spyOn(Date,'now').mockReturnValue(Date.now()+6*60_000);
 expect((await post({confirm:true,token:fresh.token})).statusCode).toBe(409);
 expect((await db.sql`SELECT id FROM native_sessions`)).toHaveLength(2);
 for(const path of [route(':id'),route(':id',true)])for(const method of ['GET','POST'])expect(agentRoutePolicy(method,path)).toBe('deny');
});

it('tarsus: snapshots a real Git merge commit into a new branch; original refs, dirty files and later conversation stay unchanged',async()=>{
 const {dir,db,host,sessionId,id,transcripts,addRun}=await fixture(),repo=join(dir,'repo');await mkdir(repo);
 const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,encoding:'utf8',env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}}).trim();
 git('init','-q','-b','main');git('config','user.email','test@example.invalid');git('config','user.name','Testing');
 git('remote','add','origin','https://github.com/team/example.git');
 await writeFile(join(repo,'message.txt'),'base\n');await writeFile(join(repo,'.gitattributes'),'message.txt filter=tarsus\n');git('add','.');git('commit','-qm','base');
 git('switch','-qc','topic');await writeFile(join(repo,'message.txt'),'merged data\n');git('commit','-qam','topic change');
 git('switch','-q','main');git('merge','--no-ff','-qm','merge topic','topic');const sha=git('rev-parse','HEAD');
 git('commit','--allow-empty','-qm','later work');const beforeHead=git('rev-parse','HEAD'),beforeTopic=git('rev-parse','topic');
 await writeFile(join(repo,'message.txt'),'dirty original\n');
 await writeFile(join(repo,'.git','hooks','post-checkout'),'#!/bin/sh\nprintf hook > '+JSON.stringify(join(dir,'hook-ran'))+'\n',{mode:0o755});
 git('config','filter.tarsus.smudge','tee '+JSON.stringify(join(dir,'filter-ran')));git('config','filter.tarsus.required','true');
 const native=new NativeWorktrees({home:dir}),context={scope:'host' as const,root:dir,protectedRoots:[]},repoKey=await worktreePipelineRepo(repo);
 host.timelineGitTarget=(_session,key,commit)=>key===repoKey?native.timelineTarget(context,repo,commit):Promise.resolve(null);
 host.openTimelineWorktree=(target,sid)=>native.openTimeline(context,target,sid);
 const earlier=await addRun(1),partial=await addRun(8,sessionId,{finished:18});await addRun(22);
 transcripts.set(sessionId,[{role:'user',content:'old prompt',timestamp:Date.parse(stamp(1))},
  {role:'assistant',content:[{type:'text',text:'old answer'}],timestamp:Date.parse(stamp(2))},
  {role:'user',content:'later prompt',timestamp:Date.parse(stamp(8))},{role:'assistant',content:[{type:'text',text:'later answer'}],timestamp:Date.parse(stamp(17))}] as AgentMessage[]);
 await db.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES
  (${sessionId},${partial},'message.interim',${db.sql.json({text:'known at selection'})},${stamp(9)}),
  (${sessionId},${partial},'message.final',${db.sql.json({text:'future final'})},${stamp(17)}),
  (${sessionId},${partial},'run.question',${db.sql.json({state:'asked'})},${stamp(9)})`;
 await appendPipeline(db.sql,{id,kind:'pr.merged',sessionId,repo:repoKey,request:18,at:stamp(10),sha:beforeTopic,details:{pointSha:sha}});
 const forks=new DevPipelineForks(db,host),preview=await forks.preview(id,'fixture');
 expect(preview.point).toMatchObject({ready:true,runs:2,git:{sha,source:'event'}});
 if(!preview.point.ready)throw new Error(preview.point.reason);
 expect(git('worktree','list','--porcelain')).not.toContain('agentos/timeline-');
 const result=await forks.execute(id,{confirm:true,token:preview.point.token},'fixture');
 expect(result).toMatchObject({runs:2,messages:2,git:{sha,branch:expect.stringMatching(/^agentos\/timeline-/)},gitWarning:null});
 const work=result.git!;expect(git('-C',work.path,'rev-parse','HEAD')).toBe(sha);
 expect(git('-C',work.path,'rev-parse','--abbrev-ref','HEAD')).toBe(work.branch);
 expect(await readFile(join(work.path,'message.txt'),'utf8')).toBe('merged data\n');
 expect(await readFile(join(repo,'message.txt'),'utf8')).toBe('dirty original\n');
 await expect(readFile(join(dir,'hook-ran'))).rejects.toMatchObject({code:'ENOENT'});
 await expect(readFile(join(dir,'filter-ran'))).rejects.toMatchObject({code:'ENOENT'});
 expect(git('rev-parse','HEAD')).toBe(beforeHead);expect(git('rev-parse','topic')).toBe(beforeTopic);
 expect(await native.timelineCwd(context,(await native.timelineForConversation(result.sessionId))!)).toBe(work.path);
 expect(await db.sql`SELECT id,final_text FROM native_runs WHERE session_id=${sessionId} ORDER BY created_at`).toMatchObject([{id:earlier},{id:partial,final_text:'answer 8'},{}]);
 expect(await db.sql`SELECT state,final_text FROM native_runs WHERE session_id=${result.sessionId} ORDER BY created_at`).toMatchObject([
  {state:'succeeded',final_text:'answer 1'},{state:'interrupted',final_text:null},
 ]);
 expect(await db.sql`SELECT type FROM native_events WHERE session_id=${result.sessionId}`).toMatchObject([{type:'message.interim'}]);
 expect(transcripts.get(result.sessionId)).toEqual(transcripts.get(sessionId)!.slice(0,2));
});

it('tarsus: refuses missing, ambiguous, busy and changed points; never guesses a polled PR head',async()=>{
 const {db,host,sessionId,id,addRun}=await fixture(),forks=new DevPipelineForks(db,host),repo='https://github.com/team/example',sha='a'.repeat(40);
 await appendPipeline(db.sql,{id,kind:'pr.closed',repo,sha,request:1,at:stamp(8)});
 expect((await forks.preview(id,'fixture')).point).toMatchObject({ready:false,reason:expect.stringContaining('원본 대화 연결')});
 await expect(forks.preview(pipelineId('missing'),'fixture')).rejects.toMatchObject({status:404});
 const runId=await addRun(2,sessionId,{state:'running',finished:null});
 await appendPipeline(db.sql,{id:pipelineId('bind'),kind:'internal.pr-bound',sessionId,repo,request:1,at:stamp(1)});
 expect((await forks.preview(id,'fixture')).point).toMatchObject({ready:false,reason:expect.stringContaining('작업이 진행 중')});
 await db.sql`UPDATE native_runs SET state='succeeded',finished_at=${stamp(4)} WHERE id=${runId}`;
 const git=vi.spyOn(host,'timelineGitTarget');
 const stable=(await forks.preview(id,'fixture')).point;
 expect(stable).toMatchObject({ready:true,git:null,gitReason:expect.stringContaining('커밋 기록이 없습니다')});expect(git).not.toHaveBeenCalled();
 const known=(await db.sql`SELECT count(*) AS n FROM native_sessions`)[0]!.n;
 await appendPipeline(db.sql,{id:pipelineId('different binding'),kind:'pr.opened',sessionId:randomUUID(),repo,request:1,at:stamp(5)});
 if(!stable.ready)throw new Error(stable.reason);
 await expect(forks.execute(id,{confirm:true,token:stable.token},'fixture')).rejects.toMatchObject({status:409});
 expect((await db.sql`SELECT count(*) AS n FROM native_sessions`)[0]!.n).toBe(known);
 const rewindPoint=pipelineId('rewound');await appendPipeline(db.sql,{id:rewindPoint,kind:'decision',sessionId,runId,at:stamp(5)});
 await db.sql`UPDATE native_runs SET rewound_at=${stamp(7)} WHERE id=${runId}`;
 expect((await forks.preview(rewindPoint,'fixture')).point).toMatchObject({ready:false,reason:expect.stringContaining('되감겨')});
 const deleted=pipelineId('deleted');await appendPipeline(db.sql,{id:deleted,kind:'assigned',sessionId:randomUUID(),at:stamp(5)});
 expect((await forks.preview(deleted,'fixture')).point).toMatchObject({ready:false,reason:expect.stringContaining('삭제')});
});

it('tarsus: copies a child task as a new standalone conversation without reviving it',async()=>{
 const {db,sessionId,branches,addRun}=await fixture(),parent=await addRun(1),child=randomUUID();
 await db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id,created_at) VALUES(${child},'child','console',${sessionId},${stamp(4)})`;
 const assigned=await addRun(4,child,{parent,finished:12});
 await db.sql`UPDATE native_sessions SET created_at=${new Date(Date.parse(stamp(4))+4).toISOString()} WHERE id=${child}`;
 await db.sql`UPDATE native_runs SET created_at=${new Date(Date.parse(stamp(4))+4).toISOString()} WHERE id=${assigned}`;
 await expect(branches.fork(child,{})).rejects.toMatchObject({code:'subsession_read_only'});
 const branched=await branches.forkTimeline(child,stamp(4),assigned);
 expect(await db.sql`SELECT parent_session_id,forked_from_session_id,forked_from_run_id FROM native_sessions WHERE id=${branched.sessionId}`).toMatchObject([
  {parent_session_id:null,forked_from_session_id:child,forked_from_run_id:assigned},
 ]);
 expect(await db.sql`SELECT role,state,final_text FROM native_runs WHERE session_id=${branched.sessionId}`).toMatchObject([{role:'main',state:'interrupted',final_text:null}]);
});

it('tarsus: CLI lists actor and choice and requires the preview token before executing',async()=>{
 const {app,db,dir,host,sessionId,id}=await fixture(),secret=randomUUID();let port=0;
 const forks=new DevPipelineForks(db,host);
 registerDevPipelineCli(app,db,req=>authorizeCli(req,secret,port),forks);
 await app.listen({host:'127.0.0.1',port:0});const address=app.server.address();
 if(!address||typeof address==='string')throw new Error('test listener has no port');port=address.port;
 const store=new PrivateStore(join(dir,'private'));await store.initialize();
 await store.set('config.json',JSON.stringify({vault:dir,controlPort:port}));await store.set(cliTokenFile,secret);
 await appendPipeline(db.sql,{id,kind:'decision',sessionId,at:stamp(6),details:{actor:{kind:'agent',runId:null,model:'test-model'},answer:'스테이징 선택'}});
 const io={out:vi.fn<(text:string)=>void>(),err:vi.fn<(text:string)=>void>(),tty:false,styled:false,colour:false,width:80},options={home:dir,io};
 expect(await pipelineCommand(['list','--since',stamp(0),'--until',stamp(10)],options)).toBe(0);
 expect(io.out.mock.lastCall?.[0]).toContain('주체: 에이전트 · test-model');expect(io.out.mock.lastCall?.[0]).toContain('선택: 스테이징 선택');
 expect(await pipelineCommand(['fork',id,'--json'],options)).toBe(0);
 const preview=PipelineForkPreview.parse(JSON.parse(io.out.mock.lastCall![0]));
 expect(preview.notRestored.join(' ')).toContain('배포');expect((await db.sql`SELECT id FROM native_sessions`)).toHaveLength(1);
 if(!preview.point.ready)throw new Error(preview.point.reason);
 expect(await pipelineCommand(['fork',id,'--confirm',preview.point.token],options)).toBe(0);
 expect(io.out.mock.lastCall?.[0]).toContain('새 대화:');
 expect((await db.sql`SELECT id FROM native_sessions`)).toHaveLength(2);
 expect(pipelineActorLabel(undefined)).toBe('알 수 없음');
 expect(pipelineChoice({kind:'pr.closed'} as Parameters<typeof pipelineChoice>[0])).toBe('병합 없이 PR 닫기');
});

it('tarsus: anchors a decision to the prior recorded commit, rejects changed evidence, and reports a failed Git checkout separately',async()=>{
 const {db,host,sessionId,id}=await fixture(),forks=new DevPipelineForks(db,host),repo='https://github.com/team/example',sha='a'.repeat(40);
 await appendPipeline(db.sql,{id,kind:'decision',sessionId,at:stamp(8)});
 await appendPipeline(db.sql,{id:pipelineId('base'),kind:'assigned',sessionId,at:stamp(2),repo,details:{pointSha:sha}});
 await appendPipeline(db.sql,{id:pipelineId('not yet observed'),kind:'commit',sessionId,at:stamp(6),observedAt:stamp(9),repo,sha:'b'.repeat(40)});
 host.timelineGitTarget=async(_session,candidate,commit)=>candidate===repo&&commit===sha?{repo:'/repo',gitDir:'/repo/.git',sha}:null;
 const point=(await forks.preview(id,'fixture')).point;
 expect(point).toMatchObject({ready:true,git:{repo,sha,source:'last-recorded'}});
 if(!point.ready)throw new Error(point.reason);
 const target=host.timelineGitTarget;host.timelineGitTarget=async()=>null;
 await expect(forks.execute(id,{confirm:true,token:point.token},'fixture')).rejects.toMatchObject({code:'pipeline_preview_required'});
 expect((await db.sql`SELECT id FROM native_sessions`)).toHaveLength(1);
 host.timelineGitTarget=target;
 const fresh=(await forks.preview(id,'fixture')).point;if(!fresh.ready)throw new Error(fresh.reason);
 const made=await forks.execute(id,{confirm:true,token:fresh.token},'fixture');
 expect(made).toMatchObject({git:null,gitFailed:true,gitWarning:expect.stringContaining('대화는 분기했지만')});
 expect((await db.sql`SELECT id FROM native_sessions`)).toHaveLength(2);
 await appendPipeline(db.sql,{id:pipelineId('ambiguous at base'),kind:'commit',sessionId,at:stamp(2),repo,sha:'c'.repeat(40)});
 expect((await forks.preview(id,'fixture')).point).toMatchObject({ready:true,git:null,gitReason:expect.stringContaining('같은 시각')});
});
