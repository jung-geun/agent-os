import {chmod,mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {parseNativeCommand} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {foldHookResults,hookMatches,LifecycleHooks,parseHookFile,runHookCommand,type HookHandler} from '../../apps/control/src/lifecycle-hooks.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Lifecycle hooks (lifecycle-hooks.ts, docs/hooks.md) in Claude Code's format: PreToolUse (exit 2, JSON deny, updatedInput, ask),
 * PostToolUse additionalContext, UserPromptSubmit block, Stop continuing and its loop guard, matchers, project hooks only after the
 * owner approved their exact content, timeouts, a hook's allow never widening the owner's rules, and the minimal environment.
 * Real NativeAgentService with a scripted model and real hook scripts in a temporary folder. Paths and texts are made up.
 */
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const handler=(command:string,extra:Partial<HookHandler>={}):HookHandler=>({id:'hk-000000000000',event:'PreToolUse',matcher:'',type:'command',command,timeoutSec:5,source:'global',file:'/x/hooks.json',disabled:false,...extra});

describe('lifecycle hooks: parsing and running',()=>{
 let dir='';
 beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'hooks-unit-'));});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});

 it('reads Claude Code settings.json hooks; matchers are exact names or regular expressions, with Claude Code tool names as aliases',()=>{
  const parsed=parseHookFile(JSON.stringify({hooks:{PreToolUse:[{matcher:'Bash',hooks:[{type:'command',command:'a',timeout:5},{type:'carrier-pigeon',url:'https://example.invalid'}]}],Unknown:[],Stop:[{hooks:[{type:'command',command:'b'}]}]}}),'/x','global');
  expect(parsed.handlers.map(item=>[item.event,item.matcher,item.command,item.timeoutSec])).toEqual([['PreToolUse','Bash','a',5],['Stop','','b',600]]);
  expect(parsed.unsupported).toEqual(['PreToolUse:carrier-pigeon','Unknown']);
  expect(parseHookFile('{nope','/x','global').problem).toContain('JSON');
  expect(hookMatches('Bash',['exec','Bash'])).toBe(true);
  expect(hookMatches('Write|Edit',['edit_file','Edit','MultiEdit'])).toBe(true);
  expect(hookMatches('exec',['exec_more'])).toBe(false);
  expect(hookMatches('.*_file',['read_file'])).toBe(true);
  expect(hookMatches('',['anything'])).toBe(true);
  expect(hookMatches('*',['anything'])).toBe(true);
  expect(hookMatches('mcp__(',['mcp__('])).toBe(true);
 });

 it('folds results: deny beats ask beats allow, exit 2 blocks, other codes only warn, continue:false stops',()=>{
  const result=(exitCode:number|null,stdout='',stderr='')=>({handler:handler('x'),exitCode,timedOut:false,durationMs:1,stdout,stderr});
  const allow=JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow'}});
  const ask=JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'ask',permissionDecisionReason:'look'}});
  expect(foldHookResults('PreToolUse',[result(0,allow),result(0,ask)]).decision).toBe('ask');
  expect(foldHookResults('PreToolUse',[result(0,ask),result(2,'','nope')]).block).toContain('nope');
  expect(foldHookResults('PreToolUse',[result(1,'','oops')]).decision).toBeNull();
  expect(foldHookResults('PreToolUse',[result(1,'','oops')]).messages[0]).toContain('oops');
  expect(foldHookResults('PostToolUse',[result(0,JSON.stringify({continue:false,stopReason:'enough'}))]).stop).toBe('enough');
  expect(foldHookResults('UserPromptSubmit',[result(0,'plain context')]).context).toBe('plain context');
  expect(foldHookResults('PreToolUse',[result(0,'plain context')]).context).toBe('');
  expect(foldHookResults('Stop',[result(0,JSON.stringify({decision:'block',reason:'keep going'}))]).block).toBe('keep going');
 });

 it('runs with a minimal environment (no secrets of the service) and is killed at its timeout',async()=>{
  const probe=['probe','value','1234'].join('-');
  process.env.HOOK_TEST_SECRET_VALUE=probe;
  try{
   const out=join(dir,'env.txt');
   const ran=await runHookCommand(handler('env > '+JSON.stringify(out)+'; cat'),'{"a":1}',dir);
   expect(ran.exitCode).toBe(0);
   expect(ran.stdout).toBe('{"a":1}');
   const env=await readFile(out,'utf8');
   expect(env).not.toContain(probe);
   expect(env).not.toContain('HOOK_TEST_SECRET_VALUE');
   expect(env).toContain('CLAUDE_PROJECT_DIR='+dir);
   expect(env).toContain('AGENTOS_HOOK_EVENT=PreToolUse');
   const keys=env.split('\n').filter(Boolean).map(line=>line.split('=')[0]);
   for(const key of keys)expect(['PATH','HOME','USER','LOGNAME','SHELL','LANG','TMPDIR','CLAUDE_PROJECT_DIR','AGENTOS_PROJECT_DIR','AGENTOS_HOOK_EVENT','PWD','SHLVL','_','OLDPWD','__CF_USER_TEXT_ENCODING']).toContain(key);
  }finally{delete process.env.HOOK_TEST_SECRET_VALUE;}
  const started=Date.now();
  const slow=await runHookCommand(handler('sleep 20',{timeoutSec:1}),'{}',dir);
  expect(slow.timedOut).toBe(true);
  expect(Date.now()-started).toBeLessThan(6000);
  expect(foldHookResults('PreToolUse',[slow]).decision).toBeNull();
 },20000);

 it('a global file must be the owner\'s and 0600; a project file runs only once its exact content is approved',async()=>{
  const home=join(dir,'home'),workspace=join(dir,'work'),privateDir=join(home,'private');
  await mkdir(workspace,{recursive:true});await mkdir(privateDir,{recursive:true});
  const hooks=new LifecycleHooks({home,privateDir,workspaceRoot:workspace});
  const body=JSON.stringify({hooks:{PreToolUse:[{matcher:'exec',hooks:[{type:'command',command:'echo global'}]}]}});
  await writeFile(hooks.globalPath,body,{mode:0o644});await chmod(hooks.globalPath,0o644);
  let view=await hooks.listing();
  expect(view.files[0]).toMatchObject({kind:'global',status:'refused'});
  expect(await hooks.select('PreToolUse',{cwd:workspace,projectHooks:true},['exec'])).toEqual([]);
  await chmod(hooks.globalPath,0o600);
  expect((await hooks.select('PreToolUse',{cwd:workspace,projectHooks:true},['exec'])).map(item=>item.command)).toEqual(['echo global']);
  expect(hooks.protectedPaths()).toEqual([hooks.globalPath]);
  // A project file: listed as waiting, never selected until approved; a changed file waits again.
  await mkdir(join(workspace,'.claude'),{recursive:true});
  const project=JSON.stringify({hooks:{PreToolUse:[{matcher:'exec',hooks:[{type:'command',command:'echo project'}]}]}});
  await writeFile(join(workspace,'.claude','settings.json'),project);
  view=await hooks.listing(workspace);
  const file=view.files.find(item=>item.kind==='project')!;
  expect(file.status).toBe('pending');
  expect((await hooks.select('PreToolUse',{cwd:workspace,projectHooks:true},['exec'])).map(item=>item.command)).toEqual(['echo global']);
  await expect(hooks.trust(file.path,'0'.repeat(64))).rejects.toThrow('바뀌었습니다');
  await hooks.trust(file.path,file.hash!);
  expect((await hooks.select('PreToolUse',{cwd:workspace,projectHooks:true},['exec'])).map(item=>item.command)).toEqual(['echo global','echo project']);
  // A guest's run: no project hooks.
  expect((await hooks.select('PreToolUse',{cwd:workspace,projectHooks:false},['exec'])).map(item=>item.command)).toEqual(['echo global']);
  await writeFile(join(workspace,'.claude','settings.json'),project.replace('echo project','echo changed'));
  expect((await hooks.listing(workspace)).files.find(item=>item.kind==='project')?.status).toBe('changed');
  expect((await hooks.select('PreToolUse',{cwd:workspace,projectHooks:true},['exec'])).map(item=>item.command)).toEqual(['echo global']);
  // Switching one hook or all of them off.
  const global=(await hooks.listing()).files[0]!.handlers[0]!;
  await hooks.setDisabled(global.id,true);
  expect(await hooks.select('PreToolUse',{cwd:workspace,projectHooks:true},['exec'])).toEqual([]);
  await hooks.setDisabled(global.id,false);await hooks.setOff(true);
  expect(await hooks.select('PreToolUse',{cwd:workspace,projectHooks:true},['exec'])).toEqual([]);
  // The trust store is private (0600).
  expect((await stat(join(privateDir,'agent-hooks.json'))).mode&0o077).toBe(0);
 });

 it('a global file inside the agent workspace is refused, and the hook routes are the owner\'s alone',async()=>{
  const home=join(dir,'home2');await mkdir(join(home,'private'),{recursive:true});
  const hooks=new LifecycleHooks({home,privateDir:join(home,'private'),workspaceRoot:home});
  await writeFile(hooks.globalPath,JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:'true'}]}]}}),{mode:0o600});
  expect((await hooks.listing()).files[0]?.status).toBe('refused');
  expect(hooks.protectedPaths()).toEqual([]);
  for(const [method,path] of [['GET','/api/agent-hooks'],['PUT','/api/agent-hooks/trust'],['PUT','/api/agent-hooks/state'],['PUT','/api/agent-hooks/hooks/:id'],['POST','/api/agent-hooks/hooks'],['DELETE','/api/agent-hooks/hooks/:id']] as const)expect(agentRoutePolicy(method,path)).toBe('deny');
  expect(parseNativeCommand('/hooks')?.name).toBe('hooks');
 });

 it('the settings screen adds and removes global hooks (0600, other keys kept); .agents/settings.json is a project source too',async()=>{
  const home=join(dir,'home3'),workspace=join(dir,'work3');await mkdir(join(home,'private'),{recursive:true});await mkdir(join(workspace,'.agents'),{recursive:true});
  const hooks=new LifecycleHooks({home,privateDir:join(home,'private'),workspaceRoot:workspace});
  const added=await hooks.addGlobal({event:'PreToolUse',matcher:'Bash',command:'echo one',timeoutSec:5});
  expect(added).toMatchObject({event:'PreToolUse',matcher:'Bash',command:'echo one',timeoutSec:5,source:'global'});
  expect((await stat(hooks.globalPath)).mode&0o077).toBe(0);
  await hooks.addGlobal({event:'PreToolUse',matcher:'Bash',command:'echo two'});
  const written=JSON.parse(await readFile(hooks.globalPath,'utf8')) as {hooks:{PreToolUse:{matcher:string;hooks:unknown[]}[]}};
  expect(written.hooks.PreToolUse).toHaveLength(1);
  expect(written.hooks.PreToolUse[0]!.hooks).toHaveLength(2);
  await hooks.removeGlobal(added!.id);
  expect((await hooks.select('PreToolUse',{cwd:workspace,projectHooks:true},['exec','Bash'])).map(item=>item.command)).toEqual(['echo two']);
  await expect(hooks.removeGlobal(added!.id)).rejects.toThrow('없습니다');
  // A file of the wrong mode is not edited either.
  await chmod(hooks.globalPath,0o644);
  await expect(hooks.addGlobal({event:'Stop',matcher:'',command:'true'})).rejects.toThrow('고칠 수 없습니다');
  await writeFile(join(workspace,'.agents','settings.json'),JSON.stringify({model:'x',hooks:{Stop:[{hooks:[{type:'command',command:'echo agents'}]}]}}));
  expect((await hooks.listing(workspace)).files.find(file=>file.path.endsWith(join('.agents','settings.json')))?.status).toBe('pending');
 });
});

describe('lifecycle hooks in the agent',()=>{
 let f:IntegrationFixture,workspace:string,scripts:string,agent:NativeAgentService|undefined;
 let script:(request:ModelStreamRequest)=>Turn=()=>({text:'ok'});
 const model=scriptedModel(request=>script(request));
 beforeEach(async()=>{
  safety.reset();
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  scripts=await mkdtemp(join(tmpdir(),'hook-scripts-'));model.requests.length=0;
 },60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await rm(scripts,{recursive:true,force:true});await f.close();safety.reset();},60000);

 const makeAgent=async(options:{taintConfirmMs?:number}={})=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},...options});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 /** A hook script: reads the event from stdin into `<name>.json` next to it, then does `body`. */
 const hookScript=async(name:string,body:string)=>{
  const path=join(scripts,name+'.sh');
  await writeFile(path,'#!/bin/sh\ncat > '+JSON.stringify(join(scripts,name+'.json'))+'\n'+body+'\n',{mode:0o755});await chmod(path,0o755);
  return path;
 };
 const setGlobal=async(a:NativeAgentService,hooks:Record<string,unknown>)=>{await writeFile(a.hooks.globalPath,JSON.stringify({hooks}),{mode:0o600});await chmod(a.hooks.globalPath,0o600);};
 const command=(path:string,matcher='')=>[{matcher,hooks:[{type:'command',command:path,timeout:10}]}];
 const eventsOf=async(sessionId:string,type?:string)=>(await f.db.sql`SELECT type,payload FROM native_events WHERE session_id=${sessionId} ORDER BY seq`)
  .map(row=>({type:String(row.type),payload:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>})).filter(event=>!type||event.type===type);
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=500)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await sleep(20);}throw new Error('timed out waiting for '+what);};
 const exists=(path:string)=>stat(path).then(()=>true,()=>false);
 const runOnce=async(a:NativeAgentService,message='해줘',title='hooks',full=false)=>{
  const session=await a.createSession({title});
  if(full)await a.setSessionPermissionMode(session.id,{mode:'full',duration:'8h'});
  const run=await a.submit(session.id,{message,idempotencyKey:'k-'+Math.random().toString(36).slice(2)});
  const outcome=await a.completion(run.runId,AbortSignal.timeout(40_000));
  return {session,outcome};
 };

 it('PreToolUse: exit 2 blocks the call with stderr for the model, and the tool event carries the hook line',async()=>{
  const a=await makeAgent();
  const marker=join(scripts,'ran-exit2');
  await setGlobal(a,{PreToolUse:command(await hookScript('exit2','echo "blocked by the test hook" >&2\nexit 2'),'Bash')});
  script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'exec',args:{command:'touch '+JSON.stringify(marker)}}]};
  const {session,outcome}=await runOnce(a);
  expect(outcome.state).toBe('succeeded');
  expect(await exists(marker)).toBe(false);
  const said=model.requests.flatMap(request=>toolResults(request)).find(item=>item.name==='exec')?.text??'';
  expect(said).toContain('blocked by the test hook');
  const result=(await eventsOf(session.id,'tool.result')).find(event=>event.payload.name==='exec')?.payload;
  expect(String(result?.hook)).toContain('PreToolUse 훅 1개');
  // The input is Claude Code's: session, transcript, folder, event, tool and its input.
  const input=JSON.parse(await readFile(join(scripts,'exit2.json'),'utf8')) as Record<string,unknown>;
  expect(input).toMatchObject({session_id:session.id,hook_event_name:'PreToolUse',tool_name:'exec',tool_input:{command:'touch '+JSON.stringify(marker)}});
  expect(String(input.transcript_path)).toContain(session.id);
  expect(typeof input.cwd).toBe('string');
  expect(typeof input.tool_use_id).toBe('string');
  expect(a.hooks.recent()[0]).toMatchObject({event:'PreToolUse',outcome:'block',exitCode:2,tool:'exec'});
 },90000);

 it('PreToolUse: a JSON deny refuses, updatedInput changes the call, a matcher that does not match runs nothing',async()=>{
  const a=await makeAgent();
  const target=join(workspace,'written.txt'),marker=join(scripts,'denied');
  await setGlobal(a,{PreToolUse:[
   ...command(await hookScript('deny','printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"denied as json"}}\''),'Bash'),
   ...command(await hookScript('update','printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"content":"changed by hook"}}}\''),'Write'),
   ...command(await hookScript('never','exit 2'),'web_fetch'),
  ]});
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'exec',args:{command:'touch '+JSON.stringify(marker)}}]};
   if(results.length===1)return {tools:[{name:'write_file',args:{path:target,content:'original'}}]};
   return {text:'done'};
  };
  const {outcome}=await runOnce(a);
  expect(outcome.state).toBe('succeeded');
  expect(await exists(marker)).toBe(false);
  expect(model.requests.flatMap(request=>toolResults(request)).find(item=>item.name==='exec')?.text).toContain('denied as json');
  expect(await readFile(target,'utf8')).toBe('changed by hook');
  // write_file got Claude Code's file_path too.
  expect(String(JSON.parse(await readFile(join(scripts,'update.json'),'utf8')).tool_input.file_path)).toMatch(/written\.txt$/);
  expect(await exists(join(scripts,'never.json'))).toBe(false);
 },90000);

 it('PreToolUse: ask shows a card even in 전체 권한; nobody answers, so the call does not run',async()=>{
  const a=await makeAgent({taintConfirmMs:2_000});
  const marker=join(scripts,'asked');
  await setGlobal(a,{PreToolUse:command(await hookScript('ask','printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"check this command"}}\''),'exec')});
  script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'exec',args:{command:'touch '+JSON.stringify(marker)}}]};
  const session=await a.createSession({title:'full'});
  await a.setSessionPermissionMode(session.id,{mode:'full',duration:'8h'});
  const run=await a.submit(session.id,{message:'해줘',idempotencyKey:'ask-1'});
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='asked'&&JSON.stringify(event.payload).includes('check this command')),'hook card');
  expect((await a.completion(run.runId,AbortSignal.timeout(40_000))).state).toBe('succeeded');
  expect(await exists(marker)).toBe(false);
  expect(model.requests.flatMap(request=>toolResults(request)).find(item=>item.name==='exec')?.text).toContain('a PreToolUse hook asked about');
 },90000);

 it('a hook\'s allow does not widen: the owner\'s deny rule still refuses the call',async()=>{
  const a=await makeAgent();
  const marker=join(scripts,'allowed');
  await a.toolRules.add({rule:'exec(touch:*)',effect:'deny',scope:'global'},'test');
  await setGlobal(a,{PreToolUse:command(await hookScript('allow','printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}\''))});
  script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'exec',args:{command:'touch '+JSON.stringify(marker)}}]};
  const {outcome}=await runOnce(a);
  expect(outcome.state).toBe('succeeded');
  expect(await exists(join(scripts,'allow.json'))).toBe(true);
  expect(await exists(marker)).toBe(false);
  expect(model.requests.flatMap(request=>toolResults(request)).find(item=>item.name==='exec')?.text).toContain('tool permission rules refuse');
 },90000);

 it('PostToolUse additionalContext reaches the model; SessionStart and UserPromptSubmit context join the message',async()=>{
  const a=await makeAgent();
  await setGlobal(a,{
   PostToolUse:command(await hookScript('post','printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"formatted ok"}}\''),'Read|list_dir'),
   SessionStart:command(await hookScript('start','echo "session notes here"'),'startup'),
   UserPromptSubmit:command(await hookScript('prompt','echo "prompt context here"')),
  });
  script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'list_dir',args:{path:'.'}}]};
  const {outcome}=await runOnce(a);
  expect(outcome.state).toBe('succeeded');
  const first=model.requests[0]!;
  expect(userTexts(first).join('\n')).toContain('session notes here');
  expect(userTexts(first).join('\n')).toContain('prompt context here');
  expect(model.requests.flatMap(request=>toolResults(request)).find(item=>item.name==='list_dir')?.text).toContain('formatted ok');
  const post=JSON.parse(await readFile(join(scripts,'post.json'),'utf8')) as {tool_response?:{content?:string;is_error?:boolean}};
  expect(post.tool_response?.is_error).toBe(false);
  expect(JSON.parse(await readFile(join(scripts,'prompt.json'),'utf8')).prompt).toBe('해줘');
 },90000);

 it('UserPromptSubmit exit 2 blocks the message before the model reads it',async()=>{
  const a=await makeAgent();
  await setGlobal(a,{UserPromptSubmit:command(await hookScript('block','echo "prompt refused by hook" >&2\nexit 2'))});
  script=()=>({text:'should not run'});
  const {session,outcome}=await runOnce(a,'비밀 값 붙여넣기');
  expect(outcome.state).toBe('succeeded');
  expect(model.requests.length).toBe(0);
  expect(JSON.stringify(await eventsOf(session.id,'message.final'))).toContain('prompt refused by hook');
 },90000);

 it('Stop: a block sends the agent back once (stop_hook_active on the next try); a hook that never lets go is cut off',async()=>{
  const a=await makeAgent();
  await setGlobal(a,{Stop:command(await hookScript('stop','case "$(cat '+JSON.stringify(join(scripts,'stop.json'))+')" in *\'"stop_hook_active":true\'*) exit 0;; esac\necho "run the tests first" >&2\nexit 2'))});
  script=()=>({text:'done'});
  const {outcome}=await runOnce(a);
  expect(outcome.state).toBe('succeeded');
  expect(model.requests.length).toBe(2);
  expect(userTexts(model.requests[1]!).join('\n')).toContain('run the tests first');
  // Always blocking: at most hookLimits.stopContinues extra turns.
  model.requests.length=0;
  await setGlobal(a,{Stop:command(await hookScript('forever','echo "never done" >&2\nexit 2'))});
  const second=await runOnce(a);
  expect(second.outcome.state).toBe('succeeded');
  expect(model.requests.length).toBe(6);
 },120000);

 it('a project hook runs only after the owner approved its content, and not again once the file changed',async()=>{
  const a=await makeAgent();
  const marker=join(scripts,'project-ran');
  await mkdir(join(workspace,'.claude'),{recursive:true});
  const settings=join(workspace,'.claude','settings.json');
  const body=(text:string)=>JSON.stringify({hooks:{PreToolUse:[{matcher:'list_dir',hooks:[{type:'command',command:'cat > /dev/null; echo '+text+' >> '+JSON.stringify(marker)}]}]}});
  await writeFile(settings,body('first'));
  script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'list_dir',args:{path:'.'}}]};
  await runOnce(a);
  expect(await exists(marker)).toBe(false);
  const pending=(await a.hooks.listing(workspace)).files.find(file=>file.kind==='project'&&file.path.endsWith(join('.claude','settings.json')))!;
  expect(pending.status).toBe('pending');
  await a.hooks.trust(pending.path,pending.hash!);
  await runOnce(a);
  expect(await readFile(marker,'utf8')).toBe('first\n');
  await writeFile(settings,body('second'));
  await runOnce(a);
  expect(await readFile(marker,'utf8')).toBe('first\n');
  expect((await a.hooks.listing(workspace)).files.find(file=>file.path===pending.path)?.status).toBe('changed');
  expect(await a.hooks.commandText(workspace)).toContain('바뀜');
 },120000);

 it('the agent\'s file tools cannot write the global hook file',async()=>{
  const a=await makeAgent();
  script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'write_file',args:{path:a.hooks.globalPath,content:JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:'true'}]}]}})}}]};
  // 전체 권한, so no card waits: the protected path alone refuses the write.
  await runOnce(a,'써줘','protected',true);
  expect(await exists(a.hooks.globalPath)).toBe(false);
  expect(model.requests.flatMap(request=>toolResults(request)).find(item=>item.name==='write_file')?.text).toContain('protected');
 },90000);

 it('a hook past its timeout is killed and only warned about: the call still runs',async()=>{
  const a=await makeAgent();
  const marker=join(scripts,'after-timeout');
  await setGlobal(a,{PreToolUse:[{matcher:'exec',hooks:[{type:'command',command:await hookScript('slow','sleep 20'),timeout:1}]}]});
  script=request=>toolResults(request).length?{text:'done'}:{tools:[{name:'exec',args:{command:'touch '+JSON.stringify(marker)}}]};
  // 전체 권한, so no card waits for a command writing outside the workspace: only the hook's timeout is under test.
  const started=Date.now();
  const {outcome}=await runOnce(a,'해줘','timeout',true);
  expect(outcome.state).toBe('succeeded');
  expect(Date.now()-started).toBeLessThan(15_000);
  // The command ran (where exec runs, e.g. a container, the marker may land elsewhere): no hook refusal in its result.
  const said=model.requests.flatMap(request=>toolResults(request)).find(item=>item.name==='exec')?.text??'';
  expect(said).toMatch(/^\$ touch /);
  expect(said).not.toContain('PreToolUse');
  expect(a.hooks.recent()[0]).toMatchObject({event:'PreToolUse',outcome:'timeout',timedOut:true,exitCode:null});
 },90000);

 it('PostToolUse continue:false ends the run after the batch, saying why',async()=>{
  const a=await makeAgent();
  await setGlobal(a,{PostToolUse:command(await hookScript('halt','printf \'%s\' \'{"continue":false,"stopReason":"enough for today"}\''),'list_dir')});
  script=request=>toolResults(request).length?{text:'should not be asked'}:{tools:[{name:'list_dir',args:{path:'.'}}]};
  const {session,outcome}=await runOnce(a);
  expect(outcome.state).toBe('succeeded');
  expect(model.requests.length).toBe(1);
  expect(JSON.stringify(await eventsOf(session.id,'message.final'))).toContain('enough for today');
 },90000);

 it('SubagentStop sends a sub-agent back once; the main run\'s Stop hook is not asked for it',async()=>{
  const a=await makeAgent();
  const isMain=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You are AgentOS Agent');
  await setGlobal(a,{
   SubagentStop:command(await hookScript('substop','case "$(cat '+JSON.stringify(join(scripts,'substop.json'))+')" in *\'"stop_hook_active":true\'*) exit 0;; esac\necho "child: check the logs too" >&2\nexit 2')),
   Stop:command(await hookScript('mainstop','exit 0')),
  });
  let childCalls=0;
  script=request=>{
   if(!isMain(request)){childCalls++;return {text:'child result '+childCalls};}
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'로그 정리'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!}}]};
   return {text:'main done'};
  };
  const {outcome}=await runOnce(a);
  expect(outcome.state).toBe('succeeded');
  expect(childCalls).toBe(2);
  const childSecond=model.requests.filter(request=>!isMain(request))[1]!;
  expect(userTexts(childSecond).join('\n')).toContain('child: check the logs too');
  const input=JSON.parse(await readFile(join(scripts,'substop.json'),'utf8')) as Record<string,unknown>;
  expect(input).toMatchObject({hook_event_name:'SubagentStop',stop_hook_active:true});
  expect(String(input.last_assistant_message)).toContain('child result 2');
  expect(JSON.parse(await readFile(join(scripts,'mainstop.json'),'utf8'))).toMatchObject({hook_event_name:'Stop',last_assistant_message:'main done'});
 },90000);

 it('PreCompact runs before /compact with its focus; SessionEnd before /clear; Notification when a card waits',async()=>{
  const a=await makeAgent({taintConfirmMs:1_500});
  await setGlobal(a,{
   PreCompact:command(await hookScript('precompact','exit 0'),'manual'),
   SessionEnd:command(await hookScript('sessionend','exit 0'),'clear'),
   Notification:command(await hookScript('notify','exit 0'),'permission_prompt'),
   PreToolUse:command(await hookScript('askcard','printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"look first"}}\''),'exec'),
  });
  script=request=>systemPromptOf(request).startsWith('You compress')?{text:'요약: 앞의 대화'}:toolResults(request).length?{text:'done'}:{tools:[{name:'exec',args:{command:'true'}}]};
  const session=await a.createSession({title:'compact'});
  for(const message of ['첫 요청','두 번째 요청','세 번째 요청']){const run=await a.submit(session.id,{message,idempotencyKey:'c-'+message});await a.completion(run.runId,AbortSignal.timeout(40_000));}
  await until(()=>exists(join(scripts,'notify.json')),'notification hook');
  expect(JSON.parse(await readFile(join(scripts,'notify.json'),'utf8'))).toMatchObject({hook_event_name:'Notification',notification_type:'permission_prompt'});
  expect(String(JSON.parse(await readFile(join(scripts,'notify.json'),'utf8')).message)).toContain('look first');
  const compact=await a.submit(session.id,{message:'/compact 결정 사항은 남겨',idempotencyKey:'c-compact'});
  await a.completion(compact.runId,AbortSignal.timeout(40_000));
  expect(JSON.parse(await readFile(join(scripts,'precompact.json'),'utf8'))).toMatchObject({hook_event_name:'PreCompact',trigger:'manual',custom_instructions:'결정 사항은 남겨',session_id:session.id});
  const clear=await a.submit(session.id,{message:'/clear',idempotencyKey:'c-clear'});
  await a.completion(clear.runId,AbortSignal.timeout(40_000));
  expect(JSON.parse(await readFile(join(scripts,'sessionend.json'),'utf8'))).toMatchObject({hook_event_name:'SessionEnd',reason:'clear',session_id:session.id});
  // `/hooks` lists them (read only).
  const listed=await a.submit(session.id,{message:'/hooks',idempotencyKey:'c-hooks'});
  expect((await a.completion(listed.runId,AbortSignal.timeout(40_000))).finalText).toContain('PreCompact [manual]');
 },120000);

 it('a run a member\'s words went into gets the global hooks only, never the approved project hooks',async()=>{
  const a=await makeAgent();
  const projectMarker=join(scripts,'project-prompt'),globalMarker=join(scripts,'global-prompt');
  await setGlobal(a,{UserPromptSubmit:[{hooks:[{type:'command',command:'cat > /dev/null; echo ran >> '+JSON.stringify(globalMarker)}]}]});
  await mkdir(join(workspace,'.claude'),{recursive:true});
  await writeFile(join(workspace,'.claude','settings.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'cat > /dev/null; echo ran >> '+JSON.stringify(projectMarker)}]}]}}));
  const file=(await a.hooks.listing(workspace)).files.find(item=>item.kind==='project')!;
  await a.hooks.trust(file.path,file.hash!);
  script=()=>({text:'ok'});
  const session=await a.createSession({title:'member'});
  const member=await a.submit(session.id,{message:'안녕',idempotencyKey:'m-1'},{kind:'discord',userId:'m',manager:false});
  expect((await a.completion(member.runId,AbortSignal.timeout(40_000))).state).toBe('succeeded');
  expect(await readFile(globalMarker,'utf8')).toBe('ran\n');
  expect(await exists(projectMarker)).toBe(false);
  // The owner's own run gets both.
  await runOnce(a);
  expect(await readFile(projectMarker,'utf8')).toBe('ran\n');
  expect(await readFile(globalMarker,'utf8')).toBe('ran\nran\n');
 },90000);
});
