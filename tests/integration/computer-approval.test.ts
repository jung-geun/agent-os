import {test} from 'vitest';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {AppError} from '@agent-os/contracts';
import {payloadHash} from '@agent-os/contracts/security';
import {z} from 'zod';
import {createAuth} from '../../apps/control/src/auth.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {ShellService,registerShellRoutes} from '../../apps/control/src/shell.ts';
import {authorizeComputerOperation,revokeComputerActorApprovals,waitForComputerApproval,type ComputerApprovalReceipt} from '../../apps/control/src/computer-approval.ts';
import {integrationFixture} from './fixtures.ts';

test('computer permission is a real owner decision, exact source-bound retry, single consumption and revocable receipt',async()=>{
 const f=await integrationFixture(),app=Fastify();try{
  const password='fixture-'+randomUUID();await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db)),shell=new ShellService(f.db);principals.install(app);registerShellRoutes(app,{shell,auth,origin:f.config.origin});app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});throw error;});
  const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));assert.equal(login.status,200);
  const base={cookie:login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),host:new URL(f.config.origin).host,origin:f.config.origin},session=await app.inject({url:'/api/shell/session',headers:base}),owner={...base,'x-agent-os-csrf':session.json().csrfToken};
  const actor={kind:'main' as const,id:randomUUID()},request={actor,binding:'controlled-private-transport-binding',action:'start' as const,input:{id:randomUUID(),leaseId:randomUUID(),controllerEpoch:1}};
  await assert.rejects(()=>authorizeComputerOperation(f.db.sql,{...request,binding:''}),{code:'forbidden'});
  const first=await authorizeComputerOperation(f.db.sql,request).catch(error=>error);assert.ok(first instanceof AppError);assert.equal(first.code,'computer_owner_approval_required');const {approvalId:id}=z.object({approvalId:z.uuid()}).parse(first.details);
  const repeated=await authorizeComputerOperation(f.db.sql,request).catch(error=>error);assert.deepEqual(repeated.details,{approvalId:id});
  const [row]=await f.db.sql`SELECT body,binding_hash,request_hash FROM agent_host_approvals WHERE id=${id}`;assert.equal(JSON.stringify(row!.body).includes(request.binding),false);assert.match(row!.binding_hash,/^[a-f0-9]{64}$/);
  const agentCredential=await principals.mint({actor,purpose:'tools'});assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:{authorization:'Bearer '+agentCredential.token},payload:{decision:'approve'}})).statusCode,403);
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:base,payload:{decision:'approve'}})).statusCode,403);
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:owner,payload:{decision:'scope'}})).statusCode,403);
  const approved=await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:owner,payload:{decision:'approve'}});assert.equal(approved.statusCode,200);assert.equal(approved.json().execution,'awaiting_agent_retry');
  const concurrent=await Promise.allSettled([authorizeComputerOperation(f.db.sql,request),authorizeComputerOperation(f.db.sql,request)]);assert.equal(concurrent.filter(item=>item.status==='fulfilled').length,1);
  const granted=concurrent.find(item=>item.status==='fulfilled');assert.ok(granted&&granted.status==='fulfilled');const receipt:ComputerApprovalReceipt=granted.value;await receipt.assertCurrent();
  assert.equal((await app.inject({method:'PUT',url:'/api/host/approval-policy',headers:owner,payload:{mode:'automatic',revision:1}})).statusCode,200);await assert.rejects(()=>receipt.assertCurrent(),{code:'computer_approval_stale'});
  const automatic=await authorizeComputerOperation(f.db.sql,request);await automatic.assertCurrent();
  const provision={...request,action:'provision' as const,input:{runtime:'vz',name:'controlled clone'}};await(await authorizeComputerOperation(f.db.sql,provision)).assertCurrent();
  // The one-time base setup started through provision follows the same automatic-mode decision.
  const baseSetup={...request,action:'provision' as const,input:{runtime:'vz',baseSetup:true}},setupReceipt=await authorizeComputerOperation(f.db.sql,baseSetup);await setupReceipt.assertCurrent();
  await assert.rejects(()=>authorizeComputerOperation(f.db.sql,{...request,action:'stop'}),{code:'computer_owner_approval_required'});
  const [autoRows]=await f.db.sql`SELECT count(*)::int AS count FROM agent_host_approvals WHERE request_hash=${payloadHash({actor,bindingHash:payloadHash(request.binding),body:{action:request.action,input:request.input}})} AND policy_revision=2`;assert.equal(autoRows!.count,0);
  assert.equal((await app.inject({method:'PUT',url:'/api/host/approval-policy',headers:owner,payload:{mode:'security',revision:2}})).statusCode,200);await assert.rejects(()=>automatic.assertCurrent(),{code:'computer_approval_stale'});await assert.rejects(()=>setupReceipt.assertCurrent(),{code:'computer_approval_stale'});
  await assert.rejects(()=>authorizeComputerOperation(f.db.sql,baseSetup),{code:'computer_owner_approval_required'});
  const pending=await authorizeComputerOperation(f.db.sql,request).catch(error=>error),nextId=pending.details.approvalId;
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+nextId,headers:owner,payload:{decision:'scope'}})).statusCode,403);
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+nextId,headers:owner,payload:{decision:'approve'}})).statusCode,200);
  const startReceipt=await authorizeComputerOperation(f.db.sql,request);await startReceipt.assertCurrent();
  const wrongSource=await authorizeComputerOperation(f.db.sql,{...request,binding:'different-source'}).catch(error=>error);assert.equal(wrongSource.code,'computer_owner_approval_required');
  const changedInput=await authorizeComputerOperation(f.db.sql,{...request,input:{...request.input,controllerEpoch:2}}).catch(error=>error);assert.equal(changedInput.code,'computer_owner_approval_required');
  const provisionPending=await authorizeComputerOperation(f.db.sql,provision).catch(error=>error),provisionId=provisionPending.details.approvalId;
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+provisionId,headers:owner,payload:{decision:'deny'}})).statusCode,200);await assert.rejects(()=>authorizeComputerOperation(f.db.sql,provision),{code:'computer_owner_approval_denied'});
  await revokeComputerActorApprovals(f.db.sql,actor);await assert.rejects(()=>startReceipt.assertCurrent(),{code:'computer_approval_stale'});
  const regranted=await authorizeComputerOperation(f.db.sql,request).catch(error=>error);assert.equal(regranted.code,'computer_owner_approval_required');assert.notEqual(regranted.details.approvalId,nextId);
  const abort=new AbortController();abort.abort();await assert.rejects(()=>authorizeComputerOperation(f.db.sql,request,abort.signal));
 }finally{await app.close();await f.close();}
});

test('Pi approval wait is source-bound, bounded and cancellable without locks or native effects',async()=>{
 const f=await integrationFixture();try{
  const actor={kind:'subagent' as const,id:randomUUID()},binding='pi:'+randomUUID()+':1',request={actor,binding,action:'provision' as const,input:{runtime:'container',name:'waiting clone'}};
  const pending=await authorizeComputerOperation(f.db.sql,request).catch(error=>error),{approvalId}=z.object({approvalId:z.uuid()}).parse(pending.details);
  let probes=0;const wait=waitForComputerApproval(f.db.sql,{approvalId,actor,binding,assertCurrent:async()=>{probes++;}},undefined,10000);
  // Controlled owner decision; the preceding test exercises the real authenticated resolver.
  await f.db.sql`UPDATE agent_host_approvals SET state='approved',resolved_at=now(),resolved_by=${f.owner.id} WHERE id=${approvalId}`;
  await wait;assert.ok(probes>=2);await(await authorizeComputerOperation(f.db.sql,request)).assertCurrent();
  await assert.rejects(()=>f.db.tx(sql=>authorizeComputerOperation(sql,request)),/require pool SQL/);

  const cancelledRequest={...request,input:{...request.input,name:'cancelled'}},cancelled=await authorizeComputerOperation(f.db.sql,cancelledRequest).catch(error=>error),cancelId=z.object({approvalId:z.uuid()}).parse(cancelled.details).approvalId,abort=new AbortController();abort.abort();
  await assert.rejects(()=>waitForComputerApproval(f.db.sql,{approvalId:cancelId,actor,binding,assertCurrent:async()=>{}},abort.signal));
  assert.equal((await f.db.sql`SELECT state FROM agent_host_approvals WHERE id=${cancelId}`)[0]!.state,'expired');

  const timeoutRequest={...request,input:{...request.input,name:'timeout'}},timeout=await authorizeComputerOperation(f.db.sql,timeoutRequest).catch(error=>error),timeoutId=z.object({approvalId:z.uuid()}).parse(timeout.details).approvalId;
  await assert.rejects(()=>waitForComputerApproval(f.db.sql,{approvalId:timeoutId,actor,binding,assertCurrent:async()=>{}},undefined,1),{code:'computer_approval_timeout'});
  assert.equal((await f.db.sql`SELECT state FROM agent_host_approvals WHERE id=${timeoutId}`)[0]!.state,'expired');

  const revokedRequest={...request,input:{...request.input,name:'revoked'}},revoked=await authorizeComputerOperation(f.db.sql,revokedRequest).catch(error=>error),revokedId=z.object({approvalId:z.uuid()}).parse(revoked.details).approvalId;
  await assert.rejects(()=>waitForComputerApproval(f.db.sql,{approvalId:revokedId,actor,binding:'pi:wrong-source',assertCurrent:async()=>{}}),{code:'computer_approval_stale'});
  assert.equal((await f.db.sql`SELECT state FROM agent_host_approvals WHERE id=${revokedId}`)[0]!.state,'pending');
  await assert.rejects(()=>waitForComputerApproval(f.db.sql,{approvalId:revokedId,actor,binding,assertCurrent:async()=>{throw new AppError('forbidden','source revoked',403);}}),{code:'forbidden'});
  assert.equal((await f.db.sql`SELECT state FROM agent_host_approvals WHERE id=${revokedId}`)[0]!.state,'expired');
 }finally{await f.close();}
});
