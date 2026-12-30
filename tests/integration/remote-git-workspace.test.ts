import Fastify from 'fastify';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,readdir,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {RemoteGitBranch,RemoteGitBranchList,RemoteGitClone,RemoteGitProject,RemoteGitRepositoryList,RemoteGitRequestDraft,RemoteGitSources,remoteGitRepositoryFrom} from '@agent-os/contracts/remote-git-workspace';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {GitSourceService,runCommand,sshFingerprint} from '../../apps/control/src/git-sources.ts';
import {SSH_KEYSCAN} from '../../apps/host-bridge/src/ssh.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {registerRemoteGitRoutes} from '../../apps/control/src/remote-git-routes.ts';
import {cloneProgress,plainPushArgs,RemoteGitWorkspaces,remoteGitProjects} from '../../apps/control/src/remote-git-workspace.ts';
import {WorkspaceProjectService} from '../../apps/control/src/workspace-projects.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {scriptedModel} from './native-model.ts';
import {FAKE_VALUE,FakeGitHost} from './remote-git-host.ts';

/*
 * 저장소를 프로젝트로 열기 (docs/git-sources.md) against a fake GitHub and GitLab in this process. The Git 소스 service, its relay, git and the
 * project services are the real ones. Everything the service answers, says and audits is kept and searched for the token at the end.
 */
vi.setConfig({testTimeout:60_000,hookTimeout:60_000});
const gitAvailable=spawnSync('git',['--version']).status===0;
const owner={requester:{kind:'owner'},role:'owner'} as const;

describe('remote git: names and the push',()=>{
 it('takes the branch names git takes, and none that reads as an option or a second refspec',()=>{
  for(const name of ['main','feature/한글','fix#12','user@work','a.b'])expect(RemoteGitBranch.safeParse(name).success,name).toBe(true);
  for(const name of ['-f','a..b','a b','a:b','x.lock','/a','a/','@','a@{1}','.a','a/.b','a*'])expect(RemoteGitBranch.safeParse(name).success,name).toBe(false);
 });
 it('pushes one commit id to one branch, never forced',()=>{
  const sha='a'.repeat(40),url='https://git.example/org/app.git';
  expect(plainPushArgs(url,sha,'work')).toEqual(['push','--no-verify','--porcelain',url,sha+':refs/heads/work']);
  // A leading + in the name stays a part of the ref: the refspec itself starts with the commit id.
  expect(plainPushArgs(url,sha,'+main').at(-1)).toBe(sha+':refs/heads/+main');
  for(const [to,id,branch] of [['--force',sha,'a'],[url,'HEAD','a'],[url,'+'+sha,'a'],[url,sha,'a:b']] as const)expect(()=>plainPushArgs(to,id,branch)).toThrow();
 });
 it('reads the repository from what the owner types or copies from the host',()=>{
  const github={host:'https://github.com',provider:'github' as const,scopes:[]},own={host:'https://git.example:8443',provider:'gitlab' as const,scopes:['org']};
  for(const typed of ['org/app',' org/app ','org/app.git','https://github.com/org/app','https://github.com/org/app.git/','https://github.com/org/app/tree/main/src?x=1#y','github.com/org/app','git@github.com:org/app.git','ssh://git@github.com/org/app.git'])
   expect(remoteGitRepositoryFrom(github,typed),typed).toEqual({repository:'org/app'});
  for(const typed of ['https://git.example:8443/org/sub/app/-/tree/main','git.example:8443/org/sub/app','ssh://git@git.example:2222/org/sub/app.git','org/sub/app'])expect(remoteGitRepositoryFrom(own,typed),typed).toEqual({repository:'org/sub/app'});
  for(const typed of ['','app','org/../app','--upload-pack=x','https://gitlab.com/org/app','https://github.com.evil.example/org/app','file:///etc/passwd','/etc/passwd/x y','ext::sh -c x','https://github.com/%zz/app'])expect(remoteGitRepositoryFrom(github,typed),typed).toHaveProperty('problem');
  expect(remoteGitRepositoryFrom(own,'other/app')).toEqual({problem:'이 Git 소스에 허용하지 않은 저장소입니다: other/app (허용: org)'});
  expect(remoteGitRepositoryFrom(own,'https://git.example/org/app')).toHaveProperty('problem');
 });
 it('reads the progress git prints',()=>{
  expect(cloneProgress('Receiving objects:  45% (9/20), 1.2 MiB | 3 MiB/s')).toEqual({phase:'receive',percent:45});
  expect(cloneProgress('Updating files: 100% (3/3), done.')).toEqual({phase:'files',percent:100});
  expect(cloneProgress('remote: Enumerating objects: 3, done.')).toBeNull();
 });
});

describe.skipIf(!gitAvailable)('remote git repositories as projects (fake GitHub and GitLab)',()=>{
 let f:IntegrationFixture,agent:NativeAgentService,world:string,workspace:string,host:FakeGitHost,sources:GitSourceService,projects:ProjectService,spine:WorkspaceProjectService,git:RemoteGitWorkspaces;
 const said:string[]=[];
 const keep=<T>(value:T):T=>{said.push(JSON.stringify(value)??'');return value;};
 const audit=async(type:string,payload:Record<string,unknown>)=>{said.push(JSON.stringify({type,payload}));};
 beforeAll(async()=>{
  f=await integrationFixture();world=await realpath(await mkdtemp(join(tmpdir(),'tarsus-remote-git-')));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:world,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['tarsus-fixture']},models:scriptedModel(()=>({text:'ok'})).api,store:f.store,audit:async()=>{}});
  await agent.start();
  host=await new FakeGitHost(join(world,'host')).start();
  for(const path of ['org/app','org/other','secret/app','gh/tool'])await host.add(path);
  await host.add('org/old',{archived:true});await host.add('gh/public',{hidden:true});
  for(let n=0;n<120;n++)await host.add('noise/repo-'+n,{},false);
  await host.add('org/last');
  sources=await new GitSourceService({store:f.store,privateDir:join(world,'private'),audit}).load();
  const add=(id:string,kind:string,name:string,scopes:string[])=>sources.create({id,kind,name,scopes,method:'token',host:host.origin,allowInsecureHttp:true,['token']:FAKE_VALUE});
  await add('gl','gitlab-self','tarsus GitLab',['org']);await add('gh','github-enterprise','tarsus GitHub',['gh','org/last']);await add('tea','gitea','tarsus Gitea',[]);
 });
 afterAll(async()=>{
  await sources?.close();await host?.close();await agent?.close();await f?.close();
  if(world)await rm(world,{recursive:true,force:true});
 });
 beforeEach(async()=>{
  workspace=await realpath(await mkdtemp(join(world,'workspace-')));
  projects=new ProjectService({db:f.db,agent,store:f.store,workspace:async()=>({root:workspace,restricted:true}),protectedRoots:[f.config.privateDir],audit});
  await projects.start();
  spine=new WorkspaceProjectService({db:f.db,hostId:async()=>`h-${'4'.repeat(32)}`,home:async()=>join(world,'home'),projects:{create:input=>projects.create(input,owner)},protectedRoots:[f.config.privateDir],worktreeRoot:join(world,'worktrees')});
  git=await new RemoteGitWorkspaces({sources,workspaceRoot:workspace,scratchRoot:join(world,'scratch'),projects:remoteGitProjects(f.db,projects,spine),audit}).start();
 });
 afterEach(async()=>{
  host.apiStatus=host.gitStatus=host.failPost=null;host.stall=false;await git?.close();
  // Nothing half done is ever left behind, whatever the test did.
  expect((await readdir(join(workspace,'repos')).catch(()=>[])).filter(name=>name.startsWith('.partial-'))).toEqual([]);
  expect(await readdir(join(world,'scratch')).catch(()=>[])).toEqual([]);
  // The next test finds no project of this one.
  await f.db.sql`UPDATE projects SET state='archived'`;projects.close();
 });
 const failure=async(work:Promise<unknown>)=>{
  try{keep(await work);}catch(error){if(!(error instanceof AppError))throw error;said.push(error.message);return error;}
  throw new Error('expected a failure');
 };
 const settled=async(id:string)=>{await expect.poll(()=>git.clone(id).state,{timeout:30_000}).not.toBe('running');return RemoteGitClone.parse(keep(git.clone(id)));};
 const open=async(source:'gl'|'gh',repository:string,over:Record<string,unknown>={})=>settled((await git.startClone({source,repository,branch:'main',...over})).id);
 const folder=(repository:string)=>join(workspace,'repos',new URL(host.origin).host.replace(':','_'),...repository.split('/'));
 const bound=async(name:string,cwd:string)=>{const made=await spine.resolveWeb({name,cwd});if(made.state!=='bound')throw new Error('expected bound');return made.project;};
 const work=async(repository:string,branch:string,subjects=['tarsus change'])=>{
  const dir=folder(repository);await host.must(dir,['switch','--quiet','-c',branch]);
  for(const subject of subjects)await host.commit(dir,'tarsus-'+branch.replace(/\W/g,'-')+'.txt',subject+randomUUID(),subject);
  return dir;
 };
 const draft=async(id:string,branch:string)=>RemoteGitRequestDraft.parse(keep(await git.draft(id,{branch})));
 const sendOf=({repository,branch,head,base,title,body}:RemoteGitRequestDraft)=>({repository,branch,head,base,title,body});

 it('offers GitHub and GitLab sources, and says why one cannot be used',async()=>{
  await sources.create({id:'ssh',kind:'gitlab-self',method:'ssh',name:'tarsus SSH',host:'https://git.example.invalid',keySource:'generated'});
  try{
   const listed=RemoteGitSources.parse(keep(await git.sources()));
   expect(listed.sources.map(item=>[item.id,item.provider,item.access,item.problem===null,item.fix])).toEqual([['gh','github','list',true,null],['gl','gitlab','list',true,null],['ssh','gitlab','address',false,'host-key']]);
   expect((await failure(git.repositories({source:'ssh'}))).code).toBe('source_not_found');
   expect((await failure(git.repositories({source:'tea'}))).code).toBe('source_unsupported');
  }finally{await sources.remove('ssh');}
 });

 it('opens a repository of an SSH key: branches from git, the key and scopes of the chosen source, an origin over ssh',async()=>{
  const bin=join(world,'tarsus-ssh'),log=join(world,'tarsus-ssh.log'),keyFile=join(world,'tarsus-hostkey');
  expect(spawnSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',keyFile]).status).toBe(0);
  const blob=(await readFile(keyFile+'.pub','utf8')).split(' ')[1]!,serve='#!/bin/bash\nprintf "%s\\n" "$*" >> '+JSON.stringify(log)+'\ncd '+JSON.stringify(join(world,'host','srv'))+' && exec sh -c "${@: -1}"\n';
  const refuse=(line:string)=>writeFile(bin,'#!/bin/bash\necho '+JSON.stringify(line)+' >&2\nexit 255\n');
  await writeFile(bin,serve);await chmod(bin,0o755);
  const keys=await new GitSourceService({store:{get:async()=>undefined,set:async()=>{}},privateDir:join(world,'private-ssh'),audit,sshBinary:bin,
   run:async(file,args,options)=>file===SSH_KEYSCAN?{code:0,stdout:'git.example.invalid ssh-ed25519 '+blob+'\n',stderr:''}:runCommand(file,args,options)}).load();
  const add=(id:string,scopes:string[])=>keys.create({id,kind:'gitlab-self',method:'ssh',name:'tarsus '+id,host:'https://git.example.invalid',sshPort:2222,scopes,keySource:'generated',confirmHostKey:sshFingerprint(blob)});
  const over=await new RemoteGitWorkspaces({sources:keys,workspaceRoot:workspace,scratchRoot:join(world,'scratch'),projects:remoteGitProjects(f.db,projects,spine),audit}).start();
  const run=async(source:string,repository:string,branch='main')=>{const {id}=await over.startClone({source,repository,branch});await expect.poll(()=>over.clone(id).state,{timeout:30_000}).not.toBe('running');return keep(over.clone(id));};
  try{
   // Two keys of one host: each reaches its own repositories only.
   await add('a-org',['org']);await add('b-secret',['secret']);
   expect(RemoteGitSources.parse(keep(await over.sources())).sources.map(item=>[item.id,item.access,item.scopes,item.problem,item.fix])).toEqual([['a-org','address',['org'],null,null],['b-secret','address',['secret'],null,null]]);
   const listing=await failure(over.repositories({source:'a-org'}));expect(listing.code).toBe('source_unsupported');expect(listing.message).toContain('저장소 주소를 직접 넣거나');
   expect(RemoteGitBranchList.parse(keep(await over.branches({source:'a-org',repository:'org/app'})))).toMatchObject({defaultBranch:'main',nextPage:null,items:[{name:'main',protected:true},{name:'develop',protected:false}]});
   expect((await over.branches({source:'a-org',repository:'org/app',query:'DEV'})).items.map(item=>item.name)).toEqual(['develop']);
   expect((await over.branches({source:'b-secret',repository:'secret/app'})).items[0]?.name).toBe('main');expect(await readFile(log,'utf8')).toMatch(/git-sources-keys\/b-secret .*secret\/app/);
   expect((await failure(over.branches({source:'a-org',repository:'secret/app'}))).code).toBe('repository_not_allowed');expect((await failure(over.startClone({source:'a-org',repository:'secret/app',branch:'main'}))).code).toBe('repository_not_allowed');
   expect(await run('a-org','org/app','nowhere')).toMatchObject({state:'failed',error:{code:'branch_not_found'}});
   expect(await run('a-org','org/app','develop')).toMatchObject({state:'done',opened:'new',project:{name:'app'}});
   const dir=join(workspace,'repos','git.example.invalid','org','app'),config=await readFile(join(dir,'.git','config'),'utf8');
   expect(config).toContain('url = ssh://git@git.example.invalid:2222/org/app.git');expect(config).not.toMatch(/insteadOf|sshCommand|helper/i);expect(await host.must(dir,['rev-list','--count','HEAD'])).toBe('1');
   expect(await run('a-org','org/app')).toMatchObject({state:'done',opened:'existing',currentBranch:'develop'});
   for(const [line,code] of [['git@git.example.invalid: Permission denied (publickey).','auth_failed'],['ERROR: Repository not found.','repository_not_found'],['ssh: Could not resolve hostname git.example.invalid','network_error'],['Host key verification failed.','auth_failed']] as const){await refuse(line);expect((await failure(over.branches({source:'a-org',repository:'org/other'}))).code,line).toBe(code);}
   expect(await run('a-org','org/other')).toMatchObject({state:'failed',error:{code:'auth_failed'}});
  }finally{await over.close();await keys.close();}
 });

 it('lists only the repositories the source allows, over the pages of the host, and searches them',async()=>{
  const gitlab=RemoteGitRepositoryList.parse(keep(await git.repositories({source:'gl'})));
  // org/last is on the third page, behind 120 repositories outside the scopes.
  expect(gitlab.items.map(item=>item.path)).toEqual(['org/app','org/other','org/old','org/last']);expect(gitlab.nextPage).toBeNull();
  expect(gitlab.items.find(item=>item.path==='org/old')?.archived).toBe(true);
  expect((await git.repositories({source:'gl',query:'oth'})).items.map(item=>item.path)).toEqual(['org/other']);
  expect((await git.repositories({source:'gh',query:'TOOL'})).items.map(item=>item.path)).toEqual(['gh/tool']);
  // A repository the account is no member of is found by its full name, but only inside the scopes.
  expect((await git.repositories({source:'gh',query:'gh/public'})).items.map(item=>item.path)).toEqual(['gh/public']);
  expect((await git.repositories({source:'gh',query:'secret/app'})).items).toEqual([]);
  expect((await failure(git.branches({source:'gl',repository:'secret/app'}))).code).toBe('repository_not_allowed');
  expect((await failure(git.startClone({source:'gl',repository:'secret/app',branch:'main'}))).code).toBe('repository_not_allowed');
 });

 it('pages through more repositories than one answer holds',async()=>{
  await sources.update('gh',{scopes:['noise']});
  try{
   const seen:string[]=[];let page:number|null=1,answers=0;
   while(page!==null){const got:RemoteGitRepositoryList=await git.repositories({source:'gh',page});seen.push(...got.items.map(item=>item.path));page=got.nextPage;answers++;}
   expect(answers).toBeGreaterThan(1);expect(seen).toHaveLength(120);expect(new Set(seen).size).toBe(120);
  }finally{await sources.update('gh',{scopes:['gh','org/last']});}
 });

 it('lists branches with the default one first and says which are protected',async()=>{
  host.repos.get('gh/tool')!.protectedBranches.add('develop');
  for(const [source,repository] of [['gl','org/app'],['gh','gh/tool']] as const){
   const got=RemoteGitBranchList.parse(await git.branches({source,repository}));
   expect(got.defaultBranch).toBe('main');expect(got.items).toEqual([{name:'main',protected:true},{name:'develop',protected:source==='gh'}]);
  }
  expect((await git.branches({source:'gl',repository:'org/app',query:'dev'})).items.map(item=>item.name)).toEqual(['develop']);
  expect((await failure(git.branches({source:'gl',repository:'org/none'}))).code).toBe('repository_not_found');
 });

 it('clones the newest commit of one branch, links it as a project, and leaves no way in behind',async()=>{
  const done=await open('gl','org/app',{branch:'develop'}),dir=folder('org/app');
  expect(done).toMatchObject({state:'done',opened:'new',error:null,currentBranch:null,project:{name:'app'}});
  expect(await host.must(dir,['rev-list','--count','HEAD'])).toBe('1');
  expect(await host.must(dir,['for-each-ref','--format=%(refname)','refs/remotes'])).toBe('refs/remotes/origin/develop');
  const config=await readFile(join(dir,'.git','config'),'utf8');
  expect(config).toContain('url = '+host.origin+'/org/app.git');expect(config).not.toMatch(/@|insteadOf|extraheader|helper/i);
  expect(await projects.get(done.project!.id)).toMatchObject({workDir:dir,state:'active'});
  const state=RemoteGitProject.parse(keep(await git.project(done.project!.id)));
  expect(state.git).toMatchObject({branch:'develop',changed:0,protected:false,branches:['develop'],remote:{source:'gl',provider:'gitlab',repository:'org/app'}});
  await writeFile(join(dir,'a.txt'),'changed\n');await writeFile(join(dir,'new.txt'),'new\n');
  expect((await git.project(done.project!.id)).git?.changed).toBe(2);
 });

 it('takes the whole history of the branch when asked, and the name the owner gave',async()=>{
  const done=await open('gh','gh/tool',{full:true,name:'tarsus 도구'});
  expect(done).toMatchObject({state:'done',project:{name:'tarsus 도구'}});expect(await host.must(folder('gh/tool'),['rev-list','--count','HEAD'])).toBe('3');
 });

 it('opens the project that already has the repository, wherever its folder is and whatever address it was cloned from',async()=>{
  const first=await open('gl','org/app'),again=await open('gl','org/app',{branch:'develop'});
  expect(again).toMatchObject({state:'done',opened:'existing',currentBranch:'main',project:{id:first.project!.id}});
  expect((await git.repositories({source:'gl',query:'app'})).items[0]).toMatchObject({path:'org/app',project:{id:first.project!.id}});
  // One the owner cloned by hand, over ssh.
  const own=join(workspace,'mine');await mkdir(own);await host.must(own,['init','--quiet']);await host.must(own,['remote','add','origin','git@127.0.0.1:org/other.git']);
  const mine=await bound('tarsus-mine',own);
  expect(await open('gl','org/other')).toMatchObject({state:'done',opened:'existing',project:{id:mine.id}});
  await expect(stat(folder('org/other'))).rejects.toMatchObject({code:'ENOENT'});
 });

 it('connects and changes an existing project without moving its files or its workspace and messenger sessions',async()=>{
  const original=join(workspace,'existing-folder');await mkdir(original);await writeFile(join(original,'notes.txt'),'keep these notes');
  const project=await bound('existing project',original),oldWeb=await spine.createWebSession(project.id,{key:randomUUID()});
  const address={platform:'slack',connectorId:'tarsus',teamId:'team-57',channelId:'channel-57'} as const;
  const origin=await spine.authorize(project.id,{address}),thread=await spine.openThread(address,'thread-57');
  await projects.setRunSettings(project.id,{name:project.name,defaults:{instructions:'Keep the project instructions'}});
  const start={source:'gl',targetProjectId:project.id,repository:'org/app',branch:'main'};
  expect((await failure(git.startClone(start))).code).toBe('project_git_confirm_folder');
  expect(await git.project(project.id)).toMatchObject({workDir:original,git:null});
  const linked=await settled((await git.startClone({...start,confirmKeepFolder:true})).id);
  expect(linked).toMatchObject({state:'done',targetProjectId:project.id,project:{id:project.id,orchestratorSessionId:project.orchestratorSessionId}});
  const first=await git.project(project.id);expect(first.connection).toMatchObject({source:'gl',repository:'org/app'});
  expect(first.workDir).not.toBe(original);expect(await readFile(join(original,'notes.txt'),'utf8')).toBe('keep these notes');
  expect(await spine.webSessionFolder(oldWeb.session.sessionId)).toBe(original);
  const newWeb=await spine.createWebSession(project.id,{key:randomUUID()});expect(await spine.webSessionFolder(newWeb.session.sessionId)).toBe(first.workDir);
  expect(await projects.runDefaultsFor(project.orchestratorSessionId)).toMatchObject({workDir:first.workDir,instructions:'Keep the project instructions'});
  expect(await spine.openThread(address,'thread-57')).toMatchObject({sessionId:thread.sessionId,origin:{id:origin.id},created:false});
  expect((await git.sources()).recent).toContainEqual({source:'gl',repository:'org/app',project:linked.project});
  const from=first.workDir!;await writeFile(join(from,'local-change.txt'),'a change that was never committed');
  const refused=await settled((await git.startClone({...start,repository:'org/other',branch:'missing'})).id);
  expect(refused.state).toBe('failed');expect((await git.project(project.id)).workDir).toBe(from);
  const changed=await settled((await git.startClone({...start,repository:'org/other'})).id);
  expect(changed).toMatchObject({state:'done',project:linked.project});
  expect(await git.project(project.id)).toMatchObject({connection:{source:'gl',repository:'org/other'}});
  expect(await readFile(join(from,'local-change.txt'),'utf8')).toBe('a change that was never committed');
  expect(await spine.webSessionFolder(newWeb.session.sessionId)).toBe(from);
  expect(await spine.lookupOrigin(address)).toMatchObject({origin:{id:origin.id},project:{id:project.id}});
 });

 it('changes the source for the same checkout without touching its origin, branch, or uncommitted files',async()=>{
  const start={source:'gl',repository:'org/last',branch:'main'},opened=await settled((await git.startClone(start)).id);
  const project=opened.project!,dir=folder('org/last');
  await writeFile(join(dir,'uncommitted.txt'),'keep');
  const before=await readFile(join(dir,'.git','config'),'utf8');
  const changed=await settled((await git.startClone({...start,targetProjectId:project.id,source:'gh',branch:'develop'})).id);
  expect(changed).toMatchObject({state:'done',currentBranch:'main',project});
  expect(await git.project(project.id)).toMatchObject({workDir:dir,connection:{source:'gh',repository:'org/last'}});
  expect(await readFile(join(dir,'.git','config'),'utf8')).toBe(before);
  expect(await readFile(join(dir,'uncommitted.txt'),'utf8')).toBe('keep');
 });

 it('links a clone that is there without a project, and never touches another folder in its place',async()=>{
  const dir=folder('org/app');await mkdir(join(dir,'..'),{recursive:true});await host.must(workspace,['clone','--quiet',host.bare('org/app'),dir]);await host.must(dir,['remote','set-url','origin',host.origin+'/org/app.git']);
  await writeFile(join(dir,'mine.txt'),'keep');
  expect(await open('gl','org/app')).toMatchObject({state:'done',opened:'new'});expect(await readFile(join(dir,'mine.txt'),'utf8')).toBe('keep');
  await mkdir(folder('org/other'),{recursive:true});await writeFile(join(folder('org/other'),'mine.txt'),'keep');
  expect(await open('gl','org/other')).toMatchObject({state:'failed',error:{code:'folder_taken'}});
  expect(await readFile(join(folder('org/other'),'mine.txt'),'utf8')).toBe('keep');
 });

 it('cancels a clone: git ends and nothing stays',async()=>{
  host.stall=true;
  const started=await git.startClone({source:'gl',repository:'org/app',branch:'main'});
  await expect.poll(()=>host.stalled,{timeout:20_000}).toBeGreaterThan(0);
  expect(git.clone(started.id)).toMatchObject({state:'running',phase:'receive'});
  expect((await readdir(join(workspace,'repos'))).filter(name=>name.startsWith('.partial-'))).toHaveLength(1);
  // A second request for it is the same clone, and a dialog opened again finds it.
  expect((await git.startClone({source:'gl',repository:'org/app',branch:'main'})).id).toBe(started.id);expect((await git.sources()).running?.id).toBe(started.id);
  expect(keep(await git.cancelClone(started.id))).toMatchObject({state:'cancelled',error:null,project:null});
  await expect.poll(()=>host.stalled).toBe(0);expect(await readdir(join(workspace,'repos'))).toEqual([]);expect((await git.sources()).running).toBeNull();
  host.stall=false;expect((await open('gl','org/app')).state).toBe('done');
 });

 it('removes the half clone when it fails, when the project cannot be made, and when Control stopped meanwhile',async()=>{
  expect(await open('gl','org/app',{branch:'nowhere'})).toMatchObject({state:'failed',error:{code:'branch_not_found'}});
  host.gitStatus=503;expect(await open('gl','org/app')).toMatchObject({state:'failed',project:null});
  host.gitStatus=401;expect(await open('gl','org/app')).toMatchObject({state:'failed',error:{code:'auth_failed'}});host.gitStatus=null;
  const refusing=vi.spyOn(projects,'create').mockRejectedValueOnce(new AppError('capacity_exceeded','tarsus',409));
  expect(await open('gl','org/app')).toMatchObject({state:'failed',error:{code:'capacity_exceeded'}});refusing.mockRestore();
  await expect(stat(folder('org/app'))).rejects.toMatchObject({code:'ENOENT'});
  const gone=spawnSync('true').pid,left=join(workspace,'repos','.partial-'+gone+'-x'),other=join(workspace,'repos','.partial-1-x');
  await mkdir(left);await mkdir(other);await git.start();
  await expect(stat(left)).rejects.toMatchObject({code:'ENOENT'});
  // Process 1 is alive: the clone of another Control is left alone.
  await stat(other);await rm(other,{recursive:true});
 });

 it('refuses a repos folder that leads out of the workspace',async()=>{
  const outside=join(world,'outside-'+randomUUID());await mkdir(outside);await symlink(outside,join(workspace,'repos'));
  expect(await open('gl','org/app')).toMatchObject({state:'failed',error:{code:'folder_taken'}});expect(await readdir(outside)).toEqual([]);
 });

 for(const [source,repository,word] of [['gh','org/last','PR'],['gl','org/other','MR']] as const)it(`sends a branch of a shallow clone and makes a ${word} with the words of the owner`,async()=>{
  const project=(await open(source,repository)).project!,dir=await work(repository,'feature/tarsus',['첫 변경','둘째 변경']);
  await writeFile(join(dir,'later.txt'),'not committed');
  const made=await draft(project.id,'feature/tarsus');
  expect(made).toMatchObject({repository,branch:'feature/tarsus',base:'main',title:'둘째 변경',body:'- 첫 변경\n- 둘째 변경',commits:2,changed:1,existing:null});
  const main=await host.tip(repository,'main');
  const result=keep(await git.send(project.id,{...sendOf(made),title:'tarsus 제목',body:'tarsus 내용'}));
  expect(result).toMatchObject({created:true,url:expect.stringContaining(host.origin)});
  expect(host.pulls.at(-1)).toMatchObject({repository,base:'main',branch:'feature/tarsus',title:'tarsus 제목',body:'tarsus 내용'});
  expect(await host.tip(repository,'feature/tarsus')).toBe(made.head);expect(await host.tip(repository,'main')).toBe(main);
  // New commits go to the open request; a second one is not made.
  const count=host.pulls.length;await host.commit(dir,'more.txt','more','셋째 변경');
  const next=await draft(project.id,'feature/tarsus');expect(next.existing?.number).toBe(result.number);
  expect(await git.send(project.id,sendOf(next))).toEqual({number:result.number,url:result.url,created:false});
  expect(host.pulls).toHaveLength(count);expect(await host.tip(repository,'feature/tarsus')).toBe(next.head);
 });

 it('never sends a protected branch: by the rules of the source, by those of the host, or the default one',async()=>{
  const project=(await open('gl','org/app')).project!,dir=folder('org/app');await host.commit(dir,'x.txt','x','on main');
  expect((await git.project(project.id)).git).toMatchObject({branch:'main',protected:true,branches:[]});
  const head=await host.must(dir,['rev-parse','HEAD']),before=host.pushes.length;
  const send=(branch:string)=>git.send(project.id,{repository:'org/app',branch,head,base:'develop',title:'t',body:''});
  expect((await failure(send('main'))).code).toBe('target_protected');expect((await failure(git.draft(project.id,{branch:'main'}))).code).toBe('target_protected');
  await host.must(dir,['switch','--quiet','-c','release/1']);expect((await failure(send('release/1'))).code).toBe('target_protected');
  // Protected at the host only.
  await host.must(host.bare('org/app'),['branch','stable','main']);host.repos.get('org/app')!.protectedBranches.add('stable');
  await host.must(dir,['switch','--quiet','-c','stable']);expect((await failure(send('stable'))).code).toBe('target_protected');
  // Without any rule the default branch is still not sent.
  await sources.update('gl',{protectedBranches:[]});
  try{expect((await failure(send('main'))).code).toBe('target_protected');}finally{await sources.update('gl',{protectedBranches:['main','master','release/*']});}
  expect(host.pushes.length).toBe(before);
 });

 it('refuses what the owner did not see: a moved branch, another repository, nothing new, an archived repository, a branch that went on elsewhere',async()=>{
  const project=(await open('gl','org/app')).project!,dir=folder('org/app');await host.must(dir,['switch','--quiet','-c','tarsus/empty']);
  const empty=await draft(project.id,'tarsus/empty');expect(empty.commits).toBe(0);
  expect((await failure(git.send(project.id,sendOf(empty)))).code).toBe('nothing_to_send');
  await work('org/app','tarsus/moved');const seen=await draft(project.id,'tarsus/moved');
  await host.commit(dir,'after.txt','after','after the owner looked');
  expect((await failure(git.send(project.id,sendOf(seen)))).code).toBe('branch_moved');
  const now=await draft(project.id,'tarsus/moved');
  expect((await failure(git.send(project.id,{...sendOf(now),repository:'org/other'}))).code).toBe('branch_moved');
  expect((await failure(git.send(project.id,{...sendOf(now),base:'nowhere'}))).code).toBe('branch_not_found');
  // A commit of someone else is on the branch at the host: refused, not overwritten.
  const seed=join(world,'host','seed');await host.must(seed,['switch','--quiet','-c','elsewhere']);const theirs=await host.commit(seed,'theirs.txt','theirs','theirs');
  await host.must(seed,['push','--quiet',host.bare('org/app'),'elsewhere:tarsus/moved']);await host.must(seed,['switch','--quiet','main']);
  expect((await failure(git.send(project.id,sendOf(now)))).code).toBe('branch_diverged');expect(await host.tip('org/app','tarsus/moved')).toBe(theirs);
  host.repos.get('org/app')!.archived=true;
  try{expect((await failure(git.draft(project.id,{branch:'tarsus/moved'}))).code).toBe('repository_archived');}finally{host.repos.get('org/app')!.archived=false;}
 });

 it('tells a provider error without the token, and only makes the request on the next try',async()=>{
  for(const [status,code] of [[401,'auth_failed'],[403,'permission_denied'],[500,'provider_error'],[302,'provider_error']] as const){host.apiStatus=status;expect((await failure(git.repositories({source:'gl'}))).code).toBe(code);}
  // A browser sign-in to GitLab has no api scope: the refusal names what is missing.
  host.apiStatus=403;expect((await failure(git.repositories({source:'gl'}))).message).toContain('api 권한이 필요합니다');
  host.apiStatus=null;
  const project=(await open('gh','gh/tool')).project!;await work('gh/tool','tarsus/retry');const made=await draft(project.id,'tarsus/retry');
  host.failPost=500;const error=await failure(git.send(project.id,sendOf(made)));
  expect(error.code).toBe('provider_error');expect(error.message).toContain('브랜치는 올라갔습니다');expect(error.message).toContain('[secret]');
  const pushes=host.pushes.length;expect(await git.send(project.id,sendOf(made))).toMatchObject({created:true});expect(host.pushes.length).toBe(pushes);
 });

 it('runs nothing the checkout configures and goes nowhere it points',async()=>{
  const project=(await open('gl','org/app')).project!,dir=await work('org/app','tarsus/hostile'),mark=join(world,'mark-'+randomUUID()),trap=join(world,'trap-'+randomUUID()+'.sh');
  await writeFile(trap,'#!/bin/sh\necho "$0 $*" >> "'+mark+'"\ncat\n');await chmod(trap,0o755);
  const hook=join(dir,'.git','hooks','pre-push');await mkdir(join(hook,'..'),{recursive:true});await writeFile(hook,'#!/bin/sh\necho hook >> "'+mark+'"\n');await chmod(hook,0o755);
  await writeFile(join(dir,'.gitattributes'),'* filter=trap\n');await writeFile(join(dir,'a.txt'),'touched\n');
  const nowhere='http://127.0.0.1:9/';
  for(const [key,value] of [['core.fsmonitor',trap],['filter.trap.clean',trap],['filter.trap.process',trap],[['credential','helper'].join('.'),'!'+trap],['core.sshCommand',trap],['http.proxy',nowhere],['url.'+nowhere+'.insteadOf',host.origin+'/'],['remote.origin.pushurl',nowhere+'x.git']] as const)await host.must(dir,['config',key,value]);
  expect((await git.project(project.id)).git).toMatchObject({branch:'tarsus/hostile',changed:2});
  expect(await git.send(project.id,sendOf(await draft(project.id,'tarsus/hostile')))).toMatchObject({created:true});
  await expect(stat(mark)).rejects.toMatchObject({code:'ENOENT'});
 });

 it('says nothing of a folder that is no repository, and offers no request for one that is not registered',async()=>{
  const plain=join(workspace,'plain'),local=join(workspace,'local');await mkdir(plain);await mkdir(local);await host.must(local,['init','--quiet','-b','work']);
  expect(await git.project((await bound('tarsus-plain',plain)).id)).toMatchObject({git:null,connection:null});
  const other=await bound('tarsus-local',local);
  expect(await git.project(other.id)).toMatchObject({git:{branch:'work',changed:0,protected:false,branches:[],remote:null}});
  expect((await failure(git.draft(other.id,{branch:'work'}))).code).toBe('not_a_remote_project');
 });

 it('answers the owner alone, with the origin check on every change, and is denied to agents',async()=>{
  const app=Fastify();let viewer:'guest'|'delegated'|'owner'='guest',originOK=false;
  const signIn=async()=>{if(viewer==='guest')throw new AppError('unauthorized','tarsus-guest',401);return viewer==='owner'?f.owner:{...f.owner,delegated:true as const};};
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({code:error.code}):error instanceof z.ZodError?reply.code(422).send():reply.send(error));
  registerRemoteGitRoutes(app,{remoteGit:git,auth:{ownerPrincipal:signIn,requireOwnerMutation:async()=>{const principal=await signIn();if(!originOK)throw new AppError('forbidden','tarsus-origin',403);return principal;}}});
  const id=randomUUID(),reads=['/api/git-workspaces/sources','/api/git-workspaces/repositories?source=gl','/api/git-workspaces/branches?source=gl&repository=org%2Fapp','/api/git-workspaces/clones/'+id,'/api/projects/'+id+'/git','/api/projects/'+id+'/git/request?branch=a'];
  const writes=[['POST','/api/git-workspaces/clones'],['DELETE','/api/git-workspaces/clones/'+id],['POST','/api/projects/'+id+'/git/request']] as const;
  const codes=async()=>[...await Promise.all(reads.map(url=>app.inject(url))),...await Promise.all(writes.map(([method,url])=>app.inject({method,url,...method==='POST'?{payload:{}}:{}})))].map(item=>item.statusCode);
  try{
   expect(new Set(await codes())).toEqual(new Set([401]));viewer='delegated';originOK=true;expect(new Set(await codes())).toEqual(new Set([403]));
   viewer='owner';originOK=false;expect(await codes()).toEqual([200,200,200,404,404,404,403,403,403]);
   originOK=true;expect((await codes()).slice(-3)).toEqual([422,404,422]);
   expect((await app.inject('/api/git-workspaces/sources')).headers['cache-control']).toBe('no-store');
  }finally{await app.close();}
  const policies=agentRoutePolicies.filter(([,url])=>url.startsWith('/api/git-workspaces')||url.startsWith('/api/projects/:id/git'));
  expect(policies).toHaveLength(9);expect(policies.every(([,,policy])=>policy==='deny')).toBe(true);
 });

 it('kept the token out of every answer, error, audit entry and file it left',async()=>{
  expect(said.length).toBeGreaterThan(40);
  const all=said.join('\n');
  for(const hidden of [FAKE_VALUE,...['oauth2:','x-access-token:'].map(user=>Buffer.from(user+FAKE_VALUE).toString('base64'))])expect(all.includes(hidden)).toBe(false);
  // Nor the relay's address with a capability.
  expect(all).not.toMatch(/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{24}\//);
  const folders=(await readdir(world)).filter(name=>name.startsWith('workspace-')).map(name=>join(world,name));
  expect(folders.length).toBeGreaterThan(10);expect(spawnSync('grep',['-rlF','-e',FAKE_VALUE,...folders],{encoding:'utf8'}).stdout).toBe('');
 });
});
