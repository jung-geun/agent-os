import {randomUUID} from 'node:crypto';
import {mkdir,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {isMessengerRef,NativeGoogleChatStatus} from '@agent-os/contracts/native-chat-channels';
import {statusbarChannel} from '@agent-os/contracts/native-statusbar';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {ChannelDelivery} from '../../apps/control/src/channel-delivery.ts';
import {chatOfRef} from '../../apps/control/src/chat-history.ts';
import {GoogleChatChannelService,googleChatMarkdown} from '../../apps/control/src/google-chat-channel.ts';
import {GoogleChatInbox} from '../../apps/control/src/google-chat-inbox.ts';
import {googleChatEventsPath,registerGoogleChatRoutes} from '../../apps/control/src/google-chat-routes.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {APP_KEY,APP_PRIVATE_KEY,AUDIENCE,BOT,CHAT_CALLER,DM,FakeChatApi,FakeGoogleAuth,idToken,MEMBER,messageEvent,OTHER,OWNER,PROJECT,SPACE,STRANGER,type EventInput} from './fake-google-chat.ts';

/** The native agent as the channel sees it. */
class FakeAgent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 readonly sides:string[]=[];
 readonly results:NativeCompletion[]=[];
 refuse:Error|undefined;
 gate:Promise<void>|undefined;
 submitGate:Promise<void>|undefined;
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){
  await this.submitGate;
  if(this.refuse)throw this.refuse;
  this.submits.push(input);return {runId:randomUUID(),state:'queued' as const,position:0};
 }
 async completion(){await this.gate;return this.results.shift()??{state:'succeeded' as const,finalText:'에이전트 답변',errorMessage:null,question:null};}
 async side(input:{message:string}){this.sides.push(input.message);return input.message.startsWith('/new')?{command:'new' as const,text:'🆕 새 세션을 시작했습니다.',channelBound:true}:null;}
}

const settings={enabled:true,appType:'addon' as const,projectNumber:PROJECT,audience:AUDIENCE,serviceAccountKey:APP_KEY,allowedUserIds:[OWNER,MEMBER],managerUserIds:[OWNER],allowedSpaces:[{spaceId:DM,kind:'dm' as const,name:null},{spaceId:SPACE,kind:'space' as const,name:'릴리스'}]};
const owned={principal:async()=>({id:'owner:1',kind:'owner' as const,permissions:['*'],prefixes:[]})};

describe('Google Chat channel for the native agent',()=>{
 let f:IntegrationFixture,api:FakeChatApi,appAuth:FakeGoogleAuth,agent:FakeAgent,service:GoogleChatChannelService,app:FastifyInstance,problems:string[],signedIn:boolean;
 const make=(options:{submitMs?:number;startStopped?:boolean}={},gateway:NativeChannelGateway=agent)=>new GoogleChatChannelService(f.store,f.db,gateway,{appAuth,fetch:api.fetch,gapMs:0,onError:error=>problems.push(error instanceof Error?error.message:String(error)),...options});
 const serve=async(channel:GoogleChatChannelService)=>{
  const server=Fastify();
  server.setErrorHandler((error,_request,reply)=>{void reply.status(error instanceof AppError?error.status:500).send({error:String(error)});});
  const owner=async()=>{if(!signedIn)throw new AppError('unauthenticated','로그인이 필요합니다.',401);return owned.principal();};
  await registerGoogleChatRoutes(server,{googleChat:channel,auth:{ownerPrincipal:owner,requireOwnerMutation:owner} as never});
  return server;
 };
 const post=(event:unknown,bearer:string|null=idToken(),server=app)=>server.inject({method:'POST',url:googleChatEventsPath,headers:{'content-type':'application/json',...bearer===undefined?{}:{authorization:'Bearer '+bearer}},payload:typeof event==='string'?event:JSON.stringify(event)});
 const say=(input:EventInput={},server=app)=>post(messageEvent(input),idToken(),server);
 beforeEach(async()=>{
  f=await integrationFixture();api=new FakeChatApi();appAuth=new FakeGoogleAuth();agent=new FakeAgent();problems=[];signedIn=true;
  service=make();await service.start();await service.update(settings);app=await serve(service);
 },60_000);
 afterEach(async()=>{await app.close();await service.close();await f.close();});

 it('tarsus-quiet: a deliberate quiet result sends no answer; an ordinary empty result is reported',async()=>{
  agent.results.push({state:'succeeded',finalText:'',quiet:true,errorMessage:null,question:null});
  await say({text:'tarsus-quiet'});await service.idle();
  expect(api.texts(DM).join(' ')).not.toMatch(/답변을 남기지 않았습니다|답변은 아래|NO_REPLY/);
  agent.results.push({state:'succeeded',finalText:'',quiet:false,errorMessage:null,question:null});
  await say({text:'tarsus-empty'});await service.idle();
  expect(api.texts(DM).join(' ')).toContain('에이전트가 답변을 남기지 않았습니다.');
 });

 describe('who is calling',()=>{
  it('takes an event only with Google\'s ID token for this endpoint from this app\'s calling account',async()=>{
   const event=messageEvent();
   const hour=Math.floor(Date.now()/1000)-3600;
   for(const [what,bearer] of [
    ['none',null],['not a token','abc'],['forged',idToken({},{forged:true})],['another audience',idToken({aud:'https://other.example.test/'})],
    ['another account',idToken({email:'service-999999999999@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'})],['the older apps\' account',idToken({email:CHAT_CALLER})],
    ['unverified email',idToken({email_verified:false})],['another issuer',idToken({iss:'https://issuer.example.test'})],['expired',idToken({iat:hour-600,exp:hour})],
   ] as const)expect((await post(event,bearer)).statusCode,what).toBe(401);
   expect((await post('{not json',null)).statusCode).toBe(401);
   expect(agent.submits).toEqual([]);expect(api.calls).toEqual([]);
   expect((await post('{not json')).statusCode).toBe(400);
   const taken=await post(event);
   expect([taken.statusCode,taken.json()]).toEqual([200,{}]);
   expect(agent.submits).toHaveLength(1);
  });
  it('reads the older event shape only for an app configured that way',async()=>{
   await post(messageEvent({text:'구형'},true));
   expect(agent.submits).toEqual([]);
   await service.update({...settings,appType:'chat',projectNumber:null});
   expect((await post(messageEvent({},true))).statusCode).toBe(401);
   expect((await post(messageEvent({text:'구형'},true),idToken({email:CHAT_CALLER}))).statusCode).toBe(200);
   expect(agent.submits.map(item=>item.message)).toEqual(['구형']);
  });
  it('is closed while off or incomplete, and refuses to switch on without every part',async()=>{
   for(const [change,text] of [[{audience:null},'엔드포인트'],[{projectNumber:null},'프로젝트 번호'],[{clearKey:true,serviceAccountKey:undefined},'JSON 키']] as const)
    await expect(service.update({...settings,...change})).rejects.toThrow(text);
   await expect(service.update({...settings,serviceAccountKey:'{"type":"authorized_user"}'})).rejects.toThrow('JSON 키');
   await expect(service.update({...settings,audience:'http://agentos.example.test'+googleChatEventsPath})).rejects.toThrow();
   await expect(service.update({...settings,managerUserIds:[STRANGER]})).rejects.toThrow('관리자');
   await service.update({...settings,enabled:false});
   expect((await say()).statusCode).toBe(404);
   // A saved configuration that lost its key does not connect either.
   await service.update(settings);await service.close();await f.store.set('native-google-chat-key','');
   const broken=make();await broken.start();
   expect(broken.status()).toMatchObject({state:'error',serviceAccountKeySet:false});
   const server=await serve(broken);
   expect((await say({},server)).statusCode).toBe(404);
   await server.close();await broken.close();
   expect(agent.submits).toEqual([]);
  });
 });

 describe('who may talk, and where',()=>{
  it('needs an allowed sender in an allowed DM; refused ones are noted without their words and get no answer',async()=>{
   await say({text:'첫 메시지'});
   expect(agent.submits[0]).toMatchObject({channel:'discord',externalRef:'googlechat:'+DM,message:'첫 메시지',sender:'김소유',origin:{kind:'dm',platform:'googlechat',userId:OWNER,channelId:DM}});
   await say({user:STRANGER,name:'낯선 사람',text:'비밀 문장'});
   await say({space:OTHER,dm:true,text:'비밀 문장'});
   // An allowed id listed as the other kind of place is not that place.
   await say({space:SPACE,dm:true});await say({space:DM,dm:false});
   expect(agent.submits).toHaveLength(1);
   await service.idle();
   expect(api.posts().every(call=>call.path==='spaces/'+DM+'/messages')).toBe(true);
   const seen=service.status().sightings;
   expect(seen.map(item=>item.userId).sort()).toEqual([STRANGER,OTHER].sort());
   expect(JSON.stringify(seen)).not.toContain('비밀');
  });
  it('answers in an allowed space only when the app is mentioned',async()=>{
   await say({space:SPACE,mention:false,text:'멘션 없음'});
   await say({space:SPACE,text:'다른 사람 멘션',mention:false,message:{annotations:[{type:'USER_MENTION',userMention:{user:{name:'users/'+MEMBER,type:'HUMAN'},type:'MENTION'}}]}});
   await say({space:OTHER,text:'허용 안 된 곳'});
   await say({space:SPACE,user:STRANGER,text:'허용 안 된 사람'});
   expect(agent.submits).toEqual([]);
   await say({space:SPACE,user:MEMBER,text:'배포 상태 알려 줘',thread:'t1'});
   expect(agent.submits.map(item=>item.message)).toEqual(['배포 상태 알려 줘']);
   expect(agent.submits[0]!.origin).toMatchObject({kind:'guild',platform:'googlechat',userId:MEMBER,channelName:'릴리스'});
  });
  it('never answers itself, another app, or an event that contradicts itself',async()=>{
   await say({type:'BOT'});
   await say({message:{sender:{name:BOT,type:'BOT'}}});
   await say({message:{sender:{name:'users/app',type:'BOT'}}});
   await say({message:{sender:{name:'users/'+OWNER}}});
   await say({user:STRANGER,user2:OWNER});
   await say({message:{name:'spaces/'+SPACE+'/messages/x.y'}});
   await say({space:SPACE,message:{thread:{name:'spaces/'+DM+'/threads/t1'}}});
   await say({space:SPACE,thread:null});
   for(const event of [{chat:{addedToSpacePayload:{space:{name:'spaces/'+DM}}}},{chat:{buttonClickedPayload:{}}},{},[],null])expect((await post(event)).statusCode).toBe(200);
   expect(agent.submits).toEqual([]);expect(api.calls).toEqual([]);
  });
  it('gives no rights from names, addresses or roles in the event: managers are the owner\'s list by id',async()=>{
   await say({user:MEMBER,name:'AgentOS 소유자',message:{sender:{name:'users/'+MEMBER,type:'HUMAN',displayName:'AgentOS 소유자',email:'owner@example.test',role:'owner',isManager:true}}});
   expect(agent.submits[0]!.origin).toEqual({kind:'dm',channelId:DM,platform:'googlechat',userId:MEMBER,userName:'AgentOS 소유자'});
   expect([service.isManager(OWNER),service.isManager(MEMBER),service.isManager(STRANGER)]).toEqual([true,false,false]);
   await service.update({...settings,allowedUserIds:[MEMBER],managerUserIds:[]});
   expect(service.isManager(OWNER)).toBe(false);
   await say();
   expect(agent.submits).toHaveLength(1);
  });
 });

 describe('repeats',()=>{
  it('handles a message once, also after Control started again',async()=>{
   const event=messageEvent({text:'한 번만'});
   expect((await post(event)).statusCode).toBe(200);
   expect((await post(event)).statusCode).toBe(200);
   await service.idle();const sent=api.calls.length;
   await service.close();
   const next=make();await next.start();
   const server=await serve(next);
   expect((await post(event,idToken(),server)).statusCode).toBe(200);
   expect(agent.submits).toHaveLength(1);expect(api.calls).toHaveLength(sent);
   expect(agent.submits[0]!.idempotencyKey).toMatch(new RegExp('^googlechat:'+DM+':msg'));
   await say({text:'다음'},server);
   expect(agent.submits).toHaveLength(2);
   await server.close();await next.close();
  });
  it('runs a repeated command once',async()=>{
   const event=messageEvent({text:'/new'});
   await post(event);await post(event);await service.idle();
   expect(agent.sides).toEqual(['/new']);expect(agent.submits).toEqual([]);
   expect(api.texts(DM)).toEqual(['🆕 새 세션을 시작했습니다.']);
  });
  it('tarsus-google-chat: does not run a handled command again if posting its reply fails',async()=>{
   const event=messageEvent({text:'/new'});
   api.failures.push(400);
   expect((await post(event)).statusCode).toBe(200);
   await service.idle();
   expect(api.posts(DM)).toHaveLength(1);
   expect((await post(event)).statusCode).toBe(200);
   await service.idle();
   expect(agent.sides).toEqual(['/new']);
   expect(agent.submits).toEqual([]);
   expect(api.posts(DM)).toHaveLength(1);
  });
  it('asks Google to repeat a message the agent has not taken yet, and then takes it once',async()=>{
   let open=()=>{};agent.submitGate=new Promise(resolve=>{open=resolve;});
   const slow=make({submitMs:50});await slow.start();const server=await serve(slow),event=messageEvent({text:'느림'});
   expect((await post(event,idToken(),server)).statusCode).toBe(503);
   expect((await post(event,idToken(),server)).statusCode).toBe(503);
   open();
   await expect.poll(async()=>(await post(event,idToken(),server)).statusCode).toBe(200);
   expect(agent.submits).toHaveLength(1);
   // A failure on the way to the agent gives the message back.
   agent.refuse=new Error('database is locked');
   const failed=messageEvent({text:'실패'});
   expect((await post(failed,idToken(),server)).statusCode).toBe(503);
   agent.refuse=undefined;
   expect((await post(failed,idToken(),server)).statusCode).toBe(200);
   expect(agent.submits.map(item=>item.message)).toEqual(['느림','실패']);
   await server.close();await slow.close();
  });
  it('lets a claim of a Control that died run out, and never two at once',async()=>{
   let now=1_000_000;const inbox=new GoogleChatInbox(f.db,()=>now),name='spaces/x/messages/1';
   const all=await Promise.all([inbox.claim(name),inbox.claim(name),inbox.claim(name)]);
   expect(all.map(item=>item.state).sort()).toEqual(['busy','busy','new']);
   now+=61_000;
   const second=await inbox.claim(name);
   expect(second.state).toBe('new');
   // The first holder came back late: its claim no longer counts.
   const first=all.find(item=>item.state==='new')!;
   await inbox.release(name,first.state==='new'?first.claim:'');
   expect((await inbox.claim(name)).state).toBe('busy');
   if(second.state==='new')await inbox.done(name,second.claim);
   now+=61_000;
   expect((await inbox.claim(name)).state).toBe('done');
  });
  it('only adds to the database',async()=>{
   const file='0080_google_chat_inbox.sql',text=await readFile(new URL('../../packages/db/migrations/'+file,import.meta.url),'utf8');
   expect(classifyMigration(file,text)).toMatchObject({compat:'expand',reasons:[]});
  });
 });

 describe('answers',()=>{
  it('go to the thread of each message, as the app, and never start a new one',async()=>{
   await say({space:SPACE,thread:'alpha',text:'하나'});
   await say({space:SPACE,thread:'beta',text:'둘',user:MEMBER});
   await say({space:SPACE,thread:'alpha',text:'셋'});
   await service.idle();
   expect(agent.submits.map(item=>item.externalRef)).toEqual(['alpha','beta','alpha'].map(id=>'googlechat:'+SPACE+':'+id));
   const posts=api.posts();
   expect(posts.map(call=>call.body.thread?.name).sort()).toEqual(['alpha','alpha','beta'].map(id=>'spaces/'+SPACE+'/threads/'+id));
   for(const call of posts){
    expect(call.path).toBe('spaces/'+SPACE+'/messages');expect(call.authorization).toBe('Bearer fake-app-access');
    expect(call.query.get('messageReplyOption')).toBe('REPLY_MESSAGE_OR_FAIL');expect(call.query.get('requestId')).toMatch(/^[0-9a-f-]{36}$/);
    expect(call.body).toMatchObject({text:'에이전트 답변',markupSyntax:'MARKUP_SYNTAX_MARKDOWN'});
   }
   expect(new Set(posts.map(call=>call.query.get('requestId'))).size).toBe(3);
   expect(appAuth.keys[0]).toBe('chat-app@example-test.iam.gserviceaccount.com');
  });
  it('keep a DM one conversation, except in a reply thread there',async()=>{
   await say({text:'가',thread:'one'});await say({text:'나',thread:'two'});
   await say({text:'다',thread:'one',threadReply:true});
   await say({text:'라',thread:'s1',spaceExtra:{sessionState:'THREAD'}});
   await service.idle();
   expect(agent.submits.map(item=>item.externalRef)).toEqual(['googlechat:'+DM,'googlechat:'+DM,'googlechat:'+DM+':one','googlechat:'+DM+':s1']);
   expect(api.posts().filter(call=>!call.body.thread)).toHaveLength(2);
  });
  it('fail rather than go elsewhere: a missing thread is not replaced, and a place taken off the list gets nothing',async()=>{
   api.failures.push(404);
   await say({space:SPACE,thread:'gone'});await service.idle();
   expect(api.posts()).toHaveLength(1);expect(problems.join()).toContain('404');
   let open=()=>{};agent.gate=new Promise(resolve=>{open=resolve;});
   await say({space:SPACE,thread:'later'});
   await service.update({...settings,allowedSpaces:[settings.allowedSpaces[0]!]});
   open();await service.idle();
   expect(api.posts()).toHaveLength(1);expect(problems.join()).toContain('허용되지 않은');
  });
  it('repeat a lost request under the same request id',async()=>{
   api.failures.push(503,429);
   await say();await service.idle();
   expect(api.posts()).toHaveLength(3);
   expect(new Set(api.posts().map(call=>call.query.get('requestId'))).size).toBe(1);
  });
  it('mention nobody, hide the key, and say that files are not read',async()=>{
   agent.results.push({state:'succeeded',finalText:'<users/all> <chat-user data-user="users/all"> '+APP_PRIVATE_KEY+' 3~5개 `a~b` https://x.test/~me',errorMessage:null,question:null});
   await say({message:{attachment:[{name:'a'},{name:'b'}]}});await service.idle();
   const text=api.texts(DM).join('\n');
   expect(text).not.toMatch(/<users\/|<chat-user/);expect(text).not.toContain('PRIVATE KEY');
   expect(text).toContain('첨부 파일 2개');expect(text).toContain('3\\~5개 `a~b` https://x.test/~me');
   expect(googleChatMarkdown('-# 작게\n```\n-# ~\n```')).toBe('작게\n```\n-# ~\n```');
  });
  it('tarsus-google-chat: posts only generic text after a web-only notice fails and when questions settle',async()=>{
   const target={chatId:SPACE,threadId:'review',ref:'googlechat:'+SPACE+':review',dm:false};
   const question={audience:'private' as const,question:'web-only question payload',kind:'single' as const,options:[{label:'web-only choice payload'}]};
   api.failures.push(400);
   await service.core.postAsk(target,randomUUID(),question,question.question,true,randomUUID());
   expect(api.posts(SPACE)).toHaveLength(2);
   expect(api.texts(SPACE).every(text=>text.includes('웹 콘솔'))).toBe(true);

   const answered=randomUUID(),closed=randomUUID();
   await service.core.postAsk(target,randomUUID(),{...question,kind:'poll'},question.question,false,answered);
   await say({space:SPACE,thread:'review',text:'unrelated space message'});
   await service.idle();
   expect(agent.submits.at(-1)?.message).toBe('unrelated space message');
   await service.core.postAsk(target,randomUUID(),question,question.question,true,closed);
   service.core.answerAsk(answered,'web-only answer payload','web-only identity payload');
   service.core.closeAsk(closed,'web-only closure payload');
   await vi.waitFor(()=>expect(api.calls.filter(call=>call.method==='PATCH')).toHaveLength(2));
   expect(api.texts(SPACE).join(' ')).not.toContain('payload');
   expect(api.calls.filter(call=>call.method==='PATCH').every(call=>call.body.text?.includes('종료되었습니다'))).toBe(true);
  });
  it('show a question as text, but leave confirmations to the web console',async()=>{
   agent.results.push({state:'succeeded',finalText:'골라 주세요',errorMessage:null,question:null,ask:{question:'어디에 배포할까요?',kind:'single',options:[{label:'스테이징'},{label:'운영'}]}});
   await say();await service.idle();
   expect(api.texts(DM).at(-1)).toContain('1. 스테이징\n2. 운영');
   agent.results.push({state:'succeeded',finalText:'확인',errorMessage:null,question:null,ask:{question:'실행할까요?',kind:'single',options:[{label:'네'}],call:{tool:'exec',input:'cat private.txt'}}});
   await say();await service.idle();
   expect(api.texts(DM).at(-1)).toContain('웹 콘솔');expect(api.texts(DM).join()).not.toContain('private.txt');
  });
 });

 it('settings are the owner\'s alone and never show the key',async()=>{
  const status=await app.inject({method:'GET',url:'/api/native-agent/googlechat'});
  expect(NativeGoogleChatStatus.parse(status.json())).toMatchObject({state:'ready',serviceAccountKeySet:true,serviceAccountEmail:'chat-app@example-test.iam.gserviceaccount.com'});
  expect(status.body).not.toContain('PRIVATE KEY');
  expect((await app.inject({method:'POST',url:'/api/native-agent/googlechat/test',payload:{}})).json()).toMatchObject({ok:true});
  expect(api.calls).toEqual([]);
  signedIn=false;
  for(const [method,url] of [['GET','/api/native-agent/googlechat'],['PUT','/api/native-agent/googlechat'],['POST','/api/native-agent/googlechat/test']] as const){
   // Google's token opens the events route, nothing else.
   expect((await app.inject({method,url,headers:{authorization:'Bearer '+idToken()},...method==='GET'?{}:{payload:{}}})).statusCode).toBe(401);
   expect(agentRoutePolicy(method,url)).toBe('deny');
  }
  expect(agentRoutePolicy('POST',googleChatEventsPath)).toBe('deny');
  await service.close();
  for(const name of (await readdir(f.store.dir)).filter(item=>item.startsWith('native-google-chat')&&item!=='native-google-chat-key'))expect(await readFile(join(f.store.dir,name),'utf8')).not.toContain('PRIVATE KEY');
 });

 it('its conversations are never taken for Discord channels',()=>{
  const ref='googlechat:'+SPACE+':alpha';
  expect([isMessengerRef(ref),isMessengerRef('123456789012345678'),isMessengerRef(null)]).toEqual([true,false,false]);
  expect(statusbarChannel('discord',ref)).toBe('googlechat');
  expect(chatOfRef(ref)).toBeNull();
 });

 it('with the real agent: role by the owner\'s lists, one run for a repeat, the answer in the thread and no Discord delivery',async()=>{
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  const native=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(()=>({text:'실제 답변'})).api,store:f.store,audit:async()=>{}});
  const real=make({},native);
  try{
   await native.start();await native.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
   await real.start();
   installAgentOSSettings(native,{agent:native,googlechat:real,store:f.store,audit:async()=>{}});
   const server=await serve(real),event=messageEvent({space:SPACE,thread:'alpha',text:'안녕하세요'});
   expect((await post(event,idToken(),server)).statusCode).toBe(200);
   expect((await post(event,idToken(),server)).statusCode).toBe(200);
   expect((await post(messageEvent({space:SPACE,thread:'beta',text:'저도요',user:MEMBER,name:'소유자'}),idToken(),server)).statusCode).toBe(200);
   await real.idle();
   const queued=await f.db.sql`SELECT e.payload,s.external_ref FROM native_events e JOIN native_sessions s ON s.id=e.session_id WHERE e.type='run.queued' ORDER BY e.seq`;
   const rows=queued.map(row=>({ref:row.external_ref,requester:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload).requester}));
   expect(rows).toEqual([
    {ref:'googlechat:'+SPACE+':alpha',requester:{kind:'googlechat',userId:OWNER,manager:true}},
    {ref:'googlechat:'+SPACE+':beta',requester:{kind:'googlechat',userId:MEMBER,manager:false}},
   ]);
   expect(api.calls.filter(call=>call.body.text?.includes('실제 답변')).map(call=>call.body.thread?.name)).toEqual(expect.arrayContaining(['alpha','beta'].map(id=>'spaces/'+SPACE+'/threads/'+id)));
   // The delivery outbox reads an unknown ref as a Discord one: none may be written, now or by Discord's sweep.
   const signal=new AbortController(),routes:string[]=[];
   new ChannelDelivery(f.db).wake('discord',signal.signal,()=>true,async route=>{routes.push(route.ref);});
   await new Promise(resolve=>setTimeout(resolve,300));signal.abort();
   expect(routes).toEqual([]);
   expect((await f.db.sql`SELECT run_id FROM native_channel_deliveries`)).toHaveLength(0);
   await server.close();
  }finally{await real.close();await native.close();}
 },60_000);
});
