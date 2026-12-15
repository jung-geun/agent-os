import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router';
import { api, ApiError } from './api.ts';

interface ConsentGrant {grant_id:string;oauth_client_id:string;requested_scopes:string[];prefixes:string[];state:'pending'|'active'|'revoked';expires_at:string}
interface ConsentResult {redirect:boolean;url:string}

export function Consent(){
 const location=useLocation();
 const oauthQuery=location.search.slice(1);
 const flow=useQuery({queryKey:['oauth-consent',oauthQuery],queryFn:()=>api<ConsentGrant>('/api/owner/oauth/flow?'+new URLSearchParams({oauth_query:oauthQuery}).toString()),retry:false});
 const [write,setWrite]=useState(false),[prefixes,setPrefixes]=useState('AgentOS/'),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function resolve(approve:boolean){
  setBusy(true);setError('');
  try{
   const result=await api<ConsentResult>('/api/owner/oauth/resolve',{oauthQuery,approve,write,prefixes:prefixes.split('\n').map(value=>value.trim()).filter(Boolean)});
   if(result.redirect&&result.url){window.location.assign(result.url);return;}
   setError('인증 서버가 다음 연결 주소를 반환하지 않았습니다. 연결을 다시 시작하세요.');
  }catch(cause){setError(cause instanceof Error?cause.message:'연결 권한을 저장하지 못했습니다.');}finally{setBusy(false);}
 }
 function submit(event:FormEvent<HTMLFormElement>){event.preventDefault();void resolve(true);}
 return <main className="auth"><Link className="wordmark" to="/">Agent OS</Link><section aria-labelledby="consent-title"><h1 id="consent-title">지식 접근 연결 승인</h1>
  <p className="muted">이 연결은 선택한 vault 경로의 지식만 접근합니다. 에이전트 실행, 터미널, macOS 도구, 개인·공유 메모리 권한은 제공하지 않습니다.</p>
  {flow.isPending?<p role="status">연결 요청을 확인하는 중…</p>:flow.error?<div role="alert"><p>{flow.error instanceof Error?flow.error.message:'연결 요청을 확인하지 못했습니다.'}</p>{flow.error instanceof ApiError&&flow.error.status===401?<Link to={'/sign-in?'+oauthQuery}>소유자로 로그인</Link>:<p>원래 클라이언트에서 연결을 다시 시작하세요.</p>}</div>:flow.data&&<>
   <dl><dt>클라이언트 ID</dt><dd style={{overflowWrap:'anywhere'}}>{flow.data.oauth_client_id}</dd><dt>요청 scope</dt><dd>{flow.data.requested_scopes.join(', ')||'없음'}</dd><dt>고유 연결 ID</dt><dd style={{overflowWrap:'anywhere'}}>{flow.data.grant_id}</dd></dl>
   {flow.data.state==='pending'?<form onSubmit={submit}><label>공개할 vault 경로 prefix (한 줄에 하나)<textarea value={prefixes} onChange={event=>setPrefixes(event.target.value)} rows={4} required disabled={busy}/></label><p className="muted">기본값 AgentOS/ 밖의 기존 노트는 별도로 추가한 경우에만 공개합니다. 원본, 관계 주장, 출처 모두 같은 경로 권한 검사를 받습니다.</p>
    {flow.data.requested_scopes.includes('knowledge:write')&&<label><input type="checkbox" checked={write} onChange={event=>setWrite(event.target.checked)} disabled={busy}/>지식 추가·정정 쓰기 허용</label>}
    <p className="muted">기본은 읽기 전용입니다. 쓰기는 AgentOS/records/ 또는 AgentOS/relations/ 목적지를 포함한 경우에만 해당 도구에서 허용됩니다. 기존 사용자 노트는 덮어쓰지 않습니다. 공유된 Custom Agent는 연결 소유자의 이 권한을 사용할 수 있습니다.</p>
    <button type="submit" disabled={busy}>{busy?'권한 저장 중…':'이 연결 허용'}</button><button type="button" disabled={busy} onClick={()=>void resolve(false)}>거부</button>
   </form>:<p role="status">이미 처리된 연결입니다. 원래 클라이언트에서 새 연결을 시작하세요.</p>}
  </>}
  {error&&<p role="alert">{error}</p>}
 </section></main>;
}
