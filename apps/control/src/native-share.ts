import {withoutAccountEmail} from '@agent-os/contracts/native-reply';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {exportHtml,exportMarkdown,redactExportAccounts,type ExportInput} from './native-export.ts';
import {redactSecretText} from './secret-patterns.ts';
import type {Database,Sql} from '@agent-os/db';

/*
 * Sharing a conversation read-only: a redacted Markdown/HTML export (saved as a local file by the owner) and, only when the owner
 * has turned sharing on (agent.shareLinks, off by default), a link that serves the same HTML to whoever has the unguessable token.
 * Links expire (default 24 hours, at most 30 days) and can be revoked; only a hash of the token is stored. The export is redacted
 * with the same secret patterns the rest of AgentOS uses, plus every secret value Control knows exactly; the model's reasoning is
 * left out, and so are the owner's home folder name and anything outside the conversation record.
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
const file='native-share.json';
export const shareLimits={defaultHours:24,maxHours:24*30} as const;

export async function sharingEnabled(store:Pick<Store,'get'>):Promise<boolean>{
 try{return (JSON.parse(await store.get(file)??'{}') as {enabled?:unknown}).enabled===true;}catch{return false;}
}
export function shareSettingRows(store:Store){
 return [{
  key:'agent.shareLinks',group:'에이전트',description:'대화의 읽기 전용 공유 링크를 만들 수 있게 합니다(기본 꺼짐). 링크는 만료되고 폐기할 수 있으며, 내용은 비밀값을 가린 HTML입니다. 끄면 기존 링크도 열리지 않습니다.',
  values:'true | false',who:'manager' as const,
  read:async()=>sharingEnabled(store),
  parse:(input:unknown)=>{if(input===true||input==='true')return true;if(input===false||input==='false')return false;throw new AppError('invalid_input','true 또는 false여야 합니다.',422);},
  write:async(value:unknown)=>{await store.set(file,JSON.stringify({enabled:value===true}));},
 }];
}

/** The text of an export with every secret and the home folder masked. `secrets`: exact values to mask wherever they appear. */
export function redactText(text:string,secrets:readonly string[]=[],home=homedir()):string{
 let out=redactSecretText(text);
 for(const secret of [...secrets].filter(value=>value.length>=8).sort((a,b)=>b.length-a.length))out=out.split(secret).join('[가림]');
 if(home&&home.length>1)out=out.split(home).join('~');
 return out;
}
/** Share the export's text redaction without passing any tool payload or model context. */
export const sharedText=(text:string,secrets:readonly string[]=[])=>withoutAccountEmail(redactText(text,secrets));
/** What AgentOS itself or another agent put in as a prompt: notices, hand-overs, automation and resumed work. Never the conversation's own words. */
const injectedText=/^\s*(\[AgentOS|\(다른 대화의 에이전트)/;
const injectedKey=/^(sessions_send|project-|automation|goal|loop|pane|resume|upgrade-resume|neon-plan|main-handoff|voice-work-)/;
export interface PromptSource {text:string;key?:unknown;sender?:unknown;requesterKind?:unknown}
export const injectedPrompt=({text,key,sender,requesterKind}:PromptSource)=>sender==='AgentOS'||requesterKind==='automation'||requesterKind==='orchestrator'
 ||injectedText.test(text)||typeof key==='string'&&injectedKey.test(key)||text.includes('⟪tool-result ');
export interface SharedMessage {role:'user'|'assistant';text:string}
export interface SharedHistory {title:string;messages:SharedMessage[]}

/** The conversation as it is shared: no reasoning, redacted. */
export function sharedExport(input:ExportInput,format:'md'|'html',secrets:readonly string[]=[]):{body:string;contentType:string;filename:string}{
 const cleaned=redactExportAccounts({...input,events:input.events.filter(event=>event.type!=='message.thinking')});
 const raw=format==='md'?exportMarkdown(cleaned):exportHtml(cleaned);
 const stamp=new Date().toISOString().slice(0,10).replace(/-/g,''),base=(input.session.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g,' ').replace(/\s+/g,' ').trim().slice(0,60)||'chat')+'-'+stamp;
 return {body:sharedText(raw,secrets),contentType:format==='md'?'text/markdown; charset=utf-8':'text/html; charset=utf-8',filename:base+'.'+format};
}

const hashOf=(token:string)=>createHash('sha256').update(token).digest('hex');
export interface ShareHost {
 db:Database;store:Store;
 load(sessionId:string):Promise<ExportInput>;
 secrets():readonly string[];
 audit(type:string,payload:Record<string,unknown>):Promise<void>;
}
export class NativeShares {
 private readonly misses=new Map<string,{count:number;until:number}>();
 constructor(private readonly host:ShareHost,private readonly now:()=>number=Date.now){}
 private get sql(){return this.host.db.sql;}
 private async session(id:string){
  const [row]=await this.sql`SELECT id,parent_session_id FROM native_sessions WHERE id=${id}`;
  if(!row)throw new AppError('not_found','대화를 찾을 수 없습니다.',404);
  if(row.parent_session_id!=null)throw new AppError('subsession_read_only','하위 세션은 상위 대화에서 공유하세요.',409);
 }
 /** Named sharing is a strict projection: only visible top-level messages, never raw events or attachments. */
 async memberHistory(sql:Sql,sessionId:string,limit?:{rows:number;bytes:number}):Promise<SharedHistory>{
  if(limit){
   const [size]=await sql`SELECT
    (SELECT length(CAST(title AS BLOB)) FROM native_sessions WHERE id=${sessionId}) +
    COALESCE((SELECT SUM(COALESCE(length(CAST(prompt AS BLOB)),0)+COALESCE(length(CAST(final_text AS BLOB)),0)) FROM native_runs WHERE session_id=${sessionId} AND role='main' AND rewound_at IS NULL),0) +
    COALESCE((SELECT SUM(length(CAST(e.payload AS BLOB))) FROM native_events e JOIN native_runs r ON r.id=e.run_id WHERE e.session_id=${sessionId} AND r.session_id=${sessionId} AND r.role='main' AND r.rewound_at IS NULL AND e.type IN ('message.final','message.interim')),0) AS bytes,
    (SELECT COUNT(*) FROM native_runs WHERE session_id=${sessionId} AND role='main' AND rewound_at IS NULL) +
    (SELECT COUNT(*) FROM native_events e JOIN native_runs r ON r.id=e.run_id WHERE e.session_id=${sessionId} AND r.session_id=${sessionId} AND r.role='main' AND r.rewound_at IS NULL AND e.type IN ('message.final','message.interim')) AS rows`;
   if(Number(size?.bytes)>limit.bytes||Number(size?.rows)>limit.rows)throw new AppError('member_copy_too_large','저장할 대화가 너무 큽니다.',413);
  }
  const [session]=await sql`SELECT title FROM native_sessions WHERE id=${sessionId} AND parent_session_id IS NULL`;
  if(!session)throw new AppError('not_found','공유 대화를 찾을 수 없습니다.',404);
  const runs=await sql`SELECT id,idempotency_key,prompt,final_text FROM native_runs WHERE session_id=${sessionId} AND role='main' AND rewound_at IS NULL ORDER BY created_at,rowid`;
  // One row per message put into a run's prompt: queued first, merged ones later. Any injected part keeps the whole prompt out.
  const sources=await sql`SELECT e.run_id,json_extract(e.payload,'$.text') AS text,json_extract(e.payload,'$.key') AS key,json_extract(e.payload,'$.sender') AS sender,json_extract(e.payload,'$.requester.kind') AS kind FROM native_events e JOIN native_runs r ON r.id=e.run_id WHERE e.session_id=${sessionId} AND r.session_id=${sessionId} AND r.role='main' AND r.rewound_at IS NULL AND e.type IN ('run.queued','run.merged')`;
  const injected=new Set(sources.filter(row=>injectedPrompt({text:typeof row.text==='string'?row.text:'',key:row.key,sender:row.sender,requesterKind:row.kind})).map(row=>String(row.run_id)));
  const replies=await sql`SELECT e.run_id,e.type,json_extract(e.payload,'$.text') AS text FROM native_events e JOIN native_runs r ON r.id=e.run_id WHERE e.session_id=${sessionId} AND r.session_id=${sessionId} AND r.role='main' AND r.rewound_at IS NULL AND e.type IN ('message.final','message.interim') ORDER BY e.seq`;
  const secrets=this.host.secrets(),clean=(text:string)=>sharedText(text,secrets),byRun=new Map<string,string[]>(),finals=new Set<string>();
  for(const reply of replies)if(typeof reply.text==='string'&&reply.text){const id=String(reply.run_id),items=byRun.get(id)??[];items.push(reply.text);byRun.set(id,items);if(reply.type==='message.final')finals.add(id);}
  const messages:SharedMessage[]=[];
  for(const run of runs){
   if(typeof run.prompt==='string'&&run.prompt&&!injected.has(String(run.id))&&!injectedPrompt({text:run.prompt,key:run.idempotency_key}))messages.push({role:'user',text:clean(run.prompt)});
   const texts=byRun.get(String(run.id))??[];
   if(typeof run.final_text==='string'&&run.final_text&&!finals.has(String(run.id))&&!texts.includes(run.final_text))texts.push(run.final_text);
   for(const text of texts)messages.push({role:'assistant',text:clean(text)});
  }
  return {title:clean(String(session.title)),messages};
 }
 async status(sessionId:string){
  await this.session(sessionId);
  const rows=await this.sql`SELECT id,created_at,expires_at,revoked_at FROM native_share_links WHERE session_id=${sessionId} ORDER BY created_at DESC LIMIT 50`,at=new Date(this.now()).toISOString();
  return {enabled:await sharingEnabled(this.host.store),links:rows.map(row=>({id:String(row.id),createdAt:String(row.created_at),expiresAt:String(row.expires_at),revokedAt:row.revoked_at==null?null:String(row.revoked_at),active:row.revoked_at==null&&String(row.expires_at)>at}))};
 }
 /** Makes a link; the token is returned here once and never again. */
 async create(sessionId:string,input:unknown){
  const {hours}=z.object({hours:z.number().int().min(1).max(shareLimits.maxHours).default(shareLimits.defaultHours)}).strict().parse(input??{});
  await this.session(sessionId);
  if(!await sharingEnabled(this.host.store))throw new AppError('forbidden','공유 링크가 꺼져 있습니다. 설정 agent.shareLinks를 켠 뒤 만들 수 있습니다.',403);
  const token=randomBytes(32).toString('base64url'),id=randomUUID(),expiresAt=new Date(this.now()+hours*3600_000).toISOString();
  await this.sql`INSERT INTO native_share_links(id,session_id,token_hash,expires_at) VALUES(${id},${sessionId},${hashOf(token)},${expiresAt})`;
  await this.host.audit('native_agent.share_create',{sessionId,linkId:id,hours});
  return {id,token,path:'/api/native-agent/shared/'+token,expiresAt};
 }
 async revoke(sessionId:string,linkId:string){
  await this.session(sessionId);
  const done=await this.sql`UPDATE native_share_links SET revoked_at=${new Date(this.now()).toISOString()} WHERE id=${linkId} AND session_id=${sessionId} AND revoked_at IS NULL RETURNING id`;
  if(!done.length)throw new AppError('not_found','폐기할 링크를 찾을 수 없습니다(이미 폐기됐을 수 있습니다).',404);
  await this.host.audit('native_agent.share_revoke',{sessionId,linkId});
  return {id:linkId,revoked:true};
 }
 /** The page behind a token. Every refusal is the same 404, so a guess learns nothing; many misses in a row slow the caller down. */
 async read(token:string,client:string):Promise<{body:string;contentType:string}>{
  const gone=()=>new AppError('not_found','공유 링크를 찾을 수 없거나 만료되었습니다.',404);
  const miss=this.misses.get(client);
  if(miss&&miss.count>=10&&miss.until>this.now())throw new AppError('rate_limited','요청이 너무 많습니다. 잠시 뒤 다시 시도하세요.',429);
  const fail=()=>{const entry=this.misses.get(client);const next={count:(entry&&entry.until>this.now()?entry.count:0)+1,until:this.now()+60_000};this.misses.set(client,next);if(this.misses.size>1000)this.misses.delete(this.misses.keys().next().value!);return gone();};
  if(!/^[A-Za-z0-9_-]{20,100}$/.test(token))throw fail();
  if(!await sharingEnabled(this.host.store))throw fail();
  const [link]=await this.sql`SELECT session_id,expires_at,revoked_at FROM native_share_links WHERE token_hash=${hashOf(token)}`;
  if(!link||link.revoked_at!=null||String(link.expires_at)<=new Date(this.now()).toISOString())throw fail();
  const page=sharedExport(await this.host.load(String(link.session_id)),'html',this.host.secrets());
  return {body:page.body,contentType:page.contentType};
 }
}
