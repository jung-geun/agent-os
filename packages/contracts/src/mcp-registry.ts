import {z} from 'zod';
import {McpServerName,McpServerView} from './mcp-servers.ts';

/*
 * GitHub MCP Registry (https://github.com/mcp), remote endpoints only, as a catalog in 도구·스킬 › MCP 서버 › 연결 찾아보기
 * (apps/control/src/mcp-registry.ts serves it, apps/web/src/mcp-registry.tsx shows it, docs/mcp-registry.md explains it).
 *
 * Source: GitHub's own registry API `https://api.mcp.github.com/v0.1/servers` (cursor pages), cross-checked against the listing
 * pages `https://github.com/mcp?page=N`. It is NOT assumed to equal the upstream registry (registry.modelcontextprotocol.io).
 * Control never calls the registry at run time: scripts/refresh-github-mcp-registry.ts writes a snapshot file, with what was
 * fetched, when, and whether the enumeration was validated (`validation.complete`). A snapshot that was not validated says so.
 *
 * Everything in the registry is untrusted text written by third parties. This module keeps only what a connection needs
 * (name, short description, endpoint address, declared headers and variables), bounds and cleans it, and refuses what would be
 * unsafe to turn into a connection: non-https or local addresses, credentials in the address, secret variables in the address,
 * headers that steer the transport. Nothing here connects anywhere; a connection is made only when the owner asks for one, with
 * credentials typed for that one connection.
 */

export const githubMcpRegistry={
 /** The registry's JSON API (cursor pagination: `?limit=&cursor=`, `metadata.nextCursor`, `metadata.total`). */
 api:'https://api.mcp.github.com/v0.1/servers',
 /** The public listing (30 per page, `?page=N`; an empty page also answers 200). */
 listing:'https://github.com/mcp',
 label:'GitHub MCP 레지스트리',
} as const;

export const McpRegistryTransport=z.enum(['http','sse']);
export type McpRegistryTransport=z.infer<typeof McpRegistryTransport>;
/** The registry's names of the two remote transports → ours (mcp-runtime.ts: http = Streamable HTTP client, sse = legacy SSE client). */
export const registryTransports:Readonly<Record<string,McpRegistryTransport>>={'streamable-http':'http',sse:'sse'};

const VarName=/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
export const McpRegistryVariable=z.object({
 name:z.string().regex(VarName),
 description:z.string().max(300).nullable(),
 required:z.boolean(),
 secret:z.boolean(),
 /** Shown as the field's placeholder only; never sent unless the owner types it. */
 hint:z.string().max(120).nullable(),
 choices:z.array(z.string().max(120)).max(20).nullable(),
}).strict();
export type McpRegistryVariable=z.infer<typeof McpRegistryVariable>;

export const McpRegistryHeader=z.object({
 name:z.string(),
 description:z.string().max(300).nullable(),
 required:z.boolean(),
 secret:z.boolean(),
 /** The value's shape: literal text with `{variable}` places ("Bearer {token}"), or null when the owner types the whole value. */
 template:z.string().max(300).nullable(),
 variables:z.array(McpRegistryVariable).max(8),
}).strict();
export type McpRegistryHeader=z.infer<typeof McpRegistryHeader>;

/** Why the catalog will not make a connection from an endpoint (the owner can still add the server by hand). */
export const McpRegistryBlock=z.enum(['url-secret','url-variable','header']);
export type McpRegistryBlock=z.infer<typeof McpRegistryBlock>;
export const mcpRegistryBlockLabels:Record<McpRegistryBlock,string>={
 'url-secret':'주소에 비밀 값이 들어가는 방식이라 카탈로그로 연결하지 않습니다. 필요하면 “원격 MCP 서버 (URL)”로 직접 추가하세요.',
 'url-variable':'주소의 변수 선언이 올바르지 않아 카탈로그로 연결하지 않습니다.',
 header:'필수 헤더를 안전하게 보낼 수 없어 카탈로그로 연결하지 않습니다.',
};

export const McpRegistryEndpoint=z.object({
 /** Stable within a snapshot: transport + address template. */
 key:z.string().max(2200),
 transport:McpRegistryTransport,
 /** https address, possibly with `{variable}` places. */
 url:z.string().max(2048),
 variables:z.array(McpRegistryVariable).max(8),
 headers:z.array(McpRegistryHeader).max(12),
 blocked:McpRegistryBlock.nullable(),
}).strict();
export type McpRegistryEndpoint=z.infer<typeof McpRegistryEndpoint>;

export const McpRegistryEntry=z.object({
 /** The registry's server name (`io.github.owner/repo`), unique in the registry. */
 id:z.string().min(1).max(200),
 title:z.string().max(100),
 description:z.string().max(300),
 version:z.string().max(60).nullable(),
 repository:z.string().max(300).nullable(),
 updatedAt:z.string().max(40).nullable(),
 endpoints:z.array(McpRegistryEndpoint).min(1).max(12),
}).strict();
export type McpRegistryEntry=z.infer<typeof McpRegistryEntry>;

export const McpRegistryExclusion=z.enum(['no-remote','unsupported-transport','invalid-url','insecure-url','local-url','inactive','malformed']);
export type McpRegistryExclusion=z.infer<typeof McpRegistryExclusion>;

/** How the snapshot was gathered and whether the enumeration can be trusted to be whole. */
export const McpRegistryValidation=z.object({
 /** True only when every check below held: nothing failed, the cursor ran out, ids are distinct, counts agree, the listing agrees. */
 complete:z.boolean(),
 /** Why not, in words (empty when complete). */
 problems:z.array(z.string().max(300)).max(40),
 api:z.object({pages:z.number().int(),records:z.number().int(),distinctIds:z.number().int(),duplicateIds:z.number().int(),reportedTotal:z.number().int().nullable(),cursorExhausted:z.boolean(),failures:z.number().int()}).strict(),
 /** The listing pages (github.com/mcp?page=N); null when they were not read. */
 listing:z.object({pages:z.number().int(),lastPage:z.number().int(),lastPageItems:z.number().int(),distinctIds:z.number().int(),duplicateIds:z.number().int(),reportedTotal:z.number().int().nullable(),failures:z.number().int(),
  /** Ids on the listing that the API did not return, and the other way round. */
  missingFromApi:z.number().int(),missingFromListing:z.number().int()}).strict().nullable(),
}).strict();
export type McpRegistryValidation=z.infer<typeof McpRegistryValidation>;

export const McpRegistryCounts=z.object({
 /** Distinct servers the registry listed. */
 servers:z.number().int(),
 /** Servers with at least one usable remote endpoint (the catalog's entries). */
 remoteServers:z.number().int(),
 endpoints:z.number().int(),
 /** Distinct endpoint addresses over all entries. */
 distinctUrls:z.number().int(),
 http:z.number().int(),sse:z.number().int(),
 /** Endpoints listed but not connectable from the catalog. */
 blocked:z.number().int(),
 /** Servers left out, by reason (a server counts once, by its first reason). */
 excluded:z.record(z.string(),z.number().int()),
 /** Remote declarations dropped from servers that were kept (bad address, unknown transport, repeated). */
 droppedRemotes:z.number().int(),
}).strict();
export type McpRegistryCounts=z.infer<typeof McpRegistryCounts>;

export const McpRegistrySnapshot=z.object({
 schema:z.literal(1),
 source:z.object({name:z.string(),api:z.string(),listing:z.string(),fetchedAt:z.string(),
  /** What the registry said about its own data at the time (GET https://api.mcp.github.com/), when it answered. */
  dataUpdatedAt:z.string().nullable(),tool:z.string()}).strict(),
 validation:McpRegistryValidation,
 counts:McpRegistryCounts,
 entries:z.array(McpRegistryEntry),
}).strict();
export type McpRegistrySnapshot=z.infer<typeof McpRegistrySnapshot>;

/* ---- reading the registry's (untrusted) records ---- */

/** Plain one-line text of bounded length: control characters, bidi overrides and markup angle brackets removed. */
export function registryText(value:unknown,max:number):string{
 if(typeof value!=='string')return '';
 const clean=value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,' ').replace(/[<>]/g,' ').replace(/\s+/g,' ').trim();
 return clean.length>max?clean.slice(0,max-1)+'…':clean;
}
const placeholder=/\{([^{}]*)\}/g;
/** Names of the `{variable}` places in a template, in order, without repeats. */
export function registryPlaceholders(template:string):string[]{return [...new Set([...template.matchAll(placeholder)].map(match=>match[1]!))];}

/** Headers a registry entry may not set: they belong to the transport, to the browser model or to the proxy chain. */
const forbiddenHeader=/^(?:host|content-length|content-type|content-encoding|transfer-encoding|connection|keep-alive|upgrade|te|trailer|expect|accept|accept-encoding|cookie|set-cookie|origin|referer|via|forwarded|last-event-id|mcp-session-id|mcp-protocol-version|proxy-.*|sec-.*|x-forwarded-.*|x-real-ip|:.*)$/i;
const headerName=/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
export const registryHeaderAllowed=(name:string)=>headerName.test(name)&&!forbiddenHeader.test(name);

const localHost=/^(?:localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|\[.*\])$/i;
/** Whether a host name (no port) is this machine, a private network or an IPv6 literal: never a public remote endpoint. */
export const registryLocalHost=(host:string)=>localHost.test(host)||!host.includes('.');

type Raw=Record<string,unknown>;
const record=(value:unknown):Raw|null=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Raw:null;

function variable(name:string,raw:Raw|null,fallbackSecret:boolean):McpRegistryVariable|null{
 if(!VarName.test(name))return null;
 const choices=Array.isArray(raw?.choices)?raw.choices.filter((item):item is string=>typeof item==='string').map(item=>registryText(item,120)).filter(Boolean).slice(0,20):[];
 return {name,description:registryText(raw?.description,300)||null,required:raw?.isRequired===true,secret:raw?raw.isSecret===true:fallbackSecret,
  hint:registryText(raw?.placeholder??raw?.default,120)||null,choices:choices.length?choices:null};
}

type UrlCheck={ok:true;hostVariable:boolean}|{ok:false;reason:'invalid-url'|'insecure-url'|'local-url'};
/** Checks an address template without resolving or calling anything: https, a public host, no credentials. */
export function registryUrlCheck(template:string):UrlCheck{
 if(typeof template!=='string'||template.length>2048||/[\s\u0000-\u001f\\]/.test(template))return {ok:false,reason:'invalid-url'};
 if(/^http:\/\//i.test(template))return {ok:false,reason:/^http:\/\/(?:localhost|127\.|0\.0\.0\.0|\[)/i.test(template)?'local-url':'insecure-url'};
 if(!/^https:\/\//i.test(template))return {ok:false,reason:'invalid-url'};
 const rest=template.slice(8),end=rest.search(/[/?#]/),authority=end<0?rest:rest.slice(0,end);
 if(!authority||authority.includes('@'))return {ok:false,reason:'invalid-url'};
 const hostVariable=authority.includes('{')||authority.includes('}');
 let url:URL;
 try{url=new URL(template.replace(placeholder,'x'));}catch{return {ok:false,reason:'invalid-url'};}
 if(url.protocol!=='https:'||url.username||url.password)return {ok:false,reason:'invalid-url'};
 if(!hostVariable&&registryLocalHost(url.hostname))return {ok:false,reason:'local-url'};
 return {ok:true,hostVariable};
}

export type RegistryRecordResult={entry:McpRegistryEntry;dropped:number}|{excluded:McpRegistryExclusion;id:string|null};
/**
 * One record of the registry API (`{server, _meta}`) → a catalog entry with its remote endpoints, or why it is left out.
 * Kept: remotes of type streamable-http or sse with a public https address. Left out: servers with packages only (stdio),
 * without a remote address, or not active.
 */
export function registryRecord(raw:unknown):RegistryRecordResult{
 const outer=record(raw),server=record(outer?.server);
 const id=typeof server?.name==='string'&&server.name.length>0&&server.name.length<=200&&!/[\s\u0000-\u001f]/.test(server.name)?server.name:null;
 if(!server||!id)return {excluded:'malformed',id:null};
 const official=record(record(outer?._meta)?.['io.modelcontextprotocol.registry/official']);
 if(official&&(official.status!==undefined&&official.status!=='active'||official.isLatest===false))return {excluded:'inactive',id};
 const remotes=Array.isArray(server.remotes)?server.remotes:[];
 if(!remotes.length)return {excluded:'no-remote',id};
 const endpoints:McpRegistryEndpoint[]=[],seen=new Set<string>();
 let dropped=0,first:McpRegistryExclusion|undefined;
 for(const item of remotes.slice(0,40)){
  const remote=record(item),transport=typeof remote?.type==='string'?registryTransports[remote.type]:undefined;
  if(!remote||!transport){dropped++;first??='unsupported-transport';continue;}
  const url=typeof remote.url==='string'?remote.url.trim():'';
  const check=registryUrlCheck(url);
  if(!check.ok){dropped++;first??=check.reason;continue;}
  const key=transport+' '+url;
  if(seen.has(key)||endpoints.length>=12){dropped++;continue;}
  seen.add(key);
  const declared=record(remote.variables)??{};
  let blocked:McpRegistryBlock|null=null;
  const variables:McpRegistryVariable[]=[];
  for(const name of registryPlaceholders(url)){
   const made=Object.hasOwn(declared,name)?variable(name,record(declared[name]),false):null;
   if(!made){blocked??='url-variable';continue;}
   if(made.secret||/(?:key|token|secret|passw|credential|auth)/i.test(name))blocked??='url-secret';
   variables.push({...made,required:true});
  }
  if(/[{}]/.test(url.replace(placeholder,''))||variables.length>8)blocked??='url-variable';
  // A query that carries a credential by name (…?api_key=…) is a secret in the address too.
  if(/[?&](?:[a-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|credential|access[_-]?key)[a-z0-9_.-]*)=/i.test(url))blocked??='url-secret';
  const headers:McpRegistryHeader[]=[];
  for(const value of Array.isArray(remote.headers)?remote.headers.slice(0,24):[]){
   const header=record(value),name=typeof header?.name==='string'?header.name.trim():'';
   const required=header?.isRequired===true;
   if(!header||!registryHeaderAllowed(name)||headers.some(known=>known.name.toLowerCase()===name.toLowerCase())||headers.length>=12){if(required)blocked??='header';continue;}
   const secret=header.isSecret===true||/^(?:authorization|proxy-authorization)$/i.test(name)||/(?:key|token|secret|auth)/i.test(name);
   const text=typeof header.value==='string'?header.value:'';
   const usable=text.length>0&&text.length<=300&&!/[\u0000-\u001f\u007f]/.test(text);
   const names=usable?registryPlaceholders(text):[];
   // A secret header without `{variable}` places is typed whole by the owner: a literal "secret" published in a registry is not used.
   const template=usable&&(names.length>0||!secret)?text:null;
   const own=record(header.variables)??{};
   const made=template?names.map(place=>variable(place,record(own[place])??record(declared[place]),secret)):[];
   if(made.some(item=>!item)||made.length>8||template&&/[{}]/.test(template.replace(placeholder,''))){if(required)blocked??='header';continue;}
   headers.push({name,description:registryText(header.description,300)||null,required,secret,template,variables:(made as McpRegistryVariable[]).map(item=>({...item,required:true,secret:item.secret||secret}))});
  }
  endpoints.push({key,transport,url,variables,headers,blocked});
 }
 if(!endpoints.length)return {excluded:first??'invalid-url',id};
 const meta=record(record(record(server._meta)?.['io.modelcontextprotocol.registry/publisher-provided'])?.github);
 const repository=record(server.repository),repoUrl=typeof repository?.url==='string'&&/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(repository.url)?repository.url:null;
 const title=registryText(server.title,100)||registryText(meta?.displayName,100)||registryText(id.split('/').pop(),100)||id.slice(0,100);
 const updatedAt=typeof official?.updatedAt==='string'&&!Number.isNaN(Date.parse(official.updatedAt))?new Date(official.updatedAt).toISOString():null;
 return {dropped,entry:{id,title,description:registryText(server.description,300),version:registryText(server.version,60)||null,repository:repoUrl,updatedAt,endpoints}};
}

/** Entries and counts from distinct registry records (the refresh script and the tests use it). */
export function registryCatalog(records:readonly unknown[]):{entries:McpRegistryEntry[];counts:McpRegistryCounts}{
 const entries:McpRegistryEntry[]=[],excluded:Record<string,number>={};
 let droppedRemotes=0;
 for(const item of records){
  const result=registryRecord(item);
  if('excluded' in result){excluded[result.excluded]=(excluded[result.excluded]??0)+1;continue;}
  entries.push(result.entry);droppedRemotes+=result.dropped;
 }
 // Deterministic: by id, whatever order the registry returned (it sorts by stars, which change).
 entries.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 const all=entries.flatMap(entry=>entry.endpoints);
 return {entries,counts:{servers:records.length,remoteServers:entries.length,endpoints:all.length,distinctUrls:new Set(all.map(endpoint=>endpoint.url)).size,
  http:all.filter(endpoint=>endpoint.transport==='http').length,sse:all.filter(endpoint=>endpoint.transport==='sse').length,blocked:all.filter(endpoint=>endpoint.blocked).length,
  excluded:Object.fromEntries(Object.entries(excluded).sort(([a],[b])=>a<b?-1:1)),droppedRemotes}};
}

/* ---- enumerating the registry (used by the refresh script; `fetchPage` is the only thing that touches the network) ---- */

export interface RegistryPage {records:unknown[];nextCursor:string|null;total:number|null}
/** Reads one API answer; throws when it is not the registry's shape. */
export function registryApiPage(body:unknown):RegistryPage{
 const root=record(body),metadata=record(root?.metadata);
 if(!root||!Array.isArray(root.servers))throw new Error('registry answer has no servers list');
 const next=metadata?.nextCursor??metadata?.next_cursor;
 return {records:root.servers,nextCursor:typeof next==='string'&&next?next:null,total:typeof metadata?.total==='number'&&Number.isInteger(metadata.total)?metadata.total:null};
}
export interface RegistryEnumeration {records:unknown[];ids:string[];stats:McpRegistryValidation['api'];problems:string[]}
/**
 * Follows the cursor to its end. Ends on: no next cursor (the only good end), a failed page, a cursor seen before, an empty page
 * that still names a next cursor, or the page limit. Only the first is `cursorExhausted`. Records are kept once per id (the first).
 */
export async function enumerateRegistry(fetchPage:(cursor:string|null)=>Promise<unknown>,options:{maxPages?:number}={}):Promise<RegistryEnumeration>{
 const maxPages=options.maxPages??500,problems:string[]=[],byId=new Map<string,unknown>(),cursors=new Set<string>();
 let cursor:string|null=null,pages=0,total=0,duplicates=0,failures=0,exhausted=false,reported:number|null=null;
 for(;;){
  if(pages>=maxPages){problems.push('page limit '+maxPages+' reached before the cursor ran out');break;}
  let page:RegistryPage;
  try{page=registryApiPage(await fetchPage(cursor));}
  catch(error){failures++;problems.push('page '+(pages+1)+' failed: '+(error instanceof Error?error.message:String(error)).slice(0,200));break;}
  pages++;
  if(page.total!==null){if(reported!==null&&reported!==page.total)problems.push('reported total changed while reading ('+reported+' → '+page.total+')');reported=page.total;}
  for(const item of page.records){
   total++;
   const name=record(record(item)?.server)?.name,id=typeof name==='string'?name:'';
   if(!id){problems.push('a record without a name on page '+pages);continue;}
   if(byId.has(id))duplicates++;else byId.set(id,item);
  }
  if(!page.nextCursor){exhausted=true;break;}
  if(!page.records.length){problems.push('empty page '+pages+' still named a next cursor');break;}
  if(cursors.has(page.nextCursor)){problems.push('the cursor repeated on page '+pages);break;}
  cursors.add(page.nextCursor);cursor=page.nextCursor;
 }
 if(duplicates)problems.push(duplicates+' repeated ids across pages');
 if(exhausted&&reported!==null&&reported!==byId.size)problems.push('distinct ids ('+byId.size+') differ from the reported total ('+reported+')');
 if(exhausted&&reported===null)problems.push('the registry reported no total to check against');
 return {records:[...byId.values()],ids:[...byId.keys()],problems,stats:{pages,records:total,distinctIds:byId.size,duplicateIds:duplicates,reportedTotal:reported,cursorExhausted:exhausted,failures}};
}

/* ---- the catalog API (owner-only: apps/control/src/mcp-registry.ts) ---- */

export const mcpRegistryLimits={pageSize:30,maxPageSize:100} as const;
export const McpRegistryQuery=z.object({
 q:z.string().trim().max(100).default(''),
 transport:z.enum(['','http','sse']).default(''),
 offset:z.coerce.number().int().min(0).max(100_000).default(0),
 limit:z.coerce.number().int().min(1).max(mcpRegistryLimits.maxPageSize).default(mcpRegistryLimits.pageSize),
}).strict();
/** A configured server that reaches an entry's endpoint: made from the catalog (linked) or added another way to the same address. */
export const McpRegistryConnection=z.object({serverId:z.uuid(),name:z.string(),endpoint:z.string(),linked:z.boolean()}).strict();
export type McpRegistryConnection=z.infer<typeof McpRegistryConnection>;
export const McpRegistryItem=McpRegistryEntry.extend({connections:z.array(McpRegistryConnection)}).strict();
export type McpRegistryItem=z.infer<typeof McpRegistryItem>;
export const McpRegistryList=z.object({
 /** False when no snapshot could be read (items empty, `problem` says why). */
 available:z.boolean(),problem:z.string().nullable(),
 source:McpRegistrySnapshot.shape.source.nullable(),
 validation:McpRegistryValidation.nullable(),
 counts:McpRegistryCounts.nullable(),
 /** Entries matching the query, before paging. */
 total:z.number().int(),offset:z.number().int(),
 items:z.array(McpRegistryItem),
}).strict();
export type McpRegistryList=z.infer<typeof McpRegistryList>;

/** How this one connection signs in: the owner's choice, never the registry's. */
export const McpRegistryAuth=z.enum(['oauth','headers','none']);
export type McpRegistryAuth=z.infer<typeof McpRegistryAuth>;
export const mcpRegistryAuthLabels:Record<McpRegistryAuth,string>={oauth:'OAuth 로그인',headers:'토큰·헤더',none:'인증 없음 (공개 서버)'};
const Value=z.string().max(8192).refine(value=>!/[\0\r\n]/.test(value),'값에 줄바꿈이나 NUL 문자를 넣을 수 없습니다.');
export const McpRegistryConnectBody=z.object({
 entry:z.string().min(1).max(200),
 endpoint:z.string().min(1).max(2200),
 name:McpServerName.optional(),
 auth:McpRegistryAuth,
 /** Values of the address's variables, by name. */
 variables:z.record(z.string().regex(VarName),Value).default({}).refine(value=>Object.keys(value).length<=8,'값이 너무 많습니다.'),
 /** Declared headers the owner fills in: the whole value (`value`) or the template's variables (`variables`). A header not named here is not sent. */
 headers:z.array(z.object({name:z.string().max(128),value:Value.optional(),variables:z.record(z.string().regex(VarName),Value).optional()}).strict()).max(12).default([]),
}).strict();
export type McpRegistryConnectBody=z.input<typeof McpRegistryConnectBody>;
export const McpRegistryConnected=z.object({server:McpServerView,
 /** What the owner does next, by hand: log in (oauth) or run the connection test. Nothing was contacted yet. */
 next:z.enum(['login','test'])}).strict();
export type McpRegistryConnected=z.infer<typeof McpRegistryConnected>;

export type RegistryResolved={transport:McpRegistryTransport;url:string;oauth:boolean;headers:{name:string;value:string}[]};
/** Thrown by registryResolve: a message for the owner. */
export class RegistryInputError extends Error{}
const hostValue=/^(?=.{1,253}(?::\d{1,5})?$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+(?::\d{1,5})?$/;
const looksLikeRef=(value:string)=>/^\s*(?:env:|file:|keychain:|op:\/\/)/.test(value);
/**
 * The owner's answers over one catalog endpoint → what to store for a new server. Pure (no network, no secret resolution).
 *  - Address variables: a value in the host part must be a public host name (optionally :port); elsewhere it is percent-encoded.
 *    The result must still be https, without credentials, and — when the template's host was fixed — on the template's origin.
 *  - Headers: only headers the endpoint declared, only when the owner filled them in; values come from the owner alone.
 *    With OAuth the Authorization header is the login's, so a typed one is refused.
 *  - `allowLocal` is for tests against fixtures on this machine; Control never sets it.
 */
export function registryResolve(endpoint:McpRegistryEndpoint,input:z.infer<typeof McpRegistryConnectBody>,options:{allowLocal?:boolean}={}):RegistryResolved{
 const fail=(text:string):never=>{throw new RegistryInputError(text);};
 if(endpoint.blocked)fail(mcpRegistryBlockLabels[endpoint.blocked]);
 const template=endpoint.url,scheme=/^https?:\/\//i.exec(template)?.[0]??fail('주소 형식이 올바르지 않습니다.');
 if(scheme.toLowerCase()!=='https://'&&!options.allowLocal)fail('https 주소만 연결할 수 있습니다.');
 const pathAt=(()=>{const at=template.slice(scheme.length).search(/[/?#]/);return at<0?template.length:scheme.length+at;})();
 const known=new Map(endpoint.variables.map(item=>[item.name,item]));
 for(const name of Object.keys(input.variables))if(!known.has(name))fail('이 연결에 없는 변수입니다: '+name);
 let hostVariable=false;
 const url=template.replace(placeholder,(_,name:string,at:number)=>{
  const spec=known.get(name)??fail('주소의 변수 선언이 올바르지 않습니다.'),value=(input.variables[name]??'').trim();
  if(!value)fail('주소에 들어갈 값을 입력하세요: '+name);
  if(spec.secret||looksLikeRef(value))fail('주소에는 비밀 값이나 비밀 참조를 넣을 수 없습니다: '+name);
  if(spec.choices&&!spec.choices.includes(value))fail(name+' 값은 목록에서 골라야 합니다.');
  if(at<pathAt){hostVariable=true;if(!hostValue.test(value)||!options.allowLocal&&registryLocalHost(value.replace(/:\d+$/,'')))fail(name+'에는 공개 호스트 이름만 넣을 수 있습니다 (예: example.com).');return value.toLowerCase();}
  return encodeURIComponent(value);
 });
 let parsed:URL;
 try{parsed=new URL(url);}catch{return fail('주소를 만들 수 없습니다. 입력한 값을 확인하세요.');}
 if(parsed.protocol!==(scheme.toLowerCase()==='https://'?'https:':'http:')||parsed.username||parsed.password||url.length>2048)fail('주소를 만들 수 없습니다. 입력한 값을 확인하세요.');
 if(!options.allowLocal&&registryLocalHost(parsed.hostname))fail('이 Mac이나 내부 네트워크 주소는 카탈로그로 연결하지 않습니다.');
 if(!hostVariable&&parsed.origin!==new URL(template.replace(placeholder,'x')).origin)fail('주소를 만들 수 없습니다. 입력한 값을 확인하세요.');
 const oauth=input.auth==='oauth',headers:{name:string;value:string}[]=[],seen=new Set<string>();
 for(const item of input.headers){
  const spec=endpoint.headers.find(header=>header.name.toLowerCase()===item.name.toLowerCase())??fail('이 연결에 선언되지 않은 헤더입니다: '+item.name);
  if(seen.has(spec.name.toLowerCase()))fail('헤더 '+spec.name+'이(가) 두 번 있습니다.');
  seen.add(spec.name.toLowerCase());
  if(input.auth==='none'&&spec.secret)fail('“인증 없음”에서는 비밀 헤더를 보낼 수 없습니다. “토큰·헤더”를 고르세요.');
  if(oauth&&/^authorization$/i.test(spec.name))fail('OAuth 로그인에서는 Authorization 헤더를 직접 넣을 수 없습니다.');
  let value:string;
  const places=spec.template?registryPlaceholders(spec.template):[];
  if(spec.template&&places.length){
   if(item.value!==undefined)fail('헤더 '+spec.name+'은(는) 변수 값으로 채웁니다.');
   const given=item.variables??{};
   for(const name of Object.keys(given))if(!places.includes(name))fail('헤더 '+spec.name+'에 없는 변수입니다: '+name);
   const whole=spec.template==='{'+places[0]+'}';
   value=spec.template.replace(placeholder,(_,name:string)=>{
    const text=given[name]??'';
    if(!text.trim())fail('헤더 '+spec.name+'의 값을 입력하세요: '+name);
    // A reference (keychain:, op://…) is resolved for the whole header value only; inside "Bearer {token}" it would be sent as text.
    if(!whole&&looksLikeRef(text))fail('헤더 '+spec.name+'은(는) “'+spec.template+'” 형식이라 비밀 참조를 쓸 수 없습니다. 값을 직접 넣으세요.');
    return whole?text.trim():text;
   });
  }else if(spec.template){
   // A fixed, non-secret value the registry declared: sent only because the owner ticked it, and only as declared.
   if(item.variables&&Object.keys(item.variables).length)fail('헤더 '+spec.name+'에는 변수가 없습니다.');
   if(item.value!==undefined&&item.value!==spec.template)fail('헤더 '+spec.name+'의 값은 바꿀 수 없습니다.');
   value=spec.template;
  }else{
   if(item.variables&&Object.keys(item.variables).length)fail('헤더 '+spec.name+'에는 변수가 없습니다.');
   value=(item.value??'').trim();
   if(!value)fail('헤더 '+spec.name+'의 값을 입력하세요.');
  }
  if(/[\0\r\n]/.test(value)||value.length>8192)fail('헤더 '+spec.name+'의 값이 올바르지 않습니다.');
  headers.push({name:spec.name,value});
 }
 if(input.auth==='headers'){
  const missing=endpoint.headers.find(header=>header.required&&!seen.has(header.name.toLowerCase()));
  if(missing)fail('필수 헤더의 값을 입력하세요: '+missing.name);
  if(!headers.length)fail('보낼 헤더가 없습니다. 값을 입력하거나 다른 인증 방식을 고르세요.');
 }
 return {transport:endpoint.transport,url,oauth,headers};
}

/** The snapshot file's text: stable key order, one entry per line (small diffs between refreshes). */
export function registrySnapshotText(snapshot:McpRegistrySnapshot):string{
 const {entries,...head}=snapshot;
 return JSON.stringify(head,null,1).replace(/\n}$/,',\n "entries":[\n'+entries.map(entry=>'  '+JSON.stringify(entry)).join(',\n')+'\n ]\n}\n');
}
