import {randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {defaultRolePolicies,runRoles,type RunRole} from '@agent-os/contracts/run-policy';
import {StudioSavedEvent} from '@agent-os/contracts/studio';
import {restoresSecrets} from '../../apps/control/src/llm-redaction.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {optionalTools} from '../../apps/control/src/native-prompt.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {allowTool} from '../../apps/control/src/run-policy.ts';
import {trustOf} from '../../apps/control/src/run-taint.ts';
import {StudioStore} from '../../apps/control/src/studio-store.ts';
import {installStudio,mayUseStudio,studioGuide,studioRedact,studioTools} from '../../apps/control/src/studio-tools.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,type Turn} from './native-model.ts';

/* The agent's artifact tools: who gets them, what they store and answer, secrets, the chat event (studio-tools.ts, docs/artifacts.md). */
const names=['artifact_create','artifact_update','artifact_read','artifact_list'];
// Built from pieces, so no text with a secret's shape is in the repository.
const shaped=['gh','p_','Ab12'.repeat(9)].join(''),exact=['plain','words','77'].join('-');
const picture='data:image/png;base64,'+'Qk1Xy9Zz'.repeat(12)+'+/AAAA==';

describe('studio tools',()=>{
 let f:IntegrationFixture,store:StudioStore;
 beforeEach(async()=>{f=await integrationFixture();store=new StudioStore(f.db);},60_000);
 afterEach(async()=>{await f?.close();},60_000);
 const context=(role:RunRole,saved:unknown[]=[]):NativeRunContext=>({runId:null as unknown as string,sessionId:null as unknown as string,role:'main',
  authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{},runRole:()=>role,artifactSaved:async event=>{saved.push(event);}});
 const all=(run:NativeRunContext)=>studioTools({store,origin:'https://console.example',knownSecrets:()=>[exact]},run);
 const toolsFor=(run:NativeRunContext)=>async(name:string,args:unknown)=>{
  const result=await all(run).find(tool=>tool.name===name)!.execute('call',args as never);
  return {text:(result.content[0] as {text:string}).text,details:result.details as Record<string,unknown>};
 };

 it('are for owner and manager runs only: hidden by the policy and refused by the tool',async()=>{
  expect(all(context('owner')).map(tool=>tool.name)).toEqual(names);
  for(const role of runRoles){
   const allowed=role==='owner'||role==='manager',call=toolsFor(context(role));
   expect(mayUseStudio(context(role)),role).toBe(allowed);
   for(const name of names){
    expect(allowTool(defaultRolePolicies[role],role,name,{guestChatOnly:false}).allow,role+' '+name).toBe(allowed);
    // An owner's extraAllow for guests or members never opens the library.
    if(!allowed)expect(allowTool({...defaultRolePolicies[role],tools:{allow:['read','write-own'],extraAllow:names}},role,name,{guestChatOnly:false}).allow).toBe(false);
   }
   if(allowed){await call('artifact_list',{});continue;}
   const calls:[string,unknown][]=[['artifact_list',{}],['artifact_create',{title:'t',kind:'web',content:'x'}],['artifact_read',{id:randomUUID()}],['artifact_update',{id:randomUUID(),content:'x'}]];
   for(const [name,args] of calls)await expect(call(name,args),role+' '+name).rejects.toMatchObject({status:403});
  }
  // Without a computed role: a manager's own run, nobody less steered in.
  const bare=(requester:unknown,taintedBy?:unknown)=>({authority:()=>({requester,taintedBy})}) as unknown as NativeRunContext;
  expect(mayUseStudio(bare({kind:'owner'}))).toBe(true);
  expect(mayUseStudio(bare({kind:'owner'},null))).toBe(false);
  expect(mayUseStudio(bare({kind:'automation',id:'a'}))).toBe(false);
  expect(mayUseStudio(bare(null))).toBe(false);
  expect((await store.list({archived:'all'})).total).toBe(0);
 });

 it('are optional tools behind one prompt line; what they read counts as untrusted; none shares, changes readers or deletes',()=>{
  for(const name of names){
   expect(optionalTools[name],name).toBeTruthy();
   expect(restoresSecrets(name),name).toBe(false);
  }
  expect(names.map(trustOf)).toEqual(['trusted','trusted','untrusted','untrusted']);
  expect(studioGuide.trim().split('\n')).toHaveLength(1);
  expect(studioGuide.length).toBeLessThan(180);
  for(const tool of all(context('owner')))expect(Object.keys((tool.parameters as {properties:object}).properties).join(' ')).not.toMatch(/delete|share|reader|confirm/i);
 });

 it('create, edit, read and list with ids and console links, and report each saved version',async()=>{
  const saved:unknown[]=[],call=toolsFor(context('manager',saved));
  const made=await call('artifact_create',{title:'설명',kind:'web',files:{'index.html':'<h1>하나</h1>','a.css':'h1{color:red}'}}),id=String(made.details.artifactId);
  const link='https://console.example/studio/'+id;
  expect(made.details).toEqual({artifactId:id,version:1,changed:true,link});
  expect(made.text).toContain('id: '+id);
  expect(made.text).toContain('link: '+link);
  expect((await call('artifact_update',{id,edits:[{oldText:'하나',newText:'둘'}],baseVersion:1})).details).toMatchObject({version:2,changed:true});
  expect((await call('artifact_update',{id,edits:[{oldText:'둘',newText:'둘'}]})).details).toMatchObject({version:2,changed:false});
  const event={artifactId:id,title:'설명',kind:'web',path:'/studio/'+id};
  expect(saved.map(item=>StudioSavedEvent.parse(item))).toEqual([{...event,version:1,action:'created'},{...event,version:2,action:'updated'}]);
  expect((await store.get(id)).versions.map(item=>item.author)).toEqual(['agent','agent']);
  const read=(await call('artifact_read',{id})).text;
  expect(read).toContain('<h1>둘</h1>');
  expect(read).toContain('h1{color:red}');
  expect((await call('artifact_read',{id,version:1,path:'index.html'})).text).toContain('하나');
  await expect(call('artifact_read',{id,path:'none'})).rejects.toMatchObject({status:404});
  expect((await call('artifact_list',{search:'설명'})).text).toContain(id);
  expect((await call('artifact_list',{search:'없음'})).text).toBe('No artifacts found.');
  await expect(call('artifact_create',{title:'d',kind:'data',content:'{}'})).rejects.toThrow(/"columns"/);
  // A long file comes in pieces.
  const long=String((await call('artifact_create',{title:'긴 글',kind:'code',content:'a '.repeat(30_000)+'END'})).details.artifactId);
  const first=(await call('artifact_read',{id:long})).text;
  expect(first).toContain('next offset 50000');
  expect(first).not.toContain('END');
  expect((await call('artifact_read',{id:long,path:'main.txt',offset:50_000})).text).toContain('END');
 });

 it('masks secrets before storing and when reading, and leaves embedded images whole',async()=>{
  const call=toolsFor(context('owner'));
  const {details}=await call('artifact_create',{title:'키 '+shaped,kind:'web',note:exact,content:'<p>'+shaped+'</p><p>'+exact+'</p><img src="'+picture+'">'}),id=String(details.artifactId);
  const stored=await store.read(id);
  expect(JSON.stringify(stored)).not.toContain(shaped);
  expect(JSON.stringify(stored)).not.toContain(exact);
  expect(stored.content.files['index.html']).toContain(picture);
  // A secret put together by several edits is caught in the result.
  await call('artifact_update',{id,edits:[{oldText:'<img',newText:'<i>'+shaped.slice(0,10)+'</i><img'},{oldText:'</i>',newText:shaped.slice(10)+'</i>'}]});
  expect((await store.read(id)).content.version).toBe(2);
  expect(JSON.stringify(await store.read(id))).not.toContain(shaped);
  // The owner's own text stays as written, but does not reach the model through the tool.
  const mine=(await store.create({title:'내 메모',kind:'code',content:shaped+' '+exact},{author:'owner'})).artifact.id,read=(await call('artifact_read',{id:mine})).text;
  expect(read).not.toContain(shaped);
  expect(read).not.toContain(exact);
  expect((await store.read(mine)).content.files['main.txt']).toContain(shaped);
  const once=studioRedact('<b>'+shaped+'</b> '+picture,[exact]);
  expect(studioRedact(once,[exact])).toBe(once);
  // Known values are masked even inside embedded data.
  expect(studioRedact('data:image/png;base64,AAAAknownvalueAAAA',['knownvalue'])).not.toContain('knownvalue');
 });

 it('in real runs: the owner\'s run makes one (event, conversation, run), a hidden secret stays hidden, others are not offered the tools',async()=>{
  const workspace=join(f.config.home,'native-workspace');
  await mkdir(workspace,{recursive:true});
  const offered=new Map<string,{first:string[];system:string;loaded:string}>();
  let leaked=false;
  const model=scriptedModel((request):Turn=>{
   const text=JSON.stringify((request.context as {messages:unknown[]}).messages),who=/WHO-(\w+)/.exec(text)?.[1]??'none',results=toolResults(request);
   if(text.includes(shaped))leaked=true;
   if(!results.length){
    offered.set(who,{first:toolNamesOf(request),system:systemPromptOf(request),loaded:''});
    return who==='guest'?{text:'hi'}:{tools:[{name:'tool_search',args:{names}}]};
   }
   offered.get(who)!.loaded=results[0]!.text;
   if(who!=='owner'||results.length>1)return {text:'done'};
   // The model writes the placeholder it was shown.
   const hidden=/HIDE (.secret:[a-z-]+:\d+.)/.exec(text)?.[1]??'no placeholder';
   return {tools:[{name:'artifact_create',args:{title:'그림 설명',kind:'web',content:'<p>'+hidden+'</p>'}}]};
  });
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  try{
   await service.start();
   installStudio(service,{store,origin:'https://console.example',knownSecrets:()=>[]});
   service.chatRoster=()=>({isAllowed:()=>true,isManager:userId=>userId==='mgr'});
   service.discordManager=userId=>userId==='mgr';
   await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
   const done=async(runId:string)=>{expect((await service.completion(runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');return runId;};
   const session=await service.createSession({}),runId=await done((await service.submit(session.id,{message:'WHO-owner explain, HIDE '+shaped,idempotencyKey:'k1'})).runId);
   for(const [who,userId,guest] of [['manager','mgr',false],['member','u1',false],['guest','g1',true]] as const){
    const origin={kind:'guild',channelId:'c-'+who,userId,...guest?{guest:true}:{}};
    await done((await service.submitExternal({channel:'discord',externalRef:'chan-'+who,message:'WHO-'+who+' hi',idempotencyKey:'k-'+who,sender:who,origin} as Parameters<NativeAgentService['submitExternal']>[0])).runId);
   }
   const auto=await service.createSession({});
   await done((await service.submit(auto.id,{message:'WHO-automation run',idempotencyKey:'automation:k'},{kind:'automation',id:'a1'})).runId);
   for(const who of ['owner','manager']){
    const seen=offered.get(who)!;
    expect(seen.first.filter(name=>names.includes(name)),who).toEqual([]);
    expect(seen.system,who).toContain(studioGuide.trim());
    expect(seen.loaded,who).toMatch(/^Loaded: .*artifact_create/);
   }
   for(const who of ['member','automation'])expect(offered.get(who)!.loaded,who).not.toMatch(/Loaded: [^\n]*artifact_/);
   expect(offered.get('guest')!.system).not.toContain('artifact');
   expect(leaked).toBe(false);
   const {items}=await store.list({archived:'all'});
   expect(items).toHaveLength(1);
   expect(items[0]).toMatchObject({title:'그림 설명',sessionId:session.id,runId});
   const id=items[0]!.id,text=(await store.read(id)).content.files['index.html']!;
   expect(text).toMatch(/secret:[a-z-]+:\d+/);
   expect(text).not.toContain(shaped);
   const event=(await service.detail(session.id)).events.find(item=>item.type==='artifact.saved');
   expect(event).toMatchObject({runId,payload:{artifactId:id,version:1,action:'created',path:'/studio/'+id}});
   // Deleting the conversation keeps the artifact.
   await service.sessionAdmin.delete(session.id,{confirm:true});
   expect((await store.get(id)).artifact).toMatchObject({sessionId:null,runId:null});
  }finally{await service.close();}
 },90_000);
});
