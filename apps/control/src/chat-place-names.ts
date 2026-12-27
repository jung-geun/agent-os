import {z} from 'zod';
import type {NativeOrigin} from '@agent-os/contracts/native-agent';

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
const Id=z.string().regex(/^\d{5,25}$/);
const Entry=z.object({name:z.string().max(100).nullable(),parent:Id.nullable(),guild:Id.nullable(),type:z.number().int()});
type Entry=z.infer<typeof Entry>;
const File=z.object({channels:z.record(z.string(),Entry).catch({}),guilds:z.record(z.string(),z.string().max(100)).catch({})});
/** Discord's category channel type: what a channel's `parent_id` names when the channel sits in a category. */
const categoryType=4;
/** Threads (public, private, announcement): a forum post is one, and its parent is the forum, whose parent is the category. */
const threadTypes=new Set([10,11,12]);

/**
 * The names Discord gives channels, their categories and servers now, by id, as the gateway tells them (GUILD_CREATE on every
 * connect lists a server's channels and active threads; GUILD_UPDATE, CHANNEL_CREATE/UPDATE and THREAD_CREATE/UPDATE follow
 * renames). Conversations keep the origin their messages were recorded with (immutable events), so a renamed channel or category
 * is shown by looking its id up here when a session is read (`resolve`); the stored names count only for ids not known here.
 * Kept in the private store (`native-discord-places.json`) so a restart shows the new names before the bot reconnects; a generation
 * that is not connected (zero-downtime update) reads the file again now and then, since only the leader hears the gateway.
 */
export class DiscordPlaceNames {
 #channels=new Map<string,Entry>();
 #guilds=new Map<string,string>();
 #loaded:Promise<void>|undefined;
 #save:NodeJS.Timeout|undefined;
 #changed=new Set<string>();
 #listeners=new Set<(ids:ReadonlySet<string>)=>void>();
 /** Whether this process heard the gateway itself (then its memory is newer than the file). */
 #live=false;
 #readAt=0;
 constructor(readonly store:Store,readonly options:{file?:string;max?:number;saveMs?:number;rereadMs?:number;now?:()=>number}={}){}
 get #file(){return this.options.file??'native-discord-places.json';}
 #now(){return this.options.now?.()??Date.now();}
 load():Promise<void>{
  return this.#loaded??=this.#read();
 }
 async #read(){
  this.#readAt=this.#now();
  const text=await this.store.get(this.#file).catch(()=>undefined);
  if(typeof text!=='string'||this.#live)return;
  let parsed:z.infer<typeof File>|undefined;
  try{const value=File.safeParse(JSON.parse(text));if(value.success)parsed=value.data;}catch{/* a damaged file is only a cache: start empty */}
  if(!parsed||this.#live)return;
  this.#channels.clear();this.#guilds.clear();
  for(const [id,entry] of Object.entries(parsed.channels)){const ok=Entry.safeParse(entry);if(ok.success&&Id.safeParse(id).success)this.#channels.set(id,ok.data);}
  for(const [id,name] of Object.entries(parsed.guilds))if(Id.safeParse(id).success)this.#guilds.set(id,name);
 }
 /** Called with the ids (channels, and servers) whose names changed, once the change is saved; a moment after the last of a burst. */
 subscribe(listener:(ids:ReadonlySet<string>)=>void):()=>void{this.#listeners.add(listener);return ()=>this.#listeners.delete(listener);}

 /** A channel or thread as Discord sent it (a gateway event, a REST answer); `guildId` for the channels of a GUILD_CREATE. True when a name or place changed. */
 channel(raw:unknown,guildId?:string):boolean{
  const value=z.object({id:Id,type:z.number().int(),name:z.string().nullish(),parent_id:Id.nullish(),guild_id:Id.nullish()}).safeParse(raw);
  if(!value.success)return false;
  this.#live=true;
  const {id,type}=value.data,before=this.#channels.get(id);
  const next:Entry={
   name:value.data.name!=null?value.data.name.slice(0,100):before?.name??null,
   parent:value.data.parent_id===undefined?before?.parent??null:value.data.parent_id,
   guild:value.data.guild_id??guildId??before?.guild??null,type,
  };
  if(before&&before.name===next.name&&before.parent===next.parent&&before.guild===next.guild&&before.type===next.type)return false;
  this.#channels.delete(id);this.#channels.set(id,next);
  const max=this.options.max??3000;
  while(this.#channels.size>max)this.#channels.delete(this.#channels.keys().next().value!);
  // Only a change of something already known is a rename; the first sight of a channel is news only to the file.
  this.#dirty(before?id:null);
  return !!before;
 }
 /** A server's name (GUILD_CREATE, GUILD_UPDATE). True when it changed. */
 guild(raw:unknown):boolean{
  const value=z.object({id:Id,name:z.string().min(1)}).safeParse(raw);
  if(!value.success)return false;
  this.#live=true;
  const {id}=value.data,name=value.data.name.slice(0,100),before=this.#guilds.get(id);
  if(before===name)return false;
  this.#guilds.set(id,name);
  this.#dirty(typeof before==='string'?id:null);
  return typeof before==='string';
 }
 parentId(id:string):string|undefined{return this.#channels.get(id)?.parent??undefined;}
 channelType(id:string):number|undefined{return this.#channels.get(id)?.type;}
 channelName(id:string):string|undefined{return this.#channels.get(id)?.name??undefined;}
 guildName(id:string|undefined):string|undefined{return id?this.#guilds.get(id):undefined;}
 /** The name of the category a channel sits in: its own parent, or for a thread or forum post its parent channel's. */
 categoryName(id:string):string|undefined{
  let entry=this.#channels.get(id);
  if(entry&&threadTypes.has(entry.type))entry=entry.parent?this.#channels.get(entry.parent):undefined;
  const parent=entry?.parent?this.#channels.get(entry.parent):undefined;
  return parent?.type===categoryType&&parent.name?parent.name:undefined;
 }
 /** A Discord server channel origin with the names Discord has now (and its category); any other origin as it is. */
 resolve(origin:NativeOrigin):NativeOrigin{
  if(!this.#live&&this.#now()-this.#readAt>(this.options.rereadMs??10_000)){this.#readAt=this.#now();void this.#read();}
  if(origin.platform||origin.kind!=='guild')return origin;
  const channelName=this.channelName(origin.channelId),guildName=this.guildName(origin.guildId)??this.guildName(this.#channels.get(origin.channelId)?.guild??undefined),categoryName=this.categoryName(origin.channelId);
  if(!channelName&&!guildName&&!categoryName)return origin;
  return {...origin,...channelName?{channelName}:{},...guildName?{guildName}:{},...categoryName?{categoryName}:{}};
 }
 /** Settles the pending save now (tests, shutdown). */
 async flush(){if(this.#save){clearTimeout(this.#save);this.#save=undefined;await this.#write();}}
 #dirty(renamed:string|null){
  if(renamed)this.#changed.add(renamed);
  if(this.#save)return;
  this.#save=setTimeout(()=>{this.#save=undefined;void this.#write();},this.options.saveMs??1000);
  this.#save.unref?.();
 }
 async #write(){
  const changed=new Set(this.#changed);this.#changed.clear();
  try{await this.store.set(this.#file,JSON.stringify({channels:Object.fromEntries(this.#channels),guilds:Object.fromEntries(this.#guilds)}));}catch{/* only a cache: the names come again on the next connect */}
  if(changed.size)for(const listener of this.#listeners){try{listener(changed);}catch{/* a listener's trouble is its own */}}
 }
}
