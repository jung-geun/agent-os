import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {liveRuntime} from '../../scripts/upgrade.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

describe('upgrade runner: stopping AgentOS',()=>{
 let f:IntegrationFixture,service:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await service?.close();await f?.close();},60000);
 it('waits for a running agent instead of cutting its run off with the restart',async()=>{
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(()=>({text:'끝',hold}));
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=await service.createSession({}),accepted=await service.submit(session.id,{message:'오래 걸리는 일',idempotencyKey:randomUUID()});
  // The run is in progress, so the runner refuses before it touches any service.
  await expect(liveRuntime(f.config,randomUUID()).stop()).rejects.toThrow('작업 중');
  release();await service.completion(accepted.runId,AbortSignal.timeout(20_000));
 });
});
