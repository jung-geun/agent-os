// Realistic 작업 관리자 API answers for ui-window-audit.test.ts: long process names and command lines, every protection level,
// IPv6 endpoints, many ports, every address scope and a launch with output.
import type {TaskEvent,TaskLaunch,TaskNetwork,TaskProcess,TaskProcessDetail,TaskProcessList,TaskResources} from '@agent-os/contracts/task-manager';

const gib=1024**3,now=()=>Date.now();
const names=['launchd','kernel_task','WindowServer','Google Chrome Helper (Renderer)','node','Visual Studio Code Helper (Plugin)','postgres','com.docker.virtualization','host-bridge','zsh','python3','OpenClaw Gateway','mds_stores','Dock','rapportd','sleep'];
function row(index:number):TaskProcess{
 const name=names[index%names.length]!,pid=index===0?1:index===1?0:300+index*17,ppid=index<2?0:index%5===0?1:300+(index-1)*17;
 const protection:TaskProcess['protection']=pid<=1?{level:'deny',reasons:['PID 1 (init·launchd) — 시스템 전체가 멈출 수 있습니다']}:name==='host-bridge'?{level:'deny',reasons:['AgentOS 핵심 서비스(supervisor·host-bridge)']}:name==='Dock'?{level:'warn',reasons:['로그인 세션·시스템 핵심 프로세스']}:index%7===3?{level:'deny',reasons:['다른 사용자(UID 0)의 프로세스 — 권한이 없습니다']}:{level:'ok',reasons:[]};
 return {pid,ppid,uid:index%7===3?0:501,user:index%7===3?'root':'owner',name,state:['S','R','S','Ss','I','T','U','Z'][index%8]!,startedAt:now()-index*3_600_000,startIdentity:String(1_765_000_000+index),
  cpuPercent:index===1?null:[38.2,12.5,64.1,8.3,4.2,2.1,0.4,1.8,145.5][index%9]!,cpuTimeSeconds:index*523.7,rssBytes:Math.round((index%6+1)*180*1024**2),threads:index%9+1,
  command:index%4===0?'/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=utility --utility-sub-type=node.mojom.NodeService --lang=ko --service-sandbox-type=none --api-key=[가림] --user-data-dir=/Users/owner/Library/Application Support/Code':'/usr/local/bin/'+name.toLowerCase().replace(/\s+/g,'-')+' --serve --port '+(3000+index),
  kernel:pid===0,agentos:name==='node'||name==='host-bridge'||name==='OpenClaw Gateway',mine:index%7!==3,protection,
  disk:index%3===0?null:{readBytesPerSecond:index*120_000,writtenBytesPerSecond:index*40_000},network:index%4===0?null:{receivedBytesPerSecond:index*9000,sentBytesPerSecond:index*3000}};
}
export const taskProcessList=():TaskProcessList=>({sampledAt:now(),platform:'darwin',selfUid:501,controlPid:351,rows:Array.from({length:64},(_,index)=>row(index)),omitted:0,source:'ps',error:null});
export const taskProcessDetail=(pid:number):TaskProcessDetail=>{
 const base=taskProcessList().rows.find(item=>item.pid===pid)??row(4);
 return {...base,commandFull:base.command+' --very-long-option-name=/Users/owner/Projects/agentos/apps/control/src/main.ts --agent-os-home /Users/owner/Library/Application Support/AgentOS',openFiles:184,parentName:'launchd',children:3,
  sockets:[{pid:base.pid,process:base.name,uid:501,protocol:'tcp',family:'ipv4',localAddress:'127.0.0.1',localPort:4310,remoteAddress:null,remotePort:null,state:'LISTEN',listening:true},{pid:base.pid,process:base.name,uid:501,protocol:'tcp',family:'ipv6',localAddress:'2001:db8::1c',localPort:50322,remoteAddress:'2606:4700::6810:84e5',remotePort:443,state:'ESTABLISHED',listening:false}]};
};
export const taskResources=():TaskResources=>({sampledAt:now(),platform:'darwin',
 cpu:{model:'Apple M2 Pro',cores:Array.from({length:10},(_,index)=>({userPercent:(index*13)%70,systemPercent:(index*7)%20}))},
 memory:{totalBytes:32*gib,swap:{totalBytes:4*gib,usedBytes:Math.round(2.9*gib)},details:[{label:'앱 메모리(익명)',bytes:9*gib},{label:'와이어드',bytes:4*gib},{label:'압축(물리 사용)',bytes:3*gib},{label:'파일 캐시',bytes:8*gib},{label:'여유',bytes:2*gib}]},
 gpus:[{name:'Apple M2 Pro',usagePercent:18,memoryUsedBytes:1.4*gib,memoryTotalBytes:null,source:'IOAccelerator'}],gpuNote:'Apple GPU는 통합 메모리를 쓰므로 GPU 전용 메모리 총량은 없습니다. 메모리 값은 드라이버가 사용 중인 시스템 메모리입니다.',
 volumes:[{device:'/dev/disk3s1s1',mount:'/',totalBytes:994*gib,usedBytes:15*gib,availableBytes:212*gib},{device:'/dev/disk3s5',mount:'/System/Volumes/Data',totalBytes:994*gib,usedBytes:760*gib,availableBytes:212*gib},{device:'/dev/disk5s1',mount:'/Volumes/외장 백업 디스크 (Time Machine)',totalBytes:4000*gib,usedBytes:2100*gib,availableBytes:1900*gib}],
 diskIo:{readBytesPerSecond:2_551_253,writtenBytesPerSecond:234_134,readOpsPerSecond:11,writeOpsPerSecond:46,devices:[{name:'disk driver 1',readBytesPerSecond:2_551_253,writtenBytesPerSecond:234_134}]},
 interfaces:[{name:'en0',up:true,addresses:['192.168.50.50','fe80::8fb:566f:1c2d:9a10'],receivedBytes:16_135_369_678,sentBytes:7_519_316_550,receivedBytesPerSecond:1_240_000,sentBytesPerSecond:320_000},{name:'lo0',up:true,addresses:['127.0.0.1','::1'],receivedBytes:53_725_021_885,sentBytes:53_725_021_885,receivedBytesPerSecond:74_000,sentBytesPerSecond:74_000},{name:'utun4',up:true,addresses:['100.101.102.103'],receivedBytes:900_000_000,sentBytes:120_000_000,receivedBytesPerSecond:2000,sentBytesPerSecond:900},{name:'gif0',up:false,addresses:[],receivedBytes:0,sentBytes:0,receivedBytesPerSecond:null,sentBytesPerSecond:null}]});
export const taskNetwork=():TaskNetwork=>({sampledAt:now(),source:'lsof -nP -i',truncated:false,error:null,retentionHours:24,
 connections:[
  ...Array.from({length:18},(_,index)=>({pid:400+index,process:names[(index+3)%names.length]!,uid:501,protocol:'tcp' as const,family:index%3?'ipv4' as const:'ipv6' as const,localAddress:index%3?'192.168.50.50':'2001:db8::1c',localPort:50000+index,remoteAddress:index%3?'17.57.146.'+index:'2606:4700::6810:84e'+index,remotePort:[443,5223,22,993][index%4]!,state:['ESTABLISHED','CLOSE_WAIT','TIME_WAIT','SYN_SENT'][index%4]!,listening:false})),
  ...Array.from({length:12},(_,index)=>({pid:500+(index%5),process:names[(index+4)%names.length]!,uid:501,protocol:index%4===3?'udp' as const:'tcp' as const,family:index%2?'ipv6' as const:'ipv4' as const,localAddress:index%2?'::':'*',localPort:[3000,4310,5432,8080,5353,49152,7000,22,631,11434,6379,9229][index]!,remoteAddress:null,remotePort:null,state:index%4===3?null:'LISTEN',listening:true})),
 ],
 remotes:[
  {address:'17.57.146.20',scope:'public',firstSeen:now()-7_200_000,lastSeen:now(),connections:4,peakConnections:9,samples:120,ports:[443,5223],processes:['Safari','apsd'],hostname:'17.57.146.20.apple-push.example'},
  {address:'2606:4700::6810:84e5',scope:'public',firstSeen:now()-3_600_000,lastSeen:now()-60_000,connections:0,peakConnections:2,samples:12,ports:[443],processes:['Google Chrome Helper (Renderer)'],hostname:null},
  {address:'192.168.50.1',scope:'private',firstSeen:now()-86_000_000,lastSeen:now(),connections:1,peakConnections:1,samples:400,ports:[53],processes:['mDNSResponder'],hostname:null},
  {address:'100.64.12.7',scope:'shared',firstSeen:now()-600_000,lastSeen:now()-300_000,connections:0,peakConnections:1,samples:3,ports:[41641],processes:['tailscaled'],hostname:null},
  {address:'fe80::1c2d:9a10',scope:'link-local',firstSeen:now()-900_000,lastSeen:now(),connections:1,peakConnections:1,samples:30,ports:[5353],processes:['rapportd'],hostname:null},
 ]});
export const taskLaunches=():{items:TaskLaunch[]}=>({items:[
 {id:'launch-1',pid:51234,label:'/usr/bin/python3 -m http.server 8000 --directory /Users/owner/Projects/site/build',shell:false,cwd:'/Users/owner',startedAt:now()-120_000,exitedAt:null,exitCode:null,signal:null,running:true,output:'Serving HTTP on :: port 8000 (http://[::]:8000/) ...\n::1 - - [15/Dec/2026 23:57:01] "GET / HTTP/1.1" 200 -\n',truncated:false,error:null},
 {id:'launch-2',pid:51200,label:'ls -la | head',shell:true,cwd:'/tmp',startedAt:now()-600_000,exitedAt:now()-599_000,exitCode:0,signal:null,running:false,output:'total 0\ndrwxrwxrwt  12 root  wheel  384 Dec 15 23:57 .\n',truncated:false,error:null},
]});
export const taskEvents=():{items:TaskEvent[]}=>({items:[
 {at:now()-30_000,kind:'signal',summary:'SIGTERM → python3 (PID 51234)',outcome:'ok'},
 {at:now()-90_000,kind:'signal',summary:'SIGKILL → launchd (PID 1) · PID 1 (init·launchd) — 시스템 전체가 멈출 수 있습니다',outcome:'denied'},
 {at:now()-120_000,kind:'launch',summary:'python3 · 인자 5개 · PID 51234',outcome:'ok'},
]});
