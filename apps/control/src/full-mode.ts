import {homedir} from 'node:os';
import {basename,resolve} from 'node:path';
import {commandSendsData,namesSender} from './llm-redaction.ts';
import {followedPath} from './native-path.ts';
import {parsePatch} from './native-tools-openclaw/patch.ts';
import {pathInside} from './path-inside.ts';
import {toolRisk} from './run-policy.ts';
import {isSecretPath} from './run-taint.ts';
import {parseShell,readOnlySegment,sendsData} from './tool-permissions.ts';

/*
 * 전체 권한 (the permission mode `full`): a call that would put up a card is approved at once and recorded (native-agent.ts guardCall).
 * Two things are decided here: what is refused all the same – protected AgentOS state, and secrets leaving this machine – and what
 * the record says about a call that reaches further than ordinary work. Deny rules and hooks are judged before, in guardCall.
 */

/**
 * The one switch for calls that can delete or overwrite (the delete guard, tool-permissions.ts deleteImpactPlan) in 전체 권한:
 * 'card' asks once for each such call, 'approve' approves them like every other call.
 */
export const fullDeleteApproval:'card'|'approve'='card';

/** `routine`: nothing to note. `approve`: approved, and `reason` goes into the record. `refuse`: never run in 전체 권한. */
export type FullReview={kind:'routine'}|{kind:'approve';reason:string}|{kind:'refuse';reason:string};
export interface FullContext{root:string;protectedRoots:readonly string[];/** Runs on another machine: paths there are not looked up here. */remote?:boolean;/** The run read a secret path. */readSecret?:boolean;/** The call itself holds a secret value or its placeholder. */redacted?:boolean}

const externalTools=new Set(['message','a2a_send','sessions_send','meet_create','dev_sync','sandbox','secrets','git_sources','kubernetes','automation_save','agentos_upgrade','security_fix']);
/** Wrappers whose real command is not read here. */
const opaque=new Set(['bash','sh','dash','zsh','fish','powershell','pwsh','eval','source','.','exec','env','sudo','doas','su','xargs','command','builtin','nohup','nice','time','timeout','parallel','osascript','open','perl','ruby','php']);
const interpreters=new Set(['node','python','python3','deno','tsx','ts-node']),packageManagers=new Set(['npm','pnpm','yarn','bun','cargo']);
/** Clients of services outside this machine. */
const externalCli=new Set(['ssh','git-lfs','docker','kubectl','helm','terraform','pulumi','aws','gcloud','az','gh','wrangler']);
const deployWord=/^(?:.*[:_-])?(?:deploy|publish|release|production|prod)(?:[:_-].*)?$/i;
const protectedName=/(?:^|\/)(?:\.git|\.config\/git|\.github|\.claude|\.agentos|\.codex|\.agents|\.vscode|\.idea|\.husky|\.cargo|\.devcontainer|\.yarn|\.mvn|\.mcp\.json|\.claude\.json|\.gitconfig|\.gitmodules|\.bash(?:rc|_profile|_login|_aliases|_logout)|\.z(?:shrc|profile|shenv|login|logout)|\.profile|\.envrc|\.yarnrc(?:\.yml)?|\.pnp\.(?:cjs|loader\.mjs)|\.pnpmfile\.cjs|\.?bunfig\.toml|\.bazel(?:rc|version|iskrc)|\.pre-commit-config\.yaml|\.?lefthook\.ya?ml|(?:gradle|maven)-wrapper\.properties|\.devcontainer\.json|\.ripgreprc|pyrightconfig\.json)(?:\/|$)/i;
const criticalRoot=/^\/(?:etc|bin|sbin|usr|lib\d*|boot|dev|proc|sys|System|Library|Applications|private\/etc)(?:\/|$)/;

/** A path an argument names, as written and as links lead it. */
async function located(value:string,base:string,remote?:boolean):Promise<string[]>{
 const named=resolve(base,value==='~'||value.startsWith('~/')?homedir()+value.slice(1):value);
 return remote?[named]:[named,(await followedPath(base,named))?.real??named];
}
/** The files an edit writes; null when they cannot be read from the call. */
function editedFiles(tool:string,input:Record<string,unknown>):string[]|null{
 if(tool!=='apply_patch')return typeof input.path==='string'&&input.path&&!input.path.includes('\0')?[input.path]:null;
 try{return parsePatch(String(input.input)).flatMap(op=>op.kind==='update'&&op.moveTo?[op.path,op.moveTo]:[op.path]);}catch{return null;}
}

// Lookups that only read. Every option is listed here; anything else (--web, gh api, a refspec, a URL) is not a lookup.
const ghNouns=new Set(['pr','issue','run','release']),ghVerbs=new Set(['view','list','status','checks','diff']);
const ghSwitches=new Set(['--log','--log-failed','--comments','--name-only','--patch','--required']);
const ghValues=new Set(['--repo','-R','--json','--jq','-q','--state','--limit','-L','--commit','--branch','--workflow','--head','--base','--label','--author']);
const plainRef=/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
function readOnlyQuery(name:string,words:readonly string[]):boolean{
 if(name==='git'){
  if(words[0]!=='fetch')return false;
  const rest=words.slice(1).filter(word=>word!=='-q'&&word!=='--quiet');
  return !rest.length||rest[0]==='origin'&&rest.slice(1).every(word=>plainRef.test(word));
 }
 if(name!=='gh'||!ghNouns.has(words[0]??'')||!ghVerbs.has(words[1]??''))return false;
 for(let i=2;i<words.length;i++){
  const word=words[i]!;
  if(ghSwitches.has(word))continue;
  if(ghValues.has(word)){if(words[++i]===undefined)return false;continue;}
  if(word.startsWith('-')||!plainRef.test(word))return false;
 }
 return true;
}

/** Whether a command can carry a secret off this machine. A wrapped or unreadable one counts when it names a sender anywhere. */
function commandLeaks(command:string):boolean{
 const parsed=parseShell(command);
 if(!parsed.ok)return namesSender(command);
 return commandSendsData(command)||parsed.segments.some(segment=>{
  const [head,...words]=segment.words.map(word=>word.text),name=basename(head??'');
  return externalCli.has(name)&&!readOnlyQuery(name,words)||packageManagers.has(name)&&words.some(word=>deployWord.test(word))||(opaque.has(name)||interpreters.has(name))&&namesSender(command);
 });
}
const commandText=(input:Record<string,unknown>)=>['command','input','text','code'].map(key=>input[key]).filter(value=>typeof value==='string').join('\n');

/** Why the call never runs in 전체 권한, or null. */
async function fullRefusal(tool:string,input:Record<string,unknown>,context:FullContext):Promise<string|null>{
 const {root,protectedRoots,remote,readSecret,redacted}=context;
 // The file tools and the exec sandbox refuse AgentOS's private state themselves; this also covers hosts without that sandbox.
 if(!remote){
  const guarded=(paths:readonly string[])=>paths.some(path=>protectedRoots.some(base=>pathInside(base,path)));
  const stop='it touches protected AgentOS state.';
  const names=tool==='write_file'||tool==='edit_file'||tool==='apply_patch'?editedFiles(tool,input)??[]:typeof input.path==='string'?[input.path]:[];
  for(const name of names)if(guarded(await located(name,root)))return stop;
  if(tool==='exec'||tool==='terminal'||tool==='code_execution'){
   const command=commandText(input),spelled=command.replace(/\$\{?HOME\b\}?|(?<![\w/])~(?=\/)/g,homedir());
   if(protectedRoots.some(base=>spelled.includes(base)))return stop;
   const cwd=typeof input.cwd==='string'?input.cwd:'.',bases=[(await located(cwd,root))[0]!];
   if(guarded(await located(cwd,root)))return stop;
   const parsed=parseShell(command);
   if(parsed.ok)for(const segment of parsed.segments){
    const words=segment.words.map(word=>word.text),values=[...words,...segment.redirects.flatMap(item=>item.target===null?[]:[item.target])];
    for(const value of values){
     const path=value.startsWith('-')?value.slice(value.indexOf('=')+1):value;
     if(value.startsWith('-')&&!value.includes('=')||!path||path.includes('\0'))continue;
     for(const base of bases)if(guarded(await located(path,base)))return stop;
    }
    if(words[0]==='cd'&&words[1]&&bases.length<8)bases.push((await located(words[1],bases.at(-1)!)).at(-1)!);
   }
  }
 }
 if(readSecret||redacted){
  const stop='it could send a secret out of this machine.';
  if(tool==='exec'||tool==='terminal')return commandLeaks(commandText(input))||remote&&redacted?stop:null;
  const risk=toolRisk(tool);
  if(risk==='network'||risk===null||tool==='web_fetch'||tool==='web_search'||tool==='mcp_resources'||tool==='code_execution')return stop;
 }
 return null;
}

/** What an approval record says about the call, or null for ordinary work. */
async function reach(tool:string,input:Record<string,unknown>,context:FullContext):Promise<string|null>{
 const {root,remote}=context;
 const sensitive=(paths:readonly string[])=>paths.some(path=>isSecretPath(path)||protectedName.test(path)||criticalRoot.test(path));
 const outside=(paths:readonly string[])=>paths.some(path=>!pathInside(root,path));
 if(tool==='write_file'||tool==='edit_file'||tool==='apply_patch'){
  const files=editedFiles(tool,input);
  if(!files)return '대상을 알 수 없는 파일 편집';
  const targets=(await Promise.all(files.map(file=>located(file,root,remote)))).flat();
  return sensitive(targets)?'보호 대상 파일 쓰기':outside(targets)?'작업 폴더 밖 쓰기':null;
 }
 if(tool==='exec'){
  const parsed=parseShell(String(input.command??'')),cwd=(await located(typeof input.cwd==='string'?input.cwd:'.',root,remote));
  if(!parsed.ok)return '해석하지 못한 셸 명령';
  for(const segment of parsed.segments){
   const [head,...args]=segment.words,words=args.map(word=>word.text),name=basename(head?.text??'');
   if(!head||head.expanded||head.glob||opaque.has(name))return '내용을 확인할 수 없는 셸 명령';
   if(!segment.assignments.length&&readOnlyQuery(name,words))continue;
   const readOnly=readOnlySegment({...segment,redirects:[]});
   if(!readOnly&&(sendsData(segment)||externalCli.has(name)||words.some(word=>deployWord.test(word))))return '외부 변경(게시·배포·원격 작업)';
   if(name==='git'&&!readOnly&&words[0]!=='add'&&(words[0]!=='commit'||words.includes('--amend')))return 'Git 기록·저장소 변경';
   const written=[...readOnly?[]:words.flatMap(word=>word.startsWith('-')?word.includes('=')?[word.slice(word.indexOf('=')+1)]:[]:[word]),...segment.redirects.flatMap(item=>item.target===null||item.target==='/dev/null'||!item.op.includes('>')?[]:[item.target])];
   const targets=(await Promise.all(written.map(word=>located(word,cwd[0]!,remote)))).flat();
   if(sensitive(targets))return '보호 대상 경로 변경';
   if(!readOnly&&outside(cwd)||outside(targets))return '작업 폴더 밖 변경';
  }
  return null;
 }
 if(tool==='terminal'||tool==='pane')return ['list','read','wait'].includes(String(input.action))?null:'대화형 터미널·다른 대화 입력';
 if(tool==='spawn_agent'&&input.engine!==undefined&&input.engine!=='native')return '외부 CLI 에이전트 실행(도구 호출을 따로 확인하지 않음)';
 const reads=['list','get','history','status','options','read','logs','log','show','diff'].includes(String(input.action));
 const risk=toolRisk(tool);
 if(tool==='code_execution'||tool==='browser'||tool.startsWith('mcp__')||(externalTools.has(tool)||risk==='admin'||risk==='network')&&!reads||risk===null)return '외부 상태나 설정을 바꿀 수 있는 도구';
 return null;
}

/** What 전체 권한 does with one call, before hooks and the delete guard have their say. */
export async function fullReview(tool:string,input:Record<string,unknown>,context:FullContext):Promise<FullReview>{
 const refused=await fullRefusal(tool,input,context);
 if(refused)return {kind:'refuse',reason:refused};
 const reason=await reach(tool,input,context);
 return reason?{kind:'approve',reason}:{kind:'routine'};
}

export const fullRefused=(reason:string)=>'Blocked by full mode: '+reason+' This call was not run. Do not bypass or delegate it; continue with a safer action or tell the requester what you wanted to do.';
