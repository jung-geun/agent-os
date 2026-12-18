import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {z} from 'zod';
import {NativeSessionSummary} from '@agent-os/contracts/native-agent';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';

/*
 * `agentos session`: conversation management from the terminal, through the CLI routes (owner CLI token on the loopback).
 *   list [--archived] [--json] · pin|unpin ID · archive|unarchive ID · delete ID [--yes] · export ID [--format md|html] [--out FILE]
 *   import FILE|FOLDER [--again]   (Claude Code and Codex session files; read only)
 * ID is the full conversation id or a prefix of at least 6 characters that names exactly one.
 */
const usage='사용법: agentos session [list [--archived]] | pin|unpin ID | archive|unarchive ID | delete ID [--yes] | export ID [--format md|html] [--out 파일] | import 파일|폴더 [--again]';
const List=z.object({items:z.array(NativeSessionSummary)});
const Imported=z.object({items:z.array(z.object({path:z.string(),sessionId:z.string().optional(),skipped:z.string().optional(),turns:z.number().optional(),tools:z.number().optional()}))});
const Exported=z.object({body:z.string(),filename:z.string()});

export function sessionRow(item:z.infer<typeof NativeSessionSummary>):string{
 return [item.id.slice(0,8),item.pinnedAt?'📌':item.archivedAt?'🗄':'  ',(item.lastState??'-').padEnd(9),item.updatedAt.slice(0,16).replace('T',' '),item.title].join('  ');
}

export async function sessionCommand(argv:readonly string[],{home,io}:{home:string;io:CliIo}):Promise<number>{
 const args=[...argv];
 const take=(name:string)=>{const index=args.indexOf(name);if(index<0)return undefined;const value=args[index+1];args.splice(index,2);if(value===undefined||value.startsWith('--'))throw new Error(name+' 뒤에 값이 필요합니다.');return value;};
 const flag=(name:string)=>{const index=args.indexOf(name);if(index<0)return false;args.splice(index,1);return true;};
 const homeIndex=args.indexOf('--home');if(homeIndex>=0)args.splice(homeIndex,2);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const json=flag('--json'),archived=flag('--archived'),yes=flag('--yes'),again=flag('--again'),format=take('--format')??'md',out=take('--out');
 const [action='list',...rest]=args;
 const {client}=await ControlClient.forHome(home);
 const resolveId=async(ref:string|undefined):Promise<string|null>=>{
  if(!ref){io.err(usage);return null;}
  if(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref))return ref.toLowerCase();
  if(!/^[0-9a-f]{6,}$/i.test(ref)){io.err('대화 ID(또는 6자 이상의 앞부분)를 주세요: '+ref);return null;}
  const found=[...(await client.call('GET','/api/cli/sessions',List)).items,...(await client.call('GET','/api/cli/sessions?archived=only',List)).items].filter(item=>item.id.startsWith(ref.toLowerCase()));
  if(found.length!==1){io.err(found.length?'앞부분이 겹칩니다. 더 길게 쓰세요: '+found.map(item=>item.id.slice(0,12)).join(', '):'그런 대화가 없습니다: '+ref);return null;}
  return found[0]!.id;
 };
 if(action==='list'||action==='ls'){
  if(rest.length){io.err(usage);return 2;}
  const {items}=await client.call('GET','/api/cli/sessions'+(archived?'?archived=only':''),List);
  io.out(json?JSON.stringify(items,null,2):items.length?items.map(sessionRow).join('\n'):archived?'보관한 대화가 없습니다.':'대화가 없습니다.');
  return 0;
 }
 if(action==='pin'||action==='unpin'||action==='archive'||action==='unarchive'){
  const id=await resolveId(rest[0]);if(!id)return 2;
  const kind=action.endsWith('pin')?'pin':'archive';
  await client.call('PUT','/api/cli/sessions/'+id+'/'+kind,z.unknown(),{value:!action.startsWith('un')});
  io.out({pin:'고정했습니다.',unpin:'고정을 해제했습니다.',archive:'보관함으로 옮겼습니다.',unarchive:'보관을 해제했습니다.'}[action]+' '+id.slice(0,8));
  return 0;
 }
 if(action==='delete'||action==='rm'){
  const id=await resolveId(rest[0]);if(!id)return 2;
  if(!yes){
   if(!io.ask){io.err('터미널이 아닐 때는 --yes 로 삭제를 확인하세요.');return 2;}
   const answer=await io.ask('대화 '+id.slice(0,8)+'와 하위 세션·첨부·기록 파일을 모두 삭제합니다. 되돌릴 수 없습니다. 계속할까요? (y/N) ');
   if(!/^y(es)?$/i.test(answer.trim())){io.out('취소했습니다.');return 1;}
  }
  const done=await client.call('DELETE','/api/cli/sessions/'+id+'?confirm=1',z.object({sessions:z.number(),runs:z.number(),files:z.number()}).loose());
  io.out('삭제했습니다: 대화 '+done.sessions+'개, 실행 '+done.runs+'개, 파일 '+done.files+'개');
  return 0;
 }
 if(action==='export'){
  const id=await resolveId(rest[0]);if(!id)return 2;
  if(format!=='md'&&format!=='html'){io.err('--format은 md 또는 html입니다.');return 2;}
  const page=await client.call('GET','/api/cli/sessions/'+id+'/export?format='+format,Exported);
  if(out){await writeFile(resolve(out),page.body,{mode:0o600});io.out('저장했습니다(비밀값 가림): '+resolve(out));}else io.out(page.body);
  return 0;
 }
 if(action==='import'){
  if(rest.length!==1){io.err(usage);return 2;}
  const path=resolve(rest[0]!);
  await readFile(path).catch(error=>{if((error as NodeJS.ErrnoException).code!=='EISDIR')throw new Error('파일을 읽을 수 없습니다: '+path);});
  const {items}=await client.call('POST','/api/cli/sessions/import',Imported,{path,...again?{again:true}:{}});
  io.out(json?JSON.stringify(items,null,2):items.map(item=>item.sessionId&&!item.skipped?'가져옴 '+item.sessionId.slice(0,8)+' · 메시지 '+item.turns+'개 · 도구 호출 '+item.tools+'개 ← '+item.path:'건너뜀 ('+(item.skipped??'')+') '+item.path).join('\n'));
  return items.some(item=>item.turns!==undefined)?0:1;
 }
 io.err(usage);return 2;
}
