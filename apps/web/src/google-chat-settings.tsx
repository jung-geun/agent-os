import {useEffect,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {GoogleChatAudience,GoogleChatSpaceId,GoogleChatUserId,NativeChatTest,NativeGoogleChatStatus,type NativeGoogleChatSpace} from '@agent-os/contracts/native-chat-channels';
import {api} from './api.ts';
import {ErrorNotice} from './agent-ui.tsx';
import {errorText,connectionStateLabels,splitList} from './format.ts';
import {wrapAnywhere} from './ui-bits.tsx';

/*
 * Google Chat as a chat channel (google-chat-channel.ts on the server; setup: docs/google-chat.md), beside Slack's panel: how the app is
 * configured at Google, its service account key (only "설정됨" is ever shown), allowed people and managers, allowed DMs and spaces, and
 * whom the app refused. Both a person and the place they write in must be allowed.
 */
const eventsPath='/api/channels/googlechat/events';
/** The ids Google shows as users/<id> and spaces/<id> may be pasted whole. */
const bare=(text:string)=>text.trim().replace(/^(users|spaces)\//,'');

export function GoogleChatPanel(){
 const cache=useQueryClient();
 const chat=useQuery({queryKey:['native-agent','googlechat'],queryFn:async()=>NativeGoogleChatStatus.parse(await api('/api/native-agent/googlechat')),retry:false,refetchOnWindowFocus:false});
 return <details className="chat-panel">
  <summary>Google Chat 연결{chat.data&&' · '+connectionStateLabels[chat.data.state]}</summary>
  <ErrorNotice error={chat.error}/>
  {chat.data&&<GoogleChatForm status={chat.data} onSaved={()=>cache.invalidateQueries({queryKey:['native-agent','googlechat']})}/>}
 </details>;
}

function GoogleChatForm({status,onSaved}:{status:NativeGoogleChatStatus;onSaved:()=>Promise<unknown>}){
 const [enabled,setEnabled]=useState(status.enabled),[appType,setAppType]=useState(status.appType),[projectNumber,setProjectNumber]=useState(status.projectNumber??''),[audience,setAudience]=useState(status.audience??'');
 const [keyText,setKeyText]=useState(''),[ids,setIds]=useState(status.allowedUserIds.join('\n')),[managers,setManagers]=useState<string[]>(status.managerUserIds),[spaces,setSpaces]=useState<NativeGoogleChatSpace[]>(status.allowedSpaces);
 const [spaceId,setSpaceId]=useState(''),[spaceName,setSpaceName]=useState(''),[kind,setKind]=useState<NativeGoogleChatSpace['kind']>('space');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false),[test,setTest]=useState<NativeChatTest|null>(null);
 const stored=JSON.stringify([status.enabled,status.appType,status.projectNumber,status.audience,status.allowedUserIds,status.managerUserIds,status.allowedSpaces]);
 useEffect(()=>{setEnabled(status.enabled);setAppType(status.appType);setProjectNumber(status.projectNumber??'');setAudience(status.audience??'');setIds(status.allowedUserIds.join('\n'));setManagers(status.managerUserIds);setSpaces(status.allowedSpaces);},[stored]); // eslint-disable-line react-hooks/exhaustive-deps
 const allowed=[...new Set(splitList(ids).map(bare))],invalid=allowed.filter(id=>!GoogleChatUserId.safeParse(id).success),managerIds=managers.filter(id=>allowed.includes(id));
 const draftValid=GoogleChatSpaceId.safeParse(spaceId).success&&!spaces.some(item=>item.spaceId===spaceId);
 const addSpace=(item:NativeGoogleChatSpace)=>{if(!spaces.some(entry=>entry.spaceId===item.spaceId))setSpaces([...spaces,item]);};
 const suggested=location.origin+eventsPath;
 async function save(clearKey:boolean){
  setBusy(true);setError('');setSaved(false);
  try{
   await api('/api/native-agent/googlechat',{enabled:clearKey?false:enabled,appType,projectNumber:projectNumber.trim()||null,audience:audience.trim()||null,allowedUserIds:allowed,managerUserIds:managerIds,allowedSpaces:spaces,...clearKey?{clearKey:true}:keyText.trim()?{serviceAccountKey:keyText.trim()}:{}},'PUT');
   setKeyText('');setSaved(true);await onSaved();
  }catch(reason){setError(errorText(reason));}
  finally{setBusy(false);}
 }
 async function check(){
  setBusy(true);setTest(null);
  try{setTest(NativeChatTest.parse(await api('/api/native-agent/googlechat/test',keyText.trim()?{serviceAccountKey:keyText.trim()}:{},'POST')));}
  catch(reason){setTest({ok:false,detail:errorText(reason)});}
  finally{setBusy(false);}
 }
 return <form onSubmit={event=>{event.preventDefault();void save(false);}}>
  <p className="muted">Google Chat 앱으로 글을 주고받습니다. Google이 부를 수 있는 공개 HTTPS 주소가 필요합니다. 허용한 사람이 허용한 DM에서 보낸 글과, 허용한 스페이스에서 앱을 멘션한 글에만 같은 스레드로 답합니다. 도구 확인은 웹 콘솔에서 합니다. 이 에이전트는 명령을 실행할 수 있으니 믿는 사람만 허용하세요. Google Meet과는 별개입니다.</p>
  <p role="status">상태: {connectionStateLabels[status.state]}{status.serviceAccountEmail&&' · '+status.serviceAccountEmail}{status.error&&' · '+status.error}</p>
  <label className="chat-check"><input type="checkbox" checked={enabled} onChange={event=>setEnabled(event.target.checked)}/> Google Chat 연결 켜기</label>
  <label>앱 종류
   <select value={appType} onChange={event=>setAppType(event.target.value==='chat'?'chat':'addon')}>
    <option value="addon">Google Workspace 부가기능 (새 앱 기본)</option>
    <option value="chat">부가기능이 아닌 Chat 앱</option>
   </select></label>
  <label>Cloud 프로젝트 번호 {appType==='addon'?'(필수)':'(선택)'}
   <input inputMode="numeric" value={projectNumber} onChange={event=>setProjectNumber(event.target.value.replace(/\D/g,''))}/></label>
  <label>HTTP 엔드포인트 URL (Chat API 구성에 넣은 값과 똑같이)
   <input type="url" value={audience} onChange={event=>setAudience(event.target.value)} placeholder={'https://…'+eventsPath} aria-invalid={audience.trim()!==''&&!GoogleChatAudience.safeParse(audience).success}/></label>
  {!audience&&GoogleChatAudience.safeParse(suggested).success&&<button type="button" className="secondary" onClick={()=>setAudience(suggested)}>지금 주소 쓰기</button>}
  <label>서비스 계정 JSON 키 {status.serviceAccountKeySet?'(설정됨 · 비워 두면 유지)':'(없음 · 필수)'}
   <textarea rows={3} autoComplete="off" spellCheck={false} value={keyText} onChange={event=>setKeyText(event.target.value)} placeholder={status.serviceAccountKeySet?'저장된 키 유지':'키 파일의 내용을 붙여 넣으세요'}/></label>
  <fieldset className="chat-discord-channels chat-discord-managers">
   <legend>허용할 사용자와 관리자</legend>
   <label>허용할 사용자 ID (한 줄에 하나, users/ 뒤의 숫자)
    <textarea rows={3} value={ids} onChange={event=>setIds(event.target.value)} aria-invalid={invalid.length>0}/></label>
   {invalid.length>0&&<p role="alert" className="error">Google Chat 사용자 ID는 숫자입니다(이메일이 아님): {invalid.join(', ')}</p>}
   {allowed.length>0&&<ul aria-label="Google Chat 관리자">{allowed.filter(id=>!invalid.includes(id)).map(id=><li key={id}>
    <label className="chat-check"><input type="checkbox" checked={managerIds.includes(id)} onChange={event=>setManagers(event.target.checked?[...managerIds,id]:managerIds.filter(item=>item!==id))}/> {id} 관리자 (에이전트에게 설정 변경 요청 가능)</label>
   </li>)}</ul>}
  </fieldset>
  <fieldset className="chat-discord-channels">
   <legend>허용할 DM과 스페이스</legend>
   <p className="muted">{spaces.length?'목록에 있는 곳에서만 응답합니다.':'비어 있으면 아무 데서도 응답하지 않습니다.'} DM도 추가해야 합니다. 앱에 한 번 메시지를 보내면 아래 목록에 나타납니다.</p>
   {spaces.length>0&&<ul aria-label="허용한 Google Chat 대화 공간">{spaces.map(item=><li key={item.spaceId}>
    <span style={wrapAnywhere}><strong>{item.name??item.spaceId}</strong> · {item.kind==='dm'?'DM':'스페이스 (멘션만)'}</span>
    <small>{item.spaceId}</small>
    <button type="button" className="secondary" onClick={()=>setSpaces(spaces.filter(entry=>entry.spaceId!==item.spaceId))}>빼기</button>
   </li>)}</ul>}
   <div className="chat-discord-add">
    <label>ID<input value={spaceId} onChange={event=>setSpaceId(bare(event.target.value))} aria-invalid={spaceId!==''&&!draftValid}/></label>
    <label>이름 (선택)<input maxLength={100} value={spaceName} onChange={event=>setSpaceName(event.target.value)}/></label>
    <label>종류<select value={kind} onChange={event=>setKind(event.target.value==='dm'?'dm':'space')}><option value="space">스페이스</option><option value="dm">DM</option></select></label>
    <button type="button" className="secondary" disabled={!draftValid} onClick={()=>{addSpace({spaceId,kind,name:spaceName.trim()||null});setSpaceId('');setSpaceName('');}}>추가</button>
   </div>
  </fieldset>
  {status.sightings.length>0&&<fieldset className="chat-discord-channels">
   <legend>허용하지 않은 사용자와 대화 공간</legend>
   <p className="muted">응답하지 않은 메시지의 보낸 사람과 장소입니다. 내용은 저장하지 않습니다. 이름은 바꿀 수 있으니 ID로 확인하세요.</p>
   <ul aria-label="거절한 Google Chat 사용자와 대화 공간">{status.sightings.map(item=>{
    const place=item.chatId!==null&&item.chatId===item.userId,dm=item.place.startsWith('DM ');
    const added=place?spaces.some(entry=>entry.spaceId===item.userId):allowed.includes(item.userId);
    return <li key={item.userId+'|'+(item.chatId??'')}>
     <span style={wrapAnywhere}><strong>{item.name}</strong> · {item.place}</span>
     <small>{item.userId} · {item.count}번 · {new Date(item.lastSeen).toLocaleString()}</small>
     <button type="button" className="secondary" disabled={added} onClick={()=>place?addSpace({spaceId:item.userId,kind:dm?'dm':'space',name:item.name.slice(0,100)}):setIds([...allowed,item.userId].join('\n'))}>{added?'추가됨 · 저장 필요':place?'대화 공간 추가':'사용자 추가'}</button>
    </li>;})}</ul>
  </fieldset>}
  <div className="chat-actions">
   <button type="submit" disabled={busy||invalid.length>0}>저장</button>
   <button type="button" className="secondary" disabled={busy||!keyText.trim()&&!status.serviceAccountKeySet} onClick={()=>void check()}>연결 테스트</button>
   {status.serviceAccountKeySet&&<button type="button" className="secondary" disabled={busy} onClick={()=>void save(true)}>키 지우고 끄기</button>}
  </div>
  {saved&&<p role="status">저장했습니다.</p>}
  {test&&<p role={test.ok?'status':'alert'} className={test.ok?'muted':'error'} style={{whiteSpace:'pre-line'}}>{test.ok?'✅ ':'⚠️ '}{test.detail}</p>}
  {error&&<p role="alert" className="error">{error}</p>}
 </form>;
}
