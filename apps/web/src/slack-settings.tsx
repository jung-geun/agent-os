import {useEffect,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {NativeChannelPairingList,NativeChannelPairingResult,NativeChatTest,NativeSlackStatus,SlackChannelId,SlackUserId,chatPlatformNames,type NativeChatPlatform,type NativeSlackChannel} from '@agent-os/contracts/native-chat-channels';
import {api} from './api.ts';
import {ErrorNotice} from './agent-ui.tsx';
import {messageOf} from './agent-chat-settings.tsx';

/*
 * Slack as a chat channel (slack-channel.ts on the server, Socket Mode), beside the Telegram panel: bot and app tokens (only "설정됨" is
 * ever shown), allowed users and managers, allowed channels, connection status with a "연결 테스트", people the bot refused, and the
 * pairing codes waiting for approval (PairingRequests, also used by the Telegram panel).
 */
const states={off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'} as const;
const wrap={overflowWrap:'anywhere',minWidth:0} as const;
const lines=(text:string)=>[...new Set(text.split(/[\s,]+/).filter(Boolean))];
/** An app manifest to paste in "Create New App → From a manifest": Socket Mode, the bot scopes and events the channel uses. */
const manifest=JSON.stringify({
 display_information:{name:'AgentOS'},
 features:{bot_user:{display_name:'AgentOS',always_online:true},app_home:{messages_tab_enabled:true,messages_tab_read_only_enabled:false},
  slash_commands:[{command:'/agentos',description:'AgentOS 명령 (new, resume, stop, help …)',usage_hint:'new | resume | stop | help',should_escape:false}]},
 oauth_config:{scopes:{bot:['chat:write','im:history','app_mentions:read','channels:history','groups:history','reactions:write','files:read','users:read','commands']}},
 settings:{event_subscriptions:{bot_events:['message.im','app_mention','message.channels','message.groups']},interactivity:{is_enabled:true},socket_mode_enabled:true,org_deploy_enabled:false,token_rotation_enabled:false},
},null,2);

export function SlackPanel(){
 const cache=useQueryClient();
 const slack=useQuery({queryKey:['native-agent','slack'],queryFn:async()=>NativeSlackStatus.parse(await api('/api/native-agent/slack')),retry:false,refetchOnWindowFocus:false,
  refetchInterval:query=>query.state.data?.state==='connecting'?2000:false});
 return <details className="chat-panel">
  <summary>Slack 연결{slack.data&&' · '+states[slack.data.state]}</summary>
  <ErrorNotice error={slack.error}/>
  {slack.data&&<SlackForm status={slack.data} onSaved={()=>cache.invalidateQueries({queryKey:['native-agent','slack']})}/>}
  <PairingRequests platform="slack"/>
 </details>;
}

function SlackForm({status,onSaved}:{status:NativeSlackStatus;onSaved:()=>Promise<unknown>}){
 const [enabled,setEnabled]=useState(status.enabled),[botToken,setBotToken]=useState(''),[appToken,setAppToken]=useState(''),[ids,setIds]=useState(status.allowedUserIds.join('\n'));
 const [managers,setManagers]=useState<string[]>(status.managerUserIds),[channels,setChannels]=useState<NativeSlackChannel[]>(status.allowedChannels),[channelId,setChannelId]=useState(''),[channelName,setChannelName]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false),[test,setTest]=useState<NativeChatTest|null>(null);
 const stored=JSON.stringify([status.enabled,status.allowedUserIds,status.managerUserIds,status.allowedChannels]);
 useEffect(()=>{setEnabled(status.enabled);setIds(status.allowedUserIds.join('\n'));setManagers(status.managerUserIds);setChannels(status.allowedChannels);},[stored]); // eslint-disable-line react-hooks/exhaustive-deps
 const allowed=lines(ids),invalid=allowed.filter(id=>!SlackUserId.safeParse(id).success),managerIds=managers.filter(id=>allowed.includes(id));
 const draftValid=SlackChannelId.safeParse(channelId).success&&!channelId.startsWith('D')&&!channels.some(item=>item.channelId===channelId);
 const addChannel=(id:string,name:string|null=null)=>{if(!channels.some(item=>item.channelId===id))setChannels([...channels,{channelId:id,name,requireMention:true}]);};
 const tokens=()=>({...botToken.trim()?{botToken:botToken.trim()}:{},...appToken.trim()?{appToken:appToken.trim()}:{}});
 async function save(clearTokens:boolean){
  setBusy(true);setError('');setSaved(false);
  try{
   await api('/api/native-agent/slack',{enabled:clearTokens?false:enabled,allowedUserIds:allowed,managerUserIds:managerIds,allowedChannels:channels,...clearTokens?{clearTokens:true}:tokens()},'PUT');
   setBotToken('');setAppToken('');setSaved(true);await onSaved();
  }catch(reason){setError(messageOf(reason));}
  finally{setBusy(false);}
 }
 async function check(){
  setBusy(true);setTest(null);
  try{setTest(NativeChatTest.parse(await api('/api/native-agent/slack/test',tokens(),'POST')));}
  catch(reason){setTest({ok:false,detail:messageOf(reason)});}
  finally{setBusy(false);}
 }
 const canTest=(!!botToken.trim()||status.botTokenSet)&&(!!appToken.trim()||status.appTokenSet);
 return <form onSubmit={event=>{event.preventDefault();void save(false);}}>
  <p className="muted">Slack 앱을 Socket Mode로 연결합니다(공개 주소 필요 없음). 봇 토큰(xoxb-)과 앱 토큰(xapp-, connections:write)을 넣고, 이 에이전트에게 말할 수 있는 Slack 사용자 ID(U…)만 적습니다. DM은 허용한 사용자라면 바로 쓸 수 있고, 채널은 아래에 추가한 채널에서 봇을 멘션한 메시지에 스레드로 답합니다. 이 에이전트는 명령을 실행할 수 있으니 믿는 사람만 허용하세요.</p>
  <details>
   <summary>Slack 앱 만드는 방법</summary>
   <ol>
    <li>api.slack.com/apps → Create New App → From a manifest → 워크스페이스 선택 → 아래 매니페스트를 붙여 넣습니다.</li>
    <li>Basic Information → App-Level Tokens에서 connections:write 권한의 토큰(xapp-)을 만듭니다.</li>
    <li>Install App으로 워크스페이스에 설치하고 Bot User OAuth Token(xoxb-)을 복사합니다.</li>
    <li>채널에서 쓰려면 채널에 봇을 초대(/invite @AgentOS)하고 채널 ID(C…)를 아래에 추가합니다.</li>
   </ol>
   <p className="muted">명령은 /agentos new, /agentos resume처럼 쓰거나, 메시지 앞에 공백을 두고 /new처럼 씁니다(Slack은 /로 시작하는 메시지를 슬래시 명령으로 처리합니다).</p>
   <pre style={{whiteSpace:'pre-wrap',maxHeight:'16rem',overflow:'auto'}}>{manifest}</pre>
  </details>
  <p role="status">상태: {states[status.state]}{status.botName&&' · '+status.botName}{status.teamName&&' · '+status.teamName}{status.error&&' · '+status.error}</p>
  {status.warning&&<p role="alert" className="error">{status.warning}</p>}
  <label className="chat-check"><input type="checkbox" checked={enabled} onChange={event=>setEnabled(event.target.checked)}/> Slack 연결 켜기</label>
  <label>봇 토큰 {status.botTokenSet?'(설정됨 · 비워 두면 유지)':'(없음 · 필수)'}
   <input type="password" autoComplete="off" value={botToken} onChange={event=>setBotToken(event.target.value)} placeholder={status.botTokenSet?'저장된 토큰 유지':'xoxb-…'}/></label>
  <label>앱 토큰 {status.appTokenSet?'(설정됨 · 비워 두면 유지)':'(없음 · 필수)'}
   <input type="password" autoComplete="off" value={appToken} onChange={event=>setAppToken(event.target.value)} placeholder={status.appTokenSet?'저장된 토큰 유지':'xapp-…'}/></label>
  <fieldset className="chat-discord-channels chat-discord-managers">
   <legend>허용할 사용자와 관리자</legend>
   <label>허용할 사용자 ID (한 줄에 하나, U… 또는 W…)
    <textarea rows={3} value={ids} onChange={event=>setIds(event.target.value)} aria-invalid={invalid.length>0}/></label>
   {invalid.length>0&&<p role="alert" className="error">Slack 사용자 ID는 U 또는 W로 시작하는 대문자·숫자입니다: {invalid.join(', ')}</p>}
   {allowed.length>0&&<ul aria-label="Slack 관리자">{allowed.filter(id=>!invalid.includes(id)).map(id=><li key={id}>
    <label className="chat-check"><input type="checkbox" checked={managerIds.includes(id)} onChange={event=>setManagers(event.target.checked?[...managerIds,id]:managerIds.filter(item=>item!==id))}/> {id} 관리자 (에이전트에게 설정 변경 요청 가능)</label>
   </li>)}</ul>}
  </fieldset>
  <fieldset className="chat-discord-channels">
   <legend>허용할 채널</legend>
   <p className="muted">{channels.length?'목록의 채널에서만 응답합니다. 스레드마다 세션이 따로 만들어집니다.':'비어 있으면 채널에서는 응답하지 않습니다.'} 채널 ID는 채널 정보의 맨 아래에 있습니다(C…). 봇을 채널에 초대해야 합니다.</p>
   {channels.length>0&&<ul aria-label="허용한 Slack 채널">{channels.map(item=><li key={item.channelId}>
    <span style={wrap}><strong>{item.name?'#'+item.name:'채널 '+item.channelId}</strong></span>
    <small>{item.channelId}</small>
    <label className="chat-check"><input type="checkbox" checked={item.requireMention} onChange={event=>setChannels(channels.map(entry=>entry.channelId===item.channelId?{...entry,requireMention:event.target.checked}:entry))}/> 멘션한 메시지(와 봇이 답하는 스레드)에만 응답</label>
    <button type="button" className="secondary" onClick={()=>setChannels(channels.filter(entry=>entry.channelId!==item.channelId))}>빼기</button>
   </li>)}</ul>}
   <div className="chat-discord-add">
    <label>채널 ID<input value={channelId} onChange={event=>setChannelId(event.target.value.trim().toUpperCase())} aria-invalid={channelId!==''&&!draftValid}/></label>
    <label>이름 (선택)<input value={channelName} onChange={event=>setChannelName(event.target.value)}/></label>
    <button type="button" className="secondary" disabled={!draftValid} onClick={()=>{addChannel(channelId,channelName.trim().replace(/^#/,'')||null);setChannelId('');setChannelName('');}}>채널 추가</button>
   </div>
  </fieldset>
  {status.sightings.length>0&&<fieldset className="chat-discord-channels">
   <legend>허용하지 않은 사용자·채널</legend>
   <p className="muted">봇이 응답하지 않은 상대입니다(이름과 위치만 기록하고 메시지 내용은 남기지 않습니다). 허용한 뒤 저장하세요.</p>
   <ul aria-label="허용하지 않은 Slack 사용자">{status.sightings.map(item=>{
    const channel=item.chatId!==null&&item.userId===item.chatId,taken=channel?channels.some(entry=>entry.channelId===item.chatId):allowed.includes(item.userId);
    return <li key={item.userId+'|'+(item.chatId??'')}>
     <span style={wrap}><strong>{item.name}</strong>{item.username&&' @'+item.username} · {item.place}</span>
     <small>{channel?'채널':'사용자'} {item.userId} · {item.count}회 · 마지막 {new Date(item.lastSeen).toLocaleString()}</small>
     <button type="button" className="secondary" disabled={taken} onClick={()=>channel?addChannel(item.chatId!):setIds([...allowed,item.userId].join('\n'))}>{taken?'추가됨':'허용'}</button>
    </li>;
   })}</ul>
  </fieldset>}
  <div className="chat-actions">
   <button type="submit" disabled={busy||invalid.length>0}>{busy?'처리 중…':'Slack 설정 저장'}</button>
   <button type="button" className="secondary" disabled={busy||!canTest} onClick={()=>void check()}>연결 테스트</button>
   {(status.botTokenSet||status.appTokenSet)&&<button type="button" className="secondary" disabled={busy} onClick={()=>void save(true)}>토큰 지우고 끄기</button>}
   {saved&&<span role="status">저장했습니다.</span>}
  </div>
  {test&&<p role={test.ok?'status':'alert'} className={test.ok?'muted':'error'} style={{whiteSpace:'pre-line'}}>{test.ok?'✅ ':'⚠️ '}{test.detail}</p>}
  {error&&<p role="alert" className="error">{error}</p>}
 </form>;
}

/**
 * Pairing codes waiting for the owner (channel-pairing.ts): someone not allowed wrote to the bot in a DM and got a six-digit code.
 * Approving adds them to the allowed users at once (no reconnect); a code can also be typed in. Wrong codes lock approval for a while.
 */
export function PairingRequests({platform}:{platform:NativeChatPlatform}){
 const cache=useQueryClient();
 const pairing=useQuery({queryKey:['native-agent','pairing'],queryFn:async()=>NativeChannelPairingList.parse(await api('/api/native-agent/pairing')),retry:false,refetchOnWindowFocus:false,refetchInterval:15_000});
 const [code,setCode]=useState(''),[busy,setBusy]=useState(false),[note,setNote]=useState(''),[error,setError]=useState('');
 const items=pairing.data?.items.filter(item=>item.platform===platform)??[];
 async function decide(value:string,action:'approve'|'deny'){
  setBusy(true);setError('');setNote('');
  try{
   const result=NativeChannelPairingResult.parse(await api('/api/native-agent/pairing/'+action,{platform,code:value},'POST'));
   setNote(action==='approve'?result.name+' ('+result.userId+')님을 허용했습니다.':result.name+'님의 요청을 거절했습니다.');setCode('');
   await Promise.all([cache.invalidateQueries({queryKey:['native-agent','pairing']}),cache.invalidateQueries({queryKey:['native-agent',platform]})]);
  }catch(reason){setError(messageOf(reason));}
  finally{setBusy(false);}
 }
 if(pairing.error)return null;
 return <fieldset className="chat-discord-channels">
  <legend>페어링 승인 대기</legend>
  <p className="muted">허용되지 않은 사람이 봇에게 DM을 보내면 6자리 코드(10분 유효)를 받습니다. 그 사람이 알려 준 코드와 같은지 확인한 뒤 승인하면 {chatPlatformNames[platform]} 허용 사용자에 바로 추가됩니다.</p>
  {pairing.data?.lockedUntil&&<p role="alert" className="error">잘못된 코드가 여러 번 입력되어 {new Date(pairing.data.lockedUntil).toLocaleTimeString()}까지 승인이 잠겼습니다.</p>}
  {items.length>0?<ul aria-label={chatPlatformNames[platform]+' 페어링 요청'}>{items.map(item=><li key={item.code}>
   <span style={wrap}><strong>{item.name}</strong>{item.username&&' @'+item.username} · {item.place}</span>
   <small>코드 {item.code} · 사용자 {item.userId} · {new Date(item.expiresAt).toLocaleTimeString()}까지</small>
   <button type="button" disabled={busy} onClick={()=>void decide(item.code,'approve')}>승인</button>
   <button type="button" className="secondary" disabled={busy} onClick={()=>void decide(item.code,'deny')}>거절</button>
  </li>)}</ul>:<p className="muted">기다리는 요청이 없습니다.</p>}
  <div className="chat-discord-add">
   <label>코드로 승인<input inputMode="numeric" maxLength={6} value={code} onChange={event=>setCode(event.target.value.replace(/\D/g,''))}/></label>
   <button type="button" className="secondary" disabled={busy||!/^\d{6}$/.test(code)} onClick={()=>void decide(code,'approve')}>승인</button>
  </div>
  {note&&<p role="status">{note}</p>}
  {error&&<p role="alert" className="error">{error}</p>}
 </fieldset>;
}
