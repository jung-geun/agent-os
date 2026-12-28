import {useMemo,useRef,useState,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {Link} from 'react-router';
import {NativeEffort,NativeStatus,effectiveEffort,effortsOf,type NativeConfig} from '@agent-os/contracts/native-agent';
import {compactAtChoices,defaultCompactAt} from '@agent-os/contracts/native-context';
import {canonicalCatalogModelId,findCatalogModel,geminiTransportName,groupProviders,selectorModelOptions,selectorProviderOf,type ProviderGroup} from '@agent-os/contracts/model-catalog';
import type {NativeFallbacks} from '@agent-os/contracts/native-failover';
import {permissionModeInfo,type PermissionMode} from '@agent-os/contracts/permission-mode';
import type {z} from 'zod';
import {api} from './api.ts';
import {Connections,StatusStrip} from './agent-chat-settings.tsx';
import {FallbacksField} from './agent-chat-fallbacks.tsx';
import {VoicePanel} from './agent-chat-voice.tsx';
import {VoiceCallsPanel} from './voice-calls-panel.tsx';
import {agentosSettingsQuery,changedMark,SettingRow,SettingsNotice,SettingsTabHead,TurnsCard,useSettingsSave,type SaveState,type SettingItem} from './agentos-settings-page.tsx';
import {agentGroupsOf,agentTabOfKey,agentTabs,catalogueSettingsPath,modelTiersPath,onAgentPage,turnKeys,useHashTab,useKeyFocus,type AgentTabId} from './settings-tabs.ts';
import {MacGroup,MacLinkRow} from './mac-app/group.tsx';
import {MacTabPanel,MacTabs} from './mac-app/tabs.tsx';
import {modelBlockedReason} from './subscription-plans.ts';
import {ErrorNotice} from './agent-ui.tsx';
import './agent-chat.css';
import './messenger-settings.css';
import './agent-global-settings.css';

/*
 * 설정 › 에이전트 (/agent-settings/agent): the agent's AgentOS-wide settings, as tabs (settings-tabs.ts agentTabs and agentLayout):
 * 기본 · 모델·추론 · 장애 대비 · 권한·안전 · 컨텍스트·압축 · 도구 · 고급. A tab is the URL fragment (`#model`; `#agent.fast` opens the
 * tab of that key and points at its row), ←/→ move between tabs, and nothing is saved by moving. Every setting is one row of the
 * AgentOS settings catalogue (agentos-settings-page.tsx SettingRow) saved at once through the catalogue route, so the server merges,
 * checks, asks before a risky change and audits it; a few keys have an editor of their own here (the model pickers, the failover
 * chain, the compaction threshold). A row whose value is not its default carries a dot and 기본값으로 sits at the top right of each tab.
 * Where the agent runs (StatusStrip) and voice (VoicePanel) are on 기본. Messenger bots, model logins, the 모델 등급 table and
 * tools·MCP have screens of their own, linked from the tab they belong to.
 */
export const agentStatusQueryKey=['native-agent','status',null] as const;
type ConnectionList=z.infer<typeof Connections>['items'];
type Groups=ProviderGroup<ConnectionList[number]>[];
type ModelChoice={connectionId:string|null;model:string|null};
const modelChoiceOf=(item:SettingItem|undefined):ModelChoice=>{const value=item?.value as Partial<ModelChoice>|null|undefined;return {connectionId:value?.connectionId??null,model:value?.model??null};};

/**
 * 기본 모델: the provider, then one of its models; choosing the model saves both. Accounts of one provider are one choice; under Gemini
 * the API and the Antigravity CLI stay separate options (selectorModelOptions), so the same model id never switches how it is reached.
 */
function ModelControl({item,groups,all,state}:{item:SettingItem;groups:Groups;all:ConnectionList;state:SaveState}){
 const value=modelChoiceOf(item),pinned=all.find(entry=>entry.id===value.connectionId),transport=geminiTransportName(pinned?.providerId);
 const saved=groups.find(group=>group.key===selectorProviderOf(all,value.connectionId));
 // A provider picked here but no model of it yet: nothing is saved until the model is chosen.
 const [picked,setPicked]=useState<string|null>(null);
 const group=picked===null?saved:groups.find(entry=>entry.key===picked),options=group?selectorModelOptions(group,value.connectionId):[];
 const selected=group===saved?options.find(option=>option.model.id===canonicalCatalogModelId(pinned?.models??[],value.model)&&option.transport===transport):undefined;
 const disabled=state.busy===item.key||!item.canChange;
 const choose=(next:string)=>{
  const option=options.find(entry=>entry.value===next);
  if(option)void state.save(item.key,{connectionId:option.connectionId,model:option.model.id}).then(ok=>{if(ok)setPicked(null);});
 };
 return <>
  <select className="mac-popup" aria-label="프로바이더" value={group?.key??''} disabled={disabled} onChange={event=>setPicked(event.target.value)}>
   <option value="">프로바이더를 고르세요</option>
   {groups.map(entry=><option key={entry.key} value={entry.key}>{entry.label}</option>)}
  </select>
  <select className="mac-popup" aria-label="기본 모델 (agent.defaultModel)" value={selected?.value??''} disabled={disabled||!group} onChange={event=>choose(event.target.value)}>
   <option value="">모델을 고르세요</option>
   {options.map(({model,value:option,transport:via,accounts})=>{const blocked=modelBlockedReason({connections:accounts},{connectionIds:accounts.map(entry=>entry.id)});return <option key={option} value={option} disabled={Boolean(blocked)&&option!==selected?.value} title={blocked}>{model.name??model.id}{via?' · '+via:''}{blocked?' — 결제 필요':''}</option>;})}
  </select>
 </>;
}
/** 추론 강도: one setting for every conversation, each level named with what the default model gets from it. */
function EffortControl({item,pinned,model,state}:{item:SettingItem;pinned:ConnectionList[number]|undefined;model:string|null;state:SaveState}){
 const chosen=findCatalogModel(pinned?.models??[],model),cli=geminiTransportName(pinned?.providerId)==='Antigravity CLI';
 const reasons=chosen?.reasoning!==false,cliDefault=cli&&!reasons,levels=cliDefault?[]:effortsOf(chosen);
 return <select className="mac-popup" aria-label="추론 강도 (agent.effort)" value={String(item.value)} disabled={state.busy===item.key||!item.canChange} onChange={event=>void state.save(item.key,event.target.value)}>
  <option value="auto">자동 (모델 기본값{chosen?' · '+(cliDefault?'CLI 기본값':reasons?effectiveEffort('auto',chosen):'이 모델은 추론 없음'):''})</option>
  {NativeEffort.options.map(level=><option key={level} value={level} disabled={cli&&!levels.includes(level)&&level!==item.value}>{level}{chosen&&!levels.includes(level)?' (이 모델 미지원)':''}</option>)}
 </select>;
}
/** 자동 압축 기준: a share of each model's context window; 자동 is the default share. */
function CompactAtControl({item,state}:{item:SettingItem;state:SaveState}){
 const current=typeof item.value==='number'?item.value:null;
 const options=[...new Set([...compactAtChoices,...current===null?[]:[current]])].sort((a,b)=>a-b);
 return <select className="mac-popup" aria-label="자동 압축 기준 (agent.compactAt)" value={current===null?'auto':String(current)} disabled={state.busy===item.key||!item.canChange} onChange={event=>void state.save(item.key,event.target.value==='auto'?null:Number(event.target.value))}>
  <option value="auto">자동 ({Math.round(defaultCompactAt*100)}%)</option>
  {options.map(value=><option key={value} value={String(value)}>{Math.round(value*100)}%</option>)}
 </select>;
}
const queueModeLabels:Readonly<Record<string,string>>={steer:'지금 끼어들기',followUp:'끝난 뒤 보내기'};
const optionLabels:Readonly<Record<string,(option:string)=>string>>={
 'agent.permissionMode':option=>(permissionModeInfo[option as PermissionMode]?.label??option)+' ('+option+')',
 'agent.queueMode':option=>(queueModeLabels[option]??option)+' ('+option+')',
};
/** The screens a tab's settings lean on, as link rows under its groups (the item itself lives in the other area or in its own app). */
const related:Readonly<Record<AgentTabId,readonly {to:string;label:string;description:string}[]>>={
 basic:[{to:'/agent-settings/messengers',label:'메신저 연결',description:'Discord·Telegram·Slack·Google Chat 봇, 허용 사용자와 채널 (AgentOS 영역)'}],
 model:[{to:modelTiersPath,label:'모델 등급',description:'등급 × 프로바이더 표, 시작 effort, 점진 상향, 백그라운드 모델'},{to:'/model-connections',label:'AI 프로바이더',description:'구독 로그인·API 키 연결, 계정과 남은 한도'}],
 failover:[{to:'/model-connections',label:'AI 프로바이더',description:'계정별 남은 한도와 초기화 시각'},{to:catalogueSettingsPath+'#models.balancer',label:'모델 계정 분산',description:'한 프로바이더의 여러 구독 계정에 실행을 나누는 방식 (고급 설정)'}],
 safety:[{to:'/agent-settings/tool-permissions',label:'도구 허용 규칙',description:'확인 카드의 항상 허용·거절 규칙과 신뢰 사이트'},{to:'/agent-settings/auto-mode',label:'자동 모드 분류기',description:'확인 카드 일부를 작은 모델이 판단 (기본 꺼짐, 플랜 사용량을 씀) · 최근 차단'},{to:catalogueSettingsPath+'#security',label:'손님·인젝션 안전',description:'허용 목록 밖 사람과 신뢰할 수 없는 내용에 대한 정책 (고급 설정 › 보안)'}],
 context:[],
 tools:[{to:'/tools',label:'도구·스킬·MCP 서버',description:'도구 켜기·끄기, 스킬, MCP 서버 연결·테스트'},{to:'/agent-settings/subagents',label:'서브 에이전트 정의',description:'지시문·도구 제한·모델을 정한 서브 에이전트'},{to:'/agent-settings/hooks',label:'실행 훅',description:'도구 전후·메시지·종료 때 실행하는 명령'},{to:'/agent-settings/web-search',label:'웹 검색',description:'검색 백엔드와 API 키'}],
 advanced:[{to:'/agent-settings/execution',label:'서브 실행 한도',description:'동시 실행·sandbox·CPU·메모리 한도'},{to:catalogueSettingsPath,label:'고급 설정',description:'모든 설정 키를 한 목록에서 검색·편집'}],
};

export function AgentGlobalSettings(){
 const status=useQuery({queryKey:agentStatusQueryKey,queryFn:async()=>NativeStatus.parse(await api('/api/native-agent')),retry:false,refetchOnWindowFocus:false});
 const catalogue=useQuery(agentosSettingsQuery);
 const connections=useQuery({queryKey:['native-agent','connections'],queryFn:async()=>Connections.parse(await api('/api/model-connections')),retry:false,refetchOnWindowFocus:false});
 const [notice,setNotice]=useState(''),root=useRef<HTMLDivElement>(null);
 // The agent's own status (the strip, the chat's blocker) reads the same configuration these rows change.
 const state=useSettingsSave(setNotice,[['native-agent']]);
 const items=useMemo(()=>catalogue.data?.groups.flatMap(group=>group.items).filter(item=>onAgentPage(item.key))??[],[catalogue.data]);
 const {tab,key,select}=useHashTab<AgentTabId>(agentTabs.map(entry=>entry.id),agentTabOfKey);
 useKeyFocus(root,key,catalogue.isSuccess);
 const all=connections.data?.items??[],ready=all.filter(item=>item.status==='configured');
 const choice=modelChoiceOf(items.find(item=>item.key==='agent.defaultModel'));
 const groups=groupProviders(ready,{geminiFamily:true,first:selectorProviderOf(all,choice.connectionId)}),group=groups.find(entry=>entry.key===selectorProviderOf(all,choice.connectionId));
 const pinned=all.find(entry=>entry.id===choice.connectionId),container=status.data?.environment.kind==='container',config=status.data?.config;
 const row=(item:SettingItem):ReactNode=>{
  if(item.key==='agent.defaultModel')return <SettingRow key={item.key} item={item} state={state} control={<ModelControl item={item} groups={groups} all={all} state={state}/>} note={<>
   {group&&group.key!=='google'&&group.connections.length>1&&<div className="mac-row-description">{group.label}: 실행마다 한도가 먼저 초기화되는 계정이 자동으로 쓰입니다 ({group.connections.map(entry=>entry.label).join(', ')}).</div>}
   {!connections.isPending&&!ready.length&&<div className="mac-row-description">로그인된 모델 연결이 없습니다. <Link to="/model-connections">AI 프로바이더</Link> 앱에서 구독 로그인이나 API 키를 연결하세요.</div>}
  </>}/>;
  if(item.key==='agent.effort')return <SettingRow key={item.key} item={item} state={state} control={<EffortControl item={item} pinned={pinned} model={choice.model} state={state}/>}/>;
  if(item.key==='agent.compactAt')return <SettingRow key={item.key} item={item} state={state} control={<CompactAtControl item={item} state={state}/>}
   description="대화가 모델 컨텍스트 창의 이 비율을 넘으면 앞부분을 요약해 줄입니다. 시스템 프롬프트와 도구는 요약하지 않습니다. 대화마다 지금 압축하기는 채팅의 컨텍스트 보기에서 합니다."/>;
  if(item.key==='agent.fallbacks'&&config){
   const {fallbacks:_saved,...rest}=config,view:NativeConfig=Array.isArray(item.value)?{...rest,fallbacks:item.value as NativeFallbacks}:rest;
   return <SettingRow key={item.key} item={item} state={state} wide description="모델 요청이 일시적 오류로 실패했을 때 넘어갈 모델 순서입니다. 고르면 바로 저장됩니다."
    control={<FallbacksField config={view} groups={groups} onChange={fallbacks=>void state.save(item.key,fallbacks??'auto')}/>}/>;
  }
  if(item.key==='agent.restrictToWorkspace'&&container)return <SettingRow key={item.key} item={item} state={state} control={<span className="mac-row-value">컨테이너에서는 항상 제한됩니다</span>}/>;
  return <SettingRow key={item.key} item={item} state={state} optionLabel={optionLabels[item.key]}/>;
 };
 const tabItems=(id:AgentTabId)=>items.filter(item=>agentTabOfKey(item.key)===id);
 return <div className="chat-settings messenger-settings agent-global-settings" ref={root}>
  <p className="muted">모든 대화에 같이 적용되는 에이전트 설정입니다. 고치면 바로 저장됩니다. 한 대화에만 쓰는 모델·권한 모드는 채팅 입력창 아래 칩에서 바꿉니다.</p>
  <ul className="agent-global-links" aria-label="관련 설정">
   <li><Link to="/agent-settings/messengers">메신저 연결</Link></li>
   <li><Link to="/model-connections">AI 프로바이더</Link></li>
   <li><Link to={modelTiersPath}>모델 등급</Link></li>
   <li><Link to="/tools">도구·스킬</Link></li>
  </ul>
  <SettingsNotice notice={notice} onClose={()=>setNotice('')}/>
  <ErrorNotice error={status.error}/>
  <ErrorNotice error={catalogue.error}/>
  <MacTabs label="에이전트 설정 분류" idBase="agent-settings" value={tab} onChange={select} tabs={agentTabs.map(entry=>{const mark=changedMark(tabItems(entry.id));return {id:entry.id,label:entry.label,...mark?{mark}:{}};})}/>
  {agentTabs.map(entry=>{
   const mine=tabItems(entry.id),boxes=agentGroupsOf(entry.id,items);
   return <MacTabPanel key={entry.id} idBase="agent-settings" id={entry.id} active={entry.id===tab}>
    <SettingsTabHead summary={entry.summary} items={mine} state={state}/>
    {entry.id==='basic'&&status.isPending&&<p role="status">실행 환경을 확인하는 중…</p>}
    {entry.id==='basic'&&status.data&&<StatusStrip status={status.data}/>}
    {catalogue.isPending&&<p role="status">불러오는 중…</p>}
    {entry.id==='advanced'&&<TurnsCard turns={items.find(item=>item.key===turnKeys[0])} unlimited={items.find(item=>item.key===turnKeys[1])} state={state}/>}
    {boxes.map(box=><MacGroup key={box.title} title={box.title}>{box.items.map(row)}</MacGroup>)}
    {entry.id==='basic'&&<><VoicePanel/><VoiceCallsPanel/></>}
    {related[entry.id].length>0&&<MacGroup title="관련 화면">{related[entry.id].map(link=><MacLinkRow key={link.to} to={link.to} label={link.label} description={link.description}/>)}</MacGroup>}
   </MacTabPanel>;
  })}
 </div>;
}
