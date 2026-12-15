import {describe,expect,it} from 'vitest';
import type {TaskConnection,TaskProcess} from '@agent-os/contracts/task-manager';
import {appendProcessHistory,compareProcesses,endpoint,filterProcesses,listeningByProcess,parseArgumentLines,processTree,stateLabel} from '../../apps/web/src/task-manager-model.ts';

const proc=(pid:number,ppid:number,name:string,extra:Partial<TaskProcess>={}):TaskProcess=>({pid,ppid,uid:501,user:'owner',name,state:'S',startedAt:0,startIdentity:String(pid),cpuPercent:pid%7,cpuTimeSeconds:1,rssBytes:pid*1000,threads:1,command:'/bin/'+name,kernel:false,agentos:false,mine:true,protection:{level:'ok',reasons:[]},disk:null,network:null,...extra});

describe('task manager web model',()=>{
 const rows=[proc(1,0,'launchd',{mine:false,user:'root'}),proc(10,1,'zsh'),proc(11,10,'node',{agentos:true,cpuPercent:null}),proc(12,10,'vim'),proc(20,1,'Dock'),proc(30,99,'orphan')];
 it('filters by scope and search (name, PID prefix, user, command)',()=>{
  expect(filterProcesses(rows,'mine','').map(row=>row.pid)).toEqual([10,11,12,20,30]);
  expect(filterProcesses(rows,'agentos','').map(row=>row.pid)).toEqual([11]);
  expect(filterProcesses(rows,'all','ROOT').map(row=>row.pid)).toEqual([1]);
  expect(filterProcesses(rows,'all','/bin/vi').map(row=>row.pid)).toEqual([12]);
  expect(filterProcesses(rows,'all','2').map(row=>row.pid)).toEqual([20]);
 });
 it('sorts with unavailable values last and builds a parent/child tree with collapsed branches',()=>{
  expect([...rows].sort(compareProcesses({key:'cpu',direction:'descending'})).map(row=>row.pid).at(-1)).toBe(11);
  expect([...rows].sort(compareProcesses({key:'cpu',direction:'ascending'})).map(row=>row.pid).at(-1)).toBe(11);
  const tree=processTree(rows,{key:'pid',direction:'ascending'});
  expect(tree.map(item=>[item.row.pid,item.depth])).toEqual([[1,0],[10,1],[11,2],[12,2],[20,1],[30,0]]);
  expect(tree.find(item=>item.row.pid===10)?.hasChildren).toBe(true);
  expect(processTree(rows,{key:'pid',direction:'ascending'},new Set([10])).map(item=>item.row.pid)).toEqual([1,10,20,30]);
 });
 it('keeps per-process history keyed by PID and start identity',()=>{
  let history=appendProcessHistory(new Map(),rows,1);
  history=appendProcessHistory(history,rows,2);
  expect(history.get('10:10')).toHaveLength(2);
  history=appendProcessHistory(history,[proc(10,1,'zsh',{startIdentity:'reused'})],3);
  expect(history.get('10:10')).toBeUndefined();expect(history.get('10:reused')).toHaveLength(1);
 });
 it('groups listening sockets per process and formats endpoints',()=>{
  const socket=(pid:number,port:number,address='*',protocol:'tcp'|'udp'='tcp'):TaskConnection=>({pid,process:'p'+pid,uid:501,protocol,family:address.includes(':')?'ipv6':'ipv4',localAddress:address,localPort:port,remoteAddress:null,remotePort:null,state:protocol==='tcp'?'LISTEN':null,listening:true});
  const groups=listeningByProcess([socket(5,8080),socket(5,8080,'::'),socket(5,8080),socket(6,53,'127.0.0.1','udp'),{...socket(7,1),listening:false}]);
  expect(groups.map(group=>[group.pid,group.ports.length])).toEqual([[6,1],[5,2]]);
  expect(endpoint('::1',3000)).toBe('[::1]:3000');expect(endpoint('*',null)).toBe('*:*');expect(endpoint(null,null)).toBe('—');
  expect(stateLabel('Ss+')).toBe('대기');expect(stateLabel('Z')).toBe('좀비');
  expect(parseArgumentLines('-l\n\n/tmp dir\n')).toEqual(['-l','/tmp dir']);
 });
});
