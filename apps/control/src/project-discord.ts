import {AppError} from '@agent-os/contracts';
import type {Project,ProjectAccess,ProjectDiscordForumProblem,ProjectState} from '@agent-os/contracts/projects';
import type {Database} from '@agent-os/db';
import {cachedProjectSettings,readProjectSettings} from './project-setting-rows.ts';
import {accessAllows,type ProjectActor,type ProjectService} from './projects.ts';
import {type DiscordProjectHost,type ProjectChannelLink,type ProjectChannelResolver} from './discord-projects.ts';

// A category link changes only the project session's routing key, never a child's channel session.
// Pre-category links keep working until explicitly converted, unlinked, or removed in Discord.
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
  const rows=await this.db.sql`SELECT id,slug,name,session_id,state,access,discord_guild_id,discord_channel_id,discord_category_id,discord_forum_id,discord_forum_problem FROM projects WHERE (discord_category_id IS NOT NULL OR discord_channel_id IS NOT NULL) AND discord_guild_id IS NOT NULL`;
  this.#links=new Map(rows.map(row=>[String(row.id),{projectId:String(row.id),slug:String(row.slug),name:String(row.name),sessionId:String(row.session_id),state:row.state as ProjectState,access:row.access as ProjectAccess,
   guildId:String(row.discord_guild_id),channelId:row.discord_channel_id?String(row.discord_channel_id):null,categoryId:row.discord_category_id?String(row.discord_category_id):null,forumId:row.discord_forum_id?String(row.discord_forum_id):null,forumProblem:(row.discord_forum_problem??null) as ProjectDiscordForumProblem|null}]));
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
 async channelGone(projectId:string,placeId:string){
  if(!await this.#unbind(projectId,placeId))return;
  await this.options.audit('project.discord_unlinked',{projectId,placeId,reason:'discord_deleted'});
  await this.#reload();
 }
 refusal(link:ProjectChannelLink,user:{userId:string;manager:boolean}):string|null{
  const state=this.options.projects.projectOf(link.sessionId)?.state??link.state;
  if(state!=='active')return '프로젝트 "'+link.name+'"가 '+(state==='paused'?'일시정지':'보관')+' 상태라 메시지를 받지 않습니다. 웹의 프로젝트 앱이나 메인 대화의 project resume으로 다시 시작하세요.';
  if(!accessAllows(link.access,user.manager?'manager':'member'))return '프로젝트 "'+link.name+'"에는 '+roleWords[link.access]+'만 말할 수 있습니다(접근 범위 '+link.access+').';
  return null;
 }
 async runText(runId:string){const [row]=await this.db.sql`SELECT prompt FROM native_runs WHERE id=${runId}`;return row?String(row.prompt??''):null;}

 async link(ref:string,categoryId:string,actor:ProjectActor,confirm=false):Promise<{project:Project;text:string}>{
  if(actor.role!=='owner'&&actor.role!=='manager')throw forbidden('프로젝트의 Discord 카테고리는 소유자나 관리자만 바꿀 수 있습니다.');
  const project=await this.options.projects.get(ref);
  if(categoryId==='none'){
   const previous=project.discord?.categoryId??project.discord?.legacyChannelId;
   if(previous&&await this.#unbind(project.id,previous)){
    await this.options.audit('project.discord_unlinked',{projectId:project.id,placeId:previous,by:actor.requester,viaTool:actor.tool??null});
    await this.#reload();
   }
   return {project:await this.options.projects.get(project.id),text:'Discord 연결을 해제했습니다. 프로젝트 대화는 웹에 남습니다.'};
  }
  if(!/^\d{5,25}$/.test(categoryId))throw new AppError('invalid_input','Discord 카테고리 ID를 입력하세요.',422);
  if(project.state==='archived')throw new AppError('conflict','보관된 프로젝트는 Discord에 연결하지 않습니다.',409);
  // Only authenticated owner routes pass confirm; the agent tool cannot approve its own call.
  const ownerConfirmed=confirm&&actor.role==='owner'&&!actor.tool;
  const needsConsent=()=>new AppError('confirmation_required','첫 Discord 카테고리 연결은 소유자가 웹 프로젝트 화면에서 확인해야 합니다.',409);
  const [consent]=await this.db.sql`SELECT id FROM project_discord_category_consent WHERE id=1`;
  if(!consent&&!ownerConfirmed)throw needsConsent();
  if(!this.#discord)throw new AppError('service_unavailable','Discord가 연결되어 있지 않아 카테고리를 확인할 수 없습니다.',503);
  const place=await this.#discord.resolve(categoryId),now=new Date().toISOString();
  await this.db.tx(async sql=>{
   const [current]=await sql`SELECT state,discord_category_id,discord_channel_id FROM projects WHERE id=${project.id}`;
   if(!current||current.state==='archived')throw new AppError('conflict','보관되었거나 없는 프로젝트입니다.',409);
   const [privateContext]=await sql`SELECT session_id FROM project_private_contexts WHERE session_id=${project.sessionId}`;
   if(privateContext)throw new AppError('conflict','비공개 프로젝트 기록을 읽은 대화는 Discord에 연결할 수 없습니다.',409);
   const [other]=await sql`SELECT id FROM projects WHERE discord_category_id=${categoryId} AND id<>${project.id}
    UNION ALL SELECT o.project_id FROM project_channel_discovery d JOIN project_origins o ON o.id=d.origin_id
    WHERE d.platform='discord' AND d.channel_id=${categoryId} AND d.category_id=d.channel_id AND o.revoked_at IS NULL AND o.project_id<>${project.id}`;
   if(other)throw new AppError('conflict','이 카테고리는 이미 다른 프로젝트에 연결되어 있습니다.',409);
   if(ownerConfirmed)await sql`INSERT INTO project_discord_category_consent(id) VALUES(1) ON CONFLICT DO NOTHING`;
   const [approved]=await sql`SELECT id FROM project_discord_category_consent WHERE id=1`;
   if(!approved)throw needsConsent();
   if(current.discord_category_id===categoryId)return;
   const keepLegacy=current.discord_category_id==null;
   await sql`UPDATE native_sessions SET channel='discord',external_ref=${'discord-category:'+categoryId} WHERE id=${project.sessionId}`;
   await sql`UPDATE projects SET discord_guild_id=${place.guildId},discord_category_id=${categoryId},
    discord_channel_id=CASE WHEN ${keepLegacy?1:0}=1 AND discord_guild_id=${place.guildId} THEN discord_channel_id ELSE NULL END,
    discord_forum_id=CASE WHEN ${keepLegacy?1:0}=1 AND discord_guild_id=${place.guildId} THEN discord_forum_id ELSE NULL END,
    discord_forum_problem=NULL,updated_at=${now} WHERE id=${project.id}`;
  });
  await this.options.audit('project.discord_linked',{projectId:project.id,guildId:place.guildId,categoryId,by:actor.requester,viaTool:actor.tool??null});
  await this.#reload();
  return {project:await this.options.projects.get(project.id),text:'프로젝트 "'+project.name+'"를 Discord 카테고리 "'+place.name+'"에 연결했습니다. 기존 Discord 허용 규칙은 그대로 적용됩니다.'};
 }
 async #unbind(projectId:string,placeId:string){
  return this.db.tx(async sql=>{
   const rows=await sql`UPDATE projects SET discord_guild_id=NULL,discord_category_id=NULL,discord_channel_id=NULL,discord_forum_id=NULL,discord_forum_problem=NULL,updated_at=${new Date().toISOString()}
    WHERE id=${projectId} AND coalesce(discord_category_id,discord_channel_id)=${placeId} RETURNING session_id`;
   if(!rows.length)return false;
   await sql`UPDATE native_sessions SET channel='console',external_ref=NULL WHERE id=${String(rows[0]!.session_id)} AND channel='discord' AND (external_ref=${placeId} OR external_ref=${'discord-category:'+placeId})`;
   return true;
  });
 }
}
