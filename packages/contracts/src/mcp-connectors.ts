import {z} from 'zod';
import {McpOAuthState,McpServerName,McpServerState,McpTestResult,McpServerView} from './mcp-servers.ts';

/*
 * MCP 커넥터 카탈로그 (owner, 2026-12-19: "노션을 mcp로 연결할 수 있는 기능 … Notion, google cloud, gog, google calendar,
 * openstack(afterglow), google home, apple home"). Each entry is a ready-made way to add an MCP server from the MCP 서버 screen
 * in a few clicks. What it creates is an ordinary MCP server (packages/contracts/src/mcp-servers.ts), edited and removed on the
 * usual screen; which catalog entry made it is kept beside it (apps/control/src/mcp-connectors.ts, `mcp-connectors.json`).
 *
 * The catalog is static text shared by Control (builds the server, checks what is needed) and the web (draws the cards and the
 * steps). Sources of every address and scope: docs/mcp-connectors.md.
 */

export const McpConnectorId=z.enum(['notion','gog','google-calendar','google-cloud','google-home','afterglow','apple-home']);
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
export type McpConnectorRequirement='gog'|'gog-account'|'gcloud'|'npx'|'google-client'|'builtin'|'endpoint';
export const mcpConnectorRequirementLabels:Record<McpConnectorRequirement,string>={
 gog:'gog 명령 (Google Workspace CLI)','gog-account':'gog에 로그인한 Google 계정',gcloud:'Google Cloud CLI (gcloud)',npx:'Node 패키지 실행기 (npx)',
 'google-client':'Google OAuth 클라이언트',builtin:'이 컴퓨터에서 실행 가능 (macOS)',endpoint:'서버 주소 응답',
};

/** Group of the catalog's cards on the 찾아보기 tab. */
export type McpConnectorCategory='productivity'|'cloud'|'home';
export const mcpConnectorCategoryLabels:Record<McpConnectorCategory,string>={productivity:'생산성',cloud:'클라우드·인프라',home:'스마트홈'};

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

export const mcpConnectors:readonly McpConnectorDefinition[]=[
 {id:'notion',title:'Notion',description:'페이지·데이터베이스 검색, 읽기, 쓰기.',icon:'N',category:'productivity',variants:[
  {id:'remote',title:'공식 원격 서버 (OAuth)',description:'Notion이 운영하는 MCP 서버에 Notion 계정으로 로그인합니다.',kind:'remote',auth:'oauth-dcr',url:'https://mcp.notion.com/mcp',fields:[],requirements:[],defaultName:'notion',recommended:true,
   setup:['저장한 뒤 “로그인”을 누르면 Notion 창에서 워크스페이스와 접근할 페이지를 고릅니다.','토큰은 AgentOS 비공개 저장소에만 저장되고 자동으로 갱신됩니다.']},
  {id:'token',title:'통합 토큰 (로컬 서버)',description:'Notion 내부 통합 토큰으로 공식 로컬 서버(@notionhq/notion-mcp-server)를 실행합니다. 원격 서버를 쓸 수 없을 때의 대체 방식입니다.',kind:'stdio',auth:'token-env',
   fields:[{key:'token',label:'Notion 통합 토큰 (NOTION_TOKEN)',kind:'secret',required:true,placeholder:'ntn_… 또는 file:/절대/경로',help:'Notion › 설정 › 연결 › 통합 개발에서 내부 통합을 만들고, 쓸 페이지에서 그 통합을 연결하세요. 값 대신 file:·keychain:·op:// 참조도 됩니다.'}],
   requirements:['npx'],defaultName:'notion',setup:['AgentOS에 들어 있는 Node의 npx로 실행하며, 처음 연결할 때 패키지를 내려받습니다.','토큰은 비공개 저장소에만 저장되고 화면·에이전트에 다시 보이지 않습니다.']},
 ]},
 {id:'gog',title:'Google Workspace',description:'Gmail·캘린더·드라이브·문서·시트.',icon:'GW',category:'productivity',variants:[
  {id:'stdio',title:'gog CLI — 이 Mac에 로그인한 계정',description:'gog(Google Workspace CLI)에 이미 로그인한 계정을 그대로 씁니다. 기본은 읽기 도구만입니다.',kind:'stdio',auth:'none',defaultName:'gog',recommended:true,
   fields:[accountField,{key:'services',label:'쓸 서비스',kind:'services',default:gogServiceIds,help:'고른 서비스의 도구만 에이전트에게 보입니다 (--allow-tool).'},
    allowWriteField('메일 정리·문서 쓰기 같은 변경 도구를 노출합니다 (--allow-write). 끄면 gog가 변경 요청 자체를 막습니다 (--readonly). 켜도 변경 도구는 호출마다 승인이 필요합니다.'),
    {key:'allowGmailSend',label:'Gmail 보내기 허용',kind:'check',default:false,help:'쓰기 도구를 켠 경우에만 의미가 있습니다 (--allow-gmail-send). 끄면 보내기를 막습니다 (--gmail-no-send).'}],
   requirements:['gog','gog-account'],setup:['gog(Google Workspace CLI)가 설치되어 있고 계정에 로그인되어 있어야 합니다. 없으면 gog를 설치한 뒤 터미널에서 gog auth add <이메일>.','가져온 메일·문서 내용은 “신뢰하지 않는 데이터” 표식으로 감쌉니다 (--wrap-untrusted).']},
 ]},
 {id:'google-calendar',title:'Google 캘린더',description:'일정 보기, 만들기(공식 서버).',icon:'31',category:'productivity',partOf:'gog',variants:[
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
