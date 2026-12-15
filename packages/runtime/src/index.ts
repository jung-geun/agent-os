import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { create } from '@bufbuild/protobuf';
import { OpenShellClient, errorCode, type SandboxRef as UpstreamRef } from '@nvidia/openshell-sdk';
import { StartSandboxRequestSchema, StopSandboxRequestSchema } from '@nvidia/openshell-sdk/raw';
import { AppError } from '@agent-os/contracts';
import { payloadHash } from '@agent-os/contracts/security';
import type { SandboxRuntime, SandboxRef, SandboxSpec, SandboxStatus, ExecEvent, TerminalTransport, ForwardHandle, PolicyRevision } from '@agent-os/contracts/runtime';
import { parseSandboxPolicy } from './policy.ts';
import { NamedVolumeStore, workVolumeName, libraryVolumeName, dockerCommand } from './volumes.ts';
import { ProviderMediation } from './providers.ts';
import { ProviderName } from './endpoints.ts';
import { forwardSandboxPort, type ForwardTarget } from './forward.ts';
import { gatewaySupport, gatewayUnavailableError } from './gateway.ts';
export { buildSandboxPolicy, parseSandboxPolicy, RuntimePolicy } from './policy.ts';
export { NamedVolumeStore, workVolumeName, libraryVolumeName, collectLibrarySnapshot, type LibrarySnapshot } from './volumes.ts';
export { ProviderMediation, type ModelProviderKind, type ProviderSecretStore } from './providers.ts';
export { OwnerEndpointBinding } from './endpoints.ts';
export * from './gateway.ts';
export { forwardTarget, type ForwardTarget } from './forward.ts';

/**
 * The agent image identity and the volume store of the old Docker agents (Control start-up). On a host without the gateway
 * (runtime.unavailableReason) Docker and the image are not touched: imageDigest is null and the store refuses every operation.
 */
export async function agentImageVolumes(runtime:{unavailableReason?:string|undefined},image='agent-os-agent:0.1.0'):Promise<{imageDigest:string|null;volumes:NamedVolumeStore}>{
 if(runtime.unavailableReason!==undefined)return {imageDigest:null,volumes:NamedVolumeStore.unavailable(runtime.unavailableReason)};
 // A missing image (2026-12-15: gone after a reboot and a macOS update, "No such image: agent-os-agent:0.1.0") or a Docker that does
 // not answer must not stop Control: it starts without the old Docker agents and says how to rebuild, instead of crash-looping.
 const missing=(detail:string)=>({imageDigest:null,volumes:NamedVolumeStore.unavailable('AgentOS 에이전트 이미지 '+image+'를 쓸 수 없습니다 ('+detail.slice(0,200)+'). 저장소에서 docker buildx bake -f infra/docker-bake.hcl --load 로 다시 만든 뒤 AgentOS를 다시 시작하세요.')});
 let images:{Id:string;RepoDigests?:string[]|undefined}[];
 try{images=z.array(z.object({Id:z.string(),RepoDigests:z.array(z.string()).optional()})).parse(JSON.parse(await dockerCommand(['image','inspect',image])));}
 catch(error){return missing(error instanceof Error?error.message:String(error));}
 const found=images[0];
 if(!found)return missing('이미지 없음');
 const imageDigest=found.RepoDigests?.[0]??found.Id,volumes=new NamedVolumeStore(imageDigest);await volumes.inspectImage();
 return {imageDigest,volumes};
}

export const workspaceScope={selection:{case:'workspace' as const,value:'default'}};
const Ref=z.object({agentId:z.uuid(),name:z.string().regex(/^aos[a-f0-9]{16}$/),id:z.string().min(1),workspace:z.literal('default'),generation:z.number().int().positive()}).strict();
const Argv=z.array(z.string().min(1).max(65536).refine(s=>!s.includes('\0'))).min(1).max(256);
const Spec=z.object({agentId:z.uuid(),generation:z.number().int().positive(),imageDigest:z.string().regex(/^(?:[a-zA-Z0-9./:_-]+@)?sha256:[a-f0-9]{64}$/),workVolume:z.string(),libraryVolume:z.string(),policy:z.record(z.string(),z.unknown()),providers:z.array(ProviderName).max(16),cpu:z.number().positive().max(64),memoryMiB:z.number().int().min(128).max(131072),command:Argv.optional()}).strict();
const Options=z.object({gateway:z.url().refine(v=>{const u=new URL(v);return u.protocol==='https:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)&&!u.username&&!u.password&&!u.search&&!u.hash;}),tlsDir:z.string().startsWith('/'),command:Argv.optional(),readyTimeoutSecs:z.number().int().min(1).max(600).optional()}).strict();
export type RuntimeOptions=z.infer<typeof Options>;
const specHash=(spec:SandboxSpec)=>'h'+Buffer.from(payloadHash(spec),'hex').toString('base64url')+'h';
export const sandboxName=(agentId:string,generation:number)=>'aos'+payloadHash({agentId,generation}).slice(0,16);
/**
 * A client that refuses every call with runtime_unavailable. It stands in for the gateway connection on hosts without a supported
 * gateway build (gatewaySupport), so Control starts and every gateway feature (Main sandbox execution, the old Docker agents,
 * their terminals and provider mediation) fails closed with the reason instead of stopping Control.
 */
function unavailableClient(error:()=>AppError):OpenShellClient{
 const refuse:ProxyHandler<object>={get:(_target,key)=>{if(key==='then'||typeof key==='symbol')return undefined;throw error();}};
 return new Proxy({},refuse) as OpenShellClient;
}
export async function createSandboxRuntime(input:RuntimeOptions):Promise<OpenShellRuntime>{
 const options=Options.parse(input),support=gatewaySupport();
 if(!support.supported)return new OpenShellRuntime(unavailableClient(()=>gatewayUnavailableError(support)),options,support.reason??undefined);
 const [caCert,clientCert,clientKey]=await Promise.all([readFile(join(options.tlsDir,'ca.crt')),readFile(join(options.tlsDir,'client/tls.crt')),readFile(join(options.tlsDir,'client/tls.key'))]);
 const client=await OpenShellClient.connect({gateway:options.gateway,caCert,clientCert,clientKey});
 const health=await client.health();
 if(health.status!=='healthy'||!/^v?0\.1\.6(?:$|[-+])/.test(health.version))throw new AppError('runtime_unavailable','Dedicated gateway must be healthy OpenShell0.1.6',503);
 await client.sandbox.list({workspace:'default',pageSize:1}).nextPage();
 return new OpenShellRuntime(client,options);
}
export class OpenShellRuntime implements SandboxRuntime {
 readonly providers:ProviderMediation;
 /** Set when this host has no gateway: every method then fails with runtime_unavailable and this reason. */
 readonly unavailableReason:string|undefined;
 constructor(readonly client:OpenShellClient,private readonly options:RuntimeOptions,unavailableReason?:string){this.providers=new ProviderMediation(client,ref=>this.verify(ref));this.unavailableReason=unavailableReason;}
 private assertAvailable():void{if(this.unavailableReason!==undefined)throw new AppError('runtime_unavailable',this.unavailableReason,503);}
 async verify(input:SandboxRef):Promise<UpstreamRef>{
  this.assertAvailable();
  const ref=Ref.parse(input);
  if(ref.name!==sandboxName(ref.agentId,ref.generation))throw new AppError('runtime_identity_mismatch','Sandbox name is not its deterministic agent generation',409);
  const current=await this.client.sandbox.get(ref.name,{workspace:'default'});
  if(current.id!==ref.id||current.workspace!=='default'||current.labels['agent-os.agent-id']!==ref.agentId||current.labels['agent-os.generation']!==String(ref.generation))throw new AppError('runtime_identity_mismatch','Sandbox name now refers to another upstream identity',409);
  return current;
 }
 private assertCreated(current:UpstreamRef,spec:SandboxSpec,name:string):SandboxRef{
  if(current.name!==name||current.workspace!=='default'||current.labels['agent-os.agent-id']!==spec.agentId||current.labels['agent-os.generation']!==String(spec.generation)||current.labels['agent-os.spec-hash']!==specHash(spec))throw new AppError('runtime_identity_mismatch','Deterministic sandbox name has a different creation specification',409);
  return {agentId:spec.agentId,generation:spec.generation,name,id:current.id,workspace:'default'};
 }
 async create(input:SandboxSpec):Promise<SandboxRef>{
  this.assertAvailable();
  const spec=Spec.parse(input),name=sandboxName(spec.agentId,spec.generation);
  if(spec.workVolume!==workVolumeName(spec.agentId)||spec.libraryVolume!==libraryVolumeName(spec.agentId))throw new AppError('runtime_identity_mismatch','Only agent-owned work/library volumes are accepted',409);
  const policy=parseSandboxPolicy(spec.policy),volumes=new NamedVolumeStore(spec.imageDigest);
  await volumes.inspectImage();await volumes.assertOwned(spec.agentId,'work',spec.workVolume);await volumes.assertOwned(spec.agentId,'library',spec.libraryVolume);
  for(const provider of spec.providers)await this.providers.requireConfigured(provider);
  let sandbox:UpstreamRef;
  try {
   sandbox=await this.client.sandbox.get(name,{workspace:'default'});
  }catch(error){
   if(errorCode(error)!=='not_found')throw error;
   try{
    sandbox=await this.client.sandbox.create({name,workspace:'default',image:spec.imageDigest,providers:spec.providers,policy,labels:{'agent-os.agent-id':spec.agentId,'agent-os.generation':String(spec.generation),'agent-os.spec-hash':specHash(spec)},command:spec.command??this.options.command??['/usr/local/bin/node','-e','setInterval(()=>{}, 2147483647)'],environment:{HOME:'/sandbox/work/home',CODEX_HOME:'/sandbox/work/state/codex',DOCKER_HOST:'unix:///sandbox/work/state/docker.sock',DOCKER_BUILDKIT:'0',AGENT_OS_AGENT_ID:spec.agentId,AGENT_OS_GENERATION:String(spec.generation)},restartPolicy:'never',rawSpec:{template:{image:spec.imageDigest,resources:{limits:{cpu:String(spec.cpu),memory:`${spec.memoryMiB}Mi`}},driverConfig:{docker:{mounts:[{type:'volume',source:spec.workVolume,target:'/sandbox/work',read_only:false},{type:'volume',source:spec.libraryVolume,target:'/sandbox/library',read_only:true}]}}}}});
   }catch(error){
    // An ambiguous create is resolved only by the original deterministic name and specification.
    // If get is inconclusive, retain the original failure; never mint another name or create again.
    try{sandbox=await this.client.sandbox.get(name,{workspace:'default'});}catch{throw error;}
   }
  }
  const ref=this.assertCreated(sandbox,spec,name);
  const ready=await this.client.sandbox.waitReady(name,this.options.readyTimeoutSecs??120,{workspace:'default'});
  if(ready.id!==ref.id)throw new AppError('runtime_identity_mismatch','Sandbox identity changed during readiness',409);
  await this.qualify(ref);
  for(const provider of spec.providers)await this.providers.waitReady(ref,provider);
  return ref;
 }
 async inspect(ref:SandboxRef):Promise<SandboxStatus>{
  try{
   const current=await this.verify(ref);
   const state:SandboxStatus['state']=current.phase==='ready'?'running':current.phase==='stopped'||current.phase==='completed'?'stopped':current.phase==='error'?'failed':current.phase==='provisioning'||current.phase==='starting'?'pending':'reconciling';
   const config=await this.client.sandbox.getConfig(ref.name,{workspace:'default'});
   return {ref,state,policyRevision:config.policyHash};
  }catch(error){if(errorCode(error)==='not_found')return {ref,state:'deleted'};throw error;}
 }
 async start(ref:SandboxRef):Promise<void>{
  await this.verify(ref);
  await this.client.raw.startSandbox(create(StartSandboxRequestSchema,{workspaceScope,name:ref.name,requestId:randomUUID()}));
  const ready=await this.client.sandbox.waitReady(ref.name,this.options.readyTimeoutSecs??120,{workspace:'default'});
  if(ready.id!==ref.id)throw new AppError('runtime_identity_mismatch','Sandbox identity changed while starting',409);
  await this.qualify(ref);
  const providers=await this.client.sandbox.listAllProviders(ref.name,{workspace:'default'});
  for(const provider of providers){await this.providers.requireConfigured(provider.name);await this.providers.waitReady(ref,provider.name);}
 }
 async stop(ref:SandboxRef):Promise<void>{
  await this.verify(ref);
  await this.client.raw.stopSandbox(create(StopSandboxRequestSchema,{workspaceScope,name:ref.name,requestId:randomUUID()}));
  const deadline=Date.now()+(this.options.readyTimeoutSecs??120)*1000;
  do{
   const current=await this.verify(ref);
   if(current.phase==='stopped'||current.phase==='completed')return;
   if(current.phase==='error')throw new AppError('runtime_unavailable','Sandbox stop failed',503);
   await delay(Math.min(250,Math.max(0,deadline-Date.now())));
  }while(Date.now()<deadline);
  throw new AppError('runtime_unavailable','Sandbox stop is unconfirmed; retain reconciliation ownership',503);
 }
 /** Resolves the deterministic name only when its labels name this exact agent generation; never adopts another identity. */
 async lookup(agentId:string,generation:number):Promise<SandboxRef|undefined>{
  this.assertAvailable();
  const name=sandboxName(agentId,generation);
  try{
   const current=await this.client.sandbox.get(name,{workspace:'default'});
   if(current.workspace!=='default'||current.labels['agent-os.agent-id']!==agentId||current.labels['agent-os.generation']!==String(generation))throw new AppError('runtime_identity_mismatch','Deterministic sandbox name has another identity',409);
   return {agentId,generation,name,id:current.id,workspace:'default'};
  }catch(error){if(errorCode(error)==='not_found')return;throw error;}
 }
 async remove(ref:SandboxRef):Promise<void>{
  await this.verify(ref);
  const result=await this.client.sandbox.delete(ref.name,{workspace:'default',allowMissing:false});
  if(result.sandboxId&&result.sandboxId!==ref.id)throw new AppError('runtime_identity_mismatch','Deletion admitted a different sandbox identity',409);
  await this.client.sandbox.waitDeleted(ref.name,this.options.readyTimeoutSecs??120,{workspace:'default',expectedSandboxId:ref.id});
 }
 async openTerminal(ref:SandboxRef,argv:string[]):Promise<TerminalTransport>{
  await this.verify(ref);
  const terminal=await this.client.sandbox.execInteractive(ref.name,Argv.parse(argv),{workspace:'default',workdir:'/sandbox/work',tty:true,noLoginShell:true});
  return {output:terminal.output,done:terminal.done,write:bytes=>terminal.write(bytes),resize:(cols,rows)=>{z.number().int().min(1).max(1000).parse(cols);z.number().int().min(1).max(1000).parse(rows);terminal.resize(cols,rows);},closeInput:()=>terminal.closeInput(),cancel:()=>terminal.cancel()};
 }
 async *exec(ref:SandboxRef,argv:string[],signal?:AbortSignal):AsyncIterable<ExecEvent>{
  await this.verify(ref);
  yield* this.client.sandbox.execStream(ref.name,Argv.parse(argv),{workspace:'default',workdir:'/sandbox/work',noLoginShell:true,signal});
 }
 /** Secrets travel only on the authenticated exec stdin, never in argv, environment, labels or the sandbox spec. */
 async execWithInput(ref:SandboxRef,argv:string[],stdin:Buffer,timeoutSecs:number):Promise<{exitCode:number;stdout:Buffer;stderr:Buffer}>{
  await this.verify(ref);
  return this.client.sandbox.exec(ref.name,Argv.parse(argv),{workspace:'default',workdir:'/sandbox/work',noLoginShell:true,stdin,timeoutSecs:z.number().int().min(1).max(600).parse(timeoutSecs)});
 }
 async forwardRunner(ref:SandboxRef):Promise<ForwardHandle>{
  return this.forwardPort(ref,{serviceId:'agent-os-runner',port:8080});
 }
 async forwardPort(ref:SandboxRef,target:ForwardTarget):Promise<ForwardHandle>{
  await this.verify(ref);
  return forwardSandboxPort(this.client,ref,target);
 }
 async applyNetworkPolicy(ref:SandboxRef,input:Record<string,unknown>):Promise<PolicyRevision>{
  const current=await this.verify(ref),policy=parseSandboxPolicy(input);
  const applied=await this.client.sandbox.setPolicy(ref.name,policy,{workspace:'default',expectedResourceVersion:current.resourceVersion,wait:true,waitTimeoutSecs:60});
  await this.verify(ref);
  const effective=await this.client.sandbox.getConfig(ref.name,{workspace:'default'});
  if(!applied.policyHash||effective.policyHash!==applied.policyHash)throw new AppError('runtime_unavailable','Network policy effective revision was not confirmed',503);
  return {id:effective.policyHash,applied:true};
 }
 private async qualify(ref:SandboxRef):Promise<void>{
  await this.verify(ref);
  // hard_requirement Landlock and seccomp-notification startup are enforced by OpenShell before ready.
  // Check the actual workload identity/capability/seccomp state, not Docker-host architecture.
  const result=await this.client.sandbox.exec(ref.name,['/usr/local/bin/node','-e',`const fs=require('node:fs');const s=fs.readFileSync('/proc/self/status','utf8');if(process.platform!=='linux'||process.arch!=='arm64'||process.getuid()!==1000||!/^CapEff:\\s+0+$/m.test(s)||!/^Seccomp:\\s+2$/m.test(s))process.exit(1)`],{workspace:'default',noLoginShell:true,timeoutSecs:20});
  if(result.exitCode!==0)throw new AppError('runtime_qualification_failed','OpenShell workload kernel/identity qualification failed; no security downgrade permitted',503);
 }
}
