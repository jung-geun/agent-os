import {useState} from 'react';
import {webhookPath,webhookSignatureLabels,type AutomationView,type WebhookSecretIssued} from '@agent-os/contracts/automation';
import {api} from './api.ts';
import {ItemHistory} from './automation-history.tsx';
import type {Draft} from './automation-model.ts';

/*
 * The webhook part of the automation editor: the full URL (the public origin when one is configured, else this page's origin), a copy
 * button, secret generate / rotate (shown once), the signature mode, a curl example matching the chosen mode, and the latest deliveries.
 */
export type IssuedSecret=WebhookSecretIssued&{name:string};
export const hookUrl=(origin:string,hookId:string)=>origin.replace(/\/$/,'')+webhookPath(hookId);
export const hookIdOf=(item:{trigger:{type:string;hookId?:string|undefined}}|null|undefined)=>item?.trigger.type==='webhook'?item.trigger.hookId:undefined;

/** The example call for the chosen authentication; `secret` is a placeholder because the real one cannot be read back. */
export function curlExample(url:string,token:boolean,signature:Draft['hookSignature']){
 const body="'{\"event\":\"deploy\",\"ok\":true}'";
 const lines=signature==='none'?[]:['BODY='+body,'SIG=$(printf \'%s\' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed \'s/^.* //\')'];
 const headers=[...token?['-H "Authorization: Bearer $SECRET"']:[],...signature==='github'?['-H "X-Hub-Signature-256: sha256=$SIG"']:signature==='generic'?['-H "X-Signature: $SIG"']:[],'-H "Content-Type: application/json"'];
 return [...lines,'curl -X POST '+headers.join(' ')+' \\','  -d '+(signature==='none'?body:'"$BODY"')+' \\','  '+url].join('\n');
}

export function useCopy(){
 const [message,setMessage]=useState('');
 const copy=async(text:string,what:string)=>{
  try{await navigator.clipboard.writeText(text);setMessage(what+'을(를) 복사했습니다.');}
  catch{setMessage('복사하지 못했습니다. 직접 선택해서 복사하세요.');}
 };
 return {message,copy};
}

/** The one-time display of a secret that was just generated. */
export function IssuedSecretNotice({issued,origin,onClose}:{issued:IssuedSecret;origin:string;onClose:()=>void}){
 const {message,copy}=useCopy();
 return <section className="automation-secret" aria-label="새 웹훅 시크릿">
  <h2>"{issued.name}" 웹훅 시크릿</h2>
  <p className="automation-note">이 시크릿은 지금 한 번만 표시됩니다. 닫으면 다시 볼 수 없고, 잃어버리면 다시 발급해야 합니다.</p>
  <p><code className="automation-secret-value" tabIndex={0}>{issued.secret}</code></p>
  <p className="automation-secret-url">주소: <code>{hookUrl(origin,issued.hookId)}</code></p>
  <div className="actions"><button type="button" onClick={()=>void copy(issued.secret,'시크릿')}>시크릿 복사</button><button type="button" className="secondary" onClick={onClose}>닫기</button></div>
  <p role="status" className="muted">{message}</p>
 </section>;
}

export function WebhookPanel({draft,origin,onIssued,onChange}:{draft:Draft;origin:string;onIssued:(issued:IssuedSecret)=>void;onChange:(patch:Partial<Draft>)=>void}){
 const {message,copy}=useCopy();
 const [busy,setBusy]=useState(false),[problem,setProblem]=useState('');
 const original=draft.original as AutomationView|null;
 const hookId=hookIdOf(original),url=hookId?hookUrl(origin,hookId):null,hasSecret=original?.webhook?.hasSecret??false;
 const issue=async()=>{
  if(!original||busy)return;
  if(hasSecret&&!window.confirm('시크릿을 다시 발급하면 지금 쓰는 시크릿은 바로 무효가 됩니다. 계속할까요?'))return;
  setBusy(true);setProblem('');
  try{onIssued({...await api<WebhookSecretIssued>('/api/automations/'+original.id+'/webhook-secret',{}),name:original.name});}
  catch(error){setProblem(error instanceof Error?error.message:'시크릿을 발급하지 못했습니다.');}
  finally{setBusy(false);}
 };
 return <>
  <label className="automation-check automation-wide"><input type="checkbox" checked={draft.hookToken} onChange={event=>onChange({hookToken:event.target.checked})}/>토큰 인증 (Authorization: Bearer 또는 X-AgentOS-Token)</label>
  <label>서명 검증
   <select value={draft.hookSignature} onChange={event=>onChange({hookSignature:event.target.value as Draft['hookSignature']})}>{(Object.keys(webhookSignatureLabels) as Draft['hookSignature'][]).map(key=><option key={key} value={key}>{webhookSignatureLabels[key]}</option>)}</select>
   <small>토큰과 서명을 모두 켜면 둘 다 맞아야 합니다. 서명은 요청 본문 원문의 HMAC-SHA256이며 같은 시크릿을 씁니다.</small>
  </label>
  <div className="automation-wide automation-hook">
   <strong>수신 주소</strong>
   {url?<>
    <p><code className="automation-hook-url" tabIndex={0}>{url}</code></p>
    <div className="actions">
     <button type="button" className="secondary" onClick={()=>void copy(url,'주소')}>주소 복사</button>
     <button type="button" className="secondary" disabled={busy} onClick={()=>void issue()}>{hasSecret?'시크릿 재발급':'시크릿 생성'}</button>
    </div>
    <p className="muted">시크릿: {hasSecret?'설정됨 (다시 볼 수 없음)':'아직 없음 — 시크릿이 없으면 모든 요청이 거부됩니다.'}</p>
   </>:<p className="muted">저장하면 고유 주소가 만들어지고 시크릿이 한 번 표시됩니다.</p>}
   {problem&&<p className="error" role="alert">{problem}</p>}
   <p role="status" className="muted">{message}</p>
   <strong>호출 예시</strong>
   <pre className="automation-excerpt" tabIndex={0} aria-label="curl 예시">{curlExample(url??hookUrl(origin,'<저장 후 정해지는 ID>'),draft.hookToken,draft.hookSignature)}</pre>
   <p className="muted">요청은 202와 delivery id를 바로 돌려주고 작업은 뒤에서 실행됩니다. 본문은 <code>{'{{event.body.필드}}'}</code>, 쿼리는 <code>{'{{event.query.이름}}'}</code>로 쓰고, 필터 필드는 <code>body.필드</code>처럼 적습니다. 명령 작업에는 환경 변수 <code>AGENTOS_EVENT</code>(JSON)로만 전달됩니다. 본문은 1 MB까지, 분당 60회까지 받습니다.</p>
  </div>
  {original&&hookId&&<div className="automation-wide"><strong>최근 수신 기록</strong><ItemHistory id={original.id} limit={10}/></div>}
 </>;
}
