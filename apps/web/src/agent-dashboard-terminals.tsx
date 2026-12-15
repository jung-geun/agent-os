import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {sortTerminals,type AgentTerminalList} from '@agent-os/contracts/agent-terminals';
import {api} from './api.ts';

const stateLabel={blocked:'답 기다림',working:'작업 중',idle:'대기',exited:'끝남'} as const;
const appLabel={ghostty:'Ghostty',iterm:'iTerm',terminal:'Terminal.app',foot:'foot','gnome-terminal':'GNOME Terminal',konsole:'Konsole',xterm:'xterm','xdg-terminal-exec':'xdg-terminal-exec'} as const;

/** Dashboard summary of the agent terminals (herdr-core). No screen here: "Mac 터미널에서 열기" shows the session in a real macOS terminal app. */
export function DashboardTerminals(){
 const list=useQuery({queryKey:['agent-terminals-summary'],queryFn:()=>api<AgentTerminalList>('/api/agent-terminals'),refetchInterval:15_000,retry:false});
 const [note,setNote]=useState('');
 const data=list.data;
 if(!data?.available)return null;
 const items=sortTerminals(data.terminals).filter(item=>item.state!=='exited').slice(0,8);
 async function open(address:string){
  try{await api('/api/agent-terminals/'+encodeURIComponent(address)+'/ghostty',{});setNote(address+'을(를) 이 Mac의 터미널 앱으로 띄웠습니다.');}
  catch(error){setNote(error instanceof Error?error.message:'창을 띄우지 못했습니다.');}
 }
 return <article className="dash-card dash-wide" aria-label="에이전트 터미널">
  <h3>에이전트 터미널 <em>{items.length}</em></h3>
  <ul>
   {items.map(item=><li key={item.address}><span className="dash-row"><span className="dash-row-title"><strong>{item.address}{item.name?' · '+item.name:''}</strong><span className="dash-tag" data-bad={item.state==='blocked'||undefined}>{stateLabel[item.state]}</span></span>
    <button type="button" className="chat-icon-button" disabled={!data.viewerApp} title={data.viewerApp?appLabel[data.viewerApp]+'로 이 Mac 화면에 띄웁니다':'terminal.viewer 설정을 확인하세요'} onClick={()=>void open(item.address)}>Mac 터미널에서 열기</button></span></li>)}
   {!items.length&&<li className="dash-muted">열려 있는 터미널이 없습니다.</li>}
  </ul>
  {note&&<p className="dash-muted" role="status">{note}</p>}
 </article>;
}
