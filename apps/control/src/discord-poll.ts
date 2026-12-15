import type {NativeQuestion} from '@agent-os/contracts/native-agent';
import {cardHead,clipTo,colors,discordLimits as limits,keycaps,oneLine,type AskAudience} from './discord-ask.ts';
import type {PollVote,SurveyResponse} from './native-ask.ts';

/**
 * Polls and surveys in Discord, drawn from their state (discord-forms.ts). A poll is one card with a bar per choice that is redrawn
 * on every vote, the voters' names unless it is anonymous, and its closing time as the card's timestamp; a survey card lists its
 * questions and who has answered, and its button opens a form with one field per question.
 */

export interface CollectView {question:NativeQuestion;token:string;closesAt:number|null;who:AskAudience;
 votes:readonly PollVote[];responses:readonly SurveyResponse[];
 /** Set once closed: why (마감 버튼, 시간 종료 …) and when. */closed?:{reason:string;at:number}|undefined}

const bar=(share:number)=>{const full=Math.round(share*10);return '`'+'█'.repeat(full)+'░'.repeat(10-full)+'`';};
const names=(list:readonly (string|null)[])=>clipTo(list.map(name=>oneLine(name??'이름 없음')).join(', '),160);
const whoNote=(who:AskAudience)=>who.audience!=='everyone'&&who.requesterName?clipTo(oneLine(who.requesterName),40)+'님만 답할 수 있습니다':'';
const stamp=(at:number|null|undefined)=>at?{timestamp:new Date(at).toISOString()}:{};
const closeButton=(token:string)=>({type:2,style:2,label:'마감',emoji:{name:'⏹️'},custom_id:'ask:'+token+':x'});

/** Whether a poll's buttons carry their labels (few, short choices) or only their numbers (the card lists the labels). */
const labelledVotes=(question:NativeQuestion)=>{const options=question.options??[];return options.length<=5&&options.every(option=>oneLine(option.label).length<=20);};

export function pollMessage(view:CollectView){
 const {question,votes,closed}=view,options=question.options??[];
 const counts=options.map((_,index)=>votes.filter(vote=>vote.picks.includes(index)));
 const most=Math.max(0,...counts.map(list=>list.length)),total=votes.length;
 const lines=options.map((option,index)=>{
  const voters=counts[index]!,share=total?voters.length/total:0;
  const crown=closed&&most>0&&voters.length===most?' 🏆':'';
  return keycaps[index]+' **'+clipTo(oneLine(option.label),limits.button)+'**'+crown+(option.description?' — '+clipTo(oneLine(option.description),160):'')+'\n'
   +bar(share)+' **'+voters.length+'**표 · '+Math.round(share*100)+'%'+(!question.anonymous&&voters.length?' · '+names(voters.map(vote=>vote.name)):'');
 });
 const head=cardHead('📊',question.question);
 const rule=question.multiple?'여러 개 선택 가능':'하나만 선택 · 다시 누르면 취소';
 const footer=closed?['🏁 마감됨','참여 '+total+'명',closed.reason].join(' · '):['참여 '+total+'명',rule,question.anonymous?'익명':'',whoNote(view.who),view.closesAt?'마감':''].filter(Boolean).join(' · ');
 const embed={title:head.title,description:clipTo([head.lead,lines.join('\n\n')].filter(Boolean).join('\n\n'),limits.embedDescription),color:closed?colors.closed:colors.open,footer:{text:clipTo(footer,limits.footer)},...stamp(closed?closed.at:view.closesAt)};
 if(closed)return {content:'',embeds:[embed],components:[]};
 const labelled=labelledVotes(question);
 const buttons=options.map((option,index)=>({type:2,style:1,emoji:{name:keycaps[index]},...labelled?{label:clipTo(oneLine(option.label),20)}:{},custom_id:'ask:'+view.token+':p'+index}));
 const rows:Record<string,unknown>[]=[];
 for(let at=0;at<buttons.length;at+=limits.rowButtons)rows.push({type:1,components:buttons.slice(at,at+limits.rowButtons)});
 rows.push({type:1,components:[closeButton(view.token)]});
 return {content:'',embeds:[embed],components:rows};
}

export function surveyMessage(view:CollectView){
 const {question,responses,closed}=view,fields=question.fields??[];
 const head=cardHead('📝',question.question);
 const list=fields.map((field,index)=>'**'+(index+1)+'.** '+oneLine(field.label)+(field.hint?' — '+oneLine(field.hint):'')+(field.optional?' (선택)':'')).join('\n');
 const answered=responses.length?(closed?'🏁 ':'✅ ')+'응답 '+responses.length+'명: '+names(responses.map(item=>item.name)):closed?'🏁 응답이 없었습니다':'아직 응답이 없습니다';
 const footer=closed?['🏁 마감됨',closed.reason].join(' · '):['응답하기를 눌러 작성 · 마감 전까지 고칠 수 있습니다',whoNote(view.who),view.closesAt?'마감':''].filter(Boolean).join(' · ');
 const embed={title:head.title,description:clipTo([head.lead,list,answered].filter(Boolean).join('\n\n'),limits.embedDescription),color:closed?colors.closed:colors.open,footer:{text:clipTo(footer,limits.footer)},...stamp(closed?closed.at:view.closesAt)};
 if(closed)return {content:'',embeds:[embed],components:[]};
 return {content:'',embeds:[embed],components:[{type:1,components:[{type:2,style:1,label:'응답하기',emoji:{name:'📝'},custom_id:'ask:'+view.token+':r'},closeButton(view.token)]}]};
}

/** The survey form, filled with what this person answered before. */
export function surveyModal(question:NativeQuestion,token:string,previous:readonly string[]=[]){
 return {custom_id:'ask:'+token+':q',title:clipTo(oneLine(question.question),limits.modalTitle),components:(question.fields??[]).slice(0,5).map((field,index)=>({type:1,components:[{
  type:4,custom_id:'f'+index,style:field.long?2:1,label:clipTo(oneLine(field.label),limits.inputLabel),required:!field.optional,max_length:field.long?1500:300,
  ...field.hint?{placeholder:clipTo(field.hint,limits.placeholder)}:{},...previous[index]?{value:previous[index]!.slice(0,field.long?1500:300)}:{},
 }]}))};
}
