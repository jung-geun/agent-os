import {describe,it,expect,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {AppError,type VzLease,type VzSandboxStatus,type VzSandboxList,type VzBaseSetup,type VzProvisionResult,VzAgentAction} from '@agent-os/contracts';
import type {Sql} from '@agent-os/db';
import {VzSandboxService,type VzSandboxAccess} from '../../apps/control/src/vz-sandbox-service.ts';
import {parseMacosVmInput} from '../../packages/openclaw-agentos-control/macos-vm.ts';
import {vmToolSchemas,vmToolDescriptors} from '../../packages/runner/src/vm-tools.ts';
import {controlFailure} from '../../packages/openclaw-agentos-control/control-error.ts';
import {authorizeComputerOperation} from '../../apps/control/src/computer-approval.ts';
vi.mock('../../apps/control/src/computer-approval.ts',()=>({authorizeComputerOperation:vi.fn(async()=>({assertCurrent:async()=>{}})),revokeComputerActorApprovals:vi.fn(async()=>{}),waitForComputerApproval:vi.fn(async()=>{})}));

// Controlled native/source/approval seams: exercise strict dispatch and provision
// serialization/receipts/grants, not real mode decisions, VM boot or guest SSH.
function fixture(){
 const actor={kind:'main' as const,id:'external:'+randomUUID()},baseId=randomUUID();
 let reservation:{sandbox_id:string;ready:boolean}|undefined,sandbox:VzSandboxStatus|undefined,leases:VzLease[]=[];
 const sql=Object.assign(async(parts:TemplateStringsArray,...args:unknown[])=>{
  const text=parts.join('?');
  if(text.startsWith('SELECT sandbox_id,ready FROM computer_provisions'))return reservation?[reservation]:[];
  if(text.startsWith('INSERT INTO computer_provisions')){reservation={sandbox_id:String(args[2]),ready:false};return [];}
  if(text.startsWith('UPDATE computer_provisions')){if(reservation)reservation.ready=true;return [];}
  throw new Error('Unexpected controlled provision SQL: '+text);
 },{json:(value:unknown)=>value}) as unknown as Sql;
 const service=new VzSandboxService('/controlled/provision',undefined,sql);
 const source=vi.fn(async()=>{});
 // Test-only authority seam; production source checks remain in both adapters.
 Object.assign(service,{source});
 const image={id:baseId,name:'Prepared controlled base',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:40*1024**3,createdAt:new Date().toISOString()};
 const listing:VzSandboxList={platform:'macos',runtimeKind:'vz',items:[],base:{state:'ready',image,setup:null,setupSupported:true,blocker:null},capacity:{hostSupported:true,runtimeAvailable:true,pressureLevel:1,freeMemoryBytes:16*1024**3,freeDiskBytes:100*1024**3,requestedMemoryBytes:4*1024**3,requiredMemoryBytes:5*1024**3,activeSlots:0,maxSlots:2,admitted:true}};
 const now=new Date().toISOString(),setup:VzBaseSetup={id:randomUUID(),phase:'downloading',requestedBy:'agent',progress:0,buildVersion:'26B123',screen:false,error:null,startedAt:now,updatedAt:now};
 const begin=vi.spyOn(service,'beginBaseSetup').mockImplementation(async()=>setup);
 vi.spyOn(service,'list').mockImplementation(async()=>listing);
 vi.spyOn(service,'get').mockImplementation(async(id)=>{if(!sandbox||sandbox.id!==id)throw new AppError('not_found','Controlled guest absent',404);return sandbox;});
 const create=vi.spyOn(service,'create').mockImplementation(async spec=>sandbox={...spec,baseImage:baseId,state:'stopped',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:40*1024**3,ipAddress:null,sshPort:null,startedAt:null,error:null});
 const approve=vi.spyOn(service,'approveLease').mockImplementation(async(id,input)=>{const lease:VzLease={id:randomUUID(),sandboxId:id,actor:input.actor,permissions:input.permissions,expiresAt:null,revokedAt:null};leases.push(lease);return lease;});
 vi.spyOn(service,'leases').mockImplementation(async()=>leases);
 vi.spyOn(service,'approvedLeases').mockImplementation(async()=>({items:sandbox?[{sandbox,leases:leases.filter(item=>!item.revokedAt)}]:[]}));
 const revoke=vi.spyOn(service,'revokeLease').mockImplementation(async(_id,id)=>{leases=leases.map(item=>item.id===id?{...item,revokedAt:new Date().toISOString()}:item);});
 const access:VzSandboxAccess={kind:'agent',actor,approvalBinding:'controlled-source-binding',assertCurrent:async()=>{}};
 const provision=()=>service.agentAction({action:'provision'},access) as Promise<Extract<VzProvisionResult,{status:'ready'}>>;
 const absent=()=>{listing.base={state:'absent',image:null,setup:null,setupSupported:true,blocker:null};};
 return {service,listing,setup,begin,create,approve,revoke,source,provision,absent,access,get reservation(){return reservation;},get leases(){return leases;},remove(){sandbox=undefined;leases=[];},pending(){if(reservation)reservation.ready=false;},restrict(){leases=leases.map(item=>({...item,permissions:['screenshot']}));}};
}

describe('Actor-bound on-demand computers (controlled native seams)',()=>{
 it('converges concurrent tool calls to one stopped computer and source-bound lease',async()=>{
  const f=fixture(),[one,two]=await Promise.all([f.provision(),f.provision()]);
  expect(f.create).toHaveBeenCalledTimes(1);expect(f.approve).toHaveBeenCalledTimes(1);expect(one).toEqual(two);
  expect(one.status).toBe('ready');expect(one.sandbox.state).toBe('stopped');expect(one.sandbox.baseImage).toBe(f.listing.base.image!.id);expect(one.lease).toMatchObject({actor:f.access.kind==='agent'?f.access.actor:undefined,permissions:['exec','screenshot','input'],expiresAt:null});
 });
 it('never silently regrants a revoked assignment, including an interrupted ready receipt',async()=>{
  const f=fixture(),first=await f.provision();await f.service.revokeLease(first.sandbox.id,first.lease.id);f.pending();
  await expect(f.provision()).rejects.toMatchObject({code:'forbidden'});expect(f.approve).toHaveBeenCalledTimes(1);expect(f.create).toHaveBeenCalledTimes(1);
 });
 it('does not widen a restricted assignment',async()=>{
  const f=fixture();await f.provision();f.restrict();await expect(f.provision()).rejects.toMatchObject({code:'forbidden'});expect(f.approve).toHaveBeenCalledTimes(1);
 });
 it('revokes a newly issued lease when the source is revoked before the final probe',async()=>{
  const f=fixture(),original=f.approve.getMockImplementation()!;
  f.approve.mockImplementation(async(...args)=>{const lease=await original(...args);f.source.mockRejectedValue(new AppError('forbidden','Source revoked',403));return lease;});
  await expect(f.provision()).rejects.toMatchObject({code:'forbidden'});expect(f.revoke).toHaveBeenCalledTimes(1);expect(f.leases[0]!.revokedAt).not.toBeNull();
 });
 it('uses a new identity after confirmed owner removal',async()=>{
  const f=fixture(),first=await f.provision();f.remove();const next=await f.provision();expect(next.sandbox.id).not.toBe(first.sandbox.id);expect(f.create).toHaveBeenCalledTimes(2);
 });
 it('reports a missing base structurally and starts the approved one-time setup without allocating',async()=>{
  const f=fixture();f.absent();vi.mocked(authorizeComputerOperation).mockClear();
  const result=await f.provision() as unknown as VzProvisionResult;
  expect(result).toMatchObject({status:'needs_base_setup',base:{state:'preparing',setup:{id:f.setup.id,screen:false}}});
  expect(vi.mocked(authorizeComputerOperation)).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({action:'provision',input:{runtime:'vz',baseSetup:true}}),undefined);
  expect(f.begin).toHaveBeenCalledTimes(1);expect(f.begin.mock.calls[0]![0]).toBe('agent');expect(f.create).not.toHaveBeenCalled();expect(f.approve).not.toHaveBeenCalled();expect(f.reservation).toBeUndefined();
 });
 it('reports in-progress setup and exact blockers without approval, setup or allocation',async()=>{
  const preparing=fixture();preparing.listing.base={state:'preparing',image:null,setup:{...preparing.setup,phase:'attesting',screen:true},setupSupported:true,blocker:null};vi.mocked(authorizeComputerOperation).mockClear();
  expect(await preparing.provision()).toMatchObject({status:'needs_base_setup',base:{state:'preparing',setup:{phase:'attesting',screen:false}}});
  const blocked=fixture();blocked.listing.base={state:'absent',image:null,setup:null,setupSupported:true,blocker:'Insufficient disk space on the VM destination filesystem.'};
  const result=await blocked.provision() as unknown as Extract<VzProvisionResult,{status:'needs_base_setup'}>;
  expect(result.status).toBe('needs_base_setup');expect(result.message).toContain('Insufficient disk space on the VM destination filesystem');
  const linux=fixture();linux.listing.base={state:'absent',image:null,setup:null,setupSupported:false,blocker:'No Linux image'};
  expect(await linux.provision()).toMatchObject({status:'needs_base_setup',base:{setupSupported:false}});
  expect(vi.mocked(authorizeComputerOperation)).not.toHaveBeenCalled();
  for(const f of [preparing,blocked,linux]){expect(f.begin).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled();}
 });
 it('returns the exact setup preflight refusal as a structured result, never a computer',async()=>{
  const f=fixture();f.absent();f.begin.mockRejectedValueOnce(new AppError('capacity_exceeded','Insufficient disk space on the VM destination filesystem: 70.0 GiB free required, 12.3 GiB available.',503));
  expect(await f.provision()).toMatchObject({status:'needs_base_setup',base:{state:'absent',blocker:expect.stringContaining('12.3 GiB available')}});expect(f.create).not.toHaveBeenCalled();
 });
 it('requires the operation-mode decision before starting base setup',async()=>{
  const f=fixture(),approvalId=randomUUID();f.absent();
  vi.mocked(authorizeComputerOperation).mockRejectedValueOnce(new AppError('computer_owner_approval_required','Controlled pending decision',409,false,{approvalId}));
  await expect(f.provision()).rejects.toMatchObject({code:'computer_owner_approval_required',details:{approvalId}});expect(f.begin).not.toHaveBeenCalled();
 });
 it('still refuses real capacity before cloning from a ready base',async()=>{
  const blocked=fixture();blocked.listing.capacity.admitted=false;blocked.listing.capacity.reason='Controlled low memory';await expect(blocked.provision()).rejects.toMatchObject({code:'capacity_exceeded'});expect(blocked.create).not.toHaveBeenCalled();
 });
 it('rejects revoked sources before discovery or allocation',async()=>{
  const f=fixture();f.source.mockRejectedValue(new AppError('forbidden','No source grant',403));await expect(f.provision()).rejects.toMatchObject({code:'forbidden'});expect(f.service.list).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled();
 });
 it('aligns external and Pi provisioning schemas without actor/path/lease overrides',()=>{
  const value={action:'provision',name:'  Research  '};expect(parseMacosVmInput(value)).toEqual(VzAgentAction.parse(value));
  expect(vmToolSchemas.vm_provision.parse({name:'Research'})).toEqual({name:'Research'});expect(vmToolDescriptors.find(item=>item.id==='vm_provision')?.requiredPermissions).toEqual(['vm:use']);
  for(const input of [{action:'provision',actor:{kind:'main',id:'other'}},{action:'provision',id:randomUUID()},{action:'provision',leaseId:randomUUID()},{action:'provision',bundlePath:'/host'},{action:'provision',goldenImage:randomUUID()},{action:'provision',name:'   '}]){expect(()=>parseMacosVmInput(input)).toThrow();expect(VzAgentAction.safeParse(input).success).toBe(false);}
 });
 it('returns capacity guidance without reflecting raw server errors',()=>{
  const failure=controlFailure(503,{error:{code:'capacity_exceeded',message:'untrusted raw private path',retryable:false}},{tool:'agent_os_macos_vm',input:{action:'provision'}});
  expect(failure.error.message).toContain('capacity');expect(failure.error.message).not.toContain('untrusted raw private path');
 });
 it('requests exact owner approval before allocating and preserves its structured ID',async()=>{
  const f=fixture(),approvalId=randomUUID();
  vi.mocked(authorizeComputerOperation).mockRejectedValueOnce(new AppError('computer_owner_approval_required','Controlled pending decision',409,false,{approvalId}));
  await expect(f.provision()).rejects.toMatchObject({code:'computer_owner_approval_required',details:{approvalId}});
  expect(f.create).not.toHaveBeenCalled();expect(f.approve).not.toHaveBeenCalled();
  const failure=controlFailure(409,{error:{code:'computer_owner_approval_required',retryable:false,details:{approvalId,private:'never reflect'}}},{tool:'agent_os_macos_vm',input:{action:'provision'}});
  expect(failure).toMatchObject({outcome:'rejected',error:{approvalId}});expect(failure.error.message).toContain('exact same arguments');expect(JSON.stringify(failure)).not.toContain('never reflect');
 });
 it('does not issue a guest lease if the policy receipt becomes stale during creation',async()=>{
  const f=fixture(),assertCurrent=vi.fn(async()=>{}),create=f.create.getMockImplementation()!;
  vi.mocked(authorizeComputerOperation).mockResolvedValueOnce({assertCurrent});
  f.create.mockImplementation(async(...args)=>{const sandbox=await create(...args);assertCurrent.mockRejectedValue(new AppError('computer_approval_stale','Controlled policy revision changed',409));return sandbox;});
  await expect(f.provision()).rejects.toMatchObject({code:'computer_approval_stale'});
  expect(f.create).toHaveBeenCalledTimes(1);expect(f.approve).not.toHaveBeenCalled();
 });
});
