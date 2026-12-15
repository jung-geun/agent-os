import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {ProviderCatalogRuntime,type Model} from '@agent-os/providers';
import {ModelAuthFlow,type LoginAuthority} from '../../apps/control/src/model-auth-flows.ts';
import {parseModelRequest} from '../../apps/control/src/model-auth-validation.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';

const flows:ModelAuthFlow[]=[],runtimes:ProviderCatalogRuntime[]=[],services:ModelConnectionService[]=[],roots:string[]=[];
function loginFlow(authority:LoginAuthority={assertCurrent:async()=>{}}){const flow=new ModelAuthFlow('owner:fixture','session:original',authority);flows.push(flow);return flow;}
async function isolatedRuntime(){const root=await mkdtemp(join(tmpdir(),'agent-os-model-auth-'));roots.push(root);const privateRoot=join(root,'providers'),runtime=new ProviderCatalogRuntime({privateRoot});runtimes.push(runtime);return {runtime,privateRoot};}
afterEach(async()=>{for(const flow of flows.splice(0))flow.close();for(const service of services.splice(0))await service.close();for(const runtime of runtimes.splice(0))await runtime.close();vi.restoreAllMocks();vi.useRealTimers();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});

describe('owner provider login boundaries',()=>{
 it('revokes a committed connection when cancellation races with the model-picker snapshot',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agent-os-auth-commit-race-'));roots.push(root);
  const privateRoot=join(root,'providers'),service=new ModelConnectionService(privateRoot);services.push(service);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let connectionId='';
  vi.spyOn(service.runtime,'connect').mockImplementation(async input=>{
   connectionId=input.connectionId!;
   const directory=join(privateRoot,connectionId),connection={id:connectionId,providerId:'openai',label:'Commit race fixture',methodId:'api-key',status:'configured' as const,verification:'unverified' as const,createdAt:new Date().toISOString()};
   await mkdir(directory,{recursive:true,mode:0o700});
   await writeFile(join(directory,'connection.json'),JSON.stringify({...connection,environment:{OPENAI_API_KEY:'fixture-secret-not-real'},profiles:[],config:{},models:[]}),{mode:0o600});
   return connection;
  });
  vi.spyOn(service.runtime,'models').mockImplementation(async()=>{entered.resolve();await release.promise;return [];});
  const flow=await service.start({providerId:'openai',methodId:'api-key'},'owner:fixture','session:original',{assertCurrent:async()=>{}});
  try{
   await entered.promise;
   expect((await service.runtime.getConnection(connectionId)).status).toBe('configured');
   expect((await service.cancel(flow.id,'owner:fixture','session:original')).state).toBe('cancelled');
   expect((await service.runtime.getConnection(connectionId)).status).toBe('disconnected');
   release.resolve();
   await expect(service.models(connectionId)).rejects.toMatchObject({code:'provider_not_configured'});
   const restarted=new ModelConnectionService(privateRoot);services.push(restarted);
   await expect(restarted.models(connectionId)).rejects.toMatchObject({code:'provider_not_configured'});
   expect(await readFile(join(privateRoot,connectionId,'connection.json'),'utf8')).not.toContain('fixture-secret-not-real');
   expect((await service.flow(flow.id,'owner:fixture','session:original')).state).toBe('cancelled');
  }finally{release.resolve();}
 });
 it('does not promote a static fallback catalog to verified account discovery',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agent-os-static-catalog-'));roots.push(root);
  const privateRoot=join(root,'providers'),service=new ModelConnectionService(privateRoot);runtimes.push(service.runtime);
  const id=randomUUID(),directory=join(privateRoot,id);
  const model:Model={id:'fixture-static-model',name:'Fixture static model',api:'openai-completions',provider:'openai',baseUrl:'https://api.openai.com/v1',contextWindow:4096,maxTokens:100,reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  await mkdir(directory,{recursive:true,mode:0o700});
  await writeFile(join(directory,'connection.json'),JSON.stringify({id,providerId:'openai',label:'Static fixture',methodId:'api-key',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),environment:{},profiles:[],config:{},models:[model]}),{mode:0o600});
  // Static fallback discovers descriptors, but does not change persisted account verification.
  vi.spyOn(service.runtime,'discover').mockResolvedValue([model]);
  const result=await service.discover(id,{assertCurrent:async()=>{}});
  expect(result.items).toHaveLength(1);expect(result.verification).toBe('unverified');expect(result.verifiedAt).toBeUndefined();
  expect(result.items[0]).not.toHaveProperty('baseUrl');
 });
 it('does not grant another owner or another login session access to a pending flow',async()=>{
  const flow=loginFlow(),answer=flow.interaction.ask({id:'confirm-access',type:'confirm',label:'Allow provider login?'});
  const cancelled=expect(answer).rejects.toMatchObject({code:'provider_aborted'});
  await vi.waitFor(()=>expect(flow.snapshot().state).toBe('waiting'));
  expect(()=>flow.assertOwner('owner:other','session:original')).toThrowError(expect.objectContaining({code:'not_found',status:404}));
  expect(()=>flow.assertOwner('owner:fixture','session:other')).toThrowError(expect.objectContaining({code:'not_found',status:404}));
  expect(flow.snapshot()).toMatchObject({state:'waiting',prompt:{id:'confirm-access'}});
  expect(()=>flow.assertOwner('owner:fixture','session:original')).not.toThrow();
  flow.cancel();await cancelled;
 });
 it('consumes a prompt once even when conflicting replies race and never supplies implicit consent',async()=>{
  const flow=loginFlow(),answer=flow.interaction.ask({id:'consent',type:'confirm',label:'Continue?'});
  await vi.waitFor(()=>expect(flow.snapshot().state).toBe('waiting'));
  const replies=await Promise.allSettled([flow.reply('consent',false),flow.reply('consent',true)]);
  expect(replies.filter(reply=>reply.status==='fulfilled')).toHaveLength(1);
  expect(replies.find(reply=>reply.status==='rejected')).toMatchObject({status:'rejected',reason:{code:'revision_conflict'}});
  expect(await answer).toBe(false);
  expect(flow.snapshot()).toMatchObject({state:'running'});expect(flow.snapshot().prompt).toBeUndefined();
  await expect(flow.reply('consent',true)).rejects.toMatchObject({code:'revision_conflict'});
 });
 it('rejects values outside the offered choices without consuming the pending selection',async()=>{
  const flow=loginFlow(),answer=flow.interaction.ask({id:'regions',type:'multiselect',label:'Regions',options:[{value:0,label:'Region A'},{value:1,label:'Region B'}]});
  await vi.waitFor(()=>expect(flow.snapshot().state).toBe('waiting'));
  await expect(flow.reply('regions',[0,99])).rejects.toMatchObject({code:'invalid_input'});
  await expect(flow.reply('regions',[0,0])).rejects.toMatchObject({code:'invalid_input'});
  expect(flow.snapshot().state).toBe('waiting');
  await flow.reply('regions',[1]);expect(await answer).toEqual([1]);
 });
 it('cancels pending secret input, removes browser authorization material and rejects late success',async()=>{
  const flow=loginFlow();
  await flow.interaction.notify({type:'openUrl',url:'https://accounts.example.test/authorize?state=fixture-state'});
  await flow.interaction.notify({type:'deviceCode',title:'Activate',code:'FIXTURE-CODE'});
  const answer=flow.interaction.ask({id:'secret',type:'password',label:'Credential',initialValue:'fixture-secret-never-echo'});
  const cancelled=expect(answer).rejects.toMatchObject({code:'provider_aborted'});
  await vi.waitFor(()=>expect(flow.snapshot().state).toBe('waiting'));
  expect(JSON.stringify(flow.snapshot())).not.toContain('fixture-secret-never-echo');
  flow.cancel();await cancelled;
  flow.finish({id:'late-connection'},'late-connection');
  expect(flow.controller.signal.aborted).toBe(true);
  expect(flow.snapshot()).toMatchObject({state:'cancelled',error:{code:'provider_aborted'}});
  expect(flow.snapshot().prompt).toBeUndefined();expect(flow.snapshot().url).toBeUndefined();expect(flow.snapshot().deviceCode).toBeUndefined();expect(flow.snapshot().connection).toBeUndefined();
  await expect(flow.reply('secret','fixture-late-answer')).rejects.toMatchObject({code:'provider_aborted'});
 });
 it('rechecks live owner authority before consuming a reply and cancels a revoked flow',async()=>{
  vi.useFakeTimers();let current=true;
  const flow=loginFlow({assertCurrent:async()=>{if(!current)throw new AppError('unauthorized','Owner session revoked',401);}});
  const answer=flow.interaction.ask({id:'consent',type:'confirm',label:'Continue?'});
  const cancelled=expect(answer).rejects.toMatchObject({code:'provider_aborted'});
  await vi.waitFor(()=>expect(flow.snapshot().state).toBe('waiting'));
  current=false;
  await expect(flow.reply('consent',true)).rejects.toMatchObject({code:'unauthorized'});
  await vi.advanceTimersByTimeAsync(1000);await cancelled;
  expect(flow.snapshot().state).toBe('cancelled');
 });
 it('expires an unanswered login and revokes any later provider interaction',async()=>{
  vi.useFakeTimers();const flow=loginFlow();
  const answer=flow.interaction.ask({id:'code',type:'text',label:'Authorization code'});
  const expired=expect(answer).rejects.toMatchObject({code:'auth_flow_expired'});
  await vi.waitFor(()=>expect(flow.snapshot().state).toBe('waiting'));
  await vi.advanceTimersByTimeAsync(600000);await expired;
  expect(flow.snapshot()).toMatchObject({state:'cancelled',error:{code:'auth_flow_expired'}});
  await expect(flow.interaction.notify({type:'openUrl',url:'https://accounts.example.test/authorize'})).rejects.toMatchObject({code:'auth_flow_expired'});
 });
 it('blocks a cancelled connection before creating credential files',async()=>{
  const {runtime,privateRoot}=await isolatedRuntime(),flow=loginFlow();flow.cancel();
  await expect(runtime.connect({providerId:'google-vertex',methodId:'service-account',serviceAccount:{type:'service_account',project_id:'fixture-project'}},flow.interaction,{signal:flow.controller.signal,assertCurrent:()=>flow.assertCurrent()})).rejects.toMatchObject({code:'provider_aborted'});
  await expect(readdir(privateRoot)).rejects.toMatchObject({code:'ENOENT'});
 });
 it.each(['NODE_OPTIONS','OPENCLAW_CONFIG_PATH','AWS_SHARED_CREDENTIALS_FILE','GOOGLE_APPLICATION_CREDENTIALS'])('rejects ambient process or credential-file injection through %s',async key=>{
  const {runtime,privateRoot}=await isolatedRuntime(),flow=loginFlow();
  await expect(runtime.connect({providerId:'openai',methodId:'api-key',environment:{[key]:'/fixture/never-import'}},flow.interaction,{signal:flow.controller.signal,assertCurrent:()=>flow.assertCurrent()})).rejects.toMatchObject({code:'provider_environment_invalid'});
  await expect(readdir(privateRoot)).rejects.toMatchObject({code:'ENOENT'});
 });
});

describe('sandbox model request validation',()=>{
 function replayRequest(extension:Record<string,unknown>){return {context:{messages:[{role:'assistant',content:[],api:'openai-responses',provider:'openai',model:'fixture-model',providerReplay:{v:1,type:'fixture-replay',data:'opaque-checkpoint',provider:'openai',api:'openai-responses',model:'fixture-model',...extension},usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:0}]},options:{maxTokens:10}};}
 it('accepts priority processing as the only service tier',()=>{
  const request=(serviceTier:unknown)=>({...replayRequest({}),options:{maxTokens:10,serviceTier}});
  expect(parseModelRequest(request('priority'),100).options).toMatchObject({serviceTier:'priority'});
  for(const tier of ['flex','default',true])expect(()=>parseModelRequest(request(tier),100)).toThrowError(expect.objectContaining({code:'invalid_input'}));
 });
 it.each(['opaque-encrypted-checkpoint',null])('preserves nullable provider-owned encrypted replay content %s',encryptedContent=>{
  const result=parseModelRequest(replayRequest({encryptedContent}),100);
  expect(result.context.messages[0]).toMatchObject({providerReplay:{encryptedContent}});
 });
 it('preserves the exact serialized ready compaction window without decoding or rewriting it',()=>{
  const output='[\n {"type":"compaction", "encrypted_content":"opaque-checkpoint"}\n]';
  const result=parseModelRequest(replayRequest({compactedWindow:{state:'ready',output}}),100);
  expect(result.context.messages[0]).toMatchObject({providerReplay:{compactedWindow:{state:'ready',output}}});
 });
 it.each([
  {encryptedContent:42},
  {compactedWindow:{state:'pending',output:'[]'}},
  {compactedWindow:{state:'ready',output:[]}},
  {compactedWindow:{state:'ready',output:'[]',headers:{authorization:'fixture-token'}}},
  {encryptedContent:'opaque-checkpoint',baseURL:'https://unselected.example.test'},
 ])('rejects unsupported replay extensions rather than enabling arbitrary passthrough %j',extension=>{
  expect(()=>parseModelRequest(replayRequest(extension),100)).toThrowError(expect.objectContaining({code:'invalid_input'}));
 });
 it('bounds serialized compaction replay independently of the outer JSON limit',()=>{
  expect(()=>parseModelRequest(replayRequest({compactedWindow:{state:'ready',output:'x'.repeat(8*1024*1024+1)}}),100)).toThrowError(expect.objectContaining({code:'invalid_input'}));
 });
 it.each([
  {headers:{authorization:'fixture-token'}},
  {baseURL:'https://unselected.example.test'},
  {baseUrl:'https://unselected.example.test'},
  {apiKey:'fixture-token'},
  {fetch:'untrusted-transport'},
 ])('rejects caller-selected transport or authentication options %j',options=>{
  expect(()=>parseModelRequest({context:{messages:[]},options},100)).toThrowError(expect.objectContaining({code:'invalid_input'}));
 });
 it('rejects transport configuration hidden in the model context',()=>{
  expect(()=>parseModelRequest({context:{messages:[],headers:{authorization:'fixture-token'}},options:{}},100)).toThrowError(expect.objectContaining({code:'invalid_input'}));
  expect(()=>parseModelRequest({context:{messages:[],baseUrl:'https://unselected.example.test'},options:{}},100)).toThrowError(expect.objectContaining({code:'invalid_input'}));
 });
 it('rejects inherited properties, prototype keys, accessors and executable values without invoking them',()=>{
  let getterCalled=false;
  const accessor={get messages(){getterCalled=true;return [];}};
  const poisoned=JSON.parse('{"messages":[],"__proto__":{"endpoint":"https://unselected.example.test"}}') as unknown;
  for(const context of [Object.create({messages:[]}),poisoned,accessor,{messages:[],tools:[{name:'unsafe',description:'unsafe',parameters:{type:'object',execute:()=>{}}}]}]){
   expect(()=>parseModelRequest({context,options:{}},100)).toThrowError(expect.objectContaining({code:'invalid_input'}));
  }
  expect(getterCalled).toBe(false);
 });
 it('applies the selected model/run token ceiling before any provider request',()=>{
  expect(()=>parseModelRequest({context:{messages:[]},options:{maxTokens:101}},100)).toThrowError(expect.objectContaining({code:'budget_exceeded'}));
  expect(()=>parseModelRequest({context:{messages:[{role:'user',content:42,timestamp:0}]},options:{}},100)).toThrowError(expect.objectContaining({code:'invalid_input'}));
 });
});
