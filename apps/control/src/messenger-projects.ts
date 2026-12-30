import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {canonicalRoot} from './workspace-host.ts';
import {SerialQueue} from './channel-common.ts';
import {createHash,randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {ProjectCreate} from '@agent-os/contracts/projects';
import {type OriginAddress,originStableKey} from '@agent-os/contracts/workspace-projects';
import type {Database,Sql} from '@agent-os/db';
import type {ProjectService,ProjectActor} from './projects.ts';

type MessengerAddress=OriginAddress|(Omit<OriginAddress,'platform'>&{platform:'telegram'});
export type MessengerPlace=MessengerAddress&{name:string;category:string;categoryId?:string|undefined;observedAt?:number};
const stableKey=({platform,connectorId,teamId,channelId}:MessengerAddress)=>platform==='telegram'
 ?[platform,connectorId,teamId,channelId].join(':'):originStableKey({platform,connectorId,teamId,channelId});
export interface MessengerDiscovery {
 knownDiscord(connectorId:string):Promise<{guildId:string;channelId:string}[]>;
 seen(place:MessengerPlace):Promise<void>;
 gone(address:MessengerAddress,observedAt?:number):Promise<void>;
}
export const observedNow=()=>performance.timeOrigin+performance.now();
const owner:ProjectActor={role:'owner',requester:{kind:'owner'}};
const normalized=(s:unknown)=>String(s??'').normalize('NFC').toLowerCase().replace(/[\s_-]+/gu,'');
const leaf=(path:unknown)=>String(path??'').replace(/[\\/]+$/,'').split(/[\\/]/).at(-1);
const label=(s:string,size=80)=>s.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,size);
type Row=Record<string,unknown>;
const discordCategory=(row:Row)=>row.platform==='discord'&&row.channel_id===row.category_id;
const linkable=(row:Row)=>row.platform!=='discord'||discordCategory(row);
// Separate Control instances may share a process in tests or during startup. Do not let one
// synchronous SQLite writer wait on another writer that needs this same event loop to commit.
const discoveryWrites=new SerialQueue();
async function localFolders(folder:string|null,names:ReadonlySet<string>){
 const matches=new Map<string,string[]>();
 if(!folder||!names.size)return matches;
 const entries=await readdir(folder,{withFileTypes:true}).catch(()=>[]);
 for(const entry of entries){
  const name=normalized(entry.name);
  if(!entry.isDirectory()||entry.name.startsWith('.')||!names.has(name))continue;
  const path=join(folder,entry.name),checked=await canonicalRoot(path);
  if(checked?.root!==path||checked.cwd!==path)continue;
  matches.set(name,[...(matches.get(name)??[]),path]);
 }
 return matches;
}
type FolderMatches=Awaited<ReturnType<typeof localFolders>>;

/** Discovery never binds or moves a native conversation on the messenger. It only records its project membership. */
export class MessengerProjects implements MessengerDiscovery {
 constructor(private readonly db:Database,private readonly projects:ProjectService){}
 async knownDiscord(connectorId:string){
  const rows=await this.db.sql`SELECT team_id,channel_id FROM project_channel_discovery WHERE platform='discord' AND connector_id=${connectorId} AND present=1 AND (category_id IS NULL OR channel_id<>category_id)`;
  return rows.map(row=>({guildId:String(row.team_id),channelId:String(row.channel_id)}));
 }
 seen(place:MessengerPlace){return discoveryWrites.run(()=>this.observe(place));}
 private async observe(place:MessengerPlace){
  const {platform,connectorId,teamId,channelId}=place;
  const key=stableKey(place),stamp=place.observedAt??observedNow(),name=label(place.name),category=label(place.category)||'채널';
  if(!name||!normalized(name))return;
  const categoryId=place.categoryId??null;
  await this.db.tx(async sql=>{
   const [previous]=await sql`SELECT category_id,observed_at FROM project_channel_discovery WHERE stable_key=${key}`;
   if(previous&&Number(previous.observed_at)>stamp)return;
   if(platform==='discord'&&previous&&previous.category_id!==categoryId) {
    const [rollout]=await sql`SELECT discord_categories_approved FROM project_channel_rollout WHERE id=1`;
    if(rollout?.discord_categories_approved)await this.detachDiscordSession(sql,channelId);
   }
   await sql`INSERT INTO project_channel_discovery(stable_key,platform,connector_id,team_id,channel_id,name,category,category_id,observed_at)
    VALUES(${key},${platform},${connectorId},${teamId},${channelId},${name},${category},${categoryId},${stamp})
    ON CONFLICT(stable_key) DO UPDATE SET name=excluded.name,category=excluded.category,category_id=excluded.category_id,present=1,observed_at=excluded.observed_at
    WHERE project_channel_discovery.observed_at<=excluded.observed_at`;
   if(platform==='discord'&&categoryId&&categoryId!==channelId){
    const categoryKey=stableKey({...place,channelId:categoryId});
    await sql`INSERT INTO project_channel_discovery(stable_key,platform,connector_id,team_id,channel_id,name,category,category_id,observed_at)
     VALUES(${categoryKey},'discord',${connectorId},${teamId},${categoryId},${category},${category},${categoryId},${stamp})
     ON CONFLICT(stable_key) DO UPDATE SET name=excluded.name,category=excluded.category,category_id=excluded.category_id,present=1,observed_at=excluded.observed_at
     WHERE project_channel_discovery.observed_at<=excluded.observed_at`;
   }
  });
  if(platform==='discord'){
   if(categoryId)await this.sync(stableKey({...place,channelId:categoryId}));
   return;
  }
  await this.sync(key);
 }
 gone(address:MessengerAddress,observedAt=observedNow()){return discoveryWrites.run(()=>this.remove(address,observedAt));}
 private async remove(address:MessengerAddress,observedAt:number){
  const {platform,connectorId,teamId,channelId}=address,key=stableKey(address);
  await this.db.tx(async sql=>{
   const [row]=await sql`SELECT * FROM project_channel_discovery WHERE stable_key=${key}`;
   if(row&&Number(row.observed_at)>observedAt)return;
   if(platform==='discord'){
    if(row&&discordCategory(row)){
     await this.detachCategorySessions(sql,row);
    }else await this.detachDiscordSession(sql,channelId);
   }
   await sql`INSERT INTO project_channel_discovery(stable_key,platform,connector_id,team_id,channel_id,name,category,present,observed_at)
    VALUES(${key},${platform},${connectorId},${teamId},${channelId},'','',0,${observedAt})
    ON CONFLICT(stable_key) DO UPDATE SET present=0,observed_at=excluded.observed_at WHERE project_channel_discovery.observed_at<=excluded.observed_at`;
  });
 }
 private async detachCategorySessions(sql:Sql,category:Row){
  const children=await sql`SELECT channel_id FROM project_channel_discovery WHERE platform='discord' AND connector_id=${String(category.connector_id)}
   AND team_id=${String(category.team_id)} AND category_id=${String(category.channel_id)} AND channel_id<>category_id`;
  for(const child of children)await this.detachDiscordSession(sql,String(child.channel_id));
 }
 /** Leave the old project with its conversation and runs; only release its live channel routing key. */
 private async detachDiscordSession(sql:Sql,channelId:string){
  await sql`UPDATE native_sessions SET external_ref=${channelId+'#category-left:'+randomUUID()}
   WHERE channel='discord' AND external_ref=${channelId} AND id IN (SELECT session_id FROM project_sessions WHERE messenger_managed=1 AND messenger_key IS NOT NULL)`;
 }

 optOut(key:string,value:boolean){return discoveryWrites.run(()=>this.setOptOut(key,value));}
 private async setOptOut(key:string,value:boolean){
  const rows=await this.db.tx(async sql=>{
   const changed=await sql`UPDATE project_channel_discovery SET opted_out=${value?1:0} WHERE stable_key=${key} RETURNING *`;
   if(value&&changed[0]&&discordCategory(changed[0]))await this.detachCategorySessions(sql,changed[0]);
   return changed;
  });
  if(!rows.length)throw new AppError('not_found','채널을 찾을 수 없습니다.',404);
  if(!value)await this.sync(key);
  return this.list();
 }
 async list(){
  const [initial]=await this.db.sql`SELECT state,discord_categories_approved FROM project_channel_rollout WHERE id=1`;
  const folder=(initial?.state==='pending'||initial?.state==='active'&&!initial.discord_categories_approved)?await this.projects.messengerProjectFolder().catch(()=>null):null;
  const folders=await this.previewFolders(folder);
  return this.db.readSnapshot(async sql=>{
  const [rollout]=await sql`SELECT state,batch_id,discord_categories_approved,discord_category_batch_id FROM project_channel_rollout WHERE id=1`;
  const rows=await sql`SELECT d.*,coalesce(o.project_id,d.telegram_project_id) AS project_id FROM project_channel_discovery d LEFT JOIN project_origins o ON o.id=d.origin_id WHERE d.name<>'' ORDER BY platform,team_id,category,name,stable_key`;
  const choices=rows.filter(linkable);
  const review=rollout?.state==='pending'?choices:rollout?.state==='active'&&!rollout.discord_categories_approved?choices.filter(discordCategory):[];
  const preview=rollout?.state==='pending'||review.length?await this.plan(sql,review,folders,folder):null;
  return {state:String(rollout?.state),undoable:!!(rollout?.discord_category_batch_id??rollout?.batch_id),preview,channels:choices.map(row=>({key:String(row.stable_key),platform:String(row.platform),teamId:String(row.team_id),channelId:String(row.channel_id),name:String(row.name),category:String(row.category),
   present:!!row.present,optedOut:!!row.opted_out,conflict:row.conflict==null?null:String(row.conflict),projectId:row.project_id==null?null:String(row.project_id)}))};
 });}
 private async previewFolders(folder:string|null){
  if(!folder)return localFolders(null,new Set());
  const rows=await this.db.sql`SELECT name FROM project_channel_discovery WHERE present=1 AND opted_out=0`;
  return localFolders(folder,new Set(rows.map(row=>normalized(row.name))));
 }
 private async plan(sql:Sql,rows:readonly Row[],folders:FolderMatches,folder:string|null){
  const items=[],reservedProjects=new Set<string>(),reservedNames=new Set<string>();
  for(const place of rows){
   if(!place.present||place.opted_out)continue;
   const choice=await this.choose(sql,place,folders),name=String(place.name),normalizedName=normalized(name);
   const existing=choice.id?(await sql`SELECT name FROM projects WHERE id=${choice.id}`)[0]:null;
   const conflict=choice.conflict??(!choice.origin&&!choice.legacy&&(choice.id?reservedProjects.has(choice.id):reservedNames.has(normalizedName))?'같은 이름을 쓰는 채널이 이미 연결될 예정입니다.':null);
   if(!conflict){if(!choice.id)reservedNames.add(normalizedName);else reservedProjects.add(choice.id);}
   items.push({key:String(place.stable_key),name,category:String(place.category),platform:String(place.platform),action:conflict?'conflict':choice.id?'link':'create',projectId:choice.id??null,projectName:String(existing?.name??name),workDir:choice.folder??(choice.id?null:folder),conflict,
    sessions:conflict?[]:(await this.candidates(sql,place)).map(row=>({id:String(row.id),title:String(row.title)}))});
  }
  return {version:createHash('sha256').update(JSON.stringify(items)).digest('hex'),items};
 }
 approve(version:string){return discoveryWrites.run(()=>this.applyPreview(version));}
 private async applyPreview(version:string){
  const folder=await this.projects.messengerProjectFolder(),folders=await this.previewFolders(folder),batch=randomUUID();
  const created=await this.db.tx(async sql=>{
   const [mode]=await sql`SELECT state,discord_categories_approved FROM project_channel_rollout WHERE id=1`;
   if(mode?.state==='active'&&mode.discord_categories_approved)return [];
   if(mode?.state!=='pending'&&mode?.state!=='active')throw new AppError('conflict','이전이 이미 취소되었습니다.',409);
   const rows=await sql`SELECT * FROM project_channel_discovery ORDER BY platform,team_id,category,name,stable_key`;
   const review=rows.filter(mode.state==='active'?discordCategory:linkable);
   const plan=await this.plan(sql,review,folders,folder);
   if(version!==plan.version)throw new AppError('conflict','채널이나 대화 목록이 바뀌었습니다. 새 목록을 확인하세요.',409);
   if(!plan.items.length)throw new AppError('conflict','연결할 채널을 찾을 때까지 기다려 주세요.',409);
   const ids:string[]=[];
   const places=new Map(rows.map(row=>[String(row.stable_key),row]));
   for(const item of plan.items){
    if(item.conflict){
     const place=places.get(item.key)!;
     if(discordCategory(place))await this.detachCategorySessions(sql,place);
     await sql`UPDATE project_channel_discovery SET conflict=${item.conflict} WHERE stable_key=${item.key}`;
     continue;
    }
    const id=await this.syncPlace(sql,places.get(item.key)!,folder,folders,batch);
    if(id)ids.push(id);
   }
   const categories=plan.items.some(item=>item.platform==='discord'&&!item.conflict);
   if(categories)await sql`INSERT INTO project_discord_category_consent(id) VALUES(1) ON CONFLICT DO NOTHING`;
   if(mode.state==='active'){
    if(categories)await sql`UPDATE project_channel_rollout SET discord_category_batch_id=${batch},discord_categories_approved=1 WHERE id=1`;
   }else await sql`UPDATE project_channel_rollout SET state='active',batch_id=${batch},discord_categories_approved=${categories?1:0} WHERE id=1`;
   return ids;
  });
  for(const id of created)await this.projects.finishCreation(id,owner);
  return this.list();
 }
 undo(){return discoveryWrites.run(()=>this.revertPreview());}
 private async revertPreview(){
  await this.db.tx(async sql=>{
   const [row]=await sql`SELECT batch_id,discord_category_batch_id FROM project_channel_rollout WHERE id=1 AND state='active'`;
   const lastBatch=row?.discord_category_batch_id??row?.batch_id;
   if(!lastBatch)return;
   const batch=String(lastBatch),now=new Date().toISOString();
   const applied=await sql`SELECT d.*,coalesce(o.project_id,d.telegram_project_id) AS project_id FROM project_channel_discovery d LEFT JOIN project_origins o ON o.id=d.origin_id WHERE d.batch_id=${batch} AND coalesce(o.project_id,d.telegram_project_id) IS NOT NULL`;
   for(const row of applied){
    const originId=String(row.origin_id),projectId=String(row.project_id);
    await sql`DELETE FROM project_sessions WHERE messenger_key=${String(row.stable_key)} AND messenger_managed=1`;
    if(row.managed)await sql`UPDATE project_origins SET revoked_at=${now} WHERE id=${originId} AND authorized_by IS NULL AND revoked_at IS NULL`;
    if(row.created_project)await sql`UPDATE projects SET state='archived',updated_at=${now} WHERE id=${projectId} AND state='active' AND discord_channel_id IS NULL AND discord_category_id IS NULL
     AND NOT EXISTS(SELECT 1 FROM native_runs nr WHERE nr.session_id=projects.session_id)
     AND NOT EXISTS(SELECT 1 FROM project_sessions s WHERE s.project_id=projects.id)
     AND NOT EXISTS(SELECT 1 FROM project_workspaces w WHERE w.project_id=projects.id)
     AND NOT EXISTS(SELECT 1 FROM project_todos t WHERE t.project_id=projects.id)
     AND NOT EXISTS(SELECT 1 FROM project_run_defaults r WHERE r.project_id=projects.id)
     AND NOT EXISTS(SELECT 1 FROM project_origins o WHERE o.project_id=projects.id AND o.revoked_at IS NULL)`;
   }
   await sql`UPDATE project_channel_discovery SET origin_id=NULL,telegram_project_id=NULL,managed=0,created_project=0,last_auto_name=NULL,batch_id=NULL WHERE batch_id=${batch}`;
   if(row?.discord_category_batch_id)await sql`UPDATE project_channel_rollout SET discord_category_batch_id=NULL,discord_categories_approved=0 WHERE id=1`;
   else await sql`UPDATE project_channel_rollout SET state='undone',batch_id=NULL,discord_categories_approved=0 WHERE id=1`;
  });
  await this.projects.start();
  return this.list();
 }
 private async alreadyLinked(sql:Sql,projectId:string){
  const [linked]=await sql`SELECT id FROM project_origins WHERE project_id=${projectId} AND revoked_at IS NULL
   UNION ALL SELECT stable_key FROM project_channel_discovery WHERE telegram_project_id=${projectId} LIMIT 1`;
  return !!linked;
 }
 private async matches(sql:Sql,place:Row){
  const name=normalized(place.name),all=await sql`SELECT id,name,work_dir,discord_channel_id,discord_category_id FROM projects WHERE state<>'archived'`,folders=await sql`SELECT project_id,root FROM project_workspaces WHERE project_id IS NOT NULL`;
  const matchingFolders=new Set(folders.filter(row=>normalized(leaf(row.root))===name).map(row=>row.project_id));
  return all.filter(row=>normalized(row.name)===name||normalized(leaf(row.work_dir))===name||matchingFolders.has(row.id));
 }
 resolveConflict(key:string,projectId:string){return discoveryWrites.run(()=>this.selectProject(key,projectId));}
 private async selectProject(key:string,projectId:string){
  const folder=await this.projects.messengerProjectFolder();
  await this.db.tx(async sql=>{
   const [mode]=await sql`SELECT state,discord_categories_approved FROM project_channel_rollout WHERE id=1`;
   const [place]=await sql`SELECT * FROM project_channel_discovery WHERE stable_key=${key} AND conflict IS NOT NULL AND opted_out=0 AND present=1`;
   if(!place||!linkable(place)||mode?.state!=='active'||place.platform==='discord'&&!mode.discord_categories_approved)throw new AppError('conflict','지금은 이 채널의 연결을 바꿀 수 없습니다.',409);
   const match=(await this.matches(sql,place)).find(row=>row.id===projectId);
   if(!match)throw new AppError('conflict','채널과 이름이 같은 프로젝트를 선택하세요.',409);
   const [linked]=await sql`SELECT id FROM project_origins WHERE (project_id=${projectId} OR stable_key=${key}) AND revoked_at IS NULL`;
   if(linked||match.discord_channel_id||match.discord_category_id||await this.alreadyLinked(sql,projectId))throw new AppError('conflict','이미 연결된 채널이나 프로젝트입니다.',409);
   await this.syncPlace(sql,place,folder,new Map(),null,projectId);
  });
  return this.list();
 }
 private async choose(sql:Sql,place:Row,folders:FolderMatches){
  if(place.telegram_project_id)return {id:String(place.telegram_project_id),legacy:false};
  const [existing]=await sql`SELECT id,project_id FROM project_origins WHERE stable_key=${String(place.stable_key)} AND revoked_at IS NULL`;
  if(existing)return {id:String(existing.project_id),origin:String(existing.id),legacy:false};
  // A revoked origin is an explicit owner decision, not an invitation to create it again.
  const [revoked]=await sql`SELECT id FROM project_origins WHERE stable_key=${String(place.stable_key)} AND revoked_at IS NOT NULL`;
  if(revoked)return {conflict:'이 채널은 프로젝트에서 연결을 해제했습니다.'};
  if(discordCategory(place)){
   const [direct]=await sql`SELECT id FROM projects WHERE discord_category_id=${String(place.channel_id)} AND discord_guild_id=${String(place.team_id)}`;
   if(direct)return {id:String(direct.id),legacy:true};
   const legacy=await sql`SELECT DISTINCT p.id,p.discord_channel_id,p.discord_category_id FROM project_channel_discovery d JOIN projects p ON p.id=(
     SELECT o.project_id FROM project_origins o WHERE o.id=d.origin_id AND o.revoked_at IS NULL)
     OR (p.discord_channel_id=d.channel_id AND p.discord_guild_id=d.team_id AND p.discord_category_id IS NULL)
    WHERE d.platform='discord' AND d.connector_id=${String(place.connector_id)} AND d.team_id=${String(place.team_id)}
     AND d.category_id=${String(place.channel_id)} AND d.channel_id<>d.category_id AND d.present=1 AND d.opted_out=0`;
   if(legacy.length>1)return {conflict:'카테고리에 이전 프로젝트가 여러 개 있습니다. 기록을 합치지 않았습니다.'};
   if(legacy.length===1){
    const [previous]=legacy;
    if(previous!.discord_channel_id&&!previous!.discord_category_id)return {conflict:'기존 Discord 직접 연결은 해당 프로젝트 카드에서 카테고리로 바꾸세요.'};
    const id=String(previous!.id);
    const [other]=await sql`SELECT d.stable_key FROM project_channel_discovery d JOIN project_origins o ON o.id=d.origin_id WHERE d.platform='discord'
     AND d.channel_id=d.category_id AND o.project_id=${id} AND o.revoked_at IS NULL AND d.stable_key<>${String(place.stable_key)}`;
    if(other)return {conflict:'이전 프로젝트는 이미 다른 카테고리에 연결되어 있습니다.'};
    return {id,legacy:false};
   }
  }
  const candidates=await this.matches(sql,place);
  const bareFolders:string[]=[];
  for(const path of folders.get(normalized(place.name))??[]){
   const [bound]=await sql`SELECT root FROM project_workspaces WHERE root=${path} AND on_control=1`;
   if(!bound&&!candidates.some(project=>String(project.work_dir)===path))bareFolders.push(path);
  }
  if(candidates.length+bareFolders.length>1)return {conflict:'이름이 같은 프로젝트나 폴더가 여러 개 있습니다. 연결할 곳을 확인하세요.'};
  const [match]=candidates;
  if(!match)return bareFolders[0]?{folder:bareFolders[0]}:{};
  if(match.discord_channel_id||match.discord_category_id||await this.alreadyLinked(sql,String(match.id)))return {conflict:'이름이 같은 프로젝트가 이미 다른 채널에 연결되어 있습니다.'};
  return {id:String(match.id),legacy:false};
 }
 private async sync(key:string){
  const [rollout]=await this.db.sql`SELECT state,discord_categories_approved FROM project_channel_rollout WHERE id=1`;
  if(rollout?.state!=='active')return;
  let folder:string;
  try{folder=await this.projects.messengerProjectFolder();}catch(error){if(error instanceof AppError)return;throw error;}
  const [observed]=await this.db.sql`SELECT name FROM project_channel_discovery WHERE stable_key=${key}`;
  const folders=await localFolders(folder,new Set([normalized(observed?.name)]));
  const created=await this.db.tx(async sql=>{
   const [mode]=await sql`SELECT state,discord_categories_approved FROM project_channel_rollout WHERE id=1`;
   const [place]=await sql`SELECT * FROM project_channel_discovery WHERE stable_key=${key} AND present=1 AND opted_out=0`;
   return mode?.state==='active'&&place&&linkable(place)&&(place.platform!=='discord'||!!mode.discord_categories_approved)?this.syncPlace(sql,place,folder,folders,null):null;
  });
  if(created)await this.projects.finishCreation(created,owner);
 }
 private async syncPlace(sql:Sql,place:Row,folder:string,folders:FolderMatches,batch:string|null,forceProject?:string){
   const key=String(place.stable_key);
   const [attached]=place.origin_id?await sql`SELECT id,project_id FROM project_origins WHERE id=${String(place.origin_id)} AND revoked_at IS NULL`:[];
   const choice=attached?{id:String(attached.project_id),origin:String(attached.id),legacy:false}:forceProject?{id:forceProject,legacy:false}:await this.choose(sql,place,folders);
   if(choice.conflict){
    await sql`UPDATE project_channel_discovery SET conflict=${choice.conflict} WHERE stable_key=${key} AND conflict IS NULL`;
    return null;
   }
   const name=String(place.name),category=String(place.category);
   const workDir=choice.folder??folder;
   const projectId=choice.id??(await this.projects.insertProject(sql,ProjectCreate.parse({name,workDir}),workDir,owner)).id;
   const originId=choice.origin??randomUUID();
   if(place.platform!=='telegram'&&(!choice.origin||place.managed||choice.legacy)){
    await sql`INSERT INTO project_channel_groups(id,project_id,name) VALUES(${randomUUID()},${projectId},${category}) ON CONFLICT(project_id,name) DO NOTHING`;
    const [group]=await sql`SELECT id FROM project_channel_groups WHERE project_id=${projectId} AND name=${category}`;
    if(choice.origin)await sql`UPDATE project_origins SET group_id=${String(group!.id)},label=${name} WHERE id=${originId}`;
    else await sql`INSERT INTO project_origins(id,project_id,group_id,platform,connector_id,team_id,channel_id,stable_key,label,visibility,legacy)
     VALUES(${originId},${projectId},${String(group!.id)},${String(place.platform)},${String(place.connector_id)},${String(place.team_id)},${String(place.channel_id)},${key},${name},'origin',${choice.legacy?1:0})`;
   }
   if(place.last_auto_name&&place.last_auto_name!==name){
    await sql`UPDATE projects SET name=${name} WHERE id=${projectId} AND name=${String(place.last_auto_name)}`;
   }
   await sql`UPDATE project_channel_discovery SET origin_id=${place.platform==='telegram'?null:originId},telegram_project_id=${place.platform==='telegram'?projectId:null},conflict=NULL,
    managed=${place.managed||(!choice.origin&&!choice.legacy)?1:0},created_project=${place.created_project||!choice.id?1:0},
    last_auto_name=${!choice.id||place.last_auto_name?name:null},batch_id=coalesce(batch_id,${batch}) WHERE stable_key=${key}`;
   for(const session of await this.candidates(sql,place))await this.addSession(sql,String(session.id),projectId,place.platform==='telegram'?null:originId,key);
   return choice.id?null:projectId;
 }
 private async candidates(sql:Sql,place:Row){
  if(discordCategory(place))return sql`SELECT DISTINCT s.id,s.title FROM project_channel_discovery d JOIN native_sessions s
   ON (s.external_ref=d.channel_id OR substr(s.external_ref,1,length(d.channel_id)+10)=d.channel_id||'#archived:')
   WHERE d.platform='discord' AND d.connector_id=${String(place.connector_id)} AND d.team_id=${String(place.team_id)}
    AND d.category_id=${String(place.channel_id)} AND d.channel_id<>d.category_id AND d.present=1 AND d.opted_out=0
    AND s.channel='discord' AND s.parent_session_id IS NULL AND s.project_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM project_sessions ps WHERE ps.session_id=s.id) ORDER BY s.id`;
  const messengerPrefix=place.platform==='slack'?'slack:':place.platform==='telegram'?'telegram:':'',base=messengerPrefix+String(place.channel_id),archived=base+'#archived:',topic=base+':';
  return sql`SELECT s.id,s.title FROM native_sessions s WHERE s.channel='discord' AND s.parent_session_id IS NULL AND s.project_id IS NULL
   AND instr(s.external_ref,'#guest:')=0 AND (s.external_ref=${base} OR substr(s.external_ref,1,${archived.length})=${archived}
    OR (${!!messengerPrefix?1:0}=1 AND substr(s.external_ref,1,${topic.length})=${topic}))
   AND NOT EXISTS(SELECT 1 FROM project_sessions ps WHERE ps.session_id=s.id) ORDER BY s.updated_at DESC,s.id`;
 }
 private async addSession(sql:Sql,id:string,projectId:string,originId:string|null,key:string){
  // Distinct sessions of one thread (including /new history) stay distinct. This key never replaces manual routing's thread key.
  await sql`INSERT INTO project_sessions(session_id,project_id,origin_id,thread_id,created_at,last_used_at,messenger_managed,messenger_key)
   SELECT id,${projectId},${originId},${originId?'messenger:'+id:null},created_at,updated_at,1,${key} FROM native_sessions
   WHERE id=${id} AND parent_session_id IS NULL AND project_id IS NULL AND instr(external_ref,'#guest:')=0 ON CONFLICT DO NOTHING`;
 }
 /** The session already passed the existing connector admission checks. No new permission or conversation routing is granted. */
 private async membership(sql:Sql,ref:string,team?:string){
  // Google Chat takes no part in messenger projects: its refs must not read as Discord channels.
  if(ref.includes('#guest:')||ref.startsWith('googlechat:'))return;
  const platform=ref.startsWith('telegram:')?'telegram':ref.startsWith('slack:')?'slack':'discord';
  const channel=(platform==='discord'?ref:ref.slice(platform.length+1)).split(/[:#]/)[0];
  if(!channel||platform==='telegram'&&!/^-\d+$/.test(channel))return;
  if(platform==='discord'){
   const rows=await sql`SELECT c.stable_key,o.id,o.project_id FROM project_channel_discovery d
    JOIN project_channel_discovery c ON c.platform='discord' AND c.connector_id=d.connector_id AND c.team_id=d.team_id
     AND c.channel_id=d.category_id AND c.category_id=c.channel_id AND c.present=1 AND c.opted_out=0
    JOIN project_origins o ON o.id=c.origin_id AND o.revoked_at IS NULL
    JOIN project_channel_rollout r ON r.id=1 AND r.state='active' AND r.discord_categories_approved=1
    WHERE d.platform='discord' AND d.channel_id=${channel} AND d.channel_id<>d.category_id AND d.present=1 AND d.opted_out=0
     AND (${team??null} IS NULL OR d.team_id=${team??null})`;
   if(rows.length)return rows.length===1?rows[0]:undefined;
   // Until the upgrade is approved (or after undo), keep existing channel-era links working.
   const legacy=await sql`SELECT d.stable_key,o.id,o.project_id FROM project_channel_discovery d
    JOIN project_origins o ON o.id=d.origin_id AND o.revoked_at IS NULL
    JOIN project_channel_rollout r ON r.id=1 AND r.state='active' AND r.discord_categories_approved=0
    WHERE d.platform='discord' AND d.channel_id=${channel} AND (d.category_id IS NULL OR d.channel_id<>d.category_id)
     AND d.present=1 AND d.opted_out=0 AND (${team??null} IS NULL OR d.team_id=${team??null})`;
   return legacy.length===1?legacy[0]:undefined;
  }
  const rows=await sql`SELECT d.stable_key,o.id,coalesce(o.project_id,d.telegram_project_id) AS project_id
   FROM project_channel_discovery d LEFT JOIN project_origins o ON o.id=d.origin_id AND o.revoked_at IS NULL
   JOIN project_channel_rollout r ON r.id=1 AND r.state='active' WHERE d.platform=${platform} AND d.channel_id=${channel}
   AND coalesce(o.project_id,d.telegram_project_id) IS NOT NULL
   AND d.present=1 AND d.opted_out=0 AND (${team??null} IS NULL OR d.team_id=${team??null})`;
  return rows.length===1?rows[0]:undefined;
 }
 async hasChannel(ref:string){return !!await this.membership(this.db.sql,ref);}
 async attach(sql:Sql,id:string,ref:string,team?:string){
  const row=await this.membership(sql,ref,team);
  if(row)await this.addSession(sql,id,String(row.project_id),row.id==null?null:String(row.id),String(row.stable_key));
 }
}
