import {test} from 'vitest';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import Fastify from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {RemoteAgentService,registerRemoteAgentRoutes,remoteAgentRoutePolicies} from '../../apps/control/src/remote-agents.ts';
import {SshRemoteShell,type RemoteHost,type RemoteResult,type RemoteRun,type RemoteShell} from '../../apps/control/src/remote-agents-ssh.ts';
import {installRemoteAgents,remoteAgentTool} from '../../apps/control/src/remote-agents-tool.ts';
import {DETECT_SCRIPT,parseDetection,planSteps,redactConfig,sendScript} from '../../apps/control/src/remote-agents-kinds.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';

/*
 * Remote agents (remote-agents*.ts) against a fake SSH transport: detection of three server shapes, plan → owner approval → job with step log
 * and failure step, management commands, send for OpenClaw / Hermes / AgentOS, SSH-exec-only transport, tool permissions and the older
 * direct-address registrations.
 */

const owner:Principal={id:'owner-1',kind:'owner',permissions:[],prefixes:[]};
const ok=(output:string,code:number|null=0):RemoteResult=>({code,output,truncated:false,timedOut:false,aborted:false});
const code=(value:string)=>(error:unknown)=>{assert.ok(error instanceof AppError,String(error));assert.equal(error.code,value,error.message);return true;};
const hostA:RemoteHost={id:randomUUID(),alias:'web1',label:'웹 서버',user:'ubuntu',host:'203.0.113.10',port:22,revision:1,hostKey:{type:'ssh-ed25519',fingerprint:'SHA256:'+'A'.repeat(43)},auth:'host-user'};
const hostB:RemoteHost={...hostA,id:randomUUID(),alias:'gpu1',label:'gpu1',host:'203.0.113.11'};

const DETECT_NONE='detect=1\nos=Linux\narch=x86_64\nuser=ubuntu\nsystemd=1\nopenclaw.unit=openclaw-gateway.service\nopenclaw.service=absent\nhermes.unit=hermes-gateway.service\nhermes.service=absent\nagentos.unit=agentos.service\nagentos.service=absent\ndone=1\n';
const DETECT_TWO=['detect=1','os=Linux','arch=aarch64','user=ubuntu','systemd=1',
 'openclaw.bin=/home/ubuntu/.npm-global/bin/openclaw','openclaw.version=OpenClaw 2026.12.1 (8b18b55)','openclaw.config=/home/ubuntu/.openclaw/openclaw.json','openclaw.port=18789','openclaw.unit=openclaw-gateway.service','openclaw.service=active',
 'hermes.bin=/home/ubuntu/.local/bin/hermes','hermes.version=Hermes Agent v0.24.1','hermes.home=/home/ubuntu/.hermes','hermes.config=/home/ubuntu/.hermes/config.yaml','hermes.port=8642','hermes.unit=hermes-gateway.service','hermes.service=inactive',
 'agentos.unit=agentos.service','agentos.service=absent','done=1'].join('\n');
const DETECT_AGENTOS=['detect=1','os=Linux','arch=x86_64','user=dev','systemd=0','openclaw.unit=openclaw-gateway.service','openclaw.service=unknown','hermes.unit=hermes-gateway.service','hermes.service=unknown',
 'agentos.bin=/home/dev/.local/bin/agentos','agentos.version=agentos 0.1.0 (/home/dev/agentos-src)','agentos.home=/home/dev/.local/share/agentos','agentos.config=/home/dev/.local/share/agentos/private/config.json','agentos.port=4310','agentos.unit=agentos.service','agentos.service=unknown','done=1'].join('\n');

type Handler=(hostId:string,command:RemoteRun,stdin:string)=>RemoteResult|Promise<RemoteResult>;
class FakeShell implements RemoteShell{
 calls:{hostId:string;script:string;args:string[];stdin:string}[]=[];
 hostList:RemoteHost[]=[hostA,hostB];
 handler:Handler=()=>ok('');
 async hosts(){return this.hostList.map(host=>({...host}));}
 async run(hostId:string,command:RemoteRun){
  let stdin='';
  if(typeof command.stdin==='string')stdin=command.stdin;
  else if(command.stdin){for await(const chunk of command.stdin())stdin+=String(chunk);}
  this.calls.push({hostId,script:command.script,args:command.args??[],stdin});
  const result=await this.handler(hostId,command,stdin);
  if(command.onOutput&&result.output)for(const part of result.output.match(/[\s\S]{1,7}/g)??[])command.onOutput(part);
  return result;
 }
}
function memoryStore(){const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};}
function harness(options:Partial<ConstructorParameters<typeof RemoteAgentService>[0]>={}){
 const shell=new FakeShell(),store=memoryStore(),events:{type:string;payload:Record<string,unknown>}[]=[];
 const service=new RemoteAgentService({store,shell,audit:async(type,payload)=>{events.push({type,payload});},sourceRoot:'/opt/agentos',sourceTar:()=>Readable.from(['TARBYTES']),...options});
 return {shell,store,events,service};
}
const isDetect=(command:RemoteRun)=>command.script.includes('P detect 1');
async function waitJob(service:RemoteAgentService,id:string){
 for(let index=0;index<300;index++){const job=await service.jobView(id);if(job.state!=='running'){await new Promise(resolve=>setTimeout(resolve,30));return job;}await new Promise(resolve=>setTimeout(resolve,10));}
 throw new Error('job did not finish');
}

test('detection parses three server shapes, creates records for installed agents and reports ssh failures', async()=>{
 const none=parseDetection(DETECT_NONE);
 assert.equal(none.ok,true);assert.equal(none.agents.openclaw.installed,false);assert.equal(none.agents.hermes.service,'absent');
 const two=parseDetection(DETECT_TWO);
 assert.deepEqual([two.agents.openclaw.installed,two.agents.openclaw.version,two.agents.openclaw.service,two.agents.openclaw.port],[true,'2026.12.1',"active",18789]);
 assert.deepEqual([two.agents.hermes.version,two.agents.hermes.service,two.agents.hermes.port,two.agents.hermes.config],['0.24.1','inactive',8642,'/home/ubuntu/.hermes/config.yaml']);
 const aos=parseDetection(DETECT_AGENTOS);
 assert.deepEqual([aos.systemd,aos.agents.agentos.version,aos.agents.agentos.port,aos.agents.agentos.service],[false,'0.1.0',4310,'unknown']);
 assert.equal(parseDetection('garbage').ok,false);
 assert.equal(parseDetection(DETECT_TWO.replace('done=1','')).ok,false,'a cut-off probe is not a successful detection');

 const {shell,service}=harness();
 shell.handler=(hostId,command)=>{assert.ok(isDetect(command));return ok(hostId===hostA.id?DETECT_TWO:DETECT_NONE);};
 const a=await service.detect(owner,hostA.id),b=await service.detect(owner,hostB.id);
 assert.deepEqual(a.agents.map(agent=>agent.kind).sort(),['hermes','openclaw']);
 assert.equal(b.agents.length,0);
 assert.equal(shell.calls.every(call=>call.script===DETECT_SCRIPT&&call.stdin===''),true,'detection only runs the fixed read-only probe');
 for(const word of ['install','rm -rf','systemctl --user start','gateway start','npm i'])assert.equal(DETECT_SCRIPT.includes(word),false,'probe must not contain '+word);
 // A second probe keeps the records (no duplicates) and a server where the agent vanished keeps its record with installed=false.
 shell.handler=()=>ok(DETECT_NONE);
 const again=await service.detect(owner,hostA.id);
 assert.equal(again.agents.length,2);assert.equal(again.agents.every(agent=>!agent.detected.installed),true);
 // ssh failure: recognised client diagnostics only.
 shell.handler=()=>ok('ubuntu@203.0.113.10: Permission denied (publickey).',255);
 const failed=await service.detect(owner,hostB.id);
 assert.equal(failed.detection.ok,false);assert.match(failed.detection.error!,/공개 키 인증/);
 await assert.rejects(service.detect(owner,randomUUID()),code('ssh_host_not_found'));
 const agentPrincipal:Principal={...owner,kind:'agent'};
 await assert.rejects(service.detect(agentPrincipal,hostA.id),code('forbidden'));
});

test('install plans show the exact commands, never run without the owner approving that fingerprint, and the job logs every step', async()=>{
 const {shell,service,events}=harness();
 shell.handler=(hostId,command)=>isDetect(command)?ok(DETECT_NONE):ok('step output line\nsecond line sk-abcdefghijklmnop\n');
 const plan=await service.preparePlan(owner,{hostId:hostA.id,kind:'openclaw',action:'install',options:{service:true}});
 assert.equal(shell.calls.length,0,'preparing a plan runs nothing on the server');
 assert.deepEqual(plan.steps.map(step=>step.id),['preflight','install','verify','service']);
 assert.match(plan.steps[1]!.script,/curl -fsSL --proto '=https' --tlsv1\.2 https:\/\/openclaw\.ai\/install\.sh \| OPENCLAW_NO_PROMPT=1 OPENCLAW_NO_ONBOARD=1 bash -s -- --no-prompt --no-onboard/);
 assert.match(plan.steps[3]!.script,/openclaw gateway install/);
 const hermes=await service.preparePlan(owner,{hostId:hostA.id,kind:'hermes',action:'install',options:{}});
 assert.match(hermes.steps.find(step=>step.id==='install')!.script,/curl -fsSL https:\/\/hermesagent\.com\/install\.sh \| bash -s -- --non-interactive/);
 const agentos=planSteps('agentos','install',{purge:false},'/opt/agentos');
 assert.deepEqual(agentos.map(step=>step.id),['preflight','node','source','install','cli','up']);
 assert.equal(agentos.find(step=>step.id==='source')!.stdin,'source-tar');
 assert.match(agentos.find(step=>step.id==='install')!.script,/scripts\/install-linux\.sh --home "\$AOS_HOME" --vault "\$AOS_VAULT"/);

 await assert.rejects(service.approvePlan(owner,plan.id,{hash:'0'.repeat(64)}),code('revision_conflict'));
 assert.equal(shell.calls.length,0);
 const started=await service.approvePlan(owner,plan.id,{hash:plan.hash});
 assert.equal(started.state,'running');
 await assert.rejects(service.approvePlan(owner,plan.id,{hash:plan.hash}),code('stale_approval'),'one approval runs once');
 const job=await waitJob(service,started.id);
 assert.equal(job.state,'succeeded');
 assert.deepEqual(job.steps.map(step=>step.state),['ok','ok','ok','ok']);
 const installCalls=shell.calls.filter(call=>!call.script.includes('P detect 1'));
 assert.deepEqual(installCalls.map(call=>plan.steps.findIndex(step=>step.script===call.script)),[0,1,2,3],'steps ran in order with exactly the previewed text');
 const full=await service.jobView(started.id);
 assert.ok(full.log.includes('▶ [install] '+plan.steps[1]!.label));
 assert.ok(full.log.includes('step output line'));
 assert.equal(full.log.some(line=>line.includes('sk-abcdefghijklmnop')),false,'log lines are masked');
 const incremental=await service.jobView(started.id,full.logTotal-2);
 assert.equal(incremental.log.length,2);
 for(let index=0;index<50;index++){const view=await service.overview(owner);if(view.hosts[0]!.agents.some(agent=>agent.kind==='openclaw'&&agent.source==='installed'))break;await new Promise(resolve=>setTimeout(resolve,10));}
 assert.ok((await service.overview(owner)).hosts[0]!.agents.some(agent=>agent.kind==='openclaw'&&agent.source==='installed'),'a successful install registers the remote agent');
 assert.ok(events.some(event=>event.type==='remote.agent_plan_resolved'&&event.payload.state==='approved'));
});

test('a failing step stops the job there, later steps are skipped, and the failure names the step', async()=>{
 const {shell,service}=harness();
 shell.handler=(_hostId,command)=>isDetect(command)?ok(DETECT_NONE):command.script.includes('hermesagent.com/install.sh')?ok('downloading…\nerror: uv bootstrap failed',1):ok('fine');
 const plan=await service.preparePlan(owner,{hostId:hostB.id,kind:'hermes',action:'install',options:{service:true}});
 const job=await waitJob(service,(await service.approvePlan(owner,plan.id,{hash:plan.hash})).id);
 assert.equal(job.state,'failed');assert.equal(job.failedStep,'install');
 assert.deepEqual(job.steps.map(step=>step.state),['ok','failed','skipped','skipped']);
 assert.equal(job.steps[1]!.exitCode,1);
 assert.match(job.error!,/단계가 실패했습니다 \(종료 코드 1\)/);
 assert.ok((await service.jobView(job.id)).log.includes('error: uv bootstrap failed'));
 // The server is free again for the next operation.
 assert.equal((await service.overview(owner)).hosts.find(host=>host.id===hostB.id)!.busy,null);
});

test('a changed server record invalidates the plan; deleting data needs the alias typed', async()=>{
 const {shell,service}=harness();
 shell.handler=(_hostId,command)=>isDetect(command)?ok(DETECT_TWO):ok('ok');
 await service.detect(owner,hostA.id);
 const plan=await service.preparePlan(owner,{hostId:hostA.id,kind:'openclaw',action:'update',options:{}});
 shell.hostList=[{...hostA,revision:2},hostB];
 await assert.rejects(service.approvePlan(owner,plan.id,{hash:plan.hash}),code('revision_conflict'));
 assert.equal((await service.getPlan(owner,plan.id)).state,'invalidated');
 shell.hostList=[hostA,hostB];
 const keep=await service.preparePlan(owner,{hostId:hostA.id,kind:'hermes',action:'uninstall',options:{}});
 assert.equal(keep.purgeConfirm,null);assert.match(keep.steps.find(step=>step.id==='package')!.script,/hermes uninstall --yes/);
 assert.equal(keep.steps.some(step=>step.script.includes('--full')),false,'default uninstall keeps the data folder');
 const purge=await service.preparePlan(owner,{hostId:hostA.id,kind:'hermes',action:'uninstall',options:{purge:true}});
 assert.equal(purge.purgeConfirm,'web1');assert.match(purge.steps.find(step=>step.id==='package')!.script,/hermes uninstall --full --yes/);
 await assert.rejects(service.approvePlan(owner,purge.id,{hash:purge.hash}),code('invalid_input'));
 await assert.rejects(service.approvePlan(owner,purge.id,{hash:purge.hash,confirm:'gpu1'}),code('invalid_input'));
 const job=await waitJob(service,(await service.approvePlan(owner,purge.id,{hash:purge.hash,confirm:'web1'})).id);
 assert.equal(job.state,'succeeded');
 const oc=planSteps('openclaw','uninstall',{purge:false},'/x');
 assert.match(oc[0]!.script,/openclaw uninstall --service --yes --non-interactive/);
 assert.match(planSteps('agentos','uninstall',{purge:false},'/x').map(step=>step.script).join('\n'),/rm -rf "\$AOS_SRC"/);
 assert.equal(planSteps('agentos','uninstall',{purge:false},'/x').some(step=>step.script.includes('$AOS_HOME" "$AOS_VAULT')),false);
});

test('management runs the fixed per-kind commands; logs take validated positional arguments; config values are masked', async()=>{
 const {shell,service}=harness();
 shell.hostList=[hostA,{...hostB}];
 shell.handler=(hostId,command)=>isDetect(command)?ok(hostId===hostA.id?DETECT_TWO:DETECT_AGENTOS):command.script.includes('openclaw.json')?ok('# /home/ubuntu/.openclaw/openclaw.json\n{\n  gateway: {\n    port: 18789,\n    auth: { mode: "token", token: "s3cr3t-gateway-token" },\n  },\n  "apiKey": "abc",\n  models: { openai: { baseUrl: "https://api.openai.com" } }\n}\n'):ok('done');
 const view=await service.detect(owner,hostA.id);await service.detect(owner,hostB.id);
 const oc=view.agents.find(agent=>agent.kind==='openclaw')!,hm=view.agents.find(agent=>agent.kind==='hermes')!;
 const aos=(await service.overview(owner)).hosts.find(host=>host.id===hostB.id)!.agents[0]!;
 const tail=(script:string)=>script.split('\n').at(-1);
 shell.calls=[];
 await service.manage({owner},oc.id,{action:'start'});await service.manage({owner},hm.id,{action:'stop'});await service.manage({owner},aos.id,{action:'restart'});
 const managed=shell.calls.filter(call=>!call.script.includes('P detect 1')).map(call=>tail(call.script));
 assert.deepEqual(managed,['openclaw gateway start','hermes gateway stop --yes','fi']);
 shell.calls=[];
 const logs=await service.logs(owner,hm.id,{lines:'50',name:'gateway'});
 assert.equal(logs.name,'gateway');
 assert.deepEqual(shell.calls[0]!.args,['50','gateway']);assert.equal(tail(shell.calls[0]!.script),'hermes logs "$2" -n "$1"');
 await assert.rejects(service.logs(owner,hm.id,{name:'$(reboot)'}),code('invalid_input'));
 await assert.rejects(service.logs(owner,hm.id,{lines:'5000'}),/Too big|too_big|less than or equal/i);
 const config=await service.config(owner,oc.id);
 assert.equal(config.output.includes('s3cr3t-gateway-token'),false);assert.match(config.output,/token: "\[가림\]"/);assert.match(config.output,/"apiKey": "\[가림\]"/);
 assert.match(config.output,/port: 18789/);assert.match(config.output,/baseUrl: "https:\/\/api\.openai\.com"/);
 assert.equal(redactConfig('OPENAI_API_KEY=sk-live-fake1234567890abcdef'),'OPENAI_API_KEY="[가림]"');
 // Jobs run in parallel across agents of one server; the same agent takes one at a time.
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 shell.handler=async(_hostId,command)=>{if(command.script.endsWith('openclaw gateway restart'))await gate;return isDetect(command)?ok(DETECT_TWO):ok('ok');};
 const slow=service.manage({owner},oc.id,{action:'restart'});
 await new Promise(resolve=>setTimeout(resolve,20));
 const host=(await service.overview(owner)).hosts.find(item=>item.id===hostA.id)!;
 assert.deepEqual(host.busyKinds,['openclaw']);assert.ok(host.busy);
 assert.equal((await service.manage({owner},hm.id,{action:'start'})).ok,true,'another agent on the same server runs at once');
 await assert.rejects(service.manage({owner},oc.id,{action:'start'}),code('revision_conflict'));
 release();await slow;
 assert.equal((await service.overview(owner)).hosts.find(item=>item.id===hostA.id)!.busy,null);
});

test('send hands the message over stdin and reads OpenClaw, Hermes and AgentOS answers; conversations continue by session id', async()=>{
 const {shell,service}=harness();
 shell.hostList=[hostA,hostB];
 shell.handler=(hostId,command,stdin)=>{
  if(isDetect(command))return ok(hostId===hostA.id?DETECT_TWO:DETECT_AGENTOS);
  if(command.script.includes('openclaw agent'))return ok('agentos-remote: diagnostics on stderr\n'+JSON.stringify({result:{payloads:[{text:'OpenClaw 답: '+stdin}],meta:{agentMeta:{}}}}));
  if(command.script.includes('hermes chat'))return ok([JSON.stringify({type:'system',subtype:'init',model:'m',session_id:'20261213_101500_ab12',timestamp:1}),JSON.stringify({type:'text',text:'Hermes ',timestamp:2}),JSON.stringify({type:'text',text:'답',timestamp:3}),'session_id: 20261213_101500_ab12',JSON.stringify({type:'result',session_id:'20261213_101500_ab12',exit_code:0,text:'Hermes 답',timestamp:4})].join('\n'));
  if(command.script.includes('aos chat'))return ok(JSON.stringify({sessionId:'5b0f5c1e-1111-4222-8333-444455556666',runId:'r1',state:'succeeded',steered:false,text:'AgentOS 답',error:null},null,2));
  return ok('');
 };
 await service.detect(owner,hostA.id);await service.detect(owner,hostB.id);
 const overview=await service.overview(owner),agents=overview.hosts.flatMap(host=>host.agents);
 const oc=agents.find(agent=>agent.kind==='openclaw')!,hm=agents.find(agent=>agent.kind==='hermes')!,aos=agents.find(agent=>agent.kind==='agentos')!;

 const first=await service.send({owner},oc.id,{message:'디스크 사용량 정리해 줘'});
 const ocDone=await service.sendWait(first.id);
 assert.equal(ocDone.state,'succeeded');assert.equal(ocDone.text,'OpenClaw 답: 디스크 사용량 정리해 줘');
 assert.match(ocDone.sessionId!,/^agentos-[0-9a-f-]{36}$/);
 const ocCall=shell.calls.find(call=>call.script.includes('openclaw agent'))!;
 assert.equal(ocCall.stdin,'디스크 사용량 정리해 줘');assert.equal(ocCall.args[0],ocDone.sessionId);
 assert.equal(ocCall.script.includes('디스크'),false,'the message never becomes script text');
 assert.match(ocCall.script,/openclaw agent --session-id "\$1" --message-file - --json/);
 // continue the same conversation
 const second=await service.sendWait((await service.send({owner},oc.id,{message:'계속',sessionId:ocDone.sessionId!})).id);
 assert.equal(second.sessionId,ocDone.sessionId);
 assert.equal((await service.overview(owner)).hosts[0]!.agents.find(agent=>agent.id===oc.id)!.sessions[0]!.id,ocDone.sessionId);

 const hmDone=await service.sendWait((await service.send({owner},hm.id,{message:'안녕'})).id);
 assert.deepEqual([hmDone.state,hmDone.text,hmDone.sessionId],['succeeded','Hermes 답','20261213_101500_ab12']);
 const hmCall=shell.calls.find(call=>call.script.includes('hermes chat'))!;
 assert.match(hmCall.script,/hermes chat --oneshot --query-file - --format stream-json --source tool/);assert.deepEqual(hmCall.args,['']);
 await service.sendWait((await service.send({owner},hm.id,{message:'이어서',sessionId:hmDone.sessionId!})).id);
 assert.deepEqual(shell.calls.filter(call=>call.script.includes('hermes chat')).at(-1)!.args,['20261213_101500_ab12']);

 const aosDone=await service.sendWait((await service.send({owner},aos.id,{message:'-n 상태 알려줘'})).id);
 assert.deepEqual([aosDone.state,aosDone.text,aosDone.sessionId],['succeeded','AgentOS 답','5b0f5c1e-1111-4222-8333-444455556666']);
 const aosCall=shell.calls.find(call=>call.script.includes('aos chat'))!;
 assert.equal(aosCall.stdin,'-n 상태 알려줘');assert.match(aosCall.script,/aos chat --json --new -- "\$msg"/);

 // failures come back as failed runs with the reason, not as thrown errors
 shell.handler=(_hostId,command)=>command.script.includes('openclaw agent')?ok(JSON.stringify({result:{payloads:[]},error:{message:'model auth missing',kind:'auth'}}),1):ok('');
 const failed=await service.sendWait((await service.send({owner},oc.id,{message:'x'})).id);
 assert.equal(failed.state,'failed');assert.equal(failed.error,'model auth missing');
 await assert.rejects(service.send({owner},oc.id,{message:'x',sessionId:'bad id; rm -rf /'}),/세션 ID 형식/);
 assert.throws(()=>sendScript('openclaw','$(id)','agentos-1',60),/세션 ID 형식/);
});

test('the SSH transport only execs: no forwarding options, no listening port, stdin only when a command needs it', async()=>{
 const runs:{program:string;args:readonly string[];stdin:unknown}[]=[];
 const config={kind:'ssh' as const,alias:'web1',label:'web1',user:'ubuntu',host:'203.0.113.10',port:2222,source:'manual' as const,hostKey:{type:'ssh-ed25519' as const,key:'AAAAC3NzaC1lZDI1NTE5AAAAIH9',fingerprint:'SHA256:'+'A'.repeat(43)}};
 const shell=new SshRemoteShell({remoteAgentHosts:async()=>[],commandContext:async()=>({config,revision:1,auth:'host-user' as const,env:{PATH:'/usr/bin'},extra:{},knownHosts:'/tmp/agentos-test.known_hosts'}),trackedRun:async(signal:AbortSignal|undefined,work:(signal:AbortSignal)=>Promise<unknown>)=>work(signal??new AbortController().signal)} as never,
  async(program,args,options)=>{runs.push({program,args,stdin:options.stdin});return ok('');});
 for(const script of [DETECT_SCRIPT,sendScript('hermes',undefined,'',60).script]){
  await shell.run(hostA.id,{shell:'sh',script,timeoutMs:1000,maxOutput:1000,...script.includes('hermes chat')?{stdin:'hi'}:{}});
 }
 const [detect,send]=runs;
 for(const run of [detect!,send!]){
  assert.equal(run.program,'/usr/bin/ssh');
  const args=run.args.join(' ');
  for(const flag of ['-L','-R','-D','-W','-w','-A','-X','-Y','-M','-S','-N'])assert.equal(run.args.includes(flag),false,'no '+flag);
  assert.match(args,/ClearAllForwardings=yes/);assert.match(args,/ForwardAgent=no/);assert.match(args,/Tunnel=no/);assert.match(args,/StrictHostKeyChecking=yes/);assert.match(args,/BatchMode=yes/);
  assert.equal(run.args[0],'-T');
 }
 assert.equal(detect!.args.includes('-n'),true,'no stdin for the probe');assert.equal(detect!.stdin,undefined);
 assert.equal(send!.args.includes('-n'),false);assert.equal(send!.stdin,'hi');
 // Every generated script talks to the agent's own CLI on the server; none binds or exposes an address.
 const scripts=[DETECT_SCRIPT,...(['openclaw','hermes','agentos'] as const).flatMap(kind=>[sendScript(kind,undefined,'agentos-1',60).script,...(['install','update','uninstall'] as const).flatMap(action=>planSteps(kind,action,{purge:true},'/x').map(step=>step.script))])];
 for(const script of scripts)for(const banned of ['0.0.0.0','--bind','gateway.bind','ssh -R','ssh -L','socat','nc -l','ufw allow','firewall-cmd'])assert.equal(script.includes(banned),false,banned+' in '+script.slice(0,60));
});

function runContext(role:NativeRunContext['role'],requester:NativeRequester|null,taintedBy?:NativeRequester|null):NativeRunContext{
 return {runId:randomUUID(),sessionId:randomUUID(),role,authority:()=>({requester,taintedBy}),afterRun:()=>{}};
}
const toolText=(result:unknown)=>((result as {content:{text:string}[]}).content[0]!.text);
test('remote_agent tool: main runs only; send/start/stop and proposals need a manager requester; install only proposes', async()=>{
 const {shell,service,events}=harness();
 shell.handler=(_hostId,command)=>isDetect(command)?ok(DETECT_TWO):command.script.includes('openclaw agent')?ok(JSON.stringify({payloads:[{text:'완료'}],meta:{}})):ok('ran');
 await service.detect(owner,hostA.id);
 const ownerRun=runContext('main',{kind:'owner'});
 const listed=toolText(await remoteAgentTool(service,ownerRun).execute('1',{action:'list'},undefined as never));
 assert.match(listed,/web1:openclaw/);assert.match(listed,/web1:hermes/);
 const stranger={kind:'discord',userId:'42',manager:false} as const,manager={kind:'discord',userId:'7',manager:true} as const;
 await assert.rejects(remoteAgentTool(service,runContext('subagent' as NativeRunContext['role'],{kind:'owner'})).execute('1',{action:'list'},undefined as never),code('forbidden'));
 await assert.rejects(remoteAgentTool(service).execute('1',{action:'status',agent:'web1:openclaw'},undefined as never),code('forbidden'));
 // A non-manager may read but not command.
 assert.match(toolText(await remoteAgentTool(service,runContext('main',stranger)).execute('1',{action:'logs',agent:'web1:openclaw',lines:20},undefined as never)),/로그 gateway/);
 for(const action of ['send','start','stop','restart'] as const)await assert.rejects(remoteAgentTool(service,runContext('main',stranger)).execute('1',{action,agent:'web1:openclaw',message:'hi'},undefined as never),code('forbidden'));
 await assert.rejects(remoteAgentTool(service,runContext('main',{kind:'owner'},stranger)).execute('1',{action:'stop',agent:'web1:openclaw'},undefined as never),code('forbidden'),'a run tainted by a non-manager message is refused');
 await assert.rejects(remoteAgentTool(service,runContext('main',stranger)).execute('1',{action:'install',alias:'gpu1',kind:'hermes',reason:'x'},undefined as never),code('forbidden'));
 const sent=toolText(await remoteAgentTool(service,runContext('main',manager)).execute('1',{action:'send',agent:'web1:openclaw',message:'정리해 줘'},undefined as never));
 assert.match(sent,/완료/);assert.match(sent,/새 대화/);
 assert.match(toolText(await remoteAgentTool(service,ownerRun).execute('1',{action:'send',agent:'web1:openclaw',message:'계속'},undefined as never)),/이어감/,'send continues the latest conversation by default');
 shell.calls=[];
 const proposed=toolText(await remoteAgentTool(service,ownerRun).execute('1',{action:'install',alias:'gpu1',kind:'agentos',reason:'소유자가 gpu1에 AgentOS 설치를 요청'},undefined as never));
 assert.match(proposed,/제안했습니다/);assert.equal(shell.calls.length,0,'install only proposes');
 const pending=(await service.overview(owner)).plans;
 assert.equal(pending.length,1);assert.equal(pending[0]!.origin.kind,'agent');assert.equal(pending[0]!.action,'install');
 assert.ok(events.some(event=>event.type==='remote.agent_plan_proposed'));
 assert.match(toolText(await remoteAgentTool(service,ownerRun).execute('1',{action:'install',alias:'gpu1',kind:'agentos',reason:'again'},undefined as never)),/이미 승인을 기다리고/);
 // installRemoteAgents gives the tool to main runs only
 const agent={runTools:(_run:NativeRunContext)=>[] as never[]};
 installRemoteAgents(agent,service);
 assert.deepEqual(agent.runTools(ownerRun).map((tool:{name:string})=>tool.name),['remote_agent']);
 assert.deepEqual(agent.runTools(runContext('subagent' as NativeRunContext['role'],{kind:'owner'})),[]);
});

test('older direct-address registrations stay listed; routes are owner-only and classified', async()=>{
 const legacyItems=[{id:randomUUID(),name:'옛 OpenClaw',type:'openclaw',endpoint:'wss://claw.example.com/',enabled:true,level:'external',health:'ready'}];
 const {service,shell}=harness({legacy:{list:async()=>({items:legacyItems})} as never});
 shell.handler=()=>ok(DETECT_NONE);
 const view=await service.overview(owner);
 assert.deepEqual(view.legacy,{items:legacyItems,error:null});
 const broken=harness({legacy:{list:async()=>{throw new AppError('external_unavailable','외부 시스템 비공개 구성을 읽을 수 없습니다',503);}} as never});
 assert.deepEqual((await broken.service.overview(owner)).legacy,{items:[],error:'외부 시스템 비공개 구성을 읽을 수 없습니다'});

 const app=Fastify();
 let mode:'owner'|'csrf-missing'='owner';
 const auth={ownerPrincipal:async()=>owner,requireOwnerMutation:async()=>{if(mode==='csrf-missing')throw new AppError('forbidden','CSRF',403);return owner;}};
 const routes=new Set<string>();app.addHook('onRoute',route=>{for(const method of [route.method].flat())if(method!=='HEAD')routes.add(method+' '+route.url);});
 registerRemoteAgentRoutes(app,{remoteAgents:service,auth:auth as never});
 await app.ready();
 assert.deepEqual([...routes].sort(),remoteAgentRoutePolicies.map(([method,path])=>method+' '+path).sort(),'every route has a policy row and vice versa');
 assert.equal(remoteAgentRoutePolicies.every(([, ,policy])=>policy==='deny'),true);
 const got=await app.inject({method:'GET',url:'/api/remote-agents'});
 assert.equal(got.statusCode,200);assert.equal(got.headers['cache-control'],'no-store');assert.equal((got.json() as {hosts:unknown[]}).hosts.length,2);
 mode='csrf-missing';
 const refused=await app.inject({method:'POST',url:'/api/remote-agents/plans',payload:{hostId:hostA.id,kind:'openclaw',action:'install'}});
 assert.equal(refused.statusCode,403);
 assert.equal(shell.calls.length,0);
 await app.close();
});
