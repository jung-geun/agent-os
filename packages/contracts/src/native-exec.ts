import {ExternalModelSummary,ExternalToolReply,ReportedReply,ModelReply,ModelReplySummary,ReplyPurpose} from './native-reply.ts';
import {z} from 'zod';
import {NativeEffortSetting} from './native-agent.ts';
import {PermissionMode} from './permission-mode.ts';

/*
 * Non-interactive runs of the native agent: `agentos exec "<지시>"` (alias `-p`), POST /api/cli/exec (the local owner CLI) and
 * POST /v1/agentos/exec (an owner-issued API token, the SDK in packages/sdk and the GitHub Action in .github/actions/agentos).
 * Like Claude Code's `claude -p` and Codex's `codex exec`: one instruction runs to its end without anyone at the screen, the final
 * answer is the output, and `--json` streams the steps as JSON Lines. Shared by the server (apps/control/src/native-exec.ts), the CLI
 * and the tests; the SDK keeps a dependency-free copy of the types (packages/sdk/src/index.ts).
 *
 * Structured output (`outputSchema`, Claude Code `--json-schema`, Codex `--output-schema`): the final answer must be one JSON value
 * matching a JSON Schema. The agent is told the schema with the instruction; its answer is parsed and validated here, and once (only
 * once) asked again in the same conversation with the validation errors before the run counts as failed (`schema_failed`). Provider
 * "structured output" modes are not used for agent runs: they constrain every model reply, including the ones that call tools.
 */

export const execLimits={promptChars:32000,schemaBytes:64*1024,maxTurns:1000,schemaRetries:1,errorLines:10} as const;

/** Exit codes of `agentos exec` (and `exitCode` of a result): 0 done, 1 failed or stopped, 2 usage, 3 blocked on a confirmation, 4 turn limit, 5 output schema. */
export const execExitCodes={succeeded:0,failed:1,cancelled:1,interrupted:1,usage:2,blocked:3,max_turns:4,schema_failed:5} as const;

export const ExecStatus=z.enum(['succeeded','failed','cancelled','interrupted','blocked','max_turns','schema_failed']);
export type ExecStatus=z.infer<typeof ExecStatus>;

/** Body of POST /api/cli/exec and /v1/agentos/exec. `continue`: the caller's last exec conversation; `sessionId`: a named one (a token only its own). */
export const ExecRequest=z.object({
 prompt:z.string().trim().min(1).max(execLimits.promptChars),
 sessionId:z.uuid().optional(),
 continue:z.boolean().optional(),
 /** A model as `/model` takes it: "<id>", part of a name, or "<provider>/<id>". */
 model:z.string().trim().min(1).max(200).optional(),
 effort:NativeEffortSetting.optional(),
 /** Permission mode of the conversation for this run. Without `full`, a confirmation card stops the run (status `blocked`). */
 mode:PermissionMode.optional(),
 maxTurns:z.number().int().min(1).max(execLimits.maxTurns).optional(),
 /** Absolute working folder on the machine AgentOS runs on; the agent is told to work there. */
 cwd:z.string().trim().min(1).max(4096).refine(value=>value.startsWith('/'),{message:'cwd는 절대 경로여야 합니다.'}).optional(),
 outputSchema:z.record(z.string(),z.unknown()).optional(),
 title:z.string().trim().min(1).max(200).optional(),
 /** POST only: true streams JSON Lines (application/x-ndjson) ending with the `result` line; false (default) answers the result once. */
 stream:z.boolean().optional(),
}).strict().refine(value=>!(value.sessionId&&value.continue),{message:'sessionId와 continue는 함께 쓸 수 없습니다.',path:['continue']});
export type ExecRequest=z.infer<typeof ExecRequest>;

export const ExecResult=z.object({
 ok:z.boolean(),status:ExecStatus,exitCode:z.number().int(),
 sessionId:z.uuid(),runId:z.uuid().nullable(),
 /** The final answer (for `blocked`, the question it stopped on). */
 text:z.string(),
 /** The parsed answer when an output schema was given and it matched. */
 output:z.unknown().optional(),
 /** Validation errors of the last answer (`schema_failed`). */
 errors:z.array(z.string()).optional(),
 turns:z.number().int().nonnegative(),tokens:z.number().int().nonnegative(),
 error:z.string().nullable(),
 replies:z.array(ModelReplySummary).optional(),
 externalReplies:z.array(ExternalModelSummary).optional(),
}).strict();
export type ExecResult=z.infer<typeof ExecResult>;

const runId=z.uuid();
/** One line of the `--json` stream. Event names follow the run's own events (native-agent.ts), trimmed to what a script needs. */
export const ExecEvent=z.discriminatedUnion('type',[
 z.object({type:z.literal('started'),sessionId:z.uuid(),runId,mode:PermissionMode,model:z.string().nullable(),continued:z.boolean()}).strict(),
 z.object({type:z.literal('text'),runId,text:z.string(),final:z.boolean(),reportedReply:ReportedReply.optional()}).strict(),
 z.object({type:z.literal('tool.start'),runId,toolCallId:z.string(),name:z.string(),brief:z.string()}).strict(),
 z.object({type:z.literal('tool.end'),runId,toolCallId:z.string(),name:z.string(),ok:z.boolean(),summary:z.string(),durationMs:z.number().nullable(),external:ExternalToolReply.optional()}).strict(),
 z.object({type:z.literal('turn'),runId,turns:z.number().int().nonnegative(),tokens:z.number().int().nonnegative(),reply:ModelReply.optional(),changeReason:z.string().optional()}).strict(),
 z.object({type:z.literal('advice'),runId,source:z.enum(['advisor','neon']),text:z.string(),reply:ModelReply.optional()}).strict(),
 z.object({type:z.literal('aux_reply'),runId,purpose:ReplyPurpose,reply:ModelReply}).strict(),
 z.object({type:z.literal('retry'),reason:z.literal('output_schema'),runId,errors:z.array(z.string())}).strict(),
 z.object({type:z.literal('blocked'),runId,reason:z.enum(['confirmation_required','question']),question:z.string()}).strict(),
 z.object({type:z.literal('result')}).extend(ExecResult.shape).strict(),
 z.object({type:z.literal('error'),code:z.string(),message:z.string()}).strict(),
]);
export type ExecEvent=z.infer<typeof ExecEvent>;

// ---- structured output ----

export class OutputSchemaError extends Error {constructor(message:string){super(message);this.name='OutputSchemaError';}}
const compiled=new WeakMap<object,z.ZodType>();
/** The JSON Schema as a validator. Throws OutputSchemaError when it is too large or uses what cannot be checked (an unresolved $ref, an unknown type). */
export function compileOutputSchema(schema:Record<string,unknown>):z.ZodType{
 const known=compiled.get(schema);
 if(known)return known;
 let text:string;
 try{text=JSON.stringify(schema);}catch{throw new OutputSchemaError('출력 스키마를 JSON으로 읽지 못했습니다.');}
 if(new TextEncoder().encode(text).length>execLimits.schemaBytes)throw new OutputSchemaError('출력 스키마는 '+execLimits.schemaBytes/1024+' KB 이하여야 합니다.');
 let type:z.ZodType;
 try{type=z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodType;}
 catch(error){throw new OutputSchemaError('출력 스키마를 쓸 수 없습니다: '+(error instanceof Error?error.message:String(error)).slice(0,300));}
 compiled.set(schema,type);
 return type;
}

/** The JSON value an answer holds: the whole text, a ```json fence, or the outermost {…}/[…] in it. Undefined when none parses. */
export function extractJson(text:string):{value:unknown}|undefined{
 const trimmed=text.trim(),candidates=[trimmed];
 const fence=/```(?:json|JSON)?\s*\n([\s\S]*?)\n?```/.exec(trimmed);
 if(fence)candidates.push(fence[1]!.trim());
 for(const [open,close] of [['{','}'],['[',']']] as const){
  const start=trimmed.indexOf(open),end=trimmed.lastIndexOf(close);
  if(start>=0&&end>start)candidates.push(trimmed.slice(start,end+1));
 }
 for(const candidate of candidates){
  if(!candidate)continue;
  try{return {value:JSON.parse(candidate) as unknown};}catch{/* next */}
 }
 return undefined;
}

/** Checks a final answer against the schema: the parsed value, or readable errors ("path: message", at most errorLines). */
export function checkStructuredAnswer(text:string,schema:Record<string,unknown>):{ok:true;value:unknown}|{ok:false;errors:string[]}{
 const found=extractJson(text);
 if(!found)return {ok:false,errors:['답에서 JSON 값을 찾지 못했습니다 (JSON 하나만 쓰세요).']};
 const checked=compileOutputSchema(schema).safeParse(found.value);
 if(checked.success)return {ok:true,value:found.value};
 return {ok:false,errors:checked.error.issues.slice(0,execLimits.errorLines).map(issue=>(issue.path.length?issue.path.map(String).join('.'):'(최상위)')+': '+issue.message)};
}

const schemaText=(schema:Record<string,unknown>)=>JSON.stringify(schema);
/** Added to the instruction when an output schema is given. */
export const structuredInstruction=(schema:Record<string,unknown>)=>
 '[출력 형식 — 반드시 지킬 것]\n작업이 끝나면 최종 답으로 아래 JSON 스키마에 맞는 JSON 값 하나만 쓰세요. 설명, 코드 블록, 앞뒤 글 없이 JSON만 씁니다. 작업 중에는 도구를 평소처럼 써도 됩니다.\nJSON 스키마:\n'+schemaText(schema);
/** The one follow-up message when the answer did not match. */
export const structuredRetry=(schema:Record<string,unknown>,errors:readonly string[])=>
 '[출력 형식 오류] 바로 앞의 최종 답이 요구한 JSON 스키마에 맞지 않습니다:\n'+errors.map(line=>'- '+line).join('\n')+'\n도구를 다시 쓰지 말고, 앞 답의 내용을 스키마에 맞는 JSON 값 하나로만 다시 쓰세요 (설명·코드 블록 없이).\nJSON 스키마:\n'+schemaText(schema);
/** Said with every non-interactive instruction: nobody is at the screen to answer. */
export const unattendedNote='[비대화형 실행] 지금은 사용자가 화면 앞에 없습니다. ask_user로 묻지 말고 스스로 판단해 끝까지 진행한 뒤 최종 답을 쓰세요.';
/** The working folder line. */
export const workdirNote=(cwd:string)=>'[작업 폴더] '+cwd+'\n이 폴더에서 작업하세요 (명령의 cwd와 상대 경로의 기준).';

/** The message the agent gets: notes, the instruction, and the schema section. Throws OutputSchemaError when it would be too long. */
export function execMessage(input:Pick<ExecRequest,'prompt'|'cwd'|'outputSchema'>):string{
 const parts=[unattendedNote,...input.cwd?[workdirNote(input.cwd)]:[],input.prompt.trim(),...input.outputSchema?[structuredInstruction(input.outputSchema)]:[]];
 const text=parts.join('\n\n');
 if(text.length>execLimits.promptChars)throw new OutputSchemaError('지시와 출력 스키마를 합친 길이가 '+execLimits.promptChars+'자를 넘습니다 ('+text.length+'자).');
 return text;
}

export const exitCodeOf=(status:ExecStatus)=>execExitCodes[status];
