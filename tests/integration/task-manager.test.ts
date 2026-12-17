import Fastify,{type FastifyInstance} from 'fastify';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {constants} from 'node:os';
import {randomUUID} from 'node:crypto';
import {hashPassword} from 'better-auth/crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {addressScope,maskCommand,parseCpuTime,parseDf,parseDiskstats,parseIoregGpu,parseIoregStorage,parseLsof,parseMacPs,parseNetstatInterfaces,parseNvidiaSmi,parseProcNet,parseProcNetDev,parseProcStat,parseSs,parseSwapUsage,parseVmStat,procNetAddress,splitEndpoint} from '../../apps/control/src/task-manager-parse.ts';
import {TaskManagerService,type TaskFs,type TaskRun} from '../../apps/control/src/task-manager.ts';
import {registerTaskManagerRoutes} from '../../apps/control/src/task-manager-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth,type AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

const HOME='/Users/owner/Library/Application Support/AgentOS';
const uid=process.getuid!();
const lstart='Mon Dec 15 23:57:01 2026',startSeconds=String(new Date(2026,11,15,23,57,1).getTime()/1000);
/** One ps "fields" line in the exact column order the service asks for. */
const psLine=(pid:number,ppid:number,user:number,name:string,command=name,state='S',time='0:01.50')=>({fields:`${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${String(user).padStart(5)} owner            ${state}    ${time}  20480   0.5 ${lstart}     ${name}`,args:`${String(pid).padStart(5)} ${command}`});
function macRun(rows:ReturnType<typeof psLine>[],extra:Record<string,string>={}):TaskRun{
 return async(file,args)=>{
  if(file==='/bin/ps'){
   const only=args.includes('-p')?Number(args[args.indexOf('-p')+1]):null,selected=rows.filter(row=>only===null||Number(row.fields.trim().split(/\s+/)[0])===only);
   return selected.map(row=>args.at(-1)==='pid=,args='?row.args:row.fields).join('\n')+'\n';
  }
  return extra[file+' '+args.join(' ')]??extra[file]??null;
 };
}

describe('task manager parsers',()=>{
 it('parses macOS ps output with spaces in executable paths and command lines',()=>{
  const fields=[
   '    1     0     0 root             Ss     2:10.37  13568   0.0 Mon Dec  1 09:00:00 2026     /sbin/launchd',
   '  812     1   501 owner            S      1:02:03.45 409600  12.5 Mon Dec 15 23:57:01 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
   'garbage line',
  ].join('\n');
  const args='    1 /sbin/launchd\n  812 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer --api-key=sk-ant-abcdefghijklmnopqrstuv\n';
  const rows=parseMacPs(fields,args);
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({pid:812,ppid:1,uid:501,user:'owner',name:'Google Chrome',state:'S',cpuPercent:12.5,rssBytes:409600*1024,cpuTimeSeconds:3723.45,startIdentity:startSeconds});
  expect(rows[1]!.command).toContain('--type=renderer');
  expect(rows[0]).toMatchObject({pid:1,name:'launchd',kernel:false,startedAt:new Date(2026,11,1,9,0,0).getTime()});
  expect(parseCpuTime('2-03:04:05')).toBe(2*86400+3*3600+4*60+5);
  expect(parseCpuTime('0:00.03')).toBeCloseTo(0.03);
 });
 it('parses Linux /proc stat with a parenthesis in the command name',()=>{
  const stat='4321 (tmux: server) S 1 4321 4321 0 -1 4194560 3000 0 0 0 250 50 0 0 20 0 3 0 123456 10000000 2000 18446744073709551615';
  expect(parseProcStat(stat)).toMatchObject({pid:4321,name:'tmux: server',state:'S',ppid:1,cpuTicks:300,threads:3,startTicks:'123456'});
  expect(parseProcStat('garbage')).toBeNull();
 });
 it('reads a Linux process table from /proc (fixture filesystem) with users, start time, kernel threads and CPU rates',async()=>{
  const files:Record<string,string>={
   '/proc/stat':'cpu 1 2 3\nbtime 1765000000\n','/etc/passwd':'root:x:0:0::/root:/bin/sh\nowner:x:1000:1000::/home/owner:/bin/bash\n',
   '/proc/1/stat':'1 (systemd) S 0 1 1 0 -1 0 0 0 0 0 100 50 0 0 20 0 1 0 5 0 300','/proc/1/status':'Name:\tsystemd\nUid:\t0\t0\t0\t0\nVmRSS:\t 12000 kB\n','/proc/1/cmdline':'/sbin/init\0splash\0',
   '/proc/2/stat':'2 (kthreadd) S 0 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5 0 0','/proc/2/status':'Name:\tkthreadd\nUid:\t0\t0\t0\t0\n','/proc/2/cmdline':'',
   '/proc/77/stat':'77 (kworker/0:1) I 2 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 6 0 0','/proc/77/status':'Name:\tkworker\nUid:\t0\t0\t0\t0\n','/proc/77/cmdline':'',
   '/proc/500/stat':'500 (node) S 1 500 500 0 -1 0 0 0 0 0 1000 200 0 0 20 0 11 0 50000 0 9000','/proc/500/status':'Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t 81920 kB\n','/proc/500/cmdline':'node\0server.js\0--token\0hunter2-secret\0',
  };
  let ticks=1200;
  const fs:TaskFs={read:async path=>{if(path==='/proc/500/stat')return `500 (node) S 1 500 500 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 11 0 50000 0 9000`;if(path in files)return files[path]!;throw Object.assign(new Error('missing'),{code:'ENOENT'});},list:async path=>{if(path==='/proc')return ['1','2','77','500','self','net'];throw new Error('missing');},link:async()=>'',executable:async()=>false};
  let now=1_000_000;
  const service=new TaskManagerService({home:HOME,platform:'linux',fs,run:async()=>null,now:()=>now,selfPid:999,selfUid:1000});
  const first=await service.processes();
  expect(first.source).toBe('/proc');
  const byPid=new Map(first.rows.map(row=>[row.pid,row]));
  expect(byPid.get(1)).toMatchObject({user:'root',name:'systemd',rssBytes:12000*1024,command:'/sbin/init splash',protection:{level:'deny'}});
  expect(byPid.get(2)).toMatchObject({kernel:true,command:'[kthreadd]'});
  expect(byPid.get(77)).toMatchObject({kernel:true,state:'I'});
  expect(byPid.get(77)!.protection.reasons.join()).toContain('커널 스레드');
  expect(byPid.get(500)).toMatchObject({user:'owner',threads:11,rssBytes:81920*1024,mine:true,startedAt:(1765000000+500)*1000,protection:{level:'ok'}});
  expect(byPid.get(500)!.command).toBe('node server.js --token [가림]');
  ticks+=100;now+=2000;
  const second=await service.processes();
  expect(second.rows.find(row=>row.pid===500)!.cpuPercent).toBeCloseTo(50);
 });
 it('parses lsof -F connections (IPv4, IPv6, listen, UDP) and splits endpoints',()=>{
  const text=['p1006','crapportd','u501','f11','tIPv4','PTCP','n*:49152','TST=LISTEN','TQR=0','TQS=0','f12','tIPv6','PTCP','n[::1]:5432','TST=LISTEN',
   'p2201','cSafari','u501','f40','tIPv4','PTCP','n192.168.50.50:52234->17.57.146.20:5223','TST=ESTABLISHED','f41','tIPv6','PTCP','n[fe80:6::1c]:50000->[2606:4700::6810:84e5]:443','TST=CLOSE_WAIT','f42','tIPv4','PUDP','n*:5353'].join('\n');
  const rows=parseLsof(text);
  expect(rows).toHaveLength(5);
  expect(rows[0]).toMatchObject({pid:1006,process:'rapportd',uid:501,protocol:'tcp',family:'ipv4',localAddress:'*',localPort:49152,remoteAddress:null,state:'LISTEN',listening:true});
  expect(rows[1]).toMatchObject({family:'ipv6',localAddress:'::1',localPort:5432,listening:true});
  expect(rows[2]).toMatchObject({pid:2201,process:'Safari',localAddress:'192.168.50.50',localPort:52234,remoteAddress:'17.57.146.20',remotePort:5223,state:'ESTABLISHED',listening:false});
  expect(rows[3]).toMatchObject({localAddress:'fe80:6::1c',remoteAddress:'2606:4700::6810:84e5',remotePort:443,state:'CLOSE_WAIT'});
  expect(rows[4]).toMatchObject({protocol:'udp',localPort:5353,remoteAddress:null,listening:true,state:null});
  // The same socket held on two descriptors (sshd's session) is one connection, not two rows.
  const twice=parseLsof(['p77','csshd-session','u0','f5','tIPv4','PTCP','n10.0.0.2:22->10.0.0.9:51000','TST=ESTABLISHED','f7','tIPv4','PTCP','n10.0.0.2:22->10.0.0.9:51000','TST=ESTABLISHED'].join('\n'));
  expect(twice).toHaveLength(1);
  expect(splitEndpoint('[::ffff:127.0.0.1]:8080')).toEqual({address:'::ffff:127.0.0.1',port:8080});
  expect(splitEndpoint('0.0.0.0%lo:53')).toEqual({address:'0.0.0.0',port:53});
 });
 it('parses ss -tunap output, with or without a header and process owners',()=>{
  const text=['Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
   'udp   UNCONN 0      0          127.0.0.53%lo:53         0.0.0.0:*     users:(("systemd-resolve",pid=612,fd=13))',
   'tcp   LISTEN 0      4096           0.0.0.0:22           0.0.0.0:*     users:(("sshd",pid=900,fd=3),("systemd",pid=1,fd=50))',
   'tcp   ESTAB  0      36       192.168.1.5:22        203.0.113.9:51234 users:(("sshd",pid=1001,fd=4))',
   'tcp   TIME-WAIT 0   0      [::ffff:10.0.0.2]:443   [::ffff:10.0.0.9]:40000',
   'udp   ESTAB  0      0      192.168.1.5:41000       8.8.8.8:53'].join('\n');
  const rows=parseSs(text);
  expect(rows).toHaveLength(5);
  expect(rows[0]).toMatchObject({pid:612,process:'systemd-resolve',protocol:'udp',localAddress:'127.0.0.53',localPort:53,listening:true,state:null});
  expect(rows[1]).toMatchObject({pid:900,process:'sshd',state:'LISTEN',listening:true,localPort:22});
  expect(rows[2]).toMatchObject({remoteAddress:'203.0.113.9',remotePort:51234,state:'ESTABLISHED',listening:false});
  expect(rows[3]).toMatchObject({pid:null,state:'TIME_WAIT',family:'ipv6',remoteAddress:'::ffff:10.0.0.9'});
  expect(rows[4]).toMatchObject({protocol:'udp',remoteAddress:'8.8.8.8',listening:false});
 });
 it('parses /proc/net tables when ss is missing',()=>{
  expect(procNetAddress('0100007F')).toBe('127.0.0.1');
  expect(procNetAddress('00000000000000000000000001000000')).toBe('::1');
  expect(procNetAddress('0000000000000000FFFF00000100007F')).toBe('127.0.0.1');
  const tcp='  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0\n   1: 0501A8C0:0016 0971000A:C822 01 00000000:00000000 00:00000000 00000000  1000        0 12346 1 0000000000000000 100 0 0 10 0';
  const rows=parseProcNet(tcp,'tcp','ipv4');
  expect(rows[0]).toMatchObject({localAddress:'127.0.0.1',localPort:8080,state:'LISTEN',listening:true,inode:'12345',uid:1000});
  expect(rows[1]).toMatchObject({localAddress:'192.168.1.5',localPort:22,remoteAddress:'10.0.113.9',remotePort:51234,state:'ESTABLISHED'});
 });
 it('parses interface, volume, disk I/O, swap, vm_stat and GPU sources',()=>{
  const netstat=['Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
   'lo0        16384 <Link#1>                       8601294     0 53725021885  8601294     0 53725021885     0',
   'lo0        16384 127           127.0.0.1        8601294     - 53725021885  8601294     - 53725021885     -',
   'gif0*      1280  <Link#2>                             0     0          0        0     0          0     0',
   'en0        1500  <Link#6>    14:98:77:39:8c:15 14529084     0 16135369678 13175356     0 7519316550     0'].join('\n');
  const interfaces=parseNetstatInterfaces(netstat);
  expect(interfaces.get('en0')).toEqual({up:true,receivedBytes:16135369678,sentBytes:7519316550});
  expect(interfaces.get('gif0')).toEqual({up:false,receivedBytes:0,sentBytes:0});
  expect(parseProcNetDev('Inter-|   Receive\n face |bytes    packets\n  eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0\n').get('eth0')).toEqual({up:true,receivedBytes:1000,sentBytes:2000});
  const df='Filesystem     1024-blocks      Used Available Capacity  Mounted on\n/dev/disk3s1s1   239362496  13434256  24539152    36%    /\ndevfs                  245       245         0   100%    /dev\n/dev/disk4s1      1000000    500000    500000    50%    /Volumes/My Disk\n/dev/loop0 100 100 0 100% /snap/core\n';
  expect(parseDf(df)).toEqual([{device:'/dev/disk3s1s1',mount:'/',totalBytes:239362496*1024,usedBytes:13434256*1024,availableBytes:24539152*1024},{device:'/dev/disk4s1',mount:'/Volumes/My Disk',totalBytes:1024000000,usedBytes:512000000,availableBytes:512000000}]);
  expect(parseIoregStorage('"Statistics" = {"Operations (Write)"=15,"Bytes (Read)"=1326849179648,"Bytes (Write)"=379173699584,"Operations (Read)"=47}')).toEqual([{name:'disk driver 1',readBytes:1326849179648,writtenBytes:379173699584,readOps:47,writeOps:15}]);
  expect(parseDiskstats('   8       0 sda 100 0 2000 0 50 0 4000 0 0 0 0\n   7       0 loop0 1 0 2 0 0 0 0 0 0 0 0\n')).toEqual([{name:'sda',readBytes:2000*512,writtenBytes:4000*512,readOps:100,writeOps:50}]);
  expect(parseSwapUsage('total = 4096.00M  used = 3110.69M  free = 985.31M  (encrypted)')).toEqual({totalBytes:4096*1024**2,usedBytes:Math.round(3110.69*1024**2)});
  expect(parseVmStat('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               10.\nPages wired down:                        2.\nFile-backed pages:                        3.\n')).toEqual([{label:'와이어드',bytes:2*16384},{label:'파일 캐시',bytes:3*16384},{label:'여유',bytes:10*16384}]);
  expect(parseIoregGpu('+-o AGXAcceleratorG13G_B0  <class AGXAcceleratorG13G_B0, id 1>\n    {\n      "model" = "Apple M2 Pro"\n      "PerformanceStatistics" = {"In use system memory"=294420480,"Device Utilization %"=37,"Renderer Utilization %"=30}\n    }\n')).toEqual([{name:'Apple M2 Pro',usagePercent:37,memoryUsedBytes:294420480,memoryTotalBytes:null,source:'IOAccelerator'}]);
  expect(parseNvidiaSmi('NVIDIA GeForce RTX 3080, 12, 1024, 10240\n')).toEqual([{name:'NVIDIA GeForce RTX 3080',usagePercent:12,memoryUsedBytes:1024*1024**2,memoryTotalBytes:10240*1024**2,source:'nvidia-smi'}]);
 });
 it('classifies addresses without lookups and masks secrets in command lines',()=>{
  expect(['127.0.0.1','10.1.2.3','172.20.0.1','192.168.0.4','169.254.1.1','100.64.0.1','224.0.0.251','8.8.8.8','::1','fe80::1','fd00::1','ff02::fb','2606:4700::1','::ffff:192.168.1.1'].map(addressScope))
   .toEqual(['loopback','private','private','private','link-local','shared','multicast','public','loopback','link-local','private','multicast','public','private']);
  const masked=maskCommand('node app.js --password hunter2 API_KEY=abc123 --auth-token=xyz -H "Authorization: Bearer abcdefghijklmnop1234" sk-ant-api03-fake0bcdefghijklmnopqrstuvwx tokenizer input.txt');
  expect(masked).not.toMatch(/hunter2|abc123|xyz|abcdefghijklmnop1234|sk-ant-api03/);
  expect(masked).toContain('--password [가림]');expect(masked).toContain('API_KEY=[가림]');expect(masked).toContain('tokenizer input.txt');
  expect(maskCommand('x'.repeat(600)).length).toBe(512);
 });
});

describe('task manager service',()=>{
 it('protects PID 1, Control, AgentOS services, other users and kernel threads; warns for AgentOS children',async()=>{
  const self=4000;
  const rows=[psLine(0,0,0,'kernel_task'),psLine(1,0,0,'/sbin/launchd'),psLine(3000,1,uid,'node',`/opt/node ${HOME}/../agentos/scripts/agent-os.ts up --foreground --home ${HOME}`),
   psLine(self,3000,uid,'node',`/opt/node apps/control/src/main.ts --agent-os-home ${HOME}`),psLine(3001,3000,uid,'host-bridge',`${HOME}/.build/host-bridge/host-bridge --agent-os-home ${HOME}`),
   psLine(4100,self,uid,'bash','bash -lc pnpm test'),psLine(5000,1,uid+1,'/usr/sbin/cupsd'),psLine(6000,1,uid,'/usr/bin/vim','vim notes.txt'),psLine(6001,1,uid,'/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock')];
  const service=new TaskManagerService({home:HOME,platform:'darwin',run:macRun(rows),selfPid:self,selfUid:uid,kill:vi.fn()});
  const list=await service.processes(),level=(pid:number)=>list.rows.find(row=>row.pid===pid)!.protection;
  expect(level(0).level).toBe('deny');expect(level(1).level).toBe('deny');
  expect(level(self)).toMatchObject({level:'deny'});expect(level(self).reasons[0]).toContain('Control');
  expect(level(3000).level).toBe('deny');expect(level(3001).level).toBe('deny');
  expect(level(5000)).toMatchObject({level:'deny'});expect(level(5000).reasons.join()).toContain('다른 사용자');
  expect(level(4100)).toMatchObject({level:'warn'});expect(level(6001)).toMatchObject({level:'warn'});
  expect(level(6000)).toEqual({level:'ok',reasons:[]});
  expect(list.rows.filter(row=>row.agentos).map(row=>row.pid).sort()).toEqual([3000,3001,4000,4100]);
  for(const pid of [0,1,self,3000,3001,5000])await expect(service.signal(pid,{signal:'SIGTERM',startIdentity:startSeconds,acknowledgeRisk:true})).rejects.toMatchObject({status:403});
  await expect(service.signal(4100,{signal:'SIGKILL',startIdentity:startSeconds})).rejects.toMatchObject({status:409,code:'risk_acknowledgement_required'});
  await expect(service.signal(6000,{signal:'SIGTERM',startIdentity:'1'})).rejects.toMatchObject({status:409,code:'process_changed'});
  await expect(service.signal(6000,{signal:99,startIdentity:startSeconds})).rejects.toMatchObject({status:422});
  await expect(service.signal(7777,{signal:'SIGTERM',startIdentity:startSeconds})).rejects.toMatchObject({status:404});
  expect(service.options.kill).not.toHaveBeenCalled();
  await service.signal(4100,{signal:'SIGKILL',startIdentity:startSeconds,acknowledgeRisk:true});
  await service.signal(6000,{signal:constants.signals.SIGCONT,startIdentity:startSeconds});
  expect(service.options.kill).toHaveBeenNthCalledWith(1,4100,9);expect(service.options.kill).toHaveBeenNthCalledWith(2,6000,constants.signals.SIGCONT);
  const events=service.events();
  expect(events[0]).toMatchObject({kind:'signal',outcome:'ok'});expect(events[0]!.summary).toContain('SIGCONT');
  expect(events.some(event=>event.outcome==='denied'&&event.summary.includes('PID 1'))).toBe(true);
 });
 it('sends a real SIGTERM to a child process it is allowed to signal, and records an audit event without the command line',async()=>{
  const child=spawn('/bin/sleep',['30'],{stdio:'ignore'});
  await once(child,'spawn');
  try{
   const audit=vi.fn(async()=>{});
   const service=new TaskManagerService({home:HOME,platform:'darwin',run:macRun([psLine(child.pid!,process.pid,uid,'/bin/sleep','/bin/sleep 30 --secret-token=abc')]),selfPid:1_999_999,selfUid:uid,audit});
   const detail=(await service.processes()).rows.find(row=>row.pid===child.pid)!;
   expect(detail.protection.level).toBe('ok');expect(detail.command).toBe('/bin/sleep 30 --secret-token=[가림]');
   const exited=once(child,'exit');
   expect(await service.signal(child.pid!,{signal:'SIGTERM',startIdentity:detail.startIdentity})).toMatchObject({signal:'SIGTERM',outcome:'sent'});
   const [code,signal]=await exited;
   expect(code).toBeNull();expect(signal).toBe('SIGTERM');
   expect(audit).toHaveBeenCalledWith('task_manager.signal',{pid:child.pid,name:'sleep',signal:'SIGTERM',outcome:'ok'});
   expect(JSON.stringify(audit.mock.calls)).not.toContain('secret');
  }finally{child.kill('SIGKILL');}
 });
 it('launches without a shell by default, captures a masked output tail, and lets the owner stop what it launched',async()=>{
  const audit=vi.fn(async()=>{});
  const launched=new Map<number,ReturnType<typeof psLine>>();
  const run:TaskRun=async(file,args)=>{
   if(file!=='/bin/ps')return null;
   const only=args.includes('-p')?Number(args[args.indexOf('-p')+1]):null;
   return [...launched.entries()].filter(([pid])=>only===null||pid===only).map(([,row])=>args.at(-1)==='pid=,args='?row.args:row.fields).join('\n');
  };
  const service=new TaskManagerService({home:HOME,platform:'darwin',run,selfPid:process.pid,selfUid:uid,audit});
  const echo=await service.launch({command:'/bin/echo',args:['hello; rm -rf /','sk-ant-api03-fake0bcdefghijklmnopqrstuvwx']});
  await vi.waitFor(()=>expect(service.launches()[0]!.running).toBe(false));
  const done=service.launches()[0]!;
  expect(done).toMatchObject({id:echo.id,shell:false,exitCode:0});
  expect(done.output).toContain('hello; rm -rf /');expect(done.output).not.toContain('sk-ant-api03');
  const sleeper=await service.launch({command:'sleep 30 && echo never',shell:true,cwd:'/tmp'});
  expect(sleeper.running).toBe(true);
  launched.set(sleeper.pid!,psLine(sleeper.pid!,process.pid,uid,'/bin/sh','/bin/sh -c sleep 30 && echo never'));
  // A child of Control, but launched here by the owner: no extra acknowledgement is needed.
  const row=(await service.processes()).rows.find(item=>item.pid===sleeper.pid)!;
  expect(row.protection.level).toBe('ok');
  try{
   await service.signal(sleeper.pid!,{signal:'SIGTERM',startIdentity:row.startIdentity});
   await vi.waitFor(()=>expect(service.launches()[0]).toMatchObject({running:false,signal:'SIGTERM'}));
  }finally{try{process.kill(-sleeper.pid!,'SIGKILL');}catch{/* group already gone */}}
  await expect(service.launch({command:'/definitely/missing/program'})).rejects.toMatchObject({status:422,code:'launch_failed'});
  await expect(service.launch({command:'ls',cwd:'relative/dir'})).rejects.toMatchObject({status:422});
  for(const call of audit.mock.calls)expect(JSON.stringify(call)).not.toMatch(/hello|rm -rf|sk-ant|never/);
  expect(audit).toHaveBeenCalledWith('task_manager.launch',expect.objectContaining({executable:'echo',argCount:2,shell:false}));
 });
 it('groups remote IPs across samples, keeps first/last seen and scopes, and looks up reverse DNS only on request',async()=>{
  let now=10_000_000,sample=0;
  const samples=[
   ['p10','cSafari','u501','f1','tIPv4','PTCP','n192.168.1.2:50000->17.57.146.20:443','TST=ESTABLISHED','f2','tIPv4','PTCP','n192.168.1.2:50001->17.57.146.20:5223','TST=ESTABLISHED','f3','tIPv4','PTCP','n127.0.0.1:50002->127.0.0.1:5432','TST=ESTABLISHED','f4','tIPv4','PTCP','n*:22','TST=LISTEN'].join('\n'),
   ['p11','ccurl','u501','f5','tIPv4','PTCP','n192.168.1.2:50010->93.184.216.34:443','TST=ESTABLISHED'].join('\n'),
  ];
  const reverse=vi.fn(async()=>['example.com']);
  const service=new TaskManagerService({home:HOME,platform:'darwin',run:async file=>file==='/usr/sbin/lsof'?samples[sample]!:null,now:()=>now,reverse});
  const first=await service.network();
  expect(first.connections).toHaveLength(4);
  expect(first.remotes.find(entry=>entry.address==='17.57.146.20')).toMatchObject({scope:'public',connections:2,ports:[443,5223],processes:['Safari'],firstSeen:now,samples:1});
  expect(first.remotes.find(entry=>entry.address==='127.0.0.1')?.scope).toBe('loopback');
  expect(reverse).not.toHaveBeenCalled();
  now+=60_000;sample=1;
  const second=await service.network();
  expect(second.remotes[0]).toMatchObject({address:'93.184.216.34',connections:1});
  expect(second.remotes.find(entry=>entry.address==='17.57.146.20')).toMatchObject({connections:0,peakConnections:2,lastSeen:now-60_000,firstSeen:now-60_000});
  expect(await service.reverseDns({address:'93.184.216.34'})).toEqual({address:'93.184.216.34',hostnames:['example.com'],error:null});
  await expect(service.reverseDns({address:'not-an-ip'})).rejects.toMatchObject({status:422});
  now+=25*3600_000;sample=1;
  expect((await service.network()).remotes.map(entry=>entry.address)).toEqual(['93.184.216.34']);
 });
 it('computes per-core CPU, disk I/O and interface rates from consecutive samples',async()=>{
  let now=1000,read=1000,cpuUser=100;
  const run:TaskRun=async(file,args)=>{
   if(file==='/usr/sbin/ioreg'&&args.includes('IOBlockStorageDriver'))return `"Statistics" = {"Bytes (Read)"=${read},"Bytes (Write)"=0,"Operations (Read)"=1,"Operations (Write)"=0}`;
   if(file==='/usr/sbin/netstat')return 'Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\nen0 1500 <Link#6> 14:98:77:39:8c:15 1 0 '+read+' 1 0 500 0\n';
   if(file==='/bin/df')return 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1 100 50 50 50% /\n';
   if(file==='/usr/sbin/sysctl')return 'total = 1024.00M  used = 512.00M  free = 512.00M';
   return null;
  };
  const cpus=()=>[{model:'Test CPU',speed:1,times:{user:cpuUser,nice:0,sys:50,idle:850,irq:0}}];
  const service=new TaskManagerService({home:HOME,platform:'darwin',run,now:()=>now,cpus});
  const first=await service.resources();
  expect(first.cpu).toEqual({model:'Test CPU',cores:[{userPercent:null,systemPercent:null}]});
  expect(first.memory.swap).toEqual({totalBytes:1024**3,usedBytes:512*1024**2});
  expect(first.gpus).toEqual([]);expect(first.gpuNote).toContain('알 수 없음');
  now+=2000;read+=4000;cpuUser+=100;
  const second=await service.resources();
  expect(second.cpu.cores[0]!.userPercent).toBeCloseTo(100);
  expect(second.diskIo).toMatchObject({readBytesPerSecond:2000,writtenBytesPerSecond:0});
  expect(second.interfaces.find(item=>item.name==='en0')).toMatchObject({receivedBytesPerSecond:2000,sentBytesPerSecond:0});
  expect(second.volumes).toHaveLength(1);
 });
});

describe('task manager HTTP authorization',()=>{
 let f:IntegrationFixture,app:FastifyInstance|undefined;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await app?.close();app=undefined;await f?.close();},60000);
 async function ownerSession(auth:AuthService){
  const password='Synthetic-task-owner-'+randomUUID();await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)})`;
  const host=new URL(f.config.origin).host,headers={host,origin:f.config.origin,'content-type':'application/json'},login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers,body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));expect(login.status).toBe(200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),session=await auth.handler(new Request(f.config.origin+'/api/owner/session',{headers:{...headers,cookie}}));expect(session.status).toBe(200);const {csrfToken}=await session.json() as {csrfToken:string};return {host,origin:f.config.origin,cookie,'x-agent-os-csrf':csrfToken};
 }
 it('serves the owner only: 401 without a session, 403 without CSRF or for agent credentials, never running ps or kill for them',async()=>{
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));app=Fastify();principals.install(app);
  app.setErrorHandler((error,_request,reply)=>{const status=error instanceof AppError?error.status:typeof error==='object'&&error!==null&&'statusCode'in error&&typeof error.statusCode==='number'?error.statusCode:500;return reply.code(status).send({error:{code:error instanceof AppError?error.code:'internal_error'}});});
  const run=vi.fn(macRun([psLine(6000,1,uid,'/usr/bin/vim','vim --api-key sk-ant-api03-fake0bcdefghijklmnopqrstuvwx notes.txt')])),kill=vi.fn();
  registerTaskManagerRoutes(app,{taskManager:new TaskManagerService({home:HOME,platform:'darwin',run,kill,selfPid:2_000_001,selfUid:uid}),auth});await app.ready();
  const reads=['/api/system/task-manager/processes','/api/system/task-manager/processes/6000','/api/system/task-manager/resources','/api/system/task-manager/network','/api/system/task-manager/launches','/api/system/task-manager/events'];
  const writes:[string,Record<string,unknown>][]=[['/api/system/task-manager/processes/6000/signal',{signal:'SIGTERM',startIdentity:startSeconds}],['/api/system/task-manager/launch',{command:'/usr/bin/true'}],['/api/system/task-manager/network/reverse-dns',{address:'8.8.8.8'}]];
  for(const url of [...reads,...writes.map(([url])=>url)])expect(agentRoutePolicy(url.endsWith('signal')||url.endsWith('launch')||url.endsWith('reverse-dns')?'POST':'GET',url.replace('/6000','/:pid'))).toBe('deny');
  for(const url of reads)expect((await app.inject({url})).statusCode,url).toBe(401);
  for(const [url,payload] of writes)expect((await app.inject({method:'POST',url,headers:{origin:f.config.origin},payload})).statusCode,url).toBe(401);
  const headers=await ownerSession(auth),{['x-agent-os-csrf']:_csrf,...withoutCsrf}=headers;
  for(const [url,payload] of writes)expect((await app.inject({method:'POST',url,headers:withoutCsrf,payload})).statusCode,url).toBe(403);
  for(const actor of [{kind:'main' as const,id:randomUUID()},{kind:'subagent' as const,id:randomUUID()}])for(const purpose of ['tools','screen'] as const){
   const credential=await principals.mint({actor,purpose});
   for(const credentials of [{authorization:'Bearer '+credential.token},{...headers,authorization:'Bearer '+credential.token}]){
    for(const url of reads){const result=await app.inject({url,headers:credentials});expect(result.statusCode,url).toBe(403);expect(result.body).not.toContain('vim');}
    for(const [url,payload] of writes)expect((await app.inject({method:'POST',url,headers:credentials,payload})).statusCode,url).toBe(403);
   }
   await principals.revoke(credential.token);
  }
  expect(run).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
  const list=await app.inject({url:'/api/system/task-manager/processes',headers});
  expect(list.statusCode).toBe(200);expect(list.headers['cache-control']).toBe('no-store');
  expect(list.body).toContain('vim --api-key [가림] notes.txt');expect(list.body).not.toContain('sk-ant-api03');
  const detail=await app.inject({url:'/api/system/task-manager/processes/6000',headers});
  expect(detail.json()).toMatchObject({pid:6000,commandFull:'vim --api-key [가림] notes.txt'});
  expect((await app.inject({url:'/api/system/task-manager/processes/abc',headers})).statusCode).toBe(422);
  const signal=await app.inject({method:'POST',url:'/api/system/task-manager/processes/6000/signal',headers,payload:{signal:'SIGTERM',startIdentity:startSeconds}});
  expect(signal.statusCode).toBe(200);expect(kill).toHaveBeenCalledWith(6000,15);
  expect((await app.inject({url:'/api/system/task-manager/events',headers})).json().items[0]).toMatchObject({kind:'signal',outcome:'ok'});
 });
});
