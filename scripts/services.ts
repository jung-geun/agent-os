import {activeMaintenanceMarker,removeMaintenanceMarker,transientMaintenanceMarker} from '../apps/control/src/operator.ts';
import {StartupFailure} from './agentos-cli/startup-failure.ts';
import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {request as httpRequest} from 'node:http';
import {chmod,open,lstat,readFile,unlink,mkdir,realpath,rename} from 'node:fs/promises';
import {homedir,userInfo} from 'node:os';
import {fileURLToPath} from 'node:url';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {Database} from '@agent-os/db';
import {createSandboxRuntime,prepareGateway,startGateway,stopGateway,inspectGateway,type GatewayConfig} from '@agent-os/runtime';
import {PrivateStore,assertPortAvailable,readPrivateConfig,xdgDir,type AppConfig} from '../apps/control/src/config.ts';
import {mem0ProviderSecret,prepareMem0Secrets,setupMem0} from '../apps/control/src/mem0-setup.ts';
import {command,hostEnvironment,userManagerEnvironment,type CommandResult} from './doctor.ts';
import {requireSupportedNodeRuntime} from '@agent-os/contracts/node-runtime';
import {releaseComputeReservation,mainSandboxRecord} from '../apps/control/src/compute-budget.ts';
import lockfile from 'proper-lockfile';
import {assertRetiredHostStopped,RetiredMainFence} from '../apps/control/src/retired-main.ts';
import {assertRetiredMediaSettled} from '../apps/control/src/retired-media.ts';
import {entryNodeFlags,logicalInstallRoot,serviceInstallRoot} from './install-root.ts';
import {entryEndsWith,entryForms,entryMatches,resolveEntry} from './entry-command.ts';
import {GenerationSupervisor,controlEntry,generationMode,releasePrefixOf} from './generation-supervisor.ts';
import {generationsFileName,readGenerationsFile} from './control-generations.ts';
import {readCurrent,reconcileReadyRelease} from './agentos-cli/package-release.ts';
import {chooseSupervisor,programOnPath,supervisorImplementation} from './rust-supervisor.ts';
import {adoptingSupervisor,routedServiceRoot,routedSupervisor,routerCommand} from './supervisor-handover.ts';
import {stopMetricsCollectors} from '../apps/control/src/prometheus-runtime.ts';

// An npm-installed active release is named through <home>/current (scripts/install-root.ts); a checkout is its own path.
export const repoRoot=routedServiceRoot(logicalInstallRoot(fileURLToPath(new URL('../',import.meta.url))));
export const gatewayConfiguration=(config:AppConfig):GatewayConfig=>({home:config.home,privateDir:config.privateDir,port:config.gatewayPort,bindHost:config.gatewayBindHost,dockerContext:config.dockerContext,callbackEndpoint:config.gatewayCallbackEndpoint,hostGatewayIp:config.gatewayHostGatewayIp});
/**
 * The Docker image's variables (AGENTOS_EDITION=container, AGENT_OS_LISTEN_HOST, AGENT_OS_ORIGIN; apps/control/src/config.ts) for the
 * services the supervisor starts with a clean environment: without them Control would listen on 127.0.0.1 of the container and
 * expect the native origin. Passed only in the image; a native install never gets them.
 */
export function imageEnvironment(env:NodeJS.ProcessEnv=process.env):Record<string,string>{
 if(env.AGENTOS_EDITION?.trim().toLowerCase()!=='container')return {};
 return Object.fromEntries((['AGENTOS_EDITION','AGENT_OS_LISTEN_HOST','AGENT_OS_ORIGIN'] as const).flatMap(key=>env[key]?[[key,env[key]!]]:[]));
}
export const configuredHostEnvironment=(config:AppConfig,extra:Record<string,string>={})=>{const env=hostEnvironment({...extra,...(config.dockerContext?{DOCKER_CONTEXT:config.dockerContext}:{})});if(config.dockerContext)delete env.DOCKER_HOST;return env;};
export async function composeEnvironment(config:AppConfig){const extra:Record<string,string>={AGENT_OS_PRIVATE:config.privateDir,AGENT_OS_MEM0_PORT:String(config.mem0Port)};const restored=await new PrivateStore(config.privateDir).get('restore-volumes.json');if(restored){const value=z.object({postgres:z.string().regex(/^agent-os-qa-[a-f0-9-]+-postgres$/),history:z.string().regex(/^agent-os-qa-[a-f0-9-]+-history$/),backup_id:z.uuid()}).strict().parse(JSON.parse(restored));extra.AGENT_OS_POSTGRES_VOLUME=value.postgres;extra.AGENT_OS_MEM0_HISTORY_VOLUME=value.history;}return configuredHostEnvironment(config,extra);}
/** The Control database is one owner-private SQLite file; absence means no installation state exists yet (first `up` creates and migrates it). */
export async function controlDatabasePresent(config:AppConfig){try{const info=await lstat(config.databasePath);if(info.isSymbolicLink()||!info.isFile()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0)throw new Error('Control database must be an owner-only 0600 regular file: '+config.databasePath);return true;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}}
export async function checked(program:string,args:string[],options:Parameters<typeof command>[2]={}){const result=await command(program,args,{...options,cwd:options.cwd??repoRoot});if(result.code!==0)throw new Error(program+' failed (exit '+result.code+'); inspect private service logs; arguments/output withheld');return result.stdout;}
export async function compose(config:AppConfig,args:string[]){
 if(args.some(arg=>['up','stop','down','start','restart','kill','rm'].includes(arg))){
  const env=configuredHostEnvironment(config),ids=(await checked('docker',['ps','-aq','--filter','label=com.docker.compose.project=agent-os'],{env})).trim().split('\n').filter(Boolean);
  if(ids.length){const containers=JSON.parse(await checked('docker',['inspect',...ids],{env})) as {Config:{Labels:Record<string,string>};Mounts:{Source:string;Destination:string}[]}[];
   for(const container of containers){const service=container.Config.Labels['com.docker.compose.service'];if(!['postgres','mem0'].includes(service??''))throw new Error('Unexpected container in agent-os project; no changes made');const secret=container.Mounts.find(mount=>mount.Destination==='/run/secrets/'+(service==='postgres'?'postgres_password':'openai_api_key'));if(!secret||secret.Source!==join(config.privateDir,service==='postgres'?'postgres-password':'openai-api-key'))throw new Error('Compose project belongs to another AgentOS home; use its home or a separate Docker context');}
  }
 }
 return checked('docker',['compose','-p','agent-os','-f',join(repoRoot,'infra/compose.yaml'),...args],{env:await composeEnvironment(config),timeout:300000,maxOutput:8*1024*1024});
}
/**
 * Docker is required on macOS (sandbox gateway, Mem0, retired runtimes). A Linux host may run AgentOS without it: there is no
 * sandbox gateway there and Mem0 is optional, so the compose steps (render, ps, stop) are skipped when no Docker engine answers.
 * Mem0, when configured, still needs Docker and fails as before.
 */
export async function dockerEngineAvailable(config:AppConfig,platform:NodeJS.Platform=process.platform):Promise<boolean>{
 // Without the program there is nothing to ask; launchd's PATH may lack it, and that must not stop AgentOS from starting or stopping.
 if(!programOnPath('docker'))return false;
 if(platform==='darwin')return true;
 try{return (await command('docker',['info','--format','{{.ServerVersion}}'],{env:configuredHostEnvironment(config),timeout:10000})).code===0;}catch{return false;}
}
/**
 * Whether compose can be asked about Mem0, the only thing it runs. Without Mem0 set up, a Docker that lacks the compose plugin (or does
 * not answer) is no reason for AgentOS not to start, report or stop; with it, the problem shows as an error.
 */
export async function composeAvailable(config:AppConfig):Promise<boolean>{
 if(!await dockerEngineAvailable(config))return false;
 if((await new PrivateStore(config.privateDir).get(mem0ProviderSecret))?.trim())return true;
 try{return (await command('docker',['compose','ls','-q'],{env:configuredHostEnvironment(config),timeout:10000})).code===0;}catch{return false;}
}
export async function renderCompose(config:AppConfig,memory:boolean){const rendered=await compose(config,[...(memory?['--profile','memory']:[]),'config','--format','json']);const document=JSON.parse(rendered) as {name:string;services:Record<string,{ports?:{host_ip?:string;published?:string|number}[]}>};if(document.name!=='agent-os')throw new Error('Unexpected Compose project');for(const service of Object.values(document.services))for(const port of service.ports??[])if(port.host_ip!=='127.0.0.1')throw new Error('Compose must publish only loopback ports');return document;}
const RecordSchema=z.object({pid:z.number().int().positive(),started:z.string(),command:z.string(),executable:z.string(),entry:z.string(),home:z.string(),supervision:z.enum(['standalone','foreground']).optional()}).strict();
type ProcessRecord=z.infer<typeof RecordSchema>;
type ServiceName='control'|'host-bridge'|'supervisor';
const entries={control:'apps/control/src/main.ts','host-bridge':'.build/host-bridge/host-bridge',supervisor:'scripts/agent-os.ts'};
/** The Rust bridge is its own executable (built by `pnpm host-bridge:build`); Control and the supervisor run under the pinned Node. */
const executableFor=(name:ServiceName)=>name==='host-bridge'?join(repoRoot,entries[name]):process.execPath;
/** A pre-Rust bridge record (Node running the TypeScript entry) stays acceptable so a cutover can positively identify and stop it. */
const legacyBridgeRecord=(data:{entry:string;executable:string})=>data.executable===process.execPath&&data.entry===join(repoRoot,'apps/host-bridge/src/main.ts');
/**
 * Linux start identity: field 22 of /proc/<pid>/stat, the start time in clock ticks since boot. `ps -o lstart` there is boot time
 * (wall clock) plus that, so it moves whenever the clock is stepped — chronyd right after boot did, and the supervisor took its own
 * record for someone else's and withdrew (AgentOS OS VM, 2026-12-13). The tick count never moves for a living process.
 */
export function linuxStartTicks(stat:string):string|undefined{
 const close=stat.lastIndexOf(')');if(close<0)return;
 const fields=stat.slice(close+2).trim().split(/\s+/);// fields[0] is field 3 (state), so field 22 is fields[19]
 const ticks=fields[19];return ticks&&/^\d+$/.test(ticks)?'boot+'+ticks:undefined;
}
async function linuxStarted(pid:number):Promise<string|undefined>{try{return linuxStartTicks(await readFile('/proc/'+pid+'/stat','utf8'));}catch{return undefined;}}
export async function processIdentity(pid:number){const env=hostEnvironment({LANG:'C',LC_ALL:'C'});const [a,b,ticks]=await Promise.all([command('/bin/ps',['-p',String(pid),'-o','lstart='],{env}),command('/bin/ps',['-p',String(pid),'-o','command='],{env}),process.platform==='linux'?linuxStarted(pid):Promise.resolve(undefined)]);if(a.code===0&&b.code===0)return {started:ticks??a.stdout.trim(),command:b.stdout.trim()};try{process.kill(pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')return;throw new Error('Process identity is unavailable; ownership takeover refused');}throw new Error('A live process could not be identified; ownership takeover refused');}
export async function inspectService(config:AppConfig,name:ServiceName):Promise<ProcessRecord|undefined>{let data;try{const path=join(config.privateDir,name+'-process.json'),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0)throw new Error('Unsafe process record');data=RecordSchema.parse(JSON.parse(await readFile(path,'utf8')));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}const actual=await processIdentity(data.pid);if(data.home!==config.home||!((data.entry===join(repoRoot,entries[name])&&data.executable===executableFor(name))||(name==='host-bridge'&&legacyBridgeRecord(data))||(name==='control'&&data.executable===process.execPath&&await generationEntry(config,data.entry))))throw new Error('Service record belongs to a different installation');return actual?.started===data.started&&actual.command===data.command?data:undefined;}
/**
 * Generation mode (generation-supervisor.ts): the active Control may run from another release of this home than the supervisor's own
 * root (a zero-downtime update started it from <home>/releases/<new version>); its record names that release's entry.
 */
async function generationEntry(config:AppConfig,entry:string){
 if(!entryEndsWith(entry,controlEntry))return false;
 const root=entry.slice(0,-controlEntry.length-1),releases=await realpath(join(config.home,'releases')).catch(()=>null),real=await realpath(root).catch(()=>null);
 return Boolean(releases&&real&&real.startsWith(releases+'/')&&releasePrefixOf(real));
}
/** private/control-process.json for the active generation (its entry under its own release root). */
export async function recordGeneration(config:AppConfig,pid:number,entry:string){
 const identity=await processIdentity(pid);
 if(!identity||!identity.command.startsWith(process.execPath+' ')||!entryMatches(identity.command,entry)||!identity.command.includes(config.home))throw new Error('control generation exited or has a different executable/state-path identity');
 await new PrivateStore(config.privateDir).set('control-process.json',JSON.stringify({...identity,pid,executable:process.execPath,entry,home:config.home}));
}
/** The supervisor's generation side (router + generations) while it runs in generation mode; undefined otherwise. */
export function generationHost(config:AppConfig,report:{info(line:string):Promise<void>},mode:Awaited<ReturnType<typeof generationMode>>){
 return new GenerationSupervisor({config,root:repoRoot,mode,...routedSupervisor()?{router:{
  listen:()=>routerCommand({op:'listen'}),setTarget:async target=>{await routerCommand({op:'target',target});},close:async()=>{await routerCommand({op:'close'});}
 }}:{},log:line=>report.info(line),identity:pid=>processIdentity(pid),recordControl:(pid,entry)=>recordGeneration(config,pid,entry),
  env:extra=>configuredHostEnvironment(config,{...imageEnvironment(),AGENT_OS_HOME:config.home,AGENT_OS_CONTROL_URL:'http://127.0.0.1:'+config.controlPort,...extra})});
}
export async function recordProcess(config:AppConfig,name:ServiceName,pid:number){const identity=await processIdentity(pid),entry=join(repoRoot,entries[name]),executable=executableFor(name);if(!identity||(name==='supervisor'?pid!==process.pid:!identity.command.startsWith(executable+' ')||!entryMatches(identity.command,entry)||!identity.command.includes(config.home)))throw new Error(name+' exited or has a different executable/state-path identity');const store=new PrivateStore(config.privateDir);await store.set(name+'-process.json',JSON.stringify({...identity,pid,executable,entry,home:config.home,...name==='supervisor'?{supervision:process.env.AGENT_OS_SUPERVISOR_MODE==='standalone'?'standalone':'foreground'}:{}}));}
/**
 * The host bridge is its own owner-only executable and Control is started only after it answers. A source install on Linux builds it
 * with cargo (scripts/install-linux.sh); without Rust it is missing and the supervisor cannot start Control (Ubuntu 24.04, 2026-12-13).
 */
export function bridgeMissingMessage(platform:NodeJS.Platform=process.platform,path=executableFor('host-bridge')){
 return 'Host bridge executable is missing or not owner-only ('+path+'); Control is started only after it, so AgentOS cannot start. '
  +(platform==='linux'?'Install Rust 1.78+ (rustup: https://rustup.rs; Ubuntu: sudo apt-get install cargo-1.85; Fedora: sudo dnf install cargo) and run scripts/install-linux.sh again, or pnpm host-bridge:build':'Build it on a developer machine (pnpm host-bridge:build) and ship it with the release');
}
async function assertBridgeExecutable(){const info=await lstat(executableFor('host-bridge')).catch(()=>undefined);if(!info?.isFile()||info.isSymbolicLink()||info.uid!==process.getuid?.()||(info.mode&0o022)!==0||(info.mode&0o100)===0)throw new Error(bridgeMissingMessage());}
export async function startService(config:AppConfig,name:ServiceName){
 if(await inspectService(config,name))return;
 // Checked before the log is opened: a missing bridge leaves no empty host-bridge.log behind and its reason goes to the supervisor log.
 if(name==='host-bridge')await assertBridgeExecutable();
 const supervisorEnv=name==='supervisor'?Object.fromEntries(['AGENTOS_SUPERVISOR','AGENTOS_ZERO_DOWNTIME'].flatMap(key=>process.env[key]!==undefined?[[key,process.env[key]!]]:[])):{};
 const env=configuredHostEnvironment(config,{...imageEnvironment(),...supervisorEnv,AGENT_OS_HOME:config.home,AGENT_OS_CONTROL_URL:'http://127.0.0.1:'+config.controlPort,...name==='supervisor'?{AGENT_OS_SUPERVISOR_MODE:'standalone'}:{}});
 const routed=name==='supervisor'&&(await generationMode(config,repoRoot,env)).on&&(await chooseSupervisor(config,repoRoot,{env})).implementation==='node';
 const root=routed?await realpath(repoRoot):repoRoot;
 const args=routed?[...resolveEntry(root,'scripts/supervisor-runner.ts').args,config.home]:name==='host-bridge'?['--agent-os-home',config.home]:[...entryNodeFlags(root),...resolveEntry(root,entries[name]).args,...(name==='supervisor'?['up','--foreground','--home',config.home]:['--agent-os-home',config.home])];
 const log=await open(join(config.privateDir,name+'.log'),constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
 try{const info=await log.stat();if(!info.isFile()||info.uid!==process.getuid?.())throw new Error('Unsafe service log');await log.chmod(0o600);
  const child=spawn(name==='host-bridge'?executableFor(name):process.execPath,args,{cwd:root,env,detached:true,stdio:['ignore',log.fd,log.fd]});
  const started=Promise.withResolvers<void>();child.once('spawn',()=>started.resolve());child.once('error',started.reject);await started.promise;
  if(!child.pid)throw new Error('Service has no PID');if(name!=='supervisor')await recordProcess(config,name,child.pid);child.unref();
 }finally{await log.close();}
}
/** Generation mode: the internal port of the generation whose record this is (the router may be gone: down stops the supervisor first). */
async function controlPortFor(config:AppConfig,pid:number){const state=await readGenerationsFile(config.privateDir);return state?.active?.pid===pid?state.active.port:config.controlPort;}
export async function stopService(config:AppConfig,name:ServiceName){const processRecord=await inspectService(config,name);if(!processRecord)return;if(name==='control'){const state=await operator(config,'quiesce',await controlPortFor(config,processRecord.pid));if(!ownedWorkQuiescent(state))throw new Error('Control shutdown refused: owned work is not confirmed quiescent. '+activeWorkSummary(state));await assertRetiredMediaStopped(config);}process.kill(processRecord.pid,'SIGTERM');const deadline=Date.now()+(name==='control'?80000:30000);while(Date.now()<deadline){if(!await inspectService(config,name)){await unlink(join(config.privateDir,name+'-process.json')).catch(()=>{});return;}await delay(100);}throw new Error(name+' did not stop; no forced termination performed');}
export const OperatorStatus=z.object({accepting:z.boolean(),active_runs:z.array(z.object({id:z.string(),state:z.string()}).passthrough()),legacyRuntime:z.object({state:z.enum(['stopped','unsettled']),reason:z.string().nullable()}).nullable().optional(),retiredMedia:z.object({state:z.enum(['settled','unsettled']),reason:z.string().nullable()}).nullable().optional(),runner:z.object({state:z.string(),agents:z.number()}).passthrough()}).passthrough();
export function ownedWorkQuiescent(state:z.infer<typeof OperatorStatus>){return state.active_runs.length===0&&state.retiredMedia?.state==='settled';}
export function activeWorkSummary(state:z.infer<typeof OperatorStatus>){const runs=state.active_runs.map(run=>'isolated '+run.id+' ('+run.state+')');if(state.retiredMedia?.state!=='settled')runs.push('retired media settlement unconfirmed');return runs.join(', ');}
export async function quiesceForShutdown(config:AppConfig,stopActive:boolean){
 let state:z.infer<typeof OperatorStatus>;try{state=await operator(config,'quiesce');}catch(error){if(!stopActive)throw error;state=await operator(config,'stop-active');}
 if(!ownedWorkQuiescent(state)&&!stopActive)throw new Error('Active work: '+activeWorkSummary(state)+'. Finish work or rerun with --stop-active. Use up to resume if admission is still paused.');
 if(!ownedWorkQuiescent(state)){await operator(config,'stop-active');const until=Date.now()+120000;do{state=await operator(config);if(ownedWorkQuiescent(state))break;await delay(250);}while(Date.now()<until);}
 if(!ownedWorkQuiescent(state))throw new Error('Owned operations are not quiescent; services remain running. '+activeWorkSummary(state));
 return state;
}
export async function operator(config:AppConfig,action?:'quiesce'|'resume'|'stop-active',port=config.controlPort) {const token=await new PrivateStore(config.privateDir).get('maintenance-token');if(!token)throw new Error('Operator authentication is not initialized');const response=await fetch('http://127.0.0.1:'+port+'/api/operator/'+(action?'maintenance':'status'),{method:action?'POST':'GET',redirect:'error',headers:{authorization:'Bearer '+token,host:new URL(config.origin).host,...(action?{'content-type':'application/json'}:{})},body:action?JSON.stringify({action}):undefined,signal:AbortSignal.timeout(action==='stop-active'?160000:30000)});if(!response.ok)throw new Error('Local operator endpoint returned '+response.status);return OperatorStatus.parse(await response.json());}
export async function awaitControl(config:AppConfig){
 const deadline=Date.now()+120000;let state:z.infer<typeof OperatorStatus>|undefined;
 while(Date.now()<deadline){
  if(!await inspectService(config,'control'))throw new StartupFailure('Control exited; inspect private/control.log');
  try{state=await operator(config);break;}catch{await delay(500);}
 }
 if(!state)throw new StartupFailure('Authenticated control status timed out; inspect private/control.log');
 if(!state.accepting){if(await activeMaintenanceMarker(new PrivateStore(config.privateDir)))throw new Error('Operator maintenance is active; admission was not resumed');state=await operator(config,'resume');}
 while(Date.now()<deadline){
  if(!await inspectService(config,'control'))throw new StartupFailure('Control exited during reconciliation; inspect private/control.log');
  try{const ready=await fetch('http://127.0.0.1:'+config.controlPort+'/health/ready',{redirect:'error',signal:AbortSignal.timeout(5000)});if(ready.ok){const current=await operator(config);if(current.accepting)return current;}}catch{}
  await delay(500);
 }
 throw new StartupFailure('Control reconciliation/readiness timed out; inspect private/control.log');
}
export async function awaitBridge(config:AppConfig){
 const until=Date.now()+30000;
 while(Date.now()<until){if(!await inspectService(config,'host-bridge'))throw new Error('Host bridge exited; inspect private/host-bridge.log');const token=await new PrivateStore(config.privateDir).get('bridge-token');
  if(token){const result=Promise.withResolvers<boolean>();const request=httpRequest({socketPath:config.hostSocket,path:'/health',method:'GET',headers:{authorization:'Bearer '+token.trim()}},response=>{response.resume();result.resolve(response.statusCode===200);});request.once('error',()=>result.resolve(false));request.setTimeout(3000,()=>request.destroy());request.end();if(await result.promise)return;}
  await delay(100);
 }
 throw new Error('Host bridge recovery/readiness timed out');
}
export async function stopOwnedSandboxes(config:AppConfig){
 if(!await controlDatabasePresent(config))return;
 const gateway=await inspectGateway({home:config.home,privateDir:config.privateDir,port:config.gatewayPort});const db=new Database(config.databasePath);
 try{const active=await db.sql`SELECT id FROM runs WHERE state NOT IN ('queued','succeeded','failed','cancelled','interrupted') LIMIT 1`;const host=await db.sql`SELECT id FROM host_operations WHERE state IN ('pending','running','cancelling','uncertain') OR uncertain_effects=true LIMIT 1`;if(active.length||host.length)throw new Error('Active or uncertain execution remains. Restore control connectivity and explicitly cancel/reconcile before stopping sandboxes');}catch(error){await db.close();throw error;}
 try{const rows=await db.sql`SELECT a.id,s.id AS sandbox_id,s.name,s.upstream_id,s.generation,s.observed_state FROM agents a JOIN sandboxes s ON s.agent_id=a.id WHERE s.observed_state NOT IN ('deleted','stopped') AND NOT(s.upstream_id IS NULL AND s.desired_state='stopped' AND s.observed_state IN ('pending','stopped') AND a.active_run_id IS NULL AND NOT EXISTS(SELECT 1 FROM settings WHERE key='sandbox-spec:'||s.id::text) AND NOT EXISTS(SELECT 1 FROM runs WHERE agent_id=a.id))`;
  if(rows.length&&gateway.state!=='running')throw new Error('Owned sandboxes require the dedicated gateway to confirm stop; start it before down');
  if(!rows.length)return;const runtime=await createSandboxRuntime({gateway:config.gatewayUrl,tlsDir:gateway.paths.tlsDir});
  for(const row of rows){if(!row.upstream_id)throw new Error('Sandbox provisioning identity is unresolved; stop is unconfirmed');const ref={agentId:String(row.id),id:String(row.upstream_id),name:String(row.name),generation:Number(row.generation),workspace:'default' as const};await runtime.stop(ref);const actual=await runtime.inspect(ref);if(actual.state!=='stopped'&&actual.state!=='deleted')throw new Error('Sandbox physical stop unconfirmed');await db.tx(async sql=>{await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:String(row.sandbox_id),generation:Number(row.generation)},actual.state as 'stopped'|'deleted');await sql`UPDATE sandboxes SET observed_state=${actual.state},desired_state='stopped' WHERE id=${row.sandbox_id}`;await sql`UPDATE terminals SET state='lost' WHERE sandbox_id=${row.sandbox_id} AND state IN ('opening','open')`;});}
 }finally{await db.close();}
}
export async function assertRetiredMediaStopped(config:AppConfig){
 if(!await controlDatabasePresent(config))return;const db=new Database(config.databasePath);
 try{await assertRetiredMediaSettled(db,config);}finally{await db.close();}
}
/** What has to be there before the host bridge and Control start (also the `prepare` step of the Rust supervisor, supervisor-step.ts). */
export async function prepareServices(config:AppConfig,isOwner:()=>boolean):Promise<{memory:boolean;note?:string}>{
 requireSupportedNodeRuntime();
 if(await new PrivateStore(config.privateDir).get('main-restore-pending'))throw new Error('Native Main restore rebinding is incomplete. No services were started; resolve the native public-CLI relocation failure before removing private/main-restore-pending. Never edit native SQLite/transcripts or reuse source-home paths.');
 const store=new PrivateStore(config.privateDir);await store.create('maintenance-token',randomBytes(48).toString('base64url'));const memory=(await prepareMem0Secrets(store)).configured;
 if(!isOwner()||await activeMaintenanceMarker(store))throw new Error('Supervisor no longer has startup authority');
 const program=programOnPath('docker'),docker=program&&(memory||await dockerEngineAvailable(config)),notes:string[]=[];
 if(memory&&!program)notes.push('docker is not on PATH: Mem0 is not started');
 if(docker&&memory)await renderCompose(config,memory);
 if(!await controlDatabasePresent(config)&&(await readPrivateConfig(config.home)).postgresPort!==undefined)throw new Error('Pre-SQLite installation: Control data is still in its PostgreSQL database. No services were started and no empty database was substituted; convert it with scripts/migrate-postgres-to-sqlite.ts first.');
 const db=new Database(config.databasePath);try{await db.migrate();await db.tx(async sql=>{const [seeded]=await sql`SELECT key FROM settings WHERE key='deployment_limits_initialized'`;if(!seeded){await sql`UPDATE scheduler_limits SET max_runs=${config.maxRuns},max_sandboxes=${config.maxSandboxes},max_tree_depth=${config.maxDepth},max_root_children=${config.maxChildren},agent_cpu_millicores=${config.cpu*1000},agent_memory_bytes=${config.memoryMiB*1048576},revision=revision+1 WHERE singleton=true`;await sql`INSERT INTO settings(key,value) VALUES('deployment_limits_initialized',${sql.json(true)})`;}});}finally{await db.close();}
 if(!isOwner()||await activeMaintenanceMarker(store))throw new Error('Supervisor no longer has startup authority');
 if(memory&&docker){const mem0=await compose(config,['--profile','memory','ps','-q','mem0']);if(!mem0.trim())await assertPortAvailable(config.mem0Port);await compose(config,['--profile','memory','up','-d','--wait','mem0']);await setupMem0(config,store);}
 if(!isOwner()||await activeMaintenanceMarker(store))throw new Error('Supervisor no longer has startup authority');
 const gateway=gatewayConfiguration(config);
 try{await prepareGateway(gateway);await startGateway(gateway,{verifyReady:async paths=>{await createSandboxRuntime({gateway:config.gatewayUrl,tlsDir:paths.tlsDir});}});}
 catch(error){if(program)throw error;notes.push('docker is not on PATH and the sandbox gateway did not start: '+(error instanceof Error?error.message:String(error)));}
 if(!isOwner()||await activeMaintenanceMarker(store))throw new Error('Supervisor no longer has startup authority');
 return {memory,...notes.length?{note:notes.join('; ')}:{}};
}
async function upServices(config:AppConfig,isOwner:()=>boolean,generations?:GenerationSupervisor){
 const store=new PrivateStore(config.privateDir),{memory}=await prepareServices(config,isOwner);
 await startService(config,'host-bridge');await awaitBridge(config);if(!isOwner()||await activeMaintenanceMarker(store))throw new Error('Supervisor no longer has startup authority');if(generations)await generations.ensure();else{if(!await inspectService(config,'control'))await assertPortAvailable(config.controlPort);await startService(config,'control');}if(!isOwner()||await activeMaintenanceMarker(store))throw new Error('Supervisor no longer has startup authority');await awaitControl(config);
 return {memory:memory?'configured':'not_configured',...(await operator(config))};
}
export async function up(config:AppConfig){
 requireSupportedNodeRuntime();const store=new PrivateStore(config.privateDir);if(await store.get('main-restore-pending'))throw new Error('Native Main restore is incomplete; no supervisor was started');
 await unlink(join(config.privateDir,'operator-paused')).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
 if(!await inspectService(config,'supervisor'))try{await startService(config,'supervisor');}catch(error){throw new StartupFailure('Owned supervisor could not start',{cause:error});}
 const until=Date.now()+180000;while(Date.now()<until){const owner=await inspectService(config,'supervisor');if(owner&&await inspectService(config,'control')){const state=await awaitControl(config);return {memory:await store.get('mem0-api-key')?'configured':'not_configured',...state,supervisor:{state:'running',pid:owner.pid,mode:owner.supervision??'foreground'}};}await delay(250);}
 const last=await lastSupervisorError(store);
 throw new StartupFailure('Owned supervisor/control readiness timed out; inspect private/supervisor.log and private/control.log'+(last?'. Last supervisor error ('+last.at+(last.count>1?', '+last.count+'×':'')+'): '+last.message:'')+'. No unrelated process was stopped.');
}
const SupervisorError=z.object({message:z.string(),at:z.string(),count:z.number().int().positive()});
/** The supervisor's latest recovery failure as kept in supervisor-state.json (undefined when it has none or the file is unreadable). */
export async function lastSupervisorError(store:PrivateStore){
 try{const raw=await store.get('supervisor-state.json');if(!raw)return;const parsed=z.object({lastError:SupervisorError.optional()}).safeParse(JSON.parse(raw));return parsed.success?parsed.data.lastError:undefined;}catch{return;}
}
/**
 * One timestamped line in private/<name>.log (owner-only, O_NOFOLLOW). The supervisor writes its start, its readiness and its failures
 * here in every mode: under systemd/launchd its stdout goes to the journal / launchd.log, so without this a supervisor that runs but
 * never starts Control left no file log at all (remote Ubuntu install, 2026-12-13).
 */
export async function appendServiceLog(config:AppConfig,name:ServiceName,line:string){
 const file=await open(join(config.privateDir,name+'.log'),constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
 try{const info=await file.stat();if(!info.isFile()||info.uid!==process.getuid?.())throw new Error('Unsafe service log');await file.chmod(0o600);await file.write(new Date().toISOString()+' '+line.replace(/[\r\n]+/g,' ')+'\n');}finally{await file.close();}
}
/**
 * The supervisor's reporter: lines go to private/supervisor.log and, unless the supervisor runs standalone (its stdout already is that
 * file), to stdout/stderr for the service manager's journal. A failure that repeats every recovery round (2 s) is written once and then
 * at most once a minute with its count; the latest failure is kept for supervisor-state.json so `up` can name it.
 */
export function supervisorReporter(config:AppConfig,options:{standalone?:boolean;now?:()=>number;write?:(line:string)=>Promise<void>;console?:Pick<Console,'log'|'error'>}={}){
 const standalone=options.standalone??process.env.AGENT_OS_SUPERVISOR_MODE==='standalone',now=options.now??Date.now,out=options.console??console;
 const write=options.write??(line=>appendServiceLog(config,'supervisor',line));
 let last:{message:string;at:string;count:number}|undefined,reported=0;
 const emit=async(line:string,error:boolean)=>{if(!standalone)(error?out.error:out.log)(line);await write(line).catch(()=>{});};
 return {
  info:(line:string)=>emit(line,false),
  /** A recovery attempt ("restarting control"): written only while nothing is failing, so a failing retry every 2 s adds no lines. */
  attempt:(line:string)=>last?Promise.resolve():emit(line,false),
  async failure(message:string){
   const time=now(),at=new Date(time).toISOString();
   if(last?.message===message){last={...last,at,count:last.count+1};if(time-reported<60000)return;reported=time;await emit(message+' (repeated '+last.count+'×)',true);return;}
   last={message,at,count:1};reported=time;await emit(message,true);
  },
  /** A round succeeded: says so once after failures, and the next failure is reported at once again. */
  async recovered(){if(!last)return;const previous=last;last=undefined;await emit('recovered after '+previous.count+' failed round(s); last error: '+previous.message,false);},
  lastError:()=>last,
 };
}
/** The supervisor this process works for: itself, or the Rust supervisor that started it for one step (supervisor-step.ts). */
let supervisorPid=process.pid;
export function actForSupervisor(pid:number){supervisorPid=pid;}
export async function pauseSupervision(config:AppConfig,reason:string){
 const store=new PrivateStore(config.privateDir);await store.setAtomic('operator-paused',reason);const until=Date.now()+120000;
 while(Date.now()<until){const owner=await inspectService(config,'supervisor');if(!owner||owner.pid===supervisorPid)return;const state=await store.get('supervisor-state.json');if(state){try{const saved=z.object({pid:z.number(),started:z.string(),paused:z.boolean()}).parse(JSON.parse(state));if(saved.pid===owner.pid&&saved.started===owner.started&&saved.paused)return;}catch(error){if(!(error instanceof SyntaxError))throw error;}}await delay(100);}
 throw new Error('Supervisor has not acknowledged maintenance; services remain running');
}
/**
 * Pause reason written when the service manager (systemd / launchd) stopped the supervisor — at logout, reboot or
 * `systemctl --user stop` — rather than an operator `down`. The next supervisor start clears it, so AgentOS comes back after a
 * reboot. An explicit `down` (also used by upgrades and doctor fixes) keeps its own reason and stays down until `up`.
 */
export const serviceStopPause='supervisor-stop';
export async function down(config:AppConfig,stopActive:boolean,reason='down'){
 const store=new PrivateStore(config.privateDir),prior=await activeMaintenanceMarker(store),lease=await transientMaintenanceMarker(reason);
 try{
 await pauseSupervision(config,prior??lease);
 if(await inspectService(config,'control'))await quiesceForShutdown(config,stopActive);
 const supervisor=await inspectService(config,'supervisor');if(supervisor?.supervision==='standalone'&&supervisor.pid!==supervisorPid)await stopService(config,'supervisor');
 await stopOwnedSandboxes(config);await assertRetiredMediaStopped(config);await stopDrainingGenerations(config,stopActive);await stopService(config,'control');await clearGenerations(config);await stopService(config,'host-bridge');
 // The background metrics collector (Prometheus, node_exporter) outlives Control generations; down stops it too (prometheus-runtime.ts).
 await stopMetricsCollectors(config.home).catch(()=>[]);
 // Owned effectors are settled first. Do not stop shared dependencies of an unresolved historical runtime.
 await assertRetiredHostStopped(config);
 if(await controlDatabasePresent(config)){
  const db=new Database(config.databasePath);try{if(await mainSandboxRecord(db.sql)){const gateway=await inspectGateway(gatewayConfiguration(config));if(gateway.state!=='running')throw new Error('Historical sandbox custody cannot be inspected; owned effectors are stopped but shared dependencies retained');const runtime=await createSandboxRuntime({gateway:config.gatewayUrl,tlsDir:gateway.paths.tlsDir});await new RetiredMainFence(db,config,runtime).assertStopped();}}finally{await db.close();}
 }else if((await inspectGateway(gatewayConfiguration(config))).state==='running')throw new Error('Ownership database unavailable; owned effectors are stopped but shared gateway custody is retained');
 await stopGateway(gatewayConfiguration(config));if(await composeAvailable(config))await compose(config,['--profile','memory','stop']);
 if(await store.get('operator-paused')===lease)await store.setAtomic('operator-paused',reason);
 return {state:'stopped',volumes:'retained'};
 }catch(error){
  // Don't reopen a hold created by a different operation, or start something we already stopped.
  if(!prior&&await inspectService(config,'control').catch(()=>undefined)){
   await removeMaintenanceMarker(store,lease).catch(()=>undefined);
   if(!await activeMaintenanceMarker(store).catch(()=>true))await operator(config,'resume').catch(()=>undefined);
  }
  throw error;
 }
}
/**
 * Generation mode: generations still finishing their runs after a zero-downtime update are quiesced and stopped too (down stops the
 * whole installation). Without --stop-active a generation with work refuses, as the active one does.
 */
export async function stopDrainingGenerations(config:AppConfig,stopActive:boolean){
 const state=await readGenerationsFile(config.privateDir);
 for(const item of state?.draining??[]){
  if(!item.pid)continue;
  try{process.kill(item.pid,0);}catch{continue;}
  const identity=await processIdentity(item.pid).catch(()=>undefined);
  if(identity&&(!entryMatches(identity.command,'/'+controlEntry)||!identity.command.includes(config.home)))continue;
  let state=await operator(config,'quiesce',item.port).catch(()=>null);
  if(state&&!ownedWorkQuiescent(state)){
   if(!stopActive)throw new Error('이전 버전 세대 '+item.id+'('+item.version+')가 아직 작업 중입니다: '+activeWorkSummary(state)+'. 끝난 뒤 다시 하거나 --stop-active');
   state=await operator(config,'stop-active',item.port);
  }
  process.kill(item.pid,'SIGTERM');
  const until=Date.now()+120000;
  while(Date.now()<until){try{process.kill(item.pid,0);}catch{break;}await delay(200);}
  if(await processIdentity(item.pid))throw new Error('이전 버전 세대 '+item.id+'이(가) 아직 종료되지 않았습니다. 종료된 뒤 다시 시도하세요.');
 }
}
async function clearGenerations(config:AppConfig){
 if(await readGenerationsFile(config.privateDir))await new PrivateStore(config.privateDir).set(generationsFileName,JSON.stringify({format:1,active:null,draining:[],updatedAt:new Date().toISOString()}));
}
export async function status(config:AppConfig){
 const [control,bridge,gateway,supervisor]=await Promise.all([inspectService(config,'control'),inspectService(config,'host-bridge'),inspectGateway({home:config.home,privateDir:config.privateDir,port:config.gatewayPort}),inspectService(config,'supervisor')]);
 const raw=await composeAvailable(config)?(await compose(config,['--profile','memory','ps','--format','json'])).trim():'';const services:unknown=raw?(raw.startsWith('[')?JSON.parse(raw):raw.split('\n').filter(Boolean).map(line=>JSON.parse(line))):[];
 const lastError=supervisor?await lastSupervisorError(new PrivateStore(config.privateDir)):undefined;
 const generations=await readGenerationsFile(config.privateDir);
 return {supervisor:supervisor?{state:'running',pid:supervisor.pid,mode:supervisor.supervision??'foreground',implementation:supervisorImplementation(supervisor.command),...lastError?{lastError}:{}}:{state:'stopped'},control:control?{state:'running',pid:control.pid}:{state:'stopped'},...generations?.active||generations?.draining.length?{generations:{active:generations.active,draining:generations.draining}}:{},bridge:bridge?{state:'running',pid:bridge.pid}:{state:'stopped'},gateway:{state:gateway.state,pid:gateway.pid},compose:services,runtime:control?await operator(config,undefined,await controlPortFor(config,control.pid)):{legacyRuntime:{state:'unsettled',reason:'control_not_connected'},retiredMedia:{state:'unsettled',reason:'control_not_connected'},runner:{state:'not_connected',agents:0},accepting:false}};
}
export async function supervise(config:AppConfig){
 const report=supervisorReporter(config),mode=process.env.AGENT_OS_SUPERVISOR_MODE==='standalone'?'standalone':'foreground/service manager';
 await report.info('supervisor starting: pid '+process.pid+', '+mode+', node '+process.versions.node+', home '+config.home);
 try{await superviseOwned(config,report);await report.info('supervisor stopped: pid '+process.pid);}
 catch(error){await report.info('supervisor exited with an error: '+(error instanceof Error?error.message:String(error)));throw error;}
}
export async function acquireSupervisorLease(config:AppConfig,compromised:()=>void){
 const path=join(config.privateDir,'supervisor.lock'),acquireUntil=Date.now()+45000;
 while(Date.now()<acquireUntil){
  if(await inspectService(config,'supervisor'))throw new Error('A live supervisor already owns this installation');
  try{
   const release=await lockfile.lock(config.privateDir,{lockfilePath:path,stale:30000,update:10000,retries:0,onCompromised:compromised});
   await chmod(path,0o700).catch(()=>undefined);return release;
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ELOCKED')throw error;await delay(500);}
 }
 throw new Error('Dead supervisor lease has not become recoverable; no live owner was replaced');
}
function generationReadyForHandover(generations:GenerationSupervisor|undefined,root:string){
 const state=generations?.switcher?.state;
 return !!state?.active&&state.active.root===root&&!state.draining.length;
}
async function superviseOwned(config:AppConfig,report:ReturnType<typeof supervisorReporter>){
 let withdrawn=false,stopping=false,transferring=false,probation=adoptingSupervisor();
 const withdraw=()=>{withdrawn=true;stopping=true;};
 const routed=routedSupervisor();
 const release=routed?async()=>{}:await acquireSupervisorLease(config,withdraw);
 if(routed){if(!await routerCommand({op:'lease'}))throw new Error('Supervisor router no longer has the lease');process.once('disconnect',withdraw);}
 const stop=()=>{stopping=true;};process.once('SIGTERM',stop);process.once('SIGINT',stop);const store=new PrivateStore(config.privateDir);let owned:ProcessRecord|undefined;
 // Generation mode (generation-supervisor.ts): decided whenever the services are (re)started, so `down` + `up` applies a changed setting.
 let generations:GenerationSupervisor|undefined,retentionKey:string|undefined;
 try{
  if(await inspectService(config,'supervisor'))throw new Error('A live supervisor acquired ownership first');await recordProcess(config,'supervisor',process.pid);owned=await inspectService(config,'supervisor');let last=Date.now(),initialized=false;
  if(probation){
   if(stopping||await activeMaintenanceMarker(store))throw new Error('Supervisor adoption interrupted');
   const mode=await generationMode(config,repoRoot);
   if(!mode.on||!await inspectService(config,'host-bridge'))throw new Error('Live services could not be adopted');
   generations=generationHost(config,report,mode);
   await generations.adopt(target=>routerCommand({op:'adopt',target}));
   if(stopping||await activeMaintenanceMarker(store))throw new Error('Supervisor adoption interrupted');
   if(!await routerCommand({op:'ready'})||stopping||await activeMaintenanceMarker(store))throw new Error('Supervisor adoption interrupted');
   initialized=true;probation=false;
  }
  // Started again by the service manager after it stopped us (reboot, logout, systemctl stop): resume. An operator `down` stays.
  if(await activeMaintenanceMarker(store)===serviceStopPause)await unlink(join(config.privateDir,'operator-paused')).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
  while(!stopping){
   try{
    const current=await inspectService(config,'supervisor');if(current?.pid!==process.pid||current.started!==owned?.started){withdrawn=true;break;}
    const paused=Boolean(await activeMaintenanceMarker(store)),lastError=report.lastError();await store.set('supervisor-state.json',JSON.stringify({pid:process.pid,started:owned?.started,paused,...generations?{generations:1}:{},implementation:'node',...lastError?{lastError}:{}}));if(paused){await delay(2000);continue;}
    const now=Date.now(),woke=now-last>15000;last=now;
    if(!initialized||programOnPath('docker')&&(await inspectGateway({home:config.home,privateDir:config.privateDir,port:config.gatewayPort})).state==='stopped'){
     if(initialized&&await inspectService(config,'control'))await operator(config,'quiesce');if(stopping)break;
     const mode=await generationMode(config,repoRoot);
     // Switched off (setting, AGENTOS_ZERO_DOWNTIME=off) and no generation runs any more (after down): the router gives the port back.
     if(generations&&!mode.on&&!await inspectService(config,'control').catch(()=>undefined)){await generations.close();generations=undefined;await report.info('zero-downtime generation mode: off ('+mode.reason+')');}
     if(!generations){
      // A Control started the classic way still listens on controlPort: it keeps running until the next down/up.
      const classic=mode.on&&!(await readGenerationsFile(config.privateDir))?.active&&await inspectService(config,'control').catch(()=>undefined);
      if(mode.on&&!classic)generations=generationHost(config,report,mode);
      else if(!initialized&&mode.on)await report.info('generation mode deferred: a Control started without generations is running');
      await report.info('zero-downtime generation mode: '+(generations?'on':'off')+' ('+mode.reason+')');
     }
     await upServices(config,()=>!withdrawn&&!stopping,generations);
     if(!initialized)await report.info('services ready: Control on 127.0.0.1:'+config.controlPort+(generations?' (router → generation '+generations.switcher?.state.active?.id+')':''));initialized=true;
    }else{
     if(woke&&await inspectService(config,'control')){await operator(config,'quiesce');if(stopping)break;await awaitControl(config);}
     if(generations&&!stopping&&!await activeMaintenanceMarker(store)){const before=generations.switcher?.state.active?.id;await generations.tick();if(generations.switcher?.state.active?.id!==before)await awaitControl(config);}
     for(const name of ['host-bridge','control'] as const){if(stopping||await activeMaintenanceMarker(store))break;if(name==='control'&&generations)continue;if(!await inspectService(config,name)){if(name==='host-bridge'&&await inspectService(config,'control'))await operator(config,'quiesce');if(stopping||await activeMaintenanceMarker(store))break;await report.attempt('restarting '+name);await startService(config,name);if(name==='host-bridge')await awaitBridge(config);if(stopping||await activeMaintenanceMarker(store))break;if(await inspectService(config,'control'))await awaitControl(config);}}
    }
    // A cold start can validate an offline switch. The drain-set change also retries deferred pruning under the update lock.
    const release=await readCurrent(config.home);
    if(release){
     // Use the persisted record, not the switcher's in-memory array: forget() changes that before its disk write finishes.
     const generation=await readGenerationsFile(config.privateDir);
     const key=JSON.stringify([release.root,generation?.active?.id,generation?.draining.map(item=>item.id)]);
     if(key!==retentionKey){
      const active=await inspectService(config,'control');
      const entry=active&&await realpath(active.entry).catch(()=>null);
      if(entry===join(release.root,controlEntry)){
       await awaitControl(config);
       if(await reconcileReadyRelease(config.home,release.root).catch(()=>false))retentionKey=key;
      }
     }
    }
    if(routed&&release&&!stopping&&!generations?.switching&&generationReadyForHandover(generations,release.root)){
     transferring=await routerCommand({op:'handover',root:release.root});
     if(transferring){stopping=true;break;}
    }
    await report.recovered();
   }catch(error){await report.failure(error instanceof Error?error.message:'Owned service recovery failed; services retained');}
   if(!stopping)await delay(2000);
  }
  if(!withdrawn&&!transferring&&!probation&&!await activeMaintenanceMarker(store)&&await store.get('supervisor-handoff')!==String(process.pid)&&await inspectService(config,'control')){const state=await operator(config,'quiesce');if(ownedWorkQuiescent(state))await down(config,false,serviceStopPause);else console.error('Admission paused; active or unknown work retained. Explicit down --stop-active is required.');}
 }finally{
  process.off('SIGTERM',stop);process.off('SIGINT',stop);
  process.off('disconnect',withdraw);
  if(!transferring&&!probation&&!withdrawn)await generations?.close().catch(()=>undefined);
  if(!withdrawn){await release();const current=await inspectService(config,'supervisor');if(current?.pid===process.pid&&current.started===owned?.started){await unlink(join(config.privateDir,'supervisor-process.json'));await unlink(join(config.privateDir,'supervisor-state.json')).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}if(await store.get('supervisor-handoff')===String(process.pid))await unlink(join(config.privateDir,'supervisor-handoff'));}
 }
}
const escapeXml=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');

/*
 * Linux: the supervisor as a systemd *user* unit (~/.config/systemd/user/agentos.service), the counterpart of the macOS LaunchAgent.
 * The unit follows infra/os/session/agentos.service (KillMode=process, TimeoutStopSec=200, RestartPreventExitStatus=78, UMask=0077)
 * but runs this checkout directly: <node> --import <tsx loader> scripts/agent-os.ts up --foreground --home <home>, the LaunchAgent's
 * ProgramArguments. Without `loginctl enable-linger` the user manager (and AgentOS) stops when the owner's last session ends.
 */
export interface ServiceHost {
 platform?:NodeJS.Platform;
 /** The account's home (default $HOME). */
 userHome?:string;
 env?:NodeJS.ProcessEnv;
 /** Runs `systemctl --user …` (tests pass a fake). */
 systemctl?:(args:string[],options?:{timeout?:number})=>Promise<CommandResult>;
 /** systemd's linger flags (default /var/lib/systemd/linger). */
 lingerDir?:string;
 user?:string;
}
export const systemdUnitName='agentos.service';
const hostHome=(host:ServiceHost)=>host.userHome??(host.env??process.env).HOME??homedir();
/** `chmod go-w` on `dir` and its parents up to `stop` that this user owns (not recursive; other owners' folders are left alone). */
export async function tightenOwnDirs(dir:string,stop:string){
 const uid=process.getuid?.();
 for(let current=dir;;current=dirname(current)){
  const info=await lstat(current).catch(()=>undefined);
  if(info?.isDirectory()&&!info.isSymbolicLink()&&info.uid===uid&&info.mode&0o022)await chmod(current,info.mode&0o7755&~0o022);
  if(current===stop||dirname(current)===current||!current.startsWith(stop))break;
 }
}
export const systemdUnitPath=(host:ServiceHost={})=>join(xdgDir((host.env??process.env).XDG_CONFIG_HOME,join(hostHome(host),'.config')),'systemd','user',systemdUnitName);
const noControl=(value:string)=>{if(/[\u0000-\u001f\u007f]/.test(value))throw new Error('A path in the systemd unit contains a control character; no unit was written');return value;};
/** One ExecStart= argument: double-quoted, backslash/quote escaped, % (specifier) and $ (variable) doubled. */
export const systemdExecArg=(value:string)=>'"'+noControl(value).replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%').replaceAll('$','$$$$')+'"';
/** One Environment= assignment (no variable expansion there, but specifiers are expanded). */
const systemdEnvArg=(name:string,value:string)=>'"'+name+'='+noControl(value).replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%')+'"';
/** The supervisor command of the install at `root` (default: this one) for `home`: the LaunchAgent's ProgramArguments and the unit's ExecStart. */
/**
 * The command in LaunchAgent and unit files. Always the TypeScript entry: the file outlives an update and a rollback, and releases up to
 * 0.1.54 have no scripts/agent-os.js, so a service naming it could not start them. agent-os.ts goes on as its compiled twin (same pid).
 */
export const supervisorArgumentsFor=(root:string,home:string,node=process.execPath)=>{
 root=serviceInstallRoot(root,home);
 const flags=root===join(home,'current')?['--preserve-symlinks-main']:entryNodeFlags(root);
 return [node,...flags,...resolveEntry(root,'scripts/agent-os.ts',{env:{AGENTOS_ENTRY:'tsx'}}).args,'up','--foreground','--home',home];
};
/**
 * Optional parts of a unit written for another install than this module's (scripts/agentos-cli/switch-install.ts): `root` is that
 * install, `environment` the unit's Environment= lines kept from the unit it replaces (systemd) instead of PATH and HOME of this process.
 */
export interface UnitOptions {root?:string;environment?:readonly string[]}
export function renderSystemdUnit(config:AppConfig,host:ServiceHost={},options:UnitOptions={}){
 const env=host.env??process.env,home=hostHome(host),root=serviceInstallRoot(options.root??repoRoot,config.home);
 return ['# AgentOS supervisor for '+noControl(config.home)+' (written by `pnpm agent-os install-service`, scripts/services.ts).',
  '# The same command as the macOS LaunchAgent; directives follow infra/os/session/agentos.service.',
  '#   status/logs:            systemctl --user status agentos.service · journalctl --user -u agentos.service',
  '#   run without a login:    sudo loginctl enable-linger $USER',
  '#   remove:                 pnpm agent-os uninstall-service --home <home>',
  '[Unit]','Description=AgentOS supervisor (host bridge, sandbox gateway, Control)','Documentation=https://jung-geun.github.io/agent-os/','StartLimitIntervalSec=300','StartLimitBurst=5','',
  '[Service]','Type=simple',
  'ExecStart='+supervisorArgumentsFor(root,config.home).map(systemdExecArg).join(' '),
  'WorkingDirectory='+noControl(root).replaceAll('%','%%'),
  ...options.environment?.length?options.environment.map(line=>noControl(line)):['Environment='+systemdEnvArg('PATH',env.PATH??'/usr/local/bin:/usr/bin:/bin')+' '+systemdEnvArg('HOME',home)],
  'UMask=0077',
  '# SIGTERM reaches only the supervisor: it stops Control, the bridge and the gateway itself when owned work is quiescent and',
  '# deliberately leaves them running otherwise; systemd must not SIGKILL them behind its back.',
  'KillMode=process','KillSignal=SIGTERM',
  '# Control drains for up to 80 s and the bridge for 30 s (stopService).',
  'TimeoutStopSec=200','Restart=on-failure','RestartSec=10','RestartPreventExitStatus=78','SyslogIdentifier=agentos','',
  '[Install]','WantedBy=default.target',''].join('\n');
}
const systemctlFor=(host:ServiceHost)=>host.systemctl??((args:string[],options:{timeout?:number}={})=>command('systemctl',['--user',...args],{env:userManagerEnvironment(host.env),timeout:options.timeout??30000}));
async function systemctlChecked(host:ServiceHost,args:string[],timeout?:number){const result=await systemctlFor(host)(args,{timeout});if(result.code!==0)throw new Error('systemctl --user '+args[0]+' failed (exit '+result.code+'): '+result.stderr.trim().slice(0,300)+' — is the systemd user manager running (systemctl --user status)?');return result.stdout;}
/** Whether the user manager outlives the owner's sessions (loginctl enable-linger): null when that cannot be told. */
export async function lingerState(host:ServiceHost={}):Promise<'enabled'|'disabled'|null>{
 let user=host.user;if(!user){try{user=userInfo().username;}catch{return null;}}
 return lstat(join(host.lingerDir??'/var/lib/systemd/linger',user)).then(()=>'enabled' as const,(error:NodeJS.ErrnoException)=>error.code==='ENOENT'?'disabled' as const:null);
}
async function installSystemdService(config:AppConfig,host:ServiceHost){
 const existing=await inspectService(config,'supervisor'),path=systemdUnitPath(host),dir=dirname(path),unit=renderSystemdUnit(config,host);
 const current=await lstat(path).then(async info=>{if(!info.isFile()||info.isSymbolicLink()||info.uid!==process.getuid?.())throw new Error('Unsafe systemd unit '+path+' (must be an owner regular file); nothing was changed');return readFile(path,'utf8');},(error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return undefined;throw error;});
 if(current!==undefined&&current!==unit&&!(current.includes(systemdExecArg(config.home))&&entryForms(join(repoRoot,'scripts/agent-os.ts')).some(form=>current.includes(systemdExecArg(form)))))throw new Error(path+' belongs to a different AgentOS installation or was not written by AgentOS; it was not replaced');
 const user=host.user??userInfo().username,linger=await lingerState({...host,user});
 const result=(state:'installed'|'updated'|'unchanged',extra:Record<string,unknown>={})=>({path,supervision:'systemd',state,main:'retained',linger:linger??'unknown',...extra,
  ...linger==='enabled'?{}:{hint:'AgentOS stops when your last login session ends. To keep it running without a login: sudo loginctl enable-linger '+user}});
 if(existing&&existing.supervision!=='standalone'){
  // A foreground supervisor: re-running install-service is a no-op when it is this very unit's main process.
  const main=await systemctlFor(host)(['show','--property=MainPID','--value',systemdUnitName]).catch(()=>({code:1,stdout:'',stderr:''}));
  if(main.code!==0||Number(main.stdout.trim())!==existing.pid||current===undefined)throw new Error('An existing foreground/systemd supervisor owns this home; no second supervisor was installed');
  if(current===unit){await systemctlChecked(host,['enable',systemdUnitName]);return result('unchanged');}
  await writeUnit(dir,path,unit,hostHome(host));await systemctlChecked(host,['daemon-reload']);await systemctlChecked(host,['enable',systemdUnitName]);
  return result('updated',{restart:'The running supervisor still uses the previous unit; apply it with systemctl --user restart agentos.service when no work is running'});
 }
 await writeUnit(dir,path,unit,hostHome(host));
 const store=new PrivateStore(config.privateDir),paused=await activeMaintenanceMarker(store);let handedOff=false;
 try{
  if(existing){await pauseSupervision(config,await transientMaintenanceMarker('supervisor-handoff'));await store.set('supervisor-handoff',String(existing.pid));await stopService(config,'supervisor');handedOff=true;}
  if(paused===undefined)await unlink(join(config.privateDir,'operator-paused')).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});else await store.set('operator-paused',paused);
  await systemctlChecked(host,['daemon-reload']);await systemctlChecked(host,['enable',systemdUnitName]);await systemctlChecked(host,['start',systemdUnitName],60000);
  return result(current===undefined?'installed':current===unit?'unchanged':'updated');
 }catch(error){if(paused===undefined)await unlink(join(config.privateDir,'operator-paused')).catch(()=>{});else await store.set('operator-paused',paused);if(handedOff&&!await inspectService(config,'supervisor'))await startService(config,'supervisor');throw error;}
}
/** Writes the unit through a temporary file and rename (an interrupted write never leaves half a unit). */
async function writeUnit(dir:string,path:string,unit:string,home:string){
 await mkdir(dir,{recursive:true,mode:0o755});
 // Ubuntu's default umask (002) makes new folders group-writable; OpenClaw then refuses to install its gateway unit beside ours
 // ("[unsafe-permissions] ~/.config/systemd/user is group/world-writable", 2026-12-14). Our own folders only, never recursive.
 await tightenOwnDirs(dir,dirname(dirname(dir)));
 // No symbolic link on the way below the account's home (the home itself may be one: /home -> /var/home on Fedora Atomic).
 const inner=relative(home,dir),expected=inner&&!inner.startsWith('..')&&!isAbsolute(inner)?join(await realpath(home),inner):resolve(dir);
 if(await realpath(dir)!==expected)throw new Error('The systemd user unit folder must not contain symbolic links: '+dir);
 if(await readFile(path,'utf8').then(text=>text===unit,()=>false))return;
 const temporary=path+'.'+randomBytes(6).toString('hex')+'.tmp',fd=await open(temporary,'wx',0o600);
 try{await fd.writeFile(unit);await fd.sync();}finally{await fd.close();}
 try{await rename(temporary,path);}catch(error){await unlink(temporary).catch(()=>{});throw error;}
}
async function uninstallSystemdService(config:AppConfig,host:ServiceHost){
 const path=systemdUnitPath(host),data=await readFile(path,'utf8');
 if(!data.includes(systemdExecArg(config.home))||!entryForms(join(repoRoot,'scripts/agent-os.ts')).some(form=>data.includes(systemdExecArg(form))))throw new Error('systemd unit belongs to a different installation');
 const info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.uid!==process.getuid?.())throw new Error('Unsafe systemd unit');
 // Stopping waits for the supervisor (TimeoutStopSec=200): it settles owned work itself, as on launchctl bootout.
 await systemctlChecked(host,['disable','--now',systemdUnitName],240000);await unlink(path);await systemctlChecked(host,['daemon-reload']);
 return {state:'uninstalled',data:'retained'};
}
export const launchAgentLabel='ai.agent-os.control',launchAgentFile=launchAgentLabel+'.plist';
/** The LaunchAgent of `install-service` (KeepAlive, logs in private/launchd.log). `environment` is its EnvironmentVariables, in order. */
export function renderLaunchAgent(config:Pick<AppConfig,'home'|'privateDir'>,environment:Record<string,string>,options:Pick<UnitOptions,'root'>={}){
 const root=serviceInstallRoot(options.root??repoRoot,config.home),args=supervisorArgumentsFor(root,config.home);
 return '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>'+launchAgentLabel+'</string><key>ProgramArguments</key><array>'+args.map(value=>'<string>'+escapeXml(value)+'</string>').join('')+'</array><key>WorkingDirectory</key><string>'+escapeXml(root)+'</string><key>EnvironmentVariables</key><dict>'+Object.entries(environment).map(([key,value])=>'<key>'+escapeXml(key)+'</key><string>'+escapeXml(value)+'</string>').join('')+'</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>StandardOutPath</key><string>'+escapeXml(join(config.privateDir,'launchd.log'))+'</string><key>StandardErrorPath</key><string>'+escapeXml(join(config.privateDir,'launchd.log'))+'</string></dict></plist>';
}
const unescapeXml=(value:string)=>value.replaceAll('&quot;','"').replaceAll('&gt;','>').replaceAll('&lt;','<').replaceAll('&apos;',"'").replaceAll('&amp;','&');
/** EnvironmentVariables of a LaunchAgent plist (XML form, as renderLaunchAgent or plutil write it), in order; {} when it has none. */
export function launchAgentEnvironment(plist:string):Record<string,string>{
 const dict=/<key>\s*EnvironmentVariables\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1];
 if(!dict)return {};
 const out:Record<string,string>={};
 for(const match of dict.matchAll(/<key>([^<]*)<\/key>\s*(?:<string>([^<]*)<\/string>|<string\/>)/g))out[unescapeXml(match[1]!.trim())]=unescapeXml(match[2]??'');
 return out;
}
export async function installService(config:AppConfig,host:ServiceHost={}){
 if((host.platform??process.platform)==='linux')return installSystemdService(config,host);
 const existing=await inspectService(config,'supervisor');if(existing&&existing.supervision!=='standalone')throw new Error('An existing foreground/LaunchAgent supervisor owns this home; no second supervisor was installed');
 const dir=join(process.env.HOME!,'Library/LaunchAgents');await mkdir(dir,{recursive:true});if(await realpath(dir)!==resolve(dir))throw new Error('LaunchAgents path must not contain symlinks');const path=join(dir,launchAgentFile);const plist=renderLaunchAgent(config,{PATH:process.env.PATH??'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME!});const fd=await open(path,'wx',0o600);try{await fd.writeFile(plist);await fd.sync();}finally{await fd.close();}
 const store=new PrivateStore(config.privateDir),paused=await activeMaintenanceMarker(store);let handedOff=false;
 try{if(existing){await pauseSupervision(config,await transientMaintenanceMarker('supervisor-handoff'));await store.set('supervisor-handoff',String(existing.pid));await stopService(config,'supervisor');handedOff=true;}if(paused===undefined)await unlink(join(config.privateDir,'operator-paused')).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});else await store.set('operator-paused',paused);await checked('/bin/launchctl',['bootstrap','gui/'+process.getuid!(),path]);return {path,supervision:'launchagent',main:'retained'};}
 catch(error){if(paused===undefined)await unlink(join(config.privateDir,'operator-paused')).catch(()=>{});else await store.set('operator-paused',paused);if(handedOff&&!await inspectService(config,'supervisor'))await startService(config,'supervisor');throw error;}
}
export async function uninstallService(config:AppConfig,host:ServiceHost={}){if((host.platform??process.platform)==='linux')return uninstallSystemdService(config,host);const path=join(process.env.HOME!,'Library/LaunchAgents/ai.agent-os.control.plist');const data=await readFile(path,'utf8');if(!data.includes(escapeXml(config.home))||!data.includes(escapeXml(join(repoRoot,'scripts/agent-os.ts'))))throw new Error('LaunchAgent belongs to a different installation');const info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.uid!==process.getuid?.())throw new Error('Unsafe LaunchAgent');await checked('/bin/launchctl',['bootout','gui/'+process.getuid!(),path]);await unlink(path);return {state:'uninstalled',data:'retained'};}
