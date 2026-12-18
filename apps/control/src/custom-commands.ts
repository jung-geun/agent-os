import {lstat,readdir,readFile,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,relative,resolve,sep} from 'node:path';
import {nativeCommands} from '@agent-os/contracts/native-agent';
import {AppError} from '@agent-os/contracts';
import {isSecretPath} from './run-taint.ts';

/*
 * User-defined slash commands, prompt templates and `/skill:name` (docs/custom-commands.md).
 *
 * The same files other tools read are read here unchanged:
 *   Claude Code  .claude/commands/<ns>/<name>.md   frontmatter description, argument-hint, allowed-tools, model; $ARGUMENTS, $1.., !`cmd`, @file
 *   Codex        .codex/prompts/<name>.md          description, argument-hint; $1..$9, $ARGUMENTS, $NAME (NAME=value), $$   (also /prompts:<name>)
 *   pi           prompts/<name>.md                 description, argument-hint; $1, $@, $ARGUMENTS, ${@:N}, ${@:N:L}, ${1:-default}
 *   AgentOS      <home>/commands/ (all projects) and <work folder>/.agents/commands/
 *   MCP          prompts of the owner's MCP servers as /mcp__<server>__<prompt> (mcp-commands.ts; Claude Code's naming)
 * A command is expanded into the text of an ordinary message before it reaches the agent (NativeAgentService.enqueue). It runs nothing
 * itself: `!` commands become an instruction to run them with the exec tool, so the permission mode, the taint rule and the owner's
 * rules judge them like any other call; `allowed-tools` can only narrow the run (commandLimitAllows), never widen it.
 */

export const commandLimits={fileBytes:64*1024,files:300,depth:4,attachBytes:20*1024,attachTotalBytes:60*1024,attachFiles:8,maxText:120_000,shellCommands:10} as const;

export interface CustomCommand{
 /** What the user types after "/": `review`, `frontend:component` (sub folders are namespaces). */
 name:string;description:string;argumentHint:string;allowedTools:string[];model:string;
 kind:'command'|'skill';
 /** `global`: <home>/commands, `project`: a folder of the work folder, `skill`: an approved or shipped skill. */
 scope:'global'|'project'|'skill';
 /** Which tool's convention the file is in (`mcp`: a prompt of an MCP server). */
 origin:'agentos'|'claude'|'codex'|'skill'|'mcp';
 /** Absolute path, or '' for a skill. */
 path:string;body:string;
 /** Other names that call the same command (`prompts:<name>` for Codex prompts). */
 aliases:string[];
}
export type CommandListing=Omit<CustomCommand,'body'|'path'|'aliases'>&{path:string;displayPath:string};
/** Prompts of MCP servers as commands and `@server:uri` resources in messages (mcp-commands.ts). */
export interface McpCommandSource{
 list():{name:string;server:string;description:string;argumentHint:string}[];
 /** The message for `/name args`, or null when `name` is no MCP prompt. */
 expand(name:string,args:string):Promise<string|null>;
 /** The message with the resources it mentions attached. */
 mentions(message:string):Promise<{message:string;warnings:string[]}>;
}
export interface CommandSources{home:string;workspaceRoot:string;skills?:()=>{name:string;description:string}[];mcp?:McpCommandSource|undefined}
export interface DiscoveredCommands{commands:CustomCommand[];warnings:string[]}

/**
 * Built-in commands added after many owners already had their own file of that name (`/review`, `/diff`, like Claude Code's own
 * commands): a user's command of that name keeps working and wins over the built-in (docs/custom-commands.md). Every other built-in wins.
 */
export const overridableBuiltins:ReadonlySet<string>=new Set(['review','diff']);
const builtinNames=new Set<string>(nativeCommands.map(item=>item.name).filter(name=>!overridableBuiltins.has(name)));
const segment=/^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const projectDirs=[
 {dir:'.agents/commands',origin:'agentos' as const},
 {dir:'.claude/commands',origin:'claude' as const},
 {dir:'.codex/prompts',origin:'codex' as const},
];

/** Splits the leading `---` block of a Markdown file from its body. Only what these formats use: scalars, `[a, b]` and `- item` lists. */
export function parseFrontmatter(text:string):{data:Record<string,string|string[]>;body:string}{
 const clean=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
 const match=/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(clean);
 if(!match)return {data:{},body:clean};
 const data:Record<string,string|string[]>={};
 let listKey='';
 for(const line of match[1]!.split('\n')){
  const item=/^\s+-\s+(.*)$/.exec(line)??/^-\s+(.*)$/.exec(line);
  if(item&&listKey){const current=data[listKey];data[listKey]=[...Array.isArray(current)?current:[],unquote(item[1]!)];continue;}
  const pair=/^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
  if(!pair)continue;
  listKey='';
  const value=pair[2]!.trim();
  if(value===''){listKey=pair[1]!;data[listKey]=[];continue;}
  // `argument-hint: [issue-number]` is the hint itself, not a list; only allowed-tools is read as a list.
  data[pair[1]!]=value.startsWith('[')&&value.endsWith(']')&&/^allowed[-_]?tools$/i.test(pair[1]!)?splitTop(value.slice(1,-1)).map(unquote):unquote(value);
 }
 return {data,body:clean.slice(match[0].length)};
}
const unquote=(value:string)=>{const v=value.trim();return v.length>=2&&(v[0]==='"'&&v.at(-1)==='"'||v[0]==="'"&&v.at(-1)==="'")?v.slice(1,-1):v;};
/** Splits on commas outside parentheses (`Bash(git add:*), Read`). */
function splitTop(text:string):string[]{
 const out:string[]=[];let depth=0,current='';
 for(const char of text){
  if(char==='(')depth++;else if(char===')')depth=Math.max(0,depth-1);
  if(char===','&&depth===0){out.push(current);current='';}else current+=char;
 }
 out.push(current);
 return out.map(item=>item.trim()).filter(Boolean);
}
const listOf=(value:string|string[]|undefined):string[]=>value===undefined?[]:Array.isArray(value)?value.flatMap(item=>splitTop(item)):splitTop(value);

function oneLine(text:string,max:number){const line=text.replace(/\s+/g,' ').trim();return line.length>max?line.slice(0,max-1)+'…':line;}
function firstLine(body:string){for(const line of body.split('\n')){const trimmed=line.replace(/^#+\s*/,'').trim();if(trimmed)return trimmed;}return '';}

async function walk(root:string,depth:number,warnings:string[]):Promise<{file:string;parts:string[]}[]>{
 const out:{file:string;parts:string[]}[]=[];
 const visit=async(dir:string,parts:string[])=>{
  let entries;
  try{entries=await readdir(dir,{withFileTypes:true});}catch{return;}
  for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
   if(out.length>=commandLimits.files){warnings.push(root+': 명령 파일이 '+commandLimits.files+'개를 넘어 나머지는 건너뜁니다.');return;}
   if(entry.name.startsWith('.'))continue;
   const full=join(dir,entry.name);
   // Symbolic links are not followed: a link must not pull a file from outside the folder into the command list.
   if(entry.isDirectory()){if(parts.length<depth)await visit(full,[...parts,entry.name]);}
   else if(entry.isFile()&&entry.name.endsWith('.md'))out.push({file:full,parts:[...parts,entry.name.slice(0,-3)]});
  }
 };
 await visit(root,[]);
 return out;
}

/** Reads one command file; null (with a warning) when it cannot be one. */
async function readCommand(file:string,parts:string[],scope:'global'|'project',origin:CustomCommand['origin'],warnings:string[]):Promise<CustomCommand|null>{
 if(!parts.every(part=>segment.test(part))){warnings.push(file+': 이름에 쓸 수 없는 글자가 있어 건너뜁니다 (영문·숫자·_ . - 만).');return null;}
 let text:string;
 try{
  const stat=await lstat(file);
  if(stat.size>commandLimits.fileBytes){warnings.push(file+': 파일이 '+commandLimits.fileBytes/1024+'KB를 넘어 건너뜁니다.');return null;}
  text=await readFile(file,'utf8');
 }catch{return null;}
 const {data,body}=parseFrontmatter(text);
 const text1=(key:string)=>{const value=data[key];return typeof value==='string'?value:Array.isArray(value)?value.join(' '):'';};
 const name=parts.join(':');
 return {
  name,description:oneLine(text1('description')||firstLine(body),120),
  argumentHint:oneLine(text1('argument-hint')||text1('argumentHint'),80),
  allowedTools:listOf(data['allowed-tools']??data['allowed_tools']??data.allowedTools),
  model:text1('model'),kind:'command',scope,origin,path:file,body,
  aliases:origin==='codex'&&parts.length===1?['prompts:'+name]:[],
 };
}

/**
 * Every command the owner defined: project folders first (.agents, .claude, .codex), then the global <home>/commands. The first with a
 * name wins; a name of a built-in command (/model …) is never taken – the built-in wins and a warning says so.
 */
export async function discoverCommands(sources:CommandSources):Promise<DiscoveredCommands>{
 const warnings:string[]=[],found=new Map<string,CustomCommand>(),aliases=new Map<string,string>();
 const places:{root:string;scope:'global'|'project';origin:CustomCommand['origin']}[]=[
  ...projectDirs.map(item=>({root:join(sources.workspaceRoot,item.dir),scope:'project' as const,origin:item.origin})),
  {root:join(sources.home,'commands'),scope:'global',origin:'agentos'},
 ];
 for(const place of places){
  for(const item of await walk(place.root,commandLimits.depth,warnings)){
   const command=await readCommand(item.file,item.parts,place.scope,place.origin,warnings);
   if(!command)continue;
   if(builtinNames.has(command.name)||command.name==='skill'){warnings.push('/'+command.name+' ('+item.file+'): 내장 명령과 이름이 같아 내장 명령이 우선합니다. 파일 이름을 바꾸세요.');continue;}
   const known=found.get(command.name);
   if(known){if(known.path!==command.path&&known.scope===command.scope)warnings.push('/'+command.name+': '+item.file+' 대신 '+known.path+' 를 씁니다 (먼저 찾은 쪽).');continue;}
   found.set(command.name,command);
   for(const alias of command.aliases)aliases.set(alias,command.name);
  }
 }
 const commands=[...found.values()];
 for(const command of commands)command.aliases=command.aliases.filter(alias=>!found.has(alias));
 return {commands,warnings};
}

/** Whether the owner defined a command of this name (an overridable built-in then gives way to it). */
export async function hasCustomCommand(name:string,sources:CommandSources):Promise<boolean>{
 return (await discoverCommands(sources)).commands.some(command=>command.name===name||command.aliases.includes(name));
}

/** What the commands list (web, Discord, other channels) shows: no body, the file's place shortened. */
export async function listCommands(sources:CommandSources):Promise<{commands:CommandListing[];warnings:string[]}>{
 const {commands,warnings}=await discoverCommands(sources);
 const short=(path:string)=>path.startsWith(sources.workspaceRoot+sep)?relative(sources.workspaceRoot,path):path.startsWith(sources.home+sep)?'<home>/'+relative(sources.home,path):path;
 const listing:CommandListing[]=commands.map(({body:_body,aliases:_aliases,...rest})=>({...rest,displayPath:short(rest.path)}));
 for(const skill of sources.skills?.()??[])listing.push({name:'skill:'+skill.name,description:oneLine(skill.description,120),argumentHint:'[요청]',allowedTools:[],model:'',kind:'skill',scope:'skill',origin:'skill',path:'',displayPath:'스킬 '+skill.name});
 const named=new Set(listing.map(item=>item.name));
 for(const prompt of sources.mcp?.list()??[])if(!named.has(prompt.name))listing.push({name:prompt.name,description:prompt.description,argumentHint:prompt.argumentHint,allowedTools:[],model:'',kind:'command',scope:'global',origin:'mcp',path:'',displayPath:'MCP 서버 '+prompt.server});
 return {commands:listing,warnings};
}

/** Arguments typed after the command, split like a shell (quotes group; a quote only opens at the start of an argument). */
export function splitArguments(text:string):string[]{
 const out:string[]=[];let index=0;
 while(index<text.length){
  while(index<text.length&&/\s/.test(text[index]!))index++;
  if(index>=text.length)break;
  const quote=text[index]!;
  if(quote==='"'||quote==="'"){
   let value='',cursor=index+1,closed=false;
   while(cursor<text.length){
    if(text[cursor]==='\\'&&text[cursor+1]===quote){value+=quote;cursor+=2;continue;}
    if(text[cursor]===quote){closed=true;break;}
    value+=text[cursor++];
   }
   if(closed){out.push(value);index=cursor+1;continue;}
  }
  let end=index;
  while(end<text.length&&!/\s/.test(text[end]!))end++;
  out.push(text.slice(index,end));index=end;
 }
 return out;
}

const placeholder=/\$\$|\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|\$@|\$\{@(?::(\d+)(?::(\d+))?)?\}|\$\{([1-9])(?::-([^}]*))?\}|\$([1-9])|\$([A-Z][A-Z0-9_]*)/g;
const shellMeta=/[;&|<>()$`\\\n"'*?~#!{}\s]/;
export const shellQuote=(value:string)=>value===''?"''":shellMeta.test(value)?"'"+value.replaceAll("'","'\\''")+"'":value;

/** Fills `$ARGUMENTS`, `$1`, `$@`, `${@:2}`, `${1:-default}`, `$NAME` (when `NAME=value` was given), `$$`. Reports whether any placeholder was used. */
export function substituteArguments(text:string,args:string,wrap:(value:string)=>string=value=>value):{text:string;used:boolean}{
 const list=splitArguments(args),named=new Map<string,string>();
 for(const item of list){const pair=/^([A-Z][A-Z0-9_]*)=([\s\S]*)$/.exec(item);if(pair)named.set(pair[1]!,pair[2]!);}
 let used=false;
 const out=text.replace(placeholder,(whole,argIndex:string|undefined,from:string|undefined,count:string|undefined,braceIndex:string|undefined,fallback:string|undefined,plainIndex:string|undefined,name:string|undefined)=>{
  if(whole==='$$')return '$';
  if(name!==undefined){if(name!=='ARGUMENTS'&&named.has(name)){used=true;return wrap(named.get(name)!);}if(name!=='ARGUMENTS')return whole;}
  used=true;
  if(argIndex!==undefined)return wrap(list[Number(argIndex)]??'');
  if(whole==='$ARGUMENTS')return wrap(args);
  if(whole==='$@')return wrap(list.join(' '));
  if(whole.startsWith('${@')){const start=Math.max(1,Number(from??1))-1;return wrap(list.slice(start,count===undefined?undefined:start+Number(count)).join(' '));}
  const at=Number(braceIndex??plainIndex)-1,value=list[at];
  return wrap(value!==undefined&&value!==''?value:fallback??'');
 });
 return {text:out,used};
}

/** The `!` parts of a body: inline !`cmd` and fenced ```! blocks, cut out so arguments are filled separately into text and commands. */
function splitShell(body:string):{parts:({text:string}|{shell:string})[]}{
 const parts:({text:string}|{shell:string})[]=[];
 const pattern=/```!\n([\s\S]*?)\n?```|(^|[^\\\w])!`([^`\n]+)`/g;
 let last=0,match:RegExpExecArray|null;
 while((match=pattern.exec(body))){
  const lead=match[2]??'';
  parts.push({text:body.slice(last,match.index)+lead});
  parts.push({shell:(match[1]??match[3]!).trim()});
  last=match.index+match[0].length;
 }
 parts.push({text:body.slice(last)});
 return {parts};
}

export interface CommandLimit{
 /** Display name of the command that set it. */
 command:string;
 /** False: only `guarded` applies (no allowed-tools in the file). */
 restrict:boolean;
 /** AgentOS tool names the command allows beyond the read-only ones (exec, write_file …); empty: reading only. */
 tools:string[];
 /** Patterns of `Bash(git status:*)`; null: any command (plain `Bash`) or no exec at all (see `tools`). */
 bash:string[]|null;
 /** `!` commands that come from a project file: the exec call that runs exactly one of them always asks first. */
 guarded:string[];
 /** The file the guarded commands came from. */
 guardedFrom:string;
}
const toolAlias:Record<string,string[]>={
 bash:['exec'],write:['write_file'],edit:['edit_file'],multiedit:['edit_file'],notebookedit:[],read:[],grep:[],glob:[],ls:[],
 webfetch:['web_fetch'],websearch:['web_search'],task:['spawn_agent','resume_agent','cancel_agent','wait_agent','list_agents'],agent:['spawn_agent','resume_agent','cancel_agent','wait_agent','list_agents'],skill:[],todowrite:[],
};
/** `allowed-tools` of a Claude Code file as AgentOS tool names: `Bash(git status:*)`, `Edit`, `mcp__server__tool`, or an AgentOS name as is. */
export function parseAllowedTools(entries:readonly string[]):{tools:string[];bash:string[]|null}{
 const tools=new Set<string>(),patterns:string[]=[];let anyBash=false;
 for(const entry of entries){
  const match=/^([A-Za-z0-9_.*-]+)(?:\(([\s\S]*)\))?$/.exec(entry.trim());
  if(!match)continue;
  const key=match[1]!.toLowerCase();
  if(key==='bash'){
   tools.add('exec');
   const pattern=match[2]?.trim();
   if(!pattern||pattern==='*'||pattern===':*')anyBash=true;else patterns.push(pattern);
   continue;
  }
  for(const name of toolAlias[key]??[match[1]!])tools.add(name);
 }
 return {tools:[...tools],bash:tools.has('exec')&&!anyBash?patterns:null};
}

const readTool=(name:string,risk:string|null)=>risk==='read'||risk==='write-own';
/** Tools to take out of a run limited by `allowed-tools` (everything that is not read-only and not named). `risk` is run-policy's toolRisk. */
export function commandLimitHidden(limit:CommandLimit,names:readonly string[],risk:(name:string)=>string|null):Set<string>{
 if(!limit.restrict)return new Set();
 return new Set(names.filter(name=>!readTool(name,risk(name))&&!toolListed(limit,name)));
}
function toolListed(limit:CommandLimit,name:string){
 if(limit.tools.includes(name))return true;
 return limit.tools.some(item=>item.startsWith('mcp__')&&!item.slice(5).includes('__')&&name.startsWith(item+'__'));
}
const commandPart=/&&|\|\||;|\||\n/;
const bannedInside=/\$\(|`|>|<\(|<<|\$\{/;
/** Whether the limit lets this call through. Reading tools always pass; a Bash pattern limits the command text itself. */
export function commandLimitAllows(limit:CommandLimit,name:string,args:unknown,risk:(name:string)=>string|null):{allow:true}|{allow:false;reason:string}{
 if(!limit.restrict||readTool(name,risk(name)))return {allow:true};
 if(!toolListed(limit,name))return {allow:false,reason:'/'+limit.command+' 명령의 allowed-tools가 이 도구(' +name+')를 허용하지 않습니다. 허용: '+(limit.tools.join(', ')||'읽기 도구만')+'. 다른 방법으로 우회하지 말고 요청자에게 알려 주세요.'};
 if(name!=='exec'||limit.bash===null)return {allow:true};
 const command=String((args as {command?:unknown}|null)?.command??'').trim();
 const segments=command.split(commandPart).map(part=>part.trim()).filter(Boolean);
 const matches=(part:string)=>limit.bash!.some(pattern=>pattern.endsWith(':*')?part===pattern.slice(0,-2)||part.startsWith(pattern.slice(0,-2)+' '):pattern.endsWith('*')?part.startsWith(pattern.slice(0,-1)):part===pattern);
 if(command&&!bannedInside.test(command)&&segments.length&&segments.every(matches))return {allow:true};
 return {allow:false,reason:'/'+limit.command+' 명령은 다음 셸 명령만 허용합니다: '+limit.bash.join(', ')+'. 이 명령은 허용 범위 밖입니다.'};
}

export interface Expansion{
 /** The message the agent receives. */
 text:string;limit:CommandLimit|null;warnings:string[];command:string;model:string;
}

async function attach(root:string,body:string,warnings:string[]):Promise<{body:string;blocks:string[]}>{
 const blocks:string[]=[],seen=new Set<string>();let total=0,realRoot=root;
 try{realRoot=await realpath(root);}catch{/* a missing folder keeps the text as typed */}
 const pattern=/(^|[\s(])@([^\s@`'"<>()]+)/g,wanted:string[]=[];
 for(const match of body.matchAll(pattern)){const path=match[2]!.replace(/[.,;:!?]+$/,'');if(!seen.has(path)){seen.add(path);wanted.push(path);}}
 for(const path of wanted){
  if(blocks.length>=commandLimits.attachFiles){warnings.push('@파일은 '+commandLimits.attachFiles+'개까지만 넣습니다.');break;}
  const absolute=resolve(root,path.startsWith('~/')?join(homedir(),path.slice(2)):path);
  let real:string;
  try{real=await realpath(absolute);}catch{continue;}
  const inside=real===realRoot||real.startsWith(realRoot+sep);
  if(!inside){warnings.push('@'+path+': 작업 폴더 밖이라 넣지 않았습니다.');continue;}
  if(isSecretPath(real)||isSecretPath(path)){warnings.push('@'+path+': 비밀·자격 증명 파일이라 넣지 않았습니다.');continue;}
  try{
   const stat=await lstat(real);
   if(!stat.isFile())continue;
   const data=await readFile(real);
   if(data.includes(0)){warnings.push('@'+path+': 바이너리라 넣지 않았습니다.');continue;}
   const clip=data.subarray(0,commandLimits.attachBytes).toString('utf8'),cut=data.length>commandLimits.attachBytes;
   if(total+clip.length>commandLimits.attachTotalBytes){warnings.push('@'+path+': 넣을 수 있는 총량을 넘었습니다.');break;}
   total+=clip.length;
   const fence=clip.includes('```')?'~~~~':'```';
   blocks.push('@'+relative(realRoot,real)+(cut?' (앞 '+commandLimits.attachBytes/1024+'KB만)':'')+'\n'+fence+'\n'+clip+(clip.endsWith('\n')?'':'\n')+fence);
  }catch{/* unreadable: left as typed */}
 }
 return {body,blocks};
}

/** Turns "/name args" into the message for the agent, or null when `name` is no custom command. */
export async function expandCommand(command:CustomCommand,args:string,sources:CommandSources):Promise<Expansion>{
 const warnings:string[]=[],{parts}=splitShell(command.body);
 // @file reads come from the command's own text only: an argument can never pull a file in.
 const textOnly=parts.map(part=>'text' in part?part.text:'').join('\n');
 const {blocks}=await attach(sources.workspaceRoot,textOnly,warnings);
 let used=false;
 const shell:string[]=[];
 const body=parts.map(part=>{
  if('text' in part){const filled=substituteArguments(part.text,args);used||=filled.used;return filled.text;}
  const filled=substituteArguments(part.shell,args,shellQuote);used||=filled.used;
  const at=shell.length;
  if(at>=commandLimits.shellCommands){warnings.push('! 명령은 '+commandLimits.shellCommands+'개까지만 처리합니다.');return '';}
  shell.push(filled.text.trim());
  return '⟦명령 '+(at+1)+' 출력⟧';
 }).join('');
 const lines=['['+'/'+command.name+' 명령 · '+(command.scope==='global'?'<home>/commands':relative(sources.workspaceRoot,command.path))+']',body.trim()];
 if(args&&!used)lines.push('','ARGUMENTS: '+args);
 if(shell.length){
  lines.push('','## 먼저 실행할 명령','본문의 ⟦명령 N 출력⟧ 자리는 아래 명령의 출력입니다. 각 명령을 exec 도구로 그대로 실행하고(권한 확인이 있으면 따르세요) 그 출력을 그 자리의 값으로 쓰세요. 실행하지 못하거나 거절되면 그 사실을 알리세요.');
  shell.forEach((line,index)=>lines.push((index+1)+'. `'+line.replaceAll('`','\\`')+'`'));
 }
 if(blocks.length)lines.push('','## 첨부 파일 (@)',...blocks);
 let text=lines.join('\n');
 if(text.length>commandLimits.maxText){text=text.slice(0,commandLimits.maxText);warnings.push('확장된 내용이 너무 길어 잘랐습니다.');}
 const parsed=parseAllowedTools(command.allowedTools);
 const projectShell=command.scope==='project'?shell:[];
 const restrict=command.allowedTools.length>0;
 const limit:CommandLimit|null=restrict||projectShell.length?{
  command:command.name,restrict,tools:restrict?parsed.tools:[],bash:restrict?parsed.bash:null,
  guarded:projectShell,guardedFrom:relative(sources.workspaceRoot,command.path),
 }:null;
 return {text,limit,warnings,command:command.name,model:command.model};
}

/** `/skill:name args`: tells the agent to read the skill and follow it for this request (pi's way). */
export function expandSkill(name:string,args:string):string{
 return ['[/skill:'+name+']','스킬 "'+name+'"을(를) 명시적으로 불러왔습니다. 먼저 skill_read({"name":"'+name+'"})로 그 지시를 읽고, 이 요청에 그대로 따르세요.',args?'':'(추가 요청 없음: 스킬이 안내하는 일을 시작하기 전에 필요한 것을 물어보세요.)',args?'\n사용자 요청: '+args:''].filter(item=>item!=='').join('\n');
}

/** Words after "/": the name (letters, digits, `_.:-`) and the rest. */
export function readInvocation(message:string):{name:string;args:string}|null{
 const match=/^\/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?:[ \t]+([\s\S]*))?$/.exec(message.trim());
 return match?{name:match[1]!,args:(match[2]??'').trim()}:null;
}

/**
 * The message as the agent should read it: a custom command or `/skill:name` expanded; any other message unchanged (null limit).
 * `name` that is a built-in command never gets here (parseNativeCommand answers it first).
 */
export async function expandMessage(message:string,sources:CommandSources):Promise<{message:string;limit:CommandLimit|null;warnings:string[];command?:string}>{
 const call=readInvocation(message);
 if(!call)return {message,limit:null,warnings:[]};
 if(call.name.startsWith('skill:')){
  const skill=call.name.slice(6),skills=sources.skills?.()??[];
  if(!skills.some(item=>item.name===skill))throw new AppError('not_found','"'+skill+'" 스킬이 없습니다. 쓸 수 있는 스킬: '+(skills.map(item=>item.name).join(', ')||'(없음)'),404);
  return {message:expandSkill(skill,call.args),limit:null,warnings:[],command:call.name};
 }
 if(builtinNames.has(call.name))return {message,limit:null,warnings:[]};
 const {commands}=await discoverCommands(sources);
 const command=commands.find(item=>item.name===call.name||item.aliases.includes(call.name));
 if(!command&&call.name.startsWith('mcp__')&&sources.mcp){
  const expanded=await sources.mcp.expand(call.name,call.args);
  if(expanded!==null)return {message:expanded,limit:null,warnings:[],command:call.name};
 }
 if(!command)return {message,limit:null,warnings:[]};
 const expansion=await expandCommand(command,call.args,sources);
 const note=expansion.warnings.length?'\n\n※ 명령 처리 중 알림:\n'+expansion.warnings.map(item=>'- '+item).join('\n'):'';
 return {message:expansion.text+note,limit:expansion.limit,warnings:expansion.warnings,command:command.name};
}

/** Limits of the runs just accepted, by session and request key; read when the run starts (a small bounded map). */
export class CommandLimits{
 readonly #items=new Map<string,CommandLimit>();
 set(sessionId:string,key:string,limit:CommandLimit){
  this.#items.delete(sessionId+'\n'+key);this.#items.set(sessionId+'\n'+key,limit);
  while(this.#items.size>200)this.#items.delete(this.#items.keys().next().value!);
 }
 get(sessionId:string,key:string):CommandLimit|null{return this.#items.get(sessionId+'\n'+key)??null;}
}
