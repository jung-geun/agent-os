import {createHmac,createHash,timingSafeEqual} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {webhookLimits,webhookPath,type WebhookTrigger} from '@agent-os/contracts/automation';
import type {AutomationService} from './automation.ts';

/*
 * Inbound webhooks: POST /api/hooks/in/:hookId starts a webhook automation. The route is public on purpose (no owner session, no
 * cookie, agent credentials refused: agent-route-policy 'deny'); everything it may do is decided here:
 * - unknown hook id: 404 · wrong or missing credentials: 401 without a reason · a hook that is off: 404 (after the credentials)
 * - credentials: the hook's shared secret as `Authorization: Bearer` / `X-AgentOS-Token` (token) and/or an HMAC-SHA256 of the raw
 *   body with the same secret (`X-Hub-Signature-256: sha256=<hex>` for GitHub, `X-Signature: <hex>` for the generic mode). All
 *   comparisons are constant time. With a timestamp header (X-AgentOS-Timestamp / X-Timestamp, seconds, milliseconds or ISO) a
 *   signed request must be at most 5 minutes old; the generic signature then covers "<timestamp>.<raw body>" (Stripe style) and the
 *   same signature is not accepted twice.
 * - a delivery id (X-GitHub-Delivery, Idempotency-Key) seen before for this hook within 24 h is acknowledged (200, duplicate) and ignored
 * - limits: 1 MB body (413), 60 accepted requests per minute per hook and 600 per minute overall (429), 30 failed attempts per minute per hook (429)
 * - answer: 202 {deliveryId} at once; the action runs in the background and the delivery shows up in the automation's history.
 * The payload (body, query, a safe subset of headers) is the event data: filters, {{event.body.x}} templates and $AGENTOS_EVENT only.
 */
class Window {
 private readonly hits=new Map<string,number[]>();
 constructor(private readonly now:()=>number){}
 count(key:string,windowMs=60_000){const at=this.now(),list=(this.hits.get(key)??[]).filter(time=>at-time<windowMs);if(list.length)this.hits.set(key,list);else this.hits.delete(key);return list.length;}
 /** Counts the hit and reports whether it is within `max`. */
 take(key:string,max:number,windowMs=60_000){const used=this.count(key,windowMs);if(used>=max)return false;const list=this.hits.get(key)??[];list.push(this.now());this.hits.set(key,list);return true;}
 note(key:string,windowMs=60_000){this.count(key,windowMs);const list=this.hits.get(key)??[];list.push(this.now());this.hits.set(key,list);}
 prune(){for(const key of [...this.hits.keys()])this.count(key);}
}
const digest=(value:string)=>createHash('sha256').update(value).digest();
const sameText=(a:string,b:string)=>timingSafeEqual(digest(a),digest(b));
const hmacHex=(secret:string,...parts:(string|Buffer)[])=>{const mac=createHmac('sha256',secret);for(const part of parts)mac.update(part);return mac.digest('hex');};
const header=(request:FastifyRequest,name:string)=>{const value=request.headers[name];const text=Array.isArray(value)?value[0]:value;return typeof text==='string'?text:undefined;};

/** Seconds since the epoch of a timestamp header (seconds, milliseconds or an ISO date), or null. */
function timestampSeconds(text:string):number|null{
 const value=text.trim();
 if(/^\d{1,16}$/.test(value)){const number=Number(value);return number>1e11?number/1000:number;}
 const parsed=Date.parse(value);return Number.isFinite(parsed)?parsed/1000:null;
}
const secretHeader=/token|secret|sig|auth|cookie|password|credential/i;
/** A small, safe subset of the request headers: nothing that can carry a credential. */
export function safeHeaders(request:FastifyRequest):Record<string,string>{
 const out:Record<string,string>={};
 for(const [name,value] of Object.entries(request.headers)){
  if(typeof value!=='string'||secretHeader.test(name))continue;
  if(!(name.startsWith('x-')||['content-type','user-agent','idempotency-key','accept'].includes(name))||name.startsWith('x-forwarded')||name==='x-real-ip')continue;
  if(Object.keys(out).length>=30)break;
  out[name]=value.slice(0,500);
 }
 return out;
}
function parseBody(raw:Buffer,contentType:string):{ok:true;value:unknown}|{ok:false}{
 const text=raw.toString('utf8'),type=contentType.split(';')[0]!.trim().toLowerCase();
 if(!text.trim())return {ok:true,value:null};
 if(type==='application/json'||type.endsWith('+json')){try{return {ok:true,value:JSON.parse(text)};}catch{return {ok:false};}}
 if(type==='application/x-www-form-urlencoded'){
  const grouped=new Map<string,string[]>();
  for(const [key,value] of new URLSearchParams(text)){const list=grouped.get(key)??[];list.push(value);grouped.set(key,list);}
  return {ok:true,value:Object.fromEntries([...grouped].map(([key,list])=>[key,list.length===1?list[0]!:list]))};
 }
 return {ok:true,value:text};
}
function queryOf(request:FastifyRequest){
 const out:Record<string,string|string[]>={};
 for(const [key,value] of Object.entries((request.query??{}) as Record<string,unknown>)){
  if(typeof value==='string')out[key]=value.slice(0,1000);
  else if(Array.isArray(value))out[key]=value.filter((item):item is string=>typeof item==='string').slice(0,20).map(item=>item.slice(0,1000));
 }
 return out;
}

export interface WebhookInboxOptions {perHookPerMin?:number;globalPerMin?:number;failuresPerMin?:number;now?:(()=>number)|undefined}
type Verdict={ok:false}|{ok:true;replayKey?:string};

/** Checks the credentials of one request against the hook's trigger and secret. */
export function verifyWebhook(trigger:Pick<WebhookTrigger,'token'|'signature'>,secret:string|undefined,request:FastifyRequest,raw:Buffer,nowSec:number):Verdict{
 if(!secret)return {ok:false};
 let ok=true,replayKey:string|undefined;
 if(trigger.token){
  const bearer=/^Bearer\s+(.+)$/i.exec(header(request,'authorization')??'')?.[1]?.trim(),custom=header(request,'x-agentos-token')?.trim();
  // Both candidates are always compared, so the time does not say which header carried the token.
  const first=bearer!==undefined&&sameText(bearer,secret),second=custom!==undefined&&sameText(custom,secret);
  if(!(first||second))ok=false;
 }
 if(trigger.signature!=='none'){
  const stamp=header(request,'x-agentos-timestamp')??header(request,'x-timestamp');
  let stampOk=true;
  if(stamp!==undefined){const at=timestampSeconds(stamp);stampOk=at!==null&&Math.abs(nowSec-at)<=webhookLimits.replayWindowSec;}
  const given=trigger.signature==='github'?header(request,'x-hub-signature-256')??'':header(request,'x-signature')??'';
  const clean=(trigger.signature==='github'?/^sha256=([0-9a-fA-F]{64})$/:/^(?:sha256=)?([0-9a-fA-F]{64})$/).exec(given.trim())?.[1]?.toLowerCase();
  const expected=trigger.signature==='generic'&&stamp!==undefined?hmacHex(secret,stamp.trim()+'.',raw):hmacHex(secret,raw);
  const matches=clean!==undefined&&sameText(clean,expected);
  if(!matches||!stampOk)ok=false;
  else if(stamp!==undefined)replayKey='sig:'+clean;
 }
 return ok?{ok:true,...replayKey?{replayKey}:{}}:{ok:false};
}

export async function registerWebhookInbox(app:FastifyInstance,automations:Pick<AutomationService,'webhookTarget'|'deliverWebhook'>,options:WebhookInboxOptions={}){
 const clock=options.now??(()=>Date.now());
 const perHook=options.perHookPerMin??webhookLimits.perHookPerMin,overall=options.globalPerMin??webhookLimits.globalPerMin,failures=options.failuresPerMin??webhookLimits.failuresPerMin;
 const accepted=new Window(clock),failed=new Window(clock),total=new Window(clock);
 const seen=new Map<string,Map<string,{at:number;deliveryId:string}>>();
 const ttl=webhookLimits.idempotencyTtlSec*1000;
 const remember=(hookId:string,key:string,deliveryId:string)=>{
  const at=clock();let map=seen.get(hookId);if(!map){map=new Map();seen.set(hookId,map);}
  for(const [old,entry] of map)if(at-entry.at>ttl)map.delete(old);
  while(map.size>=webhookLimits.idempotencyMax)map.delete(map.keys().next().value!);
  map.set(key,{at,deliveryId});
 };
 const known=(hookId:string,key:string)=>{const entry=seen.get(hookId)?.get(key);if(!entry)return undefined;if(clock()-entry.at>ttl){seen.get(hookId)?.delete(key);return undefined;}return entry;};
 const timer=setInterval(()=>{accepted.prune();failed.prune();total.prune();},60_000);timer.unref();
 app.addHook('onClose',async()=>{clearInterval(timer);});

 await app.register(async scope=>{
  // Everything is read as raw bytes (the signature covers them); the shared form-urlencoded string parser stays out of this scope.
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser('*',{parseAs:'buffer',bodyLimit:webhookLimits.bodyBytes},(_request,body,done)=>done(null,body));
  scope.setErrorHandler((error,_request,reply)=>{
   const status=(error as {statusCode?:number}).statusCode;
   reply.header('cache-control','no-store');
   if(status===413)return reply.code(413).send({error:'payload_too_large'});
   if(typeof status==='number'&&status>=400&&status<500)return reply.code(status).send({error:'bad_request'});
   return reply.code(500).send({error:'internal_error'});
  });
  scope.post<{Params:{hookId:string}}>(webhookPath(':hookId'),{bodyLimit:webhookLimits.bodyBytes,logLevel:'warn'},async(request,reply)=>{
   reply.header('cache-control','no-store');
   const too=(window='60')=>reply.code(429).header('retry-after',window).send({error:'rate_limited'});
   if(!total.take('*',overall))return too();
   const hookId=String(request.params.hookId),target=/^[A-Za-z0-9_-]{32,64}$/.test(hookId)?automations.webhookTarget(hookId):undefined;
   if(!target)return reply.code(404).send({error:'not_found'});
   if(failed.count(hookId)>=failures)return too();
   const raw=Buffer.isBuffer(request.body)?request.body:Buffer.alloc(0);
   const verdict=verifyWebhook(target.trigger,target.secret,request,raw,clock()/1000);
   if(!verdict.ok){failed.note(hookId);return reply.code(401).send({error:'unauthorized'});}
   if(!target.item.enabled)return reply.code(404).send({error:'not_found'});
   if(!accepted.take(hookId,perHook))return too();
   const delivery=(header(request,'x-github-delivery')??header(request,'idempotency-key'))?.trim().slice(0,200);
   const keys=[...delivery?['id:'+delivery]:[],...verdict.replayKey?[verdict.replayKey]:[]];
   for(const key of keys){const earlier=known(hookId,key);if(earlier)return reply.code(200).send({deliveryId:earlier.deliveryId,duplicate:true});}
   const contentType=header(request,'content-type')??'',parsed=parseBody(raw,contentType);
   if(!parsed.ok)return reply.code(400).send({error:'bad_request'});
   // Remembered before the (asynchronous) start so that two simultaneous copies of one delivery cannot both run.
   for(const key of keys)remember(hookId,key,'');
   const entry=await automations.deliverWebhook(target.item,{method:'POST',body:parsed.value,query:queryOf(request),headers:safeHeaders(request),contentType:contentType.split(';')[0]!.trim()});
   if(!entry){for(const key of keys)seen.get(hookId)?.delete(key);return too('3600');}
   for(const key of keys)remember(hookId,key,entry.id);
   return reply.code(202).send({deliveryId:entry.id,status:entry.status==='skipped'?'skipped':'accepted'});
  });
 });
}
