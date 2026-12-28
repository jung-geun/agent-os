import {z} from 'zod';
import {McpOAuthState,colabMcpUrl,McpServerName,McpServerState,McpTestResult,McpServerView} from './mcp-servers.ts';

/*
 * MCP 커넥터 카탈로그 (owner, 2026-12-19: "노션을 mcp로 연결할 수 있는 기능 … Notion, google cloud, gog, google calendar,
 * openstack(afterglow), google home, apple home"). Each entry is a ready-made way to add an MCP server from the MCP 서버 screen
 * in a few clicks. What it creates is an ordinary MCP server (packages/contracts/src/mcp-servers.ts), edited and removed on the
 * usual screen; which catalog entry made it is kept beside it (apps/control/src/mcp-connectors.ts, `mcp-connectors.json`).
 *
 * The catalog is static text shared by Control (builds the server, checks what is needed) and the web (draws the cards and the
 * steps). Sources of every address and scope: docs/mcp-connectors.md.
 */

export const McpConnectorId=z.enum(['notion','gog','google-calendar','google-cloud','google-home','afterglow','apple-home','figma','sentry','supabase','linear','cloudflare','stripe','google-workspace','google-ads','adsense','colab']);
export type McpConnectorId=z.infer<typeof McpConnectorId>;

/** How the server authenticates. */
export type McpConnectorAuth='oauth-dcr'|'oauth-google'|'token-header'|'token-env'|'none';
export const mcpConnectorAuthLabels:Record<McpConnectorAuth,string>={
 'oauth-dcr':'OAuth 로그인','oauth-google':'Google 로그인 (내 OAuth 클라이언트)','token-header':'토큰 (HTTP 헤더)','token-env':'토큰 (환경 변수)',none:'별도 로그인 없음',
};
/** Where the server runs. */
export type McpConnectorKind='remote'|'stdio'|'builtin';
export const mcpConnectorKindLabels:Record<McpConnectorKind,string>={remote:'원격 서버',stdio:'로컬 명령',builtin:'AgentOS 내장'};

/** What must be in place before a variant can connect (checked by Control). */
export type McpConnectorRequirement='gog'|'gog-account'|'gcloud'|'npx'|'google-client'|'builtin'|'endpoint'|'pipx'|'python'|'adc'|'figma-desktop';
export const mcpConnectorRequirementLabels:Record<McpConnectorRequirement,string>={
 pipx:'pipx',python:'Python 3.11 이상',adc:'Google ADC 파일','figma-desktop':'같은 컴퓨터의 Figma 데스크톱 서버',
 gog:'gog 명령 (Google Workspace CLI)','gog-account':'gog에 로그인한 Google 계정',gcloud:'Google Cloud CLI (gcloud)',npx:'Node 패키지 실행기 (npx)',
 'google-client':'Google OAuth 클라이언트',builtin:'이 컴퓨터에서 실행 가능 (macOS)',endpoint:'서버 주소 응답',
};

/** Group of the catalog's cards on the 찾아보기 tab. */
export type McpConnectorCategory='productivity'|'cloud'|'home'|'development'|'ads';
export const mcpConnectorCategoryLabels:Record<McpConnectorCategory,string>={productivity:'생산성',cloud:'클라우드·인프라',home:'스마트홈',development:'개발·디자인',ads:'광고·분석'};

export interface McpConnectorField {
 /** Key in the `values` the web sends. */
 key:string;
 label:string;
 /** text/url: a line; secret: write-only (never shown again); account: a gog account; services: gog services; check: on/off. */
 kind:'text'|'url'|'secret'|'account'|'services'|'check';
 required?:boolean;
 placeholder?:string;
 help?:string;
 default?:string|boolean|readonly string[];
}
export interface McpConnectorVariant {
 id:string;
 title:string;
 description:string;
 kind:McpConnectorKind;
 auth:McpConnectorAuth;
 /** Fixed address of a remote server; absent when the owner enters it. */
 url?:string;
 /** Google OAuth scopes (oauth-google), from the server's protected resource metadata. */
 scopes?:readonly string[];
 /** Scopes asked instead when the owner checks `allowWrite`. */
 writeScopes?:readonly string[];
 /** gog services fixed by this variant (the owner does not choose). */
 services?:readonly string[];
 fields:readonly McpConnectorField[];
 requirements:readonly McpConnectorRequirement[];
 /** APIs to switch on in the Google Cloud project of the OAuth client. */
 googleApis?:readonly string[];
 /** Server name suggested on the form. */
 defaultName:string;
 /** Preparation and what happens, shown on the form. */
 setup:readonly string[];
 recommended?:boolean;
 /** Explicit scopes for an auto-registered OAuth client. */
 dynamicScopes?:readonly string[];
 /** Vendor tool annotations do not grant automatic execution on these services. */
 manualApproval?:boolean;
 docs?:{label:string;url:string};
 /** Not offered for new connections (another variant covers it); kept so servers made with it still resolve. */
 hidden?:boolean;
}
export interface McpConnectorDefinition {
 id:McpConnectorId;
 title:string;
 description:string;
 /** One to three letters, the icon's fallback (the web draws an SVG per id, mcp-connector-icons.tsx). */
 icon:string;
 category:McpConnectorCategory;
 /**
  * A service that belongs to another entry's card (Google 캘린더 is part of Google Workspace): the web lists its variants and servers
  * under that entry. The entry and its id stay so the API and the servers made with it keep working.
  */
 partOf?:McpConnectorId;
 variants:readonly McpConnectorVariant[];
}

/** gog services that have MCP tools (gog mcp --list-tools, v0.47). */
export const gogServices=[
 {id:'gmail',label:'Gmail'},{id:'calendar',label:'캘린더'},{id:'drive',label:'드라이브'},{id:'docs',label:'문서'},{id:'sheets',label:'시트'},
] as const;
export const gogServiceIds=gogServices.map(item=>item.id) as readonly string[];

const googleScope=(name:string)=>'https://www.googleapis.com/auth/'+name;
const accountField:McpConnectorField={key:'account',label:'gog 계정',kind:'account',required:true,help:'gog auth list에 있는 계정입니다. 없으면 터미널에서 gog auth add <이메일>로 먼저 로그인하세요.'};
const allowWriteField=(help:string):McpConnectorField=>({key:'allowWrite',label:'쓰기 도구도 허용',kind:'check',default:false,help});
const afterglowUrl:McpConnectorField={key:'url',label:'Afterglow 주소',kind:'url',required:true,placeholder:'https://afterglow.example.com',help:'Afterglow 콘솔 주소나 MCP 주소(…/api/v1/mcp)를 넣으세요. 주소만 넣으면 /api/v1/mcp를 붙입니다.'};
const googleLogin='저장한 뒤 “로그인”을 누르면 Google 로그인 창이 열립니다. 위의 Google OAuth 클라이언트를 같이 씁니다.';

export const workspaceSetupUrl='https://developers.google.com/workspace/guides/configure-mcp-servers#quick-setup';
export const adsSetupCommand='gcloud auth application-default login --scopes=https://www.googleapis.com/auth/adwords,https://www.googleapis.com/auth/cloud-platform --client-id-file=PATH_TO_CLIENT_SECRET_JSON';
export const adsenseApiUrl='https://adsense.googleapis.com/v2';
export const googleAdsPackage='google-ads-mcp==0.0.7';
const workspaceProduct=(id:string,title:string,read:string[],write:string[],description:string,change:string):McpConnectorVariant=>({
 id,title,description:description+(change?' 쓰기를 선택하면 '+change+' (승인 필요).':' 변경 도구는 제공하지 않습니다.'),kind:'remote',auth:'oauth-google',
 url:`https://${id==='people'?'people':id+'mcp'}.googleapis.com/mcp/${id==='people'?'v1':'v1self'}`,
 scopes:read.map(googleScope),...(write.length?{writeScopes:[...read,...write].map(googleScope)}:{}),
 fields:write.length?[allowWriteField(change+' 이 제품의 쓰기 범위를 추가합니다.')]:[],requirements:['google-client'],
 googleApis:[...id==='tasks'||id==='people'?[]:[(id==='calendar'?'calendar-json':id)+'.googleapis.com'],(id==='people'?'people':id+'mcp')+'.googleapis.com'],
 defaultName:'workspace-'+id,docs:{label:'Google 개인용 빠른 설정',url:workspaceSetupUrl},
 setup:['Google 개인용 빠른 설정에서 웹 클라이언트를 만들고 “AI 기반 에이전트에 이 클라이언트 사용”을 선택하세요.',googleLogin,...id==='chat'?['Chat 쓰기를 쓰려면 Google Cloud에서 Chat 앱도 구성하세요.']:[]],
});
const remoteVendor=(id:McpConnectorId,title:string,description:string,url:string,docs:string,extra:Partial<McpConnectorVariant>={}):McpConnectorDefinition=>({
 id,title,description,icon:title.slice(0,2),category:id==='stripe'?'ads':'development',variants:[{id:'remote',title:'공식 원격 서버',description,kind:'remote',auth:'oauth-dcr',url,
 fields:[],requirements:[],defaultName:id,setup:['저장한 뒤 로그인 창에서 계정과 허용할 범위를 선택하세요.'],docs:{label:'공식 연결 안내',url:docs},...extra}],
});

export const mcpConnectors:readonly McpConnectorDefinition[]=[
 {id:'figma',title:'Figma',icon:'Fi',category:'development',description:'선택한 디자인을 읽습니다. Figma 원격 서버는 승인된 클라이언트만 사용할 수 있어 AgentOS에서는 데스크톱 서버를 연결합니다.',variants:[{
  id:'desktop',title:'Figma 데스크톱',description:'선택한 디자인·컴포넌트를 읽습니다. 캔버스 쓰기는 지원하지 않습니다.',kind:'remote',auth:'none',url:'http://127.0.0.1:3845/mcp',fields:[],requirements:['figma-desktop'],defaultName:'figma-desktop',
  setup:['AgentOS Control과 같은 컴퓨터에서 Figma 데스크톱 앱을 여세요. 유료 플랜의 Dev 또는 Full 좌석이 필요합니다.','디자인 파일의 Dev Mode에서 “Enable desktop MCP server”를 켜세요. 별도 MCP 로그인은 필요 없습니다.'],docs:{label:'Figma 데스크톱 공식 설정',url:'https://developers.figma.com/docs/figma-mcp-server/local-server-installation/'},
 }]},
 remoteVendor('sentry','Sentry','오류·성능·이슈를 읽고, 승인 후 이슈나 프로젝트를 관리합니다.','https://mcp.sentry.dev/mcp','https://mcp.sentry.dev/'),
 remoteVendor('supabase','Supabase','개발 프로젝트 하나의 스키마·데이터·로그를 읽습니다. 쓰기는 꺼져 있습니다.','https://mcp.supabase.com/mcp','https://supabase.com/docs/guides/ai-tools/mcp',{
  fields:[{key:'projectRef',label:'개발 프로젝트 참조 ID',kind:'text',required:true,help:'Supabase 프로젝트 설정의 Reference ID입니다. 프로덕션 프로젝트를 연결하지 마세요.'}],
  dynamicScopes:['organizations:read','projects:read','database:read','analytics:read','secrets:read','edge_functions:read','environment:read','storage:read'],
  setup:['개발 프로젝트의 참조 ID를 넣으세요. 저장한 뒤 이 프로젝트가 속한 조직으로 로그인하세요.'],manualApproval:true,
 }),
 remoteVendor('linear','Linear','선택한 팀의 이슈·프로젝트·댓글을 읽습니다. 변경은 지원하지 않습니다.','https://mcp.linear.app/mcp/readonly','https://linear.app/docs/mcp',{dynamicScopes:['read']}),
 remoteVendor('cloudflare','Cloudflare','계정 설정과 DNS·Workers·R2 데이터를 읽습니다. 동의한 권한에서만 변경할 수 있으며 모든 도구는 기본 승인 대상입니다.','https://mcp.cloudflare.com/mcp','https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/',{manualApproval:true}),
 remoteVendor('stripe','Stripe','결제·고객·청구서를 읽고 동의한 권한에서 변경할 수 있습니다. 모든 도구는 기본 승인 대상입니다.','https://mcp.stripe.com/','https://docs.stripe.com/mcp',{dynamicScopes:['mcp'],manualApproval:true,setup:['먼저 샌드박스를 선택하세요. 팀의 MCP 접근이 켜져 있어야 하며, 로그인은 14일 후 만료됩니다.']}),
 {id:'google-workspace',title:'Google Workspace',icon:'GW',category:'productivity',description:'공식 Google 서버에서 쓸 제품을 고르세요. 제품별 읽기 전용 연결을 만듭니다.',variants:[
  workspaceProduct('gmail','Gmail',['gmail.readonly'],['gmail.compose','gmail.modify'],'메일과 대화목록을 읽습니다.','메일 초안·보내기·라벨 등도 사용할 수 있습니다.'),
  workspaceProduct('drive','Drive',['drive.readonly'],['drive.file'],'파일을 검색하고 내용을 읽습니다.','앱에 허용한 파일을 변경할 수 있습니다.'),
  workspaceProduct('docs','Docs',['documents.readonly','drive.readonly'],['documents','drive.file'],'문서를 읽습니다.','문서를 만들고 편집할 수 있습니다.'),
  workspaceProduct('sheets','Sheets',['spreadsheets.readonly','drive.readonly'],['spreadsheets','drive.file'],'스프레드시트와 셀 값을 읽습니다.','시트를 만들고 편집할 수 있습니다.'),
  workspaceProduct('slides','Slides',['presentations.readonly','drive.readonly'],['presentations','drive.file'],'프레젠테이션을 읽습니다.','슬라이드를 만들고 편집할 수 있습니다.'),
  workspaceProduct('calendar','Calendar',['calendar.calendarlist.readonly','calendar.events.readonly','calendar.events.freebusy'],['calendar.events'],'캘린더, 일정, 한가한 시간을 읽습니다.','일정을 만들고 수정할 수 있습니다.'),
  workspaceProduct('chat','Chat',['chat.spaces.readonly','chat.memberships.readonly','chat.messages.readonly'],['chat.messages.create','chat.users.readstate','chat.users.spacesettings','chat.memberships','chat.messages.reactions.create','chat.spaces.create'],'대화방·멤버·메시지를 읽습니다.','메시지·반응을 보내고 대화방이나 멤버를 관리할 수 있습니다.'),
  workspaceProduct('tasks','Tasks',['tasks.readonly'],['tasks'],'할 일과 목록을 읽습니다.','할 일을 만들고 수정할 수 있습니다.'),
  workspaceProduct('people','People',['directory.readonly','userinfo.profile','contacts.readonly'],[],'프로필·연락처·디렉터리를 읽습니다.',''),
 ]},
 {id:'colab',title:'Google Colab',icon:'Co',category:'cloud',description:'기존 Colab 런타임에서 승인 후 Python 스모크 테스트 또는 작은 합성 데이터 모델을 실행합니다.',variants:[{
  id:'user-token',title:'공식 MCP · 사용자 액세스 토큰',description:'고정 Google MCP 주소를 사용합니다. 파일 전송이나 새 런타임 생성 없이 기존 런타임만 사용합니다.',kind:'remote',auth:'token-header',url:colabMcpUrl,fields:[
   {key:'quotaProject',label:'Google Cloud 할당량 프로젝트 ID',kind:'text',required:true},
   {key:'accessToken',label:'Google 사용자 OAuth 액세스 토큰',kind:'secret',required:true,help:'Bearer 접두사 없이 토큰만 넣으세요. ADC JSON이나 API 키를 넣지 마세요.'},
  ],requirements:[],defaultName:'colab',recommended:true,manualApproval:true,
  setup:['API와 MCP가 이미 활성화된 프로젝트를 사용하세요.', '기존 사용자 OAuth 또는 로컬 사용자 ADC에서 받은 단기 액세스 토큰을 넣으세요. 자동 갱신하지 않습니다.', '기존 런타임 할당량을 사용할 수 있습니다. 실행마다 한 번씩 승인해야 합니다.'],
  docs:{label:'Google Colab MCP 공식 안내',url:'https://developers.google.com/colab/api/reference/mcp'},
 }]},
 {id:'adsense',title:'Google AdSense',icon:'As',category:'ads',description:'계정·사이트·광고 단위·지급·알림·실적 보고서를 읽습니다. 변경은 지원하지 않습니다.',variants:[{
  id:'builtin',title:'AgentOS 내장 · 읽기 전용',description:'Google AdSense Management API v2를 읽기 전용으로 사용합니다.',kind:'builtin',auth:'oauth-google',url:adsenseApiUrl,scopes:[googleScope('adsense.readonly')],fields:[],requirements:['google-client'],googleApis:['adsense.googleapis.com'],defaultName:'adsense',
  setup:['Google OAuth 클라이언트의 프로젝트에서 AdSense Management API를 켜세요.',googleLogin,'AdSense를 조회할 권한이 있는 계정으로 로그인하세요.'],docs:{label:'AdSense API 공식 안내',url:'https://developers.google.com/adsense/management'},
 }]},
 {id:'google-ads',title:'Google Ads',icon:'Ad',category:'ads',description:'광고 계정, 캠페인, 예산, 실적을 조회합니다. 캠페인·광고비를 변경하지 않습니다.',variants:[{
  id:'stdio',title:'Google 공식 서버 · 읽기 전용',description:'Google Ads MCP의 읽기 전용 도구만 켭니다.',kind:'stdio',auth:'none',fields:[
   {key:'project',label:'Google Cloud 프로젝트 ID',kind:'text',required:true},
   {key:'adcPath',label:'ADC JSON 파일 경로 (선택)',kind:'text',help:'파일 경로만 넣으세요. 기본 ADC 위치를 사용하면 비워 두세요.'},
   {key:'loginCustomerId',label:'관리자 고객 ID (선택)',kind:'text',help:'하이픈 없는 숫자 10자리'},
  ],requirements:['pipx','python','adc'],defaultName:'google-ads',setup:['Control 컴퓨터에 pipx와 Python 3.11 이상을 설치하고 Cloud 프로젝트에서 Google Ads API를 켜세요.','아래 명령에서 OAuth 클라이언트 JSON 경로를 바꿔 터미널에서 ADC를 만드세요.',adsSetupCommand,'프로덕션 계정은 Google Ads API 액세스 수준이 필요합니다. 개발자 토큰은 필요 없습니다.'],docs:{label:'Google Ads 공식 연결 안내',url:'https://developers.google.com/google-ads/api/docs/developer-toolkit/mcp-server'},
 }]},
 {id:'notion',title:'Notion',description:'페이지·데이터베이스 검색, 읽기, 쓰기.',icon:'N',category:'productivity',variants:[
  {id:'remote',title:'공식 원격 서버 (OAuth)',description:'Notion이 운영하는 MCP 서버에 Notion 계정으로 로그인합니다.',kind:'remote',auth:'oauth-dcr',url:'https://mcp.notion.com/mcp',fields:[],requirements:[],defaultName:'notion',recommended:true,
   setup:['저장한 뒤 “로그인”을 누르면 Notion 창에서 워크스페이스와 접근할 페이지를 고릅니다.','토큰은 AgentOS 비공개 저장소에만 저장되고 자동으로 갱신됩니다.']},
  {id:'token',title:'통합 토큰 (로컬 서버)',description:'Notion 내부 통합 토큰으로 공식 로컬 서버(@notionhq/notion-mcp-server)를 실행합니다. 원격 서버를 쓸 수 없을 때의 대체 방식입니다.',kind:'stdio',auth:'token-env',
   fields:[{key:'token',label:'Notion 통합 토큰 (NOTION_TOKEN)',kind:'secret',required:true,placeholder:'ntn_… 또는 file:/절대/경로',help:'Notion › 설정 › 연결 › 통합 개발에서 내부 통합을 만들고, 쓸 페이지에서 그 통합을 연결하세요. 값 대신 file:·keychain:·op:// 참조도 됩니다.'}],
   requirements:['npx'],defaultName:'notion',setup:['AgentOS에 들어 있는 Node의 npx로 실행하며, 처음 연결할 때 패키지를 내려받습니다.','토큰은 비공개 저장소에만 저장되고 화면·에이전트에 다시 보이지 않습니다.']},
 ]},
 {id:'gog',partOf:'google-workspace',title:'Google Workspace (gog)',description:'Gmail·캘린더·드라이브·문서·시트.',icon:'GW',category:'productivity',variants:[
  {id:'stdio',title:'gog CLI — 이 Mac에 로그인한 계정',description:'gog(Google Workspace CLI)에 이미 로그인한 계정을 그대로 씁니다. 기본은 읽기 도구만입니다.',kind:'stdio',auth:'none',defaultName:'gog',recommended:true,
   fields:[accountField,{key:'services',label:'쓸 서비스',kind:'services',default:gogServiceIds,help:'고른 서비스의 도구만 에이전트에게 보입니다 (--allow-tool).'},
    allowWriteField('메일 정리·문서 쓰기 같은 변경 도구를 노출합니다 (--allow-write). 끄면 gog가 변경 요청 자체를 막습니다 (--readonly). 켜도 변경 도구는 호출마다 승인이 필요합니다.'),
    {key:'allowGmailSend',label:'Gmail 보내기 허용',kind:'check',default:false,help:'쓰기 도구를 켠 경우에만 의미가 있습니다 (--allow-gmail-send). 끄면 보내기를 막습니다 (--gmail-no-send).'}],
   requirements:['gog','gog-account'],setup:['gog(Google Workspace CLI)가 설치되어 있고 계정에 로그인되어 있어야 합니다. 없으면 gog를 설치한 뒤 터미널에서 gog auth add <이메일>.','가져온 메일·문서 내용은 “신뢰하지 않는 데이터” 표식으로 감쌉니다 (--wrap-untrusted).']},
 ]},
 {id:'google-calendar',title:'Google 캘린더',description:'일정 보기, 만들기(공식 서버).',icon:'31',category:'productivity',partOf:'google-workspace',variants:[
  // Google Workspace's gog variant with only 캘린더 checked does the same; kept for servers made with it before.
  {id:'gog',title:'gog CLI — 캘린더만',hidden:true,description:'gog에 로그인한 계정의 캘린더 도구(일정 목록 읽기)만 켠 gog 서버입니다.',kind:'stdio',auth:'none',services:['calendar'],fields:[accountField],requirements:['gog','gog-account'],defaultName:'gog-calendar',recommended:true,
   setup:['추가 로그인이 필요 없습니다. gog의 캘린더 도구는 일정 읽기(calendar_events)입니다. 일정을 만들려면 공식 원격 서버를 쓰세요.']},
  {id:'remote',title:'공식 원격 서버 (Google)',description:'Google이 운영하는 Calendar MCP 서버(calendarmcp.googleapis.com)에 Google 계정으로 로그인합니다.',kind:'remote',auth:'oauth-google',url:'https://calendarmcp.googleapis.com/mcp/v1',
   scopes:[googleScope('calendar.readonly')],writeScopes:[googleScope('calendar')],fields:[allowWriteField('일정 만들기·수정 권한(calendar)을 요청합니다. 끄면 읽기 권한(calendar.readonly)만 요청합니다.')],requirements:['google-client'],
   googleApis:['Google Calendar API','Calendar MCP (콘솔에 따로 있으면)'],defaultName:'google-calendar',setup:[googleLogin]},
 ]},
 {id:'google-cloud',title:'Google Cloud',description:'gcloud 명령, BigQuery, Compute Engine.',icon:'GC',category:'cloud',variants:[
  {id:'gcloud',title:'gcloud MCP (로컬)',description:'공식 gcloud MCP 서버(@google-cloud/gcloud-mcp)가 이 컴퓨터의 gcloud CLI로 명령을 실행합니다.',kind:'stdio',auth:'none',fields:[],requirements:['npx','gcloud'],defaultName:'gcloud',recommended:true,
   setup:['Google Cloud CLI(gcloud)를 설치하고 터미널에서 gcloud auth login으로 로그인하세요 (설치 안내: https://cloud.google.com/sdk/docs/install).','gcloud 권한 그대로 실행되므로 변경 도구는 호출마다 승인이 필요합니다.']},
  {id:'bigquery',title:'BigQuery (Google 원격)',description:'Google이 운영하는 BigQuery MCP 서버에 Google 계정으로 로그인합니다.',kind:'remote',auth:'oauth-google',url:'https://bigquery.googleapis.com/mcp',scopes:[googleScope('bigquery')],
   fields:[],requirements:['google-client'],googleApis:['BigQuery API'],defaultName:'bigquery',setup:[googleLogin]},
  {id:'compute',title:'Compute Engine (Google 원격)',description:'Google이 운영하는 Compute Engine MCP 서버에 Google 계정으로 로그인합니다.',kind:'remote',auth:'oauth-google',url:'https://compute.googleapis.com/mcp',scopes:[googleScope('compute')],
   fields:[],requirements:['google-client'],googleApis:['Compute Engine API'],defaultName:'compute-engine',setup:[googleLogin]},
 ]},
 {id:'google-home',title:'Google Home',description:'집 구조, 기기 상태와 제어.',icon:'GH',category:'home',variants:[
  {id:'remote',title:'Google 공식 원격 서버',description:'Google Home MCP 서버(home.googleapis.com)에 Google 계정으로 로그인합니다.',kind:'remote',auth:'oauth-google',url:'https://home.googleapis.com/mcp',scopes:[googleScope('home.platform.v2')],
   fields:[],requirements:['google-client'],googleApis:['Home API'],defaultName:'google-home',recommended:true,
   setup:[googleLogin,'Google Home Developers 조기 접근(Early Access)이 필요할 수 있습니다. 로그인이나 연결 시험이 거절되면 이 때문일 수 있습니다.']},
 ]},
 {id:'afterglow',title:'Afterglow',description:'타사 Afterglow MCP로 OpenStack 가상 머신·볼륨·네트워크 보기와 관리.',icon:'A',category:'cloud',variants:[
  {id:'oauth',title:'Afterglow MCP — OAuth 로그인',description:'Afterglow 계정으로 로그인합니다 (Afterglow가 OAuth를 켠 경우).',kind:'remote',auth:'oauth-dcr',fields:[afterglowUrl],requirements:['endpoint'],defaultName:'afterglow',recommended:true,
   setup:['Afterglow 관리자 설정에서 MCP 서비스가 켜져 있어야 합니다 (꺼져 있으면 주소가 404를 돌려줍니다).','저장한 뒤 “로그인”을 누르면 Afterglow 로그인 창이 열립니다.']},
  {id:'token',title:'Afterglow MCP — 개인 액세스 토큰',description:'Afterglow에서 만든 개인 액세스 토큰을 Authorization 헤더로 보냅니다.',kind:'remote',auth:'token-header',
   fields:[afterglowUrl,{key:'token',label:'개인 액세스 토큰',kind:'secret',required:true,placeholder:'Afterglow에서 한 번만 보여 주는 토큰',help:'Afterglow › MCP › 토큰에서 만드세요. 값은 비공개 저장소에만 저장됩니다.'}],requirements:['endpoint'],defaultName:'afterglow',
   setup:['Afterglow 관리자 설정에서 MCP 서비스가 켜져 있어야 합니다 (꺼져 있으면 주소가 404를 돌려줍니다).']},
 ]},
 {id:'apple-home',title:'Apple Home',description:'단축어로 홈 앱 장면·기기 실행 (macOS).',icon:'AH',category:'home',variants:[
  {id:'builtin',title:'AgentOS 내장 (단축어)',description:'Apple 공식 MCP 서버가 없어 AgentOS가 macOS 단축어로 홈 동작을 실행하는 서버를 제공합니다.',kind:'builtin',auth:'none',fields:[],requirements:['builtin'],defaultName:'apple-home',recommended:true,
   setup:['단축어 앱에서 홈 동작(조명 켜기, 장면 실행 등)을 단축어로 만들어 두면 에이전트가 목록을 보고 실행합니다.','단축어 실행은 호출마다 승인이 필요합니다.']},
 ]},
];

export const mcpConnectorById=(id:string)=>mcpConnectors.find(item=>item.id===id);
export const mcpConnectorVariant=(id:string,variant:string)=>mcpConnectorById(id)?.variants.find(item=>item.id===variant);
/** Google OAuth scopes a variant asks for, given the owner's choices. */
export function mcpConnectorScopes(variant:McpConnectorVariant,values:McpConnectorValues):string[]{
 return [...(values.allowWrite===true&&variant.writeScopes?variant.writeScopes:variant.scopes??[])];
}
/** Where the authorization server sends the owner's browser back (mcp-servers.ts); Google wants it registered on the client. */
export const mcpOAuthCallbackPath='/api/mcp/oauth/callback';

/** The owner's answers on the form: text, secret, on/off or a list (gog services). */
export const McpConnectorValues=z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,39}$/),z.union([
 z.string().max(8192).refine(value=>!/[\0\r\n]/.test(value),'값에 줄바꿈이나 NUL 문자를 넣을 수 없습니다.'),z.boolean(),z.array(z.string().max(64)).max(20),
])).refine(value=>Object.keys(value).length<=20,'값이 너무 많습니다.');
export type McpConnectorValues=z.infer<typeof McpConnectorValues>;

export const McpConnectorCheckBody=z.object({variant:z.string().max(40),values:McpConnectorValues.default({})}).strict();
export type McpConnectorCheckBody=z.input<typeof McpConnectorCheckBody>;
export const McpConnectorConnectBody=z.object({variant:z.string().max(40),name:McpServerName.optional(),values:McpConnectorValues.default({}),enabled:z.boolean().default(true)}).strict();
export type McpConnectorConnectBody=z.input<typeof McpConnectorConnectBody>;

export const McpConnectorRequirementResult=z.object({
 id:z.string(),label:z.string(),ok:z.boolean(),
 /** What was found (version, path, account count), or why not. */
 detail:z.string().nullable(),
 /** What to do when it is missing. */
 help:z.string().nullable(),
}).strict();
export type McpConnectorRequirementResult=z.infer<typeof McpConnectorRequirementResult>;
/** A gog account (gog auth list): email, services it logged in for and how. */
export const McpConnectorAccount=z.object({email:z.string(),services:z.array(z.string()),auth:z.string().nullable()}).strict();
export type McpConnectorAccount=z.infer<typeof McpConnectorAccount>;
export const McpConnectorPreviewTool=z.object({name:z.string(),service:z.string().nullable(),risk:z.string().nullable(),description:z.string()}).strict();
export const McpConnectorCheck=z.object({
 ok:z.boolean(),
 requirements:z.array(McpConnectorRequirementResult),
 /** gog accounts to choose from (gog-based variants), null otherwise. */
 accounts:z.array(McpConnectorAccount).nullable(),
 /** The tools the server would offer (gog mcp --list-tools), when it can be asked without connecting. */
 preview:z.object({command:z.string(),tools:z.array(McpConnectorPreviewTool),error:z.string().nullable()}).strict().nullable(),
}).strict();
export type McpConnectorCheck=z.infer<typeof McpConnectorCheck>;

export const McpConnectorState=z.enum(['connected','needs-login','error','missing','not-connected']);
export type McpConnectorState=z.infer<typeof McpConnectorState>;
export const mcpConnectorStateLabels:Record<McpConnectorState,string>={connected:'연결됨','needs-login':'로그인 필요',error:'오류',missing:'필요 조건 없음','not-connected':'연결 안 함'};
export const McpConnectorServer=z.object({id:z.uuid(),name:z.string(),variant:z.string(),enabled:z.boolean(),state:McpServerState,auth:McpOAuthState.nullable()}).strict();
export type McpConnectorServer=z.infer<typeof McpConnectorServer>;
export const McpConnectorView=z.object({
 id:McpConnectorId,
 state:McpConnectorState,
 /** Servers made from this entry (still configured). */
 servers:z.array(McpConnectorServer),
 /** Per variant: what is missing by a quick check (files and settings only; the form's check runs the commands). */
 variants:z.array(z.object({id:z.string(),missing:z.array(z.string())}).strict()),
}).strict();
export type McpConnectorView=z.infer<typeof McpConnectorView>;
export const McpConnectorList=z.object({
 /** Entries that can run here (Apple Home only on macOS). */
 items:z.array(McpConnectorView),
 /** The owner's Google OAuth client: only whether it is set (its values never leave Control). */
 google:z.object({configured:z.boolean(),updatedAt:z.string().nullable(),hasSecret:z.boolean()}).strict(),
}).strict();
export type McpConnectorList=z.infer<typeof McpConnectorList>;
export const McpGoogleClientBody=z.object({
 clientId:z.string().trim().min(8).max(300).regex(/^[A-Za-z0-9._-]+$/,'클라이언트 ID 형식이 올바르지 않습니다.'),
 /** Absent keeps the stored secret (same client id). */
 clientSecret:z.string().trim().min(1).max(500).regex(/^\S+$/,'클라이언트 보안 비밀번호에 공백을 넣을 수 없습니다.').optional(),
}).strict();
export type McpGoogleClientBody=z.input<typeof McpGoogleClientBody>;
export const McpConnectorConnected=z.object({server:McpServerView,login:z.boolean()}).strict();
export type McpConnectorConnected=z.infer<typeof McpConnectorConnected>;
/** The connection test of a connector's server, after its default tool policies were set (readOnlyHint → 허용, others 승인 필요). */
export const McpConnectorFinish=z.object({test:McpTestResult,applied:z.number().int().nonnegative()}).strict();
export type McpConnectorFinish=z.infer<typeof McpConnectorFinish>;

export const McpWorkspaceConnectBody=z.object({products:z.array(z.object({variant:z.string().max(40),allowWrite:z.boolean().default(false)}).strict()).min(1).max(9)}).strict();

export const McpWorkspaceConnected=z.object({connections:z.array(McpConnectorConnected)}).strict();
