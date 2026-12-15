import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api } from './api.ts';

type TerminalRecord={id:string;agent_id:string;owner_run_id:string|null;generation:number;cols:number;rows:number;state:'opening'|'open'|'lost'|'closed'|'error';created_at:string};
const labels={opening:'여는 중',open:'실행 중',lost:'프로세스 소실',closed:'종료됨',error:'오류'};

export function AgentTerminal({agentId}:{agentId:string}) {
 const client=useQueryClient(),key=['terminals',agentId];
 const query=useQuery({queryKey:key,queryFn:()=>api<{terminals:TerminalRecord[]}>(`/api/agents/${encodeURIComponent(agentId)}/terminals`),refetchInterval:10000});
 const [selected,setSelected]=useState(''),[connection,setConnection]=useState<'disconnected'|'connecting'|'connected'>('disconnected'),[error,setError]=useState(''),[busy,setBusy]=useState(false),[attempt,setAttempt]=useState(0),[confirmClose,setConfirmClose]=useState(false);
 const element=useRef<HTMLDivElement>(null),socketRef=useRef<WebSocket|null>(null),terminalRef=useRef<Terminal|null>(null);
 const transcript=useQuery({queryKey:['terminal-transcript',agentId,selected],queryFn:()=>api<{output:string;output_truncated:boolean}>(`/api/terminals/${encodeURIComponent(selected)}/transcript`),enabled:false});
 const current=query.data?.terminals.find(item=>item.id===selected);
 useEffect(()=>{setSelected('');setConfirmClose(false);},[agentId]);
 useEffect(()=>{if(!selected&&query.data){const terminal=query.data.terminals.find(item=>item.state==='open'&&!item.owner_run_id);if(terminal)setSelected(terminal.id);}},[selected,query.data]);
 useEffect(()=>{
  if(!selected||!element.current||current?.state!=='open')return;
  let disposed=false,queuedBytes=0;setError('');setConnection('connecting');
  const terminal=new Terminal({cursorBlink:true,convertEol:false,scrollback:5000,allowProposedApi:false,screenReaderMode:true,disableStdin:false,fontSize:13,fontFamily:'ui-monospace, SFMono-Regular, Menlo, monospace',theme:{background:'#151922',foreground:'#e8edf5',cursor:'#e8edf5',selectionBackground:'#40536d'}});
  // Consume OSC 52 before the default parser; no remote clipboard read/write.
  const osc52=terminal.parser.registerOscHandler(52,()=>true),fit=new FitAddon();terminal.loadAddon(fit);terminal.open(element.current);terminalRef.current=terminal;fit.fit();
  const url=new URL(`/terminals/${encodeURIComponent(selected)}/stream`,window.location.href);url.protocol=url.protocol==='https:'?'wss:':'ws:';const socket=new WebSocket(url);socket.binaryType='arraybuffer';socketRef.current=socket;
  const sendSize=()=>{if(socket.readyState===WebSocket.OPEN&&connectionReady){socket.send(JSON.stringify({type:'resize',cols:Math.max(10,Math.min(500,terminal.cols)),rows:Math.max(2,Math.min(200,terminal.rows))}));}};let connectionReady=false;
  const resize=new ResizeObserver(()=>{if(disposed)return;fit.fit();sendSize();});resize.observe(element.current);
  const input=terminal.onData(data=>{if(socket.readyState!==WebSocket.OPEN||!connectionReady)return;const bytes=new TextEncoder().encode(data);if(socket.bufferedAmount+bytes.length>262144){setError('입력 전송이 지연되어 연결을 분리했습니다. 같은 터미널에 재접속하세요.');socket.close(1000,'Input backpressure');return;}for(let offset=0;offset<bytes.length;offset+=65536)socket.send(bytes.subarray(offset,offset+65536));});
  socket.onmessage=event=>{if(disposed)return;if(event.data instanceof ArrayBuffer){queuedBytes+=event.data.byteLength;if(queuedBytes>1048576){setError('표시할 출력이 너무 많아 연결을 분리했습니다. tmux는 유지됩니다. 재접속하세요.');socket.close(1000,'Rendering backpressure');return;}const bytes=new Uint8Array(event.data);terminal.write(bytes,()=>{queuedBytes-=bytes.length;});return;}try{const frame=JSON.parse(String(event.data)) as {type:string;code?:string;message?:string;exit_code?:number};if(frame.type==='attached'){connectionReady=true;setConnection('connected');fit.fit();sendSize();terminal.focus();}else if(frame.type==='error'){setError(`${frame.code??'terminal_error'}: ${frame.message??'터미널 연결 실패'}`);void client.invalidateQueries({queryKey:key});}else if(frame.type==='exit'){setConnection('disconnected');}}catch{setError('터미널 제어 메시지를 읽을 수 없습니다.');socket.close(1002,'Invalid control frame');}};
  socket.onerror=()=>{if(!disposed)setError('터미널 연결에 실패했습니다. 로그인과 sandbox 실행 상태를 확인하고 재접속하세요.');};
  socket.onclose=event=>{if(!disposed){setConnection('disconnected');if(event.code===1013)setError('연결 출력 한도에 도달했습니다. 같은 터미널에 재접속하면 tmux 작업을 이어볼 수 있습니다.');void client.invalidateQueries({queryKey:key});}};
  return()=>{disposed=true;resize.disconnect();input.dispose();osc52.dispose();socket.close(1000,'View detached');terminal.dispose();if(socketRef.current===socket)socketRef.current=null;if(terminalRef.current===terminal)terminalRef.current=null;};
 },[selected,current?.state,attempt,agentId]);
 async function create(){setBusy(true);setError('');try{const terminal=await api<TerminalRecord>(`/api/agents/${encodeURIComponent(agentId)}/terminals`,{cols:100,rows:30});await client.invalidateQueries({queryKey:key});setSelected(terminal.id);setConfirmClose(false);}catch(error){setError(error instanceof Error?error.message:'터미널을 만들지 못했습니다.');}finally{setBusy(false);}}
 async function close(){if(!current)return;setBusy(true);setError('');try{await api(`/api/terminals/${encodeURIComponent(current.id)}/close`,{});socketRef.current?.close(1000,'Terminal closed');await client.invalidateQueries({queryKey:key});setConfirmClose(false);}catch(error){setError(error instanceof Error?error.message:'터미널 종료를 확인하지 못했습니다.');}finally{setBusy(false);}}
 return <section aria-labelledby={`terminal-title-${agentId}`}>
  <h2 id={`terminal-title-${agentId}`}>Linux sandbox 터미널</h2>
  <p>macOS 호스트 셸이 아닙니다. 화면 연결을 끊어도 tmux와 프로세스는 유지됩니다. sandbox 중지·재생성 후에는 파일만 남고 새 터미널이 필요합니다.</p>
  <div className="field-row"><button disabled={busy} onClick={()=>void create()}>{busy?'처리 중…':'소유자 터미널 만들기'}</button><button className="secondary" disabled={query.isFetching} onClick={()=>void query.refetch()}>목록 새로고침</button></div>
  {query.isPending&&<p role="status">터미널 목록을 읽는 중…</p>}
  {query.error&&<p role="alert" className="error">{query.error.message}</p>}
  {error&&<p role="alert" className="error">{error}</p>}
  {query.data&&!query.data.terminals.length&&<p>아직 터미널이 없습니다. sandbox를 시작한 뒤 소유자 터미널을 만드세요.</p>}
  {!!query.data?.terminals.length&&<label>터미널 선택<select value={selected} onChange={event=>{setSelected(event.target.value);setConfirmClose(false);}}><option value="">터미널을 선택하세요</option>{query.data.terminals.map(item=><option key={item.id} value={item.id}>{item.owner_run_id?'태스크 소유':'소유자'} · {item.id.slice(0,8)} · {labels[item.state]} · generation {item.generation}</option>)}</select></label>}
  {current&&<>
   <p role="status">상태: <strong>{labels[current.state]}</strong> · 화면 연결: {connection==='connected'?'연결됨':connection==='connecting'?'연결 중':'분리됨'} · <code>{current.id}</code></p>
   {current.owner_run_id&&<p>태스크 <a href={`/tasks/${encodeURIComponent(current.owner_run_id)}`}>{current.owner_run_id}</a> 소유 터미널입니다. 해당 태스크 취소 시 종료됩니다.</p>}
   {current.state==='lost'&&<p className="error">이전 tmux 프로세스가 소실되었습니다. 재접속으로 복원되지 않습니다. 작업 파일은 workspace에 남습니다. 새 터미널을 만드세요.</p>}
   {current.state==='open'&&<><div className="field-row"><button className="secondary" disabled={connection==='connecting'} onClick={()=>{socketRef.current?.close(1000,'Reconnect');setAttempt(value=>value+1);}}>같은 터미널 재접속</button><button className="secondary" disabled={connection==='disconnected'} onClick={()=>socketRef.current?.close(1000,'Owner detached')}>화면 연결만 분리</button><button className="secondary" disabled={connection!=='connected'} onClick={()=>terminalRef.current?.focus()}>터미널에 포커스</button></div><div ref={element} aria-label="Linux sandbox 터미널 입력과 출력" style={{height:'min(65vh, 640px)',minHeight:280,minWidth:0,maxWidth:'100%',overflow:'hidden',background:'#151922',padding:8}}/><p className="muted">비밀번호 입력은 서버 입력 로그에 저장하지 않습니다. 터미널 출력에는 명령이 직접 표시한 비밀이 포함될 수 있습니다. OSC52 자동 클립보드 접근은 차단됩니다.</p><label><span><input type="checkbox" checked={confirmClose} onChange={event=>setConfirmClose(event.target.checked)}/> 이 터미널의 프로세스도 종료하겠습니다.</span></label><button className="danger" disabled={busy||!confirmClose} onClick={()=>void close()}>터미널과 프로세스 종료</button></>}
   <details><summary>보존된 출력 기록</summary><p>첫 1 MiB까지 sandbox work volume에 보존합니다. 입력 프레임은 기록하지 않지만 셸이 화면에 표시한 명령은 출력에 포함됩니다. sandbox를 다시 시작한 뒤에도 읽을 수 있습니다.</p><button className="secondary" disabled={transcript.isFetching} onClick={()=>void transcript.refetch()}>{transcript.isFetching?'출력 읽는 중…':'보존된 출력 읽기'}</button>{transcript.error&&<p role="alert" className="error">{transcript.error.message}</p>}{transcript.data&&<><p>{transcript.data.output_truncated?'출력 상한으로 일부 기록이 잘렸습니다.':'저장된 출력 범위입니다.'}</p><pre style={{maxHeight:320,overflow:'auto',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{transcript.data.output||'아직 저장된 출력이 없습니다.'}</pre></>}</details>
  </>}
 </section>;
}
