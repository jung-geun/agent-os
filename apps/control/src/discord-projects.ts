import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {ProjectAccess,ProjectDiscordForumProblem,ProjectState} from '@agent-os/contracts/projects';
import {boardTagNames,createdTags,forumTypes} from './discord-forum.ts';
import {clip,oneLine} from './discord-live.ts';

/*
 * Projects in Discord (docs/orchestrators.md §11 D4, step O5). A project talks in one Discord text channel: its conversation is bound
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
 guildId:string;channelId:string;forumId:string|null;forumProblem:ProjectDiscordForumProblem|null;
}
/** Which channel to link: an existing text channel, or a new private one the bot creates (in a server, under a category). */
export type ProjectChannelSpec={kind:'existing';channelId:string}|{kind:'new';guildId?:string;categoryId?:string};
export function parseChannelSpec(text:string):ProjectChannelSpec|{kind:'none'}{
 const value=text.trim();
 if(value==='none')return {kind:'none'};
 if(/^\d{5,25}$/.test(value))return {kind:'existing',channelId:value};
 const match=/^new(?::(\d{5,25})(?::(\d{5,25}))?)?$/.exec(value);
 const guildId=match?.[1],categoryId=match?.[2];
 if(!match)throw new AppError('invalid_input','discordChannel은 채널 ID, new(또는 new:<서버 ID>[:<카테고리 ID>]), none 중 하나입니다.',422);
 return {kind:'new',...guildId?{guildId}:{},...categoryId?{categoryId}:{}};
}
/** What the Discord side does for linking: looks up (or creates) the channel; needs a connected bot. */
export interface ProjectChannelResolver {
 resolve(spec:ProjectChannelSpec,project:{slug:string;name:string;access:ProjectAccess}):Promise<{guildId:string;channelId:string;name:string}>;
}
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
 channelGone(projectId:string):Promise<void>;
 /** Why this Discord user (an allowed one) may not talk to the project (its access, its state), or null. */
 refusal(link:ProjectChannelLink,user:{userId:string;manager:boolean}):string|null;
 /** The message a run of the project's conversation started with (a hand-over's text), or null. */
 runText(runId:string):Promise<string|null>;
 /** The Discord side, for linking channels. */
 attach(discord:ProjectChannelResolver):void;
}

export type DiscordRest=(method:'GET'|'POST'|'PATCH',path:string,body?:object)=>Promise<{status:number;body:unknown}>;
const Snowflake=z.string().regex(/^\d{5,25}$/);
const Overwrite=z.object({id:Snowflake,type:z.union([z.number().int(),z.string()]),allow:z.string().regex(/^\d{1,25}$/),deny:z.string().regex(/^\d{1,25}$/)});
type Overwrite=z.infer<typeof Overwrite>;
const TextChannel=z.object({id:Snowflake,type:z.number().int(),guild_id:Snowflake.nullish(),name:z.string().max(200).nullish(),parent_id:Snowflake.nullish(),permission_overwrites:z.array(Overwrite).max(500).optional()}).loose();
export type TextChannel=z.infer<typeof TextChannel>;
const GuildChannels=z.array(z.object({id:Snowflake,type:z.number().int(),name:z.string().max(200).nullish(),parent_id:Snowflake.nullish()}).loose()).max(1000);
const Created=z.object({id:Snowflake}).loose();
/** Text and announcement channels: what a project can talk in. */
const textTypes=new Set([0,5]);

/** The forum of a project channel: "<channel>-task" (Discord channel names are lower case with hyphens: agent-os → agent-os-task). */
export function taskForumName(channelName:string){return (channelName.trim().toLowerCase().replace(/\s+/g,'-')||'project').slice(0,95)+'-task';}
const same=(a:string|null|undefined,b:string)=>(a??'').trim().toLowerCase()===b.toLowerCase();

const bit=(n:number)=>1n<<BigInt(n);
/** What the invite link gives the bot in channels (discord-channel.ts invitePermissions), so a copy limited to them is always allowed. */
const channelBits=bit(6)|bit(10)|bit(11)|bit(14)|bit(15)|bit(16)|bit(35)|bit(38);
/** What people of a new project channel may do: see, write, read the history, react, attach, embed, write in threads. */
const memberBits=bit(6)|bit(10)|bit(11)|bit(14)|bit(15)|bit(16)|bit(38);
/** What the bot needs in its own project channel. */
const botBits=memberBits|bit(13)|bit(34)|bit(35);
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

/** Text channels a project can be linked to; checked when it is linked (and only then). */
export async function lookUpProjectChannel(rest:DiscordRest,channelId:string):Promise<{guildId:string;channelId:string;name:string}>{
 const response=await rest('GET','/channels/'+channelId);
 const channel=TextChannel.safeParse(response.body);
 if(response.status>=300||!channel.success)throw new AppError('invalid_input','봇이 채널 '+channelId+'을(를) 볼 수 없습니다. 비공개 채널이면 그 채널 권한에 봇을 추가하세요.',422);
 if(!channel.data.guild_id||!textTypes.has(channel.data.type))throw new AppError('invalid_input','채널 '+channelId+'은(는) 서버의 텍스트 채널이 아닙니다. 프로젝트는 텍스트 채널에 연결합니다(포럼은 자동으로 "<채널>-task"를 씁니다).',422);
 return {guildId:channel.data.guild_id,channelId:channel.data.id,name:channel.data.name??channel.data.id};
}
/**
 * A new private text channel for a project, named by its slug: hidden from @everyone, visible to the bot and to the Discord users
 * who may talk to the project (`userIds`). The server is the one given, else the bot's only server.
 */
export async function createProjectChannel(rest:DiscordRest,input:{guildId?:string|undefined;categoryId?:string|undefined;slug:string;name:string;botId:string;userIds:readonly string[]}):Promise<{guildId:string;channelId:string;name:string}>{
 let guildId=input.guildId;
 if(!guildId){
  const guilds=await rest('GET','/users/@me/guilds?limit=200');
  const list=z.array(z.object({id:Snowflake,name:z.string()}).loose()).safeParse(guilds.body);
  if(guilds.status>=300||!list.success)throw new AppError('service_unavailable','Discord에서 봇이 들어간 서버 목록을 읽지 못했습니다.',503);
  if(list.data.length!==1)throw new AppError('invalid_input',list.data.length?'봇이 여러 서버에 있습니다. new:<서버 ID>로 서버를 정하세요: '+list.data.slice(0,10).map(item=>item.name+' '+item.id).join(', '):'봇이 들어간 서버가 없습니다. 먼저 초대 링크로 봇을 서버에 추가하세요.',422);
  guildId=list.data[0]!.id;
 }
 const overwrites=[{id:guildId,type:0,allow:'0',deny:String(bit(10))},{id:input.botId,type:1,allow:String(botBits),deny:'0'},...[...new Set(input.userIds)].filter(id=>id!==input.botId).slice(0,50).map(id=>({id,type:1,allow:String(memberBits),deny:'0'}))];
 const response=await rest('POST','/guilds/'+guildId+'/channels',{name:input.slug.slice(0,100),type:0,...input.categoryId?{parent_id:input.categoryId}:{},topic:clip('AgentOS 프로젝트 "'+oneLine(input.name)+'"의 채널: 여기에 쓰면 프로젝트 오케스트레이터가 받습니다.',1024),permission_overwrites:overwrites});
 if(response.status===403)throw new AppError('forbidden','봇에 "채널 관리" 권한이 없어 채널을 만들지 못했습니다. 초대 링크로 권한을 다시 주거나 기존 채널 ID를 지정하세요.',403);
 const created=TextChannel.safeParse(response.body);
 if(response.status>=300||!created.success)throw new AppError('service_unavailable','Discord가 채널 생성을 거절했습니다(HTTP '+response.status+').',503);
 return {guildId,channelId:created.data.id,name:created.data.name??input.slug};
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
  if(!link||!host.taskForums())return;
  const got=await rest('GET','/channels/'+link.channelId);
  if(got.status===404){await this.#gone(link);return;}
  const channel=TextChannel.safeParse(got.body);
  if(got.status>=300||!channel.success)return;
  if(channel.data.name)this.#names.set(link.channelId,channel.data.name);
  if(link.forumId){
   const forum=await rest('GET','/channels/'+link.forumId);
   const facts=TextChannel.safeParse(forum.body);
   if(forum.status<300&&facts.success&&forumTypes.has(facts.data.type)){if(link.forumProblem)await host.setForum(projectId,link.forumId,null);return;}
   // Only a forum Discord no longer has is replaced; anything else (no access for now, an outage) waits for the next check.
   if(forum.status!==404)return;
  }
  const outcome=await findOrCreateTaskForum(rest,channel.data);
  const now=this.#link(projectId);
  if(!now||now.channelId!==link.channelId)return;
  if('forumId' in outcome){
   await host.setForum(projectId,outcome.forumId,null);
   await post(link.channelId,forumNotice(outcome.forumId,outcome.created)).catch(()=>undefined);
   return;
  }
  if('problem' in outcome){
   if(now.forumProblem===outcome.problem&&!now.forumId)return;
   await host.setForum(projectId,null,outcome.problem);
   await post(link.channelId,problemNotice(outcome.problem,channel.data.name??'')).catch(()=>undefined);
   return;
  }
  this.deps.report(outcome.error);
 }
 async #gone(link:ProjectChannelLink){
  await this.deps.host.channelGone(link.projectId);
  this.deps.report('프로젝트 "'+link.name+'"의 Discord 채널이 삭제되어 연결을 풀었습니다. 프로젝트 대화는 웹에서 계속됩니다.');
 }
 /** Discord deleted a channel (CHANNEL_DELETE): a project channel unlinks its project, a task forum is told once in its channel. */
 async deleted(channelId:string){
  for(const link of this.deps.host.links()){
   if(link.channelId===channelId){await this.#gone(link);continue;}
   if(link.forumId!==channelId)continue;
   await this.deps.host.setForum(link.projectId,null,'deleted');
   await this.deps.post(link.channelId,problemNotice('deleted','')).catch(()=>undefined);
  }
 }
 /**
  * A project channel was renamed (CHANNEL_UPDATE): its forum follows ("<new>-task") while it still has the name AgentOS gave it;
  * a forum somebody renamed keeps its name. Either way the project goes on with the forum by its id.
  */
 async renamed(channelId:string,after:string|null|undefined){
  const link=this.deps.host.links().find(item=>item.channelId===channelId),before=this.#names.get(channelId);
  if(!link||!after)return;
  this.#names.set(channelId,after);
  if(!link.forumId||!before||before===after)return;
  const forum=await this.deps.rest('GET','/channels/'+link.forumId);
  const facts=TextChannel.safeParse(forum.body);
  if(forum.status>=300||!facts.success||!same(facts.data.name,taskForumName(before)))return;
  const changed=await this.deps.rest('PATCH','/channels/'+link.forumId,{name:taskForumName(after)});
  if(changed.status>=300)this.deps.report('작업 기록 포럼 이름을 채널 이름에 맞추지 못했습니다(HTTP '+changed.status+'). 포럼은 그대로 씁니다.');
 }
}
