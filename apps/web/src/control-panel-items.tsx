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
import {RemoteVmSettings} from './remote-vm.tsx';
import {DevHostsSettings,devHostsQuery} from './dev-hosts.tsx';
import {LoginSecuritySettings} from './login-security.tsx';
import {ApiTokensSettings} from './api-tokens.tsx';
import {McpAgentSettings} from './mcp-agent-settings.tsx';
import {HousekeepingSettings} from './housekeeping-settings.tsx';
import {HooksSettings} from './webhooks-settings.tsx';
import {MessengerSettings} from './messenger-settings.tsx';
import {PluginsPanel,pluginStateLabels} from './plugins-panel.tsx';
import {PluginAppView,pluginListQuery} from './plugin-apps.tsx';
import type {PluginListResponse} from '@agent-os/contracts/plugin';
import {ToolPermissionsSettings} from './tool-permissions-settings.tsx';
import {LifecycleHooksSettings} from './hooks-settings.tsx';
import {AgentDefinitionsSettings} from './agent-definitions-settings.tsx';
import {AgentGlobalSettings,AgentUpgradeSettings} from './agent-global-settings.tsx';
import {ModelTierSettings} from './model-tier-settings.tsx';
import {NativeStatus} from '@agent-os/contracts/native-agent';

export const controlPanelGroups=['모델','실행','저장소·지식','계정·접근','표시'] as const;
export type ControlPanelGroup=typeof controlPanelGroups[number];
/** Live status reads an existing query; pending or failed reads say so instead of showing a zero. */
type LiveStatus=()=>string;
export interface ControlPanelItem{
 id:string;title:string;icon:DesktopIconName;group:ControlPanelGroup;summary:string;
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
const useWebSearch:LiveStatus=()=>status(useQuery(webSearchQuery),data=>data.provider==='auto'?'자동 · 링크 '+data.backend+(data.answer.using?' · 답변 '+data.answer.using:''):data.provider);
/** The agent-update plugin's panel (plugins/agent-update): npm installs check and download here; other installs see how they update. */
function FeedsSettings(){return <PluginAppView appId="plugin.feeds"/>;}
function AgentUpdateSettings(){return <PluginAppView appId="plugin.agent-update"/>;}
const useUpdate:LiveStatus=()=>status<PluginListResponse>(useQuery(pluginListQuery()),data=>{const item=data.items.find(entry=>entry.id==='agent-update');return !item?'플러그인 없음':item.state==='blocked'?'npm 설치 전용':item.enabled?pluginStateLabels[item.state]:'꺼짐';});
/** 설정 › 에이전트: on or off, the default model, or what blocks it (the same status read the agent chat uses). */
/** 설정 › 개발 컴퓨터: how many of the connected computers agents may use. */
const useDevHosts:LiveStatus=()=>status(useQuery(devHostsQuery),data=>{const on=data.hosts.filter(host=>host.usable).length;return on?'켜짐 '+on+'대':'켜진 컴퓨터 없음';});
const useAgent:LiveStatus=()=>status<NativeStatus>(useQuery({queryKey:['native-agent','status',null],queryFn:async()=>NativeStatus.parse(await api('/api/native-agent')),retry:false,refetchOnWindowFocus:false}),data=>!data.config.enabled?'꺼짐':data.blocker?'설정 필요':data.config.model??'모델 선택 안 됨');

/** The single control-panel registry: a new setting is one entry here. Order is display order within each group. */
export const controlPanelItems:readonly ControlPanelItem[]=[
 {id:'model-connections',title:'AI 프로바이더',icon:'provider',group:'모델',summary:'AI 프로바이더 앱에서 구독 로그인·API 키 연결, 계정과 남은 한도 확인',path:'/model-connections'},
 {id:'model-tiers',title:'모델 등급',icon:'gauge',group:'모델',summary:'등급(light·standard·heavy·frontier) × 프로바이더 표로 자동 선택 모델 고르기 · 시작 effort · 점진 상향 사다리 · 난이도·중요도별 시작 등급 · 지금 선택되는 모델과 제외된 모델',path:'/agent-settings/model-tiers',component:ModelTierSettings},
 {id:'agent',title:'에이전트',icon:'agents',group:'실행',summary:'켜기·기본 모델·추론 강도·모델 전환 순서·작업 폴더 제한 · 빠른 모드·자동 압축 · 권한 모드·대기열 기본값·하위 에이전트 모델 · 음성 · 실행 환경 상태',path:'/agent-settings/agent',component:AgentGlobalSettings,useStatus:useAgent},
 {id:'dev-hosts',title:'개발 컴퓨터',icon:'terminal',group:'실행',summary:'로컬 Mac mini·SSH 서버를 에이전트 개발 환경으로 · ~/.ssh/config 후보 · 연결 시험·호스트 키 고정·켜기 · OS·코어·메모리·도구·부하 · 작업 루트(~/agentos-work)',path:'/agent-settings/dev-hosts',component:DevHostsSettings,useStatus:useDevHosts},
 {id:'execution',title:'서브 실행 한도',icon:'gauge',group:'실행',summary:'동시 실행 · sandbox · CPU · 메모리 · 위임 한도',path:'/agent-settings/execution',component:AgentExecutionSettings,useStatus:useLimits},
 {id:'environment',title:'실행 환경',icon:'terminal',group:'실행',summary:'호스트 플랫폼 · 데이터 루트 · 서비스 origin',path:'/agent-settings/environment',component:EnvironmentSettings,useStatus:useEnvironment},
 {id:'update',title:'업데이트',icon:'refresh',group:'실행',summary:'새 버전 확인·자동 적용 · 채널 · 되돌리기(agentos update --rollback)',path:'/agent-settings/update',component:AgentUpdateSettings,useStatus:useUpdate},
 {id:'upgrades',title:'AgentOS 업그레이드',icon:'refresh',group:'실행',summary:'에이전트가 제안한 업그레이드 승인·기록·되돌리기 · 안정 버전 릴리스 자동 적용',path:'/agent-settings/upgrades',component:AgentUpgradeSettings},
 {id:'plugins',title:'플러그인',icon:'wrench',group:'실행',summary:'내장 플러그인 앱 목록 · 켜기·끄기 · 권한 · 개발 모드',path:'/agent-settings/plugins',component:PluginsPanel},
 {id:'tool-permissions',title:'도구 허용 규칙',icon:'wrench',group:'실행',summary:'확인 카드의 항상 허용·거절 규칙 · 범위·사용 횟수 · 검색·편집·삭제 · 신뢰 사이트',path:'/agent-settings/tool-permissions',component:ToolPermissionsSettings},
 {id:'housekeeping',title:'정리',icon:'refresh',group:'실행',summary:'미사용 자동화·스킬·도구 점검, 일괄 정리와 30일 보관함',path:'/agent-settings/housekeeping',component:HousekeepingSettings},
 {id:'hooks',title:'실행 훅',icon:'wrench',group:'실행',summary:'도구 전후·메시지·종료 때 실행하는 명령(Claude Code hooks 형식) · 프로젝트 훅 승인 · 끄기 · 최근 실행 (사건·크론 자동화는 자동화 앱)',path:'/agent-settings/hooks',component:LifecycleHooksSettings},
 {id:'subagents',title:'서브 에이전트 정의',icon:'wrench',group:'실행',summary:'서브 에이전트 정의(Claude Code agents 형식) · 지시문·도구 제한·모델 · 프로젝트 정의 승인 (실행 중인 서브 에이전트는 서브 에이전트 앱)',path:'/agent-settings/subagents',component:AgentDefinitionsSettings},
 {id:'tools-skills',title:'도구·스킬·MCP 서버',icon:'tools-skills',group:'실행',summary:'도구·스킬 앱에서 MCP 서버 연결·테스트, 스킬 작성·가져오기, 에이전트 도구 켜기·끄기',path:'/tools',useStatus:useMcpServersStatus},
 {id:'web-search',title:'웹 검색',icon:'link',group:'실행',summary:'검색 백엔드 선택 · 답변형(Gemini·Perplexity·OpenAI·Claude) · API 키 · 테스트 검색',path:'/agent-settings/web-search',component:WebSearchSettings,useStatus:useWebSearch},
 {id:'agentos-settings',title:'고급 설정',icon:'gauge',group:'실행',summary:'모든 설정 키를 한 목록에서 검색·편집(턴 제한 포함) · 전용 화면이 있는 항목은 그 화면을 권장',path:'/agent-settings/agentos-settings',component:AgentOSSettingsPage},
 {id:'metrics',title:'관측성',icon:'gauge',group:'실행',summary:'Prometheus /metrics · 스크래핑 토큰 · OTLP 내보내기',path:'/agent-settings/metrics',component:MetricsSettings},
 {id:'messengers',title:'메신저 연결',icon:'link',group:'계정·접근',summary:'Discord·Telegram·Slack 봇 연결 · 허용 사용자·관리자 · 서버 채널·포럼 · 페어링 요청',path:'/agent-settings/messengers',component:MessengerSettings},
 {id:'mcp-agent',title:'외부 에이전트(MCP)',icon:'link',group:'계정·접근',summary:'다른 에이전트(Claude Code·Codex 등)가 MCP로 작업을 맡기기 · 클라이언트 토큰 · 신뢰 수준 · 최근 요청',path:'/agent-settings/mcp-agent',component:McpAgentSettings},
 {id:'api-tokens',title:'API 토큰',icon:'link',group:'계정·접근',summary:'OpenAI 호환 API(/v1) · 범위 지정 토큰 발급·폐기 · 접속 허용 범위',path:'/agent-settings/api-tokens',component:ApiTokensSettings},
 {id:'feeds',title:'피드',icon:'link',group:'실행',summary:'RSS·Atom 피드의 새 글을 알림으로 받거나 에이전트에게 요약시킵니다 · 키워드 필터 · 확인 주기',path:'/agent-settings/feeds',component:FeedsSettings},
 {id:'webhooks',title:'OpenClaw 웹훅',icon:'link',group:'계정·접근',summary:'OpenClaw 호환 웹훅(/hooks/wake · /hooks/agent · 매핑) · 토큰 · 접속·실행 권한 (자동화별 웹훅 주소는 자동화 앱)',path:'/agent-settings/webhooks',component:HooksSettings},
 {id:'login-security',title:'로그인 보안',icon:'user',group:'계정·접근',summary:'2차 인증(OTP·패스키) · 패스키 전용 · 로그인 토큰 · 신뢰 기기·세션',path:'/agent-settings/login-security',component:LoginSecuritySettings},
 {id:'macos-vm',title:'컴퓨터 관리',icon:'macos-vm',group:'실행',summary:'컴퓨터 관리 앱에서 에이전트 VM 이미지·상태·할당 열기',path:'/macos-vm'},
 {id:'remote-vm',title:'원격 VM',icon:'macos-vm',group:'실행',summary:'AWS·GCP·OpenStack 계정 연결 · VM 목록·만들기 · SSH 서버로 연결',path:'/agent-settings/remote-vm',component:RemoteVmSettings},
 {id:'vault',title:'Obsidian vault',icon:'vault',group:'저장소·지식',summary:'vault 등록·색인 상태 · 관리 폴더 소유',path:'/agent-settings/vault',component:VaultSettings,useStatus:useVault},
 {id:'mcp',title:'외부 지식 MCP',icon:'link',group:'저장소·지식',summary:'MCP 주소와 외부 클라이언트 경로·권한 승인',path:'/agent-settings/mcp',component:KnowledgeMcpSettings,useStatus:useClientGrants},
 {id:'account',title:'소유자 계정',icon:'user',group:'계정·접근',summary:'로그인 비밀번호 변경 · 다른 세션 종료',path:'/agent-settings/account',component:OwnerAccountSettings},
 {id:'remote-access',title:'원격 접속',icon:'link',group:'계정·접근',summary:'Tailscale·Cloudflare로 밖에서 콘솔 열기 · 공개 주소 · 원격 세션',path:'/agent-settings/remote-access',component:RemoteAccessSettings,useStatus:useRemoteAccess},
 {id:'host-tools',title:'macOS 호스트 도구',icon:'wrench',group:'계정·접근',summary:'호스트 도구·리소스 등록과 사전 허용',path:'/agent-settings/host-tools',component:HostSettings,useStatus:useHostResources},
 {id:'appearance',title:'외형',icon:'appearance',group:'표시',summary:'테마(라이트·다크)와 공유 데스크톱 배경화면',path:'/appearance',component:AppearanceSettings,useStatus:useAppearanceStatus},
];
/** Retired items: their routes stay reachable so saved windows, bookmarks and notification links redirect instead of breaking. Server APIs and data are untouched. */
export const controlPanelRetiredPaths:Readonly<Record<string,string>>={
 '/agent-settings/openclaw':'/agent-settings','/agent-settings/channels':'/agent-settings','/agent-settings/providers':'/agent-settings',
 '/agent-settings/subscriptions':'/agent-settings/model-connections',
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
 {id:'model-connections-moved',title:'AI 프로바이더',icon:'provider',group:'모델',summary:'AI 프로바이더 앱으로 옮김',path:'/agent-settings/model-connections',component:ModelConnectionsMoved},
 {id:'mcp-servers-moved',title:'MCP 서버',icon:'tools-skills',group:'실행',summary:'도구·스킬 앱으로 옮김',path:'/agent-settings/mcp-servers',component:McpServersMoved},
 {id:'source-dev',title:'AgentOS 소스 개발',icon:'wrench',group:'계정·접근',summary:'에이전트가 제안한 소스 패치 검토·승인·되돌리기',path:'/agent-settings/source-dev',component:SourceDevSettings},
];
export const controlPanelDetails:readonly ControlPanelDetail[]=[...controlPanelItems.filter((item):item is ControlPanelDetail=>item.component!==undefined),...controlPanelLinkedDetails];
export const controlPanelItemForPath=(pathname:string)=>controlPanelDetails.find(item=>item.path===pathname);
