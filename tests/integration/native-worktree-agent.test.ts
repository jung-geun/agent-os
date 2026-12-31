import {listDevPipeline} from '../../apps/control/src/dev-pipeline.ts';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';
import {worktreeHint} from '../../apps/control/src/native-worktree-git.ts';

// spawn_agent's worktree isolation end to end: a scripted model drives the parent and its children; the repositories are real
// (`git init` in the test) and so are the worktrees.
const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Owner',GIT_AUTHOR_EMAIL:'owner@example.com',GIT_COMMITTER_NAME:'Owner',GIT_COMMITTER_EMAIL:'owner@example.com'}});
type Request=Parameters<Parameters<typeof scriptedModel>[0]>[0];
const isChild=(request:Request)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
const spawned=(request:Request)=>toolResults(request).filter(item=>item.name==='spawn_agent').flatMap(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]??[]);
const workdir=(request:Request)=>/Working directory: ([^\n]+)/.exec(userTexts(request)[0]??'')?.[1]??'';

it.each([['git worktree add /tmp/x main',true],['cd repo && git worktree add ../x -b y',true],['git -C "/a b/repo" -c core.x=1 worktree add x',true],['A=1 git worktree add x',true],
 ['git worktree list',false],['echo "use git worktree add"',false],['git commit -m "git worktree add"',false],['grep -r "worktree add" docs',false]])('hint for %s: %s',(command,hinted)=>{expect(worktreeHint(command)!=='').toBe(hinted);});

describe('spawn_agent worktree isolation',()=>{
 let f:IntegrationFixture,workspace:string,repo:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{
  f=await integrationFixture();await writeEagerTools(f.store,['worktree','resume_agent']);workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  repo=join(await realpath(f.root),'repo');await mkdir(repo);
  git(repo,'init','-q','-b','main');await writeFile(join(repo,'a.txt'),'one\ntwo\nthree\n');git(repo,'add','-A');git(repo,'commit','-qm','initial');
 },60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(decide:(request:Request)=>Turn,restrict=false){
  const model=scriptedModel(decide);
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{retries:0}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:restrict});
  return {service,model};
 }
 async function ask(service:NativeAgentService,message:string){
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message,idempotencyKey:message});
  return {session,accepted};
 }

 it('gives the second coding child in a repository a worktree automatically and reports its branch and commit in wait_agent',async()=>{
  let waited='';
  const {service,model}=await make((request):Turn=>{
   if(isChild(request)){
    const dir=workdir(request),task=userTexts(request)[0]!;
    return toolResults(request).length?{text:'wrote same.txt'}:{tools:[{name:'write_file',args:{path:join(dir,'same.txt'),content:task.includes('part A')?'A\n':'B\n'}}]};
   }
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',cwd:repo,task:'part A: write same.txt'}},{name:'spawn_agent',args:{role:'coding',cwd:repo,task:'part B: write same.txt'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:spawned(request),timeoutMs:20000}}]};
   waited=results.find(item=>item.name==='wait_agent')!.text;
   return {text:'done'};
  });
  const {session,accepted}=await ask(service,'둘로 나눠');
  expect((await service.completion(accepted.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  const records=await service.worktrees.ofConversation(session.id);
  expect(records).toHaveLength(1);
  const [record]=records;
  // The other child may already have written same.txt in the main tree when this worktree was made: then the base is a snapshot
  // holding its version (the child sees what the parent sees) and this child's change replaces that line.
  expect(record).toMatchObject({mode:'git',repo,state:'finished',stat:{files:1,insertions:1}});
  expect(record!.stat!.deletions).toBe(record!.snapshot?1:0);
  // The other child worked in the main tree; each wrote its own same.txt without overwriting the other's.
  const children=(await service.detail(session.id)).runs.filter(run=>run.parentRunId===accepted.runId);
  const isolated=children.find(run=>run.id===record!.id)!,plain=children.find(run=>run.id!==record!.id)!;
  expect(plain.prompt.startsWith('Working directory: '+repo+'\n')).toBe(true);
  expect(isolated.prompt.startsWith('Working directory: '+record!.cwd+'\n')).toBe(true);
  expect(isolated.prompt).toContain('[AgentOS] You work in an isolated git worktree');
  const mine=isolated.prompt.includes('part A')?'A\n':'B\n',theirs=mine==='A\n'?'B\n':'A\n';
  expect(await readFile(join(repo,'same.txt'),'utf8')).toBe(theirs);
  expect(git(repo,'show',record!.branch+':same.txt')).toBe(mine);
  expect(waited).toContain('branch '+record!.branch);
  expect(waited).toMatch(/commits: [0-9a-f]{8} AgentOS sub-agent: /);
  expect(waited).toContain('changed 1 files (+1 −'+(record!.snapshot?1:0)+')');
  // The spawn said where it works and why.
  const spawnTexts=model.requests.flatMap(request=>toolResults(request)).filter(item=>item.name==='spawn_agent').map(item=>item.text);
  expect(spawnTexts.some(text=>text.includes('another child of yours works in '+repo))).toBe(true);
  // The conversation got the worktree as it was made and when the child ended (with the patch for the task card).
  const events=(await service.detail(session.id)).events.filter(event=>event.type==='run.worktree');
  expect(events.map(event=>event.payload.state)).toEqual(['active','finished']);
  expect(events[1]!.payload).toMatchObject({branch:record!.branch,files:1});
  expect(String(events[1]!.payload.patch)).toContain('+'+mine.trim());
  const {lanes}=await listDevPipeline(f.db,{}),lane=lanes.find(item=>item.sessionId===isolated.sessionId);
  expect(lane).toMatchObject({title:expect.stringContaining('write same.txt'),agent:'코딩 에이전트',model:nativeSpec.id});
  expect(lane?.events).toEqual(expect.arrayContaining([
   expect.objectContaining({kind:'assigned',runId:isolated.id,actor:{kind:'agent',runId:accepted.runId,model:nativeSpec.id}}),
   expect.objectContaining({kind:'commit',sha:record!.commits[0]!.sha}),
  ]));
  expect(JSON.stringify(lane)).not.toContain(repo);
 },40000);

 it('keeps every child in the main tree with isolation "none"',async()=>{
  const {service}=await make((request):Turn=>{
   if(isChild(request))return {text:'ok'};
   const results=toolResults(request);
   if(!results.length)return {tools:[0,1].map(index=>({name:'spawn_agent',args:{role:'coding',cwd:repo,task:'part '+index,isolation:'none'}}))};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:spawned(request),timeoutMs:20000}}]};
   return {text:'done'};
  });
  const {session,accepted}=await ask(service,'격리 없이');
  expect((await service.completion(accepted.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  expect(await service.worktrees.ofConversation(session.id)).toEqual([]);
  const children=(await service.detail(session.id)).runs.filter(run=>run.parentRunId===accepted.runId);
  expect(children.every(run=>run.prompt.startsWith('Working directory: '+repo+'\n'))).toBe(true);
  expect(git(repo,'worktree','list').trim().split('\n')).toHaveLength(1);
 },40000);

 it('isolates a child of a parent that edits the repository, and the child sees the parent\'s uncommitted changes',async()=>{
  let childRead='';
  const {service}=await make((request):Turn=>{
   if(isChild(request)){
    const results=toolResults(request);
    if(!results.length)return {tools:[{name:'read_file',args:{path:'a.txt'}}]};
    childRead=results[0]!.text;
    return {text:'read it'};
   }
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'edit_file',args:{path:join(repo,'a.txt'),oldText:'two',newText:'TWO-BY-PARENT'}}]};
   if(!results.some(item=>item.name==='spawn_agent'))return {tools:[{name:'spawn_agent',args:{role:'coding',cwd:repo,task:'read a.txt'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:spawned(request)[0],timeoutMs:20000}}]};
   return {text:'done'};
  });
  const {session,accepted}=await ask(service,'고치고 맡겨');
  expect((await service.completion(accepted.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  const [record]=await service.worktrees.ofConversation(session.id);
  expect(record).toMatchObject({snapshot:true,mode:'git'});
  // Relative paths of the child start in its worktree, which holds the parent's uncommitted edit.
  expect(childRead).toContain('TWO-BY-PARENT');
  // The parent's edit is still uncommitted in the main tree; nothing was stashed or committed there.
  expect(git(repo,'status','--porcelain')).toBe(' M a.txt\n');
  expect(git(repo,'stash','list')).toBe('');
  expect(git(repo,'log','--format=%s','main')).toBe('initial\n');
 },40000);

 it('lets parallel children edit the same file in their worktrees; merge brings one in, the conflicting one is aborted and reported',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const seen:Record<string,string>={};
  const {service}=await make((request):Turn=>{
   if(isChild(request)){
    const results=toolResults(request),mark=userTexts(request)[0]!.includes('first')?'FIRST':'SECOND';
    if(!results.length)return {tools:[{name:'edit_file',args:{path:'a.txt',oldText:'two',newText:mark}}]};
    return {hold:gate,text:'edited a.txt'};
   }
   const results=toolResults(request),ids=spawned(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',cwd:repo,task:'first edit',isolation:'worktree'}},{name:'spawn_agent',args:{role:'coding',cwd:repo,task:'second edit',isolation:'worktree'}}]};
   const step=(name:string)=>results.filter(item=>item.name===name);
   if(!step('wait_agent').length)return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:20000}}]};
   if(step('worktree').length===0)return {tools:[{name:'worktree',args:{action:'merge',runId:ids[0]}}]};
   if(step('worktree').length===1)return {tools:[{name:'worktree',args:{action:'merge',runId:ids[1]}}]};
   if(step('worktree').length===2)return {tools:[{name:'worktree',args:{action:'remove',runId:ids[1]}}]};
   if(step('worktree').length===3)return {tools:[{name:'worktree',args:{action:'diff',runId:ids[1],full:true}},{name:'worktree',args:{action:'list'}}]};
   const texts=step('worktree').map(item=>item.text);
   [seen.merge1,seen.merge2,seen.remove,seen.diff,seen.list]=texts as [string,string,string,string,string];
   return {text:'done'};
  });
  const {session,accepted}=await ask(service,'같은 파일 둘');
  // While the children work, their edits stay in their worktrees: the main tree is untouched.
  for(let attempt=0;attempt<400;attempt++){
   const edits=(await service.detail(session.id)).events.filter(event=>event.type==='tool.result'&&event.payload.name==='edit_file');
   if(edits.length===2)break;
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  const live=await service.worktrees.ofConversation(session.id);
  expect(live).toHaveLength(2);
  expect(live.every(record=>record.state==='active')).toBe(true);
  expect(await readFile(join(repo,'a.txt'),'utf8')).toBe('one\ntwo\nthree\n');
  expect(git(repo,'status','--porcelain')).toBe('');
  expect((await Promise.all(live.map(record=>readFile(join(record.cwd,'a.txt'),'utf8')))).sort()).toEqual(['one\nFIRST\nthree\n','one\nSECOND\nthree\n']);
  release();
  expect((await service.completion(accepted.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  expect(seen.merge1).toContain('병합했습니다');
  expect(seen.merge2).toMatch(/충돌 파일: a\.txt/);
  expect(seen.merge2).toContain('abort');
  expect(seen.remove).toContain('병합되지 않은 커밋');
  expect(seen.diff).toContain('-two');
  expect(seen.list.split('\n')).toHaveLength(2);
  // The main tree holds exactly the first merge: clean, no merge in progress.
  expect(git(repo,'status','--porcelain')).toBe('');
  expect(['one\nFIRST\nthree\n','one\nSECOND\nthree\n']).toContain(await readFile(join(repo,'a.txt'),'utf8'));
  const records=await service.worktrees.ofConversation(session.id);
  expect(records.map(record=>record.state).sort()).toEqual(['finished','merged']);
  const events=(await service.detail(session.id)).events.filter(event=>event.type==='run.worktree');
  expect(events.some(event=>event.payload.state==='merged')).toBe(true);
 },40000);

 it('refuses a worktree outside the workspace for a workspace-restricted agent, with a clear message',async()=>{
  let spawnText='';
  const {service}=await make((request):Turn=>{
   if(isChild(request))return {text:'should not run'};
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',cwd:repo,task:'isolated work',isolation:'worktree'}}]};
   spawnText=results[0]!.text;
   return {text:'done'};
  },true);
  const {session,accepted}=await ask(service,'격리해서');
  expect((await service.completion(accepted.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  expect(spawnText).toContain('작업 공간으로 제한된 에이전트는 작업 공간 안에서만 워크트리를 만들 수 있습니다');
  expect((await service.detail(session.id)).runs.filter(run=>run.parentRunId===accepted.runId)).toEqual([]);
  expect(await service.worktrees.ofConversation(session.id)).toEqual([]);
 },40000);

 it('gives the folder back when the child ends and makes it again when the child is resumed',async()=>{
  let waited='',again='';
  // resume_agent continues a child that did not finish: this one's model fails after it wrote its file.
  const {service}=await make((request):Turn=>{
   const texts=userTexts(request),results=toolResults(request),last=(name:string)=>results.filter(item=>item.name===name).at(-1)?.text??'';
   if(isChild(request)){
    if(!texts.some(text=>text.includes('go on')))return results.length?{fail:{message:'Provider returned an error',code:'provider_error'}}:{tools:[{name:'write_file',args:{path:'mine.txt',content:'mine\n'}}]};
    if(!last('read_file'))return {tools:[{name:'read_file',args:{path:'mine.txt'}}]};
    again=last('read_file')+'\n'+texts.at(-1);return {text:'read it again'};
   }
   const resumed=/as run ([0-9a-f-]{36})/.exec(last('resume_agent'))?.[1];
   if(texts.at(-1)==='이어서')return !last('resume_agent')?{tools:[{name:'resume_agent',args:{runId:spawned(request)[0],note:'go on'}}]}:resumed&&!last('wait_agent').includes(resumed)?{tools:[{name:'wait_agent',args:{runIds:[resumed],timeoutMs:20000}}]}:{text:'done'};
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',cwd:repo,task:'write mine.txt',isolation:'worktree'}}]};
   if(!last('wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:spawned(request),timeoutMs:20000}}]};
   waited=last('wait_agent');return {text:'done'};
  });
  const {session,accepted}=await ask(service,'맡겨');
  expect((await service.completion(accepted.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  const [record]=await service.worktrees.ofConversation(session.id);
  expect(record).toMatchObject({state:'finished',releasedAt:expect.any(String)});expect(existsSync(record!.dir)).toBe(false);
  expect(waited).toContain('folder: given back');expect(git(repo,'show',record!.branch+':mine.txt')).toBe('mine\n');expect(git(repo,'worktree','list').trim().split('\n')).toHaveLength(1);
  const next=await service.submit(session.id,{message:'이어서',idempotencyKey:'again'});
  expect((await service.completion(next.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  expect(again).toContain('mine');expect(again).toContain('made again from branch '+record!.branch);
  const [after]=await service.worktrees.ofConversation(session.id);
  expect(after).toMatchObject({id:record!.id,dir:record!.dir,releasedAt:expect.any(String)});expect(after!.runIds).toHaveLength(2);
 },60000);

 it('lets a sub-agent make, list and release a folder for a branch, and answers a plain git worktree add with a hint',async()=>{
  const texts:string[]=[];let actions:unknown,plain='';
  const {service}=await make((request):Turn=>{
   const results=toolResults(request);
   if(isChild(request)){
    const mine=results.filter(item=>item.name==='worktree').map(item=>item.text),id=/id ([0-9a-f-]{36})/.exec(mine[0]??'')?.[1];
    actions=((request.context as {tools?:{name:string;parameters:{properties:{action:{enum:string[]}}}}[]}).tools??[]).find(tool=>tool.name==='worktree')?.parameters.properties.action.enum;
    if(!mine.length)return {tools:[{name:'worktree',args:{action:'create',branch:'topic',cwd:repo}}]};
    if(mine.length===1)return {tools:[{name:'worktree',args:{action:'list'}}]};
    if(mine.length===2)return {tools:[{name:'worktree',args:{action:'release',runId:id}}]};
    texts.push(...mine);return {text:'done'};
   }
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',cwd:repo,task:'look at topic',isolation:'none'}},{name:'exec',args:{command:'git worktree add -q ../loose -b loose',cwd:repo}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:spawned(request),timeoutMs:20000}}]};
   plain=results.find(item=>item.name==='exec')!.text;return {text:'done'};
  });
  const {session,accepted}=await ask(service,'브랜치 보기');
  expect((await service.completion(accepted.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  expect(actions).toEqual(['create','list','release']);
  expect(texts[0]).toMatch(/^Worktree .*\/worktrees\/repo\/[0-9a-f]{8} on branch topic at /);expect(texts[1]).toContain('open  branch topic');expect(texts[2]).toContain('Released: the folder is gone, branch topic');
  const [record]=await service.worktrees.ofConversation(session.id);expect(record).toMatchObject({kind:'manual',branch:'topic',releasedAt:expect.any(String)});
  expect(plain).toContain('Next time use the worktree tool');expect(plain.trimEnd().endsWith('[exit code 0]')).toBe(true);
  expect((await service.worktrees.overview())[0]).toMatchObject({repo,busy:0,free:1,unmanaged:[{path:join(await realpath(f.root),'loose'),branch:'loose'}]});
  // A left-over folder of an ended conversation is given back by the sweep only after a day; other folders never.
  await service.sweepWorktrees(true);expect(existsSync(join(f.root,'loose'))).toBe(true);expect((await service.worktrees.overview())[0]).toMatchObject({free:0});
 },60000);
});
