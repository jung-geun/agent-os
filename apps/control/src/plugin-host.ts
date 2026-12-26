import {lstat,readdir,readFile,realpath,stat} from 'node:fs/promises';
import {existsSync,readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {join,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {AppError,type Principal} from '@agent-os/contracts';
import {
 isFirstPartyPlugin,parsePluginManifest,pluginDataDir,pluginEnabled,pluginIdPattern,pluginLimits,pluginLoadBlocker,pluginRoutePath,pluginRoutePolicyRows,pluginRoutePrefix,
 pluginSettingKey,pluginSource,riskRank,
 type PluginListItem,type PluginListResponse,type PluginLoadContext,type PluginManifest,type PluginMethod,type PluginRisk,type PluginRole,type PluginRoutePolicy,type PluginRuntimeState
} from '@agent-os/contracts/plugin';
import {PrivateStore} from './config.ts';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {currentEdition,currentInstallMethod} from './edition.ts';
import type {NativeRunContext} from './native-requester.ts';
import {PluginRuntime,message,withTimeout,type PluginDefinition,type PluginLogger} from './plugin-context.ts';
import {PluginStateStore} from './plugin-state.ts';
import {PluginSettingsStore,pluginEnabledRow,pluginSettingRowsOf,type PluginSettingRow} from './plugin-settings.ts';
import {setPluginRoutePolicies,type PluginRoutePolicyRow} from './plugin-policy.ts';

export {definePlugin,PluginCapabilityError,PluginRouteError,PluginClosedError} from './plugin-context.ts';
export type {PluginContext,PluginDefinition,PluginRouter,PluginLogger,PluginToolFactory} from './plugin-context.ts';
export type {PluginSettingRow} from './plugin-settings.ts';
export type {PluginRoutePolicyRow} from './plugin-policy.ts';

/*
 * Entries of a packaged install are emitted JavaScript (scripts/build-js.ts) but plugin.json still names `./server.ts`: the entry is
 * mapped to its emitted twin when there is one. A plugin that exists only as TypeScript (a user plugin) needs the transpiler: tsx is
 * loaded then, once, and not before; a resolve hook keeps its imports of AgentOS' own `.ts` files on the emitted modules, so the plugin
 * shares plugin-host/auth/... with the running Control instead of loading second copies. A source checkout (this file is .ts) is untouched.
 */
const compiledHost=import.meta.url.endsWith('.js');
const twinOf=(path:string)=>path.replace(/\.ts$/,'.js').replace(/\.mts$/,'.mjs');
let transpiler:Promise<void>|null=null;
function loadTranspiler():Promise<void>{
 return transpiler??=(async()=>{
  const installRoot=fileURLToPath(new URL('../../../',import.meta.url)),{register}=await import('tsx/esm/api');
  register();
  registerHooks({resolve(specifier,context,next){
   const resolved=next(specifier,context);
   if(resolved.url.startsWith('file:')&&/\.m?ts$/.test(resolved.url)){
    const path=fileURLToPath(resolved.url),twin=twinOf(path);
    if(path.startsWith(installRoot)&&!path.includes(sep+'node_modules'+sep)&&twin!==path&&existsSync(twin))return {...resolved,url:pathToFileURL(twin).href};
   }
   return resolved;
  }});
 })();
}
/** The file to import for a plugin entry (see above). */
export async function pluginEntryFile(file:string):Promise<string>{
 if(!compiledHost||!/\.m?ts$/.test(file))return file;
 const twin=twinOf(file);
 if(await stat(twin).then(info=>info.isFile(),()=>false))return twin;
 await loadTranspiler();
 return file;
}


/*
 * First-party plugin host (docs/plugins.md §5.1, §6; work unit W2). In-process only: third-party worker processes (§5.6, JSON-RPC) are
 * Phase 6 — PluginWorkerTransport below only marks the seam.
 *
 *  load()      discover <root>/<id>/plugin.json → parsePluginManifest → first-party only, id = folder name, reserved paths, conflicts
 *              between plugins → pluginLoadBlocker (engines, install method, edition, dev) → fills the plugin route policy table.
 *  register()  before app.ready(): every declared route of every valid (also blocked/disabled) plugin is registered once in its own
 *              encapsulated scope (`/api/plugins/<id>` prefix; legacyRoutes at their exact paths) behind a gate, so turning a plugin
 *              on/off never needs a restart. A route that cannot be registered (duplicate, unclassified) fails only that plugin.
 *  start()     imports and activates the enabled plugins (each bounded by activateTimeoutMs; an exception or timeout = `failed`).
 *  setEnabled  persists plugins-state.json and activates/deactivates at once.
 *  close()     deactivate + onClose of every active plugin (registered on the app's onClose).
 */

export interface PluginHostOptions {
 /** Folder with `<id>/plugin.json` (default apps/control/src/plugins). Tests inject fixtures. */
 root?:string;
 /** `<home>/private`: holds plugins-state.json, plugin.<id>.settings.json and plugin.<id>.secret.* */
 privateStore:Pick<PrivateStore,'get'|'set'>;
 /** `<home>/plugin-data`: each plugin's own PrivateStore is `<dataRoot>/<id>`. */
 dataRoot:string;
 environment:PluginLoadContext;
 /** Shown by GET /api/plugins (§7.1); defaults to environment.devEnvironment without reasons. */
 devMode?:{active:boolean;reasons:string[]};
 auth?:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;
 logger?:PluginLogger;
 /** Core services by capability string (e.g. {docker: …}); a plugin gets one only when it declares that capability. */
 services?:Record<string,unknown>;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 /** Core tool names plugins may not reuse (I1 passes native-agent's builtin names). */
 reservedToolNames?:readonly string[];
 activateTimeoutMs?:number;
 closeTimeoutMs?:number;
}
/** Phase 6 seam: a third-party plugin runs in a worker and talks JSON-RPC (contracts rpcHostMethods/rpcPluginMethods). Not implemented in W2. */
export interface PluginWorkerTransport {request(method:string,params:Record<string,unknown>):Promise<unknown>;close():Promise<void>}

export const defaultPluginRoot=fileURLToPath(new URL('./plugins/',import.meta.url));
/** Reserved relative paths: they would shadow POST /api/plugins/:id/enable|disable (static segments win in Fastify's router). */
const reservedRoutePaths=new Set(['/enable','/disable']);
const silent:PluginLogger={info(){},warn(){},error(){}};

type RecordKind='ok'|'blocked'|'invalid';
interface PluginRecord {
 id:string;dir:string;manifest?:PluginManifest;kind:RecordKind;
 state:PluginRuntimeState;error:string|null;
 /** Permanent failure for this process (a route could not be registered). */
 broken?:string;
 definition?:PluginDefinition|null;
 runtime?:PluginRuntime;
 queue:Promise<unknown>;
}
const RouteError=z.object({statusCode:z.number().int(),code:z.string().optional(),message:z.string()}).passthrough();

/** The current machine's load context (W4 dev-mode.ts supplies devEnvironment at integration). */
export function currentPluginEnvironment(devEnvironment:boolean):PluginLoadContext{
 let version='0.0.0';
 try{const value=JSON.parse(readFileSync(new URL('../../../package.json',import.meta.url),'utf8')) as {version?:unknown};if(typeof value.version==='string')version=value.version;}catch{/* keep 0.0.0 */}
 const edition=currentEdition();
 return {agentosVersion:version,installMethod:edition==='os'?'os':currentInstallMethod(),edition,devEnvironment};
}

export class PluginHost {
 private records:PluginRecord[]=[];
 private loaded=false;
 private registered=false;
 private closed=false;
 private readonly state:PluginStateStore;
 private readonly settings:PluginSettingsStore;
 private readonly log:PluginLogger;
 readonly root:string;
 readonly devMode:{active:boolean;reasons:string[]};
 private readonly activateTimeoutMs:number;
 private readonly closeTimeoutMs:number;

 constructor(private readonly options:PluginHostOptions){
  this.root=options.root??defaultPluginRoot;
  this.state=new PluginStateStore(options.privateStore);
  this.settings=new PluginSettingsStore(options.privateStore);
  this.log=options.logger??silent;
  this.devMode=options.devMode??{active:options.environment.devEnvironment,reasons:[]};
  this.activateTimeoutMs=options.activateTimeoutMs??pluginLimits.activateTimeoutMs;
  this.closeTimeoutMs=options.closeTimeoutMs??5000;
 }

 /* ---------- discovery ---------- */

 async load():Promise<void>{
  if(this.loaded)throw new Error('PluginHost.load()는 한 번만 부를 수 있습니다.');
  this.loaded=true;
  await this.state.load();
  if(this.state.problem)this.log.warn({problem:this.state.problem},'플러그인 상태 파일 무시');
  this.records=await this.discover();
  this.checkConflicts();
  setPluginRoutePolicies(this.routePolicyRows());
  for(const record of this.records)if(record.error)this.log.warn({plugin:record.id,state:record.state,reason:record.error},'플러그인을 로드하지 않음');
 }

 private async discover():Promise<PluginRecord[]>{
  let entries;
  try{entries=await readdir(this.root,{withFileTypes:true});}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
  const out:PluginRecord[]=[];
  for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
   if(!entry.isDirectory()||entry.name.startsWith('.'))continue;// symlinked folders are not directories here
   if(!pluginIdPattern.test(entry.name)){this.log.warn({folder:entry.name},'플러그인 폴더 이름이 id 규칙에 맞지 않아 건너뜀');continue;}
   const dir=join(this.root,entry.name),file=join(dir,'plugin.json');
   const base:PluginRecord={id:entry.name,dir,kind:'invalid',state:'failed',error:null,queue:Promise.resolve()};
   let stat;try{stat=await lstat(file);}catch{continue;}// a helper folder without plugin.json is not a plugin
   if(!stat.isFile()){out.push({...base,error:'plugin.json이 일반 파일이 아닙니다(심볼릭 링크 불가).'});continue;}
   if(stat.size>pluginLimits.manifestBytes*4){out.push({...base,error:'plugin.json이 너무 큽니다.'});continue;}
   const parsed=parsePluginManifest(await readFile(file,'utf8'));
   if(!parsed.ok){out.push({...base,error:'매니페스트 오류: '+parsed.errors.join('; ')});continue;}
   const manifest=parsed.manifest;
   const problem=manifest.id!==entry.name?'매니페스트 id "'+manifest.id+'"가 폴더 이름과 다릅니다.'
    :!isFirstPartyPlugin(manifest)?'이 경로는 first-party(publisher "agentos") 플러그인만 로드합니다. third-party는 별도 설치 경로(Phase 6)로만 로드됩니다.'
    :manifest.routes.find(r=>reservedRoutePaths.has(r.path))?'라우트 경로 '+manifest.routes.find(r=>reservedRoutePaths.has(r.path))!.path+'는 켜기/끄기 API용으로 예약되어 있습니다.'
    :null;
   if(problem){out.push({...base,manifest,error:problem});continue;}
   const blocker=pluginLoadBlocker(manifest,this.options.environment);
   out.push(blocker?{...base,manifest,kind:'blocked',state:'blocked',error:blocker}:{...base,manifest,kind:'ok',state:'inactive'});
  }
  return out;
 }

 /** Tool names, legacy routes and legacy setting keys must be unique across plugins (and tools must not reuse core names). */
 private checkConflicts(){
  const tools=new Map<string,string>((this.options.reservedToolNames??[]).map(name=>[name,'코어']));
  const routes=new Map<string,string>(),keys=new Map<string,string>();
  for(const record of this.records){
   const m=record.manifest;if(!m||record.kind==='invalid')continue;
   const clash=m.tools.find(t=>tools.has(t.name))?.name;
   const routeClash=m.legacyRoutes.find(r=>routes.has(r.method+' '+r.path));
   const keyClash=m.legacy.settingKeys.find(k=>keys.has(k));
   const problem=clash?'도구 이름 '+clash+'이(가) '+tools.get(clash)+'와(과) 겹칩니다.'
    :routeClash?'legacy 라우트 '+routeClash.method+' '+routeClash.path+'이(가) 플러그인 '+routes.get(routeClash.method+' '+routeClash.path)+'와(과) 겹칩니다.'
    :keyClash?'legacy 설정 키 '+keyClash+'이(가) 플러그인 '+keys.get(keyClash)+'와(과) 겹칩니다.':null;
   if(problem){record.kind='invalid';record.state='failed';record.error=problem;continue;}
   for(const t of m.tools)tools.set(t.name,'플러그인 '+m.id);
   for(const r of m.legacyRoutes)routes.set(r.method+' '+r.path,m.id);
   for(const k of m.legacy.settingKeys)keys.set(k,m.id);
  }
 }

 /** Rows for agent-route-policy (plugin-policy.ts holds the active copy): every route that register() adds. */
 routePolicyRows():PluginRoutePolicyRow[]{
  return this.records.filter(r=>r.manifest&&r.kind!=='invalid').flatMap(r=>pluginRoutePolicyRows(r.manifest!).map(row=>({pluginId:r.id,...row})));
 }

 /* ---------- routes and gate ---------- */

 register(app:FastifyInstance):void{
  if(!this.loaded)throw new Error('PluginHost.register()는 load() 다음에 불러야 합니다.');
  if(this.registered)throw new Error('PluginHost.register()는 한 번만 부를 수 있습니다.');
  this.registered=true;
  for(const record of this.records){
   const m=record.manifest;if(!m||record.kind==='invalid')continue;
   if(m.routes.length)void app.register(async scope=>{this.installScope(scope,record,false);},{prefix:pluginRoutePrefix(m.id)});
   if(m.legacyRoutes.length)void app.register(async scope=>{this.installScope(scope,record,true);});
  }
  app.addHook('onClose',async()=>{await this.close();});
 }

 private installScope(scope:FastifyInstance,record:PluginRecord,legacy:boolean){
  const m=record.manifest!;
  scope.setErrorHandler((error,request,reply)=>this.handleError(record,error,request,reply));
  for(const route of legacy?m.legacyRoutes:m.routes){
   const path=legacy?route.path:pluginRoutePath(m.id,route.path),policy=route.agent;
   try{
    scope.route({
     method:route.method,url:route.path,
     ...!legacy&&route.path==='/'?{prefixTrailingSlash:'no-slash' as const}:{},
     ...route.bodyLimit!==undefined?{bodyLimit:route.bodyLimit}:{},
     onRequest:async(_request,reply)=>{const closed=this.gate(record);if(closed){reply.code(closed.status).header('cache-control','no-store').send({error:{code:closed.code,message:closed.message,retryable:closed.status===503}});return reply;}},
     handler:async(request,reply)=>this.dispatch(record,route.method,path,policy,request,reply)
    });
   }catch(error){
    const reason='라우트를 등록하지 못했습니다('+route.method+' '+path+'): '+message(error);
    record.broken??=reason;
    void this.serial(record,()=>this.fail(record,reason));
   }
  }
 }

 /** null = open; otherwise the closed answer (404 off/unavailable, 503 failed/starting). */
 private gate(record:PluginRecord):{status:number;code:string;message:string}|null{
  if(!this.isEnabled(record))return {status:404,code:'plugin_disabled',message:'플러그인이 꺼져 있습니다: '+record.id};
  if(record.state==='blocked')return {status:404,code:'plugin_unavailable',message:'이 환경에서는 쓸 수 없는 플러그인입니다: '+(record.error??record.id)};
  if(record.state==='failed')return {status:503,code:'plugin_failed',message:'플러그인을 시작하지 못했습니다: '+(record.error??record.id)};
  if(record.state!=='active')return {status:503,code:'plugin_starting',message:'플러그인이 아직 시작되지 않았습니다: '+record.id};
  return null;
 }

 private async dispatch(record:PluginRecord,method:PluginMethod,path:string,policy:PluginRoutePolicy,request:FastifyRequest,reply:FastifyReply){
  const binding=record.state==='active'?record.runtime?.binding(method,path):undefined;
  if(!binding)throw new AppError('plugin_route_unavailable','플러그인이 이 라우트를 아직 제공하지 않습니다: '+method+' '+path,501);
  await this.owner(request,policy,method!=='GET');
  reply.header('cache-control','no-store');
  return binding.handler(request,reply);
 }

 /** Every plugin route is owner-only (CSRF for mutations); agent credentials and delegated projections only where the manifest lets agents in. */
 private async owner(request:FastifyRequest,policy:PluginRoutePolicy,mutation:boolean):Promise<Principal>{
  const auth=this.options.auth;
  if(!auth)throw new AppError('forbidden','플러그인 라우트에는 소유자 인증이 필요합니다.',403);
  if(policy==='deny'&&currentAgentAuthority())throw new AppError('forbidden','에이전트 자격으로는 이 플러그인 라우트를 쓸 수 없습니다.',403);
  const headers=requestHeaders(request);
  const principal=await(mutation?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
  if(principal.kind!=='owner')throw new AppError('forbidden','소유자만 쓸 수 있습니다.',403);
  if(principal.delegated&&policy==='deny')throw new AppError('forbidden','위임된 소유자 권한으로는 이 플러그인 라우트를 쓸 수 없습니다.',403);
  return principal;
 }

 private handleError(record:PluginRecord,error:unknown,request:FastifyRequest,reply:FastifyReply){
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message,retryable:error.retryable,details:error.details}});
  if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input',message:'Request validation failed',retryable:false,details:error.issues}});
  const routeError=RouteError.safeParse(error);
  if(routeError.success&&routeError.data.code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:{code:'payload_too_large',message:'Request body exceeds this route limit',retryable:false}});
  if(routeError.success&&routeError.data.statusCode>=400&&routeError.data.statusCode<500)return reply.code(routeError.data.statusCode).send({error:{code:'invalid_input',message:routeError.data.message.slice(0,300),retryable:false}});
  this.log.error({plugin:record.id,method:request.method,url:request.url.split('?')[0],errorName:error instanceof Error?error.name:'UnknownError',error:message(error)},'플러그인 라우트 오류');
  return reply.code(500).send({error:{code:'plugin_error',message:'플러그인 '+record.id+'에서 오류가 발생했습니다.',retryable:false}});
 }

 /* ---------- lifecycle ---------- */

 private isEnabled(record:PluginRecord):boolean{return record.manifest?pluginEnabled(record.manifest,this.state.entry(record.id),this.devMode.active):false;}
 private serial<T>(record:PluginRecord,task:()=>Promise<T>):Promise<T>{const run=record.queue.then(task);record.queue=run.catch(()=>undefined);return run;}

 /** Imports and activates every enabled plugin (one by one, each bounded). Call once after register(). */
 async start():Promise<void>{
  if(!this.loaded)throw new Error('PluginHost.start()는 load() 다음에 불러야 합니다.');
  for(const record of this.records)if(record.kind==='ok'&&this.isEnabled(record))await this.serial(record,()=>this.activate(record));
 }

 private async importEntry(record:PluginRecord):Promise<PluginDefinition|null>{
  const entry=record.manifest!.server?.entry;if(!entry)return null;
  const base=await realpath(record.dir),file=await realpath(join(record.dir,entry));
  if(!file.startsWith(base+sep))throw new Error('server.entry가 플러그인 폴더 밖을 가리킵니다.');
  const module=await withTimeout(import(pathToFileURL(await pluginEntryFile(file)).href) as Promise<{default?:unknown}>,this.activateTimeoutMs,'진입점을 '+this.activateTimeoutMs+'ms 안에 불러오지 못했습니다.');
  const value=module.default as Record<string,unknown>|undefined;
  if(!value||typeof value!=='object'||(value.activate!==undefined&&typeof value.activate!=='function')||(value.deactivate!==undefined&&typeof value.deactivate!=='function'))
   throw new Error('진입점의 기본 내보내기가 definePlugin({activate, deactivate})가 아닙니다.');
  return value as PluginDefinition;
 }

 private runtimeFor(record:PluginRecord):PluginRuntime{
  const m=record.manifest!,log=this.childLog(m.id);
  const dataDir=join(this.options.dataRoot,m.id);
  let data:PrivateStore|undefined;
  const policyOf=(path:string)=>[...m.routes.map(r=>({method:r.method,path:pluginRoutePath(m.id,r.path),agent:r.agent})),...m.legacyRoutes.map(r=>({method:r.method,path:r.path,agent:r.agent}))].find(r=>r.path===path)?.agent??'deny';
  return new PluginRuntime({
   manifest:m,log,dataDir,
   dataStore:()=>(data??=new PrivateStore(dataDir)),
   secretStore:this.options.privateStore,
   readSetting:key=>this.settings.read(m,key),
   owner:(request,path,options)=>this.owner(request,policyOf(path),options?.mutation===true),
   services:Object.freeze({...this.options.services}),
   ...this.options.audit?{audit:this.options.audit}:{}
  });
 }
 private childLog(id:string):PluginLogger{
  const log=this.log;
  return {info:(data,text)=>log.info({plugin:id,...data},text),warn:(data,text)=>log.warn({plugin:id,...data},text),error:(data,text)=>log.error({plugin:id,...data},text)};
 }

 private async activate(record:PluginRecord):Promise<void>{
  if(this.closed||record.kind!=='ok'||record.state==='active')return;
  if(record.broken){record.state='failed';record.error=record.broken;return;}
  let runtime:PluginRuntime|undefined;
  try{
   // an entry that failed to import is imported again on the next enable (record.definition stays undefined)
   const definition=record.definition!==undefined?record.definition:await this.importEntry(record);
   record.definition=definition;
   runtime=this.runtimeFor(record);
   const context=runtime.context;
   if(definition?.activate)await withTimeout(Promise.resolve().then(()=>definition.activate!(context)),this.activateTimeoutMs,'activate가 '+this.activateTimeoutMs+'ms 안에 끝나지 않았습니다.');
   if(record.broken)throw new Error(record.broken);
   record.runtime=runtime;record.state='active';record.error=null;
   this.log.info({plugin:record.id},'플러그인 활성화');
  }catch(error){
   await runtime?.close(this.closeTimeoutMs);
   record.runtime=undefined;record.state='failed';record.error=message(error);
   this.log.error({plugin:record.id,error:record.error},'플러그인 활성화 실패');
  }
 }

 private async deactivate(record:PluginRecord,reason:'disabled'|'close'):Promise<void>{
  const runtime=record.runtime;
  record.runtime=undefined;
  if(record.kind==='ok'&&!record.broken){record.state='inactive';record.error=null;}
  if(!runtime)return;
  const definition=record.definition;
  if(definition?.deactivate){
   try{await withTimeout(Promise.resolve().then(()=>definition.deactivate!(runtime.context)),this.closeTimeoutMs,'deactivate가 '+this.closeTimeoutMs+'ms 안에 끝나지 않았습니다.');}
   catch(error){this.log.error({plugin:record.id,error:message(error)},'플러그인 비활성화 오류');}
  }
  await runtime.close(this.closeTimeoutMs);
  this.log.info({plugin:record.id,reason},'플러그인 비활성화');
 }

 private async fail(record:PluginRecord,reason:string):Promise<void>{
  const runtime=record.runtime;record.runtime=undefined;
  record.state='failed';record.error=reason;
  this.log.error({plugin:record.id,error:reason},'플러그인 실패');
  await runtime?.close(this.closeTimeoutMs);
 }

 /** Owner action (routes, settings row `plugins.<id>.enabled`): persists the choice, then activates or deactivates at once. */
 async setEnabled(id:string,enabled:boolean,changedBy:string):Promise<PluginListItem>{
  if(this.closed)throw new AppError('unavailable','Control이 종료 중입니다.',503);
  const record=this.records.find(r=>r.id===id);
  if(!record)throw new AppError('plugin_not_found','플러그인을 찾을 수 없습니다: '+id,404);
  const m=record.manifest;
  if(!m||record.kind==='invalid')throw new AppError('plugin_invalid','올바르지 않은 플러그인은 켜거나 끌 수 없습니다: '+(record.error??id),409);
  if(m.dev&&!this.devMode.active)throw new AppError('plugin_dev_only','개발 환경에서만 켜고 끌 수 있는 플러그인입니다: '+id,409);
  if(enabled&&record.kind==='blocked')throw new AppError('plugin_blocked','이 환경에서는 켤 수 없는 플러그인입니다: '+(record.error??id),409);
  await this.serial(record,async()=>{
   await this.state.setEnabled(m,enabled,changedBy);
   if(enabled)await this.activate(record);else await this.deactivate(record,'disabled');
  });
  return this.item(record);
 }

 async close():Promise<void>{
  if(this.closed)return;
  this.closed=true;
  await Promise.all(this.records.map(record=>this.serial(record,()=>this.deactivate(record,'close')).catch(()=>undefined)));
 }

 /* ---------- owner list ---------- */

 private item(record:PluginRecord):PluginListItem{
  const m=record.manifest;
  const error=record.error?record.error.slice(0,500):null;
  if(!m)return {id:record.id,name:record.id,version:'invalid',source:'first-party',enabled:false,state:record.state,error,dev:false,apps:[],controlPanel:[],settingsKeys:[],capabilities:[]};
  const legacy=new Set(m.legacy.settingKeys);
  return {
   id:m.id,name:m.name,version:m.version,source:pluginSource(m),...m.description?{description:m.description}:{},
   enabled:this.isEnabled(record),state:record.state,error,dev:m.dev,apps:m.apps,controlPanel:m.controlPanel,
   settingsKeys:m.settings.map(s=>legacy.has(s.key)?s.key:pluginSettingKey(m.id,s.key)),capabilities:[...m.capabilities],dataDir:pluginDataDir(m.id)
  };
 }
 get(id:string):PluginListItem|undefined{const record=this.records.find(r=>r.id===id);return record?this.item(record):undefined;}
 list():PluginListResponse{return {items:this.records.map(record=>this.item(record)),devMode:{active:this.devMode.active,reasons:this.devMode.reasons.slice(0,10)}};}

 /* ---------- agent tools, guides and settings rows (collected here; wiring is I1) ---------- */

 /**
  * Tools of the active plugins for one run: only names the manifest declares, only for the declared roles, only up to `maxRisk`, never
  * the owner-disabled ones. A throwing factory is skipped; a call after the plugin turned off fails instead of running.
  * I1: native-agent `runTools` chain → `...pluginHost.toolsFor(run,{disabled:disabledTools()})`.
  */
 toolsFor(run:NativeRunContext,options:{maxRisk?:PluginRisk;disabled?:ReadonlySet<string>}={}):AgentTool[]{
  const out:AgentTool[]=[],seen=new Set<string>();
  for(const record of this.records){
   const runtime=record.runtime;if(record.state!=='active'||!runtime)continue;
   const declared=new Map(record.manifest!.tools.map(t=>[t.name,t]));
   for(const factory of runtime.toolFactories){
    let tools:AgentTool[];
    try{tools=factory(run);}catch(error){this.log.error({plugin:record.id,error:message(error)},'플러그인 도구 생성 실패');continue;}
    for(const tool of Array.isArray(tools)?tools:[]){
     const decl=declared.get(tool?.name);
     if(!decl){this.log.warn({plugin:record.id,tool:tool?.name},'선언하지 않은 플러그인 도구를 뺌');continue;}
     if(!decl.roles.includes(run.role)||seen.has(tool.name)||options.disabled?.has(tool.name))continue;
     if(options.maxRisk&&riskRank(decl.risk)>riskRank(options.maxRisk))continue;
     seen.add(tool.name);
     const execute=tool.execute.bind(tool);
     out.push({...tool,execute:(async(...args:Parameters<typeof execute>)=>{
      if(record.runtime!==runtime||record.state!=='active')throw new Error('플러그인 '+record.id+'이(가) 꺼져 있어 도구를 쓸 수 없습니다.');
      return execute(...args);
     }) as typeof tool.execute});
    }
   }
  }
  return out;
 }
 /** Declared risk of every plugin tool name (valid plugins, also ones that are off): the run policy classifies them (run-policy.ts). */
 toolRisks():Map<string,PluginRisk>{
  const out=new Map<string,PluginRisk>();
  for(const record of this.records)if(record.manifest&&record.kind!=='invalid')for(const tool of record.manifest.tools)if(!out.has(tool.name))out.set(tool.name,tool.risk);
  return out;
 }
 /** Extra system prompt sentences of the active plugins for a role (I1: native-agent system prompt). */
 guidesFor(role:PluginRole):string[]{return this.records.flatMap(record=>record.state==='active'&&record.runtime?record.runtime.guideTexts(role):[]);}
 /**
  * Catalog rows (I1: agentos-settings.ts maps them onto Setting rows): `plugins.<id>.enabled` for every valid plugin (dev plugins only in
  * dev mode), plus the declared settings of the active ones (`plugins.<id>.<key>`, legacy keys unchanged).
  */
 settingRows():PluginSettingRow[]{
  const rows:PluginSettingRow[]=[];
  for(const record of this.records){
   const m=record.manifest;if(!m||record.kind==='invalid'||(m.dev&&!this.devMode.active))continue;
   rows.push(pluginEnabledRow(m,{read:async()=>this.isEnabled(record),write:async(enabled,changedBy)=>{await this.setEnabled(m.id,enabled,changedBy);}}));
   if(record.state==='active')rows.push(...pluginSettingRowsOf(m,this.settings,(key,value)=>record.runtime?.notify(key,value)));
  }
  return rows;
 }
}
