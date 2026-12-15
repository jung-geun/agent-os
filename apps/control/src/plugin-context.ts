import type {FastifyReply,FastifyRequest} from 'fastify';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {AppError,type Principal} from '@agent-os/contracts';
import {parseCapability,pluginLimits,pluginRoutePath,type CapabilityName,type PluginManifest,type PluginMethod,type PluginRole} from '@agent-os/contracts/plugin';
import type {PrivateStore} from './config.ts';
import type {NativeRunContext} from './native-requester.ts';

/*
 * What a first-party server entry gets (docs/plugins.md §5.1 PluginContext, §6 capabilities; work unit W2). Every part that needs a
 * capability is a getter that throws PluginCapabilityError when the manifest does not declare it, so an undeclared use fails loudly at the
 * call (and, inside activate, turns the plugin into `failed`). A context belongs to one activation: after deactivate/failure it is closed
 * and every call throws, so a late or leaked callback cannot register routes, tools or timers again.
 */

export class PluginCapabilityError extends Error {
 readonly code='plugin_capability_denied';
 constructor(readonly pluginId:string,readonly capability:string,what:string){super('플러그인 '+pluginId+'은(는) "'+capability+'" 권한을 선언하지 않아 '+what+'을(를) 쓸 수 없습니다.');this.name='PluginCapabilityError';}
}
export class PluginRouteError extends Error {
 readonly code='plugin_route_undeclared';
 constructor(readonly pluginId:string,method:string,path:string){super('플러그인 '+pluginId+'이(가) plugin.json에 선언하지 않은 라우트를 등록하려 했습니다: '+method+' '+path);this.name='PluginRouteError';}
}
export class PluginClosedError extends Error {
 constructor(pluginId:string){super('플러그인 '+pluginId+'의 컨텍스트는 이미 닫혔습니다(비활성화 또는 실패 후 호출).');this.name='PluginClosedError';}
}

export interface PluginLogger {info(data:object,message:string):void;warn(data:object,message:string):void;error(data:object,message:string):void}
export type PluginRouteHandler=(request:FastifyRequest,reply:FastifyReply)=>unknown;
export interface PluginRouteOptions {bodyLimit?:number}
/** Route table of the plugin: only routes declared in plugin.json (relative paths for `routes`, exact `/api/...` paths for `legacyRoutes`). */
export interface PluginRouter {
 get(path:string,handler:PluginRouteHandler):void;get(path:string,options:PluginRouteOptions,handler:PluginRouteHandler):void;
 post(path:string,handler:PluginRouteHandler):void;post(path:string,options:PluginRouteOptions,handler:PluginRouteHandler):void;
 put(path:string,handler:PluginRouteHandler):void;put(path:string,options:PluginRouteOptions,handler:PluginRouteHandler):void;
 patch(path:string,handler:PluginRouteHandler):void;patch(path:string,options:PluginRouteOptions,handler:PluginRouteHandler):void;
 delete(path:string,handler:PluginRouteHandler):void;delete(path:string,options:PluginRouteOptions,handler:PluginRouteHandler):void;
 route(definition:{method:PluginMethod;url:string;handler:PluginRouteHandler}&PluginRouteOptions):void;
}
export interface PluginKeyValueStore {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
export interface PluginSecrets {get(key:string):Promise<string|undefined>;set(key:string,value:string):Promise<void>;has(key:string):Promise<boolean>}
export interface PluginSettingsApi {read(key:string):Promise<unknown>;onChange(key:string,listener:(value:unknown)=>void):void}
export type PluginToolFactory=(run:NativeRunContext)=>AgentTool[];
export interface PluginAgentApi {
 /** Tools whose names plugin.json declares; collected by the host (PluginHost.toolsFor) — wiring into native-agent is the I1 step. */
 addTools(factory:PluginToolFactory):void;
 /** System prompt sentence for a role (at most 1 KB). */
 addGuide(guide:(role:PluginRole)=>string):void;
}
export interface PluginTimers {every(ms:number,task:()=>Promise<void>|void):()=>void}

export interface PluginContext {
 readonly id:string;readonly manifest:PluginManifest;readonly version:string;
 readonly log:PluginLogger;
 /** The declared capability strings. */
 readonly capabilities:readonly string[];
 /** True when a capability (exact string like `net.outbound:x.example`, or its name like `net.outbound`) is declared. */
 has(capability:string):boolean;
 /** capability `routes`. */
 readonly routes:PluginRouter;
 /** capability `routes`: owner of the request (agent credentials and delegated projections are refused unless the route lets agents in). */
 owner(request:FastifyRequest,options?:{mutation?:boolean}):Promise<Principal>;
 /** capability `fs.data`: PrivateStore of its own (`<home>/plugin-data/<id>`, files 0600, flat names [a-z0-9_.-]). */
 readonly store:PluginKeyValueStore;
 /** capability `fs.data`: `<home>/plugin-data/<id>`. */
 readonly dataDir:string;
 /** capability `settings.own`: its own declared settings only. */
 readonly settings:PluginSettingsApi;
 /** capability `secrets.own`: its own declared secrets only. */
 readonly secrets:PluginSecrets;
 /** capability `agent.tools`. */
 readonly agent:PluginAgentApi;
 /** A core service the host hands out for a declared capability (e.g. `docker`, `restart`); throws when undeclared or not provided. */
 service<T=unknown>(capability:string):T;
 audit(type:string,payload?:Record<string,unknown>):Promise<void>;
 readonly timers:PluginTimers;
 onClose(task:()=>Promise<void>|void):void;
}
export interface PluginDefinition {activate?(ctx:PluginContext):void|Promise<void>;deactivate?(ctx:PluginContext):void|Promise<void>}
/** Default export of `apps/control/src/plugins/<id>/server.ts`. */
export function definePlugin(definition:PluginDefinition):PluginDefinition{return definition;}

/* ---------- runtime of one activation (host side) ---------- */

export interface PluginRouteBinding {method:PluginMethod;path:string;handler:PluginRouteHandler}
export interface PluginRuntimeDeps {
 manifest:PluginManifest;
 log:PluginLogger;
 dataDir:string;
 dataStore:()=>Pick<PrivateStore,'get'|'set'>;
 secretStore:Pick<PrivateStore,'get'|'set'>;
 readSetting(key:string):Promise<unknown>;
 owner(request:FastifyRequest,path:string,options?:{mutation?:boolean}):Promise<Principal>;
 services:Readonly<Record<string,unknown>>;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
}
/** PrivateStore name of a declared secret: `plugin.<id>.secret.<key>`, upper-case letters escaped as `_x` (PrivateStore names are lower-case). */
export function pluginSecretStoreName(id:string,key:string):string{return 'plugin.'+id+'.secret.'+key.replace(/[A-Z]/g,c=>'_'+c.toLowerCase());}

const httpMethods:Record<'get'|'post'|'put'|'patch'|'delete',PluginMethod>={get:'GET',post:'POST',put:'PUT',patch:'PATCH',delete:'DELETE'};
const routeKey=(method:string,path:string)=>method+' '+path;

export class PluginRuntime {
 readonly handlers=new Map<string,PluginRouteBinding>();
 readonly toolFactories:PluginToolFactory[]=[];
 readonly guides:((role:PluginRole)=>string)[]=[];
 private readonly listeners=new Map<string,Set<(value:unknown)=>void>>();
 private readonly closers:(()=>Promise<void>|void)[]=[];
 private readonly timers=new Set<ReturnType<typeof setInterval>>();
 private closedFlag=false;
 readonly context:PluginContext;
 private readonly declared:Map<string,{method:PluginMethod;path:string;bodyLimit?:number}>;
 private readonly caps:readonly ReturnType<typeof parseCapability>[];

 constructor(private readonly deps:PluginRuntimeDeps){
  const m=deps.manifest;
  this.caps=m.capabilities.map(parseCapability);
  this.declared=new Map([
   ...m.routes.map(r=>[routeKey(r.method,r.path),{method:r.method,path:pluginRoutePath(m.id,r.path),...r.bodyLimit!==undefined?{bodyLimit:r.bodyLimit}:{}}] as const),
   ...m.legacyRoutes.map(r=>[routeKey(r.method,r.path),{method:r.method,path:r.path,...r.bodyLimit!==undefined?{bodyLimit:r.bodyLimit}:{}}] as const)
  ]);
  this.context=this.buildContext();
 }
 get closed(){return this.closedFlag;}
 has(capability:string):boolean{return this.deps.manifest.capabilities.includes(capability)||this.caps.some(c=>c?.name===capability);}
 private live(){if(this.closedFlag)throw new PluginClosedError(this.deps.manifest.id);}
 private need(capability:CapabilityName,what:string){this.live();if(!this.has(capability))throw new PluginCapabilityError(this.deps.manifest.id,capability,what);}

 /** Absolute route path → binding; used by the host's dispatcher. */
 binding(method:string,absolutePath:string):PluginRouteBinding|undefined{return this.handlers.get(routeKey(method,absolutePath));}
 notify(key:string,value:unknown){for(const listener of this.listeners.get(key)??[]){try{listener(value);}catch(error){this.deps.log.error({key,error:message(error)},'플러그인 설정 변경 처리 실패');}}}

 private addRoute(method:PluginMethod,path:string,options:PluginRouteOptions,handler:PluginRouteHandler){
  this.need('routes','라우트');
  const id=this.deps.manifest.id;
  if(typeof handler!=='function')throw new TypeError('라우트 핸들러가 함수가 아닙니다: '+method+' '+path);
  const declared=this.declared.get(routeKey(method,path));
  if(!declared)throw new PluginRouteError(id,method,path);
  if(options.bodyLimit!==undefined&&options.bodyLimit>(declared.bodyLimit??1024*1024))throw new PluginRouteError(id,method,path+' (bodyLimit '+options.bodyLimit+'이 선언값보다 큼)');
  if(this.handlers.has(routeKey(method,declared.path)))throw new Error('같은 라우트를 두 번 등록했습니다: '+method+' '+path);
  this.handlers.set(routeKey(method,declared.path),{method,path:declared.path,handler});
 }

 private buildContext():PluginContext{
  const runtime=this,deps=this.deps,m=deps.manifest;
  const verb=(method:PluginMethod)=>(path:string,a:PluginRouteOptions|PluginRouteHandler,b?:PluginRouteHandler)=>{
   if(typeof a==='function')runtime.addRoute(method,path,{},a);else runtime.addRoute(method,path,a??{},b as PluginRouteHandler);
  };
  const router={
   ...Object.fromEntries(Object.entries(httpMethods).map(([name,method])=>[name,verb(method)])),
   route:(definition:{method:PluginMethod;url:string;handler:PluginRouteHandler}&PluginRouteOptions)=>runtime.addRoute(definition.method,definition.url,{...definition.bodyLimit!==undefined?{bodyLimit:definition.bodyLimit}:{}},definition.handler)
  } as unknown as PluginRouter;
  const store:PluginKeyValueStore={get:name=>{runtime.live();return deps.dataStore().get(name);},set:async(name,value)=>{runtime.live();await deps.dataStore().set(name,value);}};
  const secretKey=(key:string)=>{runtime.live();if(!m.secrets.some(s=>s.key===key))throw new AppError('invalid_input','플러그인 '+m.id+'에 선언되지 않은 비밀입니다: '+key,422);return pluginSecretStoreName(m.id,key);};
  const secrets:PluginSecrets={get:async key=>deps.secretStore.get(secretKey(key)),set:async(key,value)=>{await deps.secretStore.set(secretKey(key),value);},has:async key=>(await deps.secretStore.get(secretKey(key)))!==undefined};
  const settings:PluginSettingsApi={
   read:key=>{runtime.live();return deps.readSetting(key);},
   onChange:(key,listener)=>{runtime.live();if(!m.settings.some(s=>s.key===key))throw new AppError('invalid_input','플러그인 '+m.id+'에 선언되지 않은 설정입니다: '+key,422);const set=runtime.listeners.get(key)??new Set();set.add(listener);runtime.listeners.set(key,set);}
  };
  const agent:PluginAgentApi={
   addTools:factory=>{runtime.live();if(typeof factory!=='function')throw new TypeError('addTools에는 함수를 넘겨야 합니다.');runtime.toolFactories.push(factory);},
   addGuide:guide=>{runtime.live();if(typeof guide!=='function')throw new TypeError('addGuide에는 함수를 넘겨야 합니다.');runtime.guides.push(guide);}
  };
  const timers:PluginTimers={every:(ms,task)=>{
   runtime.live();if(!Number.isFinite(ms)||ms<10)throw new RangeError('타이머 간격은 10ms 이상이어야 합니다.');
   let running=false;
   const timer=setInterval(()=>{if(running||runtime.closedFlag)return;running=true;void Promise.resolve().then(task).catch(error=>deps.log.error({error:message(error)},'플러그인 타이머 실패')).finally(()=>{running=false;});},ms);
   timer.unref();runtime.timers.add(timer);
   return ()=>{clearInterval(timer);runtime.timers.delete(timer);};
  }};
  const ctx:PluginContext={
   id:m.id,manifest:m,version:m.version,log:deps.log,capabilities:Object.freeze([...m.capabilities]),
   has:capability=>runtime.has(capability),
   get routes(){runtime.need('routes','라우트');return router;},
   owner:(request,options)=>{runtime.need('routes','소유자 확인');return deps.owner(request,request.routeOptions.url??request.url.split('?')[0]!,options);},
   get store(){runtime.need('fs.data','데이터 저장소(ctx.store)');return store;},
   get dataDir(){runtime.need('fs.data','데이터 폴더(ctx.dataDir)');return deps.dataDir;},
   get settings(){runtime.need('settings.own','설정(ctx.settings)');return settings;},
   get secrets(){runtime.need('secrets.own','비밀(ctx.secrets)');return secrets;},
   get agent(){runtime.need('agent.tools','에이전트 도구(ctx.agent)');return agent;},
   service:<T>(capability:string)=>{
    runtime.live();
    if(!m.capabilities.includes(capability))throw new PluginCapabilityError(m.id,capability,'서비스 "'+capability+'"');
    if(!Object.prototype.hasOwnProperty.call(deps.services,capability))throw new Error('이 Control은 "'+capability+'" 서비스를 플러그인에 제공하지 않습니다.');
    return deps.services[capability] as T;
   },
   audit:async(type,payload={})=>{
    runtime.live();if(!/^[a-z][a-z0-9._-]{0,63}$/.test(type))throw new AppError('invalid_input','감사 유형 형식이 올바르지 않습니다.',422);
    const full='plugin.'+m.id+'.'+type;
    if(deps.audit)await deps.audit(full,payload);else deps.log.info({audit:full,payload},'플러그인 감사 기록');
   },
   timers,
   onClose:task=>{runtime.live();if(typeof task!=='function')throw new TypeError('onClose에는 함수를 넘겨야 합니다.');runtime.closers.push(task);}
  };
  return Object.freeze(ctx);
 }

 /** Guide texts of this activation for a role (each cut to 1 KB; a throwing guide is skipped). */
 guideTexts(role:PluginRole):string[]{
  const out:string[]=[];
  for(const guide of this.guides){try{const text=guide(role);if(typeof text==='string'&&text.trim())out.push(text.slice(0,pluginLimits.guideChars));}catch(error){this.deps.log.error({error:message(error)},'플러그인 안내문 생성 실패');}}
  return out;
 }

 /** Stops timers, runs onClose tasks (newest first, each isolated and bounded), and closes the context. */
 async close(timeoutMs:number):Promise<void>{
  if(this.closedFlag)return;
  this.closedFlag=true;
  for(const timer of this.timers)clearInterval(timer);
  this.timers.clear();this.handlers.clear();this.toolFactories.length=0;this.guides.length=0;this.listeners.clear();
  for(const task of this.closers.splice(0).reverse()){
   try{await withTimeout(Promise.resolve().then(task),timeoutMs,'onClose가 '+timeoutMs+'ms 안에 끝나지 않았습니다.');}
   catch(error){this.deps.log.error({error:message(error)},'플러그인 종료 작업 실패');}
  }
 }
}

export function message(error:unknown):string{return (error instanceof Error?error.message:String(error)).slice(0,480);}
export async function withTimeout<T>(promise:Promise<T>,ms:number,text:string):Promise<T>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(text)),ms);timer.unref?.();})]);}
 finally{if(timer)clearTimeout(timer);}
}
