import {z} from 'zod';
import {McpClientCreated,McpClientView,McpSettings,McpStatus,mcpConnectExamples,mcpEndpointPath} from '@agent-os/contracts/mcp-agent';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';

/*
 * `agentos mcp`: external agents' MCP access (apps/control/src/mcp-agent.ts, docs/mcp-server.md) from the terminal, through the CLI
 * routes (/api/cli/mcp*, owner CLI token on the loopback).
 *   status [--json] · enable · disable · token create NAME [--read] [--trusted] [--root 폴더]… [--mode acceptEdits|manual|plan|auto]…
 *   [--days N|--no-expiry] [--rate N] [--concurrent N] · token list [--json] · token revoke ID · connect [--token TOKEN]
 */
const usage=[
 '사용법: agentos mcp status [--json] | enable | disable',
 '       agentos mcp token create 이름 [--read] [--trusted] [--root 폴더]… [--mode acceptEdits|manual|plan|auto]… [--days N|--no-expiry] [--rate N] [--concurrent N]',
 '       agentos mcp token list [--json] | token revoke ID',
 '       agentos mcp connect [--token 토큰]   Claude Code·Codex·일반 MCP 클라이언트 연결 예시',
].join('\n');
const Revoked=z.object({revoked:z.literal(true),item:McpClientView}).loose();
const stateLabel={active:'사용 중',expired:'만료',revoked:'폐기됨'} as const;

export function clientsTable(items:readonly McpClientView[]):string[]{
 if(!items.length)return ['발급한 MCP 클라이언트 토큰이 없습니다. agentos mcp token create 이름 으로 만드세요.'];
 return items.map(item=>[item.id,item.name,item.access==='read'?'읽기(agent:read)':'작업(agent)',item.trust==='trusted'?'신뢰':'일반',stateLabel[item.state],
  '모드 '+item.allowedModes.join('/'),item.allowedRoots?'폴더 '+item.allowedRoots.join(', '):'폴더 제한 없음',
  item.expiresAt?'만료 '+item.expiresAt.slice(0,10):'만료 없음','태스크 '+item.tasks+'개',item.lastUsedAt?'마지막 '+item.lastUsedAt.slice(0,16).replace('T',' '):'사용 안 함'].join('  '));
}
/** The connection examples for a URL (and a token, else a placeholder). */
export function connectText(url:string,token?:string):string{
 const examples=mcpConnectExamples(url,token);
 return ['MCP 주소: '+url,'',
  '■ Claude Code',examples.claudeCode,'',
  '■ Codex (~/.codex/config.toml)',examples.codex,'',
  '■ 일반 MCP 클라이언트 (JSON 설정, Streamable HTTP)',examples.json,'',
  '이 Mac 밖(tailnet·외부 프록시)에서 연결할 때는 주소의 origin을 원격 접속 주소로 바꾸세요. 접속 허용 범위는 설정 → API 토큰을 따릅니다.',
 ].join('\n');
}

export async function mcpCommand(argv:readonly string[],{home,io}:{home:string;io:CliIo}):Promise<number>{
 const args=[...argv];
 const homeIndex=args.indexOf('--home');if(homeIndex>=0)args.splice(homeIndex,2);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const takeAll=(name:string)=>{const values:string[]=[];for(let index=args.indexOf(name);index>=0;index=args.indexOf(name)){const value=args[index+1];if(value===undefined||value.startsWith('--'))throw new Error(name+' 뒤에 값이 필요합니다.');values.push(value);args.splice(index,2);}return values;};
 const take=(name:string)=>takeAll(name).at(-1);
 const flag=(name:string)=>{const index=args.indexOf(name);if(index<0)return false;args.splice(index,1);return true;};
 const number=(name:string)=>{const value=take(name);if(value===undefined)return undefined;const parsed=Number(value);if(!Number.isInteger(parsed)||parsed<1)throw new Error(name+'에는 1 이상의 정수가 필요합니다.');return parsed;};
 const json=flag('--json');
 const [action='status',...rest]=args;
 if(action==='help'||action==='--help'||action==='-h'){io.out(usage);return 0;}
 const {client,endpoint}=await ControlClient.forHome(home);
 const url='http://127.0.0.1:'+endpoint.port+mcpEndpointPath;
 if(action==='status'){
  if(rest.length){io.err(usage);return 2;}
  const status=await client.call('GET','/api/cli/mcp',McpStatus);
  if(json){io.out(JSON.stringify(status,null,2));return 0;}
  io.out(['외부 에이전트(MCP): '+(status.enabled?'켜짐':'꺼짐 (agentos mcp enable 로 켭니다)'),'주소: '+url,'',...clientsTable(status.items),
   ...status.recent.length?['','최근 요청:',...status.recent.slice(0,10).map(entry=>[entry.at.slice(0,19).replace('T',' '),entry.clientName,entry.tool,entry.taskId??'',entry.ok?'성공':'실패 '+(entry.code??'')].join('  '))]:[]].join('\n'));
  return 0;
 }
 if(action==='enable'||action==='disable'){
  if(rest.length){io.err(usage);return 2;}
  const saved=await client.call('PUT','/api/cli/mcp/settings',McpSettings,{enabled:action==='enable'});
  io.out(json?JSON.stringify(saved):saved.enabled?'외부 에이전트(MCP) 연결을 켰습니다. 주소: '+url:'외부 에이전트(MCP) 연결을 껐습니다. 이제 모든 요청이 404를 받습니다.');
  return 0;
 }
 if(action==='connect'){
  const token=take('--token');
  if(rest.length){io.err(usage);return 2;}
  io.out(json?JSON.stringify({url,...mcpConnectExamples(url,token)},null,2):connectText(url,token));
  return 0;
 }
 if(action==='token'||action==='tokens'){
  const [sub='list',...more]=rest;
  if(sub==='list'||sub==='ls'){
   if(more.length){io.err(usage);return 2;}
   const status=await client.call('GET','/api/cli/mcp',McpStatus);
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
   const created=await client.call('POST','/api/cli/mcp/clients',McpClientCreated,body);
   if(json){io.out(JSON.stringify(created,null,2));return 0;}
   io.out(['토큰을 만들었습니다: '+clientsTable([created.item])[0],'','토큰 (지금 한 번만 보여 줍니다 — 안전한 곳에 복사하세요):',created.token,'',connectText(url,created.token)].join('\n'));
   return 0;
  }
  if(sub==='revoke'||sub==='rm'||sub==='delete'){
   if(more.length!==1){io.err('사용법: agentos mcp token revoke ID');return 2;}
   const revoked=await client.call('DELETE','/api/cli/mcp/clients/'+encodeURIComponent(more[0]!),Revoked);
   io.out(json?JSON.stringify(revoked.item,null,2):'폐기했습니다: '+revoked.item.name+' ('+revoked.item.id+'). 이 토큰의 요청은 바로 401을 받습니다.');
   return 0;
  }
 }
 io.err(usage);
 return 2;
}
