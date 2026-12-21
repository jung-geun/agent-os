import {useEffect,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Link} from 'react-router';
import {z} from 'zod';
import {NativeConfig,NativeEffort,effectiveEffort,effortsOf,type NativeEffortSetting,NativeDiscordChannelList,NativeDiscordStatus,NativeStatus,type NativeDiscordChannel,type NativeEnvironment} from '@agent-os/contracts/native-agent';
import {groupProviders,providerOf,representativeConnection} from '@agent-os/contracts/model-catalog';
import {api} from './api.ts';
import {modelBlockedReason} from './subscription-plans.ts';
import {ErrorNotice} from './agent-ui.tsx';
import {DiscordUserPicker} from './discord-user-picker.tsx';
import {FallbacksField} from './agent-chat-fallbacks.tsx';

export const messageOf=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const Connections=z.object({items:z.array(z.looseObject({id:z.uuid(),label:z.string(),providerId:z.string().optional(),status:z.string(),models:z.array(z.looseObject({id:z.string(),name:z.string().optional(),reasoning:z.boolean().optional(),efforts:z.array(z.string()).optional().catch(undefined),defaultEffort:z.string().optional().catch(undefined)}))}))});
export const kindLabels:Record<NativeEnvironment['kind'],string>={container:'컨테이너',vm:'가상 머신',bare_metal:'베어메탈'};
const discordStates={off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'} as const;
const greetingStates={pending:'대기 중',sent:'보냄',already:'이전에 보냄',failed:'실패'} as const;
const snowflake=/^\d{5,25}$/;

export function StatusStrip({status}:{status:NativeStatus}){
 const {environment}=status;
 return <div className="chat-env" role="status" data-ready={status.blocker===null}>
  <strong>{kindLabels[environment.kind]}</strong>
  <span>{environment.scope==='host'?'호스트 전체 관리':'작업 폴더로 제한: '+environment.workspaceRoot}{environment.restrictedByOwner?' (소유자가 제한함)':''}</span>
  <span className={status.blocker?'error':undefined}>{status.blocker??'준비됨'}</span>
  <span className={status.memory.state==='unavailable'?'error':'muted'} title={status.memory.detail}>{status.memory.state==='ready'?'기억: Agent Vault 연결됨':status.memory.state==='off'?'기억: Agent Vault 미설치(대화를 기억하지 않음)':'기억 사용 불가: '+status.memory.detail}</span>
  <details><summary>판단 근거</summary><ul>{environment.evidence.map(item=><li key={item}><code>{item}</code></li>)}</ul>
   <p className="muted">{environment.kind==='container'?'컨테이너에서는 에이전트가 작업 폴더만 다룹니다. 이 제한은 소유자 설정으로 풀 수 없습니다.':'가상 머신이나 베어메탈에서는 에이전트가 이 컴퓨터 전체를 관리합니다. AgentOS의 비공개 상태(자격 증명 폴더)는 파일 도구로 읽거나 쓸 수 없습니다.'}</p></details>
 </div>;
}

/** The agent's settings form (설정 › 에이전트). `open`: shown unfolded; otherwise only while the agent cannot run (a blocker). */
export function SettingsPanel({status,open=false}:{status:NativeStatus;open?:boolean}){
 const cache=useQueryClient(),[config,setConfig]=useState(status.config),[saving,setSaving]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false);
 const stored=JSON.stringify(status.config);
 // The form follows the saved configuration, but a confirmation stays visible across that refresh.
 useEffect(()=>setConfig(NativeConfig.parse(JSON.parse(stored))),[stored]);
 const connections=useQuery({queryKey:['native-agent','connections'],queryFn:async()=>Connections.parse(await api('/api/model-connections')),retry:false,refetchOnWindowFocus:false});
 // Accounts of one provider are one choice: the model is stored with one of them and each run goes to the account whose quota resets soonest.
 const raw=connections.data?.items??[];
 const all=raw.map(item=>item.providerId==='antigravity-cli'?{...item,providerId:'google'}:item),ready=all.filter(item=>item.status==='configured');
 const selected=raw.find(item=>item.id===config.connectionId);
 const isCli=selected?.providerId==='antigravity-cli';
 const groups=groupProviders(ready,{first:providerOf(all,status.config.connectionId)}),group=groups.find(item=>item.key===providerOf(all,config.connectionId));
 const container=status.environment.kind==='container';
 async function save(event:FormEvent){
  event.preventDefault();setSaving(true);setError('');setSaved(false);
  try{await api('/api/native-agent/config',NativeConfig.parse(config),'PUT');await cache.invalidateQueries({queryKey:['native-agent']});setSaved(true);}
  catch(reason){setError(messageOf(reason));}
  finally{setSaving(false);}
 }
 return <details className="chat-panel" open={open||status.blocker!==null}>
  <summary>에이전트 설정</summary>
  <form onSubmit={event=>void save(event)}>
   <label className="chat-check"><input type="checkbox" checked={config.enabled} onChange={event=>setConfig({...config,enabled:event.target.checked})}/> 에이전트 켜기</label>
   <label>프로바이더
    <select value={group?.key??''} onChange={event=>{const next=groups.find(item=>item.key===event.target.value);setConfig({...config,connectionId:next?.connections[0]?.id??null,model:null});}}>
     <option value="">프로바이더를 고르세요</option>
     {groups.map(item=><option key={item.key} value={item.key}>{item.label}</option>)}
    </select></label>
   {group?.key==='google'&&<label>Gemini 계정
    <select value={config.connectionId??''} onChange={event=>{const account=raw.find(item=>item.id===event.target.value);setConfig({...config,connectionId:account?.id??null,model:account?.models.some(model=>model.id===config.model)?config.model:null});}}>
     {group.connections.map(item=><option key={item.id} value={item.id}>{raw.find(account=>account.id===item.id)?.providerId==='antigravity-cli'?'구독 · Antigravity CLI':'API'} · {item.label}</option>)}
    </select></label>}
   <label>모델
    <select value={config.model??''} disabled={!group} onChange={event=>{const model=event.target.value||null;setConfig({...config,model,connectionId:group?.key==='google'?config.connectionId:group&&model?representativeConnection(group,model,config.connectionId)??config.connectionId:config.connectionId});}}>
     <option value="">모델을 고르세요</option>
     {(group?.key==='google'?selected?.models.filter(model=>!isCli||model.id===config.model||!/-(?:low|medium|high|xhigh)$/.test(model.id)||!selected.models.some(base=>base.id===model.id.replace(/-(?:low|medium|high|xhigh)$/,''))):group?.models)?.map(model=>{const blocked=group?modelBlockedReason(group,{connectionIds:group.key==='google'?(selected?[selected.id]:[]):('connectionIds' in model&&Array.isArray(model.connectionIds)?model.connectionIds:[])}):undefined;return <option key={model.id} value={model.id} disabled={Boolean(blocked)&&model.id!==config.model} title={blocked}>{model.name??model.id}{blocked?' — 결제 필요':''}</option>;})}
    </select></label>
   {(()=>{
    // One setting for every conversation; named here with what the chosen model gets from it.
    const chosen=(group?.key==='google'?selected?.models:group?.models)?.find(item=>item.id===config.model),levels=effortsOf(chosen),reasons=chosen?.reasoning!==false;
    return <label>추론 강도
     <select value={config.effort} onChange={event=>setConfig({...config,effort:event.target.value as NativeEffortSetting})}>
      <option value="auto">자동 (모델 기본값{chosen?' · '+(reasons?effectiveEffort('auto',chosen):'이 모델은 추론 없음'):''})</option>
      {NativeEffort.options.map(level=><option key={level} value={level}>{level}{chosen&&reasons&&!levels.includes(level)?' (이 모델은 '+effectiveEffort(level,chosen)+'로 씀)':''}</option>)}
     </select></label>;
   })()}
   <FallbacksField config={config} groups={groups} onChange={fallbacks=>{const {fallbacks:_old,...rest}=config;setConfig(fallbacks===undefined?rest:{...rest,fallbacks});}}/>
   {isCli&&<p className="muted">Antigravity CLI는 텍스트 응답용입니다. 파일·브라우저·하위 에이전트 등 AgentOS 도구가 필요한 작업은 도구를 지원하는 API 또는 구독 연결을 선택하세요.</p>}
   {group&&group.key!=='google'&&group.connections.length>1&&<p className="muted">{group.label}: 실행마다 한도가 먼저 초기화되는 계정이 자동으로 쓰입니다 ({group.connections.map(item=>item.label).join(', ')}).</p>}
   {!connections.isPending&&!ready.length&&<p className="muted">로그인된 모델 연결이 없습니다. <Link to="/model-connections">AI 프로바이더</Link> 앱에서 구독 로그인(Claude Max·Ultra, Codex Pro)이나 API 키를 연결하세요.</p>}
   <label className="chat-check"><input type="checkbox" checked={container||config.restrictToWorkspace} disabled={container} onChange={event=>setConfig({...config,restrictToWorkspace:event.target.checked})}/> 작업 폴더로 제한{container?' (컨테이너는 항상 제한됩니다)':''}</label>
   <p className="muted">끄거나 제한을 켜면 진행 중인 작업이 바로 취소됩니다.</p>
   <div className="chat-actions"><button type="submit" disabled={saving}>{saving?'저장 중…':'설정 저장'}</button>{saved&&<span role="status">저장했습니다.</span>}</div>
   {error&&<p role="alert" className="error">{error}</p>}
  </form>
 </details>;
}

export function DiscordPanel(){
 const cache=useQueryClient();
 const discord=useQuery({queryKey:['native-agent','discord'],queryFn:async()=>NativeDiscordStatus.parse(await api('/api/native-agent/discord')),retry:false,refetchOnWindowFocus:false,
  // The first message goes out after the bot connects, a moment after saving.
  refetchInterval:query=>query.state.data?.greetings.some(item=>item.state==='pending')?1500:false});
 return <details className="chat-panel">
  <summary>Discord 연결{discord.data&&' · '+discordStates[discord.data.state]}</summary>
  <ErrorNotice error={discord.error}/>
  {discord.data&&<DiscordForm status={discord.data} onSaved={()=>cache.invalidateQueries({queryKey:['native-agent','discord']})}/>}
 </details>;
}
function DiscordForm({status,onSaved}:{status:NativeDiscordStatus;onSaved:()=>Promise<unknown>}){
 const [enabled,setEnabled]=useState(status.enabled),[token,setToken]=useState(''),[ids,setIds]=useState(status.allowedUserIds.join('\n')),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false);
 const allowed=[...new Set(ids.split(/\s+/).filter(Boolean))],invalid=allowed.filter(id=>!snowflake.test(id));
 // Managers are allowed users whose requests may change AgentOS settings through the agent; one taken off the allowed list stops being one.
 const [managers,setManagers]=useState<string[]>(status.managerUserIds??[]),managerIds=managers.filter(id=>allowed.includes(id));
 const [channels,setChannels]=useState<NativeDiscordChannel[]>(status.allowedChannels),[guildId,setGuildId]=useState(''),[channelId,setChannelId]=useState(''),[mentionOnly,setMentionOnly]=useState(false);
 const stored=JSON.stringify([status.enabled,status.allowedUserIds,status.allowedChannels,status.managerUserIds]);
 useEffect(()=>{const [savedEnabled,savedIds,savedChannels,savedManagers]=z.tuple([z.boolean(),z.array(z.string()),z.array(z.unknown()),z.array(z.string())]).parse(JSON.parse(stored));setEnabled(savedEnabled);setIds(savedIds.join('\n'));setChannels(savedChannels as NativeDiscordChannel[]);setManagers(savedManagers);},[stored]);
 // Names as Discord has them now (the picker's live list, by channel id); the saved labels only while that list is not loaded.
 const live=useQuery({...channelListQuery,enabled:status.state==='ready'});
 const placeOf=(item:NativeDiscordChannel)=>{
  const guild=live.data?.guilds.find(entry=>entry.id===item.guildId),channel=guild?.channels.find(entry=>entry.id===item.channelId);
  return {guild:guild?.name??item.guildName,category:channel?.category??null,channel:channel?.name??item.name};
 };
 const draftValid=snowflake.test(guildId)&&snowflake.test(channelId)&&!channels.some(item=>item.channelId===channelId);
 const addChannel=()=>{if(!draftValid)return;setChannels([...channels,{guildId,channelId,name:null,guildName:null,requireMention:mentionOnly}]);setGuildId('');setChannelId('');setMentionOnly(false);};
 async function save(clearToken:boolean){
  setBusy(true);setError('');setSaved(false);
  try{
   await api('/api/native-agent/discord',{enabled:clearToken?false:enabled,allowedUserIds:allowed,managerUserIds:managerIds,allowedChannels:channels,...token&&!clearToken?{token}:{},...clearToken?{clearToken:true}:{}},'PUT');
   // The token only ever lives in this field until it is sent.
   setToken('');setSaved(true);await onSaved();
  }catch(reason){setError(messageOf(reason));}
  finally{setBusy(false);}
 }
 return <form onSubmit={event=>{event.preventDefault();void save(false);}}>
  <p className="muted">Discord 개발자 포털에서 만든 봇의 토큰을 넣고, 이 에이전트에게 말할 수 있는 사용자 ID만 적습니다. 목록에 없는 사람의 메시지에는 아무 응답도 하지 않습니다. 서버 채널은 아래 "허용할 서버 채널"로 정합니다(DM에서는 멘션이 필요 없습니다). 이 에이전트는 명령을 실행할 수 있으니 본인 ID만 넣으세요.</p>
  <p className="muted">저장하면 봇이 허용한 사용자에게 DM으로 첫 메시지를 한 번 보냅니다. Discord는 봇과 같은 서버에 있는 사람에게만 봇이 DM을 보내게 하므로, 본인 서버(혼자 쓰는 빈 서버여도 됩니다)에 봇을 한 번 추가해야 합니다.{status.inviteUrl&&<> <a href={status.inviteUrl} target="_blank" rel="noopener noreferrer">봇을 서버에 추가하기</a> (이미 추가한 서버도 이 링크로 다시 승인하면 스레드·포럼 관리 권한이 더해집니다)</>}</p>
  <p role="status">상태: {discordStates[status.state]}{status.botName&&' · '+status.botName}{status.error&&' · '+status.error}</p>
  {status.warning&&<p role="alert" className="error">{status.warning}</p>}
  {status.greetings.length>0&&<ul className="muted" aria-label="첫 메시지 결과">
   {status.greetings.map(item=><li key={item.userId}>첫 DM {item.userId}: {greetingStates[item.state]} — {item.detail}</li>)}
  </ul>}
  <label className="chat-check"><input type="checkbox" checked={enabled} onChange={event=>setEnabled(event.target.checked)}/> Discord 연결 켜기</label>
  <label>봇 토큰 {status.tokenSet?'(저장됨 · 비워 두면 유지)':'(필수)'}
   <input type="password" autoComplete="off" value={token} onChange={event=>setToken(event.target.value)} placeholder={status.tokenSet?'저장된 토큰 유지':'봇 토큰'}/></label>
  <fieldset className="chat-discord-channels chat-discord-managers">
   <legend>허용할 사용자와 관리자</legend>
   <DiscordUserPicker allowed={allowed} managers={managerIds} onChange={(nextAllowed,nextManagers)=>{setIds(nextAllowed.join('\n'));setManagers(nextManagers);}}/>
   <details className="chat-discord-manual"><summary>ID 목록 직접 편집</summary>
    <label>허용할 사용자 ID (한 줄에 하나)
     <textarea rows={3} value={ids} onChange={event=>setIds(event.target.value)} aria-invalid={invalid.length>0}/></label>
   </details>
   {invalid.length>0&&<p role="alert" className="error">사용자 ID는 5~25자리 숫자여야 합니다: {invalid.join(', ')}</p>}
  </fieldset>
  <fieldset className="chat-discord-channels">
   <legend>허용할 서버 채널</legend>
   <p className="muted">{channels.length?'목록의 채널에서만 응답합니다. 허용한 사용자의 메시지는 멘션 없이도 읽고 대화하며, 채널마다 세션이 따로 만들어집니다. 목록에 없는 서버 채널은 멘션해도 무시합니다.':'비어 있으면 서버에서는 아무 채널에서나 봇을 멘션한 메시지에만 응답합니다. 채널을 추가하면 그 채널들에서만 응답합니다.'} 아래 목록에서 봇이 초대된 서버의 채널을 골라 추가하세요.</p>
   {channels.length>0&&<ul aria-label="허용한 서버 채널">{channels.map(item=>{const named=placeOf(item);return <li key={item.channelId}>
    <span><strong>{named.guild??'서버 '+item.guildId}</strong> · {named.category&&<>{named.category} / </>}{named.channel?'#'+named.channel:'채널 '+item.channelId}{named.channel===null&&' (저장하면 확인합니다)'}</span>
    <small>서버 {item.guildId} · 채널 {item.channelId}</small>
    <label className="chat-check"><input type="checkbox" checked={item.requireMention} onChange={event=>setChannels(channels.map(entry=>entry.channelId===item.channelId?{...entry,requireMention:event.target.checked}:entry))}/> 멘션한 메시지에만 응답</label>
    <button type="button" className="secondary" onClick={()=>setChannels(channels.filter(entry=>entry.channelId!==item.channelId))}>빼기</button>
   </li>;})}</ul>}
   <DiscordChannelPicker ready={status.state==='ready'} channels={channels} onChange={setChannels}/>
   <details className="chat-discord-manual"><summary>ID로 직접 추가</summary>
   <div className="chat-discord-add">
    <label>서버 ID<input inputMode="numeric" value={guildId} onChange={event=>setGuildId(event.target.value.trim())} aria-invalid={guildId!==''&&!snowflake.test(guildId)}/></label>
    <label>채널 ID<input inputMode="numeric" value={channelId} onChange={event=>setChannelId(event.target.value.trim())} aria-invalid={channelId!==''&&!snowflake.test(channelId)}/></label>
    <label className="chat-check"><input type="checkbox" checked={mentionOnly} onChange={event=>setMentionOnly(event.target.checked)}/> 멘션할 때만</label>
    <button type="button" className="secondary" disabled={!draftValid} onClick={addChannel}>채널 추가</button>
   </div>
   </details>
   {channels.some(item=>!item.requireMention)&&<p className="muted">멘션 없이 대화하려면 Discord 개발자 포털 → 봇 → Privileged Gateway Intents에서 <strong>Message Content Intent</strong>를 켜야 합니다. 꺼져 있으면 봇은 멘션한 메시지에만 응답하고 아래에 경고를 보여 줍니다. 추가·변경한 채널은 "Discord 설정 저장"을 눌러야 적용되며, 저장할 때 봇이 그 채널을 볼 수 있는지 Discord에 확인합니다.</p>}
  </fieldset>
  <div className="chat-actions">
   <button type="submit" disabled={busy||invalid.length>0}>{busy?'저장 중…':'Discord 설정 저장'}</button>
   {status.tokenSet&&<button type="button" className="secondary" disabled={busy} onClick={()=>void save(true)}>토큰 지우고 끄기</button>}
   {saved&&<span role="status">저장했습니다.</span>}
  </div>
  {error&&<p role="alert" className="error">{error}</p>}
 </form>;
}

const channelListQuery={queryKey:['native-agent','discord','channels'],queryFn:async()=>NativeDiscordChannelList.parse(await api('/api/native-agent/discord/channels')),retry:false,refetchOnWindowFocus:false} as const;
/**
 * The text channels of every server the bot was invited to, read live from Discord, to tick into the allowed list instead of
 * typing IDs. Ticking adds the channel with its server and names; unticking removes it. Saving still applies the change.
 */
function DiscordChannelPicker({ready,channels,onChange}:{ready:boolean;channels:NativeDiscordChannel[];onChange:(next:NativeDiscordChannel[])=>void}){
 const list=useQuery({...channelListQuery,enabled:ready});
 const chosen=new Set(channels.map(item=>item.channelId));
 const toggle=(guild:{id:string;name:string},channel:{id:string;name:string},on:boolean)=>onChange(on
  ?[...channels.filter(item=>item.channelId!==channel.id),{guildId:guild.id,channelId:channel.id,name:channel.name,guildName:guild.name,requireMention:false}]
  :channels.filter(item=>item.channelId!==channel.id));
 return <div className="chat-discord-picker">
  <div className="chat-actions">
   <strong>봇이 초대된 서버의 채널</strong>
   {ready&&<button type="button" className="secondary" disabled={list.isFetching} onClick={()=>void list.refetch()}>{list.isFetching?'불러오는 중…':'다시 불러오기'}</button>}
  </div>
  {!ready&&<p className="muted">봇이 연결되면 채널 목록을 불러옵니다. 토큰을 넣고 연결을 켠 뒤 저장하세요.</p>}
  <ErrorNotice error={list.error}/>
  {list.data&&list.data.guilds.length===0&&<p className="muted">봇이 들어간 서버가 없습니다. 위의 "봇을 서버에 추가하기" 링크로 서버에 초대한 뒤 다시 불러오세요.</p>}
  {list.data?.guilds.map(guild=><section key={guild.id} className="chat-discord-guild">
   <h4>{guild.name}</h4>
   {guild.error&&<p role="alert" className="error">{guild.error}</p>}
   {!guild.error&&guild.channels.length===0&&<p className="muted">봇이 볼 수 있는 텍스트 채널이 없습니다.</p>}
   <ul>{guild.channels.map(channel=><li key={channel.id}>
    <label className="chat-check">
     <input type="checkbox" checked={chosen.has(channel.id)} disabled={(channel.canView===false||!channel.canSend)&&!chosen.has(channel.id)} onChange={event=>toggle(guild,channel,event.target.checked)}/>
     <span>{channel.category&&<small className="muted">{channel.category} / </small>}#{channel.name}</span>
     {channel.canView===false?<small className="error">봇이 볼 수 없음: 비공개 채널이면 채널 설정 → 권한에 봇을 추가하고 "채널 보기"를 허용하세요</small>:!channel.canSend&&<small className="error">메시지 보내기 권한 없음</small>}
     {channel.forum&&<small className="muted">포럼: 게시물마다 대화, 하위 에이전트는 새 게시물</small>}
     {channel.canSend&&!channel.canThread&&<small className="muted">쓰레드 권한 없음: 하위 에이전트는 채널에 바로 표시</small>}
    </label>
   </li>)}</ul>
  </section>)}
 </div>;
}
