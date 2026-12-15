import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {nativeAttachmentLimits} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
const imagesOf=(request:ModelStreamRequest)=>(request.context as {messages:{role:string;content:unknown}[]}).messages
 .filter(message=>message.role==='user'&&Array.isArray(message.content)).flatMap(message=>(message.content as {type:string}[]).filter(block=>block.type==='image'));

describe('pictures sent from the web chat',()=>{
 let f:IntegrationFixture,agent:NativeAgentService;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await agent?.close();await f.close();},60000);
 const start=async(model:ReturnType<typeof scriptedModel>)=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
 };
 const until=async(check:()=>Promise<boolean>)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out');};

 it('allows ten pictures per message',()=>{expect(nativeAttachmentLimits.perMessage).toBe(10);});

 it('uploads ten pictures, sends them with the message (even without text), and keeps them on a repeated request',async()=>{
  const model=scriptedModel(()=>({text:'열 장 확인했습니다.'}));
  await start(model);
  const uploaded=[];
  for(let index=0;index<10;index++)uploaded.push(await agent.uploadAttachment({name:'shot'+index+'.png',data:png.toString('base64')}));
  const session=await agent.createSession({title:'사진'});
  const body={message:'',idempotencyKey:'k1',attachmentIds:uploaded.map(item=>item.id)};
  const first=await agent.submit(session.id,body);
  // The same request again: the same run, and the pictures it uses are still there.
  const again=await agent.submit(session.id,body);
  expect(again.runId).toBe(first.runId);
  await until(async()=>(await agent.detail(session.id)).runs[0]?.state==='succeeded');
  const run=(await agent.detail(session.id)).runs[0]!;
  expect(run.attachments.map(item=>item.name)).toEqual(uploaded.map(item=>item.name));
  for(const item of uploaded)expect((await agent.attachments.read(item.id)).data.equals(png)).toBe(true);
  expect(imagesOf(model.requests[0]!)).toHaveLength(10);
 },30000);

 it('refuses more than ten, a fake picture, and an empty message without pictures',async()=>{
  await start(scriptedModel(()=>({text:'unused'})));
  const session=await agent.createSession({title:'x'});
  const ids=Array.from({length:11},()=>crypto.randomUUID());
  await expect(agent.submit(session.id,{message:'a',idempotencyKey:'k',attachmentIds:ids})).rejects.toThrow();
  await expect(agent.submit(session.id,{message:'  ',idempotencyKey:'k2'})).rejects.toThrow();
  await expect(agent.uploadAttachment({name:'fake.png',data:Buffer.from('not a png').toString('base64')})).rejects.toThrow(/PNG, JPEG/);
  await expect(agent.submit(session.id,{message:'a',idempotencyKey:'k3',attachmentIds:[crypto.randomUUID()]})).rejects.toThrow(/사진을 찾을 수 없습니다/);
 },30000);
});
