import {lstatSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {ruleTool,type ToolRule} from '@agent-os/contracts/tool-permissions';
import {isSecretPath} from './run-taint.ts';
import {toolRisk} from './run-policy.ts';
import {pathInside as inside} from './path-inside.ts';
import {parsePatch} from './native-tools-openclaw/patch.ts';
import {unfoldShell} from './shell-unfold.ts';

/*
 * Tool permission rules (packages/contracts/src/tool-permissions.ts): the pure part. A shell parser strict enough that a command
 * prefix rule cannot be stretched by shell syntax (`git log; rm -rf ~` is two commands, `$(…)` and backticks are not understood at
 * all), the read-only command list a tainted run may run without asking, the rule a card suggests for a call, and the judgement of a
 * call against the rules. Nothing here touches the store or the run; native-agent.ts (guardCall) applies it.
 */

// ---------------------------------------------------------------------------------------------------------------------------
// Shell parsing

export interface ShellWord {text:string;/** Contains a $VAR / ${…} expansion: never matches a rule word, never read-only. */expanded:boolean;/** Contains unquoted glob characters. */glob:boolean}
export interface ShellRedirect {op:string;/** The file, or null for a descriptor copy (`2>&1`, `>&-`). */target:string|null}
export interface ShellSegment {words:ShellWord[];redirects:ShellRedirect[];/** Leading NAME=value words. */assignments:string[]}
export type ShellParse={ok:true;segments:ShellSegment[]}|{ok:false;reason:string};

const keywords=new Set(['if','then','else','elif','fi','for','while','until','do','done','case','esac','select','function','time','coproc','!','[[',']]','{','}']);
const nameStart=/[A-Za-z_]/,nameChar=/[A-Za-z0-9_]/;

/**
 * Splits a command line into simple commands: the parts between `;`, `&&`, `||`, `|`, `|&`, `&` and newlines, with their words and
 * redirections. Anything it cannot read with certainty (command substitution, backticks, process substitution, subshells and groups,
 * heredocs, arithmetic, control keywords, unterminated quotes) makes the whole command unparsable: such a command is never allowed
 * by a rule and always asks.
 */
/** `loose` (the delete guard): leading keywords and array assignments stay in the words instead of failing. */
export function parseShell(command:string,loose=false):ShellParse{
 const segments:ShellSegment[]=[];
 let words:ShellWord[]=[],redirects:ShellRedirect[]=[];
 let word:ShellWord|null=null,pendingRedirect:string|null=null,dangling=false;
 const fail=(reason:string):ShellParse=>({ok:false,reason});
 const startWord=()=>{dangling=false;return word??={text:'',expanded:false,glob:false};};
 const endWord=():string|undefined=>{
  if(!word)return undefined;
  const done=word;word=null;
  if(pendingRedirect!==null){redirects.push({op:pendingRedirect,target:done.text});pendingRedirect=null;return undefined;}
  words.push(done);return undefined;
 };
 const endSegment=(allowEmpty:boolean):string|undefined=>{
  endWord();
  if(pendingRedirect!==null)return 'redirect without a target';
  if(!words.length&&!redirects.length){if(allowEmpty)return undefined;return 'empty command';}
  const assignments:string[]=[];
  while(words.length&&/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!.text)&&!words[0]!.expanded)assignments.push(words.shift()!.text);
  segments.push({words,redirects,assignments});words=[];redirects=[];
  return undefined;
 };
 const text=command;
 for(let index=0;index<text.length;index++){
  const char=text[index]!,next=text[index+1];
  if(char==='\\'){
   if(next===undefined)return fail('trailing backslash');
   if(next==='\n'){index++;continue;}
   startWord().text+=next;index++;continue;
  }
  if(char==="'"){
   const end=text.indexOf("'",index+1);
   if(end<0)return fail('unterminated quote');
   startWord().text+=text.slice(index+1,end);index=end;continue;
  }
  if(char==='"'){
   const current=startWord();
   let closed=false;
   for(index++;index<text.length;index++){
    const inner=text[index]!;
    if(inner==='"'){closed=true;break;}
    if(inner==='`')return fail('backtick');
    if(inner==='\\'){const after=text[index+1];if(after!==undefined&&'"\\$`\n'.includes(after)){if(after!=='\n')current.text+=after;index++;continue;}current.text+=inner;continue;}
    if(inner==='$'){
     const read=readDollar(text,index);
     if(!read.ok)return fail(read.reason);
     current.text+=text.slice(index,read.end+1);current.expanded=current.expanded||read.expansion;index=read.end;continue;
    }
    current.text+=inner;
   }
   if(!closed)return fail('unterminated quote');
   continue;
  }
  if(char==='`')return fail('backtick');
  if(char==='$'){
   const read=readDollar(text,index);
   if(!read.ok)return fail(read.reason);
   const current=startWord();
   current.text+=text.slice(index,read.end+1);current.expanded=current.expanded||read.expansion;index=read.end;continue;
  }
  if(char==='#'&&!word){const end=text.indexOf('\n',index);if(end<0)break;index=end-1;continue;}
  if(char===' '||char==='\t'){endWord();continue;}
  if(char==='\n'||char===';'){
   if(char===';'&&next===';')return fail('case terminator');
   const problem=endSegment(true);if(problem)return fail(problem);continue;
  }
  if(char==='&'){
   if(next==='&'){const problem=endSegment(false);if(problem)return fail(problem);index++;dangling=true;continue;}
   if(next==='>'){endWord();const append=text[index+2]==='>';pendingRedirect=append?'&>>':'&>';index+=append?2:1;continue;}
   const problem=endSegment(false);if(problem)return fail(problem);continue;
  }
  if(char==='|'){
   if(next==='|'||next==='&'){const problem=endSegment(false);if(problem)return fail(problem);index++;dangling=true;continue;}
   const problem=endSegment(false);if(problem)return fail(problem);dangling=true;continue;
  }
  if(char==='('||char===')')return fail('subshell or group');
  if(char==='>'||char==='<'){
   // A descriptor number right before it belongs to the redirection (`2>`), not to the word.
   let op=char;
   const before=word as ShellWord|null;
   if(before&&/^\d+$/.test(before.text)&&!before.expanded){op=before.text+char;word=null;}else endWord();
   if(pendingRedirect!==null)return fail('redirect without a target');
   if(next==='(')return fail('process substitution');
   if(char==='<'&&next==='<'){
    if(text[index+2]==='<'){pendingRedirect=op+'<<';index+=2;continue;}
    return fail('heredoc');
   }
   if(next==='>'||next==='|'||(char==='<'&&next==='>')){op+=next;index++;}
   if(text[index+1]==='&'){
    // `2>&1`, `>&2`, `<&0`, `>&-`: descriptor copies, no file.
    const fd=/^(\d+|-)/.exec(text.slice(index+2));
    if(fd){redirects.push({op:op+'&',target:null});index+=1+fd[0].length;continue;}
    op+='&';index++;
   }
   pendingRedirect=op;continue;
  }
  const current=startWord();
  if(char==='*'||char==='?'||char==='[')current.glob=true;
  current.text+=char;
 }
 const problem=endSegment(true);
 if(problem)return fail(problem);
 if(dangling)return fail('operator without a command after it');
 if(!segments.length)return fail('empty command');
 if(!loose)for(const segment of segments){
  const first=segment.words[0];
  if(first&&!first.expanded&&keywords.has(first.text))return fail('shell keyword '+first.text);
  if(first&&/^[A-Za-z_][A-Za-z0-9_]*\+?=\(/.test(first.text))return fail('array assignment');
 }
 return {ok:true,segments};
}
/** A `$` at `index`: a variable or ${…} expansion (allowed, marked), or $(…), $((…)), $[…] (not understood). */
function readDollar(text:string,index:number):{ok:true;end:number;expansion:boolean}|{ok:false;reason:string}{
 const next=text[index+1];
 if(next==='(')return {ok:false,reason:'command substitution'};
 if(next==='['||next==="'"||next==='"')return {ok:false,reason:'special quoting'};
 if(next==='{'){
  const end=text.indexOf('}',index+2);
  if(end<0)return {ok:false,reason:'unterminated expansion'};
  const inner=text.slice(index+2,end);
  if(/[`$(]/.test(inner))return {ok:false,reason:'nested expansion'};
  return {ok:true,end,expansion:true};
 }
 if(next!==undefined&&nameStart.test(next)){
  let end=index+1;
  while(end+1<text.length&&nameChar.test(text[end+1]!))end++;
  return {ok:true,end,expansion:true};
 }
 if(next!==undefined&&/[0-9@*#?$!-]/.test(next))return {ok:true,end:index+1,expansion:true};
 // A lone `$` is a literal dollar.
 return {ok:true,end:index,expansion:false};
}

/** Output redirections (`>`, `>>`, `&>`, `>|`, `<>`) to a real file (anything but /dev/null and descriptor copies). */
export function writesFiles(segment:ShellSegment):string[]{
 return segment.redirects.filter(item=>item.target!==null&&/>/.test(item.op)&&item.target!=='/dev/null').map(item=>item.target!);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Words a rule matches: git's harmless global options (`-C dir`, `--no-pager`) are left out, so `git -C repo log` is `git log`.

export function commandWords(segment:ShellSegment):ShellWord[]{
 const words=segment.words;
 if(words[0]?.text!=='git'||words[0].expanded)return words;
 const out=[words[0]];
 let index=1;
 for(;index<words.length;index++){
  const value=words[index]!.text;
  if(value==='-C'&&index+1<words.length){index++;continue;}
  if(value==='--no-pager'||value==='-P')continue;
  break;
 }
 return [...out,...words.slice(index)];
}

/** Whether a segment's words start with the rule's words, or are exactly them when `exact` (literal words only; no assignments before the command). */
export function segmentMatches(segment:ShellSegment,prefix:string,exact=false):boolean{
 if(segment.assignments.length)return false;
 const want=prefix.trim().split(/\s+/).filter(Boolean),have=commandWords(segment);
 if(!want.length||have.length<want.length||exact&&have.length!==want.length)return false;
 return want.every((part,index)=>!have[index]!.expanded&&have[index]!.text===part);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Read-only commands (auto-allowed after untrusted input; setting safety.readOnlyCommands)

const plainReaders=new Set(['ls','pwd','cat','head','tail','wc','file','stat','du','df','which','whoami','date','uname','basename','dirname','realpath','readlink','cut','nl','cmp','diff','true','false','test','echo','printf','id','ps','grep','egrep','fgrep','jq','cd','type','tree','sort','uniq','rg','find','git']);
const gitReaders=new Set(['status','log','diff','show','branch','rev-parse','ls-files','blame','describe','shortlog','remote','tag','grep','reflog','show-ref','ls-tree','cat-file','merge-base','rev-list','count-objects','stash']);
const gitBranchFlags=/^(-a|-r|-v|-vv|-l|--list|--all|--remotes|--show-current|--merged|--no-merged|--contains|--no-contains|--verbose|--color(=\w+)?|--no-color|--sort=.+|--format=.+|--points-at=.+)$/;
const gitDangerous=/^(--output(=.*)?|-o|--ext-diff|--textconv|--exec(=.*)?|--upload-pack(=.*)?|-O.*|--open-files-in-pager(=.*)?|--run|--exec-path(=.*)?)$/;
const findDangerous=new Set(['-exec','-execdir','-ok','-okdir','-delete','-fprint','-fprint0','-fprintf','-fls']);

/**
 * Whether a simple command obviously only reads: a known reader, literal words only (no $VAR), no output redirection to a file,
 * no secret path (run-taint.ts isSecretPath: reading one keeps asking, and it arms the exfiltration rule), and none of the options
 * that make a reader write or run something (`find -exec`, `sort -o`, `rg --pre`, `git diff --output`, `git -c …`).
 */
export function readOnlySegment(segment:ShellSegment):boolean{
 if(segment.assignments.length||!segment.words.length)return false;
 if(segment.words.some(word=>word.expanded))return false;
 if(writesFiles(segment).length)return false;
 const texts=segment.words.map(word=>word.text),words=commandWords(segment).map(word=>word.text);
 if(texts.some(text=>isSecretPath(text))||segment.redirects.some(item=>item.target!==null&&isSecretPath(item.target)))return false;
 const [command,...args]=words;
 if(!command||!plainReaders.has(command))return false;
 switch(command){
  case 'find':return !args.some(arg=>findDangerous.has(arg));
  case 'sort':return !args.some(arg=>arg==='-o'||arg.startsWith('--output')||arg.startsWith('--compress-program')||/^-[a-zA-Z]*o/.test(arg)&&!arg.startsWith('--'));
  case 'uniq':return args.filter(arg=>!arg.startsWith('-')).length<=1;
  case 'rg':return !args.some(arg=>arg==='--pre'||arg.startsWith('--pre=')||arg==='--search-zip'||arg==='-z');
  case 'tree':return !args.some(arg=>arg==='-o'||arg.startsWith('-o'));
  case 'date':return !args.some(arg=>arg==='-s'||arg.startsWith('--set'));
  case 'file':return !args.some(arg=>arg==='-C'||arg==='--compile');
  case 'git':{
   // Words before the subcommand other than -C/--no-pager (left out by commandWords), such as `-c core.pager=…`, are refused.
   const [sub,...rest]=args;
   if(!sub||!gitReaders.has(sub))return false;
   if(rest.some(arg=>gitDangerous.test(arg)))return false;
   if(sub==='branch')return rest.every(arg=>gitBranchFlags.test(arg));
   if(sub==='tag')return rest.every(arg=>arg==='-l'||arg==='--list'||arg==='-n');
   if(sub==='remote')return rest.length===0||rest.length===1&&(rest[0]==='-v'||rest[0]==='--verbose')||rest.length===2&&rest[0]==='get-url';
   if(sub==='stash')return rest[0]==='list'||rest[0]==='show';
   return true;
  }
  default:return true;
 }
}
/** Whether every part of a command only reads (false when it cannot be parsed). */
export function readOnlyCommand(command:string):boolean{
 const parsed=parseShell(command);
 return parsed.ok&&parsed.segments.every(readOnlySegment);
}

/** Commands that send data out; after a secret path was read no rule allows them (run-taint.ts exfiltration rule). */
const senders=new Set(['curl','wget','nc','ncat','netcat','ssh','scp','sftp','rsync','ftp','telnet','socat','http','https','xh','aria2c']);
export function sendsData(segment:ShellSegment):boolean{
 const words=commandWords(segment);
 const first=words[0]?.text??'';
 if(senders.has(first.split('/').at(-1)!))return true;
 return first==='git'&&['push','send-email','remote'].includes(words[1]?.text??'');
}

// ---------------------------------------------------------------------------------------------------------------------------
// The prefix a card suggests for one simple command

const neverSuggested=new Set(['sudo','su','doas','env','xargs','eval','exec','source','.','command','builtin','nohup','nice','time','timeout','watch','sh','bash','zsh','fish','dash','ksh','csh','tcsh','osascript','open','parallel','find','awk','gawk','sed','perl','ruby','php','lua','tclsh','expect','ssh','powershell','pwsh','cmd']);
const interpreters=new Set(['node','python','python3','tsx','ts-node']);
const interpreterInline=/^(-e|-c|-p|--eval|--print|-|-i|--interactive|run)$/;
const packageManagers=new Set(['npm','pnpm','yarn','bun','uv']);
const twoLevel=new Set(['git','npm','pnpm','yarn','bun','cargo','go','docker','kubectl','gh','brew','pip','pip3','uv','make','swift','xcodebuild','gradle','mvn','dotnet','terraform','helm','poetry','composer','rustup','deno','vitest','jest','tsc','vite','turbo','nx','gcloud','aws','az','systemctl','launchctl','tmux']);
const threeLevel:Readonly<Record<string,ReadonlySet<string>>>={
 git:new Set(['stash','remote','worktree','submodule','config','notes','lfs']),
 docker:new Set(['compose','container','image','volume','network','buildx','system','context']),
 gh:new Set(['pr','issue','repo','run','workflow','release','api','gist','auth']),
 aws:new Set(['s3','ec2','iam','lambda','sts','ecr','ecs','logs','cloudformation']),
 gcloud:new Set(['compute','container','auth','config','projects','run','storage']),
 kubectl:new Set(['config','rollout']),
 cargo:new Set([]),
};
/** Commands that change or destroy things: the suggestion is the whole command (up to 6 words), never just its name. */
const destructive=new Set(['rm','rmdir','mv','cp','dd','chmod','chown','chgrp','kill','killall','pkill','shutdown','reboot','halt','mkfs','diskutil','launchctl','systemctl','truncate','shred','ln','install','unlink','curl','wget','scp','rsync','defaults','security','crontab']);
const plainWord=/^[A-Za-z0-9_@][A-Za-z0-9_@:.+\-]*$/;

export interface ExecPattern {pattern:string;exact?:true}
/** The rule a card offers for one simple command: a prefix, or the exact command for commands that change or destroy things. */
export function suggestExec(segment:ShellSegment):ExecPattern|null{
 if(deleteShellPlan({ok:true,segments:[segment]},'/'))return null;
 const prefix=suggestPrefix(segment);
 if(!prefix)return null;
 return destructive.has(commandWords(segment)[0]?.text??'')?{pattern:prefix,exact:true}:{pattern:prefix};
}
/**
 * The rule words a card offers for one simple command, or null when none is safe to offer (a wrapper like sudo/env/xargs, an
 * inline script `python -c`, a shell, assignments before the command, a command word that is a variable or a glob).
 */
export function suggestPrefix(segment:ShellSegment):string|null{
 if(segment.assignments.length)return null;
 const words=commandWords(segment);
 const first=words[0];
 if(!first||first.expanded||first.glob||!/^[A-Za-z0-9_.\-/+]+$/.test(first.text))return null;
 const name=first.text;
 if(neverSuggested.has(name)||neverSuggested.has(name.split('/').at(-1)!))return null;
 const rest=words.slice(1);
 const plain=(index:number)=>{const word=rest[index];return word&&!word.expanded&&!word.glob&&plainWord.test(word.text)?word.text:undefined;};
 if(interpreters.has(name)){
  const arg=rest[0];
  if(!arg)return null;
  if(arg.text==='--version'||arg.text==='-v'||arg.text==='-V')return name+' '+arg.text;
  if(name.startsWith('python')&&arg.text==='-m'){const module=plain(1);return module?name+' -m '+module:null;}
  if(arg.expanded||arg.glob||interpreterInline.test(arg.text)||arg.text.startsWith('-'))return null;
  return name+' '+arg.text;
 }
 if(packageManagers.has(name)){
  const sub=plain(0);
  if(!sub)return null;
  if(['run','run-script','exec','x','dlx'].includes(sub)){const target=plain(1);return target?name+' '+sub+' '+target:null;}
  if(name==='bun'&&!['test','install','add','remove','build','outdated','pm'].includes(sub))return null;
  return name+' '+sub;
 }
 if(name==='npx'||name==='bunx'||name==='pnpx'){const target=plain(0);return target?name+' '+target:null;}
 if(destructive.has(name)){
  const all=words.slice(0,6);
  if(all.some(word=>word.expanded||word.glob))return null;
  return all.map(word=>word.text).join(' ');
 }
 if(twoLevel.has(name)){
  const sub=plain(0);
  if(!sub)return name==='git'?null:name;
  const third=threeLevel[name]?.has(sub)?plain(1):undefined;
  // `git push`, `git reset`… stay two words: the card shows what they allow.
  return name+' '+sub+(third&&!third.startsWith('-')?' '+third:'');
 }
 return name;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Calls and rules

export interface RuleCall {
 tool:string;args:Record<string,unknown>;
 /** The run's work folder: relative paths of the file tools resolve against it. */root:string;
 /** The run's own temporary folder ($AGENTOS_SCRATCH) on this machine: what only changes files in there is not asked about. */scratch?:string;
}
export interface RuleScopeIds {sessionId:string;projectId:string|null}

const expandHome=(path:string)=>path==='~'||path.startsWith('~/')?join(homedir(),path.slice(1)):path;
/** The absolute target of a file tool call, or null. */
export function editTarget(call:RuleCall):string|null{
 const path=call.args.path;
 return typeof path==='string'&&path?resolve(call.root,expandHome(path)):null;
}
/** The host of a URL, lowercased, or null. */
export function hostOf(url:unknown):string|null{
 if(typeof url!=='string')return null;
 try{const parsed=new URL(url);return parsed.protocol==='http:'||parsed.protocol==='https:'?parsed.hostname.toLowerCase().replace(/\.$/,''):null;}catch{return null;}
}
const domainMatches=(host:string,domain:string)=>{const want=domain.toLowerCase().replace(/^\*\./,'').replace(/\.$/,'');return host===want||host.endsWith('.'+want);};
/** The main argument other tools are told apart by (action, engine). */
export function mainArgument(args:Record<string,unknown>):string|undefined{
 for(const key of ['action','engine'])if(typeof args[key]==='string'&&args[key])return String(args[key]);
 return undefined;
}

/** Tools no rule ever allows: settings, upgrades, remote machines and agents, automations (the admin risk of run-policy.ts). */
export function neverAllowedByRule(tool:string):boolean{
 return toolRisk(tool)==='admin'||tool==='terminal';
}
const ruleCovers=(rule:Pick<ToolRule,'tool'>,tool:string)=>ruleTool(rule.tool)===ruleTool(tool);
export function inScope(rule:Pick<ToolRule,'scope'|'scopeId'>,ids:RuleScopeIds):boolean{
 return rule.scope==='global'||rule.scope==='session'&&rule.scopeId===ids.sessionId||rule.scope==='project'&&ids.projectId!==null&&rule.scopeId===ids.projectId;
}

/** Whether a non-exec rule matches a call. */
function matchesCall(rule:Pick<ToolRule,'tool'|'pattern'>,call:RuleCall):boolean{
 const tool=ruleTool(call.tool);
 if(!ruleCovers(rule,tool))return false;
 if(tool==='edit'){
  const target=editTarget(call);
  if(!target||isSecretPath(target))return false;
  const folder=resolve(expandHome(rule.pattern));
  return isAbsolute(expandHome(rule.pattern))&&inside(folder,target);
 }
 if(tool==='web_fetch'||tool==='browser'){
  if(call.args.action==='batch'&&Array.isArray(call.args.actions)){
   const hosts=(call.args.actions as unknown[]).map(step=>step&&typeof step==='object'?(step as Record<string,unknown>).url:undefined).map(hostOf);
   return hosts.length>0&&hosts.every(host=>host!==null&&domainMatches(host,rule.pattern));
  }
  const host=hostOf(call.args.url);
  if(host)return domainMatches(host,rule.pattern);
  return false;
 }
 return rule.pattern==='*'||rule.pattern===mainArgument(call.args);
}

/** Candidate paths are hints for the local impact scan, never authorization or a complete shell evaluation. */
export interface DeleteImpactPlan {/** The parts of the command the card is about, or the syntax that was not understood. */why?:string[];targets:string[];unknown:boolean;copies?:{destination:string;sources:string[]}[]}
const removeCommands=new Set(['rm','rmdir','unlink','shred','truncate','gtruncate','grm','gunlink','gshred','grmdir','trash','trash-put','wipe','srm','dd','tee','rsync','rclone','ditto','scp','install','mv','cp','gcp','gmv','patch','sponge','rimraf','del-cli','fallocate','wipefs','mkfs','newfs']);
const gitKnown=new Set(['add','am','apply','archive','bisect','bundle','checkout','checkout-index','cherry-pick','clean','clone','commit','config','difftool','fetch','filter-branch','format-patch','gc','init','lfs','merge','mergetool','mv','notes','prune','pull','push','read-tree','rebase','remote','repack','reset','restore','revert','rm','send-email','sparse-checkout','submodule','switch','update-index','update-ref','worktree']);
const sqlClients=/^(?:sqlite3?|psql|pg_restore|dropdb|mysql|mariadb|mysqlsh|sqlcmd|sqlplus|mongosh?|redis-cli|duckdb|clickhouse(?:-client)?|bq)$/i;
const shellWrappers=new Set(['sudo','doas','su','env','xargs','eval','exec','source','.','command','builtin','nohup','nice','time','timeout','watch','sh','bash','zsh','fish','dash','ksh','csh','tcsh','osascript','open','parallel','ssh','powershell','pwsh','cmd','busybox','toybox','stdbuf','chroot','unshare','nsenter','setsid','flock','screen','tmux','trap','zmodload','enable','ed','ex']);
const scriptRunner=/^(?:node|deno|bun|tsx|ts-node|python[\d.]*|pypy[\d.]*|perl|ruby|php|lua|tclsh|expect)$/;
/** Runs its remaining words as a command, here or in a container: what it starts is looked for among them. */
const commandRunners=/^(?:docker|podman|nerdctl|kubectl|npx|bunx|pnpx|pnpm|npm|yarn|corepack|uvx?|poetry|mise|direnv|fd|rg|entr)$/;
const startsRemoval=/^(?:rm|rmdir|unlink|shred|truncate|mv|cp|dd|rimraf|del-cli|sh|bash|zsh|dash)$/;
/** Words that name a removal in command-line tools (aws s3 rm, terraform destroy, prisma migrate reset, gh repo delete). */
const removalWord=/^(?:-{0,2}(?:delete|remove|prune|purge)|rm|rmi|rb|drop|destroy|erase\w*|reset|uninstall|unpublish|flushall|flushdb|deinit|down)$/i;
/** Environment that changes which program runs or what it loads first. */
const loaderVariable=/^(?:PATH|IFS|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|ZDOTDIR|EDITOR|VISUAL|PAGER|NODE_OPTIONS|NODE_PATH|RUBYOPT|PYTHON\w*|PERL5\w*|LD_\w*|DYLD_\w*|GIT_\w*)\+?=/;
/** An interpreter given a script file or module runs like any other program; inline code, its input and unknown options are not read here. */
function inlineCode(words:readonly ShellWord[]):boolean{
 const [first,second]=words;
 if(!first||first.expanded||first.glob)return true;
 if(first.text==='-m')return !second||!plainWord.test(second.text);
 return first.text.startsWith('-')&&!/^(?:--version|-v|-V|--test|--check)$/.test(first.text)||/^(?:eval|repl)$/.test(first.text);
}
/** The command behind a plain prefix (`FOO=1 x`, `env FOO=1 x`, `timeout 60 x`, `nohup x`); any option of the prefix leaves it as it is. */
export function behindPrefix(words:readonly ShellWord[]):readonly ShellWord[]{
 let rest=words;
 for(let depth=0;depth<8;depth++){
  const [head,...after]=rest;
  if(!head||head.expanded||head.glob)return rest;
  const name=basename(head.text);
  let index=0;
  if(name==='env')while(after[index]&&!after[index]!.expanded&&/^[A-Za-z_]\w*=/.test(after[index]!.text)&&!loaderVariable.test(after[index]!.text))index++;
  else if(name==='timeout'){if(!/^\d+(?:\.\d+)?[smhd]?$/.test(after[0]?.text??''))return rest;index=1;}
  else if(!['nohup','time','nice','command'].includes(name))return rest;
  const next=after[index];
  if(!next||next.text.startsWith('-')||/^[A-Za-z_]\w*=/.test(next.text))return rest;
  rest=after.slice(index);
 }
 return rest;
}
const dynamicPath=(text:string)=>/[\u0000-\u001f\u007f$*?{}[\]\\]/.test(text)||text.startsWith('~')&&!/^~(?:\/|$)/.test(text);
/** Git commands whose variable arguments cannot turn them into a removal. */
const gitPlain=new Set([...gitReaders,'add','commit','config','clone','ls-remote']);for(const name of ['branch','remote','tag','reflog','stash'])gitPlain.delete(name);
function plainGit(words:readonly ShellWord[]):boolean{
 let i=0;
 while(words[i]&&!words[i]!.expanded&&words[i]!.text.startsWith('-'))i+=words[i]!.text==='-C'?2:1;
 const sub=words[i];
 return !!sub&&!sub.expanded&&!sub.glob&&gitPlain.has(sub.text);
}
/** An awk program that starts commands or writes files; one built from variables counts as such. */
function awkWrites(words:readonly ShellWord[]):boolean{
 return words.some((word,i)=>word.expanded&&words[i-1]?.text!=='-v'||/^-(?:f|i)|^--(?:file|include|in-place)/.test(word.text)||/\bsystem\s*\(|\bprintf?\b[^;}\n]*>|(?:^|[^|])\|(?:[^|]|$)/.test(word.text));
}
/** The files `sed -i` rewrites, or null when its options are not read with certainty. */
function sedFiles(values:readonly string[]):string[]|null{
 const files:string[]=[];let script=false;
 for(let i=0;i<values.length;i++){
  const value=values[i]!;
  if(value===''&&/^-\w*i$/.test(values[i-1]??''))continue;
  if(/^-\w*i\w*[ef]$/.test(value))return null;
  if(/^-\w*[ef]$/.test(value)||value==='--expression'||value==='--file'){i++;script=true;continue;}
  if(value.startsWith('-')){if(/^--(?:expression|file)=/.test(value))script=true;continue;}
  if(script)files.push(value);else script=true;
 }
 return files.length?files:null;
}
const leading=new Set(['if','then','elif','else','fi','while','until','do','done','esac','!','{','}','time']);
/** The command of a part after its shell keywords; the heads of loops, `case` and `[[ … ]]` run nothing themselves. */
export function withoutKeywords(segment:ShellSegment):ShellSegment{
 let words=segment.words;
 for(;;){
  const first=words[0];
  if(!first||first.expanded)break;
  if(leading.has(first.text)){words=words.slice(1);continue;}
  if(first.text==='function'){words=words.slice(2);continue;}
  if(first.text==='for'||first.text==='select'||first.text==='case')words=[];
  else if(first.text==='[['){return {words:[],redirects:[],assignments:[]};}
  break;
 }
 if(words===segment.words)return segment;
 const assignments=[...segment.assignments];
 while(words[0]&&!words[0].expanded&&/^[A-Za-z_]\w*=/.test(words[0].text)){assignments.push(words[0].text);words=words.slice(1);}
 return {words,redirects:segment.redirects,assignments};
}
/** Whether every target is a real path inside `scratch` itself (no link on the way, no link as the file). */
function onlyInScratch(targets:readonly string[],scratch:string):boolean{
 try{
  const home=realpathSync(scratch);
  return targets.length>0&&targets.every(path=>{
   const folder=realpathSync(dirname(path));
   if(resolve(path)===resolve(scratch)||!inside(home,folder)){return false;}
   try{return !lstatSync(path).isSymbolicLink();}catch{return true;}
  });
 }catch{return false;}
}
/** A command line judged piece by piece (shell-unfold.ts): only a part that can delete or overwrite, or one not understood, asks. */
function deleteCommandPlan(command:string,base:string,scratch?:string):DeleteImpactPlan|null{
 const pieces=unfoldShell(command);
 if(!pieces)return {why:['해석하지 못한 구문'],targets:[],unknown:true};
 const moves=/(?:^|[\s;&|(])(?:cd|pushd|popd)\s/.test(command),known=scratch&&!/(?:^|[^$\w{])AGENTOS_SCRATCH\b/.test(command)?scratch:undefined;
 const plans:DeleteImpactPlan[]=[];let relative=false;
 for(const [index,piece] of pieces.entries()){
  if(!piece.trim())continue;
  const parsed=parseShell(piece,true);
  if(!parsed.ok){if(parsed.reason==='empty command'&&!/[^\s;]/.test(piece))continue;return {why:['해석하지 못한 구문: '+parsed.reason],targets:[],unknown:true};}
  const plan=deleteShellPlan({ok:true,segments:parsed.segments.map(withoutKeywords)},base,{cd:index>0&&moves,...known?{scratch:known}:{},relative:()=>{relative=true;}});
  if(plan)plans.push(plan);
 }
 if(!plans.length)return null;
 const targets=[...new Set(plans.flatMap(plan=>plan.targets))].slice(0,32),copies=plans.flatMap(plan=>plan.copies??[]).slice(0,10),unknown=plans.some(plan=>plan.unknown);
 if(known&&!unknown&&!relative&&!copies.length&&onlyInScratch(targets,known))return null;
 return {why:[...new Set(plans.flatMap(plan=>plan.why??[]))].slice(0,6),targets,unknown,...copies.length?{copies}:{}};
}
function deleteShellPlan(parsed:ShellParse,base:string,from:{cd?:boolean;scratch?:string;relative?:()=>void}={}):DeleteImpactPlan|null{
 if(!parsed.ok)return {targets:[],unknown:true};
 let guarded=false,unknown=false,cd=!!from.cd,part='';
 const why=new Set<string>();
 const fill=(text:string)=>from.scratch?text.replace(/\$(?:AGENTOS_SCRATCH\b|\{AGENTOS_SCRATCH\})/g,()=>from.scratch!):text;
 const targets:string[]=[],copies:NonNullable<DeleteImpactPlan['copies']>=[];
 const mark=(uncertain=false)=>{guarded=true;unknown||=uncertain;if(part)why.add(part);};
 const asPath=(text:string)=>text&&!dynamicPath(text)&&!cd?resolve(base,expandHome(text)):null;
 const add=(raw:string)=>{const text=fill(raw),whole=isAbsolute(expandHome(text)),path=whole&&!dynamicPath(text)?resolve(expandHome(text)):asPath(text);if(!whole)from.relative?.();if(!path||targets.length>=32){unknown=true;return;}targets.push(path);};
 for(const segment of parsed.segments){
  const shown=[...segment.assignments,...segment.words.map(word=>word.text),...segment.redirects.flatMap(item=>item.target===null?[]:[item.op+' '+item.target])].join(' ').replaceAll('$__SUB','$(…)').replace(/\s+/g,' ');
  part=shown.length>100?shown.slice(0,99)+'…':shown;
  for(const {op,target} of segment.redirects)if(target!==null&&op.includes('>')&&!op.includes('>>')&&target!=='/dev/null'){mark();add(target);}
  const [head,...words]=behindPrefix(segment.words);
  if(!head){if(segment.assignments.some(item=>loaderVariable.test(item)))mark(true);continue;}
  const name=basename(head.text),values=words.map(word=>word.text);
  const has=(pattern:RegExp)=>values.some(value=>pattern.test(value));
  const operands=()=>{const boundary=values.indexOf('--');return values.filter((value,i)=>value!=='--'&&(boundary>=0&&i>boundary||!value.startsWith('-')));};
  if(['cd','pushd','popd'].includes(name)){cd=true;continue;}
  if(words.some(word=>word.expanded||word.glob)&&!(name==='git'&&plainGit(words))&&(['git','docker','podman','nerdctl','find','kubectl','helm'].includes(name)))mark(true);
  if(head.expanded||head.glob&&head.text!=='['||/[{}\n\r]/.test(head.text)||segment.assignments.some(item=>loaderVariable.test(item))||shellWrappers.has(name)&&!(/^(?:sh|bash|zsh|dash|ksh)$/.test(name)&&words[0]&&!words[0].expanded&&!words[0].glob&&!/^[-+]/.test(words[0].text))||scriptRunner.test(name)&&(!/^(?:node|deno|bun|tsx|ts-node|python[\d.]*|pypy[\d.]*)$/.test(name)||inlineCode(words))||sqlClients.test(name)||/^(?:mkfs|newfs)[.-]/.test(name))mark(true);
  if(commandRunners.test(name)&&values.some(value=>startsRemoval.test(basename(value))||sqlClients.test(basename(value)))||name==='fd'&&has(/^(?:-[xX]|--exec(?:-batch)?)$/)||name==='rg'&&has(/^--pre(?:=|$)/))mark(true);
  if(name!=='git'&&has(removalWord)&&!readOnlySegment({...segment,words:[head,...words]}))mark(true);
  if(name==='sort'&&has(/^(?:-\w*o|--output)/)||name==='openssl'&&has(/^-out$/)||name==='git'&&has(/^--output(?:=|$)/)||name==='sed'&&has(/(?:^|[;{}\/\d$])\s*[wW]\s+\S/))mark(true);
  if(removeCommands.has(name)){
   const paths=operands();
   if(/^(?:cp|mv|gcp|gmv|install)$/.test(name)){
    const option=values.find(word=>word.startsWith('--target-directory='));
    const index=values.findIndex(word=>word==='-t'||word==='--target-directory');
    const selected=option?.slice('--target-directory='.length)??(index>=0?values[index+1]:undefined);
    const remaining=paths.filter(path=>selected===undefined||path!==selected);
    const destination=asPath(selected??remaining.at(-1)??''),sources=selected===undefined?remaining.slice(0,-1):remaining;
    mark(true); // A directory target may overwrite descendants; mv also removes its source names.
    if(destination&&copies.length<10)copies.push({destination,sources:sources.slice(0,10).flatMap(path=>{const source=asPath(path);return source?[source]:[];})});
    if(/^(?:mv|gmv)$/.test(name))for(const path of sources)add(path);
   }else if(/^(?:rm|rmdir|unlink|shred|truncate|trash|trash-put|srm|wipe|g(?:rm|rmdir|unlink|shred|truncate)|tee)$/.test(name)){
    mark(name.includes('truncate')&&has(/^-(?:[sro]|-size|-reference)/)||!paths.length);
    for(const path of paths)add(path);
   }else{
    mark(true);
    if(name==='dd')for(const arg of values)if(arg.startsWith('of='))add(arg.slice(3));
   }
  }
  if(name==='find'&&has(/^-(?:delete|exec(?:dir)?|ok(?:dir)?|f(?:ls|print(?:0|f)?))$/)){
   mark(true);const roots=values.slice(0,values.findIndex(word=>/^[-!?()]|^[,]$/.test(word)));for(const path of roots.length?roots:['.'])add(path);
  }
  if(name==='git'){
   // Skip known global options with values. Configuration, aliases, and dynamic subcommands cannot be resolved here.
   let i=0,gitBase=base,indirect=false,elsewhere=false;
   while(i<values.length&&values[i]!.startsWith('-')){
    const arg=values[i++]!;
    if(arg==='-C'&&values[i]){const folder=fill(values[i++]!);if(dynamicPath(folder))elsewhere=true;else gitBase=resolve(gitBase,expandHome(folder));continue;}
    if(['--no-pager','-P','--paginate','-p','--no-optional-locks','--literal-pathspecs'].includes(arg))continue;
    indirect=true;break;
   }
   const sub=values[i],rest=values.slice(i+1),flags=(p:RegExp)=>rest.some(word=>p.test(word));
   if(indirect||!sub||/[${}*?]/.test(sub))mark(true);
   else if(!gitReaders.has(sub)&&!gitKnown.has(sub))mark(true);
   else if(sub==='clean'||sub==='reset'&&flags(/^(?:--hard|--keep|--merge)$/)||sub==='branch'&&flags(/^(?:--delete|--move|--force|-\w*[dDMf]\w*)$/)||sub==='push'&&flags(/^(?:--(?:delete|force[\w-]*|mirror|prune)(?:=.*)?|-\w*[df]\w*|[+:].*)$/)||sub==='fetch'&&flags(/^(?:--(?:force|prune[\w-]*)|-\w*[fpP]\w*|\+.*)$/)||sub==='pull'&&flags(/^(?:--(?:force|prune[\w-]*)|-\w*[fp]\w*|\+.*)$/)||
    sub==='remote'&&/^(?:rm|remove|prune)$/.test(rest[0]??'')||sub==='remote'&&rest[0]==='update'&&flags(/^(?:-p|--prune)$/)||sub==='reflog'&&/^(?:expire|delete)$/.test(rest[0]??'')||['submodule','notes','lfs'].includes(sub)&&flags(/^(?:deinit|remove|prune)$/)||sub==='archive'&&flags(/^-o/)||
    sub==='checkout'&&!(flags(/^-b$/)&&!flags(/^(?:-\w*[fBm]\w*|--force|--merge|--)$/))||sub==='switch'&&flags(/^(?:-\w*[fCm]\w*|--force\S*|--discard-changes|--merge|--conflict\S*)$/)||
    ['restore','rebase','revert','filter-branch','gc','prune','update-ref','read-tree','checkout-index','rm','mv','apply'].includes(sub)||sub==='stash'&&!['list','show'].includes(rest[0]??'')||sub==='worktree'&&['remove','prune','move'].includes(rest[0]??'')||sub==='tag'&&flags(/^(?:--delete|--force|-\w*[df]\w*)$/)){
    mark(true);
    if(['clean','reset','restore','checkout','rm','apply'].includes(sub)&&!cd&&!elsewhere)add(gitBase);
   }
  }
  if(/^(?:docker|podman|nerdctl|docker-compose|kubectl|helm)$/.test(name)&&has(/^(?:rm|rmi|remove|prune|down|delete|uninstall|replace)$/))mark(true);
  if((name==='sed'||name==='gsed')&&has(/^(?:-\w*i|--in-place)/)){const files=sedFiles(values);mark(!files);for(const file of files??[])add(file);}
  if((name==='awk'||name==='gawk')&&awkWrites(words)||name==='sftp'||name==='ftp'||name==='curl'&&has(/^(?:-[A-Za-z]*[oOK]|--(?:output|remote-name|config)|DELETE$)/)||name==='wget'||name==='ln'&&has(/^(?:-\w*f|--force)$/)||['unzip','tar','bsdtar','7z'].includes(name))mark(true);
 }
 return guarded?{why:[...why],targets:[...new Set(targets)],unknown,...copies.length?{copies}:{}}:null;
}
/** One gate for rule suggestions, stored rules and runtime approval. A failed parse is always a one-time decision. */
export function deleteImpactPlan(call:RuleCall):DeleteImpactPlan|null{
 const tool=ruleTool(call.tool),{args,root}=call;
 if(tool==='exec'){
  const base=typeof args.cwd==='string'&&args.cwd&&!dynamicPath(args.cwd)?resolve(root,expandHome(args.cwd)):root;
  const plan=typeof args.command==='string'&&args.command.trim()?deleteCommandPlan(args.command,base,call.scratch):{targets:[],unknown:true};
  return plan&&typeof args.cwd==='string'&&dynamicPath(args.cwd)?{...plan.why?{why:plan.why}:{},targets:[],unknown:true}:plan;
 }
 if(call.tool==='apply_patch'){
  try{
   if(typeof args.input!=='string'||args.input.length>1_000_000)return {targets:[],unknown:true};
   const ops=parsePatch(args.input).filter(op=>op.kind==='delete'||op.kind==='update'&&op.moveTo);
   return ops.length?{targets:ops.slice(0,32).map(op=>resolve(root,expandHome(op.path))),unknown:ops.length>32}:null;
  }catch{return {targets:[],unknown:true};}
 }
 // A terminal made with a command runs it; what is typed into one reaches a shell nobody reads here. A pane may be a conversation (s:…).
 if(call.tool==='terminal'&&args.action==='create')return typeof args.command==='string'?deleteCommandPlan(args.command,typeof args.cwd==='string'?resolve(root,expandHome(args.cwd)):root):null;
 if(call.tool==='code_execution'||call.tool==='terminal'&&['send','keys'].includes(String(args.action))||call.tool==='pane'&&args.action==='send'&&/^t(?::|\d+$)/i.test(String(args.pane??'').trim()))return {targets:[],unknown:true};
 if(typeof args.sql==='string'||/(?:^|_)(?:sql|database|db|postgres(?:ql)?|sqlite|mysql|mongo(?:db)?|redis|supabase)(?:_|$)/i.test(call.tool)&&/(?:delete|drop|truncate|exec|query|run)/i.test(call.tool+' '+String(args.action??'')))return {targets:[],unknown:true};
 return null;
}

export type RuleVerdict={effect:'deny';rules:ToolRule[]}|{effect:'allow';rules:ToolRule[];readOnly:number}|{effect:'none'};

/**
 * A call against the rules that apply to it (already filtered by scope): a deny rule wins over everything (for exec: one matching
 * part of the command is enough), then allow rules (for exec: every part must be allowed by a rule, or be a read-only command when
 * `readOnly` is on, and nothing may be written by redirection). Unparsable commands are never allowed; a deny rule still catches them
 * when its words appear at a command boundary of the raw text. `exfil` (a secret path was read in this run): nothing that sends is
 * allowed by a rule.
 */
export function judgeCall(rules:readonly ToolRule[],call:RuleCall,options:{readOnly:boolean;exfil:boolean}):RuleVerdict{
 const tool=ruleTool(call.tool),deny=rules.filter(rule=>rule.effect==='deny'),allow=rules.filter(rule=>rule.effect==='allow');
 if(tool==='exec'){
  const command=typeof call.args.command==='string'?call.args.command:'';
  const parsed=parseShell(command);
  const execDeny=deny.filter(rule=>ruleCovers(rule,'exec'));
  if(!parsed.ok){
   const hits=execDeny.filter(rule=>rawCommandHas(command,rule.pattern));
   return hits.length?{effect:'deny',rules:hits}:{effect:'none'};
  }
  const hits=execDeny.filter(rule=>parsed.segments.some(segment=>segmentMatches(segment,rule.pattern,rule.exact)));
  if(hits.length)return {effect:'deny',rules:hits};
  if(deleteImpactPlan(call))return {effect:'none'};
  if(options.exfil&&parsed.segments.some(sendsData))return {effect:'none'};
  if(parsed.segments.some(segment=>segment.words.concat(segment.redirects.flatMap(item=>item.target===null?[]:[{text:item.target,expanded:false,glob:false}])).some(word=>isSecretPath(word.text))))return {effect:'none'};
  const used:ToolRule[]=[];let readOnly=0;
  for(const segment of parsed.segments){
   if(writesFiles(segment).length)return {effect:'none'};
   const rule=allow.find(item=>ruleCovers(item,'exec')&&segmentMatches(segment,item.pattern,item.exact));
   if(rule){if(!used.includes(rule))used.push(rule);continue;}
   if(options.readOnly&&readOnlySegment(segment)){readOnly++;continue;}
   return {effect:'none'};
  }
  return {effect:'allow',rules:used,readOnly};
 }
 // code_execution (native-tools-openclaw/fs-tools.ts) runs code the shell parser cannot read: an exec deny rule whose command appears in
 // it at a command boundary refuses it as well.
 if(call.tool==='code_execution'){
  const code=typeof call.args.code==='string'?call.args.code:'';
  const hits=deny.filter(rule=>ruleCovers(rule,'exec')&&rawCommandHas(code,rule.pattern));
  if(hits.length)return {effect:'deny',rules:hits};
 }
 const denied=deny.filter(rule=>matchesCall(rule,call));
 if(denied.length)return {effect:'deny',rules:denied};
 if(neverAllowedByRule(call.tool)||deleteImpactPlan(call))return {effect:'none'};
 if(options.exfil&&(tool==='web_fetch'||tool==='browser'||toolRisk(call.tool)==='network'||toolRisk(call.tool)===null))return {effect:'none'};
 const allowed=allow.filter(rule=>matchesCall(rule,call));
 return allowed.length?{effect:'allow',rules:allowed.slice(0,1),readOnly:0}:{effect:'none'};
}
/** A deny prefix at a command boundary of text that could not be parsed (start, or after ; & | ( ` $( or a newline). */
function rawCommandHas(command:string,prefix:string):boolean{
 const words=prefix.trim().split(/\s+/).filter(Boolean).map(word=>word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
 if(!words.length)return false;
 return new RegExp('(^|[;&|(`\\n]|\\$\\()\\s*(\\S*/)?'+words.join('\\s+')+'(\\s|$|[;&|)`])').test(command);
}

export interface RuleSuggestion {tool:string;patterns:ExecPattern[]}
/**
 * The rule(s) a card's "항상 허용" adds for a call, or null when it offers none: admin tools and terminals, sending after a secret
 * path was read, commands it cannot parse or that write by redirection, parts with no safe prefix. For exec only the parts not
 * already allowed (by a rule, or as read-only commands when `readOnly`) are suggested.
 */
export function suggestRule(call:RuleCall,options:{rules:readonly ToolRule[];readOnly:boolean;exfil:boolean}):RuleSuggestion|null{
 const tool=ruleTool(call.tool);
 if(neverAllowedByRule(call.tool)||deleteImpactPlan(call))return null;
 if(tool==='exec'){
  const command=typeof call.args.command==='string'?call.args.command:'';
  const parsed=parseShell(command);
  if(!parsed.ok)return null;
  if(options.exfil&&parsed.segments.some(sendsData))return null;
  const patterns:ExecPattern[]=[];
  for(const segment of parsed.segments){
   if(writesFiles(segment).length)return null;
   if(segment.words.some(word=>isSecretPath(word.text)))return null;
   if(options.rules.some(rule=>rule.effect==='allow'&&ruleCovers(rule,'exec')&&segmentMatches(segment,rule.pattern,rule.exact)))continue;
   if(options.readOnly&&readOnlySegment(segment))continue;
   const suggestion=suggestExec(segment);
   if(!suggestion)return null;
   if(!patterns.some(item=>item.pattern===suggestion.pattern&&item.exact===suggestion.exact))patterns.push(suggestion);
  }
  return patterns.length?{tool:'exec',patterns:patterns.slice(0,6)}:null;
 }
 if(tool==='edit'){
  const target=editTarget(call);
  if(!target||isSecretPath(target))return null;
  return {tool:'edit',patterns:[{pattern:dirname(target)}]};
 }
 if(tool==='web_fetch'||tool==='browser'){
  if(options.exfil)return null;
  if(call.args.action==='batch')return null;
  const host=hostOf(call.args.url);
  return host?{tool,patterns:[{pattern:host}]}:tool==='browser'?{tool,patterns:[{pattern:mainArgument(call.args)??'*'}]}:null;
 }
 if(options.exfil&&(toolRisk(call.tool)==='network'||toolRisk(call.tool)===null))return null;
 // A vendor CLI child (spawn_agent engine) by its engine; MCP and plugin tools by name.
 const main=call.tool==='spawn_agent'?mainArgument(call.args):undefined;
 return {tool:call.tool,patterns:[{pattern:main??'*'}]};
}

