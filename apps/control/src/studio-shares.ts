import {createHash,createHmac,hkdfSync,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {isIP} from 'node:net';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {isStructuredKind,studioHasFrame,type StudioKind} from '@agent-os/contracts/studio';
import {inviteTokenPrefix,studioDeliveryDays,studioFrameIsolation,studioIsolationVerified,StudioShareInput,studioShareLimits,studioSharingLockedMessage,StudioViewerCreate,StudioViewerPatch,ViewerInviteAccept,viewerRoot,ViewerSignIn,viewerTokenPrefix,
 type StudioInvite,type StudioLogEntry,type StudioLogType,type StudioShare,type StudioViewerAccount,type ViewerItem} from '@agent-os/contracts/studio-share';
import type {Database,Sql} from '@agent-os/db';

/*
 * Sharing an artifact with signed-in viewers (docs/artifacts.md "Sharing"; tables studio_viewers … studio_share_log, migration 0058).
 *
 * Kept apart from the owner by construction: this file never reads or writes auth_user, auth_session or the owner's cookie, and a viewer
 * session is no Principal, so nothing that asks for one can be given it. Everything here is refused while the frame isolation is not
 * verified (studioFrameIsolation, contracts/studio-share.ts): taking access away still works.
 *
 * Threat model (short): somebody with a link but no account; a viewer looking for other artifacts or other routes; somebody guessing
 * passwords; a leaked copy of the database; a former viewer with an open page. Answers: links alone show nothing; one answer for unknown,
 * revoked, expired and foreign links; failure limits of their own (never the owner's); only hashes of passwords, invites and sessions;
 * every request reads the account, the session and the share again, and open pages hear of a change at once (watch).
 */
export interface PasswordHasher {hash(password:string):Promise<string>;verify(input:{hash:string;password:string}):Promise<boolean>}
export interface StudioSharesOptions {
 db:Database;
 /** The console's address, for links. */
 origin:string;
 /** Key material (the console's auth secret); only a key derived from it is used here. */
 secret:string;
 /** The owner's password hashing (auth.ts). */
 passwords:PasswordHasher;
 audit?:(type:string,payload:Record<string,unknown>,transaction?:Sql)=>Promise<void>;
 now?:()=>number;
 /** For tests only; Control never passes it (tests/integration/studio-share.test.ts reads main.ts for that). */
 isolation?:typeof studioFrameIsolation;
}
/** What the owner approved on the card, and nothing read again later. */
export interface StudioDelivery {
 artifactId:string;
 /** As the card showed it: what the viewer sees, whatever the artifact is renamed to while the card waits or afterwards. */
 title:string;
 sessionId:string;
 viewerId:string;
 version:number;
 expiresAt:string;
}
export interface ViewerIdentity {sessionId:string;viewerId:string;login:string}
/** Where a request comes from: `key` for the failure limits, `shown` (coarse) for the log. */
export interface ViewerAddress {key:string;shown:string}

const minute=60_000,hour=60*minute,day=24*hour;
export const viewerThrottleLimits={addressFailures:10,accountFailures:20,windowMs:15*minute,hashing:2,waiting:16,streams:100,streamsPerSession:4} as const;
/** Every refusal of a link, an invite or a sign-in takes at least this long, whatever the reason. */
export const refusalFloorMs=60;
/** How soon an open page hears of a change made by another Control (a zero-downtime update runs two) or of an expiry. */
const watchMs=2_000;

type Row=Record<string,unknown>;
const sha256=(text:string)=>createHash('sha256').update(text).digest('hex');
const iso=(value:unknown)=>value instanceof Date?value.toISOString():String(value);
const isoOrNull=(value:unknown)=>value == null?null:iso(value);
const time=(value:unknown)=>value == null?0:Date.parse(iso(value));
const newToken=(prefix:string)=>prefix+randomBytes(32).toString('base64url');
const isToken=(prefix:string,value:string)=>value.startsWith(prefix)&&/^[A-Za-z0-9_-]{43}$/.test(value.slice(prefix.length));
const nil='00000000-0000-0000-0000-000000000000';

/** The same answer for a link that is unknown, revoked, expired or not this viewer's. */
export const viewerGone=()=>new AppError('not_found','링크를 열 수 없습니다.',404);
export const viewerSignedOut=()=>new AppError('unauthorized','로그인이 필요합니다.',401);
const signInFailed=()=>new AppError('sign_in_failed','로그인 이름 또는 비밀번호가 올바르지 않습니다.',401);
const inviteFailed=()=>new AppError('invite_failed','초대 링크를 쓸 수 없습니다. 이미 썼거나 만료된 링크일 수 있습니다. 새 링크를 요청하세요.',410);
const tooMany=(seconds:number)=>new AppError('rate_limited','시도가 너무 많습니다. 잠시 뒤 다시 하세요.',429,true,{retryAfterSeconds:seconds});
const missing=(what:string)=>new AppError('not_found',what+'을(를) 찾을 수 없습니다.',404);

/** The network a request came from, never the whole address: /24 for IPv4, /48 for IPv6 (the limits count IPv6 by /64). */
export function viewerAddress(ip:string|undefined):ViewerAddress{
 const text=(ip??'').replace(/^::ffff:(?=\d+\.)/i,'').replace(/%.*$/,'');
 if(isIP(text)===4)return {key:'ip:'+text,shown:text.startsWith('127.')?'이 컴퓨터':text.replace(/\.\d+$/,'.*')};
 if(isIP(text)!==6)return {key:'ip:unknown',shown:'알 수 없음'};
 if(text==='::1')return {key:'ip:::1',shown:'이 컴퓨터'};
 const [head='',tail='']=text.toLowerCase().split('::'),left=head.split(':').filter(Boolean),right=tail.split(':').filter(Boolean);
 const groups=text.includes('::')?[...left,...Array<string>(Math.max(0,8-left.length-right.length)).fill('0'),...right]:left;
 const plain=groups.map(group=>group.replace(/^0+(?=.)/,''));
 return {key:'ip:'+plain.slice(0,4).join(':'),shown:plain.slice(0,3).join(':')+'::*'};
}

/**
 * Attempts per key in a sliding window. An attempt counts from its start and is given back when it succeeds, so many at once cannot slip
 * past the limit while the passwords are still being checked. Its own memory: nothing a viewer does counts against the owner's sign-in.
 */
export class AttemptWindow {
 private readonly entries=new Map<string,number[]>();
 constructor(private readonly now:()=>number,private readonly windowMs:number){}
 /** Seconds to wait, or 0 after counting the attempt against every key. */
 take(keys:readonly {key:string;limit:number}[]):number{
  const now=this.now();let wait=0;
  for(const {key,limit} of keys){
   const times=(this.entries.get(key)??[]).filter(at=>now-at<this.windowMs);
   if(times.length>=limit)wait=Math.max(wait,Math.ceil((times[times.length-limit]!+this.windowMs-now)/1000),1);
  }
  if(wait)return wait;
  for(const {key} of keys){const times=(this.entries.get(key)??[]).filter(at=>now-at<this.windowMs);times.push(now);this.entries.delete(key);this.entries.set(key,times);}
  while(this.entries.size>5_000)this.entries.delete(this.entries.keys().next().value!);
  return 0;
 }
 giveBack(keys:readonly {key:string}[]):void{for(const {key} of keys)this.entries.get(key)?.pop();}
}

interface Watcher {token:string;sessionId:string;shareId:string;revision:string;tell(event:'changed'|'ended'):void}

export class StudioShares {
 private readonly key:Buffer;
 private readonly attempts:AttemptWindow;
 private readonly watchers=new Set<Watcher>();
 private readonly locked=new Map<string,number>();
 private timer:NodeJS.Timeout|undefined;
 private hashing=0;
 private readonly waiting:(()=>void)[]=[];
 private dummy?:Promise<string>;
 constructor(private readonly options:StudioSharesOptions){
  this.key=Buffer.from(hkdfSync('sha256',options.secret,'agentos-studio-viewers','csrf-and-revision-v1',32));
  this.attempts=new AttemptWindow(()=>this.now(),viewerThrottleLimits.windowMs);
 }
 private now(){return this.options.now?.()??Date.now();}
 private at(ms=this.now()){return new Date(ms).toISOString();}
 private get sql(){return this.options.db.sql;}
 private get db(){return this.options.db;}
 private mac(purpose:string,text:string){return createHmac('sha256',this.key).update(purpose+':'+text).digest('base64url');}

 // ---- the gate -----------------------------------------------------------------------------------------------------------------------
 get open():boolean{return studioIsolationVerified(this.options.isolation??studioFrameIsolation);}
 private requireOpen():void{if(!this.open)throw new AppError('sharing_locked',studioSharingLockedMessage,409);}

 // ---- the owner: viewer accounts -------------------------------------------------------------------------------------------------------
 private account(row:Row):StudioViewerAccount{
  const inviteExpiresAt=isoOrNull(row.invite_expires_at),hasPassword=row.has_password===true||row.has_password===1;
  const state=row.disabled_at != null?'disabled':hasPassword?'active':inviteExpiresAt&&Date.parse(inviteExpiresAt)>this.now()?'invited':'invite-expired';
  return {id:String(row.id),login:String(row.login),state,createdAt:iso(row.created_at),inviteExpiresAt,lastSignInAt:isoOrNull(row.last_sign_in_at),sessions:Number(row.sessions),shares:Number(row.shares)};
 }
 private async accounts(sql:Sql,id:string|null=null):Promise<StudioViewerAccount[]>{
  const now=this.at(),idle=this.at(this.now()-studioShareLimits.idleHours*hour);
  const rows=await sql`SELECT v.id,v.login,v.password IS NOT NULL AS has_password,v.disabled_at,v.last_sign_in_at,v.created_at,i.expires_at AS invite_expires_at,
   (SELECT count(*) FROM studio_viewer_sessions s WHERE s.viewer_id=v.id AND s.expires_at>${now} AND s.seen_at>${idle}) AS sessions,
   (SELECT count(*) FROM studio_share_viewers g JOIN studio_shares h ON h.id=g.share_id WHERE g.viewer_id=v.id AND h.revoked_at IS NULL AND (h.expires_at IS NULL OR h.expires_at>${now})) AS shares
   FROM studio_viewers v LEFT JOIN studio_viewer_invites i ON i.viewer_id=v.id WHERE (${id} IS NULL OR v.id=${id}) ORDER BY v.login`;
  return rows.map(row=>this.account(row as Row));
 }
 viewers():Promise<StudioViewerAccount[]>{return this.accounts(this.sql);}
 private async viewer(sql:Sql,id:string):Promise<StudioViewerAccount>{const [found]=await this.accounts(sql,z.uuid().parse(id));if(!found)throw missing('열람자 계정');return found;}

 /** A new invite replaces the one before it. */
 private async issue(sql:Sql,viewerId:string):Promise<{token:string;expiresAt:string}>{
  const token=newToken(inviteTokenPrefix),expiresAt=this.at(this.now()+studioShareLimits.inviteHours*hour);
  await sql`DELETE FROM studio_viewer_invites WHERE viewer_id=${viewerId}`;
  await sql`INSERT INTO studio_viewer_invites(viewer_id,token_hash,created_at,expires_at) VALUES(${viewerId},${sha256(token)},${this.at()},${expiresAt})`;
  return {token,expiresAt};
 }
 /** The token is behind '#': a browser never sends that part, so it reaches no server or proxy log and no Referer. */
 private invite(viewer:StudioViewerAccount,issued:{token:string;expiresAt:string}):StudioInvite{return {viewer,url:this.options.origin+viewerRoot+'/invite#'+issued.token,expiresAt:issued.expiresAt};}
 async createViewer(input:unknown):Promise<StudioInvite>{
  const {login}=StudioViewerCreate.parse(input);
  this.requireOpen();
  const made=await this.db.tx(async sql=>{
   const [count]=await sql`SELECT count(*) AS n FROM studio_viewers`;
   if(Number(count!.n)>=studioShareLimits.viewers)throw new AppError('capacity_exceeded','열람자 계정은 '+studioShareLimits.viewers+'개까지입니다.',409);
   const [same]=await sql`SELECT id FROM studio_viewers WHERE login=${login}`;
   if(same)throw new AppError('revision_conflict','같은 로그인 이름의 계정이 이미 있습니다.',409);
   const id=randomUUID();
   await sql`INSERT INTO studio_viewers(id,login,created_at) VALUES(${id},${login},${this.at()})`;
   const issued=await this.issue(sql,id);
   return this.invite(await this.viewer(sql,id),issued);
  });
  await this.options.audit?.('studio.viewer_invited',{viewerId:made.viewer.id});
  return made;
 }
 /** Also how a forgotten password is replaced: the old one works until the new link is used. */
 async reinvite(id:string):Promise<StudioInvite>{
  this.requireOpen();
  const made=await this.db.tx(async sql=>{
   const viewer=await this.viewer(sql,id);
   if(viewer.state==='disabled')throw new AppError('revision_conflict','막아 둔 계정입니다. 먼저 다시 허용하세요.',409);
   const issued=await this.issue(sql,id);
   return this.invite(await this.viewer(sql,id),issued);
  });
  await this.options.audit?.('studio.viewer_invited',{viewerId:id});
  return made;
 }
 async patchViewer(id:string,input:unknown):Promise<StudioViewerAccount>{
  const {disabled}=StudioViewerPatch.parse(input);
  if(!disabled)this.requireOpen();
  const viewer=await this.db.tx(async sql=>{
   await this.viewer(sql,id);
   await sql`UPDATE studio_viewers SET disabled_at=${disabled?this.at():null} WHERE id=${id}`;
   if(disabled){await sql`DELETE FROM studio_viewer_sessions WHERE viewer_id=${id}`;await sql`DELETE FROM studio_viewer_invites WHERE viewer_id=${id}`;}
   return this.viewer(sql,id);
  });
  await this.changed();
  await this.options.audit?.(disabled?'studio.viewer_disabled':'studio.viewer_enabled',{viewerId:id});
  return viewer;
 }
 async signOutViewer(id:string):Promise<StudioViewerAccount>{
  const viewer=await this.db.tx(async sql=>{await this.viewer(sql,id);await sql`DELETE FROM studio_viewer_sessions WHERE viewer_id=${id}`;return this.viewer(sql,id);});
  await this.changed();
  return viewer;
 }
 async deleteViewer(id:string):Promise<{id:string}>{
  await this.db.tx(async sql=>{
   await this.viewer(sql,id);
   for(const table of ['studio_viewer_sessions','studio_viewer_invites','studio_share_viewers'])await sql.unsafe('DELETE FROM '+table+' WHERE viewer_id=$1',[id]);
   await sql`DELETE FROM studio_viewers WHERE id=${id}`;
  });
  await this.changed();
  await this.options.audit?.('studio.viewer_deleted',{viewerId:id});
  return {id};
 }

 // ---- the owner: shares ------------------------------------------------------------------------------------------------------------------
 private async activeShare(sql:Sql,artifactId:string):Promise<StudioShare|null>{
  const [row]=await sql`SELECT * FROM studio_shares WHERE artifact_id=${artifactId} AND revoked_at IS NULL`;
  if(!row)return null;
  const viewers=await sql`SELECT viewer_id FROM studio_share_viewers WHERE share_id=${row.id} ORDER BY viewer_id`,expiresAt=isoOrNull(row.expires_at);
  return {id:String(row.id),url:this.options.origin+viewerRoot+'/'+String(row.id),viewerIds:viewers.map(item=>String(item.viewer_id)),expiresAt,...row.delivery_title != null?{messenger:true as const}:{},expired:expiresAt!==null&&Date.parse(expiresAt)<=this.now(),version:row.version == null?null:Number(row.version),createdAt:iso(row.created_at)};
 }
 private async requireArtifact(sql:Sql,id:string):Promise<void>{const [row]=await sql`SELECT id FROM studio_artifacts WHERE id=${z.uuid().parse(id)}`;if(!row)throw missing('아티팩트');}
 async share(artifactId:string):Promise<StudioShare|null>{await this.requireArtifact(this.sql,artifactId);return this.activeShare(this.sql,artifactId);}
 async setShare(artifactId:string,input:unknown):Promise<StudioShare>{
  const value=StudioShareInput.parse(input);
  this.requireOpen();
  const share=await this.db.tx(async sql=>{
   await this.requireArtifact(sql,artifactId);
   if(value.expiresAt!==null&&Date.parse(value.expiresAt)<=this.now())throw new AppError('invalid_input','만료 시각은 지금보다 뒤여야 합니다.',422);
   if(value.version!==null){const [known]=await sql`SELECT version FROM studio_artifact_versions WHERE artifact_id=${artifactId} AND version=${value.version}`;if(!known)throw missing('아티팩트의 버전 '+value.version);}
   for(const id of value.viewerIds){const [known]=await sql`SELECT id FROM studio_viewers WHERE id=${id}`;if(!known)throw missing('열람자 계정');}
   const before=await this.activeShare(sql,artifactId),id=before?.id??randomUUID();
   if(before?.messenger)throw new AppError('revision_conflict','메신저로 보낸 링크는 변경할 수 없습니다. 먼저 공유를 끄세요.',409);
   if(before)await sql`UPDATE studio_shares SET version=${value.version},expires_at=${value.expiresAt} WHERE id=${id}`;
   else await sql`INSERT INTO studio_shares(id,artifact_id,version,expires_at,created_at) VALUES(${id},${artifactId},${value.version},${value.expiresAt},${this.at()})`;
   await sql`DELETE FROM studio_share_viewers WHERE share_id=${id}`;
   for(const viewer of value.viewerIds)await sql`INSERT INTO studio_share_viewers(share_id,viewer_id) VALUES(${id},${viewer})`;
   return (await this.activeShare(sql,artifactId))!;
  });
  await this.changed();
  await this.options.audit?.('studio.shared',{artifactId,shareId:share.id,viewers:share.viewerIds.length,version:share.version,expiresAt:share.expiresAt});
  return share;
 }
 /** Resolve only the requested, already-set-up viewer. Never issue an invite from a run. */
 async deliveryViewer(login:string):Promise<{id:string;login:string}>{
  this.requireOpen();
  const [row]=await this.sql`SELECT id,login FROM studio_viewers WHERE login=${login} AND password IS NOT NULL AND disabled_at IS NULL`;
  if(!row)throw missing('로그인 설정을 마친 열람자 계정');
  return {id:String(row.id),login:String(row.login)};
 }
 /** Called only after the owner confirms. Do not edit or silently reuse a manual or previously delivered link. */
 async createDeliveryShare(delivery:StudioDelivery):Promise<StudioShare>{
  this.requireOpen();
  const {artifactId,sessionId,viewerId,version,expiresAt,title}=delivery;
  if(!title)throw new AppError('invalid_input','승인한 제목이 없습니다.',422);
  const expiry=Date.parse(expiresAt);
  if(!Number.isFinite(expiry)||this.at(expiry)!==expiresAt)throw new AppError('invalid_input','만료 시각이 올바르지 않습니다.',422);
  return this.db.tx(async sql=>{
   const [artifact]=await sql`SELECT a.id FROM studio_artifacts a JOIN studio_artifact_versions v ON v.artifact_id=a.id
    WHERE a.id=${artifactId} AND a.session_id=${sessionId} AND a.archived_at IS NULL AND v.version=${version}`;
   if(!artifact)throw missing('보낼 아티팩트 버전');
   if((await this.viewer(sql,viewerId)).state!=='active')throw missing('로그인 설정을 마친 열람자 계정');
   const id=randomUUID(),now=this.now();
   if(expiry<=now||expiry>now+studioDeliveryDays.max*day)throw new AppError('invalid_input','승인한 만료 시각이 현재 허용 범위를 벗어났습니다.',422);
   const rows=await sql`INSERT INTO studio_shares(id,artifact_id,version,expires_at,created_at,delivery_title)
    VALUES(${id},${artifactId},${version},${expiresAt},${this.at(now)},${title}) ON CONFLICT DO NOTHING RETURNING id`;
   if(!rows.length)throw new AppError('revision_conflict','이 아티팩트에 기존 공유가 있습니다. 공유 창에서 먼저 끄세요.',409);
   await sql`INSERT INTO studio_share_viewers(share_id,viewer_id) VALUES(${id},${viewerId})`;
   await this.options.audit?.('studio.shared',{artifactId,shareId:id,viewers:1,version,expiresAt,messenger:true},sql);
   return (await this.activeShare(sql,artifactId))!;
  });
 }
 /** Recheck the same grant at the connector boundary, including revocation while the send was queued. */
 async checkDeliveryShare(id:string,delivery:StudioDelivery):Promise<void>{
  this.requireOpen();
  const [allowed]=await this.sql`SELECT h.id FROM studio_shares h JOIN studio_share_viewers g ON g.share_id=h.id
   JOIN studio_viewers v ON v.id=g.viewer_id JOIN studio_artifacts a ON a.id=h.artifact_id
   WHERE h.id=${id} AND h.delivery_title=${delivery.title} AND h.revoked_at IS NULL AND h.expires_at=${delivery.expiresAt} AND h.expires_at>${this.at()} AND h.version=${delivery.version}
    AND a.id=${delivery.artifactId} AND a.session_id=${delivery.sessionId} AND a.archived_at IS NULL
    AND v.id=${delivery.viewerId} AND v.password IS NOT NULL AND v.disabled_at IS NULL`;
  if(!allowed)throw viewerGone();
 }
 /** A failed or ambiguous send revokes only the link it made, never a replacement. */
 async revokeDeliveryShare(id:string):Promise<void>{
  const [row]=await this.sql`UPDATE studio_shares SET revoked_at=${this.at()} WHERE id=${id} AND delivery_title IS NOT NULL AND revoked_at IS NULL RETURNING artifact_id`;
  await this.changed();
  if(row)await this.options.audit?.('studio.share_revoked',{artifactId:String(row.artifact_id),shareId:id,messenger:true});
 }
 /** For good: sharing again makes another link. */
 async revoke(artifactId:string):Promise<{revoked:boolean}>{
  z.uuid().parse(artifactId);
  const rows=await this.sql`UPDATE studio_shares SET revoked_at=${this.at()} WHERE artifact_id=${artifactId} AND revoked_at IS NULL RETURNING id`;
  await this.changed();
  if(rows.length)await this.options.audit?.('studio.share_revoked',{artifactId});
  return {revoked:rows.length>0};
 }

 // ---- the access log ---------------------------------------------------------------------------------------------------------------------
 async log(artifactId:string|null):Promise<StudioLogEntry[]>{
  const rows=await this.sql`SELECT at,type,viewer,artifact_id,address FROM studio_share_log WHERE (${artifactId} IS NULL OR artifact_id=${artifactId}) ORDER BY id DESC LIMIT ${studioShareLimits.logPage}`;
  return rows.map(row=>({at:iso(row.at),type:row.type as StudioLogType,viewer:row.viewer == null?null:String(row.viewer),artifactId:row.artifact_id == null?null:String(row.artifact_id),address:String(row.address)}));
 }
 /** Failures have a room of their own, so a flood of them cannot push the real openings out. A name that was typed is never kept. */
 private async note(type:StudioLogType,address:ViewerAddress,viewer:string|null,artifactId:string|null=null):Promise<void>{
  await this.db.tx(async sql=>{
   await sql`INSERT INTO studio_share_log(at,type,viewer,artifact_id,address) VALUES(${this.at()},${type},${viewer},${artifactId},${address.shown.slice(0,60)})`;
   await sql`DELETE FROM studio_share_log WHERE at<${this.at(this.now()-studioShareLimits.logDays*day)}`;
   const failures=type.startsWith('sign-in-')||type==='refused',keep=failures?studioShareLimits.logFailures:studioShareLimits.logEntries;
   await sql`DELETE FROM studio_share_log WHERE (type IN ('sign-in-failed','sign-in-locked','refused'))=${failures} AND id<=coalesce((SELECT id FROM studio_share_log WHERE (type IN ('sign-in-failed','sign-in-locked','refused'))=${failures} ORDER BY id DESC LIMIT 1 OFFSET ${keep}),0)`;
  });
 }

 // ---- viewers: signing in ------------------------------------------------------------------------------------------------------------------
 /** Runs `work`; when it is refused, not before `refusalFloorMs` have passed. */
 async evenly<T>(work:()=>Promise<T>):Promise<T>{
  const until=performance.now()+refusalFloorMs;
  try{return await work();}
  catch(error){const left=until-performance.now();if(left>0)await new Promise(resolve=>setTimeout(resolve,left));throw error;}
 }
 /** Password hashing is slow on purpose: at most two at a time, and no endless queue in front of them. */
 private async slot<T>(work:()=>Promise<T>):Promise<T>{
  if(this.hashing>=viewerThrottleLimits.hashing){
   if(this.waiting.length>=viewerThrottleLimits.waiting)throw tooMany(5);
   await new Promise<void>(resolve=>this.waiting.push(resolve));
  }else this.hashing++;
  try{return await work();}finally{const next=this.waiting.shift();if(next)next();else this.hashing--;}
 }
 private async take(keys:readonly {key:string;limit:number}[],address:ViewerAddress):Promise<void>{
  const wait=this.attempts.take(keys);
  if(!wait)return;
  // One line per address and window, not one per refused request.
  const until=this.locked.get(address.key)??0;
  if(until<=this.now()){
   for(const [key,end] of this.locked)if(end<=this.now())this.locked.delete(key);
   if(this.locked.size<5_000)this.locked.set(address.key,this.now()+viewerThrottleLimits.windowMs);
   await this.note('sign-in-locked',address,null);
  }
  throw tooMany(wait);
 }
 async signIn(input:unknown,address:ViewerAddress):Promise<{token:string;identity:ViewerIdentity}>{
  return this.evenly(async()=>{
   if(!this.open)throw signInFailed();
   const value=ViewerSignIn.parse(input),login=value.login.trim().toLowerCase();
   const keys=[{key:address.key,limit:viewerThrottleLimits.addressFailures},{key:'account:'+sha256(login),limit:viewerThrottleLimits.accountFailures}];
   await this.take(keys,address);
   const [row]=await this.sql`SELECT id,login,password,disabled_at FROM studio_viewers WHERE login=${login}`;
   const usable=row&&row.disabled_at == null&&typeof row.password==='string'?row.password as string:null;
   // Unknown, disabled and not yet activated accounts take the same slow path.
   const right=await this.slot(async()=>this.options.passwords.verify({hash:usable??await(this.dummy??=this.options.passwords.hash(randomUUID())),password:value.password}));
   const token=newToken(viewerTokenPrefix),sessionId=randomUUID(),now=this.now();
   // Checked once more with the session's insert: the account may have been disabled, or its password replaced, while the hash was computed.
   const made=usable!==null&&right&&await this.db.tx(async sql=>{
    const updated=await sql`UPDATE studio_viewers SET last_sign_in_at=${this.at(now)} WHERE id=${row!.id} AND disabled_at IS NULL AND password=${usable} RETURNING id`;
    if(!updated.length)return false;
    await sql`DELETE FROM studio_viewer_sessions WHERE expires_at<=${this.at(now)} OR seen_at<=${this.at(now-studioShareLimits.idleHours*hour)}`;
    await sql`INSERT INTO studio_viewer_sessions(id,viewer_id,token_hash,created_at,seen_at,expires_at) VALUES(${sessionId},${row!.id},${sha256(token)},${this.at(now)},${this.at(now)},${this.at(now+studioShareLimits.sessionHours*hour)})`;
    const extra=await sql`SELECT id FROM studio_viewer_sessions WHERE viewer_id=${row!.id} ORDER BY created_at DESC,id`;
    for(const old of extra.filter(item=>item.id!==sessionId).slice(studioShareLimits.sessionsPerViewer-1))await sql`DELETE FROM studio_viewer_sessions WHERE id=${old.id}`;
    return true;
   });
   if(!made){await this.note('sign-in-failed',address,row?String(row.login):null);throw signInFailed();}
   this.attempts.giveBack(keys);
   await this.note('sign-in',address,String(row!.login));
   return {token,identity:{sessionId,viewerId:String(row!.id),login:String(row!.login)}};
  });
 }
 /** Uses an invite once: sets the password and ends every session the account had. It signs nobody in. */
 async acceptInvite(input:unknown,address:ViewerAddress):Promise<{login:string}>{
  return this.evenly(async()=>{
   if(!this.open)throw inviteFailed();
   const value=ViewerInviteAccept.parse(input),keys=[{key:address.key,limit:viewerThrottleLimits.addressFailures}];
   await this.take(keys,address);
   const hash=await this.slot(()=>this.options.passwords.hash(value.password)),token=isToken(inviteTokenPrefix,value.token)?value.token:'';
   const login=await this.db.tx(async sql=>{
    const [invite]=await sql`DELETE FROM studio_viewer_invites WHERE token_hash=${sha256(token)} AND expires_at>${this.at()} RETURNING viewer_id`;
    if(!invite)return null;
    const [viewer]=await sql`UPDATE studio_viewers SET password=${hash} WHERE id=${invite.viewer_id} AND disabled_at IS NULL RETURNING login`;
    if(!viewer)return null;
    await sql`DELETE FROM studio_viewer_sessions WHERE viewer_id=${invite.viewer_id}`;
    return String(viewer.login);
   });
   if(login===null)throw inviteFailed();
   this.attempts.giveBack(keys);
   await this.changed();
   await this.note('password-set',address,login);
   return {login};
  });
 }
 /** The viewer of a session cookie; every request asks again, so a disabled account or an ended session is out at once. */
 async session(token:string|undefined,options:{touch?:boolean}={}):Promise<ViewerIdentity|null>{
  if(!this.open||!token||!isToken(viewerTokenPrefix,token))return null;
  const now=this.now();
  const [row]=await this.sql`SELECT s.id,s.viewer_id,s.seen_at,s.expires_at,v.login,v.disabled_at FROM studio_viewer_sessions s JOIN studio_viewers v ON v.id=s.viewer_id WHERE s.token_hash=${sha256(token)}`;
  if(!row||row.disabled_at != null||time(row.expires_at)<=now||time(row.seen_at)<=now-studioShareLimits.idleHours*hour)return null;
  if(options.touch!==false&&now-time(row.seen_at)>minute)await this.sql`UPDATE studio_viewer_sessions SET seen_at=${this.at(now)} WHERE id=${row.id}`;
  return {sessionId:String(row.id),viewerId:String(row.viewer_id),login:String(row.login)};
 }
 csrf(identity:ViewerIdentity):string{return this.mac('csrf',identity.sessionId);}
 csrfMatches(identity:ViewerIdentity,given:string|undefined):boolean{const a=Buffer.from(sha256(given??''),'hex'),b=Buffer.from(sha256(this.csrf(identity)),'hex');return timingSafeEqual(a,b);}
 async signOut(identity:ViewerIdentity,address:ViewerAddress):Promise<void>{
  await this.sql`DELETE FROM studio_viewer_sessions WHERE id=${identity.sessionId}`;
  await this.changed();
  await this.note('sign-out',address,identity.login);
 }

 // ---- viewers: the shared artifact ----------------------------------------------------------------------------------------------------------
 /** The version a share shows to this viewer right now, or null: one query, whatever the reason. */
 private async access(sql:Sql,viewerId:string,shareId:string){
  const id=z.uuid().safeParse(shareId).success?shareId:nil;
  const [row]=await sql`SELECT h.id,h.artifact_id,h.version,h.expires_at,h.revoked_at,coalesce(h.delivery_title,a.title) AS title,a.kind,a.current_version,g.viewer_id AS granted FROM studio_shares h JOIN studio_artifacts a ON a.id=h.artifact_id LEFT JOIN studio_share_viewers g ON g.share_id=h.id AND g.viewer_id=${viewerId} WHERE h.id=${id}`;
  const allowed=!!row&&row.granted != null&&row.revoked_at == null&&(row.expires_at == null||time(row.expires_at)>this.now());
  if(!allowed)return null;
  const version=row.version == null?Number(row.current_version):Number(row.version);
  return {shareId:String(row.id),artifactId:String(row.artifact_id),title:String(row.title),kind:row.kind as StudioKind,version,revision:this.mac('revision',String(row.id)+':'+version).slice(0,22)};
 }
 /** The content behind a link, read in the same transaction as the permission. */
 private async content(identity:ViewerIdentity,shareId:string,address:ViewerAddress){
  const found=await this.db.tx(async sql=>{
   const share=await this.access(sql,identity.viewerId,shareId);
   if(!share)return null;
   const [row]=await sql`SELECT entry,files FROM studio_artifact_versions WHERE artifact_id=${share.artifactId} AND version=${share.version}`;
   return row?{...share,entry:String(row.entry),files:row.files as Record<string,string>}:null;
  });
  if(!found){await this.noteSeldom('refused',identity,null,address);throw viewerGone();}
  await this.noteSeldom('opened',identity,found.artifactId,address);
  return found;
 }
 /** A page that loads its parts or is reloaded is one opening: one line per viewer and artifact in ten minutes. */
 private readonly seldom=new Map<string,number>();
 private async noteSeldom(type:'opened'|'refused',identity:ViewerIdentity,artifactId:string|null,address:ViewerAddress){
  const key=type+':'+identity.sessionId+':'+(artifactId??''),now=this.now();
  if((this.seldom.get(key)??0)>now)return;
  this.seldom.delete(key);this.seldom.set(key,now+10*minute);
  while(this.seldom.size>2_000)this.seldom.delete(this.seldom.keys().next().value!);
  await this.note(type,address,identity.login,artifactId);
 }
 async item(identity:ViewerIdentity,shareId:string,address:ViewerAddress):Promise<ViewerItem>{
  return this.evenly(async()=>{const found=await this.content(identity,shareId,address);return {title:found.title,kind:found.kind,entry:viewerEntry(found.kind,found.entry),files:viewerFiles(found.kind,found.entry,found.files),framed:studioHasFrame(found.kind,found.entry),revision:found.revision};});
 }
 async frame(identity:ViewerIdentity,shareId:string,address:ViewerAddress):Promise<{files:Record<string,string>;entry:string}>{
  return this.evenly(async()=>{const found=await this.content(identity,shareId,address);if(!studioHasFrame(found.kind,found.entry))throw viewerGone();return {files:found.files,entry:found.entry};});
 }

 // ---- open pages -------------------------------------------------------------------------------------------------------------------------------
 /**
  * Tells an open page when what it shows changes or ends. `ended` is the last word: the session, the account or the share is gone. Checked
  * at once after every change made here, and every two seconds for the rest (an expiry, a new version, another Control's change).
  */
 async watch(token:string,identity:ViewerIdentity,shareId:string,tell:(event:'changed'|'ended')=>void):Promise<()=>void>{
  const share=await this.evenly(async()=>{const found=await this.access(this.sql,identity.viewerId,shareId);if(!found)throw viewerGone();return found;});
  if(this.watchers.size>=viewerThrottleLimits.streams||[...this.watchers].filter(item=>item.sessionId===identity.sessionId).length>=viewerThrottleLimits.streamsPerSession)throw tooMany(10);
  const watcher:Watcher={token,sessionId:identity.sessionId,shareId,revision:share.revision,tell};
  this.watchers.add(watcher);
  this.timer??=setInterval(()=>void this.changed().catch(()=>undefined),watchMs).unref();
  // What changed between the check above and now.
  await this.check(watcher);
  return()=>this.unwatch(watcher);
 }
 private unwatch(watcher:Watcher){this.watchers.delete(watcher);if(!this.watchers.size){clearInterval(this.timer);this.timer=undefined;}}
 private async check(watcher:Watcher):Promise<void>{
  // A database that cannot be asked ends the page as well: nothing is shown that is not known to be allowed.
  const share=await(async()=>{const identity=await this.session(watcher.token,{touch:false});return identity?this.access(this.sql,identity.viewerId,watcher.shareId):null;})().catch(()=>null);
  if(!this.watchers.has(watcher))return;
  if(!share){this.unwatch(watcher);watcher.tell('ended');}
  else if(share.revision!==watcher.revision){watcher.revision=share.revision;watcher.tell('changed');}
 }
 /** Something about accounts, sessions, shares or artifacts changed (also called after an artifact was deleted). */
 async changed():Promise<void>{await Promise.all([...this.watchers].map(watcher=>this.check(watcher)));}
 close():void{for(const watcher of [...this.watchers]){this.unwatch(watcher);watcher.tell('ended');}}
}

/** Web pages and designs are shown by the frame alone, so their source is not handed out; our own renderers get the one file they draw. */
function viewerFiles(kind:StudioKind,entry:string,files:Readonly<Record<string,string>>):Record<string,string>{
 if(kind==='web'||kind==='design')return {};
 if(!isStructuredKind(kind))return {...files};
 const text=files[entry]??'';
 return {[viewerEntry(kind,entry)]:kind==='slides'?withoutNotes(text):text};
}
/** Only source code keeps the names of its files: they are part of what is shown. */
const viewerEntry=(kind:StudioKind,entry:string)=>kind==='code'?entry:kind==='web'||kind==='design'?'index.html':kind+'.json';
/** Speaker notes are for the person who presents. */
function withoutNotes(text:string):string{
 try{
  const deck=JSON.parse(text) as {slides:Record<string,unknown>[]};
  return JSON.stringify({...deck,slides:deck.slides.map(({notes:_notes,...slide})=>slide)});
 }catch{throw viewerGone();}
}
