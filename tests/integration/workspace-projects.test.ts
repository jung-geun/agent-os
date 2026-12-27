import Fastify from 'fastify';
import {randomUUID,createHash} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readdir,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {originStableKey,parseOriginStableKey,worktreeBranch,WorkspaceResolution,type OriginAddress,type SpineViewer,type WorktreePlan} from '@agent-os/contracts/workspace-projects';
import {Database} from '@agent-os/db';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {registerCliWorkspaceRoutes} from '../../apps/control/src/cli-workspace-routes.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {writeProjectSettings} from '../../apps/control/src/project-setting-rows.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {canonicalRoot,localHostId,neutralPlace} from '../../apps/control/src/workspace-host.ts';
import {WorkspaceProjectService} from '../../apps/control/src/workspace-projects.ts';
import {ControlError} from '../../scripts/agentos-cli/client.ts';
import {createProjectSession,linkWorkspace,resumeProjectSession,startupWorkspace} from '../../scripts/agentos-cli/workspace-project.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {scriptedModel} from './native-model.ts';

/*
 * Workspace project spine (migration 0064, workspace-projects.ts, docs/workspace-projects.md). Real SQLite, the real ProjectService
 * (projects are the existing ones), fixture folders in a temporary directory. No git is run: repositories and linked worktrees are
 * `.git` entries written by hand, which is all the spine reads.
 */
const migrations=join(import.meta.dirname,'../../packages/db/migrations'),name='0064_workspace_projects.sql';
const HOST='h-'+'a'.repeat(32),REMOTE='h-'+'b'.repeat(32);
const repo=async(dir:string)=>{await mkdir(join(dir,'.git'),{recursive:true});await writeFile(join(dir,'.git','HEAD'),'ref: refs/heads/main\n');return dir;};
/** A linked worktree of `main` at `dir`, as `git worktree add` lays it out. */
const linkedWorktree=async(main:string,dir:string,id:string)=>{
 const gitDir=join(main,'.git','worktrees',id);
 await mkdir(gitDir,{recursive:true});await mkdir(dir,{recursive:true});
 await writeFile(join(gitDir,'commondir'),'../..\n');await writeFile(join(dir,'.git'),'gitdir: '+gitDir+'\n');
 return dir;
};

describe('migration 0064_workspace_projects.sql',()=>{
 it('only adds: an older database keeps its projects, sessions and Discord link, and older code\'s reads and deletes still work',async()=>{
  const sql=await readFile(join(migrations,name),'utf8');
  expect(sql.split('\n')[0]).toBe('-- aos:compat expand');
  expect(classifyMigration(name,sql)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  const dir=await mkdtemp(join(tmpdir(),'aos-spine-migrate-')),older=join(dir,'older');
  await mkdir(older);
  for(const file of (await readdir(migrations)).filter(file=>file.endsWith('.sql')&&file<'0064'))await copyFile(join(migrations,file),join(older,file));
  const db=new Database(join(dir,'m.db'));
  try{
   await db.migrate(older);
   const session=randomUUID(),project=randomUUID(),plain=randomUUID();
   await db.sql`INSERT INTO native_sessions(id,title,channel,external_ref) VALUES(${session},'p','discord','4444455555')`;
   await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${plain},'plain','console')`;
   await db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id,discord_guild_id,discord_channel_id) VALUES(${project},'old-one','Old','/tmp','proj-old-one',${session},'1111122222','4444455555')`;
   const read=async()=>JSON.parse(JSON.stringify({projects:await db.sql`SELECT * FROM projects`,sessions:await db.sql`SELECT * FROM native_sessions ORDER BY id`})) as {projects:unknown[];sessions:unknown[]};
   const before=await read();
   await db.migrate();await db.migrate();
   // Later expand migrations may add columns; every column the old version knows keeps its value.
   const after=await read();
   expect([after.projects.length,after.sessions.length]).toEqual([1,2]);
   expect(after).toMatchObject(before);
   for(const table of ['project_workspaces','project_channel_groups','project_origins','project_sessions'])expect(await db.sql.unsafe('SELECT count(*) AS n FROM '+table)).toEqual([{n:0}]);
   // An older Control deletes a conversation without knowing project_sessions: its row goes with it.
   await db.sql`INSERT INTO project_sessions(session_id,project_id,checkout) VALUES(${plain},${project},'none')`;
   await db.sql`DELETE FROM native_sessions WHERE id=${plain}`;
   expect(await db.sql`SELECT count(*) AS n FROM project_sessions`).toEqual([{n:0}]);
   // One workspace per (host, root); one active origin per stable key.
   const ws=(root:string)=>db.sql`INSERT INTO project_workspaces(id,project_id,host_id,root,root_kind) VALUES(${randomUUID()},${project},${HOST},${root},'dir')`;
   await ws('/a');await expect(ws('/a')).rejects.toThrow();await ws('/b');
  }finally{await db.close();await rm(dir,{recursive:true,force:true});}
 });
});

describe('host and canonical root (workspace-host.ts)',()=>{
 let dir:string;
 beforeEach(async()=>{dir=await realpath(await mkdtemp(join(tmpdir(),'aos-spine-root-')));});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 it('resolves a folder to its main repository root: sub-folders, symlinks and linked worktrees are the same workspace',async()=>{
  const main=await repo(join(dir,'app'));
  await mkdir(join(main,'src','deep'),{recursive:true});
  await symlink(main,join(dir,'alias'));
  const tree=await linkedWorktree(main,join(dir,'trees','feature'),'feature');
  await mkdir(join(tree,'src'),{recursive:true});
  for(const path of [main,join(main,'src','deep'),join(dir,'alias'),join(dir,'alias','src'),tree,join(tree,'src')])expect(await canonicalRoot(path),path).toMatchObject({root:main,kind:'git'});
  // A submodule (a gitdir pointer without commondir) is a repository of its own; a plain folder stands for itself.
  const sub=join(main,'vendor','lib');await mkdir(sub,{recursive:true});await writeFile(join(sub,'.git'),'gitdir: ../../.git/modules/lib\n');
  expect(await canonicalRoot(sub)).toMatchObject({root:sub,kind:'git'});
  const plain=join(dir,'notes');await mkdir(plain);
  expect(await canonicalRoot(plain)).toEqual({cwd:plain,root:plain,kind:'dir'});
  expect(await canonicalRoot(join(dir,'missing'))).toBeNull();
  await writeFile(join(dir,'file.txt'),'x');expect(await canonicalRoot(join(dir,'file.txt'))).toBeNull();
 });
 it('knows the neutral places and gives the machine one stable id',async()=>{
  expect(neutralPlace('/','/home/k')).toBe('root');expect(neutralPlace('/home/k','/home/k')).toBe('home');expect(neutralPlace('/home/k/code','/home/k')).toBeNull();
  const id=await localHostId({});
  expect(id).toMatch(/^h-[0-9a-f]{32}$/);expect(await localHostId({})).toBe(id);
  expect(await localHostId({AGENTOS_HOST_ID:REMOTE})).toBe(REMOTE);expect(await localHostId({AGENTOS_HOST_ID:'my-laptop'})).toBe(id);
 });
});

describe('workspace project spine',()=>{
 let f:IntegrationFixture,agent:NativeAgentService,projects:ProjectService,spine:WorkspaceProjectService,dir:string,home:string,now:number;
 const made:WorktreePlan[]=[];let gitFails=false;
 const here=(cwd:string,hostId=HOST)=>({location:{hostId,cwd,home:hostId===HOST?home:'/Users/remote'}});
 const bound=async(cwd:string,hostId=HOST)=>{const result=await spine.resolve(here(cwd,hostId));if(result.state!=='bound')throw new Error('expected bound, got '+result.state);return result;};
 const count=async(table:string)=>Number((await f.db.sql.unsafe('SELECT count(*) AS n FROM '+table))[0]!.n);
 const run=async(sessionId:string,state:string)=>{const id=randomUUID();await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${id},${sessionId},'main','p',${createHash('sha256').update(id).digest('hex')},${state})`;return id;};
 beforeEach(async()=>{
  f=await integrationFixture();
  dir=await realpath(await mkdtemp(join(tmpdir(),'aos-spine-')));home=join(dir,'home');await mkdir(home);
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(()=>({text:'ok'})).api,store:f.store,audit:async()=>{}});
  await agent.start();
  projects=new ProjectService({db:f.db,agent,store:f.store,workspace:async()=>({root:workspace,restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{}});
  await projects.start();
  now=Date.parse('2027-01-10T00:00:00.000Z');made.length=0;gitFails=false;
  spine=new WorkspaceProjectService({db:f.db,hostId:async()=>HOST,home:async()=>home,projects:{create:input=>projects.create(input,{requester:{kind:'owner'},role:'owner'})},protectedRoots:[f.config.privateDir],
   worktreeRoot:join(dir,'worktrees'),git:{ensureWorktree:async plan=>{if(gitFails)throw new Error('git failed');made.push(plan);return {path:plan.path,branch:plan.branch};}},now:()=>now});
 },60000);
 afterEach(async()=>{await agent?.close();await f?.close();await rm(dir,{recursive:true,force:true});},60000);

 it('home and the file system root are neutral; nothing is created there',async()=>{
  await repo(home);   // a dotfiles repository in the home directory does not make home a project
  expect(await spine.resolve(here(home))).toEqual({state:'neutral',reason:'home'});
  expect(await spine.resolve(here('/'))).toEqual({state:'neutral',reason:'root'});
  expect(await spine.resolve(here(f.config.privateDir))).toEqual({state:'neutral',reason:'protected'});
  expect(await count('projects')).toBe(0);expect(await count('project_workspaces')).toBe(0);
  // A folder under that home is its own workspace, not "the home repository".
  const notes=join(home,'notes');await mkdir(notes);
  expect((await bound(notes)).workspace).toMatchObject({root:notes,rootKind:'dir',onControl:true});
 });
 it('a new folder gets one project, however often and however concurrently it is asked; every path into the repository is that project',async()=>{
  const main=await repo(join(dir,'code','app'));await mkdir(join(main,'src'),{recursive:true});
  const tree=await linkedWorktree(main,join(dir,'trees','fix'),'fix');
  const answers=await Promise.all([main,join(main,'src'),tree,main,join(main,'src')].map(path=>spine.resolve(here(path))));
  expect(answers.every(answer=>answer.state==='bound')).toBe(true);
  const ids=new Set(answers.map(answer=>answer.state==='bound'?answer.project.id+'/'+answer.workspace.id:''));
  expect(ids.size).toBe(1);expect(answers.filter(answer=>answer.state==='bound'&&answer.created)).toHaveLength(1);
  expect(await count('projects')).toBe(1);expect(await count('project_workspaces')).toBe(1);
  const again=await bound(main);
  expect(again).toMatchObject({created:false,project:{name:'app',slug:'app',workDir:main,state:'active',lastHarness:null,lastSessionId:null},workspace:{hostId:HOST,root:main,rootKind:'git',onControl:true},sessions:[]});
  // It is an ordinary project: its own orchestrator conversation, listed by the existing service.
  const listed=(await projects.list()).items;
  expect(listed.map(item=>[item.id,item.sessionId])).toEqual([[again.project.id,again.project.orchestratorSessionId]]);
  // A second Control instance on the same database finds the same one.
  const other=new WorkspaceProjectService({db:f.db,hostId:async()=>HOST,home:async()=>home,projects:{create:async()=>{throw new Error('must not create');}},protectedRoots:[],worktreeRoot:join(dir,'w2')});
  expect(await other.resolve(here(tree))).toMatchObject({state:'bound',created:false,project:{id:again.project.id}});
 });
 it('never merges by name: two folders called the same are two projects, and a folder is found again after its project is renamed',async()=>{
  const one=await repo(join(dir,'a','site')),two=await repo(join(dir,'b','site'));
  const first=await bound(one),second=await bound(two);
  expect(first.project.id).not.toBe(second.project.id);
  expect([first.project.name,second.project.name]).toEqual(['site','site']);expect([first.project.slug,second.project.slug]).toEqual(['site','site-2']);
  await f.db.sql`UPDATE projects SET name='Renamed',slug='renamed' WHERE id=${first.project.id}`;
  expect((await bound(one)).project).toMatchObject({id:first.project.id,slug:'renamed'});
  expect(await count('projects')).toBe(2);
 });
 it('reuses the existing project whose working directory is the folder; several such projects are ambiguous until the owner links one',async()=>{
  const main=await repo(join(dir,'existing'));await mkdir(join(main,'pkg'));
  const old=await projects.create({name:'오래된 프로젝트',workDir:join(main,'pkg')},{requester:{kind:'owner'},role:'owner'});
  const found=await bound(main);
  expect(found).toMatchObject({created:false,project:{id:old.id,orchestratorSessionId:old.sessionId}});expect(await count('projects')).toBe(1);
  const shared=join(dir,'shared');await mkdir(shared);
  const a=await projects.create({name:'A',workDir:shared},{requester:{kind:'owner'},role:'owner'}),b=await projects.create({name:'B',workDir:shared},{requester:{kind:'owner'},role:'owner'});
  const unclear=await spine.resolve(here(shared));
  expect(unclear).toMatchObject({state:'ambiguous',root:shared});
  expect(unclear.state==='ambiguous'&&unclear.candidates.map(item=>item.id)).toEqual([a.id,b.id]);
  expect(await count('projects')).toBe(3);expect(await count('project_workspaces')).toBe(1);
  expect(await spine.link({...here(shared),project:b.slug})).toMatchObject({state:'bound',project:{id:b.id}});
  expect(await spine.link({...here(shared),project:b.id})).toMatchObject({state:'bound',project:{id:b.id}});
  await expect(spine.link({...here(shared),project:a.id})).rejects.toMatchObject({code:'conflict'});
  expect((await bound(shared)).project.id).toBe(b.id);
  // An archived project is not picked up for a folder.
  const gone=join(dir,'gone');await mkdir(gone);
  const archived=await projects.create({name:'gone',workDir:gone},{requester:{kind:'owner'},role:'owner'});
  await f.db.sql`UPDATE projects SET state='archived' WHERE id=${archived.id}`;
  expect((await bound(gone)).project.id).not.toBe(archived.id);
 });
 it('only looks when asked not to create, stays neutral while projects are off, and refuses a folder this machine does not have',async()=>{
  const fresh=join(dir,'fresh');await mkdir(fresh);
  expect(await spine.resolve({...here(fresh),create:false})).toEqual({state:'unbound',root:fresh,rootKind:'dir',onControl:true,reason:'lookup'});
  await writeProjectSettings(f.store,{enabled:false});
  expect(await spine.resolve(here(fresh))).toMatchObject({state:'neutral',reason:'disabled'});
  expect(await count('projects')).toBe(0);expect(await count('project_workspaces')).toBe(0);
  await expect(spine.resolve(here(join(dir,'nowhere')))).rejects.toMatchObject({code:'workspace_not_found',status:404});
  await writeProjectSettings(f.store,{enabled:true});
  expect(await spine.resolve(here(fresh))).toMatchObject({state:'bound',created:true});
 });
 it('a client on another machine: its path is never taken for a folder here, nothing is created, and it works once linked',async()=>{
  const main=await repo(join(dir,'both'));
  const local=await bound(main);
  // The same path text from another host is another workspace, although the folder exists on this machine.
  const remote={location:{hostId:REMOTE,hostLabel:'laptop',cwd:join(main,'src')+'/',home:'/Users/remote',gitRoot:main}};
  expect(await spine.resolve(remote)).toEqual({state:'unbound',root:main,rootKind:'git',onControl:false,reason:'remote'});
  expect(await spine.resolve({location:{hostId:REMOTE,cwd:'/does/not/exist/here'}})).toEqual({state:'unbound',root:'/does/not/exist/here',rootKind:'dir',onControl:false,reason:'remote'});
  expect(await spine.resolve({location:{hostId:REMOTE,cwd:'/Users/remote/',home:'/Users/remote'}})).toEqual({state:'neutral',reason:'home'});
  expect(await spine.resolve({location:{hostId:REMOTE,cwd:'C:\\'}})).toEqual({state:'neutral',reason:'root'});
  expect(await count('projects')).toBe(1);expect(await count('project_workspaces')).toBe(1);
  const linked=await spine.link({...remote,project:local.project.slug});
  expect(linked).toMatchObject({state:'bound',project:{id:local.project.id},workspace:{hostId:REMOTE,hostLabel:'laptop',root:main,onControl:false}});
  expect(linked.state==='bound'&&linked.workspace.id).not.toBe(local.workspace.id);
  // A conversation started from the remote workspace has no folder on the Control machine: no checkout, no worktree, no upload path.
  const opened=await spine.createSession(local.project.id,{workspaceId:linked.state==='bound'?linked.workspace.id:''});
  expect(opened.session).toMatchObject({checkout:{kind:'none'},source:{kind:'workspace',hostId:REMOTE}});
  expect(await spine.uploadScope(opened.session.sessionId)).toMatchObject({projectId:local.project.id,checkoutPath:null});
  expect(made).toEqual([]);
  // Each workspace lists its own conversations.
  expect((await bound(main)).sessions).toEqual([]);
  expect((await spine.resolve(remote)).state==='bound'&&(await spine.sessions(local.project.id)).items.map(item=>item.sessionId)).toEqual([opened.session.sessionId]);
 });
 it('lists, creates and resumes a project\'s conversations and remembers the harness used last',async()=>{
  const main=await repo(join(dir,'talk'));
  const {project,workspace}=await bound(main);
  const first=await spine.createSession(project.slug,{workspaceId:workspace.id,title:'첫 작업',harness:'claude-code',key:'tui-start-0001'});
  expect(first).toMatchObject({created:true,moved:false,session:{title:'첫 작업',harness:'claude-code',active:false,lastState:null,checkout:{kind:'root',path:main,shared:false},source:{kind:'workspace',workspaceId:workspace.id,hostId:HOST}}});
  // A retried create (same key) is the same conversation.
  expect((await spine.createSession(project.id,{workspaceId:workspace.id,key:'tui-start-0001'}))).toMatchObject({created:false,session:{sessionId:first.session.sessionId}});
  now+=1000;
  const second=await spine.createSession(project.id,{title:'폴더 없는 대화',harness:'codex'});
  expect(second.session).toMatchObject({checkout:{kind:'none'},source:{kind:'project'}});
  // The project is not a conversation: its orchestrator's is not among them, and both are ordinary console conversations.
  const list=await spine.sessions(project.id);
  expect(list.items.map(item=>item.sessionId)).toEqual([second.session.sessionId,first.session.sessionId]);
  expect(list.items.map(item=>item.sessionId)).not.toContain(project.orchestratorSessionId);
  expect(list.project).toMatchObject({lastHarness:'codex',lastSessionId:second.session.sessionId});
  expect((await agent.listSessions()).items.filter(item=>[first.session.sessionId,second.session.sessionId].includes(item.id)).map(item=>item.channel)).toEqual(['console','console']);
  expect(await f.db.sql`SELECT count(*) AS n FROM native_sessions WHERE project_id IS NOT NULL`).toEqual([{n:1}]);
  expect((await spine.sessions(project.id,{kind:'owner'},{workspaceId:workspace.id})).items.map(item=>item.sessionId)).toEqual([first.session.sessionId]);
  expect((await bound(main)).sessions.map(item=>item.sessionId)).toEqual([first.session.sessionId]);
  now+=1000;await run(first.session.sessionId,'succeeded');
  const resumed=await spine.resume(first.session.sessionId,{harness:'native'});
  expect(resumed).toMatchObject({created:false,session:{harness:'native',lastState:'succeeded'},project:{lastHarness:'native',lastSessionId:first.session.sessionId}});
  expect((await spine.project(project.slug))).toMatchObject({lastHarness:'native'});
  await expect(spine.resume(randomUUID())).rejects.toMatchObject({status:404});
  await expect(spine.createSession(project.id,{workspaceId:randomUUID()})).rejects.toMatchObject({status:404});
  // An existing conversation joins a project with its history where it is; an orchestrator's or another project's does not.
  const loose=(await agent.createSession({title:'전부터 하던 대화'})).id;const kept=await run(loose,'succeeded');
  expect((await spine.adopt(project.id,loose,{workspaceId:workspace.id})).session).toMatchObject({sessionId:loose,title:'전부터 하던 대화',lastState:'succeeded'});
  expect(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${loose}`).toEqual([{id:kept}]);
  await expect(spine.adopt(project.id,project.orchestratorSessionId)).rejects.toMatchObject({status:422});
  const elsewhere=await bound(await repo(join(dir,'elsewhere')));
  await expect(spine.adopt(elsewhere.project.id,loose)).rejects.toMatchObject({code:'conflict'});
  await f.db.sql`UPDATE projects SET state='archived' WHERE id=${project.id}`;
  await expect(spine.createSession(project.id,{})).rejects.toMatchObject({code:'conflict'});
 });
 it('isolates concurrent conversations of one repository: one holds the root, the others get worktrees of their own',async()=>{
  const main=await repo(join(dir,'iso'));
  const {project,workspace}=await bound(main);
  const [a,b,c]=await Promise.all([1,2,3].map(n=>spine.createSession(project.id,{workspaceId:workspace.id,title:'동시 '+n})));
  const kinds=[a,b,c].map(item=>item.session.checkout.kind).sort();
  expect(kinds).toEqual(['root','worktree','worktree']);
  const holder=[a,b,c].find(item=>item.session.checkout.kind==='root')!,others=[a,b,c].filter(item=>item!==holder);
  for(const item of others){
   const id=item.session.sessionId,checkout=item.session.checkout;
   expect(checkout).toEqual({kind:'worktree',path:join(dir,'worktrees',project.slug,id.replace(/-/g,'').slice(0,12)),branch:worktreeBranch(id),base:'HEAD',state:'ready'});
  }
  expect(new Set(others.map(item=>item.session.checkout.kind==='worktree'&&item.session.checkout.path)).size).toBe(2);
  expect(made.map(plan=>[plan.root,plan.workspaceId,plan.base])).toEqual([[main,workspace.id,'HEAD'],[main,workspace.id,'HEAD']]);
  // A worktree is kept: resuming does not plan another, and the root holder renews its hold.
  made.length=0;
  expect((await spine.resume(others[0]!.session.sessionId)).session.checkout).toEqual(others[0]!.session.checkout);expect(made).toEqual([]);
  expect((await spine.uploadScope(others[0]!.session.sessionId))?.checkoutPath).toBe(others[0]!.session.checkout.kind==='worktree'?others[0]!.session.checkout.path:'');
  // The holder leaves: the next new conversation takes the root; when the first comes back while it is held, it moves to a worktree.
  expect(await spine.release(holder.session.sessionId)).toEqual({released:true});
  const next=await spine.createSession(project.id,{workspaceId:workspace.id});
  expect(next.session.checkout).toMatchObject({kind:'root',path:main});
  const back=await spine.resume(holder.session.sessionId);
  expect(back).toMatchObject({moved:true,session:{checkout:{kind:'worktree',state:'ready'}}});
  // A hold ends by itself (lease) unless the conversation is running.
  now+=11*60_000;
  const later=await spine.createSession(project.id,{workspaceId:workspace.id});
  expect(later.session.checkout.kind).toBe('root');
  now+=11*60_000;const working=await run(later.session.sessionId,'running');
  gitFails=true;
  const blocked=await spine.createSession(project.id,{workspaceId:workspace.id});
  expect(blocked.session.checkout).toMatchObject({kind:'worktree',state:'failed'});
  await f.db.sql`UPDATE native_runs SET state='succeeded' WHERE id=${working}`;
  expect((await spine.createSession(project.id,{workspaceId:workspace.id})).session.checkout.kind).toBe('root');
 });
 it('a folder that is not a repository cannot be isolated: the second conversation is told the root is shared',async()=>{
  const plain=join(dir,'plain');await mkdir(plain);
  const {project,workspace}=await bound(plain);
  const first=await spine.createSession(project.id,{workspaceId:workspace.id}),second=await spine.createSession(project.id,{workspaceId:workspace.id});
  expect(first.session.checkout).toMatchObject({kind:'root',shared:false,heldBy:null});
  expect(second.session.checkout).toMatchObject({kind:'root',path:plain,shared:true,heldBy:first.session.sessionId,leaseUntil:null});
  expect(made).toEqual([]);
 });

 describe('chat origins',()=>{
  const slack=(teamId:string,channelId='C0GENERAL'):OriginAddress=>({platform:'slack',connectorId:'A0APP',teamId,channelId});
  const discord=(channelId:string,connectorId='900000000000000001'):OriginAddress=>({platform:'discord',connectorId,teamId:'1111122222',channelId});
  const as=(address:OriginAddress):SpineViewer=>({kind:'origin',address});
  it('names a channel by connector, team and channel ids: the same channel id (or name) elsewhere is another origin',async()=>{
   expect(originStableKey(slack('T0ONE'))).toBe('slack:A0APP:T0ONE:C0GENERAL');
   expect(parseOriginStableKey('slack:A0APP:T0ONE:C0GENERAL')).toEqual(slack('T0ONE'));expect(parseOriginStableKey('slack:A0APP:T0ONE')).toBeNull();
   expect(()=>originStableKey({...slack('T0ONE'),channelId:'a:b'})).toThrow();
   const one=await bound(await repo(join(dir,'one'))),two=await bound(await repo(join(dir,'two')));
   const first=await spine.authorize(one.project.id,{address:slack('T0ONE'),label:'#general'},{kind:'owner'});
   // Same channel id and same name in another Slack workspace, and under another connector: three origins, two projects, no merge.
   const second=await spine.authorize(two.project.id,{address:slack('T0TWO'),label:'#general'});
   const third=await spine.authorize(two.project.id,{address:{...slack('T0ONE'),connectorId:'A0OTHER'},label:'#general'});
   expect(new Set([first.id,second.id,third.id]).size).toBe(3);
   expect((await spine.lookupOrigin(slack('T0ONE')))?.project.id).toBe(one.project.id);
   expect((await spine.lookupOrigin(slack('T0TWO')))?.project.id).toBe(two.project.id);
   expect(await spine.lookupOrigin(slack('T0THREE'))).toBeNull();
   // A channel serves one project; authorising it again for its own project is the same origin.
   await expect(spine.authorize(two.project.id,{address:slack('T0ONE')})).rejects.toMatchObject({code:'conflict'});
   expect((await spine.authorize(one.project.id,{address:slack('T0ONE'),group:'ops',visibility:'group'})).id).toBe(first.id);
   const groups=await spine.groups(one.project.id);
   expect(groups.groups.map(group=>[group.name,group.origins.map(origin=>origin.stableKey)])).toEqual([['default',[]],['ops',['slack:A0APP:T0ONE:C0GENERAL']]]);
  });
  it('keeps one conversation per thread for good, and shows each channel only what its origin\'s privacy allows',async()=>{
   const {project,workspace}=await bound(await repo(join(dir,'acl')));
   const other=await bound(await repo(join(dir,'acl-other')));
   const priv=slack('T0ONE','C0PRIVATE'),team=slack('T0ONE','C0TEAM'),mate=slack('T0ONE','C0MATE'),open=slack('T0ONE','C0OPEN'),far=slack('T0ONE','C0FAR'),alien=slack('T0ONE','C0ALIEN');
   await spine.authorize(project.id,{address:priv,group:'core'});                              // origin (default): itself only
   await spine.authorize(project.id,{address:team,group:'core',visibility:'group'});
   await spine.authorize(project.id,{address:mate,group:'core'});
   await spine.authorize(project.id,{address:open,group:'public',visibility:'project'});
   await spine.authorize(project.id,{address:far,group:'public'});
   await spine.authorize(other.project.id,{address:alien,visibility:'project'});
   const tui=await spine.createSession(project.id,{workspaceId:workspace.id,title:'터미널'});
   const open1=async(address:OriginAddress,thread:string)=>(await spine.openThread(address,thread,{title:address.channelId+'/'+thread,harness:'native'})).sessionId;
   const p=await open1(priv,'171.1'),t=await open1(team,'171.2'),m=await open1(mate,''),o=await open1(open,'171.4'),x=await open1(alien,'171.5');
   // One conversation per (origin, thread): asked again (also concurrently) it is the same; the same thread id in another channel is another.
   expect(await Promise.all([open1(priv,'171.1'),open1(priv,'171.1')])).toEqual([p,p]);
   expect(await open1(team,'171.1')).not.toBe(p);
   const t2=(await f.db.sql`SELECT session_id FROM project_sessions WHERE thread_id='171.1' AND session_id<>${p}`)[0]!.session_id as string;
   const seen=async(viewer:SpineViewer)=>(await spine.sessions(project.id,viewer)).items.map(item=>item.sessionId).sort();
   const set=(...ids:string[])=>[...ids].sort();
   expect(await seen({kind:'owner'})).toEqual(set(tui.session.sessionId,p,t,t2,m,o));
   expect(await seen(as(priv))).toEqual(set(p,t,t2,o));       // its own + its group's `group` + the project's `project`
   expect(await seen(as(mate))).toEqual(set(m,t,t2,o));
   expect(await seen(as(far))).toEqual(set(o));               // another group: only `project`
   expect(await seen(as(open))).toEqual(set(o));
   // Never: a terminal conversation, another project's conversations (even `project` ones), or anything for an unauthorised channel.
   for(const viewer of [priv,team,mate,open,far])expect(await seen(as(viewer))).not.toContain(tui.session.sessionId);
   await expect(spine.sessions(other.project.id,as(priv))).rejects.toMatchObject({status:404});
   await expect(spine.sessions(project.id,as(alien))).rejects.toMatchObject({status:404});
   await expect(spine.sessions(project.id,as(slack('T0ONE','C0NOBODY')))).rejects.toMatchObject({code:'origin_not_authorized',status:403});
   // Resuming follows the same rule and does not say whether a hidden conversation exists.
   expect((await spine.resume(t,{harness:'codex'},as(mate))).session).toMatchObject({sessionId:t,harness:'codex',checkout:{kind:'none'}});
   for(const hidden of [p,x,tui.session.sessionId])await expect(spine.resume(hidden,{},as(mate))).rejects.toMatchObject({status:404});
   expect((await spine.lookupOrigin(far))?.project).toMatchObject({lastSessionId:o});
   // Revoking: the channel reads nothing more; the conversations and their history stay; authorising again restores the same threads.
   const origin=(await spine.lookupOrigin(priv))!.origin;
   expect((await spine.revoke(origin.id,{kind:'owner'})).revokedAt).not.toBeNull();
   expect(await spine.lookupOrigin(priv)).toBeNull();
   await expect(spine.openThread(priv,'171.1')).rejects.toMatchObject({code:'origin_not_authorized'});
   await expect(seen(as(priv))).rejects.toMatchObject({status:403});
   expect(await seen({kind:'owner'})).toContain(p);
   expect((await spine.authorize(project.id,{address:priv,group:'core'})).id).toBe(origin.id);
   expect(await open1(priv,'171.1')).toBe(p);
  });
  it('takes a project\'s Discord link of before over by ids, once, and keeps the channel on the orchestrator conversation',async()=>{
   const {project}=await bound(await repo(join(dir,'legacy')));
   await f.db.sql`UPDATE projects SET discord_guild_id='1111122222',discord_channel_id='4444455555' WHERE id=${project.id}`;
   await f.db.sql`UPDATE native_sessions SET channel='discord',external_ref='4444455555' WHERE id=${project.orchestratorSessionId}`;
   expect(await spine.lookupOrigin(discord('9999988888'))).toBeNull();
   expect(await spine.lookupOrigin({...discord('4444455555'),teamId:'7777766666'})).toBeNull();   // same channel id, another server: not it
   const found=await spine.lookupOrigin(discord('4444455555'));
   expect(found).toMatchObject({project:{id:project.id},origin:{legacy:true,visibility:'origin',stableKey:'discord:900000000000000001:1111122222:4444455555'}});
   expect((await spine.lookupOrigin(discord('4444455555')))?.origin.id).toBe(found!.origin.id);
   expect(await spine.lookupOrigin(discord('4444455555','900000000000000002'))).toBeNull();        // another bot does not inherit it
   expect(await count('project_origins')).toBe(1);
   expect(await spine.openThread(discord('4444455555'),'')).toMatchObject({sessionId:project.orchestratorSessionId,orchestrator:true,created:false});
   // A thread the connector already keeps a conversation for (its own reference) becomes the origin's thread, history and all.
   const thread=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,external_ref) VALUES(${thread},'스레드','discord','5555566666')`;const kept=await run(thread,'succeeded');
   expect(await spine.openThread(discord('4444455555'),'5555566666',{externalRef:'5555566666'})).toMatchObject({sessionId:thread,created:false,orchestrator:false});
   expect(await spine.openThread(discord('4444455555'),'5555566666',{externalRef:'5555566666'})).toMatchObject({sessionId:thread,created:false});
   expect(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${thread}`).toEqual([{id:kept}]);
   const fresh=await spine.openThread(discord('4444455555'),'6666677777');
   expect(fresh).toMatchObject({created:true,orchestrator:false});
   expect(await f.db.sql`SELECT channel,external_ref FROM native_sessions WHERE id=${fresh.sessionId}`).toEqual([{channel:'discord',external_ref:'origin:discord:900000000000000001:1111122222:4444455555#6666677777'}]);
   expect((await spine.sessions(project.id)).items.map(item=>item.sessionId).sort()).toEqual([thread,fresh.sessionId].sort());
   // Revoked, the old link is not taken over a second time.
   await spine.revoke(found!.origin.id);
   expect(await spine.lookupOrigin(discord('4444455555'))).toBeNull();expect(await count('project_origins')).toBe(1);
  });
  it('adopts the Slack conversations an install already had in a channel when the owner asks, and leaves the others alone',async()=>{
   const {project}=await bound(await repo(join(dir,'slack')));
   const add=async(ref:string)=>{const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,external_ref) VALUES(${id},${ref},'discord',${ref})`;await run(id,'succeeded');return id;};
   const channel=await add('slack:C0GENERAL'),thread=await add('slack:C0GENERAL:1712.55'),otherChannel=await add('slack:C0GENERAL2'),dm=await add('slack:D0DM');
   await spine.authorize(project.id,{address:slack('T0ONE')},{kind:'owner'});
   expect((await spine.sessions(project.id)).items).toEqual([]);          // not without being asked
   await spine.authorize(project.id,{address:slack('T0ONE')},{kind:'owner'},{adoptExisting:true});
   await spine.authorize(project.id,{address:slack('T0ONE')},{kind:'owner'},{adoptExisting:true});
   const items=(await spine.sessions(project.id)).items;
   expect(items.map(item=>[item.sessionId,item.source.kind==='origin'&&item.source.threadId,item.lastState]).sort()).toEqual([[channel,'','succeeded'],[thread,'1712.55','succeeded']].sort());
   expect(items.map(item=>item.sessionId)).not.toContain(otherChannel);expect(items.map(item=>item.sessionId)).not.toContain(dm);
   expect((await spine.openThread(slack('T0ONE'),'1712.55')).sessionId).toBe(thread);
   expect(await count('native_runs')).toBe(4);
  });
 });

 describe('CLI routes and the terminal\'s start',()=>{
  const serve=async()=>{
   const app=Fastify();let allowed=true;
   app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):reply.code(422).send({error:{code:'invalid_input',message:'bad'}}));
   registerCliWorkspaceRoutes(app,{local:()=>{if(!allowed)throw new AppError('unauthorized','no',401);},workspaces:spine,hostId:async()=>HOST});
   const calls:string[]=[];
   const client={call:async<T>(method:string,path:string,schema:{parse(value:unknown):T},body?:unknown):Promise<T>=>{
    calls.push(method+' '+path);
    const response=await app.inject({method:method as 'GET',url:path,...body===undefined?{}:{payload:body as object}});
    if(response.statusCode>=300){const error=response.json().error;throw new ControlError(response.statusCode,error.code,error.message);}
    return schema.parse(response.json());
   }};
   return {app,client:client as never,calls,deny:()=>{allowed=false;}};
  };
  it('tells the terminal its folder\'s project and that project\'s conversations from this folder, and never picks one',async()=>{
   const {app,client,calls}=await serve();
   try{
    const env={AGENTOS_HOST_ID:HOST},main=await repo(join(dir,'tui')),elsewhere=await repo(join(dir,'tui-other'));
    // Home: neutral without asking Control (nothing can be created).
    expect(await startupWorkspace(client,{cwd:home,home,env})).toEqual({kind:'neutral',reason:'home'});
    expect(await startupWorkspace(client,{cwd:join(dir,'absent'),home,env})).toEqual({kind:'neutral',reason:'missing'});
    expect(calls).toEqual([]);
    // Work going on in another folder's project, used most recently of all.
    const away=await startupWorkspace(client,{cwd:elsewhere,home,env});
    if(away.kind!=='project')throw new Error(away.kind);
    const busy=await createProjectSession(client,away.project.id,{workspaceId:away.workspace.id,title:'다른 폴더의 작업',harness:'native'});
    await run(busy.session.sessionId,'running');
    const loose=(await agent.createSession({title:'프로젝트 없는 최근 대화'})).id;
    // A new folder: its own project, with no conversation to attach to.
    await mkdir(join(main,'src'));
    const first=await startupWorkspace(client,{cwd:join(main,'src'),home,env});
    expect(first).toMatchObject({kind:'project',created:true,project:{name:'tui'},workspace:{root:main},sessions:[]});
    if(first.kind!=='project')throw new Error(first.kind);
    const mine=await createProjectSession(client,first.project.slug,{workspaceId:first.workspace.id,harness:'claude-code',key:'start-'+randomUUID()});
    now+=1000;
    const again=await startupWorkspace(client,{cwd:main,home,env});
    expect(again).toMatchObject({kind:'project',created:false,project:{id:first.project.id,lastHarness:'claude-code'}});
    expect(again.kind==='project'&&again.sessions.map(item=>item.sessionId)).toEqual([mine.session.sessionId]);
    expect(JSON.stringify(again)).not.toContain(busy.session.sessionId);expect(JSON.stringify(again)).not.toContain(loose);
    expect((await resumeProjectSession(client,mine.session.sessionId,{harness:'native'})).project.lastHarness).toBe('native');
    expect(await startupWorkspace(client,{cwd:join(dir,'look'),home,env,create:false}).catch(()=>null)).toEqual({kind:'neutral',reason:'missing'});
    // The terminal on another machine: nothing is assumed about its path; the owner links it.
    const far=await startupWorkspace(client,{cwd:main,home,env:{AGENTOS_HOST_ID:REMOTE}});
    expect(far).toMatchObject({kind:'unbound',root:main,remote:true});
    if(far.kind!=='unbound')throw new Error(far.kind);
    expect(await linkWorkspace(client,far.location,first.project.slug)).toMatchObject({kind:'project',project:{id:first.project.id},workspace:{onControl:false},sessions:[]});
    expect(await count('projects')).toBe(2);
    // An older Control (no route) and a failing one are told apart from "no project".
    const old={call:async()=>{throw new ControlError(404,'not_found','old');}} as never;
    expect(await startupWorkspace(old,{cwd:main,home,env})).toMatchObject({kind:'unavailable',reason:'old-control'});
    expect(await startupWorkspace({call:async()=>{throw new ControlError(0,'unreachable','down');}} as never,{cwd:main,home,env})).toMatchObject({kind:'unavailable',reason:'error'});
   }finally{await app.close();}
  });
  it('checks the CLI token first, validates input and is denied to agents',async()=>{
   const {app,deny}=await serve();
   try{
    const main=await repo(join(dir,'routes'));
    const answer=await app.inject({method:'POST',url:'/api/cli/workspace/resolve',payload:here(main)});
    expect(WorkspaceResolution.parse(answer.json())).toMatchObject({state:'bound',created:true});
    const id=answer.json().project.id;
    expect((await app.inject({method:'GET',url:'/api/cli/workspace/host'})).json()).toMatchObject({hostId:HOST});
    expect((await app.inject({method:'POST',url:'/api/cli/workspace/resolve',payload:{location:{hostId:'laptop',cwd:main}}})).statusCode).toBe(422);
    expect((await app.inject({method:'POST',url:'/api/cli/workspace/resolve',payload:{location:{hostId:HOST,cwd:'relative/path'}}})).statusCode).toBe(422);
    expect((await app.inject({method:'POST',url:'/api/cli/projects/'+id+'/sessions',payload:{harness:'Bad Harness'}})).statusCode).toBe(422);
    expect((await app.inject({method:'POST',url:'/api/cli/projects/'+id+'/sessions',payload:{}})).statusCode).toBe(201);
    expect((await app.inject({method:'GET',url:'/api/cli/projects/'+id+'/sessions'})).json().items).toHaveLength(1);
    expect((await app.inject({method:'GET',url:'/api/cli/projects/'+id+'/workspaces'})).json().items).toHaveLength(1);
    const channel=await app.inject({method:'POST',url:'/api/cli/projects/'+id+'/channels',payload:{address:{platform:'slack',connectorId:'A0APP',teamId:'T0ONE',channelId:'C0GENERAL'},group:'ops'}});
    expect(channel.statusCode).toBe(201);
    expect((await app.inject({method:'GET',url:'/api/cli/projects/'+id+'/channels'})).json().groups.map((group:{name:string})=>group.name)).toEqual(['ops']);
    expect((await app.inject({method:'DELETE',url:'/api/cli/project-channels/'+channel.json().id})).json().revokedAt).toBeTruthy();
    expect((await app.inject({method:'GET',url:'/api/cli/projects/no-such/sessions'})).statusCode).toBe(404);
    deny();
    for(const [method,url] of [['GET','/api/cli/workspace/host'],['POST','/api/cli/workspace/resolve'],['POST','/api/cli/workspace/link'],['GET','/api/cli/projects/'+id+'/sessions'],['POST','/api/cli/projects/'+id+'/sessions'],['POST','/api/cli/project-sessions/'+randomUUID()+'/resume'],['GET','/api/cli/projects/'+id+'/channels']] as const)
     expect((await app.inject({method,url,payload:{}})).statusCode,url).toBe(401);
   }finally{await app.close();}
   for(const [method,path] of [['GET','/api/cli/workspace/host'],['POST','/api/cli/workspace/resolve'],['POST','/api/cli/workspace/link'],['GET','/api/cli/projects/:id/workspaces'],['GET','/api/cli/projects/:id/sessions'],['POST','/api/cli/projects/:id/sessions'],
    ['POST','/api/cli/projects/:id/sessions/adopt'],['POST','/api/cli/project-sessions/:id/resume'],['POST','/api/cli/project-sessions/:id/release'],['GET','/api/cli/projects/:id/channels'],['POST','/api/cli/projects/:id/channels'],['DELETE','/api/cli/project-channels/:id']] as const)
    expect(agentRoutePolicy(method,path),path).toBe('deny');
  });
 });
});
