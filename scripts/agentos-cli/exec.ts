import {readFile,stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execExitCodes,execLimits,type ExecEvent,type ExecResult} from '@agent-os/contracts/native-exec';
import {ControlClient,ControlError} from './client.ts';
import {redact} from './text.ts';
import type {CliCommand} from './args.ts';

/*
 * `agentos exec "지시"` / `agentos -p "지시"`: one non-interactive run (Claude Code `claude -p`, Codex `codex exec`), over the local
 * owner CLI route POST /api/cli/exec (apps/control/src/native-exec.ts). stdin, when it is piped, joins the instruction (Codex: as a
 * <stdin> block after the prompt; with no prompt or `-` it is the prompt). Output:
 *  - default: progress (tool calls, retries) on stderr unless --quiet; the final answer alone on stdout (with --output-schema the
 *    validated JSON, one line), so `agentos exec … | jq` and `$(agentos exec …)` work.
 *  - --json: every event as one JSON line on stdout (the `result` line last), nothing else on stdout.
 * Exit codes (contracts native-exec execExitCodes): 0 succeeded, 1 failed/cancelled/interrupted (130 after Ctrl+C), 2 usage,
 * 3 blocked on a confirmation card or question, 4 the --max-turns limit, 5 the answer never matched --output-schema.
 */

export interface ExecIo {
 out:(text:string)=>void;
 err:(text:string)=>void;
 /** Everything piped to stdin, or null when stdin is a terminal (nothing is read then). */
 stdin?:(()=>Promise<string|null>)|undefined;
 cwd?:string;
 /** Aborted by Ctrl+C. */
 signal?:AbortSignal;
}

/** Joins the argument and piped stdin into the instruction (exported for tests). */
export function execPrompt(prompt:string,piped:string|null):string{
 const input=(piped??'').replace(/\s+$/,'');
 if(!input.trim())return prompt.trim();
 if(!prompt.trim())return input.trim();
 return prompt.trim()+'\n\n<stdin>\n'+input+'\n</stdin>';
}

const progress=(event:ExecEvent):string|null=>{
 switch(event.type){
  case 'started':return '▶ 대화 '+event.sessionId+(event.continued?' (이어서)':'')+' · 모드 '+event.mode+(event.model?' · '+event.model:'');
  case 'tool.start':return '  ⚙ '+event.brief;
  case 'tool.end':return event.ok?null:'  ✗ '+event.name+(event.summary?': '+event.summary:'');
  case 'retry':return '↻ 답이 출력 스키마에 맞지 않아 한 번 다시 요청합니다: '+event.errors.slice(0,3).join(' · ');
  case 'blocked':return '⏸ '+(event.reason==='confirmation_required'?'확인 카드: ':'질문: ')+event.question.split('\n')[0];
  default:return null;
 }
};

export async function execCommand(command:Extract<CliCommand,{kind:'exec'}>,home:string,io:ExecIo,client?:ControlClient):Promise<number>{
 const fail=(code:number,message:string)=>{
  if(command.json)io.out(JSON.stringify({type:'error',code:code===2?'usage':'failed',message}));
  io.err('agentos exec: '+message);
  return code;
 };
 const piped=command.stdin&&io.stdin?await io.stdin():null;
 const prompt=execPrompt(command.prompt,piped);
 if(!prompt)return fail(2,'지시가 없습니다: agentos exec "지시" 또는 echo "지시" | agentos exec');
 if(prompt.length>execLimits.promptChars)return fail(2,'지시와 stdin을 합친 길이('+prompt.length+'자)가 '+execLimits.promptChars+'자를 넘습니다. 긴 입력은 파일로 저장하고 그 경로를 지시에 적으세요.');
 let outputSchema:Record<string,unknown>|undefined;
 if(command.outputSchema){
  let text:string;
  try{text=await readFile(resolve(io.cwd??process.cwd(),command.outputSchema),'utf8');}catch(error){return fail(2,'--output-schema 파일을 읽지 못했습니다: '+(error instanceof Error?error.message:String(error)));}
  try{const value=JSON.parse(text) as unknown;if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('JSON 객체가 아닙니다');outputSchema=value as Record<string,unknown>;}
  catch(error){return fail(2,'--output-schema 파일이 JSON 스키마(객체)가 아닙니다: '+(error instanceof Error?error.message:String(error)));}
 }
 const cwd=resolve(io.cwd??process.cwd(),command.cwd??'.');
 if(!await stat(cwd).then(info=>info.isDirectory(),()=>false))return fail(2,'--cwd 폴더가 없습니다: '+cwd);
 const body={prompt,cwd,...command.session?{sessionId:command.session}:{},...command.continue?{continue:true}:{},...command.model?{model:command.model}:{},
  ...command.effort?{effort:command.effort}:{},...command.mode?{mode:command.mode}:{},...command.maxTurns?{maxTurns:command.maxTurns}:{},...outputSchema?{outputSchema}:{}};
 const control=client??(await ControlClient.forHome(home)).client;
 let result:ExecResult|null;
 try{
  result=await control.exec(body,event=>{
   if(command.json){io.out(JSON.stringify(event));return;}
   if(command.quiet||event.type==='result')return;
   const line=progress(event);
   if(line)io.err(redact(line));
  },io.signal);
 }catch(error){
  if(error instanceof ControlError){
   const usage=error.status===422||error.status===400;
   return fail(usage?execExitCodes.usage:1,redact(error.message)+(error.code==='unreachable'?' — Control이 꺼져 있으면 agentos up 으로 켜세요.':''));
  }
  throw error;
 }
 if(io.signal?.aborted){if(!command.json)io.err('agentos exec: 중단했습니다 (Control이 실행을 취소합니다).');return 130;}
 if(!result)return fail(1,'Control이 결과 없이 연결을 끊었습니다.');
 if(command.json)return result.exitCode;
 if(result.ok){
  io.out(result.output!==undefined?JSON.stringify(result.output):result.text);
  return 0;
 }
 const reason=result.status==='blocked'?'확인이 필요해 멈췄습니다':result.status==='max_turns'?'턴 한도에 도달했습니다':result.status==='schema_failed'?'출력 스키마를 맞추지 못했습니다':result.status==='cancelled'?'취소되었습니다':'실패했습니다';
 io.err('agentos exec: '+reason+(result.error?' — '+redact(result.error):'')+' (대화 '+result.sessionId+', 이어가기: agentos exec --session '+result.sessionId+' "…")');
 if(result.status==='blocked'&&result.text)io.err('질문: '+redact(result.text));
 if(result.status==='schema_failed'){for(const line of result.errors??[])io.err('  - '+line);if(result.text)io.err('마지막 답: '+redact(result.text.slice(0,2000)));}
 return result.exitCode;
}
