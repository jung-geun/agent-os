import {homedir} from 'node:os';
import {basename,resolve} from 'node:path';
import {followedPath} from './native-path.ts';
import {parsePatch} from './native-tools-openclaw/patch.ts';
import {pathInside} from './path-inside.ts';
import {builtinToolRisk} from './run-policy.ts';
import {isSecretPath} from './run-taint.ts';
import {deleteImpactPlan,parseShell,readOnlySegment,sendsData} from './tool-permissions.ts';

export type FullReview={kind:'routine'|'review'}|{kind:'block';reason:string;ask?:boolean};
const routine={kind:'routine'} as const,review={kind:'review'} as const;
const block=(reason:string,ask?:boolean):FullReview=>({kind:'block',reason,...ask?{ask}:{}});
// Forced updates and ref deletion are never offered on a card.
const rewrites=(name:string,words:readonly string[])=>name==='git'&&words.some(word=>/^(?:--force.*|--delete|--mirror|--prune|--hard|-[a-zA-Z]*[fdD][a-zA-Z]*|[+:].+)$/.test(word));
const askableGit=new Set(['clone','fetch','pull','push','checkout','switch','merge','branch','tag','stash','worktree']);
const coordination=new Set(['spawn_agent','resume_agent','task_graph','cancel_agent','wait_agent','list_agents']);
const externalTools=new Set(['message','a2a_send','sessions_send','meet_create','dev_sync','sandbox','secrets','git_sources','kubernetes','automation_save','agentos_upgrade','security_fix']);
const opaque=new Set(['bash','sh','dash','zsh','fish','powershell','pwsh','eval','source','.','exec','env','sudo','doas','su','xargs','command','builtin','nohup','nice','time','timeout','parallel','osascript','open','find','awk','gawk','sed','perl','ruby','php','lua','expect']);
const destructive=new Set(['rm','rmdir','unlink','mv','cp','rsync','dd','shred','truncate','chmod','chown','chgrp','install','ln','mkfs','diskutil','systemctl','launchctl','crontab']);
const deployWord=/^(?:.*[:_-])?(?:deploy|publish|release|production|prod)(?:[:_-].*)?$/i;
const protectedName=/(?:^|\/)(?:\.git|\.config\/git|\.github|\.claude|\.agentos|\.codex|\.agents|\.vscode|\.idea|\.husky|\.cargo|\.devcontainer|\.yarn|\.mvn|\.mcp\.json|\.claude\.json|\.gitconfig|\.gitmodules|\.bash(?:rc|_profile|_login|_aliases|_logout)|\.z(?:shrc|profile|shenv|login|logout)|\.profile|\.envrc|\.yarnrc(?:\.yml)?|\.pnp\.(?:cjs|loader\.mjs)|\.pnpmfile\.cjs|\.?bunfig\.toml|\.bazel(?:rc|version|iskrc)|\.pre-commit-config\.yaml|\.?lefthook\.ya?ml|(?:gradle|maven)-wrapper\.properties|\.devcontainer\.json|\.ripgreprc|pyrightconfig\.json)(?:\/|$)/i;
const criticalRoot=/^\/(?:etc|bin|sbin|usr|lib\d*|boot|dev|proc|sys|System|Library|Applications|private\/etc)(?:\/|$)/;

function protectedPath(path:string,roots:readonly string[]):boolean{
 return isSecretPath(path)||protectedName.test(path)||criticalRoot.test(path)||roots.some(root=>pathInside(root,path));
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

/** Full is an unattended approval policy, not a shell sandbox. Only narrow routine forms skip model review. */
export async function fullReview(tool:string,input:Record<string,unknown>,context:{root:string;protectedRoots:readonly string[];remote?:boolean;readSecret?:boolean;redacted?:boolean}):Promise<FullReview>{
 const {root,protectedRoots,remote,readSecret,redacted}=context;
 const deletion=deleteImpactPlan({tool,args:input,root});
 const once=()=>block('삭제·덮어쓰기 가능성이 있는 호출입니다.',!readSecret&&!redacted&&!remote);
 const paths=async(value:string,base=root)=>{
  const named=resolve(base,value==='~'||value.startsWith('~/')?homedir()+value.slice(1):value);
  const real=remote?named:(await followedPath(base,named))?.real??named;
  return {named,real,protected:[named,real].some(path=>protectedPath(path,protectedRoots)),inside:[named,real].every(path=>pathInside(root,path))};
 };
 const files:string[]=[];
 if(tool==='write_file'||tool==='edit_file'){
  if(typeof input.path!=='string'||!input.path||input.path.includes('\0'))return block('Cannot determine the file edit target.');
  files.push(input.path);
 }else if(tool==='apply_patch'){
  if(typeof input.input!=='string')return block('Cannot determine the patch targets.');
  try{for(const op of parsePatch(input.input)){files.push(op.path);if(op.kind==='update'&&op.moveTo)files.push(op.moveTo);}}
  catch{return block('Cannot determine the patch targets.');}
 }
 if(files.length){
  const targets=await Promise.all(files.map(file=>paths(file)));
  if(targets.some(target=>target.protected))return block('Writing to a protected or credential path requires explicit approval.');
  if(targets.some(target=>!target.inside))return block('Editing outside the work folder requires explicit approval.');
  // AgentOS cannot follow remote symlinks while deciding on this machine.
  return remote?block('Remote file writes require explicit approval (target cannot be verified locally).'):deletion?once():routine;
 }
 if(tool==='exec'){
  if(typeof input.command!=='string')return block('Cannot determine the shell command.');
  if(typeof input.host==='string'&&input.host!=='local'&&!remote)return block('Commands on another host require explicit approval.');
  const parsed=parseShell(input.command);
  if(!parsed.ok)return block('Shell syntax cannot be checked safely ('+parsed.reason+'). Use a simple command.',true);
  const cwd=typeof input.cwd==='string'?await paths(input.cwd):await paths(root);
  if(cwd.protected||!cwd.inside)return block('Commands in a protected path or outside the work folder require explicit approval.');
  let ordinary=true;
  const bases=[cwd.named];
  for(const segment of parsed.segments){
   const [head,...args]=segment.words,words=args.map(word=>word.text),name=basename(head?.text??'');
   if(!head||head.expanded||head.glob||head.text.includes('/')||opaque.has(name)||segment.assignments.length||segment.words.some(word=>word.expanded||word.glob||/[\n{}]/.test(word.text)))
    return block('Dynamic, wrapped or explicitly pathed shell commands require explicit approval.');
   const readOnly=readOnlySegment({...segment,redirects:[]});
   if(remote&&(!readOnly||segment.redirects.some(r=>r.target!==null)))return block('Remote shell mutations require explicit approval.');
   if(redacted||readSecret&&!readOnly)return block('A command with secrets or following a secret read requires explicit approval.');
   const query=!remote&&!redacted&&!readSecret&&readOnlyQuery(name,words);
   if(!query&&(sendsData(segment)||['ssh','git-lfs','docker','kubectl','helm','terraform','pulumi','aws','gcloud','az','gh','wrangler'].includes(name)||words.some(word=>deployWord.test(word))))
    return block('Publishing, deployment, or other external changes require explicit approval.',!rewrites(name,words));
   if(name==='git'&&!readOnly&&!query){
    if(words[0]!=='add'&&words[0]!=='commit')return block('This Git operation can change history or repository configuration and requires explicit approval.',askableGit.has(words[0]??'')&&!rewrites(name,words));
    if(words.some(word=>/^--(?:exec|config|git-dir|work-tree|pathspec-from-file|amend)(?:=|$)/.test(word)))return block('Git history or indirect targets require explicit approval.');
   }
   if(['node','python','python3','bun','deno','tsx','ts-node'].includes(name)&&words.some(word=>word==='-'||/^-(?:[cep]|-eval|-print|-require|-import)(?:.|$)/.test(word)))
    return block('Inline or indirectly loaded code requires explicit approval.');
   for(const {op,target} of segment.redirects){
    if(target===null)continue;
    if(/[~$*?\[\]{}\n]/.test(target))return block('A redirection target cannot be checked safely.');
    if(target==='/dev/null')continue;
    const candidates=await Promise.all(bases.map(base=>paths(target,base)));
    if(candidates.some(path=>path.protected||!path.inside))return block('Redirection to a protected or out-of-workspace path requires explicit approval.');
    if(op.includes('>'))ordinary=false;
   }
   for(const word of words){
    const value=word.startsWith('-')?word.slice(word.indexOf('=')+1):word;
    if(word.startsWith('-')&&!word.includes('='))continue;
    const candidates=await Promise.all(bases.map(base=>paths(value,base)));
    if(candidates.some(path=>path.protected&&!readOnly||isSecretPath(path.named)||isSecretPath(path.real)))return block('This command targets a protected or credential path.');
    if(!readOnly&&candidates.some(path=>!path.inside))return block('A shell mutation outside the work folder requires explicit approval.');
    if(destructive.has(name)&&candidates.some(path=>[path.named,path.real].includes(root)))return block('Removing or changing the work folder itself requires explicit approval.');
   }
   if(name==='cd'){
    // Support a single literal cd followed by a build; conditional or previous changes must not hide the target.
    if(remote||words.length!==1||parsed.segments[0]!==segment||words[0]!.startsWith('-'))return block('Cannot verify the directory change.');
    const dest=await paths(words[0]!,cwd.named);
    if(dest.protected||!dest.inside)return block('Directory change outside the work folder or to a protected path.');
    bases.push(dest.real); // If cd fails, later segments can still run in the old directory.
    continue;
   }
   const pkg=['npm','pnpm','yarn','bun'].includes(name)&&/^(?:build|test|lint|typecheck|check)$/.test(words[0]==='run'?words[1]??'':words[0]??'')&&words.length===(words[0]==='run'?2:1);
   const build=pkg||name==='tsc'&&words.every(word=>['--noEmit','--pretty','false','--incremental'].includes(word))||name==='vitest'&&words[0]==='run'&&words.slice(1).every(word=>!word.startsWith('-'));
   const basic=name==='exit'&&words.length<=1&&words.every(word=>/^\d{1,3}$/.test(word))||['echo','printf','pwd','true','false','whoami','id'].includes(name)||['mkdir','touch'].includes(name)&&words.every(word=>!word.startsWith('-')||name==='mkdir'&&word==='-p');
   ordinary&&=readOnly||build||basic||query;
  }
  return deletion?once():ordinary?routine:review;
 }
 if(tool==='terminal'||tool==='pane')return ['list','read','wait'].includes(String(input.action))?routine:block('Interactive shell input requires explicit approval.');
 if(tool==='spawn_agent'&&input.engine!==undefined&&input.engine!=='native')return block('An external agent can run tools outside this gate. Use a native sub-agent.');
 if(coordination.has(tool))return routine;
 if(tool==='agentos_settings'&&['list','get','history'].includes(String(input.action))||tool==='remote_vm'&&['list','status','options'].includes(String(input.action))||tool==='remote_agent'&&['list','status','read','logs','log','show'].includes(String(input.action))||tool==='worktree'&&['list','diff','status'].includes(String(input.action)))return routine;
 const risk=Object.hasOwn(builtinToolRisk,tool)?builtinToolRisk[tool]:undefined;
 if(externalTools.has(tool)||risk==='admin'||tool==='code_execution'||tool==='browser'||tool.startsWith('mcp__'))return block('This tool can change settings or external state outside the unattended approval gate.');
 if(['web_fetch','web_search','mcp_resources'].includes(tool)&&!readSecret&&!redacted)return routine;
 if(risk==='network'||readSecret&&risk===undefined)return block('External actions require explicit approval.');
 if(deletion)return once();
 if(risk==='read'||risk==='write-own')return routine;
 return review;
}

export const fullRefused=(reason:string)=>'Blocked by full mode: '+reason+' This call was not run. Do not bypass or delegate it; continue with a safer action or tell the requester what needs approval.';
