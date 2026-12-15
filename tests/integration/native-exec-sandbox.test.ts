import {execFile,spawn} from 'node:child_process';
import {lstat,mkdir,mkdtemp,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {detectExecIsolation,workspaceTools,type NativeToolContext} from '../../apps/control/src/native-agent-tools.ts';
import {dockerLauncher,mountField,probeDocker,sandboxMounts,type ContainerRequest} from '../../apps/control/src/native-exec-docker.ts';
import {probeLightVm} from '../../apps/control/src/native-exec-lightvm.ts';
import {bindExecSandboxStore,execSandboxDefaults,execSandboxSettingRows,execSandboxStatus,readExecSandboxSettings,resolveExecIsolation} from '../../apps/control/src/native-exec-sandbox.ts';

/*
 * exec sandbox backends (docs/exec-sandbox.md). The Docker part runs real containers on the local daemon and is skipped where none
 * answers; it pulls the default image once.
 */
const docker=await probeDocker(),dockerReady=docker.ok,osIsolation=await detectExecIsolation();
const memoryStore=()=>{const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};};
const sandboxEnv=['AGENTOS_EXEC_SANDBOX','AGENTOS_EXEC_SANDBOX_IMAGE','AGENTOS_EXEC_SANDBOX_NETWORK'] as const;
const savedEnv=Object.fromEntries(sandboxEnv.map(key=>[key,process.env[key]]));
const restoreEnv=()=>{for(const key of sandboxEnv){if(savedEnv[key]===undefined)delete process.env[key];else process.env[key]=savedEnv[key];}};
/** Names of AgentOS exec containers that exist now (running or not). */
const execContainers=async()=>{
 if(!docker.ok)return [];
 const cli=docker.cli;
 return new Promise<string[]>(done=>execFile(cli.bin,['--host',cli.host,'ps','-a','--filter','label=ai.agent-os.exec=1','--format','{{.Names}}'],{env:cli.env},(_error,stdout)=>done(String(stdout).split('\n').filter(Boolean))));
};
/** Runs a launcher the way execCommand does (no compaction), for host-scope plans with a test home folder. */
const runLauncher=async(request:ContainerRequest)=>{
 const launcher=await dockerLauncher(request);
 const child=spawn(launcher.file,launcher.args,{env:launcher.env,stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',chunk=>{output+=String(chunk);});child.stderr.on('data',chunk=>{output+=String(chunk);});
 const code=await new Promise<number|null>(done=>child.once('close',done));
 return {code,output};
};

describe('exec sandbox settings',()=>{
 afterEach(()=>{restoreEnv();bindExecSandboxStore(undefined);});
 it('takes the environment over the setting over the default, and ignores invalid values',async()=>{
  for(const key of sandboxEnv)delete process.env[key];
  const store=memoryStore();bindExecSandboxStore(store);
  expect(await readExecSandboxSettings()).toMatchObject({mode:'auto',image:execSandboxDefaults.image,network:'bridge',source:{mode:'default'}});
  const rows=execSandboxSettingRows(store),row=(key:string)=>rows.find(item=>item.key===key)!;
  await row('agent.execSandbox').write(row('agent.execSandbox').parse(' Docker '));
  await row('agent.execSandboxNetwork').write(row('agent.execSandboxNetwork').parse('none'));
  await row('agent.execSandboxImage').write(row('agent.execSandboxImage').parse('debian:stable-slim'));
  expect(JSON.parse(store.files.get('exec-sandbox.json')!)).toEqual({mode:'docker',network:'none',image:'debian:stable-slim'});
  expect(await row('agent.execSandbox').read()).toBe('docker');
  expect(await readExecSandboxSettings()).toMatchObject({mode:'docker',image:'debian:stable-slim',network:'none',source:{mode:'setting',image:'setting',network:'setting'}});
  // Choosing a backend that may be missing can turn exec off, so it needs the owner's confirmation; auto never does.
  expect(row('agent.execSandbox').risk!('docker')).toContain('exec');
  expect(row('agent.execSandbox').risk!('auto')).toBeNull();
  expect(()=>row('agent.execSandbox').parse('vm')).toThrow(/auto, os, docker, lightvm/);
  expect(()=>row('agent.execSandboxImage').parse('--privileged')).toThrow();
  expect(()=>row('agent.execSandboxImage').parse('Img With Spaces')).toThrow();
  expect(()=>row('agent.execSandboxNetwork').parse('host')).toThrow(/none 또는 bridge/);
  process.env.AGENTOS_EXEC_SANDBOX='os';process.env.AGENTOS_EXEC_SANDBOX_NETWORK='bridge';process.env.AGENTOS_EXEC_SANDBOX_IMAGE='-v /:/host';
  expect(await readExecSandboxSettings()).toMatchObject({mode:'os',network:'bridge',image:'debian:stable-slim',source:{mode:'env',network:'env',image:'setting'}});
 });
 it('resolves os to the OS sandbox only, auto to the OS sandbox first, and an unavailable explicit backend to an error',async()=>{
  for(const key of sandboxEnv)delete process.env[key];
  process.env.AGENTOS_EXEC_SANDBOX='os';
  expect((await resolveExecIsolation(async()=>'none')).isolation).toBe('none');
  expect((await resolveExecIsolation(async()=>'sandbox-exec')).isolation).toBe('sandbox-exec');
  process.env.AGENTOS_EXEC_SANDBOX='auto';
  expect((await resolveExecIsolation(async()=>'landlock')).isolation).toBe('landlock');
  const light=await probeLightVm();
  expect((await resolveExecIsolation(async()=>'none')).isolation).toBe(dockerReady?'docker':light.ok?'lightvm':'none');
  if(!light.ok){
   process.env.AGENTOS_EXEC_SANDBOX='lightvm';
   await expect(resolveExecIsolation(async()=>'sandbox-exec')).rejects.toThrow(/agent.execSandbox is lightvm, but no light VM sandbox is available/);
  }
  const status=await execSandboxStatus(async()=>'none');
  expect(status.summary).toContain('exec 격리');
  expect(status.docker.state).toBe(dockerReady?'ok':'unavailable');
 });
});

describe('container mount plan',()=>{
 let base:string;
 beforeEach(async()=>{base=await realpath(await mkdtemp(join(tmpdir(),'exec-mounts-')));for(const dir of ['home/AgentOS/private','home/AgentOS/ws/sub','home/.docker','outside'])await mkdir(join(base,dir),{recursive:true});});
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});
 it('mounts only the workspace in workspace scope, and refuses protected state that overlaps it',async()=>{
  const root=join(base,'home/AgentOS/ws');
  expect(await sandboxMounts({scope:'workspace',root,protectedRoots:[join(base,'home/AgentOS/private')],cwd:join(root,'sub')})).toEqual({binds:[{path:root,readonly:false}],masks:[],home:root,homeWritable:true});
  await expect(sandboxMounts({scope:'workspace',root,protectedRoots:[join(root,'sub')],cwd:root})).rejects.toThrow(/overlaps the agent workspace/);
  await expect(sandboxMounts({scope:'workspace',root,protectedRoots:[join(base,'home/AgentOS')],cwd:root})).rejects.toThrow(/overlaps the agent workspace/);
 });
 it('gives host scope a read-only home with protected state masked when it lies in the home folder, else a writable home',async()=>{
  const home=join(base,'home'),root=join(home,'AgentOS/ws'),privateDir=join(home,'AgentOS/private');
  expect(await sandboxMounts({scope:'host',root,protectedRoots:[privateDir],cwd:root,home})).toEqual({binds:[{path:home,readonly:true},{path:root,readonly:false}],masks:[privateDir,join(home,'.docker')],home,homeWritable:false});
  expect(await sandboxMounts({scope:'host',root,protectedRoots:[join(base,'outside')],cwd:home,home})).toEqual({binds:[{path:home,readonly:false}],masks:[],home,homeWritable:true});
  await expect(sandboxMounts({scope:'host',root,protectedRoots:[privateDir],cwd:join(base,'outside'),home})).rejects.toThrow(/only mounts/);
  await expect(sandboxMounts({scope:'host',root,protectedRoots:[privateDir],cwd:privateDir,home})).rejects.toThrow(/only mounts/);
  expect(mountField('source=/a,b "c"')).toBe('"source=/a,b ""c"""');
 });
});

describe.skipIf(!dockerReady)('exec in a Docker container (real daemon)',()=>{
 let base:string,root:string,outside:string,protectedDir:string;
 const context=(scope:NativeToolContext['scope'],extra:Partial<NativeToolContext>={}):NativeToolContext=>({scope,root,protectedRoots:[protectedDir],audit:async()=>{},execIsolation:'docker',...extra});
 const exec=async(args:Record<string,unknown>,scope:NativeToolContext['scope']='workspace',signal?:AbortSignal)=>{
  const tool=workspaceTools(context(scope)).find(item=>item.name==='exec') as AgentTool;
  const result=await tool.execute('call',args,signal);
  return {text:result.content.map(block=>block.type==='text'?block.text:'').join(''),details:result.details as Record<string,unknown>};
 };
 beforeEach(async()=>{
  for(const key of sandboxEnv)delete process.env[key];
  base=await realpath(await mkdtemp(join(tmpdir(),'exec-docker-')));
  root=join(base,'workspace');outside=join(base,'outside');protectedDir=join(base,'private');
  for(const dir of [root,outside,protectedDir])await mkdir(dir);
  await writeFile(join(outside,'note.txt'),'outside secret');await writeFile(join(protectedDir,'auth-secret'),'PRIVATE');
 });
 // Docker Desktop releases a bind mount a moment after `run --rm` returns; until then macOS refuses to remove the mounted folder.
 afterEach(async()=>{restoreEnv();for(let attempt=0;;attempt++){try{await rm(base,{recursive:true,force:true});break;}catch(error){if(attempt>=20)throw error;await new Promise(resolve=>setTimeout(resolve,250));}}});

 it('keeps a workspace-scoped command inside the workspace: protected state and the rest of the host are not there, and only the workspace is writable',async()=>{
  const {text,details}=await exec({command:[
   'cat '+join(protectedDir,'auth-secret')+' 2>&1 || echo no-protected','ls '+protectedDir+' 2>&1 || echo no-protected-dir',
   'cat '+join(outside,'note.txt')+' 2>&1 || echo no-outside',
   'touch '+join(outside,'made.txt')+' 2>/dev/null || echo no-write-outside','touch /usr/made 2>/dev/null || echo no-write-root','touch /tmp/t && echo tmp-ok',
   'echo inside > made.txt && echo wrote','pwd','grep CapEff /proc/self/status','id -u',
  ].join('\n')});
  for(const marker of ['no-protected','no-protected-dir','no-outside','no-write-root','tmp-ok','wrote',root,'CapEff:\t0000000000000000',String(process.getuid!())])expect(text).toContain(marker);
  expect(text).not.toContain('PRIVATE');expect(text).not.toContain('outside secret');
  expect(details).toMatchObject({exitCode:0,sandbox:expect.stringContaining('docker')});
  await expect(lstat(join(outside,'made.txt'))).rejects.toThrow();
  // Written with the host user's identity at the same absolute path.
  expect(await readFile(join(root,'made.txt'),'utf8')).toBe('inside\n');
  expect((await stat(join(root,'made.txt'))).uid).toBe(process.getuid!());
 },120_000);

 it('passes no AgentOS environment variable into the container, and reports the exit code',async()=>{
  process.env.AGENTOS_SANDBOX_TEST_SECRET='s3cr3t-value';process.env.ANTHROPIC_API_KEY='sk-ant-test-leak';
  try{
   const {text,details}=await exec({command:'env; exit 42'});
   expect(text).not.toContain('s3cr3t-value');expect(text).not.toContain('sk-ant-test-leak');expect(text).not.toContain('AGENTOS_SANDBOX_TEST_SECRET');
   expect(text).toContain('HOME='+root);expect(text).toContain('[exit code 42; ran in docker');
   expect(details).toMatchObject({exitCode:42});
  }finally{delete process.env.AGENTOS_SANDBOX_TEST_SECRET;delete process.env.ANTHROPIC_API_KEY;}
 },60_000);

 it('stops a command at its time limit and removes its container',async()=>{
  const started=Date.now(),{details}=await exec({command:'sleep 60',timeoutMs:2000});
  expect(details).toMatchObject({timedOut:true});
  expect(Date.now()-started).toBeLessThan(20_000);
  expect(await execContainers()).not.toContain(details.container);
 },60_000);

 it('removes the container when the run is cancelled',async()=>{
  const controller=new AbortController(),before=new Set(await execContainers());
  const running=exec({command:'sleep 60'},'workspace',controller.signal);
  let name:string|undefined;
  for(let attempt=0;attempt<100&&!name;attempt++){await new Promise(resolve=>setTimeout(resolve,100));name=(await execContainers()).find(item=>!before.has(item));}
  expect(name).toBeDefined();
  controller.abort();
  await expect(running).rejects.toThrow();
  expect(await execContainers()).not.toContain(name);
 },60_000);

 it('leaves no container behind when cancelled while docker is still creating it',async()=>{
  const before=new Set(await execContainers());
  for(const delay of [0,50,150,300]){
   const controller=new AbortController(),running=exec({command:'sleep 60'},'workspace',controller.signal);
   setTimeout(()=>controller.abort(),delay);
   await expect(running).rejects.toThrow();
  }
  let left:string[]=[];
  for(let attempt=0;attempt<40;attempt++){left=(await execContainers()).filter(item=>!before.has(item));if(!left.length)break;await new Promise(resolve=>setTimeout(resolve,250));}
  expect(left).toEqual([]);
 },60_000);

 it('bounds a large output the same way as the OS sandbox does',async()=>{
  const {text,details}=await exec({command:'head -c 6000000 /dev/zero | tr "\\0" a; echo; echo tail-marker'});
  expect(details).toMatchObject({exitCode:0,truncated:true});
  expect(text).toContain('tail-marker');
  expect(text.length).toBeLessThan(200_000);
 },60_000);

 it('runs host scope with home read-only and protected state masked when it lies in the home folder',async()=>{
  const home=join(base,'home'),hostRoot=join(home,'AgentOS/ws'),privateDir=join(home,'AgentOS/private');
  for(const dir of [hostRoot,privateDir,join(home,'docs')])await mkdir(dir,{recursive:true});
  await writeFile(join(privateDir,'auth-secret'),'PRIVATE');await writeFile(join(home,'docs/readme.txt'),'home file');
  const {code,output}=await runLauncher({scope:'host',root:hostRoot,protectedRoots:[privateDir],cwd:hostRoot,home,command:[
   'cat '+join(privateDir,'auth-secret')+' 2>&1 || echo masked','ls -A '+privateDir+' 2>&1; echo listed',
   'cat '+join(home,'docs/readme.txt'),'touch '+join(home,'docs/new')+' 2>/dev/null || echo home-ro',
   'mv '+join(home,'AgentOS')+' '+join(home,'moved')+' 2>/dev/null || echo no-rename','echo ok > '+join(hostRoot,'w.txt')+' && echo ws-rw',
  ].join('\n'),image:execSandboxDefaults.image,network:'none'});
  expect(code).toBe(0);
  for(const marker of ['masked','listed','home file','home-ro','no-rename','ws-rw'])expect(output).toContain(marker);
  expect(output).not.toContain('PRIVATE');
  expect(await readFile(join(privateDir,'auth-secret'),'utf8')).toBe('PRIVATE');
  await expect(lstat(join(home,'docs/new'))).rejects.toThrow();
 },60_000);

 it('has no network but loopback when the network is none',async()=>{
  const {code,output}=await runLauncher({scope:'workspace',root,protectedRoots:[protectedDir],cwd:root,command:'ls /sys/class/net | grep -q "^eth" && echo has-eth; timeout 3 bash -c "echo > /dev/tcp/1.1.1.1/53" 2>/dev/null && echo reached || echo unreachable',image:execSandboxDefaults.image,network:'none'});
  expect(code).toBe(0);expect(output.trim()).toBe('unreachable');
 },60_000);

 it.skipIf(osIsolation!=='none')('picks Docker in auto mode where the OS sandbox does not work',async()=>{
  process.env.AGENTOS_EXEC_SANDBOX='auto';
  const tool=workspaceTools(context('host',{execIsolation:undefined})).find(item=>item.name==='exec') as AgentTool;
  const result=await tool.execute('call',{command:'echo auto-ok'});
  expect(result.details).toMatchObject({exitCode:0,sandbox:expect.stringContaining('docker')});
  // The tool description built afterwards tells the model where its commands run.
  expect((workspaceTools(context('host')).find(item=>item.name==='exec') as AgentTool).description).toContain('Linux Docker container');
 },60_000);
});
