import type {NativeResumeChoice,NativeResumeSwitch} from './native-channel.ts';

/**
 * `/resume` without a value in Discord: a select menu of earlier sessions (this channel's first, including those `/new` detached,
 * then other recent ones), newest first, at most 25. Picking one rebinds the channel to it; when its newest run ended failed,
 * interrupted or cancelled the message offers "이어서 진행" (continue where it stopped) or "여기서 대화만 이어가기".
 * custom_ids are fixed short strings; a menu posted as a plain message (typed `/resume`) carries the asker's id as a last part so
 * nobody else can use it. Every label is at most 100 characters.
 */

export const resumePickId='resume:pick',resumeGoId='resume:go',resumeStayId='resume:stay';
type Message={content:string;components:Record<string,unknown>[]};

const clip=(value:string,max:number)=>{
 if(value.length<=max)return value;
 let out='';
 for(const point of value){if(out.length+point.length>max-1)break;out+=point;}
 return out+'…';
};
const stateWords:Record<string,string>={succeeded:'완료',failed:'실패',interrupted:'중단됨',cancelled:'취소됨',running:'진행 중',queued:'대기 중'};
export const stateWord=(state:string|null)=>state?stateWords[state]??state:'대화 없음';

/** "방금 전", "3분 전", "3시간 전", "2일 전", "3주 전", "5개월 전". */
export function relativeTime(at:number,now=Date.now()):string{
 if(!Number.isFinite(at))return '시간 미상';
 const seconds=Math.max(0,Math.round((now-at)/1000));
 if(seconds<60)return '방금 전';
 const minutes=Math.floor(seconds/60);
 if(minutes<60)return minutes+'분 전';
 const hours=Math.floor(minutes/60);
 if(hours<24)return hours+'시간 전';
 const days=Math.floor(hours/24);
 if(days<7)return days+'일 전';
 if(days<30)return Math.floor(days/7)+'주 전';
 if(days<365)return Math.floor(days/30)+'개월 전';
 return Math.floor(days/365)+'년 전';
}

const suffix=(user?:string)=>user?':'+user:'';
/** The menu; `user` (a typed `/resume`, posted to everyone) limits it to its asker. Null when there is nothing to pick. */
export function resumeMenu(choices:readonly NativeResumeChoice[],options:{user?:string;now?:number}={}):Message|null{
 const items=choices.slice(0,25);
 if(!items.length)return null;
 const here=items.filter(item=>item.here).length;
 return {content:clip('↩️ **이전 세션 선택** · '+items.length+'개\n고르면 이 채널의 대화가 그 세션으로 바뀝니다 (대화 기록이 이어집니다)'+(here&&here<items.length?'\n-# 이 채널의 세션 '+here+'개가 먼저, 그 아래는 웹·다른 채널의 최근 세션입니다.':''),1900),components:[
  {type:1,components:[{type:3,custom_id:resumePickId+suffix(options.user),placeholder:'세션 고르기',min_values:1,max_values:1,
   options:items.map(item=>({label:clip((item.current?'✅ ':'')+(item.title.replace(/\s+/g,' ').trim()||'(제목 없음)'),100),value:item.id,
    description:clip(item.origin+' · '+relativeTime(item.updatedAt,options.now)+' · '+stateWord(item.state)+(item.current?' · 현재':''),100)}))}]},
 ]};
}
export const noResumeChoices='이전 세션이 아직 없습니다. 메시지를 보내면 이 채널의 첫 세션이 시작됩니다.';

export interface ResumeAction {kind:'pick'|'go'|'stay';sessionId:string;user?:string}
/** What a component of the picker asks for, or null when it is not one of its components. */
export function readResumeAction(customId:string,values:readonly string[]|undefined):ResumeAction|null{
 const parts=customId.split(':');
 if(parts[0]!=='resume')return null;
 const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 if(parts[1]==='pick'&&parts.length<=3){
  const id=values?.length===1?values[0]!:'';
  return uuid.test(id)?{kind:'pick',sessionId:id,...parts[2]?{user:parts[2]}:{}}:null;
 }
 if((parts[1]==='go'||parts[1]==='stay')&&parts.length>=3&&parts.length<=4&&uuid.test(parts[2]!))return {kind:parts[1],sessionId:parts[2]!,...parts[3]?{user:parts[3]}:{}};
 return null;
}
export const isResumePick=(customId:string)=>customId.startsWith('resume:');

/** After the switch: a confirmation, and for a session that stopped without finishing the choice to continue it. */
export function switchedMessage(result:NativeResumeSwitch,user?:string):Message{
 const title=clip(result.title.replace(/\s+/g,' ').trim()||'(제목 없음)',100);
 if(!result.resumable)return {content:clip('✅ 세션 전환: '+title+' · 이제 이 채널 메시지는 이 세션으로 이어집니다'+(result.changed?'':' (이미 이 세션입니다)'),1900),components:[]};
 return {content:clip('✅ 세션 전환: '+title+' · 이제 이 채널 메시지는 이 세션으로 이어집니다\n마지막 실행이 **'+stateWord(result.state)+'** 상태로 끝났습니다. 멈춘 곳에서 이어서 진행할까요?',1900),components:[
  {type:1,components:[
   {type:2,style:1,custom_id:resumeGoId+':'+result.sessionId+suffix(user),label:'이어서 진행'},
   {type:2,style:2,custom_id:resumeStayId+':'+result.sessionId+suffix(user),label:'여기서 대화만 이어가기'},
  ]},
 ]};
}

/**
 * "이어서 진행" under the answer of a run that ended failed, interrupted or cancelled: `/continue` for the channel's conversation, by
 * whoever pressed it. It names no run: the conversation's newest stopped work continues, and Control refuses when there is none.
 */
export const continueButtonId='continue:run';
export const continueButton={type:2,style:1,label:'이어서 진행',custom_id:continueButtonId};
/** The buttons under such an answer: retry the message (a model error) and continue where it stopped. */
export const stoppedRow=(retry:Record<string,unknown>[]|undefined,resume:boolean)=>{
 const buttons=[...resume?[continueButton]:[],...retry??[]];
 return buttons.length?{components:[{type:1,components:buttons}]}:{};
};
