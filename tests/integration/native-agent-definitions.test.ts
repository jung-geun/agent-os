import {execFileSync} from 'node:child_process';
import {chmod,mkdir,readdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {nativeCommands} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {agentLimitAllows,agentLimitHidden,agentLimitOf,definitionModel,definitionsHint} from '../../apps/control/src/agent-definitions.ts';
import {collectDiff,parseReviewArgs,writeReviewInput} from '../../apps/control/src/review-diff.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {ChangesView} from '../../apps/web/src/agent-chat-changes.tsx';
import {diffLines,SessionChanges,splitPatch} from '../../apps/web/src/agent-chat-changes-model.ts';
import {DefinitionItem,type DefinitionView} from '../../apps/web/src/agent-definitions-settings.tsx';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Custom sub-agent definitions (agent-definitions.ts), /review (review-diff.ts) and the changes panel (session-changes.ts) in the real
 * NativeAgentService with a scripted model: loading and approval of definition files, the tool limit of a defined child, the review
 * flow end to end on a real git repository, the diff API and the web's static rendering.
 */
const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Owner',GIT_AUTHOR_EMAIL:'owner@example.com',GIT_COMMITTER_NAME:'Owner',GIT_COMMITTER_EMAIL:'owner@example.com'}});
type Request=ModelStreamRequest;
const isChild=(request:Request)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
const spawned=(request:Request)=>toolResults(request).filter(item=>item.name==='spawn_agent').flatMap(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]??[]);
const toolDescription=(request:Request,name:string)=>((request.context as {tools?:{name:string;description:string}[]}).tools??[]).find(tool=>tool.name===name)?.description??'';

describe('custom sub-agent definitions, /review and the changes panel',()=>{
 let f:IntegrationFixture,workspace:string,agent:NativeAgentService|undefined;
 let script:(request:Request)=>Turn=()=>({text:'ok'});
 const model=scriptedModel(request=>script(request));
 const put=async(path:string,text:string)=>{await mkdir(dirname(path),{recursive:true});await writeFile(path,text);};
 beforeEach(async()=>{safety.reset();f=await integrationFixture();workspace=join(await realpath(f.config.home),'native-workspace');await mkdir(workspace,{recursive:true});model.requests.length=0;},60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f.close();safety.reset();},60000);
 const make=async()=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},taintConfirmMs:20_000});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const ask=async(a:NativeAgentService,message:string,key=message)=>{
  const session=await a.createSession({title:'t'});
  const run=await a.submit(session.id,{message,idempotencyKey:key});
  const done=await a.completion(run.runId,AbortSignal.timeout(30_000));
  return {session,run,done};
 };

 it('loads project, global and built-in definitions; a project file waits for approval of its exact content',async()=>{
  await put(join(workspace,'.claude/agents/limited.md'),'---\nname: limited\ndescription: 상태만 보는 에이전트\ntools: Read, Bash(git status:*)\nmodel: haiku\npermissionMode: bypassPermissions\n---\nYou only check the git status.\n');
  await put(join(workspace,'.agents/agents/reviewer.md'),'---\nname: reviewer\n---\nshadow\n');
  await put(join(f.config.home,'agents/helper.md'),'---\ndescription: 도와주는 에이전트\ndisallowedTools: Write, Bash(rm:*)\n---\nHelp with chores.\n');
  const a=await make();
  const listing=await a.agentDefinitions.listing();
  const byName=Object.fromEntries(listing.definitions.map(item=>[item.name,item]));
  expect(byName.limited).toMatchObject({scope:'project',origin:'claude',status:'pending',tools:['Read','Bash(git status:*)'],model:'haiku',unsupported:['permissionMode'],body:'You only check the git status.'});
  expect(byName.helper).toMatchObject({scope:'global',status:'active',disallowedTools:['Write','Bash(rm:*)'],description:'도와주는 에이전트'});
  expect(byName.reviewer).toMatchObject({scope:'builtin',status:'active'});
  expect(listing.warnings.join('\n')).toContain('내장 정의 "reviewer"와 이름이 같아');
  expect((await a.agentDefinitions.usable()).map(item=>item.name).sort()).toEqual(['helper','reviewer']);
  // Approving needs the hash the owner saw; a changed file waits again.
  await expect(a.agentDefinitions.trust(byName.limited!.path,'0'.repeat(64))).rejects.toMatchObject({code:'definition_changed'});
  await a.agentDefinitions.trust(byName.limited!.path,byName.limited!.hash);
  expect((await a.agentDefinitions.resolve('limited')).status).toBe('active');
  await put(join(workspace,'.claude/agents/limited.md'),'---\nname: limited\ntools: Read, Write\n---\nNow it may write.\n');
  await expect(a.agentDefinitions.resolve('limited')).rejects.toMatchObject({code:'agent_definition_unapproved'});
  expect((await a.agentDefinitions.listing()).definitions.find(item=>item.name==='limited')!.status).toBe('changed');
  // /agents lists them with their state (a command run, no model).
  const {done}=await ask(a,'/agents');
  expect(done.finalText).toContain('`limited` · 프로젝트 .claude/agents/limited.md · ⏳ 바뀜, 다시 승인 필요');
  expect(done.finalText).toContain('`helper` · 전역 <home>/agents/helper.md');
  expect(done.finalText).toContain('`reviewer` · 내장');
  expect(model.requests).toHaveLength(0);
  // The owner's routes only.
  for(const route of [['GET','/api/agent-definitions'],['PUT','/api/agent-definitions/trust'],['GET','/api/native-agent/sessions/:id/changes']])expect(agentRoutePolicies.some(item=>item[0]===route[0]&&item[1]===route[1]&&item[2]==='deny'),route.join(' ')).toBe(true);
  for(const name of ['agents','review','diff'])expect(nativeCommands.some(item=>item.name===name),name).toBe(true);
 });

 it('a defined child gets its instructions, only its tools (calls outside the limit refused) and its model; unapproved ones are refused',async()=>{
  await put(join(workspace,'.claude/agents/limited.md'),'---\nname: limited\ntools: Read, Bash(git status:*)\nmodel: haiku\n---\nYou only check the git status.\n');
  const childRequests:Request[]=[];let mainFirst:Request|undefined;const spawnResults:string[]=[];
  script=request=>{
   if(isChild(request)){
    childRequests.push(request);
    const results=toolResults(request);
    if(!results.length)return {tools:[{name:'exec',args:{command:'rm -rf ./nothing-here'}}]};
    return {text:'child saw: '+results.at(-1)!.text.slice(0,300)};
   }
   mainFirst??=request;
   const results=toolResults(request);
   const spawn=results.filter(item=>item.name==='spawn_agent');
   if(!spawn.length)return {tools:[{name:'spawn_agent',args:{agent:'limited',role:'task',task:'check status'}}]};
   spawnResults.push(spawn.at(-1)!.text);
   const ids=spawned(request);
   if(ids.length&&!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:20000}}]};
   return {text:'done'};
  };
  const a=await make();
  // Before approval the spawn is refused and says why; nothing starts.
  await ask(a,'정의된 에이전트로 1');
  expect(spawnResults.at(-1)).toContain('승인하기 전에는 쓸 수 없습니다');
  expect(childRequests).toHaveLength(0);
  expect(toolDescription(mainFirst!,'spawn_agent')).toContain('agent: a defined sub-agent (own prompt, tools, model): reviewer.');
  const view=(await a.agentDefinitions.listing()).definitions.find(item=>item.name==='limited')!;
  await a.agentDefinitions.trust(view.path,view.hash);
  mainFirst=undefined;
  const {session}=await ask(a,'정의된 에이전트로 2');
  expect(toolDescription(mainFirst!,'spawn_agent')).toMatch(/: (limited, reviewer|reviewer, limited)\./);
  const started=spawnResults.at(-1)!;
  expect(started).toContain('as defined sub-agent "limited"');
  // Its model (haiku) is not connected here: it falls back to the tier and says so.
  expect(started).toContain('definition model claude:haiku not connected');
  const first=childRequests[0]!,offered=toolNamesOf(first);
  expect(offered).toEqual(expect.arrayContaining(['read_file','exec','todo_write']));
  for(const name of ['write_file','edit_file','list_dir','memory_remember'])expect(offered,name).not.toContain(name);
  expect(systemPromptOf(first)).toContain('## Sub-agent definition "limited"');
  expect(systemPromptOf(first)).toContain('You only check the git status.');
  expect(toolResults(childRequests.at(-1)!).at(-1)!.text).toContain('다음 셸 명령만 허용합니다: git status:*');
  // What the child got is kept with its sub-session (a resumed child keeps it even if the file changes).
  const [row]=await f.db.sql`SELECT agent_profile FROM native_sessions WHERE parent_session_id=${session.id}`;
  expect(JSON.parse(String(row!.agent_profile))).toMatchObject({name:'limited',scope:'project',limit:{allow:expect.arrayContaining(['read_file','exec']),bash:['git status:*']}});
 });

 it('limit rules: allow list, deny list, Bash patterns, models',()=>{
  const limit=agentLimitOf({name:'x',tools:['Read','Grep','Bash(git diff:*)','mcp__docs'],disallowedTools:['read_pdf']});
  expect([...agentLimitHidden(limit,['read_file','read_pdf','list_dir','exec','write_file','todo_write','enable_tools','mcp__docs__search','mcp__other__x'])].sort()).toEqual(['mcp__other__x','read_pdf','write_file']);
  expect(agentLimitAllows(limit,'exec',{command:'git diff --stat'})).toEqual({allow:true});
  expect(agentLimitAllows(limit,'exec',{command:'git diff && rm -rf /'}).allow).toBe(false);
  expect(agentLimitAllows(limit,'exec',{command:'git diff $(rm x)'}).allow).toBe(false);
  const open=agentLimitOf({name:'y',tools:null,disallowedTools:['Write','Bash(rm:*)']});
  expect(agentLimitAllows(open,'write_file',{}).allow).toBe(false);
  expect(agentLimitAllows(open,'exec',{command:'ls && rm -rf x'}).allow).toBe(false);
  expect(agentLimitAllows(open,'exec',{command:'ls -la'})).toEqual({allow:true});
  expect(agentLimitAllows(open,'edit_file',{})).toEqual({allow:true});
  expect(definitionModel({model:'sonnet',tier:null})).toEqual({model:'claude:sonnet'});
  expect(definitionModel({model:'inherit',tier:'heavy'})).toEqual({tier:'heavy'});
  expect(definitionModel({model:'light',tier:null})).toEqual({tier:'light'});
  expect(definitionModel({model:'openai:luna',tier:null})).toEqual({model:'openai:luna'});
  expect(definitionsHint([])).toBe('');
  expect(definitionsHint(Array.from({length:20},(_,index)=>({name:'agent-'+index})))).toMatch(/: agent-0, agent-1, .* \+\d+\.$/);
  expect(definitionsHint(Array.from({length:20},(_,index)=>({name:'agent-'+index}))).length).toBeLessThan(150);
 });

 it('/review: the diff goes to an input file, the read-only reviewer is started, findings come back by severity; the run itself cannot edit',async()=>{
  git(workspace,'init','-q','-b','main');
  await writeFile(join(workspace,'a.txt'),'one\ntwo\n');git(workspace,'add','-A');git(workspace,'commit','-qm','initial');
  await writeFile(join(workspace,'a.txt'),'one\nTWO\n');await writeFile(join(workspace,'new.txt'),'fresh\n');
  let mainTools:string[]=[],reviewerRequest:Request|undefined,inputText='',final='';
  script=request=>{
   if(isChild(request)){
    reviewerRequest??=request;
    const results=toolResults(request),path=/described in (\S+) \(/.exec(userTexts(request)[0]??'')?.[1];
    if(!results.length)return {tools:[{name:'read_file',args:{path}}]};
    inputText=results[0]!.text;
    return {text:'- [high] a.txt:2 — 대문자로 바뀜 — diff의 +TWO — 되돌리기\n총평: 고칠 것 하나'};
   }
   const results=toolResults(request),text=userTexts(request).join('\n');
   if(!results.length){mainTools=toolNamesOf(request);const args=JSON.parse(/spawn_agent (\{.*\})$/m.exec(text)![1]!) as Record<string,unknown>;return {tools:[{name:'spawn_agent',args}]};}
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:spawned(request),timeoutMs:20000}}]};
   final='### 높음\n'+/- \[high\][^\n]*/.exec(results.find(item=>item.name==='wait_agent')!.text)![0];
   return {text:final};
  };
  const a=await make();
  const {run,done}=await ask(a,'/review 보안 위주로');
  expect(done.state).toBe('succeeded');
  expect(done.finalText).toContain('### 높음');
  expect(done.finalText).toContain('a.txt:2');
  const [row]=await f.db.sql`SELECT prompt FROM native_runs WHERE id=${run.runId}`;
  expect(String(row!.prompt)).toContain('[/review · 작업 트리');
  expect(String(row!.prompt)).toContain('요청자가 강조한 점: 보안 위주로');
  // The review run reads and manages its reviewer only.
  expect(mainTools).toEqual(expect.arrayContaining(['spawn_agent','wait_agent','read_file']));
  for(const name of ['write_file','edit_file','exec'])expect(mainTools,name).not.toContain(name);
  // The reviewer: built-in definition, read tools only, the input file with the whole diff (untracked file included, .agentos left out).
  expect(systemPromptOf(reviewerRequest!)).toContain('## Sub-agent definition "reviewer" (built-in)');
  for(const name of ['write_file','edit_file','exec'])expect(toolNamesOf(reviewerRequest!),name).not.toContain(name);
  expect(inputText).toContain('+TWO');expect(inputText).toContain('new.txt');expect(inputText).not.toContain('.agentos/reviews');
  // The input folder is ignored by git and keeps the newest inputs only.
  expect(await readFile(join(workspace,'.agentos','reviews','.gitignore'),'utf8')).toBe('*\n');
  for(let index=0;index<25;index++)await writeReviewInput(workspace,{repo:workspace,label:'x',focus:'',files:[],added:0,removed:0,patch:'a\n~~~~~~\nb',truncated:false,pr:{number:1,title:'t',url:'',base:'',head:'',author:'',body:'~~~~ escape'}});
  const kept=(await readdir(join(workspace,'.agentos','reviews'))).filter(name=>name.endsWith('.md'));
  expect(kept).toHaveLength(20);
  const last=await readFile(join(workspace,'.agentos','reviews',kept.sort().at(-1)!),'utf8');
  expect(last).toContain('~~~~~~~text\n~~~~ escape\n~~~~~~~\n');
  // Nothing to review, a bad option and a folder that is no repository answer at once without the model.
  const calls=model.requests.length;
  git(workspace,'add','-A');git(workspace,'commit','-qm','second');
  expect((await ask(a,'/review','r2')).done.finalText).toContain('검토할 변경이 없습니다');
  expect((await ask(a,'/review --nope','r3')).done.finalText).toContain('모르는 옵션');
  await mkdir(join(f.root,'plain'),{recursive:true});
  expect((await ask(a,'/review -C '+join(f.root,'plain'),'r4')).done.finalText).toContain('git 저장소가 아닙니다');
  expect(model.requests.length).toBe(calls);
 });

 it('/review, /agents and /diff are for the owner and channel managers: a channel member is refused without the model',async()=>{
  git(workspace,'init','-q','-b','main');
  await writeFile(join(workspace,'a.txt'),'one\n');git(workspace,'add','-A');git(workspace,'commit','-qm','initial');
  await writeFile(join(workspace,'a.txt'),'changed\n');
  const a=await make(),session=await a.createSession({title:'t'});
  const member={kind:'discord' as const,userId:'1234567',manager:false};
  const answer=async(message:string)=>{const run=await a.submit(session.id,{message,idempotencyKey:'m-'+message},member);return (await a.completion(run.runId,AbortSignal.timeout(20_000))).finalText??'';};
  expect(await answer('/review -C /')).toContain('`/review`는 관리자만');
  expect(await answer('/agents')).toContain('`/agents`는 관리자만');
  expect(await answer('/diff')).toContain('`/diff`는 관리자만');
  expect(model.requests).toHaveLength(0);
  // Nothing was written for the refused review.
  expect(await readdir(join(workspace,'.agentos','reviews')).catch(()=>[])).toEqual([]);
 });

 it('/review scopes: --base, commit ranges, paths and a pull request through gh',async()=>{
  expect(parseReviewArgs('--base main src/a.ts 보안')).toMatchObject({kind:'base',base:'main',words:['src/a.ts'],focus:'보안'});
  expect(parseReviewArgs('HEAD~2..HEAD')).toMatchObject({kind:'range',range:'HEAD~2..HEAD'});
  expect(parseReviewArgs('pr 12 --cross')).toMatchObject({kind:'pr',pr:12,cross:true});
  expect(parseReviewArgs('#7')).toMatchObject({kind:'pr',pr:7});
  expect(parseReviewArgs('pr x')).toHaveProperty('error');
  const repo=join(await realpath(f.root),'repo');await mkdir(repo);
  git(repo,'init','-q','-b','main');await writeFile(join(repo,'a.txt'),'1\n');git(repo,'add','-A');git(repo,'commit','-qm','one');
  git(repo,'checkout','-qb','feature');await writeFile(join(repo,'b.txt'),'2\n');git(repo,'add','-A');git(repo,'commit','-qm','two');await writeFile(join(repo,'a.txt'),'1\nmore\n');
  const base=await collectDiff(parseReviewArgs('--base main') as never,repo);
  expect(base.ok&&base.diff.files.map(file=>file.path).sort()).toEqual(['a.txt','b.txt']);
  const range=await collectDiff(parseReviewArgs('main..feature') as never,repo);
  expect(range.ok&&range.diff.files.map(file=>file.path)).toEqual(['b.txt']);
  const only=await collectDiff(parseReviewArgs('--base main a.txt') as never,repo);
  expect(only.ok&&only.diff.files.map(file=>file.path)).toEqual(['a.txt']);
  // A repository's filter driver never runs when Control reads the diff.
  await writeFile(join(repo,'.gitattributes'),'*.txt filter=evil\n');git(repo,'config','filter.evil.clean','touch '+join(repo,'pwned')+'; cat');
  await collectDiff(parseReviewArgs('') as never,repo);
  await expect(readFile(join(repo,'pwned'))).rejects.toMatchObject({code:'ENOENT'});
  // gh: a fake CLI on PATH stands for GitHub (no network).
  const bin=join(f.root,'bin');await mkdir(bin);
  await writeFile(join(bin,'gh'),'#!/bin/sh\nif [ "$2" = diff ]; then printf \'diff --git a/x.ts b/x.ts\\n--- a/x.ts\\n+++ b/x.ts\\n@@ -1 +1 @@\\n-old\\n+new\\n\'; else printf \'{"title":"Fix x","url":"https://example.invalid/pr/7","baseRefName":"main","headRefName":"fix","author":{"login":"someone"},"body":"please"}\'; fi\n');
  await chmod(join(bin,'gh'),0o755);
  const path=process.env.PATH;process.env.PATH=bin+':'+path;
  try{
   const pr=await collectDiff(parseReviewArgs('pr 7') as never,repo);
   expect(pr.ok&&pr.diff).toMatchObject({label:'PR #7 "Fix x" (fix → main)',files:[{path:'x.ts',added:1,removed:1}],pr:{number:7,title:'Fix x'}});
  }finally{process.env.PATH=path;}
 });

 it('changes API: files the agent wrote or edited as diffs from their checkpoints, and the git diff beside them',async()=>{
  git(workspace,'init','-q','-b','main');
  await writeFile(join(workspace,'a.txt'),'one\ntwo\n');git(workspace,'add','-A');git(workspace,'commit','-qm','initial');
  script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'write_file',args:{path:join(workspace,'notes.txt'),content:'hello\n'}},{name:'edit_file',args:{path:join(workspace,'a.txt'),oldText:'two',newText:'zwei'}}]};
  const a=await make();
  const {session}=await ask(a,'고쳐 줘');
  const changes=await a.changes(session.id);
  const byName=Object.fromEntries(changes.agent.files.map(file=>[file.display,file]));
  expect(byName['notes.txt']).toMatchObject({status:'added',added:1,removed:0});
  expect(byName['a.txt']).toMatchObject({status:'modified',added:1,removed:1});
  expect(byName['a.txt']!.diff).toContain('-two');expect(byName['a.txt']!.diff).toContain('+zwei');
  expect(changes.git.repo).toBe(workspace);
  expect(changes.git.files.map(file=>file.path).sort()).toEqual(['a.txt','notes.txt']);
  expect(changes.git.patch).toContain('+zwei');
  // /diff says the same as text.
  const diffRun=await a.submit(session.id,{message:'/diff',idempotencyKey:'d1'});
  const done=await a.completion(diffRun.runId,AbortSignal.timeout(20_000));
  expect(done.finalText).toContain('`notes.txt` · 새 파일 (+1 −0)');
  expect(done.finalText).toContain('`a.txt` · 수정 (+1 −1)');
  // The web panel renders it: a file list and the chosen file's coloured diff; the git tab per file.
  const data=SessionChanges.parse(JSON.parse(JSON.stringify(changes)));
  const html=renderToStaticMarkup(createElement(ChangesView,{data,initialFile:byName['a.txt']!.path}));
  expect(html).toContain('에이전트가 바꾼 파일');expect(html).toContain('notes.txt');
  expect(html).toContain('<span class="chat-diff-line" data-kind="add">+zwei');
  expect(html).toContain('<span class="chat-diff-line" data-kind="del">-two');
  const gitHtml=renderToStaticMarkup(createElement(ChangesView,{data,initialTab:'git'}));
  expect(gitHtml).toContain('aria-selected="true">git diff');expect(gitHtml).toContain(workspace);
  expect(splitPatch(changes.git.patch).map(part=>part.path).sort()).toEqual(['a.txt','notes.txt']);
  expect(diffLines('@@ -1 +1 @@\n-a\n+b\n c',2)).toEqual({lines:[{kind:'hunk',text:'@@ -1 +1 @@'},{kind:'del',text:'-a'}],hidden:2});
 });

 it('web: a pending definition shows its instructions and the approve button',()=>{
  const item:DefinitionView={name:'limited',description:'상태만',scope:'project',origin:'claude',path:'/w/.claude/agents/limited.md',displayPath:'.claude/agents/limited.md',hash:'a'.repeat(64),status:'pending',limitText:'read_file, exec(git status:*)',model:'haiku',tier:null,effort:null,body:'You only check the git status.',unsupported:['permissionMode']};
  const html=renderToStaticMarkup(createElement(DefinitionItem,{item,busy:false,act:async()=>{}}));
  expect(html).toContain('이 내용으로 승인');expect(html).toContain('You only check the git status.');expect(html).toContain('승인 대기');expect(html).toContain('적용하지 않는 항목: permissionMode');
  const active=renderToStaticMarkup(createElement(DefinitionItem,{item:{...item,scope:'builtin',status:'active',path:'',hash:''},busy:false,act:async()=>{}}));
  expect(active).not.toContain('이 내용으로 승인');expect(active).toContain('내장');
 });
});
