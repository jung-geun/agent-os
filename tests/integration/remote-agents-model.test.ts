import {test} from 'vitest';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {AppError,type Principal} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {RemoteAgentService} from '../../apps/control/src/remote-agents.ts';
import type {RemoteHost,RemoteResult,RemoteRun,RemoteShell} from '../../apps/control/src/remote-agents-ssh.ts';
import {remoteAgentTool} from '../../apps/control/src/remote-agents-tool.ts';
import {classifyConnection,kindSupport,modelStepScript,modelSteps,resolveTarget,scrubSecrets,type LocalModelConnection,type ModelTarget,type RemoteModelSource} from '../../apps/control/src/remote-agents-models.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {geminiThinking} from '../../apps/control/src/remote-agents-models.ts';
import {modelCommand,readKeyFile} from '../../scripts/agentos-cli/model-connect.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';

/*
 * "모델 연결" plans (remote-agents-models.ts): an API-key connection of this Mac → a remote OpenClaw / Hermes / AgentOS.
 *  - plan creation accepts API keys and refuses subscriptions, imported logins and providers a kind cannot take;
 *  - the preview shows every command with a placeholder; the key is read only after approval and goes ONLY to the key step's stdin
 *    (a fake key is searched in every script, argv, log line, audit event, stored state and response);
 *  - the per-kind scripts run for real under /bin/sh against fake `hermes` / `openclaw` / `agentos` commands in a temporary HOME
 *    (0600 files, other .env lines kept, temp files removed, no key in any argv);
 *  - the remote_agent tool's connect_model follows the proposal rules; `agentos model add` and ModelConnectionService.remoteApiKey.
 */

const run=(file:string,args:string[],options:{env:NodeJS.ProcessEnv;input?:string})=>new Promise<{code:number;out:string}>(resolve=>{
 const child=execFile(file,args,{env:options.env,timeout:60_000},(error,stdout,stderr)=>resolve({code:error?Number((error as {code?:unknown}).code??1):0,out:String(stdout)+String(stderr)}));
 child.stdin?.end(options.input??'');
});
const owner:Principal={id:'owner-1',kind:'owner',permissions:[],prefixes:[]};
const ok=(output:string,code:number|null=0):RemoteResult=>({code,output,truncated:false,timedOut:false,aborted:false});
const code=(value:string)=>(error:unknown)=>{assert.ok(error instanceof AppError,String(error));assert.equal(error.code,value,error.message);return true;};
const host:RemoteHost={id:randomUUID(),alias:'test-vm',label:'OpenStack 시험 VM',user:'ubuntu',host:'203.0.113.50',port:22,revision:1,hostKey:{type:'ssh-ed25519',fingerprint:'SHA256:'+'C'.repeat(43)},auth:'agentos-key'};
const DETECT_ALL=['detect=1','os=Linux','arch=x86_64','user=ubuntu','systemd=1',
 'openclaw.bin=/home/ubuntu/.npm-global/bin/openclaw','openclaw.version=OpenClaw 2026.12.1','openclaw.unit=openclaw-gateway.service','openclaw.service=absent',
 'hermes.bin=/home/ubuntu/.local/bin/hermes','hermes.version=Hermes Agent v0.24.1','hermes.home=/home/ubuntu/.hermes','hermes.unit=hermes-gateway.service','hermes.service=active',
 'agentos.bin=/home/ubuntu/.local/bin/agentos','agentos.version=agentos 0.1.0','agentos.home=/home/ubuntu/.local/share/agentos','agentos.port=4310','agentos.unit=agentos.service','agentos.service=active','done=1'].join('\n');
// Not shaped like a well-known token: only the exact-value scrubbing can hide it.
const FAKE_KEY='AQ.Fake.Remote.Key.7Hq2:zz9';
const ids={key:randomUUID(),oauth:randomUUID(),imported:randomUUID(),mistral:randomUUID(),gemini:randomUUID(),down:randomUUID()};
const connections:LocalModelConnection[]=[
 {id:ids.key,providerId:'openai',label:'회사 OpenAI 키',methodId:'api-key',status:'configured',models:[{id:'gpt-5.4'},{id:'gpt-5.4-mini'}]},
 {id:ids.oauth,providerId:'openai',label:'ChatGPT Pro',methodId:'oauth',status:'configured',models:[{id:'gpt-5.4'}]},
 {id:ids.imported,providerId:'anthropic',label:'Claude Max (가져옴)',methodId:'import-oauth',status:'configured',models:[{id:'claude-opus-4-6'}]},
 {id:ids.mistral,providerId:'mistral',label:'Mistral 키',methodId:'api-key',status:'configured',models:[{id:'mistral-large-latest'}]},
 {id:ids.gemini,providerId:'google',label:'Gemini 키',methodId:'api-key',status:'configured',models:[{id:'gemini-2.5-pro'}]},
 {id:ids.down,providerId:'openai',label:'끊긴 키',methodId:'api-key',status:'disconnected',models:[]},
];
const catalog=[
 {id:'openai',label:'OpenAI',authMethods:[{id:'oauth',label:'ChatGPT',kind:'oauth'},{id:'api-key',label:'API key',kind:'api_key'}]},
 {id:'anthropic',label:'Anthropic',authMethods:[{id:'setup-token',label:'token',kind:'token'},{id:'api-key',label:'API key',kind:'api_key'}]},
 {id:'mistral',label:'Mistral',authMethods:[{id:'api-key',label:'API key',kind:'api_key'}]},
 {id:'google',label:'Google Gemini',authMethods:[{id:'api-key',label:'API key',kind:'api_key'}]},
];
function fakeModels(){
 const state={reads:0,list:connections.map(item=>({...item}))};
 const source:RemoteModelSource={connections:async()=>({items:state.list}),catalog:async()=>({items:catalog}),remoteApiKey:async id=>{state.reads++;const item=state.list.find(entry=>entry.id===id)!;return {providerId:item.providerId,label:item.label,key:FAKE_KEY};}};
 return {state,source};
}
class FakeShell implements RemoteShell{
 calls:{script:string;args:string[];stdin:string}[]=[];
 async hosts(){return [{...host}];}
 async run(_hostId:string,command:RemoteRun){
  let stdin='';if(typeof command.stdin==='string')stdin=command.stdin;else if(command.stdin){for await(const chunk of command.stdin())stdin+=String(chunk);}
  this.calls.push({script:command.script,args:command.args??[],stdin});
  if(command.script.includes('P detect 1'))return ok(DETECT_ALL);
  // A careless remote CLI that echoes what it read: the job log must still not show the key.
  const output=stdin?'received key '+stdin+' ok\n':'step ok\n';
  command.onOutput?.(output);
  return ok(output);
 }
}
function harness(models?:RemoteModelSource){
 const shell=new FakeShell(),files=new Map<string,string>(),events:{type:string;payload:Record<string,unknown>}[]=[];
 const service=new RemoteAgentService({store:{get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}},shell,audit:async(type,payload)=>{events.push({type,payload});},sourceRoot:'/opt/agentos',sourceTar:()=>Readable.from(['TAR']),...models?{models}:{}});
 return {shell,files,events,service};
}
async function waitJob(service:RemoteAgentService,id:string){
 for(let index=0;index<300;index++){const job=await service.jobView(id);if(job.state!=='running'){await new Promise(resolve=>setTimeout(resolve,40));return service.jobView(id);}await new Promise(resolve=>setTimeout(resolve,10));}
 throw new Error('job did not finish');
}

test('classification and per-kind support: API keys only, subscriptions and imported logins refused with the reason', ()=>{
 assert.equal(classifyConnection({methodId:'api-key',status:'configured'},'api_key').eligible,true);
 assert.equal(classifyConnection({methodId:'import-api_key',status:'configured'}).eligible,true);
 const oauth=classifyConnection({methodId:'oauth',status:'configured'},'oauth');
 assert.equal(oauth.class,'subscription');assert.equal(oauth.eligible,false);assert.match(oauth.reason!,/구독 로그인.*로그인이 풀릴 수/);
 assert.equal(classifyConnection({methodId:'setup-token',status:'configured'},'token').class,'subscription');
 const imported=classifyConnection({methodId:'import-oauth',status:'configured'});
 assert.equal(imported.class,'imported_login');assert.match(imported.reason!,/가져온 로그인/);
 assert.equal(classifyConnection({methodId:'no-auth',status:'configured'},'custom').class,'other');
 assert.match(classifyConnection({methodId:'api-key',status:'disconnected'},'api_key').reason!,/끊겨/);
 assert.equal(kindSupport('hermes','mistral','api-key').ok,false,'Hermes uses Mistral only for speech');
 assert.equal(kindSupport('hermes','google','api-key').ok,true);
 assert.equal(kindSupport('openclaw','zai','coding-global').ok,false,'non-standard endpoints are not guessed');
 const target=resolveTarget('hermes',connections,catalog,ids.gemini);
 assert.deepEqual([target.remoteProvider,target.envVar,target.model],['gemini','GOOGLE_API_KEY','gemini-2.5-pro']);
 assert.throws(()=>resolveTarget('openclaw',connections,catalog,ids.oauth),code('invalid_input'));
 assert.throws(()=>resolveTarget('openclaw',connections,catalog,ids.key,'bad model;rm -rf'),/모델 id/);
 assert.equal(scrubSecrets('a '+FAKE_KEY+' b',[FAKE_KEY]),'a [가림] b');
});

test('plan: API key accepted, subscription refused; preview has only the placeholder; key read once after approval, only into stdin', async()=>{
 const {state,source}=fakeModels();
 const {shell,files,events,service}=harness(source);
 await service.detect(owner,host.id);
 // Refusals, with the reason.
 await assert.rejects(service.preparePlan(owner,{hostId:host.id,kind:'openclaw',action:'model',connectionId:ids.oauth}),(error:unknown)=>error instanceof AppError&&/구독 로그인/.test(error.message));
 await assert.rejects(service.preparePlan(owner,{hostId:host.id,kind:'agentos',action:'model',connectionId:ids.imported}),(error:unknown)=>error instanceof AppError&&/가져온 로그인/.test(error.message));
 await assert.rejects(service.preparePlan(owner,{hostId:host.id,kind:'hermes',action:'model',connectionId:ids.mistral}),/Hermes 문서/);
 await assert.rejects(service.preparePlan(owner,{hostId:host.id,kind:'hermes',action:'model',connectionId:ids.down}),/끊겨/);
 await assert.rejects(service.preparePlan(owner,{hostId:host.id,kind:'hermes',action:'model',connectionId:randomUUID()}),code('not_found'));
 // Overview lists the candidates with reasons, never a key.
 const overview=await service.overview(owner);
 const listed=overview.modelConnections.items;
 assert.equal(listed.find(item=>item.id===ids.key)!.support.hermes.ok,true);
 assert.equal(listed.find(item=>item.id===ids.oauth)!.eligible,false);
 assert.equal(JSON.stringify(overview).includes(FAKE_KEY),false);
 for(const kind of ['hermes','openclaw','agentos'] as const){
  const plan=await service.preparePlan(owner,{hostId:host.id,kind,action:'model',connectionId:ids.key,model:'gpt-5.4-mini'});
  assert.equal(plan.action,'model');assert.equal(plan.model!.model,'gpt-5.4-mini');
  const keyStep=plan.steps.find(item=>item.id==='key')!;
  assert.equal(keyStep.stdin,"<비밀값: OpenAI API 키 '회사 OpenAI 키', 표준입력으로 전달>");
  assert.match(keyStep.script,/head -c 8192 \| tr -d/);assert.match(keyStep.script,/trap 'rm -f "\$k"/);
  assert.equal(JSON.stringify(plan).includes(FAKE_KEY),false,'the preview never contains the key');
  assert.ok(plan.warnings.some(item=>/표준입력으로만/.test(item)));
 }
 assert.equal(state.reads,0,'creating and previewing plans never reads the key');
 // Approve the Hermes one.
 const plan=await service.preparePlan(owner,{hostId:host.id,kind:'hermes',action:'model',connectionId:ids.key});
 assert.equal(plan.model!.model,'gpt-5.4','default model: the connection\'s first');
 assert.deepEqual(plan.steps.map(item=>item.id),['key','model','restart','verify']);
 assert.match(plan.steps[1]!.script,/hermes config set model.provider 'openai-api'\nhermes config set model.default 'gpt-5.4'/);
 shell.calls=[];
 const started=await service.approvePlan(owner,plan.id,{hash:plan.hash});
 const job=await waitJob(service,started.id);
 assert.equal(job.state,'succeeded',String(job.error));
 assert.equal(state.reads,1,'the key is read once, when its step runs');
 const stepCalls=shell.calls.filter(call=>!call.script.includes('P detect 1'));
 assert.equal(stepCalls.length,4);
 assert.deepEqual(stepCalls.map(call=>call.stdin===FAKE_KEY),[true,false,false,false],'only the key step gets the key, as stdin');
 for(const call of shell.calls){assert.equal(call.script.includes(FAKE_KEY),false);assert.equal(call.args.join(' ').includes(FAKE_KEY),false);}
 const everything=JSON.stringify({started,job,events,files:[...files.values()],overview:await service.overview(owner),detail:await service.getPlan(owner,plan.id)});
 assert.equal(everything.includes(FAKE_KEY),false,'no key in job log, audit, stored state or responses');
 assert.ok(job.log.some(line=>line.includes('received key [가림] ok')),'the echoed key is replaced in the log');
 assert.ok(events.some(event=>event.type==='remote.agent_plan_resolved'&&event.payload.connectionId===ids.key));
});

test('approval re-checks the connection: a changed label or a connection that became a subscription invalidates the plan', async()=>{
 const {state,source}=fakeModels();
 const {service}=harness(source);
 await service.detect(owner,host.id);
 const plan=await service.preparePlan(owner,{hostId:host.id,kind:'openclaw',action:'model',connectionId:ids.key});
 state.list=state.list.map(item=>item.id===ids.key?{...item,label:'다른 라벨'}:item);
 await assert.rejects(service.approvePlan(owner,plan.id,{hash:plan.hash}),code('revision_conflict'));
 assert.equal(state.reads,0);
 const second=await service.preparePlan(owner,{hostId:host.id,kind:'openclaw',action:'model',connectionId:ids.key});
 state.list=state.list.map(item=>item.id===ids.key?{...item,methodId:'oauth'}:item);
 await assert.rejects(service.approvePlan(owner,second.id,{hash:second.hash}),/더 이상 넣을 수 없습니다/);
 assert.equal(state.reads,0);
 // Without the model connection service, no model plan is made.
 const bare=harness();await bare.service.detect(owner,host.id);
 await assert.rejects(bare.service.preparePlan(owner,{hostId:host.id,kind:'hermes',action:'model',connectionId:ids.key}),code('runtime_unavailable'));
});

test('a key the remote could not take safely is refused before anything runs, without the value in the error', async()=>{
 const {source}=fakeModels();
 const weird='bad key with spaces "quote"';
 source.remoteApiKey=async()=>({providerId:'openai',label:'x',key:weird});
 const {shell,service,events}=harness(source);
 await service.detect(owner,host.id);
 const plan=await service.preparePlan(owner,{hostId:host.id,kind:'hermes',action:'model',connectionId:ids.key});
 shell.calls=[];
 const job=await waitJob(service,(await service.approvePlan(owner,plan.id,{hash:plan.hash})).id);
 assert.equal(job.state,'failed');assert.equal(job.failedStep,'key');
 assert.equal(shell.calls.filter(call=>!call.script.includes('P detect 1')).length,0,'the key step never started');
 assert.equal(JSON.stringify({job,events}).includes(weird),false);
});

// ---- the scripts themselves, for real, under /bin/sh ------------------------------------------------------------------------------
const target=(over:Partial<ModelTarget>):ModelTarget=>({connectionId:ids.key,providerId:'openai',providerLabel:'OpenAI',label:"회사 'OpenAI' 키",methodId:'api-key',model:'gpt-5.4',remoteProvider:'openai',envVar:null,...over});
async function fakeHome(){
 const home=await mkdtemp(join(tmpdir(),'agentos-rm-'));
 await mkdir(join(home,'.local','bin'),{recursive:true});
 const tool=async(name:string,body:string)=>{await writeFile(join(home,'.local','bin',name),'#!/bin/sh\n'+body,{mode:0o755});};
 const env={HOME:home,PATH:join(home,'.local','bin')+':/usr/bin:/bin',LANG:'C'};
 return {home,tool,env};
}
async function runSteps(steps:{id:string;script:string;stdin?:string}[],env:NodeJS.ProcessEnv){
 const out:Record<string,{code:number;out:string}>={};
 for(const item of steps){out[item.id]=await run('/bin/sh',['-c',modelStepScript(item as never),'agentos-remote'],{env,input:item.stdin==='secret'?FAKE_KEY:''});assert.equal(out[item.id]!.code,0,item.id+': '+out[item.id]!.out);}
 return out;
}
const leftovers=async(home:string)=>{try{return await readdir(join(home,'.agentos-remote'));}catch{return [];}};
const mode=async(path:string)=>((await lstat(path)).mode&0o777).toString(8);

test('Hermes script: .env key added/replaced with other lines kept, 0600, model set through the CLI, no key in argv, temp removed', async()=>{
 const {home,tool,env}=await fakeHome();
 try{
  await tool('hermes','echo "$*" >> "$HOME/hermes-argv.log"\ncase "$1 $2" in "config set") echo "$3: $4" >> "$HOME/.hermes/config.yaml" ;; "config get") grep "^$3: " "$HOME/.hermes/config.yaml" | tail -n 1 | cut -d" " -f2 ;; esac\n');
  await mkdir(join(home,'.hermes'));
  await writeFile(join(home,'.hermes','.env'),'# my settings\nOPENROUTER_API_KEY=or-keep-me\nexport GOOGLE_API_KEY=old-google-key\nGOOGLE_API_KEY_BACKUP=keep-this\nAPI_SERVER_PORT=8642',{mode:0o644});
  const steps=modelSteps('hermes',target({providerId:'google',providerLabel:'Google Gemini',remoteProvider:'gemini',envVar:'GOOGLE_API_KEY',model:'gemini-2.5-pro'}));
  const out=await runSteps(steps,env);
  const dotenv=await readFile(join(home,'.hermes','.env'),'utf8');
  assert.equal(dotenv,'# my settings\nOPENROUTER_API_KEY=or-keep-me\nGOOGLE_API_KEY_BACKUP=keep-this\nAPI_SERVER_PORT=8642\nGOOGLE_API_KEY='+FAKE_KEY+'\n');
  assert.equal(await mode(join(home,'.hermes','.env')),'600');
  assert.match(out.verify!.out,/model.provider: gemini/);assert.match(out.verify!.out,/GOOGLE_API_KEY 줄: 1개/);assert.equal(out.verify!.out.includes(FAKE_KEY),false);
  assert.match(out.restart!.out,/재시작하지 않습니다|restart/);
  // Second run (key rotation): still exactly one line.
  await runSteps(steps.slice(0,1),env);
  assert.equal((await readFile(join(home,'.hermes','.env'),'utf8')).split('\n').filter(line=>line.startsWith('GOOGLE_API_KEY=')).length,1);
  const argv=await readFile(join(home,'hermes-argv.log'),'utf8');
  assert.match(argv,/config set model.provider gemini/);assert.equal(argv.includes(FAKE_KEY),false);
  assert.deepEqual(await leftovers(home),[]);
  assert.deepEqual((await readdir(join(home,'.hermes'))).filter(name=>name.includes('agentos')),[]);
 }finally{await rm(home,{recursive:true,force:true});}
});

test('OpenClaw script: onboarding only without a config, key through paste-api-key stdin, model set, no key in argv, temp removed', async()=>{
 const {home,tool,env}=await fakeHome();
 try{
  await tool('openclaw','echo "$*" >> "$HOME/openclaw-argv.log"\ncase "$1" in\n onboard) mkdir -p "$HOME/.openclaw"; echo "{}" > "$HOME/.openclaw/openclaw.json" ;;\n models) if [ "$2 $3" = "auth paste-api-key" ]; then umask 077; cat > "$HOME/.openclaw/pasted"; fi ;;\nesac\nexit 0\n');
  const steps=modelSteps('openclaw',target({}));
  assert.deepEqual(steps.map(item=>item.id),['setup','key','model','gateway','verify']);
  // Ubuntu's umask 002: the gateway step removes group/other write from the user's own ~/.config/systemd/user first (not recursive).
  assert.match(steps.find(item=>item.id==='gateway')!.script,/chmod go-w "\$d"/);
  await runSteps(steps,env);
  assert.equal(await readFile(join(home,'.openclaw','pasted'),'utf8'),FAKE_KEY);
  const argv=await readFile(join(home,'openclaw-argv.log'),'utf8');
  assert.match(argv,/^onboard --non-interactive --accept-risk --mode local --auth-choice skip/m);
  assert.match(argv,/^models auth paste-api-key --provider openai$/m);assert.match(argv,/^models set openai\/gpt-5.4$/m);
  assert.equal(argv.includes(FAKE_KEY),false);
  assert.deepEqual(await leftovers(home),[]);
  // With a config already there: no onboarding again.
  await writeFile(join(home,'openclaw-argv.log'),'');
  await runSteps(steps.slice(0,1),env);
  assert.equal((await readFile(join(home,'openclaw-argv.log'),'utf8')).includes('onboard'),false);
 }finally{await rm(home,{recursive:true,force:true});}
});

test('AgentOS script: `agentos model add` gets a 0600 key file that is gone afterwards; labels are quoted; /health/ready checked', async()=>{
 const {home,tool,env}=await fakeHome();
 try{
  await tool('agentos','echo "$*" >> "$HOME/agentos-argv.log"\nif [ "$3 $4" = "model add" ]; then\n case " $* " in *" --help "*) exit 0 ;; esac\n while [ $# -gt 0 ]; do if [ "$1" = --key-file ]; then f=$2; fi; if [ "$1" = --label ]; then printf "%s" "$2" > "$HOME/label"; fi; shift; done\n ls -l "$f" | cut -c1-10 > "$HOME/keyfile-mode"; cat "$f" > "$HOME/received"; echo "$f" > "$HOME/keyfile-path"\nfi\nexit 0\n');
  await tool('curl','exit 0\n');
  await mkdir(join(home,'.local','share','agentos','private'),{recursive:true});
  await writeFile(join(home,'.local','share','agentos','private','config.json'),'{"controlPort": 4310}');
  const out=await runSteps(modelSteps('agentos',target({})),env);
  assert.equal(await readFile(join(home,'received'),'utf8'),FAKE_KEY);
  assert.equal((await readFile(join(home,'keyfile-mode'),'utf8')).trim(),'-rw-------');
  assert.equal(await readFile(join(home,'label'),'utf8'),"회사 'OpenAI' 키",'a label with quotes arrives as one argument');
  await assert.rejects(lstat((await readFile(join(home,'keyfile-path'),'utf8')).trim()),'the key file is removed');
  assert.equal((await readFile(join(home,'agentos-argv.log'),'utf8')).includes(FAKE_KEY),false);
  assert.match(out.ready!.out,/Control 준비됨 \(127.0.0.1:4310\/health\/ready\)/);
  assert.deepEqual(await leftovers(home),[]);
 }finally{await rm(home,{recursive:true,force:true});}
});

test('an empty stdin stops the key step and leaves no file behind', async()=>{
 const {home,tool,env}=await fakeHome();
 try{
  await tool('openclaw','exit 0\n');
  const key=modelSteps('openclaw',target({})).find(item=>item.id==='key')!;
  const result=await run('/bin/sh',['-c',modelStepScript(key),'agentos-remote'],{env,input:''});
  assert.equal(result.code,2);assert.match(result.out,/받지 못했습니다/);
  assert.deepEqual(await leftovers(home),[]);
 }finally{await rm(home,{recursive:true,force:true});}
});

// ---- tool ---------------------------------------------------------------------------------------------------------------------------
function runContext(requester:NativeRequester|null,taintedBy?:NativeRequester|null,role:NativeRunContext['role']='main'):NativeRunContext{return {runId:randomUUID(),sessionId:randomUUID(),role,authority:()=>({requester,taintedBy}),afterRun:()=>{}};}
const toolText=(result:unknown)=>((result as {content:{text:string}[]}).content[0]!.text);
test('remote_agent connect_model: manager runs only, proposal only (no key read), list shows API-key candidates by label', async()=>{
 const {state,source}=fakeModels();
 const {shell,service}=harness(source);
 await service.detect(owner,host.id);
 const stranger={kind:'discord',userId:'42',manager:false} as const,manager={kind:'telegram',userId:'7',manager:true} as const;
 const listed=toolText(await remoteAgentTool(service,runContext({kind:'owner'})).execute('1',{action:'list'},undefined as never));
 assert.match(listed,/"회사 OpenAI 키" · OpenAI \(openai\)/);assert.equal(listed.includes('ChatGPT Pro'),false);assert.match(listed,/넣지 않는 연결 3개/);
 assert.equal(listed.includes(ids.key),false,'labels and providers only');
 const hidden=toolText(await remoteAgentTool(service,runContext(stranger)).execute('1',{action:'list'},undefined as never));
 assert.equal(hidden.includes('회사 OpenAI 키'),false,'a non-manager run does not see the connection labels');
 await assert.rejects(remoteAgentTool(service,runContext(stranger)).execute('1',{action:'connect_model',agent:'test-vm:hermes',connection:'회사 OpenAI 키'},undefined as never),code('forbidden'));
 await assert.rejects(remoteAgentTool(service,runContext({kind:'owner'},stranger)).execute('1',{action:'connect_model',agent:'test-vm:hermes',connection:'회사 OpenAI 키'},undefined as never),code('forbidden'));
 await assert.rejects(remoteAgentTool(service,runContext({kind:'owner'})).execute('1',{action:'connect_model',agent:'test-vm:hermes',connection:'ChatGPT Pro'},undefined as never),/구독 로그인/);
 shell.calls=[];
 const proposed=toolText(await remoteAgentTool(service,runContext(manager)).execute('1',{action:'connect_model',agent:'test-vm:hermes',connection:'회사 openai 키',model:'gpt-5.4-mini'},undefined as never));
 assert.match(proposed,/제안했습니다/);assert.match(proposed,/모델 gpt-5.4-mini/);assert.match(proposed,/승인/);
 assert.equal(shell.calls.length,0);assert.equal(state.reads,0);assert.equal(proposed.includes(FAKE_KEY),false);
 const pending=(await service.overview(owner)).plans;
 assert.equal(pending.length,1);assert.equal(pending[0]!.action,'model');assert.equal(pending[0]!.origin.kind,'agent');
});

// ---- agentos model add (remote side) -------------------------------------------------------------------------------------------------
test('agentos model add: 0600 key file only, import with the key, replace by label, --default, key never printed', async()=>{
 const dir=await mkdtemp(join(tmpdir(),'agentos-mc-'));
 try{
  const keyFile=join(dir,'key');await writeFile(keyFile,FAKE_KEY+'\n',{mode:0o600});
  assert.equal(await readKeyFile(keyFile),FAKE_KEY);
  await chmod(keyFile,0o644);await assert.rejects(readKeyFile(keyFile),/600/);await chmod(keyFile,0o600);
  await symlink(keyFile,join(dir,'link'));await assert.rejects(readKeyFile(join(dir,'link')),/심볼릭/);
  await assert.rejects(readKeyFile('relative/key'),/절대 경로/);
  const imports:unknown[]=[],stored:{id:string;providerId:string;label:string;methodId:string;status:string}[]=[];const defaults:unknown[]=[];
  const runtime=async()=>({connections:async()=>stored,
   importCredential:async(input:unknown)=>{imports.push(input);const value=input as {providerId:string;label:string;connectionId?:string};const id=value.connectionId??randomUUID();if(!value.connectionId)stored.push({id,providerId:value.providerId,label:value.label,methodId:'import-api_key',status:'configured'});return {id,providerId:value.providerId,label:value.label,methodId:'import-api_key'};},
   models:async()=>[{id:'gpt-5.4'},{id:'gpt-5.4-mini'}],close:async()=>{}});
  const lines:string[]=[];const io={out:(text:string)=>lines.push(text),err:(text:string)=>lines.push(text)};
  const deps={home:dir,io,runtime,setDefault:async(_home:string,value:unknown)=>{defaults.push(value);return 'agent.defaultModel 변경'; }};
  assert.equal(await modelCommand(['add','--help'],deps),0);
  assert.equal(await modelCommand(['add','--provider','openai','--key-file',keyFile,'--label','원격 키','--model','gpt-5.4-mini','--default','--json'],deps),0);
  const first=imports[0] as {record:{type:string;key:string};providerId:string;connectionId?:string};
  assert.deepEqual([first.providerId,first.record.type,first.record.key,first.connectionId],['openai','api_key',FAKE_KEY,undefined]);
  assert.deepEqual(defaults[0],{connectionId:stored[0]!.id,model:'gpt-5.4-mini'});
  assert.equal(await modelCommand(['add','--provider','openai','--key-file',keyFile,'--label','원격 키'],deps),0);
  assert.equal((imports[1] as {connectionId?:string}).connectionId,stored[0]!.id,'same provider and label: key replaced in place');
  assert.equal(await modelCommand(['add','--provider','openai','--key-file',join(dir,'missing')],deps),1);
  // A model the connection does not offer (2026-12-14 "chat-latest" → 422): its first model becomes the default, said so.
  lines.length=0;
  assert.equal(await modelCommand(['add','--provider','openai','--key-file',keyFile,'--label','원격 키','--model','chat-latest','--default'],deps),0);
  assert.deepEqual(defaults.at(-1),{connectionId:stored[0]!.id,model:'gpt-5.4'});
  assert.match(lines.join('\n'),/chat-latest.*없어 gpt-5\.4을\(를\) 기본 모델로 씁니다/);
  assert.equal(lines.join('\n').includes(FAKE_KEY),false);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('OpenClaw with a Google key pins its thinking for that model (adaptive for Gemini 2.x, low for Gemini 3; OpenClaw falls back to medium)', ()=>{
 const google=modelSteps('openclaw',target({providerId:'google',providerLabel:'Google AI Studio',remoteProvider:'google',model:'gemini-2.5-flash-lite'})).find(item=>item.id==='model')!.script;
 assert.match(google,/openclaw models set 'google\/gemini-2\.5-flash-lite'/);
 assert.match(google,/openclaw config set agents\.defaults\.models '\{"google\/gemini-2\.5-flash-lite":\{"params":\{"thinking":"adaptive"\}\}\}' --strict-json --merge/);
 const openai=modelSteps('openclaw',target({})).find(item=>item.id==='model')!.script;
 assert.equal(openai.includes('thinking'),false,'other providers keep OpenClaw\'s own default');
});

test('ModelConnectionService.remoteApiKey: API keys (also SecretRef) only; subscriptions and imported logins refused', async()=>{
 const root=await mkdtemp(join(tmpdir(),'agentos-mk-'));
 try{
  const write=async(id:string,row:Record<string,unknown>)=>{await mkdir(join(root,id),{mode:0o700});await writeFile(join(root,id,'connection.json'),JSON.stringify({id,label:'l',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),environment:{},config:{},profiles:[],...row}),{mode:0o600});};
  const a=randomUUID(),b=randomUUID(),c=randomUUID(),d=randomUUID(),e=randomUUID();
  await write(a,{providerId:'openai',label:'회사 키',methodId:'api-key',profiles:[{profileId:'openai:default',credential:{type:'api_key',provider:'openai',key:FAKE_KEY}}]});
  await write(b,{providerId:'openai',methodId:'oauth',profiles:[{profileId:'openai:x',credential:{type:'oauth',provider:'openai',access:'a',refresh:'r',expires:1}}]});
  await write(c,{providerId:'anthropic',methodId:'import-token',profiles:[{profileId:'anthropic:x',credential:{type:'token',provider:'anthropic',token:'t'}}]});
  await write(d,{providerId:'google',methodId:'api-key',profiles:[{profileId:'google:default',credential:{type:'api_key',provider:'google',key:'env:AGENTOS_TEST_GEMINI'}}]});
  await write(e,{providerId:'openai',methodId:'api-key',status:'disconnected',profiles:[{profileId:'openai:default',credential:{type:'api_key',provider:'openai',key:FAKE_KEY}}]});
  const service=new ModelConnectionService(root,{resolveSecret:async reference=>reference==='env:AGENTOS_TEST_GEMINI'?'resolved-gemini-key':Promise.reject(new Error('no'))});
  assert.deepEqual(await service.remoteApiKey(a),{providerId:'openai',label:'회사 키',key:FAKE_KEY});
  assert.equal((await service.remoteApiKey(d)).key,'resolved-gemini-key');
  for(const id of [b,c])await assert.rejects(service.remoteApiKey(id),(error:unknown)=>error instanceof AppError&&error.code==='invalid_input'&&!error.message.includes('t'.repeat(3)));
  await assert.rejects(service.remoteApiKey(e),code('provider_not_configured'));
  await assert.rejects(service.remoteApiKey(randomUUID()),code('provider_not_configured'));
  assert.equal(typeof (ModelConnectionService.prototype as unknown as Record<string,unknown>).remoteApiKey,'function');
 }finally{await rm(root,{recursive:true,force:true});}
});

/** main.ts wiring `remoteAgents?.useModels(models)` type-checks: ModelConnectionService is a RemoteModelSource. */
export const modelServiceIsSource:(service:ModelConnectionService)=>RemoteModelSource=service=>service;

test('OpenClaw thinking pin for Gemini: adaptive for 2.x (flash-lite refuses budget 256), low for Gemini 3', ()=>{
 assert.equal(geminiThinking('gemini-2.5-flash-lite'),'adaptive');
 assert.equal(geminiThinking('gemini-2.5-pro'),'adaptive');
 assert.equal(geminiThinking('gemini-3-pro-preview'),'low');
 assert.equal(geminiThinking('gemini-3.1-flash'),'low');
});
