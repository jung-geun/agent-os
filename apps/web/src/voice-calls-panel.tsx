import {useEffect,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {realtimePrices,voiceCallLimits,VoiceCallsStatus,type VoiceCallSettingsPatch,type VoiceCallView} from '@agent-os/contracts/voice-call';
import {openAiRealtimeVoices} from '@agent-os/contracts/voice-live';
import {api} from './api.ts';
import {MacButton,MacGroup,MacGroupItem,MacPopupRow,MacRow,MacToggleRow} from './mac-app/index.ts';
import './voice-calls-panel.css';

/*
 * 설정 › 에이전트 › 기본 › 음성 통화 (voice-calls.ts on the server): whether calls use the new layer, the engine and the paid Realtime API with
 * its connection and limits, the calls that run now and the numbers of the last ones. No transcript and no key is ever part of it.
 */
const engineLabel={pipeline:'기본(받아쓰기 → 에이전트 → 음성)','realtime-openai':'OpenAI Realtime'} as const;
const transportLabel={discord:'Discord',livekit:'LiveKit',teams:'Teams',zoom:'Zoom',fake:'시험'} as const;
const stateLabel={connecting:'들어가는 중',connected:'통화 중',reconnecting:'다시 연결하는 중',closed:'끝남'} as const;
const reasonLabel={hangup:'통화 종료',removed:'채널에서 내보내짐',idle:'아무도 없음','minute-limit':'시간 한도','cost-limit':'비용 한도','transport-error':'연결 오류','provider-error':'음성 엔진 오류',shutdown:'AgentOS 종료'} as const;

export const callCost=({kind,usd}:VoiceCallView['metrics']['cost'])=>kind==='free'?'없음':kind==='estimated'?'추정 $'+(usd??0).toFixed(3):usd?'알 수 없음(최소 $'+usd.toFixed(3)+')':'알 수 없음';
const seconds=(ms:number|null)=>ms===null?'–':(ms/1000).toFixed(1)+'초';

function Facts({call,children}:{call:VoiceCallView;children?:React.ReactNode}){
 const {metrics}=call,facts:[string,string][]=[
  ['시간',metrics.minutes.toFixed(1)+' / '+call.maxMinutes+'분'],
  ['응답 지연 p50 / p95',seconds(metrics.latencyP50Ms)+' / '+seconds(metrics.latencyP95Ms)],
  ['발화',metrics.turns+'회'],['끼어들기',metrics.interruptions+'회'],['재연결',metrics.reconnects+'회'],
  ['비용',callCost(metrics.cost)+(call.maxCostUsd!==null?' / $'+call.maxCostUsd:'')],
 ];
 return <article className="voice-call-card" aria-label={call.place+' 통화'}>
  <header><strong>{call.place}</strong><span className="voice-call-state" data-state={call.state}>{call.closeReason?reasonLabel[call.closeReason]:stateLabel[call.state]}</span>{children}</header>
  <p className="voice-call-line">{transportLabel[call.transport]} · {engineLabel[call.engine]} · {call.providers.length?'말소리를 받는 곳: '+call.providers.join(', '):'이 컴퓨터에서만 처리'}</p>
  {call.state!=='closed'&&<p className="voice-call-line">동의 {call.consented} / 참가 {call.participants}명{call.speaking?' · 말하는 중':''}{call.working?' · 진행 중인 작업 '+call.working+'개':''}</p>}
  <dl>{facts.map(([name,value])=><div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
 </article>;
}

function LimitInput({label,value,min,max,step,unit,disabled,save}:{label:string;value:number;min:number;max:number;step:number;unit:string;disabled:boolean;save:(value:number)=>void}){
 const [draft,setDraft]=useState(String(value));
 useEffect(()=>setDraft(String(value)),[value]);
 const commit=()=>{const next=Number(draft);if(draft.trim()&&Number.isFinite(next)&&next>=min&&next<=max){if(next!==value)save(next);}else setDraft(String(value));};
 return <span className="voice-call-limit"><input type="number" aria-label={label} min={min} max={max} step={step} value={draft} disabled={disabled} onChange={event=>setDraft(event.target.value)} onBlur={commit} onKeyDown={event=>{if(event.key==='Enter')commit();}}/><span>{unit}</span></span>;
}

export function VoiceCallsPanel(){
 const cache=useQueryClient(),key=['voice-calls'];
 const status=useQuery({queryKey:key,retry:false,refetchOnWindowFocus:false,queryFn:async()=>VoiceCallsStatus.parse(await api('/api/voice-calls')),refetchInterval:query=>query.state.data?.calls.length?5000:false});
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),data=status.data;
 async function send(path:string,body:object,method:'PUT'|'POST'){
  setBusy(true);setError('');
  try{cache.setQueryData(key,VoiceCallsStatus.parse(await api(path,body,method)));}
  catch(reason){setError(reason instanceof Error?reason.message:'저장하지 못했습니다.');}
  finally{setBusy(false);}
 }
 const save=(patch:VoiceCallSettingsPatch)=>void send('/api/voice-calls/settings',patch,'PUT');
 if(status.error)return <MacGroup title="음성 통화"><MacGroupItem><p role="alert" className="error">음성 통화 설정을 불러오지 못했습니다.</p></MacGroupItem></MacGroup>;
 if(!data)return null;
 const {settings,connections,engines,calls,history}=data,chosen=connections.some(item=>item.id===settings.realtimeConnectionId);
 const blocked=settings.enabled?engines[settings.engine].reason:null;
 return <>
  <MacGroup title="음성 통화" footer="Discord 서버에서 관리자가 /voice join을 쓰면 시작합니다. 참가자마다 직접 동의해야 하고, 확인 카드와 승인은 말로 답할 수 없습니다. 녹음하지 않습니다.">
   <MacToggleRow label="새 음성 통화 기능" description="참가자 동의, 엔진 선택, 시간·비용 한도, 재연결과 통화 지표를 씁니다. 끄면 허용된 사용자의 말을 동의 없이 듣는 이전 방식으로 동작합니다." checked={settings.enabled} disabled={busy} onChange={enabled=>save({enabled})}/>
   {settings.enabled&&<>
    <MacPopupRow label="기본 엔진" description="통화마다 /voice join의 engine 값으로 바꿀 수 있습니다." value={settings.engine} disabled={busy} onChange={engine=>save({engine})} options={[{value:'pipeline',label:engineLabel.pipeline},{value:'realtime-openai',label:engineLabel['realtime-openai']+' (유료)'}]}/>
    <MacRow label="통화 시간 한도" description="이 시간이 지나면 통화를 끝냅니다."><LimitInput label="통화 시간 한도(분)" value={settings.maxMinutes} min={1} max={voiceCallLimits.minutes} step={1} unit="분" disabled={busy} save={maxMinutes=>save({maxMinutes})}/></MacRow>
    <MacToggleRow label="대화를 텍스트 채널에 글로 남기기" description="알아들은 말과 답을 통화의 텍스트 채널에 올립니다." checked={settings.captions} disabled={busy} onChange={captions=>save({captions})}/>
    <MacToggleRow label="OpenAI Realtime 허용" description="유료 API입니다. 아래에서 고른 연결의 API 키로만 과금되고, 다른 연결이나 엔진으로 자동 전환하지 않습니다." checked={settings.realtimeEnabled} disabled={busy} onChange={realtimeEnabled=>save({realtimeEnabled})}/>
   </>}
   {settings.enabled&&settings.realtimeEnabled&&<>
    <MacPopupRow label="과금할 연결" description={connections.length?'OpenAI API 키 연결만 나옵니다.':'OpenAI API 키 연결이 없습니다. AI 프로바이더에서 먼저 추가하세요.'} value={chosen?settings.realtimeConnectionId!:''} disabled={busy||!connections.length} onChange={value=>save({realtimeConnectionId:value||null})} options={[{value:'',label:'고르지 않음'},...connections.map(item=>({value:item.id,label:item.label}))]}/>
    <MacPopupRow label="Realtime 모델" value={settings.realtimeModel} disabled={busy} onChange={realtimeModel=>save({realtimeModel})} options={[...new Set([settings.realtimeModel,...Object.keys(realtimePrices)])].map(value=>({value,label:value}))}/>
    <MacPopupRow label="Realtime 목소리" value={settings.realtimeVoice} disabled={busy} onChange={realtimeVoice=>save({realtimeVoice})} options={[...new Set([settings.realtimeVoice,...openAiRealtimeVoices])].map(value=>({value,label:value}))}/>
    <MacRow label="통화 비용 한도" description="추정 비용이 이 값에 닿으면 통화를 끝냅니다. 진행 중이던 답 하나만큼 넘을 수 있습니다."><LimitInput label="통화 비용 한도(달러)" value={settings.maxCostUsd} min={0.05} max={voiceCallLimits.costUsd} step={0.05} unit="달러" disabled={busy} save={maxCostUsd=>save({maxCostUsd})}/></MacRow>
   </>}
   {blocked&&<MacGroupItem><p className="voice-call-warning" role="status">지금은 통화를 시작할 수 없습니다: {blocked}</p></MacGroupItem>}
   {error&&<MacGroupItem><p role="alert" className="error">{error}</p></MacGroupItem>}
  </MacGroup>
  {(settings.enabled||calls.length>0||history.length>0)&&<MacGroup title="통화 현황">
   {calls.map(call=><MacGroupItem key={call.id}><Facts call={call}><MacButton role="destructive" small disabled={busy} onClick={()=>void send('/api/voice-calls/'+call.id+'/end',{},'POST')}>통화 끝내기</MacButton></Facts></MacGroupItem>)}
   {!calls.length&&<MacGroupItem><p className="voice-call-line">진행 중인 통화가 없습니다.</p></MacGroupItem>}
   {history.slice(0,5).map(call=><MacGroupItem key={call.id}><Facts call={call}><time dateTime={call.startedAt}>{new Date(call.startedAt).toLocaleString('ko-KR',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time></Facts></MacGroupItem>)}
  </MacGroup>}
 </>;
}
