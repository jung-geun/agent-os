// 설정 → MCP 서버 for ui-window-audit.test.ts and mcp-servers-ui.test.ts: servers in every state, long names, long commands and
// addresses, secrets shown only as 설정됨, and a connection test with many tools (apps/web/src/mcp-servers.tsx).
import type {McpServerList,McpServerView,McpTestResult} from '@agent-os/contracts/mcp-servers';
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
];
export const mcpServerList:McpServerList={items:mcpServers};

export const mcpTestAnswer:McpTestResult={ok:true,error:null,server:{name:'filesystem-documents-archive',version:'2025.11.25'},elapsedMs:1840,tools:[
 ...['read_file','read_multiple_files','list_directory','list_directory_with_sizes','search_files','get_file_info','list_allowed_directories'].map(name=>({name,policy:'allow' as const,policySet:false,agentName:'mcp__filesystem-documents-archive__'+name,description:'Read the complete contents of a file from the file system. Handles various text encodings and provides detailed error messages if the file cannot be read.'})),
 ...['write_file','edit_file','create_directory','move_file'].map(name=>({name,policy:'allow' as const,policySet:false,agentName:null,description:name==='move_file'?'':'Create a new file or completely overwrite an existing file with new content.'})),
]};

const settle=async(page:Page)=>{await page.waitForTimeout(500);};
/** Opens the form of an existing server (by its name) or of a new one. */
export const openMcpForm=(name:string|null)=>async(page:Page)=>{
 if(name===null){await page.getByRole('button',{name:'MCP 서버 추가'}).click({timeout:5000});await page.getByRole('button',{name:'환경 변수 추가'}).click({timeout:5000});}
 else await page.locator('.mcp-server',{has:page.getByRole('heading',{name,exact:true})}).getByRole('button',{name:'편집',exact:true}).click({timeout:5000});
 await settle(page);
};
/** 연결 테스트 of the second server, answered with many tools (some left out by its allow/deny lists). */
export const testMcpServer=async(page:Page)=>{
 await page.route(url=>/^\/api\/mcp-servers\/[^/]+\/test$/.test(url.pathname),route=>route.fulfill({contentType:'application/json',body:JSON.stringify(mcpTestAnswer)}));
 await page.locator('.mcp-server').nth(1).getByRole('button',{name:'연결 테스트'}).click({timeout:5000});
 await page.locator('.mcp-test').waitFor({timeout:5000});
 await settle(page);
};
/** Every MCP-server view the audit opens. */
export const mcpAuditWindows=[
 // MCP servers live in the 도구·스킬 app (its first tab); 설정's old route only points there (control-panel-mcp-servers-moved).
 {id:'tools-skills-mcp',path:'/tools'},
 {id:'tools-skills-mcp-test',path:'/tools',prepare:testMcpServer},
 {id:'tools-skills-mcp-new',path:'/tools',prepare:openMcpForm(null)},
 {id:'tools-skills-mcp-edit-http',path:'/tools',prepare:openMcpForm('linear')},
 {id:'tools-skills-skills',path:'/tools?tab=skills'},
 {id:'control-panel-mcp-servers-moved',path:'/agent-settings/mcp-servers'},
];
