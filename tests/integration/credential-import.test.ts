import {createServer,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import {AgentProfile} from '@agent-os/contracts';
import {parseCredentialImport} from '@agent-os/providers';
import {ModelConnectionService,registerModelConnectionRoutes} from '../../apps/control/src/model-connections.ts';
import Fastify from 'fastify';
import type {AuthService} from '../../apps/control/src/auth.ts';

const roots:string[]=[],services:ModelConnectionService[]=[];
const authority={assertCurrent:async()=>{}};
const selected=(record:unknown,providerId='openai')=>({format:'openclaw-auth-profiles',providerId,profileId:providerId+':selected',record});
afterEach(async()=>{for(const service of services.splice(0))await service.close();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function service(){const root=await mkdtemp(join(tmpdir(),'agent-os-selected-auth-'));roots.push(root);const models=new ModelConnectionService(join(root,'providers'));services.push(models);return {models,root};}

describe('selected owner credential import',()=>{
 it.each([
  selected({type:'api_key',provider:'openai',keyRef:{source:'exec',provider:'host',id:'secret'}}),
  selected({type:'api_key',provider:'openai',key:'fixture',extra:'unsupported'}),
  {format:'pi-auth',providerId:'openai',profileId:'openai',record:{type:'api_key',env:{OPENAI_API_KEY:'host-key'}}},
  selected({type:'oauth',provider:'openai',access:'fixture',refresh:'fixture',expires:1,tokenEndpoint:'https://arbitrary.example.test/token'}),
  {tokens:{access_token:'native-only'},OPENAI_API_KEY:null},
  {...selected({type:'api_key',provider:'openai',key:'fixture'}),path:'/Users/owner/.codex/auth.json'},
  selected({type:'api_key',provider:'openai',key:'x'.repeat(65537)}),
 ])('rejects malformed, executable and unsupported native-only credentials without echoing secrets',input=>{
  try{parseCredentialImport(input);throw new Error('Expected import rejection');}catch(error){expect(error).toMatchObject({code:'provider_import_invalid'});expect(String(error)).not.toContain('read-keychain');expect(String(error)).not.toContain('access_token');}
 });
 it.each(['!echo x','$HOME','${OPENAI_API_KEY}','prefix-$HOME'])('refuses Pi command/environment key references without resolving them: %s',key=>{
  expect(()=>parseCredentialImport({format:'pi-auth',providerId:'openai',profileId:'openai',record:{type:'api_key',key}})).toThrowError(expect.objectContaining({code:'provider_import_reference_invalid'}));
 });
 it('rejects mismatched provider identity rather than changing billing routes',()=>{
  expect(()=>parseCredentialImport(selected({type:'api_key',provider:'anthropic',key:'fixture'}))).toThrowError(expect.objectContaining({code:'provider_auth_identity_mismatch'}));
  expect(()=>parseCredentialImport({format:'pi-auth',providerId:'openai',profileId:'openai-codex',record:{type:'oauth',access:'fixture',refresh:'fixture',expires:1}})).toThrowError(expect.objectContaining({code:'provider_auth_identity_mismatch'}));
 });
 it('does not invoke accessors while validating direct runtime inputs',()=>{
  let called=false;expect(()=>parseCredentialImport({get record(){called=true;return {};}})).toThrow();expect(called).toBe(false);
 });
 it('accepts expired refreshable OAuth, but rejects expired non-refreshable tokens',()=>{
  const value=parseCredentialImport(selected({type:'oauth',provider:'openai',access:'fixture-expired',refresh:'fixture-refresh',expires:1,accountId:'fixture-account'}));
  expect(value.credential).toMatchObject({type:'oauth',expires:1,refresh:'fixture-refresh',accountId:'fixture-account'});
  expect(()=>parseCredentialImport(selected({type:'token',provider:'openai',token:'fixture-expired',expires:1}))).toThrowError(expect.objectContaining({code:'provider_reauthentication_required'}));
 });
 it('imports a portable official OpenAI refresh bundle as unverified without refreshing or inference',async()=>{
  const {models,root}=await service();const connection=await models.importCredential(selected({type:'oauth',provider:'openai',access:'fixture-expired-access',refresh:'fixture-unspent-refresh',expires:1,accountId:'fixture-account'}),authority);
  expect(connection).toMatchObject({providerId:'openai',methodId:'import-oauth',verification:'unverified'});expect(connection.verifiedAt).toBeUndefined();
  const output=JSON.stringify(await models.connections());expect(output).not.toContain('fixture-expired-access');expect(output).not.toContain('fixture-unspent-refresh');
  const stored=JSON.parse(await readFile(join(root,'providers',connection.id,'connection.json'),'utf8'));expect(stored.profiles).toHaveLength(1);expect(stored.profiles[0].credential.expires).toBe(1);
  await models.disconnect(connection.id,authority);expect(await readFile(join(root,'providers',connection.id,'connection.json'),'utf8')).not.toContain('fixture-unspent-refresh');
 },30000);
 it('refuses unsupported provider identities and native-only OAuth instead of API fallback',async()=>{
  const {models}=await service();
  await expect(models.importCredential(selected({type:'oauth',provider:'openai-codex',access:'fixture',refresh:'fixture',expires:1},'openai-codex'),authority)).rejects.toMatchObject({code:'provider_unavailable',status:422});
  expect((await models.connections()).items).toHaveLength(0);
 },30000);
 it('imports an inline Claude OAuth record because AgentOS refreshes it itself, and does not claim a plan the record lacks',async()=>{
  const {models}=await service();
  const connection=await models.importCredential(selected({type:'oauth',provider:'anthropic',access:'fixture-access',refresh:'fixture-refresh',expires:1},'anthropic'),authority);
  expect(connection).toMatchObject({providerId:'anthropic',methodId:'import-oauth',verification:'unverified',plan:{known:false}});
  expect(JSON.stringify(await models.connections())).not.toContain('fixture-refresh');
 },30000);
 it.each(['OPENAI_API_KEY','ollama-local','custom-local','oauth:openai'])('rejects SDK non-secret placeholders as imported API keys or tokens: %s',async key=>{
  const {models}=await service();
  await expect(models.importCredential(selected({type:'api_key',provider:'openai',key}),authority)).rejects.toMatchObject({code:'provider_import_reference_invalid',status:422});
  await expect(models.importCredential(selected({type:'token',provider:'openai',token:key}),authority)).rejects.toMatchObject({code:'provider_import_reference_invalid',status:422});
  expect((await models.connections()).items).toHaveLength(0);
 },30000);
 it('guards the private import route with owner mutation/CSRF authority and no-store responses',async()=>{
  const {models}=await service();let mutation=false;
  const principal={id:'owner:fixture',role:'owner'};
  const auth={requireOwnerMutation:async()=>{mutation=true;throw Object.assign(new Error('CSRF required'),{statusCode:403});},ownerPrincipal:async()=>principal,auth:{api:{getSession:async()=>({session:{id:'fixture-session'}})}}} as unknown as AuthService;
  const app=Fastify();registerModelConnectionRoutes(app,{models,auth});try{const reply=await app.inject({method:'POST',url:'/api/model-connections/import',payload:selected({type:'api_key',provider:'openai',key:'fixture-must-not-persist'})});expect(mutation).toBe(true);expect(reply.statusCode).toBe(403);expect(reply.headers['cache-control']).toBe('no-store');expect(reply.body).not.toContain('fixture-must-not-persist');expect((await models.connections()).items).toHaveLength(0);}finally{await app.close();}
 });
 it('streams only the selected local credential through the official runtime and fences reconnect/disconnect epochs',async()=>{
  const {models,root}=await service();const seen:string[]=[],seenPaths:string[]=[],responses=new Set<ServerResponse>();let hold=false;
  let entered=Promise.withResolvers<void>(),upstreamClosed=Promise.withResolvers<void>();
  const server=createServer(async(request,response)=>{
   seen.push(String(request.headers.authorization??''));
   seenPaths.push(request.url??'unknown');
   for await(const _chunk of request){}
   response.setHeader('content-type','application/json');
   if(request.url==='/api/tags'){response.end(JSON.stringify({models:[{name:'fixture-local:latest',model:'fixture-local:latest',details:{family:'fixture'},capabilities:['completion','tools']}]}));return;}
   if(request.url==='/api/show'){response.end(JSON.stringify({capabilities:['completion','tools'],model_info:{'fixture.context_length':4096}}));return;}
   if(request.url==='/api/chat'){
    response.setHeader('content-type','application/x-ndjson');
    if(hold){responses.add(response);const closed=upstreamClosed;response.on('close',()=>{responses.delete(response);closed.resolve();});response.write(JSON.stringify({model:'fixture-local:latest',message:{role:'assistant',content:'Fixture partial'},done:false})+'\n');entered.resolve();return;}
    response.end(JSON.stringify({model:'fixture-local:latest',message:{role:'assistant',content:'Fixture final'},done:false})+'\n'+JSON.stringify({model:'fixture-local:latest',message:{role:'assistant',content:''},done:true,done_reason:'stop',prompt_eval_count:1,eval_count:2})+'\n');return;
   }
   response.statusCode=404;response.end('{}');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
   const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
   const input={format:'pi-auth',providerId:'ollama',profileId:'ollama',record:{type:'api_key',key:'fixture-selected-key'},localEndpoint:`http://127.0.0.1:${address.port}`,allowPrivateNetwork:true};
   const connection=await models.importCredential(input,authority);expect(connection.verification).toBe('unverified');expect(seen).toHaveLength(0);
   for(const methodId of ['import-api_key','api-key'])await expect(models.start({providerId:'ollama',methodId},'owner:fixture','session:fixture',authority,connection.id)).rejects.toMatchObject({code:'provider_import_required',status:422});
   expect((await models.runtime.getConnection(connection.id)).status).toBe('configured');
   const discovered=await models.discover(connection.id,authority);expect(discovered.items.map(item=>item.id)).toContain('fixture-local:latest');
   const makeProfile=()=>AgentProfile.parse({harness:'pi',authMode:'connection',modelConnectionId:connection.id,provider:'ollama',model:'fixture-local:latest',modelSpec:discovered.items.find(item=>item.id==='fixture-local:latest'),systemPrompt:'Local fixture',imageDigest:'sha256:'+'a'.repeat(64)});
   const collect=async()=>{const events=[];for await(const event of models.stream(makeProfile(),{context:{messages:[{role:'user',content:'Fixture prompt',timestamp:Date.now()}]},options:{maxTokens:10}},{signal:new AbortController().signal,...authority}))events.push(event);return events;};
   const events=await collect();expect(events.some(event=>event.type==='done')).toBe(true);expect((await models.connections()).items[0]?.verification).toBe('inference_succeeded');
   expect(seen.filter(Boolean).every(header=>header==='Bearer '+input.record.key)).toBe(true);expect(seen.some(Boolean)).toBe(true);
   hold=true;const first=collect();const firstRejected=expect(first).rejects.toBeDefined();await entered.promise;
   const replacementKey='fixture-replaced-key';
   const replaced=await models.importCredential({...input,connectionId:connection.id,record:{type:'api_key',key:replacementKey}},authority);await firstRejected;await upstreamClosed.promise;expect(replaced.verification).toBe('unverified');
   // Only a completed replacement fences the new epoch; requests during validation may still use the prior epoch.
   const replacementStart=seen.length;
   await models.discover(connection.id,authority);
   entered=Promise.withResolvers<void>();upstreamClosed=Promise.withResolvers<void>();
   const second=collect();const secondRejected=expect(second).rejects.toBeDefined();await entered.promise;
   const replacementTraffic=seen.slice(replacementStart).map((header,index)=>({path:seenPaths[replacementStart+index],credential:header==='Bearer '+replacementKey?'replacement':header==='Bearer '+input.record.key?'previous':header?'unexpected':'absent'}));
   expect(replacementTraffic).toEqual(replacementTraffic.map(item=>({...item,credential:'replacement'})));
   await models.disconnect(connection.id,authority);await secondRejected;await upstreamClosed.promise;
   const count=seen.length;await expect(collect()).rejects.toMatchObject({code:'provider_not_configured'});expect(seen).toHaveLength(count);
   const persisted=await readFile(join(root,'providers',connection.id,'connection.json'),'utf8');expect(persisted).not.toContain('fixture-selected-key');expect(persisted).not.toContain('fixture-replaced-key');
   expect(JSON.stringify(await models.connections())).not.toContain('fixture-replaced-key');
  }finally{for(const response of responses)response.destroy();server.closeAllConnections();const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());await closed.promise;}
 },90000);
});
