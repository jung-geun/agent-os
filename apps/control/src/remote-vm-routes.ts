import {exportResources,importResources} from './cloud-resource-transfer.ts';
import {resourceView} from './cloud-resource-monitor.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import type {RemoteVmService} from './remote-vm.ts';

/**
 * Agent route policy rows for every remote VM route: all owner only. agent-route-policy.ts should list these
 * (its onRoute check rejects unclassified routes at startup).
 */
export const remoteVmRoutePolicies=[
 ['GET','/api/cloud-resources','deny'],
 ['GET','/api/cloud-resources/export','deny'],
 ['POST','/api/cloud-resources/import','deny'],
 ['DELETE','/api/cloud-resources/:id','deny'],
 ['GET','/api/remote-vm/accounts','deny'],
 ['POST','/api/remote-vm/accounts','deny'],
 ['PATCH','/api/remote-vm/accounts/:id','deny'],
 ['DELETE','/api/remote-vm/accounts/:id','deny'],
 ['POST','/api/remote-vm/accounts/:id/test','deny'],
 ['POST','/api/remote-vm/accounts/:id/credential','deny'],
 ['GET','/api/remote-vm/accounts/:id/vms','deny'],
 ['GET','/api/remote-vm/accounts/:id/options','deny'],
 ['GET','/api/remote-vm/accounts/:id/topology','deny'],
 ['POST','/api/remote-vm/accounts/:id/vms','deny'],
 ['POST','/api/remote-vm/accounts/:id/vms/:vmId/power','deny'],
 ['DELETE','/api/remote-vm/accounts/:id/vms/:vmId','deny'],
 ['GET','/api/remote-vm/accounts/:id/vms/:vmId/host-keys','deny'],
 ['POST','/api/remote-vm/accounts/:id/vms/:vmId/install-key','deny'],
 ['POST','/api/remote-vm/accounts/:id/vms/:vmId/connect','deny'],
 ['POST','/api/remote-vm/accounts/:id/vms/:vmId/floating-ip','deny'],
 ['POST','/api/remote-vm/accounts/:id/vms/:vmId/ssh-access','deny'],
 ['GET','/api/remote-vm/public-ip','deny'],
] as const;

/**
 * Owner-only routes (session + CSRF for changes); agent credentials and delegated principals are refused. Bodies are never logged.
 * PATCH /api/remote-vm/accounts/:id also carries agentManage (agent VM management switch and limits): owner only like every route here.
 * The hourly cleanup of old agent VMs (RemoteVmService.startAutoDelete) runs while the app is up (autoDelete:false turns it off).
 */
export function registerRemoteVmRoutes(app:FastifyInstance,{remoteVms,auth,autoDelete=true}:{remoteVms:RemoteVmService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;autoDelete?:boolean}){
 if(autoDelete&&typeof remoteVms.startAutoDelete==='function'){app.addHook('onReady',async()=>{remoteVms.startAutoDelete();});app.addHook('onClose',async()=>{remoteVms.stopAutoDelete();});}
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('agent_forbidden_account_scope','원격 VM 관리는 실제 소유자만 사용할 수 있습니다',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw new AppError('forbidden','위임된 주체는 원격 VM을 보거나 바꿀 수 없습니다',403);
  return principal;
 };
 const id=(request:FastifyRequest)=>z.object({id:z.uuid()}).parse(request.params).id;
 const vm=(request:FastifyRequest)=>z.object({id:z.uuid(),vmId:z.string().min(1).max(200)}).parse(request.params);
 app.addHook('onRequest',async(request,reply)=>{if(/^\/api\/(?:remote-vm\/|cloud-resources(?:[/?]|$))/.test(request.url))reply.header('cache-control','no-store');});
 // logLevel silent: request bodies carry cloud secrets; Fastify never logs bodies, this also keeps URLs of these calls out of the log.
 const quiet={logLevel:'silent' as const,bodyLimit:64*1024};
 app.get('/api/cloud-resources/export',quiet,async(request,reply)=>{await owner(request);reply.header('cache-control','no-store').header('content-disposition','attachment; filename=cloud-resources.json');return exportResources(remoteVms.ledger);});
 app.post('/api/cloud-resources/import',{...quiet,bodyLimit:4*1024*1024},async request=>{await owner(request,true);await remoteVms.checkLedgerInput(request.body);return importResources(remoteVms.ledger,request.body);});
 app.delete('/api/cloud-resources/:id',quiet,async request=>remoteVms.deleteLedgerVm(await owner(request,true),id(request),request.body));
 app.get('/api/cloud-resources',quiet,async request=>{await owner(request);return (await remoteVms.ledger.list()).map(r=>resourceView(r));});
 app.get('/api/remote-vm/accounts',quiet,async request=>remoteVms.accounts(await owner(request)));
 app.post('/api/remote-vm/accounts',quiet,async request=>remoteVms.addAccount(await owner(request,true),request.body));
 app.patch('/api/remote-vm/accounts/:id',quiet,async request=>remoteVms.updateAccount(await owner(request,true),id(request),request.body));
 app.delete('/api/remote-vm/accounts/:id',quiet,async request=>remoteVms.removeAccount(await owner(request,true),id(request),request.body));
 app.post('/api/remote-vm/accounts/:id/test',quiet,async request=>remoteVms.testAccount(await owner(request,true),id(request)));
 app.post('/api/remote-vm/accounts/:id/credential',quiet,async request=>remoteVms.issueCredential(await owner(request,true),id(request),request.body));
 app.get('/api/remote-vm/accounts/:id/vms',quiet,async request=>remoteVms.listVms(await owner(request),id(request)));
 app.get('/api/remote-vm/accounts/:id/options',quiet,async request=>remoteVms.createOptions(await owner(request),id(request)));
 app.get('/api/remote-vm/accounts/:id/topology',quiet,async request=>remoteVms.topology(await owner(request),id(request)));
 app.post('/api/remote-vm/accounts/:id/vms',quiet,async request=>remoteVms.createVm(await owner(request,true),id(request),request.body));
 app.post('/api/remote-vm/accounts/:id/vms/:vmId/power',quiet,async request=>{const principal=await owner(request,true),params=vm(request);return remoteVms.power(principal,params.id,params.vmId,request.body);});
 app.delete('/api/remote-vm/accounts/:id/vms/:vmId',quiet,async request=>{const principal=await owner(request,true),params=vm(request);return remoteVms.deleteVm(principal,params.id,params.vmId,request.body);});
 app.get('/api/remote-vm/accounts/:id/vms/:vmId/host-keys',quiet,async request=>{const principal=await owner(request),params=vm(request);return remoteVms.hostKeys(principal,params.id,params.vmId);});
 app.post('/api/remote-vm/accounts/:id/vms/:vmId/install-key',quiet,async request=>{const principal=await owner(request,true),params=vm(request);return remoteVms.installKey(principal,params.id,params.vmId,request.body);});
 app.post('/api/remote-vm/accounts/:id/vms/:vmId/connect',quiet,async request=>{const principal=await owner(request,true),params=vm(request);return remoteVms.connect(principal,params.id,params.vmId,request.body);});
 app.post('/api/remote-vm/accounts/:id/vms/:vmId/floating-ip',quiet,async request=>{const principal=await owner(request,true),params=vm(request);return remoteVms.floatingIp(principal,params.id,params.vmId,request.body);});
 app.post('/api/remote-vm/accounts/:id/vms/:vmId/ssh-access',quiet,async request=>{const principal=await owner(request,true),params=vm(request);return remoteVms.sshAccess(principal,params.id,params.vmId,request.body);});
 app.get('/api/remote-vm/public-ip',quiet,async request=>remoteVms.publicIp(await owner(request),request.ip));
}
