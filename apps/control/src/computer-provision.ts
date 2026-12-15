import {randomUUID} from 'node:crypto';
import {AppError, type VzAgentAction, type VzBaseStatus, type VzProvisionResult, type VzSandboxStatus} from '@agent-os/contracts';
import type {Sql} from '@agent-os/db';
import type {ComputerService} from './computer-service.ts';
import type {VzSandboxAccess} from './vz-sandbox-service.ts';
import {authorizeComputerOperation,type ComputerApprovalReceipt} from './computer-approval.ts';

type Request = Extract<VzAgentAction,{action:'provision'}>;
const pending = (base: VzBaseStatus, message: string): VzProvisionResult => ({status:'needs_base_setup',base,message});
/** Serialized by the caller, separately from native lifecycle serialization. A live
 * vm:use grant authorizes a new isolated guest cloned from the host's default base,
 * never assignment of arbitrary IDs. The durable actor reservation bounds allocation
 * and makes concurrent calls converge. Without a prepared base, nothing is allocated:
 * the result is a structured needs_base_setup report, optionally after starting the
 * one-time base setup under the same owner operation-mode approval as provisioning.
 */
export async function provisionComputer(service: ComputerService, sql: Sql, runtime: 'vz'|'container', request: Request, access: VzSandboxAccess, assertSource: () => Promise<void>, signal?: AbortSignal): Promise<VzProvisionResult> {
  if (access.kind !== 'agent') throw new AppError('forbidden','실제 에이전트의 컴퓨터 권한이 필요합니다.',403);
  let approval: ComputerApprovalReceipt | undefined;
  const current = async () => {await assertSource();await approval?.assertCurrent();signal?.throwIfAborted();};
  await current();
  const actor = access.actor;
  let [reservation] = await sql`SELECT sandbox_id,ready FROM computer_provisions WHERE actor=${sql.json(actor)} AND runtime=${runtime}`;
  let sandbox: VzSandboxStatus | undefined;
  if (reservation) {
    try {sandbox = await service.get(reservation.sandbox_id);}
    catch (error) {if (!(error instanceof AppError && error.code === 'not_found')) throw error;}
    if (sandbox && reservation.ready) {
      const approved = await service.approvedLeases(access),lease = approved.items.find(item => item.sandbox.id === sandbox!.id)?.leases.find(item => item.permissions.includes('exec') && item.permissions.includes('screenshot') && item.permissions.includes('input'));
      if (!lease) throw new AppError('forbidden','이 컴퓨터의 할당이 회수되었거나 제한되었습니다. 자동으로 다시 승인하지 않습니다. 소유자가 할당 또는 원본 vm:use 권한을 확인해야 합니다.',403);
      await current();return {status:'ready',sandbox,lease};
    }
  }
  if (!sandbox) {
    // list() without authority is the owner view; agents only ever receive setup progress.
    const listing = await service.list(), owner = listing.base, base: VzBaseStatus = {...owner,setup:owner.setup && {...owner.setup,screen:false}};
    if (base.state !== 'ready' || !base.image) {
      if (!base.setupSupported) return pending(base,`The host-architecture Linux computer image is not available${base.blocker ? ': ' + base.blocker : ''}. The host operator must build it. Nothing was allocated.`);
      if (base.state === 'preparing') return pending(base,`The default macOS base computer is being prepared (phase ${base.setup?.phase ?? 'unknown'}). Nothing was allocated. VZ setup attests the guest host key over its private provisioning share before sending the one-time SSH bootstrap password, then injects a dedicated SSH key automatically. Call provision again after setup finishes; do not poll in a tight loop.`);
      if (base.blocker) return pending(base,`The default macOS base computer is not prepared and its one-time setup cannot start: ${base.blocker} Nothing was allocated or started.`);
      await current();
      approval = await authorizeComputerOperation(sql,{actor,binding:access.approvalBinding ?? '',action:'provision',input:{runtime,baseSetup:true}},signal);
      await current();
      try {
        const setup = await service.beginBaseSetup('agent',current);
        return pending({...base,state:'preparing',setup:{...setup,screen:false}},`One-time preparation of the default macOS base computer started: the stock macOS from Apple's official restore image plus the AgentOS control bootstrap. VZ setup attests the guest host key over a setup-only share before sending the one-time SSH bootstrap password, then creates and injects a dedicated SSH key and guest-only sudo automatically. Nothing was allocated yet. Call provision again after setup finishes, then install what you need inside the guest yourself.`);
      } catch (error) {
        if (error instanceof AppError && ['capacity_exceeded','conflict','runtime_unavailable'].includes(error.code)) return pending({...base,blocker:error.message},`The default macOS base computer setup did not start: ${error.message} Nothing was allocated or started.`);
        throw error;
      }
    }
    if (!listing.capacity.runtimeAvailable) throw new AppError('runtime_unavailable',listing.capacity.reason ?? '컴퓨터 런타임을 준비하세요.',503);
    if (!listing.capacity.admitted) throw new AppError('capacity_exceeded',listing.capacity.reason ?? '컴퓨터 실행을 위한 실제 호스트 여유가 부족합니다.',503);
    await current();
    approval = await authorizeComputerOperation(sql,{actor,binding:access.approvalBinding ?? '',action:'provision',input:{runtime,name:request.name ?? '에이전트 컴퓨터'}},signal);
    await current();
    // A removed ready guest never reuses its old identity; pending failed clones
    // keep their reservation so retries cannot grow an unbounded orphan collection.
    const id = reservation && !reservation.ready ? String(reservation.sandbox_id) : randomUUID();
    await sql`INSERT INTO computer_provisions(actor,runtime,sandbox_id,ready) VALUES(${sql.json(actor)},${runtime},${id},false) ON CONFLICT(actor,runtime) DO UPDATE SET sandbox_id=EXCLUDED.sandbox_id,ready=false`;
    reservation = {sandbox_id:id,ready:false};
    sandbox = await service.create({id,name:request.name ?? '에이전트 컴퓨터'},current);
  }
  if (sandbox.state === 'error') throw new AppError('runtime_unavailable','컴퓨터 생성 또는 복구가 완료되지 않았습니다. 소유자가 컴퓨터의 실제 오류를 확인하고 불완전한 컴퓨터를 제거해야 합니다.',503);
  await current();
  // An issued lease can outlive a crash before the ready receipt. Historical
  // assignments (including revoked/restricted ones) are never overwritten.
  const historical = (await service.leases(sandbox.id)).filter(item => item.actor.kind === actor.kind && item.actor.id === actor.id);
  if (historical.length) {
    await sql`UPDATE computer_provisions SET ready=true WHERE actor=${sql.json(actor)} AND runtime=${runtime} AND sandbox_id=${sandbox.id}`;
    const lease = historical.find(item => !item.revokedAt && (item.expiresAt === null || Date.parse(item.expiresAt) > Date.now()) && item.permissions.includes('exec') && item.permissions.includes('screenshot') && item.permissions.includes('input'));
    if (!lease) throw new AppError('forbidden','컴퓨터 할당을 자동으로 재승인하지 않습니다. 소유자가 기존 할당을 확인해야 합니다.',403);
    await current();return {status:'ready',sandbox,lease};
  }
  approval ??= await authorizeComputerOperation(sql,{actor,binding:access.approvalBinding ?? '',action:'provision',input:{runtime,name:sandbox.name}},signal);
  await current();
  const lease = await service.approveLease(sandbox.id,{actor,permissions:['exec','screenshot','input'],ttlSeconds:null},current);
  // Mark issued before the final authority probe: cancellation/revocation must
  // not turn an already-issued (possibly revoked) lease into a regrant on retry.
  try {
    await sql`UPDATE computer_provisions SET ready=true WHERE actor=${sql.json(actor)} AND runtime=${runtime} AND sandbox_id=${sandbox.id}`;
    await current();
  }
  catch (error) {await service.revokeLease(sandbox.id,lease.id);throw error;}
  return {status:'ready',sandbox,lease};
}
