import {useRef} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {isGitLoginKind} from '@agent-os/contracts/git-login';
import type {GitSourceView} from '@agent-os/contracts/git-sources';
import {messageOf} from './agent-chat-settings.tsx';
import {HostKeyFix,LoginWizard,SourceLogin} from './git-login.tsx';
import {gitSourcesQuery} from './git-sources.tsx';

/** What the owner asked for: a sign-in that can list repositories, a source's own sign-in again, or its host key. */
export interface RemoteGitFix {way:'new'|'again'|'host-key';source:string|null}

/**
 * The sign-in of 설정 › Git 소스 inside "GitHub·GitLab에서 열기" (remote-git-open.tsx): the same forms and routes, nothing of its own. A new
 * sign-in starts at HTTPS, because only a stored token can list repositories, and keeps the limits of the source it was asked from.
 */
export default function RemoteGitLogin({fix,onDone}:{fix:RemoteGitFix;/** The source to go on with; null: none was made. */onDone:(source:string|null)=>void}){
 const list=useQuery({...gitSourcesQuery,staleTime:0}),cache=useQueryClient(),saved=useRef<string|null>(null);
 if(list.error)return <><p className="session-menu-error" role="alert">{messageOf(list.error)}</p><div className="gts-actions"><button type="button" className="secondary" onClick={()=>void list.refetch()}>다시 조회</button></div></>;
 if(!list.data)return <p role="status">불러오는 중…</p>;
 const source=list.data.items.find(item=>item.id===fix.source),close=()=>onDone(saved.current);
 const keep=(made:GitSourceView|null,clean:boolean)=>{
  saved.current=made?.id??source?.id??null;void cache.invalidateQueries({queryKey:gitSourcesQuery.queryKey});
  // Something left to do (a host key to compare) stays on the screen until it is closed.
  if(clean)close();
 };
 if(fix.way==='host-key'&&source)return <section className="gts-card"><h3>{source.name}</h3><HostKeyFix source={source} onChanged={()=>keep(source,true)}/></section>;
 if(fix.way==='again'&&source&&isGitLoginKind(source.kind))return <><Scope kind={source.kind}/><SourceLogin source={source} onSaved={keep} onClose={close}/></>;
 const kind=source&&isGitLoginKind(source.kind)?source.kind:'github';
 return <><Scope kind={source?kind:null}/>
  <LoginWizard sources={list.data.items} onSaved={keep} onClose={close} initial={{kind,protocol:'https',...source?{host:source.host,insecure:source.insecureHttp,caBundle:source.caBundle??'',scopes:source.scopes,branches:source.protectedBranches}:{}}}/></>;
}
const Scope=({kind}:{kind:GitSourceView['kind']|null})=>kind?.startsWith('github')?null:<p className="session-dialog-note">GitLab은 브라우저 로그인만으로 목록이 거절될 수 있습니다. 그때는 api 권한의 토큰을 붙여 넣으세요.</p>;
