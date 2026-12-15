import {createHash,randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {ShellActor} from '@agent-os/contracts/shell';
import {OPENCLAW_DEFAULT_PORT,ProposalCandidateId,ProposalDecision,SshHostConfiguration} from '@agent-os/contracts/remote-hosts';
import {appendEvent,type Database,type Sql} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {connectionLevel,type ExternalAgentService,type ProposalCandidate} from './external-agents.ts';

export interface ProposalAuthority {actor:{kind:'main';id:string};/** Authenticated standalone connection id, never model input. */connectionId:string}
const ProposeInput=z.object({candidateId:ProposalCandidateId,reason:z.string().trim().min(1).max(500).optional()}).strict();
const columns='id,actor,source_connection AS "sourceConnection",candidate_kind AS "kind",type,endpoint,name,fingerprint,reason,state,created_at AS "createdAt",expires_at AS "expiresAt",resolved_at AS "resolvedAt",connection_id AS "connectionId",error';
const expire=(sql:Sql)=>sql`UPDATE remote_connection_proposals SET state='expired',resolved_at=now() WHERE state='pending' AND expires_at<=now()`;

/**
 * Agent-proposed remote connections. A proposal references a server-derived candidate; the owner approves exactly that fingerprint and the
 * existing owner connect path runs. Proposals are never auto-approved in any host operation mode.
 * Candidate sources: the default ~/.openclaw config, disconnected registrations, and owner-approved SSH hosts. An SSH host yields OpenClaw
 * Gateway endpoints at its pinned host and the fixed default port (wss and plaintext ws); the owner types the token and LAN choice at approval,
 * and the normal transport rules (TLS, private-LAN-only plaintext, metadata/link-local denial) still apply at save/connect time.
 */
export class RemoteProposalService{
 constructor(readonly db:Database,readonly agents:Pick<ExternalAgentService,'proposalCandidates'|'connectCandidate'|'save'|'check'>){}
 private async sshCandidates():Promise<ProposalCandidate[]>{
  const rows=await this.db.sql`SELECT id,revision,configuration FROM host_resources WHERE kind='ssh' AND revoked_at IS NULL ORDER BY created_at`;
  return rows.flatMap(row=>{
   const config=SshHostConfiguration.safeParse(row.configuration);if(!config.success)return [];
   // The record revision is part of the identity: re-registering or removing the SSH host invalidates its proposals.
   const host=config.data.host.includes(':')?'['+config.data.host+']':config.data.host,ref=row.id+':'+row.revision;
   return ['wss','ws'].map(scheme=>{const endpoint=scheme+'://'+host+':'+OPENCLAW_DEFAULT_PORT+'/';return {candidateId:createHash('sha256').update('ssh-host\0'+ref+'\0openclaw\0'+endpoint).digest('hex'),kind:'ssh-host' as const,ref,type:'openclaw' as const,endpoint,name:config.data.label+' OpenClaw',level:connectionLevel(endpoint),managedRuntime:null};});
  });
 }
 private async derive(){const [base,ssh]=await Promise.all([this.agents.proposalCandidates(),this.sshCandidates()]);return {items:[...base.items,...ssh],unavailable:base.unavailable};}
 /** Agent view of candidates: kind, type, endpoint, display name and level. No token or credential state. */
 async candidates(){const {items,unavailable}=await this.derive();return {items:items.map(({candidateId,kind,type,endpoint,name,level,managedRuntime})=>({candidateId,kind,type,endpoint,name,level,managedRuntime,ownerTokenRequired:kind==='ssh-host'})),unavailable};}
 async propose(authority:ProposalAuthority,value:unknown){
  const actor=ShellActor.parse(authority.actor),input=ProposeInput.parse(value),connection=z.uuid().parse(authority.connectionId);
  if(actor.kind!=='main')throw new AppError('forbidden','Only an authenticated main-agent source can propose connections',403);
  const candidate=(await this.derive()).items.find(item=>item.candidateId===input.candidateId);
  if(!candidate)throw new AppError('proposal_candidate_not_found','현재 서버가 확인한 연결 후보가 아닙니다. agent_candidates로 다시 조회하세요',404);
  return this.db.tx(async sql=>{
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'proposal:'+candidate.candidateId},0))`;await expire(sql);
   const [existing]=await sql`SELECT id,expires_at FROM remote_connection_proposals WHERE fingerprint=${candidate.candidateId} AND state='pending'`;
   if(existing)return {proposalId:String(existing.id),state:'pending' as const,expiresAt:new Date(existing.expires_at).toISOString(),message:'같은 연결 제안이 이미 소유자 승인을 기다리고 있습니다. 승인 전에는 연결되지 않습니다.'};
   const id=randomUUID();
   const [row]=await sql`INSERT INTO remote_connection_proposals(id,actor,source_connection,candidate_kind,candidate_ref,type,endpoint,name,fingerprint,reason) VALUES(${id},${sql.json(actor)},${connection},${candidate.kind},${candidate.ref},${candidate.type},${candidate.endpoint},${candidate.name},${candidate.candidateId},${input.reason??null}) RETURNING expires_at`;
   const expiresAt=new Date(row!.expires_at).toISOString();
   await appendEvent(sql,{type:'remote.connection_proposed',payload:{id,actor,kind:candidate.kind,type:candidate.type,endpoint:candidate.endpoint,name:candidate.name,level:candidate.level,fingerprint:candidate.candidateId,expiresAt}});
   return {proposalId:id,state:'pending' as const,expiresAt,message:'소유자의 알림 센터와 호스트 연결 화면에 제안했습니다. 소유자가 승인하기 전에는 연결되지 않습니다.'};
  });
 }
 async list(owner:Principal){
  requireOwner(owner);await expire(this.db.sql);
  const [pending,recent]=await Promise.all([this.db.sql.unsafe(`SELECT ${columns} FROM remote_connection_proposals WHERE state='pending' ORDER BY created_at`),this.db.sql.unsafe(`SELECT ${columns} FROM remote_connection_proposals WHERE state<>'pending' ORDER BY resolved_at DESC LIMIT 20`)]);
  return {pending,recent};
 }
 async decide(owner:Principal,id:string,value:unknown){
  requireOwner(owner);const decision=ProposalDecision.parse(value);
  const proposal=await this.db.tx(async sql=>{
   await expire(sql);
   const [row]=await sql`SELECT * FROM remote_connection_proposals WHERE id=${z.uuid().parse(id)} FOR UPDATE`;
   if(!row)throw new AppError('not_found','연결 제안을 찾을 수 없습니다',404);
   if(row.state!=='pending')throw new AppError('stale_approval','이미 처리되었거나 만료된 연결 제안입니다',409);
   if(row.fingerprint!==decision.fingerprint)throw new AppError('revision_conflict','확인한 지문이 제안과 다릅니다',409);
   const credentials=decision.token!==undefined||decision.allowInsecureLan!==undefined;
   if(decision.decision==='approve'&&row.candidate_kind==='ssh-host'&&decision.token===undefined)throw new AppError('invalid_input','새 원격 에이전트 연결에는 소유자가 직접 입력한 접근 토큰이 필요합니다',422);
   if(credentials&&(decision.decision==='reject'||row.candidate_kind!=='ssh-host'))throw new AppError('invalid_input','토큰은 새 원격 에이전트 연결을 승인할 때만 입력합니다',422);
   await sql`UPDATE remote_connection_proposals SET state=${decision.decision==='approve'?'approved':'rejected'},resolved_at=now(),resolved_by=${owner.id} WHERE id=${row.id}`;
   if(decision.decision==='reject')await appendEvent(sql,{type:'remote.connection_proposal_resolved',payload:{id:row.id,state:'rejected',owner:owner.id}});
   return row;
  });
  if(decision.decision==='reject')return {id,state:'rejected' as const};
  try{
   const connection=proposal.candidate_kind==='ssh-host'?await this.connectSshCandidate(owner,proposal,decision):await this.agents.connectCandidate(owner,{kind:proposal.candidate_kind,ref:proposal.candidate_ref,fingerprint:proposal.fingerprint,name:proposal.name});
   await this.db.tx(async sql=>{await sql`UPDATE remote_connection_proposals SET connection_id=${connection.id} WHERE id=${proposal.id}`;await appendEvent(sql,{type:'remote.connection_proposal_resolved',payload:{id:proposal.id,state:'approved',owner:owner.id,connectionId:connection.id,health:connection.health}});});
   return {id,state:'approved' as const,connection};
  }catch(error){
   const failure=error instanceof AppError?error:new AppError('external_unavailable','연결 승인을 처리하지 못했습니다',503);
   const state=failure.code==='revision_conflict'||failure.code==='not_found'?'invalidated':'failed';
   await this.db.tx(async sql=>{await sql`UPDATE remote_connection_proposals SET state=${state},error=${failure.message.slice(0,1000)} WHERE id=${proposal.id}`;await appendEvent(sql,{type:'remote.connection_proposal_resolved',payload:{id:proposal.id,state,owner:owner.id,code:failure.code}});});
   throw failure;
  }
 }
 /** Re-derives the SSH-host candidate (same host record revision and endpoint), then runs the owner's normal save + connect path. */
 private async connectSshCandidate(owner:Principal,proposal:Record<string,unknown>,decision:z.infer<typeof ProposalDecision>){
  const current=(await this.sshCandidates()).find(item=>item.candidateId===proposal.fingerprint&&item.ref===proposal.candidate_ref);
  if(!current)throw new AppError('revision_conflict','제안 이후 SSH 서버 등록이 바뀌었거나 제거되었습니다. 제안을 무효화했습니다',409);
  const saved=await this.agents.save(owner,{name:current.name,type:current.type,endpoint:current.endpoint,token:decision.token,allowInsecureLan:decision.allowInsecureLan??false});
  return this.agents.check(owner,saved.id,true);
 }
}
export function registerRemoteProposalRoutes(app:FastifyInstance,{proposals,auth}:{proposals:RemoteProposalService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','연결 제안 승인은 실제 소유자만 할 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  if(principal.delegated)throw new AppError('forbidden','위임된 주체는 연결 제안을 보거나 승인할 수 없습니다',403);return principal;
 };
 app.get('/api/external-agents/proposals',async(request,reply)=>{reply.header('cache-control','no-store');return proposals.list(await owner(request));});
 app.post<{Params:{id:string}}>('/api/external-agents/proposals/:id',async(request,reply)=>{reply.header('cache-control','no-store');return proposals.decide(await owner(request,true),request.params.id,request.body);});
}
