import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access,stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,delimiter} from 'node:path';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {McpWorkspaceConnectBody,adsenseApiUrl,googleAdsPackage,McpConnectorCheckBody,McpConnectorConnectBody,McpConnectorId,McpGoogleClientBody,gogServiceIds,mcpConnectorById,mcpConnectorRequirementLabels,mcpConnectorScopes,mcpConnectors,
 type McpConnectorAccount,type McpConnectorCheck,type McpConnectorConnected,type McpConnectorDefinition,type McpConnectorFinish,type McpConnectorList,type McpConnectorRequirement,
 type McpConnectorRequirementResult,type McpConnectorState,type McpConnectorValues,type McpConnectorVariant,type McpConnectorView} from '@agent-os/contracts/mcp-connectors';
import {colabBearer,colabQuotaProject} from './mcp-builtin/colab.ts';
import {colabMcpUrl,mcpToolPolicy,type McpServerInput,type McpServerStored,type McpToolPolicy} from '@agent-os/contracts/mcp-servers';
import type {AuthService} from './auth.ts';
import {connectionFailure} from './mcp-failure.ts';
import {builtinMcpCommand,builtinMcpServers} from './mcp-builtin/index.ts';
import type {McpOAuthPreset} from './mcp-oauth.ts';
import {stdioEnvironment} from './mcp-runtime.ts';
import {mcpOwnerGuard,type McpServerService} from './mcp-servers.ts';
import {secretRefKind} from './secret-ref.ts';

/*
 * The MCP connector catalog (contracts: packages/contracts/src/mcp-connectors.ts; docs/mcp-connectors.md). The owner picks an
 * entry on the MCP 서버 screen, fills a few values, and Control:
 *  - checks what the entry needs (gog and its accounts, gcloud, npx, the owner's Google OAuth client, macOS, the server address),
 *  - builds an ordinary MCP server from it (McpServerService.create: same store, same edit and delete) with "승인 필요" as the
 *    server default, and remembers which entry made it (`mcp-connectors.json`, server id → entry; nothing secret),
 *  - after the first connection test, lets tools the server marks read-only (annotations readOnlyHint, not destructiveHint) run
 *    freely; every other tool keeps waiting for the owner's approval.
 * Google's MCP servers have no dynamic client registration: the owner's OAuth client (Google Cloud console, web application) is
 * kept in `mcp-google-oauth.json` (private store, 0600; the secret is never returned by an API) and handed to mcp-oauth.ts as the
 * pre-registered client of every Google server, with that server's scopes. All routes are owner-only (agent-route-policy 'deny').
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const metaKey='mcp-connectors.json',googleKey='mcp-google-oauth.json';
const Meta=z.object({servers:z.record(z.string(),z.object({connector:z.string(),variant:z.string(),scopes:z.array(z.string()).optional(),createdAt:z.string()}))}).passthrough();
type Meta=z.infer<typeof Meta>;
const GoogleClient=z.object({clientId:z.string(),clientSecret:z.string().optional(),updatedAt:z.string()});
type GoogleClient=z.infer<typeof GoogleClient>;

export interface RunResult {code:number|null;stdout:string;stderr:string;error?:string}
export type CommandRunner=(file:string,args:string[],options:{timeoutMs:number})=>Promise<RunResult>;
const execRunner:CommandRunner=(file,args,{timeoutMs})=>new Promise(resolve=>{
 execFile(file,args,{timeout:timeoutMs,maxBuffer:4*1024*1024,env:stdioEnvironment({}),cwd:homedir(),windowsHide:true},(error,stdout,stderr)=>{
  const code=error?(typeof (error as {code?:unknown}).code==='number'?(error as {code:number}).code:null):0;
  resolve({code,stdout:String(stdout),stderr:String(stderr),...error&&code===null?{error:error.message}:{}});
 });
});

export interface McpConnectorOptions {
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 onError?:(error:unknown)=>void;
 /** process.platform by default (Apple Home is offered on macOS only). */
 platform?:NodeJS.Platform;
 /** Where commands are; an entry set to null means "not installed" (tests). Found on PATH and the usual folders otherwise. */
 commands?:Partial<Record<'gog'|'gcloud'|'npx'|'pipx'|'python3',string|null>>;
 run?:CommandRunner;
 /** Node that runs built-in servers (process.execPath by default). */
 node?:string;
 fetch?:typeof fetch;
}

const short=(text:string,max=300)=>{const clean=text.replace(/\s+/g,' ').trim();return clean.length>max?clean.slice(0,max-1)+'…':clean;};
const isExecutable=async(path:string)=>access(path,constants.X_OK).then(()=>true,()=>false);
/** Folders searched beside PATH: Homebrew (Apple silicon, Intel), the user's local bin, and where the gcloud installer puts it. */
const commandDirs=(name:string)=>{
 const home=homedir();
 const extra=['/opt/homebrew/bin','/usr/local/bin',join(home,'.local','bin'),join(home,'bin')];
 if(name==='gcloud')extra.push(join(home,'google-cloud-sdk','bin'),'/opt/homebrew/share/google-cloud-sdk/bin','/usr/local/share/google-cloud-sdk/bin','/usr/lib/google-cloud-sdk/bin','/snap/bin');
 return [...(process.env.PATH??'').split(':').filter(Boolean),...extra];
};
async function findCommand(name:string):Promise<string|null>{
 for(const dir of new Set(commandDirs(name))){const path=join(dir,name);if(await isExecutable(path))return path;}
 return null;
}

/** `gog mcp` arguments: one account, the chosen services, writes off unless asked, Gmail sending only when asked, wrapped untrusted text. */
export function gogMcpArgs(values:{account:string;services:readonly string[];allowWrite?:boolean;allowGmailSend?:boolean}):string[]{
 if(!/^[A-Za-z0-9._%+@-]{1,200}$/.test(values.account)||values.account.startsWith('-'))throw new AppError('invalid_input','gog 계정 형식이 올바르지 않습니다: '+values.account.slice(0,80),422);
 const services=[...new Set(values.services)];
 if(!services.length)throw new AppError('invalid_input','쓸 서비스를 하나 이상 고르세요.',422);
 const unknown=services.filter(item=>!gogServiceIds.includes(item));
 if(unknown.length)throw new AppError('invalid_input','알 수 없는 gog 서비스: '+unknown.join(', '),422);
 const args=['mcp','--account',values.account,'--no-input','--wrap-untrusted','--allow-tool='+services.join(',')];
 if(values.allowWrite){
  args.push('--allow-write');
  args.push(values.allowGmailSend&&services.includes('gmail')?'--allow-gmail-send':'--gmail-no-send');
 }else args.push('--readonly','--gmail-no-send');
 return args;
}
/** An Afterglow address: a console address gets the MCP path (/api/v1/mcp); an address with a path is kept. */
export function afterglowMcpUrl(value:string):string{
 let url:URL;
 try{url=new URL(value.trim());}catch{throw new AppError('invalid_input','Afterglow 주소 형식이 올바르지 않습니다.',422);}
 if(url.protocol!=='https:'&&url.protocol!=='http:')throw new AppError('invalid_input','Afterglow 주소는 http:// 또는 https://로 시작해야 합니다.',422);
 if(url.username||url.password)throw new AppError('invalid_input','주소에 사용자 이름·비밀번호를 넣을 수 없습니다. 토큰 방식을 쓰세요.',422);
 url.hash='';
 if(url.pathname==='/'||url.pathname==='')url.pathname='/api/v1/mcp';
 return url.toString().replace(/\/$/,'');
}
/** The default policy of a tool from what the server says about it: read-only (and not destructive) runs freely, the rest waits. */
export function connectorToolPolicy(annotations:{readOnlyHint?:boolean|undefined;destructiveHint?:boolean|undefined}|undefined):McpToolPolicy{
 return annotations?.readOnlyHint===true&&annotations.destructiveHint!==true?'allow':'approval';
}
const text=(values:McpConnectorValues,key:string)=>{const value=values[key];return typeof value==='string'?value.trim():'';};
const flag=(values:McpConnectorValues,key:string)=>values[key]===true;
const googleParams={access_type:'offline',prompt:'consent'} as const;

export class McpConnectors{
 #meta:Meta={servers:{}};
 #google:GoogleClient|null=null;
 #writes:Promise<unknown>=Promise.resolve();
 constructor(private readonly store:Store,private readonly mcp:McpServerService,private readonly options:McpConnectorOptions={}){}
 get #platform(){return this.options.platform??process.platform;}
 #run(file:string,args:string[],timeoutMs=15_000){return (this.options.run??execRunner)(file,args,{timeoutMs});}

 async start(){
  const read=async<T>(key:string,schema:z.ZodType<T>):Promise<T|null>=>{
   try{const text=await this.store.get(key);return text?schema.parse(JSON.parse(text)):null;}catch(error){this.options.onError?.(error);return null;}
  };
  this.#meta=await read(metaKey,Meta)??{servers:{}};
  this.#google=await read(googleKey,GoogleClient);
  // Google servers log in with the owner's client and their own scopes; other servers keep dynamic registration.
  this.mcp.oauth.setPreset(server=>this.#preset(server),server=>{
   if(!this.#isGoogle(server.id))return null;
   if(!this.#googleReady())return 'Google OAuth 클라이언트를 먼저 넣으세요: MCP 서버 › 커넥터 › Google OAuth 클라이언트.';
   return this.#preset(server)?null:'Google OAuth 클라이언트는 커넥터의 공식 주소에서만 사용할 수 있습니다.';
  });
  this.mcp.oauth.setRegistration(server=>{
   const entry=this.#variantOf(server.id);
   return entry?{scopes:entry.variant.dynamicScopes,...entry.definition.id==='supabase'?{method:'client_secret_basic'}:{}}:undefined;
  });
 }
 #persist(key:string,value:unknown){
  const write=this.#writes.catch(()=>undefined).then(()=>this.store.set(key,JSON.stringify(value)));
  this.#writes=write;write.catch(error=>this.options.onError?.(error));
  return write;
 }
 #variantOf(serverId:string):{definition:McpConnectorDefinition;variant:McpConnectorVariant}|null{
  const meta=this.#meta.servers[serverId];
  const definition=meta?mcpConnectorById(meta.connector):undefined,variant=definition?.variants.find(item=>item.id===meta!.variant);
  return definition&&variant?{definition,variant}:null;
 }
 #isGoogle(serverId:string){return this.#variantOf(serverId)?.variant.auth==='oauth-google';}
 #googleReady(){return !!this.#google?.clientId&&!!this.#google.clientSecret;}
 #preset(server:McpServerStored):McpOAuthPreset|undefined{
  if(!this.#isGoogle(server.id)||!this.#googleReady())return undefined;
  const entry=this.#variantOf(server.id)!;
  if(['adsense','google-workspace'].includes(entry.definition.id)&&(server.transport !== 'http'||server.url!==entry.variant.url))return undefined;
  const meta=this.#meta.servers[server.id]!;
  return {client:{client_id:this.#google!.clientId,client_secret:this.#google!.clientSecret!},scopes:meta.scopes??this.#variantOf(server.id)!.variant.scopes??[],authorizationParams:googleParams};
 }

 /** Entries that can run here: Apple Home only where its built-in server runs. */
 #available(){
  return mcpConnectors.filter(item=>item.id!=='apple-home'||builtinMcpServers.some(server=>server.id==='apple-home'&&server.platforms.includes(this.#platform)));
 }
 async #command(name:'gog'|'gcloud'|'npx'|'pipx'|'python3'):Promise<string|null>{
  const set=this.options.commands;
  if(set&&Object.hasOwn(set,name))return set[name]??null;
  if(name==='npx'){
   // The npx beside the Node AgentOS runs on (the bundled runtime), else one on PATH.
   const beside=join(dirname(process.execPath),'npx');
   if(await isExecutable(beside))return beside;
  }
  return findCommand(name);
 }
 /** Quick check for the cards: only what needs no command run (files, settings, platform). */
 #adcPath(values:McpConnectorValues){
  const path=text(values,'adcPath');
  if(path.includes('\0'))return null;
  if(path.startsWith('~/'))return join(homedir(),path.slice(2));
  if(path)return isAbsolute(path)?path:null;
  return join(process.env.CLOUDSDK_CONFIG||join(homedir(),'.config','gcloud'),'application_default_credentials.json');
 }
 async #adsRequirement(need:McpConnectorRequirement,values:McpConnectorValues){
  if(need==='adc'){
   const path=this.#adcPath(values);
   return !!path&&await stat(path).then(item=>item.isFile(),()=>false)&&await access(path,constants.R_OK).then(()=>true,()=>false);
  }
  const path=await this.#command(need==='python'?'python3':'pipx');
  if(!path)return false;
  const run=await this.#run(path,['--version']);
  if(run.code!==0)return false;
  if(need==='pipx')return true;
  const version=/Python (\d+)\.(\d+)/.exec(run.stdout||run.stderr);
  return !!version&&(Number(version[1])>3||Number(version[1])===3&&Number(version[2])>=11);
 }
 async #quickMissing(variant:McpConnectorVariant):Promise<string[]>{
  const missing:string[]=[];
  for(const need of variant.requirements){
   if(need==='gog'||need==='gcloud'||need==='npx'){if(!await this.#command(need))missing.push(need);}
   else if(need==='pipx'||need==='python'){if(!await this.#command(need==='python'?'python3':'pipx'))missing.push(need);}
   else if(need==='google-client'){if(!this.#googleReady())missing.push(need);}
   else if(need==='builtin'){if(!builtinMcpCommand('apple-home',{platform:this.#platform}))missing.push(need);}
  }
  return missing;
 }

 async list():Promise<McpConnectorList>{
  const servers=this.mcp.list().items;
  const items:McpConnectorView[]=[];
  for(const definition of this.#available()){
   const own=servers.filter(server=>this.#meta.servers[server.id]?.connector===definition.id).map(server=>({id:server.id,name:server.name,variant:this.#meta.servers[server.id]!.variant,enabled:server.enabled,state:server.status.state,
    auth:server.transport==='stdio'?null:server.auth?.state??null}));
   const variants=await Promise.all(definition.variants.map(async variant=>({id:variant.id,missing:await this.#quickMissing(variant)})));
   const state:McpConnectorState=own.length
    ?own.some(item=>item.auth==='needs-login'||item.auth==='expired')?'needs-login':own.some(item=>item.state==='error')?'error':'connected'
    :variants.every(item=>item.missing.length>0)?'missing':'not-connected';
   items.push({id:definition.id,state,servers:own,variants});
  }
  return {items,google:{configured:!!this.#google?.clientId,hasSecret:!!this.#google?.clientSecret,updatedAt:this.#google?.updatedAt??null}};
 }

 #find(id:string,variantId:string){
  const parsed=McpConnectorId.safeParse(id);
  const definition=parsed.success?this.#available().find(item=>item.id===parsed.data):undefined;
  if(!definition)throw new AppError('not_found','커넥터를 찾을 수 없습니다: '+id,404);
  const variant=definition.variants.find(item=>item.id===variantId);
  if(id==='figma'&&variantId==='remote')throw new AppError('invalid_input','Figma 원격 서버에는 승인된 클라이언트만 연결할 수 있습니다. Figma 데스크톱 서버를 사용하세요.',422);
  if(!variant)throw new AppError('not_found','연결 방식을 찾을 수 없습니다: '+variantId,404);
  return {definition,variant};
 }
 /** Meet uses the existing account and write toggle, never server environment overrides or a custom command. */
 meetCalendarConnections(){
  return this.mcp.list().items.flatMap(server=>{
   const meta=this.#meta.servers[server.id];
   if(!server.enabled||server.transport!=='stdio'||!meta||!['gog/stdio','google-calendar/gog'].includes(meta.connector+'/'+meta.variant)||server.args[0]!=='mcp')return [];
   const selection=server.args.find(arg=>arg.startsWith('--allow-tool='))?.slice('--allow-tool='.length).split(',');
   if(!selection?.includes('calendar'))return [];
   const accountAt=server.args.indexOf('--account'),account=accountAt<0?undefined:server.args[accountAt+1];
   if(!account)return [];
   return [{account,writable:server.args.includes('--allow-write')&&!server.args.includes('--readonly')}];
  });
 }
 meetGog(){return this.#command('gog');}
 meetGogRun(file:string,args:string[],options:{timeoutMs:number}){return this.#run(file,args,options.timeoutMs);}

 /** gog accounts (gog auth list --json). */
 async #gogAccounts(gog:string):Promise<{accounts:McpConnectorAccount[]|null;error:string|null}>{
  const result=await this.#run(gog,['auth','list','--json','--no-input']);
  if(result.code!==0)return {accounts:null,error:short(result.stderr||result.error||'gog auth list 실패')};
  try{
   const parsed=z.object({accounts:z.array(z.object({email:z.string(),services:z.array(z.string()).optional(),auth:z.string().optional()}).passthrough()).nullable().optional()}).passthrough().parse(JSON.parse(result.stdout));
   return {accounts:(parsed.accounts??[]).map(item=>({email:item.email,services:item.services??[],auth:item.auth??null})),error:null};
  }catch{return {accounts:null,error:'gog auth list 출력 형식을 읽지 못했습니다.'};}
 }
 async #requirement(need:McpConnectorRequirement,variant:McpConnectorVariant,values:McpConnectorValues,found:{accounts:McpConnectorAccount[]|null}):Promise<McpConnectorRequirementResult>{
  const label=mcpConnectorRequirementLabels[need];
  const result=(ok:boolean,detail:string|null,help:string|null=null):McpConnectorRequirementResult=>({id:need,label,ok,detail,help:ok?null:help});
  if(need==='pipx'||need==='python'||need==='adc'){
   const ok=await this.#adsRequirement(need,values);
   return result(ok,ok?'확인 완료':mcpConnectorRequirementLabels[need]+'을(를) 확인할 수 없습니다.',need==='adc'?'ADC를 만들고 읽을 수 있는 절대 파일 경로를 넣으세요.':'Control 컴퓨터에 '+mcpConnectorRequirementLabels[need]+'을(를) 설치하세요.');
  }
  if(need==='figma-desktop'){
   try{
    const response=await (this.options.fetch??fetch)(variant.url!,{method:'POST',redirect:'error',signal:AbortSignal.timeout(3000),headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'AgentOS',version:'1'}}})});
    await response.body?.cancel();
    return result(response.ok,response.ok?'Figma 데스크톱 서버 응답 확인':`Figma 데스크톱 서버 HTTP ${response.status}`,'같은 컴퓨터의 Figma Dev Mode에서 데스크톱 MCP 서버를 켜세요.');
   }catch{return result(false,'Figma 데스크톱 서버에 접속할 수 없습니다.','같은 컴퓨터의 Figma Dev Mode에서 데스크톱 MCP 서버를 켜세요.');}
  }
  if(need==='gog'){
   const gog=await this.#command('gog');
   if(!gog)return result(false,'gog 명령을 찾지 못했습니다 (PATH, /opt/homebrew/bin, /usr/local/bin).','gog(Google Workspace CLI, github.com/steipete/gogcli)를 설치하세요.');
   const version=await this.#run(gog,['--version'],10_000);
   if(version.code!==0)return result(false,gog+' 실행 실패: '+short(version.stderr||version.error||''),'gog를 다시 설치하세요.');
   const mcp=await this.#run(gog,['mcp','--help'],10_000);
   if(mcp.code!==0)return result(false,gog+' '+short(version.stdout,40)+' — MCP 서버(gog mcp)가 없는 버전입니다.','gog를 최신 버전으로 업데이트하세요.');
   return result(true,gog+' '+short(version.stdout,40));
  }
  if(need==='gog-account'){
   const gog=await this.#command('gog');
   if(!gog)return result(false,'gog가 없어 확인하지 못했습니다.','gog를 설치한 뒤 터미널에서 gog auth add <이메일>로 로그인하세요.');
   const {accounts,error}=await this.#gogAccounts(gog);
   found.accounts=accounts;
   if(!accounts)return result(false,error,'터미널에서 gog auth list가 되는지 확인하세요.');
   if(!accounts.length)return result(false,'로그인한 계정이 없습니다.','터미널에서 gog auth add <이메일>로 Google 계정에 로그인하세요.');
   const account=text(values,'account');
   if(account&&!accounts.some(item=>item.email===account))return result(false,account+' 계정이 gog에 없습니다.','gog auth add '+account+'로 로그인하거나 목록의 계정을 고르세요.');
   return result(true,'계정 '+accounts.length+'개');
  }
  if(need==='gcloud'){
   const gcloud=await this.#command('gcloud');
   if(!gcloud)return result(false,'gcloud 명령을 찾지 못했습니다.','Google Cloud CLI를 설치하고(https://cloud.google.com/sdk/docs/install, Homebrew를 쓰면 brew install --cask google-cloud-sdk) 터미널에서 gcloud auth login으로 로그인하세요.');
   const version=await this.#run(gcloud,['--version'],20_000);
   if(version.code!==0)return result(false,gcloud+' 실행 실패: '+short(version.stderr||version.error||''),'gcloud를 다시 설치하세요.');
   return result(true,gcloud+' · '+short(version.stdout.split('\n')[0]??'',60));
  }
  if(need==='npx'){
   const npx=await this.#command('npx');
   return npx?result(true,npx):result(false,'npx를 찾지 못했습니다.','Node.js(npx 포함)를 설치하세요. AgentOS 설치본에는 들어 있습니다.');
  }
  if(need==='google-client')return this.#googleReady()?result(true,'설정됨'):result(false,'Google OAuth 클라이언트가 없습니다.','위의 “Google OAuth 클라이언트”에 Google Cloud 콘솔에서 만든 웹 애플리케이션 클라이언트 ID와 보안 비밀번호를 넣으세요.');
  if(need==='builtin'){
   const command=builtinMcpCommand('apple-home',{platform:this.#platform});
   return command?result(true,'macOS'):result(false,'이 운영체제에서는 쓸 수 없습니다.','macOS에서만 동작합니다.');
  }
  // endpoint: the address answers like an MCP server (401 means it wants a login or a token, which is expected).
  let url:string;
  try{url=afterglowMcpUrl(text(values,'url'));}catch(error){return result(false,error instanceof Error?error.message:String(error),'Afterglow 주소를 넣으세요.');}
  try{
   const response=await (this.options.fetch??fetch)(url,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},signal:AbortSignal.timeout(10_000),
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'agentos-connector-check',version:'1'}}})});
   await response.body?.cancel().catch(()=>undefined);
   if(response.status===404)return result(false,url+' → 404','Afterglow에서 MCP 서비스가 꺼져 있거나 주소가 틀렸습니다. Afterglow 관리자 설정에서 MCP 서비스(service_mcp_enabled)를 켜세요.');
   if(response.status===401||response.status===403)return result(true,url+' → '+response.status+' (인증 필요: 정상)');
   if(response.ok)return result(true,url+' → '+response.status);
   return result(false,url+' → HTTP '+response.status,'주소와 Afterglow 상태를 확인하세요.');
  }catch(error){return result(false,'연결 실패: '+(connectionFailure(error,url)?.message??'연결하지 못했습니다.'),'주소에 이 컴퓨터에서 접속할 수 있는지 확인하세요.');}
 }
 /** gog services a variant uses: fixed by the variant (Calendar) or chosen by the owner. */
 #gogServices(variant:McpConnectorVariant,values:McpConnectorValues):string[]{
  if(variant.services)return [...variant.services];
  const chosen=values.services;
  return Array.isArray(chosen)?chosen:[...gogServiceIds];
 }
 #gogValues(variant:McpConnectorVariant,values:McpConnectorValues){
  return {account:text(values,'account'),services:this.#gogServices(variant,values),allowWrite:!variant.services&&flag(values,'allowWrite'),allowGmailSend:!variant.services&&flag(values,'allowGmailSend')};
 }

 /** The form's check: every requirement (running the commands), gog accounts, and the tools gog would offer. */
 async check(id:string,body:unknown):Promise<McpConnectorCheck>{
  const input=McpConnectorCheckBody.parse(body);
  const {variant}=this.#find(id,input.variant);
  const found:{accounts:McpConnectorAccount[]|null}={accounts:null};
  const requirements:McpConnectorRequirementResult[]=[];
  for(const need of variant.requirements)requirements.push(await this.#requirement(need,variant,input.values,found));
  let preview:McpConnectorCheck['preview']=null;
  const gog=variant.requirements.includes('gog')&&requirements.every(item=>item.id!=='gog'||item.ok)?await this.#command('gog'):null;
  const values=this.#gogValues(variant,input.values);
  if(gog&&values.account){
   try{
    const args=[...gogMcpArgs(values),'--list-tools'];
    const listed=await this.#run(gog,args,20_000);
    if(listed.code!==0)preview={command:'gog '+args.join(' '),tools:[],error:short(listed.stderr||listed.error||'gog mcp --list-tools 실패')};
    else{
     const tools=z.object({tools:z.array(z.object({name:z.string(),service:z.string().optional(),risk:z.string().optional(),description:z.string().optional()}).passthrough())}).passthrough().parse(JSON.parse(listed.stdout)).tools;
     preview={command:'gog '+args.join(' '),tools:tools.slice(0,200).map(tool=>({name:tool.name,service:tool.service??null,risk:tool.risk??null,description:short(tool.description??'',300)})),error:null};
    }
   }catch(error){preview={command:'gog mcp',tools:[],error:error instanceof Error?short(error.message):String(error)};}
  }
  return {ok:requirements.every(item=>item.ok),requirements,accounts:found.accounts,preview};
 }

 #freeName(base:string){
  const taken=new Set(this.mcp.configured().map(server=>server.name));
  if(!taken.has(base))return base;
  for(let n=2;n<100;n++){const name=(base.slice(0,21)+'-'+n);if(!taken.has(name))return name;}
  throw new AppError('conflict','같은 이름의 MCP 서버가 너무 많습니다.',409);
 }
 /** The ordinary server input an entry makes (values checked; secrets only in the input, which goes to the private store). */
 async #input(definition:McpConnectorDefinition,variant:McpConnectorVariant,values:McpConnectorValues,name:string,enabled:boolean):Promise<McpServerInput>{
  const common={name,label:(definition.title+' · '+variant.title).slice(0,80),enabled,requireApproval:true};
  const secret=(key:string,label:string)=>{const value=text(values,key);if(!value)throw new AppError('invalid_input',label+'을(를) 입력하세요.',422);return value;};
  const npxServer=async(pkg:string,env:Record<string,string>,extraPath:string[]=[]):Promise<McpServerInput>=>{
   const npx=await this.#command('npx');
   if(!npx)throw new AppError('invalid_input','npx를 찾지 못했습니다. Node.js를 설치하세요.',422);
   // npx and the packages it starts are `#!/usr/bin/env node` scripts: the folder of this npx comes first on PATH.
   const path=[...new Set([dirname(npx),...extraPath,'/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin'])].join(':');
   return {...common,transport:'stdio',command:npx,args:['-y',pkg],env:[...Object.entries(env).map(([key,value])=>({name:key,value})),{name:'PATH',value:path}]};
  };
  if(definition.id==='colab'){
   const bearer=text(values,'accessToken'),project=text(values,'quotaProject');
   if(!colabBearer.safeParse(bearer).success||!colabQuotaProject.safeParse(project).success)
    throw new AppError('invalid_input','Colab 사용자 OAuth 액세스 토큰과 Google Cloud 할당량 프로젝트 ID를 확인하세요.',422);
   return {...common,transport:'http',url:colabMcpUrl,timeoutMs:120_000,headers:[
    {name:'authorization',value:'Bearer '+bearer},{name:'x-goog-user-project',value:project},
   ]};
  }
  if(variant.kind==='remote'&&variant.url){
   const url=new URL(variant.url);
   if(definition.id==='supabase'){
    const ref=text(values,'projectRef');
    if(!/^[a-z0-9]{20}$/.test(ref))throw new AppError('invalid_input','개발 프로젝트 참조 ID(영문 소문자와 숫자 20자)를 넣으세요.',422);
    url.searchParams.set('read_only','true');url.searchParams.set('project_ref',ref);
   }
   return {...common,transport:'http',url:definition.id==='supabase'?url.href:variant.url,oauth:variant.auth!=='none',headers:[]};
  }
  switch(definition.id+'/'+variant.id){
   case 'adsense/builtin':return {...common,transport:'http',url:adsenseApiUrl,oauth:true,headers:[]};
   case 'google-ads/stdio':{
    const project=text(values,'project'),loginId=text(values,'loginCustomerId');
    if(!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project))throw new AppError('invalid_input','Google Cloud 프로젝트 ID를 확인하세요.',422);
    if(loginId&&!/^\d{10}$/.test(loginId))throw new AppError('invalid_input','관리자 고객 ID는 하이픈 없는 숫자 10자리입니다.',422);
    for(const need of ['pipx','python','adc'] as const)if(!await this.#adsRequirement(need,values))throw new AppError('invalid_input',mcpConnectorRequirementLabels[need]+'을(를) 확인할 수 없습니다. 연결 준비를 확인하세요.',422);
    const pipx=(await this.#command('pipx'))!,python=(await this.#command('python3'))!;
    return {...common,transport:'stdio',command:pipx,args:['run','--python',python,'--spec',googleAdsPackage,'google-ads-mcp'],env:[
     {name:'GOOGLE_CLOUD_PROJECT',value:project},{name:'GOOGLE_APPLICATION_CREDENTIALS',value:this.#adcPath(values)!},
     {name:'GOOGLE_ADS_MCP_TOOLS_CONFIG',value:fileURLToPath(new URL('./mcp-builtin/google-ads-readonly.yaml',import.meta.url))},
     {name:'PATH',value:[...new Set([dirname(pipx),dirname(python),'/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin'])].join(delimiter)},
     ...loginId?[{name:'GOOGLE_ADS_LOGIN_CUSTOMER_ID',value:loginId}]:[],
    ]};
   }
   case 'notion/token':return npxServer('@notionhq/notion-mcp-server',{NOTION_TOKEN:secret('token','Notion 통합 토큰')});
   case 'google-cloud/gcloud':{
    const gcloud=await this.#command('gcloud');
    if(!gcloud)throw new AppError('invalid_input','gcloud 명령을 찾지 못했습니다. Google Cloud CLI를 먼저 설치하세요.',422);
    return npxServer('@google-cloud/gcloud-mcp',{},[dirname(gcloud)]);
   }
   case 'gog/stdio':case 'google-calendar/gog':{
    const gog=await this.#command('gog');
    if(!gog)throw new AppError('invalid_input','gog 명령을 찾지 못했습니다. gog를 먼저 설치하세요.',422);
    const chosen=this.#gogValues(variant,values);
    if(!chosen.account)throw new AppError('invalid_input','gog 계정을 고르세요.',422);
    const args=gogMcpArgs(chosen);
    const {accounts}=await this.#gogAccounts(gog);
    if(accounts&&!accounts.some(item=>item.email===chosen.account))throw new AppError('invalid_input',chosen.account+' 계정이 gog에 없습니다. 터미널에서 gog auth add '+chosen.account+'로 먼저 로그인하세요.',422);
    return {...common,transport:'stdio',command:gog,args,env:[]};
   }
   case 'afterglow/oauth':return {...common,transport:'http',url:afterglowMcpUrl(text(values,'url')),oauth:true,headers:[]};
   case 'afterglow/token':{
    const token=secret('token','개인 액세스 토큰');
    // The header value is "Bearer <token>": a reference (file:, env:, …) would be sent literally, so the token itself is needed.
    if(secretRefKind(token))throw new AppError('invalid_input','헤더 토큰에는 참조(file:·env: 등)를 쓸 수 없습니다. 토큰 값을 그대로 넣으세요.',422);
    return {...common,transport:'http',url:afterglowMcpUrl(text(values,'url')),oauth:false,headers:[{name:'Authorization',value:'Bearer '+token.replace(/^Bearer\s+/i,'')}]};
   }
   case 'apple-home/builtin':{
    const command=builtinMcpCommand('apple-home',{platform:this.#platform,...this.options.node?{node:this.options.node}:{}});
    if(!command)throw new AppError('invalid_input','Apple Home 내장 서버는 macOS에서만 쓸 수 있습니다.',422);
    return {...common,transport:'stdio',command:command.command,args:command.args,env:[]};
   }
  }
  throw new AppError('not_found','이 연결 방식은 아직 지원하지 않습니다.',404);
 }

 /** Creates the server of an entry (switched on, "승인 필요" by default) and remembers the entry. */
 async connect(id:string,body:unknown):Promise<McpConnectorConnected>{
  const input=McpConnectorConnectBody.parse(body);
  const {definition,variant}=this.#find(id,input.variant);
  if(variant.auth==='oauth-google'&&!this.#googleReady())throw new AppError('invalid_input','Google OAuth 클라이언트를 먼저 넣으세요 (커넥터 목록 위의 “Google OAuth 클라이언트”).',422);
  const name=input.name??this.#freeName(variant.defaultName);
  const server=await this.mcp.create(await this.#input(definition,variant,input.values,name,input.enabled));
  const scopes=variant.auth==='oauth-google'?mcpConnectorScopes(variant,input.values):undefined;
  this.#meta.servers[server.id]={connector:definition.id,variant:variant.id,...scopes?{scopes}:{},createdAt:new Date().toISOString()};
  this.#forgetRemoved();
  await this.#persist(metaKey,this.#meta);
  await this.options.audit?.('mcp_connector.connected',{connector:definition.id,variant:variant.id,serverId:server.id,name:server.name});
  return {server,login:server.transport!=='stdio'&&!!server.oauth};
 }
 /** Validate all selections before creating ordinary servers. OAuth is completed individually. */
 async connectWorkspace(body:unknown):Promise<{connections:McpConnectorConnected[]}>{
  const {products}=McpWorkspaceConnectBody.parse(body);
  if(new Set(products.map(item=>item.variant)).size!==products.length)throw new AppError('invalid_input','같은 제품을 두 번 고를 수 없습니다.',422);
  for(const product of products){const {variant}=this.#find('google-workspace',product.variant);if(product.allowWrite&&!variant.writeScopes)throw new AppError('invalid_input',variant.title+'에는 쓰기 도구가 없습니다.',422);}
  const connections:McpConnectorConnected[]=[];
  for(const {variant,allowWrite} of products)connections.push(await this.connect('google-workspace',{variant,values:{allowWrite}}));
  return {connections};
 }
 /** Entries of servers the owner removed meanwhile. */
 #forgetRemoved(){const ids=new Set(this.mcp.configured().map(server=>server.id));for(const id of Object.keys(this.#meta.servers))if(!ids.has(id))delete this.#meta.servers[id];}

 /** The connection test of a catalog server, then default policies from the tools' annotations (tools with a policy keep it). */
 async finish(serverId:string):Promise<McpConnectorFinish>{
  if(!this.#meta.servers[serverId]||!this.mcp.configured().some(server=>server.id===serverId))throw new AppError('not_found','커넥터로 만든 MCP 서버가 아닙니다.',404);
  const kind=this.#variantOf(serverId)?.definition.id;
  if(kind==='adsense'||kind==='google-workspace'){
   const server=this.mcp.configured().find(item=>item.id===serverId)!;
   if(this.mcp.oauth.status(server)?.state!=='logged-in')return {test:{ok:false,error:'먼저 Google 계정으로 로그인하세요.',server:null,tools:[],elapsedMs:0},applied:0};
  }
  const test=await this.mcp.test(serverId);
  if(!test.ok)return {test,applied:0};
  const policies:Record<string,McpToolPolicy>={};
  const cfg=this.mcp.configured().find(server=>server.id===serverId)!;
  for(const tool of this.mcp.cachedTools(serverId)??[]){
   const proposed=this.#variantOf(serverId)?.variant.manualApproval?'approval':connectorToolPolicy(tool.annotations);
   policies[tool.name]=mcpToolPolicy({...cfg,toolPolicies:{[tool.name]:proposed}},tool.name);
  }
  const applied=await this.mcp.addToolPolicies(serverId,policies);
  const stored=this.mcp.configured().find(server=>server.id===serverId)!;
  return {applied,test:{...test,tools:test.tools.map(tool=>Object.hasOwn(stored.toolPolicies,tool.name)?{...tool,policy:mcpToolPolicy(stored,tool.name),policySet:true,agentName:stored.toolPolicies[tool.name]==='block'?null:tool.agentName}:tool)}};
 }

 /** The owner's Google OAuth client (web application): the id, and the secret (kept when not sent again for the same id). */
 async setGoogleClient(body:unknown){
  const input=McpGoogleClientBody.parse(body);
  const secret=input.clientSecret??(this.#google?.clientId===input.clientId?this.#google.clientSecret:undefined);
  if(!secret)throw new AppError('invalid_input','클라이언트 보안 비밀번호를 입력하세요.',422);
  this.#google={clientId:input.clientId,clientSecret:secret,updatedAt:new Date().toISOString()};
  await this.#persist(googleKey,this.#google);
  await this.options.audit?.('mcp_connector.google_client_set',{});
  return (await this.list()).google;
 }
 async removeGoogleClient(){
  this.#google=null;
  await this.#persist(googleKey,null);
  await this.options.audit?.('mcp_connector.google_client_removed',{});
  return (await this.list()).google;
 }
 async close(){await this.#writes.catch(()=>undefined);}
}

const Id=z.object({id:z.string().max(40)});
const ServerId=z.object({id:z.uuid()});
/** Owner-only routes (agent-route-policy: 'deny'), like the rest of the MCP routes. */
export function registerMcpConnectorRoutes(app:FastifyInstance,{connectors,auth}:{connectors:McpConnectors;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=mcpOwnerGuard(auth);
 app.get('/api/mcp-connectors',async request=>{await owner(request);return connectors.list();});
 app.post('/api/mcp-connectors/:id/check',async request=>{await owner(request,true);return connectors.check(Id.parse(request.params).id,request.body??{});});
 app.post('/api/mcp-connectors/:id/connect',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await connectors.connect(Id.parse(request.params).id,request.body??{}));});
 app.post('/api/mcp-connectors/google-workspace/connect-products',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await connectors.connectWorkspace(request.body??{}));});
 app.post('/api/mcp-connectors/servers/:id/finish',async request=>{await owner(request,true);return connectors.finish(ServerId.parse(request.params).id);});
 app.put('/api/mcp-connectors/google-client',async request=>{await owner(request,true);return connectors.setGoogleClient(request.body);});
 app.delete('/api/mcp-connectors/google-client',async request=>{await owner(request,true);return connectors.removeGoogleClient();});
 app.addHook('preClose',async()=>{await connectors.close();});
}
