import {test} from 'vitest';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {AppError,type Principal} from '@agent-os/contracts';
import {RemoteAgentService} from '../../apps/control/src/remote-agents.ts';
import type {RemoteHost,RemoteResult,RemoteRun,RemoteShell} from '../../apps/control/src/remote-agents-ssh.ts';
import type {LocalModelConnection,RemoteModelSource} from '../../apps/control/src/remote-agents-models.ts';

/*
 * One job per agent, the next approved plan of the same agent waits in a queue (max 5) and runs in approval order after a fresh
 * verification; other agents run at once; a failed / invalid / cancelled job never blocks the ones behind it; a restart ends waiting
 * jobs as cancelled and never starts them again.
 */

const owner:Principal={id:'owner-1',kind:'owner',permissions:[],prefixes:[]};
const ok=(output:string,code:number|null=0):RemoteResult=>({code,output,truncated:false,timedOut:false,aborted:false});
const code=(value:string)=>(error:unknown)=>{assert.ok(error instanceof AppError,String(error));assert.equal(error.code,value,error.message);return true;};
const host:RemoteHost={id:randomUUID(),alias:'web1',label:'웹 서버',user:'ubuntu',host:'203.0.113.10',port:22,revision:1,hostKey:{type:'ssh-ed25519',fingerprint:'SHA256:'+'A'.repeat(43)},auth:'host-user'};
const DETECT=['detect=1','os=Linux','arch=x86_64','user=ubuntu','systemd=1','openclaw.bin=/home/ubuntu/.npm-global/bin/openclaw','openclaw.version=OpenClaw 2026.12.1','openclaw.config=/home/ubuntu/.openclaw/openclaw.json','openclaw.unit=openclaw-gateway.service','openclaw.service=active',
 'hermes.bin=/home/ubuntu/.local/bin/hermes','hermes.version=Hermes Agent v0.24.1','hermes.home=/home/ubuntu/.hermes','hermes.unit=hermes-gateway.service','hermes.service=inactive','agentos.unit=agentos.service','agentos.service=absent','done=1'].join('\n');
const connection:LocalModelConnection={id:randomUUID(),providerId:'openai',label:'회사 OpenAI 키',methodId:'api-key',status:'configured',models:[{id:'gpt-5.4'}]};

class Shell implements RemoteShell{
 calls:string[]=[];hostList=[host];gate:Promise<void>|null=null;failOpenclaw=false;
 async hosts(){return this.hostList.map(item=>({...item}));}
 async run(_hostId:string,command:RemoteRun){
  if(typeof command.stdin!=='string'&&command.stdin){for await(const chunk of command.stdin())void chunk;}
  if(command.script.includes('P detect 1'))return ok(DETECT);
  this.calls.push(command.script);
  const openclaw=/(^|\n)openclaw |openclaw\.ai/.test(command.script);
  if(openclaw&&this.gate)await this.gate;
  return openclaw&&this.failOpenclaw?ok('boom',1):ok('ok');
 }
}
function setup(){
 const files=new Map<string,string>(),store={files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
 const shell=new Shell();let items=[connection];
 const models:RemoteModelSource={connections:async()=>({items}),catalog:async()=>({items:[{id:'openai',label:'OpenAI',authMethods:[{id:'api-key',label:'API key',kind:'api_key'}]}]}),remoteApiKey:async()=>({providerId:'openai',label:connection.label,key:'sk-test-queue-0123456789'})};
 const make=()=>new RemoteAgentService({store,shell,sourceRoot:'/opt/agentos',sourceTar:()=>Readable.from(['TAR']),models});
 return {shell,store,make,service:make(),dropConnection:()=>{items=[];}};
}
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check:()=>Promise<boolean>|boolean,what:string){for(let index=0;index<400;index++){if(await check())return;await sleep(10);}throw new Error('timed out: '+what);}
const finished=async(service:RemoteAgentService,id:string)=>{await until(async()=>!['queued','running'].includes((await service.jobView(id)).state),'job '+id);await sleep(30);return service.jobView(id);};
const plan=(service:RemoteAgentService,kind:'openclaw'|'hermes',action:'install'|'update'|'uninstall',options:{service?:boolean;purge?:boolean}={})=>service.preparePlan(owner,{hostId:host.id,kind,action,options});
const approve=(service:RemoteAgentService,item:{id:string;hash:string},confirm?:string)=>service.approvePlan(owner,item.id,{hash:item.hash,...confirm?{confirm}:{}});
const hold=()=>{let open!:()=>void;const gate=new Promise<void>(resolve=>{open=resolve;});return {gate,open};};

test('the same agent queues in approval order, another agent runs at once, a waiting job can be cancelled, and the view shows who waits',async()=>{
 const {shell,service}=setup();await service.detect(owner,host.id);
 const {gate,open}=hold();shell.gate=gate;
 const [a,b,c,d]=[await plan(service,'openclaw','update'),await plan(service,'openclaw','install',{service:true}),await plan(service,'openclaw','install',{service:false}),await plan(service,'hermes','install',{service:true})];
 const first=await approve(service,a);assert.equal(first.state,'running');
 const second=await approve(service,b),third=await approve(service,c);
 assert.equal(second.state,'queued');assert.equal(second.queuedBehind,'OpenClaw 업데이트');
 assert.equal(third.state,'queued');assert.equal(third.queuedBehind,'OpenClaw 설치','behind the one right before it');
 // Another agent of the same server is not held back by the queue.
 const hermes=await approve(service,d);assert.equal(hermes.state,'running');assert.equal((await finished(service,hermes.id)).state,'succeeded');
 const overview=await service.overview(owner),view=overview.hosts[0]!.agents.find(item=>item.kind==='openclaw')!;
 assert.match(view.busy??'',/OpenClaw 업데이트/);assert.deepEqual(view.queued,['OpenClaw 설치','OpenClaw 설치']);
 assert.equal(overview.jobs.filter(job=>job.state==='queued').length,2);
 assert.ok((await service.approvalFeed()).find(item=>item.id===b.id)!.job?.state==='queued');
 await assert.rejects(service.manage({owner},view.id,{action:'start'}),code('revision_conflict'),'short management actions still answer 409');
 // A waiting job is cancelled alone, without having run.
 const callsBefore=shell.calls.length;
 const cancelled=await service.cancelJob(owner,second.id);assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.steps.every(step=>step.state==='cancelled'),true);
 open();
 assert.equal((await finished(service,first.id)).state,'succeeded');
 const last=await finished(service,third.id);assert.equal(last.state,'succeeded');
 assert.equal((await service.jobView(second.id)).state,'cancelled');
 assert.ok(Date.parse(last.startedAt)>=Date.parse((await service.jobView(first.id)).endedAt!),'ran after the first had ended');
 assert.ok(shell.calls.length>callsBefore);
 assert.equal((await service.overview(owner)).hosts[0]!.busy,null);
});

test('approval order is run order, and a failed job does not stop the next one',async()=>{
 const {shell,service}=setup();await service.detect(owner,host.id);
 const {gate,open}=hold();shell.gate=gate;shell.failOpenclaw=true;
 const plans=[await plan(service,'openclaw','update'),await plan(service,'openclaw','install',{service:true}),await plan(service,'openclaw','install',{service:false})];
 // Approved in the order 3, 1, 2.
 const jobs=[await approve(service,plans[2]!),await approve(service,plans[0]!),await approve(service,plans[1]!)];
 shell.gate=gate;open();
 const done=[];for(const job of jobs)done.push(await finished(service,job.id));
 assert.deepEqual(done.map(job=>job.state),['failed','failed','failed'],'each failed on its own, none was skipped');
 assert.deepEqual(done.map(job=>job.planId),[plans[2]!.id,plans[0]!.id,plans[1]!.id]);
 for(let index=1;index<done.length;index++)assert.ok(Date.parse(done[index]!.startedAt)>=Date.parse(done[index-1]!.endedAt!),'in approval order');
});

test('verified again right before it runs: only the job whose plan no longer holds ends (invalidated), the ones behind it still run',async()=>{
 const {shell,service,dropConnection}=setup();await service.detect(owner,host.id);
 const {gate,open}=hold();shell.gate=gate;
 const running=await plan(service,'openclaw','update');
 const model=await service.preparePlan(owner,{hostId:host.id,kind:'openclaw',action:'model',connectionId:connection.id});
 const after=await plan(service,'openclaw','install',{service:true});
 await approve(service,running);const queuedModel=await approve(service,model),queuedAfter=await approve(service,after);
 assert.equal(queuedModel.state,'queued');
 dropConnection();open();
 const modelJob=await finished(service,queuedModel.id);
 assert.equal(modelJob.state,'cancelled');assert.match(modelJob.error??'',/모델 연결/);
 const state=(await service.approvalFeed()).find(item=>item.id===model.id)!;assert.equal(state.state,'invalidated');
 assert.equal((await finished(service,queuedAfter.id)).state,'succeeded');
 assert.equal(shell.calls.some(script=>script.includes('sk-test-queue')),false);
});

test('at most 5 wait per agent; the sixth is refused with 409 and the queue works after the refusal',async()=>{
 const {shell,service}=setup();await service.detect(owner,host.id);
 const {gate,open}=hold();shell.gate=gate;
 const plans=[await plan(service,'openclaw','update'),await plan(service,'openclaw','install',{service:true}),await plan(service,'openclaw','install',{service:false}),await plan(service,'openclaw','uninstall'),await plan(service,'openclaw','uninstall',{purge:true})];
 const agentPlans=[(await service.agentPropose({actor:'a',requester:'r'},{alias:'web1',kind:'openclaw',action:'install',service:true,reason:'x'})).plan,(await service.agentPropose({actor:'a',requester:'r'},{alias:'web1',kind:'openclaw',action:'install',service:false,reason:'x'})).plan];
 const all=[...plans,...agentPlans];const jobs=[];
 for(const item of all.slice(0,6))jobs.push(await approve(service,item,item.options.purge?'web1':undefined));
 assert.deepEqual(jobs.map(job=>job.state),['running','queued','queued','queued','queued','queued']);
 await assert.rejects(approve(service,all[6]!),code('revision_conflict'));
 assert.equal((await service.getPlan(owner,all[6]!.id)).state,'pending','the refused plan stays pending');
 // Other agents are unaffected by a full queue.
 assert.equal((await approve(service,await plan(service,'hermes','install',{service:true}))).state,'running');
 open();
 for(const job of jobs)assert.equal((await finished(service,job.id)).state,'succeeded');
 assert.equal((await approve(service,all[6]!)).state,'running','a free agent takes the plan again');
});

test('after a Control restart waiting and running jobs end as cancelled and nothing starts again',async()=>{
 const {shell,store,make,service}=setup();await service.detect(owner,host.id);
 const {gate}=hold();shell.gate=gate;
 const a=await plan(service,'openclaw','update'),b=await plan(service,'openclaw','install',{service:true});
 const running=await approve(service,a),queued=await approve(service,b);
 assert.equal(queued.state,'queued');
 // The old instance is abandoned without closing (a crash); a new one reads the same state file.
 const calls=shell.calls.length;
 const next=make();
 const jobs=(await next.overview(owner)).jobs;
 for(const id of [running.id,queued.id]){const job=jobs.find(item=>item.id===id)!;assert.equal(job.state,'cancelled');assert.match(job.error??'',/재시작/);}
 const feed=await next.approvalFeed();
 assert.equal(feed.find(item=>item.id===b.id)!.job?.state,'cancelled');
 await sleep(60);assert.equal(shell.calls.length,calls,'no automatic run after the restart');
 assert.equal((await next.overview(owner)).hosts[0]!.busy,null);
 assert.ok(store.files.size>0);
});

test('closing the service ends waiting jobs without running them',async()=>{
 const {shell,service}=setup();await service.detect(owner,host.id);
 const {gate,open}=hold();shell.gate=gate;
 const a=await plan(service,'openclaw','update'),b=await plan(service,'openclaw','install',{service:true});
 await approve(service,a);const queued=await approve(service,b);
 const closing=service.close();open();await closing;
 assert.equal((await service.jobView(queued.id)).state,'cancelled');
});
