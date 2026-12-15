import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, type Principal } from '@agent-os/contracts';
import { MemoryAgentAction, memoryAgentMutations } from '@agent-os/contracts/memory-view';
import { appendEvent, type Database } from '@agent-os/db';
import type { KnowledgeService } from '@agent-os/knowledge';
import type { AuthService } from './auth.ts';
import { currentAgentAuthority } from './agent-principal.ts';

/**
 * Standalone `agent_os_memory` for a local connection holding memory:manage. It acts as delegated Main
 * (never as the owner session) and audits every action, successful or not, with the connection's actor.
 */
export async function mainMemoryAction(knowledge:KnowledgeService,db:Database,authority:{actor:{kind:'main';id:string};assertCurrent:()=>Promise<void>},raw:unknown):Promise<unknown> {
 const input=MemoryAgentAction.parse(raw),{action}=input,mutation=(memoryAgentMutations as readonly string[]).includes(action);
 await authority.assertCurrent();
 const [owner]=await db.sql`SELECT user_id FROM owner_settings WHERE singleton AND user_id IS NOT NULL`;if(!owner)throw new AppError('unauthorized','Owner is not configured',401);
 const main:Principal={id:'owner:'+owner.user_id,kind:'owner',delegated:true,permissions:['*'],prefixes:['']};
 const audit=(outcome:Record<string,unknown>)=>appendEvent(db.sql,{type:'knowledge.main_action',payload:{actor:authority.actor,action,...outcome}});
 try{
  // Re-check the live grant immediately before any memory mutation commits.
  if(mutation)await authority.assertCurrent();
  const result=input.action==='index'?await knowledge.wikiIndex(main)
   :input.action==='log'?await knowledge.wikiLog({before:input.before,limit:input.limit},main)
   :input.action==='lint'?await knowledge.lint(main)
   :input.action==='search'?await knowledge.search({query:input.query,mode:'keyword',limit:input.limit??20},main)
   :input.action==='read'?await knowledge.fetch({id:input.id},main)
   :input.action==='links'?await knowledge.grants({agent_id:input.agent_id,state:input.state},main)
   :input.action==='link'?await knowledge.grant({agent_id:input.agent_id,record_id:input.record_id,path_prefix:input.path_prefix,permissions:input.permissions,expires_at:input.expires_at},main)
   :input.action==='unlink'?await knowledge.revokeGrant(input.grant_id,main)
   :input.action==='proposals'?await knowledge.proposals({state:input.state,limit:input.limit},main)
   :input.action==='promote'?await knowledge.promote({proposal_id:input.proposal_id,title:input.title,body:input.body},main)
   :await knowledge.reject({proposal_id:input.proposal_id,reason:input.reason},main);
  await audit({outcome:'completed',...'proposal_id' in input?{proposal_id:input.proposal_id}:{},...'grant_id' in input?{grant_id:input.grant_id}:{},...input.action==='link'?{agent_id:input.agent_id}:{}});
  return result;
 }catch(error){await audit({outcome:'failed',code:error instanceof AppError?error.code:'internal_error'});throw error;}
}

function headers(request:FastifyRequest):Headers {
 const result=new Headers();for(const [name,value]of Object.entries(request.headers)){if(Array.isArray(value))for(const item of value)result.append(name,item);else if(value!==undefined)result.set(name,value);}return result;
}
const Identity=z.object({id:z.string().min(1)}).strict();
const SearchQuery=z.object({query:z.string(),mode:z.enum(['hybrid','keyword','semantic']).optional(),limit:z.coerce.number().int().min(1).max(100).optional()}).strict();
const FetchQuery=z.object({follow_supersedes:z.enum(['true','false']).transform(value=>value==='true').optional()}).strict();
const NeighborQuery=z.object({relation:z.string().optional(),direction:z.enum(['out','in','both']).optional(),depth:z.coerce.number().int().min(1).max(4).optional(),limit:z.coerce.number().int().min(1).max(100).optional()}).strict();
const Body=z.record(z.string(),z.unknown());
// A sub-agent write is held as a proposal for Main, not published: report it as accepted, not created.
const created=(result:unknown)=>typeof result==='object'&&result!==null&&'proposal_id' in result?202:201;
export function registerKnowledgeRoutes(app:FastifyInstance,services:{knowledge:KnowledgeService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}):void {
 const {knowledge,auth}=services;
 /** Main = owner session or delegated Main tools credential. Delegated sub-agent credentials consume only Main-linked memory; a screen-purpose credential (the AgentOS browser) never manages or changes knowledge. */
 async function principal(request:FastifyRequest,mutation=false,mainOnly=false):Promise<Principal> {
  const resolved=await (mutation?auth.requireOwnerMutation(headers(request)):auth.ownerPrincipal(headers(request))),authority=currentAgentAuthority(),actor=authority?.actor;
  if(resolved.delegated&&authority?.purpose==='screen'&&(mutation||mainOnly))throw new AppError('forbidden','Screen credentials cannot manage or change knowledge',403);
  return resolved.delegated&&actor?.kind==='subagent'?{id:'agent:'+actor.id,kind:'agent',delegated:true,agentId:actor.id,permissions:['knowledge:read','knowledge:write'],prefixes:[]}:resolved;
 }
 app.get('/api/knowledge/index-status',async request=>knowledge.indexStatus(await principal(request)));
 app.get('/api/knowledge/diagnostics',async request=>knowledge.diagnostics(request.query,await principal(request)));
 app.post('/api/knowledge/reindex',async request=>knowledge.reindex(await principal(request,true)));
 app.post('/api/knowledge/register',async request=>knowledge.registerManagedFolders(await principal(request,true)));
 app.get('/api/knowledge/types',async request=>knowledge.dictionary('type',await principal(request)));
 app.post('/api/knowledge/types',async request=>knowledge.publishDictionary('type',request.body,await principal(request,true)));
 app.get('/api/knowledge/relations',async request=>knowledge.dictionary('relation',await principal(request)));
 app.post('/api/knowledge/relations',async request=>knowledge.publishDictionary('relation',request.body,await principal(request,true)));
 app.get('/api/knowledge/search',async request=>knowledge.search(SearchQuery.parse(request.query),await principal(request)));
 app.get('/api/knowledge/records/:id',async request=>knowledge.fetch({id:Identity.parse(request.params).id,...FetchQuery.parse(request.query)},await principal(request)));
 app.get('/api/knowledge/records/:id/neighbors',async request=>knowledge.neighbors({id:Identity.parse(request.params).id,...NeighborQuery.parse(request.query)},await principal(request)));
 app.post('/api/knowledge/records',async(request,reply)=>{const result=await knowledge.submit('knowledge_record',request.body,await principal(request,true));return reply.code(created(result)).send(result);});
 app.post('/api/knowledge/records/:id/revise',async(request,reply)=>{const body=Body.parse(request.body);const result=await knowledge.submit('knowledge_revise',{...body,record_id:Identity.parse(request.params).id},await principal(request,true));return reply.code(created(result)).send(result);});
 app.post('/api/knowledge/links',async(request,reply)=>{const result=await knowledge.submit('knowledge_link',request.body,await principal(request,true));return reply.code(created(result)).send(result);});
 app.get('/api/knowledge/operations/:id',async request=>knowledge.operationOrProposal({operation_id:Identity.parse(request.params).id},await principal(request)));
 // LLM-wiki views and Main's link/proposal management; the service admits only the owner or delegated Main.
 app.get('/api/knowledge/wiki/index',async(request,reply)=>{reply.header('cache-control','no-store');return knowledge.wikiIndex(await principal(request,false,true));});
 app.get('/api/knowledge/wiki/log',async(request,reply)=>{reply.header('cache-control','no-store');return knowledge.wikiLog(request.query,await principal(request,false,true));});
 app.get('/api/knowledge/wiki/lint',async(request,reply)=>{reply.header('cache-control','no-store');return knowledge.lint(await principal(request,false,true));});
 app.get('/api/knowledge/grants',async(request,reply)=>{reply.header('cache-control','no-store');return knowledge.grants(request.query,await principal(request,false,true));});
 app.post('/api/knowledge/grants',async(request,reply)=>reply.code(201).send(await knowledge.grant(request.body,await principal(request,true))));
 app.post('/api/knowledge/grants/:id/revoke',async request=>knowledge.revokeGrant(Identity.parse(request.params).id,await principal(request,true)));
 app.get('/api/knowledge/proposals',async(request,reply)=>{reply.header('cache-control','no-store');return knowledge.proposals(request.query,await principal(request,false,true));});
 app.post('/api/knowledge/proposals/:id/promote',async request=>knowledge.promote({...Body.parse(request.body??{}),proposal_id:Identity.parse(request.params).id},await principal(request,true)));
 app.post('/api/knowledge/proposals/:id/reject',async request=>knowledge.reject({...Body.parse(request.body??{}),proposal_id:Identity.parse(request.params).id},await principal(request,true)));
 // Owner-only memory window. Delegated credentials (Main included) never receive this owner projection.
 app.get('/api/memory/wiki',async(request,reply)=>{
  const owner=await auth.ownerPrincipal(headers(request));if(owner.kind!=='owner'||owner.delegated)throw new AppError('forbidden','The memory window requires the owner',403);
  reply.header('cache-control','no-store');return knowledge.ownerWiki(owner);
 });
}
