import {ClusterSettings} from './cluster-settings.tsx';
import {CollaborationSettings} from './collaboration-settings.tsx';
import type {ComponentType} from 'react';
import {AgentOSSettingsPage} from './agentos-settings-page.tsx';
import {useQuery} from '@tanstack/react-query';
import {api} from './api.ts';
import type {DesktopIconName} from './web-desktop-apps.ts';
import {AgentExecutionSettings} from './agent-settings.tsx';
import {EnvironmentSettings,KnowledgeMcpSettings,VaultSettings,clientGrantsQuery,settingsQuery,vaultStatusQuery} from './settings.tsx';
import {OwnerAccountSettings} from './owner-account.tsx';
import {HostSettings} from './approvals.tsx';
import {AppearanceSettings,useAppearanceStatus} from './web-desktop-appearance.tsx';
import {Link} from 'react-router';
import {MacEmptyState} from './mac-app/index.ts';
import {SourceDevSettings} from './source-dev.tsx';
import {useMcpServersStatus} from './mcp-servers.tsx';
import {RemoteAccessSettings,remoteAccessQuery} from './remote-access.tsx';
import {WebSearchSettings,webSearchQuery} from './web-search-settings.tsx';
import {MetricsSettings} from './metrics-settings.tsx';
import {RemoteVmSettings,ResourceLedger} from './remote-vm.tsx';
import {SshConnections,sshConnectionsQuery} from './ssh-connections.tsx';
import {CliAccounts,cliAccountsQuery} from './cli-accounts.tsx';
import {GitSourcesSettings,gitSourcesQuery} from './git-sources.tsx';
import {LoginSecuritySettings} from './login-security.tsx';
import {SecurityCheckSettings,securityQuery} from './security-check.tsx';
import {ApiTokensSettings} from './api-tokens.tsx';
import {McpAgentSettings} from './mcp-agent-settings.tsx';
import {HousekeepingSettings} from './housekeeping-settings.tsx';
import {HooksSettings} from './webhooks-settings.tsx';
import {MessengerSettings} from './messenger-settings.tsx';
import {PluginsPanel,pluginStateLabels} from './plugins-panel.tsx';
import {PluginAppView,pluginListQuery} from './plugin-apps.tsx';
import type {PluginListResponse} from '@agent-os/contracts/plugin';
import {ToolPermissionsSettings} from './tool-permissions-settings.tsx';
import {AutoModeSettingsPage} from './auto-mode-settings.tsx';
import {LifecycleHooksSettings} from './hooks-settings.tsx';
import {AgentDefinitionsSettings} from './agent-definitions-settings.tsx';
import {AgentGlobalSettings} from './agent-global-settings.tsx';
import {ModelTierSettings} from './model-tier-settings.tsx';
import {ModelArenaSettings} from './model-arena-settings.tsx';
import {NativeStatus} from '@agent-os/contracts/native-agent';

/**
 * The two areas of 설정 (owner, 2026-12-20: "에이전트 설정(모델 및 프로바이더 설정)과 agent os 내부 설정을 분리"): 에이전트 is what the agent
 * thinks with and may do (providers, model tiers, the agent's own settings, tools); AgentOS is the system around it (updates, account
 * and security, appearance, storage, connections, automation, where it runs, diagnostics). An item's `group` is its area and its
 * `section` the caption it sits under there. An item people may look for in the other area too names it in `alsoIn`: it is listed
 * there once more as a link, under "다른 영역의 관련 항목".
 */
export const controlPanelGroups=['에이전트','AgentOS'] as const;
export type ControlPanelGroup=typeof controlPanelGroups[number];
export const controlPanelAreas:Readonly<Record<ControlPanelGroup,{summary:string;sections:readonly string[]}>>={
 에이전트:{summary:'모델과 프로바이더, 에이전트의 기본 동작·권한, 도구.',sections:['모델','에이전트','도구']},
 AgentOS:{summary:'업데이트, 계정·보안, 화면, 저장소, 연결, 자동화, 실행 환경, 진단.',sections:['시스템','계정·보안','표시','저장소·지식','연결','자동화','실행 환경','진단']},
};
/** Live status reads an existing query; pending or failed reads say so instead of showing a zero. */
type LiveStatus=()=>string;
export interface ControlPanelItem{
 id:string;title:string;icon:DesktopIconName;group:ControlPanelGroup;/** The caption inside its area (controlPanelAreas[group].sections). */section:string;summary:string;
 /** The other area, when the item is cross-listed there as a link. */
 alsoIn?:ControlPanelGroup;
 /** Detail route inside the control-panel window, or another app's route when component is absent. */
 path:string;component?:ComponentType;useStatus?:LiveStatus;
}
export type ControlPanelDetail=ControlPanelItem&{component:ComponentType};

function status<T>(query:{isPending:boolean;error:unknown;data:T|undefined},format:(data:T)=>string){return query.isPending?'상태 확인 중…':query.error||query.data===undefined?'상태 확인 실패':format(query.data);}
const useLimits:LiveStatus=()=>status(useQuery(settingsQuery),data=>`동시 run ${data.limits.maxRuns} · sandbox ${data.limits.maxSandboxes}`);
const useEnvironment:LiveStatus=()=>status(useQuery(settingsQuery),data=>`${data.platform}/${data.arch}`);
const useVault:LiveStatus=()=>status(useQuery(vaultStatusQuery),data=>`vault ${data.vault?.state??'미등록'}`);
const useClientGrants:LiveStatus=()=>status(useQuery(clientGrantsQuery),data=>`활성 승인 ${data.grants.filter(grant=>grant.state!=='revoked').length}개`);
const useHostResources:LiveStatus=()=>status(useQuery<{items:{revoked_at:string|null}[]}>({queryKey:['host-resources'],queryFn:()=>api<{items:{revoked_at:string|null}[]}>('/api/host/resources')}),data=>`등록 리소스 ${data.items.filter(item=>item.revoked_at===null).length}개`);
const useRemoteAccess:LiveStatus=()=>status(useQuery(remoteAccessQuery),data=>data.tailscale.serve?.mapped?'Tailscale Serve 연결됨':data.cloudflare.tunnels.length?'Cloudflare 터널 실행 중':data.publicOrigin.stored?'공개 주소 '+new URL(data.publicOrigin.stored).host:'원격 접속 없음');
const useWebSearch:LiveStatus=()=>status(useQuery(webSearchQuery),data=>data.provider==='auto'?'자동 · 링크 '+(data.backend??'사용 가능한 엔진 없음')+(data.answer.using?' · 답변 '+data.answer.using:''):data.provider);
/** The agent-update plugin's panel (plugins/agent-update): check, choose a version, go back; source installs also decide upgrade proposals here. */
function FeedsSettings(){return <PluginAppView appId="plugin.feeds"/>;}
function AgentUpdateSettings(){return <PluginAppView appId="plugin.agent-update"/>;}
const useUpdate:LiveStatus=()=>status<PluginListResponse>(useQuery(pluginListQuery()),data=>{const item=data.items.find(entry=>entry.id==='agent-update');return !item?'플러그인 없음':item.state==='blocked'?'npm 설치 전용':item.enabled?pluginStateLabels[item.state]:'꺼짐';});
/** 설정 › 에이전트: on or off, the default model, or what blocks it (the same status read the agent chat uses). */
/** 설정 › SSH 연결: how many connections agents may use. */
const useDevHosts:LiveStatus=()=>status(useQuery(sshConnectionsQuery),data=>{const on=data.items.filter(item=>item.enabled).length;return on?'켜짐 '+on+'개':'켜진 연결 없음';});
/** 설정 › CLI 계정: how many accounts are switched on. */
const useCliAccounts:LiveStatus=()=>status(useQuery(cliAccountsQuery),data=>{const on=data.accounts.filter(item=>item.active).length;return on?'켜짐 '+on+'개':data.accounts.length?'켜진 계정 없음':'등록 없음';});
/** 설정 › 보안 점검: open findings of every picked folder. */
const useSecurity:LiveStatus=()=>status(useQuery(securityQuery),data=>data.items.length?'열린 항목 '+data.items.reduce((sum,item)=>sum+item.openTotal,0)+'개':'대상 없음');
/** 설정 › Git 소스: how many registered hosts agents' git can use. */
const useGitSources:LiveStatus=()=>status(useQuery(gitSourcesQuery),data=>{const on=data.items.filter(item=>item.usable).length;return on?on+'곳 사용 가능':data.items.length?'준비 안 됨':'등록 없음';});
const useAgent:LiveStatus=()=>status<NativeStatus>(useQuery({queryKey:['native-agent','status',null],queryFn:async()=>NativeStatus.parse(await api('/api/native-agent')),retry:false,refetchOnWindowFocus:false}),data=>!data.config.enabled?'꺼짐':data.blocker?'설정 필요':data.config.model??'모델 선택 안 됨');

/** The single control-panel registry: a new setting is one entry here. Order is display order within each section of an area. */
export const controlPanelItems:readonly ControlPanelItem[]=[
 {id:'model-connections',title:'AI 프로바이더',icon:'provider',group:'에이전트',section:'모델',summary:'AI 프로바이더 앱에서 구독 로그인·API 키 연결, 계정과 남은 한도 확인',path:'/model-connections'},
 {id:'model-tiers',title:'모델 등급',icon:'gauge',group:'에이전트',section:'모델',summary:'등급(light·standard·heavy·frontier) × 프로바이더 표로 자동 선택 모델 고르기 · 시작 effort · 점진 상향 사다리 · 난이도·중요도별 시작 등급 · 지금 선택되는 모델과 제외된 모델',path:'/agent-settings/model-tiers',component:ModelTierSettings},
 {id:'model-arena',title:'작업별 모델 표',icon:'gauge',group:'에이전트',section:'모델',summary:'Arena 자료로 만든 작업별 후보 · 승인 · 실행 비교. 지금은 기록만 합니다.',path:'/agent-settings/model-arena',component:ModelArenaSettings},
 {id:'cli-accounts',title:'CLI 계정',icon:'terminal',group:'에이전트',section:'모델',summary:'Claude Code·Codex CLI를 계정별 프로필로 분리 · 별칭 등록 · 내 터미널 로그인 안내 · 계정을 골라 작업 시작·중지',path:'/agent-settings/cli-accounts',component:CliAccounts,useStatus:useCliAccounts},
 {id:'agent',title:'에이전트',icon:'agents',group:'에이전트',section:'에이전트',summary:'탭: 기본 · 모델·추론 · 장애 대비 · 권한·안전 · 컨텍스트·압축 · 도구 · 고급 — 켜기·기본 모델·추론 강도·모델 전환 순서·작업 폴더 제한 · 빠른 모드·자동 압축 · 권한 모드·대기열 기본값·하위 에이전트 모델 · 음성 · 실행 환경 상태',path:'/agent-settings/agent',component:AgentGlobalSettings,useStatus:useAgent},
 {id:'subagents',title:'서브 에이전트 정의',icon:'wrench',group:'에이전트',section:'에이전트',summary:'서브 에이전트 정의(Claude Code agents 형식) · 지시문·도구 제한·모델 · 프로젝트 정의 승인 (실행 중인 서브 에이전트는 서브 에이전트 앱)',path:'/agent-settings/subagents',component:AgentDefinitionsSettings},
 {id:'execution',title:'서브 실행 한도',icon:'gauge',group:'에이전트',section:'에이전트',alsoIn:'AgentOS',summary:'동시 실행 · sandbox · CPU · 메모리 · 위임 한도',path:'/agent-settings/execution',component:AgentExecutionSettings,useStatus:useLimits},
 {id:'tools-skills',title:'도구·스킬·MCP 서버',icon:'tools-skills',group:'에이전트',section:'도구',summary:'도구·스킬 앱에서 MCP 서버 연결·테스트, 스킬 작성·가져오기, 에이전트 도구 켜기·끄기',path:'/tools',useStatus:useMcpServersStatus},
 {id:'tool-permissions',title:'도구 허용 규칙',icon:'wrench',group:'에이전트',section:'도구',summary:'확인 카드의 항상 허용·거절 규칙 · 범위·사용 횟수 · 검색·편집·삭제 · 신뢰 사이트',path:'/agent-settings/tool-permissions',component:ToolPermissionsSettings},
 {id:'auto-mode',title:'자동 모드 분류기',icon:'gauge',group:'에이전트',section:'도구',summary:'자동 모드의 확인 카드 일부와 전체 권한의 위험 호출을 작은 모델이 판단 (기본 꺼짐) · 환경·허용·차단 목록 · 최근 차단 승인',path:'/agent-settings/auto-mode',component:AutoModeSettingsPage},
 {id:'web-search',title:'웹 검색',icon:'link',group:'에이전트',section:'도구',summary:'검색 백엔드 선택 · 답변형(Gemini·Perplexity·OpenAI·Claude) · API 키 · 테스트 검색',path:'/agent-settings/web-search',component:WebSearchSettings,useStatus:useWebSearch},
 {id:'update',title:'업데이트',icon:'refresh',group:'AgentOS',section:'시스템',summary:'새 버전 확인 · 변경 내용 · 골라서 적용 · 이전 버전으로 되돌리기 · 자동 업데이트 · 소스 설치의 업그레이드 제안 승인·기록',path:'/agent-settings/update',component:AgentUpdateSettings,useStatus:useUpdate},
 {id:'plugins',title:'플러그인',icon:'wrench',group:'AgentOS',section:'시스템',summary:'내장 플러그인 앱 목록 · 켜기·끄기 · 권한 · 개발 모드',path:'/agent-settings/plugins',component:PluginsPanel},
 {id:'agentos-settings',title:'고급 설정',icon:'gauge',group:'AgentOS',section:'시스템',alsoIn:'에이전트',summary:'모든 설정 키를 분류 탭(에이전트·메신저·보안·자동화·연결·시스템)으로 나눠 검색·편집(턴 제한 포함) · 기본값에서 바뀐 값 표시·기본값으로 · AgentOS 다시 시작 · 전용 화면이 있는 항목은 그 화면을 권장',path:'/agent-settings/agentos-settings',component:AgentOSSettingsPage},
 {id:'account',title:'소유자 계정',icon:'user',group:'AgentOS',section:'계정·보안',summary:'로그인 비밀번호 변경 · 다른 세션 종료',path:'/agent-settings/account',component:OwnerAccountSettings},
 {id:'cluster-stage1',title:'클러스터',icon:'user',group:'AgentOS',section:'계정·보안',summary:'실험적 노드 연결 · 로컬 임대 상태',path:'/agent-settings/cluster',component:ClusterSettings},
 {id:'collaboration-members',title:'멤버',icon:'user',group:'AgentOS',section:'계정·보안',summary:'멤버 초대 · 계정 비활성화',path:'/agent-settings/members',component:CollaborationSettings},
 {id:'login-security',title:'로그인 보안',icon:'user',group:'AgentOS',section:'계정·보안',summary:'2차 인증(OTP·패스키) · 패스키 전용 · 로그인 토큰 · 신뢰 기기·세션',path:'/agent-settings/login-security',component:LoginSecuritySettings},
 {id:'security-check',title:'보안 점검',icon:'lock',group:'AgentOS',section:'계정·보안',summary:'내 코드의 알려진 취약 패키지 · GitHub Actions 위험 설정 · 새로 생긴 문제만 보기',path:'/agent-settings/security-check',component:SecurityCheckSettings,useStatus:useSecurity},
 {id:'api-tokens',title:'API 토큰',icon:'link',group:'AgentOS',section:'계정·보안',summary:'OpenAI 호환 API(/v1) · 범위 지정 토큰 발급·폐기 · 접속 허용 범위',path:'/agent-settings/api-tokens',component:ApiTokensSettings},
 {id:'mcp-agent',title:'외부 에이전트 연결',icon:'link',group:'AgentOS',section:'계정·보안',summary:'다른 에이전트가 MCP나 A2A로 작업을 맡기기 · 연결마다 스위치·접속 범위·토큰·연결 시험',path:'/agent-settings/mcp-agent',component:McpAgentSettings},
 {id:'host-tools',title:'macOS 호스트 도구',icon:'wrench',group:'AgentOS',section:'계정·보안',summary:'호스트 도구·리소스 등록과 사전 허용',path:'/agent-settings/host-tools',component:HostSettings,useStatus:useHostResources},
 {id:'appearance',title:'외형',icon:'appearance',group:'AgentOS',section:'표시',summary:'테마(라이트·다크)와 공유 데스크톱 배경화면',path:'/appearance',component:AppearanceSettings,useStatus:useAppearanceStatus},
 {id:'vault',title:'Obsidian vault',icon:'vault',group:'AgentOS',section:'저장소·지식',summary:'vault 등록·색인 상태 · 관리 폴더 소유',path:'/agent-settings/vault',component:VaultSettings,useStatus:useVault},
 {id:'mcp',title:'외부 지식 MCP',icon:'link',group:'AgentOS',section:'저장소·지식',summary:'MCP 주소와 외부 클라이언트 경로·권한 승인',path:'/agent-settings/mcp',component:KnowledgeMcpSettings,useStatus:useClientGrants},
 {id:'remote-access',title:'원격 접속',icon:'link',group:'AgentOS',section:'연결',summary:'Tailscale·Cloudflare로 밖에서 콘솔 열기 · 공개 주소 · 원격 세션',path:'/agent-settings/remote-access',component:RemoteAccessSettings,useStatus:useRemoteAccess},
 {id:'messengers',title:'메신저 연결',icon:'link',group:'AgentOS',section:'연결',alsoIn:'에이전트',summary:'Discord·Telegram·Slack·Google Chat 봇 연결 · 허용 사용자·관리자 · 서버 채널·포럼 · 페어링 요청',path:'/agent-settings/messengers',component:MessengerSettings},
 {id:'webhooks',title:'OpenClaw 웹훅',icon:'link',group:'AgentOS',section:'연결',summary:'OpenClaw 호환 웹훅(/hooks/wake · /hooks/agent · 매핑) · 토큰 · 접속·실행 권한 (자동화별 웹훅 주소는 자동화 앱)',path:'/agent-settings/webhooks',component:HooksSettings},
 {id:'hooks',title:'실행 훅',icon:'wrench',group:'AgentOS',section:'자동화',alsoIn:'에이전트',summary:'도구 전후·메시지·종료 때 실행하는 명령(Claude Code hooks 형식) · 프로젝트 훅 승인 · 끄기 · 최근 실행 (사건·크론 자동화는 자동화 앱)',path:'/agent-settings/hooks',component:LifecycleHooksSettings},
 {id:'housekeeping',title:'정리',icon:'refresh',group:'AgentOS',section:'자동화',summary:'미사용 자동화·스킬·도구 점검, 일괄 정리와 30일 보관함',path:'/agent-settings/housekeeping',component:HousekeepingSettings},
 {id:'feeds',title:'피드',icon:'link',group:'AgentOS',section:'자동화',summary:'RSS·Atom 피드의 새 글을 알림으로 받거나 에이전트에게 요약시킵니다 · 키워드 필터 · 확인 주기',path:'/agent-settings/feeds',component:FeedsSettings},
 {id:'dev-hosts',title:'SSH 연결',icon:'terminal',group:'AgentOS',section:'실행 환경',summary:'에이전트가 쓰는 SSH 서버·개발 컴퓨터를 켜고 끄기 · 추가(주소·포트·인증 키) · 연결 시험 · 호스트 키 고정 · 키 설치 · 작업 폴더 · 전체 권한 샌드박스',path:'/agent-settings/dev-hosts',component:SshConnections,useStatus:useDevHosts},
 {id:'git-sources',title:'Git 소스',icon:'terminal',group:'AgentOS',section:'실행 환경',alsoIn:'에이전트',summary:'GitHub·GitLab(자체 호스팅)·Gitea·Bitbucket 인증 등록 · 토큰/SSH 키 · 호스트 키 고정 · 허용 저장소·보호 브랜치 · 에이전트 git clone·pull·push 자동 인증(비밀은 에이전트에 안 보임) · 연결 시험',path:'/agent-settings/git-sources',component:GitSourcesSettings,useStatus:useGitSources},
 {id:'environment',title:'실행 환경',icon:'terminal',group:'AgentOS',section:'실행 환경',summary:'호스트 플랫폼 · 데이터 루트 · 서비스 origin',path:'/agent-settings/environment',component:EnvironmentSettings,useStatus:useEnvironment},
 {id:'macos-vm',title:'컴퓨터 관리',icon:'macos-vm',group:'AgentOS',section:'실행 환경',summary:'컴퓨터 관리 앱에서 에이전트 VM 이미지·상태·할당 열기',path:'/macos-vm'},
 {id:'cloud-resources',title:'클라우드 리소스 원장',icon:'macos-vm',group:'AgentOS',section:'실행 환경',summary:'리소스의 원본·사용자·프로젝트·비용과 제거 일정',path:'/agent-settings/cloud-resources',component:ResourceLedger},
 {id:'remote-vm',title:'원격 VM',icon:'macos-vm',group:'AgentOS',section:'실행 환경',summary:'AWS·GCP·OpenStack 계정 연결 · VM 목록·만들기 · SSH 서버로 연결 · OpenStack 네트워크 연결(포트·케이블)',path:'/agent-settings/remote-vm',component:RemoteVmSettings},
 {id:'metrics',title:'관측성',icon:'gauge',group:'AgentOS',section:'진단',summary:'Prometheus /metrics · 스크래핑 토큰 · OTLP 내보내기',path:'/agent-settings/metrics',component:MetricsSettings},
];
/** Retired items: their routes stay reachable so saved windows, bookmarks and notification links redirect instead of breaking. Server APIs and data are untouched. */
export const controlPanelRetiredPaths:Readonly<Record<string,string>>={
 '/agent-settings/openclaw':'/agent-settings','/agent-settings/channels':'/agent-settings','/agent-settings/providers':'/agent-settings',
 '/agent-settings/subscriptions':'/agent-settings/model-connections',
 // "AgentOS 업그레이드" is part of 설정 › 업데이트 (one screen: check, notes, install, go back; proposals of a source install under "고급").
 '/agent-settings/upgrades':'/agent-settings/update',
};
/** Paths that show the tile grid itself. */
export const controlPanelHomePaths=['/agent-settings','/settings'] as const;
/**
 * Details that are not tiles but stay reachable from links elsewhere: the notification center's "AgentOS 소스 개발 열기" on a pending
 * source patch opens this review (diff, approve/reject, rollback). Without it the button landed on the tile grid and the patch could not be decided.
 */
/**
 * A setting that moved to its own app (AI 프로바이더, 도구·스킬): old links and saved windows on the settings route say where it
 * lives now and open it there, instead of a second copy of the same screen inside 설정.
 */
function MovedToApp({title,path,what}:{title:string;path:string;what:string}){
 return <MacEmptyState icon="link" title={title+' 앱에서 관리합니다'} action={<Link className="button" to={path}>{title} 열기</Link>}>{what}은(는) 이제 {title} 앱 한 곳에서 관리합니다. 설정 목록의 항목도 같은 앱을 엽니다.</MacEmptyState>;
}
function ModelConnectionsMoved(){return <MovedToApp title="AI 프로바이더" path="/model-connections" what="구독 로그인·API 키 연결과 남은 한도"/>;}
function McpServersMoved(){return <MovedToApp title="도구·스킬" path="/tools" what="MCP 서버 연결·테스트"/>;}
export const controlPanelLinkedDetails:readonly ControlPanelDetail[]=[
 {id:'model-connections-moved',title:'AI 프로바이더',icon:'provider',group:'에이전트',section:'모델',summary:'AI 프로바이더 앱으로 옮김',path:'/agent-settings/model-connections',component:ModelConnectionsMoved},
 {id:'mcp-servers-moved',title:'MCP 서버',icon:'tools-skills',group:'에이전트',section:'도구',summary:'도구·스킬 앱으로 옮김',path:'/agent-settings/mcp-servers',component:McpServersMoved},
 {id:'source-dev',title:'AgentOS 소스 개발',icon:'wrench',group:'AgentOS',section:'시스템',summary:'에이전트가 제안한 소스 패치 검토·승인·되돌리기',path:'/agent-settings/source-dev',component:SourceDevSettings},
];
export const controlPanelDetails:readonly ControlPanelDetail[]=[...controlPanelItems.filter((item):item is ControlPanelDetail=>item.component!==undefined),...controlPanelLinkedDetails];
export const controlPanelItemForPath=(pathname:string)=>controlPanelDetails.find(item=>item.path===pathname);
/** An area's sections with their items in display order (the sidebar and the overview draw these). */
export function controlPanelSections(group:ControlPanelGroup,items:readonly ControlPanelItem[]=controlPanelItems):{section:string;items:ControlPanelItem[]}[]{
 return controlPanelAreas[group].sections.map(section=>({section,items:items.filter(item=>item.group===group&&item.section===section)})).filter(entry=>entry.items.length>0);
}
/** Items of the other area cross-listed in this one. */
export const controlPanelCrossLinks=(group:ControlPanelGroup,items:readonly ControlPanelItem[]=controlPanelItems)=>items.filter(item=>item.alsoIn===group);
