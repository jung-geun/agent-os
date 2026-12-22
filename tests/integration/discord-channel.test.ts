import {createServer,type IncomingMessage,type Server} from 'node:http';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {WebSocketServer,type WebSocket} from 'ws';
import type {NativeRunState} from '@agent-os/contracts/native-agent';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {channelPermissions,DiscordChannelService,invitePermissions} from '../../apps/control/src/discord-channel.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';

const TOKEN='fake-discord-bot-token-for-tests-only-not-a-real-token';
const BOT='999000111',OWNER='123456789',STRANGER='555666777';

/** A local stand-in for Discord's REST API and gateway. Nothing leaves the machine. */
class FakeDiscord {
 readonly posts:{channel:string;path:string;body:Record<string,unknown>|undefined}[]=[];
 /** First messages the bot sent in a DM: the recipient and the text. Kept apart from `posts`, which holds replies in a conversation. */
 readonly dms:{user:string;content:string}[]=[];
 dmRefusal?:number;
 /** Close code the gateway answers an identify with, so a bot that cannot connect there can still be tested. */
 refuseIdentify?:number;
 readonly identifies:Record<string,unknown>[]=[];
 readonly resumes:Record<string,unknown>[]=[];
 connections=0;
 rateLimitOnce=false;
 /** The servers the bot is in, its roles there and their channels; no `channels` means Discord refuses to show them. */
 guilds:{guild:Record<string,unknown>;roles:string[];channels?:Record<string,unknown>[]}[]=[];
 private socket?:WebSocket;private seq=0;
 readonly http:Server;readonly sockets:WebSocketServer;port=0;
 constructor(){
  this.http=createServer((request,response)=>void this.rest(request,response));
  this.sockets=new WebSocketServer({server:this.http});
  this.sockets.on('connection',socket=>{
   this.socket=socket;this.connections++;
   socket.send(JSON.stringify({op:10,d:{heartbeat_interval:600000}}));
   socket.on('message',raw=>{
    const frame=JSON.parse(String(raw)) as {op:number;d:Record<string,unknown>};
    if(frame.op===2&&this.refuseIdentify){socket.close(this.refuseIdentify);return;}
    if(frame.op===2){this.identifies.push(frame.d);this.send(0,'READY',{resume_gateway_url:'ws://127.0.0.1:'+this.port,session_id:'session-1',user:{id:BOT,username:'agentbot'}});}
    if(frame.op===6){this.resumes.push(frame.d);this.send(0,'RESUMED',{});}
    if(frame.op===1)socket.send(JSON.stringify({op:11}));
   });
  });
 }
 async listen(){await new Promise<void>(resolve=>this.http.listen(0,'127.0.0.1',resolve));this.port=(this.http.address() as {port:number}).port;}
 async close(){for(const client of this.sockets.clients)client.terminate();await new Promise(resolve=>this.sockets.close(resolve));await new Promise(resolve=>this.http.close(resolve));}
 get apiBase(){return 'http://127.0.0.1:'+this.port;}
 send(op:number,type:string|null,data:unknown){this.socket?.send(JSON.stringify({op,t:type,s:op===0?++this.seq:null,d:data}));}
 message(content:string,extra:Record<string,unknown>={}){
  const id=String(Math.floor(Math.random()*1e15)+1e15);
  this.send(0,'MESSAGE_CREATE',{id,channel_id:'4242424242',content,author:{id:OWNER},mentions:[],...extra});
  return id;
 }
 closeSocket(code:number){this.socket?.close(code);}
 private async rest(request:IncomingMessage,response:import('node:http').ServerResponse){
  const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);
  const text=Buffer.concat(chunks).toString('utf8'),url=request.url??'';
  if(request.headers.authorization!=='Bot '+TOKEN){response.writeHead(401).end('{}');return;}
  if(url==='/gateway/bot'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({url:'ws://127.0.0.1:'+this.port}));return;}
  if(url==='/users/@me'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:BOT,username:'agentbot'}));return;}
  if(url==='/users/@me/channels'){
   const recipient=String((JSON.parse(text) as {recipient_id?:unknown}).recipient_id);
   if(this.dmRefusal){response.writeHead(403,{'content-type':'application/json'}).end(JSON.stringify({code:this.dmRefusal,message:'Cannot send messages to this user'}));return;}
   response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:'77'+recipient}));return;
  }
  if(url==='/users/@me/guilds?limit=200'&&request.method==='GET'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(this.guilds.map(item=>item.guild)));return;}
  const guildPath=/^\/guilds\/(\d+)\/(members\/\d+|channels)$/.exec(url);
  if(guildPath&&request.method==='GET'){
   const found=this.guilds.find(item=>item.guild.id===guildPath[1]);
   if(!found?.channels){response.writeHead(403,{'content-type':'application/json'}).end(JSON.stringify({code:50001}));return;}
   response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(guildPath[2]==='channels'?found.channels:{roles:found.roles}));return;
  }
  const match=/^\/channels\/(\d+)\/(messages|typing)$/.exec(url);
  if(!match){response.writeHead(404).end('{}');return;}
  if(match[1]!.startsWith('77')&&match[2]==='messages'){this.dms.push({user:match[1]!.slice(2),content:String((JSON.parse(text) as {content?:unknown}).content)});response.writeHead(200,{'content-type':'application/json'}).end('{}');return;}
  if(this.rateLimitOnce&&match[2]==='messages'){this.rateLimitOnce=false;response.writeHead(429,{'content-type':'application/json'}).end(JSON.stringify({retry_after:0.05}));return;}
  this.posts.push({channel:match[1]!,path:match[2]!,body:text?JSON.parse(text) as Record<string,unknown>:undefined});
  response.writeHead(match[2]==='typing'?204:200,{'content-type':'application/json'}).end('{}');
 }
 replies(){return this.posts.filter(post=>post.path==='messages').map(post=>String(post.body?.content));}
}
class FakeAgent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 result:{state:NativeRunState;finalText:string|null;errorMessage:string|null;question:string|null}={state:'succeeded',finalText:'에이전트 답변',errorMessage:null,question:null};
 rejectWith?:Error;
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){
  if(this.rejectWith)throw this.rejectWith;
  this.submits.push(input);return {runId:randomUUID(),state:'queued' as const,position:0};
 }
 gate:Promise<void>|undefined;
 async completion(){await this.gate;return this.result;}
}

describe('Discord channel for the native agent',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:FakeAgent,service:DiscordChannelService,problems:string[];
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-channel-'));store=new PrivateStore(directory);await store.initialize();
  agent=new FakeAgent();problems=[];
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<200;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out waiting for '+what);};
 const connect=async(allowed:string[]=[OWNER])=>{await service.update({enabled:true,token:TOKEN,allowedUserIds:allowed});await until(()=>service.status().state==='ready','ready');};

 it('connects with the identify intents it needs and reports the bot without ever returning the token',async()=>{
  const status=await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  expect(JSON.stringify(status)).not.toContain(TOKEN);
  expect(status).toMatchObject({enabled:true,tokenSet:true,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
  expect(service.status()).toMatchObject({state:'ready',botName:'agentbot',error:null});
  expect(JSON.stringify(service.status())).not.toContain(TOKEN);
  expect(discord.identifies[0]).toMatchObject({token:TOKEN,intents:(1<<0)|(1<<9)|(1<<12)});
  // Direct messages and mentions carry their text without the privileged MESSAGE_CONTENT intent, so the portal needs no setting.
  expect((discord.identifies[0] as {intents:number}).intents&(1<<15)).toBe(0);
  const mode=(await stat(join(directory,'native-discord-token'))).mode&0o777;
  expect(mode).toBe(0o600);
 });

 it('answers an allowlisted direct message with the agent reply and the exact submit fields',async()=>{
  let finish!:()=>void;agent.gate=new Promise<void>(resolve=>{finish=resolve;});
  await connect();
  const id=discord.message('  서버 상태 알려줘  ');
  // While the agent works the sender sees the typing indicator; it stops when the reply is posted.
  await until(()=>discord.posts.some(item=>item.path==='typing'),'typing indicator');
  finish();
  await until(()=>discord.replies().length===1,'reply');
  expect(agent.submits).toEqual([{channel:'discord',externalRef:'4242424242',title:'서버 상태 알려줘',message:'서버 상태 알려줘',idempotencyKey:'discord:'+id,origin:{kind:'dm',channelId:'4242424242',userId:OWNER}}]);
  const post=discord.posts.find(item=>item.path==='messages')!;
  expect(post.body).toMatchObject({content:'에이전트 답변',allowed_mentions:{parse:[]},message_reference:{message_id:id}});
  expect(discord.posts.find(item=>item.path==='typing')!.channel).toBe('4242424242');
 });

 it('ignores everyone else completely: strangers, bots, itself, webhooks and an empty allowlist',async()=>{
  await connect();
  discord.message('들어와',{author:{id:STRANGER}});
  discord.message('봇 메시지',{author:{id:OWNER,bot:true}});
  discord.message('내가 한 말',{author:{id:BOT}});
  discord.message('웹훅',{webhook_id:'777888999'});
  discord.message('<@'+BOT+'>',{guild_id:'31313131',mentions:[{id:BOT}]});
  discord.message('주인 요청');
  await until(()=>agent.submits.length===1,'only the owner message');
  await new Promise(resolve=>setTimeout(resolve,150));
  expect(agent.submits.map(item=>item.message)).toEqual(['주인 요청']);
  expect(discord.posts.filter(post=>post.path==='messages')).toHaveLength(1);
  await service.update({enabled:true,allowedUserIds:[]});
  await until(()=>service.status().state==='ready','ready again');
  discord.message('아무도 허용되지 않음');
  await new Promise(resolve=>setTimeout(resolve,150));
  expect(agent.submits).toHaveLength(1);
 });

 it('needs a mention in a server channel and strips it',async()=>{
  await connect();
  discord.message('멘션 없는 서버 메시지',{guild_id:'31313131'});
  discord.message('<@'+BOT+'> 배포해줘',{guild_id:'31313131',mentions:[{id:BOT}]});
  discord.message('<@!'+BOT+'>   로그 보여줘',{guild_id:'31313131',mentions:[{id:BOT}]});
  await until(()=>agent.submits.length===2,'two mentioned messages');
  expect(agent.submits.map(item=>item.message)).toEqual(['배포해줘','로그 보여줘']);
 });

 it('runs a redelivered message only once',async()=>{
  await connect();
  const frame={id:'7777777777777',channel_id:'4242424242',content:'한 번만',author:{id:OWNER},mentions:[]};
  discord.send(0,'MESSAGE_CREATE',frame);discord.send(0,'MESSAGE_CREATE',frame);
  await until(()=>discord.replies().length>=1,'reply');
  await new Promise(resolve=>setTimeout(resolve,150));
  expect(agent.submits).toHaveLength(1);
  expect(agent.submits[0]!.idempotencyKey).toBe('discord:7777777777777');
 });

 it('splits a long reply into ordered chunks under the Discord limit, without mentions',async()=>{
  agent.result={state:'succeeded',finalText:Array.from({length:60},(_,index)=>'줄 '+index+' '+'가'.repeat(70)).join('\n'),errorMessage:null,question:null};
  await connect();
  discord.message('길게 답해줘');
  await until(()=>discord.replies().length>=3,'chunks');
  const chunks=discord.replies();
  expect(chunks.every(chunk=>chunk.length>0&&chunk.length<=1900)).toBe(true);
  expect(chunks.join('\n').replace(/\n+/g,'\n').trim()).toBe(agent.result.finalText!.trim());
  const messages=discord.posts.filter(post=>post.path==='messages');
  expect(messages.every(post=>JSON.stringify(post.body!.allowed_mentions)==='{"parse":[]}')).toBe(true);
  expect(messages[0]!.body).toHaveProperty('message_reference');
  expect(messages[1]!.body).not.toHaveProperty('message_reference');
 });
 it('never splits a surrogate pair',async()=>{
  agent.result={state:'succeeded',finalText:'😀'.repeat(3000),errorMessage:null,question:null};
  await connect();
  discord.message('이모지');
  await until(()=>discord.replies().length>=2,'chunks');
  const joined=discord.replies().join('');
  expect(joined).toBe('😀'.repeat(3000));
  expect(discord.replies().every(chunk=>!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
 });

 it('tells the sender in Korean when the run failed, was refused, or the message is too long',async()=>{
  agent.result={state:'failed',finalText:null,errorMessage:'credit_balance_exhausted',question:null};
  await connect();
  const failed=discord.message('실패할 요청');
  await until(()=>discord.replies().length===1,'failure notice');
  expect(discord.replies()[0]).toMatch(/실행 실패.*credit_balance_exhausted/);
  expect(discord.posts.find(post=>post.path==='messages')!.body).toMatchObject({message_reference:{message_id:failed,fail_if_not_exists:false}});
  const {AppError}=await import('@agent-os/contracts');
  agent.rejectWith=new AppError('native_agent_blocked','에이전트가 꺼져 있습니다.',409);
  discord.message('꺼진 상태');
  await until(()=>discord.replies().length===2,'blocked notice');
  expect(discord.replies()[1]).toBe('에이전트가 꺼져 있습니다.');
  agent.rejectWith=undefined;
  discord.message('가'.repeat(32001));
  await until(()=>discord.replies().length===3,'too long notice');
  expect(discord.replies()[2]).toMatch(/너무 깁니다/);
  // Only the first (failed) run was submitted: the refused and the oversized message never reached the agent.
  expect(agent.submits).toHaveLength(1);
 });

 it('retries a rate-limited post after the advertised delay',async()=>{
  await connect();
  discord.rateLimitOnce=true;
  discord.message('제한 걸린 응답');
  await until(()=>discord.replies().length===1,'reply after 429');
 });

 it('resumes the same session after a normal disconnect',async()=>{
  await connect();
  discord.message('끊기 전');
  await until(()=>agent.submits.length===1,'first message');
  discord.closeSocket(4000);
  await until(()=>discord.resumes.length===1,'resume');
  expect(discord.resumes[0]).toMatchObject({token:TOKEN,session_id:'session-1',seq:expect.any(Number)});
  expect(discord.identifies).toHaveLength(1);
  await until(()=>service.status().state==='ready','ready after resume');
  discord.message('끊긴 뒤');
  await until(()=>agent.submits.length===2,'message after resume');
 });

 it('stops on a fatal close code instead of reconnecting, and says what to fix',async()=>{
  await connect();
  discord.closeSocket(4014);
  await until(()=>service.status().state==='error','error state');
  expect(service.status().error).toContain('MESSAGE_CONTENT');
  const before=discord.connections;
  await new Promise(resolve=>setTimeout(resolve,500));
  expect(discord.connections).toBe(before);
 });

 it('reports a rejected token as an error and keeps the token out of every message',async()=>{
  await service.update({enabled:true,token:TOKEN.replace('tests-only','rejected-x'),allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='error','error state');
  expect(JSON.stringify(service.status())).not.toContain('XXXXXX');
  expect(problems.join(' ')).not.toContain('XXXXXX');
 });

 it('requires a token to switch on, validates input, and can disable and clear',async()=>{
  await expect(service.update({enabled:true,allowedUserIds:[OWNER]})).rejects.toMatchObject({status:422});
  await expect(service.update({enabled:false,allowedUserIds:['not-a-snowflake']})).rejects.toMatchObject({status:422});
  await expect(service.update({enabled:false,allowedUserIds:[],extra:1})).rejects.toMatchObject({status:422});
  await connect();
  expect((await service.update({enabled:false,allowedUserIds:[OWNER]})).state).toBe('off');
  expect(service.status().tokenSet).toBe(true);
  expect((await service.update({enabled:false,clearToken:true,allowedUserIds:[OWNER]})).tokenSet).toBe(false);
  await expect(service.update({enabled:true,allowedUserIds:[OWNER]})).rejects.toMatchObject({status:422});
 });

 it('sends each allowed user one first message when the settings are saved, and not again for someone already greeted',async()=>{
  const second='222333444';
  expect(service.status().greetings).toEqual([]);
  const saved=await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  expect(saved.greetings).toEqual([{userId:OWNER,state:'pending',detail:expect.any(String)}]);
  await until(()=>service.status().greetings[0]?.state==='sent','first message');
  expect(discord.dms).toEqual([{user:OWNER,content:expect.stringContaining('AgentOS 에이전트가 이 대화(DM)에 연결되었습니다')}]);
  expect(discord.dms[0]!.content).not.toContain(TOKEN);
  // The greeting is not a conversation turn: nothing was sent to the agent and nothing was posted as a reply.
  expect(agent.submits).toEqual([]);
  expect(discord.replies()).toEqual([]);
  // Saving again, or Control restarting, does not message the same person again; a newly added person is greeted.
  await service.update({enabled:true,allowedUserIds:[OWNER,second]});
  await until(()=>service.status().greetings.every(item=>item.state!=='pending'),'second save');
  expect(service.status().greetings).toMatchObject([{userId:OWNER,state:'already'},{userId:second,state:'sent'}]);
  expect(discord.dms.map(item=>item.user)).toEqual([OWNER,second]);
  await service.close();
  const restarted=new DiscordChannelService(store,agent,{apiBase:discord.apiBase});
  try{
   await restarted.start();
   await until(()=>restarted.status().state==='ready','ready after restart');
   await new Promise(resolve=>setTimeout(resolve,150));
   expect(discord.dms).toHaveLength(2);
   expect(restarted.status().greetings).toEqual([]);
   // Removed and added back, a person is greeted again.
   await restarted.update({enabled:true,allowedUserIds:[second]});
   await until(()=>restarted.status().greetings[0]?.state==='already','kept user');
   await restarted.update({enabled:true,allowedUserIds:[OWNER,second]});
   await until(()=>restarted.status().greetings.every(item=>item.state!=='pending'),'re-added');
   expect(discord.dms.map(item=>item.user)).toEqual([OWNER,second,OWNER]);
  }finally{await restarted.close();}
 });

 it('sends the first message even when the gateway cannot connect, and offers a link to add the bot to a server',async()=>{
  discord.refuseIdentify=4004;
  const saved=await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  expect(saved.inviteUrl).toBeNull();
  await until(()=>service.status().greetings[0]?.state==='sent','first message without a gateway');
  expect(discord.dms.map(item=>item.user)).toEqual([OWNER]);
  await until(()=>service.status().state==='error','gateway error');
  const url=new URL(service.status().inviteUrl!);
  expect(url.origin+url.pathname).toBe('https://discord.com/oauth2/authorize');
  expect(Object.fromEntries(url.searchParams)).toEqual({client_id:BOT,scope:'bot',permissions:invitePermissions});
  // Replies, threads for child agents and messages in them.
  expect(BigInt(invitePermissions)&((1n<<11n)|(1n<<35n)|(1n<<38n))).toBe((1n<<11n)|(1n<<35n)|(1n<<38n));
  // Forum posts and threads someone else started: rename/archive (Manage Threads), forum tags (Manage Channels), pins (Manage Messages), private threads, cards (Embed Links).
  const manage=(1n<<4n)|(1n<<13n)|(1n<<14n)|(1n<<34n)|(1n<<36n);
  expect(BigInt(invitePermissions)&manage).toBe(manage);
  expect(BigInt(invitePermissions)&(1n<<3n)).toBe(0n); // never Administrator
  expect(JSON.stringify(service.status())).not.toContain(TOKEN);
 });

 it('says why Discord refused the first message, keeps working, and tries again on the next save',async()=>{
  discord.dmRefusal=50007;
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().greetings[0]?.state==='failed','refused');
  expect(service.status().greetings[0]!.detail).toContain('같은 서버');
  expect(service.status().inviteUrl).toContain('client_id='+BOT);
  expect(JSON.stringify(service.status())).not.toContain(TOKEN);
  expect(service.status().state).toBe('ready');
  // The refusal is no reason to stop answering: a message from the user still reaches the agent.
  discord.message('그래도 말할게');
  await until(()=>agent.submits.length===1,'message still handled');
  discord.dmRefusal=undefined;
  await service.update({enabled:true,allowedUserIds:[OWNER]});
  await until(()=>service.status().greetings[0]?.state==='sent','sent after retry');
  expect(discord.dms.map(item=>item.user)).toEqual([OWNER]);
 });

 it('restores its saved configuration and reconnects after Control restarts',async()=>{
  await connect();
  await service.close();
  const restarted=new DiscordChannelService(store,agent,{apiBase:discord.apiBase});
  try{
   await restarted.start();
   await until(()=>restarted.status().state==='ready','ready after restart');
   expect(restarted.status()).toMatchObject({enabled:true,tokenSet:true,allowedUserIds:[OWNER]});
  }finally{await restarted.close();}
 });

 describe('server channel picker',()=>{
  const GUILD='31313131',ROLE='40404040',view=1n<<10n,send=1n<<11n,threads=(1n<<35n)|(1n<<38n);
  const ow=(id:string,type:number,allow:bigint,deny:bigint)=>({id,type,allow:String(allow),deny:String(deny)});
  beforeEach(()=>{
   discord.guilds=[
    {guild:{id:GUILD,name:'내 서버',permissions:String(view|send|threads)},roles:[ROLE],channels:[
     {id:'50000001',type:4,name:'작업',position:1},
     {id:'50000002',type:0,name:'agent',position:0,parent_id:'50000001'},
     // Read only for @everyone, but the bot's role may send again.
     {id:'50000003',type:0,name:'공지',position:1,parent_id:'50000001',permission_overwrites:[ow(GUILD,0,0n,send),ow(ROLE,0,send,0n)]},
     // Read only for the bot itself, whatever its role says.
     {id:'50000004',type:0,name:'readonly',position:2,parent_id:'50000001',permission_overwrites:[ow(ROLE,0,send,0n),ow(BOT,1,0n,send|threads)]},
     {id:'50000005',type:0,name:'secret',position:3,permission_overwrites:[ow(GUILD,0,0n,view)]},
     {id:'50000006',type:2,name:'voice',position:4},
     // A private forum the bot was not added to (2026-12-14): listed, disabled, with the reason.
     {id:'50000007',type:15,name:'tasks',position:5,permission_overwrites:[ow(GUILD,0,0n,view)]},
    ]},
    {guild:{id:'32323232',name:'막힌 서버',permissions:String(view|send)},roles:[]},
   ];
  });

  it('computes channel permissions in Discord order, with administrators bypassing overrides',()=>{
   expect(channelPermissions(view|send,GUILD,BOT,[ROLE],[ow(GUILD,0,0n,send)])&send).toBe(0n);
   expect(channelPermissions(view|send,GUILD,BOT,[ROLE],[ow(GUILD,0,0n,send),ow(ROLE,0,send,0n)])&send).toBe(send);
   expect(channelPermissions(view|send,GUILD,BOT,[ROLE],[ow(ROLE,0,send,0n),ow(BOT,1,0n,send)])&send).toBe(0n);
   expect(channelPermissions(1n<<3n,GUILD,BOT,[],[ow(GUILD,0,0n,view|send)])&(view|send)).toBe(view|send);
  });

  it('refuses before the bot is connected, then lists the text channels with what the bot may do there (the ones it cannot see disabled)',async()=>{
   await expect(service.channels()).rejects.toMatchObject({status:409});
   await connect();
   const list=await service.channels();
   expect(list.guilds).toEqual([
    {id:GUILD,name:'내 서버',error:null,channels:[
     {id:'50000005',name:'secret',category:null,canSend:false,canThread:false,canView:false},
     {id:'50000007',name:'tasks',category:null,canSend:false,canThread:false,canView:false,forum:true},
     {id:'50000002',name:'agent',category:'작업',canSend:true,canThread:true},
     {id:'50000003',name:'공지',category:'작업',canSend:true,canThread:true},
     {id:'50000004',name:'readonly',category:'작업',canSend:false,canThread:false},
    ]},
    {id:'32323232',name:'막힌 서버',channels:[],error:expect.any(String)},
   ]);
   expect(JSON.stringify(list)).not.toContain(TOKEN);
  });
 });
});
