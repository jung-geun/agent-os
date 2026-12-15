import {useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import './api-tokens.css';

/*
 * 제어판 → 웹훅 (apps/control/src/hooks-gateway.ts, docs/hooks-webhooks.md): the OpenClaw-compatible inbound hooks. The owner switches
 * them on (off by default), makes the dedicated hooks token (shown once), tunes the limits and what a hook run may do, lists where results
 * may go, defines mappings (POST /hooks/<path> → message template) and sees the latest requests. Everything here is also a settings row
 * (hooks.*) for chat, the CLI and the TUI; the token is web-only.
 */
export interface HookMappingView{id:string;enabled:boolean;path:string;action:'agent'|'wake';source?:string;messageTemplate?:string;textTemplate?:string;instruction?:string;deliver:boolean;forEach?:string}
export interface HooksStatus{
 settings:{enabled:boolean;allowRequestSessionKey:boolean;allowedSessionKeyPrefixes:string[];deliveryTargets:string[];perMinute:number;toolAccess:'chat'|'system'};
 token:{exists:boolean;createdAt:string|null;lastUsedAt:string|null;hint:string};
 mappings:HookMappingView[];recent:{at:string;path:string;status:number;kind:string;name?:string;runId?:string;note?:string}[];endpoints:string[];
}
export const hooksQuery=queryOptions({queryKey:['hooks-gateway'],queryFn:()=>api<HooksStatus>('/api/hooks-gateway'),refetchInterval:20_000});
const when=(value:string|null)=>{if(!value)return '—';const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'medium'});};
const failure=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';
const lines=(text:string)=>[...new Set(text.split(/[\n,]+/).map(item=>item.trim()).filter(Boolean))];

function useAction(){
 const cache=useQueryClient();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function run<T>(work:()=>Promise<T>,message?:string):Promise<T|undefined>{
  if(busy)return;
  setBusy(true);setError('');setNotice('');
  try{const value=await work();if(message)setNotice(message);await cache.invalidateQueries({queryKey:['hooks-gateway']});return value;}
  catch(caught){setError(failure(caught));return;}
  finally{setBusy(false);}
 }
 return {busy,error,notice,run};
}

function Examples({origin}:{origin:string}){
 const base=origin+'/hooks';
 const sample=`curl -i ${base}/agent \\\n  -H 'Authorization: Bearer <토큰>' -H 'Content-Type: application/json' \\\n  -d '{"message":"방금 가져온 데이터를 한 줄로 요약해 줘","name":"테스트","deliver":false}'\n\ncurl -i ${base}/wake \\\n  -H 'x-openclaw-token: <토큰>' -H 'Content-Type: application/json' \\\n  -d '{"text":"가져오기가 끝났습니다","mode":"now"}'`;
 return <div className="api-token-example"><h4>호출 예</h4><pre className="api-token-code">{sample}</pre><p>토큰은 헤더(<code>Authorization: Bearer</code> 또는 <code>x-openclaw-token</code>)로만 받습니다. 주소 뒤 <code>?token=</code>은 400으로 거절합니다.</p></div>;
}

export function HooksSettings(){
 const query=useQuery(hooksQuery);
 const {busy,error,notice,run}=useAction();
 const status=query.data;
 const [issued,setIssued]=useState('');
 const [draft,setDraft]=useState<{prefixes:string;targets:string;perMinute:string}|null>(null);
 const [form,setForm]=useState({id:'',path:'',action:'agent' as 'agent'|'wake',template:'',instruction:'',forEach:''});
 if(query.isPending)return <section className="api-tokens"><h2>웹훅</h2><p role="status">불러오는 중…</p></section>;
 if(!status)return <section className="api-tokens"><h2>웹훅</h2><p className="error" role="alert">{failure(query.error)}</p></section>;
 const settings=status.settings;
 const text=draft??{prefixes:settings.allowedSessionKeyPrefixes.join('\n'),targets:settings.deliveryTargets.join('\n'),perMinute:String(settings.perMinute)};
 const change=(patch:Record<string,unknown>,message:string,risk?:string)=>{
  if(risk&&!window.confirm(risk+'\n계속할까요?'))return;
  void run(()=>api('/api/hooks-gateway/settings',{...patch,...risk?{confirm:true}:{}},'PUT'),message);
 };
 const saveMapping=async(event:FormEvent)=>{
  event.preventDefault();
  const base={path:form.path.trim(),action:form.action,...form.action==='agent'?{messageTemplate:form.template}:{textTemplate:form.template},...form.instruction.trim()?{instruction:form.instruction.trim()}:{},...form.forEach.trim()?{forEach:form.forEach.trim()}:{}};
  const done=await run(()=>api('/api/hooks-gateway/mappings/'+encodeURIComponent(form.id.trim()),base,'PUT'),'매핑을 저장했습니다.');
  if(done)setForm({id:'',path:'',action:'agent',template:'',instruction:'',forEach:''});
 };
 return <section aria-labelledby="hooks-heading" className="api-tokens">
  <h2 id="hooks-heading">웹훅 (OpenClaw 호환)</h2>
  <p>외부 서비스가 <code>POST /hooks/wake</code>, <code>/hooks/agent</code>, <code>/hooks/&lt;이름&gt;</code>로 에이전트를 깨우거나 실행하게 합니다. 기본은 꺼짐입니다. 받은 내용은 신뢰할 수 없는 데이터로만 다루며, 접속 범위는 API 토큰의 접속 허용 범위를 따릅니다.</p>
  {error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  <div className="api-token-form">
   <label className="api-token-check"><input type="checkbox" checked={settings.enabled} disabled={busy} onChange={event=>change({enabled:event.target.checked},event.target.checked?'웹훅을 켰습니다.':'웹훅을 껐습니다.',event.target.checked?'웹훅을 켜면 토큰을 가진 외부 시스템이 에이전트를 실행할 수 있습니다.':undefined)}/><span>웹훅 수신 켜기{settings.enabled?'':' (꺼져 있으면 모든 요청이 404)'}</span></label>
   <label>실행 권한<select value={settings.toolAccess} disabled={busy} onChange={event=>change({toolAccess:event.target.value},'실행 권한을 바꿨습니다.',event.target.value==='system'?'웹훅 실행에 파일 쓰기·명령 실행·네트워크 도구를 허용합니다. 외부 입력이 프롬프트 인젝션을 시도할 수 있습니다.':undefined)}>
    <option value="chat">chat — 도구 없이 대화만 (기본, 가장 안전)</option><option value="system">system — 자동화 권한 (설정 변경·관리자 도구는 항상 불가)</option></select></label>
   <label className="api-token-check"><input type="checkbox" checked={settings.allowRequestSessionKey} disabled={busy} onChange={event=>change({allowRequestSessionKey:event.target.checked},'sessionKey 설정을 바꿨습니다.',event.target.checked?'요청이 sessionKey로 같은 대화를 이어 가게 합니다.':undefined)}/><span>요청의 <code>sessionKey</code>로 같은 대화 이어가기 허용</span></label>
   <label>허용 sessionKey 접두사 (한 줄에 하나, 비우면 제한 없음)<textarea rows={2} value={text.prefixes} onChange={event=>setDraft({...text,prefixes:event.target.value})}/></label>
   <label>결과를 보낼 수 있는 대상 (<code>discord:채널ID</code>, <code>telegram:chatID</code>, <code>slack:채널ID</code> · 그 외에는 소유자에게만)<textarea rows={2} value={text.targets} onChange={event=>setDraft({...text,targets:event.target.value})}/></label>
   <label>분당 최대 요청<input type="number" min={1} max={600} value={text.perMinute} onChange={event=>setDraft({...text,perMinute:event.target.value})}/></label>
   <button type="button" disabled={busy||!draft} onClick={()=>{
    const targets=lines(text.targets),added=targets.some(item=>!settings.deliveryTargets.includes(item));
    change({allowedSessionKeyPrefixes:lines(text.prefixes),deliveryTargets:targets,perMinute:Number(text.perMinute)},'저장했습니다.',added?'웹훅 결과를 보낼 수 있는 대상을 늘립니다.':undefined);setDraft(null);
   }}>설정 저장</button>
  </div>

  <h4>토큰</h4>
  {issued&&<div className="api-token-issued" role="region" aria-label="새 웹훅 토큰">
   <p><strong>지금 한 번만 보여 줍니다.</strong> 닫으면 다시 볼 수 없습니다. 이전 토큰은 더 이상 쓸 수 없습니다.</p>
   <div className="api-token-secret"><code>{issued}</code><button type="button" className="secondary" onClick={()=>void navigator.clipboard?.writeText(issued)}>복사</button></div>
   <button type="button" onClick={()=>setIssued('')}>복사했습니다, 닫기</button></div>}
  <p>{status.token.exists?<>사용 중: <code>{status.token.hint}</code> · 만든 때 {when(status.token.createdAt)} · 마지막 사용 {when(status.token.lastUsedAt)}</>:'토큰이 없습니다. 만들기 전에는 모든 요청이 401입니다.'}</p>
  <div className="api-token-actions">
   <button type="button" disabled={busy} onClick={()=>{if(status.token.exists&&!window.confirm('새 토큰을 만들면 지금 토큰은 바로 쓸 수 없게 됩니다. 계속할까요?'))return;void run(()=>api<{token:string}>('/api/hooks-gateway/token',{}),undefined).then(created=>{if(created)setIssued(created.token);});}}>{status.token.exists?'토큰 다시 만들기':'토큰 만들기'}</button>
   {status.token.exists&&<button type="button" className="secondary" disabled={busy} onClick={()=>{if(window.confirm('토큰을 폐기할까요? 이 토큰을 쓰는 외부 시스템은 401을 받습니다.'))void run(()=>api('/api/hooks-gateway/token',undefined,'DELETE'),'토큰을 폐기했습니다.');}}>토큰 폐기</button>}
  </div>
  <Examples origin={window.location.origin}/>

  <h4>매핑 (<code>POST /hooks/&lt;경로&gt;</code>)</h4>
  <p>템플릿은 <code>{'{{payload.필드}}'}</code>, <code>{'{{messages[0].subject}}'}</code>, <code>{'{{headers.x-event-type}}'}</code>, <code>{'{{query.k}}'}</code>, <code>{'{{path}}'}</code>, <code>{'{{now}}'}</code>를 씁니다. 템플릿이 채운 내용은 데이터로만 전달되고, 지시 문구는 따로 둔 “지시” 칸에 씁니다. 필터·세션·전달 대상은 설정 <code>hooks.mappings</code>(JSON)로 정합니다.</p>
  {status.mappings.length?<div className="table-scroll"><table className="table-stack table-stack-early"><caption>웹훅 매핑</caption><thead><tr><th>id</th><th>경로</th><th>동작</th><th>상태</th><th/></tr></thead><tbody>
   {status.mappings.map(item=><tr key={item.id}><td>{item.id}</td><td><code>/hooks/{item.path}</code>{item.source?<small> (source {item.source})</small>:null}</td><td>{item.action}{item.forEach?' · forEach '+item.forEach:''}</td><td>{item.enabled?'켜짐':'꺼짐'}</td>
    <td className="api-token-actions"><button type="button" className="secondary" disabled={busy} onClick={()=>void run(()=>api('/api/hooks-gateway/mappings/'+item.id,{...item,enabled:!item.enabled},'PUT'))}>{item.enabled?'끄기':'켜기'}</button>
    <button type="button" className="secondary" disabled={busy} onClick={()=>{if(window.confirm('매핑 "'+item.id+'"을 지울까요?'))void run(()=>api('/api/hooks-gateway/mappings/'+item.id,undefined,'DELETE'),'매핑을 지웠습니다.');}}>삭제</button></td></tr>)}
  </tbody></table></div>:<p>매핑이 없습니다. <code>/hooks/wake</code>와 <code>/hooks/agent</code>는 매핑 없이 쓸 수 있습니다.</p>}
  <form className="api-token-form" onSubmit={event=>void saveMapping(event)}>
   <div className="api-token-row">
    <label>id<input required maxLength={40} pattern="[a-z0-9][a-z0-9_-]*" value={form.id} onChange={event=>setForm({...form,id:event.target.value})} placeholder="gmail"/></label>
    <label>경로<input required maxLength={80} value={form.path} onChange={event=>setForm({...form,path:event.target.value})} placeholder="gmail"/></label>
    <label>동작<select value={form.action} onChange={event=>setForm({...form,action:event.target.value as 'agent'|'wake'})}><option value="agent">agent (에이전트 실행)</option><option value="wake">wake (알림)</option></select></label>
    <label>forEach (선택)<input maxLength={40} value={form.forEach} onChange={event=>setForm({...form,forEach:event.target.value})} placeholder="messages"/></label>
   </div>
   <label>{form.action==='agent'?'messageTemplate':'textTemplate'}<textarea required rows={3} value={form.template} onChange={event=>setForm({...form,template:event.target.value})} placeholder="새 메일: {{messages[0].subject}}"/></label>
   {form.action==='agent'&&<label>지시 (선택, 템플릿 밖에 놓입니다)<input maxLength={2000} value={form.instruction} onChange={event=>setForm({...form,instruction:event.target.value})} placeholder="메일을 한 줄로 요약해 알려라."/></label>}
   <button type="submit" disabled={busy}>매핑 저장</button>
  </form>

  <h4>최근 요청</h4>
  {status.recent.length?<div className="table-scroll"><table className="table-stack table-stack-early"><caption>최근 웹훅 요청</caption><thead><tr><th>시각</th><th>경로</th><th>결과</th><th>메모</th></tr></thead><tbody>
   {status.recent.slice(0,20).map((item,index)=><tr key={item.at+index}><td>{when(item.at)}</td><td><code>{item.path}</code></td><td>{item.status}{item.kind==='rejected'?' (거절)':''}</td><td>{item.name??item.note??''}{item.runId?' · '+item.runId:''}</td></tr>)}
  </tbody></table></div>:<p>아직 받은 요청이 없습니다.</p>}
 </section>;
}
