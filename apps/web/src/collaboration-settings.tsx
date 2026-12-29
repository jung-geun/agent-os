import {useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import './collaboration.css';

type Member={id:string;name:string;username:string;email:string;enabled:boolean;copyDailyTokenCap:number};
type Mode='watch'|'copy';
const membersKey=['collaboration-members'];
const useMembers=()=>useQuery({queryKey:membersKey,queryFn:()=>api<{members:Member[]}>('/api/collaboration/members')});
const text=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

export function CollaborationSettings(){
 const cache=useQueryClient(),members=useMembers();
 const [fresh,setFresh]=useState<{path:string;expiresAt:string}|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 async function act(work:()=>Promise<void>){setBusy(true);setError('');setNotice('');try{await work();}catch(reason){setError(text(reason));}finally{setBusy(false);}}
 function invite(event:FormEvent<HTMLFormElement>){event.preventDefault();const form=event.currentTarget,data=new FormData(form);void act(async()=>{setFresh(await api('/api/collaboration/invites',{name:data.get('name'),hours:24}));form.reset();});}
 const url=fresh?location.origin+fresh.path:'';
 return <section className="collab-settings"><h2>멤버</h2><p>초대 링크는 24시간 동안 한 번만 쓸 수 있습니다. 초대할 사람에게만 보내세요.</p>
  <form className="collab-form" onSubmit={invite}><label>표시 이름<input name="name" required maxLength={100}/></label><button disabled={busy}>초대 링크 만들기</button></form>
  {fresh&&<div className="collab-form"><label>초대 링크<input readOnly value={url} onFocus={event=>event.target.select()}/></label><p>만료: {new Date(fresh.expiresAt).toLocaleString('ko-KR')}</p><div className="collab-row"><button type="button" onClick={()=>void act(async()=>{await navigator.clipboard.writeText(url);setNotice('링크를 복사했습니다.');})}>복사</button><button type="button" onClick={()=>setFresh(null)}>닫기</button></div></div>}
  {notice&&<p role="status">{notice}</p>}{(error||members.error)&&<p role="alert" className="collab-error">{error||text(members.error)}</p>}
  <p>계정을 비활성화하면 모든 로그인 세션과 신뢰 기기를 종료하고 복사본 실행을 끕니다.</p>
  <p>복사본 실행은 도구 없는 텍스트 전용입니다. UTC 일일 토큰 한도는 0(끄기) 또는 201,024 이상으로 설정하세요. 실행에는 전용 모델 키가 필요합니다.</p>
  {members.data?.members.length?<ul className="collab-member-list">{members.data.members.map(member=><li key={member.id} className="collab-row"><span><strong>{member.name}</strong> · {member.username}<br/><small>{member.email} · {member.enabled?'활성':'비활성'}</small></span><button type="button" disabled={busy} onClick={()=>void act(async()=>{await api('/api/collaboration/members/'+member.id,{enabled:!member.enabled},'PATCH');await cache.invalidateQueries({queryKey:membersKey});})}>{member.enabled?'비활성화':'다시 활성화'}</button>
  {member.enabled&&<form className="collab-form" key={member.copyDailyTokenCap} onSubmit={event=>{
   event.preventDefault();const dailyTokenCap=Number(new FormData(event.currentTarget).get('cap'));
   void act(async()=>{await api('/api/collaboration/members/'+member.id+'/copy-execution',{dailyTokenCap},'PUT');await cache.invalidateQueries({queryKey:membersKey});setNotice(member.name+'의 복사본 실행 설정을 저장했습니다.');});
  }}><label>복사본 일일 토큰 한도<input name="cap" type="number" required min={0} max={10000000} defaultValue={member.copyDailyTokenCap}/></label><button disabled={busy}>한도 저장</button></form>}</li>)}</ul>:<p>{members.isPending?'확인 중…':'등록된 멤버가 없습니다.'}</p>}
 </section>;
}

export function NamedShareForm({id}:{id:string}){
 const cache=useQueryClient(),members=useMembers(),key=['collaboration-shares',id],path='/api/collaboration/shares/'+id;
 const grants=useQuery({queryKey:key,queryFn:()=>api<{shares:{memberId:string;mode:Mode}[]}>(path)});
 const [selected,setSelected]=useState(''),[mode,setMode]=useState<Mode>('watch'),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function act(work:()=>Promise<unknown>){setBusy(true);setError('');try{await work();await cache.invalidateQueries({queryKey:key});}catch(reason){setError(text(reason));}finally{setBusy(false);}}
 const active=members.data?.members.filter(member=>member.enabled)??[];
 return <div className="collab-settings"><p>선택한 멤버만 읽을 수 있습니다. 비밀값은 가리고, 추론과 도구 기록은 보내지 않습니다.</p>
  {active.length>0?<form className="collab-form" onSubmit={event=>{event.preventDefault();void act(()=>api(path+'/'+selected,{mode},'PUT'));}}>
   <label>멤버<select required value={selected} onChange={event=>setSelected(event.target.value)}><option value="">선택</option>{active.map(member=><option key={member.id} value={member.id}>{member.name} ({member.username})</option>)}</select></label>
   <label>권한<select value={mode} onChange={event=>setMode(event.target.value as Mode)}><option value="watch">지켜보기</option><option value="copy">복사해서 이어가기</option></select></label>
   <button disabled={busy||!selected}>공유 권한 저장</button>
  </form>:<p>{members.isPending?'확인 중…':'설정의 멤버 화면에서 먼저 초대하세요.'}</p>}
  <ul className="collab-member-list">{grants.data?.shares.map(grant=>{const member=members.data?.members.find(item=>item.id===grant.memberId);return <li key={grant.memberId} className="collab-row"><span>{member?.name??'멤버'} · {grant.mode==='copy'?'복사해서 이어가기':'지켜보기'}{member&&!member.enabled?' (비활성)':''}</span><button type="button" disabled={busy} onClick={()=>void act(()=>api(path+'/'+grant.memberId,undefined,'DELETE'))}>철회</button></li>;})}</ul>
  {(error||members.error||grants.error)&&<p role="alert" className="collab-error">{error||text(members.error??grants.error)}</p>}
 </div>;
}

export function ProjectSharing({id,archived}:{id:string;archived:boolean}){
 const cache=useQueryClient(),members=useMembers(),base='/api/collaboration/projects/'+id,key=['collaboration-projects',id];
 const grants=useQuery({queryKey:[...key,'members'],queryFn:()=>api<{members:{memberId:string;role:'viewer'}[]}>(base+'/members')});
 const shares=useQuery({queryKey:[...key,'shares'],queryFn:()=>api<{conversations:{id:string;title:string;shared:boolean}[]}>(base+'/shares')});
 const [selected,setSelected]=useState(''),[conversation,setConversation]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const active=members.data?.members.filter(member=>member.enabled&&!grants.data?.members.some(grant=>grant.memberId===member.id))??[];
 const selectedShare=shares.data?.conversations.find(item=>item.id===conversation);
 async function act(work:()=>Promise<unknown>){setBusy(true);setError('');try{await work();await cache.invalidateQueries({queryKey:key});}catch(reason){setError(text(reason));}finally{setBusy(false);}}
 return <section className="collab-settings"><h3>프로젝트 공유</h3>
  <p>프로젝트 멤버는 여기서 공개한 대화만 읽을 수 있습니다. 새 멤버에게도 이미 공개한 대화가 보입니다. 공개하기 전에 대화 제목과 내용을 확인하세요.</p>
  {!archived&&<form className="collab-form" onSubmit={event=>{event.preventDefault();void act(async()=>{await api(base+'/members/'+selected,{role:'viewer'},'PUT');setSelected('');});}}>
   <label>멤버<select required value={selected} onChange={event=>setSelected(event.target.value)}><option value="">선택</option>{active.map(member=><option key={member.id} value={member.id}>{member.name} ({member.username})</option>)}</select></label>
   <button disabled={busy||!selected}>읽기 전용 멤버 추가</button>
  </form>}
  <ul className="collab-member-list">{grants.data?.members.map(grant=><li className="collab-row" key={grant.memberId}><span>{members.data?.members.find(item=>item.id===grant.memberId)?.name??'멤버'} · 읽기 전용</span><button type="button" disabled={busy} onClick={()=>void act(()=>api(base+'/members/'+grant.memberId,undefined,'DELETE'))}>제외</button></li>)}</ul>
  <form className="collab-form" onSubmit={event=>{event.preventDefault();if(selectedShare)void act(()=>api(base+'/shares/'+selectedShare.id,{shared:!selectedShare.shared},'PUT'));}}>
   <label>대화<select value={conversation} onChange={event=>setConversation(event.target.value)}><option value="">선택</option>{shares.data?.conversations.map(item=><option key={item.id} value={item.id}>{item.title} {item.shared?'(공유 중)':''}</option>)}</select></label>
   <button disabled={busy||!selectedShare||archived&&!selectedShare.shared}>{selectedShare?.shared?'프로젝트 공유 철회':'프로젝트 멤버에게 공유'}</button>
  </form>
  {(error||members.error||grants.error||shares.error)&&<p role="alert" className="collab-error">{error||text(members.error??grants.error??shares.error)}</p>}
 </section>;
}
