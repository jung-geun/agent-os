import {randomUUID} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {Database} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {checkpointLimits,execNote} from '../../apps/control/src/native-branch.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts,type Turn} from './native-model.ts';

/*
 * Conversation branches (native-branch.ts, migration 0048): fork, rewind (conversation / files / both), edit-and-resend with its
 * "< 1/2 >" branches, and refusals while work is in flight. Real NativeAgentService, SQLite and Pi loop with a scripted model: what the
 * model is sent after each change shows what it remembers.
 */
const lastUser=(request:ModelStreamRequest)=>userTexts(request).at(-1)??'';
const lastRole=(request:ModelStreamRequest)=>(request.context as {messages:{role:string}[]}).messages.at(-1)?.role;
const words=['alpha','bravo','charlie','delta','echo','foxtrot','golf'];
/** The scripted words a request's user messages carry, in order (what the model remembers of the conversation). */
const remembered=(request:ModelStreamRequest)=>userTexts(request).map(text=>words.find(word=>text.includes(word))??(/write-a|edit-b|exec-c|write-big/.exec(text)?.[0])).filter(Boolean);

describe('conversation branches: fork, rewind, edit-and-resend',()=>{
 let f:IntegrationFixture,workspace:string,service:NativeAgentService,model:ReturnType<typeof scriptedModel>;
 let release:()=>void=()=>{};
 beforeEach(async()=>{
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const gate=new Promise<void>(resolve=>{release=resolve;});
  model=scriptedModel(request=>{
   const text=lastUser(request);
   if(lastRole(request)==='toolResult')return {text:'done'};
   if(text.includes('write-a'))return {tools:[{name:'write_file',args:{path:'notes.txt',content:'A'}}]};
   if(text.includes('edit-b'))return {tools:[{name:'edit_file',args:{path:'notes.txt',oldText:'A',newText:'B'}}]};
   if(text.includes('exec-c'))return {tools:[{name:'exec',args:{command:'printf C >> shell.txt'}}]};
   if(text.includes('write-big'))return {tools:[{name:'write_file',args:{path:'big.txt',content:'small now'}}]};
   if(text.includes('hold'))return {hold:gate,text:'held'} as Turn;
   return {text:'answer: '+(words.find(word=>text.includes(word))??'?')};
  });
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
 },60000);
 afterEach(async()=>{release();await service?.close();await f?.close();},60000);

 const say=async(sessionId:string,message:string)=>{
  const accepted=await service.submit(sessionId,{message,idempotencyKey:randomUUID()});
  const done=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  expect(done.state).toBe('succeeded');
  return accepted.runId;
 };
 const conversation=async(...messages:string[])=>{
  const session=await service.createSession({title:'branches'});
  const runs:string[]=[];
  for(const message of messages)runs.push(await say(session.id,message));
  return {id:session.id,runs};
 };
 const lastRequest=()=>model.requests.at(-1)!;

 it('fork: copies the conversation up to a message (model context included); both go on independently',async()=>{
  const {id,runs}=await conversation('alpha','bravo','charlie');
  const forked=await service.forkSession(id,{runId:runs[1]});
  expect(forked).toMatchObject({runs:2,summaryOnly:false});
  const title=(await service.getSession(id)).title;
  expect(forked.session).toMatchObject({channel:'console',parentSessionId:null,title:title+' · 분기',forkedFrom:{sessionId:id,runId:runs[1],title}});
  const copy=await service.detail(forked.sessionId);
  expect(copy.runs.map(run=>run.prompt)).toEqual(['alpha','bravo']);
  expect(copy.runs.map(run=>run.finalText)).toEqual(['answer: alpha','answer: bravo']);
  // The fork's model remembers alpha and bravo only; the original still remembers all three.
  await say(forked.sessionId,'delta');
  expect(remembered(lastRequest())).toEqual(['alpha','bravo','delta']);
  await say(id,'echo');
  expect(remembered(lastRequest())).toEqual(['alpha','bravo','charlie','echo']);
  expect((await service.detail(id)).runs.map(run=>run.prompt)).toEqual(['alpha','bravo','charlie','echo']);
  expect((await service.detail(forked.sessionId)).runs.map(run=>run.prompt)).toEqual(['alpha','bravo','delta']);
  // The tree names the fork at the message it came from; a whole-conversation fork (clone) without a message.
  const clone=await service.forkSession(id,{});
  expect((await service.detail(clone.sessionId)).runs).toHaveLength(4);
  const tree=await service.branchTree(id);
  expect(tree.turns.find(turn=>turn.runId===runs[1])!.forks.map(item=>item.sessionId)).toEqual([forked.sessionId]);
  expect(tree.otherForks.map(item=>item.sessionId)).toEqual([clone.sessionId]);
  // `/fork 1` in the conversation: a command run that names the new conversation.
  const command=await service.submit(id,{message:'/fork 1',idempotencyKey:randomUUID()});
  const text=(await service.completion(command.runId,AbortSignal.timeout(20_000))).finalText!;
  expect(text).toMatch(/1번 메시지까지 새 대화로 분기했습니다: `([0-9a-f-]{36})`/);
  const third=/`([0-9a-f-]{36})`/.exec(text)![1]!;
  expect((await service.detail(third)).runs.map(run=>run.prompt)).toEqual(['alpha']);
 },60000);

 it('rewind: hides the later messages (kept, folded), the model sees the conversation only up to that point; /tree numbers it',async()=>{
  const {id,runs}=await conversation('alpha','bravo','charlie');
  const dry=await service.rewindSession(id,{runId:runs[1],dryRun:true});
  expect(dry).toMatchObject({done:false,hidden:2,prompt:'bravo'});
  expect((await service.detail(id)).runs.every(run=>!run.rewoundAt)).toBe(true);
  const result=await service.rewindSession(id,{runId:runs[1]});
  expect(result).toMatchObject({done:true,hidden:2,prompt:'bravo',code:false,conversation:true,files:[]});
  const detail=await service.detail(id);
  expect(detail.runs.map(run=>[run.prompt,Boolean(run.rewoundAt)])).toEqual([['alpha',false],['bravo',true],['charlie',true]]);
  expect(detail.runs[1]!.rewindId).toBe(result.rewindId);
  await say(id,'delta');
  expect(remembered(lastRequest())).toEqual(['alpha','delta']);
  const tree=await service.branchTree(id);
  expect(tree.turns.map(turn=>[turn.prompt,turn.number,turn.hidden])).toEqual([['alpha',1,false],['bravo',null,true],['charlie',null,true],['delta',2,false]]);
  // The rewound branch is the sibling of the message that took its place.
  expect(tree.turns[3]!.branches.map(item=>[item.prompt,item.rewindId])).toEqual([['bravo',result.rewindId],['delta',null]]);
  // As a chat command: `/tree` (side, reads) and `/rewind 2` (recorded).
  expect((await service.sideCommand({message:'/tree',sessionId:id})).text).toContain('되감겨 숨긴 메시지 2개');
  const command=await service.submit(id,{message:'/rewind 2',idempotencyKey:randomUUID()});
  expect((await service.completion(command.runId,AbortSignal.timeout(20_000))).finalText).toContain('메시지 2부터 1개를 되감았습니다');
  await say(id,'echo');
  expect(remembered(lastRequest())).toEqual(['alpha','echo']);
  // Hidden messages cannot be forked from or rewound to again.
  await expect(service.rewindSession(id,{runId:runs[2]})).rejects.toMatchObject({code:'not_found'});
  await expect(service.forkSession(id,{runId:runs[2]})).rejects.toMatchObject({code:'not_found'});
 },60000);

 it('rewind with files: write_file/edit_file changes come back from checkpoints; exec changes do not and it says so',async()=>{
  const {id,runs}=await conversation('write-a','edit-b','exec-c');
  const notes=join(workspace,'notes.txt'),shell=join(workspace,'shell.txt');
  expect(await readFile(notes,'utf8')).toBe('B');
  expect(await readFile(shell,'utf8')).toBe('C');
  expect((await service.branchTree(id)).turns.map(turn=>turn.files)).toEqual([1,1,0]);
  // Files only: notes.txt goes back to what it held before "edit-b"; the conversation stays; shell.txt (exec) is not touched.
  const filesOnly=await service.rewindSession(id,{runId:runs[1],code:true,conversation:false});
  expect(filesOnly).toMatchObject({done:true,hidden:0,conversation:false,code:true,checkpoints:true});
  expect(filesOnly.files).toEqual([{path:expect.stringMatching(/notes\.txt$/),action:'restore'}]);
  expect(filesOnly.notes).toContain(execNote);
  expect(await readFile(notes,'utf8')).toBe('A');
  expect(await readFile(shell,'utf8')).toBe('C');
  expect((await service.detail(id)).runs.every(run=>!run.rewoundAt)).toBe(true);
  // A file changed since the checkpoint by someone else is a conflict: nothing happens without force.
  await writeFile(notes,'changed by hand');
  const refused=await service.rewindSession(id,{runId:runs[0],code:true});
  expect(refused).toMatchObject({done:false,rewindId:null});
  expect(refused.files[0]).toMatchObject({action:'conflict'});
  expect(await readFile(notes,'utf8')).toBe('changed by hand');
  expect((await service.detail(id)).runs.every(run=>!run.rewoundAt)).toBe(true);
  // Conversation and files, forced: the agent created notes.txt, so it is removed; the whole conversation is folded.
  const both=await service.rewindSession(id,{runId:runs[0],code:true,force:true});
  expect(both).toMatchObject({done:true,hidden:3});
  expect(both.files[0]).toMatchObject({action:'delete'});
  await expect(readFile(notes,'utf8')).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(shell,'utf8')).toBe('C');
  // A file over the checkpoint size is overwritten but not kept: the rewind names it as not put back.
  await writeFile(join(workspace,'big.txt'),'x'.repeat(checkpointLimits.fileBytes+10)+'END');
  const big=await say(id,'write-big');
  const plan=await service.rewindSession(id,{runId:big,code:true,dryRun:true});
  expect(plan.files).toEqual([{path:expect.stringMatching(/big\.txt$/),action:'skipped',reason:expect.stringContaining('512KB')}]);
  expect(plan.checkpoints).toBe(false);
 },60000);

 it('edit-and-resend: a new branch at that message, the original kept; "< 1/2 >" switches branches and the model context with them',async()=>{
  const {id,runs}=await conversation('alpha','bravo','charlie');
  const edited=await service.editMessage(id,{runId:runs[1],message:'delta',idempotencyKey:'edit-1'});
  expect(edited.rewind).toMatchObject({done:true,hidden:2,prompt:'bravo'});
  expect((await service.completion(edited.runId!,AbortSignal.timeout(20_000))).finalText).toBe('answer: delta');
  expect(remembered(lastRequest())).toEqual(['alpha','delta']);
  // A repeated request is the same edit (no second rewind).
  expect(await service.editMessage(id,{runId:runs[1],message:'delta',idempotencyKey:'edit-1'})).toMatchObject({rewind:null,runId:edited.runId});
  let tree=await service.branchTree(id);
  const at=tree.turns.find(turn=>turn.runId===edited.runId)!;
  expect(at.number).toBe(2);
  expect(at.branches.map(item=>[item.prompt,item.rewindId===null,item.runs])).toEqual([['bravo',false,2],['delta',true,1]]);
  // Back to the original branch (1/2): bravo and charlie return, delta is set aside; the model remembers the original branch.
  const back=await service.switchBranch(id,{rewindId:at.branches[0]!.rewindId});
  expect(back).toMatchObject({restored:2,hidden:1});
  expect((await service.detail(id)).runs.filter(run=>!run.rewoundAt).map(run=>run.prompt)).toEqual(['alpha','bravo','charlie']);
  await say(id,'echo');
  expect(remembered(lastRequest())).toEqual(['alpha','bravo','charlie','echo']);
  tree=await service.branchTree(id);
  const original=tree.turns.find(turn=>turn.runId===runs[1])!;
  expect(original.branches.map(item=>[item.prompt,item.rewindId===null])).toEqual([['bravo',true],['delta',false]]);
  // And forward again (2/2).
  await service.switchBranch(id,{rewindId:original.branches[1]!.rewindId});
  expect((await service.detail(id)).runs.filter(run=>!run.rewoundAt).map(run=>run.prompt)).toEqual(['alpha','delta']);
  await say(id,'foxtrot');
  expect(remembered(lastRequest())).toEqual(['alpha','delta','foxtrot']);
  await expect(service.switchBranch(id,{rewindId:randomUUID()})).rejects.toMatchObject({code:'not_found'});
 },60000);

 it('refuses rewind, edit and branch switch while work is in flight (stop first), and on a sub-session; a chat channel needs a manager',async()=>{
  const {id,runs}=await conversation('alpha','bravo');
  const holding=await service.submit(id,{message:'hold',idempotencyKey:randomUUID()});
  for(let tries=0;tries<200&&(await service.detail(id)).runs.find(run=>run.id===holding.runId)?.state!=='running';tries++)await new Promise(resolve=>setTimeout(resolve,25));
  await expect(service.rewindSession(id,{runId:runs[1]})).rejects.toMatchObject({code:'native_run_active',status:409});
  await expect(service.editMessage(id,{runId:runs[1],message:'charlie',idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'native_run_active'});
  const command=await service.submit(id,{message:'/rewind 1',idempotencyKey:randomUUID()});
  expect((await service.completion(command.runId,AbortSignal.timeout(20_000))).finalText).toContain('작업이 진행 중이거나 대기 중');
  release();
  expect((await service.completion(holding.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect((await service.detail(id)).runs.every(run=>!run.rewoundAt)).toBe(true);
  // A sub-session (a sub-agent's record) is not a conversation of its own.
  const sub=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${sub},'child','console',${id})`;
  await expect(service.rewindSession(sub,{runId:runs[0]})).rejects.toMatchObject({code:'subsession_read_only'});
  await expect(service.forkSession(sub,{})).rejects.toMatchObject({code:'subsession_read_only'});
  // In a chat channel a non-manager may read the tree but not rewind or fork.
  const member={kind:'discord' as const,userId:'1234567',manager:false};
  const refused=await service.submit(id,{message:'/rewind 1',idempotencyKey:randomUUID()},member);
  expect((await service.completion(refused.runId,AbortSignal.timeout(20_000))).finalText).toContain('소유자·관리자만');
  const manager=await service.submit(id,{message:'/rewind 2',idempotencyKey:randomUUID()},{...member,manager:true});
  expect((await service.completion(manager.runId,AbortSignal.timeout(20_000))).finalText).toContain('되감았습니다');
 },60000);

 it('the new routes are denied to agents',()=>{
  const paths=new Map(agentRoutePolicies.map(([method,path,policy])=>[method+' '+path,policy]));
  for(const route of ['GET /api/native-agent/sessions/:id/branches','POST /api/native-agent/sessions/:id/fork','POST /api/native-agent/sessions/:id/rewind','POST /api/native-agent/sessions/:id/branch','POST /api/native-agent/sessions/:id/edit','GET /api/cli/sessions/:id/branches','POST /api/cli/sessions/:id/fork','POST /api/cli/sessions/:id/rewind','POST /api/cli/sessions/:id/branch'])
   expect(paths.get(route)).toBe('deny');
 });
});

describe('conversation branch migration (0048_native_branches.sql)',()=>{
 it('is additive: an older database keeps its conversations, gets the new columns and tables, and older queries still work',async()=>{
  const all=join(import.meta.dirname,'../../packages/db/migrations');
  const text=await readFile(join(all,'0048_native_branches.sql'),'utf8');
  expect(text.split('\n')[0]).toBe('-- aos:compat expand');
  expect(classifyMigration('0048_native_branches.sql',text)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  const dir=await mkdtemp(join(tmpdir(),'aos-branches-migrate-')),older=join(dir,'older');
  await mkdir(older);
  for(const name of (await readdir(all)).filter(name=>name.endsWith('.sql')&&name<'0048'))await copyFile(join(all,name),join(older,name));
  const db=new Database(join(dir,'m.db'));
  try{
   await db.migrate(older);
   const session=randomUUID(),run=randomUUID(),hash='a'.repeat(64);
   await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session},'old','console')`;
   await db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${run},${session},'main','hi',${hash},'succeeded')`;
   await db.migrate();await db.migrate();
   expect((await db.sql`SELECT name FROM aos_migrations WHERE name='0048_native_branches.sql'`).length).toBe(1);
   expect((await db.sql`SELECT rewound_at,rewind_id FROM native_runs WHERE id=${run}`)[0]).toEqual({rewound_at:null,rewind_id:null});
   expect((await db.sql`SELECT forked_from_session_id FROM native_sessions WHERE id=${session}`)[0]).toEqual({forked_from_session_id:null});
   // What an older generation writes (without the new columns) still goes in.
   await db.sql`INSERT INTO native_runs(owner_generation,id,session_id,role,idempotency_key,prompt,prompt_hash,state,model) VALUES(${null},${randomUUID()},${session},'main','k','again',${hash},'queued','m')`;
   await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${randomUUID()},'old 2','console')`;
   expect(await db.sql`SELECT count(*) AS n FROM native_checkpoints`).toEqual([{n:0}]);
   expect(await db.sql`SELECT count(*) AS n FROM native_rewinds`).toEqual([{n:0}]);
   await expect(db.sql`INSERT INTO native_checkpoints(id,session_id,run_id,path,state) VALUES(${randomUUID()},${session},${run},'/x','bogus')`).rejects.toThrow();
   expect(db.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  }finally{await db.close();await rm(dir,{recursive:true,force:true});}
 });
});
