import {useMemo,useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import type {TaskNetwork,TaskRemoteHost} from '@agent-os/contracts/task-manager';
import {api} from './api.ts';
import {connectionText,endpoint,formatTime,listeningByProcess,scopeLabels} from './task-manager-model.ts';

type View='connections'|'ports'|'remotes';
const views:{key:View;label:string}[]=[{key:'connections',label:'연결'},{key:'ports',label:'열린 포트'},{key:'remotes',label:'원격 IP 추적'}];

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
 const pidButton=(pid:number|null,label:string|null)=>pid===null?<span className="tm-muted">{label??'알 수 없음'}</span>:<button type="button" className="tm-link" onClick={()=>onSelectPid(pid)} title="프로세스 목록에서 선택">{label??'?'} <small>{pid}</small></button>;
 return <div className="tm-network">
  <div className="tm-filters">
   <div className="tm-segment" role="group" aria-label="연결 보기">{views.map(item=><button key={item.key} type="button" aria-pressed={view===item.key} onClick={()=>{setView(item.key);setLimit(200);}}>{item.label}</button>)}</div>
   <div className="tm-segment" role="group" aria-label="프로토콜">{(['all','tcp','udp'] as const).map(item=><button key={item} type="button" aria-pressed={protocol===item} onClick={()=>setProtocol(item)}>{item==='all'?'모두':item.toUpperCase()}</button>)}</div>
   <label className="tm-check"><input type="checkbox" checked={hideLoopback} onChange={event=>setHideLoopback(event.target.checked)}/> 루프백 숨기기</label>
   <span className="tm-count">{data?`${data.source} · ${formatTime(data.sampledAt,false)}`:'불러오는 중'}</span>
  </div>
  {error&&<p className="tm-error" role="alert">연결 목록을 불러오지 못했습니다: {error.message}</p>}
  {data?.error&&<p className="tm-error" role="status">{data.error}</p>}
  {data?.truncated&&<p className="tm-notice" role="status">연결이 너무 많아 앞의 5,000개만 표시합니다.</p>}
  {view==='connections'&&<div className="tm-table-wrap" tabIndex={0} role="region" aria-label="네트워크 연결 표 · 가로 스크롤 가능">
   <table className="tm-table">
    <thead><tr><th scope="col" className="is-text">프로세스</th><th scope="col" className="is-text">프로토콜</th><th scope="col" className="is-text">로컬 주소</th><th scope="col" className="is-text">원격 주소</th><th scope="col" className="is-text">상태</th></tr></thead>
    <tbody>{established.slice(0,limit).map((row,index)=><tr key={index+':'+row.pid+':'+row.localPort+':'+row.remoteAddress+':'+row.remotePort}>
     <td className="is-text">{pidButton(row.pid,row.process)}</td><td className="is-text">{row.protocol.toUpperCase()}{row.family==='ipv6'?'6':''}</td>
     <td className="is-text tm-mono">{endpoint(row.localAddress,row.localPort)}</td><td className="is-text tm-mono">{endpoint(row.remoteAddress,row.remotePort)}</td><td className="is-text">{row.state??'—'}</td>
    </tr>)}
    {!established.length&&<tr><td colSpan={5} className="tm-empty">{data?'조건에 맞는 연결이 없습니다.':'연결 목록을 기다립니다.'}</td></tr>}</tbody>
   </table>
  </div>}
  {view==='ports'&&<div className="tm-table-wrap" tabIndex={0} role="region" aria-label="열린 포트 표 · 가로 스크롤 가능">
   <table className="tm-table">
    <thead><tr><th scope="col" className="is-text">프로세스</th><th scope="col" className="is-text">열린 포트 (LISTEN · UDP 바인드)</th></tr></thead>
    <tbody>{ports.slice(0,limit).map(group=><tr key={group.key}><td className="is-text">{pidButton(group.pid,group.process)}</td><td className="is-text"><span className="tm-ports">{group.ports.map(port=><code key={port.protocol+port.address+port.port}>{port.protocol.toUpperCase()} {endpoint(port.address,port.port)}</code>)}</span></td></tr>)}
    {!ports.length&&<tr><td colSpan={2} className="tm-empty">{data?'열린 포트가 없습니다.':'연결 목록을 기다립니다.'}</td></tr>}</tbody>
   </table>
  </div>}
  {view==='remotes'&&<>
   <small className="tm-help">이 창이 연결 목록을 받을 때마다 원격 주소별로 묶어 기록합니다(Control 메모리, 최근 {data?.retentionHours??24}시간, 최대 2,000개). 역방향 DNS는 누를 때만 한 번 조회하며, 위치 조회 같은 외부 서비스는 호출하지 않습니다.</small>
   <div className="tm-table-wrap" tabIndex={0} role="region" aria-label="원격 IP 표 · 가로 스크롤 가능">
    <table className="tm-table">
     <thead><tr><th scope="col" className="is-text">원격 IP</th><th scope="col" className="is-text">구분</th><th scope="col">현재 연결</th><th scope="col">최대</th><th scope="col" className="is-text">포트</th><th scope="col" className="is-text">프로세스</th><th scope="col" className="is-text">처음 본 시각</th><th scope="col" className="is-text">마지막</th><th scope="col" className="is-text">역방향 DNS</th></tr></thead>
     <tbody>{remotes.slice(0,limit).map(entry=><tr key={entry.address}>
      <td className="is-text tm-mono">{entry.address}</td><td className="is-text"><span className="tm-scope" data-scope={entry.scope}>{scopeLabels[entry.scope]}</span></td>
      <td>{entry.connections}</td><td>{entry.peakConnections}</td><td className="is-text tm-mono">{entry.ports.join(', ')||'—'}</td><td className="is-text">{entry.processes.join(', ')||'—'}</td>
      <td className="is-text">{formatTime(entry.firstSeen)}</td><td className="is-text">{formatTime(entry.lastSeen)}</td>
      <td className="is-text">{lookups[entry.address]??entry.hostname??<button type="button" className="secondary tm-small" onClick={()=>void reverse(entry)}>조회</button>}</td>
     </tr>)}
     {!remotes.length&&<tr><td colSpan={9} className="tm-empty">{data?'기록된 원격 주소가 없습니다.':'연결 목록을 기다립니다.'}</td></tr>}</tbody>
    </table>
   </div>
  </>}
  {(view==='connections'?established.length:view==='ports'?ports.length:remotes.length)>limit&&<button type="button" className="secondary tm-more" onClick={()=>setLimit(value=>value+200)}>200개 더 보기</button>}
 </div>;
}
