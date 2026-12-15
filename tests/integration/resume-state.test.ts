import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,readdir,readFile,realpath,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AgentProfile,type AgentEvent,type HarnessDriver,type RunContext,type RunInput} from '@agent-os/contracts';
import {PiDriver} from '../../packages/runner/src/harness/pi.ts';
import {PiSession} from '../../packages/runner/src/harness/pi-state.ts';

const limits={maxTurns:2,maxTokens:1000,timeoutMs:1000};
const harnesses:[name:'pi',create:()=>HarnessDriver][]=[['pi',()=>new PiDriver()]];

describe('exact local harness resume state, before provider access',()=>{
 let root:string;
 beforeEach(async()=>{root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-resume-')));await mkdir(join(root,'work'));});
 afterEach(async()=>{await rm(root,{recursive:true,force:true});});
 function context(harness:'pi'|'claude'|'codex'):RunContext {
  return {cwd:join(root,'work'),stateDir:join(root,'state'),profile:AgentProfile.parse({harness,provider:harness==='claude'?'anthropic':'openai',model:harness==='claude'?'claude-sonnet-4-6':'gpt-5-mini',systemPrompt:'Resume regression',imageDigest:'sha256:'+'a'.repeat(64)}),tools:[],credentialRef:'env:OPENAI_API_KEY',credentialEnv:{},mcpUrl:'http://127.0.0.1:8081/mcp',mcpToken:randomUUID(),signal:new AbortController().signal,invokeTool:async()=>{throw new Error('No tools are authorized in this fixture');}};
 }
 async function consume(driver:HarnessDriver,input:RunInput,ctx:RunContext,events:AgentEvent[]) {for await(const event of driver.run(input,ctx))events.push(event);}

 it.each(harnesses)('%s refuses an explicit missing native session without silently creating a conversation',async(harness,create)=>{
  const sessionId=randomUUID(),ctx=context(harness),nativeSessionId=harness==='pi'?sessionId:randomUUID();
  const input:RunInput={runId:randomUUID(),sessionId,prompt:'Continue the exact previous conversation',profileVersion:1,nativeSessionId,checkpoint:{sha256:'a'.repeat(64)},limits};
  const events:AgentEvent[]=[];
  await expect(consume(create(),input,ctx,events)).rejects.toMatchObject({code:'resume_state_missing'});
  expect(events).toEqual([]);
  const directory=join(ctx.stateDir,harness,harness==='pi'?'sessions':'agent-os-sessions');
  // Missing resume may initialize directories, but must never persist a replacement native identity.
  expect(await readdir(directory)).toEqual([]);
 });

 it('Pi refuses a removed previously durable checkpoint and leaves other session history untouched',async()=>{
  const ctx=context('pi'),sessionId=randomUUID(),input:RunInput={runId:randomUUID(),sessionId,prompt:'First local checkpoint',profileVersion:1,limits};
  const local=await PiSession.load(input,ctx);
  const checkpoint=await local.save([{role:'user',content:'A confirmed local input, not a model response',timestamp:Date.now()}]);
  const otherId=randomUUID(),other=await PiSession.load({...input,sessionId:otherId},ctx);
  const otherCheckpoint=await other.save([{role:'user',content:'Unrelated session input',timestamp:Date.now()}]);
  const untouched=await readFile(otherCheckpoint.nativeStatePath);
  await unlink(checkpoint.nativeStatePath);
  await expect(consume(new PiDriver(),{...input,runId:randomUUID(),nativeSessionId:sessionId,checkpoint:checkpoint.checkpoint},ctx,[])).rejects.toMatchObject({code:'resume_state_missing'});
  expect(await readFile(otherCheckpoint.nativeStatePath)).toEqual(untouched);
  expect(await readdir(join(ctx.stateDir,'pi','sessions'))).toEqual([otherId+'.json']);
 });

 it.each(['claude','codex'] as const)('%s history cannot be reinterpreted or resumed through Pi',async harness=>{
  const ctx=context(harness),sessionId=randomUUID(),nativeSessionId=randomUUID();
  const directory=join(ctx.stateDir,harness,'agent-os-sessions');await mkdir(directory,{recursive:true});
  const path=join(directory,sessionId+'.json');
  await writeFile(path,JSON.stringify({nativeSessionId,sessionId,profileVersion:1,updatedAt:new Date().toISOString()}),{mode:0o600});
  const checkpoint=await readFile(path),events:AgentEvent[]=[];
  await expect(consume(new PiDriver(),{runId:randomUUID(),sessionId,prompt:'Resume',profileVersion:1,nativeSessionId,limits},ctx,events)).rejects.toMatchObject({code:'model_unavailable',message:expect.stringContaining('Native sessions cannot be resumed as Pi')});
  expect(events).toEqual([]);expect(await readFile(path)).toEqual(checkpoint);
  expect(await readdir(directory)).toEqual([sessionId+'.json']);
 });
});
