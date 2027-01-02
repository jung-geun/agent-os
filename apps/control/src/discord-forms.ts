import type {NativeAskResolution} from './native-channel.ts';
import {automationApprovalChoices as approvalChoices,automationApprovalHint} from '@agent-os/contracts/automation-approval';
import {z} from 'zod';
import {NativeQuestion} from '@agent-os/contracts/native-agent';
import {answeredCardTail} from '@agent-os/contracts/tool-permissions';
import type {PrivateStore} from './config.ts';
import {answeredMessage,answerText,askMessage,askModal,closedMessage,formValues,interactionName,interactionUser,mentionCard,newAskToken,parseCustomId,privateAnsweredCard,privateCard,readAnswer,withSource,type AskAudience,type Interaction} from './discord-ask.ts';
import {pollMessage,surveyMessage,surveyModal,type CollectView} from './discord-poll.ts';
import {answeredAnswerNote,closedAnswerNote,formAudience,formMinutes,pollResultText,surveyResultText} from './native-ask.ts';
import {chatAnswerShown} from './native-chat-answer.ts';

/**
 * The questions waiting in Discord (ask_user): who may answer each, the votes and responses of polls and surveys, and when they
 * close. Kept in a file of the private store, so a restart neither loses an open poll nor turns its buttons dead: they keep
 * working, and a poll whose time ran out while AgentOS was down is closed and delivered once the bot is connected again.
 *
 * Who may answer: `requester` and `private` questions only the Discord user the run works for (others clicking are told so, only
 * to them); `everyone` any allowed user. A `private` question in a server channel posts a card naming the requester, and its
 * button opens the form as an ephemeral reply only they see: Discord has no ordinary message for one person, only replies to an
 * interaction, so one click is needed. Without a Discord requester (a run from the web or an automation) anyone allowed answers.
 */

export const formsFile='native-discord-forms.json';
const maxForms=200;
const Person=z.object({id:z.string().max(40),name:z.string().max(100).nullable()});
const Form=z.object({
 token:z.string().regex(/^[0-9a-f]{16}$/),channelId:z.string().max(40),guild:z.boolean(),guildId:z.string().max(40).nullable().default(null),runId:z.string().max(80),
 question:NativeQuestion,messageId:z.string().max(40).nullable(),requester:Person.nullable(),
 audience:z.enum(['requester','private','everyone']),explicit:z.boolean(),createdAt:z.number(),closesAt:z.number().nullable(),
 votes:z.record(z.string(),z.object({name:z.string().max(100).nullable(),picks:z.array(z.number().int().min(0).max(9)).max(10)})).default({}),
 responses:z.record(z.string(),z.object({name:z.string().max(100).nullable(),values:z.array(z.string().max(4000)).max(5)})).default({}),
 /** Closed, its result not yet handed to the agent (Discord was not connected); retried on every tick. */
 closed:z.object({reason:z.string().max(200),at:z.number()}).nullable().default(null),
 /** Asked while the run goes on (ask_user, waiting in its call or with wait:false): it neither closes nor is closed by other questions, and typed messages do not answer it. */
 live:z.boolean().optional(),
 /** The open question it shows (native-async.ts): when that closes without an answer (its run ended), so does the card (closeAsk). */
 askId:z.string().max(40).optional(),
 /**
  * A report route's card (an automation's run shown in a channel that is not its conversation, report-routes.ts): its answer goes to
  * this conversation, only managers may answer it, and typed messages in the channel never answer it.
  */
 sessionId:z.string().max(80).optional(),
 /** Where a confirmation card comes from (its conversation, sub-agent and run id), shown small at the top of the card. */
 source:z.string().max(300).optional(),
});
type Form=z.infer<typeof Form>;

/** What the forms need from the Discord channel. */
export interface FormsHost {
 resolve?(askId:string):Promise<NativeAskResolution|null>;
 /** Connected and able to post and deliver. */
 ready():boolean;
 send(channelId:string,body:Record<string,unknown>):Promise<string>;
 edit(channelId:string,messageId:string,body:Record<string,unknown>):Promise<void>;
 /** Deletes a message of the bot; false when Discord refused or it is not connected. */
 remove?(channelId:string,messageId:string):Promise<boolean>;
 /** Answers an interaction (Discord's callback). */
 respond(interaction:Interaction,body:Record<string,unknown>):Promise<void>;
 allowed(userId:string):boolean;
 manager(userId:string):boolean;
 /** Sends `text` to the agent in the form's conversation, like a message from `userId`. False when it cannot now (not connected). */
 deliver(form:{channelId:string;guild:boolean;guildId:string|null;messageId:string|null;sessionId?:string|undefined;askId?:string|undefined},text:string,options:{key:string;sender?:string|undefined;userId?:string|undefined;guildId?:string|undefined}):boolean;
 report(message:string):void;
 now():number;
}

const collecting=(form:Form)=>form.question.kind==='poll'||form.question.kind==='survey';
const expiredNote='이 질문은 이미 답했거나 마감되었습니다. 메시지로 답해 주세요.';

export class DiscordForms {
 #forms=new Map<string,Form>();
 #loading:Promise<void>|undefined;
 #saving:Promise<void>=Promise.resolve();
 #timer:NodeJS.Timeout|undefined;
 #stopped=false;
 constructor(readonly store:PrivateStore,readonly host:FormsHost,readonly options:{tickMs?:number;/** How long an answer may take to reach the agent before its card is opened again. */confirmMs?:number}={}){}

 /** Reads the saved forms once (also when the first question or click comes before start) and starts the clock that closes them. */
 load():Promise<void>{
  this.#loading??=(async()=>{
   try{
    const text=await this.store.get(formsFile);
    const items=text?z.array(z.unknown()).catch([]).parse(JSON.parse(text)):[];
    for(const item of items){const form=Form.safeParse(item);if(form.success&&!this.#forms.has(form.data.token))this.#forms.set(form.data.token,form.data);}
   }catch{this.host.report('Discord 질문 상태 파일을 읽지 못했습니다. 열려 있던 투표·설문은 메시지로 답해 주세요.');}
   this.#arm();
  })();
  return this.#loading;
 }
 stop(){this.#stopped=true;clearInterval(this.#timer);this.#timer=undefined;}
 #arm(){
  if(this.#stopped||this.#timer)return;
  this.#timer=setInterval(()=>void this.tick().catch(()=>undefined),this.options.tickMs??5_000);
  this.#timer.unref?.();
 }
 #save(){
  const body=JSON.stringify([...this.#forms.values(),...this.#sending.values()]);
  this.#saving=this.#saving.then(()=>this.store.setAtomic(formsFile,body)).catch(()=>this.host.report('Discord 질문 상태를 저장하지 못했습니다.'));
  return this.#saving;
 }
 /** Settles once every change so far is on disk. */
 flush(){return this.#saving;}

 #who(form:Form):AskAudience{return {audience:form.audience,requesterName:form.audience==='everyone'?null:form.requester?.name??'요청자',explicit:form.explicit};}
 #view(form:Form):Record<string,unknown>{
  if(collecting(form)){
   const view:CollectView={question:form.question,token:form.token,closesAt:form.closesAt,who:this.#who(form),votes:Object.values(form.votes),responses:Object.values(form.responses),closed:form.closed??undefined};
   return form.question.kind==='poll'?pollMessage(view):surveyMessage(view);
  }
  return withSource(askMessage(form.question,form.token,this.#who(form)),form.source);
 }
 #edit(form:Form,body:Record<string,unknown>){
  if(!form.messageId)return;
  void this.host.edit(form.channelId,form.messageId,{content:'',...body,allowed_mentions:{parse:[]}}).catch(()=>undefined);
 }
 /**
  * An answered question leaves the channel (owner, 2026-12-25): the journal and the web console keep it. The card shows the answer
  * first, so one Discord does not let go of stays behind without buttons. Polls and surveys stay: their card is the result.
  */
 async #settle(form:Form,shown?:Record<string,unknown>){
  if(!form.messageId)return;
  if(shown)await this.host.edit(form.channelId,form.messageId,{content:'',...shown,allowed_mentions:{parse:[]}}).catch(()=>undefined);
  await this.host.remove?.(form.channelId,form.messageId).catch(()=>false);
 }
 #drop(token:string){this.#forms.delete(token);void this.#save();}

 /**
  * Posts a question. Who may answer follows the question's audience and the run's Discord requester; a newer one-answer question
  * closes the one waiting in the same channel (polls and surveys stay open). Throws when Discord refuses it, so the caller can
  * send it as text instead.
  */
 async post({channelId,guild,guildId,runId,question,requester,send,live,askId,sessionId,source,deliveryId,resolution}:{resolution?:()=>Promise<NativeAskResolution|null>;deliveryId?:string;askId?:string|undefined;/** Where a confirmation card comes from (Form.source). */source?:string|undefined;/** A report route's card: answers go to this conversation, managers only (see Form.sessionId). */sessionId?:string|undefined;channelId:string;guild:boolean;guildId?:string|undefined;runId:string;question:NativeQuestion;requester:{id:string;name:string|null}|null;/** How the card is posted (default: the host's send). */send?:(body:Record<string,unknown>)=>Promise<string>;/** Asked while the run goes on (see Form.live). */live?:boolean}){
  await this.load();
  if(deliveryId&&[...this.#forms.values()].some(item=>item.messageId===deliveryId&&item.channelId===channelId&&item.runId===runId))return;
  let audience=formAudience(question);
  if(audience!=='everyone'&&!requester)audience='everyone';
  if(audience==='private'&&(!guild||question.kind==='poll'||question.kind==='survey'))audience='requester';
  const now=this.host.now(),kind=question.kind;
  const form:Form={token:newAskToken(),channelId,guild,guildId:guildId??null,runId,question,messageId:null,requester,audience,
   explicit:question.audience!==undefined&&(audience===question.audience||question.audience==='private'&&audience==='requester'),createdAt:now,
   closesAt:kind==='poll'||kind==='survey'?now+formMinutes(question)*60_000:null,votes:{},responses:{},closed:null,...live?{live:true}:{},...askId?{askId}:{},...sessionId?{sessionId}:{},...source?{source:source.slice(0,300)}:{}};
  if(!collecting(form)&&!live)for(const item of this.#forms.values())if(item.channelId===channelId&&!collecting(item)&&!item.live&&item.sessionId===form.sessionId)this.expire(item.token,'새 질문이 아래에 있습니다.');
  const body=audience==='private'?privateCard(form.token,requester!.id):mentionCard({...this.#view(form),allowed_mentions:{parse:[]}},requester&&!collecting(form)&&!sessionId&&question.audience!=='everyone'?[requester.id]:[]);
  // No await other than the send itself between the last state check and the API call.
  const terminal=await resolution?.();
  if(terminal)return;
  form.messageId=await(send?send(body):this.host.send(channelId,body));
  this.#forms.set(form.token,form);
  // The oldest one-answer questions make room; open polls and surveys are kept until they close.
  for(const item of [...this.#forms.values()]){if(this.#forms.size<=maxForms)break;if(!collecting(item))this.expire(item.token,'오래되어 닫았습니다. 메시지로 답해 주세요.');}
  await this.#save();
  this.#arm();
  // The answer event can arrive while the REST request is in flight, before messageId was known.
  const after=await resolution?.().catch(()=>null);
  if(after?.state==='answered')await this.answerAsk(after.askId,after.answer,after.by,after.via);
  else if(after?.state==='closed')await this.closeAsk(after.askId,after.note);
 }

 /** Read the source of truth for persisted forms, including answers older than the listener replay window. */
 async restoreAsks(resolve:(askId:string)=>Promise<NativeAskResolution|null>){
  await this.load();
  const ids=[...new Set([...this.#forms.values()].flatMap(form=>form.askId?[form.askId]:[]))];
  for(const id of ids){
   const result=await resolve(id).catch(()=>null);
   if(result?.state==='answered')await this.answerAsk(id,result.answer,result.by,result.via);
   else if(result?.state==='closed')await this.closeAsk(id,result.note);
  }
 }

 /** The one-answer question a message typed by `userId` in this channel answers: the newest, when they may answer it. */
 waiting(channelId:string,userId:string|undefined){
  const form=[...this.#forms.values()].filter(item=>item.channelId===channelId&&!collecting(item)&&!item.live&&!item.sessionId).sort((a,b)=>b.createdAt-a.createdAt)[0];
  if(!form)return undefined;
  if(form.audience!=='everyone'&&form.requester&&userId!==form.requester.id)return undefined;
  return {token:form.token,question:form.question};
 }

 /** Closes a one-answer question without an answer: its buttons go and a note says why. */
 expire(token:string,note:string){
  const form=this.#forms.get(token);
  if(!form||collecting(form))return;
  this.#forms.delete(token);
  void this.#save();
  this.#edit(form,form.audience==='private'?closedMessage(form.question,note,true):withSource(closedMessage(form.question,note),form.source));
 }

 /**
  * Cards whose question closed with its run (closeAsk) or was answered elsewhere (answerAsk), with what a late click is told: the work
  * is over, or someone answered already (in memory; a restart forgets them, and the agent refuses such an answer anyway).
  */
 #ended=new Map<string,string>();
 #remember(token:string,reply:string){
  this.#ended.set(token,reply);
  if(this.#ended.size>200)this.#ended.delete(this.#ended.keys().next().value!);
 }
 /**
  * The question `askId` closed without an answer (its run ended or timed out, native-agent.ts closeAsk): its card loses its buttons
  * and shows `note`, and a later click only hears that the work is over.
  */
 async closeAsk(askId:string,note:string){
  await this.load();
  for(const form of [...this.#forms.values()]){
   if(form.askId!==askId)continue;
   if(form.closed)continue;
   this.#remember(form.token,closedAnswerNote);
   if(collecting(form)){this.#drop(form.token);this.#edit(form,withSource(closedMessage(form.question,note),form.source));}
   else this.expire(form.token,note);
  }
 }
 /**
  * The question `askId` was answered somewhere else (the web console, the CLI, another channel or another card of it): every card of
  * it here shows "✅ <who>: <answer>" and loses its buttons (a private one says only who answered), and a late click hears it was
  * answered. The card clicked here was settled by the click itself and is no longer kept.
  */
 async trialAsk(askId:string,note:string){
  await this.load();
  for(const form of this.#forms.values())if(form.askId===askId)await this.host.send(form.channelId,{content:note.slice(0,1900),allowed_mentions:{parse:[]}}).catch(()=>undefined);
 }
 async answerAsk(askId:string,answer:string,by:string,via?:'chat'){
  await this.load();
  for(const form of [...this.#forms.values()]){
   // A poll this channel already closed keeps the counted result it sent as the answer.
   if(form.askId!==askId||collecting(form)&&form.closed)continue;
   this.#forms.delete(form.token);
   this.#remember(form.token,answeredAnswerNote);
   const shown=via==='chat'?chatAnswerShown(answer):answer;
   const body=form.audience==='private'?privateAnsweredCard(by):withSource(answeredMessage(form.question,{chosen:shown?[shown]:[],other:''},by),form.source);
   if(form.live&&form.audience!=='private')for(const embed of body.embeds as Record<string,unknown>[])Object.assign(embed,{footer:{text:answeredCardTail(form.question,answer)}});
   if(collecting(form))this.#edit(form,body);else void this.#settle(form,body);
  }
  await this.#save();
 }

 handles(customId:string){return parseCustomId(customId)!==null;}

 /** A click, a choice or a submitted form on a question. Discord gets its answer within its three seconds. */
 async interact(interaction:Interaction){
  await this.load();
  const id=parseCustomId(interaction.data.custom_id)!,user=interactionUser(interaction),name=interactionName(interaction);
  const note=(content:string)=>this.host.respond(interaction,{type:4,data:{content,flags:64,allowed_mentions:{parse:[]}}});
  if(!user||!this.host.allowed(user)){await note('이 질문에는 허용된 사용자만 답할 수 있습니다.');return;}
  const form=this.#forms.get(id.token);
  if(!form&&this.#sending.has(id.token)){await note('누른 답을 전달하고 있습니다. 잠시만 기다려 주세요.');return;}
  if(!form&&this.#ended.has(id.token)){await note(this.#ended.get(id.token)!);return;}
  if(!form||form.channelId!==interaction.channel_id||form.closed){await note(expiredNote);return;}
  if(form.askId&&this.host.resolve){
   // Discord drops a click that is not answered within three seconds: a slow check is not waited for, the agent itself refuses a late answer.
   const result=await Promise.race([this.host.resolve(form.askId).catch(()=>undefined),new Promise<null>(done=>{setTimeout(()=>done(null),1_500).unref?.();})]);
   if(result?.state==='answered'){void this.answerAsk(result.askId,result.answer,result.by,result.via);await note(answeredAnswerNote);return;}
   if(result?.state==='closed'){void this.closeAsk(result.askId,result.note);await note(closedAnswerNote);return;}
   if(result===undefined){await note('질문 상태를 확인하지 못했습니다. 다시 시도해 주세요.');return;}
   if(!this.#forms.has(id.token)||form.closed){await note(this.#ended.get(id.token)??expiredNote);return;}
  }
  // A report route's card: the channel only gets the report, so only managers answer (or close) it.
  if(form.sessionId&&!this.host.manager(user)){await note('이 질문은 자동화 보고용이라 관리자만 답할 수 있습니다.');return;}
  const only=form.audience!=='everyone'&&form.requester&&form.requester.id!==user?form.requester:null;
  const ownerName=(person:{id:string;name:string|null})=>person.name??'<@'+person.id+'>';
  if(id.action==='x'){
   // 마감: the requester, a manager, or anyone allowed when the run has no Discord requester.
   if(form.requester&&form.requester.id!==user&&!this.host.manager(user)){await note('마감은 '+ownerName(form.requester)+'님이나 관리자만 할 수 있습니다.');return;}
   if(!collecting(form)){await note('이 질문은 마감할 수 없습니다.');return;}
   form.closed={reason:(name??'참여자')+'님이 마감',at:this.host.now()};
   void this.#save();
   await this.host.respond(interaction,{type:7,data:{...this.#view(form),allowed_mentions:{parse:[]}}});
   this.#handOver(form);
   return;
  }
  if(form.question.automation){
   const card=form.question.automation;
   if(Date.parse(card.expiresAt)<=this.host.now()){await note('자동화 승인 요청이 만료되었습니다.');return;}
   if(card.ownerOnly){await note(automationApprovalHint(card));return;}
   if(!this.host.manager(user)){await note('관리자만 자동화 승인에 답할 수 있습니다.');return;}
   const answer=readAnswer(form.question,id.action,interaction);
   if(!answer){await note('카드의 선택지를 고르세요.');return;}
   if('open' in answer||answer.chosen.some(label=>label===approvalChoices.refuse||label===approvalChoices.revise)){
    await this.host.respond(interaction,{type:9,data:askModal(form.question,form.token)});return;
   }
   await note('자동화 결정 요청을 보냈습니다.');
   this.host.deliver(form,answerText(form.question,answer.chosen,answer.other),{key:'discord:i:'+interaction.id,sender:name??undefined,userId:user,guildId:interaction.guild_id});
   return;
  }
  if(only){await note('이 질문은 '+ownerName(only)+'님만 '+(id.action==='v'?'볼':'답할')+' 수 있습니다.');return;}
  if(form.question.kind==='poll'){await this.#vote(form,id.action,interaction,user,name,note);return;}
  if(form.question.kind==='survey'){await this.#survey(form,id.action,interaction,user,name,note);return;}
  if(id.action==='v'){await this.host.respond(interaction,{type:4,data:{...askMessage(form.question,form.token,this.#who(form)),flags:64,allowed_mentions:{parse:[]}}});return;}
  const answer=readAnswer(form.question,id.action,interaction);
  if(!answer){await note('선택한 내용을 읽지 못했습니다. 다시 고르거나 메시지로 답해 주세요.');return;}
  if('open' in answer){await this.host.respond(interaction,{type:9,data:askModal(form.question,form.token)});return;}
  // Taken before the reply to Discord, so a double click answers once. It stays on disk until the agent has the answer.
  this.#forms.delete(form.token);this.#sending.set(form.token,form);
  const everyone=form.audience==='everyone'&&form.explicit;
  // Handed over before anything is shown: a reply Discord refuses (too late, connection lost) must not lose the answer.
  const taken=this.host.deliver(this.host.remove?{...form,messageId:null}:form,answerText(form.question,answer.chosen,answer.other,everyone?name??'이름 없음':null),{key:'discord:i:'+interaction.id,sender:name??undefined,userId:user,guildId:interaction.guild_id});
  if(!taken){this.#sending.delete(form.token);this.#forms.set(form.token,form);await note('지금은 답을 전달하지 못했습니다. 카드는 그대로 열려 있으니 잠시 뒤 다시 눌러 주세요.');return;}
  // The card the click came from shows the answer; a private question's public card says only who answered.
  const answered=withSource(answeredMessage(form.question,answer,name),form.source);
  // A question asked while the run goes on: the answer goes into that work (or starts the next run once it ended). A confirmation
  // card says what became of its call instead: ▶ 실행됨, ⏹ 거절됨, ⏹ 중단됨 (answeredCardTail).
  if(form.live)for(const embed of answered.embeds)Object.assign(embed,{footer:{text:answeredCardTail(form.question,answer.chosen[0]??answer.other)}});
  const shown=await this.host.respond(interaction,{type:7,data:answered}).then(()=>true,()=>false);
  // The click updated the card itself, or (private) the copy only they see.
  void this.#confirm(form,form.audience==='private'?privateAnsweredCard(name):shown?undefined:answered).catch(()=>this.host.report('Discord 질문 답변이 전달됐는지 확인하지 못했습니다.'));
 }
 /** Answers handed to the agent and not yet confirmed by it: kept with the saved forms, so nothing is lost on the way. */
 #sending=new Map<string,Form>();
 /**
  * The card goes only once the agent says the question was answered. An answer that did not arrive puts the card back with its buttons
  * and says so; before, the card was gone here while the question stayed open everywhere else.
  */
 async #confirm(form:Form,shown?:Record<string,unknown>){
  const askId=form.askId,resolve=this.host.resolve;
  let result:NativeAskResolution|null=null;
  if(askId&&resolve){
   const end=Date.now()+(this.options.confirmMs??20_000);
   for(let wait=50;;wait=Math.min(wait*2,1_000)){
    result=await resolve(askId).catch(()=>null);
    if(result||this.#stopped||Date.now()>=end)break;
    await new Promise<void>(done=>{setTimeout(done,wait).unref?.();});
   }
   // Stopped meanwhile: the saved card is checked again at the next start (restoreAsks).
   if(!result&&this.#stopped)return;
  }
  this.#sending.delete(form.token);
  if(askId&&resolve&&result?.state!=='answered'){
   this.#forms.set(form.token,form);
   if(result?.state==='closed'){await this.closeAsk(askId,result.note);return;}
   void this.#save();
   this.#edit(form,form.audience==='private'&&form.requester?privateCard(form.token,form.requester.id):this.#view(form));
   await this.host.send(form.channelId,{content:'⚠️ 누른 답이 전달되지 않았습니다. 카드를 다시 열었으니 한 번 더 눌러 주세요.',allowed_mentions:{parse:[]}}).catch(()=>undefined);
   return;
  }
  if(askId)this.#remember(form.token,answeredAnswerNote);
  void this.#save();
  await this.#settle(form,shown);
 }

 async #vote(form:Form,action:string,interaction:Interaction,user:string,name:string|null,note:(content:string)=>Promise<void>){
  const options=form.question.options??[],index=action.startsWith('p')?Number(action.slice(1)):-1;
  if(!options[index]){await note('선택한 내용을 읽지 못했습니다.');return;}
  if(interaction.guild_id&&!form.guildId)form.guildId=interaction.guild_id;
  const before=form.votes[user]?.picks??[];
  const picks=form.question.multiple?before.includes(index)?before.filter(item=>item!==index):[...before,index].sort((a,b)=>a-b):before.length===1&&before[0]===index?[]:[index];
  if(picks.length)form.votes[user]={name,picks};else delete form.votes[user];
  void this.#save();
  const mine=picks.length?picks.map(item=>options[item]!.label).join(', '):'없음 (취소했습니다)';
  // An anonymous poll tells the voter alone what they picked; otherwise the card itself shows their name.
  if(form.question.anonymous){await note('🗳️ 내 투표: '+mine);this.#edit(form,this.#view(form));}
  else await this.host.respond(interaction,{type:7,data:{...this.#view(form),allowed_mentions:{parse:[]}}});
 }

 async #survey(form:Form,action:string,interaction:Interaction,user:string,name:string|null,note:(content:string)=>Promise<void>){
  if(action==='r'){await this.host.respond(interaction,{type:9,data:surveyModal(form.question,form.token,form.responses[user]?.values)});return;}
  if(action!=='q'){await note('선택한 내용을 읽지 못했습니다.');return;}
  const values=formValues(interaction),fields=form.question.fields??[];
  const answers=fields.map((_,index)=>(values.get('f'+index)??'').trim().slice(0,4000));
  if(fields.some((field,index)=>!field.optional&&!answers[index])){await note('필수 항목이 비어 있습니다. 다시 응답하기를 눌러 주세요.');return;}
  if(interaction.guild_id&&!form.guildId)form.guildId=interaction.guild_id;
  const again=!!form.responses[user];
  form.responses[user]={name,values:answers};
  void this.#save();
  // One person's survey (requester audience) is done with their answer.
  if(form.audience!=='everyone'){await note('✅ 응답을 보냈습니다.');await this.close(form,(name??'요청자')+'님이 응답');return;}
  await note(again?'✅ 응답을 고쳤습니다. 마감 전까지 다시 고칠 수 있습니다.':'✅ 응답을 저장했습니다. 마감 전까지 응답하기를 다시 눌러 고칠 수 있습니다.');
  this.#edit(form,this.#view(form));
 }

 /** Closes a poll or survey: the card shows the result, and the agent gets it as the next message of the conversation. */
 async close(form:Form,reason:string){
  if(form.closed)return;
  form.closed={reason,at:this.host.now()};
  await this.#save();
  this.#edit(form,this.#view(form));
  this.#handOver(form);
 }
 #handOver(form:Form){
  const votes=Object.values(form.votes),responses=Object.values(form.responses),reason=form.closed?.reason??'마감';
  const text=form.question.kind==='poll'?pollResultText(form.question,votes,reason):surveyResultText(form.question,responses,reason);
  if(!this.host.deliver(form,text,{key:'discord:form:'+form.token,sender:form.question.kind==='poll'?'투표 결과':'설문 결과',userId:form.requester?.id,guildId:form.guildId??undefined}))return;
  this.#drop(form.token);
 }

 /** Closes polls and surveys whose time is up, and hands over results that could not be delivered before (not connected then). */
 async tick(){
  if(!this.host.ready())return;
  const now=this.host.now();
  for(const form of [...this.#forms.values()]){
   if(form.closed){this.#handOver(form);continue;}
   if(form.closesAt!==null&&form.closesAt<=now)await this.close(form,'시간 종료');
  }
 }

 /** For tests and the status: what is open. */
 open(){return [...this.#forms.values()].map(form=>({token:form.token,kind:form.question.kind,audience:form.audience,closed:!!form.closed,messageId:form.messageId}));}
}

