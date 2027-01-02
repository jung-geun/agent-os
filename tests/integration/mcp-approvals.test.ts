import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {McpApprovals,maskArgs} from '../../apps/control/src/mcp-approvals.ts';
import {McpServerService,registerMcpServerRoutes} from '../../apps/control/src/mcp-servers.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {DiscordMcpApprovals} from '../../apps/control/src/discord-mcp-approvals.ts';
import {TelegramChannelService} from '../../apps/control/src/telegram-channel.ts';
import {TelegramMcpApprovals} from '../../apps/control/src/telegram-mcp-approvals.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';
import {FakeTelegram,TELEGRAM_TOKEN} from './fake-telegram.ts';

/*
 * Approval of MCP tool calls (mcp-approvals.ts): a real stdio MCP server (mcp-fixture-server.mjs) marked "승인 필요", real stores on
 * disk, the real routes, and the Discord and Telegram channels against their fakes.
 */
const fixtureServer=fileURLToPath(new URL('./mcp-fixture-server.mjs',import.meta.url));
const SECRET='sk-approval-secret-value-4455';
const stdio=(extra:Record<string,unknown>={})=>({name:'guarded',transport:'stdio',command:process.execPath,args:[fixtureServer],requireApproval:true,tools:{allow:['echo'],deny:[]},...extra});
const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(done=>setTimeout(done,20));}throw new Error('timed out waiting for '+what);};
type Result={content:{text:string}[];isError?:boolean};
const gateway:NativeChannelGateway={submitExternal:async()=>{throw new Error('not used');},completion:async()=>({state:'succeeded',finalText:null,errorMessage:null,question:null})};

let dir='',store:PrivateStore,approvals:McpApprovals,service:McpServerService|undefined,audits:{type:string;payload:Record<string,unknown>}[];
const managers=new Set<string>();
const build=async(options:{waitMs?:number}={})=>{
 approvals=new McpApprovals(store,{audit:async(type,payload)=>{audits.push({type,payload});},isManager:(_kind,userId)=>managers.has(userId),...options});
 service=new McpServerService(store,{audit:async(type,payload)=>{audits.push({type,payload});},approvals});
 await service.start();
 return service;
};
const toolOf=async(run={runId:'run-1',sessionId:'sess-1',role:'main'},name='mcp__guarded__echo')=>(await service!.runTools({...run,requester:()=>({kind:'owner'})})).tools.find(tool=>tool.name===name)!;
const call=(tool:Awaited<ReturnType<typeof toolOf>>,args:Record<string,unknown>,signal?:AbortSignal)=>tool.execute('t-'+Math.random(),args,signal) as Promise<Result>;
const pendingCount=async(n:number)=>{await until(async()=>(await approvals.list()).items.length===n,n+' pending');return (await approvals.list()).items;};

beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'mcp-approvals-'));store=new PrivateStore(join(dir,'private'));await store.initialize();audits=[];managers.clear();});
afterEach(async()=>{await service?.close();service=undefined;await rm(dir,{recursive:true,force:true});});

describe('approval of MCP tool calls',()=>{
 it('waits for the owner, then runs the call once approved; the request shows masked arguments and is audited',async()=>{
  await build();
  await service!.create(stdio({env:[{name:'FIXTURE_SECRET',value:SECRET}]}));
  const running=call(await toolOf(),{text:'hello '+SECRET+' Bearer abcdefghijklmnop'});
  const [item]=await pendingCount(1);
  expect(item).toMatchObject({server:'guarded',tool:'echo',status:'pending',runId:'run-1',sessionId:'sess-1',origin:{kind:'owner'}});
  expect(item!.args).toContain('hello');expect(item!.args).not.toContain(SECRET);expect(item!.args).not.toContain('abcdefghijklmnop');
  // Still waiting: nothing ran.
  let settled=false;void running.then(()=>{settled=true;});await new Promise(done=>setTimeout(done,200));expect(settled).toBe(false);
  await approvals.decide(item!.id,{decision:'approve-once'},{kind:'owner'});
  const result=await running;
  expect(result.isError).toBeFalsy();expect(result.content[0]!.text).toContain('echo: hello');
  expect(audits.map(entry=>entry.type)).toEqual(expect.arrayContaining(['mcp_approval.requested','mcp_approval.approved','native_agent.mcp_call']));
  expect(audits.find(entry=>entry.type==='mcp_approval.approved')!.payload).toMatchObject({server:'guarded',tool:'echo',by:'웹 콘솔 소유자',mode:'approve-once'});
  expect((await approvals.list()).items).toHaveLength(0);
  // The next call asks again (once only).
  const second=call(await toolOf(),{text:'again'});
  await pendingCount(1);
  await approvals.decide((await approvals.list()).items[0]!.id,{decision:'deny'},{kind:'owner'});
  expect((await second).isError).toBe(true);
  // The secret never reached the stored request.
  expect(await readFile(join(dir,'private','mcp-approvals.json'),'utf8')).not.toContain(SECRET);
 },30000);

 it('gives the agent a clear refusal when the owner denies, with the reason',async()=>{
  await build();await service!.create(stdio());
  const running=call(await toolOf(),{text:'x'});
  const [item]=await pendingCount(1);
  await approvals.decide(item!.id,{decision:'deny',reason:'너무 위험함'},{kind:'owner'});
  const result=await running;
  expect(result.isError).toBe(true);expect(result.content[0]!.text).toMatch(/^Denied: the owner refused/);expect(result.content[0]!.text).toContain('너무 위험함');
  expect(result).toMatchObject({details:{permissionRefused:true}});
  expect(audits.find(entry=>entry.type==='mcp_approval.denied')!.payload).toMatchObject({reason:'너무 위험함'});
 },30000);

 it('never expires: the call ends unrun while the request stays open, and the same call later takes the answer once',async()=>{
  await build({waitMs:150});await service!.create(stdio());
  const tool=await toolOf(),first=await call(tool,{text:'x'});
  expect(first.isError).toBe(true);expect(first.content[0]!.text).toMatch(/not a refusal.*no time limit/);
  expect(first).toMatchObject({details:{permissionRefused:false}});
  const open=(await approvals.list()).items;expect(open).toHaveLength(1);
  await approvals.decide(open[0]!.id,{decision:'approve-once'},{kind:'owner'});
  expect((await call(tool,{text:'x'})).isError).not.toBe(true);
  // Approved once: one more identical call asks again.
  expect((await call(tool,{text:'x'})).content[0]!.text).toMatch(/not a refusal/);
  expect((await approvals.list()).items).toHaveLength(1);
 },30000);

 it('cancels the request when the run is cancelled',async()=>{
  await build();await service!.create(stdio());
  const controller=new AbortController();
  const running=call(await toolOf(),{text:'x'},controller.signal);
  const [item]=await pendingCount(1);
  controller.abort();
  await expect(running).rejects.toBeTruthy();
  expect(approvals.get(item!.id)).toMatchObject({status:'cancelled'});
  await expect(approvals.decide(item!.id,{decision:'approve-once'},{kind:'owner'})).rejects.toMatchObject({status:409});
  expect(audits.some(entry=>entry.type==='mcp_approval.cancelled')).toBe(true);
 },30000);

 it('applies a policy per tool: allow runs at once, approval waits, block is not offered; old configs follow the server default',async()=>{
  await build();
  // requireApproval is only the default: `echo` asks, `environment` is allowed without asking, `big` is blocked.
  const created=await service!.create(stdio({tools:{allow:[],deny:[]},toolPolicies:{environment:'allow',big:'block'}}));
  expect(created.toolPolicies).toEqual({environment:'allow',big:'block'});
  const names=(await service!.runTools({runId:'r',sessionId:'s',role:'main',requester:()=>({kind:'owner'})})).tools.map(tool=>tool.name);
  expect(names).toContain('mcp__guarded__echo');expect(names).toContain('mcp__guarded__environment');expect(names).not.toContain('mcp__guarded__big');
  // mcp_resources comes beside the server's tools (the fixture offers resources); it is no tool of the server.
  expect(service!.view(service!.configured()[0]!).status.toolCount).toBe(names.filter(name=>name.startsWith('mcp__guarded__')).length);
  const free=await call(await toolOf(undefined,'mcp__guarded__environment'),{});
  expect(free.isError).toBeFalsy();expect((await approvals.list()).items).toHaveLength(0);
  const asking=call(await toolOf(),{text:'ask'});
  const [item]=await pendingCount(1);
  expect(item).toMatchObject({server:'guarded',tool:'echo'});
  await approvals.decide(item!.id,{decision:'approve-always-this-tool'},{kind:'owner'});
  expect((await asking).content[0]!.text).toContain('echo: ask');
  // "이 세션 동안" is remembered for echo only: another tool of the server still follows its own policy.
  const test=await service!.test(created.id);
  expect(test.tools.find(tool=>tool.name==='big')).toMatchObject({policy:'block',policySet:true,agentName:null});
  expect(test.tools.find(tool=>tool.name==='echo')).toMatchObject({policy:'approval',policySet:false});
  // A policy removed again falls back to the server default, and a stored config without toolPolicies still loads.
  const raw=JSON.parse(await store.get('mcp-servers.json')??'{}') as {servers:Record<string,unknown>[]};
  for(const server of raw.servers)delete server.toolPolicies;
  await store.set('mcp-servers.json',JSON.stringify(raw));
  await service!.close();await build();
  expect(service!.configured()[0]!.toolPolicies).toEqual({});
  const after=(await service!.runTools({runId:'r',sessionId:'s',role:'main'})).tools.map(tool=>tool.name);
  expect(after).toContain('mcp__guarded__big');
 },30000);

 it('refuses a call at once when the tool was blocked after the run started',async()=>{
  await build();
  const created=await service!.create(stdio());
  const tool=await toolOf();
  await service!.update(created.id,stdio({toolPolicies:{echo:'block'}}));
  const result=await call(tool,{text:'nope'});
  expect(result.isError).toBe(true);expect(result.content[0]!.text).toContain('blocked');
  expect((await approvals.list()).items).toHaveLength(0);
 },30000);

 it('handles several requests of one run at once, and a session grant covers the same tool afterwards',async()=>{
  await build();await service!.create(stdio());
  const tool=await toolOf();
  const first=call(tool,{text:'one'}),second=call(tool,{text:'two'}),third=call(tool,{text:'three'});
  const items=await pendingCount(3);
  expect(new Set(items.map(item=>item.id)).size).toBe(3);
  const byText=(text:string)=>items.find(item=>item.args.includes(text))!;
  await approvals.decide(byText('one').id,{decision:'approve-once'},{kind:'owner'});
  await approvals.decide(byText('two').id,{decision:'deny'},{kind:'owner'});
  expect((await first).content[0]!.text).toContain('echo: one');
  expect((await second).isError).toBe(true);
  await approvals.decide(byText('three').id,{decision:'approve-always-this-tool'},{kind:'owner'});
  expect((await third).content[0]!.text).toContain('echo: three');
  // Later calls of that session need no request; another session still asks.
  expect((await call(tool,{text:'four'})).content[0]!.text).toContain('echo: four');
  expect((await approvals.list()).items).toHaveLength(0);
  const other=call(await toolOf({runId:'run-2',sessionId:'sess-2',role:'main'}),{text:'five'});
  await pendingCount(1);
  await approvals.decide((await approvals.list()).items[0]!.id,{decision:'deny'},{kind:'owner'});
  await other;
 },30000);

 it('lets only the owner or a manager decide, and the first decision wins',async()=>{
  await build();await service!.create(stdio());
  managers.add('111');
  const running=call(await toolOf(),{text:'x'});
  const [item]=await pendingCount(1);
  await expect(approvals.decide(item!.id,{decision:'approve-once'},{kind:'discord',userId:'222'})).rejects.toMatchObject({status:403});
  await expect(approvals.decide(item!.id,{decision:'approve-once'},{kind:'telegram',userId:'111'})).resolves.toBeTruthy();
  await running;
  await expect(approvals.decide(item!.id,{decision:'deny'},{kind:'owner'})).rejects.toMatchObject({status:409});
  expect(approvals.get(item!.id)).toMatchObject({status:'approved',decision:{by:{kind:'telegram',userId:'111'}}});
 },30000);

 it('keeps a pending request across a restart; a resumed run adopts it instead of asking twice',async()=>{
  await build();await service!.create(stdio());
  const first=call(await toolOf(),{text:'restart me'});
  const [item]=await pendingCount(1);
  // The old process goes away (its run is gone with it).
  await service!.close();service=undefined;
  void first.catch(()=>undefined);
  await build();
  const listed=(await approvals.list()).items;
  expect(listed.map(entry=>entry.id)).toEqual([item!.id]);
  expect(listed[0]!.args).toContain('restart me');
  // A resumed run asks for the very same call again: no second request, the same one is waited on.
  const resumed=call(await toolOf({runId:'run-after-restart',sessionId:'sess-1',role:'main'}),{text:'restart me'});
  await new Promise(done=>setTimeout(done,100));
  expect((await approvals.list()).items).toHaveLength(1);
  expect(approvals.get(item!.id)!.runId).toBe('run-after-restart');
  await approvals.decide(item!.id,{decision:'approve-once'},{kind:'owner'});
  expect((await resumed).content[0]!.text).toContain('echo: restart me');
 },30000);

 it('hands a decision made while nobody waited to the run that asks later (once)',async()=>{
  await build();await service!.create(stdio());
  const first=call(await toolOf(),{text:'late'});
  const [item]=await pendingCount(1);
  await service!.close();service=undefined;void first.catch(()=>undefined);
  await build();
  await approvals.decide(item!.id,{decision:'approve-once'},{kind:'owner'});
  expect((await call(await toolOf({runId:'r9',sessionId:'sess-1',role:'main'}),{text:'late'})).content[0]!.text).toContain('echo: late');
  const again=call(await toolOf({runId:'r10',sessionId:'sess-1',role:'main'}),{text:'late'});
  await pendingCount(1);
  await approvals.decide((await approvals.list()).items[0]!.id,{decision:'deny'},{kind:'owner'});
  expect((await again).isError).toBe(true);
 },30000);

 it('still refuses plainly when no approval store is connected',async()=>{
  service=new McpServerService(store);await service.start();await service.create(stdio());
  const result=await call((await service.runTools({runId:'r',sessionId:'s',role:'main'})).tools[0]!,{text:'x'});
  expect(result.isError).toBe(true);expect(result.content[0]!.text).toContain('requiring approval');
 },30000);

 it('masks secret keys, token-looking values, credentials in URLs and the server\'s own secrets',()=>{
  const text=maskArgs({password:'hunter2',nested:{apiKey:'abc12345',note:'call https://user:pw123@host.example/x with sk-abcdefghijklmnopqrstuv'},list:['Bearer abcdefgh12345678','plain'],cfg:'value '+SECRET+' end',long:'x'.repeat(2000)},[SECRET]);
  for(const leaked of ['hunter2','abc12345','pw123','sk-abcdefghijklmnopqrstuv','abcdefgh12345678',SECRET])expect(text).not.toContain(leaked);
  expect(text).toContain('plain');expect(text).toContain('***');expect(text.length).toBeLessThanOrEqual(1500);
 });
});

describe('MCP approval routes',()=>{
 let app:FastifyInstance;
 const who=(headers:Headers)=>{
  const kind=headers.get('x-who')??'';
  if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
  if(kind==='delegated')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
  if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
  throw new AppError('unauthorized','login required',401);
 };
 const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
 beforeEach(async()=>{
  await build();
  app=Fastify();app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.message}});
   return reply.code(500).send({message:String(error)});
  });
  registerMcpServerRoutes(app,{service:service!,auth});await app.ready();
 });
 afterEach(async()=>{await app.close();});
 const http=(method:'GET'|'POST',url:string,whoIs:string|null,body?:unknown)=>app.inject({method,url,headers:whoIs?{'x-who':whoIs}:{},...body!==undefined?{payload:body as object}:{}});

 it('list and decide for the owner only; a second decision is a conflict',async()=>{
  await service!.create(stdio());
  const running=call(await toolOf(),{text:'via web'});
  const [item]=await pendingCount(1);
  for(const whoIs of ['agent','delegated',null]){
   expect((await http('GET','/api/mcp/approvals',whoIs)).statusCode,'GET '+whoIs).toBe(whoIs===null?401:403);
   expect((await http('POST','/api/mcp/approvals/'+item!.id+'/decision',whoIs,{decision:'approve-once'})).statusCode,'POST '+whoIs).toBe(whoIs===null?401:403);
  }
  const listed=await http('GET','/api/mcp/approvals','owner');
  expect(listed.statusCode).toBe(200);expect(listed.headers['cache-control']).toBe('no-store');
  expect(listed.json().items[0]).toMatchObject({id:item!.id,server:'guarded',tool:'echo'});
  expect((await http('POST','/api/mcp/approvals/'+item!.id+'/decision','owner',{decision:'nope'})).statusCode).toBe(422);
  expect((await http('POST','/api/mcp/approvals/'+item!.id+'/decision','owner',{decision:'approve-always-this-tool'})).statusCode).toBe(200);
  expect((await running).content[0]!.text).toContain('echo: via web');
  expect((await http('POST','/api/mcp/approvals/'+item!.id+'/decision','owner',{decision:'deny'})).statusCode).toBe(409);
  expect((await http('POST','/api/mcp/approvals/00000000-0000-4000-8000-000000000001/decision','owner',{decision:'deny'})).statusCode).toBe(404);
 },30000);
});

describe('MCP approvals in Discord',()=>{
 const STRANGER='555555555',DM='77'+OWNER;
 let discord:FakeDiscord,channel:DiscordChannelService,card:DiscordMcpApprovals|undefined;
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  channel=new DiscordChannelService(store,gateway,{apiBase:discord.apiBase,editGapMs:5});
 });
 afterEach(async()=>{await card?.close();card=undefined;await channel.close();await discord.close();});
 const connect=async()=>{
  await build();await service!.create(stdio());
  card=new DiscordMcpApprovals(approvals,{isManager:userId=>channel.isManager(userId),intervalMs:30});
  channel.connectMcpApprovals(card);
  await channel.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,STRANGER],managerUserIds:[OWNER]});
  await until(()=>channel.status().state==='ready','ready');
 };
 const posted=async()=>{
  const find=()=>[...discord.messages.entries()].find(([,item])=>item.channel===DM&&item.content.includes('MCP 도구 승인'));
  await until(()=>!!find(),'approval message');
  const [id,message]=find()!;
  return {id,message,buttons:(message.body.components as {components:{label:string;custom_id:string}[]}[])[0]?.components??[]};
 };
 const cards=()=>discord.in(DM).filter(item=>item.body.components!==undefined&&item.content.length>0&&JSON.stringify(item.body).includes('mcpa:')||item.content.includes('MCP 도구 승인')||/승인됨|거부됨/.test(item.content));
 const callbackOf=async(interaction:string)=>{await until(()=>discord.callbacks.some(item=>item.id===interaction),'callback');return discord.callbacks.find(item=>item.id===interaction)!.body;};

 it('posts buttons to the manager DM; a non-manager is refused privately; one click decides, a second is "already handled"; the card shows the result',async()=>{
  await connect();
  const running=call(await toolOf(),{text:'discord '+SECRET,password:'pw-123456'});
  const {id,message,buttons}=await posted();
  expect(message.content).toContain('MCP 도구 승인 요청');
  expect(buttons.map(button=>button.label)).toEqual(['✅ 이번만','🔁 이 세션 동안','❌ 거부']);
  const embed=(message.body.embeds as {title:string}[])[0]!;
  expect(embed.title).toContain('guarded / echo');
  expect(JSON.stringify(embed)).not.toContain('pw-123456');
  // An allowed user who is no manager, and a stranger, cannot decide; the answer is ephemeral.
  for(const user of [STRANGER,'999999999']){
   const refused=await callbackOf(discord.interact(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},user,DM));
   expect(refused).toMatchObject({type:4,data:{flags:64}});expect(String((refused.data as {content:string}).content)).toContain('관리자');
  }
  expect((await approvals.list()).items).toHaveLength(1);
  // The manager approves; a double click only acts once.
  const first=discord.interact(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},OWNER,DM);
  const second=discord.interact(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},OWNER,DM);
  const results=[await callbackOf(first),await callbackOf(second)];
  expect(results.filter(body=>body.type===6)).toHaveLength(1);
  expect(results.filter(body=>body.type===4)).toHaveLength(1);
  expect((await running).content[0]!.text).toContain('echo: discord');
  // The result is shown first, then the decided request leaves the DM.
  await until(()=>discord.deleted.some(item=>item.message===id&&item.content.includes('승인됨')),'decided card gone');
  const last=discord.edits.filter(edit=>edit.message===id).at(-1)!.body;
  expect(last.components as unknown[]).toHaveLength(0);
  expect(JSON.stringify(last.embeds)).toContain('<@'+OWNER+'>');
  expect(audits.find(entry=>entry.type==='mcp_approval.approved')!.payload).toMatchObject({byKind:'discord',byUserId:OWNER});
  // Posted once only.
  expect(cards()).toHaveLength(0);expect(discord.deleted).toHaveLength(1);
  expect(discord.deleted.filter(item=>item.channel===DM)).toMatchObject([{message:id}]);
 },30000);

 it('denies with the ❌ button after a restart of the same card, and shows a decision made in the web',async()=>{
  await connect();
  const running=call(await toolOf(),{text:'a'});
  const {id,buttons}=await posted();
  // Restart: new store instances over the same files; the card is not posted again and its button still decides.
  await card!.close();await service!.close();service=undefined;void running.catch(()=>undefined);
  await build();
  card=new DiscordMcpApprovals(approvals,{isManager:userId=>channel.isManager(userId),intervalMs:30});
  channel.connectMcpApprovals(card);
  await new Promise(done=>setTimeout(done,150));
  expect(cards()).toHaveLength(1);
  await callbackOf(discord.interact(3,id,{custom_id:buttons[2]!.custom_id,component_type:2},OWNER,DM));
  await until(()=>discord.deleted.some(item=>item.message===id&&item.content.includes('거부됨')),'denied card gone');
  expect(discord.edits.filter(edit=>edit.message===id).at(-1)?.body.components).toEqual([]);
  expect(approvals.get(buttons[2]!.custom_id.split(':')[1]!)).toMatchObject({status:'denied',decision:{by:{kind:'discord',userId:OWNER}}});
  // A second request decided in the web: its card is edited to the result.
  const again=call(await toolOf({runId:'run-2',sessionId:'sess-1',role:'main'}),{text:'b'});
  await until(()=>cards().length===1&&discord.deleted.length===1,'second card, first already removed');
  const [item]=await pendingCount(1);
  await approvals.decide(item!.id,{decision:'approve-once'},{kind:'owner'});
  await again;
  await until(()=>discord.deleted.some(item=>item.message!==id&&item.content.includes('승인됨')),'web decision edited and removed');
  const decided=discord.deleted.find(item=>item.message!==id)!;
  expect(discord.edits.filter(edit=>edit.message===decided.message).at(-1)?.body.components).toEqual([]);
  expect(discord.deleted.filter(item=>item.channel===DM)).toHaveLength(2);
  expect(cards()).toHaveLength(0);
 },30000);
});

describe('MCP approvals in Telegram',()=>{
 const MANAGER=5123456789,FRIEND=70012345;
 let telegram:FakeTelegram,channel:TelegramChannelService,card:TelegramMcpApprovals|undefined;
 beforeEach(async()=>{
  telegram=new FakeTelegram();await telegram.listen();
  channel=new TelegramChannelService(store,gateway,{apiBase:telegram.apiBase,editGapMs:5,pollTimeoutSec:1});
 });
 afterEach(async()=>{await card?.close();card=undefined;await channel.close();await telegram.close();});

 it('sends inline buttons to the manager; a non-manager is refused; a click decides once and the message shows the result',async()=>{
  await build();await service!.create(stdio());
  card=new TelegramMcpApprovals(approvals,{isManager:userId=>channel.isManager(userId),intervalMs:30});
  channel.connectMcpApprovals(card);
  await channel.update({enabled:true,token:TELEGRAM_TOKEN,allowedUserIds:[String(MANAGER),String(FRIEND)],managerUserIds:[String(MANAGER)],allowedChats:[]});
  await until(()=>channel.status().state==='ready','ready');
  const running=call(await toolOf(),{text:'tg',token:'tok-fake-123456789'});
  await until(()=>telegram.sent(MANAGER).length>0,'card');
  const sent=telegram.sent(MANAGER)[0]!;
  expect(String(sent.body.text)).toContain('MCP 도구 승인 요청');expect(String(sent.body.text)).not.toContain('tok-fake-123456789');
  expect(telegram.sent(FRIEND)).toHaveLength(0);
  const keyboard=(sent.body.reply_markup as {inline_keyboard:{text:string;callback_data:string}[][]}).inline_keyboard[0]!;
  expect(keyboard.map(button=>button.text)).toEqual(['✅ 이번만','🔁 이 세션 동안','❌ 거부']);
  expect(keyboard.every(button=>button.callback_data.length<=64)).toBe(true);
  telegram.click(FRIEND,FRIEND,sent.messageId!,keyboard[0]!.callback_data);
  await until(()=>telegram.of('answerCallbackQuery').some(entry=>String(entry.body.text).includes('관리자')),'refusal');
  expect((await approvals.list()).items).toHaveLength(1);
  telegram.click(MANAGER,MANAGER,sent.messageId!,keyboard[1]!.callback_data);
  telegram.click(MANAGER,MANAGER,sent.messageId!,keyboard[1]!.callback_data);
  expect((await running).content[0]!.text).toContain('echo: tg');
  await until(()=>telegram.of('editMessageText').some(entry=>String(entry.body.text).includes('승인됨')),'edited');
  const edit=telegram.of('editMessageText').find(entry=>String(entry.body.text).includes('승인됨'))!;
  expect((edit.body.reply_markup as {inline_keyboard:unknown[]}).inline_keyboard).toHaveLength(0);
  await until(()=>telegram.of('answerCallbackQuery').some(entry=>String(entry.body.text).includes('이미 처리')),'already handled');
  expect(approvals.records()[0]).toMatchObject({status:'approved',decision:{mode:'approve-always-this-tool',by:{kind:'telegram',userId:String(MANAGER)}}});
 },30000);
});
