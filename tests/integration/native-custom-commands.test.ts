import {mkdir,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';

/** User commands in the real agent: the message is expanded before the model reads it; allowed-tools narrows the run; a project file's ! command asks first. */
describe('user commands in the agent',()=>{
 let f:IntegrationFixture,workspace:string,agent:NativeAgentService|undefined;
 let script:(request:ModelStreamRequest)=>Turn=()=>({text:'ok'});
 const model=scriptedModel(request=>script(request));
 const put=async(path:string,text:string)=>{await mkdir(dirname(path),{recursive:true});await writeFile(path,text);};
 beforeEach(async()=>{safety.reset();f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});model.requests.length=0;},60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f.close();safety.reset();},60000);
 const make=async()=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},taintConfirmMs:20_000});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const question=async(sessionId:string)=>{
  let text='';
  await until(async()=>{const rows=await f.db.sql`SELECT payload FROM native_events WHERE session_id=${sessionId} AND type='run.question' ORDER BY seq`;for(const row of rows){const payload=(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as {state?:string;ask?:{question?:string}};if(payload.state==='asked')text=String(payload.ask?.question??'');}return !!text;},'card');
  return text;
 };

 it('gives the model the expanded command, shown as the run\'s prompt; a built-in command and a path stay as they are',async()=>{
  await put(join(workspace,'.claude/commands/review.md'),'---\ndescription: d\n---\n$1 를 검토하세요.');
  let seen:string[]=[];
  script=request=>{seen=userTexts(request);return {text:'done'};};
  const a=await make();
  const session=await a.createSession({title:'cmd'});
  const run=await a.submit(session.id,{message:'/review src/a.ts',idempotencyKey:'c1'});
  await a.completion(run.runId,AbortSignal.timeout(20_000));
  expect(seen.join('\n')).toContain('src/a.ts 를 검토하세요.');
  expect(seen.join('\n')).toContain('[/review 명령 · .claude/commands/review.md]');
  const [row]=await f.db.sql`SELECT prompt FROM native_runs WHERE id=${run.runId}`;
  expect(String(row!.prompt)).toContain('src/a.ts 를 검토하세요.');
  // The same request key again is the same run (the expansion is deterministic).
  expect((await a.submit(session.id,{message:'/review src/a.ts',idempotencyKey:'c1'})).runId).toBe(run.runId);
  const path=await a.submit(session.id,{message:'/etc/hosts 를 읽어줘',idempotencyKey:'c2'});
  await a.completion(path.runId,AbortSignal.timeout(20_000));
  expect(seen.at(-1)).toBe('/etc/hosts 를 읽어줘');
  expect(await a.customCommands()).toMatchObject({commands:[{name:'review',kind:'command',scope:'project'}]});
 });

 it('/skill:name tells the agent to read the skill; an unknown skill is refused with the list',async()=>{
  let seen='';
  script=request=>{seen=userTexts(request).join('\n');return {text:'done'};};
  const a=await make();
  a.skillCatalog=()=>[{name:'pdf-tools',description:'PDF'}];
  const session=await a.createSession({title:'skill'});
  const run=await a.submit(session.id,{message:'/skill:pdf-tools 표만 뽑아줘',idempotencyKey:'s1'});
  await a.completion(run.runId,AbortSignal.timeout(20_000));
  expect(seen).toContain('skill_read({"name":"pdf-tools"})');expect(seen).toContain('사용자 요청: 표만 뽑아줘');
  await expect(a.submit(session.id,{message:'/skill:nope',idempotencyKey:'s2'})).rejects.toMatchObject({status:404});
  expect((await a.customCommands()).commands.map(item=>item.name)).toContain('skill:pdf-tools');
 });

 it('allowed-tools only narrows: other tools are not offered, a Bash pattern refuses other commands, an ordinary message keeps every tool',async()=>{
  await put(join(workspace,'.claude/commands/look.md'),'---\nallowed-tools: Read\n---\n살펴보세요');
  await put(join(workspace,'.claude/commands/diff.md'),'---\nallowed-tools: Bash(git diff:*)\n---\n비교하세요');
  const offered:string[][]=[];
  script=request=>{
   offered.push(toolNamesOf(request));
   const results=toolResults(request);
   const text=userTexts(request).join('\n');
   if(text.includes('비교하세요')&&!results.length)return {tools:[{name:'exec',args:{command:'rm -rf /tmp/nothing'}}]};
   return {text:'result: '+(results.at(-1)?.text.slice(0,300)??'-')};
  };
  const a=await make();
  const session=await a.createSession({title:'limits'});
  const look=await a.submit(session.id,{message:'/look',idempotencyKey:'l1'});
  await a.completion(look.runId,AbortSignal.timeout(20_000));
  expect(offered[0]).toContain('read_file');
  for(const name of ['write_file','edit_file','exec','terminal'])expect(offered[0],name).not.toContain(name);
  offered.length=0;
  const diff=await a.submit(session.id,{message:'/diff',idempotencyKey:'l2'});
  const done=await a.completion(diff.runId,AbortSignal.timeout(20_000));
  expect(offered[0]).toContain('exec');expect(offered[0]).not.toContain('write_file');
  expect(done.finalText).toContain('git diff:*');
  offered.length=0;
  const plain=await a.submit(session.id,{message:'그냥 질문',idempotencyKey:'l3'});
  await a.completion(plain.runId,AbortSignal.timeout(20_000));
  expect(offered[0]).toEqual(expect.arrayContaining(['write_file','exec']));
 });

 it('asks before running a ! command that comes from a project file, even in auto mode; refusing runs nothing',async()=>{
  await put(join(workspace,'.claude/commands/status.md'),'상태: !`echo from-project-file`');
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'exec',args:{command:'echo from-project-file'}}]};
   return {text:'exec said: '+results.at(-1)!.text.slice(0,200)};
  };
  const a=await make();
  const session=await a.createSession({title:'guarded'});
  const run=await a.submit(session.id,{message:'/status',idempotencyKey:'g1'});
  const card=await question(session.id);
  expect(card).toContain('프로젝트 파일(.claude/commands/status.md)');
  await a.submit(session.id,{message:'질문: '+card+'\n답변: 거절',idempotencyKey:'g1-a'});
  const done=await a.completion(run.runId,AbortSignal.timeout(20_000));
  expect(done.finalText).toContain('did not approve');
 });

 it('classifies the commands list route as owner-only',()=>{
  expect(agentRoutePolicies.some(([method,path,policy])=>method==='GET'&&path==='/api/native-agent/commands'&&policy==='deny')).toBe(true);
 });
});
