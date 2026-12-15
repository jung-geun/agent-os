import {z} from 'zod';
import {ToolRule,toolRuleScopeLabels,toolRuleText} from '@agent-os/contracts/tool-permissions';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';

/*
 * `agentos permissions`: the owner's tool permission rules (apps/control/src/tool-permission-store.ts) from the terminal, through the
 * CLI routes (/api/cli/tool-permissions, owner CLI token on the loopback).
 *   list [--json] · add RULE [--deny] [--scope global|session|project --id ID] [--note 메모] · rm ID · allow ID · deny ID
 */
const usage='사용법: agentos permissions [list] [--json] | add RULE [--deny] [--scope global|session|project --id ID] [--note 메모] | rm ID | allow ID | deny ID';
const Rules=z.object({rules:z.array(ToolRule)}).loose();

export function rulesTable(rules:readonly ToolRule[]):string[]{
 if(!rules.length)return ['도구 허용 규칙이 없습니다. 확인 카드에서 "항상 허용"을 고르거나 agentos permissions add 로 만드세요.'];
 return rules.map(rule=>[rule.id,rule.effect==='deny'?'거부':'허용',toolRuleText(rule),rule.scope==='global'?'전역':toolRuleScopeLabels[rule.scope]+(rule.scopeLabel?' '+rule.scopeLabel:rule.scopeId?' '+rule.scopeId:''),rule.uses+'회',rule.lastUsedAt?'마지막 '+rule.lastUsedAt.slice(0,16).replace('T',' '):'사용 안 함'].join('  '));
}

export async function permissionsCommand(argv:readonly string[],{home,io}:{home:string;io:CliIo}):Promise<number>{
 const args=[...argv];
 const take=(name:string)=>{const index=args.indexOf(name);if(index<0)return undefined;const value=args[index+1];args.splice(index,2);if(value===undefined||value.startsWith('--'))throw new Error(name+' 뒤에 값이 필요합니다.');return value;};
 const flag=(name:string)=>{const index=args.indexOf(name);if(index<0)return false;args.splice(index,1);return true;};
 const homeIndex=args.indexOf('--home');if(homeIndex>=0)args.splice(homeIndex,2);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const json=flag('--json'),deny=flag('--deny'),scope=take('--scope'),id=take('--id'),note=take('--note');
 const [action='list',...rest]=args;
 const {client}=await ControlClient.forHome(home);
 if(action==='list'||action==='ls'){
  if(rest.length){io.err(usage);return 2;}
  const {rules}=await client.call('GET','/api/cli/tool-permissions',Rules);
  io.out(json?JSON.stringify(rules,null,2):rulesTable(rules).join('\n'));
  return 0;
 }
 if(action==='add'){
  const rule=rest.join(' ').trim();
  if(!rule){io.err(usage);return 2;}
  if(scope&&!['global','session','project'].includes(scope)){io.err('--scope는 global, session, project 중 하나입니다.');return 2;}
  if(scope&&scope!=='global'&&!id){io.err('--scope '+scope+'에는 --id(대화 ID 또는 프로젝트 ID)가 필요합니다.');return 2;}
  const created=await client.call('POST','/api/cli/tool-permissions',ToolRule,{rule,effect:deny?'deny':'allow',scope:scope??'global',...id?{scopeId:id}:{},...note?{note}:{}});
  io.out(json?JSON.stringify(created,null,2):'추가했습니다: '+rulesTable([created])[0]);
  return 0;
 }
 if(action==='rm'||action==='remove'||action==='delete'){
  if(rest.length!==1){io.err('사용법: agentos permissions rm ID');return 2;}
  const removed=await client.call('DELETE','/api/cli/tool-permissions/'+encodeURIComponent(rest[0]!),ToolRule);
  io.out(json?JSON.stringify(removed,null,2):'지웠습니다: '+toolRuleText(removed)+' ('+removed.id+')');
  return 0;
 }
 if(action==='allow'||action==='deny'){
  if(rest.length!==1){io.err('사용법: agentos permissions '+action+' ID');return 2;}
  const changed=await client.call('PUT','/api/cli/tool-permissions/'+encodeURIComponent(rest[0]!),ToolRule,{effect:action});
  io.out(json?JSON.stringify(changed,null,2):'바꿨습니다: '+rulesTable([changed])[0]);
  return 0;
 }
 io.err(usage);
 return 2;
}
