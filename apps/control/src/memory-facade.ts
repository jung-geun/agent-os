import {AppError} from '@agent-os/contracts';
import type {MemoryNote,MemoryReadOptions,MemoryReadResult,MemoryRememberInput,MemorySearchOptions,NativeMemory} from './native-memory.ts';

/*
 * Core memory facade (docs/plugins.md §8.3, work unit W7). The native agent, the activity journal and the session recall talk to ONE
 * NativeMemory object that is always there; the Agent Vault plugin provides the real memory (`provide`) while it is on and takes it
 * back when it is switched off. Without a provider the facade answers from the optional `fallback` (an older store) and, with neither,
 * reports itself unavailable: search finds nothing, record is skipped, remember/read refuse with `memory_unavailable`.
 *
 *  - at most ONE provider at a time; a second `provide` is refused (a plugin must unregister first);
 *  - `available` tells whether anything answers, so the caller can leave the memory tools out of a run when it is false;
 *  - `read` exists only while the current target has one (vault_read follows the target of the moment, not of construction).
 * Only types come from native-memory.ts, so this file loads without the MCP client.
 */
export interface MemoryProviderInfo {id:string}
export interface MemoryFacadeOptions {
 /** Answers while no provider is registered (e.g. the old Mem0/knowledge store). */
 fallback?:NativeMemory|undefined;
 /** Told whenever the provider changes (null = none). */
 onChange?:((provider:MemoryProviderInfo|null)=>void)|undefined;
}
const offDetail='Agent Vault 플러그인이 꺼져 있어 기억 저장소가 없습니다.';

export class MemoryFacade implements NativeMemory {
 private current:{id:string;memory:NativeMemory;token:symbol}|null=null;
 constructor(private readonly options:MemoryFacadeOptions={}){}

 /** The registered provider, or null. */
 get provider():MemoryProviderInfo|null{return this.current?{id:this.current.id}:null;}
 /** True when a provider or a fallback answers; false = the memory tools have nothing to work with. */
 get available():boolean{return this.current!==null||this.options.fallback!==undefined;}
 private target():NativeMemory|undefined{return this.current?.memory??this.options.fallback;}

 /**
  * Registers the memory provider; returns the function that withdraws it (idempotent, and a no-op once another provider replaced
  * it). A second provider while one is registered is refused with `memory_provider_conflict` (409).
  */
 provide(id:string,memory:NativeMemory):()=>void{
  if(!id.trim())throw new AppError('invalid_input','메모리 공급자 id가 비어 있습니다.',422);
  if(this.current)throw new AppError('memory_provider_conflict','기억 공급자는 하나만 등록할 수 있습니다. 이미 "'+this.current.id+'"이(가) 등록되어 있어 "'+id+'"을(를) 받지 않았습니다.',409);
  const token=Symbol(id);
  this.current={id,memory,token};
  this.announce();
  return ()=>{if(this.current?.token===token){this.current=null;this.announce();}};
 }
 private announce(){try{this.options.onChange?.(this.provider);}catch{/* a listener never breaks the facade */}}

 status():{state:'ready'|'unavailable';detail:string}{
  const target=this.target();
  return target?target.status():{state:'unavailable',detail:offDetail};
 }
 async search(query:string,limit?:number,options?:MemorySearchOptions):Promise<MemoryNote[]>{
  const target=this.target();
  return target?target.search(query,limit,options):[];
 }
 async remember(input:MemoryRememberInput):Promise<unknown>{
  const target=this.target();
  if(!target)throw new AppError('memory_unavailable',offDetail,503,true);
  return target.remember(input);
 }
 async record(input:{slug:string;title:string;content:string}):Promise<void>{
  const target=this.target();
  if(target)await target.record(input);
 }
 get read():((ref:string,options?:MemoryReadOptions)=>Promise<MemoryReadResult>)|undefined{
  const target=this.target();
  return target?.read?async(ref,options)=>{
   // Resolved again at call time: a provider that left between building the tool and calling it must not be called.
   const now=this.target();
   if(!now?.read)throw new AppError('memory_unavailable',offDetail,503,true);
   return now.read(ref,options);
  }:undefined;
 }
}
