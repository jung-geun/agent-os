import {spawn,type ChildProcess} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {chmod,copyFile,cp,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readState,withCurrentRelease,withUpdateLock,writeState} from '../../scripts/agentos-cli/package-release.ts';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';

/*
 * The whole supervisor as a process, both implementations with the same cases: a home with release folders whose Control is a small
 * stand-in (it speaks the operator, generation and health routes), started with the command launchd, systemd and `agentos up`
 * use. Everything else is real: the host bridge, agent-os.ts, configuration, database migration, records, router, generations, signals.
 * Needs the built programs: .build/host-bridge/host-bridge and .build/supervisor/supervisor (pnpm host-bridge:build, supervisor:build), or
 * AGENTOS_HOST_BRIDGE_BINARY and AGENTOS_SUPERVISOR_BINARY.
 */
const repo=fileURLToPath(new URL('../../',import.meta.url)).replace(/\/$/,''),binary=process.env.AGENTOS_SUPERVISOR_BINARY??join(repo,'.build/supervisor/supervisor');
const bridge=process.env.AGENTOS_HOST_BRIDGE_BINARY??join(repo,'.build/host-bridge/host-bridge');
const implementations=(['node','rust'] as const).filter(name=>name==='node'||existsSync(binary));
const packagePath=join('lib','node_modules','@agentos-ai','agentos');

const controlSource=`
import {createServer} from 'node:http';import {readFileSync,existsSync,writeFileSync} from 'node:fs';import {join,dirname} from 'node:path';import {fileURLToPath} from 'node:url';
const home=process.argv[process.argv.indexOf('--agent-os-home')+1],root=join(dirname(fileURLToPath(import.meta.url)),'../../..'),version=JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version;
const fault=()=>existsSync(join(home,'fault-'+version))?readFileSync(join(home,'fault-'+version),'utf8'):'';
if(fault()==='exit')process.exit(3);
const id=process.env.AGENTOS_GENERATION_ID??null,port=Number(process.env.AGENTOS_GENERATION_PORT??JSON.parse(readFileSync(join(home,'private/config.json'),'utf8')).controlPort);
let state=process.env.AGENTOS_GENERATION_ROLE==='standby'?'standby':'active',accepting=true,promotedAt=0;
const server=createServer(async(request,response)=>{
 let text='';for await(const chunk of request)text+=chunk;
 const answer=(status,value)=>{response.writeHead(status,{'content-type':'application/json',...state==='draining'?{connection:'close'}:{}});response.end(JSON.stringify(value));};
 const token=name=>readFileSync(join(home,'private',name),'utf8').trim(),bearer=(request.headers.authorization??'').replace('Bearer ','');
 const operator=()=>({accepting,active_runs:[],retiredMedia:{state:'settled',reason:null},legacyRuntime:{state:'stopped',reason:null},runner:{state:'ready',agents:0}});
 if(request.url==='/health/ready')return fault()==='sick'&&promotedAt&&Date.now()-promotedAt>500?answer(503,{}):answer(accepting?200:503,{ready:accepting});
 if(request.url==='/whoami')return answer(200,{id,version,pid:process.pid});
 if(request.url==='/stream'){response.writeHead(200,{'content-type':'text/event-stream'});const timer=setInterval(()=>response.write('data: '+version+'\\n\\n'),50);response.on('close',()=>clearInterval(timer));return;}
 if(request.url.startsWith('/api/operator/')){if(bearer!==token('maintenance-token'))return answer(401,{});if(text)accepting=JSON.parse(text).action==='resume';return answer(200,operator());}
 if(request.url.startsWith('/api/generation/')){
  if(bearer!==token('generation-token'))return answer(401,{error:{code:'forbidden',message:'no'}});
  const path=request.url.slice(16);
  if(path==='promote'){state='active';promotedAt=Date.now();if(fault()==='die')setTimeout(()=>process.exit(4),300);}
  if(path==='drain')state='draining';if(path==='reactivate')state='active';
  return answer(200,{id,state,ownedRuns:0,queuedRuns:0,leader:state==='active',moved:0});
 }
 answer(404,{});
});
server.listen(port,'127.0.0.1');
process.on('SIGTERM',()=>{server.close(()=>process.exit(0));server.closeAllConnections();});
`;
describe.runIf(existsSync(bridge)).each(implementations)('supervisor process (%s)',implementation=>{
 let home:string,port:number,child:ChildProcess|undefined,output='';
 const priv=(name:string)=>join(home,'private',name);
 const json=async(name:string)=>JSON.parse(await readFile(priv(name),'utf8')) as Record<string,any>;
 const root=(version:string)=>join(home,'releases',version,packagePath);
 const log=()=>existsSync(priv('supervisor.log'))?readFileSync(priv('supervisor.log'),'utf8'):'';
 const alive=(pid:number)=>{try{process.kill(pid,0);}catch{return false;}try{return !/\) Z /.test(readFileSync('/proc/'+pid+'/stat','utf8'));}catch{return process.platform!=='linux';}};
 const until=async(holds:()=>unknown,ms:number,what:string)=>{const end=Date.now()+ms;while(Date.now()<end){try{if(await holds())return;}catch{/* not yet */}await new Promise(resolve=>setTimeout(resolve,50));}throw new Error('timed out: '+what+'\n'+log()+'\n'+output);};
 const whoami=async()=>await (await fetch('http://127.0.0.1:'+port+'/whoami',{headers:{connection:'close'},signal:AbortSignal.timeout(2000)})).json() as {id:string|null;version:string;pid:number};
 async function release(version:string,bundle=true,source=repo){
  const target=root(version);await rm(join(home,'releases',version),{recursive:true,force:true});await mkdir(join(target,'apps/control/src'),{recursive:true});await mkdir(join(target,'.build/host-bridge'),{recursive:true});await mkdir(join(target,'.build/supervisor'),{recursive:true});
  await writeFile(join(target,'package.json'),JSON.stringify({name:'@agentos-ai/agentos',version,type:'module',engines:{node:'>=24'}}));await writeFile(join(target,'manifest.json'),'{}');
  if(bundle)await writeFile(join(home,'releases',version,'bundle.json'),'{}');
  for(const name of await readdir(join(source,'apps/control/src')))if(name!=='main.ts')await symlink(join(source,'apps/control/src',name),join(target,'apps/control/src',name));
  await writeFile(join(target,'apps/control/src/main.ts'),controlSource);
  await cp(join(source,'scripts'),join(target,'scripts'),{recursive:true});
  for(const name of ['packages','node_modules','infra','tsconfig.json'])await symlink(join(repo,name),join(target,name));
  await copyFile(bridge,join(target,'.build/host-bridge/host-bridge'));await chmod(join(target,'.build/host-bridge/host-bridge'),0o755);
  if(source===repo&&existsSync(binary)){await copyFile(binary,join(target,'.build/supervisor/supervisor'));await chmod(join(target,'.build/supervisor/supervisor'),0o755);}
 }
 async function current(version:string){const link=join(home,'current');await symlink(join('releases',version,packagePath),link+'.new');await rename(link+'.new',link);}
 /** The PATH of what a test starts: only what it needs, never docker. With docker it would run `compose -p agent-os` on this computer's
  * real engine, or fail where the compose plugin lives in the home folder (Docker Desktop), which is a temporary one here. */
 async function programs(){
  const tools=join(home,'bin');await mkdir(tools,{recursive:true});
  for(const name of ['ps','lsof'])for(const dir of ['/bin','/usr/bin','/usr/sbin'])if(existsSync(join(dir,name))&&!existsSync(join(tools,name)))await symlink(join(dir,name),join(tools,name));
  return tools;
 }
 async function start(env:Record<string,string>={},routed=false){
  const base=join(home,'current');output='';
  const source=routed?await realpath(base):base;
  child=spawn(process.execPath,[...(routed?[]:['--preserve-symlinks-main']),'--import',join(source,'node_modules/tsx/dist/loader.mjs'),
   ...(routed?[join(source,'scripts/supervisor-runner.ts'),home]:[join(source,'scripts/agent-os.ts'),'up','--foreground','--home',home])],
   {cwd:source,env:{PATH:await programs(),HOME:home,TMPDIR:process.env.TMPDIR??tmpdir(),AGENTOS_SUPERVISOR:implementation,...routed?{AGENT_OS_SUPERVISOR_MODE:'standalone'}:{},...env},stdio:['ignore','pipe','pipe']});
  for(const stream of [child.stdout!,child.stderr!])stream.on('data',data=>{output+=data;});
  return child;
 }
 const ready=(ms=90_000)=>until(()=>/services ready/.test(log()),ms,'services ready');
 async function end(){const running=child;if(!running||running.exitCode!==null||running.signalCode!==null)return;const gone=new Promise(resolve=>running.once('exit',resolve));running.kill('SIGTERM');await gone;}
 /** As `agentos update`: a new release appears only under the update lock, or the supervisor's retention would prune it as unused. */
 const updating=async(work:()=>Promise<void>)=>{for(let tries=0;;tries++)try{return await withUpdateLock(home,work);}catch(error){if(tries>120||!/진행 중/.test(String(error)))throw error;await new Promise(resolve=>setTimeout(resolve,500));}};
 async function requestSwitch(version:string){
  const id='request-'+version+'-'+Math.random().toString(16).slice(2);await writeFile(priv('generation-request.json'),JSON.stringify({id,version,root:root(version),at:new Date().toISOString()}),{mode:0o600});
  return async(ms=90_000)=>{let reply:Record<string,any>={};await until(async()=>{reply=await json('generation-result.json');return reply.id===id;},ms,'reply to the switch request');return reply;};
 }
 beforeEach(async()=>{
  home=await realpath(await mkdtemp(join(tmpdir(),'sp-')));await mkdir(join(home,'private'),{mode:0o700});await mkdir(join(home,'vault'),{mode:0o700});
  port=await new Promise<number>(resolve=>{const server=createServer();server.listen(0,'127.0.0.1',()=>{const value=(server.address() as {port:number}).port;server.close(()=>resolve(value>65_000?value-1000:value));});});
  await writeFile(priv('config.json'),JSON.stringify({vault:join(home,'vault'),controlPort:port,mem0Port:port+100,gatewayPort:port+101}),{mode:0o600});
  await writeFile(priv('auth-secret'),'a'.repeat(64),{mode:0o600});
  await release('0.1.55');await current('0.1.55');
 },60_000);
 afterEach(async()=>{
  child?.kill('SIGKILL');
  for(const name of ['generations.json','control-process.json','host-bridge-process.json','supervisor-process.json'])try{const value=await json(name);for(const pid of [value.pid,value.active?.pid,...(value.draining??[]).map((item:{pid:number})=>item.pid)])if(pid)process.kill(pid,'SIGKILL');}catch{/* gone */}
  await new Promise(resolve=>setTimeout(resolve,100));await rm(home,{recursive:true,force:true,maxRetries:5});
 });

 // Numbers for docs/rust-supervisor.md: the whole supervisor with a running Control and bridge, 60 s idle.
 it.runIf(Boolean(process.env.AGENTOS_SUPERVISOR_MEASURE))('measures the idle supervisor',async()=>{
  const from=Date.now(),{pid}=await start();await until(()=>/supervisor starting/.test(log()),60_000,'start');const starting=Date.now()-from;await ready();const readyMs=Date.now()-from;
  await new Promise(resolve=>setTimeout(resolve,20_000));
  const usage=()=>{const stat=readFileSync('/proc/'+pid+'/stat','utf8').split(') ')[1]!.split(' '),status=readFileSync('/proc/'+pid+'/status','utf8');return {cpuMs:stat.slice(11,15).reduce((sum,ticks)=>sum+Number(ticks)*10,0),rssMiB:Number(/VmRSS:\s+(\d+)/.exec(status)![1])/1024,peakMiB:Number(/VmHWM:\s+(\d+)/.exec(status)![1])/1024};};
  const before=usage();await new Promise(resolve=>setTimeout(resolve,60_000));const after=usage();
  console.log('MEASURE',implementation,JSON.stringify({startingMs:starting,readyMs,rssMiB:after.rssMiB.toFixed(1),peakMiB:after.peakMiB.toFixed(1),cpuPercentWithChildren:((after.cpuMs-before.cpuMs)/600).toFixed(2)}));
 },240_000);

 it('starts, writes the records an older CLI reads, brings a dead bridge and a dead Control back, and stops everything on SIGTERM',async()=>{
  const supervisor=await start();await ready();
  await until(async()=>(await json('supervisor-state.json')).generations===1,10_000,'the state of the next round');
  const record=await json('supervisor-process.json'),state=await json('supervisor-state.json');
  // The strict schema of 0.1.54: these keys and no other; the executable and entry it compares with.
  expect(Object.keys(record).sort()).toEqual(['command','entry','executable','home','pid','started','supervision']);
  expect(record).toMatchObject({pid:supervisor.pid,executable:process.execPath,entry:join(home,'current/scripts/agent-os.ts'),home,supervision:'foreground'});
  expect(/\.build\/supervisor\/supervisor up/.test(record.command)).toBe(implementation==='rust');
  expect(state).toMatchObject({pid:supervisor.pid,started:record.started,paused:false,generations:1,implementation});
  const generations=await json('generations.json');
  expect(generations).toMatchObject({format:1,active:{version:'0.1.55',root:await realpath(root('0.1.55'))},draining:[]});
  expect((await whoami()).id).toBe(generations.active.id);
  expect(await json('control-process.json')).toMatchObject({pid:generations.active.pid,entry:join(generations.active.root,'apps/control/src/main.ts'),executable:process.execPath});
  // Bridge.
  const daemon=(await json('host-bridge-process.json')).pid;process.kill(daemon,'SIGKILL');
  await until(async()=>{const pid=(await json('host-bridge-process.json')).pid;return pid!==daemon&&alive(pid);},30_000,'a new bridge');expect(alive(daemon)).toBe(false);
  // Control.
  await until(async()=>(await whoami()).pid===generations.active.pid,30_000,'Control answers');
  process.kill(generations.active.pid,'SIGKILL');
  await until(async()=>(await whoami()).pid!==generations.active.pid,60_000,'a new Control');
  await until(async()=>(await json('control-process.json')).pid===(await whoami()).pid,20_000,'its record');
  const last=[(await whoami()).pid,(await json('host-bridge-process.json')).pid];
  await end();
  expect(supervisor.exitCode).toBe(0);expect(last.map(alive)).toEqual([false,false]);
  expect(existsSync(priv('supervisor-process.json'))).toBe(false);expect(existsSync(priv('supervisor.lock'))).toBe(false);
  expect(await readFile(priv('operator-paused'),'utf8')).toBe('supervisor-stop');expect(log()).toMatch(/supervisor stopped: pid/);
  // Started again after the service manager stopped it: it resumes by itself.
  await rm(priv('supervisor.log'));await start();await ready();expect((await whoami()).version).toBe('0.1.55');
 },240_000);

 it('switches while a stream runs, survives the removal of its own release, then switches again and restarts the bridge from the new one',async()=>{
  await start();await ready();const first=await whoami();
  const stream=await fetch('http://127.0.0.1:'+port+'/stream');const reader=stream.body!.getReader();expect(new TextDecoder().decode((await reader.read()).value)).toContain('0.1.55');
  await updating(async()=>{
  await release('0.1.56');const answer=await requestSwitch('0.1.56');
  await until(async()=>(await whoami()).version==='0.1.56',60_000,'the new version answers');
  // The open stream stays with the old generation.
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('0.1.55');
  expect(await answer()).toMatchObject({outcome:'promoted',reason:null});
  const state=await json('generations.json');expect(state.active.version).toBe('0.1.56');expect(state.draining).toMatchObject([{version:'0.1.55',pid:first.pid}]);
  expect((await json('control-process.json')).entry).toContain('/releases/0.1.56/');
  await reader.cancel();await current('0.1.56');
  });
  await until(async()=>!(await json('generations.json')).draining.length&&!alive(first.pid),90_000,'the old generation retires');
  // Written just after the state file and the end of the process.
  await until(()=>/ended after draining: retired/.test(log()),10_000,'the retirement is logged');
  expect(log()).toMatch(/ended after draining: retired/);
  // What broke long-running supervisors before: the release they came from is removed.
  await rm(join(home,'releases','0.1.55'),{recursive:true,force:true});
  const daemon=(await json('host-bridge-process.json')).pid;process.kill(daemon,'SIGKILL');
  await until(async()=>{const pid=(await json('host-bridge-process.json')).pid;return pid!==daemon&&alive(pid);},30_000,'the bridge of the new release');
  await updating(async()=>{
   await release('0.1.57');const again=await requestSwitch('0.1.57');expect(await again()).toMatchObject({outcome:'promoted'});expect((await whoami()).version).toBe('0.1.57');
   await current('0.1.57');
  });
  const control=(await whoami()).pid;process.kill(control,'SIGKILL');
  await until(async()=>(await whoami()).pid!==control,60_000,'Control from the new release');
 },300_000);

 for(const crash of [false,'adopting','ready'] as const)it.runIf(implementation==='node')('tarsus-standalone-handover: '+(crash?'falls back after SIGKILL while '+crash:'replaces the supervisor without replacing the listener'),async()=>{
  const runner=await start({},true);await ready();
  const old=(await json('supervisor-process.json')).pid as number,router=(await json('supervisor-router-process.json')).pid as number;
  expect(router).toBe(runner.pid);expect(old).not.toBe(router);
  const lease=await stat(priv('supervisor.lock')),bridgePid=(await json('host-bridge-process.json')).pid;
  const oldControl=await whoami();
  const version='0.1.56';
  await updating(async()=>{
   await release(version);
   if(crash){
    const file=join(root(version),'scripts/services.ts'),source=await readFile(file,'utf8');
    const changed=crash==='adopting'
     ?source.replace('  if(probation){',"  if(probation){\n   await store.set('test-adopting-pid',String(process.pid));process.kill(process.pid,'SIGKILL');")
     :source.replace("   if(!await routerCommand({op:'ready'})", "   await store.set('test-adopting-pid',String(process.pid));setTimeout(()=>process.kill(process.pid,'SIGKILL'),200).unref();\n   if(!await routerCommand({op:'ready'})");
    expect(changed).not.toBe(source);await writeFile(file,changed);
   }
   const reply=await (await requestSwitch(version))();expect(reply.outcome).toBe('promoted');
   expect((await json('supervisor-process.json')).pid).toBe(old);
   expect((await json('generations.json')).draining).toMatchObject([{pid:oldControl.pid}]);
   await current(version);
   const state=withCurrentRelease(await readState(home),version);
   await writeState(home,{...state,successfulRuns:[version],last:{at:new Date().toISOString(),from:version,to:version,outcome:'up_to_date',error:null}});
  });
  const active=await whoami();expect(active.version).toBe(version);
  const stream=await fetch('http://127.0.0.1:'+port+'/stream',{signal:AbortSignal.timeout(100_000)}),reader=stream.body!.getReader();
  try{
   expect(new TextDecoder().decode((await reader.read()).value)).toContain(version);
   await until(async()=>{
    const status=await json('supervisor-handover.json'),owner=await json('supervisor-process.json');
    return (crash?status.state==='failed'&&status.reason.includes('계속 실행'):status.state==='complete')&&owner.pid!==old&&alive(owner.pid);
   },90_000,'supervisor replacement or fallback completes');
   const owner=await json('supervisor-process.json');
   expect(owner.command).toContain(join(root(crash?'0.1.55':version),'scripts/agent-os.ts'));
   expect(alive(old)).toBe(false);
   if(crash)expect(alive(Number(await readFile(priv('test-adopting-pid'),'utf8')))).toBe(false);
   expect((await stat(priv('supervisor.lock'))).ino).toBe(lease.ino);
   expect((await json('supervisor-router-process.json')).pid).toBe(router);
   expect((await json('host-bridge-process.json')).pid).toBe(bridgePid);
   expect(await whoami()).toEqual(active);
   expect(new TextDecoder().decode((await reader.read()).value)).toContain(version);
   const base=join(home,'current');
   const duplicate=spawn(process.execPath,['--preserve-symlinks-main','--import',join(base,'node_modules/tsx/dist/loader.mjs'),join(base,'scripts/agent-os.ts'),'up','--foreground','--home',home],
    {cwd:base,env:{PATH:await programs(),HOME:home,TMPDIR:process.env.TMPDIR??tmpdir(),AGENTOS_SUPERVISOR:'node'},stdio:'ignore'});
   expect(await new Promise(resolve=>duplicate.once('exit',resolve))).toBe(1);
   expect((await json('supervisor-process.json')).pid).toBe(owner.pid);
  }finally{await reader.cancel().catch(()=>{});}
  await end();expect(existsSync(priv('supervisor.lock'))).toBe(false);
 },180_000);

 it('goes back when the new version does not start, dies after promotion, or stops answering (five checks)',async()=>{
  await start();await ready();const old=await whoami();
  await updating(async()=>{for(const [version,fault,reason] of [['0.1.56','exit',/끝남/],['0.1.57','die',/이전 세대로 되돌림/],['0.1.58','sick',/이전 세대로 되돌림/]] as const){
   await release(version);await writeFile(join(home,'fault-'+version),fault);const asked=Date.now(),reply=await (await requestSwitch(version))();
   expect(reply).toMatchObject({outcome:'rolled_back',draining:null});expect(reply.reason).toMatch(reason);
   await until(async()=>(await whoami()).pid===old.pid,10_000,'the old generation answers');
   expect((await json('generations.json')).active.pid).toBe(old.pid);expect((await json('control-process.json')).pid).toBe(old.pid);
   if(fault==='sick')expect(Date.now()-asked).toBeGreaterThan(4_500);
  }});
  await writeFile(priv('generation-request.json'),JSON.stringify({id:'outside-1',version:'9',root:repo,at:new Date().toISOString()}));
  await until(async()=>(await json('generation-result.json')).id==='outside-1',20_000,'a refusal');expect(await json('generation-result.json')).toMatchObject({outcome:'refused'});
 },240_000);

 it('killed without warning: the next supervisor, of either kind, adopts the running generation',async()=>{
  await start();await ready();const running=await whoami(),daemon=(await json('host-bridge-process.json')).pid;
  child!.kill('SIGKILL');await until(()=>!alive(child!.pid!),5_000,'the supervisor is gone');expect(alive(running.pid)).toBe(true);
  await rm(priv('supervisor.log'));await start({AGENTOS_SUPERVISOR:implementation==='rust'?'node':'rust'});await ready(120_000);
  expect((await whoami()).pid).toBe(running.pid);expect((await json('host-bridge-process.json')).pid).toBe(daemon);
 },240_000);

 it('respects operator-paused, starts without a docker program, and refuses a second supervisor',async()=>{
  await start();await ready();
  await writeFile(priv('operator-paused'),'down',{mode:0o600});await until(async()=>(await json('supervisor-state.json')).paused===true,15_000,'the pause is acknowledged');
  const control=(await whoami()).pid;process.kill(control,'SIGKILL');await new Promise(resolve=>setTimeout(resolve,5000));
  await expect(whoami()).rejects.toThrow();
  await unlink(priv('operator-paused'));await until(async()=>(await whoami()).pid!==control,60_000,'Control after the pause');
  const first=child!;await start();const second=child!;child=first;
  expect(await new Promise(resolve=>second.once('exit',resolve))).toBe(1);expect(output).toMatch(/already owns this installation/);
  await end();expect(first.exitCode).toBe(0);
 },240_000);

 it('starts, reports and stops where docker has no compose plugin and Mem0 is not set up',async()=>{
  const tools=await programs(),asked=join(home,'docker-calls');
  await writeFile(join(tools,'docker'),'#!/bin/sh\necho "$*" >> "'+asked+'"\n[ "$1" = compose ] && exit 125\n[ "$1" = info ] && echo 27.0.0\n[ "$1" = context ] && echo \'{"name":"default","host":"unix://'+join(home,'docker.sock')+'"}\'\nexit 0\n',{mode:0o755});
  // The sandbox gateway of macOS needs a real docker; it is not what this test is about.
  const gateway={AGENT_OS_SANDBOX_GATEWAY:'off'};await start(gateway);await ready();
  const cli=(action:string)=>new Promise<{code:number|null;out:string}>(resolve=>{
   const base=join(home,'current'),run=spawn(process.execPath,['--preserve-symlinks-main','--import',join(base,'node_modules/tsx/dist/loader.mjs'),join(base,'scripts/agent-os.ts'),action,'--home',home],{cwd:base,env:{...gateway,PATH:tools,HOME:home,AGENTOS_SUPERVISOR:implementation}});
   let out='';for(const stream of [run.stdout,run.stderr])stream.on('data',data=>{out+=data;});run.once('exit',code=>resolve({code,out}));});
  const status=await cli('status');expect(status.out).toContain('"running"');expect(status.code,status.out).toBe(0);
  const stopped=await cli('down');expect(stopped.code,stopped.out).toBe(0);
  expect(await readFile(asked,'utf8')).toMatch(/^compose ls/m);
 },240_000);

 // AGENTOS_PREVIOUS_RELEASE: the sources of the release before the Rust supervisor (`git archive <its commit> package.json scripts apps
 // packages`, with node_modules linked to this checkout's).
 const previous=process.env.AGENTOS_PREVIOUS_RELEASE;
 it.runIf(Boolean(previous))('update from the previous release and back: its supervisor and CLI understand what this one leaves, and the reverse',async()=>{
  const tools=await programs(),cli=(action:string)=>new Promise<Record<string,any>>((resolve,reject)=>{
   const base=join(home,'current'),run=spawn(process.execPath,['--preserve-symlinks-main','--import',join(base,'node_modules/tsx/dist/loader.mjs'),join(base,'scripts/agent-os.ts'),action,'--home',home],{cwd:base,env:{PATH:tools,HOME:home,AGENTOS_SUPERVISOR:implementation}});
   let out='';for(const stream of [run.stdout,run.stderr])stream.on('data',data=>{out+=data;});run.once('exit',code=>{try{if(code)throw new Error(out);resolve(JSON.parse(out.slice(out.indexOf('{'))));}catch(error){reject(error);}});});
  await updating(async()=>{await release('0.1.54',true,previous);await current('0.1.54');});
  // The previous release's TypeScript supervisor switches to this release and goes on supervising it.
  await start();await ready();expect(log()).not.toMatch(/rust/);const old=await whoami();expect(old.version).toBe('0.1.54');
  await updating(async()=>{await release('0.1.55');expect(await (await requestSwitch('0.1.55'))()).toMatchObject({outcome:'promoted'});await current('0.1.55');});
  const fresh=await whoami();expect(fresh.version).toBe('0.1.55');
  // This release's CLI reads the older supervisor's records; then the service manager starts this release's supervisor, which adopts Control.
  expect(await cli('status')).toMatchObject({supervisor:{state:'running',implementation:'node'},control:{state:'running',pid:fresh.pid}});
  child!.kill('SIGKILL');await until(()=>!alive(child!.pid!),5_000,'the old supervisor is gone');await rm(priv('supervisor.log'));
  await start();await ready(120_000);expect((await whoami()).pid).toBe(fresh.pid);
  expect((await cli('status')).supervisor).toMatchObject({state:'running',pid:child!.pid,implementation});
  // Back to the previous release while this supervisor runs: it switches, and the older CLI identifies it.
  await until(async()=>!(await json('generations.json')).draining.length,90_000,'the old generation retires');
  await updating(async()=>{await release('0.1.54',true,previous);expect(await (await requestSwitch('0.1.54'))()).toMatchObject({outcome:'promoted'});await current('0.1.54');});
  expect(await cli('status')).toMatchObject({supervisor:{state:'running',pid:child!.pid},control:{state:'running',pid:(await whoami()).pid}});
  await until(async()=>!(await json('generations.json')).draining.length,90_000,'the new generation retires');
  // An orderly stop without this release's steps, then the previous release's own supervisor from the same command.
  await end();expect(child!.exitCode).toBe(0);await rm(priv('supervisor.log'));
  await start();await ready();expect(log()).not.toMatch(/rust/);expect(await whoami()).toMatchObject({version:'0.1.54'});await end();
 },600_000);
});
