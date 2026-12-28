import {mcpConnectorById,mcpConnectors,type McpConnectorDefinition,type McpConnectorId,type McpConnectorList,type McpConnectorServer,type McpConnectorState,type McpConnectorVariant,type McpConnectorView} from '@agent-os/contracts/mcp-connectors';
import type {McpServerView} from '@agent-os/contracts/mcp-servers';

/*
 * How the web groups and labels the connector catalog (packages/contracts/src/mcp-connectors.ts) on 도구·스킬 › MCP 서버:
 *  - one card per service; an entry marked `partOf` (Google 캘린더 → Google Workspace) is listed inside that card, its variants as
 *    more connection types and its servers as that service's servers;
 *  - what each service can do (the dialog's 할 수 있는 것), the 연결 방식 filter, and the state shown for a configured server.
 */

/** 할 수 있는 것: a few lines per service, written from the tools the servers offer. */
export const connectorCapabilities:Record<McpConnectorId,readonly string[]>={
 figma:['선택한 디자인·컴포넌트 읽기','원격 OAuth는 승인된 클라이언트 전용, 데스크톱에서 캔버스 쓰기 불가'],
 sentry:['오류·성능·이슈 찾기','이슈·프로젝트 관리 (승인 필요)'],
 supabase:['지정한 개발 프로젝트의 데이터·스키마·로그 읽기','변경 불가'],
 linear:['이슈·프로젝트·댓글 읽기','변경 불가'],
 cloudflare:['계정·DNS·Workers·R2 정보 읽기','동의한 범위에서 계정 리소스 변경 (승인 필요)'],
 stripe:['결제·청구서·고객 조회','동의한 범위에서 결제·청구 변경 (승인 필요)'],
 'google-workspace':['메일·파일·문서·시트·슬라이드·일정·대화·할 일·연락처 읽기','제품별 쓰기 선택 시 변경 도구는 승인 필요'],
 'google-ads':['광고 계정·캠페인·예산·실적 조회','광고비·캠페인 변경 불가'],
 colab:['기존 런타임·사양 조회','일회 승인 후 Python 스모크 테스트·합성 데이터 모델 학습'],
 adsense:['계정·사이트·광고 단위·지급 내역·알림 조회','기간·측정항목별 실적 보고서 읽기 · 변경 불가'],
 notion:['페이지·데이터베이스 검색','페이지 읽기와 요약','새 페이지 만들기·내용 추가 (승인 필요)','댓글 읽기·쓰기'],
 gog:['Gmail 검색·읽기 (보내기는 따로 허용)','캘린더 일정 보기','드라이브 파일 찾기','문서·시트 읽기 (쓰기는 따로 허용)'],
 'google-calendar':['일정 보기','일정 만들기·수정 (쓰기 허용 시, 승인 필요)'],
 'google-cloud':['gcloud 명령으로 프로젝트·리소스 조회','BigQuery 데이터셋 조회·쿼리','Compute Engine VM 조회·관리 (변경은 승인 필요)'],
 'google-home':['집 구조와 방·기기 목록','기기 상태 보기','기기 제어 (승인 필요)'],
 afterglow:['VM 목록·상태 보기','VM 만들기·시작·중지 (승인 필요)','볼륨·네트워크 관리'],
 'apple-home':['단축어 목록 보기','홈 장면·기기 단축어 실행 (승인 필요)'],
};

/** The 연결 방식 filter. */
export type ConnectionKind='oauth'|'token'|'local'|'builtin';
export const connectionKindLabels:Record<ConnectionKind,string>={oauth:'원격 OAuth',token:'토큰',local:'로컬 명령',builtin:'내장'};
export const variantConnectionKind=(variant:McpConnectorVariant):ConnectionKind=>
 variant.kind==='builtin'?'builtin':variant.auth==='oauth-dcr'||variant.auth==='oauth-google'?'oauth':variant.auth==='token-header'||variant.auth==='token-env'?'token':'local';
/** Whether the variant logs in through a browser window after it is saved. */
export const variantLogsIn=(variant:McpConnectorVariant)=>variant.auth==='oauth-dcr'||variant.auth==='oauth-google';

/** A connection type of a service card: a catalog variant and the entry it comes from (the card's own, or a `partOf` entry's). */
export interface ConnectorType {
 key:string;
 source:McpConnectorDefinition;
 variant:McpConnectorVariant;
 /** The variant's title; a `partOf` entry's variant carries that entry's name first ("Google 캘린더 · 공식 원격 서버 (Google)"). */
 title:string;
 /** What the quick check found missing for it. */
 missing:readonly string[];
}
/** A configured server made from the catalog, with the type that made it. */
export interface ConnectorServerRef {server:McpConnectorServer;source:McpConnectorDefinition;variant:McpConnectorVariant|undefined;title:string}
/** One card: a service with its connection types and servers. */
export interface ConnectorEntry {
 definition:McpConnectorDefinition;
 state:McpConnectorState;
 /** Types offered for a new connection (hidden variants are left out). */
 types:ConnectorType[];
 servers:ConnectorServerRef[];
}

const typeTitle=(entry:McpConnectorDefinition,source:McpConnectorDefinition,variant:McpConnectorVariant)=>source.id===entry.id||source.id==='gog'?variant.title:source.title+' · '+variant.title;
/** A card's state from its members: a connected server wins, then one waiting for a login, then an error; otherwise whether any type can connect here. */
function entryState(views:readonly McpConnectorView[]):McpConnectorState{
 const used=views.filter(view=>view.servers.length>0).map(view=>view.state);
 for(const state of ['connected','needs-login','error'] as const)if(used.includes(state))return state;
 if(used.length)return used[0]!;
 return views.some(view=>view.state==='not-connected')?'not-connected':views[0]?.state??'not-connected';
}
/** The cards for a connector list (entries the list leaves out, like Apple Home off macOS, stay out). */
export function connectorEntries(list:McpConnectorList):ConnectorEntry[]{
 const views=new Map(list.items.map(view=>[view.id,view]));
 return mcpConnectors.filter(definition=>!definition.partOf&&views.has(definition.id)).map(definition=>{
  const members=[definition,...mcpConnectors.filter(item=>item.partOf===definition.id&&views.has(item.id))];
  const memberViews=members.map(member=>views.get(member.id)!);
  // A hidden variant still shows while a server made with it exists (to manage that server).
  const types=members.flatMap((source,index)=>source.variants.filter(variant=>!variant.hidden||memberViews[index]!.servers.some(server=>server.variant===variant.id)).map(variant=>({key:source.id+'/'+variant.id,source,variant,title:typeTitle(definition,source,variant),
   missing:memberViews[index]!.variants.find(item=>item.id===variant.id)?.missing??[]})));
  const servers=members.flatMap((source,index)=>memberViews[index]!.servers.map(server=>{const variant=source.variants.find(item=>item.id===server.variant);
   return {server,source,variant,title:variant?typeTitle(definition,source,variant):server.variant};}));
  return {definition,state:entryState(memberViews),types,servers};
 });
}
/** The card a catalog id belongs to (its own, or the one it is `partOf`). */
export const entryIdOf=(id:string):McpConnectorId|undefined=>{const definition=mcpConnectorById(id);return definition?definition.partOf??definition.id:undefined;};

/** The state shown for a configured server on the 연결됨 tab and in the dialog. */
export type ServerConnState='connected'|'login'|'error'|'off'|'connecting'|'untested';
export const serverConnStateLabels:Record<ServerConnState,string>={connected:'연결됨',login:'로그인 필요',error:'오류',off:'꺼짐',connecting:'연결 중',untested:'시험 전'};
export function serverConnState(server:McpServerView):ServerConnState{
 if(!server.enabled)return 'off';
 if(server.status.state==='error')return 'error';
 if(server.transport!=='stdio'&&server.oauth&&server.auth?.state!=='logged-in')return 'login';
 if(server.status.state==='connected')return 'connected';
 if(server.status.state==='connecting')return 'connecting';
 // 대기: a local server stops when unused and starts again on the next call; one that listed its tools before counts as connected.
 return server.status.toolCount!==null||server.status.checkedAt!==null?'connected':'untested';
}
/** Where a configured server came from. */
export type ServerOrigin='catalog'|'imported'|'custom';
export const serverOriginLabels:Record<ServerOrigin,string>={catalog:'AgentOS 제공',imported:'가져옴',custom:'직접 추가'};
/** Imported servers carry their source in the label (apps/control/src/mcp-servers.ts importOne: "Claude Code · …", "Codex · …"). */
export const serverOrigin=(server:McpServerView,fromCatalog:boolean):ServerOrigin=>fromCatalog?'catalog':/^(Claude Code|Codex) · /.test(server.label??'')?'imported':'custom';
