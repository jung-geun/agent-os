import {automationApprovalHint} from '@agent-os/contracts/automation-approval';
import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {impactLine} from '@agent-os/contracts/approval-summary';
import type {NativeQuestion,NativeQuestionCall} from '@agent-os/contracts/native-agent';
import {permissionCardChoices} from '@agent-os/contracts/tool-permissions';

/**
 * A question the agent ended its run on, shown in Discord as one embed card: the question as its title, the choices as buttons
 * (one choice: short labels, or numbered keycaps when the choices need their descriptions, which the card lists once), a select
 * menu (several choices, with their descriptions) and a "직접 입력" button that opens a form. A click sends the choice's own label
 * to the agent in the same words the web panel uses, so "1, 4, 5" never has to be matched against a list the agent may no longer have.
 * Polls and surveys are drawn by discord-poll.ts; who may answer is decided by discord-forms.ts.
 */

const Snowflake=z.string().regex(/^\d{5,25}$/);
/** Discord's limits for messages, embeds, components and forms. */
export const discordLimits={button:80,option:100,optionDescription:100,customId:100,modalTitle:45,inputLabel:45,placeholder:100,answer:4000,content:2000,embedTitle:256,embedDescription:4096,footer:2048,rowButtons:5,rows:5,selectOptions:25} as const;
const limits=discordLimits;

/** An interaction as the gateway delivers it: a click or a choice (3), or a submitted form (5). */
export const Interaction=z.object({
 id:Snowflake,token:z.string().min(1).max(500),type:z.number().int(),
 channel_id:Snowflake,guild_id:Snowflake.optional(),
 member:z.object({nick:z.string().max(100).nullish(),user:z.object({id:Snowflake,username:z.string().max(100).optional(),global_name:z.string().max(100).nullish()})}).optional(),
 user:z.object({id:Snowflake,username:z.string().max(100).optional(),global_name:z.string().max(100).nullish()}).optional(),
 message:z.object({id:Snowflake,flags:z.number().int().optional()}).loose().optional(),
 data:z.object({
  custom_id:z.string().max(limits.customId),
  values:z.array(z.string().max(limits.option)).max(25).optional(),
  components:z.array(z.object({components:z.array(z.object({custom_id:z.string(),value:z.string().max(limits.answer).optional()}).loose()).max(5)}).loose()).max(5).optional(),
 }).loose(),
});
export type Interaction=z.infer<typeof Interaction>;
export const interactionUser=(interaction:Interaction)=>interaction.member?.user.id??interaction.user?.id??null;
/** The clicker's name as AgentOS shows it: server nickname, display name, then user name. */
export const interactionName=(interaction:Interaction)=>{const user=interaction.member?.user??interaction.user;return interaction.member?.nick||user?.global_name||user?.username||null;};
/** The values of a submitted form, by input id. */
export const formValues=(interaction:Interaction)=>new Map((interaction.data.components??[]).flatMap(row=>row.components).map(item=>[item.custom_id,item.value??''] as const));

export const clipTo=(value:string,max:number)=>{
 if(value.length<=max)return value;
 let out='';
 for(const point of value){if(out.length+point.length>max-1)break;out+=point;}
 return out+'…';
};
export const oneLine=(value:string)=>value.replace(/\s+/g,' ').trim();
/** Card colours: waiting, answered, closed. */
export const colors={open:0x5865f2,done:0x57f287,closed:0x80848e} as const;
export const keycaps=['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'] as const;

/** The answer as the agent reads it: the same words the web panel sends; `who` is added when anyone could have answered. */
export function answerText(question:NativeQuestion,chosen:readonly string[],other:string,who?:string|null):string{
 const labels=(question.options??[]).map(option=>option.label).filter(label=>chosen.includes(label));
 return '질문: '+question.question+'\n답변: '+[...labels,...other.trim()?[other.trim()]:[]].join(', ')+(who?'\n답한 사람: '+who:'');
}

/**
 * A message typed while a question waits: the agent gets the question and its numbered choices with it, so "1, 3, 4" can be
 * read even when the run that asked was cut off before its list reached the conversation record.
 */
export function typedAnswerText(question:NativeQuestion,text:string):string{
 const options=(question.options??[]).map((option,index)=>(index+1)+'. '+option.label);
 return ['[Discord에서 직전 질문에 버튼 대신 직접 답한 메시지일 수 있습니다]','질문: '+question.question,...options.length?['선택지:',...options]:[],'','메시지: '+text].join('\n');
}

/** The card's title, and what does not fit in a title (a long question) at the top of its description. */
export function cardHead(icon:string,question:string):{title:string;lead:string}{
 const text=oneLine(question);
 return text.length+icon.length+1<=limits.embedTitle?{title:icon+' '+text,lead:''}:{title:icon+' 질문',lead:'**'+text+'**'};
}
const joinDescription=(...parts:string[])=>clipTo(parts.filter(Boolean).join('\n\n'),limits.embedDescription);

/** Who the card says may answer, for its footer. */
export interface AskAudience {audience:'requester'|'private'|'everyone';requesterName:string|null;/** Said only when the agent chose it: older questions look as they did. */explicit:boolean}
export const anyone:AskAudience={audience:'everyone',requesterName:null,explicit:false};
const audienceNote=(who:AskAudience)=>who.audience!=='everyone'&&who.requesterName?clipTo(oneLine(who.requesterName),40)+'님만 답할 수 있습니다':who.audience==='everyone'&&who.explicit?'누구나 답할 수 있습니다 · 먼저 답한 사람 기준':'';

/** Whether a one-choice question lists its choices in the card (descriptions, long labels, many choices) and numbers its buttons. */
export function listsChoices(question:NativeQuestion){
 const options=question.options??[];
 return options.length>5||options.some(option=>option.description||oneLine(option.label).length>40);
}

const fence='```';
/** A code block's text that cannot end it early: every ``` inside is broken with zero-width spaces. */
export const escapeFence=(text:string)=>text.replace(/```/g,'`\u200b`\u200b`');
/** The name of the file that carries a call's whole input when the card cannot (command.txt). */
export const callFileName='command.txt';
/**
 * The call a confirmation card asks about (NativeQuestion.call) as Markdown for an embed description: "도구: `exec`", the input whole
 * in a code block (line breaks kept), and notes when secrets were hidden or the middle left out. When it does not fit `room`, the
 * block keeps its start and the card says the whole input is in the attached file (`attached`: callFile).
 */
export function callMarkdown(call:NativeQuestionCall,room:number):{text:string;attached:boolean}{
 const head='도구: `'+call.tool.replace(/`/g,"'")+'`',lang=call.tool==='exec'||call.tool==='terminal'?'sh':'';
 const notes=[call.redacted?'*🔒 비밀값으로 보이는 부분은 [가림]으로 바꿔 보여 줍니다 (실행은 원래 값으로).*':'',call.truncated?'*✂️ 입력이 너무 길어 가운데를 생략해 보여 줍니다.*':''].filter(Boolean);
 const body=escapeFence(call.input);
 const full=[head,fence+lang+'\n'+body+'\n'+fence,...notes].join('\n');
 if(full.length<=room)return {text:full,attached:false};
 const pointer='*… 전체 입력은 첨부 파일 '+callFileName+'에 있습니다.*';
 const fixed=[head,fence+lang+'\n\n…\n'+fence,pointer,...notes].join('\n').length;
 const kept=body.slice(0,Math.max(0,room-fixed-1)).replace(/`+$/,'');
 return {text:[head,fence+lang+'\n'+kept+'\n…\n'+fence,pointer,...notes].join('\n'),attached:true};
}
/** The file a card attaches when its call does not fit (sent as multipart, see discord-channel.ts #rest). */
export function callFile(call:NativeQuestionCall){return {name:callFileName,content:call.input};}
/** The description of a confirmation card: the question (when the title could not hold it), the call, then `after` (rule, answer, note). */
function permissionDescription(question:NativeQuestion,lead:string,after:string){
 if(!question.call)return {description:joinDescription(lead,after),attached:false};
 const room=limits.embedDescription-[lead,after].filter(Boolean).join('\n\n').length-4;
 const impact=question.call.impact?'⚠️ **삭제 영향** '+'`'+impactLine(question.call.impact)!.replace(/`/g,"'")+'`':'';
 const call=callMarkdown(question.call,room-impact.length-(impact?2:0));
 return {description:joinDescription(lead,impact,call.text,after),attached:call.attached};
}

/**
 * A tool confirmation card (native-safety.ts confirmQuestion): 한 번 허용, a "항상 허용 ▾" menu of the scopes, 거절, 이유 적고 거절 and 중단.
 * Discord keeps a menu in a row of its own, so the three choices are three rows in that order.
 */
function permissionMessage(question:NativeQuestion,token:string,who:AskAudience){
 const choices=permissionCardChoices(question)!,options=question.options??[];
 const id=(action:string)=>'ask:'+token+':'+action,at=(label:string)=>options.findIndex(option=>option.label===label);
 const head=cardHead('🛡️',question.question);
 const embed:Record<string,unknown>={title:head.title,color:colors.open,footer:{text:clipTo([choices.always.length?'한 번 허용은 이 호출만 · 항상 허용은 범위를 고르면 규칙이 저장됩니다':'한 번 허용은 이 호출만 실행합니다',audienceNote(who)].filter(Boolean).join(' · '),limits.footer)}};
 const {description,attached}=permissionDescription(question,head.lead,choices.rules?'항상 허용 규칙: `'+clipTo(choices.rules,300)+'`':'');
 if(description)embed.description=description;
 const rows:Record<string,unknown>[]=[{type:1,components:[{type:2,style:3,label:choices.once.label,emoji:{name:'✅'},custom_id:id('o'+at(choices.once.label))}]}];
 if(choices.always.length)rows.push({type:1,components:[{type:3,custom_id:id('s'),placeholder:clipTo('항상 허용 ▾ '+choices.rules,limits.placeholder),min_values:1,max_values:1,
  options:choices.always.map(item=>({label:clipTo(item.label,limits.option),value:String(at(item.label)),...item.description?{description:clipTo(oneLine(item.description),limits.optionDescription)}:{}}))}]});
 rows.push({type:1,components:[{type:2,style:4,label:choices.refuse.label,custom_id:id('o'+at(choices.refuse.label))},...question.allowOther?[{type:2,style:2,label:'이유 적고 거절',emoji:{name:'✏️'},custom_id:id('t')}]:[],...choices.abort?[{type:2,style:4,label:choices.abort.label,emoji:{name:'⏹️'},custom_id:id('o'+at(choices.abort.label))}]:[]]});
 return {content:'',embeds:[embed],components:rows,...attached&&question.call?{attachedFiles:[callFile(question.call)]}:{}};
}

/** The question message: an embed card and the components that answer it. Nothing in it is repeated. */
export function askMessage(question:NativeQuestion,token:string,who:AskAudience=anyone){
 if(question.automation){
  const card=question.automation,head=cardHead('📅',question.question),hint=automationApprovalHint(card);
  const input={tool:'자동화 정의',input:card.details},body=callMarkdown(input,limits.embedDescription-hint.length-head.lead.length-8);
  const buttons=(question.options??[]).map((option,index)=>({type:2,style:index===0?3:2,label:option.label,custom_id:'ask:'+token+':o'+index}));
  if(card.ownerOnly&&card.reviewUrl)buttons.push({type:2,style:5,label:'소유자 승인 열기',url:card.reviewUrl} as unknown as typeof buttons[number]);
  return {content:'',embeds:[{title:head.title,description:joinDescription(head.lead,body.text,hint),color:colors.open}],components:[{type:1,components:buttons}],...body.attached?{attachedFiles:[callFile(input)]}:{}};
 }
 if(permissionCardChoices(question))return permissionMessage(question,token,who);
 const options=question.options??[];
 const kind=options.length?question.kind==='multi'?'multi':'single':'text';
 const listed=kind==='single'&&listsChoices(question);
 const other=question.allowOther&&kind!=='text';
 const id=(action:string)=>'ask:'+token+':'+action;
 const head=cardHead('❓',question.question);
 const list=listed?options.map((option,index)=>keycaps[index]+' **'+clipTo(oneLine(option.label),limits.button)+'**'+(option.description?' — '+oneLine(option.description):'')).join('\n'):'';
 const hint=kind==='single'?'버튼을 누르거나 메시지로 답해도 됩니다':kind==='multi'?'메뉴에서 여러 개 고를 수 있습니다 · 메시지로 답해도 됩니다':'버튼을 눌러 입력하거나 메시지로 답해도 됩니다';
 const footer=[hint,audienceNote(who)].filter(Boolean).join(' · ');
 const embed:Record<string,unknown>={title:head.title,color:colors.open,footer:{text:clipTo(footer,limits.footer)}};
 const description=joinDescription(head.lead,list);
 if(description)embed.description=description;
 const rows:Record<string,unknown>[]=[];
 const typed={type:2,style:kind==='text'?1:2,label:kind==='text'?'답변 입력':'직접 입력',emoji:{name:'✏️'},custom_id:id('t')};
 if(kind==='single'){
  const buttons:Record<string,unknown>[]=options.map((option,index)=>listed?{type:2,style:1,emoji:{name:keycaps[index]},custom_id:id('o'+index)}:{type:2,style:1,label:clipTo(oneLine(option.label),limits.button),custom_id:id('o'+index)});
  for(let at=0;at<buttons.length;at+=limits.rowButtons)rows.push({type:1,components:buttons.slice(at,at+limits.rowButtons)});
  if(other){const last=rows.at(-1) as {components:unknown[]}|undefined;if(last&&last.components.length<limits.rowButtons&&options.length<=4)last.components.push(typed);else rows.push({type:1,components:[typed]});}
 }else if(kind==='multi'){
  rows.push({type:1,components:[{type:3,custom_id:id('s'),placeholder:'여러 개 고를 수 있습니다 ('+options.length+'개 중)',min_values:1,max_values:options.length,
   options:options.slice(0,limits.selectOptions).map((option,index)=>({label:clipTo(oneLine(option.label),limits.option),value:String(index),...option.description?{description:clipTo(oneLine(option.description),limits.optionDescription)}:{}}))}]});
  if(other)rows.push({type:1,components:[typed]});
 }else rows.push({type:1,components:[typed]});
 return {content:'',embeds:[embed],components:rows.slice(0,limits.rows)};
}

/** Trusted recipients only, on create. Card edits render without this prefix or any allowed mentions. */
export function mentionCard(body:Record<string,unknown>,userIds:readonly string[]){
 const users=[...new Set(userIds.filter(id=>/^\d{5,25}$/.test(id)))].slice(0,50);
 if(!users.length)return body;
 return {...body,content:users.map(id=>'<@'+id+'>').join(' ')+(body.content?'\n'+body.content:''),allowed_mentions:{parse:[],users}};
}

/** The public card of a question only the requester sees: it names them, and its button opens the form for them alone. */
export function privateCard(token:string,requesterId:string){
 return {
  content:'<@'+requesterId+'>',allowed_mentions:{parse:[],users:[requesterId]},
  embeds:[{title:'🔒 비공개 질문',description:'<@'+requesterId+'> 님에게 질문이 있습니다. **답하기**를 누르면 본인에게만 보이는 선택지가 열립니다.',color:colors.open,footer:{text:'메시지로 답해도 됩니다'}}],
  components:[{type:1,components:[{type:2,style:1,label:'답하기',emoji:{name:'🔒'},custom_id:'ask:'+token+':v'}]}],
 };
}

/** The form a "직접 입력" button opens. */
export function askModal(question:NativeQuestion,token:string){
 return {custom_id:'ask:'+token+':m',title:clipTo(question.automation?'거절 또는 수정 요청':'답변 입력',limits.modalTitle),components:[{type:1,components:[
  {type:4,custom_id:'answer',style:2,label:clipTo(oneLine(question.question),limits.inputLabel),required:true,max_length:limits.answer,placeholder:clipTo(question.placeholder??(question.automation?'거절: 이유 또는 수정 요청: 바꿀 내용':'답변을 입력하세요'),limits.placeholder)},
 ]}]};
}

export const newAskToken=()=>randomBytes(8).toString('hex');
/**
 * `o<n>` a choice, `s` the menu, `t` opens the typed form, `m` the typed form, `v` opens a private question, `p<n>` a poll vote,
 * `x` closes a poll or survey, `r` opens the survey form, `q` the survey form.
 */
export function parseCustomId(value:string){
 const match=/^ask:([0-9a-f]{16}):(o\d|p\d|s|t|m|v|x|r|q)$/.exec(value);
 return match?{token:match[1]!,action:match[2]!}:null;
}

/**
 * What a click or a form means: the labels chosen and any typed text, or that it only opens the form. Null when it does not fit
 * the question (an option that is not there), which is refused rather than guessed.
 */
export function readAnswer(question:NativeQuestion,action:string,interaction:Interaction):{open:true}|{chosen:string[];other:string}|null{
 const options=question.options??[];
 if(action==='t')return {open:true};
 if(action.startsWith('o')){const option=options[Number(action.slice(1))];return option?{chosen:[option.label],other:''}:null;}
 if(action==='s'){
  const picked=(interaction.data.values??[]).map(Number);
  if(!picked.length||picked.some(index=>!Number.isInteger(index)||!options[index]))return null;
  return {chosen:[...new Set(picked)].sort((a,b)=>a-b).map(index=>options[index]!.label),other:''};
 }
 if(action==='m'){
  const value=formValues(interaction).get('answer')?.trim()??'';
  return value?{chosen:[],other:value}:null;
 }
 return null;
}

/** The answer as the card shows it. */
export const shownAnswer=(answer:{chosen:string[];other:string})=>[...answer.chosen,...answer.other?[answer.other]:[]].map(item=>clipTo(oneLine(item),200)).join(', ');

/** The question card once answered: "✅ <who>: <answer>", and no more buttons. */
export function answeredMessage(question:NativeQuestion,answer:{chosen:string[];other:string},who:string|null){
 const said='✅ '+(who?'**'+clipTo(oneLine(who),60)+'**: ':'')+shownAnswer(answer);
 // A confirmation card keeps the call it asked about (its file, if any, stays attached to the message).
 if(permissionCardChoices(question)){const head=cardHead('🛡️',question.question);return {content:'',embeds:[{title:head.title,description:permissionDescription(question,head.lead,said).description,color:colors.done}],components:[]};}
 const head=cardHead('❓',question.question);
 return {content:'',embeds:[{title:head.title,description:joinDescription(head.lead,'✅ '+(who?'**'+clipTo(oneLine(who),60)+'**: ':'')+shownAnswer(answer)),color:colors.done}],components:[]};
}
/** The private card once answered: who answered, never what. */
export function privateAnsweredCard(who:string|null){
 return {content:'',allowed_mentions:{parse:[]},embeds:[{title:'🔒 비공개 질문',description:'✅ '+(who?'**'+clipTo(oneLine(who),60)+'** 님이 ':'')+'답했습니다',color:colors.done}],components:[]};
}
/** A question closed without an answer here (answered by message, replaced by a newer question). */
export function closedMessage(question:NativeQuestion,note:string,secret=false){
 const shown=note.startsWith('⏹')?note:'⏹️ '+note;
 if(!secret&&permissionCardChoices(question)){const head=cardHead('🛡️',question.question);return {content:'',allowed_mentions:{parse:[]},embeds:[{title:head.title,description:permissionDescription(question,head.lead,shown).description,color:colors.closed}],components:[]};}
 const head=secret?{title:'🔒 비공개 질문',lead:''}:cardHead('❓',question.question);
 return {content:'',allowed_mentions:{parse:[]},embeds:[{title:head.title,description:joinDescription(head.lead,shown),color:colors.closed}],components:[]};
}
/**
 * A card with the line saying where it comes from (a confirmation card's conversation, sub-agent and run id): small, at the top of its
 * embed (the embed author). Cards without an embed, or without a source, stay as they are.
 */
export function withSource<T extends Record<string,unknown>>(body:T,source:string|undefined):T{
 const embeds=body.embeds as Record<string,unknown>[]|undefined;
 if(!source||!embeds?.length)return body;
 return {...body,embeds:[{...embeds[0],author:{name:clipTo('📍 '+oneLine(source),256)}},...embeds.slice(1)]};
}
