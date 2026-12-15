import {useEffect,useState,type FormEvent} from 'react';
import {api} from './api.ts';

interface EngineStatus{
 settings:{engine:'chrome'|'sandbox';headless:boolean;profileDir:string|null;port:number|null};
 defaults:{profileDir:string};
 chrome:{path:string|null;running:boolean;owned:boolean;port:number|null;headless:boolean|null};
 agentBrowser:{path:string|null;version:string|null};
 lastError:string|null;
}
const message=(error:unknown)=>error instanceof Error?error.message:'설정을 불러오지 못했습니다.';

/** Which browser the native agent uses: agent-browser driving the real Chrome (default) or the sandboxed Chromium below. */
export function AgentBrowserEngineSettings(){
 const [status,setStatus]=useState<EngineStatus|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 useEffect(()=>{let live=true;api<EngineStatus>('/api/browser/engine').then(value=>{if(live)setStatus(value);},reason=>{if(live)setError(message(reason));});return()=>{live=false;};},[]);
 function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();
  const data=new FormData(event.currentTarget),profile=String(data.get('profileDir')??'').trim();
  setBusy(true);setError('');setNotice('');
  api<EngineStatus>('/api/browser/engine',{engine:data.get('engine'),headless:data.get('headless')==='on',profileDir:profile||null},'PUT')
   .then(value=>{setStatus(value);setNotice('저장했습니다. 다음 브라우저 동작부터 적용됩니다.');},reason=>setError(message(reason)))
   .finally(()=>setBusy(false));
 }
 const chrome=status?.chrome,tool=status?.agentBrowser;
 return <details className="agent-browser-engine">
  <summary>에이전트 브라우저 엔진: {status?(status.settings.engine==='chrome'?'실제 Chrome + agent-browser':'격리 Chromium'):'확인 중…'}</summary>
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {status&&<form onSubmit={submit} className="settings-form" key={JSON.stringify(status.settings)}>
   <p className="muted">기본값은 이 Mac의 Google Chrome을 전용 프로필로 열고(127.0.0.1 DevTools 포트) Vercel agent-browser로 조작합니다. 창이 보이므로 직접 로그인할 수 있습니다. 개인 기본 Chrome 프로필은 쓰지 않습니다. Chrome이나 agent-browser가 없으면 아래 격리 Chromium으로 대신 실행합니다.</p>
   <dl className="facts">
    <dt>Chrome</dt><dd>{chrome?.path?(chrome.running?'실행 중 · 포트 '+chrome.port+(chrome.owned?'':' (이전 실행에서 남은 창)')+(chrome.headless?' · 창 없음':' · 창 표시'):'설치됨 · 필요할 때 시작'):'찾지 못함'}</dd>
    <dt>agent-browser</dt><dd>{tool?.path?tool.version??'설치됨':'찾지 못함'}</dd>
    {status.lastError&&<><dt>최근 오류</dt><dd>{status.lastError}</dd></>}
   </dl>
   <label>엔진<select name="engine" defaultValue={status.settings.engine} disabled={busy}><option value="chrome">실제 Chrome + agent-browser</option><option value="sandbox">격리 Chromium (샌드박스)</option></select></label>
   <label className="settings-check"><input type="checkbox" name="headless" defaultChecked={status.settings.headless} disabled={busy}/>창 없이 실행 (headless)</label>
   <label>프로필 폴더<input name="profileDir" defaultValue={status.settings.profileDir??''} placeholder={status.defaults.profileDir} maxLength={1024} autoCapitalize="none" autoCorrect="off" disabled={busy}/></label>
   <button type="submit" disabled={busy}>저장</button>
  </form>}
 </details>;
}
