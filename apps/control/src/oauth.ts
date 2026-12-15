import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { verifyOAuthQueryParams } from '@better-auth/oauth-provider';
import { AppError, type Principal } from '@agent-os/contracts';
import { normalizeVaultPath, payloadHash } from '@agent-os/contracts/security';
import type { Database } from '@agent-os/db';
import { z } from 'zod';

export const GRANT_CLAIM = 'urn:agent-os:grant-id';
export const oauthScopes = ['openid', 'profile', 'offline_access', 'knowledge:read', 'knowledge:write'];
const Grant = z.object({grant_id:z.uuid(),owner_sub:z.string(),oauth_client_id:z.string(),flow_hash:z.string(),auth_session_id:z.string(),prefixes:z.array(z.string()),permissions:z.array(z.string()),requested_scopes:z.array(z.string()),state:z.enum(['pending','active','revoked']),expires_at:z.coerce.date()});
export type ClientGrant = z.infer<typeof Grant>;
const Resolution = z.object({oauthQuery:z.string().min(1).max(16000),approve:z.boolean(),write:z.boolean().default(false),prefixes:z.array(z.string().min(1).max(1024)).min(1).max(100).default(['AgentOS/'])}).strict();
export type GrantResolution = z.input<typeof Resolution>;
interface Flow {query:URLSearchParams;hash:string;clientId:string}

function flowFrom(query:URLSearchParams):Flow {
 const clientId=query.get('client_id');
 if(!clientId || !query.get('code_challenge')) throw new AppError('invalid_input','OAuth authorization requires a client and PKCE challenge');
 const identity=Object.fromEntries(['client_id','redirect_uri','state','code_challenge','code_challenge_method','nonce'].map(key=>[key,query.get(key)]));
 return {query,clientId,hash:payloadHash({...identity,resources:query.getAll('resource').sort()})};
}

export class OAuthGrants {
 private readonly flowContext=new AsyncLocalStorage<Flow>();
 constructor(private readonly db:Database,private readonly secret:string){}
 readonly cimdPlugin=cimd({fetchClientMetadataResource,metadataProfile:'mcp-2026-07-28',metadataFetchPolicy:{maximumConcurrentFetches:8,maximumConcurrentFetchesPerOrigin:2,maximumFetchesPerMinute:60,maximumFetchesPerOriginPerMinute:10}});
 withQuery<T>(query:URLSearchParams|undefined,fn:()=>Promise<T>):Promise<T>{
  if(!query?.get('client_id'))return fn();
  return this.flowContext.run(flowFrom(query),fn);
 }
 private current():Flow {const flow=this.flowContext.getStore();if(!flow)throw new AppError('forbidden','Missing request-bound OAuth authorization flow',403);return flow;}
 async assertOwner(userId:string):Promise<void>{const [owner]=await this.db.sql`SELECT user_id FROM owner_settings WHERE singleton=true`;if(owner?.user_id!==userId)throw new AppError('forbidden','Only the local owner may authorize clients',403);}
 async reserve(userId:string,sessionId:string,scopes:readonly string[]):Promise<ClientGrant>{
  await this.assertOwner(userId);const flow=this.current();
  return this.db.tx(async sql=>{
   await sql`SELECT pg_advisory_xact_lock(43100010)`;
   const [prior]=await sql`SELECT * FROM client_grants WHERE flow_hash=${flow.hash} FOR UPDATE`;
   if(prior){const grant=Grant.parse(prior);if(grant.owner_sub!==userId||grant.oauth_client_id!==flow.clientId||grant.auth_session_id!==sessionId||grant.state==='revoked'||(grant.state==='pending'&&grant.expires_at.getTime()<=Date.now()))throw new AppError('forbidden','Authorization flow expired or revoked; begin a new authorization request',403);if(scopes.some(scope=>!grant.requested_scopes.includes(scope)))throw new AppError('forbidden','Authorization scope changed',403);return grant;}
   const [row]=await sql`INSERT INTO client_grants(grant_id,owner_sub,oauth_client_id,flow_hash,auth_session_id,prefixes,permissions,requested_scopes,state,expires_at) VALUES(${randomUUID()},${userId},${flow.clientId},${flow.hash},${sessionId},${['AgentOS/']},${[] as string[]},${[...scopes]},'pending',${new Date(Date.now()+15*60*1000)}) RETURNING *`;
   return Grant.parse(row);
  });
 }
 async reference(userId:string,sessionId:string,scopes:readonly string[]):Promise<string>{const grant=await this.reserve(userId,sessionId,scopes);if(grant.state!=='active')throw new AppError('forbidden','Owner must approve the exact OAuth flow before issuing tokens',403);return grant.grant_id;}
 async tokenClaims(userId:string|undefined,referenceId:string|undefined,scopes:readonly string[],clientId:string):Promise<Record<string,unknown>>{
  if(!userId||!referenceId)throw new AppError('forbidden','Token is missing its owner grant binding',403);
  const [row]=await this.db.sql`SELECT * FROM client_grants WHERE grant_id=${z.uuid().parse(referenceId)}`;
  if(!row)throw new AppError('forbidden','OAuth grant does not exist',403);
  const grant=Grant.parse(row);await this.assertOwner(userId);
  if(grant.state!=='active'||grant.owner_sub!==userId||grant.oauth_client_id!==clientId||scopes.some(scope=>!grant.permissions.includes(scope)&&!['openid','profile','offline_access'].includes(scope)))throw new AppError('forbidden','OAuth grant is revoked, client mismatched, or scope is not approved',403);
  return {[GRANT_CLAIM]:grant.grant_id};
 }
 async signedFlow(oauthQuery:string,userId:string,sessionId:string):Promise<ClientGrant>{
  if(oauthQuery.length>16000||!await verifyOAuthQueryParams(oauthQuery,this.secret))throw new AppError('forbidden','Invalid or expired OAuth authorization query',403);
  const query=new URLSearchParams(oauthQuery);return this.withQuery(query,()=>this.reserve(userId,sessionId,(query.get('scope')??'').split(' ').filter(Boolean)));
 }
 async resolve(input:GrantResolution,userId:string,sessionId:string):Promise<{grant:ClientGrant;scope:string;oauthQuery:string;approve:boolean}>{
  const value=Resolution.parse(input);const prior=await this.signedFlow(value.oauthQuery,userId,sessionId);
  const prefixes=[...new Set(value.prefixes.map(prefix=>normalizeVaultPath(prefix.replace(/\/$/,''))+'/'))];
  const permissions=['knowledge:read',...(value.write?['knowledge:write']:[])].filter(scope=>prior.requested_scopes.includes(scope));
  const grant=await this.db.tx(async sql=>{
   const [row]=await sql`SELECT * FROM client_grants WHERE grant_id=${prior.grant_id} FOR UPDATE`;const current=Grant.parse(row);
   if(current.state!=='pending'||current.expires_at.getTime()<=Date.now())throw new AppError('revision_conflict','OAuth authorization has already been resolved or expired',409);
   const [updated]=await sql`UPDATE client_grants SET state=${value.approve?'active':'revoked'},prefixes=${prefixes},permissions=${permissions},approved_at=CASE WHEN ${value.approve} THEN now() ELSE approved_at END,revoked_at=CASE WHEN ${value.approve} THEN NULL ELSE now() END WHERE grant_id=${current.grant_id} RETURNING *`;return Grant.parse(updated);
  });
  const scope=prior.requested_scopes.filter(scope=>['openid','profile','offline_access'].includes(scope)||permissions.includes(scope)).join(' ');
  return {grant,scope,oauthQuery:value.oauthQuery,approve:value.approve};
 }
 async principal(claims:Record<string,unknown>):Promise<Principal>{
  const grantId=z.uuid().safeParse(claims[GRANT_CLAIM]);if(!grantId.success)throw new AppError('unauthorized','Access token has no valid grant binding',401);
  const [row]=await this.db.sql`SELECT g.* FROM client_grants g JOIN owner_settings o ON o.singleton=true AND o.user_id=g.owner_sub WHERE g.grant_id=${grantId.data}`;
  if(!row)throw new AppError('unauthorized','Access token grant no longer exists',401);const grant=Grant.parse(row);
  if(grant.state!=='active'||claims.sub!==grant.owner_sub||claims.client_id!==grant.oauth_client_id)throw new AppError('unauthorized','Access token grant was revoked or binding mismatched',401);
  const tokenScopes=typeof claims.scope==='string'?claims.scope.split(' '):[];
  return {id:'oauth:'+grant.grant_id,kind:'oauth',grantId:grant.grant_id,clientId:grant.oauth_client_id,prefixes:grant.prefixes,permissions:grant.permissions.filter(scope=>tokenScopes.includes(scope))};
 }
 async list(userId:string){await this.assertOwner(userId);const rows=await this.db.sql`SELECT * FROM client_grants WHERE owner_sub=${userId} ORDER BY created_at DESC LIMIT 100`;return rows.map(row=>Grant.parse(row));}
 async revoke(userId:string,grantId:string):Promise<void>{await this.assertOwner(userId);await this.db.sql`UPDATE client_grants SET state='revoked',revoked_at=coalesce(revoked_at,now()) WHERE grant_id=${z.uuid().parse(grantId)} AND owner_sub=${userId} AND state<>'revoked'`;}
}
