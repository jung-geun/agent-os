import {z} from 'zod';
import {ExternalAgentScope,ExternalAgentTestResult,McpClientCreated,McpClientView,McpSettings,McpStatus,a2aConnectExamples,externalAgentScopeLabels,checkMcpConnection,mcpCheckCommand,mcpConnectionUrl,mcpConnectExamples,mcpDefaultEnv,mcpEnvHint,mcpEnvNameOk,mcpProxyHint,mcpEndpointPath,a2aEndpointPath,type ExternalAgentConnection,type ExternalAgentKind} from '@agent-os/contracts/mcp-agent';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';

/*
 * `agentos mcp` and `agentos a2a`: the two inbound connections of external agents (apps/control/src/mcp-agent.ts, a2a-agent.ts,
 * docs/mcp-server.md) from the terminal, through the CLI routes (/api/cli/mcp*, /api/cli/a2a*, owner CLI token on the loopback).
 * Each has its own switch, network scope and tokens; a command of one never changes the other or the API tokens.
 */
const usageOf=(kind:ExternalAgentKind)=>[
 '사용법: agentos '+kind+' status [--json] | enable | disable',
 '       agentos '+kind+' scope [local|tailnet|public [--yes]]   접속 범위 보기·바꾸기 (이 Mac만 | +tailnet | +공개 주소)',
 '       agentos '+kind+' test [--via local|tailnet|public] [--token 토큰]   연결을 단계별로 확인',
 '       agentos '+kind+' token create 이름 [--read] [--trusted] [--root 폴더]… [--mode acceptEdits|manual|plan|dontAsk|auto]… [--days N|--no-expiry] [--rate N] [--concurrent N]',
 '       agentos '+kind+' token list [--json] | token revoke ID',
 ...kind==='mcp'?['       agentos mcp connect [--remote | --url URL] [--env NAME] [--json]',
  '       agentos mcp check [--remote | --url URL] [--env NAME] [--json]',
  '       agentos mcp connectors help   외부 서비스 커넥터 찾아보기·연결']:
  ['       agentos a2a connect [--token 토큰]   연결 예시'],
].join('\n');
const kindName={mcp:'MCP',a2a:'A2A'} as const;
const Revoked=z.object({revoked:z.literal(true),item:McpClientView}).loose();
const stateLabel={active:'사용 중',expired:'만료',revoked:'폐기됨'} as const;

export function clientsTable(items:readonly McpClientView[]):string[]{
 if(!items.length)return ['발급한 클라이언트 토큰이 없습니다. token create 이름 으로 만드세요.'];
 return items.map(item=>[item.id,item.name,item.access==='read'?'읽기(agent:read)':'작업(agent)',item.trust==='trusted'?'신뢰':'일반',stateLabel[item.state],
  '모드 '+item.allowedModes.join('/'),item.allowedRoots?'폴더 '+item.allowedRoots.join(', '):'폴더 제한 없음',
  item.expiresAt?'만료 '+item.expiresAt.slice(0,10):'만료 없음','태스크 '+item.tasks+'개',item.lastUsedAt?'마지막 '+item.lastUsedAt.slice(0,16).replace('T',' '):'사용 안 함'].join('  '));
}
/** Copyable templates, independent of token issuance. */
export function connectText(url:string,env=mcpDefaultEnv):string{
 const examples=mcpConnectExamples(url,env);
 return ['MCP 주소: '+url,'',
  '■ Codex (~/.codex/config.toml)',examples.codex,'',
  '■ Claude Code (.mcp.json)',examples.claudeCode,'',
  '■ 일반 MCP 클라이언트 (JSON 설정, Streamable HTTP)',examples.json,'',
  '클라이언트를 실행하는 환경에서 '+env+'에 토큰을 설정한 뒤 Codex 또는 Claude Code를 다시 시작하세요.',mcpEnvHint,
  '이 Mac 밖에서는 --remote 또는 --url URL을 쓰세요. MCP 접속 범위에서 따로 열어야 하며 외부 접속은 기본 꺼짐입니다.',
  '확인 (클라이언트 컴퓨터에서): '+mcpCheckCommand(url,env),mcpProxyHint,
 ].join('\n');
}
export function a2aConnectText(origin:string,token?:string):string{
 const examples=a2aConnectExamples(origin,token);
 return ['에이전트 카드: '+examples.card,'A2A 주소: '+examples.endpoint+' (JSON-RPC, A2A 1.0)','','■ 첫 요청 (curl)',examples.curl,'',
  '이 Mac 밖에서 연결하려면 접속 범위를 열어야 합니다: agentos a2a scope tailnet (또는 public). API 토큰의 접속 범위와는 별개입니다.'].join('\n');
}
const networkLabel={local:'이 Mac',tailnet:'tailnet',public:'공개 주소'} as const;
/** Which networks can connect now, and the address to use from each. */
export function networksText(connection:ExternalAgentConnection):string[]{
 return ['접속 범위: '+externalAgentScopeLabels[connection.scope],
  ...connection.networks.map(item=>'  '+(item.allowed?'열림':'닫힘')+'  '+networkLabel[item.network]+'  '+(item.cardUrl??item.url??item.note??'')),
  ...connection.migrated?['  업데이트 전에 연결되던 범위(API 토큰 설정)를 '+connection.migrated.at.slice(0,10)+'에 한 번 이어받았습니다. 이제 API 토큰 설정과 따로 움직입니다.']:[]];
}
const stepMark={ok:'✓',warning:'!',failed:'✗',skipped:'-'} as const;
export const testText=(result:ExternalAgentTestResult)=>[...result.url?['주소: '+result.url]:[],...result.steps.map(step=>stepMark[step.state]+' '+step.label+': '+step.detail),result.ok?'연결할 수 있습니다.':'연결할 수 없습니다. ✗ 표시된 단계를 고친 뒤 다시 시험하세요.'].join('\n');

export async function mcpCommand(argv:readonly string[],{home,io,kind='mcp'}:{home:string;io:CliIo;kind?:ExternalAgentKind}):Promise<number>{
 const usage=usageOf(kind),label=kindName[kind],api='/api/cli/'+kind;
 const args=[...argv];
 const homeIndex=args.indexOf('--home');if(homeIndex>=0)args.splice(homeIndex,2);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const takeAll=(name:string)=>{const values:string[]=[];for(let index=args.indexOf(name);index>=0;index=args.indexOf(name)){const value=args[index+1];if(value===undefined||value.startsWith('--'))throw new Error(name+' 뒤에 값이 필요합니다.');values.push(value);args.splice(index,2);}return values;};
 const take=(name:string)=>takeAll(name).at(-1);
 const flag=(name:string)=>{const index=args.indexOf(name);if(index<0)return false;args.splice(index,1);return true;};
 const number=(name:string)=>{const value=take(name);if(value===undefined)return undefined;const parsed=Number(value);if(!Number.isInteger(parsed)||parsed<1)throw new Error(name+'에는 1 이상의 정수가 필요합니다.');return parsed;};
 const json=flag('--json');
 const action=args[0]??'status';
 if(action==='help'||action==='--help'||action==='-h'){io.out(usage);return 0;}
 if(kind==='mcp'&&action==='connectors'){const {mcpConnectorCommand}=await import('./mcp-connectors.ts');return mcpConnectorCommand(args.slice(1),{home,io,json});}
 if(kind==='mcp'&&(action==='connect'||action==='check')){
  const setup=action==='connect',explicit=take('--url'),remote=flag('--remote');
  const env=take('--env')??(setup?mcpDefaultEnv:undefined);
  if(env!==undefined&&!mcpEnvNameOk(env)){io.err(mcpEnvHint);return 2;}
  if(args.length!==1||explicit&&remote){io.err(usage);return 2;}
  let address=explicit;
  if(!address){
   const {client,endpoint}=await ControlClient.forHome(home);
   address=remote?(await client.call('GET',api,McpStatus)).connection?.networks.find(row=>row.network==='public'&&row.url)?.url??undefined:'http://127.0.0.1:'+endpoint.port+mcpEndpointPath;
   if(!address){io.err('설정 → 원격 접속에 실행 중인 공개 주소가 없습니다. --url로 실제 주소를 지정하세요.');return 2;}
  }
  const url=mcpConnectionUrl(address,setup);
  if(setup){
   if(url.pathname!==mcpEndpointPath){io.err('외부 에이전트 MCP 주소는 /mcp/agent입니다.');return 2;}
   io.out(json?JSON.stringify({url:url.href,...mcpConnectExamples(url.href,env)},null,2):connectText(url.href,env));
   return 0;
  }
  const token=env?process.env[env]:undefined;
  if(env&&!token){io.err('지정한 환경 변수가 비어 있습니다. 클라이언트 실행 환경에서 토큰을 먼저 설정하세요.');return 2;}
  const result=await checkMcpConnection(url,token);
  io.out(json?JSON.stringify(result):[result.code,result.status?'HTTP '+result.status:'',result.hint].filter(Boolean).join(' · '));
  return result.code==='connected'||result.code==='missing_token'&&!token?0:1;
 }
 const rest=args.slice(1);
 const {client,endpoint}=await ControlClient.forHome(home);
 const origin='http://127.0.0.1:'+endpoint.port;
 const url=origin+(kind==='mcp'?mcpEndpointPath:a2aEndpointPath);
 const connectionText=(value?:string)=>kind==='mcp'?connectText(url):a2aConnectText(origin,value);
 if(action==='status'){
  if(rest.length){io.err(usage);return 2;}
  const status=await client.call('GET',api,McpStatus);
  if(json){io.out(JSON.stringify(status,null,2));return 0;}
  io.out(['외부 에이전트('+label+'): '+(status.enabled?'켜짐':'꺼짐 (agentos '+kind+' enable 로 켭니다)'),...status.connection?networksText(status.connection):['주소: '+url],'',...clientsTable(status.items),
   ...status.recent.length?['','최근 요청:',...status.recent.slice(0,10).map(entry=>[entry.at.slice(0,19).replace('T',' '),entry.clientName,entry.tool,entry.taskId??'',entry.ok?'성공':'실패 '+(entry.code??'')].join('  '))]:[]].join('\n'));
  return 0;
 }
 if(action==='enable'||action==='disable'){
  if(rest.length){io.err(usage);return 2;}
  const saved=await client.call('PUT',api+'/settings',McpSettings,{enabled:action==='enable'});
  io.out(json?JSON.stringify(saved):saved.enabled?'외부 에이전트('+label+') 연결을 켰습니다. 주소: '+url:'외부 에이전트('+label+') 연결을 껐습니다. 이제 모든 요청이 404를 받습니다.');
  return 0;
 }
 if(action==='scope'){
  const yes=flag('--yes'),[wanted,...extra]=rest;
  if(extra.length){io.err(usage);return 2;}
  if(!wanted){
   const {connection}=await client.call('GET',api,McpStatus);
   if(!connection){io.err('이 AgentOS에는 별도 접속 범위 설정이 없습니다.');return 1;}
   io.out(json?JSON.stringify(connection,null,2):networksText(connection).join('\n'));return 0;
  }
  if(!['local','tailnet','public'].includes(wanted)){io.err(usage);return 2;}
  if(wanted==='public'&&!yes){io.err('공개 주소까지 열면 인터넷 어디서든 '+label+' 토큰만 있으면 작업을 맡길 수 있습니다. 계속하려면 --yes를 붙이세요.');return 1;}
  const saved=await client.call('PUT',api+'/scope',z.object({scope:ExternalAgentScope}).loose(),{scope:wanted,confirm:yes});
  io.out(json?JSON.stringify(saved):label+' 접속 범위를 바꿨습니다: '+externalAgentScopeLabels[saved.scope]+'. API 토큰과 '+(kind==='mcp'?'A2A':'MCP')+' 범위는 그대로입니다.');
  return 0;
 }
 if(action==='test'){
  const via=take('--via')??'local',given=take('--token');
  if(rest.length>0&&args.length>1||!['local','tailnet','public'].includes(via)){io.err(usage);return 2;}
  const result=await client.call('POST',api+'/test',ExternalAgentTestResult,{via,...given?{token:given}:{}});
  io.out(json?JSON.stringify(result,null,2):testText(result));
  return result.ok?0:1;
 }
 if(action==='connect'){
  const token=take('--token');
  if(rest.length){io.err(usage);return 2;}
  io.out(json?JSON.stringify(a2aConnectExamples(origin,token),null,2):connectionText(token));
  return 0;
 }
 if(action==='token'||action==='tokens'){
  const [sub='list',...more]=rest;
  if(sub==='list'||sub==='ls'){
   if(more.length){io.err(usage);return 2;}
   const status=await client.call('GET',api,McpStatus);
   io.out(json?JSON.stringify(status.items,null,2):clientsTable(status.items).join('\n'));
   return 0;
  }
  if(sub==='create'||sub==='add'){
   const read=flag('--read'),trusted=flag('--trusted'),noExpiry=flag('--no-expiry');
   const roots=takeAll('--root'),modes=takeAll('--mode'),days=number('--days'),rate=number('--rate'),concurrent=number('--concurrent');
   const name=more.join(' ').trim();
   if(!name){io.err(usage);return 2;}
   if(noExpiry&&days!==undefined){io.err('--days와 --no-expiry는 함께 쓸 수 없습니다.');return 2;}
   const body={name,access:read?'read':'agent',trust:trusted?'trusted':'standard',...roots.length?{allowedRoots:roots}:{},...modes.length?{allowedModes:modes}:{},
    ...noExpiry?{expiresInDays:null}:days!==undefined?{expiresInDays:days}:{},...rate!==undefined?{rateLimitPerMinute:rate}:{},...concurrent!==undefined?{maxConcurrent:concurrent}:{}};
   const created=await client.call('POST',api+'/clients',McpClientCreated,body);
   if(json){io.out(JSON.stringify(created,null,2));return 0;}
   io.out(['토큰을 만들었습니다: '+clientsTable([created.item])[0],'','토큰 (지금 한 번만 보여 줍니다 — 안전한 곳에 복사하세요):',created.token,'',connectionText(created.token)].join('\n'));
   return 0;
  }
  if(sub==='revoke'||sub==='rm'||sub==='delete'){
   if(more.length!==1){io.err('사용법: agentos '+kind+' token revoke ID');return 2;}
   const revoked=await client.call('DELETE',api+'/clients/'+encodeURIComponent(more[0]!),Revoked);
   io.out(json?JSON.stringify(revoked.item,null,2):'폐기했습니다: '+revoked.item.name+' ('+revoked.item.id+'). 이 토큰의 요청은 바로 401을 받습니다.');
   return 0;
  }
 }
 io.err(usage);
 return 2;
}
