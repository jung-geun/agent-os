import {z} from 'zod';
import {discordEmailNote,discordMembersIntentHint,type NativeDiscordUser,type NativeDiscordUserList} from '@agent-os/contracts/native-discord-users';
import type {PrivateStore} from './config.ts';

/**
 * The directory of Discord users: everyone the bot has seen (a direct message, a server message, a command or a click), also those it
 * refused because they are not allowed, so the owner can pick them from a list of names instead of typing ids. Only identity is kept
 * (names, avatar, counts, the last place); never the text of a message. Names of listed ids and server members are asked of Discord.
 * A bot cannot read e-mail addresses: that needs the user's own OAuth2 authorization with the `email` scope.
 */
export const usersFile='native-discord-users.json';
const maxUsers=500,lookupTtlMs=10*60_000,failedTtlMs=60_000,guildsTtlMs=5*60_000,maxGuilds=10,maxListed=40,maxShown=100;
const Id=z.string().regex(/^\d{5,25}$/);
const Known=z.object({
 id:Id,username:z.string().max(100).nullable().catch(null),globalName:z.string().max(100).nullable().catch(null),avatar:z.string().max(64).nullable().catch(null),bot:z.boolean().catch(false),
 nicks:z.array(z.object({guildId:Id,guildName:z.string().max(100).nullable().catch(null),nick:z.string().max(100)})).max(10).catch([]),
 firstSeen:z.number(),lastSeen:z.number(),messageCount:z.number().int().nonnegative().catch(0),lastAddressed:z.number().nullable().catch(null),
 lastGuildId:Id.nullable().catch(null),lastGuildName:z.string().max(100).nullable().catch(null),lastChannelName:z.string().max(100).nullable().catch(null),dm:z.boolean().catch(false),
});
type Known=z.infer<typeof Known>;
const Raw=z.object({id:Id,username:z.string().max(100).nullish(),global_name:z.string().max(100).nullish(),avatar:z.string().max(64).nullish(),bot:z.boolean().nullish()});
const GuildList=z.array(z.object({id:Id,name:z.string()}));
const MemberHit=z.object({user:Raw,nick:z.string().max(100).nullish()});

/** One sighting of a user, taken from a gateway event. */
export interface Sighting {id:string;username?:string|null;globalName?:string|null;avatar?:string|null;nick?:string|null;guildId?:string;channelId?:string;/** The user spoke to the bot itself (DM, mention, command, click). */addressed:boolean}
/** A GET to Discord's REST API; absent while the bot is not connected. */
export type UserRest=(path:string)=>Promise<{status:number;body:unknown}>;
interface Resolved {user:z.infer<typeof Raw>|null;nicks:{guildId:string;guildName:string|null;nick:string}[]}

export class DiscordUsers {
 #users=new Map<string,Known>();
 #loaded:Promise<void>|undefined;
 #chain:Promise<unknown>=Promise.resolve();
 #timer:NodeJS.Timeout|undefined;
 #dirty=false;
 #writing:Promise<void>=Promise.resolve();
 #cache=new Map<string,{until:number;value:Promise<Resolved>}>();
 #guilds:{until:number;value:Promise<{id:string;name:string}[]>}|undefined;
 constructor(readonly store:PrivateStore,readonly options:{now?:()=>number;onError?:(message:string)=>void;writeDelayMs?:number}={}){}
 #now(){return (this.options.now??Date.now)();}

 #load(){
  this.#loaded??=(async()=>{
   try{
    const text=await this.store.get(usersFile);
    const list=text===undefined?[]:z.array(z.unknown()).catch([]).parse((JSON.parse(text) as {users?:unknown}).users);
    for(const item of list){const parsed=Known.safeParse(item);if(parsed.success)this.#users.set(parsed.data.id,parsed.data);}
   }catch{/* A damaged record only means starting the directory over. */}
  })();
  return this.#loaded;
 }

 /** Records a sighting. Never throws; the bot's own message loop must not depend on the directory. */
 observe(sighting:Sighting):Promise<void>{
  const run=this.#chain.then(async()=>{
   await this.#load();
   const now=this.#now(),old=this.#users.get(sighting.id);
   const next:Known=old?{...old,nicks:old.nicks.map(item=>({...item}))}:{id:sighting.id,username:null,globalName:null,avatar:null,bot:false,nicks:[],firstSeen:now,lastSeen:now,messageCount:0,lastAddressed:null,lastGuildId:null,lastGuildName:null,lastChannelName:null,dm:false};
   if(sighting.username)next.username=sighting.username.slice(0,100);
   if(sighting.globalName!==undefined)next.globalName=sighting.globalName?sighting.globalName.slice(0,100):null;
   if(sighting.avatar!==undefined)next.avatar=sighting.avatar?sighting.avatar.slice(0,64):null;
   if(sighting.guildId&&sighting.nick!==undefined){
    const rest=next.nicks.filter(item=>item.guildId!==sighting.guildId);
    const known=next.nicks.find(item=>item.guildId===sighting.guildId);
    next.nicks=[...rest,...sighting.nick?[{guildId:sighting.guildId,guildName:known?.guildName??null,nick:sighting.nick.slice(0,100)}]:[]].slice(-10);
   }
   next.lastSeen=now;next.messageCount++;
   if(sighting.addressed)next.lastAddressed=now;
   next.dm=!sighting.guildId;
   if(sighting.guildId){if(next.lastGuildId!==sighting.guildId)next.lastGuildName=null;next.lastGuildId=sighting.guildId;}else{next.lastGuildId=null;next.lastGuildName=null;next.lastChannelName=null;}
   this.#users.delete(sighting.id);this.#users.set(sighting.id,next);
   if(this.#users.size>maxUsers){
    const oldest=[...this.#users.values()].sort((a,b)=>a.lastSeen-b.lastSeen)[0]!;
    this.#users.delete(oldest.id);
   }
   this.#schedule();
  }).catch(()=>this.options.onError?.('Discord 사용자 목록을 기록하지 못했습니다.'));
  this.#chain=run;
  return run;
 }

 /** The server and channel names a user was last seen in, once they are known. */
 setPlace(id:string,place:{guildId?:string;guildName?:string;channelName?:string}):Promise<void>{
  const run=this.#chain.then(async()=>{
   await this.#load();
   const user=this.#users.get(id);
   if(!user||!place.guildId||user.lastGuildId!==place.guildId)return;
   if(place.guildName)user.lastGuildName=place.guildName.slice(0,100);
   if(place.channelName)user.lastChannelName=place.channelName.slice(0,100);
   if(place.guildName){const nick=user.nicks.find(item=>item.guildId===place.guildId);if(nick)nick.guildName=place.guildName.slice(0,100);}
   this.#schedule();
  }).catch(()=>{});
  this.#chain=run;
  return run;
 }

 #schedule(){
  this.#dirty=true;
  if(this.#timer)return;
  this.#timer=setTimeout(()=>{this.#timer=undefined;void this.flush();},this.options.writeDelayMs??1_000);
  this.#timer.unref();
 }

 /** Writes the directory now if it changed. */
 async flush():Promise<void>{
  await this.#chain;
  if(this.#timer){clearTimeout(this.#timer);this.#timer=undefined;}
  this.#writing=this.#writing.then(async()=>{
   if(!this.#dirty)return;
   this.#dirty=false;
   try{await this.store.set(usersFile,JSON.stringify({users:[...this.#users.values()]}));}
   catch{this.#dirty=true;this.options.onError?.('Discord 사용자 목록을 저장하지 못했습니다.');}
  });
  await this.#writing;
 }

 /** What the directory holds, newest first. */
 async known():Promise<Known[]>{await this.#chain;await this.#load();return [...this.#users.values()].sort((a,b)=>b.lastSeen-a.lastSeen).map(item=>({...item,nicks:item.nicks.map(nick=>({...nick}))}));}

 #guildList(rest:UserRest){
  const now=this.#now();
  if(!this.#guilds||this.#guilds.until<=now){
   const entry:{until:number;value:Promise<{id:string;name:string}[]>}={until:now+guildsTtlMs,value:Promise.resolve([])};
   entry.value=rest('/users/@me/guilds?limit=200').then(response=>response.status===200?GuildList.catch([]).parse(response.body):[]).catch(()=>[]).then(list=>{if(!list.length)entry.until=this.#now()+failedTtlMs;return list.slice(0,maxGuilds);});
   this.#guilds=entry;
  }
  return this.#guilds.value;
 }

 /** The user from Discord by id, with the server nickname in each of the bot's servers; kept for ten minutes (a failure for one). */
 #resolve(id:string,rest:UserRest):Promise<Resolved>{
  const now=this.#now(),cached=this.#cache.get(id);
  if(cached&&cached.until>now)return cached.value;
  const entry:{until:number;value:Promise<Resolved>}={until:now+lookupTtlMs,value:Promise.resolve({user:null,nicks:[]})};
  entry.value=(async()=>{
   const response=await rest('/users/'+id);
   const user=response.status===200?Raw.safeParse(response.body):undefined;
   if(!user?.success){entry.until=this.#now()+failedTtlMs;return {user:null,nicks:[]};}
   const guilds=await this.#guildList(rest);
   const nicks:Resolved['nicks']=[];
   for(const guild of guilds){
    const member=await rest(`/guilds/${guild.id}/members/${id}`).catch(()=>undefined);
    const parsed=member?.status===200?MemberHit.safeParse(member.body):undefined;
    if(parsed?.success&&parsed.data.nick)nicks.push({guildId:guild.id,guildName:guild.name,nick:parsed.data.nick});
   }
   return {user:user.data,nicks};
  })().catch(()=>{entry.until=this.#now()+failedTtlMs;return {user:null,nicks:[]};});
  this.#cache.set(id,entry);
  if(this.#cache.size>200)this.#cache.delete(this.#cache.keys().next().value!);
  return entry.value;
 }

 /**
  * The users to pick from. Without a query: the listed (allowed and manager) ids resolved by name, then everyone the bot has seen.
  * With a query: matches among those, plus the members of the bot's servers when Discord lets the bot search them.
  */
 async view(options:{query?:string;allowed:readonly string[];managers:readonly string[];rest?:UserRest}):Promise<NativeDiscordUserList>{
  const query=(options.query??'').trim().replace(/^@/,'').toLowerCase().slice(0,100);
  const {rest}=options,allowed=new Set(options.allowed),managers=new Set(options.managers);
  const known=await this.known();
  const entries=new Map<string,NativeDiscordUser>();
  const listed=[...new Set([...options.allowed,...options.managers])].slice(0,maxListed);
  const resolved=new Map<string,Resolved>();
  if(rest)for(let index=0;index<listed.length;index+=5)await Promise.all(listed.slice(index,index+5).map(async id=>{resolved.set(id,await this.#resolve(id,rest));}));
  const add=(user:NativeDiscordUser)=>{if(!entries.has(user.id))entries.set(user.id,user);};
  const flags=(id:string)=>({allowed:allowed.has(id),manager:allowed.has(id)&&managers.has(id)});
  for(const item of known)add(this.#present(item,resolved.get(item.id),flags(item.id),'seen'));
  for(const id of listed)if(!entries.has(id))add(this.#present(undefined,resolved.get(id),flags(id),'lookup',id));
  let guildSearch:NativeDiscordUserList['guildSearch']={state:rest?'skipped':'not_connected',hint:rest?null:'Discord에 연결되면 사용자 이름을 불러오고 서버 멤버를 찾을 수 있습니다.'};
  if(query&&rest){
   const guilds=await this.#guildList(rest);
   let ok=0,refused=0;
   const names=new Map(guilds.map(guild=>[guild.id,guild.name]));
   await Promise.all(guilds.map(async guild=>{
    const response=await rest(`/guilds/${guild.id}/members/search?query=${encodeURIComponent(query)}&limit=10`).catch(()=>undefined);
    if(!response)return;
    if(response.status===403){refused++;return;}
    const list=response.status===200?z.array(z.unknown()).catch([]).parse(response.body):undefined;
    if(!list)return;
    ok++;
    for(const raw of list){
     const hit=MemberHit.safeParse(raw);
     if(!hit.success)continue;
     const {user,nick}=hit.data,nicks=nick?[{guildId:guild.id,guildName:names.get(guild.id)??null,nick}]:[];
     const existing=entries.get(user.id);
     if(existing){
      if(nicks.length&&!existing.nicks.some(item=>item.guildId===guild.id))entries.set(user.id,{...existing,nicks:[...existing.nicks,...nicks]});
      continue;
     }
     add(this.#present(undefined,{user,nicks},flags(user.id),'guild',user.id));
    }
   }));
   guildSearch=ok>0?{state:'ok',hint:null}:refused>0?{state:'intent_missing',hint:discordMembersIntentHint}:{state:'unavailable',hint:guilds.length?'Discord에서 서버 멤버를 찾지 못했습니다.':'봇이 들어간 서버가 없어 멤버를 찾을 수 없습니다.'};
  }
  const matches=(user:NativeDiscordUser)=>!query||[user.id,user.username,user.globalName,...user.nicks.map(item=>item.nick)].some(value=>value?.toLowerCase().includes(query));
  const order=(user:NativeDiscordUser)=>user.lastSeen?Date.parse(user.lastSeen):0;
  let users=[...entries.values()].filter(matches);
  // Listed users first (they are what the form shows), then by when they were last seen.
  users.sort((a,b)=>Number(b.allowed)-Number(a.allowed)||order(b)-order(a));
  users=users.slice(0,query?25:maxShown+listed.length);
  return {users,guildSearch,emailNote:discordEmailNote};
 }

 /** One user by id (the form resolves an id typed by hand). */
 async one(id:string,options:{allowed:readonly string[];managers:readonly string[];rest?:UserRest}):Promise<NativeDiscordUser>{
  const known=(await this.known()).find(item=>item.id===id);
  const resolved=options.rest?await this.#resolve(id,options.rest):undefined;
  const allowed=options.allowed.includes(id);
  return this.#present(known,resolved,{allowed,manager:allowed&&options.managers.includes(id)},known?'seen':'lookup',id);
 }

 #present(known:Known|undefined,resolved:Resolved|undefined,flag:{allowed:boolean;manager:boolean},source:NativeDiscordUser['source'],id=known?.id??''):NativeDiscordUser{
  const fresh=resolved?.user;
  const username=fresh?.username??known?.username??null,globalName=fresh?fresh.global_name??null:known?.globalName??null;
  const avatar=fresh?fresh.avatar??null:known?.avatar??null;
  const nicks=[...(known?.nicks??[])];
  for(const nick of resolved?.nicks??[]){const index=nicks.findIndex(item=>item.guildId===nick.guildId);if(index>=0)nicks[index]={...nicks[index]!,...nick};else nicks.push(nick);}
  const place=!known?null:known.dm?'DM':known.lastGuildId?(known.lastGuildName??'서버 '+known.lastGuildId)+(known.lastChannelName?' · #'+known.lastChannelName:''):null;
  const iso=(value:number|null|undefined)=>value?new Date(value).toISOString():null;
  return {
   id,displayName:username?(globalName&&globalName!==username?`${globalName} (@${username})`:'@'+username):globalName??id,
   username,globalName,resolved:!!username||!!globalName,
   avatarUrl:avatar&&/^[a-z0-9_]{1,64}$/i.test(avatar)?`https://cdn.discordapp.com/avatars/${id}/${avatar}.${avatar.startsWith('a_')?'gif':'png'}?size=64`:null,
   bot:fresh?.bot??known?.bot??false,nicks,source,
   firstSeen:iso(known?.firstSeen),lastSeen:iso(known?.lastSeen),messageCount:known?.messageCount??0,lastAddressed:iso(known?.lastAddressed),lastPlace:place,...flag,
  };
 }
}

/** What a gateway MESSAGE_CREATE or INTERACTION_CREATE says about its sender (read loosely: this never decides whether to answer). */
const Sender=z.object({id:Id,username:z.string().nullish().catch(null),global_name:z.string().nullish().catch(null),avatar:z.string().nullish().catch(null),bot:z.boolean().nullish().catch(null)});
const Event=z.object({
 channel_id:Id.optional().catch(undefined),guild_id:Id.optional().catch(undefined),webhook_id:z.unknown().optional(),
 author:Sender.optional().catch(undefined),user:Sender.optional().catch(undefined),
 member:z.object({nick:z.string().nullish().catch(null),user:Sender.optional().catch(undefined)}).optional().catch(undefined),
 mentions:z.array(z.object({id:z.string()})).optional().catch(undefined),
});
/** The sighting in a gateway event; null for bots, webhooks and anything without a user. */
export function sightingOf(type:'MESSAGE_CREATE'|'INTERACTION_CREATE',data:unknown,botId:string):(Sighting&{channelId?:string})|null{
 const event=Event.safeParse(data);
 if(!event.success)return null;
 const value=event.data;
 const user=type==='MESSAGE_CREATE'?value.author:value.member?.user??value.user;
 if(!user||user.bot||user.id===botId||value.webhook_id)return null;
 const mentioned=value.mentions?.some(item=>item.id===botId)===true;
 return {id:user.id,username:user.username??undefined,globalName:user.global_name,avatar:user.avatar,...value.guild_id?{nick:value.member?.nick??null,guildId:value.guild_id}:{},...value.channel_id?{channelId:value.channel_id}:{},addressed:type==='INTERACTION_CREATE'||!value.guild_id||mentioned};
}
