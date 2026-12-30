import {useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {MessengerProjectList} from '@agent-os/contracts/workspace-projects';
import {api} from './api.ts';
import {errorText} from './format.ts';

const path='/api/projects/messenger';
export function ProjectMessenger({projects}:{projects:readonly {id:string;name:string;workDir:string;state:string}[]}){
 const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const cache=useQueryClient(),[undoPrompt,setUndoPrompt]=useState(false);
 const channels=useQuery({queryKey:['projects','messenger'],refetchInterval:open?5000:false,queryFn:async()=>MessengerProjectList.parse(await api(path)),retry:false});
 async function refresh(){
  await channels.refetch();
  await Promise.all([cache.invalidateQueries({queryKey:['projects'],exact:true}),cache.invalidateQueries({queryKey:['native-agent','sessions']})]);
 }
 async function optOut(key:string,optedOut:boolean){
  setBusy(true);setError('');try{await api(path+'/channel',{key,optedOut},'PUT');await refresh();}
  catch(reason){setError(errorText(reason));}finally{setBusy(false);}
 }
 async function rollout(action:'approve'|'undo',version?:string){
  setBusy(true);setError('');try{await api(path+'/'+action,version?{version}:{});setUndoPrompt(false);await refresh();}
  catch(reason){setError(errorText(reason));await channels.refetch();}finally{setBusy(false);}
 }
 async function link(event:FormEvent<HTMLFormElement>,key:string){
  event.preventDefault();const projectId=String(new FormData(event.currentTarget).get('projectId')??'');if(!projectId)return;
  setBusy(true);setError('');try{await api(path+'/link',{key,projectId});await refresh();}
  catch(reason){setError(errorText(reason));}finally{setBusy(false);}
 }
 const preview=channels.data?.preview;
 return <details className="project-messenger" onToggle={event=>setOpen(event.currentTarget.open)}>
  <summary>메신저 채널{preview?' · 이전 확인 필요':''}</summary>
  {error&&<p role="alert">{error}</p>}
  {open&&channels.error&&<p role="alert">{errorText(channels.error)}</p>}
  {preview&&<p>여기서는 채널 대화의 기록을 어느 프로젝트에 모아 볼지만 정합니다(Discord는 카테고리 단위). 본 대화는 채널로 옮겨지지 않습니다. 본 대화 채널은 각 프로젝트 카드의 <strong>Discord 본 대화 채널</strong>에서 고르세요.</p>}
  {preview&&preview.items.length>0&&<section aria-label="채널 이전 미리보기">
   <h3>채널 이전 미리보기</h3><p>기록은 그대로 두고 웹 목록에서만 위치를 바꿉니다.</p>
   <ul>{preview.items.map(item=><li key={item.key}><strong>{item.platform==='discord'?item.name:item.category+' / '+item.name}</strong>{' — '}{item.action==='conflict'?item.conflict:item.projectName+(item.action==='create'?' 만들기':'에 연결')}{item.workDir&&<p>작업 폴더: {item.workDir}</p>}
    {item.sessions.length>0&&<details open><summary>옮겨 표시할 대화 {item.sessions.length}개</summary><ul>{item.sessions.map(session=><li key={session.id}>{session.title}</li>)}</ul></details>}
   </li>)}</ul>
   <button type="button" disabled={busy} onClick={()=>void rollout('approve',preview.version)}>확인하고 연결하기</button>
  </section>}
  {channels.data?.undoable&&!undoPrompt&&<button type="button" disabled={busy} onClick={()=>setUndoPrompt(true)}>이번 이전 되돌리기</button>}
  {undoPrompt&&<div role="group" aria-label="이전 되돌리기 확인"><p>이번 이전의 자동 연결을 풉니다. 대화와 기록은 남고, 사용하지 않은 새 프로젝트는 보관함으로 옮깁니다.</p>
   <button type="button" disabled={busy} onClick={()=>void rollout('undo')}>연결 풀기</button>{' '}<button type="button" onClick={()=>setUndoPrompt(false)}>취소</button></div>}
  {channels.data?.state==='undone'&&<p>이전을 되돌렸습니다. 새 채널도 자동으로 연결하지 않습니다.</p>}
  {channels.data&&!channels.data.channels.length&&<p>아직 연결할 채널을 찾지 못했습니다.</p>}
  <ul>{channels.data?.channels.map(channel=><li key={channel.key}>
   <strong>{channel.platform==='discord'?channel.name:channel.category+' / '+channel.name}</strong>{' · '}{channel.platform==='discord'?'Discord':channel.platform==='slack'?'Slack':'Telegram'}
   <p>{!channel.present?'삭제되었거나 보이지 않는 채널':channel.optedOut?'프로젝트 아님':channel.conflict??(channel.projectId?'연결됨':'연결 대기')}</p>
   {channel.conflict&&channel.present&&!channel.optedOut&&channels.data?.state==='active'&&<form onSubmit={event=>void link(event,channel.key)}>
    <label>연결할 프로젝트 <select name="projectId" required defaultValue=""><option value="">프로젝트 선택</option>{projects.filter(p=>p.state!=='archived').map(p=><option key={p.id} value={p.id}>{p.name} · {p.workDir}</option>)}</select></label>{' '}
    <button type="submit" disabled={busy}>선택한 프로젝트에 연결</button>
   </form>}
   <button type="button" disabled={busy} onClick={()=>void optOut(channel.key,!channel.optedOut)}>{channel.optedOut?'프로젝트로 쓰기':'프로젝트 아님'}</button>
  </li>)}</ul>
 </details>;
}
