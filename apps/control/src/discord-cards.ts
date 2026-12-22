import {mentionCard} from './discord-ask.ts';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {Principal} from '@agent-os/contracts';
import type {Interaction} from './discord-ask.ts';
import type {DiscordBridge} from './discord-approvals.ts';

/**
 * The shared part of owner-decision cards in Discord (discord-remote-approvals.ts, discord-vm-hostkeys.ts): a request that waits for
 * a decision is posted once, as a card with buttons, in the Discord conversation whose run made it, else in the DM of each Discord
 * manager; every later change of the request (decided here or in the web console, progressing, finished, expired) edits the same
 * messages. Which messages show which request, and who decided it in Discord, is kept in a small JSON file in Control's private store,
 * so the cards are still followed, and their buttons (which carry the request id) still work, after a restart.
 *
 * Only Discord managers (discord.isManager: an allowed user the owner made a manager) may decide; whoever presses is read from the
 * interaction itself, never from a message, so neither the agent's own messages nor anyone else's can approve anything.
 */

const Snowflake=z.string().regex(/^\d{5,25}$/);
export const CardRecord=z.object({
 messages:z.array(z.object({channelId:Snowflake,messageId:Snowflake})).max(10).default([]),
 /** Hash of what the messages show now, so they are edited only when something changed. */
 shown:z.string().max(100).default(''),
 /** Failed attempts to post it; given up after a few so a refused DM is not retried forever. */
 attempts:z.number().int().nonnegative().default(0),
 /** Set when the decision was made in Discord; otherwise a decision is shown as made in the web console. */
 decided:z.object({action:z.enum(['approve','reject']),user:z.string().max(30),reason:z.string().max(500).optional()}).nullable().default(null),
 at:z.number(),
});
export type CardRecord=z.infer<typeof CardRecord>;
const Saved=z.object({items:z.record(z.string(),CardRecord)});

export const cardColors={pending:0xf0b232,busy:0x5865f2,good:0x23a55a,bad:0xda373c,neutral:0x80848e} as const;
export const ephemeral=(content:string)=>({type:4,data:{content,flags:64,allowed_mentions:{parse:[]}}});
export const cardHash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32);
export const modalValue=(interaction:Interaction,id:string)=>interaction.data.components?.flatMap(row=>row.components).find(item=>item.custom_id===id)?.value?.trim()??'';
export const managersOnly='이 승인 요청은 소유자 또는 Discord 관리자만 처리할 수 있습니다.';
/** The principal a Discord manager's decision runs under: the owner's authority, recorded as "discord:<user id>" in the audit. */
export const discordManagerPrincipal=(userId:string):Principal=>({id:'discord:'+userId,kind:'owner',delegated:true,permissions:[],prefixes:[]});
/** A Discord channel id from a session's external reference (a thread or forum post is its own channel; "#…" suffixes are dropped). */
export const channelOf=(ref:string|null|undefined)=>{const id=(ref??'').split('#')[0]!;return Snowflake.safeParse(id).success?id:null;};

export interface CardSource<T> {
 list():Promise<T[]>;
 id(item:T):string;
 /** Waiting for a decision: posted when it has no message yet. */
 pending(item:T):boolean;
 /** False while it should not be posted yet (e.g. a plan the owner is looking at in the web console right now). */
 ready?(item:T,now:number):boolean;
 /** The Discord channel of the conversation that asked for it, or null for the managers' DMs. */
 origin(item:T):Promise<string|null>;
 render(item:T,record:CardRecord):Record<string,unknown>;
}
export interface DiscordCardOptions {
 /** Who may decide, and whom to DM when the request did not come from a Discord conversation. */
 isManager:(userId:string)=>boolean;
 intervalMs?:number;
 now?:()=>number;
 onError?:(error:unknown)=>void;
}

export class DiscordCards<T> {
 bridge:DiscordBridge|undefined;
 #items=new Map<string,CardRecord>();
 #loaded=false;
 #serial:Promise<unknown>=Promise.resolve();
 #timer:NodeJS.Timeout|undefined;
 #soon:NodeJS.Timeout|undefined;
 #closed=false;
 constructor(readonly store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>},readonly file:string,readonly source:CardSource<T>,readonly options:DiscordCardOptions){}

 attach(bridge:DiscordBridge){
  this.bridge=bridge;
  if(!this.#timer&&!this.#closed){
   const tick=()=>{this.#timer=setTimeout(()=>{void this.sync().finally(()=>{if(!this.#closed)tick();});},this.options.intervalMs??5_000);this.#timer.unref?.();};
   tick();
  }
  void this.sync();
 }
 /** A change happened: sync soon, once for a burst of changes. */
 poke(){if(this.#soon||this.#closed)return;this.#soon=setTimeout(()=>{this.#soon=undefined;void this.sync();},30);this.#soon.unref?.();}
 async close(){this.#closed=true;clearTimeout(this.#timer);clearTimeout(this.#soon);this.#timer=undefined;await this.#serial;}
 now(){return (this.options.now??Date.now)();}
 report(error:unknown){try{this.options.onError?.(error);}catch{/* an observer never breaks the loop */}}
 record(id:string){return this.#items.get(id);}

 /** Runs `task` after everything queued before it, so reads and writes of the records never interleave. */
 run<R>(task:()=>Promise<R>):Promise<R>{
  const next=this.#serial.then(async()=>{await this.#load();return task();});
  this.#serial=next.catch(()=>{});
  return next;
 }
 async #load(){
  if(this.#loaded)return;
  this.#loaded=true;
  try{
   const text=await this.store.get(this.file);
   const parsed=text===undefined?undefined:Saved.safeParse(JSON.parse(text));
   if(parsed?.success)for(const [id,item] of Object.entries(parsed.data.items))this.#items.set(id,item);
  }catch{this.report(new Error('Discord 카드 기록('+this.file+')을 읽지 못했습니다. 새로 시작합니다.'));}
 }
 async #save(){
  const entries=[...this.#items.entries()].sort((a,b)=>b[1].at-a[1].at).slice(0,100);
  this.#items=new Map(entries);
  try{await this.store.set(this.file,JSON.stringify({items:Object.fromEntries(entries)}));}catch(error){this.report(error);}
 }

 /** Posts the waiting requests not posted yet and edits every message whose request changed. Never throws. */
 sync():Promise<void>{
  return this.run(async()=>{
   const bridge=this.bridge;
   if(this.#closed||!bridge?.available())return;
   let items:T[];
   try{items=await this.source.list();}catch(error){this.report(error);return;}
   let changed=false;
   const byId=new Map(items.map(item=>[this.source.id(item),item]));
   for(const item of items){
    if(!this.source.pending(item))continue;
    const id=this.source.id(item);
    let record=this.#items.get(id);
    if(record&&(record.messages.length||record.attempts>=3))continue;
    if(!record&&this.source.ready&&!this.source.ready(item,this.now()))continue;
    let origin:string|null=null;
    try{origin=await this.source.origin(item);}catch{origin=null;}
    const managers=bridge.allowedUsers().filter(user=>this.options.isManager(user));
    // No one to ask in Discord: the web console still has it, and it is posted once someone is a manager.
    if(!origin&&!managers.length)continue;
    record??=CardRecord.parse({at:this.now()});
    this.#items.set(id,record);
    changed=true;
    const body=this.source.render(item,record),targets:{channelId:string;users:readonly string[]}[]=[];
    if(origin)targets.push({channelId:origin,users:managers});
    else for(const user of managers.slice(0,5)){try{targets.push({channelId:await bridge.openDm(user),users:[user]});}catch(error){this.report(error);}}
    for(const {channelId,users} of targets){
     try{record.messages.push({channelId,messageId:await bridge.send(channelId,mentionCard(body,users))});}
     catch(error){this.report(error);}
    }
    if(record.messages.length)record.shown=cardHash(body);
    else record.attempts++;
   }
   for(const [id,record] of this.#items){
    const item=byId.get(id);
    if(!item){
     // No longer kept by its service: nothing more will change on it.
     if(this.now()-record.at>8*24*60*60*1000){this.#items.delete(id);changed=true;}
     continue;
    }
    if(!record.messages.length)continue;
    const body=this.source.render(item,record),shown=cardHash(body);
    if(shown===record.shown)continue;
    let ok=true;
    for(const message of record.messages){try{await bridge.edit(message.channelId,message.messageId,body);}catch(error){ok=false;this.report(error);}}
    // A failed edit is tried again on the next pass.
    if(ok){record.shown=shown;changed=true;}
   }
   if(changed)await this.#save();
  }).catch(error=>{this.report(error);});
 }

 /**
  * Remembers a decision made in Discord (and the message it was made on, if not followed yet), then brings the cards up to date. It is
  * noted before the service is called (so the card never shows it as decided in the web console meanwhile) and cleared again (null) when
  * the service refused it.
  */
 async decided(id:string,decided:CardRecord['decided'],interaction:Interaction,sync=true){
  await this.run(async()=>{
   const record=this.#items.get(id)??CardRecord.parse({at:this.now()});
   record.decided=decided;
   const message=interaction.message?.id;
   if(message&&!record.messages.some(item=>item.messageId===message)&&record.messages.length<10)record.messages.push({channelId:interaction.channel_id,messageId:message});
   this.#items.set(id,record);
   await this.#save();
  });
  if(sync)await this.sync();
 }
}
