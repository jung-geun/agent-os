import {useId,type ReactNode} from 'react';
import {Link} from 'react-router';
import type {SaveState,SettingItem} from './agentos-settings-page.tsx';
import {ModelSettingsLadder,modelSteps} from './model-settings-ladder.tsx';
import {modelTiersPath} from './settings-tabs.ts';

export const visualModelSettings={
 'agent.subagentModels':{label:'하위 에이전트 모델',description:'하위 에이전트가 어느 계정을 쓸지 고르세요.'},
 'agent.modelEscalation':{label:'모델 상향',description:'하위 작업이 실패했을 때 다시 시도하는 방식이에요.'},
 'agent.modelTiers':{label:'모델 등급',description:'자동으로 쓰는 모델을 등급별로 고르세요.'},
} as const;
export const isVisualModelSetting=(key:string):key is keyof typeof visualModelSettings=>Object.hasOwn(visualModelSettings,key);
const objectOf=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const arrayOf=(value:unknown):unknown[]=>Array.isArray(value)?value:[];
const providers:Record<string,string>={anthropic:'Claude',claude:'Claude',openai:'OpenAI','openai-codex':'OpenAI',google:'Gemini',gemini:'Gemini'};
const providerName=(id:string)=>Object.hasOwn(providers,id)?providers[id]:id;

type Choice={value:string;label:string;note?:string};
const subagentModes:Choice[]=[{value:'spread',label:'나눠 쓰기',note:'덜 바쁜 쪽부터'}, {value:'ordered',label:'순서대로',note:'후보 목록 순서로'}, {value:'parent',label:'메인과 같은 프로바이더'}];
const apiModes:Choice[]=[{value:'fallback',label:'구독이 안 될 때만'}, {value:'mix',label:'함께',note:'구독과 함께 후보로'}, {value:'never',label:'안 씀'}];
const escalationModes:Choice[]=[{value:'progressive',label:'단계마다 올림',note:'작업에 맞춰 시작'}, {value:'fixed',label:'한 등급만 올림',note:'standard에서 시작'}];
function ChoiceCards({label,choices,value,disabled,onChange}:{label:string;choices:readonly Choice[];value:string;disabled:boolean;onChange:(value:string)=>void}){
 const name=useId();
 return <fieldset className="aos-model-choices" disabled={disabled}>
  <legend>{label}</legend>
  <div className="aos-model-choice-grid" data-count={choices.length}>
   {choices.map(choice=><label key={choice.value} className="aos-model-choice">
    <input type="radio" name={name} value={choice.value} checked={choice.value===value} onChange={()=>onChange(choice.value)}/>
    <span><strong>{choice.label}</strong>{choice.note&&<small>{choice.note}</small>}</span>
   </label>)}
  </div>
 </fieldset>;
}

type SummaryLine={label:string;content:ReactNode};
function Summary({lines}:{lines:readonly SummaryLine[]}){
 if(!lines.length)return null;
 return <div className="aos-model-summary"><strong>따로 정한 설정</strong><dl>{lines.map(line=><div key={line.label}><dt>{line.label}</dt><dd>{line.content}</dd></div>)}</dl></div>;
}
function accountLabelsOf(tierDetail:unknown){
 const labels=new Map<string,string>();
 for(const provider of arrayOf(objectOf(tierDetail).providers))for(const model of arrayOf(objectOf(provider).models)){
  for(const entry of [...arrayOf(objectOf(model).accounts),...arrayOf(objectOf(model).unavailable)]){
   const {connectionId,label}=objectOf(entry);
   if(typeof connectionId==='string'&&typeof label==='string')labels.set(connectionId,label);
  }
 }
 return labels;
}
function CandidateList({entries,accounts}:{entries:readonly unknown[];accounts:ReadonlyMap<string,string>}){
 return <ol className="aos-model-candidates">{entries.map((entry,index)=>{
  if(typeof entry==='string')return <li key={index}><code>{entry}</code></li>;
  const {model,provider,connectionId,billing}=objectOf(entry);
  if(typeof model!=='string'||typeof connectionId!=='string')return null;
  const account=accounts.get(connectionId),shortId=connectionId.length>16?connectionId.slice(0,8)+'…'+connectionId.slice(-4):connectionId;
  return <li key={index}><code>{model}</code><small title={connectionId}>고정 계정 · {account??[typeof provider==='string'?providerName(provider):'',shortId].filter(Boolean).join(' ')} · {billing==='api'?'API':'구독'}</small></li>;
 })}</ol>;
}
function SubagentSummary({value,detail}:{value:Record<string,unknown>;detail:unknown}){
 const lines:SummaryLine[]=[],accounts=accountLabelsOf(detail);
 const order=arrayOf(value.ordered),excluded=arrayOf(value.exclude);
 if(order.length)lines.push({label:'등급 순서',content:order.join(' → ')});
 for(const tier of modelSteps){const entries=arrayOf(value[tier]);if(entries.length)lines.push({label:tier+' 후보',content:<CandidateList entries={entries} accounts={accounts}/>});}
 if(excluded.length)lines.push({label:'제외',content:excluded.join(', ')});
 if(value.top==='allow')lines.push({label:'첫 등급',content:'frontier에서 바로 시작 가능'});
 return <Summary lines={lines}/>;
}
function EscalationSummary({value}:{value:Record<string,unknown>}){
 const lines:SummaryLine[]=[];
 if(typeof value.maxAttempts==='number')lines.push({label:'최대 시도',content:value.maxAttempts+'회'});
 if(value.learn===false)lines.push({label:'성공한 단계 기억',content:'안 함'});
 if(typeof value.deloadAfter==='number'&&value.deloadAfter!==5)lines.push({label:'한 단계 낮춰 보기',content:'연속 '+value.deloadAfter+'회 성공 뒤'});
 if(typeof value.deloadDays==='number'&&value.deloadDays!==7)lines.push({label:'다시 확인',content:value.deloadDays+'일 뒤'});
 if(value.respectExplicit===false)lines.push({label:'지정한 모델·등급',content:'작업에 맞춰 다시 선택'});
 return <Summary lines={lines}/>;
}
function TierSlotsSummary({value}:{value:Record<string,unknown>}){
 const lines:SummaryLine[]=[];
 for(const [provider,slots] of Object.entries(value)){
  const configured=objectOf(slots),entries=modelSteps.flatMap(tier=>{
   const models=arrayOf(configured[tier]);return models.length?[<li key={tier}>{tier} · <code>{models.join(', ')}</code></li>]:[];
  });
  lines.push({label:providerName(provider),content:entries.length?<ul className="aos-model-candidates">{entries}</ul>:'비어 있음'});
 }
 return <Summary lines={lines}/>;
}

export function AdvancedModelSettings({item,state,subagents,tierDetail,jsonEditor}:{item:SettingItem;state:SaveState;subagents:unknown;tierDetail:unknown;jsonEditor:ReactNode}){
 const raw=objectOf(item.value),disabled=!item.canChange||state.busy!==null;
 // Catalogue reads give an object for custom values. Patch just the selected field; don't rebuild hidden fields from the cards.
 const subMode=typeof raw.mode==='string'?raw.mode:item.value==='parent'||item.value==='ordered'?item.value:'spread';
 const apiMode=typeof raw.api==='string'?raw.api:'fallback';
 const escalation=raw.mode==='fixed'||item.value==='fixed'?'fixed':'progressive';
 const setSubagent=(key:'mode'|'api',value:string)=>void state.save(item.key,{...raw,mode:subMode,api:apiMode,[key]:value});
 if(!item.readable)return <p className="muted aos-readonly">저장된 값을 읽지 못했어요.</p>;
 return <div className="aos-model-editor">
  {!item.canChange&&item.reason&&<p className="muted aos-readonly">{item.reason}</p>}
  {item.key==='agent.subagentModels'?<>
   <ChoiceCards label="계정 선택" choices={subagentModes} value={subMode} disabled={disabled} onChange={mode=>setSubagent('mode',mode)}/>
   <ChoiceCards label="API 키" choices={apiModes} value={apiMode} disabled={disabled} onChange={api=>setSubagent('api',api)}/>
   <SubagentSummary value={raw} detail={tierDetail}/>
  </>:item.key==='agent.modelEscalation'?<>
   <ChoiceCards label="재시도" choices={escalationModes} value={escalation} disabled={disabled} onChange={mode=>void state.save(item.key,typeof item.value==='string'?mode:{...raw,mode})}/>
   <ModelSettingsLadder mode={escalation} allowFrontier={objectOf(subagents).top==='allow'}/>
   <EscalationSummary value={raw}/>
  </>:<>
   <Link className="aos-model-link" to={modelTiersPath}>모델 등급 열기 <span aria-hidden="true">→</span></Link>
   <TierSlotsSummary value={raw}/>
  </>}
  <details className="aos-model-json"><summary>JSON으로 편집</summary>{jsonEditor}</details>
 </div>;
}
