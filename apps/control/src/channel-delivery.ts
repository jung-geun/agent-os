import {randomUUID} from 'node:crypto';
import type {Database} from '@agent-os/db';
import type {NativeCompletion} from './native-channel.ts';
import {NativeQuestion,NativeRunState} from '@agent-os/contracts/native-agent';
import {isQuietCompletion} from '@agent-os/contracts/native-wake';
import {channelDeadline} from './channel-deadline.ts';

type Platform='discord'|'slack'|'telegram'|'googlechat';
const hour=3600_000,claimMs=45_000;
export const lateDeliveryMs=60_000;
/** Pause after a failed attempt: 5 s at first, then longer up to 10 minutes, so a deleted channel or a missing permission is not asked every few seconds for a day. */
export const deliveryRetryMs=(attempts:number)=>Math.min(600_000,5_000*2**Math.max(0,Math.min(attempts,10)-2));
export const deliveryDraft='답변을 준비하고 있습니다…';
/** The platform definitively says this message ID no longer exists (not a network or permission error). */
export class DeliveryMessageMissing extends Error {}
export interface DeliveryRoute {platform:Platform;ref:string;runId:string}
export interface DeliveryChunk {text:string;replyTo?:string;guild?:boolean;retry?:string;/** Offers "이어서 진행" (discord-resume-picker.ts). */resume?:boolean;silent?:boolean;ask?:NativeQuestion;image?:{name:string;base64:string;description:string;fallback:string}}
export interface DeliveryIO {
 plan(saved:NativeCompletion):Promise<DeliveryChunk[]>;
 reserve(chunk:DeliveryChunk,slot:number,signal:AbortSignal,revision:number):Promise<string>;
 publish(id:string,chunk:DeliveryChunk,signal:AbortSignal):Promise<void>;
 remove?(liveId:string,signal:AbortSignal):Promise<void>;
 close?(liveId:string,answerId:string,guildId:string|null,signal:AbortSignal):Promise<void>;
}

/** A small SQLite outbox. No database transaction is held while a messenger request is in flight. */
export class ChannelDelivery {
 #listeners=new Set<()=>void>();
 constructor(readonly db:Database,readonly log:()=>void=()=>{},readonly now:()=>number=Date.now){}
 notify(){for(const listener of this.#listeners)try{listener();}catch{this.log();}}
 wake(platform:Platform,signal:AbortSignal,ready:()=>boolean,deliver:(route:DeliveryRoute,signal:AbortSignal)=>Promise<void>){
  let working=false;
  const sweep=()=>{
   if(working||signal.aborted||!ready())return;
   working=true;
   void channelDeadline(45_000,signal,async pass=>{
    const now=this.now(),since=new Date(now-24*hour).toISOString();
    // Recovery paths can terminalize an abandoned run without executing NativeAgent.finish.
    await this.db.sql`INSERT INTO native_channel_deliveries(run_id,platform,ref,finished_at,live_id,guild_id)
     SELECT c.run_id,c.platform,c.ref,c.finished_at,c.live_id,c.guild_id FROM native_channel_delivery_candidates c
     WHERE c.platform=${platform} AND c.ref NOT LIKE 'googlechat:%' AND c.finished_at>=${since} AND NOT EXISTS(SELECT 1 FROM native_channel_deliveries d WHERE d.run_id=c.run_id)
     ORDER BY c.finished_at,c.run_id LIMIT 12 ON CONFLICT(run_id) DO NOTHING`;
    const before=new Date(now-6_000).toISOString();
    const rows=await this.db.sql`SELECT run_id,ref FROM native_channel_deliveries
     WHERE platform=${platform} AND finished_at>=${since} AND finished_at<=${before} AND next_at<=${now} AND lease_until<=${now}
      AND (posted_at IS NULL OR (live_id IS NOT NULL AND closed_at IS NULL))
     ORDER BY finished_at,run_id LIMIT 12`;
    for(const row of rows){
     if(pass.aborted||!ready())break;
     await deliver({platform,runId:String(row.run_id),ref:String(row.ref)},pass).catch(()=>this.log());
    }
   }).catch(()=>{if(!signal.aborted)this.log();}).finally(()=>{working=false;});
  };
  const timer=setInterval(sweep,5_000);timer.unref();
  this.#listeners.add(sweep);
  const stop=()=>{clearInterval(timer);this.#listeners.delete(sweep);};
  signal.addEventListener('abort',stop,{once:true});
  if(signal.aborted)stop();else sweep();
  return sweep;
 }
 async tracked(runId:string){return !!(await this.db.sql`SELECT run_id FROM native_channel_deliveries WHERE run_id=${runId}`)[0];}
 async view(runId:string,ref:string,liveId:string,guildId?:string){
  await this.db.sql.begin(async sql=>{
   const saved=await sql`INSERT INTO native_channel_delivery_views(run_id,ref,message_id,guild_id)
    SELECT id,${ref},${liveId},${guildId??null} FROM native_runs WHERE id=${runId} AND channel_delivery_version=1
    ON CONFLICT DO NOTHING RETURNING message_id`;
   if(!saved.length)return;
   await sql`UPDATE native_runs SET channel_live_id=${liveId},channel_live_ref=${ref},channel_live_guild=${guildId??null}
    WHERE id=${runId} AND state IN ('queued','running')`;
   await sql`UPDATE native_channel_deliveries SET live_id=${liveId},guild_id=${guildId??null},closed_at=NULL
    WHERE run_id=${runId} AND (ref=${ref} OR substr(ref,1,instr(ref,'#')-1)=${ref})`;
  });
 }
 /** Only a confirmed deletion can forget a view; moves which leave a pointer are still closed by the outbox. */
 async removedView(runId:string,ref:string,liveId:string){
  await this.db.sql`UPDATE native_channel_delivery_views SET closed_at=${this.now()} WHERE run_id=${runId} AND ref=${ref} AND message_id=${liveId}`;
 }
 async attempt(route:DeliveryRoute,signal:AbortSignal,io:DeliveryIO):Promise<{tracked:boolean;id:string|null;closed?:boolean}>{
  const {runId,ref,platform}=route,claim=randomUUID(),now=this.now(),since=new Date(now-24*hour).toISOString();
  const [row]=await this.db.sql`UPDATE native_channel_deliveries SET claim=${claim},lease_until=${now+claimMs}
   WHERE run_id=${runId} AND ref=${ref} AND platform=${platform} AND finished_at>=${since} AND lease_until<=${now} AND next_at<=${now}
    AND (posted_at IS NULL OR (live_id IS NOT NULL AND closed_at IS NULL))
    AND (posted_at IS NOT NULL OR NOT EXISTS(SELECT 1 FROM native_channel_deliveries older
     WHERE older.platform=${platform} AND older.ref=${ref} AND older.finished_at>=${since} AND older.posted_at IS NULL AND older.next_at<=${now}
     AND (older.finished_at,older.run_id)<(native_channel_deliveries.finished_at,native_channel_deliveries.run_id))) RETURNING *`;
  if(!row){
   const [existing]=await this.db.sql`SELECT first_id,closed_at FROM native_channel_deliveries WHERE run_id=${runId} AND ref=${ref} AND platform=${platform}`;
   return {tracked:!!existing,id:existing?.first_id?String(existing.first_id):null,closed:existing?.closed_at!=null};
  }
  let first=row.first_id?String(row.first_id):null;
  const touch=async()=>{
   const at=this.now();
   const rows=await this.db.sql`UPDATE native_channel_deliveries SET lease_until=${at+claimMs} WHERE run_id=${runId} AND claim=${claim} AND lease_until>${at} RETURNING run_id`;
   if(!rows.length)throw new Error('Channel delivery claim expired');
  };
  try{
   const [run]=await this.db.sql`SELECT state,final_text,error_message FROM native_runs WHERE id=${runId}`;
   if(!run)throw new Error('Chat delivery run missing');
   const saved={state:NativeRunState.parse(run.state),finalText:run.final_text===null?null:String(run.final_text),quiet:run.state==='succeeded'&&run.final_text==='',errorMessage:run.error_message===null?null:String(run.error_message),question:row.question===null?null:String(row.question),ask:row.ask?NativeQuestion.parse(JSON.parse(String(row.ask))):null};
   if(isQuietCompletion(saved)){
    if(io.remove){
     const views=await this.db.sql`SELECT ref,message_id FROM native_channel_delivery_views WHERE run_id=${runId} AND ref=${ref.split('#')[0]!} AND closed_at IS NULL`;
     for(const view of views){
      await touch();
      await channelDeadline(20_000,signal,task=>io.remove!(String(view.message_id),task)).catch(error=>{if(!(error instanceof DeliveryMessageMissing))throw error;});
      await this.removedView(runId,String(view.ref),String(view.message_id));
     }
    }
    const closed=await this.db.sql`UPDATE native_channel_deliveries SET posted_at=${this.now()},closed_at=${this.now()} WHERE run_id=${runId} AND claim=${claim}
     AND NOT EXISTS(SELECT 1 FROM native_channel_delivery_views WHERE run_id=${runId} AND ref=${ref.split('#')[0]!} AND closed_at IS NULL) RETURNING run_id`;
    return {tracked:true,id:null,closed:closed.length>0};
   }
   if(row.posted_at==null){
    const plan=row.plan?JSON.parse(String(row.plan)) as DeliveryChunk[]:await channelDeadline(4_000,signal,()=>io.plan(saved));
    if(!plan.length)throw new Error('Empty chat delivery plan');
    if(!row.plan)await this.db.sql`UPDATE native_channel_deliveries SET plan=${JSON.stringify(plan)} WHERE run_id=${runId} AND claim=${claim}`;
    for(let slot=Number(row.slot);slot<plan.length;slot++){
     // Only a harmless draft can be sent without a known message id. Commit its id before publishing
     // any answer content. A crash or lost acknowledgement can then only repeat an edit of the same id.
     let id=slot===Number(row.slot)&&row.draft_id?String(row.draft_id):null;
     if(!id){
      await touch();
      id=await channelDeadline(20_000,signal,task=>io.reserve(plan[slot]!,slot,task,slot===Number(row.slot)?Number(row.draft_revision):0));
      await this.db.sql`UPDATE native_channel_deliveries SET draft_id=${id} WHERE run_id=${runId} AND claim=${claim}`;
     }
     await touch();
     try{await channelDeadline(20_000,signal,task=>io.publish(id!,plan[slot]!,task));}
     catch(error){
      if(error instanceof DeliveryMessageMissing)await this.db.sql`UPDATE native_channel_deliveries SET draft_id=NULL,draft_revision=draft_revision+1 WHERE run_id=${runId} AND claim=${claim}`;
      throw error;
     }
     first??=id;
     await this.db.sql`UPDATE native_channel_deliveries SET first_id=${first},slot=${slot+1},draft_id=NULL,draft_revision=0,attempts=0 WHERE run_id=${runId} AND claim=${claim}`;
    }
    await this.db.sql`UPDATE native_channel_deliveries SET posted_at=${this.now()},plan=NULL WHERE run_id=${runId} AND claim=${claim}`;
   }
   if(row.live_id&&first&&io.close){
    const views=await this.db.sql`SELECT ref,message_id,guild_id FROM native_channel_delivery_views WHERE run_id=${runId}
     AND ref=${ref.split('#')[0]!} AND closed_at IS NULL ORDER BY rowid DESC LIMIT 6`;
    const closedAt=this.now();
    for(const view of views){
     await touch();
     await channelDeadline(20_000,signal,task=>io.close!(String(view.message_id),first!,view.guild_id?String(view.guild_id):null,task)).catch(error=>{if(!(error instanceof DeliveryMessageMissing))throw error;});
     await this.db.sql`UPDATE native_channel_delivery_views SET closed_at=${closedAt} WHERE run_id=${runId} AND ref=${view.ref} AND message_id=${view.message_id}`;
    }
    const closed=await this.db.sql`UPDATE native_channel_deliveries SET closed_at=${closedAt} WHERE run_id=${runId} AND claim=${claim}
     AND NOT EXISTS(SELECT 1 FROM native_channel_delivery_views WHERE run_id=${runId} AND ref=${ref.split('#')[0]!} AND closed_at IS NULL) RETURNING run_id`;
    return {tracked:true,id:first,closed:closed.length>0};
   }
   return {tracked:true,id:first};
  }catch{
   await this.db.sql`UPDATE native_channel_deliveries SET next_at=${this.now()+deliveryRetryMs(Number(row.attempts)+1)},attempts=attempts+1 WHERE run_id=${runId} AND claim=${claim}`;
   this.log();return {tracked:true,id:null};
  }finally{
   await this.db.sql`UPDATE native_channel_deliveries SET claim=NULL,lease_until=0 WHERE run_id=${runId} AND claim=${claim}`;
  }
 }
}
