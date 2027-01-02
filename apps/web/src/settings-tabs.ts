import {useCallback,useEffect} from 'react';
import {useLocation,useNavigate} from 'react-router';

/*
 * The tabs of the two long settings pages, as data: 설정 › 에이전트 (agent-global-settings.tsx) and 설정 › 고급 설정, the whole
 * AgentOS settings catalogue (agentos-settings-page.tsx). The pages draw them, and the settings sidebar's search (control-panel.tsx)
 * finds a tab or a setting key through the same tables and opens the page on that tab.
 *
 * A tab is addressed by the URL fragment inside the settings window: `/agent-settings/agent#model`. A fragment that is a setting key
 * (`#agent.fast`) opens the tab holding that key and points at its row. Fragments are never stored: a saved window and the shared
 * desktop keep the plain route (packages/contracts/src/shared-desktop.ts drops fragments), so a reopened window starts on the first tab.
 */
export const agentSettingsPath='/agent-settings/agent';
export const catalogueSettingsPath='/agent-settings/agentos-settings';
export const modelTiersPath='/agent-settings/model-tiers';

export interface SettingsTab<T extends string=string>{id:T;label:string;/** One line under the tab strip: what the tab holds. */summary:string;/** More words the sidebar search matches. */words:string}

/** 설정 › 에이전트. */
export const agentTabs=[
 {id:'basic',label:'기본',summary:'에이전트 켜기, 기본 모델, 답변과 대화 방식, 음성.',words:'켜기 끄기 프로바이더 기본 모델 실행 환경 응답 스타일 대기열 큐 queue 질문 추천 음성 voice stt tts 음성 통화 discord realtime 동의'},
 {id:'model',label:'모델·추론',summary:'추론 강도와 빠른 모드, 하위 에이전트와 검토 모델. 등급별 자동 선택 모델은 모델 등급 화면에서 고릅니다.',words:'추론 강도 effort 빠른 모드 fast 하위 에이전트 서브 에이전트 모델 advisor 검토 등급 tier'},
 {id:'failover',label:'장애 대비',summary:'모델 요청이 실패하거나 계정 한도가 닳았을 때 어떻게 이어 갈지.',words:'장애 전환 failover fallback 재시도 한도 초기화권 reset pass 계정 분산'},
 {id:'safety',label:'권한·안전',summary:'도구 실행 권한 모드, 작업 폴더 제한, 명령 격리, 확인 카드와 비밀 가림.',words:'권한 모드 permission 작업 폴더 제한 샌드박스 sandbox 격리 확인 카드 비밀 가림 redact 공유 링크'},
 {id:'context',label:'컨텍스트·압축',summary:'대화가 길어졌을 때의 자동 압축, 도구 출력 크기, 프롬프트에 넣는 지침.',words:'컨텍스트 context 압축 compact 요약 도구 출력 지침 instructions AGENTS.md'},
 {id:'tools',label:'도구',summary:'에이전트가 받는 도구 묶음과 에이전트 터미널. 도구·스킬·MCP 서버는 도구·스킬 앱에서 관리합니다.',words:'도구 tools 프로필 profile 허용 거부 allow deny 터미널 terminal mcp 스킬 skill'},
 {id:'advanced',label:'고급',summary:'작업 구간(턴 제한), 에이전트 수 한도, 백그라운드 실행처럼 자주 바꾸지 않는 설정.',words:'턴 제한 turns 체크포인트 한도 limits 백그라운드 목표 goal 예산'},
] as const satisfies readonly SettingsTab[];
export type AgentTabId=typeof agentTabs[number]['id'];

/** Catalogue keys the 모델 등급 table (model-tier-settings.tsx) edits: 설정 › 에이전트 links to that screen instead of repeating them. */
export const agentTierKeys=['agent.modelTiers','agent.modelTierEfforts','agent.modelEscalation','agent.backgroundModel'] as const;
/**
 * 설정 › 에이전트 as a table: each tab's group boxes and the keys in them, in display order. A key the table does not name yet (a new
 * setting) goes under 고급 › 그 밖의 설정 (`terminal.*` under 도구 › 에이전트 터미널), so nothing the catalogue offers is missing.
 */
export const agentLayout:readonly {tab:AgentTabId;title:string;keys:readonly string[]}[]=[
 {tab:'basic',title:'에이전트',keys:['agent.enabled','agent.defaultModel']},
 {tab:'basic',title:'답변과 대화',keys:['agent.outputStyle','agent.queueMode','agent.maxQueuedPerSession','agent.suggestions','agent.interimMessages','agent.chatAnswersQuestions','agent.askWaitMinutes','agent.channelMirror']},
 {tab:'model',title:'추론',keys:['agent.effort','agent.fast']},
 {tab:'model',title:'하위 에이전트와 검토',keys:['agent.modelRoles','agent.subagentModels','agent.advisor']},
 {tab:'failover',title:'모델 전환',keys:['agent.fallbacks']},
 {tab:'failover',title:'한도 초기화권',keys:['agent.resetPassMode','agent.resetPassExpiryMinutes','agent.resetPassExpiryHours','agent.resetPassAccounts']},
 {tab:'safety',title:'권한',keys:['agent.permissionMode','agent.restrictToWorkspace','agent.paneConfirm','agent.messageConfirm','agent.messageTargets']},
 {tab:'safety',title:'명령 격리',keys:['agent.execSandbox','agent.execSandboxImage','agent.execSandboxNetwork']},
 {tab:'safety',title:'비밀과 공유',keys:['agent.redactLlm','agent.shareLinks']},
 {tab:'context',title:'대화 압축',keys:['agent.compactAt','agent.compactKeepTurns','agent.compactFormat','agent.compactRetryOnOverflow']},
 {tab:'context',title:'도구 출력과 지침',keys:['agent.toolOutputLimitKb','agent.instructionFiles','agent.userInstructions']},
 {tab:'tools',title:'도구 묶음',keys:['agent.toolProfile','agent.toolsAllow','agent.toolsDeny','agent.eagerTools']},
 {tab:'tools',title:'에이전트 터미널',keys:['terminal.agents','terminal.viewer','terminal.autoOpen']},
 {tab:'advanced',title:'에이전트 수와 백그라운드',keys:['agent.limits','agent.detachedChildren','agent.foregroundBudgetSeconds','agent.blockingGuard']},
 {tab:'advanced',title:'목표 실행',keys:['agent.goal']},
];
/** The group of 고급 that holds keys the table does not name, and the one of 도구 for unnamed `terminal.*` keys. */
export const agentOtherGroup='그 밖의 설정',agentTerminalGroup='에이전트 터미널';
/** The turn limit keys: one card on the 고급 tab (TurnsCard), not two plain rows. */
export const turnKeys=['turns.turns','turns.unlimited','turns.keepGoing'] as const;
const agentKeyPlace:ReadonlyMap<string,{tab:AgentTabId;title:string}>=new Map(agentLayout.flatMap(group=>group.keys.map(key=>[key,{tab:group.tab,title:group.title}] as const)));

/** A setting's name in words, for the rows of 설정 › 에이전트 (the key stays beside it); a key without one shows as the key. */
export const settingLabels:Readonly<Record<string,string>>={
 'agent.enabled':'에이전트 켜기','agent.defaultModel':'기본 모델','agent.outputStyle':'답변 스타일','agent.queueMode':'작업 중에 보낸 메시지','agent.maxQueuedPerSession':'대화당 대기 메시지 수',
 'agent.suggestions':'다음 요청 추천','agent.interimMessages':'중간 응답 남기기','agent.chatAnswersQuestions':'채팅으로 질문에 답하기','agent.askWaitMinutes':'질문 답 대기 시간(분)','agent.channelMirror':'메신저 채널로 함께 보내기',
 'agent.effort':'추론 강도','agent.fast':'빠른 모드','agent.modelRoles':'모델 역할(계획 모드 등)','agent.subagentModels':'하위 에이전트 모델','agent.advisor':'매 턴 검토(advisor)',
 'agent.fallbacks':'장애 시 모델 전환','agent.resetPassMode':'한도 초기화권 사용 방식','agent.resetPassExpiryMinutes':'초기화권 만료 임박 기준(분)','agent.resetPassExpiryHours':'만료 임박 기준(시간, 옛 호환)','agent.resetPassAccounts':'계정별 초기화권 방식',
 'agent.permissionMode':'기본 권한 모드','agent.restrictToWorkspace':'작업 폴더로 제한','agent.paneConfirm':'다른 대화에 지시할 때 확인','agent.messageConfirm':'메시지 보내기 전 확인','agent.messageTargets':'메시지를 보낼 수 있는 곳',
 'agent.execSandbox':'명령 실행 격리','agent.execSandboxImage':'격리 컨테이너 이미지','agent.execSandboxNetwork':'격리 네트워크','agent.redactLlm':'모델에 보낼 때 비밀값 가리기','agent.shareLinks':'대화 공유 링크',
 'agent.compactAt':'자동 압축 기준','agent.compactKeepTurns':'압축 때 남길 최근 턴 수','agent.compactFormat':'압축 요약 형식','agent.compactRetryOnOverflow':'컨텍스트 초과 때 압축 후 재시도',
 'agent.toolOutputLimitKb':'도구 출력 크기 한도(KB)','agent.instructionFiles':'프로젝트 지침 파일','agent.userInstructions':'소유자 지침',
 'agent.toolProfile':'도구 프로필','agent.toolsAllow':'더 켤 도구','agent.toolsDeny':'끌 도구','agent.eagerTools':'처음부터 넣을 선택 도구',
 'terminal.agents':'터미널을 쓰는 에이전트','terminal.viewer':'터미널 창 앱','terminal.autoOpen':'터미널 창 자동으로 띄우기',
 'agent.limits':'에이전트 수 한도','agent.detachedChildren':'응답이 끝난 뒤에도 하위 작업 계속','agent.foregroundBudgetSeconds':'전경 예산(초)','agent.blockingGuard':'지연·폴링 명령 막기','agent.goal':'목표 실행(/goal)',
 'turns.turns':'계속할지 묻기 전 모델 호출 수','turns.unlimited':'턴 제한 없음','turns.keepGoing':'다음 태스크 스스로 찾기',
};
export const settingLabel=(key:string):string|null=>settingLabels[key]??null;

/** Whether 설정 › 에이전트 shows this catalogue key: the agent's own keys, the agent terminal and the turn limit, not the 모델 등급 keys. */
export function onAgentPage(key:string):boolean{
 return /^(agent|terminal|turns)\./.test(key)&&!(agentTierKeys as readonly string[]).includes(key);
}
/** Where on 설정 › 에이전트 a key is: its tab and the group box in it, or null for a key of another page. */
export function agentPlaceOfKey(key:string):{tab:AgentTabId;title:string}|null{
 if(!onAgentPage(key))return null;
 return agentKeyPlace.get(key)??(key.startsWith('terminal.')?{tab:'tools',title:agentTerminalGroup}:key.startsWith('turns.')?{tab:'advanced',title:'작업 구간(턴 제한)'}:{tab:'advanced',title:agentOtherGroup});
}
export const agentTabOfKey=(key:string):AgentTabId|null=>agentPlaceOfKey(key)?.tab??null;
/** One tab's group boxes with the keys that exist, in table order; unnamed keys of the tab last (their group named by agentPlaceOfKey). */
export function agentGroupsOf<T extends {key:string}>(tab:AgentTabId,items:readonly T[]):{title:string;items:T[]}[]{
 const mine=items.filter(item=>agentTabOfKey(item.key)===tab&&!(turnKeys as readonly string[]).includes(item.key)),groups:{title:string;items:T[]}[]=[];
 for(const group of agentLayout.filter(entry=>entry.tab===tab))groups.push({title:group.title,items:group.keys.flatMap(key=>mine.filter(item=>item.key===key))});
 for(const item of mine.filter(entry=>!agentKeyPlace.has(entry.key))){
  const title=agentPlaceOfKey(item.key)!.title;
  let target=groups.find(group=>group.title===title);
  if(!target){target={title,items:[]};groups.push(target);}
  target.items.push(item);
 }
 return groups.filter(group=>group.items.length>0);
}

/** 설정 › 고급 설정: the catalogue's groups gathered into a few tabs. A group no tab names (a new one) is under 기타. */
export const catalogueTabs=[
 {id:'agent',label:'에이전트',summary:'작업 구간(턴 제한)과 에이전트 동작. 자주 쓰는 것은 설정 › 에이전트에 탭으로 나뉘어 있습니다.',words:'agent turns 턴 모델 계정 분산 음성 브라우저 도구',groups:['작업 구간(체크포인트)','에이전트','모델 계정 분산','음성','브라우저','컴퓨터 사용','도구','CLI 에이전트','스킬 워크숍','프로젝트·오케스트레이터']},
 {id:'messengers',label:'메신저',summary:'Discord·Telegram·Slack·Google Chat 봇의 켜기, 허용 사용자와 채널.',words:'discord telegram slack google chat googlechat 구글 챗 봇 채널',groups:['Discord','Telegram','Slack']},
 {id:'security',label:'보안',summary:'허용 목록 밖 사람(guest), 신뢰할 수 없는 내용, 호스트 승인 정책.',words:'safety guest 안전 호스트 host 승인',groups:['안전(guest·인젝션·유출)','호스트']},
 {id:'automation',label:'자동화',summary:'자동화 켜기·끄기, 웹훅, 정리와 기억 정리, 활동 기록.',words:'automation hooks 웹훅 housekeeping dream 활동',groups:['자동화','웹훅','정리','기억 정리','활동']},
 {id:'network',label:'연결',summary:'원격 접속 주소, 원격 VM, 웹 검색 백엔드.',words:'remote 원격 vm 웹 검색 web search',groups:['원격 접속','원격 VM','웹 검색']},
 {id:'system',label:'시스템',summary:'업데이트, 실행 한도와 환경, 관측성, Agent Vault, 디스크, AgentOS 다시 시작.',words:'update upgrade limits env metrics 관측성 vault 디스크 재시작 restart',groups:['업그레이드','실행 한도','실행 환경','관측성','Agent Vault','디스크 탐색기','플러그인']},
 {id:'other',label:'기타',summary:'위 탭에 속하지 않는 설정.',words:'',groups:[]},
 {id:'secrets',label:'비밀 값',summary:'값은 표시하지 않고 여기서 바꿀 수도 없습니다. 설정 여부만 보입니다.',words:'secret token 토큰 비밀번호 api key',groups:[]},
] as const satisfies readonly (SettingsTab&{groups:readonly string[]})[];
export type CatalogueTabId=typeof catalogueTabs[number]['id'];
const catalogueKeyPrefix:readonly (readonly [RegExp,CatalogueTabId])[]=[
 [/^(agent|turns|terminal|models|voice|browser|computer|tools|cliAgents|workshop|projects|orchestrator)\./,'agent'],[/^(discord|telegram|slack)\./,'messengers'],[/^(safety|host)\./,'security'],
 [/^(automation|hooks|housekeeping|dream|activity)\./,'automation'],[/^(remote|remoteVm|web)\./,'network'],[/^(update|upgrade|limits|env|metrics|agentVault|disk|plugin|plugins)\./,'system'],
];
/** The catalogue tab of a setting: by its group's name, else by its key's prefix, else 기타. */
export function catalogueTabOf(group:string,key:string):CatalogueTabId{
 return catalogueTabs.find(tab=>(tab.groups as readonly string[]).includes(group))?.id??catalogueKeyPrefix.find(([pattern])=>pattern.test(key))?.[1]??'other';
}

/** Where a setting key is edited: the page (with the key as the fragment, so its tab opens and its row is pointed at) and that place in words. */
export function settingKeyDestination(key:string,group:string):{path:string;where:string}{
 if((agentTierKeys as readonly string[]).includes(key))return {path:modelTiersPath,where:'모델 등급'};
 const agentTab=agentTabOfKey(key);
 if(agentTab)return {path:agentSettingsPath+'#'+encodeURIComponent(key),where:'에이전트 › '+agentTabs.find(tab=>tab.id===agentTab)!.label};
 return {path:catalogueSettingsPath+'#'+encodeURIComponent(key),where:'고급 설정 › '+catalogueTabs.find(tab=>tab.id===catalogueTabOf(group,key))!.label};
}
/** Every word of a search in a text (the sidebar search and the pages' own search fields match the same way). */
export function matchesWords(haystack:string,query:string):boolean{
 const words=query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean),text=haystack.toLocaleLowerCase();
 return words.every(word=>text.includes(word));
}
/** The tabs of the two pages a search matches (by label, summary and words), as destinations. */
export function matchingTabs(query:string):{id:string;label:string;path:string}[]{
 if(!query.trim())return [];
 return [
  ...agentTabs.filter(tab=>matchesWords(tab.label+' '+tab.summary+' '+tab.words,query)).map(tab=>({id:'tab:agent:'+tab.id,label:'에이전트 › '+tab.label,path:agentSettingsPath+'#'+tab.id})),
  ...catalogueTabs.filter(tab=>tab.id!=='other'&&matchesWords(tab.label+' '+tab.summary+' '+tab.words+' '+tab.groups.join(' '),query)).map(tab=>({id:'tab:catalogue:'+tab.id,label:'고급 설정 › '+tab.label,path:catalogueSettingsPath+'#'+tab.id})),
 ];
}

const decode=(hash:string)=>{try{return decodeURIComponent(hash.replace(/^#/,''));}catch{return '';}};
/**
 * The tab a settings page shows, from the fragment of the window's own location: a tab id, or a setting key (`tabOfKey` says which tab
 * holds it; `key` is then that key so the page can point at its row). Without a fragment it is the first tab. Choosing a tab replaces
 * the entry (‹ › move between settings items, not tabs) and saves nothing. When the browser's address bar shows this same route (the
 * settings window is the active one) the fragment is mirrored there, so a reload or a pasted link opens the same tab.
 */
export function useHashTab<T extends string>(tabs:readonly T[],tabOfKey?:(key:string)=>T|null):{tab:T;key:string|null;select:(tab:T)=>void}{
 const location=useLocation(),navigate=useNavigate();
 const raw=decode(location.hash);
 const named=(tabs as readonly string[]).includes(raw)?raw as T:null,held=named||!raw?null:tabOfKey?.(raw)??null;
 const tab=named??(held&&tabs.includes(held)?held:null)??tabs[0]!;
 const go=useCallback((hash:string)=>{
  void navigate({pathname:location.pathname,search:location.search,hash},{replace:true,state:location.state});
  try{if(window.location.pathname===location.pathname)window.history.replaceState(window.history.state,'',location.pathname+location.search+hash);}catch{/* the address bar is a convenience */}
 },[navigate,location.pathname,location.search,location.state]);
 // A link typed or pasted into the address bar: the desktop opens the window on the plain route, the fragment is taken from the bar once.
 useEffect(()=>{
  if(location.hash||typeof window==='undefined'||window.location.pathname!==location.pathname||!window.location.hash)return;
  go(window.location.hash);
  // Once per mount of the page.
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[]);
 return {tab,key:held?raw:null,select:useCallback((next:T)=>go('#'+next),[go])};
}

/** Scrolls a setting's row into view and marks it for a moment (the row a search result or a `#key` link asked for). */
export function useKeyFocus(root:{current:HTMLElement|null},key:string|null,ready:boolean){
 useEffect(()=>{
  if(!key||!ready)return;
  const row=root.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  if(!row)return;
  row.scrollIntoView({block:'center'});
  row.setAttribute('data-pointed','');
  const timer=window.setTimeout(()=>row.removeAttribute('data-pointed'),2400);
  return ()=>{window.clearTimeout(timer);row.removeAttribute('data-pointed');};
 },[root,key,ready]);
}
