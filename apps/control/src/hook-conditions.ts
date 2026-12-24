import {homedir} from 'node:os';
import {isAbsolute,join,relative,resolve} from 'node:path';

/*
 * When a lifecycle hook runs (lifecycle-hooks.ts, docs/hooks.md §7.3): Claude Code's matcher rules and the `if` field, one permission
 * rule such as `Bash(git *)` or `Edit(src/**)`. A filter only: whatever cannot be read with certainty runs the hook, because a hook
 * that runs once too often is asked and one that is skipped is not. It never allows or refuses a call itself.
 */

/** Events with the narrower exact set: a hyphen, space or comma makes their matcher a regular expression. */
const narrowMatchers=new Set(['StopFailure','FileChanged']);

/** Claude Code's matcher: empty or `*` is everything, names separated by `|` or `,` are exact, anything else an unanchored RegExp. */
export function hookMatches(matcher:string,values:readonly string[],event=''):boolean{
 const pattern=matcher.trim();
 if(!pattern||pattern==='*')return true;
 const narrow=narrowMatchers.has(event);
 if((narrow?/^[A-Za-z0-9_|]+$/:/^[A-Za-z0-9_\-\s,|]+$/).test(pattern)){
  const names=pattern.split(narrow?'|':/[|,]/).map(name=>name.trim()).filter(Boolean);
  return values.some(value=>names.includes(value));
 }
 let regex:RegExp;
 try{regex=new RegExp(pattern);}catch{return values.includes(pattern);}
 return values.some(value=>regex.test(value));
}

/** The simple commands of a shell command line, those inside `$(…)`, backticks and `<(…)` too; null when it cannot be split. */
export function hookSubcommands(command:string,depth=0):string[]|null{
 if(depth>8)return null;
 const out:string[]=[];
 let current='',index=0;
 const push=()=>{const text=current.trim();if(text)out.push(text);current='';};
 /** Reads a `(…)` group whose opening bracket is at `from`; the index after its end, or -1. */
 const group=(from:number):number=>{
  let level=0,quote='';
  for(let at=from;at<command.length;at++){
   const char=command[at]!;
   if(quote){if(char==='\\'&&quote==='"')at++;else if(char===quote)quote='';continue;}
   if(char==='\\'){at++;continue;}
   if(char==="'"||char==='"')quote=char;
   else if(char==='(')level++;
   else if(char===')'&&--level===0)return at+1;
  }
  return -1;
 };
 /** A substitution at `index`: its commands are collected, its text stays in the current word. False when it never ends. */
 const substitution=():boolean=>{
  if(command[index]==='`'){
   let end=index+1;
   while(end<command.length&&command[end]!=='`')end+=command[end]==='\\'?2:1;
   if(end>=command.length)return false;
   const inner=hookSubcommands(command.slice(index+1,end).replace(/\\([`\\$])/g,'$1'),depth+1);
   if(!inner)return false;
   out.push(...inner);current+=command.slice(index,end+1);index=end+1;
   return true;
  }
  const end=group(index+1);
  if(end<0)return false;
  // `$((…))` is arithmetic: no command of its own.
  if(!command.startsWith('$((',index)){
   const inner=hookSubcommands(command.slice(index+2,end-1),depth+1);
   if(!inner)return false;
   out.push(...inner);
  }
  current+=command.slice(index,end);index=end;
  return true;
 };
 while(index<command.length){
  const char=command[index]!,next=command[index+1];
  if(char==='\\'){if(next===undefined)return null;if(next==='\n')current+=' ';else current+=char+next;index+=2;continue;}
  if(char==="'"){
   const end=command.indexOf("'",index+1);
   if(end<0)return null;
   current+=command.slice(index,end+1);index=end+1;continue;
  }
  if(char==='"'){
   current+=char;index++;
   let closed=false;
   while(index<command.length){
    const inner=command[index]!;
    if(inner==='\\'){current+=inner+(command[index+1]??'');index+=2;continue;}
    if(inner==='"'){current+=inner;index++;closed=true;break;}
    if(inner==='`'||inner==='$'&&command[index+1]==='('){if(!substitution())return null;continue;}
    current+=inner;index++;
   }
   if(!closed)return null;
   continue;
  }
  if(char==='`'||(char==='$'||char==='<'||char==='>')&&next==='('){if(!substitution())return null;continue;}
  if(char==='<'&&next==='<')return null;
  if(char==='('){
   const end=group(index);
   if(end<0)return null;
   const inner=hookSubcommands(command.slice(index+1,end-1),depth+1);
   if(!inner)return null;
   push();out.push(...inner);index=end;continue;
  }
  if(char===')')return null;
  if(char==='#'&&(current===''||/\s$/.test(current))){const end=command.indexOf('\n',index);index=end<0?command.length:end;continue;}
  // `>&2`, `&>file` are redirections, not the end of a command.
  if(char==='&'&&(/[<>]$/.test(current)||next==='>')){current+=char;index++;continue;}
  if(char===';'||char==='|'||char==='&'||char==='\n'){push();index++;continue;}
  current+=char;index++;
 }
 push();
 return out;
}

const assignment=/^[A-Za-z_][A-Za-z0-9_]*\+?=(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])*\s*/;
const keyword=/^(?:if|then|elif|else|while|until|do|time|!|\{)\s+/;
/** A simple command as a pattern reads it: without shell keywords and leading VAR=value, its spaces single. */
function plainCommand(text:string):string{
 let rest=text.trim();
 for(;;){
  const cut=rest.replace(keyword,'').replace(assignment,'');
  if(cut===rest)break;
  rest=cut;
 }
 return rest.replace(/\s+/g,' ').replace(/^\\(?=\w)/,'').replace(/^(['"])([^'"\s]+)\1/,'$2').trim();
}
const escaped=(text:string)=>text.replace(/[.+?^${}()|[\]\\*]/g,'\\$&');
/** `git *` also matches a bare `git`; `git:*` is the older spelling of the same. */
function commandPattern(pattern:string):RegExp{
 const text=pattern.trim().replace(/:\*$/,' *').replace(/\s+/g,' ');
 const tail=text.endsWith(' *');
 return new RegExp('^'+(tail?text.slice(0,-2):text).split('*').map(escaped).join('.*')+(tail?'(?: .*)?':'')+'$','s');
}
function bashMatches(pattern:string,command:string):boolean{
 if(!pattern.trim()||pattern.trim()==='*')return true;
 const parts=hookSubcommands(command);
 if(!parts||/(?:^|[\s;&|])(?:case|select|function)\s/.test(command))return true;
 // A pattern that says more than the command's name cannot be ruled out where a part is only known once the shell expands it.
 const words=pattern.trim().replace(/:\*$/,' *').split(/\s+/).filter(word=>word!=='*');
 if(words.length>1&&/\$\(|`|\$\{?[A-Za-z_@*#?0-9]/.test(command))return true;
 const regex=commandPattern(pattern);
 return parts.some(part=>regex.test(plainCommand(part)));
}

/** A path glob: `*` and `?` inside one folder, `**` across folders. */
function globRegex(glob:string):RegExp{
 let out='';
 for(let index=0;index<glob.length;index++){
  const char=glob[index]!;
  if(char==='*'&&glob[index+1]==='*'){
   index++;
   if(glob[index+1]==='/'){index++;out+='(?:.*/)?';}else out+='.*';
  }else if(char==='*')out+='[^/]*';
  else if(char==='?')out+='[^/]';
  else out+=escaped(char);
 }
 return new RegExp('^'+out+'$','s');
}
function pathMatches(pattern:string,path:string,cwd:string,root:string):boolean{
 const expanded=path==='~'||path.startsWith('~/')?join(homedir(),path.slice(1)):path,target=resolve(cwd,expanded);
 let glob=pattern.trim();
 if(!glob||glob==='*'||glob==='**')return true;
 let base=cwd;
 if(glob.startsWith('//')){base='/';glob=glob.slice(2);}
 else if(glob.startsWith('~/')){base=homedir();glob=glob.slice(2);}
 else if(glob.startsWith('/')){base=root;glob=glob.slice(1);}
 else if(glob.startsWith('./'))glob=glob.slice(2);
 // Without a slash it is a name at any depth, as in .gitignore.
 else if(!glob.includes('/'))return target.split('/').some(part=>globRegex(glob).test(part));
 const from=relative(base,target);
 if(from.startsWith('..')||isAbsolute(from)){
  return glob.startsWith('**/')&&globRegex(glob).test(target.slice(1));
 }
 return globRegex(glob).test(from)||glob.endsWith('/**')&&from===glob.slice(0,-3);
}

/** Whether `if` can be read at all: a tool name, alone or with a pattern in brackets. */
export function readHookCondition(condition:string):{tool:string;pattern:string|null}|null{
 const match=/^\s*([A-Za-z0-9_*.:-]+)\s*(?:\(([\s\S]*)\))?\s*$/.exec(condition);
 return match?{tool:match[1]!,pattern:match[2]??null}:null;
}
/**
 * Whether a call fits an `if` condition. `names` are the tool's AgentOS name and its Claude Code aliases. A pattern this cannot apply to
 * the tool runs the hook.
 */
export function hookConditionMatches(condition:string,call:{names:readonly string[];input:unknown;cwd:string;root:string}):boolean{
 const rule=readHookCondition(condition);
 if(!rule)return false;
 const named=call.names.some(name=>rule.tool.includes('*')?new RegExp('^'+rule.tool.split('*').map(escaped).join('.*')+'$').test(name):name===rule.tool||/^mcp__[^_]+(?:_[^_]+)*$/.test(rule.tool)&&name.startsWith(rule.tool+'__'));
 if(!named)return false;
 if(rule.pattern===null||rule.pattern.trim()===''||rule.pattern.trim()==='*')return true;
 const input=(call.input&&typeof call.input==='object'?call.input:{}) as Record<string,unknown>;
 if(typeof input.command==='string')return bashMatches(rule.pattern,input.command);
 if(rule.pattern.startsWith('domain:')){
  if(typeof input.url!=='string')return true;
  let host='';try{host=new URL(input.url).hostname.toLowerCase();}catch{return true;}
  const wanted=rule.pattern.slice(7).trim().toLowerCase();
  return wanted.startsWith('*.')?host.endsWith(wanted.slice(1)):host===wanted;
 }
 const path=input.file_path??input.path;
 if(typeof path==='string')return pathMatches(rule.pattern,path,call.cwd,call.root);
 const role=input.agent??input.subagent_type??input.role;
 if(call.names.includes('Agent')&&typeof role==='string')return rule.pattern.trim()===role;
 return true;
}
