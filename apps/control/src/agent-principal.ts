import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {appendEvent,type Database} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import {agentRoutePolicy} from './agent-route-policy.ts';
import type {TrustedMainInvocation} from './host-invocation.ts';
import {consumeShellScope,shellScopeAllowed} from './host-approval-policy.ts';

const AgentActor=z.object({kind:z.enum(['main','subagent']),id:z.string().min(1).max(1024)}).strict();
const StoredAgentActor=AgentActor.extend({sourceBound:z.literal(true).optional()});
export interface AgentAuthority {actor:z.infer<typeof AgentActor>;purpose:'tools'|'screen';tokenHash:string;expiresAt:string;invocation?:TrustedMainInvocation;sourceBound?:true;hostScopeId?:string}
const scope=new AsyncLocalStorage<AgentAuthority|undefined>();
export const currentAgentAuthority=()=>scope.getStore();
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const webRoot=fileURLToPath(new URL('../../web/dist/',import.meta.url));
/** All delegated owner-capability projections are reached only after the central route gate. */
export class AgentPrincipalService {
 private readonly active=new Map<string,Set<()=>void>>();
 private readonly identities=new WeakMap<FastifyRequest,AgentAuthority>();
 private readonly staticRoutes=new Set<string>();
 private readonly invocations=new Map<string,TrustedMainInvocation>();
 private readonly sourceAuthorities=new Map<string,()=>Promise<void>>();
 constructor(readonly db:Database,readonly origin:string,readonly ttlMs=5*60_000){if(ttlMs<1||ttlMs>15*60_000)throw new Error('Agent credential TTL must be at most fifteen minutes');}
 async mint(input:{actor:z.infer<typeof AgentActor>;purpose:'tools'|'screen';invocation?:TrustedMainInvocation;assertCurrent?:()=>Promise<void>}){
  await input.assertCurrent?.();
  const actor=StoredAgentActor.parse({...AgentActor.parse(input.actor),...input.assertCurrent?{sourceBound:true}:{}}),purpose=z.enum(['tools','screen']).parse(input.purpose),token='aos_agent_'+randomBytes(32).toString('base64url'),expiresAt=new Date(Date.now()+this.ttlMs).toISOString(),key=hash(token);
  await this.db.sql`INSERT INTO agent_principals(token_hash,actor,purpose,expires_at) VALUES(${key},${this.db.sql.json(actor)},${purpose},${expiresAt})`;
  if(input.invocation)this.invocations.set(key,{...input.invocation});if(input.assertCurrent)this.sourceAuthorities.set(key,input.assertCurrent);
  try{await input.assertCurrent?.();}catch(error){await this.revoke(token);throw error;}
  return {token,expiresAt};
 }
 private async assertSource(key:string,bound?:true){
  if(!bound)return;
  try{const assertCurrent=this.sourceAuthorities.get(key);if(!assertCurrent)throw new AppError('unauthorized','Agent source authority no longer exists',401);await assertCurrent();}
  catch(error){
   if(error instanceof AppError&&(error.status===401||error.status===403||error.code==='screen_authority_revoked'))await this.revokeHash(key);
   throw error;
  }
 }
 private async revokeHash(key:string){await this.db.sql`UPDATE agent_principals SET revoked_at=now() WHERE token_hash=${key} AND revoked_at IS NULL`;for(const disconnect of this.active.get(key)??[])disconnect();this.active.delete(key);this.invocations.delete(key);this.sourceAuthorities.delete(key);}
 async revoke(token:string){await this.revokeHash(hash(token));}
 async resolve(headers:Headers):Promise<AgentAuthority|undefined>{
  const authorization=headers.get('authorization'),cookie=headers.get('cookie')?.split(';').map(v=>v.trim()).find(v=>v.startsWith('agent-os-agent='))?.slice('agent-os-agent='.length);
  const bearer=authorization?.startsWith('Bearer aos_agent_')?authorization.slice(7):undefined;
  if(!bearer&&!cookie)return;
  if(bearer&&cookie&&bearer!==cookie)throw new AppError('unauthorized','Do not mix agent credentials',401);
  const token=bearer??cookie!;if(!/^aos_agent_[A-Za-z0-9_-]{43}$/.test(token))throw new AppError('unauthorized','Invalid agent credential',401);
  const [row]=await this.db.sql`SELECT actor,purpose,expires_at FROM agent_principals WHERE token_hash=${hash(token)} AND revoked_at IS NULL AND expires_at>now()`;
  if(!row)throw new AppError('unauthorized','Agent credential expired or revoked',401);
  const stored=StoredAgentActor.parse(row.actor);await this.assertSource(hash(token),stored.sourceBound);
  return {actor:{kind:stored.kind,id:stored.id},purpose:z.enum(['tools','screen']).parse(row.purpose),tokenHash:hash(token),expiresAt:new Date(row.expires_at).toISOString(),...stored.sourceBound?{sourceBound:true as const}:{},...this.invocations.has(hash(token))?{invocation:this.invocations.get(hash(token))!}:{}};
 }
 async principal(_identity:AgentAuthority):Promise<Principal>{const [owner]=await this.db.sql`SELECT user_id FROM owner_settings WHERE singleton AND user_id IS NOT NULL`;if(!owner)throw new AppError('unauthorized','Owner is not configured',401);return {id:'owner:'+owner.user_id,kind:'owner',delegated:true,permissions:['*'],prefixes:['']};}
 wrapAuth(auth:AuthService):AuthService{
  const projected=async()=>{const identity=scope.getStore();if(!identity)return;const [active]=await this.db.sql`SELECT 1 FROM agent_principals WHERE token_hash=${identity.tokenHash} AND revoked_at IS NULL AND expires_at>now()`;if(!active)throw new AppError('unauthorized','Agent credential expired or revoked',401);await this.assertSource(identity.tokenHash,identity.sourceBound);return this.principal(identity);};
  // Resource capabilities are delegated; the real owner session API is never projected or synthesized.
  return {...auth,ownerPrincipal:async headers=>(await projected())??auth.ownerPrincipal(headers),requireOwnerMutation:async headers=>(await projected())??auth.requireOwnerMutation(headers)};
 }
 agentAuthority=async(request:FastifyRequest,reply:FastifyReply):Promise<AgentAuthority|undefined>=>{
  const headers=new Headers();for(const [name,value]of Object.entries(request.headers))if(typeof value==='string')headers.set(name,value);
  const identity=await this.resolve(headers);if(!identity)return;
  this.identities.set(request,identity);
  const stream=request.headers.upgrade?.toLowerCase()==='websocket'?request.raw.socket:reply.raw,disconnect=()=>stream.destroy();
  const active=this.active.get(identity.tokenHash)??new Set<()=>void>();active.add(disconnect);this.active.set(identity.tokenHash,active);
  const expiry=setTimeout(disconnect,Math.max(1,Date.parse(identity.expiresAt)-Date.now()));expiry.unref();
  let checking=false;
  const sourceWatch=identity.sourceBound?setInterval(()=>{if(checking)return;checking=true;void this.assertSource(identity.tokenHash,identity.sourceBound).catch(disconnect).finally(()=>{checking=false;});},1000):undefined;sourceWatch?.unref();
  stream.once('close',()=>{clearTimeout(expiry);clearInterval(sourceWatch);active.delete(disconnect);if(!active.size)this.active.delete(identity.tokenHash);});
  // Register teardown before rechecking: a revoke concurrent with the first SELECT cannot escape the active fence.
  const [current]=await this.db.sql`SELECT 1 FROM agent_principals WHERE token_hash=${identity.tokenHash} AND revoked_at IS NULL AND expires_at>now()`;
  if(!current)throw new AppError('unauthorized','Agent credential expired or revoked',401);
  await this.assertSource(identity.tokenHash,identity.sourceBound);
  if(request.headers['sec-fetch-site']==='cross-site'||request.headers.origin!==undefined&&request.headers.origin!==this.origin)throw new AppError('forbidden','Agent request must be same-origin',403);
  if(headers.has('cookie')&&!headers.has('authorization')&&!['GET','HEAD'].includes(request.method)&&request.headers.origin!==this.origin)throw new AppError('forbidden','Agent cookie mutations require the exact origin',403);
  const path=request.routeOptions.url??request.url.split('?')[0]!,policy=agentRoutePolicy(request.method,path);
  if(policy==='deny'||policy===undefined&&!(['GET','HEAD'].includes(request.method)&&this.staticRoutes.has(path)))throw new AppError('agent_forbidden_account_scope','Agent authority excludes account, authentication and owner approval decisions',403);
  if(policy==='owner-approval'){
   // Only an owner-created, exact actor/body scope can admit a future host action.
   const admitted=await this.db.tx(sql=>consumeShellScope(sql,identity.actor,request.method,request.url.split('?')[0]!,request.body??{}));
   if(admitted)identity.hostScopeId=admitted;
   if(!admitted){
    const id=randomUUID();await this.db.sql`INSERT INTO agent_host_approvals(id,actor,method,path,body) VALUES(${id},${this.db.sql.json(identity.actor)},${request.method},${request.url.split('?')[0]!},${this.db.sql.json(z.json().parse(request.body??{}))})`;
    await appendEvent(this.db.sql,{type:'agent.host_approval_requested',payload:{id,actor:identity.actor,method:request.method,path:request.url.split('?')[0],scopeEligible:shellScopeAllowed(request.method,request.url.split('?')[0]!,request.body)}});
    reply.code(202).send({error:{code:'agent_requires_owner_approval',message:'호스트 작업은 소유자의 인증된 승인 버튼이 필요합니다.',retryable:false},approvalId:id});return identity;
   }
  }
  if(!['GET','HEAD','OPTIONS'].includes(request.method))await appendEvent(this.db.sql,{type:'agent.request_admitted',payload:{actor:identity.actor,purpose:identity.purpose,requestId:request.id,method:request.method,path:request.url.split('?')[0]}});
  // Fixed origin is forwarded only after validating any caller-supplied origin. Bearers are CSRF-free.
  if(!request.headers.origin)request.headers.origin=this.origin;
  return identity;
 };
 install(app:FastifyInstance,options:{webRoot?:string}={}){
  const staticRoot=(options.webRoot??webRoot).replace(/\/$/,'')+'/';
  app.addHook('onRoute',route=>{const config=route.config as {file?:unknown;rootPath?:unknown}|undefined;const methods=Array.isArray(route.method)?route.method:[route.method];if(config?.rootPath===staticRoot&&typeof config.file==='string'&&methods.every(method=>['GET','HEAD'].includes(method))){this.staticRoutes.add(route.url);return;}for(const method of methods)if(!agentRoutePolicy(method,route.url))throw new Error('Unclassified agent route: '+method+' '+route.url);});
  app.addHook('preValidation',(request,reply,done)=>{void this.agentAuthority(request,reply).then(identity=>{scope.run(identity,()=>done());},error=>done(error));});
  app.addHook('onResponse',async(request,reply)=>{const identity=this.identities.get(request);if(identity?.hostScopeId&&reply.statusCode>=400)await this.db.sql`UPDATE agent_host_scopes SET remaining=LEAST(10,remaining+1) WHERE id=${identity.hostScopeId}`;if(identity&&!['GET','HEAD','OPTIONS'].includes(request.method))await appendEvent(this.db.sql,{type:'agent.request_settled',payload:{actor:identity.actor,purpose:identity.purpose,requestId:request.id,method:request.method,path:request.url.split('?')[0],status:reply.statusCode}});});
 }
}
