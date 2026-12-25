// 도구·스킬 → MCP 서버 for ui-window-audit.test.ts and mcp-connections-browser.test.ts: servers in every state, long names, long commands
// and addresses, secrets shown only as 설정됨, a connection test with many tools, the catalog's servers and the connection dialogs.
import type {McpServerList,McpServerView,McpTestResult} from '@agent-os/contracts/mcp-servers';
import {mcpConnectors,type McpConnectorCheck,type McpConnectorList} from '@agent-os/contracts/mcp-connectors';
import type {McpRegistryItem,McpRegistryList} from '@agent-os/contracts/mcp-registry';
type Page=import('playwright').Page;

const at='2026-12-09T09:12:00.000Z';
const id=(n:number)=>`7c0a${String(n).padStart(4,'0')}-1f2e-4a3b-8c4d-5e6f7a8b9c0d`;
const status=(state:McpServerView['status']['state'],extra:Partial<McpServerView['status']>={}):McpServerView['status']=>({state,detail:null,toolCount:null,serverToolCount:null,checkedAt:null,server:null,...extra});
const common={toolPolicies:{} as Record<string,'allow'|'approval'|'block'>,tools:{allow:[],deny:[]},requireApproval:false,mainOnly:false,timeoutMs:60_000,createdAt:at,updatedAt:at};

export const mcpServers:McpServerView[]=[
 {...common,id:id(1),name:'github',label:'GitHub 이슈·PR·코드 검색 (회사 조직 전용 토큰)',enabled:true,transport:'stdio',command:'npx',args:['-y','@modelcontextprotocol/server-github'],cwd:null,
  env:[{name:'GITHUB_PERSONAL_ACCESS_TOKEN',configured:true}],status:status('connected',{toolCount:26,serverToolCount:26,checkedAt:at,server:{name:'github-mcp-server',version:'0.6.2'},detail:'github-mcp-server 0.6.2'})},
 {...common,id:id(2),name:'filesystem-documents-archive',label:null,enabled:true,transport:'stdio',command:'/Users/owner/.local/share/mise/installs/node/24.11.0/bin/node',
  args:['/Users/owner/code/mcp-servers/packages/filesystem/dist/index.js','/Users/owner/Documents/Projects/very-long-directory-name-for-wrapping','/Volumes/Archive/2026'],cwd:'/Users/owner/code/mcp-servers',env:[],
  tools:{allow:['read_*','list_*','search_files'],deny:['write_file']},mainOnly:true,timeoutMs:120_000,status:status('idle',{toolCount:7,serverToolCount:11,checkedAt:at})},
 {...common,id:id(3),name:'linear',label:'Linear 작업 관리',enabled:true,transport:'http',url:'https://mcp.linear.app/mcp',headers:[{name:'Authorization',configured:true},{name:'X-Workspace-Identifier-For-Routing',configured:true}],
  requireApproval:true,status:status('error',{detail:'연결하지 못했습니다: HTTP 401 Unauthorized — 토큰이 만료되었거나 권한이 없습니다. 헤더의 Authorization 값을 다시 설정하세요. (다음 재시도 4분 후)',checkedAt:at})},
 {...common,id:id(4),name:'sentry',label:null,enabled:false,transport:'sse',url:'https://mcp.sentry.dev/sse?organization=example-organization-with-a-long-name&region=eu',headers:[],status:status('off',{toolCount:14,serverToolCount:14,checkedAt:at})},
 {...common,id:id(5),name:'context7',label:'Claude Code · 사용자',enabled:false,transport:'stdio',command:'npx',args:['-y','@upstash/context7-mcp'],cwd:null,env:[],requireApproval:true,status:status('off')},
 // Made from the connector catalog (mcpConnectorList below lists them by these ids), as on the owner's install: Notion, Google
 // Workspace (gog), Afterglow, Apple Home, plus a Google Home server still waiting for its login.
 {...common,id:id(11),name:'notion',label:'Notion · 공식 원격 서버 (OAuth)',enabled:true,transport:'http',url:'https://mcp.notion.com/mcp',headers:[],oauth:true,auth:{state:'logged-in',expiresAt:'2026-12-09T10:12:00.000Z',loggedInAt:at,detail:null},
  requireApproval:true,status:status('connected',{toolCount:14,serverToolCount:14,checkedAt:at,server:{name:'Notion MCP',version:'1.0.1'}})},
 {...common,id:id(12),name:'gog',label:'Google Workspace · gog CLI — 이 Mac에 로그인한 계정',enabled:true,transport:'stdio',command:'/opt/homebrew/bin/gog',
  args:['mcp','--account','owner.with.a.long.address@example.invalid','--no-input','--wrap-untrusted','--allow-tool=gmail,calendar,drive,docs,sheets','--readonly','--gmail-no-send'],cwd:null,env:[],requireApproval:true,
  status:status('connected',{toolCount:25,serverToolCount:25,checkedAt:at,server:{name:'gog',version:'0.47.1'}})},
 {...common,id:id(13),name:'gog-workspace-for-the-long-account-name',label:'Google Workspace · gog CLI — 이 Mac에 로그인한 계정',enabled:false,transport:'stdio',command:'/opt/homebrew/bin/gog',args:['mcp','--account','other@example.invalid','--readonly'],cwd:null,env:[],requireApproval:true,status:status('off')},
 {...common,id:id(14),name:'afterglow',label:'OpenStack · Afterglow MCP — 개인 액세스 토큰',enabled:true,transport:'http',url:'https://afterglow.example.invalid/api/v1/mcp',headers:[{name:'Authorization',configured:true}],requireApproval:true,
  status:status('error',{detail:'afterglow.example.invalid — 서버가 HTTP 404(으)로 답했습니다. MCP 주소가 맞는지 확인하세요.',checkedAt:at,failure:{code:'http_status',at,retryAt:at},lastSuccessAt:at})},
 {...common,id:id(15),name:'apple-home',label:'Apple Home · AgentOS 내장 (단축어)',enabled:true,transport:'stdio',command:'/Applications/AgentOS.app/Contents/Resources/runtime/node/bin/node',args:['/Applications/AgentOS.app/Contents/Resources/control/mcp-builtin/apple-home.js'],cwd:null,env:[],requireApproval:true,
  status:status('idle',{toolCount:2,serverToolCount:2,checkedAt:at})},
 {...common,id:id(16),name:'google-home',label:'Google Home · Google 공식 원격 서버',enabled:true,transport:'http',url:'https://home.googleapis.com/mcp',headers:[],oauth:true,auth:{state:'needs-login',expiresAt:null,loggedInAt:null,detail:null},requireApproval:true,status:status('idle')},
];
export const mcpServerList:McpServerList={items:mcpServers};

export const mcpTestAnswer:McpTestResult={ok:true,error:null,server:{name:'filesystem-documents-archive',version:'2025.11.25'},elapsedMs:1840,tools:[
 ...['read_file','read_multiple_files','list_directory','list_directory_with_sizes','search_files','get_file_info','list_allowed_directories'].map(name=>({name,policy:'allow' as const,policySet:false,agentName:'mcp__filesystem-documents-archive__'+name,description:'Read the complete contents of a file from the file system. Handles various text encodings and provides detailed error messages if the file cannot be read.'})),
 ...['write_file','edit_file','create_directory','move_file'].map(name=>({name,policy:'allow' as const,policySet:false,agentName:null,description:name==='move_file'?'':'Create a new file or completely overwrite an existing file with new content.'})),
]};

const settle=async(page:Page)=>{await page.waitForTimeout(500);};
/** One of the tabs 연결 찾아보기 · 연결됨 (N) · 관리. */
export const openMcpTab=(name:RegExp)=>async(page:Page)=>{await page.getByRole('tablist',{name:'연결 보기'}).getByRole('tab',{name}).click({timeout:5000});await settle(page);};
/** Opens the form of an existing server on the 관리 tab (by its name), or the 로컬 명령 dialog of a new one. */
export const openMcpForm=(name:string|null)=>async(page:Page)=>{
 await openMcpTab(/^관리$/)(page);
 if(name===null){await page.getByRole('button',{name:'MCP 서버 추가'}).click({timeout:5000});await page.getByRole('dialog').getByRole('button',{name:'환경 변수 추가'}).click({timeout:5000});}
 else await page.locator('.mcp-server',{has:page.getByRole('heading',{name,exact:true})}).getByRole('button',{name:'편집',exact:true}).click({timeout:5000});
 await settle(page);
};
/** 연결 테스트 of the second server on the 관리 tab, answered with many tools (some left out by its allow/deny lists). */
export const testMcpServer=async(page:Page)=>{
 await page.route(url=>/^\/api\/mcp-servers\/[^/]+\/test$/.test(url.pathname),route=>route.fulfill({contentType:'application/json',body:JSON.stringify(mcpTestAnswer)}));
 await openMcpTab(/^관리$/)(page);
 await page.locator('.mcp-server').nth(1).getByRole('button',{name:'연결 테스트'}).click({timeout:5000});
 await page.locator('.mcp-test').waitFor({timeout:5000});
 await settle(page);
};

/** The connector catalog (mcp-connectors.tsx): every state a card can show; the servers above are what it made. */
export const mcpConnectorList:McpConnectorList={google:{configured:false,hasSecret:false,updatedAt:null},items:[
 ...mcpConnectors.filter(item=>['figma','sentry','supabase','linear','cloudflare','stripe','google-workspace','google-ads','adsense'].includes(item.id)).map(item=>({id:item.id,state:'not-connected' as const,servers:[],variants:item.variants.map(variant=>({id:variant.id,missing:variant.requirements.filter(value=>value==='google-client')}))})),
 {id:'notion',state:'connected',servers:[{id:id(11),name:'notion',variant:'remote',enabled:true,state:'connected',auth:'logged-in'}],variants:[{id:'remote',missing:[]},{id:'token',missing:[]}]},
 {id:'gog',state:'connected',servers:[{id:id(12),name:'gog',variant:'stdio',enabled:true,state:'connected',auth:null},{id:id(13),name:'gog-workspace-for-the-long-account-name',variant:'stdio',enabled:false,state:'off',auth:null}],variants:[{id:'stdio',missing:[]}]},
 {id:'google-calendar',state:'not-connected',servers:[],variants:[{id:'gog',missing:[]},{id:'remote',missing:['google-client']}]},
 {id:'google-cloud',state:'missing',servers:[],variants:[{id:'gcloud',missing:['gcloud']},{id:'bigquery',missing:['google-client']},{id:'compute',missing:['google-client']}]},
 {id:'google-home',state:'needs-login',servers:[{id:id(16),name:'google-home',variant:'remote',enabled:true,state:'idle',auth:'needs-login'}],variants:[{id:'remote',missing:['google-client']}]},
 {id:'afterglow',state:'error',servers:[{id:id(14),name:'afterglow',variant:'token',enabled:true,state:'error',auth:null}],variants:[{id:'oauth',missing:[]},{id:'token',missing:[]}]},
 {id:'apple-home',state:'connected',servers:[{id:id(15),name:'apple-home',variant:'builtin',enabled:true,state:'idle',auth:null}],variants:[{id:'builtin',missing:[]}]},
]};
export const mcpConnectorGogCheck:McpConnectorCheck={ok:false,accounts:[{email:'owner.with.a.long.address@example.invalid',services:['calendar','contacts','docs','drive','gmail','sheets'],auth:'oauth'},{email:'other@example.invalid',services:['gmail'],auth:'oauth'}],
 requirements:[{id:'gog',label:'gog 명령 (Google Workspace CLI)',ok:true,detail:'/opt/homebrew/bin/gog v0.47.1',help:null},{id:'gog-account',label:'gog에 로그인한 Google 계정',ok:false,detail:'other@example.invalid 계정이 gog에 없습니다.',help:'gog auth add other@example.invalid로 로그인하거나 목록의 계정을 고르세요.'}],
 preview:{command:'gog mcp --account owner.with.a.long.address@example.invalid --no-input --wrap-untrusted --allow-tool=gmail,calendar,drive,docs,sheets --readonly --gmail-no-send --list-tools',error:null,
  tools:[{name:'gmail_search',service:'gmail',risk:'read',description:'Search Gmail messages with Gmail query syntax.'},{name:'calendar_events',service:'calendar',risk:'read',description:'List Google Calendar events from primary or selected calendars.'},{name:'docs_write',service:'docs',risk:'write',description:'Write to a Google Doc.'}]}};
export const mcpConnectorCloudCheck:McpConnectorCheck={ok:false,accounts:null,preview:null,requirements:[{id:'npx',label:'Node 패키지 실행기 (npx)',ok:true,detail:'/Applications/AgentOS.app/Contents/Resources/runtime/node/bin/npx',help:null},{id:'gcloud',label:'Google Cloud CLI (gcloud)',ok:false,detail:'gcloud 명령을 찾지 못했습니다.',help:'Google Cloud CLI를 설치하고(https://cloud.google.com/sdk/docs/install, Homebrew를 쓰면 brew install --cask google-cloud-sdk) 터미널에서 gcloud auth login으로 로그인하세요.'}]};
/** Opens a service card's dialog on 찾아보기; `type` picks that connection type, `steps` goes on to its setup steps (the check answered by the fixture). */
export const openMcpConnector=(title:string,{type,steps=false}:{type?:RegExp;steps?:boolean}={})=>async(page:Page)=>{
 await page.route(url=>/^\/api\/mcp-connectors\/[^/]+\/check$/.test(url.pathname),route=>route.fulfill({contentType:'application/json',body:JSON.stringify(route.request().url().includes('/google-cloud/')?mcpConnectorCloudCheck:mcpConnectorGogCheck)}));
 await page.locator('.conn-cards').getByRole('button',{name:new RegExp('^'+title+' (연결|관리)$')}).click({timeout:5000});
 const dialog=page.getByRole('dialog');
 await dialog.waitFor({timeout:5000});
 if(type)await dialog.getByRole('tab',{name:type}).click({timeout:5000});
 if(steps){
  await dialog.getByRole('button',{name:/^(연결|같은 방식으로 하나 더)$/}).first().click({timeout:5000});
  await dialog.locator('.mcp-connector-setup').waitFor({timeout:5000});
  await dialog.locator('.mcp-requirements').waitFor({timeout:5000}).catch(()=>undefined);
 }
 await settle(page);
};
export const openGoogleClient=async(page:Page)=>{await openMcpTab(/^관리$/)(page);await page.locator('.mcp-google').getByRole('button',{name:'설정'}).click({timeout:5000});await settle(page);};
/** Servers Claude Code and Codex know (설정 파일에서 가져오기). */
export const mcpImportAnswer={warnings:[],items:[
 {key:'claude:linear',source:'claude',sourcePath:'/Users/owner/.claude.json',scope:null,name:'linear-workspace',transport:'http',target:'https://mcp.linear.app/mcp',env:[],headers:['Authorization'],notes:[],exists:false,problem:null},
 {key:'codex:fs',source:'codex',sourcePath:'/Users/owner/.codex/config.toml',scope:null,name:'filesystem',transport:'stdio',target:'npx -y @modelcontextprotocol/server-filesystem /Users/owner/Documents',env:['NODE_OPTIONS'],headers:[],notes:['시간 제한 120초'],exists:true,problem:null},
]};
/** "+ 연결 추가하기" open, or one of its dialogs. */
export const openAddMenu=(item?:RegExp)=>async(page:Page)=>{
 await page.route(url=>url.pathname==='/api/mcp-servers/imports',route=>route.fulfill({contentType:'application/json',body:JSON.stringify(mcpImportAnswer)}));
 await page.getByRole('button',{name:'+ 연결 추가하기'}).click({timeout:5000});
 if(item){await page.getByRole('menuitem',{name:item}).click({timeout:5000});await page.getByRole('dialog').waitFor({timeout:5000});}
 await settle(page);
};
/** Opens a registry entry's dialog and picks how it signs in (the lists below are hoisted fixtures). */
export const openMcpRegistry=(title:string,auth:RegExp)=>async(page:Page)=>{
 await page.locator('.conn-registry .conn-card',{hasText:title}).click({timeout:5000});
 const dialog=page.getByRole('dialog',{name:title});
 await dialog.getByRole('radio',{name:auth}).check({timeout:5000});
 await settle(page);
};
/** Every MCP-server view the audit opens. */
export const mcpAuditWindows=[
 // MCP servers live in the 도구·스킬 app (its first tab); 설정's old route only points there (control-panel-mcp-servers-moved).
 {id:'tools-skills-mcp',path:'/tools'},
 {id:'tools-skills-mcp-connected',path:'/tools',prepare:openMcpTab(/^연결됨/)},
 {id:'tools-skills-mcp-manage',path:'/tools',prepare:openMcpTab(/^관리$/)},
 {id:'tools-skills-mcp-test',path:'/tools',prepare:testMcpServer},
 {id:'tools-skills-mcp-new',path:'/tools',prepare:openMcpForm(null)},
 {id:'tools-skills-mcp-edit-http',path:'/tools',prepare:openMcpForm('linear')},
 {id:'tools-skills-mcp-add-menu',path:'/tools',prepare:openAddMenu()},
 {id:'tools-skills-mcp-add-remote',path:'/tools',prepare:openAddMenu(/원격 MCP 서버/)},
 {id:'tools-skills-mcp-import',path:'/tools',prepare:openAddMenu(/설정 파일에서 가져오기/)},
 // GitHub MCP 레지스트리 (mcp-registry.tsx): an entry's dialog with the token form open, and one whose endpoint is blocked.
 {id:'tools-skills-mcp-registry',path:'/tools',prepare:openMcpRegistry('Docs Search',/토큰·헤더/)},
 {id:'tools-skills-mcp-registry-host',path:'/tools',prepare:openMcpRegistry('Loom',/인증 없음/)},
 {id:'tools-skills-mcp-connector-notion',path:'/tools',prepare:openMcpConnector('Notion')},
 {id:'tools-skills-mcp-connector-notion-token',path:'/tools',prepare:openMcpConnector('Notion',{type:/통합 토큰/})},
 {id:'tools-skills-mcp-workspace-picker',path:'/tools',prepare:async(page:Page)=>{
  await openMcpConnector('Google Workspace')(page);
  const dialog=page.getByRole('dialog',{name:'Google Workspace'});
  await dialog.getByRole('button',{name:'Workspace 제품 선택'}).click();
  await dialog.getByRole('checkbox',{name:'Gmail',exact:true}).check();
  await settle(page);
 }},
 {id:'tools-skills-mcp-figma',path:'/tools',prepare:openMcpConnector('Figma')},
 {id:'tools-skills-mcp-google-ads',path:'/tools',prepare:openMcpConnector('Google Ads')},
 {id:'tools-skills-mcp-adsense',path:'/tools',prepare:openMcpConnector('Google AdSense')},
 {id:'tools-skills-mcp-connector-gog',path:'/tools',prepare:openMcpConnector('Google Workspace',{steps:true})},
 {id:'tools-skills-mcp-connector-calendar',path:'/tools',prepare:openMcpConnector('Google Workspace',{type:/Google 캘린더/,steps:true})},
 {id:'tools-skills-mcp-connector-cloud',path:'/tools',prepare:openMcpConnector('Google Cloud',{steps:true})},
 {id:'tools-skills-mcp-connector-afterglow',path:'/tools',prepare:openMcpConnector('Afterglow')},
 {id:'tools-skills-mcp-google-client',path:'/tools',prepare:openGoogleClient},
 {id:'tools-skills-skills',path:'/tools?tab=skills'},
 {id:'control-panel-mcp-servers-moved',path:'/agent-settings/mcp-servers'},
];

/** GitHub MCP 레지스트리 (mcp-registry.tsx): a keyed endpoint with two transports, a public one, a templated host and one already connected. */
const registryVariable=(name:string,secret:boolean,description:string|null=null)=>({name,description,required:true,secret,hint:secret?null:'loom.example.com',choices:null});
export const mcpRegistryItems:McpRegistryItem[]=[
 {id:'io.github.example/docs-search',title:'Docs Search',description:'Up-to-date library documentation for coding agents, with a description long enough to wrap onto a second line in a narrow window.',version:'4.9.19',repository:'https://github.com/example/docs-search',updatedAt:'2026-12-23T15:20:40.000Z',connections:[],endpoints:[
  {key:'http https://mcp.docs-search.example.invalid/mcp',transport:'http',url:'https://mcp.docs-search.example.invalid/mcp',variables:[],blocked:null,headers:[{name:'Authorization',description:'API key for authentication.',required:true,secret:true,template:'Bearer {token}',variables:[registryVariable('token',true,'Personal access token')]},{name:'X-Client',description:null,required:false,secret:false,template:'agent',variables:[]}]},
  {key:'sse https://mcp.docs-search.example.invalid/sse',transport:'sse',url:'https://mcp.docs-search.example.invalid/sse',variables:[],blocked:null,headers:[{name:'X-Api-Key',description:null,required:true,secret:true,template:null,variables:[]}]}]},
 {id:'io.github.example/loom',title:'Loom',description:'Self-hosted notes.',version:'1.2.0',repository:null,updatedAt:null,connections:[],endpoints:[
  {key:'http https://{loom_host}/mcp',transport:'http',url:'https://{loom_host}/mcp',variables:[registryVariable('loom_host',false,'Host name of your Loom server')],headers:[],blocked:null},
  {key:'http https://loom.example.invalid/mcp?api_key={api_key}',transport:'http',url:'https://loom.example.invalid/mcp?api_key={api_key}',variables:[registryVariable('api_key',false)],headers:[],blocked:'url-secret'}]},
 {id:'io.github.example/sentry',title:'Sentry',description:'Errors and performance.',version:'0.9.0',repository:null,updatedAt:null,connections:[{serverId:mcpServers.find(server=>server.name==='sentry')!.id,name:'sentry',endpoint:'sse https://mcp.sentry.example.invalid/sse',linked:false}],endpoints:[
  {key:'sse https://mcp.sentry.example.invalid/sse',transport:'sse',url:'https://mcp.sentry.example.invalid/sse',variables:[],headers:[],blocked:null}]},
];
export const mcpRegistryList=(q='',complete=true):McpRegistryList=>{const items=mcpRegistryItems.filter(item=>(item.id+' '+item.title+' '+item.description).toLowerCase().includes(q.toLowerCase()));
 return {available:true,problem:null,source:{name:'GitHub MCP 레지스트리',api:'https://api.mcp.github.com/v0.1/servers',listing:'https://github.com/mcp',fetchedAt:'2026-12-23T17:09:41.727Z',dataUpdatedAt:'2026-12-23T15:26:00Z',tool:'fixture'},
  validation:{complete,problems:complete?[]:['page 7 failed: HTTP 502'],api:{pages:15,records:1455,distinctIds:1455,duplicateIds:0,reportedTotal:1455,cursorExhausted:complete,failures:complete?0:1},listing:null},
  counts:{servers:1455,remoteServers:1181,endpoints:1241,distinctUrls:1240,http:1219,sse:22,blocked:1,excluded:{'no-remote':273,'invalid-url':1},droppedRemotes:5},total:items.length,offset:0,items};};
