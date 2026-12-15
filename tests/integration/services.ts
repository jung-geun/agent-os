import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {OpenShellClient} from '@nvidia/openshell-sdk';
import {OpenShellRuntime,NamedVolumeStore} from '@agent-os/runtime';
import {KnowledgeService} from '@agent-os/knowledge';
import {AgentService} from '../../apps/control/src/agents.ts';
import {HostService} from '../../apps/control/src/host.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {MemoryService} from '../../apps/control/src/memory.ts';
import {TerminalService} from '../../apps/control/src/terminals.ts';
import {profile,type IntegrationFixture} from './fixtures.ts';

/** Actual adapters, constructed lazily. Neither the scheduler pump nor provider/runtime I/O is started. */
export async function agentServices(f:IntegrationFixture) {
 const client=await OpenShellClient.connect({gateway:f.config.gatewayUrl});
 const runtime=new OpenShellRuntime(client,{gateway:f.config.gatewayUrl,tlsDir:join(f.config.privateDir,'tls')});
 const volumes=new NamedVolumeStore(profile.imageDigest);
 const library=new LibraryService(f.db,f.config,volumes);
 const knowledge=new KnowledgeService(f.db,{vault:f.config.vault});
 const memory=new MemoryService(f.db,f.config,f.store);
 const host=new HostService(f.db,{socketPath:f.config.hostSocket,credential:randomBytes(32).toString('hex')});
 let agents:AgentService;
 const terminals=new TerminalService(f.db,runtime,{getSandboxRef:id=>agents.getSandboxRef(id)});
 agents=new AgentService(f.db,f.config,{runtime,library,knowledge,memory,host,terminals,store:f.store});
 return agents;
}

/** Admission fixture only: no claim of live model qualification and no model request is sent. */
export async function configuredAdmission(f:IntegrationFixture) {
 const id=randomUUID(), reference='regression-provider-key';
 await f.store.create(reference,randomBytes(32).toString('hex'));
 await f.db.tx(async sql=>{
  await sql`INSERT INTO provider_bindings(id,name,provider,endpoint,credential_ref,state) VALUES(${id},${profile.provider},'openai','https://api.openai.com/v1',${reference},'ready')`;
  await sql`INSERT INTO model_bindings(provider_binding_id,model_id,state,verified_at) VALUES(${id},${profile.model},'available',now())`;
 });
}
