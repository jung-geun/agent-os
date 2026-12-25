// A Control's agent in a process of its own, on a temporary data directory, so a test can SIGKILL it (native-durable-jobs.test.ts).
// argv: <database> <privateDir> <home> <workspace> <mode> [<command> <extra exec args as JSON>]. One JSON line per step on stdout.
//  exec:    a conversation whose model runs <command> as a background exec, then keeps working (its model request is held).
//  wait:    one whose model starts a sub-agent that never ends and waits for it in the background, then keeps working.
//  recover: a Control that only takes over what the one before left (recoverJobs); its model requests are held.
import {randomUUID} from 'node:crypto';
import {Database,appendEvent} from '@agent-os/db';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {fakeHosts} from './durable-jobs-hosts.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';

import {commandHostPressure,localRunnerScan} from '../../apps/control/src/exec-admission.ts';
// As in the parent fixture: only the ambient host (its pressure, commands of other checkouts) is synthetic.
commandHostPressure.read=async()=>false;localRunnerScan.read=async()=>'';
const [databasePath,privateDir,home,workspace,mode,command,extra]=process.argv.slice(2) as [string,string,string,string,'exec'|'wait'|'recover',string?,string?];
const say=(value:Record<string,unknown>)=>process.stdout.write(JSON.stringify(value)+'\n');
const db=new Database(databasePath);
const store=new PrivateStore(privateDir);await store.initialize();
const never=():Turn=>({hold:new Promise<void>(()=>undefined),text:'never'});
let parentCalls=0;
const model=scriptedModel((request):Turn=>{
 if(mode==='recover'||userTexts(request).some(text=>text.includes('CHILD-TASK')))return never();
 const call=parentCalls++;
 if(mode==='exec')return call===0?{tools:[{name:'exec',args:{command,background:true,...extra?JSON.parse(extra) as Record<string,unknown>:{}}}]}:never();
 if(call===0)return {tools:[{name:'spawn_agent',args:{role:'task',task:'CHILD-TASK: wait here'}}]};
 if(call===1)return {tools:[{name:'wait_agent',args:{runId:/[0-9a-f]{8}-[0-9a-f-]{27}/.exec(toolResults(request).at(-1)!.text)![0],background:true}}]};
 return never();
});
const service=new NativeAgentService(db,{home,workspaceRoot:workspace,protectedRoots:[privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store,durableJobs:{sweepMs:200,pollMs:100,startingMs:500},audit:async(type,payload)=>{await appendEvent(db.sql,{type,payload});}});
await service.start();
if(extra?.includes('"host"'))service.devHosts=fakeHosts(workspace);
await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
if(mode==='recover'){
 await service.recoverJobs();
 say({step:'recovering'});
}else{
 const session=await service.createSession({});
 const accepted=await service.submit(session.id,{message:'run it',idempotencyKey:randomUUID()});
 say({step:'submitted',sessionId:session.id,runId:accepted.runId});
 while(parentCalls<(mode==='exec'?2:3))await new Promise(resolve=>setTimeout(resolve,20));
 say({step:'working'});
}
setInterval(()=>undefined,1000);
