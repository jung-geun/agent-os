import {useState,type CSSProperties} from 'react';
import {currentUpdateStage,downloadPercent,downloadText,isUpdateStageName,updateStageLabel,updateStageText,type UpdateActivity,type UpdateProgressView,type UpdateStage} from '@agent-os/contracts/update-progress';
import {MacButton} from '../../mac-app/index.ts';
import {formatSeconds} from '../../upgrade-progress.ts';
import {useNow} from '../../upgrade-progress.tsx';
import {confirmSeconds,reconnectHelpSeconds,unconfirmed,type UpdateWatch} from '../../update-watch.ts';
import './progress-card.css';

/*
 * The update under way (or the last one, for a day) at the top of 설정 › 업데이트: its stages in order, the time it takes and why it ended
 * as it did. A percentage appears only for the download, and only when its size is known; every other stage moves without one.
 */
const closedKey='agentos:update-card-closed';
const readClosed=()=>{try{return window.localStorage.getItem(closedKey);}catch{return null;}};
const triggers={automatic:'자동 업데이트',screen:'화면에서 시작',terminal:'터미널에서 시작'} as const;
const modes={zero_downtime:'무중단 전환',restart:'서비스 재시작'} as const;
const words={pending:'대기',active:'진행 중',done:'완료',failed:'실패',skipped:'건너뜀'} as const;
const marks={pending:'',active:'',done:'✓',failed:'!',skipped:'–'} as const;
const seconds=(from:string|null,to:number)=>from?Math.max(0,(to-Date.parse(from))/1000):null;

/** What the running stage is waiting for, where its name alone does not say. */
function stageNote(stage:UpdateStage,update:UpdateActivity,drain:UpdateProgressView['drain']):string|null{
 if(stage.state!=='active')return null;
 if(stage.name==='download')return update.download?downloadText(update.download):null;
 if(stage.name==='switch')return '새 요청은 이미 새 버전으로 보내고, 잠시 지켜봅니다';
 if(stage.name==='drain')return drain?drain.runs?'이전 버전에서 진행 중인 작업 '+drain.runs+'개':'곧 끝납니다':null;
 return null;
}
function Stages({update,drain,now}:{update:UpdateActivity;drain:UpdateProgressView['drain'];now:number}){
 return <ol className="update-stages">{update.stages.filter(stage=>isUpdateStageName(stage.name)).map(stage=>{
  const taken=stage.state==='active'?seconds(stage.startedAt,now):stage.endedAt&&stage.state!=='skipped'?seconds(stage.startedAt,Date.parse(stage.endedAt)):null,note=stageNote(stage,update,drain);
  return <li key={stage.name} data-stage={stage.name} data-state={stage.state} aria-current={stage.state==='active'?'step':undefined}>
   <i className="update-stage-mark" aria-hidden="true">{marks[stage.state]}</i>
   <span className="update-stage-name">{updateStageLabel(stage.name)}<span className="update-hidden"> · {words[stage.state]}</span>{note&&<small>{note}</small>}</span>
   {stage.state==='skipped'?<span className="update-stage-time" aria-hidden="true">건너뜀</span>:taken!==null&&<span className="update-stage-time">{formatSeconds(taken)}</span>}
  </li>;})}</ol>;
}
/** One part per stage. Only a measured download fills its part step by step; any other running stage is a moving part. */
function Bar({update}:{update:UpdateActivity}){
 const stages=update.stages.filter(stage=>isUpdateStageName(stage.name)),current=currentUpdateStage(stages),percent=current?.name==='download'&&current.state==='active'?downloadPercent(update.download):null;
 const place=current?stages.indexOf(current)+1:0;
 return <div className="update-bar" role="progressbar" aria-label="업데이트 단계" aria-valuetext={(place?place+'/'+stages.length+' 단계 · ':'')+updateStageText(update)} {...percent===null?{}:{'aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':percent}}>
  {(stages.length?stages:[{name:'unknown',state:'active' as const}]).map(stage=><span key={stage.name} data-state={stage.state} data-measured={stage===current&&percent!==null||undefined} style={stage===current&&percent!==null?{'--update-part':percent+'%'} as CSSProperties:undefined}/>)}
 </div>;
}

type Tone='active'|'good'|'warn'|'bad';
function headline(update:UpdateActivity,view:UpdateProgressView,confirmAge:number):{tone:Tone;title:string;text:string|null}{
 const from=update.from??'지금 버전',to=update.to??'새 버전',back=update.kind==='rollback';
 switch(update.state){
  case 'running':return {tone:'active',title:from+' → '+to+(back?' 되돌리는 중':' 업데이트 중'),text:null};
  case 'succeeded':
   if(update.restarted===false)return {tone:'warn',title:to+' 설치를 마쳤습니다',text:'서비스가 꺼져 있어 다음 시작(agentos up)부터 이 버전을 씁니다.'};
   if(unconfirmed(view))return confirmAge<confirmSeconds?{tone:'active',title:from+' → '+to+' 확인 중',text:'설치는 끝났습니다. 새 버전이 응답하는지 확인하는 중입니다(지금 응답하는 버전: '+view.running+').'}
    :{tone:'warn',title:to+' 설치는 끝났지만 '+view.running+'이(가) 실행 중입니다',text:'새 버전이 아직 응답하지 않습니다. 터미널에서 agentos status 로 확인하고, 필요하면 agentos restart 로 다시 시작하세요.'};
   return {tone:'good',title:from+' → '+to+(back?' 되돌렸습니다':' 업데이트했습니다'),text:view.running?'지금 '+view.running+'이(가) 실행 중입니다.':null};
  case 'rolled_back':return {tone:'bad',title:to+(back?'(으)로 가지 못해 ':' 업데이트에 실패해 ')+from+'(으)로 되돌렸습니다',text:update.reason};
  case 'deferred':return {tone:'warn',title:to+(back?' 되돌리기를':' 업데이트를')+' 미뤘습니다',text:update.reason};
  case 'interrupted':return {tone:'bad',title:to+(back?' 되돌리기가':' 업데이트가')+' 중간에 멈췄습니다',text:update.reason};
  default:return {tone:'bad',title:to+(back?' 되돌리기에':' 업데이트에')+' 실패했습니다',text:update.reason};
 }
}

export function UpdateProgressCard({watch}:{watch:UpdateWatch}){
 const {view,reconnectingSince}=watch,update=view?.update??null,drain=view?.drain??null,[closed,setClosed]=useState(readClosed);
 const moving=Boolean(update&&(update.state==='running'||view&&unconfirmed(view)))||drain!==null||reconnectingSince!==null,clock=useNow(moving),now=clock-watch.clockOffset;
 if(!view)return null;
 if(!update||update.id===closed&&!moving){
  // An update from before this version kept a record: only what is left of it can be told.
  return drain?<section className="update-card" data-tone="active" aria-label="업데이트 진행 상황"><p className="update-card-text">이전 버전 {drain.version}이(가) 진행 중이던 작업{drain.runs?' '+drain.runs+'개를':'을'} 마무리하고 있습니다. 새 요청은 지금 버전이 처리합니다.</p></section>:null;
 }
 const {tone,title,text}=headline(update,view,seconds(update.finishedAt,now)??0),running=update.state==='running',away=reconnectingSince===null?null:Math.max(0,(clock-reconnectingSince)/1000);
 const elapsed=running?seconds(update.startedAt,now):update.finishedAt?seconds(update.startedAt,Date.parse(update.finishedAt)):null;
 const facts=[update.trigger?triggers[update.trigger]:null,update.mode?modes[update.mode]:null,elapsed===null?null:formatSeconds(elapsed)+(running?' 지남':' 걸림')].filter(Boolean).join(' · ');
 const close=()=>{try{window.localStorage.setItem(closedKey,update.id);}catch{/* storage blocked: closed until the page is loaded again */}setClosed(update.id);};
 const stages=update.stages.length>0&&<Stages update={update} drain={drain} now={now}/>;
 return <section className="update-card" data-tone={tone} data-state={update.state} aria-label="업데이트 진행 상황">
  <div className="update-card-head"><h3>{title}</h3>{facts&&<span className="update-card-facts">{facts}</span>}{!moving&&<MacButton small role="secondary" onClick={close}>닫기</MacButton>}</div>
  {running&&<Bar update={update}/>}
  {/* Announced: the stage by its name. The bytes and the seconds beside it change too often to be read out. */}
  {running&&<p className="update-hidden" role="status">{reconnectingSince!==null?'서버에 다시 연결하는 중':update.waiting?'터미널에서 확인을 기다리는 중':updateStageLabel(currentUpdateStage(update.stages)?.name??'')}</p>}
  {away!==null&&<p className="update-card-text" data-kind="reconnecting"><i className="update-spinner" aria-hidden="true"/>서버가 다시 시작하는 중입니다. 다시 연결하는 중… {formatSeconds(away)}</p>}
  {away!==null&&away>=reconnectHelpSeconds&&<p className="update-card-text" role="alert">3분 넘게 응답이 없습니다. 이 컴퓨터의 터미널에서 agentos status 로 상태를 확인하세요. 새 버전이 뜨지 않으면 이전 버전으로 자동으로 되돌립니다. 연결되면 이 화면이 이어서 보여 줍니다.</p>}
  {running&&update.waiting&&<p className="update-card-text">터미널에서 적용할지 묻고 있습니다. 거기서 답하면 시작합니다.</p>}
  {running&&!update.detailed&&<p className="update-card-text">{update.trigger==='screen'&&(elapsed??0)<30?'업데이트를 시작하는 중입니다.':'이 업데이트를 하는 버전은 단계를 알려 주지 않습니다. 끝나면 결과를 보여 줍니다.'} 창을 닫아도 계속됩니다.</p>}
  {text&&<p className="update-card-text" data-kind="reason" {...tone==='bad'?{role:'alert'}:{}}>{text}</p>}
  {!running&&!stages&&update.finishedAt===null?null:stages&&(tone==='good'&&!drain?<details className="update-card-more"><summary>단계 보기</summary>{stages}</details>:stages)}
  {drain&&!running&&!update.stages.some(stage=>stage.name==='drain'&&stage.state==='active')&&<p className="update-card-text">이전 버전 {drain.version}이(가) 진행 중이던 작업{drain.runs?' '+drain.runs+'개를':'을'} 마무리하고 있습니다.</p>}
 </section>;
}
