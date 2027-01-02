import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import type {NativeAskAnswered,NativeAskClosed,NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {ChatCore,type ChatTarget,type ChatTransport,type PendingChatAsk} from '../../apps/control/src/channel-common.ts';
import {answeredAnswerNote} from '../../apps/control/src/native-ask.ts';
import type {AsyncAsk} from '../../apps/control/src/native-async.ts';
import {chatAnswerable,chatAnswerSettingRows,chatAnswersFile,chatSender,chatTarget,readChatAnswersQuestions,typedCardAnswer} from '../../apps/control/src/native-chat-answer.ts';
import {callDetail,confirmQuestion} from '../../apps/control/src/native-safety.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';
import type {NativeRun,NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent} from '../../apps/web/src/task-console-model.ts';
import {liveAskStatus} from '../../apps/web/src/agent-chat-message.tsx';

/*
 * A question answered in the chat instead of on its card (native-chat-answer.ts): the question closes as answered (via "chat"), the
 * call waiting for it returns the message, or the run (the next run, once it ended) reads it as that question's answer – once.
 */
const until=async(check:()=>boolean|Promise<boolean>,what:string,ms=15_000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
const gate=()=>{let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});return {hold,release};};
const allUserTexts=(model:ReturnType<typeof scriptedModel>)=>model.requests.at(-1)?userTexts(model.requests.at(-1)!):[];

describe('rules of a chat answer',()=>{
 const ask=(over:Partial<AsyncAsk>):AsyncAsk=>({id:'q-'+randomUUID().slice(0,6),runId:randomUUID(),sessionId:'s',toolCallId:'t',question:{question:'어느 쪽?',kind:'text'},requester:null,askedAt:Date.now(),state:'waiting',waiters:new Set(),...over});
 it('(g) takes typed words, short ones too; never a form answer, a /command (/btw), pictures alone or nothing',()=>{
  expect(chatAnswerable('ㅇㅋ')).toBe(true);
  expect(chatAnswerable('잠깐')).toBe(true);
  expect(chatAnswerable('/btw 지금 뭐 해?')).toBe(false);
  expect(chatAnswerable('/model')).toBe(false);
  expect(chatAnswerable('질문: 어느 쪽?\n답변: A')).toBe(false);
  expect(chatAnswerable('   ')).toBe(false);
  expect(chatAnswerable('사진을 보냈습니다.',1)).toBe(false);
  expect(chatAnswerable('(사진만 보냈습니다. 사진을 보고 무엇을 원하는지 판단하거나 물어보세요.)',2)).toBe(false);
  expect(chatAnswerable('이 사진처럼',1)).toBe(true);
 });
 it('(d) picks the newest open question, never a confirmation card, an MCP elicitation or a poll',()=>{
  const older=ask({question:{question:'첫째?',kind:'text'}}),newer=ask({question:{question:'둘째?',kind:'single',options:[{label:'A'},{label:'B'}]}});
  const card=ask({question:confirmQuestion('exec 명령을 실행할까요?','call-1',null,callDetail('exec',{command:'ls'}))});
  const poll=ask({question:{question:'점심?',kind:'poll',options:[{label:'국수'},{label:'밥'}]}}),mcp=ask({formOnly:true});
  const survey=ask({question:{question:'설문',kind:'survey',fields:[{label:'이름'}]}});
  expect(chatTarget([older,newer,card,poll,mcp])?.id).toBe(newer.id);
  expect(chatTarget([older,newer,survey])?.id).toBe(survey.id);
  expect(chatTarget([card,poll])).toBeUndefined();
  expect(chatTarget([{...older,state:'answered'}])).toBeUndefined();
 });
 it('tarsus: a typed approval or refusal is the button of the one card it can mean (#113)',()=>{
  const owner={kind:'owner'} as const,card=(call:string,over:Partial<AsyncAsk>={})=>ask({requester:owner,question:confirmQuestion('exec 명령을 실행할까요?',call,null,callDetail('exec',{command:'ls'})),...over});
  const one=card('call-1',{runId:'0b12495d-0000-4000-8000-000000000000'}),two=card('call-2'),tag=/안전 확인 ([0-9a-f]{6})/.exec(two.question.question)![1]!;
  const yes=(item:AsyncAsk)=>'질문: '+item.question.question+'\n답변: 한 번 허용';
  for(const text of ['승인할게','한 번 허용','승인!','실행 승인해줘','Approve'])expect(typedCardAnswer([one],text,owner),text).toBe(yes(one));
  expect(typedCardAnswer([one],'거절할게',owner)).toContain('답변: 거절');
  for(const text of ['승인하지 마','승인?','승인하고 다음 것도 해줘','승인할게\n그리고 배포해','항상 허용','ㅇㅋ','확인','실행'])expect(typedCardAnswer([one],text,owner),text).toBeNull();
  // Several things open: only a number says which one is meant.
  expect(typedCardAnswer([one,two],'승인할게',owner)).toBeNull();
  expect(typedCardAnswer([one,ask({})],'승인할게',owner)).toBeNull();
  expect(typedCardAnswer([one,two],'실행 0b12495d 승인할게',owner)).toBe(yes(one));
  expect(typedCardAnswer([one,two],tag+' 승인',owner)).toBe(yes(two));
  expect(typedCardAnswer([one,two],'실행 ffffffff 승인할게',owner)).toBeNull();
  expect(typedCardAnswer([one,{...two,runId:one.runId}],'실행 0b12495d 승인할게',owner)).toBeNull();
  // Not for everybody, and not for every card.
  for(const by of [{kind:'automation',id:'a'} as const,{kind:'discord',userId:'u-fake-2',manager:false} as const,null])expect(typedCardAnswer([one],'승인',by)).toBeNull();
  expect(typedCardAnswer([card('c3',{ownerOnly:true})],'승인',owner)).toBeNull();
  expect(typedCardAnswer([card('c4',{question:{...one.question,call:{tool:'frontier_model',input:'x'}}})],'승인',owner)).toBeNull();
  expect(typedCardAnswer([{...one,state:'closed'}],'승인',owner)).toBeNull();
 });
 it('(e) takes it from the owner and the requester; a member or guest is refused; an automation is no person',()=>{
  const byUser=ask({requester:{kind:'discord',userId:'u-fake-1',manager:false}}),byOwner=ask({requester:{kind:'owner'}});
  expect(chatSender(byUser,{kind:'owner'})).toBe('answer');
  expect(chatSender(byUser,{kind:'discord',userId:'u-fake-1',manager:false})).toBe('answer');
  expect(chatSender(byUser,{kind:'discord',userId:'u-fake-2',manager:true})).toBe('refused');
  expect(chatSender(byOwner,{kind:'discord',userId:'u-fake-2',manager:false})).toBe('refused');
  expect(chatSender(byOwner,{kind:'discord',userId:'u-fake-2',manager:true})).toBe('answer');
  expect(chatSender(byUser,{kind:'discord',userId:'u-fake-1',manager:false,guest:true})).toBe('refused');
  expect(chatSender(byOwner,{kind:'automation',id:'a'})).toBe('none');
  expect(chatSender(byOwner,null)).toBe('none');
 });
 it('(f) agent.chatAnswersQuestions is on (match) by default and can be switched off',async()=>{
  const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  const [row]=chatAnswerSettingRows(store);
  expect(row!.key).toBe('agent.chatAnswersQuestions');
  expect(await row!.read()).toBe('match');
  await row!.write(row!.parse('false'));
  expect(await readChatAnswersQuestions(store)).toBe(false);
  expect(()=>row!.parse('maybe')).toThrow();
  files.set(chatAnswersFile,'not json');
  expect(await readChatAnswersQuestions(store)).toBe(true);
 });
});

describe('the web card of a question answered in the chat',()=>{
 it('says "💬 채팅으로 답함" with what was said; an older event without via keeps the old line',()=>{
  const at='2026-12-19T10:00:00.000Z',session=randomUUID(),runId=randomUUID();
  const run:NativeRun={id:runId,sessionId:session,parentRunId:null,role:'main',prompt:'시작',state:'succeeded',finalText:'끝',errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:1,createdAt:at,startedAt:at,finishedAt:at,attachments:[]};
  const detail:NativeSessionDetail={session:{id:session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at,updatedAt:at},runs:[run],events:[],lastSeq:10,truncated:false};
  const render=(via:boolean)=>{
   let history=consoleHistoryReducer(null,{type:'snapshot',detail});
   const question={question:'어느 쪽?',kind:'single',options:[{label:'A'},{label:'B'}]};
   for(const [seq,type,payload] of [[11,'tool.start',{toolCallId:'call-q',name:'ask_user',input:question}],[12,'run.question',{askId:'q-fake01',state:'asked',toolCallId:'call-q',ask:question}],[13,'run.question',{askId:'q-fake01',state:'answered',delivered:'run',intoRunId:runId,answer:'B로 해줘',answeredBy:'소유자',...via?{via:'chat'}:{}}]] as const){
    const event=ConsoleEvent.safeParse({seq,sessionId:session,runId,parentRunId:null,role:'main',type,payload,at});
    if(event.success)history=consoleHistoryReducer(history,{type:'event',event:event.data});
   }
   const [view]=buildRunTree(history!);
   expect(view!.asks?.['call-q']).toMatchObject({state:'answered',...via?{via:'chat'}:{}});
   return liveAskStatus(view!.asks!['call-q']!,true,false);
  };
  expect(render(true)).toBe('💬 채팅으로 답함: B로 해줘 · 소유자 · 작업에 전달됨');
  const old=render(false);
  expect(old).toBe('✅ 소유자: B로 해줘 · ↪ 작업에 전달됨');
  expect(old).not.toContain('채팅으로 답함');
 });
});

describe('Telegram and Slack cards of a question answered in the chat',()=>{
 it('show "💬 채팅으로 답함" with who, lose their buttons, and a late click hears it was answered',async()=>{
  const noop=()=>undefined;
  let answered:((item:NativeAskAnswered)=>void)|undefined;
  const agentStub={onAskAnswered:(listener:(item:NativeAskAnswered)=>void)=>{answered=listener;return noop;},onAskClosed:(_listener:(item:NativeAskClosed)=>void)=>noop} as unknown as NativeChannelGateway;
  const updates:{token:string;change:{answer?:string;note?:string}}[]=[];
  const transport={platform:'telegram',signal:()=>new AbortController().signal,lane:()=>({run:<T>(job:()=>Promise<T>)=>job()}),postAsk:async(ask:PendingChatAsk)=>'m-'+ask.token,
   updateAsk:async(ask:PendingChatAsk,change:{answer?:string;note?:string})=>{updates.push({token:ask.token,change});},report:noop,redact:(value:string)=>value} as unknown as ChatTransport;
  const core=new ChatCore(agentStub,transport);
  const target={chatId:'chat-fake',ref:'telegram:chat-fake',dm:true} as ChatTarget;
  await core.postAsk(target,randomUUID(),{question:'어느 쪽?',kind:'single',options:[{label:'A'},{label:'B'}]},'어느 쪽?',true,'q-fake02');
  answered!({askId:'q-fake02',runId:randomUUID(),sessionId:randomUUID(),answer:'B로 해줘',by:'소유자',via:'chat'});
  await new Promise(resolve=>setTimeout(resolve,10));
  expect(updates.map(item=>item.change)).toEqual([{answer:'💬 채팅으로 답함: B로 해줘 · 소유자 · ↪ 작업에 전달됨'}]);
  expect(await core.askAction(updates[0]!.token,'chat-fake',{id:'u-fake'},{kind:'option',index:0},'k1')).toEqual({note:answeredAnswerNote});
 });
});

describe('a question answered in the chat',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close().catch(()=>undefined);await f?.close();},60000);
 async function make(model:ReturnType<typeof scriptedModel>){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const send=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const finish=(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(20_000));
 const questionEvents=async(service:NativeAgentService,sessionId:string)=>(await service.detail(sessionId)).events.filter(event=>event.type==='run.question').map(event=>event.payload);

 it('(a) ask_user waiting in the call returns the chat message as its answer; the question is answered via chat and leaves the question queue',async()=>{
  const model=scriptedModel(request=>toolResults(request).length?{text:'고른 것: '+toolResults(request).at(-1)!.text}:{tools:[{name:'ask_user',args:{question:'어느 쪽?',kind:'single',options:[{label:'A'},{label:'B'}]}}]});
  const service=await make(model),session=await service.createSession({});
  const told:NativeAskAnswered[]=[];service.onAskAnswered(item=>told.push(item));
  const accepted=await send(service,session.id,'시작');
  await until(()=>service.questions.open(session.id).length===1,'the question');
  expect((await service.questionQueue.list('all')).questions).toHaveLength(1);
  const reply=await send(service,session.id,'B로 해줘');
  expect(reply).toMatchObject({runId:accepted.runId,steered:true,card:true});
  const result=await finish(service,accepted.runId);
  expect(result.state).toBe('succeeded');
  expect(result.finalText).toContain('was answered with a chat message');
  expect(result.finalText).toContain('B로 해줘');
  expect(service.questions.open(session.id)).toHaveLength(0);
  expect((await service.questionQueue.list('all')).questions).toHaveLength(0);
  expect((await questionEvents(service,session.id)).at(-1)).toMatchObject({state:'answered',via:'chat',delivered:'run',answer:'B로 해줘',answeredBy:'소유자'});
  expect(told).toEqual([expect.objectContaining({answer:'B로 해줘',by:'소유자',via:'chat'})]);
  // Taken by the call: never also put into the run as a message or a note.
  expect(allUserTexts(model).some(text=>text.includes('B로 해줘'))).toBe(false);
  expect(allUserTexts(model).some(text=>text.includes('채팅으로 답이 왔습니다'))).toBe(false);
  expect((await service.detail(session.id)).runs).toHaveLength(1);
 });

 it('(b) a question that did not wait: the chat message reaches the working run once, as its answer, and the question closes',async()=>{
  const held=gate();
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'ask_user',args:{question:'배포 대상은?',kind:'text',wait:false}},{name:'list_dir',args:{path:'.'}}]};
   if(call===1)return {hold:held.hold,tools:[{name:'list_dir',args:{path:'./.'}}]};
   return {text:'끝'};
  });
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'배포 준비해줘');
  await until(()=>model.requests.length>=2,'the held request');
  const [ask]=service.questions.open(session.id);
  expect((await send(service,session.id,'스테이징으로')).steered).toBe(true);
  expect(service.questions.open(session.id)).toHaveLength(0);
  held.release();
  expect((await finish(service,accepted.runId)).state).toBe('succeeded');
  const notes=allUserTexts(model).filter(text=>text.includes('채팅으로 답이 왔습니다'));
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain('[AgentOS] 질문 '+ask!.id+'("배포 대상은?")에 채팅으로 답이 왔습니다: 스테이징으로');
  // Once: the plain message is not there a second time beside the note.
  expect(allUserTexts(model).filter(text=>text.includes('스테이징으로'))).toHaveLength(1);
  expect((await questionEvents(service,session.id)).at(-1)).toMatchObject({askId:ask!.id,state:'answered',via:'chat',delivered:'run',intoRunId:accepted.runId});
  // An answer message is no waiting message of the queue.
  expect((await service.queue(session.id)).items).toHaveLength(0);
 });

 it('(c) after the run ended: the chat message starts the next run with a note naming the question, which closes',async()=>{
  const model=scriptedModel((request,call):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if(last.startsWith('30일'))return {text:'이어서: '+last};
   return call===0?{tools:[{name:'ask_user',args:{question:'로그 보관 기간은?',kind:'text',wait:false}}]}:{text:'답 없이 할 일은 끝냈습니다.'};
  });
  const service=await make(model),session=await service.createSession({});
  const first=await finish(service,(await send(service,session.id,'정리해줘')).runId);
  expect(first.finalText).toContain('⏳ 답을 기다리는 질문 1개');
  const [ask]=service.questions.open(session.id);
  const next=await send(service,session.id,'30일이요');
  expect(next.steered).toBeUndefined();
  const second=await finish(service,next.runId);
  expect(second.finalText).toContain('30일이요');
  expect(second.finalText).toContain('이 메시지는 질문 '+ask!.id+'(이전 실행에서 보낸 질문: "로그 보관 기간은?")에 채팅으로 답한 것으로 보고 그 질문을 닫았습니다');
  expect(service.questions.open(session.id)).toHaveLength(0);
  expect((await questionEvents(service,session.id)).at(-1)).toMatchObject({askId:ask!.id,state:'answered',via:'chat',delivered:'next'});
 });

 it('(d) words said in a voice call answer nothing: no question, no confirmation card, no command',async()=>{
  const model=scriptedModel(():Turn=>({text:'네'}));
  const service=await make(model),session=await service.createSession({});
  const requester={kind:'discord' as const,userId:OWNER,manager:true};
  const say=(message:string)=>service.submitExternal({channel:'discord',externalRef:CHANNEL,title:'통화',message,idempotencyKey:'voice-call:'+randomUUID(),spoken:true,origin:{kind:'guild',channelId:CHANNEL,guildId:'1234567',userId:OWNER}});
  await finish(service,(await say('안녕')).runId);
  const [row]=await service.db.sql`SELECT id FROM native_sessions WHERE external_ref=${CHANNEL}`,sessionId=String(row!.id);
  void session;
  const text=confirmQuestion('exec 명령을 실행할까요?','call-fake',null,callDetail('exec',{command:'ls'}));
  const card=service.questions.add({runId:randomUUID(),sessionId,toolCallId:'call-fake',question:text,requester})!.ask;
  const question=service.questions.add({runId:randomUUID(),sessionId,toolCallId:'call-ask',question:{question:'어느 쪽?',kind:'text',options:[]} as never,requester})!.ask;
  // Even word for word what the card's own button sends.
  for(const message of ['네, 허용','질문: '+text.question.split('\n')[0]+'\n답변: 허용','질문: 어느 쪽?\n답변: 왼쪽','/stop']){
   const accepted=await say(message);
   expect(accepted.card,message).toBeUndefined();
   expect((await finish(service,accepted.runId)).state).toBe('succeeded');
   expect(allUserTexts(model).at(-1)).toContain(message.split('\n')[0]);
  }
  expect(card.state).toBe('waiting');expect(question.state).toBe('waiting');
 });

 it('(d) a confirmation card is never closed by a chat message',async()=>{
  const model=scriptedModel(():Turn=>({text:'네'}));
  const service=await make(model),session=await service.createSession({});
  const card=service.questions.add({runId:randomUUID(),sessionId:session.id,toolCallId:'call-fake',question:confirmQuestion('exec 명령을 실행할까요?','call-fake',null,callDetail('exec',{command:'ls'})),requester:null})!.ask;
  const accepted=await send(service,session.id,'ㅇㅋ 허용');
  expect(accepted.steered).toBeUndefined();
  expect((await finish(service,accepted.runId)).state).toBe('succeeded');
  expect(card.state).toBe('waiting');
  expect(service.questions.open(session.id).map(item=>item.id)).toEqual([card.id]);
  expect(allUserTexts(model).at(-1)).toBe('ㅇㅋ 허용');
 });

 it('(e) a member who may not answer is told so and the question keeps waiting; the requester\'s message answers it',async()=>{
  const held=gate();
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'ask_user',args:{question:'어느 리전?',kind:'text',wait:false}}]};
   if(call===1)return {hold:held.hold,tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:'받았습니다'};
  });
  const service=await make(model);
  const external=(userId:string,message:string)=>service.submitExternal({channel:'discord',externalRef:'chan-fake',title:'t',message,idempotencyKey:randomUUID(),sender:userId,origin:{kind:'guild',channelId:'chan-fake',userId}});
  const started=await external('u-fake-1','리전 정해서 배포해줘');
  await until(()=>model.requests.length>=2,'the held request');
  const sessionId=(await service.listSessions()).items[0]!.id;
  expect((await external('u-fake-2','미국이 좋아요')).steered).toBe(true);
  expect(service.questions.open(sessionId)).toHaveLength(1);
  expect((await external('u-fake-1','서울')).steered).toBe(true);
  expect(service.questions.open(sessionId)).toHaveLength(0);
  held.release();
  expect((await finish(service,started.runId)).finalText).toBe('받았습니다');
  const texts=allUserTexts(model);
  expect(texts.some(text=>text.includes('미국이 좋아요')&&text.includes('답으로 보지 않았습니다'))).toBe(true);
  expect(texts.some(text=>text.includes('채팅으로 답이 왔습니다: 서울'))).toBe(true);
  expect(texts.some(text=>text.includes('채팅으로 답이 왔습니다: 미국'))).toBe(false);
  expect((await questionEvents(service,sessionId)).map(item=>[item.state,item.answeredBy??null])).toEqual([['asked',null],['answered','u-fake-1']]);
 });

 it('(f) with agent.chatAnswersQuestions off a chat message is an ordinary message and the question stays open',async()=>{
  await f.store.set(chatAnswersFile,JSON.stringify({enabled:false}));
  const held=gate();
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'ask_user',args:{question:'배포 대상은?',kind:'text',wait:false}},{name:'list_dir',args:{path:'.'}}]};
   if(call===1)return {hold:held.hold,tools:[{name:'list_dir',args:{path:'./.'}}]};
   return {text:'끝'};
  });
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'배포 준비해줘');
  await until(()=>model.requests.length>=2,'the held request');
  const reply=await send(service,session.id,'스테이징으로');
  expect(reply.steered).toBe(true);
  expect(reply.card).toBeUndefined();
  held.release();
  await finish(service,accepted.runId);
  expect(service.questions.open(session.id)).toHaveLength(1);
  expect(allUserTexts(model)).toContain('스테이징으로');
  expect(allUserTexts(model).some(text=>text.includes('답이 왔습니다'))).toBe(false);
  expect((await questionEvents(service,session.id)).map(item=>item.state)).toEqual(['asked']);
 });

 it('(g) a /command (/btw) answers nothing: the question stays open',async()=>{
  const model=scriptedModel((request,call):Turn=>call===0?{tools:[{name:'ask_user',args:{question:'로그 보관 기간은?',kind:'text',wait:false}}]}:{text:'끝'});
  const service=await make(model),session=await service.createSession({});
  await finish(service,(await send(service,session.id,'정리해줘')).runId);
  expect(service.questions.open(session.id)).toHaveLength(1);
  await finish(service,(await send(service,session.id,'/btw')).runId);
  expect(service.questions.open(session.id)).toHaveLength(1);
  expect((await questionEvents(service,session.id)).map(item=>item.state)).toEqual(['asked']);
 });
});

describe('a question answered in a Discord chat',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,agent:NativeAgentService|undefined,service:DiscordChannelService|undefined;
 beforeEach(async()=>{
  f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();directory=await mkdtemp(join(tmpdir(),'chat-answer-'));
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true});await f.close();},60000);
 const title=(message:{body:Record<string,unknown>})=>(message.body.embeds as {title?:string}[]|undefined)?.[0]?.title??'';
 const description=(message:{body:Record<string,unknown>})=>(message.body.embeds as {description?:string}[]|undefined)?.[0]?.description??'';

 it('(a) the card of the question turns into "💬 채팅으로 답함" and the waiting call returns the typed message',async()=>{
  const model=scriptedModel((request:ModelStreamRequest):Turn=>{
   const last=userTexts(request).at(-1)??'',messages=(request.context as {messages:{role:string}[]}).messages;
   if(messages.at(-1)?.role==='toolResult'&&toolResults(request).at(-1)?.name==='ask_user')return {text:'받음: '+toolResults(request).at(-1)!.text};
   if(last.startsWith('질문해'))return {tools:[{name:'ask_user',args:{question:'어떤 방식으로 할까요?',kind:'single',options:[{label:'빠르게'},{label:'꼼꼼하게'}]}}]};
   return {text:'받음: '+last};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const store=new PrivateStore(directory);await store.initialize();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:()=>{}});
  await service.start();await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service!.status().state==='ready','ready');
  discord.message('질문해 줘');
  let cardId='';
  await until(()=>{const found=[...discord.messages.entries()].find(([,message])=>title(message).includes('어떤 방식으로 할까요?')&&Array.isArray(message.body.components)&&(message.body.components as unknown[]).length>0);cardId=found?.[0]??'';return !!found;},'the question card');
  discord.message('꼼꼼하게 테스트까지');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('받음: Question q-')),'the answer taken by the call');
  // The call returned the typed message (the channel's live line clips it, so read what the model got).
  const taken=model.requests.map(request=>toolResults(request).at(-1)).find(item=>item?.name==='ask_user')!;
  expect(taken.text).toContain('with a chat message');
  expect(taken.text).toContain('꼼꼼하게 테스트까지');
  // The card loses its buttons and says it was answered in the chat (the fake records edits apart from the message).
  await until(()=>discord.edits.some(edit=>edit.message===cardId&&description(edit)===('✅ **discord '+OWNER+'**: 💬 채팅으로 답함: 꼼꼼하게 테스트까지')&&Array.isArray(edit.body.components)&&(edit.body.components as unknown[]).length===0),'the card says it was answered in the chat');
  const session=(await agent.listSessions()).items.find(item=>item.channel==='discord')!;
  expect(agent.questions.open(session.id)).toHaveLength(0);
  expect((await agent.questionQueue.list('all')).questions).toHaveLength(0);
  // One run: the typed answer went to the call, not into a run of its own.
  await agent.whenIdle();
  expect((await agent.detail(session.id)).runs.filter(run=>run.prompt.startsWith('꼼꼼하게'))).toHaveLength(0);
 },60000);
});
