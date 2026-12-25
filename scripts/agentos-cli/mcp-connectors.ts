import {z} from 'zod';
import {McpGoogleClientBody,McpConnectorCheck,McpConnectorConnected,McpConnectorFinish,McpConnectorList,McpWorkspaceConnected,mcpConnectorById,mcpConnectorCategoryLabels,mcpConnectorStateLabels,mcpConnectorScopes,type McpConnectorValues} from '@agent-os/contracts/mcp-connectors';
import {McpOAuthStart} from '@agent-os/contracts/mcp-servers';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';

const usage='사용법: agentos mcp connectors list [검색어] | info ID | check ID 방식 [필드=값…] | add ID 방식 [필드=값…]\n       agentos mcp connectors workspace 제품ID… (예: gmail drive:write people)\n       agentos mcp connectors login 서버UUID | test 서버UUID\n       agentos mcp connectors google-client < Google에서_다운로드한_웹_클라이언트_JSON';
const path='/api/cli/mcp/connectors';
const List=McpConnectorList.extend({redirectUri:z.string()});

export async function mcpConnectorCommand(args:readonly string[],{home,io,json}:{home:string;io:CliIo;json:boolean}):Promise<number>{
 const [action='list',id,variant,...fields]=args;
 const print=(data:unknown,text:string)=>io.out(json?JSON.stringify(data,null,2):text);
 if(action==='help'||action==='--help'){io.out(usage);return 0;}
 const definition=id?mcpConnectorById(id):undefined;
 if(action==='info'&&definition){
  print(definition,[definition.title+' · '+definition.description,...definition.variants.filter(item=>!item.hidden).flatMap(item=>[
   '',item.id+' — '+item.title,item.description,...item.url?[item.url]:[],...item.docs?[item.docs.url]:[],...item.setup,
   ...item.scopes?['기본 범위: '+mcpConnectorScopes(item,{}).join(' ')]:[],...item.fields.filter(field=>field.kind!=='secret').map(field=>`${field.key}=${field.kind==='check'?'true/false':'값'} · ${field.label}`),
  ])].join('\n'));return 0;
 }
 if(!['list','login','test','workspace','check','add','google-client'].includes(action)){io.err(usage);return 2;}
 const {client}=await ControlClient.forHome(home);
 if(action==='google-client'){
  if(id){io.err(usage);return 2;}
  const input=await io.stdin?.();
  const file=z.object({web:z.object({client_id:z.string(),client_secret:z.string()})});
  let body:unknown;try{if(input&&input.length<=64_000){const {web}=file.parse(JSON.parse(input));body=McpGoogleClientBody.parse({clientId:web.client_id,clientSecret:web.client_secret});}}catch{/* do not print client contents */}
  if(!body){io.err('Google에서 다운로드한 웹 OAuth 클라이언트 JSON을 표준 입력으로 넣으세요. ADC 파일이 아닙니다.');return 2;}
  const result=await client.call('PUT',path+'/google-client',McpConnectorList.shape.google,body);
  print(result,'Google OAuth 클라이언트를 설정했습니다.');return 0;
 }
 if(action==='list'){
  const result=await client.call('GET',path,List),query=args.slice(1).join(' ').toLowerCase();
  const filtered=result.items.filter(item=>{const def=mcpConnectorById(item.id)!;return [item.id,def.title,def.description,mcpConnectorCategoryLabels[def.category],...def.variants.map(item=>item.title)].join(' ').toLowerCase().includes(query);});
  print({...result,items:filtered},[...filtered.flatMap(item=>{
   const def=mcpConnectorById(item.id)!;return [`${item.id} · ${def.title} · ${mcpConnectorStateLabels[item.state]}`, ...item.servers.map(server=>`  ${server.name} ${server.id}${server.auth==='needs-login'||server.auth==='expired'?' · 로그인 필요':''}`)];
  }),`Google 리디렉션 URI: ${result.redirectUri}`, ...result.google.configured?[]:['Google OAuth 클라이언트: 웹의 MCP 서버 › 관리 또는 google-client < client.json으로 한 번 설정하세요.']].join('\n'));return 0;
 }
 if(action==='login'||action==='test'){
  if(!id||!z.uuid().safeParse(id).success||variant){io.err(usage);return 2;}
  const base=path+'/servers/'+id;
  if(action==='login'){
   const started=await client.call('POST',base+'/login',McpOAuthStart,{});
   print(started,'브라우저에서 로그인: '+started.authorizationUrl+'\n마친 뒤: agentos mcp connectors test '+id);return 0;
  }
  const result=await client.call('POST',base+'/finish',McpConnectorFinish,{});
  print(result,result.test.ok?'연결 성공 · 도구 '+result.test.tools.length+'개':'연결 실패: '+result.test.error);return result.test.ok?0:1;
 }
 const next=(server:{name:string;id:string},login:boolean)=>`${server.name}: ${server.id} · ${login?'로그인 필요 — agentos mcp connectors login ':'연결 시험 — agentos mcp connectors test '}${server.id}`;
 if(action==='workspace'){
  const products=args.slice(1).map(input=>{const [product,suffix,extra]=input.split(':');if(!product||suffix!==undefined&&suffix!=='write'||extra!==undefined)throw new Error('제품 ID 또는 제품ID:write를 넣으세요.');return {variant:product,allowWrite:suffix==='write'};});
  const result=await client.call('POST',path+'/google-workspace/connect-products',McpWorkspaceConnected,{products});
  print(result,result.connections.map(({server,login})=>next(server,login)).join('\n'));return 0;
 }
 const chosen=definition?.variants.find(item=>item.id===variant);
 if(!chosen||!definition){io.err(id==='figma'&&variant==='remote'?'Figma 원격 서버는 승인된 클라이언트 전용입니다. figma desktop을 사용하세요.':usage);return 2;}
 const values:McpConnectorValues={};
 for(const field of fields){
  const equals=field.indexOf('='),key=field.slice(0,equals),input=field.slice(equals+1),spec=chosen.fields.find(item=>item.key===key);
  if(equals<1||!spec||spec.kind==='secret'){io.err('알 수 없거나 터미널에서 입력할 수 없는 필드입니다. 비밀 값은 웹에서 설정하세요.');return 2;}
  if(spec.kind==='check'&&!['true','false'].includes(input)){io.err(key+'에는 true 또는 false를 넣으세요.');return 2;}
  values[key]=spec.kind==='check'?input==='true':spec.kind==='services'?input.split(','):input;
 }
 if(action==='check'){
  const result=await client.call('POST',path+'/'+definition.id+'/check',McpConnectorCheck,{variant,values});
  print(result,[...result.requirements.map(item=>`${item.ok?'✓':'✗'} ${item.label}: ${item.detail??''} ${item.help??''}`),result.ok?'준비됨':'준비 조건을 확인하세요.'].join('\n'));return result.ok?0:1;
 }
 const result=await client.call('POST',path+'/'+definition.id+'/connect',McpConnectorConnected,{variant,values});
 print(result,next(result.server,result.login));return 0;
}
