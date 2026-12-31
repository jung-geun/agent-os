import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {ProjectAccess,ProjectDiscordChoice,ProjectDiscordForumProblem,ProjectState} from '@agent-os/contracts/projects';
import {boardTagNames,createdTags,forumTypes} from './discord-forum.ts';
import {clip,oneLine} from './discord-live.ts';

/*
 * Projects in Discord (docs/orchestrators.md §14). The owner chooses one existing channel as a project's main conversation (`main`):
 * messages there reach the orchestrator under the ordinary channel, user and mention rules plus the project's access; its answers,
 * questions and completion lines come back there; its workers get threads of the channel, and a public thread people open in it is a
 * task conversation of the project. Nothing is created for it but threads.
 *
 * Links made before that keep what they had (step O5): a project talks in one Discord text channel: its conversation is bound
 * to that channel (project-discord.ts), so a message there goes to the project's task orchestrator and its answers, intermediate
 * replies and questions come back there. Its workers ("서브 에이전트") and the work handed to it get posts in the forum
 * "<channel>-task" of the same category: found by that name, else created by the bot with the channel's own permission overwrites
 * (a private channel's lock carries over). A post there is a work thread of the project's conversation: what is written in it goes
 * to the project and its run is shown in that post; a worker's post manages that worker (discord-forum.ts).
 * When the forum cannot be had (no Manage Channels, a server without forums, the forum deleted) the project channel is told once
 * and the project works in its channel alone.
 */

/** A project linked to a Discord text channel, as the Discord side needs it. */
export interface ProjectChannelLink {
 projectId:string;slug:string;name:string;sessionId:string;state:ProjectState;access:ProjectAccess;
 guildId:string;channelId:string|null;/** The owner chose channelId as the main conversation. */main?:boolean;/** Threads the owner opened for task conversations of the web. */threads?:readonly string[];categoryId?:string|null;forumId:string|null;forumProblem:ProjectDiscordForumProblem|null;
}
/** What the project side asks of Discord. Nothing here creates, renames or deletes a channel. */
export interface ProjectChannelResolver {
 /** A text channel the bot answers in under the Discord settings; an AppError the owner can act on otherwise. */
 resolve(channelId:string):Promise<{guildId:string;channelId:string;name:string;requireMention:boolean}>;
 /** The text channels the bot can see, for the owner to choose from. */
 channels():Promise<Omit<ProjectDiscordChoice,'projectName'>[]>;
 announce(channelId:string,text:string):Promise<void>;
 openThread(channelId:string,name:string):Promise<string>;
 /** There are completion lines to send (pendingReports). */
 reports():void;
}
export interface ProjectReport {id:string;channelId:string;body:string}
/** The project side (project-discord.ts ProjectDiscordLinks) as the Discord channel uses it. */
export interface DiscordProjectHost {
 /** The linked projects (kept in memory, synchronous). */
 links():readonly ProjectChannelLink[];
 /** Called after a link was made, changed or removed. */
 onChange(listener:()=>void):()=>void;
 /** Whether projects get their "<channel>-task" forum (projects.discordTaskForum). */
 taskForums():boolean;
 setForum(projectId:string,forumId:string|null,problem:ProjectDiscordForumProblem|null):Promise<void>;
 /** The project's channel is gone (deleted): the project is unlinked; its conversation goes on in the web. */
 channelGone(projectId:string,placeId:string):Promise<void>;
 /** Why this Discord user (an allowed one) may not talk to the project (its access, its state), or null. */
 refusal(link:ProjectChannelLink,user:{userId:string;manager:boolean}):string|null;
 /** The message a run of the project's conversation started with (a hand-over's text), or null. */
 runText(runId:string):Promise<string|null>;
 /** A main channel was renamed in Discord (shown by name on the web). */
 renamed?(projectId:string,channelId:string,name:string):Promise<void>;
 /** Completion lines of workers for the main channel that Discord has not taken yet, and that it took one. */
 pendingReports?():Promise<ProjectReport[]>;
 reportSent?(id:string):Promise<void>;
 /** The Discord side, for linking channels. */
 attach(discord:ProjectChannelResolver):void;
}

export type DiscordRest=(method:'GET'|'POST'|'PATCH',path:string,body?:object)=>Promise<{status:number;body:unknown}>;
const Snowflake=z.string().regex(/^\d{5,25}$/);
/** Text and announcement channels. */
const mainChannelTypes=new Set([0,5]);
const Overwrite=z.object({id:Snowflake,type:z.union([z.number().int(),z.string()]),allow:z.string().regex(/^\d{1,25}$/),deny:z.string().regex(/^\d{1,25}$/)});
type Overwrite=z.infer<typeof Overwrite>;
const TextChannel=z.object({id:Snowflake,type:z.number().int(),guild_id:Snowflake.nullish(),name:z.string().max(200).nullish(),parent_id:Snowflake.nullish(),permission_overwrites:z.array(Overwrite).max(500).optional()}).loose();
export type TextChannel=z.infer<typeof TextChannel>;
const GuildChannels=z.array(z.object({id:Snowflake,type:z.number().int(),name:z.string().max(200).nullish(),parent_id:Snowflake.nullish()}).loose()).max(1000);
const Created=z.object({id:Snowflake}).loose();
/** The forum of a project channel: "<channel>-task" (Discord channel names are lower case with hyphens: agent-os → agent-os-task). */
export function taskForumName(channelName:string){return (channelName.trim().toLowerCase().replace(/\s+/g,'-')||'project').slice(0,95)+'-task';}
const same=(a:string|null|undefined,b:string)=>(a??'').trim().toLowerCase()===b.toLowerCase();

const bit=(n:number)=>1n<<BigInt(n);
/** What the invite link gives the bot in channels (discord-channel.ts invitePermissions), so a copy limited to them is always allowed. */
const channelBits=bit(6)|bit(10)|bit(11)|bit(14)|bit(15)|bit(16)|bit(35)|bit(38);
const keep=(overwrites:readonly Overwrite[],mask:bigint|null)=>overwrites.map(item=>({id:item.id,type:Number(item.type),allow:String(mask===null?BigInt(item.allow):BigInt(item.allow)&mask),deny:String(mask===null?BigInt(item.deny):BigInt(item.deny)&mask)}));

export type ForumOutcome={forumId:string;created:boolean}|{problem:'denied'|'unsupported'}|{error:string};
/**
 * The project channel's forum: a forum (or media channel) of the same category named "<channel>-task" is used as it is; else one is
 * created with the channel's permission overwrites and AgentOS's tags. Discord lets a bot set only overwrites within its own
 * permissions: when the full copy is refused, the copy is tried once more limited to what the bot was invited with (the lock of a
 * private channel, a deny of View Channel, stays). 403 twice: the bot may not create channels. 400: the server cannot have forums.
 */
export async function findOrCreateTaskForum(rest:DiscordRest,channel:TextChannel):Promise<ForumOutcome>{
 const guildId=channel.guild_id;
 if(!guildId)return {error:'서버 채널이 아닙니다.'};
 const name=taskForumName(channel.name??channel.id),parent=channel.parent_id??null;
 const listed=await rest('GET','/guilds/'+guildId+'/channels');
 if(listed.status>=300)return {error:'Discord에서 서버 채널 목록을 읽지 못했습니다(HTTP '+listed.status+').'};
 const channels=GuildChannels.safeParse(listed.body);
 if(!channels.success)return {error:'Discord 서버 채널 목록을 읽지 못했습니다.'};
 const found=channels.data.find(item=>forumTypes.has(item.type)&&(item.parent_id??null)===parent&&same(item.name,name));
 if(found)return {forumId:found.id,created:false};
 const overwrites=channel.permission_overwrites??[];
 const body=(mask:bigint|null)=>({name,type:15,...parent?{parent_id:parent}:{},topic:clip('프로젝트 채널 #'+(channel.name??channel.id)+'의 작업 기록: 작업자(하위 에이전트)와 하달마다 게시물 하나. 게시물에 쓰면 그 작업으로 전달됩니다.',1024),
  ...overwrites.length?{permission_overwrites:keep(overwrites,mask)}:{},available_tags:[...createdTags,'asked' as const].map(key=>({name:boardTagNames[key]}))});
 let response=await rest('POST','/guilds/'+guildId+'/channels',body(null));
 if(response.status===403&&overwrites.length)response=await rest('POST','/guilds/'+guildId+'/channels',body(channelBits));
 if(response.status===403)return {problem:'denied'};
 if(response.status===400)return {problem:'unsupported'};
 if(response.status>=300)return {error:'Discord가 포럼 생성을 거절했습니다(HTTP '+response.status+').'};
 const created=Created.safeParse(response.body);
 return created.success?{forumId:created.data.id,created:true}:{error:'Discord가 만든 포럼을 읽지 못했습니다.'};
}

/** Said once in the project channel when the forum cannot be had. */
export function problemNotice(problem:ProjectDiscordForumProblem,channelName:string){
 const name='`'+taskForumName(channelName)+'`';
 if(problem==='denied')return '⚠️ 작업 기록 포럼 '+name+'을(를) 만들지 못했습니다: 봇에 "채널 관리" 권한이 없습니다. 권한을 주고 Control을 다시 시작하거나, 이 채널과 같은 카테고리에 '+name+' 포럼을 직접 만들면 그 포럼을 씁니다. 그동안 작업 게시물 없이 이 채널에서 진행합니다.';
 if(problem==='unsupported')return '⚠️ 이 서버에는 포럼 채널을 만들 수 없어(커뮤니티 서버가 아님) 작업 기록 포럼 '+name+' 없이 이 채널에서 진행합니다. 서버 설정에서 커뮤니티를 켜고 Control을 다시 시작하면 포럼을 만듭니다.';
 return '⚠️ 작업 기록 포럼이 삭제되어 이제 작업 게시물 없이 이 채널에서 진행합니다. Control을 다시 시작하거나 채널을 다시 연결하면 '+name+' 포럼을 다시 찾거나 만듭니다.';
}
export const forumNotice=(forumId:string,created:boolean)=>'🗂️ 작업 기록 포럼 <#'+forumId+'>'+(created?'을(를) 만들었습니다':'을(를) 씁니다')+'. 작업자(하위 에이전트)와 하달마다 게시물이 생기고, 게시물에 쓰면 그 작업으로 전달됩니다. 새 게시물을 올리면 이 프로젝트의 작업으로 받습니다.';
/** The first message of a hand-over's post. */
export function handoverIntro(input:{text:string;channelId:string}){
 const [, id='', body='']=/하달 #([0-9a-f]{8})[^\n]*\n([\s\S]*?)(?:\n\n\[AgentOS\] 진행·질문·완료는[\s\S]*)?$/.exec(input.text)??[];
 const task=(body||input.text).trim();
 const quoted=clip(task,900).split('\n').map(line=>'> '+line).join('\n');
 return {title:clip(oneLine('하달'+(id?' #'+id:'')+' · '+(task.split('\n')[0]??'')),90),intro:clip('📥 **메인 대화의 하달**'+(id?' #'+id:'')+' · 프로젝트 채널 <#'+input.channelId+'>\n'+quoted+'\n-# 이 게시물에 쓰면 프로젝트 대화로 전달되고 답은 이 게시물에 옵니다.',1900)};
}

/** The channel a project's main conversation may talk in; checked when the owner chooses it. */
export async function lookUpProjectChannel(rest:DiscordRest,channelId:string,rule:(guildId:string)=>{requireMention:boolean}|null){
 const response=await rest('GET','/channels/'+channelId);
 const channel=TextChannel.safeParse(response.body);
 if(response.status>=300||!channel.success||channel.data.id!==channelId||!channel.data.guild_id)throw new AppError('invalid_input','봇이 볼 수 있는 Discord 서버 채널을 고르세요.',422);
 if(!mainChannelTypes.has(channel.data.type))throw new AppError('invalid_input','본 대화는 서버의 텍스트 채널에만 연결합니다(카테고리·포럼·음성 채널·스레드는 고를 수 없습니다).',422);
 const allowed=rule(channel.data.guild_id);
 if(!allowed)throw new AppError('invalid_input','이 채널은 Discord 설정의 허용 채널에 없습니다. 설정에서 채널을 허용한 뒤 다시 고르세요.',422);
 return {guildId:channel.data.guild_id,channelId,name:channel.data.name??channelId,requireMention:allowed.requireMention};
}
/** Every text channel of the servers the bot is in, by server and category. */
export async function listProjectChannels(rest:DiscordRest,rule:(guildId:string,channelId:string)=>{requireMention:boolean}|null):Promise<Omit<ProjectDiscordChoice,'projectName'>[]>{
 const guilds=z.array(z.object({id:Snowflake,name:z.string().nullish()}).loose()).safeParse((await rest('GET','/users/@me/guilds')).body);
 if(!guilds.success)throw new AppError('conflict','Discord에서 서버 목록을 읽지 못했습니다. 잠시 뒤 다시 시도하세요.',409);
 const found:Omit<ProjectDiscordChoice,'projectName'>[]=[];
 for(const guild of guilds.data.slice(0,20)){
  const listed=GuildChannels.safeParse((await rest('GET','/guilds/'+guild.id+'/channels')).body);
  if(!listed.success)continue;
  const names=new Map(listed.data.filter(item=>item.type===4).map(item=>[item.id,item.name??item.id]));
  for(const item of listed.data)if(mainChannelTypes.has(item.type)){
   const allowed=rule(guild.id,item.id);
   found.push({guildId:guild.id,guildName:guild.name??null,id:item.id,name:item.name??item.id,category:item.parent_id?names.get(item.parent_id)??null:null,usable:!!allowed,requireMention:allowed?.requireMention??true});
  }
 }
 return found;
}
const reportWords:Record<string,string>={succeeded:'✅ **작업 완료**',failed:'❌ **작업 실패**',cancelled:'⏹️ **작업 취소**',interrupted:'⏸️ **작업 중단**'};
/** One worker's end in the main channel: what it was, the start of its result, and where to read the rest. */
export function workerReportLine(item:{title:string;state:string;finalText:string|null;errorMessage:string|null},url:string|null){
 const said=oneLine(item.finalText?.trim()||(item.errorMessage?'오류: '+item.errorMessage:''));
 return (reportWords[item.state]??'ℹ️ **작업 '+item.state+'**')+' · '+clip(oneLine(item.title),120)+(said?'\n> '+clip(said,400):'')+(url?'\n[작업 대화 열기]('+url+')':'\n-# 전체 내용은 웹의 프로젝트 대화에서 볼 수 있습니다.');
}

/**
 * Keeps each linked project's task forum: checked when a project is linked and whenever the bot connects (READY), found or created
 * when missing (once at a time per project), and followed when Discord deletes or renames channels. Problems are told in the
 * project channel once (the reason is kept with the project, so a restart does not repeat it).
 */
export class DiscordTaskForums {
 #work=new Map<string,Promise<void>>();
 /** The names of the project channels as last seen (their forum follows a rename while it has the name AgentOS gave it). */
 #names=new Map<string,string>();
 constructor(readonly deps:{host:DiscordProjectHost;rest:DiscordRest;post:(channelId:string,content:string)=>Promise<void>;report:(message:string)=>void}){}
 ensureAll(){return Promise.all(this.deps.host.links().map(link=>this.ensure(link.projectId))).then(()=>undefined);}
 ensure(projectId:string):Promise<void>{
  const running=this.#work.get(projectId);
  if(running)return running;
  const work=this.#ensure(projectId).catch(error=>{this.deps.report('프로젝트 작업 포럼을 확인하지 못했습니다: '+(error instanceof Error?error.message:String(error)));}).finally(()=>{this.#work.delete(projectId);});
  this.#work.set(projectId,work);
  return work;
 }
 #link(projectId:string){return this.deps.host.links().find(item=>item.projectId===projectId);}
 async #ensure(projectId:string){
  const {host,rest,post}=this.deps;
  const link=this.#link(projectId);
  if(!link?.channelId||link.categoryId||!link.main&&!host.taskForums())return;
  const channelId=link.channelId;
  const got=await rest('GET','/channels/'+channelId);
  if(got.status===404){await this.#gone(link);return;}
  const channel=TextChannel.safeParse(got.body);
  if(got.status>=300||!channel.success)return;
  if(channel.data.name)this.#names.set(channelId,channel.data.name);
  // A main channel gets no forum: its workers use its own threads.
  if(link.main){if(channel.data.name)await host.renamed?.(projectId,channelId,channel.data.name);return;}
  if(link.forumId){
   const forum=await rest('GET','/channels/'+link.forumId);
   const facts=TextChannel.safeParse(forum.body);
   if(forum.status<300&&facts.success&&forumTypes.has(facts.data.type)){if(link.forumProblem)await host.setForum(projectId,link.forumId,null);return;}
   // Only a forum Discord no longer has is replaced; anything else (no access for now, an outage) waits for the next check.
   if(forum.status!==404)return;
  }
  const outcome=await findOrCreateTaskForum(rest,channel.data);
  const now=this.#link(projectId);
  if(!now||now.categoryId||now.channelId!==channelId)return;
  if('forumId' in outcome){
   await host.setForum(projectId,outcome.forumId,null);
   await post(channelId,forumNotice(outcome.forumId,outcome.created)).catch(()=>undefined);
   return;
  }
  if('problem' in outcome){
   if(now.forumProblem===outcome.problem&&!now.forumId)return;
   await host.setForum(projectId,null,outcome.problem);
   await post(channelId,problemNotice(outcome.problem,channel.data.name??'')).catch(()=>undefined);
   return;
  }
  this.deps.report(outcome.error);
 }
 async #gone(link:ProjectChannelLink){
  await this.deps.host.channelGone(link.projectId,(link.categoryId??link.channelId)!);
  this.deps.report('프로젝트 "'+link.name+'"의 Discord 채널이 삭제되어 연결을 풀었습니다. 프로젝트 대화는 웹에서 계속됩니다.');
 }
 /** Discord deleted a channel (CHANNEL_DELETE): a project channel unlinks its project, a task forum is told once in its channel. */
 async deleted(channelId:string){
  for(const link of this.deps.host.links()){
   if((link.categoryId??link.channelId)===channelId){await this.#gone(link);continue;}
   if(link.forumId!==channelId)continue;
   await this.deps.host.setForum(link.projectId,null,'deleted');
   if(!link.categoryId&&link.channelId)await this.deps.post(link.channelId,problemNotice('deleted','')).catch(()=>undefined);
  }
 }
 /**
  * A project channel was renamed (CHANNEL_UPDATE): its forum follows ("<new>-task") while it still has the name AgentOS gave it;
  * a forum somebody renamed keeps its name. Either way the project goes on with the forum by its id.
  */
 async renamed(channelId:string,after:string|null|undefined){
  const link=this.deps.host.links().find(item=>!item.categoryId&&item.channelId===channelId),before=this.#names.get(channelId);
  if(!link||!after)return;
  this.#names.set(channelId,after);
  if(link.main){await this.deps.host.renamed?.(link.projectId,channelId,after);return;}
  if(!link.forumId||!before||before===after)return;
  const forum=await this.deps.rest('GET','/channels/'+link.forumId);
  const facts=TextChannel.safeParse(forum.body);
  if(forum.status>=300||!facts.success||!same(facts.data.name,taskForumName(before)))return;
  const changed=await this.deps.rest('PATCH','/channels/'+link.forumId,{name:taskForumName(after)});
  if(changed.status>=300)this.deps.report('작업 기록 포럼 이름을 채널 이름에 맞추지 못했습니다(HTTP '+changed.status+'). 포럼은 그대로 씁니다.');
 }
}
