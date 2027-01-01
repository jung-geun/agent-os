import {AsyncLocalStorage} from 'node:async_hooks';
import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {type ModelStreamRequest} from '@agent-os/contracts';
import {replaceValues,mapSecretPatterns,secretKind,secretSpan} from './secret-patterns.ts';
import {timedStep} from './slow-step.ts';
import {parseShell,sendsData} from './tool-permissions.ts';
import {rowBool as bool} from './settings-rows-common.ts';

/*
 * Secrets never go to a model (docs/guest-safety.md §5.4): every model request (the agent's and its sub-agents', compaction
 * summaries, titles, side questions, light-model jobs) carries `⟦secret:<kind>:N⟧` in place of each secret the conversation contains
 * — the shapes of secret-patterns.ts and the known secret values (channel tokens, API keys) of safety-runtime.ts. The system prompt and
 * the tool definitions are left as they are.
 *
 * One vault per conversation (the root session; sub-agents share it): the same value always gets the same placeholder, so the prompt
 * cache and the model's reasoning hold across requests, and it is kept encrypted in the private store, so a restart keeps the mapping.
 * Placeholders become the real values again only where a tool runs on this machine (exec, files, terminal, MCP, remote agents/VMs,
 * settings), never in tools that send data out (web_fetch, browser, web_search, chat messages); an exec that sends data out
 * (curl, ssh, …) asks the requester first (native-agent.ts beforeToolCall). What a tool returns is masked again before it is journaled.
 * Values are never logged: only counts leave this module.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>;create?(name:string,value:string):Promise<string>};

export const placeholderPattern=/⟦secret:([a-z0-9-]{1,24}):(\d{1,6})⟧/g;
/** The same placeholder after the tool-result boundary escaped its brackets (run-taint.ts escapeBoundary). */
const escapedPattern=/⟪secret:([a-z0-9-]{1,24}):(\d{1,6})⟫/g;
const anyPlaceholder=/[⟦⟪]secret:[a-z0-9-]{1,24}:\d{1,6}[⟧⟫]/;
/** The one line the system prompt gets while the feature is on. */
export const redactionPromptLine='⟦secret:…⟧ is a hidden secret value: write it as is in tool arguments (it becomes the real value when the tool runs); never guess it or ask the user for it again.\n';
/** Values found again by exact match in later text must be at least this long (shorter ones only by their shapes). */
const minExact=8;
// Charge two bytes per input JSON code unit plus an entry allowance; a payload budget, not a measurement of JS object overhead.
// Image blocks are never retained. The budget is shared by all conversations (LlmRedaction drops the caches used longest ago), not a
// small one for each: a transcript larger than its budget would miss on every message and be scanned whole on every request.
export const cacheBudget=32*1024*1024;
const cacheLimit=4000;
function cacheKey(message:unknown):{key:string;charge:number}|undefined{
 const content=(message as {content?:unknown}|null)?.content;
 if(Array.isArray(content)&&content.some(block=>block?.type==='image'))return;
 const json=JSON.stringify(message)??'',charge=128+2*json.length;
 if(charge<=cacheBudget)return {key:createHash('sha1').update(json).digest('base64'),charge};
}
const vaultLimit=200;

// ---------------------------------------------------------------------------------------------------------------------------
// Setting agent.redactLlm (agentos-settings.ts catalogue)

export const llmRedactionSettingsFile='native-llm-redaction.json';
/** On unless switched off; an unreadable file means on. */
export async function readRedactLlm(store:Store|undefined):Promise<boolean>{
 try{const text=await store?.get(llmRedactionSettingsFile);if(text===undefined)return true;const value=JSON.parse(text) as {enabled?:unknown};return value.enabled!==false;}catch{return true;}
}
export function llmRedactionSettingRows(store:Store){
 return [
  {key:'agent.redactLlm',group:'에이전트',description:'모델에 보내는 요청(대화·도구 결과·첨부·압축 요약·제목)에서 비밀값(API 키·토큰·비밀번호·개인 키·알려진 채널 토큰 등)을 ⟦secret:종류:번호⟧ 자리표시자로 바꿉니다. 같은 대화에서 같은 값은 같은 자리표시자이고, 도구가 이 컴퓨터에서 실행될 때만 실제 값으로 바뀝니다(외부로 보내는 명령은 확인 카드). 모델 답에 나온 비밀값 모양도 가립니다. 다음 실행부터 적용.',values:'true | false (기본 true)',who:'manager' as const,
   read:async()=>readRedactLlm(store),parse:bool,
   write:async(value:unknown)=>{await store.set(llmRedactionSettingsFile,JSON.stringify({enabled:value===true}));}},
 ];
}

// ---------------------------------------------------------------------------------------------------------------------------
// Walking a request

type Json=unknown;
/** Every string of a value (tool-call arguments, details). */
function deepStrings(value:Json,fn:(text:string)=>string,depth=0):Json{
 if(typeof value==='string')return fn(value);
 if(depth>40||value===null||typeof value!=='object')return value;
 if(Array.isArray(value))return value.map(item=>deepStrings(item,fn,depth+1));
 const out:Record<string,unknown>={};
 for(const [key,item] of Object.entries(value as Record<string,unknown>))out[key]=deepStrings(item,fn,depth+1);
 return out;
}
/**
 * The texts of one message as a model reads them: user text, text and tool-call arguments of the assistant, tool results (and their
 * details). Thinking blocks (signed by the provider), pictures and ids stay as they are.
 */
function mapMessage(message:Json,fn:(text:string)=>string):Json{
 if(!message||typeof message!=='object'||Array.isArray(message))return message;
 const input=message as Record<string,unknown>,out:Record<string,unknown>={...input};
 if(typeof input.content==='string')out.content=fn(input.content);
 else if(Array.isArray(input.content))out.content=input.content.map(block=>{
  if(!block||typeof block!=='object')return block;
  const item=block as Record<string,unknown>;
  if(item.type==='text'&&typeof item.text==='string')return {...item,text:fn(item.text)};
  if(item.type==='toolCall'&&item.arguments!==undefined)return {...item,arguments:deepStrings(item.arguments,fn)};
  return item;
 });
 if(input.details!==undefined)out.details=deepStrings(input.details,fn);
 if(typeof input.errorMessage==='string')out.errorMessage=fn(input.errorMessage);
 return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The vault of one conversation

interface CacheEntry {charge:number;gen:number;known:readonly string[];value:Json}
export class SecretVault {
 readonly #byValue=new Map<string,string>();
 readonly #byPlaceholder=new Map<string,string>();
 /** Values in the order they got their placeholder; `gen` is how many. */
 readonly #order:string[]=[];
 #next=1;
 #exact:string[]|null=null;
 readonly #cache=new Map<string,CacheEntry>();
 #cacheBytes=0;
 get cacheBytes(){return this.#cacheBytes;}
 /** Forgets the masked messages (not the placeholders): the next request masks them again, with the same result. */
 dropCache(){this.#cache.clear();this.#cacheBytes=0;}
 /** Placeholders were added since the vault was last saved. */
 dirty=false;
 constructor(entries:readonly (readonly [string,string])[]=[],next=1){
  for(const [placeholder,value] of entries)this.#add(placeholder,value);
  this.#next=Math.max(next,this.#next);
  this.dirty=false;
 }
 get gen(){return this.#order.length;}
 get size(){return this.#order.length;}
 #add(placeholder:string,value:string){
  if(this.#byValue.has(value)||this.#byPlaceholder.has(placeholder))return;
  this.#byValue.set(value,placeholder);this.#byPlaceholder.set(placeholder,value);this.#order.push(value);
  const number=Number(/:(\d+)⟧$/.exec(placeholder)?.[1]??0);
  if(number>=this.#next)this.#next=number+1;
  this.#exact=null;this.dirty=true;
 }
 /** The placeholder of a value, given a new number the first time. */
 placeholderOf(value:string,kind:string):string{
  const known=this.#byValue.get(value);
  if(known)return known;
  const placeholder='⟦secret:'+(/^[a-z0-9-]{1,24}$/.test(kind)?kind:'secret')+':'+this.#next+'⟧';
  this.#add(placeholder,value);
  return placeholder;
 }
 entries():[string,string][]{return this.#order.map(value=>[this.#byValue.get(value)!,value]);}
 get next(){return this.#next;}
 #exactValues():string[]{return this.#exact??=this.#order.filter(value=>value.length>=minExact).sort((a,b)=>b.length-a.length);}
 #replaceAll(text:string,values:readonly string[],kind:(value:string)=>string):string{
  return timedStep('secrets.vault',()=>replaceValues(text,values.map(value=>[value,()=>this.placeholderOf(value,kind(value))] as const)));
 }
 /** Full masking: placeholders the boundary escaped back to their form, known values, then the secret shapes. */
 text(input:string,known:readonly string[]=[]):string{
  let text=input.includes('⟪secret:')?input.replace(escapedPattern,(match,kind:string,number:string)=>{const placeholder='⟦secret:'+kind+':'+number+'⟧';return this.#byPlaceholder.has(placeholder)?placeholder:match;}):input;
  const values=[...this.#exactValues(),...known.filter(value=>value.length>=minExact&&!this.#byValue.has(value))].sort((a,b)=>b.length-a.length);
  text=this.#replaceAll(text,values,()=>'credential');
  return mapSecretPatterns(text,(rule,match,groups)=>{
   const [start,end]=secretSpan(rule,match,groups),value=match.slice(start,end);
   if(value.length<4||/[⟦⟧⟪⟫]/.test(value))return undefined;
   return match.slice(0,start)+this.placeholderOf(value,secretKind(rule,groups))+match.slice(end);
  });
 }
 /** Masks only the values added since generation `from` (text masked before already has the older ones). */
 since(text:string,from:number):string{
  const values=this.#order.slice(from).filter(value=>value.length>=minExact).sort((a,b)=>b.length-a.length);
  return values.length?this.#replaceAll(text,values,()=>'secret'):text;
 }
 /** Every value of the vault, whatever its length, back to its placeholder (what a tool that got real values returns). */
 remask(text:string):string{
  const values=[...this.#order].sort((a,b)=>b.length-a.length);
  return this.#replaceAll(text,values,()=>'secret');
 }
 /** Placeholders to their values; unknown ones stay. */
 restore(text:string):{text:string;count:number}{
  let count=0;
  if(!text.includes('secret:'))return {text,count};
  const swap=(match:string,kind:string,number:string)=>{const value=this.#byPlaceholder.get('⟦secret:'+kind+':'+number+'⟧');if(value===undefined)return match;count++;return value;};
  const out=text.replace(placeholderPattern,swap).replace(escapedPattern,swap);
  return {text:out,count};
 }
 /**
  * The request with its messages masked. Each message is looked up by the hash of its JSON: a message seen before costs only the values
  * found since; values found in a later message are masked in the earlier ones of the same request too.
  */
 request(body:ModelStreamRequest,known:readonly string[]=[]):ModelStreamRequest{
  const context=body.context as {messages?:unknown}|null|undefined;
  if(!context||typeof context!=='object'||!Array.isArray(context.messages))return body;
  const keys:ReturnType<typeof cacheKey>[]=[],out:Json[]=[],gens:number[]=[];
  for(const message of context.messages as Json[]){
   const key=cacheKey(message),hit=key&&this.#cache.get(key.key);
   let value:Json,gen:number;
   if(hit&&hit.known===known){value=hit.gen===this.gen?hit.value:mapMessage(hit.value,text=>this.since(text,hit.gen));gen=this.gen;}
   else{value=mapMessage(message,text=>this.text(text,known));gen=this.gen;}
   keys.push(key);out.push(value);gens.push(gen);
  }
  const final=this.gen;
  for(let index=0;index<out.length;index++){
   if(gens[index]!<final)out[index]=mapMessage(out[index],text=>this.since(text,gens[index]!));
   const entry=keys[index];if(!entry)continue;
   const {key,charge}=entry,old=this.#cache.get(key);
   if(old){this.#cacheBytes-=old.charge;this.#cache.delete(key);}
   this.#cache.set(key,{charge,gen:final,known,value:out[index]});this.#cacheBytes+=charge;
   while(this.#cacheBytes>cacheBudget||this.#cache.size>cacheLimit){
    const oldest=this.#cache.entries().next().value!;this.#cacheBytes-=oldest[1].charge;this.#cache.delete(oldest[0]);
   }
  }
  return {...body,context:{...context,messages:out}};
 }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Tools

/** Tools that run on this machine (or the owner's own hosts) and get the real values. */
// apply_patch writes files like edit_file. code_execution is left out on purpose: its code may send data out where no parser sees it.
const restoreTools=new Set(['exec','write_file','edit_file','apply_patch','terminal','remote_agent','remote_vm','agentos_settings']);
export function restoresSecrets(tool:string):boolean{return restoreTools.has(tool)||tool.startsWith('mcp__');}
const senderWords=/(?:^|[\s;&|(`'"])(?:curl|wget|nc|ncat|netcat|ssh|scp|sftp|rsync|ftp|telnet|socat|http|https|xh|aria2c)(?=$|[\s;&|)`'"])|\bgit\s+(?:push|send-email)\b/;
/** Whether text names a program that sends data out, wherever it stands. */
export const namesSender=(text:string)=>senderWords.test(text);
/** Whether a command line sends data out (tool-permissions.ts sendsData); an unreadable one when it names a sender anywhere. */
export function commandSendsData(command:string):boolean{
 const parsed=parseShell(command);
 return parsed.ok?parsed.segments.some(sendsData):senderWords.test(command);
}
/** A call whose placeholders would become real values and leave this machine: exec or terminal input that sends data out. */
export function sendsSecrets(tool:string,args:Json):boolean{
 if(tool!=='exec'&&tool!=='terminal')return false;
 const input=(args&&typeof args==='object'?args:{}) as Record<string,unknown>;
 return ['command','input','text'].some(key=>typeof input[key]==='string'&&anyPlaceholder.test(input[key])&&commandSendsData(input[key]));
}
export const secretSendText=(tool:string)=>'외부로 데이터를 보내는 명령에 가려진 비밀값(⟦secret:…⟧)이 들어 있습니다. 실행하면 실제 값으로 바뀌어 전송됩니다. '+tool+' 명령을 실행할까요?';
export const secretSendRefused='This command sends data out and contains hidden secret values (⟦secret:…⟧); only the owner or a manager can approve that on a confirmation card, so it was not run. Do not send the secret another way.';

/** The arguments as the model wrote them (placeholders) while a tool runs with the real ones: what an approval card shows (mcp-tools.ts). */
const shown=new AsyncLocalStorage<{id:string;args:Json}>();
/** Only for the call it was set for: work that a call starts (a job's end, a monitor's wake) can go on into other runs with this context. */
export function shownArgs<T>(toolCallId:string,args:T):T{
 const value=shown.getStore();
 return value&&(toolCallId===value.id||toolCallId.startsWith(value.id+':'))?value.args as T:args;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Service

function encrypt(key:Buffer,text:string):string{
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
 const data=Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);
 return JSON.stringify({v:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')});
}
function decrypt(key:Buffer,stored:string):string{
 const value=JSON.parse(stored) as {v?:unknown;iv?:unknown;tag?:unknown;data?:unknown};
 if(value.v!==1||typeof value.iv!=='string'||typeof value.tag!=='string'||typeof value.data!=='string')throw new Error('unknown vault format');
 const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(value.iv,'base64'));
 decipher.setAuthTag(Buffer.from(value.tag,'base64'));
 return Buffer.concat([decipher.update(Buffer.from(value.data,'base64')),decipher.final()]).toString('utf8');
}

/** What a run (or one request outside a run) uses: masking of requests, the tool wrapper. */
export interface Redactor {
 readonly vault:SecretVault;
 request(body:ModelStreamRequest):Promise<ModelStreamRequest>;
 /** The tool, restoring placeholders in its arguments when it runs on this machine (and masking them again in what it returns). */
 tool(tool:AgentTool):AgentTool;
}

export class LlmRedaction {
 readonly #vaults=new Map<string,Promise<SecretVault>>();
 readonly #saving=new Map<string,Promise<void>>();
 /** Conversations with cached masked messages, the one used longest ago first. */
 readonly #warm=new Set<SecretVault>();
 #trim(used:SecretVault){
  this.#warm.delete(used);this.#warm.add(used);
  let total=0;for(const vault of this.#warm)total+=vault.cacheBytes;
  for(const vault of this.#warm){if(total<=cacheBudget||vault===used)break;total-=vault.cacheBytes;vault.dropCache();this.#warm.delete(vault);}
 }
 #key:Promise<Buffer>|undefined;
 constructor(private readonly store:Store|undefined,private readonly known:()=>readonly string[]=()=>[],private readonly onError?:(error:unknown)=>void){}
 enabled():Promise<boolean>{return readRedactLlm(this.store);}
 static fileOf(scope:string){return 'llm-redaction-'+createHash('sha256').update(scope).digest('hex').slice(0,32)+'.json';}
 #master():Promise<Buffer>{
  return this.#key??=(async()=>{
   const store=this.store;
   if(!store)return randomBytes(32);
   const fresh=randomBytes(32).toString('base64url');
   const stored=store.create?await store.create('llm-redaction-key',fresh):await store.get('llm-redaction-key')??(await store.set('llm-redaction-key',fresh),fresh);
   return Buffer.from(stored,'base64url');
  })().catch(error=>{this.#key=undefined;throw error;});
 }
 async #scopeKey(scope:string){return createHmac('sha256',await this.#master()).update('llm-redaction:'+scope).digest();}
 /** The vault of a conversation (its root session id), read from the private store the first time. */
 vault(scope:string):Promise<SecretVault>{
  let vault=this.#vaults.get(scope);
  if(vault){this.#vaults.delete(scope);this.#vaults.set(scope,vault);return vault;}
  vault=(async()=>{
   const text=this.store?await this.store.get(LlmRedaction.fileOf(scope)).catch(error=>{this.onError?.(error);return undefined;}):undefined;
   if(text===undefined)return new SecretVault();
   try{
    const value=JSON.parse(decrypt(await this.#scopeKey(scope),text)) as {next?:unknown;entries?:unknown};
    const entries=Array.isArray(value.entries)?value.entries.filter((item):item is [string,string]=>Array.isArray(item)&&typeof item[0]==='string'&&typeof item[1]==='string'&&/^⟦secret:[a-z0-9-]{1,24}:\d{1,6}⟧$/.test(item[0])):[];
    return new SecretVault(entries,typeof value.next==='number'?value.next:1);
   }catch(error){this.onError?.(new Error('llm-redaction: the saved placeholders of a conversation could not be read ('+(error instanceof Error?error.message:'error')+'); it starts a new mapping'));return new SecretVault();}
  })();
  this.#vaults.set(scope,vault);
  while(this.#vaults.size>vaultLimit)this.#vaults.delete(this.#vaults.keys().next().value!);
  return vault;
 }
 /**
  * Gives conversation `to` the placeholders of `from` (a fork, native-branch.ts), so placeholders in the context it copied still stand for
  * the same values. Only for a new conversation: what `to` had is replaced.
  */
 async copy(from:string,to:string):Promise<void>{
  const source=await this.vault(from);
  if(!source.size)return;
  const target=new SecretVault(source.entries(),source.next);
  target.dirty=true;
  this.#vaults.set(to,Promise.resolve(target));
  await this.save(to,target);
 }
 /** Saves a vault that has new placeholders (one write at a time per conversation). */
 save(scope:string,vault:SecretVault):Promise<void>{
  if(!vault.dirty||!this.store)return this.#saving.get(scope)??Promise.resolve();
  vault.dirty=false;
  const store=this.store;
  const previous=this.#saving.get(scope)??Promise.resolve();
  const next=previous.then(async()=>{await store.set(LlmRedaction.fileOf(scope),encrypt(await this.#scopeKey(scope),JSON.stringify({next:vault.next,entries:vault.entries()})));})
   .catch(error=>{vault.dirty=true;this.onError?.(error);});
  this.#saving.set(scope,next);
  void next.finally(()=>{if(this.#saving.get(scope)===next)this.#saving.delete(scope);});
  return next;
 }
 /**
  * The redactor of a conversation, or null while agent.redactLlm is off. `scope` is the root session id; without one (a request that
  * belongs to no conversation) the placeholders live only for that request.
  */
 async forScope(scope:string|null|undefined):Promise<Redactor|null>{
  if(!await this.enabled())return null;
  const vault=scope?await this.vault(scope):new SecretVault();
  return this.redactor(scope??null,vault);
 }
 redactor(scope:string|null,vault:SecretVault):Redactor{
  const service=this;
  return {
   vault,
   async request(body){
    const out=vault.request(body,service.known());
    if(scope)service.#trim(vault);
    if(scope&&vault.dirty)await service.save(scope,vault);
    return out;
   },
   tool(tool){
    if(!restoresSecrets(tool.name))return tool;
    const mask=<T>(value:T):T=>{
     if(!value||typeof value!=='object')return value;
     const result=value as Record<string,unknown>,out:Record<string,unknown>={...result};
     if(Array.isArray(result.content))out.content=result.content.map(block=>block&&typeof block==='object'&&(block as {type?:unknown}).type==='text'&&typeof (block as {text?:unknown}).text==='string'?{...block as object,text:vault.remask((block as {text:string}).text)}:block);
     for(const key of ['details','structuredContent'])if(result[key]!==undefined)out[key]=deepStrings(result[key],text=>vault.remask(text));
     return out as T;
    };
    return {...tool,execute:async(toolCallId,params,signal,onUpdate)=>{
     let count=0;
     const restored=deepStrings(params,text=>{const result=vault.restore(text);count+=result.count;return result.text;}) as typeof params;
     if(!count)return tool.execute(toolCallId,params,signal,onUpdate);
     const result=await shown.run({id:toolCallId,args:params as Json},()=>tool.execute(toolCallId,restored,signal,onUpdate?partial=>onUpdate(mask(partial)):onUpdate));
     return mask(result);
    }};
   },
  };
 }
}

/** The stream of a model request whose body is masked first (no masking while the feature is off). */
export function redactedStream<E>(redactor:Pick<Redactor,'request'>|null|undefined,body:ModelStreamRequest,open:(body:ModelStreamRequest)=>AsyncIterable<E>):AsyncIterable<E>{
 if(!redactor)return open(body);
 return (async function*(){yield* open(await redactor.request(body));})();
}
