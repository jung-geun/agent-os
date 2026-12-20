import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Link} from 'react-router';
import {NativeConfig,NativeStatus} from '@agent-os/contracts/native-agent';
import {compactAtChoices,defaultCompactAt} from '@agent-os/contracts/native-context';
import {api} from './api.ts';
import {messageOf,SettingsPanel,StatusStrip} from './agent-chat-settings.tsx';
import {VoicePanel} from './agent-chat-voice.tsx';
import {UpgradeHistory} from './agent-upgrade.tsx';
import {openUpgradeWindow} from './agent-upgrade-status.ts';
import {AgentOSSettingsGroup} from './agentos-settings-page.tsx';
import {ErrorNotice} from './agent-ui.tsx';
import './agent-chat.css';
import './messenger-settings.css';
import './agent-global-settings.css';

/*
 * 설정 › 에이전트 (/agent-settings/agent): the agent's AgentOS-wide settings in one place, moved out of the agent chat (owner,
 * 2026-12-19: the chat only chats and shows history). The same components the chat's settings panel used (agent-chat-settings.tsx
 * StatusStrip and SettingsPanel, agent-chat-voice.tsx VoicePanel), the compaction threshold that was in the chat's 컨텍스트 view, and
 * the "에이전트" group of the AgentOS settings catalogue (permission mode default, queue mode, sub-agent models, fast mode, …) without
 * the keys the form above already edits. Messenger bots are 설정 › 메신저 연결; model logins the AI 프로바이더 app.
 */
export const agentStatusQueryKey=['native-agent','status',null] as const;
/** Catalogue keys the 에이전트 설정 form (SettingsPanel) and the 자동 압축 기준 select already edit. */
export const agentFormKeys=['agent.enabled','agent.defaultModel','agent.effort','agent.restrictToWorkspace','agent.fallbacks','agent.compactAt'] as const;
/** Catalogue keys the 모델 등급 table (설정 › 모델 등급, model-tier-settings.tsx) edits: linked from here instead of repeated as JSON rows. */
export const agentTierKeys=['agent.modelTiers','agent.modelTierEfforts','agent.modelEscalation','agent.backgroundModel'] as const;

/** The automatic compaction threshold: a share of each model's context window, the same for every conversation. */
function CompactAtField({config}:{config:NativeConfig}){
 const cache=useQueryClient(),[saving,setSaving]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false);
 const options=[...new Set([...compactAtChoices,...config.compactAt!==undefined?[config.compactAt]:[]])].sort((a,b)=>a-b);
 async function save(value:number|undefined){
  setSaving(true);setError('');setSaved(false);
  // Without the field the server uses the default (NativeConfig.compactAt is optional).
  const {compactAt:_old,...rest}=config;
  try{await api('/api/native-agent/config',NativeConfig.parse(value===undefined?rest:{...rest,compactAt:value}),'PUT');await cache.invalidateQueries({queryKey:['native-agent']});setSaved(true);}
  catch(reason){setError(messageOf(reason));}
  finally{setSaving(false);}
 }
 return <section className="chat-panel agent-global-compact" aria-labelledby="agent-compact-heading">
  <h3 id="agent-compact-heading">대화 압축</h3>
  <label>자동 압축 기준
   <select aria-label="자동 압축 기준" value={config.compactAt===undefined?'auto':String(config.compactAt)} disabled={saving} onChange={event=>void save(event.target.value==='auto'?undefined:Number(event.target.value))}>
    <option value="auto">자동 ({Math.round(defaultCompactAt*100)}%)</option>
    {options.map(value=><option key={value} value={String(value)}>{Math.round(value*100)}%</option>)}
   </select></label>
  <p className="muted">대화가 모델 컨텍스트 창의 이 비율을 넘으면 앞부분을 요약해 줄입니다. 시스템 프롬프트와 도구는 요약하지 않습니다. 대화마다 지금 압축하기는 채팅의 컨텍스트 보기에서 합니다.</p>
  {saved&&<p role="status">저장했습니다.</p>}
  {error&&<p role="alert" className="error">{error}</p>}
 </section>;
}

export function AgentGlobalSettings(){
 const status=useQuery({queryKey:agentStatusQueryKey,queryFn:async()=>NativeStatus.parse(await api('/api/native-agent')),retry:false,refetchOnWindowFocus:false});
 return <section className="chat-settings messenger-settings agent-global-settings" aria-label="에이전트 설정">
  <p className="muted">모든 대화에 같이 적용되는 에이전트 설정입니다. 한 대화에만 쓰는 모델·권한 모드는 채팅 입력창 아래 칩에서 바꿉니다. 메신저 봇, 모델 로그인과 계정 한도, 등급별 자동 선택 모델, 도구·MCP 서버는 각자의 화면에서 관리합니다.</p>
  <ul className="agent-global-links" aria-label="관련 설정">
   <li><Link to="/agent-settings/messengers">메신저 연결</Link></li>
   <li><Link to="/model-connections">AI 프로바이더</Link></li>
   <li><Link to="/agent-settings/model-tiers">모델 등급</Link></li>
   <li><Link to="/tools">도구·스킬</Link></li>
  </ul>
  <ErrorNotice error={status.error}/>
  {status.isPending&&<p role="status">불러오는 중…</p>}
  {status.data&&<>
   <StatusStrip status={status.data}/>
   <SettingsPanel status={status.data} open/>
   <CompactAtField config={status.data.config}/>
  </>}
  <VoicePanel/>
  <AgentOSSettingsGroup group="에이전트" title="그 밖의 에이전트 설정" exclude={[...agentFormKeys,...agentTierKeys]}/>
 </section>;
}

/** 설정 › AgentOS 업그레이드: the agent's upgrade proposals and the automatic release upgrades (was the chat settings panel's card). */
export function AgentUpgradeSettings(){
 return <section className="agent-global-settings agent-upgrade-settings" aria-label="AgentOS 업그레이드">
  <p className="muted">에이전트가 제안한 AgentOS 변경과 안정 버전 릴리스의 적용 기록입니다. 승인 요청은 오른쪽 위 알림에도 표시됩니다. <button type="button" className="secondary" onClick={()=>openUpgradeWindow()}>업데이트 창 열기</button></p>
  <UpgradeHistory/>
 </section>;
}
