import {standingApprovalQuestion} from './automation-approval-fixtures.ts';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import type {NativeEvent,NativeQuestion,NativeSideAnswer} from '@agent-os/contracts/native-agent';
import {NativeChannelPairingList,NativeSlackStatus} from '@agent-os/contracts/native-chat-channels';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {ChannelPairing} from '../../apps/control/src/channel-pairing.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import type {NativeOutsideMessage} from '../../apps/control/src/native-channel-mirror.ts';
import {requesterLabel,wasManager} from '../../apps/control/src/native-requester.ts';
import {SlackChannelService,slackPlain,slackSections} from '../../apps/control/src/slack-channel.ts';
import {registerSlackRoutes} from '../../apps/control/src/slack-routes.ts';
import {AgentOSSettings} from '../../apps/control/src/agentos-settings.ts';
import {FakeSlack,SLACK_APP_TOKEN,SLACK_BOT_TOKEN,SLACK_BOT_USER,type SlackCall} from './fake-slack.ts';

const OWNER='U0OWNER01',FRIEND='U0FRIEND1',STRANGER='U0STRANGE',CHANNEL='C0ALLOWED',OTHER='C0NOTALLOW';
const DM='D'+OWNER.slice(1);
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
 steerNext=false;
 hold(){this.gate=new Promise(resolve=>{this.open=resolve;});}
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){
  this.submits.push(input);
  if(this.steerNext)return {runId:this.runId,state:'running' as const,position:0,steered:true};
  this.runId=randomUUID();return {runId:this.runId,state:'queued' as const,position:0};
 }
 async completion(){await this.gate;return this.results.shift()??this.fallback;}
 async watch(_runId:string,listener:(event:NativeEvent)=>void){this.listener=listener;return ()=>{this.listener=undefined;};}
 async side(input:Parameters<NonNullable<NativeChannelGateway['side']>>[0]):Promise<NativeSideAnswer|null>{
  this.sides.push(input);
  if(input.message==='/usages')return {command:'usages',text:'',usages:STATUS_USAGES};
  return input.message.startsWith('/new')?{command:'new',text:'🆕 새 세션을 시작했습니다.',channelBound:true}:null;
 }
 async cancel(){return undefined;}
 outside:((item:NativeOutsideMessage)=>void)|undefined;
 onOutside(listener:(item:NativeOutsideMessage)=>void){this.outside=listener;return ()=>{this.outside=undefined;};}
 emit(type:string,payload:Record<string,unknown>){this.listener?.({seq:++this.seq,sessionId:randomUUID(),runId:this.runId,parentRunId:null,role:'main',type,payload,createdAt:new Date().toISOString()} as unknown as NativeEvent);}
}

/** What a posted message shows: its section blocks' mrkdwn. */
const shown=(call:SlackCall)=>((call.params.blocks??[]) as {type:string;text?:{text:string}}[]).filter(block=>block.type==='section').map(block=>block.text!.text).join('\n');
const buttonsOf=(call:SlackCall)=>((call.params.blocks??[]) as {type:string;elements?:{action_id:string;text:{text:string}}[]}[]).filter(block=>block.type==='actions').flatMap(block=>block.elements!);

describe('Slack channel for the native agent (Socket Mode)',()=>{
 let slack:FakeSlack,directory:string,store:PrivateStore,agent:FakeAgent,service:SlackChannelService,pairing:ChannelPairing,problems:string[],app:FastifyInstance;
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<250;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const texts=(channel:string)=>slack.posted(channel).map(shown);
 beforeEach(async()=>{
  slack=new FakeSlack();await slack.listen();
  directory=await mkdtemp(join(tmpdir(),'slack-channel-'));store=new PrivateStore(directory);await store.initialize();
  agent=new FakeAgent();problems=[];
  pairing=new ChannelPairing(store);
  service=new SlackChannelService(store,agent,{apiBase:slack.apiBase,fileOrigins:[slack.fileOrigin],editGapMs:20,liveTickMs:60_000,reactionGapMs:5,pingMs:60_000,backoffMs:30,pairing,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,botToken:SLACK_BOT_TOKEN,appToken:SLACK_APP_TOKEN,allowedUserIds:[OWNER,FRIEND],managerUserIds:[OWNER],allowedChannels:[{channelId:CHANNEL,name:'릴리스',requireMention:true}]});
  await until(()=>service.status().state==='ready','ready');
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{void reply.status(error instanceof AppError?error.status:500).send({error:error instanceof Error?error.message:String(error)});});
  const owner=async()=>({id:'owner',kind:'owner' as const,permissions:[],prefixes:[]});
  registerSlackRoutes(app,{slack:service,pairing,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  await app.ready();
 });
 afterEach(async()=>{await app.close();await service.close();await slack.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});

 it('posts a standing approval with the exact definition and a private owner review link',async()=>{
  agent.hold();
  slack.event({type:'message',channel:DM,channel_type:'im',user:OWNER,text:'매일 보고해 줘',ts:'1234.400'});
  try{
   await until(()=>!!agent.listener,'schedule run');
   const question=standingApprovalQuestion();agent.emit('run.question',{state:'asked',askId:question.automation.id,ask:question});
   const card=()=>slack.posted(DM).find(call=>buttonsOf(call).some(button=>button.text.text==='소유자 승인 열기'));
   await until(()=>!!card(),'standing approval card');
   expect(shown(card()!)).toContain('printf review');
   expect(buttonsOf(card()!).map(button=>button.text.text)).toEqual(['켜기','한 번 시험 실행','거절','수정 요청','소유자 승인 열기']);
   expect(buttonsOf(card()!).at(-1)).toMatchObject({url:question.automation.reviewUrl});
  }finally{agent.open?.();}
 });

 it('connects over Socket Mode, acknowledges every envelope and never shows the tokens',async()=>{
  expect(service.status()).toMatchObject({enabled:true,botTokenSet:true,appTokenSet:true,botName:'@agentos',teamName:'테스트 워크스페이스',warning:null,managerUserIds:[OWNER]});
  expect(slack.of('apps.connections.open')).toHaveLength(1);
  const envelope=slack.event({type:'reaction_added',user:OWNER,reaction:'eyes',item:{type:'message',channel:DM,ts:'1.2'},event_ts:'1.3'});
  await until(()=>slack.acks.some(ack=>ack.envelope_id===envelope),'ack');
  // Through the owner's route: only whether each token is set.
  const status=await app.inject({method:'GET',url:'/api/native-agent/slack'});
  expect(status.statusCode).toBe(200);
  expect(NativeSlackStatus.parse(status.json())).toMatchObject({botTokenSet:true,appTokenSet:true});
  expect(status.body).not.toContain(SLACK_BOT_TOKEN);
  expect(status.body).not.toContain(SLACK_APP_TOKEN);
  // Settings list secrets as set/none only.
  const settings=new AgentOSSettings({agent:{status:async()=>({config:{}}) as never,updateConfig:async()=>undefined,turnLimit:()=>({turns:10,unlimited:false,keepGoing:true}),setTurnLimit:async()=>undefined,getSession:async()=>({channel:'console'}),options:{models:{connections:async()=>({items:[]}),models:async()=>({items:[]})}}},slack:service,store,audit:async()=>undefined});
  const entries=await settings.entries();
  expect(entries.secrets).toEqual(expect.arrayContaining([{key:'slack.botToken',state:'설정됨'},{key:'slack.appToken',state:'설정됨'}]));
  expect(entries.items.filter(item=>item.key.startsWith('slack.')).map(item=>item.key)).toEqual(['slack.catchUp','slack.enabled','slack.allowedUserIds','slack.managerUserIds','slack.allowedChannels','slack.guestAccess','slack.guestCooldownMinutes']);
  expect(JSON.stringify(entries)).not.toContain(SLACK_BOT_TOKEN);
  // Test with the saved tokens, then with a wrong one (an error never echoes it).
  const test=await app.inject({method:'POST',url:'/api/native-agent/slack/test',payload:{}});
  expect(test.json()).toMatchObject({ok:true});
  expect(test.json().detail).toContain('@agentos');
  const wrong='xoxb-fake-wrong-token-for-tests';
  const failed=await service.test({botToken:wrong});
  expect(failed).toMatchObject({ok:false});
  expect(failed.detail).toContain('invalid_auth');
  expect(failed.detail).not.toContain(wrong);
  // Missing scopes are named.
  slack.scopes='chat:write,im:history';
  expect((await service.test({})).detail).toContain('reactions:write');
  await service.close();
  const saved=(await Promise.all((await readdir(directory)).filter(name=>!name.includes('token')).map(name=>readFile(join(directory,name),'utf8')))).join('\n');
  expect(saved).not.toContain(SLACK_BOT_TOKEN);
  expect(saved).not.toContain(SLACK_APP_TOKEN);
 });

 it('tarsus-quiet: suppresses silent wakes but shows a failed wake',async()=>{
  await service.start();
  await until(()=>!!agent.outside,'outside hook');
  const before=texts(CHANNEL);
  const wake=()=>agent.outside!({runId:agent.runId=randomUUID(),sessionId:randomUUID(),channel:'discord',externalRef:'slack:'+CHANNEL,mode:'queued',line:'이벤트 안내',follow:true,deferredWake:true,requester:null});
  agent.hold();
  agent.results.push({state:'succeeded',finalText:'',quiet:true,errorMessage:null,question:null});
  wake();
  await until(()=>!!agent.listener,'quiet watch');
  await new Promise(resolve=>setTimeout(resolve,100));
  expect(texts(CHANNEL)).toEqual(before);
  agent.open?.();
  await until(()=>!agent.listener,'quiet completion');
  expect(texts(CHANNEL)).toEqual(before);
  agent.results.push({state:'failed',finalText:null,errorMessage:'fixture failure',question:null});
  wake();
  await until(()=>texts(CHANNEL).some(text=>text.includes('fixture failure')),'failure delivered');
  expect(texts(CHANNEL).slice(before.length).map(text=>text.includes('이벤트 안내'))).toEqual([true,false]);
 });

 it('a message sent to a Slack conversation from the web is shown there as a line, then its run is followed to the answer',async()=>{
  await service.start();
  await until(()=>agent.outside!==undefined,'outside hook');
  agent.runId=randomUUID();
  // Another platform's conversation is not this channel's.
  agent.outside!({runId:randomUUID(),sessionId:randomUUID(),channel:'discord',externalRef:'telegram:5123456789',mode:'queued',line:'🌐 웹에서 소유자: 다른 곳',follow:true,requester:{kind:'owner'}});
  agent.outside!({runId:agent.runId,sessionId:randomUUID(),channel:'discord',externalRef:'slack:'+CHANNEL,mode:'queued',line:'🌐 웹에서 소유자: 웹에서 보낸 일',follow:true,requester:{kind:'owner'}});
  await until(()=>texts(CHANNEL).some(text=>text.includes('에이전트 답변')),'answer');
  const all=texts(CHANNEL);
  expect(all.findIndex(text=>text.includes('🌐 웹에서 소유자: 웹에서 보낸 일'))).toBeGreaterThanOrEqual(0);
  expect(all.findIndex(text=>text.includes('🌐 웹에서 소유자: 웹에서 보낸 일'))).toBeLessThan(all.findIndex(text=>text.includes('에이전트 답변')));
  expect(all.some(text=>text.includes('다른 곳'))).toBe(false);
  // A message steered into that run (already followed): the line only, the run is not followed twice.
  agent.outside!({runId:agent.runId,sessionId:randomUUID(),channel:'discord',externalRef:'slack:'+CHANNEL,mode:'steered',line:'🌐 웹에서 소유자 (진행 중인 작업에 추가): 더',follow:true,requester:{kind:'owner'}});
  await until(()=>texts(CHANNEL).some(text=>text.includes('진행 중인 작업에 추가')),'steered line');
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(texts(CHANNEL).filter(text=>text.includes('에이전트 답변'))).toHaveLength(1);
 });

 it('shows model, effort, turns and quota under the live view, and keeps the account name out of it',async()=>{
  agent.hold();
  slack.message(OWNER,'상태 보여줘');
  await until(()=>agent.listener!==undefined,'watch');
  await until(()=>agent.sides.some(side=>side.message==='/usages'),'quota read');
  agent.emit('run.started',{model:'claude-opus-4-5',effort:'high',connectionLabel:'work-account'});
  agent.emit('run.usage',{contextTokens:10,contextWindow:100,totalTokens:1200,turns:47});
  agent.emit('message.delta',{text:'작업 중'});
  const view=()=>[...slack.posted(DM).map(shown),...slack.of('chat.update').map(shown)];
  await until(()=>view().some(text=>text.includes('🧠 Opus 4.5')&&text.includes('effort high')&&text.includes('턴 47/∞')&&text.includes('쿼터 5h 62% 남음 (리셋')&&text.includes('주간 81%')),'status line');
  expect(view().some(text=>text.includes('work-account'))).toBe(false);
  agent.open!();
 });

 it('runs an allowed DM: live progress edited with chat.update, the answer as a new message, state reactions instead of typing',async()=>{
  agent.hold();
  const asked=slack.message(OWNER,'기능 만들어줘 <https://example.com|예시> &amp; 더');
  await until(()=>agent.listener!==undefined,'watch');
  expect(agent.submits[0]).toMatchObject({channel:'discord',externalRef:'slack:'+DM,message:'기능 만들어줘 예시 (https://example.com) & 더',sender:'User'+OWNER,idempotencyKey:'slack:'+DM+':'+asked,origin:{kind:'dm',platform:'slack',userId:OWNER,channelId:DM}});
  agent.emit('run.started',{model:'m'});
  agent.emit('message.delta',{text:'코드를 살펴보는'});
  await until(()=>texts(DM).some(text=>text.includes('살펴보는'))||slack.of('chat.update').some(call=>shown(call).includes('살펴보는')),'live text');
  agent.emit('message.delta',{text:' 중입니다'});
  await until(()=>slack.of('chat.update').some(call=>shown(call).includes('살펴보는 중입니다')),'edited live text');
  expect(slack.posted(DM)).toHaveLength(1);
  const live=slack.posted(DM)[0]!.ts;
  expect(slack.of('chat.update').every(call=>call.params.ts===live&&call.params.channel===DM)).toBe(true);
  // chat.update takes no unfurl arguments (https://docs.slack.dev/reference/methods/chat.update); chat.postMessage keeps previews off.
  expect(slack.of('chat.update').some(call=>'unfurl_links' in call.params||'unfurl_media' in call.params)).toBe(false);
  expect(slack.of('chat.postMessage').filter(call=>call.params.blocks).every(call=>String(call.params.unfurl_links)==='false')).toBe(true);
  await until(()=>slack.of('reactions.add').some(call=>call.params.name==='hourglass'),'hourglass');
  agent.open!();
  await until(()=>texts(DM).some(text=>text.includes('에이전트 답변')),'answer');
  await until(()=>slack.of('reactions.add').some(call=>call.params.name==='white_check_mark'),'done reaction');
  expect(slack.of('reactions.add').every(call=>call.params.timestamp===asked)).toBe(true);
  expect(slack.of('reactions.remove').some(call=>call.params.name==='hourglass')).toBe(true);
  await until(()=>slack.of('chat.update').some(call=>shown(call).includes('답변은 아래')),'status line');
  expect(slack.posted(DM).every(call=>call.params.thread_ts===undefined)).toBe(true);
  expect(problems).toEqual([]);
 });

 it('answers in an allowed channel in a thread when mentioned, keeps that thread without a mention, ignores the rest',async()=>{
  const root=slack.ts();
  const mention={type:'message',channel:CHANNEL,channel_type:'channel',user:OWNER,text:'<@'+SLACK_BOT_USER+'> 상태 알려줘',ts:root};
  slack.event(mention);
  // The same message as app_mention is handled once.
  slack.event({...mention,type:'app_mention'});
  await until(()=>agent.submits.length===1,'mention');
  expect(agent.submits[0]).toMatchObject({externalRef:'slack:'+CHANNEL+':'+root,message:'상태 알려줘',origin:{kind:'guild',platform:'slack',channelName:'릴리스',guildId:'T0FAKETEAM',userId:OWNER}});
  await until(()=>texts(CHANNEL).some(text=>text.includes('에이전트 답변')),'answer in thread');
  expect(slack.posted(CHANNEL).every(call=>call.params.thread_ts===root)).toBe(true);
  // A follow-up in that thread needs no mention; a plain channel message does.
  slack.event({type:'message',channel:CHANNEL,channel_type:'channel',user:OWNER,text:'이어서 질문',ts:slack.ts(),thread_ts:root});
  slack.event({type:'message',channel:CHANNEL,channel_type:'channel',user:OWNER,text:'그냥 잡담',ts:slack.ts()});
  await until(()=>agent.submits.length===2,'thread follow-up');
  slack.event({type:'app_mention',channel:OTHER,user:OWNER,text:'<@'+SLACK_BOT_USER+'> 여기도',ts:slack.ts()});
  await until(()=>service.status().sightings.some(item=>item.chatId===OTHER),'unknown channel noted');
  slack.event({type:'message',channel:CHANNEL,channel_type:'channel',user:FRIEND,text:'봇 글',ts:slack.ts(),bot_id:'B0OTHER'});
  await new Promise(resolve=>setTimeout(resolve,100));
  expect(agent.submits.map(item=>item.message)).toEqual(['상태 알려줘','이어서 질문']);
  expect(agent.submits[1]!.externalRef).toBe('slack:'+CHANNEL+':'+root);
 });

 it('posts an intermediate reply at once, moves the live view below it (chat.delete) and does not repeat it',async()=>{
  const report='## 진행 상황 보고\n\n| 항목 | 상태 |\n|---|---|\n| 빌드 | 통과 |\n\n'+Array.from({length:60},(_,index)=>`- ${index+1}번째 항목을 확인했습니다.`).join('\n')+'\n\n남은 일은 하위 작업 결과를 모으는 것입니다.';
  agent.hold();
  slack.message(OWNER,'긴 작업 해줘');
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'t1',name:'exec',input:{command:'echo working'}});
  await until(()=>slack.posted(DM).length===1,'live view');
  const live=slack.posted(DM)[0]!.ts!;
  agent.steerNext=true;
  const steer=slack.message(OWNER,'어디까지 되었지?');
  await until(()=>agent.submits.length===2,'steered');
  agent.emit('run.steered',{text:'어디까지 되었지?',key:'slack:'+DM+':'+steer});
  agent.emit('tool.result',{toolCallId:'t1',name:'exec',isError:false,durationMs:5,summary:'working'});
  agent.emit('message.final',{text:report});
  agent.emit('tool.start',{toolCallId:'t2',name:'wait_agent',input:{runId:'x'}});
  await until(()=>texts(DM).some(text=>text.includes('남은 일은 하위 작업')),'intermediate reply');
  const reply=slack.posted(DM).find(call=>shown(call).includes('진행 상황 보고'))!;
  // mrkdwn: the heading bold, the table a code block, every section within 3000 characters.
  expect(shown(reply)).toContain('*진행 상황 보고*');
  expect(shown(reply)).toMatch(/```\n항목 +│ 상태/);
  for(const block of reply.params.blocks as {type:string;text?:{text:string}}[])if(block.type==='section')expect(block.text!.text.length).toBeLessThanOrEqual(3000);
  await until(()=>slack.of('chat.delete').some(call=>call.params.ts===live),'old live view deleted');
  await until(()=>slack.of('reactions.add').some(call=>call.params.timestamp===steer&&call.params.name==='white_check_mark'),'steer answered');
  agent.emit('tool.result',{toolCallId:'t2',name:'wait_agent',isError:false,durationMs:5,summary:'done'});
  agent.emit('message.final',{text:'최종 보고입니다'});
  agent.emit('run.finished',{state:'succeeded'});
  agent.results.push({state:'succeeded',finalText:'최종 보고입니다',errorMessage:null,question:null});
  agent.open!();
  await until(()=>texts(DM).some(text=>text.includes('최종 보고입니다')),'final answer');
  expect(texts(DM).filter(text=>text.startsWith('*진행 상황 보고*'))).toHaveLength(1);
  expect(problems).toEqual([]);
 });

 it('asks with Block Kit buttons; a click answers once, toggles redraw, a typed message answers too',async()=>{
  const single:NativeQuestion={question:'어느 쪽으로 할까요?',kind:'single',options:[{label:'A안'},{label:'B안'}],allowOther:true};
  agent.results.push({state:'succeeded',finalText:'두 가지 방법이 있습니다.',errorMessage:null,question:'어느 쪽으로 할까요?',ask:single});
  slack.message(OWNER,'방법 골라줘');
  const asks=()=>slack.posted(DM).filter(call=>buttonsOf(call).length>0);
  await until(()=>asks().length===1,'question with buttons');
  const ask=asks()[0]!,buttons=buttonsOf(ask);
  expect(ask.params.text).toContain('<@'+OWNER+'>');
  expect(ask.params.reply_broadcast).toBeUndefined();
  expect(ask.params.link_names).toBe('false');
  expect(buttons.map(item=>item.text.text)).toEqual(['A안','B안','✏️ 직접 입력']);
  slack.click(OWNER,DM,ask.ts!,buttons[1]!.action_id);
  await until(()=>agent.submits.length===2,'answer submitted');
  expect(agent.submits[1]!.message).toContain('B안');
  expect(agent.submits[1]!.idempotencyKey).toMatch(/^slack:cb:/);
  await until(()=>slack.of('chat.update').some(call=>call.params.ts===ask.ts&&shown(call).includes('B안')&&buttonsOf(call).length===0),'question shows the answer');
  expect(slack.of('chat.update').filter(call=>call.params.ts===ask.ts).every(call=>!String(call.params.text).includes('<@'))).toBe(true);
  // A second click is refused, only to the clicker.
  slack.click(OWNER,DM,ask.ts!,buttons[0]!.action_id);
  await until(()=>slack.of('chat.postEphemeral').length===1,'ephemeral note');
  expect(String(slack.of('chat.postEphemeral')[0]!.params.text)).toContain('이미 답했거나');
  // Someone not allowed cannot answer.
  slack.click(STRANGER,DM,ask.ts!,buttons[0]!.action_id);
  await until(()=>slack.of('chat.postEphemeral').length===2,'stranger refused');
  expect(String(slack.of('chat.postEphemeral')[1]!.params.text)).toContain('허용된 사용자만');

  const multi:NativeQuestion={question:'무엇을 포함할까요?',kind:'multi',options:[{label:'테스트'},{label:'문서'},{label:'배포'}]};
  agent.results.push({state:'succeeded',finalText:'고르세요.',errorMessage:null,question:'무엇을 포함할까요?',ask:multi});
  slack.message(OWNER,'다음 질문');
  await until(()=>asks().length===2,'multi question');
  const second=asks()[1]!,toggles=buttonsOf(second);
  expect(toggles.map(item=>item.text.text)).toEqual(['⬜ 테스트','⬜ 문서','⬜ 배포','✅ 완료']);
  slack.click(OWNER,DM,second.ts!,toggles[2]!.action_id);
  await until(()=>slack.of('chat.update').some(call=>call.params.ts===second.ts&&buttonsOf(call).some(item=>item.text.text==='☑️ 배포')),'tick redrawn');
  slack.click(OWNER,DM,second.ts!,toggles[3]!.action_id);
  await until(()=>agent.submits.length===4,'multi answer');
  expect(agent.submits[3]!.message).toContain('배포');
  expect(agent.submits[3]!.message).not.toContain('문서');

  // A typed message while a question waits is its answer and closes the buttons.
  agent.results.push({state:'succeeded',finalText:'직접 적어 주세요.',errorMessage:null,question:'어느 쪽으로 할까요?',ask:single});
  slack.message(OWNER,'세 번째 질문');
  await until(()=>asks().length===3,'third question');
  const third=asks()[2]!;
  slack.click(OWNER,DM,third.ts!,buttonsOf(third).at(-1)!.action_id);
  await until(()=>slack.of('chat.postEphemeral').some(call=>String(call.params.text).includes('메시지로 입력')),'typed answer hint');
  slack.message(OWNER,'C안으로 해 주세요');
  await until(()=>agent.submits.length===6,'typed answer');
  expect(agent.submits[5]!.message).toContain('C안으로 해 주세요');
  expect(agent.submits[5]!.message).toContain('어느 쪽으로 할까요?');
 });

 it('pairs a stranger: a six-digit code in the DM, approval on the owner\'s route, then they may talk',async()=>{
  slack.message(STRANGER,'비밀 내용이 담긴 첫 메시지');
  const strangerDm='D'+STRANGER.slice(1);
  await until(()=>slack.posted(strangerDm).length===1,'pairing code');
  const code=/페어링 코드: (\d{6})/.exec(String(slack.posted(strangerDm)[0]!.params.text))?.[1];
  expect(code).toMatch(/^\d{6}$/);
  // Asking again within ten minutes sends nothing new.
  slack.message(STRANGER,'두 번째');
  await until(()=>service.status().sightings[0]?.count===2,'second sighting');
  await new Promise(resolve=>setTimeout(resolve,50));
  expect(slack.posted(strangerDm)).toHaveLength(1);
  expect(agent.submits).toHaveLength(0);
  const list=NativeChannelPairingList.parse((await app.inject({method:'GET',url:'/api/native-agent/pairing'})).json());
  expect(list.items).toEqual([expect.objectContaining({platform:'slack',userId:STRANGER,name:'User'+STRANGER,username:'user_'+STRANGER.toLowerCase(),code})]);
  // A malformed or wrong code is refused.
  expect((await app.inject({method:'POST',url:'/api/native-agent/pairing/approve',payload:{code:'12ab'}})).statusCode).toBe(422);
  const wrong=String((Number(code)+1)%1_000_000).padStart(6,'0');
  expect((await app.inject({method:'POST',url:'/api/native-agent/pairing/approve',payload:{platform:'slack',code:wrong}})).statusCode).toBe(404);
  const approved=await app.inject({method:'POST',url:'/api/native-agent/pairing/approve',payload:{platform:'slack',code}});
  expect(approved.statusCode).toBe(200);
  expect(approved.json()).toEqual({ok:true,platform:'slack',userId:STRANGER,name:'User'+STRANGER});
  expect(service.status().allowedUserIds).toEqual([OWNER,FRIEND,STRANGER]);
  // Approving did not reconnect.
  expect(slack.opened).toBe(1);
  await until(()=>slack.posted(STRANGER).some(call=>String(call.params.text).includes('승인했습니다')),'told they were approved');
  slack.message(STRANGER,'이제 대화');
  await until(()=>agent.submits.length===1,'paired user submitted');
  expect(agent.submits[0]).toMatchObject({message:'이제 대화',origin:{userId:STRANGER}});
  // Not a manager: may talk, not change settings.
  expect(service.isManager(STRANGER)).toBe(false);
  expect(service.isManager(OWNER)).toBe(true);
  expect(wasManager({kind:'slack',userId:OWNER,manager:true})).toBe(true);
  expect(requesterLabel({kind:'slack',userId:OWNER,manager:true})).toBe('Slack 사용자 '+OWNER+' (관리자)');
  // Nothing the stranger wrote is kept.
  await service.close();await pairing.flush();
  const saved=(await Promise.all((await readdir(directory)).map(name=>readFile(join(directory,name),'utf8')))).join('\n');
  expect(saved).not.toContain('비밀 내용');
 });

 it('reconnects when Slack asks (disconnect envelope) and when the socket drops, without losing the conversation',async()=>{
  slack.disconnect('refresh_requested');
  await until(()=>slack.opened===2&&service.status().state==='ready','reconnected after refresh_requested');
  slack.message(OWNER,'첫 번째');
  await until(()=>agent.submits.length===1,'message after refresh');
  slack.drop();
  await until(()=>slack.opened===3&&slack.live===1,'reconnected after a drop');
  await until(()=>service.status().state==='ready','ready again');
  // A delivery Slack repeats (same event_id) is handled once.
  const ts=slack.ts(),event={type:'message',channel:DM,channel_type:'im',user:OWNER,text:'두 번째',ts};
  slack.event(event,'Ev-repeat');slack.event(event,'Ev-repeat');
  await until(()=>agent.submits.length===2,'message after the drop');
  await new Promise(resolve=>setTimeout(resolve,100));
  expect(agent.submits).toHaveLength(2);
  // Socket Mode switched off in the app: an error the owner can read.
  slack.disconnect('link_disabled');
  await until(()=>service.status().state==='error','link disabled');
  expect(service.status().error).toContain('Socket Mode');
 });

 it('takes Slack-hosted pictures with the bot token, skips remote and non-picture files',async()=>{
  slack.files.set('photo.png',PNG);
  slack.files.set('report.pdf',Buffer.from('%PDF-1.4\n%fake\n'));
  slack.message(OWNER,'이 사진 봐',{subtype:'file_share',files:[
   {id:'F1',name:'photo.png',mimetype:'image/png',size:PNG.length,url_private:slack.fileOrigin+'/files/photo.png',url_private_download:slack.fileOrigin+'/files/photo.png'},
   {id:'F2',name:'remote.png',mimetype:'image/png',mode:'external',is_external:true,url_private:'https://evil.example/remote.png'},
   {id:'F3',name:'report.pdf',mimetype:'application/pdf',size:100,url_private:slack.fileOrigin+'/files/report.pdf'},
   {id:'F4',name:'tool.7z',mimetype:'application/x-7z-compressed',size:100,url_private:slack.fileOrigin+'/files/tool.7z'},
  ]});
  await until(()=>agent.submits.length===1,'photo submitted');
  expect(agent.submits[0]!.message).toBe('이 사진 봐');
  expect(agent.submits[0]!.attachments).toHaveLength(2);
  expect(agent.submits[0]!.attachments![0]).toMatchObject({mimeType:'image/png'});
  // Documents are taken too (read_document reads them).
  expect(agent.submits[0]!.attachments![1]).toMatchObject({name:'report.pdf',mimeType:'application/pdf'});
  await until(()=>texts(DM).some(text=>text.includes('tool.7z: 지원하지 않는 형식')&&text.includes('remote.png')),'skipped note');
 });

 it('/new and other commands work as text, as /agentos new, and /stop answers',async()=>{
  slack.message(OWNER,' /new');
  await until(()=>texts(DM).some(text=>text.includes('새 세션')),'new session reply');
  expect(agent.sides[0]).toMatchObject({channel:'discord',externalRef:'slack:'+DM,message:'/new',userId:OWNER,platform:'slack'});
  const envelope=slack.slash(OWNER,DM,'/agentos','new');
  await until(()=>agent.sides.length===2,'slash /agentos new');
  expect(agent.sides[1]).toMatchObject({message:'/new',platform:'slack'});
  expect(slack.acks.find(ack=>ack.envelope_id===envelope)?.payload).toBeUndefined();
  slack.slash(OWNER,CHANNEL,'/agentos','stop');
  await until(()=>texts(CHANNEL).some(text=>text.includes('멈출 작업이 없습니다')),'stop reply');
  const refused=slack.slash(STRANGER,DM,'/agentos','new');
  await until(()=>slack.acks.some(ack=>ack.envelope_id===refused),'stranger ack');
  expect(JSON.stringify(slack.acks.find(ack=>ack.envelope_id===refused)!.payload)).toContain('허용된 사용자만');
  expect(agent.submits).toHaveLength(0);
 });

 it('waits out rate limits, checks its settings and splits long answers into sections',async()=>{
  slack.failOnce.set('chat.postMessage',{status:429,error:'ratelimited',retryAfter:0.05});
  slack.message(OWNER,'안녕');
  await until(()=>texts(DM).some(text=>text.includes('에이전트 답변')),'answer after 429');
  expect(service.check({enabled:true,allowedUserIds:[FRIEND],managerUserIds:[OWNER]})).toMatch(/관리자/);
  await expect(service.update({enabled:true,allowedUserIds:[OWNER],allowedChannels:[{channelId:'D0SOMEDM1',requireMention:true}]})).rejects.toThrow(/C 또는 G/);
  await expect(service.update({enabled:true,clearTokens:true,allowedUserIds:[OWNER]})).rejects.toThrow(/모두 필요/);
  // Lists change without reconnecting.
  await service.update({enabled:true,allowedUserIds:[OWNER,FRIEND],allowedChannels:[]});
  expect(slack.opened).toBe(1);
  const long='시작 & <끝>\n```ts\n'+'const value = 1 && 2;\n'.repeat(400)+'```\n끝';
  const sections=slackSections(long);
  expect(sections.length).toBeGreaterThan(2);
  for(const section of sections){expect(section.length).toBeLessThanOrEqual(3000);expect((section.match(/```/g)??[]).length%2).toBe(0);}
  expect(sections[0]).toContain('&amp; &lt;끝&gt;');
  expect(slackPlain('<@'+SLACK_BOT_USER+'> 안녕 <@U0FRIEND1|친구> <#C0ALLOWED|릴리스> &lt;b&gt;',SLACK_BOT_USER)).toBe('안녕 @친구 #릴리스 <b>');
 });
});
