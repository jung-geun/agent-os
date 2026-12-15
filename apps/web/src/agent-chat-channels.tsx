import {useEffect,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {NativeChatTest,NativeTelegramStatus,TelegramChatId,TelegramUserId,type NativeTelegramChat} from '@agent-os/contracts/native-chat-channels';
import {api} from './api.ts';
import {ErrorNotice} from './agent-ui.tsx';
import {messageOf} from './agent-chat-settings.tsx';
import {PairingRequests,SlackPanel} from './slack-settings.tsx';

/*
 * Telegram as a chat channel (telegram-channel.ts on the server), beside the Discord panel: bot token (only "저장됨" is ever shown),
 * allowed users and managers, allowed groups, connection status with a "연결 테스트", and people the bot refused (names only) to
 * allow with one click.
 */
const states={off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'} as const;
/** Long names and usernames wrap instead of running out of their row. */
const wrap={overflowWrap:'anywhere',minWidth:0} as const;
const lines=(text:string)=>[...new Set(text.split(/[\s,]+/).filter(Boolean))];

export function TelegramPanel(){
 const cache=useQueryClient();
 const telegram=useQuery({queryKey:['native-agent','telegram'],queryFn:async()=>NativeTelegramStatus.parse(await api('/api/native-agent/telegram')),retry:false,refetchOnWindowFocus:false,
  // While it connects the status changes a moment after saving.
  refetchInterval:query=>query.state.data?.state==='connecting'?2000:false});
 // Slack's card follows Telegram's (slack-settings.tsx).
 return <><details className="chat-panel">
  <summary>Telegram 연결{telegram.data&&' · '+states[telegram.data.state]}</summary>
  <ErrorNotice error={telegram.error}/>
  {telegram.data&&<TelegramForm status={telegram.data} onSaved={()=>cache.invalidateQueries({queryKey:['native-agent','telegram']})}/>}
  <PairingRequests platform="telegram"/>
 </details><SlackPanel/></>;
}

function TelegramForm({status,onSaved}:{status:NativeTelegramStatus;onSaved:()=>Promise<unknown>}){
 const [enabled,setEnabled]=useState(status.enabled),[token,setToken]=useState(''),[ids,setIds]=useState(status.allowedUserIds.join('\n'));
 const [managers,setManagers]=useState<string[]>(status.managerUserIds),[chats,setChats]=useState<NativeTelegramChat[]>(status.allowedChats),[chatId,setChatId]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false),[test,setTest]=useState<NativeChatTest|null>(null);
 const stored=JSON.stringify([status.enabled,status.allowedUserIds,status.managerUserIds,status.allowedChats]);
 useEffect(()=>{setEnabled(status.enabled);setIds(status.allowedUserIds.join('\n'));setManagers(status.managerUserIds);setChats(status.allowedChats);},[stored]); // eslint-disable-line react-hooks/exhaustive-deps
 const allowed=lines(ids),invalid=allowed.filter(id=>!TelegramUserId.safeParse(id).success),managerIds=managers.filter(id=>allowed.includes(id));
 const draftValid=TelegramChatId.safeParse(chatId).success&&chatId.startsWith('-')&&!chats.some(item=>item.chatId===chatId);
 const addChat=(id:string,title:string|null=null)=>{if(!chats.some(item=>item.chatId===id))setChats([...chats,{chatId:id,title,requireMention:true}]);};
 async function save(clearToken:boolean){
  setBusy(true);setError('');setSaved(false);
  try{
   await api('/api/native-agent/telegram',{enabled:clearToken?false:enabled,allowedUserIds:allowed,managerUserIds:managerIds,allowedChats:chats,...token&&!clearToken?{token:token.trim()}:{},...clearToken?{clearToken:true}:{}},'PUT');
   setToken('');setSaved(true);await onSaved();
  }catch(reason){setError(messageOf(reason));}
  finally{setBusy(false);}
 }
 async function check(){
  setBusy(true);setTest(null);
  try{setTest(NativeChatTest.parse(await api('/api/native-agent/telegram/test',token.trim()?{token:token.trim()}:{},'POST')));}
  catch(reason){setTest({ok:false,detail:messageOf(reason)});}
  finally{setBusy(false);}
 }
 return <form onSubmit={event=>{event.preventDefault();void save(false);}}>
  <p className="muted">Telegram의 @BotFather에서 만든 봇의 토큰을 넣고, 이 에이전트에게 말할 수 있는 Telegram 사용자 ID(숫자)만 적습니다. 공개 주소 없이 동작합니다(긴 폴링). 개인 대화(DM)는 허용한 사용자라면 바로 쓸 수 있고, 그룹은 아래에 추가한 그룹에서만 봇을 멘션하거나 봇에게 답장한 메시지에 응답합니다. 이 에이전트는 명령을 실행할 수 있으니 본인 ID만 넣으세요.</p>
  <p role="status">상태: {states[status.state]}{status.botName&&' · '+status.botName}{status.error&&' · '+status.error}</p>
  {status.warning&&<p role="alert" className="error">{status.warning}</p>}
  <label className="chat-check"><input type="checkbox" checked={enabled} onChange={event=>setEnabled(event.target.checked)}/> Telegram 연결 켜기</label>
  <label>봇 토큰 {status.tokenSet?'(설정됨 · 비워 두면 유지)':'(없음 · 필수)'}
   <input type="password" autoComplete="off" value={token} onChange={event=>setToken(event.target.value)} placeholder={status.tokenSet?'저장된 토큰 유지':'123456:ABC…'}/></label>
  <fieldset className="chat-discord-channels chat-discord-managers">
   <legend>허용할 사용자와 관리자</legend>
   <label>허용할 사용자 ID (한 줄에 하나)
    <textarea rows={3} value={ids} onChange={event=>setIds(event.target.value)} aria-invalid={invalid.length>0}/></label>
   {invalid.length>0&&<p role="alert" className="error">Telegram 사용자 ID는 숫자여야 합니다: {invalid.join(', ')}</p>}
   {allowed.length>0&&<ul aria-label="Telegram 관리자">{allowed.filter(id=>!invalid.includes(id)).map(id=><li key={id}>
    <label className="chat-check"><input type="checkbox" checked={managerIds.includes(id)} onChange={event=>setManagers(event.target.checked?[...managerIds,id]:managerIds.filter(item=>item!==id))}/> {id} 관리자 (에이전트에게 설정 변경 요청 가능)</label>
   </li>)}</ul>}
  </fieldset>
  <fieldset className="chat-discord-channels">
   <legend>허용할 그룹</legend>
   <p className="muted">{chats.length?'목록의 그룹에서만 응답합니다. 그룹마다 세션이 따로 만들어집니다.':'비어 있으면 그룹에서는 응답하지 않습니다.'} 그룹 ID는 -로 시작합니다(봇을 그룹에서 멘션하면 아래 "허용하지 않은 사용자·그룹"에 나타납니다).</p>
   {chats.length>0&&<ul aria-label="허용한 그룹">{chats.map(item=><li key={item.chatId}>
    <span style={wrap}><strong>{item.title??'그룹 '+item.chatId}</strong></span>
    <small>{item.chatId}</small>
    <label className="chat-check"><input type="checkbox" checked={item.requireMention} onChange={event=>setChats(chats.map(entry=>entry.chatId===item.chatId?{...entry,requireMention:event.target.checked}:entry))}/> 멘션·답장한 메시지에만 응답</label>
    <button type="button" className="secondary" onClick={()=>setChats(chats.filter(entry=>entry.chatId!==item.chatId))}>빼기</button>
   </li>)}</ul>}
   <div className="chat-discord-add">
    <label>그룹 ID<input inputMode="numeric" value={chatId} onChange={event=>setChatId(event.target.value.trim())} aria-invalid={chatId!==''&&!draftValid}/></label>
    <button type="button" className="secondary" disabled={!draftValid} onClick={()=>{addChat(chatId);setChatId('');}}>그룹 추가</button>
   </div>
  </fieldset>
  {status.sightings.length>0&&<fieldset className="chat-discord-channels">
   <legend>허용하지 않은 사용자·그룹</legend>
   <p className="muted">봇이 응답하지 않은 상대입니다(이름과 위치만 기록하고 메시지 내용은 남기지 않습니다). 허용한 뒤 저장하세요.</p>
   <ul aria-label="허용하지 않은 Telegram 사용자">{status.sightings.map(item=>{
    const group=item.chatId!==null&&item.userId===item.chatId,taken=group?chats.some(entry=>entry.chatId===item.chatId):allowed.includes(item.userId);
    return <li key={item.userId+'|'+(item.chatId??'')}>
     <span style={wrap}><strong>{item.name}</strong>{item.username&&' @'+item.username} · {item.place}</span>
     <small>{group?'그룹':'사용자'} {item.userId} · {item.count}회 · 마지막 {new Date(item.lastSeen).toLocaleString()}</small>
     <button type="button" className="secondary" disabled={taken} onClick={()=>group?addChat(item.chatId!,item.name):setIds([...allowed,item.userId].join('\n'))}>{taken?'추가됨':'허용'}</button>
    </li>;
   })}</ul>
  </fieldset>}
  <div className="chat-actions">
   <button type="submit" disabled={busy||invalid.length>0}>{busy?'처리 중…':'Telegram 설정 저장'}</button>
   <button type="button" className="secondary" disabled={busy||!token.trim()&&!status.tokenSet} onClick={()=>void check()}>연결 테스트</button>
   {status.tokenSet&&<button type="button" className="secondary" disabled={busy} onClick={()=>void save(true)}>토큰 지우고 끄기</button>}
   {saved&&<span role="status">저장했습니다.</span>}
  </div>
  {test&&<p role={test.ok?'status':'alert'} className={test.ok?'muted':'error'} style={{whiteSpace:'pre-line'}}>{test.ok?'✅ ':'⚠️ '}{test.detail}</p>}
  {error&&<p role="alert" className="error">{error}</p>}
 </form>;
}
