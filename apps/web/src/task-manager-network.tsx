import {useMemo,useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import type {TaskConnection,TaskNetwork,TaskRemoteHost} from '@agent-os/contracts/task-manager';
import {api} from './api.ts';
import {MacButton,MacEmptyState,MacSegmented,MacTable,type MacColumn} from './mac-app/index.ts';
import {connectionText,endpoint,formatTime,listeningByProcess,scopeLabels} from './task-manager-model.ts';

type View='connections'|'ports'|'remotes';
const views:{value:View;label:string}[]=[{value:'connections',label:'연결'},{value:'ports',label:'열린 포트'},{value:'remotes',label:'원격 IP 추적'}];
type PortGroup=ReturnType<typeof listeningByProcess>[number];

/** 연결 tab: every socket with its process, the listening ports per process, and remote addresses tracked across samples. */
export function NetworkConnections({data,error,search,onSelectPid}:{data:TaskNetwork|undefined;error:Error|null;search:string;onSelectPid:(pid:number)=>void}){
 const [view,setView]=useState<View>('connections'),[protocol,setProtocol]=useState<'all'|'tcp'|'udp'>('all'),[hideLoopback,setHideLoopback]=useState(true),[limit,setLimit]=useState(200);
 const cache=useQueryClient(),[lookups,setLookups]=useState<Record<string,string>>({});
 const needle=search.trim().toLocaleLowerCase('ko-KR');
 const loopback=(address:string|null)=>!!address&&/^(127\.|::1$|::ffff:127\.)/.test(address);
 const connections=useMemo(()=>(data?.connections??[]).filter(row=>(protocol==='all'||row.protocol===protocol)&&(!hideLoopback||!(loopback(row.localAddress)&&(row.remoteAddress===null||loopback(row.remoteAddress))))&&(!needle||connectionText(row).includes(needle))),[data,protocol,hideLoopback,needle]);
 const established=connections.filter(row=>!row.listening),ports=listeningByProcess(connections);
 const remotes=(data?.remotes??[]).filter(entry=>(!hideLoopback||entry.scope!=='loopback')&&(!needle||(entry.address+' '+entry.processes.join(' ')+' '+(entry.hostname??'')).toLocaleLowerCase('ko-KR').includes(needle)));
 async function reverse(entry:TaskRemoteHost){
  setLookups(current=>({...current,[entry.address]:'조회 중…'}));
  try{
   const result=await api<{hostnames:string[];error:string|null}>('/api/system/task-manager/network/reverse-dns',{address:entry.address});
   setLookups(current=>({...current,[entry.address]:result.hostnames[0]??result.error??'기록 없음'}));
   void cache.invalidateQueries({queryKey:['task-manager','network']});
  }catch(reason){setLookups(current=>({...current,[entry.address]:reason instanceof Error?reason.message:'조회 실패'}));}
 }
 const pidButton=(pid:number|null,label:string|null)=>pid===null?<span className="tm-muted">{label??'알 수 없음'}</span>:<button type="button" className="tm-link mac-bare" onClick={event=>{event.stopPropagation();onSelectPid(pid);}} title="프로세스 목록에서 선택">{label??'?'} <small>{pid}</small></button>;
 const connectionColumns:MacColumn<TaskConnection>[]=[
  {key:'process',label:'프로세스',render:row=>pidButton(row.pid,row.process)},{key:'protocol',label:'프로토콜',render:row=>row.protocol.toUpperCase()+(row.family==='ipv6'?'6':'')},
  {key:'local',label:'로컬 주소',nowrap:true,render:row=><span className="tm-mono">{endpoint(row.localAddress,row.localPort)}</span>},{key:'remote',label:'원격 주소',nowrap:true,render:row=><span className="tm-mono">{endpoint(row.remoteAddress,row.remotePort)}</span>},
  {key:'state',label:'상태',render:row=>row.state??'—'},
 ];
 const portColumns:MacColumn<PortGroup>[]=[
  {key:'process',label:'프로세스',render:group=>pidButton(group.pid,group.process)},
  {key:'ports',label:'열린 포트 (LISTEN · UDP 바인드)',render:group=><span className="tm-ports">{group.ports.map(port=><code key={port.protocol+port.address+port.port}>{port.protocol.toUpperCase()} {endpoint(port.address,port.port)}</code>)}</span>},
 ];
 const remoteColumns:MacColumn<TaskRemoteHost>[]=[
  {key:'address',label:'원격 IP',nowrap:true,render:entry=><span className="tm-mono">{entry.address}</span>},{key:'scope',label:'구분',nowrap:true,render:entry=><span className="tm-scope" data-scope={entry.scope}>{scopeLabels[entry.scope]}</span>},
  {key:'connections',label:'현재 연결',align:'end',render:entry=>entry.connections},{key:'peak',label:'최대',align:'end',render:entry=>entry.peakConnections},
  {key:'ports',label:'포트',nowrap:true,render:entry=><span className="tm-mono">{entry.ports.join(', ')||'—'}</span>},{key:'processes',label:'프로세스',className:'tm-wide',render:entry=>entry.processes.join(', ')||'—'},
  {key:'first',label:'처음 본 시각',nowrap:true,render:entry=>formatTime(entry.firstSeen)},{key:'last',label:'마지막',nowrap:true,render:entry=>formatTime(entry.lastSeen)},
  {key:'dns',label:'역방향 DNS',className:'tm-wide',render:entry=>lookups[entry.address]??entry.hostname??<MacButton role="secondary" small onClick={()=>void reverse(entry)}>조회</MacButton>},
 ];
 const rowIndex=useMemo(()=>new Map(established.map((row,index)=>[row,index])),[established]);
 const waiting=(text:string,waitText:string)=><MacEmptyState icon="list" title={data?text:waitText}/>;
 return <div className="tm-network">
  <div className="tm-filters">
   <MacSegmented label="연결 보기" value={view} onChange={value=>{setView(value);setLimit(200);}} options={views}/>
   <MacSegmented label="프로토콜" value={protocol} onChange={setProtocol} options={[{value:'all',label:'모두'},{value:'tcp',label:'TCP'},{value:'udp',label:'UDP'}]}/>
   <label className="tm-check"><input type="checkbox" checked={hideLoopback} onChange={event=>setHideLoopback(event.target.checked)}/> 루프백 숨기기</label>
   <span className="tm-count">{data?`${data.source} · ${formatTime(data.sampledAt,false)}`:'불러오는 중'}</span>
  </div>
  {error&&<p className="tm-error" role="alert">연결 목록을 불러오지 못했습니다: {error.message}</p>}
  {data?.error&&<p className="tm-error" role="status">{data.error}</p>}
  {data?.truncated&&<p className="tm-notice" role="status">연결이 너무 많아 앞의 5,000개만 표시합니다.</p>}
  {view==='connections'&&<MacTable caption="네트워크 연결 표" columns={connectionColumns} rows={established.slice(0,limit)} rowKey={row=>String(rowIndex.get(row))}
   empty={waiting('조건에 맞는 연결이 없습니다.','연결 목록을 기다립니다.')}/>}
  {view==='ports'&&<MacTable caption="열린 포트 표" columns={portColumns} rows={ports.slice(0,limit)} rowKey={group=>group.key} empty={waiting('열린 포트가 없습니다.','연결 목록을 기다립니다.')}/>}
  {view==='remotes'&&<>
   <small className="tm-help">이 창이 연결 목록을 받을 때마다 원격 주소별로 묶어 기록합니다(Control 메모리, 최근 {data?.retentionHours??24}시간, 최대 2,000개). 역방향 DNS는 누를 때만 한 번 조회하며, 위치 조회 같은 외부 서비스는 호출하지 않습니다.</small>
   <MacTable caption="원격 IP 표" columns={remoteColumns} rows={remotes.slice(0,limit)} rowKey={entry=>entry.address} empty={waiting('기록된 원격 주소가 없습니다.','연결 목록을 기다립니다.')}/>
  </>}
  {(view==='connections'?established.length:view==='ports'?ports.length:remotes.length)>limit&&<MacButton role="secondary" small className="tm-more" onClick={()=>setLimit(value=>value+200)}>200개 더 보기</MacButton>}
 </div>;
}
