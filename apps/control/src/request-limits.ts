import type {FastifyInstance,FastifyRequest} from 'fastify';
import rateLimit from '@fastify/rate-limit';
import {AppError} from '@agent-os/contracts';
import type {AuthService} from './auth.ts';
import type {AgentPrincipalService} from './agent-principal.ts';

// Two complete desktops include runtime/settings polling, agent-screen observation
// (48/min) and a Hermes run (60/min): up to 564/min, before navigation bursts.
// Only freshly validated owner sessions receive 1200/min. Anonymous polling stays
// IP-bounded at 480/min; agent credentials share that finite limit by actor/purpose,
// not by minted token. Clients sharing one public IP must not merge real owner sessions.
// The public ingress (blog HAProxy) connects from exactly this loopback hop, strips
// client-supplied forwarding headers and sets X-Forwarded-For to its peer address.
// Fastify therefore resolves request.ip to the real client for proxied requests only;
// any other peer (including other loopback addresses) cannot choose its bucket.
// Loopback authorization gates never use request.ip: they read the raw socket peer
// and refuse forwarding headers.
export const trustedProxy='127.0.0.1';
// These are registered routes, not request URLs: IDs/query strings never create
// new buckets, and unregistered lookalikes retain the ordinary read limit.
const pollingRoutes:Record<string,true>={
 '/health/ready':true,
 '/api/shell/session':true,'/api/shell/approvals':true,
 '/api/system/metrics':true,'/api/system/memory':true,
 '/api/approvals':true,'/api/host/operations':true,'/api/docker':true,
 '/api/docker/host':true,'/api/docker/host/containers/:id':true,
 '/api/knowledge/index-status':true,
 '/api/shell/screen':true,'/api/external-agents':true,'/api/external-agents/:id/runs/:runId':true,
 '/api/standalone-control':true,'/api/shared-desktop':true,'/api/shared-desktop/events':true,
 '/api/agents/:id/terminals':true,
 '/api/vm/sandboxes':true,'/api/vm/sandboxes/:id/monitor':true,'/api/vm/base-setup/screen':true,'/api/browser':true,
 // Every open desktop polls it every 1.5 s while an upgrade runs (upgrade-progress.tsx). In the ordinary read budget it shared 120/min
 // with the notification center's 3 s reads (80/min), so the session hit 429 within the first minute of upgrade 7a072782.
 '/api/upgrade':true,
 // The same for `agentos update` of a package install: the menu bar and the update screen ask every 1.5 s while one runs (update-progress.tsx).
 '/api/plugins/agent-update/progress':true,
 // The notification center reads these every 3 s on every open desktop (notification-center.tsx); together 80/min of the 120/min ordinary budget.
 '/api/host/approval-policy':true,'/api/host/approval-scopes':true,'/api/host/grants':true,'/api/source-dev/patches':true,
 // 외부 Vault 가져오기 polls its background apply every second while it runs (and once when the page is reloaded).
 '/api/agent-vault/uploads/:id/job':true,'/api/agent-vault/uploads/jobs':true,
 // The desktop's top status bar reads the agent summary once a minute on every open desktop (statusbar-agent-query.tsx).
 '/api/native-agent/statusbar':true,
 // The chat reads the session list and the open conversation's background work every 3 s while something runs; a terminal can run for
 // hours, so several windows would otherwise use up the ordinary read budget.
 '/api/native-agent/sessions':true,'/api/native-agent/sessions/:id/background':true,'/api/native-agent/sessions/:id/activity':true,'/api/native-agent/sessions/:id/task-graphs':true,'/api/native-agent/sessions/:id/task-boards':true,
 // The menu bar items, their popovers and the 시스템 리소스 widget read the collector every scrape (5 s) on every open desktop
 // (system-metrics-query.tsx), the 작업 관리자 four more queries per scrape while it is open: together over the 120/min read budget.
 '/api/system/task-manager/prometheus':true,'/api/system/task-manager/prometheus/query':true,'/api/system/task-manager/prometheus/query_range':true,
};
// Shared-display presentation is the only high-frequency write: cursors at most
// 10/s per client, window/scroll edits debounced and batched. Each route has its
// own bucket so it never consumes the generic write budget; only a validated owner
// session or agent identity receives the larger allowance, anonymous callers 120.
const presentationLimits:Record<string,number>={'/api/shared-desktop/presence':1200,'/api/shared-desktop/operations':600};
// Folder import (외부 Vault 가져오기) sends files in many requests: batches of small files, chunks of big ones, and the list of
// files the browser could not read. A 12k-file vault in 120 writes/min hit 429 and aborted the whole upload, so these routes share
// one "upload" bucket of their own that never consumes the generic write budget. Only a validated owner session (the routes are
// owner-only) receives 600/min; anonymous and agent callers keep 120.
const uploadRoutes:Record<string,true>={'/api/agent-vault/uploads/:id/chunks':true,'/api/agent-vault/uploads/:id/batch':true,'/api/agent-vault/uploads/:id/skipped':true,
 '/api/agent-vault/uploads/:id/archive':true,
 // Parts of a folder sent into a project (project-import-routes.ts): 1 GiB is 512 requests.
 '/api/project-imports/:id/files':true};
const ownerUploadLimit=600;
const limits={read:120,'poll-read':480,write:120,presence:120,'shared-operations':120,upload:120} as const;
type RequestClass=keyof typeof limits;
function requestClass(request:FastifyRequest):RequestClass{
 const route=request.routeOptions.url;
 if(request.method==='POST'&&route==='/api/shared-desktop/presence')return 'presence';
 if(request.method==='POST'&&route==='/api/shared-desktop/operations')return 'shared-operations';
 if(request.method==='POST'&&route&&Object.hasOwn(uploadRoutes,route))return 'upload';
 if(request.method!=='GET'&&request.method!=='HEAD')return 'write';
 if(!route)return 'read';
 return Object.hasOwn(pollingRoutes,route)?'poll-read':'read';
}
export interface RequestLimitDependencies {
 auth:Pick<AuthService,'auth'|'grants'>;
 agentPrincipals:Pick<AgentPrincipalService,'resolve'>;
}
// Resolve lazily so limits can be registered before auth and its route hooks.
// No cross-request identity cache: logout, expiry and revocation take effect on
// the next request. Delegated owner-shaped resource principals are never owners.
async function readIdentity(request:FastifyRequest,dependencies:RequestLimitDependencies):Promise<string|undefined>{
 const headers=new Headers();
 for(const name of ['cookie','authorization']){const value=request.headers[name];if(typeof value==='string')headers.set(name,value);}
 try{
  const agent=await dependencies.agentPrincipals.resolve(headers);
  if(agent)return 'agent:'+JSON.stringify([agent.actor.kind,agent.actor.id,agent.purpose]);
  const owner=await dependencies.auth.auth.api.getSession({headers});
  if(!owner)return;
  await dependencies.auth.grants.assertOwner(owner.user.id);
  return 'owner-session:'+owner.session.id;
 }catch(error){
  // Invalid credentials still consume the anonymous budget, never a new
  // credential-selected bucket. Operational failures must not be hidden.
  if(error instanceof AppError&&(error.status===401||error.status===403))return;
  throw error;
 }
}
export async function registerRequestLimits(app:FastifyInstance,dependencies?:()=>RequestLimitDependencies|undefined):Promise<void>{
 await app.register(rateLimit,{
  max:(request,key)=>{const category=requestClass(request),route=request.routeOptions.url;if((category==='presence'||category==='shared-operations')&&!key.startsWith('ip:')&&route)return presentationLimits[route]!;if(category==='upload')return key.startsWith('owner-session:')?ownerUploadLimit:limits.upload;return category==='poll-read'&&key.startsWith('owner-session:')?1200:limits[category];},timeWindow:'1 minute',
  keyGenerator:async request=>{
   const category=requestClass(request),route=request.routeOptions.url;
   // Viewers of shared artifacts have a budget of their own: from the owner's address they cannot use up the one the owner signs in with.
   if(route&&(route==='/shared'||route.startsWith('/shared/')))return 'viewer-ip:'+request.ip+':'+category;
   // Registered auth reads also need isolation for owner-session refresh.
   // Unknown paths never borrow a session bucket merely by presenting a cookie.
   const authenticatedRead=category==='poll-read'||category==='presence'||category==='shared-operations'||category==='upload'||category==='read'&&Boolean(route);
   const services=authenticatedRead?dependencies?.():undefined;
   const identity=services?await readIdentity(request,services):undefined;
   return (identity??'ip:'+request.ip)+':'+category;
  },
  errorResponseBuilder:(_request,context)=>new AppError('rate_limited','Request limit reached; retry after the indicated delay',context.statusCode,true),
 });
 // @fastify/rate-limit installs route hooks, not the not-found handler. Apply
 // the same bounded fallback to unmatched paths without charging known routes
 // twice or bypassing stricter route-local limits.
 const unmatched=app.rateLimit();
 app.addHook('onRequest',async(request,reply)=>{
  if(!request.routeOptions.url)await unmatched.call(app,request,reply);
 });
}
