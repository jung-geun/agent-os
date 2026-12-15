import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { OpenShellClient, errorCode, fromConnect, type SandboxRef as UpstreamRef } from '@nvidia/openshell-sdk';
import { CreateProviderRequestSchema, UpdateProviderRequestSchema, ProviderProfileSchema, ImportProviderProfilesRequestSchema, DetachSandboxProviderRequestSchema, GetSandboxProviderStatusRequestSchema, ProviderReadinessState, ProviderProfileCategory, NetworkAccessPreset, NetworkEnforcementMode, type ProviderProfile } from '@nvidia/openshell-sdk/raw';
import { AppError } from '@agent-os/contracts';
import type { SandboxRef } from '@agent-os/contracts/runtime';
import { canonical } from '@agent-os/contracts/security';
import {isMediatedCredential} from '@agent-os/contracts/provider-auth';
import { ModelBinaryPaths } from './policy.ts';
import { OwnerEndpointBinding, ProviderName, qualifyEndpoint } from './endpoints.ts';
import { assertPublicEndpointAddresses } from '@agent-os/contracts/public-network';
export { OwnerEndpointBinding } from './endpoints.ts';
const workspaceScope={selection:{case:'workspace' as const,value:'default'}};
export type ModelProviderKind='anthropic'|'openai';
export interface ProviderSecretStore {get(name:string):Promise<string|undefined>}
const Kind=z.enum(['anthropic','openai']);
const COMMIT='ac7f615cd12d5cc49cb16eb1f5f10ffeb1e90f47';
function profileFor(kind:ModelProviderKind,binaries:string[]):ProviderProfile {
 const anthropic=kind==='anthropic';
 // Derived from pinned providers/anthropic.yaml, claude-code.yaml and openai.yaml.
 // Native aliases share the original credential. Telemetry endpoints are deliberately absent.
 return create(ProviderProfileSchema,{id:'agent-os-'+kind,displayName:anthropic?'AgentOS Anthropic':'AgentOS OpenAI',description:'AgentOS pinned inference mediation',category:ProviderProfileCategory.INFERENCE,inferenceCapable:true,credentials:[{name:'api_key',description:'Host-only API key',envVars:anthropic?['ANTHROPIC_API_KEY','CLAUDE_API_KEY']:['OPENAI_API_KEY','CODEX_API_KEY'],required:true,authStyle:anthropic?'header':'bearer',headerName:anthropic?'x-api-key':'authorization'}],discovery:{credentials:['api_key']},endpoints:[{host:anthropic?'api.anthropic.com':'api.openai.com',port:443,protocol:'rest',access:NetworkAccessPreset.READ_WRITE,enforcement:NetworkEnforcementMode.ENFORCE}],binaries:ModelBinaryPaths.parse(binaries).map(path=>({path})),annotations:{'agent-os.upstream-commit':COMMIT}});
}
function endpointProfile(binding:OwnerEndpointBinding,addresses:string[]):ProviderProfile {
 assertPublicEndpointAddresses(addresses);
 const url=new URL(binding.endpoint),profile=profileFor('openai',binding.binaries);
 profile.id='agent-os-endpoint-'+binding.id;profile.displayName='AgentOS registered endpoint';
 profile.description='Owner-approved OpenAI-compatible endpoint';
 const endpoint=profile.endpoints[0]!;
 endpoint.host=url.hostname;endpoint.port=Number(url.port||443);endpoint.allowedIps=addresses;
 endpoint.path=url.pathname==='/'?'':url.pathname.replace(/\/$/,'')+'/**';
 profile.annotations={...profile.annotations,'agent-os.endpoint-binding':JSON.stringify(binding),'agent-os.endpoint-addresses':JSON.stringify(addresses)};
 return profile;
}
function profileContent(profile:ProviderProfile):string {
 return canonical({id:profile.id,displayName:profile.displayName,description:profile.description,category:profile.category,inferenceCapable:profile.inferenceCapable,credentials:profile.credentials,discovery:profile.discovery,endpoints:profile.endpoints,binaries:profile.binaries,annotations:profile.annotations});
}
export class ProviderMediation {
 constructor(private readonly client:OpenShellClient,private readonly verify:(ref:SandboxRef)=>Promise<UpstreamRef>){}
 async configure(input:ModelProviderKind,secrets:ProviderSecretStore,binaries:string[]):Promise<{name:string;profileId:string}>{
  const kind=Kind.parse(input),profile=profileFor(kind,binaries);
  return this.configureProfile(profile,secrets,kind+'-api-key');
 }
 async configureEndpoint(input:OwnerEndpointBinding,secrets:ProviderSecretStore):Promise<{name:string;profileId:string}>{
  const binding=OwnerEndpointBinding.parse(input),addresses=await qualifyEndpoint(binding);
  return this.configureProfile(endpointProfile(binding,addresses),secrets,binding.credentialRef);
 }
 private async configureProfile(profile:ProviderProfile,secrets:ProviderSecretStore,credentialRef:string):Promise<{name:string;profileId:string}>{
  const name=profile.id,key=await secrets.get(credentialRef);
  if(!key?.trim())throw new AppError('provider_not_configured','Set the provider API key in the owner private store',503);
  try{
   const existing=await this.client.raw.getProviderProfile({workspaceScope,id:profile.id});
   if(!existing.profile||profileContent(existing.profile)!==profileContent(profile))throw new AppError('revision_conflict','Provider profile changed; revoke/recreate its approved binding before replacing it',409);
  }catch(error){
   if(errorCode(fromConnect(error))!=='not_found')throw error;
   const imported=await this.client.raw.importProviderProfiles(create(ImportProviderProfilesRequestSchema,{workspaceScope,profiles:[{profile,source:`OpenShell@${COMMIT}`}],requestId:randomUUID()}));
   if(!imported.imported||imported.profiles.length!==1||profileContent(imported.profiles[0]!)!==profileContent(profile))throw new AppError('runtime_unavailable','Pinned provider profile import was not confirmed',503);
  }
  const credentials=Object.fromEntries(profile.credentials.flatMap(credential=>credential.envVars.map(name=>[name,key])));
  const provider:MessageInitShape<typeof CreateProviderRequestSchema>['provider']={metadata:{name,workspace:'default',labels:{'agent-os.provider':'true'}},type:profile.id,profileWorkspace:'default',credentials};
  try{
   const existing=await this.client.raw.getProvider({workspaceScope,name});
   if(existing.provider?.type!==profile.id||existing.provider.profileWorkspace!=='default')throw new AppError('runtime_identity_mismatch','Provider name belongs to a different profile',409);
   // An explicit configure/rotation updates gateway-held credentials. Never return them to callers.
   await this.client.raw.updateProvider(create(UpdateProviderRequestSchema,{workspaceScope,provider:{...provider,metadata:existing.provider.metadata},requestId:randomUUID()}));
  }catch(error){
   if(errorCode(fromConnect(error))!=='not_found')throw error;
   await this.client.raw.createProvider(create(CreateProviderRequestSchema,{workspaceScope,provider,requestId:randomUUID()}));
  }
  await this.requireConfigured(name);
  return {name,profileId:profile.id};
 }
 async requireConfigured(name:string):Promise<void>{
  ProviderName.parse(name);
  try{
   const response=await this.client.raw.getProvider({workspaceScope,name}),provider=response.provider;
   if(!provider||provider.type!==name||provider.profileWorkspace!=='default')throw new AppError('provider_not_configured','Provider binding is unavailable',503);
   const responseProfile=await this.client.raw.getProviderProfile({workspaceScope,id:name});
   const profile=responseProfile.profile;
   if(!profile)throw new AppError('provider_not_configured','Provider profile is missing',503);
   let expected:ProviderProfile;
   if(name.startsWith('agent-os-endpoint-')){
    const binding=OwnerEndpointBinding.parse(JSON.parse(profile.annotations['agent-os.endpoint-binding']??'null'));
    const addresses=z.array(z.string()).min(1).parse(JSON.parse(profile.annotations['agent-os.endpoint-addresses']??'null'));
    const resolved=await qualifyEndpoint(binding);
    if(canonical(resolved)!==canonical(addresses))throw new AppError('provider_not_configured','Endpoint DNS identity changed; owner must requalify the binding',503);
    expected=endpointProfile(binding,addresses);
   }else expected=profileFor(name==='agent-os-anthropic'?'anthropic':'openai',profile.binaries.map(binary=>binary.path));
   if(profileContent(profile)!==profileContent(expected))throw new AppError('provider_not_configured','Provider is not the pinned least-privilege binding',503);
  }catch(error){if(errorCode(fromConnect(error))==='not_found')throw new AppError('provider_not_configured','Provider API key/profile has not been configured',503);throw error;}
 }
 async attach(ref:SandboxRef,input:ModelProviderKind|string):Promise<void>{
  const name=ProviderName.parse(input==='anthropic'||input==='openai'?'agent-os-'+input:input);await this.requireConfigured(name);
  const current=await this.verify(ref);
  const changed=await this.client.sandbox.attachProvider(ref.name,name,{workspace:'default',expectedResourceVersion:current.resourceVersion});
  if(changed.sandbox.id!==ref.id)throw new AppError('runtime_identity_mismatch','Provider attach returned a different sandbox',409);
  await this.waitReady(ref,name);
 }
 async detach(ref:SandboxRef,input:ModelProviderKind|string):Promise<void>{
  const name=ProviderName.parse(input==='anthropic'||input==='openai'?'agent-os-'+input:input);
  const current=await this.verify(ref);
  const changed=await this.client.raw.detachSandboxProvider(create(DetachSandboxProviderRequestSchema,{workspaceScope,sandbox:ref.name,provider:name,expectedResourceVersion:BigInt(current.resourceVersion),requestId:randomUUID()}));
  if(changed.sandbox?.metadata?.id!==ref.id)throw new AppError('runtime_identity_mismatch','Provider detach returned a different sandbox',409);
  const receiptId=changed.receipt?.receiptId;if(!receiptId)throw new AppError('operation_uncertain','Provider detach has no revocation receipt',503);
  const deadline=Date.now()+60000;
  do{
   await this.verify(ref);
   const response=await this.client.raw.getSandboxProviderStatus(create(GetSandboxProviderStatusRequestSchema,{workspaceScope,sandbox:ref.name,provider:name,receiptId}));
   if(response.status?.state===ProviderReadinessState.REVOKED)return;
   if(response.status&&[ProviderReadinessState.FAILED,ProviderReadinessState.WITHHELD,ProviderReadinessState.SUPERSEDED].includes(response.status.state))throw new AppError('operation_uncertain','Provider revocation was not confirmed',503);
   await delay(Math.min(250,Math.max(0,deadline-Date.now())));
  }while(Date.now()<deadline);
  throw new AppError('operation_uncertain','Provider revocation receipt did not reach REVOKED',503);
 }
 async select(ref:SandboxRef,name?:string):Promise<void>{
  await this.verify(ref);if(name)ProviderName.parse(name);
  const attached=await this.client.sandbox.listAllProviders(ref.name,{workspace:'default'});
  for(const provider of attached){
   if(!provider.name.startsWith('agent-os-'))throw new AppError('runtime_identity_mismatch','Sandbox has an unrecognized provider attachment',409);
   if(provider.name!==name)await this.detach(ref,provider.name);
  }
  if(name)await this.attach(ref,name);
  await this.verify(ref);const effective=await this.client.sandbox.listAllProviders(ref.name,{workspace:'default'});
  if(effective.length!==(name?1:0)||effective.some(provider=>provider.name!==name))throw new AppError('operation_uncertain','Sandbox provider selection changed during qualification',503);
 }
 async runCredentials(ref:SandboxRef,name:string):Promise<Record<string,string>>{
  ProviderName.parse(name);await this.waitReady(ref,name);await this.verify(ref);
  const aliases=name==='agent-os-anthropic'?['ANTHROPIC_API_KEY','CLAUDE_API_KEY']:['OPENAI_API_KEY','CODEX_API_KEY'];
  // Boundary exec snapshots the current gateway placeholders; the long-lived daemon's
  // startup environment is stale after a provider attach, detach or key rotation.
  const script='const names='+JSON.stringify(aliases)+';process.stdout.write(JSON.stringify(Object.fromEntries(names.map(name=>[name,process.env[name]??""]))))';
  const result=await this.client.sandbox.exec(ref.name,['/usr/local/bin/node','-e',script],{workspace:'default',noLoginShell:true,timeoutSecs:20});
  if(result.exitCode!==0||result.stdout.length>8192)throw new AppError('provider_not_configured','Current mediated credentials could not be qualified',503);
  const values=z.record(z.string(),z.string()).parse(JSON.parse(result.stdout.toString('utf8')));
  if(Object.keys(values).length!==aliases.length||aliases.some(alias=>!isMediatedCredential(alias,values[alias]??'')))throw new AppError('provider_not_configured','Gateway did not provide qualified non-secret credential placeholders',503);
  await this.waitReady(ref,name);await this.verify(ref);
  const providers=await this.client.sandbox.listAllProviders(ref.name,{workspace:'default'});
  if(providers.length!==1||providers[0]?.name!==name)throw new AppError('operation_uncertain','Provider changed while preparing run credentials',503);
  return values;
 }
 async waitReady(ref:SandboxRef,provider:string,timeoutMs=60000):Promise<void>{
  ProviderName.parse(provider);z.number().int().min(1).max(600000).parse(timeoutMs);
  const deadline=Date.now()+timeoutMs;
  do {
   await this.verify(ref);
   const response=await this.client.raw.getSandboxProviderStatus(create(GetSandboxProviderStatusRequestSchema,{workspaceScope,sandbox:ref.name,provider}));
   const status=response.status;
   if(status?.state===ProviderReadinessState.READY)return;
   if(status&&[ProviderReadinessState.FAILED,ProviderReadinessState.WITHHELD,ProviderReadinessState.REVOKED,ProviderReadinessState.SUPERSEDED].includes(status.state))throw new AppError('provider_not_configured','Provider mediation readiness was rejected',503,false,{state:status.state,reason:status.reason});
   await delay(Math.min(250,Math.max(0,deadline-Date.now())));
  }while(Date.now()<deadline);
  throw new AppError('runtime_unavailable','Provider mediation effective installation was not confirmed; runner must not start',503);
 }
}
