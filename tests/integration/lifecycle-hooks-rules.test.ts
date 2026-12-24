import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {hookConditionMatches,hookSubcommands} from '../../apps/control/src/hook-conditions.ts';
import {hookTimeout} from '../../apps/control/src/hook-config.ts';
import {readAsyncOutput,readHookText} from '../../apps/control/src/hook-output.ts';
import {foldHookResults,hookLimits,hookMatches,LifecycleHooks,parseHookFile,runHookCommand,type HookEvent,type HookHandler} from '../../apps/control/src/lifecycle-hooks.ts';

/*
 * The rules of Claude Code's hooks reference as AgentOS applies them (docs/hooks.md §7): matchers, `if`, the exit code and JSON table,
 * onFailure, limits, exec form, dedupe, disableAllHooks, what an older approval covers, and background hooks. No agent runs here.
 */
const handler=(command:string,extra:Partial<HookHandler>={}):HookHandler=>({id:'hk-000000000000',event:'PreToolUse',matcher:'',type:'command',command,timeoutSec:5,source:'global',file:'/x/hooks.json',disabled:false,...extra});
const ended=(exitCode:number|null,stdout='',stderr='',extra:Partial<HookHandler>={},more:{timedOut?:boolean;error?:string}={})=>({handler:handler('check.sh',extra),exitCode,timedOut:false,durationMs:1,stdout,stderr,...more});
const said=(event:string,fields:Record<string,unknown>,top:Record<string,unknown>={})=>JSON.stringify({...top,hookSpecificOutput:{hookEventName:event,...fields}});
const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};

describe('hook matchers and if',()=>{
 it('exact lists, unanchored regular expressions, and the narrower set of StopFailure',()=>{
  for(const pattern of ['Edit|Write','Edit, Write','Edit , Write'])expect([hookMatches(pattern,['Write']),hookMatches(pattern,['NotebookEdit'])]).toEqual([true,false]);
  expect(hookMatches('Edit.*',['NotebookEdit'])).toBe(true);
  expect(hookMatches('^Edit$',['NotebookEdit'])).toBe(false);
  expect(hookMatches('mcp__memory',['mcp__memory__create'])).toBe(false);
  expect(hookMatches('mcp__memory__.*',['mcp__memory__create'])).toBe(true);
  expect(hookMatches('code-reviewer',['code-reviewer-2'])).toBe(false);
  expect(hookMatches('rate_limit|server_error',['server_error'],'StopFailure')).toBe(true);
  // A comma is not a separator there: the whole is a regular expression, which matches neither name.
  expect(hookMatches('rate_limit, server_error',['server_error'],'StopFailure')).toBe(false);
 });
 const bash=(condition:string,command:string)=>hookConditionMatches(condition,{names:['exec','Bash'],input:{command},cwd:'/w',root:'/w'});
 it('the Bash table of the reference, row by row',()=>{
  expect(bash('Bash(git *)','FOO=bar git push')).toBe(true);
  expect(bash('Bash(git *)','npm test && git push')).toBe(true);
  expect(bash('Bash(rm *)','echo $(rm -rf /)')).toBe(true);
  expect(bash('Bash(rm *)','echo $(date)')).toBe(false);
  expect(bash('Bash(git push *)','echo $(date)')).toBe(true);
 });
 it('more Bash forms: quotes, backticks, subshells, keywords, $VAR, and what cannot be split runs the hook',()=>{
  expect(bash('Bash(rm *)','echo "a `rm -rf x` b"')).toBe(true);
  expect(bash('Bash(rm *)',"echo 'rm -rf x; rm y'")).toBe(false);
  expect(bash('Bash(rm *)','(cd /tmp; rm x)')).toBe(true);
  expect(bash('Bash(rm *)','if true; then rm x; fi')).toBe(true);
  expect(bash('Bash(rm *)','A="1 2" B=3 rm x')).toBe(true);
  expect(bash('Bash(rm *)','rm')).toBe(true);
  expect(bash('Bash(rm *)','rmdir x')).toBe(false);
  expect(bash('Bash(npm test)','npm test')).toBe(true);
  expect(bash('Bash(npm test)','npm test -- x')).toBe(false);
  expect(bash('Bash(git push *)','git $SUB origin')).toBe(true);
  expect(bash('Bash(rm *)','ls 2>&1 | tee x')).toBe(false);
  expect(bash('Bash(rm *)','echo "unterminated')).toBe(true);
  expect(bash('Bash(rm *)','cat <<X\nhi\nX')).toBe(true);
  expect(bash('Write(*)','rm x')).toBe(false);
  expect(bash('exec(git:*)','git status')).toBe(true);
  expect(hookSubcommands('a && b; c | d &')).toEqual(['a','b','c','d']);
 });
 it('path patterns are read from the working folder; dir/** is that folder alone',()=>{
  const edit=(pattern:string,path:string)=>hookConditionMatches('Edit('+pattern+')',{names:['edit_file','Edit'],input:{path},cwd:'/w/app',root:'/w'});
  expect(edit('*.ts','src/a.ts')).toBe(true);
  expect(edit('*.ts','src/a.tsx')).toBe(false);
  expect(edit('src/**','src/x/a.ts')).toBe(true);
  expect(edit('src/**','lib/src/a.ts')).toBe(false);
  expect(edit('**/src/**','lib/src/a.ts')).toBe(true);
  expect(edit('/app/src/*','src/a.ts')).toBe(true);
  expect(edit('//etc/**','/etc/hosts')).toBe(true);
  expect(edit('src/**','../other/src/a.ts')).toBe(false);
  const fetched=(url:string)=>hookConditionMatches('WebFetch(domain:example.com)',{names:['web_fetch','WebFetch'],input:{url},cwd:'/',root:'/'});
  expect([fetched('https://example.com/a'),fetched('https://example.org/a')]).toEqual([true,false]);
 });
});

describe('hook output',()=>{
 it('the exit code table: valid JSON, broken JSON and plain text at exit 0, 2 and others',()=>{
  const deny=said('PreToolUse',{permissionDecision:'deny',permissionDecisionReason:'json says no'}),allow=said('PreToolUse',{permissionDecision:'allow'});
  const fold=(code:number,out:string,err='')=>foldHookResults('PreToolUse',[ended(code,out,err)]);
  expect(fold(0,deny).block).toBe('json says no');
  expect(fold(2,deny,'stderr says no').block).toBe('json says no');
  expect(fold(2,allow,'stderr says no').block).toBe('stderr says no');
  // Another code with valid JSON: the fields alone decide.
  expect(fold(1,deny).decision).toBe('deny');
  expect(fold(1,allow).messages).toEqual([]);
  // Broken or wrong JSON is an error, not a decision; at exit 2 stderr is the reason.
  expect(fold(0,'{"hookSpecificOutput":}').block).toBeNull();
  expect(fold(0,'{"hookSpecificOutput":}').messages[0]).toContain('JSON');
  expect(fold(0,'{"continue":"no"}').messages[0]).toContain('continue');
  expect(fold(0,said('PostToolUse',{permissionDecision:'deny'})).decision).toBeNull();
  expect(fold(2,'{"continue":"no"}','reason').block).toBe('reason');
  expect(fold(0,'hello').decision).toBeNull();
  expect(fold(1,'hello','oops').messages[0]).toContain('oops');
  // An answer without hookEventName still counts (docs/hooks.md §7.4), and defer is no decision.
  expect(fold(0,JSON.stringify({hookSpecificOutput:{permissionDecision:'deny'}})).decision).toBe('deny');
  expect(fold(0,said('PreToolUse',{permissionDecision:'defer',updatedInput:{a:1}}))).toMatchObject({decision:null,updatedInput:null});
 });
 it('JSON lines are plain text unless one of them is an output object',()=>{
  expect(readHookText('UserPromptSubmit','{"a":1}\n{"b":2}').kind).toBe('plain');
  expect(readHookText('UserPromptSubmit','{"a":1}\n{"decision":"block"}').kind).toBe('invalid');
  expect(readHookText('UserPromptSubmit','[1]').kind).toBe('plain');
  expect(readHookText('UserPromptSubmit','note\n{"decision":"block"}').kind).toBe('plain');
  expect(readAsyncOutput('building…\n'+said('PostToolUse',{additionalContext:'done'})+'\nbye')).toEqual({context:'done',message:''});
  expect(readAsyncOutput(JSON.stringify({systemMessage:5}))).toEqual({context:'',message:''});
 });
 it('onFailure block: a failed hook does what exit 2 does, except for the events it cannot help',()=>{
  const block={onFailure:'block' as const};
  expect(foldHookResults('PreToolUse',[ended(1,'','boom',block)]).block).toContain('failed; blocking because onFailure is "block"');
  expect(foldHookResults('PreToolUse',[ended(1,said('PreToolUse',{permissionDecision:'allow'}),'',block)]).decision).toBe('deny');
  expect(foldHookResults('PreToolUse',[ended(null,'','',block,{timedOut:true})]).block).toContain('timed out');
  expect(foldHookResults('UserPromptSubmit',[ended(0,'{"decision":"nope"}','',block)]).block).toContain('decision');
  expect(foldHookResults('PreToolUse',[ended(null,'','',{},{error:'ENOENT'})]).block).toBeNull();
  expect(foldHookResults('PreToolUse',[ended(0,'plain text','',block)]).block).toBeNull();
  expect(foldHookResults('Stop',[ended(1,'','boom',{...block,event:'Stop'})]).block).toBeNull();
  // A missing script is no verdict for Stop, whatever its exit code; anywhere else 2 blocks.
  expect(foldHookResults('Stop',[ended(2,'','sh: x.sh: No such file or directory')]).block).toBeNull();
  expect(foldHookResults('UserPromptSubmit',[ended(2,'','sh: x.sh: No such file or directory')]).block).toContain('No such file');
 });
 it('each long text is measured alone; updatedToolOutput, systemMessage and additionalContext are read',()=>{
  const long='x'.repeat(hookLimits.contextChars+1);
  const two=foldHookResults('PostToolUse',[ended(0,said('PostToolUse',{additionalContext:'a'.repeat(9000)})),ended(0,said('PostToolUse',{additionalContext:'b'.repeat(9000)}))]);
  expect(two.context.length).toBe(18_002);
  expect(foldHookResults('UserPromptSubmit',[ended(0,long)]).context.length).toBeLessThanOrEqual(hookLimits.contextChars);
  const post=foldHookResults('PostToolUse',[ended(0,said('PostToolUse',{updatedToolOutput:{stdout:'[redacted]',stderr:'',interrupted:false}},{systemMessage:'masked'}))]);
  expect(post).toMatchObject({output:'[redacted]',notices:['masked'],block:null});
  expect(foldHookResults('Stop',[ended(2,JSON.stringify({continue:false,stopReason:'enough'}),'go on')])).toMatchObject({stop:'enough'});
 });
});

describe('hook configuration and running',()=>{
 let dir='';
 beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'hooks-rules-'));});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 const setup=async(name:string)=>{
  const home=join(dir,name),workspace=join(dir,name+'-work');
  await mkdir(join(home,'private'),{recursive:true});await mkdir(join(workspace,'.claude'),{recursive:true});
  const hooks=new LifecycleHooks({home,privateDir:join(home,'private'),workspaceRoot:workspace});
  const global=async(data:unknown)=>{await writeFile(hooks.globalPath,JSON.stringify(data),{mode:0o600});await chmod(hooks.globalPath,0o600);};
  const project=async(data:unknown)=>{await writeFile(join(workspace,'.claude','settings.json'),JSON.stringify(data));};
  const file=async()=>(await hooks.listing(workspace)).files.find(item=>item.kind==='project')!;
  return {hooks,workspace,global,project,file,at:{cwd:workspace,projectHooks:true},context:{sessionId:'s1',transcriptPath:'/t.json',cwd:workspace,projectHooks:true}};
 };

 it('timeouts: the documented defaults, never above the upper bound',()=>{
  const times:[HookEvent,number|undefined,number][]=[['PreToolUse',undefined,600],['UserPromptSubmit',undefined,30],['SessionEnd',undefined,1.5],['SessionEnd',300,60],['PreToolUse',9999,600],['PreToolUse',7,7]];
  for(const [event,raw,want] of times)expect(hookTimeout(event,'command',raw)).toBe(want);
  expect(hookTimeout('PreToolUse','prompt',undefined)).toBe(30);
  expect(hookTimeout('PreToolUse','agent',undefined)).toBe(60);
 });
 it('exec form runs without a shell and fills in ${CLAUDE_PROJECT_DIR}; a missing program is a start failure',async()=>{
  const ran=await runHookCommand(handler('/bin/echo',{args:['${CLAUDE_PROJECT_DIR}/a b','$HOME; rm x']}),'{}',dir,undefined,'/project');
  expect(ran.stdout).toBe('/project/a b $HOME; rm x\n');
  const missing=await runHookCommand(handler('no-such-program-here',{args:[]}),'{}',dir);
  expect(missing).toMatchObject({exitCode:null});
  expect(foldHookResults('PreToolUse',[{...missing,handler:handler('no-such-program-here',{args:[],onFailure:'block'})}]).block).toContain('blocking');
  // A folder that is gone: the hook runs where the conversation works.
  const moved=await runHookCommand(handler('pwd'),'{}',join(dir,'gone'),undefined,dir);
  expect(moved.exitCode).toBe(0);
  expect(moved.stdout.trim().endsWith(dir.split('/').at(-1)!)).toBe(true);
 });
 it('what cannot run is listed, not guessed: unreadable if, unknown shell, args that are no strings',()=>{
  const hooks=[{type:'command',command:'a',if:'Bash(git *) && x'},{type:'command',command:'a',shell:'powershell'},{type:'command',command:'a',args:[1]},{type:'command',command:'a',shell:'bash',async:true,statusMessage:'checking'}];
  const parsed=parseHookFile(JSON.stringify({hooks:{PreToolUse:[{hooks}]}}),'/x','global');
  expect(parsed.unsupported).toHaveLength(3);
  expect(parsed.handlers).toMatchObject([{background:'async',statusMessage:'checking'}]);
 });
 it('if filters handlers of tool events and silences them on others; the same handler in two files runs once',async()=>{
  const {hooks,global,project,file,at}=await setup('dedupe');
  const one={type:'command',command:'echo guard',if:'Bash(rm *)'};
  await global({hooks:{PreToolUse:[{matcher:'Bash',hooks:[one,{type:'command',command:'echo guard'}]}],Stop:[{hooks:[one]}]}});
  await project({hooks:{PreToolUse:[{matcher:'Bash',hooks:[one]}]}});
  const view=await file();await hooks.trust(view.path,view.hash!);
  const pick=(command:string)=>hooks.select('PreToolUse',at,['exec','Bash'],{names:['exec','Bash'],input:{command}});
  expect((await pick('rm x')).map(item=>[item.source,item.condition??''])).toEqual([['global','Bash(rm *)'],['global','']]);
  expect(await pick('ls')).toHaveLength(1);
  expect(await hooks.select('Stop',at,null)).toEqual([]);
 });
 it('disableAllHooks: the global file stops everything, an approved project file its own hooks only',async()=>{
  const {hooks,global,project,file,at}=await setup('disable');
  const hook=(command:string)=>({Stop:[{hooks:[{type:'command',command}]}]});
  await global({hooks:hook('echo global')});
  await project({hooks:hook('echo project'),disableAllHooks:true});
  const names=async()=>(await hooks.select('Stop',at,null)).map(item=>item.command);
  expect(await names()).toEqual(['echo global']);
  const view=await file();await hooks.trust(view.path,view.hash!);
  expect(await names()).toEqual(['echo global']);
  await project({hooks:hook('echo project'),disableAllHooks:false});
  const next=await file();await hooks.trust(next.path,next.hash!);
  expect(await names()).toEqual(['echo global','echo project']);
  await global({hooks:hook('echo global'),disableAllHooks:true});
  expect(await names()).toEqual([]);
  expect(await hooks.commandText(at.cwd)).toContain('disableAllHooks');
 });
 it('an approval from before 0.1.52 covers plain command hooks only; new fields wait for a new one',async()=>{
  const {hooks,project,file,at}=await setup('approval');
  const store=join(dir,'approval','private','agent-hooks.json');
  const old=async()=>{const view=await file();await writeFile(store,JSON.stringify({trusted:{[view.path]:view.hash},disabled:[],off:false}));return file();};
  await project({hooks:{Stop:[{hooks:[{type:'command',command:'a',timeout:5}]}]}});
  expect((await old()).status).toBe('active');
  await project({hooks:{Stop:[{hooks:[{type:'command',command:'a',args:['b']}]}]}});
  const waiting=await old();
  expect(waiting).toMatchObject({status:'pending',extended:true});
  expect(waiting.problem).toContain('다시 승인');
  expect(await hooks.select('Stop',at,null)).toEqual([]);
  expect((await hooks.trust(waiting.path,waiting.hash!)).status).toBe('active');
  // Older versions still find their own keys in the store.
  expect(JSON.parse(await readFile(store,'utf8'))).toMatchObject({trusted:{[waiting.path]:waiting.hash},disabled:[],off:false});
 });
 it('a hook an earlier version switched off stays off once it has new fields to read, and can be switched on',async()=>{
  const {hooks,global}=await setup('prior');
  await global({hooks:{Stop:[{hooks:[{type:'command',command:'a'}]}]}});
  await hooks.setDisabled((await hooks.listing()).files[0]!.handlers[0]!.id,true);
  await global({hooks:{Stop:[{hooks:[{type:'command',command:'a',onFailure:'continue'}]}]}});
  const now=(await hooks.listing()).files[0]!.handlers[0]!;
  expect(now.disabled).toBe(true);
  await hooks.setDisabled(now.id,false);
  expect((await hooks.listing()).files[0]!.handlers[0]!.disabled).toBe(false);
 });
 it('a long context goes to a file the agent can read, with its beginning in the message',async()=>{
  const {hooks,global,context}=await setup('long');
  await global({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:"head -c 12000 /dev/zero | tr '\\0' y"}]}]}});
  let saved='';
  const outcome=await hooks.run('UserPromptSubmit',{...context,save:async text=>{saved=text;return '/kept/output.txt';}},{prompt:'x'});
  expect(saved).toHaveLength(12000);
  expect(outcome.context).toContain('/kept/output.txt');
  expect(outcome.context.length).toBeLessThan(2200);
 });
 it('background hooks: do not hold the event, speak at the next request, wake at exit 2 a bounded number of times, end with the conversation',async()=>{
  const {hooks,global,context}=await setup('background');
  const post=(command:string,extra:Record<string,unknown>)=>global({hooks:{PostToolUse:[{hooks:[{type:'command',command,...extra}]}]}});
  await post("sleep 1; echo '"+said('PostToolUse',{additionalContext:'tests pass'})+"'",{async:true});
  const first=await hooks.run('PostToolUse',context,{});
  expect(hooks.recent()).toEqual([]);
  expect(first).toMatchObject({ran:0,block:null});
  await until(()=>hooks.recent().length===1,'the background hook');
  expect(hooks.takeLater('s1')).toEqual(['tests pass']);
  expect(hooks.takeLater('s1')).toEqual([]);
  // asyncRewake: exit 2 wakes; after the limit it waits for the next request instead.
  const woken:string[]=[];
  await post('echo "tests failed" >&2; exit 2',{asyncRewake:true});
  for(let index=1;index<=hookLimits.rewakes+1;index++){await hooks.run('PostToolUse',{...context,wake:async text=>{woken.push(text);}},{});await until(()=>hooks.recent(200).length===1+index,'wake '+index);}
  await until(()=>woken.length===hookLimits.rewakes,'the wakes');
  expect(woken[0]).toContain('tests failed');
  expect(hooks.takeLater('s1')).toHaveLength(1);
  // At most asyncPerSession at once; the end of the conversation ends them.
  await post('sleep 30',{async:true});
  for(let index=0;index<hookLimits.asyncPerSession+1;index++)await hooks.run('PostToolUse',context,{});
  expect((await hooks.listing()).background).toBe(hookLimits.asyncPerSession);
  expect(hooks.recent(1)[0]).toMatchObject({outcome:'error',background:true});
  hooks.endSession('s1');
  await until(async()=>(await hooks.listing()).background===0,'the end of the background hooks');
  expect(hooks.recent(4).every(item=>item.outcome==='cancelled')).toBe(true);
 },30000);
 it('a program the hook leaves running with its output does not hold the hook until its timeout',async()=>{
  const started=Date.now(),ran=await runHookCommand(handler('sleep 25 & echo kept',{timeoutSec:60}),'{}',dir);
  expect(ran).toMatchObject({exitCode:0,timedOut:false,stdout:'kept\n'});
  expect(Date.now()-started).toBeLessThan(20_000);
 },30000);
 it('known secrets are hidden in the records and in the line of the tool event',async()=>{
  const {hooks,global,context}=await setup('mask'),value=['made','up','value','77'].join('-');
  hooks.mask=text=>text.replaceAll(value,'[hidden]');
  await global({hooks:{PreToolUse:[{hooks:[{type:'command',command:'echo '+value+' >&2; exit 2'}]}]}});
  const outcome=await hooks.run('PreToolUse',context,{},{match:['exec'],tool:'exec'});
  expect(outcome.line).toContain('[hidden]');
  expect(JSON.stringify(hooks.recent())+outcome.line+await hooks.commandText(context.cwd)).not.toContain(value);
 });
});
