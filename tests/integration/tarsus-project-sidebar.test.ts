import Fastify from 'fastify';
import {z} from 'zod';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {copyFile,mkdir,mkdtemp,readdir,readFile,realpath,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {ProjectSidebar,WorkspaceResolution,type OriginAddress} from '@agent-os/contracts/workspace-projects';
import {Database} from '@agent-os/db';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {ensureWorkspaceProjectWorktree} from '../../apps/control/src/native-worktree.ts';
import {ProjectSidebarGroups} from '../../apps/control/src/project-sidebar.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {registerProjectRoutes} from '../../apps/control/src/projects-routes.ts';
import {WorkspaceProjectService} from '../../apps/control/src/workspace-projects.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {scriptedModel,nativeSpec,connectionId} from './native-model.ts';

const owner={requester:{kind:'owner'},role:'owner'} as const;
const hash=(id:string)=>createHash('sha256').update(id).digest('hex');
const migration='0073_project_sidebar_groups.sql';

describe('tarsus-owner project sidebar',()=>{
 let f:IntegrationFixture,agent:NativeAgentService,world:string,projects:ProjectService,workspaces:WorkspaceProjectService,groups:ProjectSidebarGroups;
 beforeEach(async()=>{
  f=await integrationFixture();world=await realpath(await mkdtemp(join(tmpdir(),'tarsus-project-sidebar-')));
  const home=join(world,'tarsus-home'),workspace=join(home,'tarsus-native');await mkdir(workspace,{recursive:true});
  const model=scriptedModel((_request,call)=>call===0?{tools:[{name:'write_file',args:{path:'tarsus-output.txt',content:'tarsus-project folder'}}]}:{text:'ok'});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['tarsus-fixture']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();
  projects=new ProjectService({db:f.db,agent,store:f.store,workspace:async()=>({root:workspace,restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{}});
  await projects.start();
  workspaces=new WorkspaceProjectService({db:f.db,hostId:async()=>`h-${'3'.repeat(32)}`,home:async()=>home,projects:{create:input=>projects.create(input,owner)},protectedRoots:[f.config.privateDir],
   worktreeRoot:join(world,'tarsus-worktrees'),webGit:{ensureWorktree:ensureWorkspaceProjectWorktree},checkWebFolder:folder=>agent.checkProjectSessionFolder(folder)});
  agent.projectSessionFolder=id=>workspaces.webSessionFolder(id);
  groups=new ProjectSidebarGroups(f.db);
 },60_000);
 afterEach(async()=>{projects?.close();await agent?.close();await f?.close();await rm(world,{recursive:true,force:true});},60_000);
 const make=async(name:string)=>{
  const cwd=join(world,name);await mkdir(cwd);const result=await workspaces.resolveWeb({name,cwd});
  if(result.state!=='bound')throw new Error('expected bound');return result;
 };
 const list=async()=>{const result=await agent.listSessions('hide',{projects:true,background:true});return {...result,sidebar:ProjectSidebar.parse(result.sidebar)};};

 it('tarsus-groups Discord and automation only for the owner, moves and removes idempotently without touching session records',async()=>{
  const a=await make('tarsus-one'),b=await make('tarsus-two'),discord=randomUUID(),automation=randomUUID();
  const origin=(channelId:string):OriginAddress=>({platform:'discord',connectorId:'123456700001',teamId:'123456700002',channelId});
  const first=origin('123456700003'),second=origin('123456700004');
  await workspaces.authorize(a.project.id,{address:first,visibility:'project'});
  await workspaces.authorize(b.project.id,{address:second,visibility:'project'});
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,external_ref,permission_mode,model) VALUES
   (${discord},'tarsus-private-discord','discord','123456799999','plan','tarsus-model'),(${automation},'tarsus-automation','console',NULL,'auto',NULL)`;
  const run=randomUUID(),snapshot=()=>f.db.sql`SELECT * FROM native_sessions WHERE id IN (${discord},${automation}) ORDER BY id`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,idempotency_key) VALUES(${run},${automation},'main','tarsus-history',${hash(run)},'succeeded','automation:tarsus-1')`;
  const before=await snapshot();
  expect((await list()).sidebar.groups).toEqual({[a.project.orchestratorSessionId]:a.project.id,[b.project.orchestratorSessionId]:b.project.id});
  for(const projectId of [a.project.id,a.project.id,b.project.id,b.project.id,null,null]){
   for(const id of [discord,automation])expect(await groups.move(id,{projectId})).toEqual({projectId});
   const result=await list();
   for(const id of [discord,automation]){
    expect(result.sidebar.groups[id]).toBe(projectId??undefined);
    expect(result.items.filter(item=>item.id===id)).toHaveLength(1);
    expect(await workspaces.webSessionFolder(id)).toBeNull();
   }
   for(const [project,address] of [[a.project,first],[b.project,second]] as const){
    const viewer={kind:'origin',address} as const;
    expect((await workspaces.sessions(project.id,viewer)).items).toEqual([]);
    await expect(workspaces.resume(discord,{},viewer)).rejects.toMatchObject({status:404});
   }
  }
  await expect(workspaces.sessions(a.project.id,{kind:'origin',address:origin('123456700005')})).rejects.toMatchObject({status:403});
  expect(await snapshot()).toEqual(before);
  expect(await f.db.sql`SELECT * FROM project_sessions`).toEqual([]);
  expect(await f.db.sql`SELECT prompt FROM native_runs WHERE id=${run}`).toEqual([{prompt:'tarsus-history'}]);
  expect((await list()).items.find(item=>item.id===automation)?.traits).toContain('automation');
 });

 it('tarsus-refuses sub-agents, orchestrators, archived projects and unknown IDs',async()=>{
  const a=await make('tarsus-active'),b=await make('tarsus-archived'),id=randomUUID(),child=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},'tarsus-main','console',NULL),(${child},'tarsus-child','console',${id})`;
  await f.db.sql`UPDATE projects SET state='archived' WHERE id=${b.project.id}`;
  for(const locked of [child,a.project.orchestratorSessionId,b.project.orchestratorSessionId]){
   await expect(groups.move(locked,{projectId:a.project.id})).rejects.toMatchObject({status:422});
   await expect(groups.move(locked,{projectId:null})).rejects.toMatchObject({status:422});
  }
  for(const projectId of [b.project.id,randomUUID()])await expect(groups.move(id,{projectId})).rejects.toMatchObject({status:404});
  await expect(groups.move(randomUUID(),{projectId:null})).rejects.toMatchObject({status:404});
  expect((await list()).sidebar.projects.map(item=>item.id)).toEqual([a.project.id]);
  expect((await list()).items.filter(item=>item.id===child)).toHaveLength(1);
  expect(await f.db.sql`SELECT * FROM project_sidebar_groups`).toEqual([]);
 });

 it('tarsus-resolves without duplicate or name matching, returns neutral or ambiguous instead of guessing',async()=>{
  const a=await make('tarsus-named');
  expect(await workspaces.resolveWeb({name:'tarsus-not-the-name',cwd:a.workspace.root})).toMatchObject({state:'bound',created:false,project:{id:a.project.id,name:'tarsus-named'}});
  const path=join(world,'tarsus-home','tarsus-elsewhere');await mkdir(path);
  expect(await workspaces.resolveWeb({name:'tarsus-named',cwd:'~/tarsus-elsewhere'})).toMatchObject({state:'bound',created:true,project:{workDir:path}});
  expect(await workspaces.resolveWeb({name:'tarsus-neutral',cwd:'~'})).toEqual({state:'neutral',reason:'home'});
  const shared=join(world,'tarsus-ambiguous');await mkdir(shared);
  const one=await projects.create({name:'tarsus-a',workDir:shared},owner);
  const two=await projects.create({name:'tarsus-b',workDir:shared},owner);
  const ambiguity=WorkspaceResolution.parse(await workspaces.resolveWeb({name:'tarsus-no-guess',cwd:shared}));
  expect(ambiguity).toMatchObject({state:'ambiguous',candidates:[{id:one.id},{id:two.id}]});
  const opened=await workspaces.createWebSession(two.id,{key:randomUUID()});
  expect(opened.session.checkout.kind).toBe('none');
  expect(await workspaces.webSessionFolder(opened.session.sessionId)).toBe(shared);
 });

 it('tarsus-starts one session per key, runs in its isolated checkout even after moving and removing it',async()=>{
  const root=join(world,'tarsus-git');await mkdir(root);
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,stdio:'pipe'});
  git('init','-q');git('-c','user.name=tarsus-fixture','-c','user.email=tarsus@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','--allow-empty','-qm','tarsus-initial');
  const project=WorkspaceResolution.parse(await workspaces.resolveWeb({name:'tarsus-git',cwd:root}));
  if(project.state!=='bound')throw new Error('expected bound');
  const other=await make('tarsus-unrelated'),first=await workspaces.createWebSession(project.project.id,{key:randomUUID()});
  expect(first.session.checkout).toMatchObject({kind:'root',path:root});
  const key=randomUUID(),opened=await workspaces.createWebSession(project.project.id,{key}),id=opened.session.sessionId;
  expect(opened).toMatchObject({created:true,session:{harness:'native',checkout:{kind:'worktree',state:'ready'}}});
  expect(await workspaces.createWebSession(project.project.id,{key})).toMatchObject({created:false,session:{sessionId:id,checkout:opened.session.checkout}});
  const checkout=await workspaces.webSessionFolder(id);
  expect(checkout).toBeTruthy();expect(checkout).not.toBe(root);
  await groups.move(id,{projectId:other.project.id});await groups.move(id,{projectId:null});
  expect(await workspaces.webSessionFolder(id)).toBe(checkout);
  const current=await list();expect(current.sidebar.groups[id]).toBeUndefined();expect(current.sidebar.suggestions?.[id]).toBe(project.project.id);
  await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const accepted=await agent.submit(id,{message:'tarsus write fixture',idempotencyKey:randomUUID()});
  expect(await agent.completion(accepted.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded'});
  expect(await readFile(join(checkout!,'tarsus-output.txt'),'utf8')).toBe('tarsus-project folder');
  await expect(readFile(join(root,'tarsus-output.txt'))).rejects.toMatchObject({code:'ENOENT'});
 },30_000);

 it('tarsus-creates a managed folder and groups an existing session without changing its execution workspace',async()=>{
  const existing=await make('tarsus-old-workspace');
  const {session}=await workspaces.createWebSession(existing.project.id,{key:randomUUID()});
  const snapshot=()=>f.db.sql`SELECT * FROM native_sessions WHERE id=${session.sessionId}`;
  const before=await snapshot(),checkout=await workspaces.webSessionFolder(session.sessionId);
  const project=await projects.createManaged({name:'새 프로젝트'},owner,session.sessionId);
  const root=join(world,'tarsus-home','tarsus-native','projects');
  expect(project.workDir).toBe(join(root,project.id));
  expect(await readdir(project.workDir)).toEqual([]);
  expect((await list()).sidebar.groups).toMatchObject({[session.sessionId]:project.id,[project.sessionId]:project.id});
  expect(await snapshot()).toEqual(before);
  expect(await workspaces.webSessionFolder(session.sessionId)).toBe(checkout);
  expect((await workspaces.createWebSession(project.id,{key:randomUUID()})).session.checkout).toMatchObject({path:project.workDir});
  await expect(projects.createManaged({name:'충돌',slug:project.slug},owner,session.sessionId)).rejects.toMatchObject({status:409});
  for(const [id,status] of [[project.sessionId,422],[randomUUID(),404]] as const){
   await expect(projects.createManaged({name:'실패'},owner,id)).rejects.toMatchObject({status});
  }
  await f.db.sql`UPDATE native_sessions SET archived_at=CURRENT_TIMESTAMP WHERE id=${session.sessionId}`;
  await expect(projects.createManaged({name:'보관 대화'},owner,session.sessionId)).rejects.toMatchObject({status:409});
  expect(await readdir(root)).toEqual([project.id]);
  expect((await projects.list()).items).toHaveLength(2);
 });

 it('tarsus-refuses a managed root symlink to private state',async()=>{
  const before=await readdir(f.config.privateDir);
  await symlink(f.config.privateDir,join(world,'tarsus-home','tarsus-native','projects'),'dir');
  await expect(projects.createManaged({name:'비공개 경로'},owner)).rejects.toMatchObject({code:'invalid_input'});
  expect(await readdir(f.config.privateDir)).toEqual(before);
  expect((await projects.list()).items).toEqual([]);
 });

 it('tarsus-project order persists and refuses unknown projects',async()=>{
  const a=await make('tarsus-order-a'),b=await make('tarsus-order-b');
  await groups.reorder({projectId:b.project.id,beforeId:a.project.id});
  expect((await new ProjectSidebarGroups(f.db).projects()).map(item=>item.id)).toEqual([b.project.id,a.project.id]);
  await expect(groups.reorder({projectId:randomUUID(),beforeId:a.project.id})).rejects.toMatchObject({status:404});
  expect((await groups.projects()).map(item=>item.id)).toEqual([b.project.id,a.project.id]);
 });

 it('tarsus-owner routes require a real owner and their owner mutation origin check',async()=>{
  const app=Fastify(),a=await make('tarsus-routes'),item=await agent.createSession({title:'tarsus-menu'});
  let viewer:'guest'|'delegated'|'owner'='guest',originOK=false;
  const signIn=async()=>{if(viewer==='guest')throw new AppError('unauthorized','tarsus-guest',401);return viewer==='owner'?f.owner:{...f.owner,delegated:true as const};};
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({code:error.code}):error instanceof z.ZodError?reply.code(422).send():reply.send(error));
  const auth={ownerPrincipal:signIn,requireOwnerMutation:async()=>{const principal=await signIn();if(!originOK)throw new AppError('forbidden','tarsus-origin',403);return principal;}};
  registerNativeAgentRoutes(app,{agent,auth});registerProjectRoutes(app,{projects,auth,sidebar:groups,workspaces});
  const url='/api/projects/sidebar/sessions/'+item.id,start='/api/projects/'+a.project.id+'/sidebar/sessions',get=()=>app.inject('/api/native-agent/sessions?projects=1'),
   fromSession=()=>app.inject({method:'POST',url:'/api/projects/session/'+item.id,payload:{name:'tarsus-from-session'}}),
   reorder=()=>app.inject({method:'PUT',url:'/api/projects/sidebar/order',payload:{projectId:a.project.id,beforeId:a.project.id}}),
   writes=()=>Promise.all([app.inject({method:'PUT',url,payload:{projectId:a.project.id}}),app.inject({method:'POST',url:start,payload:{key:randomUUID()}}),
    app.inject({method:'POST',url:'/api/projects/sidebar/resolve',payload:{name:'tarsus-route',cwd:a.workspace.root}})]);
  try{
   expect((await reorder()).statusCode).toBe(401);expect((await get()).statusCode).toBe(401);expect((await writes()).map(item=>item.statusCode)).toEqual([401,401,401]);expect((await fromSession()).statusCode).toBe(401);
   viewer='delegated';originOK=true;expect((await reorder()).statusCode).toBe(403);
   expect((await get()).statusCode).toBe(403);expect((await writes()).map(item=>item.statusCode)).toEqual([403,403,403]);expect((await fromSession()).statusCode).toBe(403);
   viewer='owner';originOK=false;expect((await reorder()).statusCode).toBe(403);expect((await writes()).map(item=>item.statusCode)).toEqual([403,403,403]);expect((await fromSession()).statusCode).toBe(403);
   originOK=true;expect((await reorder()).statusCode).toBe(200);expect((await writes()).map(item=>item.statusCode)).toEqual([200,201,200]);
   expect((await get()).json().sidebar.groups[item.id]).toBe(a.project.id);
   const linked=await fromSession();expect(linked.statusCode).toBe(201);
   expect((await get()).json().sidebar.groups[item.id]).toBe(linked.json().id);
   const managed=await app.inject({method:'POST',url:'/api/projects',payload:{name:'tarsus-no-path'}});
   expect(managed.statusCode).toBe(201);expect(await readdir(managed.json().workDir)).toEqual([]);
   const refused=await app.inject({method:'POST',url:'/api/projects',payload:{name:'tarsus-private',workDir:f.config.privateDir}});
   expect(refused.statusCode).toBe(422);
   expect((await app.inject('/api/native-agent/sessions?archived=only&projects=1')).json()).not.toHaveProperty('sidebar');
  }finally{await app.close();}
 });

 it('tarsus-measures a 300-conversation, 30-project sidebar snapshot',async()=>{
  await f.db.tx(async sql=>{
   for(let p=0;p<30;p++){
    const project=randomUUID(),orchestrator=randomUUID();
    await sql`INSERT INTO native_sessions(id,title,channel) VALUES(${orchestrator},${`tarsus-orchestrator-${p}`},'console')`;
    await sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${project},${`tarsus-${p}`},${`tarsus-project-${p}`},${world},${`tarsus-vault-${p}`},${orchestrator})`;
    for(let i=0;i<9;i++){
     const id=randomUUID(),run=randomUUID(),channel=i%3?'console':'discord';
     await sql`INSERT INTO native_sessions(id,title,channel,external_ref) VALUES(${id},${`tarsus-member-${p}-${i}`},${channel},${channel==='discord'?id:null})`;
     if(i!==0||p>=10)await sql`INSERT INTO project_sidebar_groups(session_id,project_id) VALUES(${id},${project})`;
     await sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${run},${id},'main','tarsus-list',${hash(run)},${i===5?'running':'succeeded'})`;
    }
   }
  });
  const snapshot=await list();expect(snapshot.items).toHaveLength(300);expect(new Set(snapshot.items.map(item=>item.id)).size).toBe(300);
  expect(snapshot.sidebar.projects).toHaveLength(30);expect(Object.keys(snapshot.sidebar.groups)).toHaveLength(290);
  const elapsed:number[]=[];
  for(let i=0;i<20;i++){
   const start=performance.now(),body=JSON.stringify(await list());expect(body.length).toBeGreaterThan(1000);elapsed.push(performance.now()-start);
  }
  elapsed.sort((a,b)=>a-b);
  console.log(`tarsus-list 300 conversations / 30 projects, warm n=20, median ${((elapsed[9]!+elapsed[10]!)/2).toFixed(2)} ms, p95 ${elapsed[18]!.toFixed(2)} ms`);
  expect(elapsed[18]).toBeLessThan(750);
 });
});

it('tarsus-expand coexists with the previous schema; old reads and deletion leave no dangling display data',async()=>{
 const migrations=join(import.meta.dirname,'../../packages/db/migrations'),dir=await mkdtemp(join(tmpdir(),'tarsus-migration-'));
 const previous=join(dir,'tarsus-previous');await mkdir(previous);
 for(const file of (await readdir(migrations)).filter(file=>file.endsWith('.sql')&&file<migration))await copyFile(join(migrations,file),join(previous,file));
 const path=join(dir,'tarsus.db'),old=new Database(path),next=new Database(path);
 const id=randomUUID(),leader=randomUUID(),project=randomUUID();
 try{
  expect(classifyMigration(migration,await readFile(join(migrations,migration),'utf8'))).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  await old.migrate(previous);
  await old.sql`INSERT INTO native_sessions(id,title,channel,external_ref) VALUES(${id},'tarsus-old','discord','123456700001'),(${leader},'tarsus-orchestrator','console',NULL)`;
  await old.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${project},'tarsus-old','tarsus-old','/tarsus','tarsus-old',${leader})`;
  const legacyList=()=>old.sql`SELECT * FROM native_sessions ORDER BY id`,before=await legacyList();
  await next.migrate();await next.migrate();await new ProjectSidebarGroups(next).move(id,{projectId:project});
  await old.migrate(previous);
  // Later expand migrations may add columns; every column the old version knows keeps its value.
  const after=await legacyList();
  expect(after).toHaveLength(before.length);
  expect(after).toMatchObject(before);
  expect(await old.sql`SELECT * FROM project_sessions`).toEqual([]);
  await old.sql`DELETE FROM native_sessions WHERE id=${id}`;
  expect(await next.sql`SELECT * FROM project_sidebar_groups`).toEqual([]);
 }finally{await next.close();await old.close();await rm(dir,{recursive:true,force:true});}
},30_000);
