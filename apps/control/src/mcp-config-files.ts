import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';
import {McpServerName,mcpLimits,type McpImportCandidate,type McpTransport} from '@agent-os/contracts/mcp-servers';

/*
 * MCP server definitions other tools keep, read without changing them (mcp-project.ts uses the project file, mcp-servers.ts the imports):
 *   .mcp.json           Claude Code project scope   {"mcpServers":{"<name>":{"type":"stdio"|"http"|"sse","command","args","env","url","headers"}}}
 *                       with ${VAR} and ${VAR:-default} in command, args, env, url and headers
 *   ~/.claude.json      Claude Code user scope      mcpServers, and projects["<folder>"].mcpServers (local scope)
 *   ~/.codex/config.toml Codex                      [mcp_servers.<name>] command, args, env, env_vars, cwd, url, http_headers,
 *                                                   env_http_headers, bearer_token_env_var, enabled, enabled_tools, disabled_tools, tool_timeout_sec
 * Files are opened read-only without following a final symbolic link and are size-limited.
 */

const maxFileBytes=4*1024*1024;
type Row=Record<string,unknown>;
const record=(value:unknown):Row|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as Row:undefined;
const text=(value:unknown):string|undefined=>typeof value==='string'&&value.trim()?value.trim():undefined;
const strings=(value:unknown):string[]=>Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[];
const unsafeKey=(key:string)=>key==='__proto__'||key==='constructor'||key==='prototype';

/** A regular file's text, or undefined when it is missing, a link, not a file or larger than `max`. */
export async function readSmallFile(path:string,max=maxFileBytes):Promise<string|undefined>{
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW).catch(()=>null);
 if(!file)return undefined;
 try{
  const info=await file.stat();
  if(!info.isFile()||info.size>max)return undefined;
  return (await file.readFile('utf8')).replace(/^\uFEFF/,'');
 }finally{await file.close();}
}

// ---- a small TOML reader (what Codex config files use) ------------------------------------------------------------------------

/** Tables, dotted keys, strings (basic, literal, multi-line), numbers, booleans, dates (as text), arrays and inline tables. */
export function parseToml(source:string):Row{
 const src=source.replace(/\r\n/g,'\n'),n=src.length,root:Row={};
 let i=0,current:Row=root;
 const line=()=>src.slice(0,i).split('\n').length;
 const fail=(what:string):never=>{throw new Error('TOML: '+what+' ('+line()+'번째 줄)');};
 const ws=()=>{while(i<n&&(src[i]===' '||src[i]==='\t'))i++;};
 const blank=()=>{for(;;){ws();if(src[i]==='#')while(i<n&&src[i]!=='\n')i++;if(src[i]==='\n'){i++;continue;}return;}};
 const escape=():string=>{
  i++;const c=src[i++];
  switch(c){
   case 'n':return '\n';case 't':return '\t';case 'r':return '\r';case 'b':return '\b';case 'f':return '\f';case '"':return '"';case '\\':return '\\';
   case 'u':case 'U':{const len=c==='u'?4:8,hex=src.slice(i,i+len);if(!/^[0-9A-Fa-f]+$/.test(hex)||hex.length!==len)fail('잘못된 \\'+c);i+=len;return String.fromCodePoint(parseInt(hex,16));}
   case ' ':case '\t':case '\n':{i--;while(i<n&&/\s/.test(src[i]!))i++;return '';}
   default:return fail('잘못된 이스케이프');
  }
 };
 const basic=():string=>{
  if(src.startsWith('"""',i)){
   i+=3;if(src[i]==='\n')i++;
   let out='';
   while(i<n&&!src.startsWith('"""',i))out+=src[i]==='\\'?escape():src[i++];
   if(i>=n)fail('닫히지 않은 문자열');
   i+=3;while(src[i]==='"'){out+='"';i++;}
   return out;
  }
  i++;let out='';
  while(i<n&&src[i]!=='"'){if(src[i]==='\n')fail('문자열 안의 줄바꿈');out+=src[i]==='\\'?escape():src[i++];}
  if(i>=n)fail('닫히지 않은 문자열');
  i++;return out;
 };
 const literal=():string=>{
  if(src.startsWith("'''",i)){i+=3;if(src[i]==='\n')i++;const end=src.indexOf("'''",i);if(end<0)fail('닫히지 않은 문자열');const out=src.slice(i,end);i=end+3;return out;}
  i++;const end=src.indexOf("'",i);if(end<0||src.slice(i,end).includes('\n'))fail('닫히지 않은 문자열');
  const out=src.slice(i,end);i=end+1;return out;
 };
 const keyPath=():string[]=>{
  const parts:string[]=[];
  for(;;){
   ws();
   let part:string;
   if(src[i]==='"')part=basic();else if(src[i]==="'")part=literal();
   else{const match=/^[A-Za-z0-9_-]+/.exec(src.slice(i,i+256));if(!match)return fail('키가 필요합니다');part=match[0];i+=part.length;}
   if(unsafeKey(part))fail('쓸 수 없는 키 '+part);
   parts.push(part);ws();
   if(src[i]==='.'){i++;continue;}
   return parts;
  }
 };
 const value=():unknown=>{
  ws();
  const c=src[i];
  if(c==='"')return basic();
  if(c==="'")return literal();
  if(c==='['){
   i++;const out:unknown[]=[];
   for(;;){blank();if(src[i]===']'){i++;return out;}out.push(value());blank();if(src[i]===','){i++;continue;}if(src[i]===']'){i++;return out;}fail('배열 형식');}
  }
  if(c==='{'){
   i++;const out:Row={};ws();
   if(src[i]==='}'){i++;return out;}
   for(;;){const keys=keyPath();if(src[i]!=='=')fail('= 이 필요합니다');i++;assign(out,keys,value());ws();if(src[i]===','){i++;continue;}if(src[i]==='}'){i++;return out;}fail('인라인 표 형식');}
  }
  const rest=src.slice(i,i+128);
  const bool=/^(true|false)(?![A-Za-z0-9_-])/.exec(rest);if(bool){i+=bool[0].length;return bool[0]==='true';}
  const date=/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?/.exec(rest);if(date){i+=date[0].length;return date[0];}
  const num=/^[+-]?(?:inf|nan|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|[0-9_]+(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)/.exec(rest);
  if(num){i+=num[0].length;const raw=num[0].replaceAll('_','');return /inf/.test(raw)?(raw.startsWith('-')?-Infinity:Infinity):/nan/.test(raw)?Number.NaN:/^[+-]?0[xob]/.test(raw)?Number(raw.replace(/^\+/,'')):Number(raw);}
  return fail('값을 읽을 수 없습니다');
 };
 const assign=(target:Row,keys:readonly string[],item:unknown)=>{
  let at=target;
  for(const key of keys.slice(0,-1)){const next=at[key];if(next===undefined)at[key]={};else if(!record(next))fail(key+'는 표가 아닙니다');at=at[key] as Row;}
  const last=keys.at(-1)!;
  if(Object.hasOwn(at,last))fail(last+' 키가 두 번 있습니다');
  at[last]=item;
 };
 for(;;){
  blank();
  if(i>=n)break;
  if(src[i]==='['){
   const many=src[i+1]==='[';i+=many?2:1;
   const keys=keyPath();
   if(src[i]!==']'||many&&src[i+1]!==']')fail('표 머리글 형식');
   i+=many?2:1;
   let at=root;
   for(const key of keys.slice(0,-1)){let next=at[key];if(Array.isArray(next))next=next.at(-1);if(next===undefined){at[key]={};next=at[key];}if(!record(next))fail(key+'는 표가 아닙니다');at=next as Row;}
   const last=keys.at(-1)!;
   if(many){const list=at[last]??=[];if(!Array.isArray(list))fail(last+'는 표 배열이 아닙니다');const item:Row={};(list as unknown[]).push(item);current=item;}
   else{const existing=at[last];if(existing!==undefined&&!record(existing))fail(last+'는 표가 아닙니다');current=(at[last]??={}) as Row;}
  }else{
   const keys=keyPath();
   if(src[i]!=='=')fail('= 이 필요합니다');
   i++;assign(current,keys,value());
  }
  ws();
  if(src[i]==='#')while(i<n&&src[i]!=='\n')i++;
  if(i<n&&src[i]!=='\n')fail('줄 끝에 남은 글자');
 }
 return root;
}

// ---- definitions as AgentOS server fields --------------------------------------------------------------------------------------

/** What a definition becomes: the transport fields of McpServerInput (values not secret-masked), or why it cannot. */
export type ServerFields=
 |{transport:'stdio';command:string;args:string[];cwd?:string;env:Record<string,string>}
 |{transport:'http'|'sse';url:string;headers:Record<string,string>;oauth:boolean};
export interface Definition {name:string;fields:ServerFields|null;problem:string|null;notes:string[];tools?:{allow:string[];deny:string[]};timeoutMs?:number;enabled:boolean}

/** A name AgentOS accepts (lowercase letters, digits, single dashes, at most 24). */
export function serverName(name:string):string{
 const clean=name.toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'').slice(0,24).replace(/-$/,'');
 return McpServerName.safeParse(clean).success?clean:'server';
}

/**
 * `${VAR}` and `${VAR:-default}` (Claude Code's expansion). `lookup` answers a variable; one it does not know and that has no default
 * is reported in `missing` and becomes empty.
 */
export function expandVariables(value:string,lookup:(name:string)=>string|undefined,missing:Set<string>):string{
 return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,(_whole,name:string,fallback:string|undefined)=>{
  const found=lookup(name);
  if(found!==undefined&&found!=='')return found;
  if(fallback!==undefined)return fallback;
  missing.add(name);return '';
 });
}

const targetOf=(fields:ServerFields)=>fields.transport==='stdio'?[fields.command,...fields.args].join(' ').slice(0,300):fields.url;
export const summaryOf=(definition:Definition)=>({name:definition.name,transport:(definition.fields?.transport??'stdio') as McpTransport,target:definition.fields?targetOf(definition.fields):'',env:definition.fields?.transport==='stdio'?Object.keys(definition.fields.env):[],headers:definition.fields&&definition.fields.transport!=='stdio'?Object.keys(definition.fields.headers):[],problem:definition.problem});

/**
 * One server of a Claude Code file (.mcp.json or ~/.claude.json). `expand` decides what a `${VAR}` becomes: in a project file
 * only the minimal environment a stdio server gets anyway; when importing, a value that is just `${VAR}` becomes the SecretRef env:VAR.
 */
export function claudeDefinition(name:string,raw:Row,expand:(value:string,kind:'value'|'secret')=>{value:string;missing:string[]}):Definition{
 const notes:string[]=[],missing=new Set<string>();
 const out=(value:string,kind:'value'|'secret'='value')=>{const result=expand(value,kind);for(const item of result.missing)missing.add(item);return result.value;};
 const base={name:serverName(name),notes,enabled:true};
 const type=text(raw.type)?.toLowerCase();
 const command=text(raw.command),url=text(raw.url);
 if(record(raw.oauth))notes.push('OAuth 설정은 AgentOS에서 로그인으로 다시 합니다');
 if(text(raw.headersHelper))notes.push('headersHelper는 지원하지 않습니다');
 let fields:ServerFields|null=null;
 if((type===undefined||type==='stdio')&&command){
  const env:Record<string,string>={};
  for(const [key,value] of Object.entries(record(raw.env)??{}))if(typeof value==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key))env[key]=out(value,'secret');
  fields={transport:'stdio',command:out(command),args:strings(raw.args).slice(0,64).map(item=>out(item)),...text(raw.cwd)?{cwd:out(text(raw.cwd)!)}:{},env};
 }else if(url&&(type===undefined||type==='http'||type==='streamable-http'||type==='streamablehttp'||type==='sse')){
  const headers:Record<string,string>={};
  for(const [key,value] of Object.entries(record(raw.headers)??{}))if(typeof value==='string'&&/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(key))headers[key]=out(value,'secret');
  fields={transport:type==='sse'?'sse':'http',url:out(url),headers,oauth:!Object.keys(headers).some(key=>key.toLowerCase()==='authorization')&&record(raw.oauth)!==undefined};
 }
 if(!fields)return {...base,fields:null,problem:type&&!['stdio','http','sse','streamable-http'].includes(type)?'지원하지 않는 형식입니다: '+type:'command나 url이 없습니다.'};
 if(fields.transport!=='stdio'){try{const parsed=new URL(fields.url);if(parsed.protocol!=='http:'&&parsed.protocol!=='https:'||parsed.username||parsed.password)throw new Error('bad');}catch{return {...base,fields:null,problem:'주소가 http(s)가 아니거나 사용자 정보가 들어 있습니다.'};}}
 return {...base,fields,problem:missing.size?'값을 정할 수 없는 변수: '+[...missing].map(item=>'${'+item+'}').join(', '):null};
}

/** The `mcpServers` object of a Claude Code JSON file (project `.mcp.json` or a scope of ~/.claude.json). */
export function claudeServers(container:unknown):[string,Row][]{
 const servers=record(record(container)?.mcpServers);
 return Object.entries(servers??{}).flatMap(([name,raw])=>record(raw)&&!unsafeKey(name)?[[name,record(raw)!] as [string,Row]]:[]).slice(0,mcpLimits.maxServers);
}

/** One `[mcp_servers.<name>]` table of a Codex config.toml. `env` answers variables Codex would pass through (env_vars, *_env_var). */
export function codexDefinition(name:string,raw:Row):Definition{
 const notes:string[]=[],base={name:serverName(name),notes,enabled:raw.enabled!==false};
 const tools={allow:strings(raw.enabled_tools).slice(0,200),deny:strings(raw.disabled_tools).slice(0,200)};
 const timeoutMs=typeof raw.tool_timeout_sec==='number'?Math.min(mcpLimits.maxTimeoutMs,Math.max(mcpLimits.minTimeoutMs,Math.round(raw.tool_timeout_sec*1000))):undefined;
 const extra={...tools.allow.length||tools.deny.length?{tools}:{},...timeoutMs?{timeoutMs}:{}};
 const command=text(raw.command),url=text(raw.url);
 if(command){
  const env:Record<string,string>={};
  for(const [key,value] of Object.entries(record(raw.env)??{}))if(typeof value==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key))env[key]=value;
  // env_vars: variables Codex passes on from its own environment; here they are read when the server starts (SecretRef env:NAME).
  for(const key of strings(raw.env_vars))if(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)&&!Object.hasOwn(env,key))env[key]='env:'+key;
  if(strings(raw.env_vars).length)notes.push('env_vars는 Control 프로세스의 환경 변수(env:이름 참조)로 읽습니다');
  return {...base,...extra,fields:{transport:'stdio',command,args:strings(raw.args).slice(0,64),...text(raw.cwd)?{cwd:text(raw.cwd)!}:{},env},problem:null};
 }
 if(url){
  const headers:Record<string,string>={};
  for(const [key,value] of Object.entries(record(raw.http_headers)??{}))if(typeof value==='string')headers[key]=value;
  const fromEnv:string[]=[];
  for(const [key,variable] of Object.entries(record(raw.env_http_headers)??{}))if(typeof variable==='string'){const value=process.env[variable];if(value)headers[key]=value;else fromEnv.push(variable);}
  const bearer=text(raw.bearer_token_env_var);
  if(bearer){const value=process.env[bearer];if(value)headers.Authorization='Bearer '+value;else fromEnv.push(bearer);}
  if(fromEnv.length)notes.push('Control 환경에 없는 변수라 헤더를 넣지 못했습니다: '+fromEnv.join(', '));
  try{new URL(url);}catch{return {...base,fields:null,problem:'주소 형식 오류'};}
  return {...base,...extra,fields:{transport:'http',url,headers,oauth:!Object.keys(headers).length&&!fromEnv.length},problem:null};
 }
 return {...base,fields:null,problem:'command나 url이 없습니다.'};
}

// ---- other tools' servers, offered for import ----------------------------------------------------------------------------------

export interface ImportFound {candidate:Omit<McpImportCandidate,'exists'>;definition:Definition}
/** ${VAR} when importing: a value that is only `${VAR}` stays a reference (env:VAR); others are filled from Control's environment now. */
const importExpand=(value:string,kind:'value'|'secret')=>{
 const whole=/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
 if(whole&&kind==='secret')return {value:'env:'+whole[1],missing:[]};
 const missing=new Set<string>();
 const out=expandVariables(value,name=>process.env[name],missing);
 return {value:out,missing:[...missing]};
};

/** Servers in ~/.claude.json (user and per-project scopes) and ~/.codex/config.toml (CODEX_HOME when set). */
export async function findImports(home:string,options:{codexHome?:string}={}):Promise<{items:ImportFound[];warnings:string[]}>{
 const items:ImportFound[]=[],warnings:string[]=[];
 const add=(source:McpImportCandidate['source'],sourcePath:string,scope:string|null,rawName:string,definition:Definition)=>{
  const key=source+'\t'+(scope??'')+'\t'+rawName;
  const summary=summaryOf(definition);
  items.push({definition,candidate:{key,source,sourcePath,scope,name:definition.name,transport:summary.transport,target:summary.target,env:summary.env,headers:summary.headers,notes:definition.notes,problem:definition.problem}});
 };
 const claudePath=join(home,'.claude.json');
 const claudeText=await readSmallFile(claudePath).catch(()=>undefined);
 if(claudeText!==undefined){
  try{
   const parsed=JSON.parse(claudeText) as Row;
   for(const [name,raw] of claudeServers(parsed))add('claude',claudePath,null,name,claudeDefinition(name,raw,importExpand));
   for(const [folder,project] of Object.entries(record(parsed.projects)??{}).slice(0,200))for(const [name,raw] of claudeServers(project))add('claude-local',claudePath,folder,name,claudeDefinition(name,raw,importExpand));
  }catch(error){warnings.push('~/.claude.json을 읽지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,200));}
 }
 const codexPath=join(options.codexHome??join(home,'.codex'),'config.toml');
 const codexText=await readSmallFile(codexPath).catch(()=>undefined);
 if(codexText!==undefined){
  try{
   const parsed=parseToml(codexText);
   for(const [name,raw] of Object.entries(record(parsed.mcp_servers)??{}).slice(0,mcpLimits.maxServers))if(record(raw))add('codex',codexPath,null,name,codexDefinition(name,record(raw)!));
  }catch(error){warnings.push('Codex config.toml을 읽지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,200));}
 }
 return {items,warnings};
}
