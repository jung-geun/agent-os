import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ShellActor} from '@agent-os/contracts/shell';
import {payloadHash} from '@agent-os/contracts/security';
import {appendEvent,type Sql} from '@agent-os/db';
import {hostPolicy} from './host-approval-policy.ts';

export interface ComputerApprovalReceipt {assertCurrent():Promise<void>}
export interface ComputerApprovalRequest {
 actor:z.infer<typeof ShellActor>;
 /** Supplied only by authenticated transport: external connection/token identity or Pi run/epoch. Never model input. */
 binding:string;
 action:'provision'|'start'|'stop'|'restart';
 input:unknown;
}
type Decision={kind:'pending'|'denied';id:string}|{kind:'once';id:string;revision:number}|{kind:'automatic';revision:number};
/** Records a real owner decision and consumes it only on the exact authenticated agent retry.
 * Callers must retain their existing grant, lease, capacity, source and cancellation guards,
 * Pass the pool Sql, not a transaction: receipts outlive their admission transaction.
 * Recheck the returned receipt immediately before every native effect. */
export async function authorizeComputerOperation(sql:Sql,request:ComputerApprovalRequest,signal?:AbortSignal):Promise<ComputerApprovalReceipt>{
 if('savepoint' in sql)throw new Error('Computer approval receipts require pool SQL, not a transaction');
 signal?.throwIfAborted();
 const actor=ShellActor.parse(request.actor);
 if(actor.kind==='owner'||!request.binding)throw new AppError('forbidden','A trusted agent source binding is required for computer approval',403);
 const action=z.enum(['provision','start','stop','restart']).parse(request.action),body={action,input:z.json().parse(request.input)},bindingHash=payloadHash(request.binding),requestHash=payloadHash({actor,bindingHash,body}),path='/computer/'+action;
 const admit=async(transaction:Sql):Promise<Decision>=>{
  await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${requestHash},0))`;signal?.throwIfAborted();
  const policy=await hostPolicy(transaction);
  if(policy.mode==='automatic'&&(action==='provision'||action==='start')){
   await appendEvent(transaction,{type:'computer.automatic_authorized',payload:{actor,action,policy_revision:policy.revision}});
   return {kind:'automatic',revision:policy.revision};
  }
  const [approved]=await transaction`UPDATE agent_host_approvals SET consumed_at=now() WHERE id=(SELECT id FROM agent_host_approvals WHERE execution_kind='computer-retry' AND actor=${transaction.json(actor)} AND binding_hash=${bindingHash} AND request_hash=${requestHash} AND state='approved' AND consumed_at IS NULL AND expires_at>now() AND policy_revision=${policy.revision} ORDER BY created_at DESC LIMIT 1 FOR UPDATE) RETURNING id`;
  if(approved){await appendEvent(transaction,{type:'computer.approval_consumed',payload:{id:approved.id,actor,action}});return {kind:'once',id:String(approved.id),revision:policy.revision};}
  const [existing]=await transaction`SELECT id,state FROM agent_host_approvals WHERE execution_kind='computer-retry' AND actor=${transaction.json(actor)} AND binding_hash=${bindingHash} AND request_hash=${requestHash} AND state IN ('pending','denied') AND expires_at>now() AND policy_revision=${policy.revision} ORDER BY created_at DESC LIMIT 1`;
  if(existing)return {kind:existing.state==='denied'?'denied':'pending',id:String(existing.id)};
  const id=randomUUID();await transaction`INSERT INTO agent_host_approvals(id,actor,method,path,body,execution_kind,binding_hash,request_hash,policy_revision) VALUES(${id},${transaction.json(actor)},'COMPUTER',${path},${transaction.json(body)},'computer-retry',${bindingHash},${requestHash},${policy.revision})`;
  await appendEvent(transaction,{type:'computer.approval_requested',payload:{id,actor,action}});return {kind:'pending',id};
 };
 const decision=await sql.begin(transaction=>admit(transaction as unknown as Sql)) as Decision;
 signal?.throwIfAborted();
 if(!('revision' in decision))throw new AppError(decision.kind==='denied'?'computer_owner_approval_denied':'computer_owner_approval_required',decision.kind==='denied'?'소유자가 이 컴퓨터 요청을 거절했습니다. 자동 재시도하지 마세요.':'소유자의 우측 상단 컴퓨터 승인이 필요합니다. 승인 후 정확히 같은 요청을 명시적으로 다시 보내야 실행됩니다. 아직 실행되지 않았습니다.',409,false,{approvalId:decision.id});
 return {assertCurrent:async()=>{
  signal?.throwIfAborted();
  const policy=await hostPolicy(sql);if(policy.revision!==decision.revision)throw new AppError('computer_approval_stale','Computer approval mode changed; request fresh owner approval',409);
  if(decision.kind==='automatic'){if(policy.mode!=='automatic')throw new AppError('computer_approval_stale','Computer automatic mode ended; request owner approval',409);return;}
  const rows=await sql`SELECT id FROM agent_host_approvals WHERE id=${decision.id} AND execution_kind='computer-retry' AND actor=${sql.json(actor)} AND binding_hash=${bindingHash} AND request_hash=${requestHash} AND state='approved' AND consumed_at IS NOT NULL AND expires_at>now() AND policy_revision=${decision.revision}`;
  if(!rows.length)throw new AppError('computer_approval_stale','Computer approval expired or was revoked',409);
 }};
}
/** Source revocation cannot leave an approval usable if the same actor is granted again. */
export async function revokeComputerActorApprovals(sql:Sql,actor:ComputerApprovalRequest['actor']):Promise<void>{
 const revoke=async(transaction:Sql)=>{
  const parsed=ShellActor.parse(actor);
  await transaction`UPDATE agent_host_approvals SET state='expired',resolved_at=COALESCE(resolved_at,now()) WHERE execution_kind='computer-retry' AND actor=${transaction.json(parsed)} AND state IN ('pending','approved')`;
  await transaction`UPDATE agent_host_scopes SET revoked_at=now() WHERE actor=${transaction.json(parsed)} AND method='COMPUTER' AND revoked_at IS NULL`;
  await appendEvent(transaction,{type:'computer.approvals_revoked',payload:{actor:parsed}});
 };
 if('savepoint' in sql)await revoke(sql);else await sql.begin(transaction=>revoke(transaction as unknown as Sql));
}
export interface ComputerApprovalWait {approvalId:string;actor:ComputerApprovalRequest['actor'];binding:string;assertCurrent():Promise<void>}
/** Pi holds its original tool call, without holding provisioning/native/DB locks. External callers never use this wait. */
export async function waitForComputerApproval(sql:Sql,request:ComputerApprovalWait,signal?:AbortSignal,timeoutMs=120_000):Promise<void>{
 if('savepoint' in sql)throw new Error('Computer approval waits require pool SQL, not a transaction');
 const id=z.uuid().parse(request.approvalId),actor=ShellActor.parse(request.actor);
 if(actor.kind==='owner'||!request.binding.startsWith('pi:')||!Number.isFinite(timeoutMs)||timeoutMs<=0)throw new AppError('forbidden','Only a bounded authenticated Pi run may wait for computer approval',403);
 const bindingHash=payloadHash(request.binding),deadline=Date.now()+Math.min(timeoutMs,15*60_000);
 try{
  for(;;){
   signal?.throwIfAborted();await request.assertCurrent();signal?.throwIfAborted();
   const policy=await hostPolicy(sql),[approval]=await sql`SELECT state,expires_at,policy_revision,consumed_at FROM agent_host_approvals WHERE id=${id} AND execution_kind='computer-retry' AND actor=${sql.json(actor)} AND binding_hash=${bindingHash}`;
   if(!approval||new Date(approval.expires_at).getTime()<=Date.now()||approval.policy_revision!==policy.revision||!['pending','approved','denied'].includes(approval.state)||approval.consumed_at)throw new AppError('computer_approval_stale','Waiting computer approval expired, changed or was revoked',409,false,{approvalId:id});
   if(approval.state==='denied')throw new AppError('computer_owner_approval_denied','소유자가 컴퓨터 요청을 거절했습니다.',409,false,{approvalId:id});
   if(approval.state==='approved'){await request.assertCurrent();signal?.throwIfAborted();return;}
   if(Date.now()>=deadline)throw new AppError('computer_approval_timeout','소유자 컴퓨터 승인 대기 시간이 끝났습니다. 실행되지 않았습니다.',409,false,{approvalId:id});
   await delay(Math.min(250,deadline-Date.now()),undefined,{signal});
  }
 }catch(error){
  await sql`UPDATE agent_host_approvals SET state='expired',resolved_at=COALESCE(resolved_at,now()) WHERE id=${id} AND execution_kind='computer-retry' AND actor=${sql.json(actor)} AND binding_hash=${bindingHash} AND state IN ('pending','approved') AND consumed_at IS NULL`;
  throw error;
 }
}
