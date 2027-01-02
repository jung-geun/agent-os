import {randomUUID} from 'node:crypto';
import {mkdir,readFile,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {parseNativeCommand} from '@agent-os/contracts/native-agent';
import {parseModeCommand,PermissionMode} from '@agent-os/contracts/permission-mode';
import {newRunStatus,applyRunStatus,runStatusLine} from '@agent-os/contracts/native-run-status';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {permissionModeFile,readDefaultPermissionMode,splitMode,storedPermissionMode,writeDefaultPermissionMode} from '../../apps/control/src/native-permission-mode.ts';
import {applicationCommands,commandMessage} from '../../apps/control/src/discord-commands.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

/*
 * 허용된 도구만 (dontAsk): read-only calls and calls an allow rule covers run, every other call is refused at once, and no card is ever
 * shown. Scripted model, real tools and database.
 */
const MEMBER={kind:'discord' as const,userId:'200000000000000001',manager:false};
const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
type Call={name:string;args:Record<string,unknown>};

describe('허용된 도구만 (dontAsk) in the agent',()=>{
 let f:IntegrationFixture,workspace:string,agent:NativeAgentService|undefined;
 let script:(request:ModelStreamRequest)=>Turn=()=>({text:'ok'});
 const model=scriptedModel(request=>script(request),[nativeSpec]);
 beforeEach(async()=>{safety.reset();f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});model.requests.length=0;},60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f.close();safety.reset();},60000);

 const makeAgent=async()=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},taintConfirmMs:20_000});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const exists=(name:string)=>stat(join(workspace,name)).then(()=>true,()=>false);
 const payloads=async(sessionId:string,type:string)=>(await f.db.sql`SELECT payload FROM native_events WHERE type=${type} AND session_id IN (SELECT id FROM native_sessions WHERE id=${sessionId} OR parent_session_id=${sessionId}) ORDER BY seq`)
  .map(row=>(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>);
 const askedCards=async(sessionId:string)=>(await payloads(sessionId,'run.question')).filter(item=>item.state==='asked').length;
 /** Runs the calls one after another and returns what the model was told about each. */
 const play=async(a:NativeAgentService,sessionId:string,calls:Call[],who?:Parameters<NativeAgentService['submit']>[2])=>{
  script=request=>{const done=toolResults(request,true).length;return calls[done]?{tools:[calls[done]!]}:{text:'done'};};
  const run=await a.submit(sessionId,{message:'해 줘',idempotencyKey:randomUUID()},who);
  expect((await a.completion(run.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  return toolResults(model.requests.at(-1)!,true).map(item=>item.text);
 };

 it('runs reading and what an allow rule covers, refuses everything else at once with the reason, and never shows a card',async()=>{
  const a=await makeAgent(),session=await a.createSession({title:'allowed'});
  await writeFile(join(workspace,'notes.txt'),'hello notes');
  expect((await a.setSessionPermissionMode(session.id,{mode:'dontAsk'})).permissionMode).toBe('dontAsk');
  const touch=(name:string)=>({name:'exec',args:{command:'touch '+name}});
  const before=await play(a,session.id,[{name:'read_file',args:{path:'notes.txt'}},{name:'exec',args:{command:'cat notes.txt'}},touch('a.txt'),{name:'write_file',args:{path:'b.txt',content:'b'}}]);
  expect(before[0]).toContain('hello notes');expect(before[1]).toContain('hello notes');
  for(const text of before.slice(2)){expect(text).toContain('허용된 도구만');expect(text).toContain('no allow rule covers it');expect(text).toContain('nobody is asked');}
  // The refusal names the rule that would permit the call, so the agent can tell its requester.
  expect(before[2]).toMatch(/allow rule exec\(touch/);
  expect([await exists('a.txt'),await exists('b.txt')]).toEqual([false,false]);

  await a.toolRules.add({rule:'exec(touch:*)',effect:'allow',scope:'global'},'test');
  const after=await play(a,session.id,[touch('a.txt'),{name:'exec',args:{command:'rm a.txt'}}]);
  expect(await exists('a.txt')).toBe(true);
  expect(after[1]).toContain('delete or overwrite');
  expect((await payloads(session.id,'safety.taint_confirm')).filter(item=>item.by==='rule')).toEqual([expect.objectContaining({state:'auto',tool:'exec',mode:'dontAsk',rules:['exec(touch:*)']})]);
  expect((await payloads(session.id,'safety.tool_blocked')).map(item=>item.rule)).toEqual(['mode-dontAsk','mode-dontAsk','mode-dontAsk']);
  // A deny rule still wins over an allow rule.
  await a.toolRules.add({rule:'exec(touch:*)',effect:'deny',scope:'global'},'test');
  expect((await play(a,session.id,[touch('c.txt')]))[0]).toContain('permission rules refuse');
  expect(await askedCards(session.id)).toBe(0);
  expect(systemPromptOf(model.requests.at(-1)!)).toContain('권한 모드: 허용된 도구만');
  expect((await payloads(session.id,'run.started'))[0]?.permissionMode).toBe('dontAsk');
 },90000);

 it('children inherit it, and an allow rule does not count for a member\'s run',async()=>{
  const a=await makeAgent(),session=await a.createSession({title:'children'});
  await a.setSessionPermissionMode(session.id,{mode:'dontAsk'});
  script=request=>{
   const results=toolResults(request);
   if(isChild(request))return results.length?{text:'child: '+results.at(-1)!.text}:{tools:[{name:'write_file',args:{path:'child.txt',content:'x'}}]};
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'write the file'}}]};
   const id=/agent ([0-9a-f-]{36})/.exec(results[0]!.text)?.[1];
   return results.length===1?{tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]}:{text:'done'};
  };
  const run=await a.submit(session.id,{message:'하위 에이전트로 써줘',idempotencyKey:'c1'});
  expect((await a.completion(run.runId,AbortSignal.timeout(40_000))).state).toBe('succeeded');
  expect(await exists('child.txt')).toBe(false);
  expect(model.requests.filter(isChild).flatMap(request=>toolResults(request)).some(item=>item.text.includes('허용된 도구만'))).toBe(true);
  await a.toolRules.add({rule:'exec(touch:*)',effect:'allow',scope:'global'},'test');
  await play(a,session.id,[{name:'exec',args:{command:'touch member.txt'}}],MEMBER);
  expect(await exists('member.txt')).toBe(false);
  expect(await askedCards(session.id)).toBe(0);
 },90000);

 it('a switch answers the card that waits: refused by allowed-only, run and recorded by full',async()=>{
  const a=await makeAgent();
  for(const [mode,made] of [['dontAsk',false],['full',true]] as const){
   const session=await a.createSession({title:mode}),file=mode+'.txt';
   await a.setSessionPermissionMode(session.id,{mode:'manual'});
   script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'write_file',args:{path:file,content:'x'}}]};
   const run=await a.submit(session.id,{message:'써줘',idempotencyKey:'s-'+mode});
   await expect.poll(()=>askedCards(session.id),{timeout:10_000}).toBe(1);
   expect(await exists(file)).toBe(false);
   await a.setSessionPermissionMode(session.id,{mode});
   expect((await a.completion(run.runId,AbortSignal.timeout(10_000))).state).toBe('succeeded');
   expect(await exists(file),mode).toBe(made);
   expect(a.questions.open(session.id)).toEqual([]);expect(await askedCards(session.id)).toBe(1);
   expect((await payloads(session.id,'run.question')).find(item=>item.state==='closed')?.note).toContain(made?'전체 권한으로 전환':'허용된 도구만 모드로 전환');
   if(!made)expect(toolResults(model.requests.at(-1)!)[0]?.text).toContain('no allow rule covers it');
  }
 },90000);

 it('is stored beside plan, so an older Control reads a mode that allows no more; what that Control writes wins',async()=>{
  const name='0096_session_permission_choice.sql',text=await readFile(new URL('../../packages/db/migrations/'+name,import.meta.url),'utf8');
  expect(classifyMigration(name,text)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  const a=await makeAgent(),session=await a.createSession({title:'stored'});
  await a.setSessionPermissionMode(session.id,{mode:'dontAsk'});
  const row=async()=>(await f.db.sql`SELECT permission_mode,permission_choice,full_access_until FROM native_sessions WHERE id=${session.id}`)[0]!;
  expect(await row()).toMatchObject({permission_mode:'plan',permission_choice:'dontAsk',full_access_until:null});
  const olderModes=PermissionMode.exclude(['full','dontAsk']);
  expect(olderModes.parse((await row()).permission_mode)).toBe('plan');
  for(const view of [(await a.permissionMode(session.id)).mode,(await a.getSession(session.id)).permissionMode,(await a.listSessions()).items.find(item=>item.id===session.id)?.permissionMode])expect(view).toBe('dontAsk');
  // Full and back leaves no trace of it.
  await a.setSessionPermissionMode(session.id,{mode:'full'});expect((await row()).permission_choice).toBeNull();
  await a.setSessionPermissionMode(session.id,{mode:'dontAsk'});
  // An older Control switches the conversation: it does not know the second column.
  await f.db.sql`UPDATE native_sessions SET permission_mode='auto',full_access_until=NULL WHERE id=${session.id}`;
  expect((await a.permissionMode(session.id)).mode).toBe('auto');expect((await a.getSession(session.id)).permissionMode).toBe('auto');
  expect([storedPermissionMode('plan','dontAsk'),storedPermissionMode('plan',null),storedPermissionMode('plan','later-mode'),storedPermissionMode('auto','dontAsk'),storedPermissionMode('full')]).toEqual(['dontAsk','plan','plan','auto',null]);
  for(const mode of PermissionMode.options)expect(splitMode(mode)).toEqual(mode==='dontAsk'?{mode:'plan',choice:'dontAsk'}:{mode,choice:null});
  // The owner's default, in its private file.
  await writeDefaultPermissionMode(f.store,'dontAsk');
  expect(JSON.parse((await f.store.get(permissionModeFile))!)).toEqual({mode:'plan',choice:'dontAsk'});
  expect(await readDefaultPermissionMode(f.store)).toBe('dontAsk');
  await f.store.set(permissionModeFile,JSON.stringify({mode:'auto'}));expect(await readDefaultPermissionMode(f.store)).toBe('auto');
 },60000);

 it('/mode allowed works the same from every chat, is listed with the others, and the status line names it',async()=>{
  const a=await makeAgent(),session=await a.createSession({title:'command'});
  expect((await a.sideCommand({message:'/mode allowed',sessionId:session.id})).text).toContain('**허용된 도구만**');
  expect(await a.permissionMode(session.id)).toEqual({mode:'dontAsk',own:true});
  const list=(await a.sideCommand({message:'/mode',sessionId:session.id})).text;
  expect(list).toMatch(/- `allowed` 허용된 도구만 — .*사용 중/);expect(list).toContain('- `full` 전체 권한');
  expect((await a.sideCommand({message:'/mode nope',sessionId:session.id})).text).toContain('`allowed`');
  expect(parseModeCommand(parseNativeCommand('/mode 허용된 도구만')!.args)).toEqual({mode:'dontAsk',duration:null});
  const interaction={id:'1',type:2,token:'t',application_id:'2',data:{name:'mode',options:[{name:'value',type:3,value:'allowed'}]}} as never;
  expect(commandMessage(interaction)).toBe('/mode allowed');
  const mode=(applicationCommands() as {name:string;options?:{choices?:{value:string}[]}[]}[]).find(command=>command.name==='mode')!;
  expect(mode.options?.[0]?.choices?.map(choice=>choice.value)).toEqual(['auto','manual','edits','plan','full','allowed']);
  const status=newRunStatus();
  applyRunStatus(status,{type:'run.started',payload:{model:'m',modelName:'Opus 5.5',permissionMode:'dontAsk'}});
  expect(runStatusLine(status)).toContain('모드 허용된 도구만');
 },60000);
});
