// 설정 → 외부 에이전트 연결 for ui-window-audit.test.ts: MCP open and used, A2A open to the tailnet, both off, and the connection test's
// answers. Every name, address and token id is fake.
type Page=import('playwright').Page;
import type {ExternalAgentConnection,ExternalAgentKind,ExternalAgentTestResult,McpClientView,McpStatus} from '@agent-os/contracts/mcp-agent';

const at='2026-12-23T01:20:00.000Z';
const local='http://127.0.0.1:4310',tailnet='https://owner-mac.tailnet-1234.ts.net',site='https://agentos.a-rather-long-public-host-name.example.com';
const endpoint={mcp:'/mcp/agent',a2a:'/a2a'} as const,card='/.well-known/agent-card.json';
const connection=(kind:ExternalAgentKind,scope:ExternalAgentConnection['scope'],on:boolean,extra:Partial<ExternalAgentConnection>={}):ExternalAgentConnection=>({kind,scope,migrated:null,
 networks:([['local',local,true],['tailnet',tailnet,scope!=='local'],['public',site,scope==='public']] as const).map(([network,origin,open])=>({network,allowed:on&&open,url:origin+endpoint[kind],cardUrl:kind==='a2a'?origin+card:null,note:null})),...extra});
const client=(kind:ExternalAgentKind,id:string,name:string,extra:Partial<McpClientView>={}):McpClientView=>({id,name,access:'agent',scope:'agent',trust:'standard',prefix:'aos_'+kind+'_'+id,allowedRoots:null,allowedModes:['acceptEdits','manual','plan'],
 rateLimitPerMinute:60,maxConcurrent:2,createdAt:at,expiresAt:'2027-03-23T01:20:00.000Z',revokedAt:null,lastUsedAt:at,state:'active',tasks:12,...extra});
const limits={maxActive:30,maxWaitSec:600,globalConcurrent:8};
const status=(kind:ExternalAgentKind,enabled:boolean,items:McpClientView[],where:ExternalAgentConnection):McpStatus=>({enabled,path:endpoint[kind],items,limits,connection:where,
 recent:enabled?[
  {at,clientId:'fakeclient01',clientName:'노트북의 Claude Code',tool:kind==='mcp'?'agentos_task_create':'SendStreamingMessage',taskId:'11111111-1111-4111-8111-111111111111',runId:null,ok:true,code:null},
  {at,clientId:'',clientName:'',tool:'auth',taskId:null,runId:null,ok:false,code:'invalid_token'}]:[]});

export const mcpAgentStatus=status('mcp',true,[
 client('mcp','fakeclient01','노트북의 Claude Code',{trust:'trusted',allowedModes:['auto','acceptEdits','manual','plan'],allowedRoots:['/Users/owner/Documents/Projects/very-long-directory-name-for-wrapping']}),
 client('mcp','fakeclient02','읽기 전용 대시보드 — 회의실 화면',{access:'read',scope:'agent:read',tasks:0,lastUsedAt:null,expiresAt:null}),
 client('mcp','fakeclient03','지난달 시험용',{state:'revoked',revokedAt:at}),
],connection('mcp','tailnet',true,{migrated:{at,scope:'tailnet'}}));
Object.assign(mcpAgentStatus,{oauth:{enabled:true,forced:false,url:local+endpoint.mcp}});
export const a2aAgentStatus=status('a2a',true,[client('a2a','fakeclient04','조사 에이전트')],connection('a2a','public',true));

/** Both connections as a new install has them; no address beyond this Mac. */
export const externalAgentsOff=(_method:string,pathname:string)=>{
 const kind=/^\/api\/(mcp|a2a)-agent$/.exec(pathname)?.[1] as ExternalAgentKind|null;
 if(!kind)return null;
 const base=connection(kind,'local',false);
 return {body:status(kind,false,[],{...base,networks:base.networks.map(item=>item.network==='local'?item:{...item,url:null,cardUrl:null,note:item.network==='tailnet'?'tailnet 주소가 없습니다. 설정 → 원격 접속에서 Tailscale Serve를 연결하세요.':'공개 주소가 없습니다. 설정 → 원격 접속에서 공개 주소를 정하세요.'})})};
};
const step=(id:ExternalAgentTestResult['steps'][number]['id'],label:string,state:ExternalAgentTestResult['steps'][number]['state'],detail:string)=>({id,label,state,detail});
const tests:Record<ExternalAgentKind,ExternalAgentTestResult>={
 mcp:{ok:true,kind:'mcp',url:local+endpoint.mcp,steps:[step('enabled','연결 켜짐','ok','켜져 있습니다.'),step('scope','접속 범위','ok','지금 연결할 수 있는 곳: 이 Mac + tailnet.'),
  step('token','토큰','warning','인증은 정상이지만 발급한 MCP 토큰이 없습니다. 클라이언트를 연결하려면 토큰을 발급하세요.'),step('initialize','초기화(initialize)','ok','서버 agentos가 응답했습니다.'),step('tools','도구 목록','ok','도구 6개 (읽기 전용 토큰에 보이는 것)')]},
 a2a:{ok:false,kind:'a2a',url:site+endpoint.a2a,steps:[step('enabled','연결 켜짐','ok','켜져 있습니다.'),step('scope','접속 범위','ok','지금 연결할 수 있는 곳: 이 Mac + tailnet + 공개 주소(인터넷·LAN 프록시).'),
  step('card','에이전트 카드','failed','agentos.a-rather-long-public-host-name.example.com — 보안 연결(TLS)에 실패했습니다: 인증서 만료. 서버 인증서와 http/https를 확인하세요.'),step('token','토큰','skipped','앞 단계에서 멈춰 확인하지 않았습니다.'),step('tools','작업 목록(ListTasks)','skipped','앞 단계에서 멈춰 확인하지 않았습니다.')]},
};
const settle=(page:Page)=>page.waitForTimeout(300);
/** Presses both sections' connection test: MCP passes with a warning, A2A stops at the card. */
const runTests=async(page:Page)=>{
 await page.route(url=>/^\/api\/(?:mcp|a2a)-agent\/test$/.test(url.pathname),route=>route.fulfill({contentType:'application/json',body:JSON.stringify(tests[new URL(route.request().url()).pathname.includes('/a2a')?'a2a':'mcp'])}));
 for(const name of ['MCP','A2A']){await page.getByRole('button',{name:name+' 연결 시험',exact:true}).click({timeout:5000});await page.getByRole('list',{name:name.toLowerCase()+' 연결 시험 결과'}).waitFor({timeout:5000});}
 await settle(page);
};
/** Everything folded away is opened: issuing, connecting, recent calls. */
const openAll=async(page:Page)=>{for(const summary of await page.locator('.external-agent-more>summary').all())await summary.click({timeout:5000});await settle(page);};
/** A token just issued, shown once with its connection lines. */
const issued=async(page:Page)=>{
 const shown=['aos','a2a','fakeclient05','x'.repeat(43)].join('_');
 await page.route(url=>url.pathname==='/api/a2a-agent/clients',route=>route.fulfill({status:201,contentType:'application/json',body:JSON.stringify({token:shown,item:client('a2a','fakeclient05','조사 에이전트 2')})}));
 await page.locator('.external-agent-more>summary',{hasText:'A2A 토큰 발급'}).click({timeout:5000});
 const form=page.getByRole('form',{name:'A2A 클라이언트 토큰 발급'});
 await form.getByLabel('클라이언트 이름').fill('조사 에이전트 2',{timeout:5000});await form.getByRole('button',{name:'토큰 발급'}).click({timeout:5000});
 await page.locator('.api-token-issued').waitFor({timeout:5000});await settle(page);
};
const path='/agent-settings/mcp-agent';
export const externalAgentAuditWindows=[
 {id:'control-panel-external-agents',path},
 {id:'control-panel-external-agents-off',path,answer:externalAgentsOff},
 {id:'control-panel-external-agents-test',path,prepare:runTests},
 {id:'control-panel-external-agents-open',path,prepare:openAll},
 {id:'control-panel-external-agents-issued',path,prepare:issued},
];
