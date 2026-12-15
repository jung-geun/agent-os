import {useEffect,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {NativeDiscordUser,NativeDiscordUserList} from '@agent-os/contracts/native-discord-users';
import {api} from './api.ts';
import {ErrorNotice} from './agent-ui.tsx';

const snowflake=/^\d{5,25}$/;
const when=(value:string|null)=>value?new Date(value).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):null;
const unknown=(id:string):NativeDiscordUser=>({id,displayName:id,username:null,globalName:null,resolved:false,avatarUrl:null,bot:false,nicks:[],source:'lookup',firstSeen:null,lastSeen:null,messageCount:0,lastAddressed:null,lastPlace:null,allowed:false,manager:false});
const initial=(user:NativeDiscordUser)=>(user.globalName??user.username??'?').trim().slice(0,1).toUpperCase()||'?';

function Avatar({user}:{user:NativeDiscordUser}){
 const [failed,setFailed]=useState(false);
 return user.avatarUrl&&!failed
  ?<img className="chat-user-avatar" src={user.avatarUrl} alt="" width={36} height={36} loading="lazy" referrerPolicy="no-referrer" onError={()=>setFailed(true)}/>
  :<span className="chat-user-avatar" aria-hidden="true">{initial(user)}</span>;
}

/** Name, nickname, id (with a copy button) and when the user was last seen: what identifies a person, as Discord shows no e-mail to a bot. */
function Who({user}:{user:NativeDiscordUser}){
 const [copied,setCopied]=useState(false);
 const copy=()=>{void navigator.clipboard?.writeText(user.id).then(()=>{setCopied(true);setTimeout(()=>setCopied(false),1500);},()=>{});};
 const seen=when(user.lastSeen);
 return <>
  <Avatar user={user}/>
  <span className="chat-user-text">
   <strong>{user.displayName}</strong>
   {user.nicks.length>0&&<small>별명: {user.nicks.map(item=>(item.guildName?item.guildName+' · ':'')+item.nick).join(', ')}</small>}
   <small><code>{user.id}</code> <button type="button" className="chat-user-copy" aria-label={user.displayName+' ID 복사'} onClick={copy}>{copied?'복사됨':'ID 복사'}</button></small>
   <small>{seen?'마지막 활동 '+seen+(user.lastPlace?' · '+user.lastPlace:''):user.resolved?'봇이 본 적 없음':'Discord에서 이름을 확인하지 못했습니다'}</small>
  </span>
 </>;
}

/** A listed id: resolved by name from the directory, else asked for on its own (an id typed by hand). */
function ListedUser({id,user,manager,onManager,onRemove}:{id:string;user:NativeDiscordUser|undefined;manager:boolean;onManager:(on:boolean)=>void;onRemove:()=>void}){
 const one=useQuery({queryKey:['native-agent','discord','user',id],queryFn:async()=>NativeDiscordUser.parse(await api('/api/native-agent/discord/users/'+id)),enabled:!user,retry:false,refetchOnWindowFocus:false,staleTime:60_000});
 const shown=user??one.data??unknown(id);
 return <li>
  <Who user={shown}/>
  <label className="chat-check chat-user-manager"><input type="checkbox" checked={manager} onChange={event=>onManager(event.target.checked)} aria-label={shown.displayName+' 관리자'}/> 관리자</label>
  <button type="button" className="secondary" aria-label={shown.displayName+' 빼기'} onClick={onRemove}>빼기</button>
 </li>;
}

/**
 * Picks the allowed users (and which of them are managers) by name instead of by id: those listed now, a search over the users the
 * bot has seen and the members of its servers, the users who spoke to the bot without being allowed, and an id typed by hand.
 * It only edits the same two lists the form saves.
 */
export function DiscordUserPicker({allowed,managers,onChange}:{allowed:string[];managers:string[];onChange:(allowed:string[],managers:string[])=>void}){
 const [text,setText]=useState(''),[query,setQuery]=useState('');
 useEffect(()=>{const timer=setTimeout(()=>setQuery(text.trim()),250);return()=>clearTimeout(timer);},[text]);
 const list=useQuery({queryKey:['native-agent','discord','users',''],queryFn:async()=>NativeDiscordUserList.parse(await api('/api/native-agent/discord/users')),retry:false,refetchOnWindowFocus:false});
 const search=useQuery({queryKey:['native-agent','discord','users',query],queryFn:async()=>NativeDiscordUserList.parse(await api('/api/native-agent/discord/users?query='+encodeURIComponent(query))),enabled:query!=='',retry:false,refetchOnWindowFocus:false});
 const byId=new Map<string,NativeDiscordUser>();
 for(const user of [...list.data?.users??[],...search.data?.users??[]])byId.set(user.id,user);
 const rawId=snowflake.test(text.trim())?text.trim():'';
 const typed=useQuery({queryKey:['native-agent','discord','user',rawId],queryFn:async()=>NativeDiscordUser.parse(await api('/api/native-agent/discord/users/'+rawId)),enabled:rawId!==''&&!byId.has(rawId),retry:false,refetchOnWindowFocus:false,staleTime:60_000});
 if(typed.data)byId.set(typed.data.id,typed.data);
 const chosen=new Set(allowed),managerSet=new Set(managers.filter(id=>chosen.has(id)));
 const add=(id:string)=>{if(!chosen.has(id))onChange([...allowed,id],[...managers]);setText('');setQuery('');};
 const recent=(list.data?.users??[]).filter(user=>!chosen.has(user.id)&&!user.bot&&user.source==='seen'&&user.lastAddressed!==null).sort((a,b)=>Date.parse(b.lastAddressed!)-Date.parse(a.lastAddressed!)).slice(0,8);
 const matches=query===''?[]:[...(search.data?.users??[])].filter(user=>!user.bot&&!chosen.has(user.id));
 const typedRow=rawId!==''&&!chosen.has(rawId)&&!matches.some(user=>user.id===rawId)?[byId.get(rawId)??unknown(rawId)]:[];
 const hint=search.data?.guildSearch.hint??list.data?.guildSearch.hint;
 const candidates=[...typedRow,...matches];
 return <div className="chat-users">
  <h4>허용한 사용자</h4>
  {allowed.length===0&&<p className="muted">아직 허용한 사용자가 없습니다. 아래에서 찾아 추가하세요.</p>}
  <ErrorNotice error={list.error}/>
  {allowed.length>0&&<ul className="chat-user-list" aria-label="허용한 사용자">{allowed.map(id=><ListedUser key={id} id={id} user={byId.get(id)} manager={managerSet.has(id)}
   onManager={on=>onChange(allowed,on?[...managerSet,id]:[...managerSet].filter(item=>item!==id))}
   onRemove={()=>onChange(allowed.filter(item=>item!==id),[...managerSet].filter(item=>item!==id))}/>)}</ul>}
  <p className="muted chat-user-note">관리자로 표시한 사용자가 Discord에서 요청하면 에이전트가 AgentOS 설정(에이전트·Discord·자동화 등)을 바꿀 수 있습니다. 표시하지 않은 사용자는 대화만 할 수 있습니다. 웹 콘솔의 소유자는 항상 관리자입니다.</p>
  <label>사용자 추가
   <input type="search" role="combobox" aria-expanded={candidates.length>0} aria-controls="chat-user-results" aria-autocomplete="list" autoComplete="off" value={text} placeholder="이름, @사용자명, 별명 또는 ID" onChange={event=>setText(event.target.value)}
    onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();if(candidates[0])add(candidates[0].id);}}}/></label>
  <p className="muted chat-user-note">Discord는 봇에게 이메일을 알려주지 않습니다. 이름(표시 이름·@사용자명·서버 별명)과 ID로 구분하세요.</p>
  {hint&&query!==''&&<p className="muted" role="status">{hint}</p>}
  {query!==''&&search.isFetching&&<p className="muted" role="status">찾는 중…</p>}
  <ErrorNotice error={search.error}/>
  {query!==''&&!search.isFetching&&candidates.length===0&&<p className="muted" role="status">찾은 사용자가 없습니다. 숫자 ID를 입력하면 이름을 확인해 추가할 수 있습니다.</p>}
  {candidates.length>0&&<ul id="chat-user-results" className="chat-user-list" aria-label="검색 결과">{candidates.map(user=><li key={user.id}>
   <Who user={user}/>
   <button type="button" aria-label={user.displayName+' 추가'} onClick={()=>add(user.id)}>추가</button>
  </li>)}</ul>}
  {recent.length>0&&<section aria-label="최근 봇에게 말을 건 사용자">
   <h4>최근 봇에게 말을 건 사용자 (허용 안 됨)</h4>
   <p className="muted chat-user-note">이 사람들의 메시지에는 응답하지 않았습니다. 본인이 맞다면 허용하세요.</p>
   <ul className="chat-user-list">{recent.map(user=><li key={user.id}>
    <Who user={user}/>
    <button type="button" aria-label={user.displayName+' 허용'} onClick={()=>add(user.id)}>허용</button>
   </li>)}</ul>
  </section>}
 </div>;
}
