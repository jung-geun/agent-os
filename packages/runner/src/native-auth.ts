import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AppError } from '@agent-os/contracts';
import { AuthProcess, bounded, record, safeText } from './native-auth/process.js';
import { CodexAccountClient } from './native-auth/codex.js';
import { claudeSubscriptionSettings, isolatedClaudeSpawn, nativeExecutable, secureNativeCredentials, subscriptionEnvironment, type NativeHarness } from './native-auth/environment.js';

export type { NativeHarness } from './native-auth/environment.js';
export type NativeAuthModel={id:string;name:string;description?:string;resolvedModel?:string;reasoning?:boolean;input?:string[]};
export type NativeAuthStatus={harness:NativeHarness;status:'disconnected'|'connecting'|'connected'|'error';billing?:'subscription';authMethod?:'claude.ai'|'chatgpt';accountLabel?:string;plan?:string;flow?:{id:string;expiresAt:string;verificationUrl?:string;userCode?:string;prompt?:string};error?:{code:string;message:string}};
type Flow={id:string;harness:NativeHarness;expiresAt:string;process?:AuthProcess;client?:CodexAccountClient;loginId?:string;timer:NodeJS.Timeout;verificationUrl?:string;userCode?:string;prompt?:string;stopping?:boolean};
export type NativeAuthOptions={workDir:string;stateDir:string;assertIdle:()=>Promise<void>};
const FLOW_MS=10*60*1000;
const nativeFailure=(harness:NativeHarness,error:unknown):NativeAuthStatus=>({harness,status:'error',error:{code:error instanceof AppError?error.code:'native_auth_unavailable',message:error instanceof AppError?error.message:'Native account service failed. Check the pinned CLI and sandbox network policy.'}});
function loginUrl(value:unknown,harness:NativeHarness):string|undefined{
 if(typeof value!=='string'||value.length>8192)return;
 try{const url=new URL(value);const hosts=harness==='claude'?['claude.ai','claude.com','platform.claude.com','console.anthropic.com']:['auth.openai.com'];if(url.protocol==='https:'&&!url.username&&!url.password&&hosts.includes(url.hostname))return url.href;}catch{}
}

/** Active auth is queried only through official native interfaces, never credential files. */
export async function nativeAccountStatus(harness:NativeHarness,options:{workDir:string;stateDir:string}):Promise<NativeAuthStatus>{
 const env=await subscriptionEnvironment(options.stateDir,harness);
 if(harness==='claude'){
  const process=new AuthProcess(nativeExecutable.claude,['--setting-sources','user','auth','status','--json'],options.workDir,env);let output='';let failure:Error|undefined;
  process.onOutput(chunk=>{output+=chunk;},error=>{failure=error;});
  try{const code=await bounded(process.done);if(failure)throw failure;let status:Record<string,unknown>|undefined;try{status=record(JSON.parse(output));}catch{throw new AppError('native_auth_unavailable','Claude auth status did not return structured JSON. Rebuild the pinned image.',503);}if(!status)throw new AppError('native_auth_unavailable','Claude account status was malformed.',503);
   if(status.authMethod==='none'||status.loggedIn===false)return {harness,status:'disconnected'};
   if(code!==0||status.authMethod!=='claude.ai')throw new AppError('native_auth_billing_mismatch','Claude subscription login is required. Log out of the non-subscription account and connect Claude.',409);
   await secureNativeCredentials(options.stateDir,harness);return {harness,status:'connected',billing:'subscription',authMethod:'claude.ai',...(safeText(status.email)?{accountLabel:safeText(status.email)}:{}),...(safeText(status.subscriptionType)?{plan:safeText(status.subscriptionType)}:{})};
  }finally{output='';await process.stop();}
 }
 const client=new CodexAccountClient(options.workDir,env);
 try{await client.initialize();const account=await client.account();if(!account)return {harness,status:'disconnected'};if(account.type!=='chatgpt')throw new AppError('native_auth_billing_mismatch','Codex ChatGPT subscription login is required. Log out of the non-subscription account and connect ChatGPT.',409);await secureNativeCredentials(options.stateDir,harness);return {harness,status:'connected',billing:'subscription',authMethod:'chatgpt',...(safeText(account.email)?{accountLabel:safeText(account.email)}:{}),...(safeText(account.planType)?{plan:safeText(account.planType)}:{})};}finally{await client.close();}
}
export async function requireNativeSubscription(harness:NativeHarness,options:{workDir:string;stateDir:string}):Promise<void>{const status=await nativeAccountStatus(harness,options);if(status.status!=='connected'||status.billing!=='subscription')throw new AppError('provider_not_configured','Connect this agent’s native subscription account before running.',409);}

export class NativeAuthService {
 private readonly flows=new Map<NativeHarness,Flow>();
 private readonly errors=new Map<NativeHarness,NativeAuthStatus>();
 private queue:Promise<void>=Promise.resolve();
 private pending=0;
 private closed=false;
 private quiescenceLost=false;
 constructor(private readonly options:NativeAuthOptions){}
 hasPending():boolean{return this.pending>0||this.flows.size>0||this.quiescenceLost;}
 assertRunAllowed():void{if(this.closed||this.hasPending())throw new AppError(this.quiescenceLost?'operation_uncertain':'native_auth_busy',this.quiescenceLost?'Native process termination is uncertain. Restart this sandbox before running.':'Finish or cancel native authentication before starting a run.',409);}
 private uncertainty():AppError{return new AppError('operation_uncertain','Native process termination is uncertain. Restart this sandbox before running.',503);}
 private operation<T>(action:()=>Promise<T>,allowUncertain=false):Promise<T>{
  if(this.closed)return Promise.reject(new AppError('native_auth_unavailable','Native authentication service is closed.',503));this.pending++;
  const result=this.queue.then(async()=>{
   await this.options.assertIdle();
   if(this.quiescenceLost&&!allowUncertain)throw this.uncertainty();
   try{const value=await action();const envelope=record(value);const nested=record(envelope?.status);if(record(envelope?.error)?.code==='operation_uncertain'||record(nested?.error)?.code==='operation_uncertain')this.quiescenceLost=true;return value;}
   catch(error){if(error instanceof AppError&&error.code==='operation_uncertain')this.quiescenceLost=true;throw error;}
  });this.queue=result.then(()=>{},()=>{});return result.finally(()=>{for(const state of this.errors.values())if(state.error?.code==='operation_uncertain')this.quiescenceLost=true;this.pending--;});
 }
 private flowStatus(flow:Flow):NativeAuthStatus{return {harness:flow.harness,status:'connecting',flow:{id:flow.id,expiresAt:flow.expiresAt,...(flow.verificationUrl?{verificationUrl:flow.verificationUrl}:{}),...(flow.userCode?{userCode:flow.userCode}:{}),...(flow.prompt?{prompt:flow.prompt}:{})}};}
 status(harness:NativeHarness):Promise<NativeAuthStatus>{return this.operation(async()=>{if(this.quiescenceLost)return nativeFailure(harness,this.uncertainty());const flow=this.flows.get(harness);if(flow)return this.flowStatus(flow);const error=this.errors.get(harness);if(error)return error;try{return await nativeAccountStatus(harness,this.options);}catch(error){return nativeFailure(harness,error);}},true);}
 start(harness:NativeHarness):Promise<NativeAuthStatus>{return this.operation(async()=>{
  if(this.flows.size)throw new AppError('native_auth_busy','A native login is already pending. Finish or cancel it first.',409);
  this.errors.delete(harness);
  try{const existing=await nativeAccountStatus(harness,this.options);if(existing.status==='connected')return existing;}catch(error){return nativeFailure(harness,error);}
  const env=await subscriptionEnvironment(this.options.stateDir,harness);const id=randomUUID();const expiresAt=new Date(Date.now()+FLOW_MS).toISOString();
  const timer=setTimeout(()=>{void this.expire(harness,id);},FLOW_MS);timer.unref();const flow:Flow={id,harness,expiresAt,timer};this.flows.set(harness,flow);
  try{
   if(harness==='codex'){
    const client=new CodexAccountClient(this.options.workDir,env);flow.client=client;client.onFailure=error=>{void this.failFlow(flow,error);};await client.initialize();
    client.onLoginCompleted=value=>{if(value.loginId===flow.loginId)void this.complete(flow,value.success===true);};
    const value=record(await client.request('account/login/start',{type:'chatgptDeviceCode'}));
    const verificationUrl=loginUrl(value?.verificationUrl,harness);const userCode=safeText(value?.userCode);
    if(value?.type!=='chatgptDeviceCode'||typeof value.loginId!=='string'||!verificationUrl||!userCode)throw new AppError('native_auth_failed','Codex did not provide a supported device-code flow.',503);
    flow.loginId=value.loginId;flow.verificationUrl=verificationUrl;flow.userCode=userCode;flow.prompt='Open the verification URL in your browser and enter the device code. No code needs to be pasted into Agent OS.';
   }else{
    const child=new AuthProcess(nativeExecutable.claude,['--setting-sources','user','auth','login','--claudeai'],this.options.workDir,env);flow.process=child;flow.prompt='Open the Claude sign-in URL, then paste the authorization code here if the CLI requests it.';
    const ready=Promise.withResolvers<void>();let output='';
    child.onOutput(chunk=>{output=(output+chunk).slice(-32768);const plain=output.replace(/\u001b\[[0-9;?]*[a-zA-Z]/g,'');for(const match of plain.matchAll(/https:\/\/[^\s<>"\u001b]+/g)){const url=loginUrl(match[0],harness);if(url){flow.verificationUrl=url;ready.resolve();break;}}},error=>ready.reject(error),true);
    void child.done.then(code=>{output='';ready.resolve();if(!flow.stopping)void this.complete(flow,code===0);});
    await bounded(ready.promise,20000);
   }
   return this.flows.get(harness)===flow?this.flowStatus(flow):this.errors.get(harness)??await nativeAccountStatus(harness,this.options);
  }catch(error){await this.stopFlow(flow);const failed=nativeFailure(harness,error);this.errors.set(harness,failed);return failed;}
 });}
 input(harness:NativeHarness,input?:unknown):Promise<NativeAuthStatus>{return this.operation(async()=>{
  const flow=this.flows.get(harness);if(!flow)throw new AppError('native_auth_flow_missing','No native login is pending. Start a new login.',409);
  if(harness!=='claude'||!flow.process)throw new AppError('invalid_input','Complete this device-code flow in your browser.',422);
  const payload=record(input);if(payload?.flowId!==flow.id)throw new AppError('native_auth_flow_missing','This login flow is no longer current.',409);
  const value=payload.text;if(typeof value!=='string'||!value.trim()||value.length>4096||/[\r\n\u0000]/.test(value))throw new AppError('invalid_input','Provide one authorization code without line breaks.',422);
  flow.process.write(value.trim()+'\n');return this.flowStatus(flow);
 });}
 cancel(harness:NativeHarness,input?:unknown):Promise<NativeAuthStatus>{return this.operation(async()=>{const flow=this.flows.get(harness);if(flow){if(record(input)?.flowId!==flow.id)throw new AppError('native_auth_flow_missing','This login flow is no longer current.',409);await this.stopFlow(flow);}this.errors.delete(harness);try{return await nativeAccountStatus(harness,this.options);}catch(error){return nativeFailure(harness,error);}});}
 logout(harness:NativeHarness):Promise<NativeAuthStatus>{return this.operation(async()=>{
  const flow=this.flows.get(harness);if(flow)await this.stopFlow(flow);const env=await subscriptionEnvironment(this.options.stateDir,harness);
  try{if(harness==='codex'){const client=new CodexAccountClient(this.options.workDir,env);try{await client.initialize();await client.request('account/logout',null);}finally{await client.close();}}else{const child=new AuthProcess(nativeExecutable.claude,['--setting-sources','user','auth','logout'],this.options.workDir,env);try{if(await bounded(child.done)!==0)throw new AppError('native_auth_failed','Claude logout failed. Retry while the agent is idle.',503);}finally{await child.stop();}}
   this.errors.delete(harness);const status=await nativeAccountStatus(harness,this.options);if(status.status!=='disconnected')throw new AppError('operation_uncertain','Native CLI still reports an active account after logout.',503);return status;
  }catch(error){return nativeFailure(harness,error);}
 });}
 models(harness:NativeHarness):Promise<{status:NativeAuthStatus;items:NativeAuthModel[]}>{return this.operation(async()=>{
  if(this.quiescenceLost)return {status:nativeFailure(harness,this.uncertainty()),items:[]};
  const flow=this.flows.get(harness);if(flow)return {status:this.flowStatus(flow),items:[]};
  let status:NativeAuthStatus;try{status=await nativeAccountStatus(harness,this.options);}catch(error){return {status:nativeFailure(harness,error),items:[]};}if(status.status!=='connected')return {status,items:[]};
  try{return {status,items:await this.discoverModels(harness)};}catch(error){return {status:nativeFailure(harness,error),items:[]};}
 },true);}
 private async discoverModels(harness:NativeHarness):Promise<NativeAuthModel[]>{
  const env=await subscriptionEnvironment(this.options.stateDir,harness);
  if(harness==='codex'){
   const client=new CodexAccountClient(this.options.workDir,env);const models:NativeAuthModel[]=[];const cursors=new Set<string>();let cursor:string|undefined;
   try{await client.initialize();do{const result=record(await client.request('model/list',{limit:100,includeHidden:false,...(cursor?{cursor}:{})}));if(!Array.isArray(result?.data))throw new AppError('model_unavailable','Codex model catalog was malformed.',503);for(const item of result.data){const row=record(item);if(!row||typeof row.model!=='string'||typeof row.displayName!=='string')throw new AppError('model_unavailable','Codex model catalog was malformed.',503);models.push({id:row.model,name:row.displayName,description:safeText(row.description),reasoning:Array.isArray(row.supportedReasoningEfforts)&&row.supportedReasoningEfforts.length>0,input:Array.isArray(row.inputModalities)?row.inputModalities.filter((value):value is string=>typeof value==='string'):undefined});}
     const next=result?.nextCursor;if(next!==null&&next!==undefined&&typeof next!=='string')throw new AppError('model_unavailable','Codex model catalog cursor was malformed.',503);cursor=typeof next==='string'&&next?next:undefined;if(cursor){if(cursors.has(cursor)||models.length>10000)throw new AppError('model_unavailable','Codex catalog pagination did not complete.',503);cursors.add(cursor);}
    }while(cursor);return models;
   }finally{await client.close();}
  }
  // Keep an empty asynchronous input open through initialization. No user
  // message is yielded, so this path never submits an inference prompt.
  const inputGate=Promise.withResolvers<void>();async function* emptyInput():AsyncGenerator<SDKUserMessage>{await inputGate.promise;}
  let child:ChildProcessWithoutNullStreams|undefined;const childExit=Promise.withResolvers<void>();
  // The Claude Agent SDK (about 36 MiB resident) is loaded when a Claude model list is asked for, not when the runner starts.
  const {query}=await import('@anthropic-ai/claude-agent-sdk');
  const controller=new AbortController();const stream=query({prompt:emptyInput(),options:{cwd:this.options.workDir,pathToClaudeCodeExecutable:nativeExecutable.claude,env,spawnClaudeCodeProcess:isolatedClaudeSpawn(env,value=>{child=value;value.once('close',()=>childExit.resolve());}),abortController:controller,settingSources:['user'],settings:claudeSubscriptionSettings,tools:[],mcpServers:{},strictMcpConfig:true,plugins:[],skills:[],persistSession:false}});
  try{const rows=await bounded(stream.supportedModels(),20000);await bounded(stream.accountInfo());return rows.map(row=>({id:row.value,name:row.displayName,description:row.description,...(row.resolvedModel?{resolvedModel:row.resolvedModel}:{}),reasoning:Boolean(row.supportsEffort||row.supportsAdaptiveThinking)}));}
  finally{
   inputGate.resolve();stream.close();controller.abort();
   try{await bounded(stream.return(),5000);if(child)await bounded(childExit.promise,5000);}
   catch{if(child){if(child.exitCode===null&&child.signalCode===null&&!child.kill('SIGKILL'))throw new AppError('operation_uncertain','Claude catalog process could not be signalled. Restart this sandbox before running.',503);try{await bounded(childExit.promise,4000);}catch{throw new AppError('operation_uncertain','Claude catalog process did not stop. Restart this sandbox before running.',503);}}}
  }
 }
 private async stopFlow(flow:Flow):Promise<void>{
  flow.stopping=true;clearTimeout(flow.timer);
  if(flow.client){if(flow.loginId)try{await flow.client.request('account/login/cancel',{loginId:flow.loginId});}catch{}await flow.client.close();}
  if(flow.process)await flow.process.stop();
  if(this.flows.get(flow.harness)===flow)this.flows.delete(flow.harness);
  flow.userCode=undefined;flow.verificationUrl=undefined;flow.loginId=undefined;
 }
 private async failFlow(flow:Flow,error:Error):Promise<void>{
  if(flow.stopping||this.flows.get(flow.harness)!==flow)return;
  try{await this.operation(async()=>{if(flow.stopping||this.flows.get(flow.harness)!==flow)return;await this.stopFlow(flow);this.errors.set(flow.harness,nativeFailure(flow.harness,error));});}
  catch(failure){this.errors.set(flow.harness,nativeFailure(flow.harness,failure));}
 }
 private async complete(flow:Flow,success:boolean):Promise<void>{
  if(flow.stopping||this.flows.get(flow.harness)!==flow)return;
  try{await this.operation(async()=>{if(this.flows.get(flow.harness)!==flow)return;await this.stopFlow(flow);if(!success){this.errors.set(flow.harness,nativeFailure(flow.harness,new AppError('native_auth_failed','Native login was not completed. Start login again.',409)));return;}try{const status=await nativeAccountStatus(flow.harness,this.options);if(status.status!=='connected')this.errors.set(flow.harness,nativeFailure(flow.harness,new AppError('native_auth_failed','Login ended without a confirmed subscription account. Start login again.',409)));}catch(error){this.errors.set(flow.harness,nativeFailure(flow.harness,error));}});}catch(error){this.errors.set(flow.harness,nativeFailure(flow.harness,error));}
 }
 private async expire(harness:NativeHarness,id:string):Promise<void>{try{await this.operation(async()=>{const flow=this.flows.get(harness);if(flow?.id!==id)return;await this.stopFlow(flow);this.errors.set(harness,nativeFailure(harness,new AppError('native_auth_expired','Native login expired. Start a new login.',409)));});}catch(error){this.errors.set(harness,nativeFailure(harness,error));}}
 async close():Promise<void>{this.closed=true;await this.queue;for(const flow of this.flows.values())await this.stopFlow(flow);}
}
