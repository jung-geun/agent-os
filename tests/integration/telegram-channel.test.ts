import {standingApprovalQuestion} from './automation-approval-fixtures.ts';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent,NativeQuestion,NativeSideAnswer} from '@agent-os/contracts/native-agent';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {ChatLane,chunkMarkdown,telegramHtml} from '../../apps/control/src/channel-common.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import type {NativeOutsideMessage} from '../../apps/control/src/native-channel-mirror.ts';
import {requesterLabel,wasManager} from '../../apps/control/src/native-requester.ts';
import {TelegramChannelService,telegramCommands} from '../../apps/control/src/telegram-channel.ts';
import {FakeTelegram,TELEGRAM_BOT_ID,TELEGRAM_TOKEN} from './fake-telegram.ts';

const OWNER=5123456789,FRIEND=70012345,STRANGER=612345678,GROUP=-1001234567890,OTHER_GROUP=-1009876543210;
const MENTION='@agentos_test_bot';
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==','base64');

/** The native agent as the channel sees it: records submissions, follows runs on demand, answers side commands. */
const resetAt=Math.floor(Date.now()/1000)+3*3600;
const STATUS_USAGES={checkedAt:new Date().toISOString(),providers:[{key:'anthropic',name:'Claude',state:'ok' as const,accounts:[{connectionId:'c1',label:'work-account',plan:'Max',state:'ok' as const,checkedAt:null,windows:[{key:'fiveHour',label:'5h',usedPercent:38,resetsAt:resetAt},{key:'sevenDay',label:'7d',usedPercent:19,resetsAt:resetAt+86400}],preferred:true,cooling:false}]}]};
class FakeAgent implements NativeChannelGateway {
 turnLimit(){return {turns:100,unlimited:true};}
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 readonly sides:Parameters<NonNullable<NativeChannelGateway['side']>>[0][]=[];
 results:NativeCompletion[]=[];
 fallback:NativeCompletion={state:'succeeded',finalText:'에이전트 답변',errorMessage:null,question:null};
 listener:((event:NativeEvent)=>void)|undefined;
 runId='';
 gate:Promise<void>|undefined;
 open:(()=>void)|undefined;
 seq=0;
 hold(){this.gate=new Promise(resolve=>{this.open=resolve;});}
 /** The next messages join the run already working (steered into it) instead of starting their own. */
 steerNext=false;
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){
  this.submits.push(input);
  if(this.steerNext)return {runId:this.runId,state:'running' as const,position:0,steered:true};
  this.runId=randomUUID();return {runId:this.runId,state:'queued' as const,position:0};
 }
 resume:((run:{runId:string;sessionId:string;channel:string|null;externalRef:string|null;notice?:string})=>void)|undefined;
 onResumed(listener:NonNullable<FakeAgent['resume']>){this.resume=listener;return ()=>{this.resume=undefined;};}
 outside:((item:NativeOutsideMessage)=>void)|undefined;
 onOutside(listener:(item:NativeOutsideMessage)=>void){this.outside=listener;return ()=>{this.outside=undefined;};}
 async completion(){await this.gate;return this.results.shift()??this.fallback;}
 async watch(_runId:string,listener:(event:NativeEvent)=>void){this.listener=listener;return ()=>{this.listener=undefined;};}
 async side(input:Parameters<NonNullable<NativeChannelGateway['side']>>[0]):Promise<NativeSideAnswer|null>{
  this.sides.push(input);
  if(input.message==='/usages')return {command:'usages',text:'',usages:STATUS_USAGES};
  return input.message.startsWith('/new')?{command:'new',text:'🆕 새 세션을 시작했습니다. 이전 대화 맥락 없이 시작합니다.',channelBound:true}:null;
 }
 emit(type:string,payload:Record<string,unknown>){this.listener?.({seq:++this.seq,sessionId:randomUUID(),runId:this.runId,parentRunId:null,role:'main',type,payload,createdAt:new Date().toISOString()} as unknown as NativeEvent);}
}

describe('Telegram channel for the native agent',()=>{
 let telegram:FakeTelegram,directory:string,store:PrivateStore,agent:FakeAgent,service:TelegramChannelService,problems:string[];
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<250;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const texts=(chatId:number)=>telegram.sent(chatId).map(call=>String(call.body.text));
 beforeEach(async()=>{
  telegram=new FakeTelegram();await telegram.listen();
  directory=await mkdtemp(join(tmpdir(),'telegram-channel-'));store=new PrivateStore(directory);await store.initialize();
  agent=new FakeAgent();problems=[];
  service=new TelegramChannelService(store,agent,{apiBase:telegram.apiBase,editGapMs:20,pollTimeoutSec:1,liveTickMs:60_000,reactionGapMs:5,albumWaitMs:50,typingEveryMs:40,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TELEGRAM_TOKEN,allowedUserIds:[String(OWNER),String(FRIEND)],managerUserIds:[String(OWNER)],allowedChats:[{chatId:String(GROUP),title:'릴리스 팀',requireMention:true}]});
  await until(()=>service.status().state==='ready','ready');
 });
 afterEach(async()=>{await service.close();await telegram.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});

 it('connects with getUpdates, registers its commands and shows secrets only as set',async()=>{
  const status=service.status();
  expect(status).toMatchObject({enabled:true,tokenSet:true,botName:'@agentos_test_bot',managerUserIds:[String(OWNER)]});
  expect(JSON.stringify(status)).not.toContain(TELEGRAM_TOKEN);
  await until(()=>telegram.of('setMyCommands').length===1,'commands');
  expect((telegram.of('setMyCommands')[0]!.body.commands as {command:string}[]).map(item=>item.command)).toEqual(telegramCommands.map(item=>item.command));
  expect(telegramCommands.map(item=>item.command)).toEqual(expect.arrayContaining(['help','new','resume','model','usage','settings','stop']));
  const test=await service.test({});
  expect(test.ok).toBe(true);
  expect(test.detail).toContain('@agentos_test_bot');
  expect(await service.test({token:'123456789:AAHwrongTokenForTests_abcdefghijk'})).toMatchObject({ok:false,detail:'Telegram 봇 토큰이 올바르지 않습니다.'});
 });

 it('shows the typing indicator for a run resumed after an upgrade, until it ends',async()=>{
  agent.hold();
  agent.runId=randomUUID();
  await service.start();
  await until(()=>agent.resume!==undefined,'resume hook');
  agent.resume!({runId:agent.runId,sessionId:randomUUID(),channel:'discord',externalRef:'telegram:'+OWNER,notice:'🔄 이어서 진행'});
  await until(()=>agent.listener!==undefined,'watch');
  await until(()=>telegram.of('sendChatAction').length>=2,'repeated typing');
  agent.open!();
  await until(()=>telegram.of('editMessageText').some(call=>String(call.body.text).includes('답변은 아래'))||texts(OWNER).some(text=>text.includes('에이전트 답변')),'finished');
  await new Promise(resolve=>setTimeout(resolve,100));
  const answers=telegram.sent(OWNER).filter(call=>String(call.body.text).includes('에이전트 답변'));
  expect(answers).toHaveLength(1);
  expect(answers[0]!.body).toMatchObject({disable_notification:true});
  expect(answers[0]!.body.reply_parameters).toBeUndefined();
  const count=telegram.of('sendChatAction').length;
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(telegram.of('sendChatAction').length).toBe(count);
 });

 it('tarsus-quiet: suppresses silent wakes but shows a failed wake',async()=>{
  await service.start();
  await until(()=>!!agent.outside,'outside hook');
  const before=texts(OWNER);
  const wake=()=>agent.outside!({runId:agent.runId=randomUUID(),sessionId:randomUUID(),channel:'discord',externalRef:'telegram:'+OWNER,mode:'queued',line:'이벤트 안내',follow:true,deferredWake:true,requester:null});
  agent.hold();
  agent.results.push({state:'succeeded',finalText:'',quiet:true,errorMessage:null,question:null});
  wake();
  await until(()=>!!agent.listener,'quiet watch');
  await new Promise(resolve=>setTimeout(resolve,100));
  expect(texts(OWNER)).toEqual(before);
  agent.open?.();
  await until(()=>!agent.listener,'quiet completion');
  expect(texts(OWNER)).toEqual(before);
  agent.results.push({state:'failed',finalText:null,errorMessage:'fixture failure',question:null});
  wake();
  await until(()=>texts(OWNER).some(text=>text.includes('fixture failure')),'failure delivered');
  expect(texts(OWNER).slice(before.length).map(text=>text.includes('이벤트 안내'))).toEqual([true,false]);
 });

 it('a message sent to a Telegram conversation from the web is shown there as a line, then its run is followed to the answer',async()=>{
  await service.start();
  await until(()=>agent.outside!==undefined,'outside hook');
  agent.runId=randomUUID();
  // Another platform's conversation is not this channel's.
  agent.outside!({runId:randomUUID(),sessionId:randomUUID(),channel:'discord',externalRef:'slack:C0OTHER1',mode:'queued',line:'🌐 웹에서 소유자: 다른 곳',follow:true,requester:{kind:'owner'}});
  agent.outside!({runId:agent.runId,sessionId:randomUUID(),channel:'discord',externalRef:'telegram:'+OWNER,mode:'queued',line:'🌐 웹에서 소유자: 웹에서 보낸 일',follow:true,requester:{kind:'owner'}});
  await until(()=>texts(OWNER).some(text=>text.includes('에이전트 답변')),'answer');
  const all=texts(OWNER);
  expect(all.findIndex(text=>text.includes('🌐 웹에서 소유자: 웹에서 보낸 일'))).toBeGreaterThanOrEqual(0);
  expect(all.findIndex(text=>text.includes('🌐 웹에서 소유자: 웹에서 보낸 일'))).toBeLessThan(all.findIndex(text=>text.includes('에이전트 답변')));
  expect(all.some(text=>text.includes('다른 곳'))).toBe(false);
  // A message steered into that run (already followed): the line only, the run is not followed twice.
  agent.outside!({runId:agent.runId,sessionId:randomUUID(),channel:'discord',externalRef:'telegram:'+OWNER,mode:'steered',line:'🌐 웹에서 소유자 (진행 중인 작업에 추가): 더',follow:true,requester:{kind:'owner'}});
  await until(()=>texts(OWNER).some(text=>text.includes('진행 중인 작업에 추가')),'steered line');
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(texts(OWNER).filter(text=>text.includes('에이전트 답변'))).toHaveLength(1);
 });

 it('runs an allowed DM: live progress edited into one message, then the answer as a reply, with reactions and typing',async()=>{
  agent.hold();
  const asked=telegram.message(OWNER,'기능 만들어줘');
  await until(()=>agent.listener!==undefined,'watch');
  expect(agent.submits[0]).toMatchObject({channel:'discord',externalRef:'telegram:'+OWNER,message:'기능 만들어줘',sender:'User'+OWNER,idempotencyKey:'telegram:'+OWNER+':'+asked,origin:{kind:'dm',platform:'telegram',userId:String(OWNER),channelId:String(OWNER)}});
  agent.emit('run.started',{model:'m'});
  agent.emit('message.delta',{text:'코드를 살펴보는'});
  await until(()=>telegram.of('editMessageText').some(call=>String(call.body.text).includes('살펴보는'))||texts(OWNER).some(text=>text.includes('살펴보는')),'live text');
  agent.emit('message.delta',{text:' 중입니다'});
  await until(()=>telegram.of('editMessageText').some(call=>String(call.body.text).includes('살펴보는 중입니다')),'edited live text');
  // One live message, replying to the owner's message, edited in place.
  expect(telegram.sent(OWNER)).toHaveLength(1);
  expect(telegram.sent(OWNER)[0]!.body).toMatchObject({disable_notification:true,parse_mode:'HTML'});
  expect(telegram.sent(OWNER)[0]!.body).not.toHaveProperty('reply_parameters');
  const live=telegram.sent(OWNER)[0]!.messageId;
  expect(telegram.of('editMessageText').every(call=>call.body.message_id===live)).toBe(true);
  await until(()=>telegram.of('sendChatAction').length>0,'typing');
  agent.open!();
  await until(()=>texts(OWNER).some(text=>text.includes('에이전트 답변')),'answer');
  const answer=telegram.sent(OWNER).find(call=>String(call.body.text).includes('에이전트 답변'))!;
  expect(answer.body).toMatchObject({reply_parameters:{message_id:asked},parse_mode:'HTML'});
  await until(()=>telegram.of('setMessageReaction').some(call=>JSON.stringify(call.body).includes('👌')),'done reaction');
  expect(telegram.of('setMessageReaction').every(call=>call.body.message_id===asked)).toBe(true);
  expect(telegram.of('setMessageReaction').some(call=>JSON.stringify(call.body).includes('⚡'))).toBe(true);
  // The live message ends as a status line.
  await until(()=>telegram.of('editMessageText').some(call=>String(call.body.text).includes('답변은 아래')),'status line');
  expect(problems).toEqual([]);
 });

 it('denies unknown senders, tells a stranger their id once and records names only',async()=>{
  telegram.message(STRANGER,'비밀 내용이 담긴 첫 메시지');
  await until(()=>telegram.sent(STRANGER).length===1,'stranger note');
  expect(texts(STRANGER)[0]).toContain(String(STRANGER));
  telegram.message(STRANGER,'두 번째 메시지');
  await until(()=>service.status().sightings[0]?.count===2,'second sighting');
  expect(telegram.sent(STRANGER)).toHaveLength(1);
  expect(agent.submits).toHaveLength(0);
  expect(service.status().sightings[0]).toMatchObject({userId:String(STRANGER),name:'User'+STRANGER,username:'user'+STRANGER,place:'DM',chatId:null});
  await service.close();
  const saved=(await Promise.all((await readdir(directory,{recursive:true})).map(name=>readFile(join(directory,name),'utf8').catch(()=>'')))).join('\n');
  expect(saved).toContain('User'+STRANGER);
  // Nothing the stranger wrote is kept anywhere (the token itself lives only in the private store's token file).
  expect(saved).not.toContain('비밀 내용');
 });

 it('answers in an allowed group only when mentioned (or replied to), and ignores groups that are not allowed',async()=>{
  const group={id:GROUP,type:'supergroup',title:'릴리스 팀'};
  telegram.message(OWNER,'그냥 잡담',{},group);
  telegram.message(OWNER,MENTION+' 상태 알려줘',{entities:[{type:'mention',offset:0,length:MENTION.length}]},group);
  await until(()=>agent.submits.length===1,'mentioned message');
  expect(agent.submits[0]).toMatchObject({externalRef:'telegram:'+GROUP,message:'상태 알려줘',origin:{kind:'guild',platform:'telegram',channelName:'릴리스 팀',userId:String(OWNER)}});
  telegram.message(OWNER,'답장으로 묻기',{reply_to_message:{message_id:1,from:{id:TELEGRAM_BOT_ID,is_bot:true,first_name:'AgentOS'}}},group);
  await until(()=>agent.submits.length===2,'reply to the bot');
  telegram.message(OWNER,MENTION+' 여기서도',{entities:[{type:'mention',offset:0,length:MENTION.length}]},{id:OTHER_GROUP,type:'supergroup',title:'다른 그룹'});
  await until(()=>service.status().sightings.some(item=>item.chatId===String(OTHER_GROUP)),'unknown group noted');
  // A stranger in an allowed group is not answered either.
  telegram.message(STRANGER,MENTION+' 나도',{entities:[{type:'mention',offset:0,length:MENTION.length}]},group);
  await until(()=>service.status().sightings.some(item=>item.userId===String(STRANGER)),'stranger in group noted');
  await new Promise(resolve=>setTimeout(resolve,100));
  expect(agent.submits.map(item=>item.message)).toEqual(['상태 알려줘','답장으로 묻기']);
  expect(telegram.sent(STRANGER)).toHaveLength(0);
 });

 it('takes photos and documents through getFile and reports what it could not read',async()=>{
  telegram.files.set('photos/ph-big.jpg',PNG);
  // The fake names every file .jpg; the document's own name and bytes decide.
  telegram.files.set('photos/doc1.jpg',Buffer.from('%PDF-1.4\n%fake\n'));
  telegram.message(OWNER,undefined,{caption:'이 사진 봐',photo:[{file_id:'ph-small',file_size:10,width:90,height:90},{file_id:'ph-big',file_size:PNG.length,width:800,height:800}],document:{file_id:'doc1',file_name:'report.pdf',mime_type:'application/pdf',file_size:100}});
  await until(()=>agent.submits.length===1,'photo submitted');
  const submitted=agent.submits[0]!;
  expect(submitted.message).toBe('이 사진 봐');
  expect(submitted.attachments).toHaveLength(2);
  expect(submitted.attachments![0]).toMatchObject({mimeType:'image/png'});
  expect(submitted.attachments![1]).toMatchObject({name:'report.pdf',mimeType:'application/pdf'});
  expect(telegram.of('getFile').map(call=>call.body.file_id)).toEqual(['ph-big','doc1']);
  // A file that is neither a picture, audio nor a document is named with the formats that are taken.
  telegram.message(OWNER,undefined,{caption:'압축 파일',document:{file_id:'doc2',file_name:'tool.7z',mime_type:'application/x-7z-compressed',file_size:100}});
  await until(()=>texts(OWNER).some(text=>text.includes('tool.7z: 지원하지 않는 형식이라 읽지 않았습니다(받는 형식: 사진 PNG·JPEG·GIF·WEBP, 음성, 문서 PDF·HWP')),'skipped note');
 });

 it('shows a question asked while the run goes on at once, keeps typed messages for the run, and marks the click as passed to the work',async()=>{
  agent.hold();
  const live:NativeQuestion={question:'어느 환경에 배포할까요?',kind:'single',options:[{label:'스테이징'},{label:'운영'}]};
  telegram.message(OWNER,'배포 준비해줘');
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('run.question',{askId:'q-abc123',state:'asked',toolCallId:'call-1',ask:live});
  agent.emit('run.job',{jobId:'j-000001',tool:'web_search',label:'web_search "x"',toolCallId:'call-2',state:'running'});
  const keyboardOf=()=>telegram.sent(OWNER).find(call=>JSON.stringify(call.body.reply_markup??{}).includes('inline_keyboard'));
  await until(()=>keyboardOf()!==undefined,'live question with buttons');
  // The live view counts what goes on beside the run.
  await until(()=>[...telegram.sent(OWNER),...telegram.of('editMessageText')].some(call=>String(call.body.text).includes('질문 대기 1')&&String(call.body.text).includes('백그라운드 작업 1')),'status line');
  // A message typed meanwhile is for the run, not an answer to the card.
  agent.steerNext=true;
  telegram.message(OWNER,'로그도 같이 봐줘');
  await until(()=>agent.submits.length===2,'typed message');
  expect(agent.submits[1]!.message).toBe('로그도 같이 봐줘');
  const ask=keyboardOf()!,rows=(ask.body.reply_markup as {inline_keyboard:{text:string;callback_data:string}[][]}).inline_keyboard;
  telegram.click(OWNER,OWNER,ask.messageId!,rows[0]![0]!.callback_data);
  await until(()=>agent.submits.length===3,'answer submitted');
  expect(agent.submits[2]!.message).toBe('질문: 어느 환경에 배포할까요?\n답변: 스테이징');
  await until(()=>telegram.of('editMessageText').some(call=>call.body.message_id===ask.messageId&&String(call.body.text).includes('작업에 전달됨')),'card shows it went to the work');
  agent.steerNext=false;
  agent.open!();
 });

 it('posts a standing approval with the exact definition and a private owner review link',async()=>{
  agent.hold();telegram.message(OWNER,'매일 보고해 줘');
  try{
   await until(()=>!!agent.listener,'schedule run');
   const question=standingApprovalQuestion();agent.emit('run.question',{state:'asked',askId:question.automation.id,ask:question});
   const card=()=>telegram.sent(OWNER).find(call=>JSON.stringify(call.body.reply_markup??{}).includes('소유자 승인 열기'));
   await until(()=>!!card(),'standing approval card');
   expect(card()!.body.text).toContain('printf review');
   const rows=(card()!.body.reply_markup as {inline_keyboard:{text:string;url?:string}[][]}).inline_keyboard;
   expect(rows.flat().map(button=>button.text)).toEqual(['켜기','한 번 시험 실행','거절','수정 요청','소유자 승인 열기']);
   expect(rows.flat().at(-1)?.url).toBe(question.automation.reviewUrl);
  }finally{agent.open?.();}
 });

 it('shows model, effort, turns and quota under the live view, and keeps the account name out of it',async()=>{
  agent.hold();
  telegram.message(OWNER,'상태 보여줘');
  await until(()=>agent.listener!==undefined,'watch');
  await until(()=>agent.sides.some(side=>side.message==='/usages'),'quota read');
  agent.emit('run.started',{model:'claude-opus-4-5',effort:'high',connectionLabel:'work-account'});
  agent.emit('run.usage',{contextTokens:10,contextWindow:100,totalTokens:1200,turns:47});
  agent.emit('message.delta',{text:'작업 중'});
  const view=()=>[...telegram.sent(OWNER),...telegram.of('editMessageText')].map(call=>String(call.body.text));
  await until(()=>view().some(text=>text.includes('🧠 Opus 4.5')&&text.includes('effort high')&&text.includes('턴 47/∞')&&text.includes('쿼터 5h 62% 남음 (리셋')&&text.includes('주간 81%')),'status line');
  expect(view().some(text=>text.includes('work-account'))).toBe(false);
  agent.open!();
 });

 it('asks with inline buttons: one choice, several choices with 완료, and a typed answer through ForceReply',async()=>{
  const single:NativeQuestion={question:'어느 쪽으로 할까요?',kind:'single',options:[{label:'A안'},{label:'B안'}],allowOther:true};
  agent.results.push({state:'succeeded',finalText:'두 가지 방법이 있습니다.',errorMessage:null,question:'어느 쪽으로 할까요?',ask:single});
  telegram.message(OWNER,'방법 골라줘');
  const keyboardOf=()=>telegram.sent(OWNER).find(call=>JSON.stringify(call.body.reply_markup??{}).includes('inline_keyboard'));
  await until(()=>keyboardOf()!==undefined,'question with buttons');
  const ask=keyboardOf()!,rows=(ask.body.reply_markup as {inline_keyboard:{text:string;callback_data:string}[][]}).inline_keyboard;
  expect(rows.map(row=>row[0]!.text)).toEqual(['A안','B안','✏️ 직접 입력']);
  telegram.click(OWNER,OWNER,ask.messageId!,rows[1]![0]!.callback_data);
  await until(()=>agent.submits.length===2,'answer submitted');
  expect(agent.submits[1]!.message).toContain('B안');
  expect(agent.submits[1]!.idempotencyKey).toMatch(/^telegram:cb:/);
  await until(()=>telegram.of('answerCallbackQuery').length===1,'click answered');
  await until(()=>telegram.of('editMessageText').some(call=>call.body.message_id===ask.messageId&&String(call.body.text).includes('B안')),'question shows the answer');
  // A second click on the answered question is refused.
  telegram.click(OWNER,OWNER,ask.messageId!,rows[0]![0]!.callback_data);
  await until(()=>telegram.of('answerCallbackQuery').length===2,'second click answered');
  expect(String(telegram.of('answerCallbackQuery')[1]!.body.text)).toContain('이미 답했거나');
  expect(agent.submits).toHaveLength(2);

  // Several choices: toggles redraw the keyboard; 완료 sends the ticked ones.
  const multi:NativeQuestion={question:'무엇을 포함할까요?',kind:'multi',options:[{label:'테스트'},{label:'문서'},{label:'배포'}]};
  agent.results.push({state:'succeeded',finalText:'고르세요.',errorMessage:null,question:'무엇을 포함할까요?',ask:multi});
  telegram.message(OWNER,'다음 질문');
  await until(()=>telegram.sent(OWNER).filter(call=>JSON.stringify(call.body.reply_markup??{}).includes('inline_keyboard')).length===2,'multi question');
  const second=telegram.sent(OWNER).filter(call=>JSON.stringify(call.body.reply_markup??{}).includes('inline_keyboard'))[1]!;
  const data=(second.body.reply_markup as {inline_keyboard:{text:string;callback_data:string}[][]}).inline_keyboard.map(row=>row[0]!);
  expect(data.map(item=>item.text)).toEqual(['⬜ 테스트','⬜ 문서','⬜ 배포','✅ 완료']);
  telegram.click(OWNER,OWNER,second.messageId!,data[0]!.callback_data);
  await until(()=>telegram.of('editMessageReplyMarkup').length===1,'tick redrawn');
  telegram.click(OWNER,OWNER,second.messageId!,data[2]!.callback_data);
  await until(()=>telegram.of('editMessageReplyMarkup').length===2,'second tick redrawn');
  expect(JSON.stringify(telegram.of('editMessageReplyMarkup')[1]!.body)).toContain('☑️ 배포');
  telegram.click(OWNER,OWNER,second.messageId!,data[3]!.callback_data);
  await until(()=>agent.submits.length===4,'multi answer');
  expect(agent.submits[3]!.message).toContain('테스트');
  expect(agent.submits[3]!.message).toContain('배포');
  expect(agent.submits[3]!.message).not.toContain('문서');

  // A typed answer: the ✏️ button asks with ForceReply; the reply to that prompt is the answer.
  agent.results.push({state:'succeeded',finalText:'직접 적어 주세요.',errorMessage:null,question:'어느 쪽으로 할까요?',ask:single});
  telegram.message(OWNER,'세 번째 질문');
  await until(()=>telegram.sent(OWNER).filter(call=>JSON.stringify(call.body.reply_markup??{}).includes('inline_keyboard')).length===3,'third question');
  const third=telegram.sent(OWNER).filter(call=>JSON.stringify(call.body.reply_markup??{}).includes('inline_keyboard'))[2]!;
  const open=(third.body.reply_markup as {inline_keyboard:{text:string;callback_data:string}[][]}).inline_keyboard.at(-1)![0]!;
  telegram.click(OWNER,OWNER,third.messageId!,open.callback_data);
  await until(()=>telegram.sent(OWNER).some(call=>JSON.stringify(call.body.reply_markup??{}).includes('force_reply')),'ForceReply prompt');
  const prompt=telegram.sent(OWNER).find(call=>JSON.stringify(call.body.reply_markup??{}).includes('force_reply'))!;
  telegram.message(OWNER,'C안으로 해 주세요',{reply_to_message:{message_id:prompt.messageId,from:{id:TELEGRAM_BOT_ID,is_bot:true,first_name:'AgentOS'}}});
  await until(()=>agent.submits.length===6,'typed answer');
  expect(agent.submits[5]!.message).toContain('C안으로 해 주세요');
  expect(agent.submits[5]!.idempotencyKey).toMatch(/^telegram:fr:/);
 });

 it('mentions only the requester on a group confirmation and sends its long input silently',async()=>{
  const question:NativeQuestion={question:'실행할까요? @everyone <@12345>',kind:'single',options:[{label:'한 번 허용'},{label:'거절'}],call:{tool:'exec',input:'echo '+ 'x'.repeat(6500)}};
  agent.results.push({state:'succeeded',finalText:'',errorMessage:null,question:question.question,ask:question});
  telegram.message(OWNER,MENTION+' 확인해줘',{entities:[{type:'mention',offset:0,length:MENTION.length}]},{id:GROUP,type:'supergroup'});
  await until(()=>telegram.of('sendDocument').length===1,'confirmation attachment');
  const card=telegram.sent(GROUP).find(call=>JSON.stringify(call.body.reply_markup??{}).includes('inline_keyboard'))!;
  expect(card.body.text).toContain('tg://user?id='+OWNER);
  expect(card.body.text).toContain('&lt;@12345&gt;');
  expect(card.body.disable_notification).toBeUndefined();
  expect(card.body.reply_parameters).toBeUndefined();
  expect(telegram.sent(GROUP).filter(call=>call.body.reply_parameters)).toHaveLength(0);
  expect(telegram.sent(GROUP).filter(call=>!call.body.disable_notification)).toEqual([card]);
  const document=telegram.of('sendDocument')[0]!;
  expect(document.body.disable_notification).toBe(true);
  expect(document.body.reply_parameters).toBeUndefined();
  const rows=(card.body.reply_markup as {inline_keyboard:{callback_data:string}[][]}).inline_keyboard;
  telegram.click(OWNER,GROUP,card.messageId!,rows[0]![0]!.callback_data);
  await until(()=>telegram.of('editMessageText').some(call=>call.body.message_id===card.messageId&&String(call.body.text).includes('✅')),'answered confirmation');
  expect(telegram.of('editMessageText').filter(call=>call.body.message_id===card.messageId).every(call=>!String(call.body.text).includes('tg://user?id='))).toBe(true);
 });

 it('falls back for a poll (one person\'s choice as inline buttons) and a survey (a typed answer listing its fields)',async()=>{
  const poll:NativeQuestion={question:'점심 메뉴는?',kind:'poll',options:[{label:'국밥'},{label:'파스타'}],durationMinutes:30};
  agent.results.push({state:'succeeded',finalText:'투표해 주세요.',errorMessage:null,question:'점심 메뉴는?',ask:poll});
  telegram.message(OWNER,'투표 열어줘');
  const keyboards=()=>telegram.sent(OWNER).filter(call=>JSON.stringify(call.body.reply_markup??{}).includes('inline_keyboard'));
  await until(()=>keyboards().length===1,'poll as buttons');
  const rows=(keyboards()[0]!.body.reply_markup as {inline_keyboard:{text:string;callback_data:string}[][]}).inline_keyboard;
  expect(rows.map(row=>row[0]!.text)).toEqual(['국밥','파스타']);
  expect(String(keyboards()[0]!.body.text)).toContain('📊 점심 메뉴는?');
  telegram.click(OWNER,OWNER,keyboards()[0]!.messageId!,rows[1]![0]!.callback_data);
  await until(()=>agent.submits.length===2,'vote submitted');
  expect(agent.submits[1]!.message).toBe('질문: 📊 점심 메뉴는?\n답변: 파스타');
  const survey:NativeQuestion={question:'회고를 모읍니다',kind:'survey',fields:[{label:'잘한 점'},{label:'아쉬운 점',long:true}]};
  agent.results.push({state:'succeeded',finalText:'적어 주세요.',errorMessage:null,question:'회고를 모읍니다',ask:survey});
  telegram.message(OWNER,'설문 열어줘');
  await until(()=>keyboards().length===2,'survey as a typed answer');
  const text=String(keyboards()[1]!.body.text);
  expect(text).toContain('1. 잘한 점');
  expect(text).toContain('2. 아쉬운 점');
  expect((keyboards()[1]!.body.reply_markup as {inline_keyboard:{text:string}[][]}).inline_keyboard.map(row=>row[0]!.text)).toEqual(['✏️ 답변 입력']);
 });

 it('/new and other side commands go to the agent beside the conversation, also as /new@bot in a group',async()=>{
  telegram.message(OWNER,'/new');
  await until(()=>texts(OWNER).some(text=>text.includes('새 세션')),'new session reply');
  expect(agent.sides[0]).toMatchObject({channel:'discord',externalRef:'telegram:'+OWNER,message:'/new',userId:String(OWNER),platform:'telegram'});
  expect(agent.submits).toHaveLength(0);
  telegram.message(OWNER,'/new@agentos_test_bot',{entities:[{type:'bot_command',offset:0,length:21}]},{id:GROUP,type:'supergroup',title:'릴리스 팀'});
  await until(()=>agent.sides.length===2,'group /new');
  expect(agent.sides[1]).toMatchObject({externalRef:'telegram:'+GROUP,message:'/new',platform:'telegram'});
 });

 it('records who asked with their manager flag, so only managers may change settings',async()=>{
  telegram.message(FRIEND,'설정 바꿔줘');
  await until(()=>agent.submits.length===1,'friend submitted');
  expect(agent.submits[0]!.origin).toMatchObject({platform:'telegram',userId:String(FRIEND)});
  expect(service.isManager(String(OWNER))).toBe(true);
  expect(service.isManager(String(FRIEND))).toBe(false);
  expect(service.isManager(String(STRANGER))).toBe(false);
  expect(wasManager({kind:'telegram',userId:String(OWNER),manager:true})).toBe(true);
  expect(wasManager({kind:'telegram',userId:String(FRIEND),manager:false})).toBe(false);
  expect(requesterLabel({kind:'telegram',userId:String(OWNER),manager:true})).toBe('Telegram 사용자 '+OWNER+' (관리자)');
  // A manager must be an allowed user; the saved settings refuse anything else.
  expect(service.check({enabled:true,allowedUserIds:[String(FRIEND)],managerUserIds:[String(OWNER)]})).toMatch(/관리자/);
  await expect(service.update({enabled:true,allowedUserIds:[String(OWNER)],allowedChats:[{chatId:'12345',requireMention:true}]})).rejects.toThrow(/그룹 ID는 -로/);
 });

 it('rate-limits each chat and waits out Telegram 429 answers',async()=>{
  const controller=new AbortController(),lane=new ChatLane(30,controller.signal,{limit:3,ms:300}),times:number[]=[];
  await Promise.all(Array.from({length:5},()=>lane.run(async()=>{times.push(Date.now());})));
  for(let index=1;index<times.length;index++)expect(times[index]!-times[index-1]!).toBeGreaterThanOrEqual(28);
  // Four requests never fit in one window.
  expect(times[3]!-times[0]!).toBeGreaterThanOrEqual(295);
  telegram.failOnce.set('sendMessage',{code:429,description:'Too Many Requests: retry after 1',retryAfter:0.05});
  telegram.message(OWNER,'안녕');
  await until(()=>texts(OWNER).some(text=>text.includes('에이전트 답변')),'answer after 429');
  // Requests in one chat are at least editGapMs apart.
  const at=telegram.calls.filter(call=>String(call.body.chat_id)===String(OWNER)&&['sendMessage','editMessageText'].includes(call.method)).map(call=>call.at);
  for(let index=1;index<at.length;index++)expect(at[index]!-at[index-1]!).toBeGreaterThanOrEqual(15);
 });

 it('splits long answers at Telegram limits with balanced code fences and escapes HTML',()=>{
  const long='시작\n```ts\n'+'const value = 1;\n'.repeat(600)+'```\n끝';
  const chunks=chunkMarkdown(long,3900);
  expect(chunks.length).toBeGreaterThan(1);
  for(const chunk of chunks){
   expect(chunk.length).toBeLessThanOrEqual(3900);
   expect((chunk.match(/```/g)??[]).length%2).toBe(0);
   expect(telegramHtml(chunk).length).toBeLessThanOrEqual(4096);
  }
  expect(telegramHtml('**굵게** <script> & `a<b`')).toBe('<b>굵게</b> &lt;script&gt; &amp; <code>a&lt;b</code>');
 });

 it('posts steered progress in silent chunks and saves the reply for the final answer',async()=>{
  const report=['## 진행 상황 보고','','| 항목 | 상태 |','|---|---|','| 빌드 | 통과 |','| 테스트 | 진행 중 |','','```ts',...Array.from({length:40},(_,index)=>`const step${index}=await run('단계 ${index}'); // 확인 완료`),'```','',...Array.from({length:90},(_,index)=>`- ${index+1}번째 항목을 확인했고 다음 단계로 넘어갑니다.`),'','남은 일은 하위 작업 결과를 모으는 것입니다.'].join('\n');
  agent.hold();
  const first=telegram.message(OWNER,'긴 작업 해줘');
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'t1',name:'exec',input:{command:'echo working'}});
  await until(()=>telegram.sent(OWNER).length===1,'live view');
  const live=telegram.sent(OWNER)[0]!.messageId!;
  agent.steerNext=true;
  const steer=telegram.message(OWNER,'어디까지 되었지?');
  await until(()=>agent.submits.length===2,'steered');
  agent.emit('run.steered',{text:'어디까지 되었지?',key:'telegram:'+OWNER+':'+steer});
  agent.emit('tool.result',{toolCallId:'t1',name:'exec',isError:false,durationMs:5,summary:'working'});
  agent.emit('message.delta',{text:report.slice(0,100)});
  agent.emit('message.final',{text:report});
  // The work goes on: the reply is known to be intermediate and is sent right away, before the run ends.
  agent.emit('tool.start',{toolCallId:'t2',name:'wait_agent',input:{runId:'x'}});
  await until(()=>texts(OWNER).some(text=>text.includes('남은 일은 하위 작업')),'intermediate reply');
  const sent=telegram.sent(OWNER),startAt=sent.findIndex(call=>String(call.body.text).startsWith('<b>진행 상황 보고</b>')),endAt=sent.findIndex(call=>String(call.body.text).includes('남은 일은 하위 작업'));
  expect(startAt).toBeGreaterThan(0);
  expect(sent[startAt]!.body).toMatchObject({disable_notification:true,parse_mode:'HTML'});
  const chunks=sent.slice(startAt,endAt+1);
  expect(chunks.length).toBeGreaterThanOrEqual(2);
  for(const chunk of chunks){expect(String(chunk.body.text).length).toBeLessThanOrEqual(4096);expect(chunk.body.reply_parameters).toBeUndefined();expect(chunk.body.disable_notification).toBe(true);}
  const html=chunks.map(chunk=>String(chunk.body.text)).join('\n');
  // The table is rendered as for a final answer and every item arrived.
  expect(html).toContain('빌드   │ 통과');
  expect(html).toContain('- 90번째 항목'.replace('- ','• '));
  // The steered message got its 👌 while the first one still works (⚡); the live view moved below the reply and the old one was deleted.
  await until(()=>telegram.of('setMessageReaction').some(call=>call.body.message_id===steer&&JSON.stringify(call.body).includes('👌')),'steer answered');
  await until(()=>telegram.of('deleteMessage').some(call=>call.body.message_id===live),'old live view deleted');
  const after=telegram.sent(OWNER);
  expect(after.length).toBe(endAt+2);
  expect(after.at(-1)!.body.reply_parameters).toBeUndefined();
  // Short narration stays in the live view only.
  agent.emit('tool.result',{toolCallId:'t2',name:'wait_agent',isError:false,durationMs:5,summary:'done'});
  agent.emit('message.final',{text:'Checking the children.'});
  agent.emit('tool.start',{toolCallId:'t3',name:'exec',input:{command:'echo children'}});
  await until(()=>telegram.of('editMessageText').some(call=>String(call.body.text).includes('Checking the children.')),'narration live');
  expect(texts(OWNER).filter(text=>text.includes('Checking the children.'))).toHaveLength(0);
  expect(telegram.of('setMessageReaction').filter(call=>call.body.message_id===first).map(call=>JSON.stringify(call.body.reaction)).at(-1)).toContain('⚡');
  agent.emit('tool.result',{toolCallId:'t3',name:'exec',isError:false,durationMs:5,summary:'ok'});
  agent.emit('message.final',{text:'최종 보고입니다'});
  agent.emit('run.finished',{state:'succeeded'});
  agent.results.push({state:'succeeded',finalText:'최종 보고입니다',errorMessage:null,question:null});
  agent.open!();
  await until(()=>texts(OWNER).some(text=>text.includes('최종 보고입니다')),'final answer');
  await until(()=>telegram.of('editMessageText').some(call=>String(call.body.text).includes('답변은 아래')),'status line');
  expect(texts(OWNER).filter(text=>text.includes('최종 보고입니다'))).toHaveLength(1);
  expect(texts(OWNER).filter(text=>text.startsWith('<b>진행 상황 보고</b>'))).toHaveLength(1);
  expect(telegram.sent(OWNER).find(call=>String(call.body.text).includes('최종 보고입니다'))!.body).toMatchObject({reply_parameters:{message_id:steer}});
  expect(problems).toEqual([]);
 });

 it('delivers exactly one final reply even when its text was posted silently mid-run',async()=>{
  const status='## 상태\n- 빌드 통과\n- 테스트 진행 중';
  agent.hold();
  const original=telegram.message(OWNER,'작업해줘');
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('message.final',{text:status});
  agent.emit('tool.start',{toolCallId:'t1',name:'exec',input:{command:'echo more'}});
  await until(()=>texts(OWNER).some(text=>text.includes('<b>상태</b>')),'intermediate reply');
  agent.emit('tool.result',{toolCallId:'t1',name:'exec',isError:false,durationMs:5,summary:'ok'});
  agent.emit('run.finished',{state:'succeeded'});
  agent.results.push({state:'succeeded',finalText:status,errorMessage:null,question:null});
  agent.open!();
  await until(()=>telegram.of('editMessageText').some(call=>String(call.body.text).includes('답변은 아래')),'status line');
  const all=telegram.sent(OWNER),replies=all.filter(call=>call.body.reply_parameters);
  expect(replies).toHaveLength(1);
  const copies=all.filter(call=>String(call.body.text).includes('<b>상태</b>'));
  expect(copies).toHaveLength(2);
  expect(copies[0]!.body.disable_notification).toBe(true);
  expect(copies[0]!.body.reply_parameters).toBeUndefined();
  expect(copies[1]).toBe(replies[0]);
  expect(copies[1]!.body.reply_parameters).toEqual({message_id:original,allow_sending_without_reply:true});
  expect(copies[1]!.body.disable_notification).toBeUndefined();
  expect(problems).toEqual([]);
 });
});
