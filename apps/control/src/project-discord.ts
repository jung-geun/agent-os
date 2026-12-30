import {AppError} from '@agent-os/contracts';
import {projectDiscordState,type Project,type ProjectAccess,type ProjectDiscordForumProblem,type ProjectDiscordView,type ProjectState} from '@agent-os/contracts/projects';
import type {Database,Sql} from '@agent-os/db';
import {cachedProjectSettings,readProjectSettings} from './project-setting-rows.ts';
import {accessAllows,type ProjectActor,type ProjectService} from './projects.ts';
import {workerReportLine,type DiscordProjectHost,type ProjectChannelLink,type ProjectChannelResolver,type ProjectReport} from './discord-projects.ts';

/*
 * Which Discord channel is a project's main (orchestrator) conversation (docs/orchestrators.md §14). The owner chooses one existing
 * channel: the project's session is bound to it, so messages there reach the orchestrator and its answers, progress, questions and
 * hand-overs go there. The channel, user and mention rules of the Discord settings stay in force and the project's access is asked on
 * top. The conversation the channel had is set aside like `/new` does and gets the channel back later. Older category and channel
 * links keep working as they did until the owner chooses a channel; nothing is posted in a channel nobody chose.
 */
const archivedMark='#archived:',snowflake=/^\d{5,25}$/;
const offline=(what:string)=>new AppError('service_unavailable','Discord가 연결되어 있지 않아 '+what,503);
const roleWords={owner:'소유자',managers:'관리자',members:'허용된 사용자'} as const;
const forbidden=(message:string)=>new AppError('forbidden',message,403);

export class ProjectDiscordLinks implements DiscordProjectHost {
 #links=new Map<string,ProjectChannelLink>();
 #listeners=new Set<()=>void>();
 #discord:ProjectChannelResolver|undefined;
 constructor(readonly options:{db:Database;projects:ProjectService;store:{get(name:string):Promise<string|undefined>};audit(type:string,payload:Record<string,unknown>):Promise<void>;onError?(error:unknown):void;/** The web console's address, for links to conversations. */publicUrl?:string|undefined;now?():number}){}
 #now(){return this.options.now?.()??Date.now();}
 private get db(){return this.options.db;}
 async start(){await readProjectSettings(this.options.store);await this.#reload();}
 async #reload(){
  const rows=await this.db.sql`SELECT id,slug,name,session_id,state,access,discord_guild_id,discord_channel_id,discord_category_id,discord_forum_id,discord_forum_problem,discord_main FROM projects WHERE (discord_category_id IS NOT NULL OR discord_channel_id IS NOT NULL) AND discord_guild_id IS NOT NULL`;
  const threads=await this.db.sql`SELECT ps.project_id,s.external_ref FROM project_sessions ps JOIN native_sessions s ON s.id=ps.session_id WHERE ps.discord_thread=1 AND s.channel='discord'`;
  this.#links=new Map(rows.map(row=>[String(row.id),{projectId:String(row.id),slug:String(row.slug),name:String(row.name),sessionId:String(row.session_id),main:Number(row.discord_main)===1,threads:threads.filter(item=>item.project_id===row.id).map(item=>String(item.external_ref)),state:row.state as ProjectState,access:row.access as ProjectAccess,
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

 async renamed(projectId:string,channelId:string,name:string){
  await this.db.sql`UPDATE projects SET discord_channel_name=${name.slice(0,200)} WHERE id=${projectId} AND discord_main=1 AND discord_channel_id=${channelId}`;
 }

 /** The connection as the web and the CLI show it, with the channels the owner can choose (never created or changed here). */
 async view(ref:string):Promise<ProjectDiscordView>{
  const project=await this.options.projects.get(ref);
  let channels:ProjectDiscordView['channels']=[],problem:string|null=null;
  try{
   if(!this.#discord)throw offline('채널 목록을 볼 수 없습니다.');
   const taken=new Map((await this.db.sql`SELECT discord_channel_id,name FROM projects WHERE discord_channel_id IS NOT NULL AND id<>${project.id}`).map(row=>[String(row.discord_channel_id),String(row.name)]));
   channels=(await this.#discord.channels()).map(item=>({...item,projectName:taken.get(item.id)??null}));
  }catch(error){problem=error instanceof AppError?error.message:'Discord 채널 목록을 읽지 못했습니다.';}
  const rows=project.discord?.mainChannel?await this.db.sql`SELECT s.id,s.title,ps.discord_thread,s.external_ref FROM project_sessions ps JOIN native_sessions s ON s.id=ps.session_id
   WHERE ps.project_id=${project.id} AND s.parent_session_id IS NULL AND s.archived_at IS NULL AND s.voice_owner_id IS NULL AND (ps.discord_thread=1 OR s.channel='console' AND s.external_ref IS NULL)
    AND NOT EXISTS(SELECT 1 FROM project_private_contexts pc WHERE pc.session_id=s.id) ORDER BY s.updated_at DESC,s.id LIMIT 100`:[];
  const conversations=rows.map(row=>({id:String(row.id),title:String(row.title),threadId:Number(row.discord_thread)===1&&snowflake.test(String(row.external_ref))?String(row.external_ref):null}));
  return {discord:project.discord,...projectDiscordState(project.discord),problem,channels,conversations};
 }

 /** `none` unlinks (owner or manager); a channel is chosen by the owner alone, never by an agent's tool call. */
 async link(ref:string,channelId:string,actor:ProjectActor):Promise<{project:Project;text:string}>{
  if(actor.role!=='owner'&&actor.role!=='manager')throw forbidden('프로젝트의 Discord 연결은 소유자나 관리자만 바꿀 수 있습니다.');
  const project=await this.options.projects.get(ref);
  if(channelId==='none'){
   const place=project.discord?.categoryId??project.discord?.mainChannel?.id??project.discord?.legacyChannelId;
   if(place&&await this.#unbind(project.id,place)){
    await this.options.audit('project.discord_unlinked',{projectId:project.id,placeId:place,by:actor.requester,viaTool:actor.tool??null});
    await this.#reload();
   }
   return {project:await this.options.projects.get(project.id),text:'Discord 연결을 해제했습니다. 프로젝트 본 대화는 웹에 남고 메신저와는 이어지지 않습니다.'};
  }
  if(actor.role!=='owner'||actor.tool)throw forbidden('본 대화 채널은 소유자가 웹 프로젝트 화면이나 agentos project discord 명령에서 직접 고릅니다.');
  if(!snowflake.test(channelId))throw new AppError('invalid_input','Discord 채널 ID를 입력하세요.',422);
  if(project.state==='archived')throw new AppError('conflict','보관된 프로젝트는 Discord에 연결하지 않습니다.',409);
  if(!this.#discord)throw offline('채널을 확인할 수 없습니다.');
  const place=await this.#discord.resolve(channelId),category=project.discord?.categoryId??null;
  const changed=await this.db.tx(async sql=>{
   const [current]=await sql`SELECT state,discord_main,discord_channel_id,discord_category_id FROM projects WHERE id=${project.id}`;
   if(!current||current.state==='archived')throw new AppError('conflict','보관되었거나 없는 프로젝트입니다.',409);
   // Choosing the same channel again changes nothing: no conversation is set aside twice and nothing is sent again.
   if(current.discord_channel_id===channelId&&!current.discord_category_id){
    if(Number(current.discord_main)!==1)throw new AppError('conflict','이 채널은 이미 이전 방식으로 이 프로젝트에 연결되어 있습니다. 새 규칙으로 바꾸려면 먼저 연결을 해제하세요.',409);
    return false;
   }
   const [privateContext]=await sql`SELECT session_id FROM project_private_contexts WHERE session_id=${project.sessionId}`;
   if(privateContext)throw new AppError('conflict','비공개 프로젝트 기록을 읽은 대화는 Discord에 연결할 수 없습니다.',409);
   const [other]=await sql`SELECT name FROM projects WHERE discord_channel_id=${channelId} AND id<>${project.id}`;
   if(other)throw new AppError('conflict','이 채널은 이미 프로젝트 "'+String(other.name)+'"에 연결되어 있습니다.',409);
   await this.#release(sql,project.id);
   const [before]=await sql`SELECT id FROM native_sessions WHERE channel='discord' AND external_ref=${channelId} AND id<>${project.sessionId}`;
   if(before)await sql`UPDATE native_sessions SET external_ref=${channelId+archivedMark+this.#now()} WHERE id=${String(before.id)}`;
   await this.#bind(sql,project.sessionId,channelId);
   await sql`UPDATE projects SET discord_main=1,discord_guild_id=${place.guildId},discord_channel_id=${channelId},discord_channel_name=${place.name},discord_category_id=NULL,
    discord_forum_id=NULL,discord_forum_problem=NULL,discord_displaced_session=${before?String(before.id):null},discord_displaced_category=${await this.#categoryOf(sql,channelId)},updated_at=${new Date(this.#now()).toISOString()} WHERE id=${project.id}`;
   // Completion lines not sent yet follow the project to its new channel.
   await sql`UPDATE project_channel_reports SET channel_id=${channelId} WHERE project_id=${project.id} AND sent_at IS NULL`;
   return true;
  });
  if(!changed)return {project:await this.options.projects.get(project.id),text:'이미 #'+place.name+' 채널이 프로젝트 "'+project.name+'"의 본 대화입니다.'};
  await this.#reload();
  await this.options.audit('project.discord_linked',{projectId:project.id,guildId:place.guildId,channelId,replacedCategoryId:category,by:actor.requester});
  let said='';
  try{await this.#discord.announce(channelId,'🔗 이 채널은 이제 프로젝트 "'+project.name+'"의 본 대화입니다. 여기에 쓴 메시지는 오케스트레이터에게 가고, 답·진행·질문·작업 완료 보고가 여기로 옵니다.');}
  catch{said=' ⚠️ 채널에 안내를 올리지 못했습니다. 봇의 메시지 보내기 권한을 확인하세요.';}
  return {project:await this.options.projects.get(project.id),text:'#'+place.name+' 채널을 프로젝트 "'+project.name+'"의 본 대화로 연결했습니다.'+(place.requireMention?' 이 채널은 멘션해야 답합니다.':'')
   +(category?' 이전 카테고리 연결은 끝났습니다. 그 카테고리의 다른 채널은 다시 각자의 대화를 쓰고 기록은 그대로 남습니다.':'')+' 이 채널의 이전 대화는 보관했다가 연결을 해제하면 되돌립니다.'+said};
 }

 /** The owner shows a task conversation of the web in a thread of the main channel; from then on it goes on in both places. */
 async openThread(ref:string,sessionId:string,actor:ProjectActor):Promise<{threadId:string;created:boolean}>{
  if(actor.role!=='owner'||actor.tool)throw forbidden('작업 대화는 소유자만 Discord 스레드로 열 수 있습니다.');
  const project=await this.options.projects.get(ref),channel=project.discord?.mainChannel;
  if(!channel)throw new AppError('conflict','먼저 프로젝트의 본 대화 채널을 고르세요.',409);
  const read=async(sql:Sql):Promise<{title:string;threadId:string|null}>=>{
   const [row]=await sql`SELECT s.title,s.channel,s.external_ref,ps.discord_thread FROM project_sessions ps JOIN native_sessions s ON s.id=ps.session_id
    WHERE ps.session_id=${sessionId} AND ps.project_id=${project.id} AND s.parent_session_id IS NULL AND s.archived_at IS NULL AND s.voice_owner_id IS NULL`;
   if(!row)throw new AppError('not_found','이 프로젝트의 작업 대화를 찾을 수 없습니다.',404);
   const ref=row.external_ref?String(row.external_ref):null,title=String(row.title);
   if(Number(row.discord_thread)===1&&row.channel==='discord'&&ref&&snowflake.test(ref)){return {title,threadId:ref};}
   if(row.channel!=='console'||ref)throw new AppError('conflict','이미 다른 채팅 채널에 연결된 대화입니다.',409);
   const [privateContext]=await sql`SELECT session_id FROM project_private_contexts WHERE session_id=${sessionId}`;
   if(privateContext)throw new AppError('conflict','비공개 프로젝트 기록을 읽은 대화는 Discord에 열 수 없습니다.',409);
   return {title,threadId:null};
  };
  const found=await read(this.db.sql);
  if(found.threadId){return {threadId:found.threadId,created:false};}
  if(!this.#discord)throw offline('스레드를 열 수 없습니다.');
  const threadId=await this.#discord.openThread(channel.id,found.title);
  await this.db.tx(async sql=>{
   if((await read(sql)).threadId)throw new AppError('conflict','다른 요청이 이미 스레드를 열었습니다.',409);
   const [still]=await sql`SELECT id FROM projects WHERE id=${project.id} AND discord_main=1 AND discord_channel_id=${channel.id}`;
   if(!still)throw new AppError('conflict','그 사이 본 대화 채널이 바뀌었습니다. 다시 시도하세요.',409);
   await this.#bind(sql,sessionId,threadId);
   await sql`UPDATE project_sessions SET discord_thread=1 WHERE session_id=${sessionId}`;
  });
  await this.#reload();
  await this.options.audit('project.discord_thread',{projectId:project.id,sessionId,threadId,channelId:channel.id,by:actor.requester});
  return {threadId,created:true};
 }

 /** A worker of the project's conversation ended while no run was waiting for it: one line with a link, kept until Discord took it. */
 async workerDone(item:{runId:string;sessionId:string;conversationId:string;title:string;state:string;finalText:string|null;errorMessage:string|null}){
  const link=[...this.#links.values()].find(entry=>entry.main&&entry.sessionId===item.conversationId);
  if(!link?.channelId)return;
  const url=this.options.publicUrl?this.options.publicUrl.replace(/\/+$/,'')+'/task-console?session='+item.sessionId:null;
  await this.db.sql`INSERT INTO project_channel_reports(id,project_id,channel_id,body,created_at) VALUES(${item.runId},${link.projectId},${link.channelId},${workerReportLine(item,url)},${this.#now()}) ON CONFLICT(id) DO NOTHING`;
  this.#discord?.reports();
 }
 /** Lines not sent yet, oldest first; what a channel could not take for a day is given up. */
 async pendingReports():Promise<ProjectReport[]>{
  const rows=await this.db.sql`SELECT r.id,r.channel_id,r.body FROM project_channel_reports r JOIN projects p ON p.id=r.project_id AND p.discord_main=1 AND p.discord_channel_id=r.channel_id
   WHERE r.sent_at IS NULL AND r.created_at>${this.#now()-24*3600_000} ORDER BY r.created_at,r.id LIMIT 50`;
  return rows.map(row=>({id:String(row.id),channelId:String(row.channel_id),body:String(row.body)}));
 }
 async reportSent(id:string){
  await this.db.sql`UPDATE project_channel_reports SET sent_at=${this.#now()} WHERE id=${id}`;
  await this.db.sql`DELETE FROM project_channel_reports WHERE created_at<${this.#now()-7*24*3600_000}`;
 }

 /** The channel's category as last seen (null: unknown), to tell whether it moved while its conversation was set aside. */
 async #categoryOf(sql:Sql,channelId:string){
  const [row]=await sql`SELECT category_id FROM project_channel_discovery WHERE platform='discord' AND channel_id=${channelId} ORDER BY observed_at DESC LIMIT 1`;
  return row?.category_id?String(row.category_id):null;
 }
 /** Gives a conversation a Discord place. Answers it gave before are history: the delivery outbox must not post them there now. */
 async #bind(sql:Sql,sessionId:string,ref:string){
  await this.#settle(sql,sessionId);
  await sql`UPDATE native_sessions SET channel='discord',external_ref=${ref} WHERE id=${sessionId}`;
 }
 async #settle(sql:Sql,sessionId:string){
  await sql`UPDATE native_runs SET channel_delivery_version=0 WHERE session_id=${sessionId} AND role='main' AND channel_delivery_version=1 AND finished_at IS NOT NULL
   AND NOT EXISTS(SELECT 1 FROM native_channel_deliveries d WHERE d.run_id=native_runs.id)`;
 }
 /** The project leaves its main channel: the channel's earlier conversation gets it back, threads opened from the web return to the web. */
 async #release(sql:Sql,projectId:string){
  const [row]=await sql`SELECT session_id,discord_main,discord_channel_id,discord_displaced_session,discord_displaced_category FROM projects WHERE id=${projectId}`;
  if(!row||Number(row.discord_main)!==1||!row.discord_channel_id)return;
  const channelId=String(row.discord_channel_id);
  await sql`UPDATE native_sessions SET channel='console',external_ref=NULL WHERE id=${String(row.session_id)} AND channel='discord' AND external_ref=${channelId}`;
  await sql`UPDATE native_sessions SET channel='console',external_ref=NULL WHERE channel='discord' AND id IN (SELECT session_id FROM project_sessions WHERE project_id=${projectId} AND discord_thread=1)`;
  await sql`UPDATE project_sessions SET discord_thread=0 WHERE project_id=${projectId} AND discord_thread=1`;
  if(row.discord_displaced_session){
   const id=String(row.discord_displaced_session),mark=channelId+archivedMark;
   const [taken]=await sql`SELECT id FROM native_sessions WHERE channel='discord' AND external_ref=${channelId}`;
   // Moved to another category meanwhile: it may belong to another project now, so the old conversation stays in the history.
   if(!taken&&await this.#categoryOf(sql,channelId)===(row.discord_displaced_category?String(row.discord_displaced_category):null)){
    await this.#settle(sql,id);
    await sql`UPDATE native_sessions SET external_ref=${channelId} WHERE id=${id} AND channel='discord' AND substr(external_ref,1,${mark.length})=${mark}`;
   }
  }
  await sql`UPDATE projects SET discord_main=0,discord_channel_id=NULL,discord_channel_name=NULL,discord_displaced_session=NULL,discord_displaced_category=NULL WHERE id=${projectId}`;
 }
 async #unbind(projectId:string,placeId:string){
  return this.db.tx(async sql=>{
   const [row]=await sql`SELECT session_id FROM projects WHERE id=${projectId} AND coalesce(discord_category_id,discord_channel_id)=${placeId}`;
   if(!row)return false;
   await this.#release(sql,projectId);
   await sql`DELETE FROM project_channel_reports WHERE project_id=${projectId} AND sent_at IS NULL`;
   await sql`UPDATE projects SET discord_guild_id=NULL,discord_category_id=NULL,discord_channel_id=NULL,discord_forum_id=NULL,discord_forum_problem=NULL,updated_at=${new Date(this.#now()).toISOString()} WHERE id=${projectId}`;
   await sql`UPDATE native_sessions SET channel='console',external_ref=NULL WHERE id=${String(row.session_id)} AND channel='discord' AND (external_ref=${placeId} OR external_ref=${'discord-category:'+placeId})`;
   return true;
  });
 }
}
