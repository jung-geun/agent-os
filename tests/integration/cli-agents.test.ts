import {chmod,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {CliAgentList,CliAgentSettings,CliAgentTestResult,cliAgentDefinitions} from '@agent-os/contracts/cli-agents';
import {appendEvent} from '@agent-os/db';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {CliAgentService,findCliBinary,parseCliOutput,probeCliAgent,registerCliAgentRoutes,runCliAgent} from '../../apps/control/src/cli-agents.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

/*
 * CLI-run agents against FAKE `agy` / `muse` shell scripts on a temporary PATH (the real CLIs are not installed here). The fakes
 * follow the documented headless shapes: agy `-p … --output-format stream-json` NDJSON events, muse `exec --json --prompt-file`.
 * State is passed through marker files next to the script, since the CLI gets a minimal environment.
 */

const fakeAgy=`#!/bin/sh
d="\${0%/*}"
case "$1" in
 --version) echo "agy 1.9.0-fake"; exit 0;;
 login) [ "$2" = '--status' ] || exit 2; if [ -f "$d/logged-out" ]; then echo "Error: not signed in; run 'agy login' to sign in" >&2; exit 1; fi; echo 'Signed in as test@example.invalid'; exit 0;;
 usage) echo 'Error: authentication required' >&2; exit 1;;
esac
/usr/bin/env > "$d/env.txt"
pwd > "$d/cwd.txt"
printf '%s\\n' "$@" > "$d/args.txt"
mode=ok; [ -f "$d/mode" ] && mode=$(/bin/cat "$d/mode")
case "$mode" in
 ok) printf '%s\\n' '{"event":"init","conversation_id":"c-1","init":{"cwd":"x","tools":["run_command"],"permission_mode":"request-review"}}' \\
  '{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":1,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls"},"output":"a.txt"}}}' \\
  '{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"fake answer"}}' \\
  '{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"fake answer\\n","duration_seconds":1,"num_turns":1,"usage":{"total_tokens":42}}}';;
 sleep) /bin/sleep 30 & echo $! > "$d/grandchild.pid"; /bin/sleep 30;;
 flood) /usr/bin/yes 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';;
 fail) printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"model exploded"}}'; exit 1;;
esac
`;
const fakeMuse=`#!/bin/sh
d="\${0%/*}"
case "$1" in
 --version) echo "muse 0.4.2 (fake)"; exit 0;;
 auth) echo "error: unrecognized subcommand 'auth'" >&2; exit 2;;
 exec) ;;
 *) echo "usage: muse exec" >&2; exit 2;;
esac
/usr/bin/env > "$d/env.txt"
pwd > "$d/cwd.txt"
printf '%s\\n' "$@" > "$d/args.txt"
pf=""; prev=""; for a in "$@"; do if [ "$prev" = "--prompt-file" ]; then pf="$a"; fi; prev="$a"; done
/bin/cat "$pf" > "$d/prompt.txt"
printf '%s\\n' '{"type":"session.started","session_id":"s-9"}' '{"type":"message.delta","delta":"muse "}' '{"type":"tool.end","name":"shell","output":"ok"}' '{"type":"turn.completed","result":"muse answer","usage":{"total_tokens":7}}'
`;

const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
const until=async(check:()=>boolean|Promise<boolean>,ms=8000)=>{for(const end=Date.now()+ms;Date.now()<end;await new Promise(done=>setTimeout(done,50)))if(await check())return true;return check();};
const defaults=CliAgentSettings.parse({});

let root='',bin='',home='',work='';
async function setup(){
 root=await realpath(await mkdtemp(join(tmpdir(),'cli-agents-')));bin=join(root,'bin');home=join(root,'home');work=join(root,'work');
 await Promise.all([mkdir(bin),mkdir(home),mkdir(work)]);
 await writeFile(join(bin,'agy'),fakeAgy);await writeFile(join(bin,'muse'),fakeMuse);
 await chmod(join(bin,'agy'),0o755);await chmod(join(bin,'muse'),0o755);
}
/** The definitions without the system install directories, so a real CLI installed on the machine never answers a test. */
const agy={...cliAgentDefinitions.antigravity,searchDirs:['~/.local/bin']},muse={...cliAgentDefinitions['muse-code'],searchDirs:['~/.local/bin']};
const env=()=>({pathEnv:bin,home});

describe('CLI agents: detection',()=>{
 beforeEach(setup);
 afterEach(async()=>{await rm(root,{recursive:true,force:true});});

 it('finds the binary on PATH or in the vendor install directory, and reports a missing one as not installed',async()=>{
  expect(await findCliBinary(agy,defaults,env())).toBe(join(bin,'agy'));
  // Not on PATH: the installer's ~/.local/bin is searched.
  await mkdir(join(home,'.local','bin'),{recursive:true});await writeFile(join(home,'.local','bin','agy'),fakeAgy);await chmod(join(home,'.local','bin','agy'),0o755);
  expect(await findCliBinary(agy,defaults,{pathEnv:work,home})).toBe(join(home,'.local','bin','agy'));
  // A configured path wins; a wrong one is not silently replaced.
  expect(await findCliBinary(agy,{binaryPath:join(bin,'agy')},{pathEnv:work,home})).toBe(join(bin,'agy'));
  expect(await findCliBinary(agy,{binaryPath:join(work,'nope')},env())).toBeNull();
  const missing=await probeCliAgent(agy,defaults,{pathEnv:work,home:work});
  expect(missing).toEqual({installed:false,binaryPath:null,version:null,login:'not-installed',loginDetail:null});
  await expect(runCliAgent(agy,defaults,{prompt:'hi',cwd:work},{pathEnv:work,home:work})).rejects.toThrow(/설치되어 있지 않습니다/);
 });

 it('reads the version and the login state through the CLI\'s own commands',async()=>{
  const status=await probeCliAgent(agy,defaults,env());
  expect(status).toMatchObject({installed:true,binaryPath:join(bin,'agy'),version:'agy 1.9.0-fake',login:'logged-in'});
  expect(status.loginDetail).toBe('Signed in as test@example.invalid');
  await writeFile(join(bin,'logged-out'),'');
  expect(await probeCliAgent(agy,defaults,env())).toMatchObject({installed:true,login:'logged-out'});
  expect((await probeCliAgent(agy,defaults,env())).loginDetail).toMatch(/not signed in/);
  // Muse Code documents no status command: a usage error is "unknown", never "logged in".
  const museStatus=await probeCliAgent(muse,defaults,env());
  expect(museStatus).toMatchObject({installed:true,version:'muse 0.4.2 (fake)',login:'unknown'});
  expect(museStatus.loginDetail).toMatch(/종료 코드 2/);
 });
});

describe('CLI agents: headless runs',()=>{
 const secret='AGENTOS_TEST_SECRET';
 beforeEach(async()=>{await setup();process.env[secret]='s3cret-value';process.env.GEMINI_API_KEY='gemini-key-from-env';});
 afterEach(async()=>{delete process.env[secret];delete process.env.GEMINI_API_KEY;await rm(root,{recursive:true,force:true});});

 it('runs agy -p with stream-json in the given directory and returns its answer, tools and usage',async()=>{
  const progress:unknown[]=[];
  const result=await runCliAgent(agy,defaults,{prompt:'list the files',cwd:work,model:'gemini-4-hydrogen-medium',onProgress:item=>progress.push(item)},env());
  expect(result).toMatchObject({ok:true,exitCode:0,timedOut:false,truncated:false,cancelled:false,text:'fake answer\n',error:null,totalTokens:42,conversationId:'c-1'});
  expect((await readFile(join(bin,'args.txt'),'utf8')).trim().split('\n')).toEqual(['-p','list the files','--output-format','stream-json','--model','gemini-4-hydrogen-medium']);
  expect((await readFile(join(bin,'cwd.txt'),'utf8')).trim()).toBe(work);
  expect(progress).toEqual([{kind:'tool',tool:{name:'run_command',input:{CommandLine:'ls'},output:'a.txt',isError:false}},{kind:'text',text:'fake answer'}]);
 });

 it('gives the CLI a minimal environment: no Control secrets, only its own documented API-key variable',async()=>{
  await runCliAgent(agy,defaults,{prompt:'x',cwd:work},env());
  const agyEnv=await readFile(join(bin,'env.txt'),'utf8');
  expect(agyEnv).not.toContain('s3cret-value');
  expect(agyEnv).toContain('GEMINI_API_KEY=gemini-key-from-env');
  expect(agyEnv).toContain('HOME='+home);
  expect(agyEnv).toContain('TERM=dumb');
  expect(agyEnv).toMatch(new RegExp('^PATH='+bin.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'m'));
  await runCliAgent(muse,defaults,{prompt:'x',cwd:work},env());
  const museEnv=await readFile(join(bin,'env.txt'),'utf8');
  expect(museEnv).not.toContain('s3cret-value');
  expect(museEnv).not.toContain('GEMINI_API_KEY');
 });

 it('runs muse exec --json with the prompt in a private file and reads its JSONL',async()=>{
  const result=await runCliAgent(muse,defaults,{prompt:'--looks-like-a-flag but is a task',cwd:work},env());
  expect(result).toMatchObject({ok:true,text:'muse answer',totalTokens:7,conversationId:'s-9'});
  const args=(await readFile(join(bin,'args.txt'),'utf8')).trim().split('\n');
  expect(args.slice(0,4)).toEqual(['exec','--json','--workspace',work]);
  expect(args[4]).toBe('--prompt-file');
  expect(await readFile(join(bin,'prompt.txt'),'utf8')).toBe('--looks-like-a-flag but is a task');
  // The prompt file is gone after the run.
  await expect(readFile(args[5]!,'utf8')).rejects.toThrow();
 });

 it('reports a failed run with the CLI\'s own error',async()=>{
  await writeFile(join(bin,'mode'),'fail');
  const result=await runCliAgent(agy,defaults,{prompt:'x',cwd:work},env());
  expect(result).toMatchObject({ok:false,exitCode:1,error:'model exploded'});
 });

 it('stops a run at its time limit, with everything it started',async()=>{
  await writeFile(join(bin,'mode'),'sleep');
  const started=Date.now();
  const result=await runCliAgent(agy,defaults,{prompt:'x',cwd:work,timeoutMs:600},env());
  expect(result).toMatchObject({ok:false,timedOut:true});
  expect(result.error).toMatch(/시간 한도/);
  expect(Date.now()-started).toBeLessThan(6000);
  const grandchild=Number((await readFile(join(bin,'grandchild.pid'),'utf8')).trim());
  expect(await until(()=>!alive(grandchild))).toBe(true);
 });

 it('stops a run whose output passes the cap and keeps no more than the cap',async()=>{
  await writeFile(join(bin,'mode'),'flood');
  const settings=CliAgentSettings.parse({maxOutputBytes:4096,runArgs:['-p','{prompt}']});
  const result=await runCliAgent({...agy,output:'text'},settings,{prompt:'x',cwd:work},env());
  expect(result).toMatchObject({ok:false,truncated:true});
  expect(result.text.length).toBeLessThanOrEqual(4096);
  expect(result.error).toMatch(/한도를 넘어/);
 });

 it('stops on abort and says it was cancelled',async()=>{
  await writeFile(join(bin,'mode'),'sleep');
  const controller=new AbortController();setTimeout(()=>controller.abort(),300);
  const result=await runCliAgent(agy,defaults,{prompt:'x',cwd:work,signal:controller.signal},env());
  expect(result).toMatchObject({ok:false,cancelled:true});
 });

 it('falls back to plain text when the output has no recognisable events',()=>{
  expect(parseCliOutput('jsonl','just text\n').text).toBe('just text');
  expect(parseCliOutput('agy-json','{"conversation_id":"x","status":"SUCCESS","response":"hello","usage":{"total_tokens":3}}')).toMatchObject({text:'hello',failed:false,totalTokens:3});
  expect(parseCliOutput('jsonl','{"role":"assistant","content":[{"type":"text","text":"from message"}]}').text).toBe('from message');
  const interim={type:'assistant',message:{role:'assistant',model:'interim-model',content:[{type:'text',text:'First thought'}]}};
  const final={type:'result',result:'Actual answer',usage:{input_tokens:10,output_tokens:5}};
  const lines=(...events:unknown[])=>events.map(event=>JSON.stringify(event)).join('\n');
  expect(parseCliOutput('jsonl',lines(interim,final)).reportedReply).toEqual({tokens:{input:10,output:5}});
  expect(parseCliOutput('jsonl',lines(interim,{...final,model:'served-model',reasoning_effort:'medium'})).reportedReply).toEqual({model:'served-model',effort:'medium',tokens:{input:10,output:5}});
  expect(parseCliOutput('jsonl',lines(interim,{...final,result:'First thought'})).reportedReply).toEqual({model:'interim-model',tokens:{input:10,output:5}});
  expect(parseCliOutput('jsonl',lines(interim,{type:'assistant',message:{role:'assistant',content:[{type:'text',text:'Actual answer'}]}})).reportedReply).toBeUndefined();
 });
});

const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 if(kind==='delegated')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};

describe('CLI agents: owner routes',()=>{
 let app:FastifyInstance,store:PrivateStore;
 beforeEach(async()=>{
  await setup();store=new PrivateStore(join(root,'private'));await store.initialize();
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):error instanceof ZodError?reply.code(422).send({error:{code:'invalid_input'}}):reply.code(500).send({message:String(error)}));
  registerCliAgentRoutes(app,{service:new CliAgentService(store,env()),auth});await app.ready();
 });
 afterEach(async()=>{await app.close();await rm(root,{recursive:true,force:true});});

 it('are classified deny and refuse agents and delegated owners',async()=>{
  const registered:string[]=[];
  const probe=Fastify();probe.addHook('onRoute',route=>{for(const method of [route.method].flat())if(method!=='HEAD')registered.push(method+' '+route.url);});
  registerCliAgentRoutes(probe,{service:new CliAgentService(store,env()),auth});await probe.ready();await probe.close();
  expect(registered.sort()).toEqual(['GET /api/native-agent/cli-agents','GET /api/native-agent/cli-agents/:id/job','POST /api/native-agent/cli-agents/:id/install','POST /api/native-agent/cli-agents/:id/job/cancel','POST /api/native-agent/cli-agents/:id/latest','POST /api/native-agent/cli-agents/:id/test','POST /api/native-agent/cli-agents/:id/update','PUT /api/native-agent/cli-agents/:id']);
  for(const route of registered){const [method,url]=route.split(' ');expect(agentRoutePolicy(method!,url!),route).toBe('deny');}
  for(const whoIs of ['agent','delegated'])expect((await app.inject({method:'GET',url:'/api/native-agent/cli-agents',headers:{'x-who':whoIs}})).statusCode).toBe(403);
  expect((await app.inject({method:'GET',url:'/api/native-agent/cli-agents'})).statusCode).toBe(401);
 });

 it('shows both agents with install and login guides, keeps settings and runs the connection test',async()=>{
  const listed=CliAgentList.parse((await app.inject({method:'GET',url:'/api/native-agent/cli-agents?refresh=1',headers:{'x-who':'owner'}})).json());
  expect(listed.items.map(item=>[item.id,item.installed,item.login])).toEqual([['antigravity',true,'logged-in'],['muse-code',true,'unknown']]);
  expect(listed.items[0]).toMatchObject({usable:true,install:{command:'curl -fsSL https://antigravity.google/cli/install.sh | bash'},statusConfirmed:true,loginGuide:{command:'agy login'}});
  const saved=await app.inject({method:'PUT',url:'/api/native-agent/cli-agents/antigravity',headers:{'x-who':'owner'},payload:{model:'gemini-4-neon-low',timeoutMs:60_000}});
  expect(saved.statusCode).toBe(200);
  expect(saved.json().settings).toMatchObject({model:'gemini-4-neon-low',timeoutMs:60_000,binaryPath:null});
  expect((await app.inject({method:'PUT',url:'/api/native-agent/cli-agents/antigravity',headers:{'x-who':'owner'},payload:{runArgs:['--no-prompt']}})).statusCode).toBe(422);
  expect((await app.inject({method:'PUT',url:'/api/native-agent/cli-agents/other',headers:{'x-who':'owner'},payload:{}})).statusCode).toBe(422);
  const tested=CliAgentTestResult.parse((await app.inject({method:'POST',url:'/api/native-agent/cli-agents/antigravity/test',headers:{'x-who':'owner'},payload:{}})).json());
  expect(tested).toMatchObject({ok:true,run:{text:'fake answer\n'}});
  expect((await readFile(join(bin,'args.txt'),'utf8'))).toContain('gemini-4-neon-low');
  // Signed out: the test stops before running and says to sign in in the terminal.
  await writeFile(join(bin,'logged-out'),'');
  const signedOut=CliAgentTestResult.parse((await app.inject({method:'POST',url:'/api/native-agent/cli-agents/antigravity/test',headers:{'x-who':'owner'},payload:{}})).json());
  expect(signedOut).toMatchObject({ok:false,run:null});
  expect(signedOut.message).toContain('터미널에서 직접 agy');
 });
});

describe('spawn_agent engine routing',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{await setup();f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();await rm(root,{recursive:true,force:true});},60000);
 const isChild=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>systemPromptOf(request).includes('agent started by AgentOS Agent');
 async function make(decide:Parameters<typeof scriptedModel>[0],restrictToWorkspace=false,wire=true){
  const model=scriptedModel(decide);
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace});
  if(wire)service.cliAgents=new CliAgentService(f.store,env());
  return {service,model};
 }
 const parent=(engine:string,extra:Record<string,unknown>={})=>(request:Parameters<Parameters<typeof scriptedModel>[0]>[0]):Turn=>{
  const results=toolResults(request);
  if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',task:'list the files',engine,cwd:workspace,...extra}}]};
  const spawned=results.find(item=>item.name==='spawn_agent')!;
  const id=/agent ([0-9a-f-]{36})/.exec(spawned.text)?.[1];
  if(id&&!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]};
  return {text:(results.find(item=>item.name==='wait_agent')??spawned).text};
 };

 it('hands a child with engine "antigravity" to the CLI and returns its answer like any child',async()=>{
  const {service,model}=await make(parent('antigravity'));
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'CLI로 맡겨',idempotencyKey:'cli-1'});
  const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  expect(result.state).toBe('succeeded');
  expect(result.finalText).toContain('fake answer');
  const detail=await service.detail(session.id);
  const child=detail.runs.find(run=>run.parentRunId===accepted.runId)!;
  expect(child).toMatchObject({state:'succeeded',model:'Google Antigravity CLI',totalTokens:42});
  expect(child.finalText).toBe('fake answer\n');
  // The CLI ran in the resolved working directory; the native model was never asked to do the child's work.
  expect((await readFile(join(bin,'cwd.txt'),'utf8')).trim()).toBe(await realpath(workspace));
  expect(model.requests.some(isChild)).toBe(false);
  const childEvents=detail.events.filter(event=>event.runId===child.id).map(event=>event.type+(event.type==='tool.start'?':'+String(event.payload.name):''));
  expect(childEvents).toEqual(expect.arrayContaining(['run.started','tool.start:antigravity.run_command','message.final','run.finished']));
 },40_000);

 it('gives the CLI the model the call names, the setting of the owner otherwise, and refuses a name that could be a flag',async()=>{
  const ask=async(extra:Record<string,unknown>,model:string|null=null,requester?:NativeRequester)=>{
   const {service}=await make(parent('antigravity',extra));
   if(model)await (service.cliAgents as CliAgentService).updateSettings('antigravity',{model});
   const session=await service.createSession({}),accepted=await service.submit(session.id,{message:'맡겨',idempotencyKey:'cli-model'},requester);
   const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
   return {result,child:(await service.detail(session.id)).runs.find(run=>run.parentRunId===accepted.runId),args:(await readFile(join(bin,'args.txt'),'utf8').catch(()=>'')).trimEnd().split('\n')};
  };
  const refused=await ask({model:'--dangerously-skip-permissions'});
  expect(refused.result.finalText).toContain('CLI 모델 이름');expect(refused.child).toBeFalsy();
  // Nothing named: no model argument, so never the Neon orchestrator by itself.
  expect((await ask({})).args).not.toContain('--model');
  const named=await ask({model:'gemini-pro-orchestrator-neon'});
  expect(named.args.slice(-2)).toEqual(['--model','gemini-pro-orchestrator-neon']);expect(named.args).not.toContain('--dangerously-skip-permissions');
  expect(named.child).toMatchObject({state:'succeeded',model:'Google Antigravity CLI · gemini-pro-orchestrator-neon'});
  // Which model of the owner's account is used is not a member's to choose.
  const member=await ask({model:'gemini-pro-orchestrator-neon'},null,{kind:'discord',userId:'someone',manager:false});
  expect(member.result.finalText).toContain('소유자·관리자의 실행에서만');expect(member.child).toBeFalsy();
  expect((await ask({},'gemini-3.5-pro')).args.slice(-2)).toEqual(['--model','gemini-3.5-pro']);
 },60_000);

 it('keeps native children native, and refuses a CLI engine to a workspace-restricted agent or without the runner',async()=>{
  const {service}=await make(parent('antigravity'),true);
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'CLI로 맡겨',idempotencyKey:'cli-2'});
  const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  expect(result.finalText).toMatch(/작업 공간으로 제한된 에이전트는 CLI 에이전트를 쓸 수 없습니다/);
  const unwired=await make(parent('muse-code'),false,false);
  const other=await unwired.service.createSession({});
  const second=await unwired.service.submit(other.id,{message:'CLI로 맡겨',idempotencyKey:'cli-3'});
  expect((await unwired.service.completion(second.runId,AbortSignal.timeout(20_000))).finalText).toMatch(/CLI 에이전트를 이 설치에서 쓸 수 없습니다/);
  const native=await make(request=>isChild(request)?{text:'native child'}:parent('native')(request));
  const third=await native.service.createSession({});
  const run=await native.service.submit(third.id,{message:'나눠',idempotencyKey:'cli-4'});
  expect((await native.service.completion(run.runId,AbortSignal.timeout(20_000))).finalText).toContain('native child');
 },60_000);
});
