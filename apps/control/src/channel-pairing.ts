import {randomInt,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NativeChannelPairingRequest,NativeChatPlatform,chatPlatformNames,type NativeChannelPairingList} from '@agent-os/contracts/native-chat-channels';
import {clip,oneLine} from './discord-live.ts';

/*
 * Pairing new users of a chat channel (Telegram, Slack). Someone who is not on the allowed list writes to the bot in a DM and is told a
 * six-digit code, valid ten minutes; the owner approves the code in the web console (slack-routes.ts, POST
 * /api/native-agent/pairing/approve) and the channel adds that person to its allowed users without reconnecting.
 *
 * Safety:
 * - A code only ever names the user who asked for it; approving it allows exactly that user, on that platform.
 * - One live code per user: asking again within its ten minutes gets the same code (and the channel stays silent), so nobody can be
 *   flooded with codes. At most `maxPending` codes wait per platform; more requests are refused until one expires or is decided.
 * - Approving is rate-limited against guessing: `maxFailures` wrong codes within `failureWindowMs` lock approval for `lockMs`
 *   (also for the right code), and codes are compared in constant time.
 * - Nothing the person wrote is kept: only their id, name and where they wrote (as ChatSightings does).
 * Pending codes and the lock live in a private file (0600), so a restart keeps them; expired entries are dropped on every read.
 */

/** What a channel gives pairing: how to allow a user, whether one is allowed already, and how to tell them they were approved. */
export interface PairingTarget {
 allow(userId:string):Promise<void>;
 isAllowed?(userId:string):boolean;
 notify?(request:NativeChannelPairingRequest):Promise<void>;
}
/** Who decided a code: a manager in a chat (`/pairing`), or nobody named (the web console). */
export interface PairingActor {platform:NativeChatPlatform;userId:string;name?:string|undefined}
export interface PairingAuditEntry {at:string;action:'approve'|'deny'|'refused';platform:NativeChatPlatform|null;userId:string|null;name:string|null;by:string;code?:string|undefined}
const auditFile='native-channel-pairing-audit.json',auditLimit=100;
const actorLabel=(by?:PairingActor)=>by?by.platform+':'+by.userId+(by.name?' ('+clip(oneLine(by.name),60)+')':''):'web';
export interface PairingOptions {
 file?:string;ttlMs?:number;maxPending?:number;maxFailures?:number;failureWindowMs?:number;lockMs?:number;
 /** The clock (tests). */now?:()=>number;
 onError?:(error:unknown)=>void;
}

const State=z.object({
 pending:z.array(NativeChannelPairingRequest).max(200).default([]),
 failures:z.array(z.number()).max(100).default([]),
 lockedUntil:z.number().nullable().default(null),
});
type State=z.infer<typeof State>;

/** The DM a stranger gets with their code. */
export function pairingMessage(platform:NativeChatPlatform,code:string,minutes:number){
 if(platform==='discord')return '이 봇은 허용된 사용자만 쓸 수 있습니다.\n페어링 코드: '+code+' ('+minutes+'분 동안 유효)\nAgentOS 소유자나 관리자에게 이 코드를 알려 주세요. 관리자가 Discord에서 /pairing approve '+code+' 로 승인하면 바로 대화할 수 있습니다.';
 return '이 봇은 허용된 사용자만 쓸 수 있습니다.\n페어링 코드: '+code+' ('+minutes+'분 동안 유효)\nAgentOS 소유자에게 이 코드를 알려 주세요. 소유자가 웹 콘솔의 '+chatPlatformNames[platform]+' 설정에서 승인하면 바로 대화할 수 있습니다.';
}
export const pairedMessage='✅ AgentOS 소유자가 승인했습니다. 이제 이 봇과 대화할 수 있습니다.';
export const pairingFullMessage='지금은 승인을 기다리는 요청이 너무 많습니다. 몇 분 뒤 다시 메시지를 보내 주세요.';

const same=(a:string,b:string)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};

export class ChannelPairing {
 readonly ttlMs:number;
 #targets=new Map<NativeChatPlatform,PairingTarget>();
 #state:State={pending:[],failures:[],lockedUntil:null};
 #loaded=false;
 #serial:Promise<unknown>=Promise.resolve();
 #auditing:Promise<unknown>=Promise.resolve();
 readonly file:string;
 constructor(readonly store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>},readonly options:PairingOptions={}){
  this.ttlMs=options.ttlMs??10*60_000;
  this.file=options.file??'native-channel-pairing.json';
 }
 #now(){return this.options.now?.()??Date.now();}
 get minutes(){return Math.max(1,Math.round(this.ttlMs/60_000));}

 /** A channel takes part in pairing; returns the function that leaves. */
 register(platform:NativeChatPlatform,target:PairingTarget){
  this.#targets.set(platform,target);
  return ()=>{if(this.#targets.get(platform)===target)this.#targets.delete(platform);};
 }
 has(platform:NativeChatPlatform){return this.#targets.has(platform);}

 /** Runs one change of the state at a time, then saves it. */
 #run<T>(job:(state:State)=>Promise<T>|T,save=true):Promise<T>{
  const next=this.#serial.then(async()=>{
   await this.#load();
   this.#prune();
   // Saved also when the job throws: a wrong code must count even though approving it failed.
   try{return await job(this.#state);}
   finally{if(save)await this.store.set(this.file,JSON.stringify(this.#state)).catch(error=>{this.options.onError?.(error);});}
  });
  this.#serial=next.catch(()=>undefined);
  return next;
 }
 async #load(){
  if(this.#loaded)return;
  const text=await this.store.get(this.file).catch(()=>undefined);
  let raw:unknown={};
  try{raw=text?JSON.parse(text) as unknown:{};}catch{raw={};}
  this.#state=State.catch({pending:[],failures:[],lockedUntil:null}).parse(raw);
  this.#loaded=true;
 }
 #prune(){
  const now=this.#now(),window=this.options.failureWindowMs??10*60_000;
  this.#state.pending=this.#state.pending.filter(item=>Date.parse(item.expiresAt)>now&&!this.#targets.get(item.platform)?.isAllowed?.(item.userId));
  this.#state.failures=this.#state.failures.filter(at=>now-at<window);
  if(this.#state.lockedUntil!==null&&this.#state.lockedUntil<=now)this.#state.lockedUntil=null;
 }

 /**
  * A stranger wrote in a DM: their code, `fresh` when it was issued just now (the channel tells them; an old one stays unsaid), or
  * null when too many codes wait (the channel says to try later).
  */
 request(input:{platform:NativeChatPlatform;userId:string;name:string;username?:string|null|undefined;place:string}):Promise<{code:string;expiresAt:string;fresh:boolean}|null>{
  return this.#run(state=>{
   const found=state.pending.find(item=>item.platform===input.platform&&item.userId===input.userId);
   if(found)return {code:found.code,expiresAt:found.expiresAt,fresh:false};
   if(state.pending.filter(item=>item.platform===input.platform).length>=(this.options.maxPending??10))return null;
   let code='';
   do code=String(randomInt(0,1_000_000)).padStart(6,'0');while(state.pending.some(item=>item.code===code));
   const now=this.#now();
   const item:NativeChannelPairingRequest={platform:input.platform,userId:input.userId.slice(0,40),name:clip(oneLine(input.name)||input.userId,100),username:input.username?clip(input.username,100):null,place:clip(oneLine(input.place),200),
    code,createdAt:new Date(now).toISOString(),expiresAt:new Date(now+this.ttlMs).toISOString()};
   state.pending.push(item);
   return {code,expiresAt:item.expiresAt,fresh:true};
  });
 }

 /** The codes waiting for the owner, oldest first (one platform, or all). */
 list(platform?:NativeChatPlatform):Promise<NativeChannelPairingList>{
  return this.#run(state=>({items:state.pending.filter(item=>!platform||item.platform===platform).map(item=>({...item})),lockedUntil:state.lockedUntil===null?null:new Date(state.lockedUntil).toISOString()}),false);
 }

 /** The pending request a code names; a wrong code counts towards the lock. Runs inside #run. */
 #take(state:State,platform:NativeChatPlatform|undefined,code:string){
  const now=this.#now();
  if(state.lockedUntil!==null&&state.lockedUntil>now)throw new AppError('rate_limited','잘못된 페어링 코드가 너무 많이 입력되어 승인이 잠시 잠겼습니다. '+new Date(state.lockedUntil).toLocaleTimeString('ko-KR')+' 이후에 다시 시도하세요.',429,true);
  const wanted=code.trim();
  // Every entry is compared, so the time taken does not tell how close a guess was.
  let found:NativeChannelPairingRequest|undefined;
  for(const item of state.pending)if(same(item.code,wanted)&&(!platform||item.platform===platform))found??=item;
  if(!found){
   state.failures.push(now);
   if(state.failures.length>=(this.options.maxFailures??5)){state.lockedUntil=now+(this.options.lockMs??15*60_000);state.failures=[];}
   throw new AppError('not_found','이 페어링 코드는 없거나 만료되었습니다(코드는 '+this.minutes+'분 동안 유효합니다).',404);
  }
  return found;
 }

 /** Appends one decision to the audit (newest 100, private file; the code itself is never kept — only that a decision happened). */
 record(entry:Omit<PairingAuditEntry,'at'>):Promise<void>{
  const next=this.#auditing.then(async()=>{
   let items:PairingAuditEntry[]=[];
   try{const parsed=JSON.parse(await this.store.get(auditFile)??'[]') as unknown;if(Array.isArray(parsed))items=parsed as PairingAuditEntry[];}catch{items=[];}
   const {code:_code,...kept}=entry;
   items=[{at:new Date(this.#now()).toISOString(),...kept},...items].slice(0,auditLimit);
   await this.store.set(auditFile,JSON.stringify(items));
  }).catch(error=>{this.options.onError?.(error);});
  this.#auditing=next;
  return next;
 }
 /** The latest decisions, newest first. */
 async audit():Promise<PairingAuditEntry[]>{
  await this.#auditing;
  try{const parsed=JSON.parse(await this.store.get(auditFile)??'[]') as unknown;return Array.isArray(parsed)?parsed as PairingAuditEntry[]:[];}catch{return [];}
 }

 /** The owner approves a code: its user is added to the channel's allowed users and told so. */
 approve(platform:NativeChatPlatform|undefined,code:string,by?:PairingActor):Promise<NativeChannelPairingRequest>{
  let approved:NativeChannelPairingRequest|undefined;
  const operation=this.#run(async state=>{
   const found=this.#take(state,platform,code);
   const target=this.#targets.get(found.platform);
   if(!target)throw new AppError('service_unavailable',chatPlatformNames[found.platform]+' 연결이 준비되지 않아 승인할 수 없습니다.',503);
   await target.allow(found.userId);
   state.pending=state.pending.filter(item=>item!==found);
   approved=found;
   return {...found};
  });
  // Told after the state is saved; a failed message does not undo the approval.
  return operation.then(result=>{
   const target=approved&&this.#targets.get(approved.platform);
   if(target?.notify)void target.notify(result).catch(error=>{this.options.onError?.(error);});
   void this.record({action:'approve',platform:result.platform,userId:result.userId,name:result.name,by:actorLabel(by)});
   return result;
  });
 }
 /** The owner turns a code down: it is dropped (the person can ask again later). */
 deny(platform:NativeChatPlatform|undefined,code:string,by?:PairingActor):Promise<NativeChannelPairingRequest>{
  return this.#run(state=>{
   const found=this.#take(state,platform,code);
   state.pending=state.pending.filter(item=>item!==found);
   return {...found};
  }).then(result=>{void this.record({action:'deny',platform:result.platform,userId:result.userId,name:result.name,by:actorLabel(by)});return result;});
 }
 flush(){return this.#serial.then(()=>undefined);}
}

/** One waiting request as a line a manager reads in a chat: platform, name, code, expiry. */
export function pairingLine(item:NativeChannelPairingRequest){
 const at=new Date(item.expiresAt),time=String(at.getHours()).padStart(2,'0')+':'+String(at.getMinutes()).padStart(2,'0');
 return '• '+chatPlatformNames[item.platform]+' · '+item.name+(item.username?' (@'+item.username+')':'')+' · 코드 '+item.code+' · '+time+'까지';
}
/** What `/pairing [list | approve <code> | deny <code> | <code>]` means; null for text that is not that command. */
export function parsePairingCommand(text:string):{action:'list'}|{action:'approve'|'deny';code:string}|{action:'usage'}|null{
 const match=/^\/pairing(?:@\w+)?(?:\s+(.*))?$/is.exec(text.trim());
 if(!match)return null;
 const words=(match[1]??'').trim().split(/\s+/).filter(Boolean);
 if(!words.length||words[0]!.toLowerCase()==='list')return {action:'list'};
 const verb=words[0]!.toLowerCase(),code=/^\d{6}$/.test(words[0]!)?words[0]!:words[1];
 if(/^\d{6}$/.test(words[0]!))return {action:'approve',code:words[0]!};
 if((verb==='approve'||verb==='deny')&&code&&/^\d{6}$/.test(code)&&words.length===2)return {action:verb,code};
 return {action:'usage'};
}
export const pairingUsage='사용법: /pairing (대기 목록) · /pairing approve <6자리 코드> · /pairing deny <6자리 코드>';
/**
 * Runs a manager's `/pairing` command (the caller has checked that they are a manager). Approve/deny use the ordinary methods, so
 * the lock after wrong codes and the audit apply as in the web console. The answer is only for that manager.
 */
export async function runPairingCommand(pairing:ChannelPairing,command:NonNullable<ReturnType<typeof parsePairingCommand>>,by:PairingActor):Promise<string>{
 try{
  if(command.action==='usage')return pairingUsage;
  if(command.action==='list'){
   const {items,lockedUntil}=await pairing.list();
   const lock=lockedUntil?'\n⚠️ 잘못된 코드가 많아 승인이 잠겨 있습니다('+new Date(lockedUntil).toLocaleTimeString('ko-KR')+'까지).':'';
   return (items.length?'승인을 기다리는 요청 '+items.length+'건:\n'+items.map(pairingLine).join('\n')+'\n\n/pairing approve <코드> 또는 /pairing deny <코드>':'승인을 기다리는 요청이 없습니다.')+lock;
  }
  const done=command.action==='approve'?await pairing.approve(undefined,command.code,by):await pairing.deny(undefined,command.code,by);
  return (command.action==='approve'?'✅ 승인했습니다: ':'🚫 거절했습니다: ')+chatPlatformNames[done.platform]+' · '+done.name;
 }catch(error){
  return '⚠️ '+(error instanceof Error?error.message:'처리하지 못했습니다.');
 }
}
