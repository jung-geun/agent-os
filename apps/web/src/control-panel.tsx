import {useEffect,useMemo,useRef,useState} from 'react';
import {Link,Outlet,useLocation,useNavigate} from 'react-router';
import {useQuery} from '@tanstack/react-query';
import {api} from './api.ts';
import {Shell} from './shell.tsx';
import {DesktopIcon} from './desktop-icons.tsx';
import {useWebDesktop} from './web-desktop-context.tsx';
import {controlPanelAreas,controlPanelCrossLinks,controlPanelGroups,controlPanelItemForPath,controlPanelItems,controlPanelSections,type ControlPanelGroup,type ControlPanelItem} from './control-panel-items.tsx';
import {MacAppIcon,MacGroup,MacHighlight,MacLinkRow,MacSearchField,MacSourceList,MacTabPanel,MacTabs,MacWindow,useMacHistory,type MacSourceGroup,type MacSourceItem,type MacTone} from './mac-app/index.ts';
import {agentosSettingsQuery} from './agentos-settings-page.tsx';
import {matchesWords,matchingTabs,settingKeyDestination,settingLabel} from './settings-tabs.ts';
import './control-panel.css';

/*
 * 설정 (app id `control-panel`, routes /agent-settings/* and /settings kept for saved windows and links): macOS System Settings.
 * The sidebar is always there — a search field, the owner's account card, the two areas as tabs (에이전트 | AgentOS,
 * control-panel-items.tsx controlPanelAreas) and the chosen area's items under its section captions, each a coloured rounded icon
 * and its name; an item of the other area that belongs here too is listed last as a link. The search field looks in both areas at
 * once and also finds the tabs of the two tabbed pages and single setting keys (settings-tabs.ts), opening the page on that tab.
 * The detail pane shows the chosen item under a toolbar with ‹ › and its title. In a narrow window and in the mobile shell it is
 * iOS Settings: the list is its own screen and an item opens full width with "‹ 설정".
 */
export const settingsTitle='설정';
const home='/agent-settings';
/** Icon colour per item (System Settings style); an item without one is grey. */
const tones:Readonly<Record<string,MacTone>>={
 'model-connections':'purple','model-tiers':'indigo','cli-accounts':'graphite',agent:'blue',execution:'orange','agentos-settings':'graphite',environment:'gray',update:'blue',plugins:'indigo','mcp-servers':'teal',
 'tools-skills':'orange','web-search':'blue',metrics:'green',messengers:'green','api-tokens':'graphite','mcp-agent':'teal',feeds:'orange',webhooks:'pink',
 'login-security':'red','security-check':'red','macos-vm':'gray','remote-vm':'teal',vault:'purple',mcp:'indigo',account:'blue','remote-access':'blue','host-tools':'graphite',
 appearance:'graphite','source-dev':'brown',
};
/** Icon per item where a more specific glyph than the registry's exists. */
const icons:Readonly<Partial<Record<string,ControlPanelItem['icon']>>>={
 'agentos-settings':'control-panel',plugins:'launcher','web-search':'search',metrics:'usage-stats',messengers:'task-console',feeds:'document',
 webhooks:'automations','remote-access':'external-agents','remote-vm':'desktop',mcp:'agent-vault','mcp-servers':'tools-skills',update:'refresh',
};
/** Setting keys and other words an item answers to in the search field, besides its name and summary. */
const keywords:Readonly<Record<string,string>>={
 'model-connections':'claude chatgpt codex anthropic openai gemini openrouter api key 구독 로그인 모델 연결 providers models.accountFirst models.windowOpen models.windowOpenHours 먼저 쓰기 우선 계정 5시간 창 미리 열기',
 'model-tiers':'agent.modelTiers agent.modelTierEfforts agent.modelEscalation agent.backgroundModel agent.subagentModels tier light standard heavy frontier haiku sonnet opus fable luna terra sol astra gemini 등급표 허용 목록 자동 선택 승계 사다리 상향 escalation effort 난이도 중요도 하위 에이전트 모델 백그라운드 소형 모델',
 'cli-accounts':'claude code codex cli 계정 다중 멀티 프로필 로그인 CLAUDE_CONFIG_DIR CODEX_HOME 작업 패널 터미널 hc',
 agent:'agent agent.enabled agent.defaultModel agent.effort agent.fast agent.compactAt agent.permissionMode agent.queueMode agent.subagentModels agent.fallbacks agent.restrictToWorkspace 기본 모델 추론 effort 빠른 모드 fast 압축 compact 권한 모드 대기열 큐 queue 하위 에이전트 서브 에이전트 모델 failover 작업 폴더 제한 음성 voice stt tts 에이전트 설정 채팅 설정',
 execution:'limits limits.maxRuns maxSandboxes cpu memory 메모리 동시 위임',
 'agentos-settings':'agentos_settings agentos 설정 turn 턴 작업 구간 agent channel browser 카탈로그 전체 키',
 environment:'env env.platform origin 데이터 루트 플랫폼',
 update:'update update.channel update.auto update.onTui upgrade.autoRelease npm 버전 릴리스 agent-update 업그레이드 업데이트 자동 업데이트 되돌리기 다운그레이드 롤백 rollback 변경 내용 릴리스 노트 승인 제안',
 plugins:'plugin plugins 개발 모드 권한',
 'tools-skills':'mcp server stdio http 도구 연결 테스트 skill 스킬 워크숍',
 'web-search':'webSearch web_search gemini perplexity openai claude brave 검색 백엔드',
 metrics:'metrics prometheus otlp 스크래핑 토큰 opentelemetry',
 messengers:'discord telegram slack 봇 페어링 채널 포럼',
 'api-tokens':'openai /v1 compat 토큰 라우터 tailnet',
 'mcp-agent':'mcp 외부 에이전트 claude code codex a2a 태스크 위임 토큰 agent:read 신뢰',
 feeds:'rss atom feed 피드 구독',
 webhooks:'hooks hooks.enabled hooks.* openclaw wake 웹훅 매핑',
 hooks:'hooks 훅 pretooluse posttooluse claude code',
 subagents:'subagents 하위 에이전트 agents 정의',
 'security-check':'cve 취약점 osv 패키지 라이브러리 github actions 워크플로 보안 검사 security vulnerability',
 'login-security':'otp passkey 패스키 2fa 2차 인증 세션 기기',
 'macos-vm':'vm 가상 컴퓨터 이미지 에이전트 컴퓨터',
 'remote-vm':'remoteVm aws gcp openstack ssh 클라우드 인프라 네트워크 토폴로지 topology 포트 케이블 라우터 서브넷',
 vault:'obsidian AGENT_OS_VAULT 색인 vault',
 mcp:'oauth notion grant 클라이언트 승인',
 account:'비밀번호 password 세션 소유자',
 'remote-access':'tailscale cloudflare publicOrigin 터널 공개 주소',
 'host-tools':'host host.fs bridge 호스트 리소스 승인',
 appearance:'theme 테마 배경화면 wallpaper 외형 화면',
};
const iconOf=(item:ControlPanelItem,size=22)=><MacAppIcon icon={icons[item.id]??item.icon} tone={tones[item.id]??'gray'} size={size}/>;
/** Items matching a search: every word must appear in the name, area, section, summary or keywords. */
export function settingsMatches(item:ControlPanelItem,query:string){
 return !query.trim()||matchesWords([item.title,item.group,item.section,item.summary,keywords[item.id]??''].join(' '),query);
}
/** The areas as tabs of the sidebar: ids for the DOM, the area's name as the label. */
const areaIds:Readonly<Record<ControlPanelGroup,string>>={에이전트:'agent',AgentOS:'agentos'};
const areaTabs=controlPanelGroups.map(group=>({id:areaIds[group],label:group}));
const areaOfId=(id:string):ControlPanelGroup=>controlPanelGroups.find(group=>areaIds[group]===id)??controlPanelGroups[0];
const crossTitle='다른 영역의 관련 항목',keyResultLimit=12;
/** A search result that is a tab or one setting key: its name over where it is. */
function resultLabel(name:string,where:string,query:string){
 return <span className="settings-result"><span className="settings-result-name"><MacHighlight text={name} query={query}/></span><span className="settings-result-where">{where}</span></span>;
}

type OwnerProfile={user:{name:string;email:string|null;username?:string|null;displayUsername?:string|null}};
function useOwnerProfile(){return useQuery({queryKey:['owner-profile'],queryFn:()=>api<OwnerProfile>('/api/owner/profile'),retry:false,refetchOnWindowFocus:false,staleTime:60_000});}
/** The account card at the top of the sidebar (System Settings' Apple Account): the owner's name, linking to 소유자 계정. */
function AccountCard({current}:{current:boolean}){
 const profile=useOwnerProfile(),user=profile.data?.user;
 const name=user?.name||'소유자',detail=user?.displayUsername||user?.username||user?.email||'AgentOS 소유자 계정';
 return <Link to={home+'/account'} className="settings-account" aria-current={current?'page':undefined} data-mac-item="account" aria-label={name+' · 소유자 계정'}>
  <span className="settings-account-avatar" aria-hidden="true"><DesktopIcon name="user" size={22}/></span>
  <span className="settings-account-text"><span className="settings-account-name">{name}</span><span className="settings-account-detail">{detail}</span></span>
 </Link>;
}

/** The owner's settings window: sidebar (search, account, items) and the chosen item's pane. */
export function ControlPanelLayout(){
 const desktop=useWebDesktop(),location=useLocation(),navigate=useNavigate(),item=controlPanelItemForPath(location.pathname),history=useMacHistory();
 const [query,setQuery]=useState('');
 // The area the sidebar lists: the open item's, until the owner looks at the other one (the pane keeps its item meanwhile).
 const [area,setArea]=useState<ControlPanelGroup>(item?.group??controlPanelGroups[0]),follow=useRef(false);
 const detail=useRef<HTMLElement>(null),shown=useRef(item?.id);
 const focusTarget=(location.state as {focus?:unknown}|null)?.focus;
 // In-window navigation: when the sidebar is hidden (narrow window, mobile) the opened pane takes focus; back on the list, the item
 // that was open does. A wide window keeps focus in the sidebar, like macOS.
 useEffect(()=>{
  if(shown.current===item?.id)return;
  shown.current=item?.id;
  const sidebar=detail.current?.parentElement?.querySelector<HTMLElement>('.mac-sidebar');
  const sidebarHidden=!sidebar||sidebar.getClientRects().length===0;
  if(item&&sidebarHidden)detail.current?.focus({preventScroll:true});
  if(!item&&typeof focusTarget==='string')sidebar?.querySelector<HTMLElement>(`[data-mac-item="${CSS.escape(focusTarget)}"]`)?.focus({preventScroll:false});
 },[item,focusTarget]);
 useEffect(()=>{if(item)setArea(item.group);},[item]);
 // A link to an item of the other area (the last group of the list) swaps the list: focus follows to that item in its own area.
 useEffect(()=>{
  if(!follow.current||!item||area!==item.group)return;
  follow.current=false;
  detail.current?.parentElement?.querySelector<HTMLElement>(`.mac-sidebar [data-mac-item="${CSS.escape(item.id)}"]`)?.focus({preventScroll:false});
 },[area,item]);
 const searching=query.trim().length>0,mark=searching&&!query.includes(' ')?query.trim():'';
 // Single setting keys are looked up only while searching (the catalogue the 고급 설정 page reads).
 const catalogue=useQuery({...agentosSettingsQuery,enabled:searching,staleTime:30_000,retry:false});
 const groups=useMemo<MacSourceGroup[]>(()=>{
  const entryOf=(entry:ControlPanelItem):MacSourceItem=>({id:entry.id,label:<MacHighlight text={entry.title} query={mark}/>,text:entry.title+(entry.component?'':' · 앱 열기'),to:entry.path,
   icon:iconOf(entry),badge:entry.component?undefined:<span aria-label="다른 앱에서 열림">↗</span>});
  if(!searching){
   const cross=controlPanelCrossLinks(area);
   return [
    ...controlPanelSections(area).map(({section,items})=>({id:section,title:section,items:items.filter(entry=>entry.id!=='account').map(entryOf)})),
    ...cross.length?[{id:'also',title:crossTitle,items:cross.map(entry=>({...entryOf(entry),id:'also:'+entry.id,label:entry.title,text:entry.title+' · '+entry.group+' 영역에 있음',badge:<span aria-label={entry.group+' 영역'}>→</span>}))}]:[],
   ];
  }
  const keys=(catalogue.data?.groups??[]).flatMap(group=>group.items).filter(entry=>matchesWords(entry.key+' '+(settingLabel(entry.key)??'')+' '+entry.description,query)).slice(0,keyResultLimit);
  return [
   ...controlPanelGroups.map(group=>({id:group,title:group,items:controlPanelItems.filter(entry=>entry.group===group&&settingsMatches(entry,query)).map(entryOf)})),
   {id:'tabs',title:'탭',items:matchingTabs(query).map(tab=>({id:tab.id,label:<MacHighlight text={tab.label} query={mark}/>,text:tab.label,to:tab.path,icon:<MacAppIcon icon="grid" tone="gray"/>}))},
   {id:'keys',title:'설정 키',items:keys.map(entry=>{const place=settingKeyDestination(entry.key,entry.group),name=settingLabel(entry.key)??entry.key;
    return {id:'key:'+entry.key,label:resultLabel(name,(name===entry.key?'':entry.key+' · ')+place.where,mark),text:entry.key+' — '+place.where,to:place.path,icon:<MacAppIcon icon="tag" tone="gray"/>};})},
  ];
 },[query,searching,mark,area,catalogue.data]);
 const results=groups.flatMap(group=>group.items);
 if(desktop?.agent)return <Shell title={settingsTitle}><p role="status">모델·실행·계정 설정은 소유자 화면에서만 관리합니다.</p></Shell>;
 const sidebar=<>
  <MacSearchField label="설정 검색" placeholder="검색" value={query} onChange={setQuery} className="settings-search"
   onKeyDown={event=>{if(event.key==='Escape'&&query){event.preventDefault();setQuery('');}else if(event.key==='Enter'&&results[0]){event.preventDefault();navigate(results[0].to!);}}}/>
  {!searching&&<AccountCard current={item?.id==='account'}/>}
  {searching&&<p className="settings-search-count" role="status">{results.length?`결과 ${results.length}개`:`"${query.trim()}"에 대한 결과 없음`}</p>}
  {searching?<MacSourceList groups={groups} selected={item?.id??null} label="검색 결과"/>:<>
   <MacTabs label="설정 영역" idBase="settings-area" className="settings-areas" value={areaIds[area]} onChange={id=>setArea(areaOfId(id))} tabs={areaTabs}/>
   {controlPanelGroups.map(group=><MacTabPanel key={group} idBase="settings-area" id={areaIds[group]} active={group===area} className="settings-area-list">
    {group===area&&<><p className="settings-area-summary">{controlPanelAreas[group].summary}</p>
     <MacSourceList groups={groups} selected={item?.id??null} onSelect={id=>{if(id.startsWith('also:'))follow.current=true;}}/></>}
   </MacTabPanel>)}
  </>}
 </>;
 const back=item&&<Link className="mac-back-link mac-compact-only" to={home} state={{focus:item.id}}><DesktopIcon name="chevron" size={16}/>{settingsTitle}</Link>;
 return <MacWindow className="settings-app" title={item?item.title:settingsTitle} windowTitle={item?item.title+' · '+settingsTitle:settingsTitle} navigation={history} leading={back}
  sidebar={sidebar} sidebarLabel="설정 항목" compact="navigate" pane={item?'content':'sidebar'} tone="grouped" contentRef={detail} contentLabel={item?item.title+' 설정':'설정 개요'}>
  <div className="settings-page agent-settings-page control-panel settings-detail" data-settings-item={item?.id}><Outlet/></div>
 </MacWindow>;
}

function ItemStatus({read}:{read:()=>string}){return <>{read()}</>;}
/**
 * /agent-settings and /settings in a wide window: an overview beside the sidebar — the account, then the two areas, each with its
 * items by section with their summary and live state (what the tiles used to show). A narrow window shows the sidebar list instead.
 */
export function ControlPanelHome(){
 const profile=useOwnerProfile(),name=profile.data?.user.name||'소유자';
 return <div className="settings-overview">
  <Link to={home+'/account'} className="settings-overview-account">
   <span className="settings-account-avatar settings-account-avatar-large" aria-hidden="true"><DesktopIcon name="user" size={34}/></span>
   <span className="settings-account-text"><span className="settings-overview-name">{name}</span><span className="settings-account-detail">소유자 계정 · 비밀번호 · 로그인 세션</span></span>
   <span className="mac-row-chevron"><DesktopIcon name="chevron" size={12}/></span>
  </Link>
  <p className="settings-overview-intro">설정은 두 영역으로 나뉩니다. <strong>에이전트</strong>는 모델·프로바이더와 에이전트의 동작·권한·도구, <strong>AgentOS</strong>는 업데이트·계정·화면·저장소·연결·자동화·실행 환경 같은 시스템 설정입니다. 왼쪽에서 영역을 고르거나 검색하세요(↑↓ 키로 이동, 검색은 두 영역과 탭·설정 키를 함께 찾습니다).</p>
  {controlPanelGroups.map(group=>{const cross=controlPanelCrossLinks(group),heading='settings-area-'+areaIds[group];return <section key={group} className="mac-pane settings-area" aria-labelledby={heading}>
   <h2 id={heading}>{group}</h2>
   <p className="settings-area-summary">{controlPanelAreas[group].summary}</p>
   {controlPanelSections(group).map(({section,items})=>{const rows=items.filter(entry=>entry.id!=='account');return rows.length>0&&<MacGroup key={section} title={section}>
    {rows.map(entry=><MacLinkRow key={entry.id} to={entry.path} icon={iconOf(entry,26)} label={entry.title+(entry.component?'':' ↗')} description={entry.summary}
     value={entry.useStatus?<ItemStatus read={entry.useStatus}/>:undefined}/>)}
   </MacGroup>;})}
   {cross.length>0&&<MacGroup title={crossTitle}>
    {cross.map(entry=><MacLinkRow key={entry.id} to={entry.path} icon={iconOf(entry,26)} label={entry.title} description={entry.group+' 영역 › '+entry.section} />)}
   </MacGroup>}
  </section>;})}
 </div>;
}
