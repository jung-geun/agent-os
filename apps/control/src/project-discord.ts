import {AppError} from '@agent-os/contracts';
import type {Project,ProjectAccess,ProjectDiscordForumProblem,ProjectState} from '@agent-os/contracts/projects';
import type {Database} from '@agent-os/db';
import {cachedProjectSettings,readProjectSettings} from './project-setting-rows.ts';
import {accessAllows,type ProjectActor,type ProjectService} from './projects.ts';
import {parseChannelSpec,type DiscordProjectHost,type ProjectChannelLink,type ProjectChannelResolver} from './discord-projects.ts';

/*
 * The project side of projects in Discord (docs/orchestrators.md §11 D4, step O5; the Discord side is discord-projects.ts and
 * discord-channel.ts). A project linked to a Discord text channel has its conversation bound to that channel: the session moves to
 * channel 'discord' with the channel id as its reference, as `/resume` binds a session to a channel (the conversation that talked
 * there before is detached and stays in the web). So messages there go to the task orchestrator, and its answers, questions and
 * resumed work go back there, by the paths every Discord conversation has. Unlinking puts the conversation back in the web only.
 * The channel, server and forum ids live with the project (migration 0041_project_channels.sql).
 */
const archivedMark='#archived:';
const roleWords={owner:'소유자',managers:'관리자',members:'허용된 사용자'} as const;
const forbidden=(message:string)=>new AppError('forbidden',message,403);

export class ProjectDiscordLinks implements DiscordProjectHost {
 #links=new Map<string,ProjectChannelLink>();
 #listeners=new Set<()=>void>();
 #discord:ProjectChannelResolver|undefined;
 constructor(readonly options:{db:Database;projects:ProjectService;store:{get(name:string):Promise<string|undefined>};audit(type:string,payload:Record<string,unknown>):Promise<void>;onError?(error:unknown):void}){}
 private get db(){return this.options.db;}
 async start(){await readProjectSettings(this.options.store);await this.#reload();}
 async #reload(){
  const rows=await this.db.sql`SELECT id,slug,name,session_id,state,access,discord_guild_id,discord_channel_id,discord_forum_id,discord_forum_problem FROM projects WHERE discord_channel_id IS NOT NULL AND discord_guild_id IS NOT NULL`;
  this.#links=new Map(rows.map(row=>[String(row.id),{projectId:String(row.id),slug:String(row.slug),name:String(row.name),sessionId:String(row.session_id),state:row.state as ProjectState,access:row.access as ProjectAccess,
   guildId:String(row.discord_guild_id),channelId:String(row.discord_channel_id),forumId:row.discord_forum_id?String(row.discord_forum_id):null,forumProblem:(row.discord_forum_problem??null) as ProjectDiscordForumProblem|null}]));
  for(const listener of this.#listeners){try{listener();}catch(error){this.options.onError?.(error);}}
 }
 links():readonly ProjectChannelLink[]{
  // The state is ProjectService's (pausing and archiving happen there).
  return [...this.#links.values()].map(link=>({...link,state:this.options.projects.projectOf(link.sessionId)?.state??link.state}));
 }
 onChange(listener:()=>void){this.#listeners.add(listener);return ()=>{this.#listeners.delete(listener);};}
 taskForums(){return cachedProjectSettings(this.options.store).discordTaskForum;}
 attach(discord:ProjectChannelResolver){this.#discord=discord;}
 async setForum(projectId:string,forumId:string|null,problem:ProjectDiscordForumProblem|null){
  await this.db.sql`UPDATE projects SET discord_forum_id=${forumId},discord_forum_problem=${problem} WHERE id=${projectId}`;
  const link=this.#links.get(projectId);
  if(link){link.forumId=forumId;link.forumProblem=problem;}
  await this.options.audit('project.discord_forum',{projectId,forumId,problem});
 }
 async channelGone(projectId:string){
  const [row]=await this.db.sql`SELECT session_id,discord_channel_id FROM projects WHERE id=${projectId}`;
  if(!row?.discord_channel_id)return;
  await this.#unbind(projectId,String(row.session_id),String(row.discord_channel_id));
  await this.options.audit('project.discord_unlinked',{projectId,channelId:String(row.discord_channel_id),reason:'channel_deleted'});
  await this.#reload();
 }
 refusal(link:ProjectChannelLink,user:{userId:string;manager:boolean}):string|null{
  const state=this.options.projects.projectOf(link.sessionId)?.state??link.state;
  if(state!=='active')return '프로젝트 "'+link.name+'"가 '+(state==='paused'?'일시정지':'보관')+' 상태라 메시지를 받지 않습니다. 웹의 프로젝트 앱이나 메인 대화의 project resume으로 다시 시작하세요.';
  if(!accessAllows(link.access,user.manager?'manager':'member'))return '프로젝트 "'+link.name+'"에는 '+roleWords[link.access]+'만 말할 수 있습니다(접근 범위 '+link.access+').';
  return null;
 }
 async runText(runId:string){const [row]=await this.db.sql`SELECT prompt FROM native_runs WHERE id=${runId}`;return row?String(row.prompt??''):null;}

 /**
  * Links a project to a Discord text channel (an existing one, or a new private one the bot creates), or unlinks it (`none`). Owner
  * or manager, like creating a project. The channel's earlier conversation is detached (kept in the web, `/resume` can bind it back
  * to another channel); a channel already linked to another project is refused.
  */
 async link(ref:string,channel:string,actor:ProjectActor):Promise<{project:Project;text:string}>{
  if(actor.role!=='owner'&&actor.role!=='manager')throw forbidden('프로젝트의 Discord 채널은 소유자나 관리자가 요청했을 때만 바꿀 수 있습니다.');
  const project=await this.options.projects.get(ref),spec=parseChannelSpec(channel);
  if(spec.kind==='none'){
   if(!project.discord)return {project,text:'프로젝트 "'+project.name+'"는 Discord 채널에 연결되어 있지 않습니다.'};
   await this.#unbind(project.id,project.sessionId,project.discord.channelId);
   await this.options.audit('project.discord_unlinked',{projectId:project.id,channelId:project.discord.channelId,by:actor.requester,viaTool:actor.tool??null});
   await this.#reload();
   return {project:await this.options.projects.get(project.id),text:'프로젝트 "'+project.name+'"의 Discord 채널 연결을 풀었습니다(작업 포럼은 그대로 남습니다). 대화는 웹에서 계속됩니다.'};
  }
  if(project.state==='archived')throw new AppError('conflict','보관된 프로젝트는 Discord 채널에 연결하지 않습니다.',409);
  if(!this.#discord)throw new AppError('service_unavailable','Discord가 연결되어 있지 않아 채널을 확인할 수 없습니다. 설정에서 Discord 연결을 켠 뒤 다시 하세요.',503);
  const [privateContext]=await this.db.sql`SELECT session_id FROM project_private_contexts WHERE session_id=${project.sessionId}`;
  if(privateContext)throw new AppError('conflict','This conversation has read private project context and cannot be linked to a channel.',409);
  const place=await this.#discord.resolve(spec,{slug:project.slug,name:project.name,access:project.access});
  const [other]=await this.db.sql`SELECT slug FROM projects WHERE discord_channel_id=${place.channelId} AND id<>${project.id}`;
  if(other)throw new AppError('conflict','이 채널은 이미 프로젝트 '+String(other.slug)+'에 연결되어 있습니다.',409);
  const changed=project.discord?.channelId!==place.channelId,now=Date.now();
  await this.db.tx(async sql=>{
   const [privateContext]=await sql`SELECT session_id FROM project_private_contexts WHERE session_id=${project.sessionId}`;
   if(privateContext)throw new AppError('conflict','비공개 프로젝트 기록을 읽은 대화는 채널에 연결할 수 없습니다.',409);
   // The conversation that talked in this channel so far leaves it (as `/new` detaches one); the project's conversation takes its place.
   await sql`UPDATE native_sessions SET external_ref=${place.channelId+archivedMark+now} WHERE channel='discord' AND external_ref=${place.channelId} AND id<>${project.sessionId}`;
   await sql`UPDATE native_sessions SET channel='discord',external_ref=${place.channelId} WHERE id=${project.sessionId}`;
   if(changed)await sql`UPDATE projects SET discord_guild_id=${place.guildId},discord_channel_id=${place.channelId},discord_forum_id=NULL,discord_forum_problem=NULL,updated_at=${new Date(now).toISOString()} WHERE id=${project.id}`;
  });
  await this.options.audit('project.discord_linked',{projectId:project.id,guildId:place.guildId,channelId:place.channelId,created:spec.kind==='new',by:actor.requester,viaTool:actor.tool??null});
  await this.#reload();
  const access=project.access==='owner'?' 주의: 접근 범위가 owner라서 Discord에서는 아무도 이 프로젝트에 말할 수 없습니다(소유자는 웹에서).':'';
  return {project:await this.options.projects.get(project.id),text:'프로젝트 "'+project.name+'"를 Discord 채널 <#'+place.channelId+'>(#'+place.name+')에 '+(spec.kind==='new'?'새로 만들어 ':'')+'연결했습니다. 그 채널의 메시지는 이 프로젝트 대화로 가고, 작업자·하달은 "'+place.name+'-task" 포럼 게시물로 기록됩니다.'+access};
 }
 async #unbind(projectId:string,sessionId:string,channelId:string){
  await this.db.tx(async sql=>{
   await sql`UPDATE native_sessions SET channel='console',external_ref=NULL WHERE id=${sessionId} AND channel='discord' AND external_ref=${channelId}`;
   await sql`UPDATE projects SET discord_guild_id=NULL,discord_channel_id=NULL,discord_forum_id=NULL,discord_forum_problem=NULL,updated_at=${new Date().toISOString()} WHERE id=${projectId}`;
  });
 }
}
