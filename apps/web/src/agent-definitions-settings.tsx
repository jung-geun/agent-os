import {useId,useState} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import './hooks-settings.css';

/*
 * 설정 → 하위 에이전트 (apps/control/src/agent-definitions.ts, docs/subagents.md): the sub-agent definitions spawn_agent can name
 * (`agent`), where each comes from, its tool limit and model, and the project files waiting for the owner's approval of their exact
 * content (a changed file waits again). The owner's alone (GET/PUT /api/agent-definitions…, agent-route-policy 'deny').
 */
type Status='active'|'pending'|'changed'|'invalid';
export interface DefinitionView {name:string;description:string;scope:'builtin'|'global'|'project';origin:string;path:string;displayPath:string;hash:string;status:Status;problem?:string;limitText:string;model:string;tier:string|null;effort:string|null;body:string;unsupported:string[]}
export interface DefinitionListing {definitions:DefinitionView[];warnings:string[];globalDir:string;projectDirs:string[]}

export const definitionsQuery=queryOptions({queryKey:['agent-definitions'],queryFn:()=>api<DefinitionListing>('/api/agent-definitions')});
const statusLabel:Record<Status,string>={active:'사용 가능',pending:'승인 대기',changed:'바뀜 · 다시 승인 필요',invalid:'쓸 수 없음'};
const scopeLabel={builtin:'내장',global:'전역',project:'프로젝트'} as const;
const failure=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

/** One definition: its source, state, limit and instructions; approve (or withdraw) a project file. */
export function DefinitionItem({item,busy,act}:{item:DefinitionView;busy:boolean;act:(run:()=>Promise<unknown>)=>Promise<void>}){
 const [open,setOpen]=useState(item.status==='pending'||item.status==='changed');
 const waiting=(item.status==='pending'||item.status==='changed')&&!!item.hash;
 const approved=item.scope!=='builtin'&&item.status==='active'&&!!item.hash&&item.scope==='project';
 return <li className="hooks-file" data-status={item.status}>
  <div className="hooks-file-head">
   <span className="hooks-kind">{scopeLabel[item.scope]}</span>
   <strong>{item.name}</strong>
   <code className="hooks-path">{item.displayPath}</code>
   <span className="hooks-status" data-status={item.status==='invalid'?'invalid':item.status}>{statusLabel[item.status]}</span>
  </div>
  {item.description&&<p className="hooks-sources">{item.description}</p>}
  <p className="hooks-sources">도구: {item.limitText}{item.model?' · 모델: '+item.model:''}{item.tier?' · 등급: '+item.tier:''}{item.effort?' · 추론: '+item.effort:''}</p>
  {item.problem&&<p className="hooks-problem">{item.problem}</p>}
  {item.unsupported.length>0&&<p className="hooks-unsupported">적용하지 않는 항목: {item.unsupported.join(', ')}</p>}
  {waiting&&<div className="hooks-approve">
   <p>프로젝트 파일의 정의는 소유자가 이 내용을 승인하기 전까지 쓰지 않습니다. 아래 지시문과 도구 제한을 확인하세요. 정의는 도구를 좁히기만 하고 넓히지 못합니다. 파일이 바뀌면 다시 승인해야 합니다.</p>
   <button type="button" disabled={busy} onClick={()=>void act(()=>api('/api/agent-definitions/trust',{path:item.path,hash:item.hash,trusted:true},'PUT'))} aria-label={'승인: '+item.path}>이 내용으로 승인</button>
  </div>}
  {approved&&<div className="hooks-actions">
   <button type="button" className="secondary" disabled={busy} onClick={()=>void act(()=>api('/api/agent-definitions/trust',{path:item.path,hash:item.hash,trusted:false},'PUT'))} aria-label={'승인 취소: '+item.path}>승인 취소</button>
  </div>}
  <div>
   <button type="button" className="secondary" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>{open?'지시문 접기':'지시문 보기'}</button>
   {open&&<pre className="hooks-command" style={{whiteSpace:'pre-wrap',maxHeight:320,overflow:'auto',margin:'6px 0 0'}}>{item.body}</pre>}
  </div>
 </li>;
}

export function AgentDefinitionsSettings(){
 const list=useQuery(definitionsQuery),cache=useQueryClient(),base=useId();
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 async function act(run:()=>Promise<unknown>){
  if(busy)return;
  setBusy(true);setError('');
  try{await run();await cache.invalidateQueries({queryKey:['agent-definitions']});}
  catch(caught){setError(failure(caught));}
  finally{setBusy(false);}
 }
 const data=list.data,pending=data?data.definitions.filter(item=>item.status==='pending'||item.status==='changed').length:0;
 return <section className="hooks-settings" aria-labelledby={base+'title'}>
  <header className="hooks-head">
   <h3 id={base+'title'}>하위 에이전트</h3>
   <p>에이전트가 <code>spawn_agent</code>의 <code>agent</code>로 지정하는 하위 에이전트 정의입니다. Claude Code <code>.claude/agents/*.md</code> 형식(frontmatter <code>name</code>·<code>description</code>·<code>tools</code>·<code>disallowedTools</code>·<code>model</code>, 본문은 지시문)을 그대로 읽습니다. 도구 제한은 역할 정책·권한 모드 위에서 좁히기만 합니다.</p>
   <p className="hooks-sources">전역: <code>{data?.globalDir??'<AgentOS 홈>/agents'}</code> (승인 없이 적용) · 프로젝트: 작업 폴더의 <code>.agents/agents/*.md</code>, <code>.claude/agents/*.md</code> (소유자 승인 후 적용) · 내장: <code>reviewer</code> (<code>/review</code>가 씀)</p>
  </header>
  {data&&<p role="status">{pending?'승인 대기 '+pending+'개.':'승인 대기 없음.'}</p>}
  {list.isPending&&<p role="status">불러오는 중…</p>}
  {list.error&&<p className="error" role="alert">{failure(list.error)}</p>}
  {error&&<p className="error" role="alert">{error}</p>}
  {data&&<ul className="hooks-files" aria-label="하위 에이전트 정의">{data.definitions.map(item=><DefinitionItem key={item.path||'builtin:'+item.name} item={item} busy={busy} act={act}/>)}</ul>}
  {data&&data.warnings.length>0&&<ul className="hooks-sources">{data.warnings.map(item=><li key={item}>{item}</li>)}</ul>}
 </section>;
}
