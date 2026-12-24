import {afterEach,describe,expect,it,vi} from 'vitest';
import {AutomationService,type AutomationAgent} from '../../apps/control/src/automation.ts';
import {contentDestinations} from '../../apps/control/src/content-destinations.ts';
import {reportRoutes} from '../../apps/control/src/report-routes.ts';
import {chatHistoryTool,type ChatHistorySource} from '../../apps/control/src/chat-history.ts';

const local='11111111-1111-4111-8111-111111111111';
const other='22222222-2222-4222-8222-222222222222';
const source='33333333-3333-4333-8333-333333333333';
const project='44444444-4444-4444-8444-444444444444';
const channel='slack:C0001234';
const thread='discord:12345/23456/34567';
const session=(id=local)=>({id,title:'Owner session',channel:'console',parentSessionId:null,preview:'never expose this'});
const store=()=>{const values=new Map<string,string>();return {get:async(key:string)=>values.get(key),set:async(key:string,value:string)=>{values.set(key,value);}};};
const trigger={type:'event',event:'discord.message'};
const services:AutomationService[]=[];
afterEach(async()=>{for(const service of services.splice(0))await service.close();});

function fixture(agent?:AutomationAgent,now?:()=>Date){
 let ready=true,allowed=true,targets=[channel,thread,'slack:D0001234','telegram:123456'];
 const sent=vi.fn(async(_target:unknown,_text:string)=>{}),discordSend=vi.fn(async(_target:string,_text:string)=>{});
 const follow=vi.fn(async()=>{throw new Error('must not follow');}),notify=vi.fn(async()=>{});
 const reports=reportRoutes({slack:{status:()=>({enabled:true,state:ready?'ready':'error',allowedChannels:allowed?[{channelId:'C0001234',name:'reports'}]:[]}),send:sent},
  discord:{reportCheck:async()=>({label:'thread'}),reportSend:discordSend,reportFollow:follow}});
 const docs=[session(),{...session(other),title:'Not visible',externalRef:'guest'},{...session(source),origin:{kind:'dm'}}];
 const inbox=vi.fn(async(_id:string,_key:string,_text:string)=>{}),claims=new Set<string>();
 const destinations=contentDestinations({sessions:{list:async()=>docs,get:async id=>docs.find(item=>item.id===id)!,append:inbox},
  connectorTargets:async()=>targets,checkConnector:t=>reports.checkConnector(t),sendConnector:(t,text,auth)=>reports.sendConnector(t,text,auth),
  claim:async key=>{if(claims.has(key))return false;claims.add(key);return true;}});
 const memory=store();
 const make=async()=>{const service=new AutomationService({store:memory,liveRoot:'/fixture',timers:false,agent,notify,reports,destinations,now,
  projects:{find:id=>id===project?{id,slug:'p',name:'p',report:{route:thread,label:'legacy'}}:null}});
  services.push(service);await service.start();return service;};
 return {make,docs,destinations,inbox,sent,discordSend,follow,notify,disconnect:()=>{ready=false;},revoke:()=>{targets=[];},revokeConnector:()=>{allowed=false;}};
}

describe('scoped content forwarding (no network)',()=>{
 it('discovers only owner metadata and exact non-DM connector grants; claims duplicate delivery once',async()=>{
  const f=fixture();
  expect(await f.destinations.list()).toEqual([{destination:'session:'+local,label:'Owner session'},{destination:channel,label:channel},{destination:thread,label:thread}]);
  await expect(f.destinations.send('session:'+other,'hidden','x')).rejects.toThrow();
  const outcomes=await Promise.allSettled([f.destinations.send(thread,'report','one'),f.destinations.send(thread,'report','one')]);
  expect(outcomes.map(row=>row.status).sort()).toEqual(['fulfilled','rejected']);
  expect(f.discordSend).toHaveBeenCalledExactlyOnceWith('34567','report',expect.any(Function));
 });
 it('forwards a Discord-triggered notify to the selected session only, overriding origin and inherited report',async()=>{
  const f=fixture(),service=await f.make();
  const item=await service.create({name:'report',trigger,action:{type:'notify',message:'fixture result'},projectId:project,forwardTo:'session:'+local});
  await service.handleEvent({event:'discord.message',data:{channelId:'99999'},at:new Date().toISOString()});await service.idle();
  expect(service.historyOf(item.id).items[0]?.delivery).toBe('delivered');
  expect(f.inbox.mock.calls[0]?.[2]).toContain('fixture result');
  expect(f.notify).not.toHaveBeenCalled();expect(f.follow).not.toHaveBeenCalled();expect(f.discordSend).not.toHaveBeenCalled();
 });
 it('deduplicates the same scheduled occurrence across two scheduler instances',async()=>{
  let at='2026-12-23T08:59:00.000Z';
  const f=fixture(undefined,()=>new Date(at)),first=await f.make();
  await first.create({name:'scheduled',trigger:{type:'cron',expr:'0 9 * * *',timezone:'UTC'},action:{type:'notify',message:'scheduled body'},forwardTo:channel});
  const second=await f.make();at='2026-12-23T09:00:00.000Z';
  await Promise.all([first.tick(),second.tick()]);
  await Promise.all([first.idle(),second.idle()]);
  expect(f.sent).toHaveBeenCalledTimes(1);
  expect(f.notify).not.toHaveBeenCalled();
 });
 it.each(['disconnect','revoke','revokeConnector'] as const)('records %s as undelivered across restart without follow, origin or DM fallback',async revoke=>{
  const agent:AutomationAgent={createSession:async()=>({id:source}),getSession:async()=>session(source),submit:async()=>({runId:'run'}),
   completion:async()=>({state:'failed',finalText:null,errorMessage:'fixture failure body'})};
  const f=fixture(agent),service=await f.make();
  const item=await service.create({name:'report',trigger,action:{type:'agent',prompt:'fixture',sessionMode:'new'},projectId:project,forwardTo:channel,notify:{when:'always',target:'origin'}});
  f[revoke]();await service.handleEvent({event:'discord.message',data:{channelId:'99999'},at:new Date().toISOString()});await service.idle();
  expect(service.historyOf(item.id).items[0]).toMatchObject({status:'failed',delivery:'undelivered'});
  expect(f.follow).not.toHaveBeenCalled();expect(f.sent).not.toHaveBeenCalled();expect(f.notify).not.toHaveBeenCalled();expect(f.discordSend).not.toHaveBeenCalled();
  await service.close();const restored=await f.make();expect(restored.get(item.id).forwardTo).toBe(channel);
  expect(restored.historyOf(item.id).items[0]?.delivery).toBe('undelivered');
 });
 it('rechecks automation selection after a run already started, and does not redirect to a replacement',async()=>{
  let complete!:()=>void;
  const started=Promise.withResolvers<void>();
  const agent:AutomationAgent={createSession:async()=>({id:source}),getSession:async()=>session(source),submit:async()=>({runId:'run'}),
   completion:async()=>{await new Promise<void>(resolve=>{complete=resolve;started.resolve();});return {state:'succeeded',finalText:'result',errorMessage:null};}};
  const f=fixture(agent),service=await f.make();
  const item=await service.create({name:'report',trigger,action:{type:'agent',prompt:'fixture',sessionMode:'new'},forwardTo:channel});
  await service.runNow(item.id);await started.promise;await service.update(item.id,{forwardTo:'session:'+local});complete();await service.idle();
  expect(service.historyOf(item.id).items[0]?.delivery).toBe('undelivered');
  expect(f.inbox).not.toHaveBeenCalled();expect(f.notify).not.toHaveBeenCalled();expect(f.sent).not.toHaveBeenCalled();
 });
 it('grants only bounded exact channel text; denies aliases, attachments and mid-read revocation',async()=>{
  let grant:string|undefined='slack:C0001234';
  const read=vi.fn(async()=>({messages:[{id:'m',authorId:'private',authorName:'Private',bot:false,self:false,at:0,text:'recent text',replyTo:null,attachments:[]}]}));
  const input={action:'read',channel:grant};
  const chat:ChatHistorySource={platform:'slack',unavailable:()=>null,validChat:()=>true,validMessage:()=>true,allowedChannel:()=>true,isDm:()=>false,dmOf:async()=>null,read,files:vi.fn()};
  const tool=chatHistoryTool({sources:[chat],attachments:{save:vi.fn(),path:vi.fn()},getSession:async()=>{throw new Error('no fallback');},automationContext:()=>grant},
   {runId:'run',sessionId:source,role:'main',authority:()=>({requester:{kind:'automation',id:'auto'},taintedBy:undefined}),afterRun:()=>{}});
  for(const invalid of [{action:'read'},{...input,channel:'C0001234'},{...input,action:'attachments'},{...input,after:'m'}])expect(await tool.execute('x',invalid)).toHaveProperty('isError',true);
  expect(read).not.toHaveBeenCalled();
  const ok=await tool.execute('x',{...input,limit:100});expect(JSON.stringify(ok)).toContain('recent text');expect(JSON.stringify(ok)).not.toContain('Private');
  expect(read).toHaveBeenLastCalledWith({chatId:'C0001234',threadId:undefined},{limit:10},undefined);
  read.mockImplementationOnce(async()=>{grant=undefined;return {messages:[]};});expect(await tool.execute('x',input)).toHaveProperty('isError',true);
 });
});

it('stores local inbox content in SQLite without creating an executable run or event',async()=>{
 const {integrationFixture}=await import('./fixtures.ts');
 const {NativeAgentService}=await import('../../apps/control/src/native-agent.ts');
 const {scriptedModel}=await import('./native-model.ts');
 const {join}=await import('node:path');
 const fixture=await integrationFixture();
 try{
  const agent=new NativeAgentService(fixture.db,{home:fixture.config.home,workspaceRoot:join(fixture.config.home,'native-workspace'),protectedRoots:[fixture.config.privateDir],environment:{kind:'bare_metal',evidence:['fixture']},models:scriptedModel(()=>({text:'not called'})).api,store:fixture.store,audit:async()=>{}});
  try{
   const target=await agent.createSession({title:'local inbox'});
   await agent.appendForwardedContent(target.id,'fixture:1','inert text');
   await expect(agent.appendForwardedContent(target.id,'fixture:1','duplicate')).rejects.toThrow();
   expect(await agent.detail(target.id)).toMatchObject({runs:[],events:[],forwarded:[{content:'inert text'}]});
   await fixture.db.sql`UPDATE native_sessions SET archived_at=${new Date().toISOString()} WHERE id=${target.id}`;
   await expect(agent.appendForwardedContent(target.id,'fixture:2','revoked')).rejects.toThrow();
  }finally{await agent.close();}
 }finally{await fixture.close();}
});
