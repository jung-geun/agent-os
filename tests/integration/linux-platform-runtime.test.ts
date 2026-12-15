import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import type {Sql} from '@agent-os/db';
import {agentImageVolumes,createSandboxRuntime,gatewayPaths,gatewaySupport,inspectGateway,NamedVolumeStore,prepareGateway,startGateway,stopGateway} from '@agent-os/runtime';
import {linuxPressureLevel,parseLinuxHostMemory,parseLinuxMeminfo,parseLinuxPressure,readHostMemory,readLinuxHostMemory} from '../../apps/control/src/host-memory-admission.ts';
import {collectHostSensors,collectLinuxHostSensors,parseHostSensors,parseLinuxProcStat,type LinuxSensorReader} from '../../apps/control/src/host-sensors.ts';
import {builtExecSandboxHelper,installedExecSandboxHelper,resolveExecSandboxHelper,trustedHelperFile} from '../../apps/control/src/native-exec-sandbox.ts';
import {LinuxComputerService} from '../../apps/control/src/linux-computer-service.ts';
import {checkVzAdmission} from '../../apps/control/src/vz-admission.ts';
import {cleanResources} from '../../scripts/clean-resources.ts';

/*
 * AgentOS on a Linux host (roadmap 1.3 / 3a): the runtime, host and sandbox pieces start without macOS-only components, switch
 * off what this device cannot do with a reason, and use the Linux implementation where one exists. Everything here runs on macOS
 * too: the platform is overridden per test and /proc, /sys and Docker are fakes. The macOS behaviour is covered by the existing
 * suites (host-*, vz-*, native-exec-sandbox, linux-computer) and the darwin cases below.
 */

const descriptor=Object.getOwnPropertyDescriptor(process,'platform')!;
const as=(value:NodeJS.Platform)=>Object.defineProperty(process,'platform',{...descriptor,value});
afterEach(()=>{Object.defineProperty(process,'platform',descriptor);});
const root=resolve(import.meta.dirname,'../..');

describe('sandbox gateway on a Linux host',()=>{
 let home:string;
 beforeEach(async()=>{home=await realpath(await mkdtemp(join(tmpdir(),'aos-linux-gateway-')));});
 afterEach(async()=>{await rm(home,{recursive:true,force:true});});
 it('is supported only on Apple Silicon macOS and says why elsewhere',()=>{
  expect(gatewaySupport('darwin','arm64')).toEqual({supported:true,reason:null});
  for(const [platform,arch] of [['linux','arm64'],['linux','x64'],['darwin','x64']] as const){
   const support=gatewaySupport(platform,arch);
   expect(support.supported).toBe(false);
   expect(support.reason).toContain(platform+'/'+arch);
   expect(support.reason).toContain('사용할 수 없습니다');
  }
 });
 it('lets setup and the supervisor continue without a gateway: nothing is downloaded, started or stopped',async()=>{
  as('linux');
  const config={home,port:17671};
  // prepareGateway only returns its paths: no release download, no private directories, no certificates.
  expect(await prepareGateway(config)).toEqual(gatewayPaths(config));
  await expect(readFile(join(home,'runtime'))).rejects.toMatchObject({code:'ENOENT'});
  const status=await inspectGateway(config);
  expect(status.state).toBe('unavailable');expect(status.reason).toContain('Apple Silicon macOS');
  let readinessCalls=0;
  expect((await startGateway(config,{verifyReady:async()=>{readinessCalls++;}})).state).toBe('unavailable');
  expect(readinessCalls).toBe(0);
  expect((await stopGateway(config)).state).toBe('unavailable');
 });
 it('keeps the macOS gateway path unchanged: no process record means stopped, not unavailable',async()=>{
  as('darwin');
  if(process.arch!=='arm64')return;
  expect((await inspectGateway({home,port:17671})).state).toBe('stopped');
 });
});

describe('gateway features on a Linux host answer runtime_unavailable',()=>{
 it('createSandboxRuntime does not connect and every sandbox operation fails closed with the reason',async()=>{
  as('linux');
  const runtime=await createSandboxRuntime({gateway:'https://127.0.0.1:17671',tlsDir:'/nonexistent/tls'});
  expect(runtime.unavailableReason).toContain('Main 샌드박스 실행');
  const ref={agentId:'a2e9e93e-cb88-4ccd-9239-1967d0d81a4c',generation:1,name:'aos0123456789abcdef',id:'x',workspace:'default' as const};
  const refusal={code:'runtime_unavailable',status:503};
  await expect(runtime.inspect(ref)).rejects.toMatchObject(refusal);
  await expect(runtime.lookup(ref.agentId,1)).rejects.toMatchObject(refusal);
  await expect(runtime.stop(ref)).rejects.toMatchObject(refusal);
  await expect(runtime.remove(ref)).rejects.toMatchObject(refusal);
  await expect(runtime.create({agentId:ref.agentId,generation:1,imageDigest:'sha256:'+'a'.repeat(64),workVolume:'v',libraryVolume:'l',policy:{},providers:[],cpu:1,memoryMiB:512})).rejects.toMatchObject(refusal);
  await expect((async()=>{for await(const event of runtime.exec(ref,['/bin/true']))return event;})()).rejects.toMatchObject(refusal);
  await expect(runtime.providers.requireConfigured('agent-os-openai')).rejects.toMatchObject(refusal);
 });
 it('a missing agent image does not stop Control: no digest, the store refuses with how to rebuild',async()=>{
  // An image name that cannot exist: docker answers "No such image" (or is absent here); either way Control must start.
  const {imageDigest,volumes}=await agentImageVolumes({unavailableReason:undefined},'agent-os-missing-test-image:does-not-exist');
  expect(imageDigest).toBeNull();
  expect(volumes.unavailableReason).toMatch(/agent-os-missing-test-image:does-not-exist.*docker buildx bake -f infra\/docker-bake\.hcl --load/s);
  await expect(volumes.inspectImage()).rejects.toMatchObject({code:'runtime_unavailable'});
 });
 it('the old Docker agents need no agent image or Docker: the volume store refuses every operation',async()=>{
  as('linux');
  const runtime=await createSandboxRuntime({gateway:'https://127.0.0.1:17671',tlsDir:'/nonexistent/tls'});
  const {imageDigest,volumes}=await agentImageVolumes(runtime);
  expect(imageDigest).toBeNull();
  expect(volumes.unavailableReason).toBe(runtime.unavailableReason);
  const agent='a2e9e93e-cb88-4ccd-9239-1967d0d81a4c';
  for(const operation of [()=>volumes.ensure(agent),()=>volumes.inspectImage(),()=>volumes.assertOwned(agent,'work','agent-os-'+agent),()=>volumes.appendSnapshot(agent,{profileHash:'0'.repeat(64),files:[{path:'a',sha256:'0'.repeat(64),content:''}]})])
   await expect(operation()).rejects.toMatchObject({code:'runtime_unavailable'});
  // A normal store is unaffected.
  expect(new NamedVolumeStore('sha256:'+'b'.repeat(64)).unavailableReason).toBeUndefined();
 });
});

const meminfo=(available=6*1024*1024,{free=2*1024*1024,zswap=0}:{free?:number;zswap?:number}={})=>[
 'MemTotal:        8000000 kB','MemFree:         '+free+' kB','MemAvailable:    '+available+' kB','Buffers:          100000 kB','Cached:          3000000 kB',
 'SwapCached:            0 kB','Shmem:            200000 kB','SReclaimable:     300000 kB','Unevictable:       40000 kB',...zswap?['Zswap:            '+zswap+' kB']:[],
].join('\n')+'\n';
const psi=(some:number,full:number)=>`some avg10=${some.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=${full.toFixed(2)} avg60=0.00 avg300=0.00 total=0\n`;

describe('host memory admission from /proc/meminfo and PSI',()=>{
 it('parses meminfo and PSI and maps them onto the macOS levels',()=>{
  const memory=parseLinuxMeminfo(meminfo())!;
  expect(memory).toMatchObject({totalBytes:8000000*1024,availableBytes:6*1024*1024*1024,freeBytes:2*1024*1024*1024,zswapBytes:0});
  expect(parseLinuxPressure(psi(1.5,0))).toEqual({someAvg10:1.5,fullAvg10:0});
  expect(linuxPressureLevel(memory,{someAvg10:0,fullAvg10:0})).toBe(1);
  expect(linuxPressureLevel(memory,{someAvg10:12,fullAvg10:0})).toBe(2);
  expect(linuxPressureLevel(memory,{someAvg10:0,fullAvg10:0.5})).toBe(2);
  expect(linuxPressureLevel(memory,{someAvg10:50,fullAvg10:15})).toBe(4);
  expect(linuxPressureLevel({totalBytes:100,availableBytes:8},null)).toBe(2);
  expect(linuxPressureLevel({totalBytes:100,availableBytes:4},null)).toBe(4);
  expect(parseLinuxHostMemory(meminfo(),psi(0,0))).toEqual({level:1,availableBytes:6*1024*1024*1024});
  expect(parseLinuxHostMemory(meminfo(),null)).toEqual({level:1,availableBytes:6*1024*1024*1024});
 });
 it('refuses malformed or duplicated readings instead of guessing',()=>{
  for(const text of ['',meminfo().replace(/^MemAvailable.*\n/m,''),meminfo()+'MemFree: 1 kB\n',meminfo(9000000)])
   expect(()=>parseLinuxHostMemory(text,null)).toThrow(expect.objectContaining({code:'service_unavailable'}));
  expect(()=>parseLinuxHostMemory(meminfo(),'garbage')).toThrow(expect.objectContaining({code:'service_unavailable'}));
  expect(parseLinuxPressure(psi(120,0))).toBeNull();
 });
 it('reads /proc through the injected reader, tolerates a kernel without PSI, and has no reading elsewhere',async()=>{
  expect(await readLinuxHostMemory(async path=>{if(path==='/proc/meminfo')return meminfo(300000);throw Object.assign(new Error('no psi'),{code:'ENOENT'});})).toEqual({level:4,availableBytes:300000*1024});
  await expect(readLinuxHostMemory(async()=>{throw new Error('no proc');})).rejects.toMatchObject({code:'service_unavailable'});
  await expect(readHostMemory('win32')).rejects.toMatchObject({code:'service_unavailable'});
 });
});

/** A small fake of /proc and /sys: one physical link, one veth, three processes (one unreadable, one recycled while read). */
function fakeLinux():LinuxSensorReader{
 let recycledReads=0;
 const files:Record<string,string|(()=>string)>={
  '/proc/meminfo':meminfo(5*1024*1024,{zswap:20000}),'/proc/pressure/memory':psi(12,0),
  '/sys/class/net/eth0/type':'1\n','/sys/class/net/eth0/operstate':'up\n','/sys/class/net/eth0/ifindex':'2\n','/sys/class/net/eth0/statistics/rx_bytes':'1000\n','/sys/class/net/eth0/statistics/tx_bytes':'2000\n',
  '/sys/class/net/veth1/type':'1\n','/sys/class/net/veth1/operstate':'up\n','/sys/class/net/veth1/ifindex':'9\n','/sys/class/net/veth1/statistics/rx_bytes':'5\n','/sys/class/net/veth1/statistics/tx_bytes':'5\n',
  '/sys/class/net/lo/type':'772\n','/sys/class/net/lo/operstate':'unknown\n','/sys/class/net/lo/ifindex':'1\n',
  '/proc/1/stat':'1 (systemd) S 0 1 1 0 -1 4194560 1 1 1 1 250 150 0 0 20 0 1 0 5 1 1 1',
  '/proc/1/status':'Name:\tsystemd\nUid:\t0\t0\t0\t0\nVmRSS:\t   12000 kB\n',
  '/proc/42/stat':'42 (node (main) x) R 1 42 42 0 -1 0 0 0 0 0 1200 300 0 0 20 0 11 0 777 1 1 1','/proc/42/status':'Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t  204800 kB\n','/proc/42/io':'rchar: 1\nwchar: 2\nsyscr: 1\nsyscw: 1\nread_bytes: 4096\nwrite_bytes: 8192\ncancelled_write_bytes: 0\n',
  '/proc/77/stat':()=>'77 (sh) S 1 77 77 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 '+(recycledReads++===0?'900':'901')+' 1 1 1','/proc/77/status':'Name:\tsh\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t 100 kB\n','/proc/77/io':'read_bytes: 0\nwrite_bytes: 0\n',
 };
 const dirs:Record<string,string[]>={'/sys/class/net':['eth0','lo','veth1'],'/sys/class/net/eth0/device':['vendor'],'/proc':['1','42','77','self','meminfo']};
 return {
  read:async path=>{const value=files[path];if(value===undefined)throw Object.assign(new Error('EACCES'),{code:'EACCES'});return typeof value==='function'?value():value;},
  list:async path=>{const value=dirs[path];if(!value)throw Object.assign(new Error('ENOENT'),{code:'ENOENT'});return value;},
  now:()=>123456789n,
 };
}

describe('Linux host sensors from /proc and /sys',()=>{
 it('produce the macOS helper contract so the resource monitor shows Linux hosts',async()=>{
  const sensors=parseHostSensors(await collectLinuxHostSensors(new AbortController().signal,fakeLinux()))!;
  expect(sensors.gpu).toBeNull();expect(sensors.power).toBeNull();expect(sensors.volumeCapacity).toBeNull();
  // Physical links only: veth and loopback have no device link.
  expect(sensors.network).toEqual({sampledAtNanoseconds:'123456789',interfaces:[{index:2,receivedBytes:'1000',sentBytes:'2000'}]});
  expect(sensors.memoryPressure).toBe('warning');
  const breakdown=sensors.memoryBreakdown!;
  expect(breakdown.freeBytes).toBe(2*1024*1024*1024);
  expect(breakdown.cachedBytes).toBe((100000+3000000+300000-200000)*1024);
  expect(breakdown.availableBytes).toBe(breakdown.freeBytes+breakdown.cachedBytes);
  expect(breakdown).toMatchObject({wiredBytes:40000*1024,compressedBytes:20000*1024});
  // pid 1: io unreadable (another user's) → omitted; pid 77: start time changed while read → omitted.
  expect(sensors.processes!.omittedCount).toBe(2);
  expect(sensors.processes!.rows).toEqual([{pid:42,name:'node (main) x',startIdentity:'777',cpuNanoseconds:String(1500n*10_000_000n),rssBytes:204800*1024,diskReadBytes:'4096',diskWrittenBytes:'8192',threadCount:11,user:'UID 1000',network:undefined}]);
 });
 it('parses /proc/<pid>/stat with spaces and parentheses in the name and rejects truncated lines',()=>{
  expect(parseLinuxProcStat('7 ((sd-pam)) S 1 7 7 0 -1 0 0 0 0 0 3 4 0 0 20 0 2 0 99 0 0')).toEqual({name:'(sd-pam)',cpuTicks:7n,threads:2,start:'99'});
  expect(parseLinuxProcStat('7 (x) S 1 7')).toBeNull();
  expect(parseLinuxProcStat('garbage')).toBeNull();
 });
 it('collectHostSensors takes the Linux path on Linux and still returns null on unsupported hosts',async()=>{
  // The real /proc of a macOS test host does not exist: every reading is simply unavailable, never an exception.
  const value=parseHostSensors(await collectHostSensors(new AbortController().signal,'/fixed',async()=>{throw new Error('no helper on Linux');},'linux'));
  expect(value).not.toBeNull();
  expect(await collectHostSensors(new AbortController().signal,'/fixed',async()=>'{}','win32')).toBeNull();
 });
});

describe('Landlock exec helper discovery',()=>{
 let dir:string;
 beforeEach(async()=>{dir=await realpath(await mkdtemp(join(tmpdir(),'aos-linux-helper-')));});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 it('prefers AGENT_OS_EXEC_SANDBOX, then the installed helper, then this checkout\'s build',()=>{
  expect(resolveExecSandboxHelper({AGENT_OS_EXEC_SANDBOX:'/opt/x/helper'},()=>true)).toBe('/opt/x/helper');
  expect(resolveExecSandboxHelper({},()=>true)).toBe(installedExecSandboxHelper);
  expect(resolveExecSandboxHelper({},path=>path===builtExecSandboxHelper)).toBe(builtExecSandboxHelper);
  expect(resolveExecSandboxHelper({},()=>false)).toBe(installedExecSandboxHelper);
  expect(builtExecSandboxHelper).toBe(join(root,'.build/native-exec-sandbox/native-exec-sandbox'));
 });
 it('trusts only an owner- or root-owned executable that group and others cannot write',async()=>{
  const helper=join(dir,'native-exec-sandbox');await writeFile(helper,'#!/bin/sh\n',{mode:0o700});
  expect(trustedHelperFile(helper)).toBe(true);
  await chmod(helper,0o720);expect(trustedHelperFile(helper)).toBe(false);
  await chmod(helper,0o600);expect(trustedHelperFile(helper)).toBe(false);
  expect(trustedHelperFile(join(dir,'missing'))).toBe(false);
  await mkdir(join(dir,'dir'));expect(trustedHelperFile(join(dir,'dir'))).toBe(false);
  expect(trustedHelperFile('/x',()=>({isFile:()=>true,uid:12345,mode:0o755}))).toBe(false);
  expect(trustedHelperFile('/x',()=>({isFile:()=>true,uid:0,mode:0o755}))).toBe(true);
 });
});

describe('Linux computers without a Docker Engine',()=>{
 let dir:string;
 const emptySql=Object.assign(async()=>[],{json:(value:unknown)=>value}) as unknown as Sql;
 beforeEach(async()=>{dir=await realpath(await mkdtemp(join(tmpdir(),'aos-linux-noengine-')));});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 it('Control starts on Linux: the backend is marked unavailable with the reason and admission can resume',async()=>{
  as('linux');
  const service=new LinuxComputerService(join(dir,'linux-computers'),emptySql,{dockerBinary:'/usr/bin/false'});
  try{
   await service.initialize();
   const list=await service.list();
   expect(list.capacity).toMatchObject({runtimeAvailable:false,admitted:false});
   expect(list.capacity.reason).toContain('Docker Engine에 연결할 수 없어');
   expect(list.base.blocker).toContain('Docker Engine');
   await expect(service.create({id:'a2e9e93e-cb88-4ccd-9239-1967d0d81a4c',name:'x'})).rejects.toMatchObject({code:'runtime_unavailable'});
   await service.pause();await expect(service.resume()).resolves.toBeUndefined();
  }finally{await service.close();}
 });
 it('macOS keeps failing start-up without an engine, as before',async()=>{
  as('darwin');
  const service=new LinuxComputerService(join(dir,'linux-computers'),emptySql,{dockerBinary:'/usr/bin/false'});
  try{await expect(service.initialize()).rejects.toBeDefined();}finally{await service.close().catch(()=>{});}
 });
});

describe('macOS-only features off Apple Silicon macOS',()=>{
 it('VZ admission reports this device as unsupported without measuring anything',async()=>{
  as('linux');
  const check=await checkVzAdmission(0);
  expect(check).toMatchObject({hostSupported:false,admitted:false,freeDiskBytes:0});
  expect(check.reason).toContain('이 기기에서는 macOS VM을 사용할 수 없습니다');
 });
 it('resource cleanup reports itself unsupported on Linux and reads nothing',async()=>{
  expect(await cleanResources({home:'/nonexistent'},'linux')).toMatchObject({mode:'unsupported',platform:'linux'});
 });
});

describe('Linux cfg branches of the Rust host helpers',()=>{
 it('host-pty and host-bridge build for Linux; the Landlock helper refuses to build elsewhere',async()=>{
  const pty=await readFile(join(root,'infra/host-tools/host-pty/src/main.rs'),'utf8'),bridge=await readFile(join(root,'infra/host-tools/host-bridge/src/main.rs'),'utf8');
  for(const source of [pty,bridge])expect(source).toContain('#![cfg(any(target_os = "macos", target_os = "linux"))]');
  // Linux UAPI values that differ from macOS.
  expect(pty).toContain('pub const TIOCSWINSZ: u64 = 0x5414;');expect(pty).toContain('pub const EAGAIN: c_int = 11;');expect(pty).toContain('pub const O_NONBLOCK: c_int = 0o4000;');
  expect(await readFile(join(root,'infra/native-exec-sandbox/src/main.rs'),'utf8')).toContain('compile_error!');
 });
});
