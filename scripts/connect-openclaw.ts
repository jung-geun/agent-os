import {parseArgs} from 'node:util';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AppError} from '@agent-os/contracts';
import {defaultHome,readPrivateConfig,PrivateStore} from '../apps/control/src/config.ts';
import {createStandaloneControlConnection,standaloneControlPath} from '../apps/control/src/standalone-control.ts';

export async function connectOpenClaw(args:string[]){
 const {values}=parseArgs({args,options:{home:{type:'string'},label:{type:'string'},'connection-id':{type:'string'},computer:{type:'boolean'},vm:{type:'boolean'},help:{type:'boolean'}},strict:true,allowPositionals:false});
 if(values.help)return {usage:'pnpm exec tsx scripts/connect-openclaw.ts [--home AGENTOS_HOME] [--label LABEL] [--connection-id UUID] [--computer] [--vm]',behavior:'Creates an AgentOS presentation-only credential by default. --computer explicitly grants the isolated AgentOS computer surface; --vm explicitly grants access to separately owner-leased macOS VMs. Both flags work when reusing --connection-id without rotating the token; neither creates a VM lease. Does not change or start OpenClaw.'};
 const home=resolve(values.home??defaultHome()),config=await readPrivateConfig(home),store=new PrivateStore(join(home,'private'));
 const connection=await createStandaloneControlConnection(store,{id:values['connection-id'],label:values.label,computer:values.computer,vm:values.vm});
 const endpoint='http://127.0.0.1:'+config.controlPort+standaloneControlPath;
 return {connectionId:connection.id,label:connection.label,capabilities:connection.capabilities,tokenFile:connection.tokenFile,endpoint,openclawConfig:{plugins:{entries:{'agent-os-standalone-control':{enabled:true,config:{endpoint,tokenFile:connection.tokenFile}}}}},instructions:'Load the agent-os-standalone-control plugin from this repository using the official OpenClaw CLI, then apply this public config snippet explicitly. No source process was adopted or changed.'};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{console.log(JSON.stringify(await connectOpenClaw(process.argv.slice(2)),null,2));}
 catch(error){console.error(error instanceof AppError?error.code+': '+error.message:'Standalone connection provisioning failed; inspect the host configuration and private file permissions. No OpenClaw configuration was changed.');process.exitCode=1;}
}
