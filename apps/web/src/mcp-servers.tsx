import {useId,useState,type FormEvent} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {McpServerList,McpServerView,McpTestResult,McpToolPolicy,mcpLimits,mcpStateLabels,mcpToolPolicyLabels,mcpTransportLabels,type McpServerInput,type McpTransport} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';
import {McpApprovalCards} from './mcp-approvals.tsx';
import {McpImports,McpOAuthControls,McpProjectFiles} from './mcp-extras.tsx';
import {McpConnectorsPanel} from './mcp-connectors.tsx';
import './mcp-servers.css';
import {errorText,splitList} from './format.ts';

/*
 * 설정 → MCP 서버: MCP servers whose tools the native agent gets (apps/control/src/mcp-servers.ts). Values of environment variables
 * and headers are write-only here: the server only says a value is stored (설정됨); leaving the field empty keeps it.
 */

export const mcpServersKey=['mcp-servers'] as const;
export const mcpServersQuery={queryKey:mcpServersKey,queryFn:async()=>McpServerList.parse(await api('/api/mcp-servers')),refetchInterval:15_000};

interface SecretRow {key:string;name:string;value:string;stored:boolean}
interface Draft {
 name:string;label:string;transport:McpTransport;command:string;args:string;cwd:string;url:string;
 secrets:SecretRow[];allow:string;deny:string;timeoutSeconds:string;requireApproval:boolean;mainOnly:boolean;enabled:boolean;toolPolicies:Record<string,McpToolPolicy>;oauth:boolean;
}
let rowKey=0;
const newRow=(name='',stored=false):SecretRow=>({key:'row-'+(++rowKey),name,value:'',stored});
const emptyDraft=():Draft=>({name:'',label:'',transport:'stdio',command:'',args:'',cwd:'',url:'',secrets:[],allow:'',deny:'',timeoutSeconds:String(mcpLimits.defaultTimeoutMs/1000),requireApproval:false,mainOnly:false,enabled:true,toolPolicies:{},oauth:false});
function draftOf(server:McpServerView):Draft{
 return {name:server.name,label:server.label??'',transport:server.transport,command:server.transport==='stdio'?server.command:'',args:server.transport==='stdio'?server.args.join('\n'):'',cwd:server.transport==='stdio'?server.cwd??'':'',url:server.transport==='stdio'?'':server.url,
  secrets:(server.transport==='stdio'?server.env:server.headers).map(entry=>newRow(entry.name,true)),allow:server.tools.allow.join(', '),deny:server.tools.deny.join(', '),timeoutSeconds:String(Math.round(server.timeoutMs/1000)),
  requireApproval:server.requireApproval,mainOnly:server.mainOnly,enabled:server.enabled,toolPolicies:server.toolPolicies,oauth:server.transport!=='stdio'&&server.oauth===true};
}
function inputOf(draft:Draft):McpServerInput{
 const secrets=draft.secrets.filter(row=>row.name.trim()).map(row=>row.value?{name:row.name.trim(),value:row.value}:{name:row.name.trim()});
 const common={name:draft.name.trim(),...draft.label.trim()?{label:draft.label.trim()}:{},enabled:draft.enabled,tools:{allow:splitList(draft.allow),deny:splitList(draft.deny)},requireApproval:draft.requireApproval,toolPolicies:draft.toolPolicies,mainOnly:draft.mainOnly,timeoutMs:Math.round(Number(draft.timeoutSeconds||'60')*1000)};
 if(draft.transport==='stdio')return {...common,transport:'stdio',command:draft.command.trim(),args:draft.args.split('\n').map(line=>line.trim()).filter(Boolean),...draft.cwd.trim()?{cwd:draft.cwd.trim()}:{},env:secrets};
 return {...common,transport:draft.transport,url:draft.url.trim(),headers:secrets,oauth:draft.oauth};
}

function StatusBadge({server}:{server:McpServerView}){
 const state=server.status.state;
 return <span className={'mcp-status is-'+state}><span className="mcp-status-dot" aria-hidden="true"/>{mcpStateLabels[state]}</span>;
}

function SecretRows({draft,setDraft,disabled}:{draft:Draft;setDraft:(change:(draft:Draft)=>Draft)=>void;disabled:boolean}){
 const env=draft.transport==='stdio',id=useId();
 const update=(key:string,change:Partial<SecretRow>)=>setDraft(current=>({...current,secrets:current.secrets.map(row=>row.key===key?{...row,...change}:row)}));
 return <fieldset className="mcp-secrets"><legend>{env?'환경 변수':'HTTP 헤더'}</legend>
  <p className="mcp-help">{env?'서버 프로세스는 AgentOS의 비밀 값 없이 최소 환경(PATH, HOME 등)으로 실행됩니다. 필요한 API 키는 여기에 넣으세요.':'인증 토큰 같은 값은 주소가 아니라 헤더에 넣으세요 (예: Authorization).'} 값은 비공개 저장소에만 저장되고 다시 표시되지 않습니다. 값 대신 참조를 넣으면 서버를 시작할 때만 읽습니다: <code>env:NAME</code>(AgentOS 프로세스 환경 변수), <code>file:/절대/경로</code>(소유자만 읽을 수 있는 0600 파일), <code>keychain:서비스/계정</code>, <code>op://금고/항목/필드</code>.</p>
  {draft.secrets.length>0&&<ul className="mcp-secret-list">{draft.secrets.map((row,index)=><li key={row.key} className="mcp-secret-row">
   <label htmlFor={id+row.key+'-name'}>{env?'변수 이름':'헤더 이름'}<input id={id+row.key+'-name'} value={row.name} disabled={disabled} autoComplete="off" spellCheck={false} placeholder={env?'API_KEY':'Authorization'} onChange={event=>update(row.key,{name:event.target.value,stored:false})}/></label>
   <label htmlFor={id+row.key+'-value'}>{env?'변수 값':'헤더 값'}<input id={id+row.key+'-value'} type="password" value={row.value} disabled={disabled} autoComplete="new-password" spellCheck={false} placeholder={row.stored?'설정됨 · 비워 두면 유지':'값 입력'} onChange={event=>update(row.key,{value:event.target.value})}/></label>
   <button type="button" className="secondary mcp-row-remove" disabled={disabled} aria-label={(row.name||(env?'환경 변수':'헤더')+' '+(index+1))+' 삭제'} onClick={()=>setDraft(current=>({...current,secrets:current.secrets.filter(item=>item.key!==row.key)}))}>삭제</button>
  </li>)}</ul>}
  <div><button type="button" className="secondary" disabled={disabled} onClick={()=>setDraft(current=>({...current,secrets:[...current.secrets,newRow()]}))}>{env?'환경 변수 추가':'헤더 추가'}</button></div>
 </fieldset>;
}

function ServerForm({server,onDone}:{server:McpServerView|null;onDone:(notice:string)=>void}){
 const client=useQueryClient(),id=useId();
 const [draft,setDraftState]=useState<Draft>(()=>server?draftOf(server):emptyDraft());
 const setDraft=(change:(draft:Draft)=>Draft)=>setDraftState(change);
 const save=useMutation({retry:false,mutationFn:async(body:McpServerInput)=>McpServerView.parse(server?await api('/api/mcp-servers/'+server.id,body,'PUT'):await api('/api/mcp-servers',body)),
  onSuccess:async saved=>{await client.invalidateQueries({queryKey:mcpServersKey});onDone(saved.name+(server?' 설정을 저장했습니다.':' 서버를 추가했습니다. 연결 테스트로 도구 목록을 확인하세요.'));}});
 const stdio=draft.transport==='stdio',busy=save.isPending;
 const submit=(event:FormEvent)=>{event.preventDefault();if(!busy)save.mutate(inputOf(draft));};
 const field=<K extends keyof Draft>(key:K)=>(value:Draft[K])=>setDraftState(current=>({...current,[key]:value}));
 return <form className="mcp-form" onSubmit={submit} aria-labelledby={id+'-title'}>
  <h3 id={id+'-title'}>{server?server.name+' 편집':'새 MCP 서버'}</h3>
  <div className="mcp-fields">
   <div className="mcp-field"><label>이름<input value={draft.name} required disabled={busy} pattern="[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,23}" autoComplete="off" spellCheck={false} placeholder="github" aria-describedby={id+'-name-hint'} onChange={event=>field('name')(event.target.value)}/></label><small id={id+'-name-hint'}>영문 소문자·숫자·하이픈. 도구 이름에 쓰입니다: mcp__{draft.name||'이름'}__도구</small></div>
   <label>설명 (선택)<input value={draft.label} disabled={busy} maxLength={80} autoComplete="off" placeholder="GitHub 이슈·PR" onChange={event=>field('label')(event.target.value)}/></label>
   <label>연결 방식<select value={draft.transport} disabled={busy} onChange={event=>{const transport=event.target.value as McpTransport;setDraftState(current=>({...current,transport,secrets:(current.transport==='stdio')===(transport==='stdio')?current.secrets:[]}));}}>{(Object.keys(mcpTransportLabels) as McpTransport[]).map(value=><option key={value} value={value}>{mcpTransportLabels[value]}</option>)}</select></label>
   <label>호출 시간 제한 (초)<input type="number" min={mcpLimits.minTimeoutMs/1000} max={mcpLimits.maxTimeoutMs/1000} step={1} value={draft.timeoutSeconds} disabled={busy} onChange={event=>field('timeoutSeconds')(event.target.value)}/></label>
   {stdio?<>
    <label className="mcp-wide">명령<input value={draft.command} required disabled={busy} autoComplete="off" spellCheck={false} placeholder="npx" onChange={event=>field('command')(event.target.value)}/></label>
    <label className="mcp-wide">인자 (한 줄에 하나)<textarea rows={3} value={draft.args} disabled={busy} spellCheck={false} placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/Users/me/Documents'} onChange={event=>field('args')(event.target.value)}/></label>
    <label className="mcp-wide">작업 디렉터리 (선택)<input value={draft.cwd} disabled={busy} autoComplete="off" spellCheck={false} placeholder="비워 두면 사용자 홈 폴더" onChange={event=>field('cwd')(event.target.value)}/></label>
   </>:<><label className="mcp-wide">서버 주소<input type="url" value={draft.url} required disabled={busy} autoComplete="off" spellCheck={false} placeholder={draft.transport==='http'?'https://mcp.example.com/mcp':'https://mcp.example.com/sse'} onChange={event=>field('url')(event.target.value)}/></label>
    <label className="mcp-check mcp-wide"><input type="checkbox" checked={draft.oauth} disabled={busy} onChange={event=>field('oauth')(event.target.checked)}/>OAuth 로그인 사용 (저장한 뒤 서버 카드의 “OAuth 로그인”으로 로그인합니다. 토큰은 비공개 저장소에만 저장됩니다)</label></>}
  </div>
  <SecretRows draft={draft} setDraft={setDraft} disabled={busy}/>
  <fieldset className="mcp-tool-filter"><legend>도구 범위</legend>
   <div className="mcp-fields">
    <label>허용할 도구 (비우면 전부)<input value={draft.allow} disabled={busy} autoComplete="off" spellCheck={false} placeholder="get_*, search" onChange={event=>field('allow')(event.target.value)}/></label>
    <label>제외할 도구<input value={draft.deny} disabled={busy} autoComplete="off" spellCheck={false} placeholder="delete_*" onChange={event=>field('deny')(event.target.value)}/></label>
   </div>
   <small>쉼표나 공백으로 구분하고 *는 아무 글자와 일치합니다. 제외 목록이 우선합니다.</small>
  </fieldset>
  <div className="mcp-checks">
   <label className="mcp-check"><input type="checkbox" checked={draft.enabled} disabled={busy} onChange={event=>field('enabled')(event.target.checked)}/>사용 (에이전트에게 도구 제공)</label>
   <label className="mcp-check"><input type="checkbox" checked={draft.requireApproval} disabled={busy} onChange={event=>field('requireApproval')(event.target.checked)}/>승인 필요: 에이전트가 호출하면 소유자(또는 Discord·Telegram 관리자)가 승인할 때까지 기다리고, 거부·만료(10분)되면 실행하지 않습니다</label>
   <label className="mcp-check"><input type="checkbox" checked={draft.mainOnly} disabled={busy} onChange={event=>field('mainOnly')(event.target.checked)}/>메인 에이전트 전용 (서브 에이전트에는 주지 않음)</label>
  </div>
  {save.error&&<p className="mcp-notice is-error" role="alert">{errorText(save.error)}</p>}
  <div className="mcp-actions"><button type="submit" disabled={busy}>{busy?'저장 중…':server?'저장':'추가'}</button><button type="button" className="secondary" disabled={busy} onClick={()=>onDone('')}>취소</button></div>
 </form>;
}

const defaultPolicyOf=(server:McpServerView):McpToolPolicy=>server.requireApproval?'approval':'allow';

/** The tools the last connection test listed, each with its policy: 서버 기본값, 허용, 승인 필요 or 차단 (blocked tools never reach the agent). */
function ToolPolicies({server,result,onSaved}:{server:McpServerView;result:McpTestResult;onSaved:(notice:string)=>void}){
 const client=useQueryClient(),id=useId();
 const [policies,setPolicies]=useState<Record<string,McpToolPolicy>>(server.toolPolicies);
 const save=useMutation({retry:false,mutationFn:async()=>McpServerView.parse(await api('/api/mcp-servers/'+server.id,{...inputOf(draftOf(server)),toolPolicies:policies},'PUT')),
  onSuccess:async saved=>{await client.invalidateQueries({queryKey:mcpServersKey});onSaved(saved.name+' 도구별 정책을 저장했습니다.');}});
 const changed=JSON.stringify(Object.entries(policies).sort())!==JSON.stringify(Object.entries(server.toolPolicies).sort());
 const set=(name:string,value:string)=>setPolicies(current=>{const next={...current};if(value==='')delete next[name];else next[name]=value as McpToolPolicy;return next;});
 return <fieldset className="mcp-policies"><legend>도구별 정책</legend>
  <p className="mcp-help">정책을 따로 정하지 않은 도구는 서버 기본값({mcpToolPolicyLabels[defaultPolicyOf(server)]})을 따릅니다. 차단한 도구는 에이전트의 도구 목록에서 빠집니다.</p>
  <ul className="mcp-policy-list">{result.tools.map(tool=>{const own=policies[tool.name]??'';
   return <li key={tool.name} className="mcp-policy-row"><label htmlFor={id+tool.name}><code>{tool.name}</code></label>
    <select id={id+tool.name} value={own} disabled={save.isPending} onChange={event=>set(tool.name,event.target.value)}>
     <option value="">서버 기본값 ({mcpToolPolicyLabels[defaultPolicyOf(server)]})</option>
     {McpToolPolicy.options.map(value=><option key={value} value={value}>{mcpToolPolicyLabels[value]}</option>)}
    </select></li>;})}</ul>
  {save.error&&<p className="mcp-notice is-error" role="alert">{errorText(save.error)}</p>}
  <div className="mcp-actions"><button type="button" disabled={!changed||save.isPending} onClick={()=>save.mutate()}>{save.isPending?'저장 중…':'정책 저장'}</button></div>
 </fieldset>;
}

function TestResult({result,server,onSaved}:{result:McpTestResult;server:McpServerView;onSaved:(notice:string)=>void}){
 if(!result.ok)return <p className="mcp-notice is-error" role="alert">연결 실패: {result.error}</p>;
 const offered=result.tools.filter(tool=>tool.agentName).length;
 return <div className="mcp-test" role="status">
  <p>연결 성공 · {result.server?result.server.name+' '+result.server.version+' · ':''}도구 {result.tools.length}개 중 {offered}개를 에이전트에게 제공 · {(result.elapsedMs/1000).toFixed(1)}초</p>
  {result.tools.length>0&&<ul className="mcp-tool-list">{result.tools.map(tool=><li key={tool.name}><code>{tool.name}</code>{tool.agentName?<span className="mcp-tool-agent">→ <code>{tool.agentName}</code>{tool.policy==='approval'?' · 승인 필요':''}</span>:<span className="mcp-tool-off">{tool.policy==='block'?'차단됨':'제외됨'}</span>}{tool.description&&<span className="mcp-tool-description">{tool.description}</span>}</li>)}</ul>}
  {result.tools.length>0&&<ToolPolicies key={JSON.stringify(server.toolPolicies)+server.requireApproval} server={server} result={result} onSaved={onSaved}/>}
 </div>;
}

function ServerCard({server,onEdit,onNotice}:{server:McpServerView;onEdit:()=>void;onNotice:(text:string)=>void}){
 const client=useQueryClient(),titleId=useId();
 const [tested,setTested]=useState<McpTestResult|null>(null),[confirming,setConfirming]=useState(false);
 // The connector cards (mcp-connectors.tsx) show these servers' state too.
 const refresh=()=>Promise.all([client.invalidateQueries({queryKey:mcpServersKey}),client.invalidateQueries({queryKey:['mcp-connectors']})]);
 const toggle=useMutation({retry:false,mutationFn:async(enabled:boolean)=>McpServerView.parse(await api('/api/mcp-servers/'+server.id,{enabled},'PATCH')),onSuccess:refresh});
 const test=useMutation({retry:false,mutationFn:async()=>McpTestResult.parse(await api('/api/mcp-servers/'+server.id+'/test',{})),onSuccess:async result=>{setTested(result);await refresh();}});
 const remove=useMutation({retry:false,mutationFn:async()=>api('/api/mcp-servers/'+server.id,undefined,'DELETE'),onSuccess:async()=>{onNotice(server.name+' 서버를 삭제했습니다.');await refresh();}});
 const busy=toggle.isPending||test.isPending||remove.isPending;
 // The switch follows the click while the change is saved, then the server's answer.
 const [switched,setSwitched]=useState<boolean|null>(null),enabled=switched??server.enabled;
 const target=server.transport==='stdio'?[server.command,...server.args].join(' '):server.url;
 const secrets=server.transport==='stdio'?server.env:server.headers;
 const count=server.status.toolCount;
 return <li className="mcp-server" aria-labelledby={titleId}>
  <div className="mcp-server-head">
   <h3 id={titleId}>{server.name}</h3>
   <StatusBadge server={server}/>
   <span className="mcp-count">{count===null?'도구 확인 전':'도구 '+count+'개'}</span>
  </div>
  {server.label&&<p className="mcp-label">{server.label}</p>}
  <p className="mcp-target"><span>{mcpTransportLabels[server.transport]}</span> <code>{target}</code></p>
  <ul className="mcp-flags" aria-label="설정 요약">
   {secrets.map(entry=><li key={entry.name}>{entry.name}: 설정됨</li>)}
   <li>시간 제한 {Math.round(server.timeoutMs/1000)}초</li>
   {server.requireApproval&&<li>승인 필요</li>}
   {Object.keys(server.toolPolicies).length>0&&<li>도구별 정책 {Object.keys(server.toolPolicies).length}개</li>}
   {server.mainOnly&&<li>메인 에이전트 전용</li>}
   {(server.tools.allow.length>0||server.tools.deny.length>0)&&<li>도구 범위 제한</li>}
   {server.status.resources&&<li>리소스 제공</li>}
   {!!server.status.prompts&&<li>프롬프트 {server.status.prompts}개 (/mcp__{server.name}__…)</li>}
  </ul>
  {server.transport!=='stdio'&&server.oauth&&<McpOAuthControls server={server} onNotice={onNotice}/>}
  {server.status.state==='error'&&server.status.detail&&<p className="mcp-notice is-error">{server.status.detail}</p>}
  <div className="mcp-actions">
   <label className="mcp-switch"><input type="checkbox" role="switch" checked={enabled} disabled={busy} aria-label={server.name+' 사용'} onChange={event=>{const next=event.target.checked;setSwitched(next);toggle.mutate(next,{onSettled:()=>setSwitched(null)});}}/><span aria-hidden="true">{enabled?'켜짐':'꺼짐'}</span></label>
   <button type="button" disabled={busy} onClick={()=>test.mutate()}>{test.isPending?'연결 테스트 중…':'연결 테스트'}</button>
   <button type="button" className="secondary" disabled={busy} onClick={onEdit}>편집</button>
   {confirming?<><button type="button" className="danger" disabled={busy} onClick={()=>remove.mutate()}>삭제 확인</button><button type="button" className="secondary" disabled={busy} onClick={()=>setConfirming(false)}>취소</button></>
    :<button type="button" className="secondary" disabled={busy} onClick={()=>setConfirming(true)}>삭제</button>}
  </div>
  {(toggle.error||test.error||remove.error)&&<p className="mcp-notice is-error" role="alert">{errorText(toggle.error??test.error??remove.error)}</p>}
  {tested&&<TestResult result={tested} server={server} onSaved={text=>{onNotice(text);void test.mutateAsync().catch(()=>undefined);}}/>}
 </li>;
}

export function McpServersSettings(){
 const servers=useQuery(mcpServersQuery);
 const [editing,setEditing]=useState<string|'new'|null>(null),[notice,setNotice]=useState('');
 const done=(text:string)=>{setEditing(null);setNotice(text);};
 const current=editing&&editing!=='new'?servers.data?.items.find(item=>item.id===editing)??null:null;
 return <section className="mcp-servers" aria-labelledby="mcp-servers-heading">
  <h2 id="mcp-servers-heading">MCP 서버</h2>
  <p>연결한 MCP 서버의 도구를 AgentOS 에이전트가 <code>mcp__서버__도구</code> 이름으로 씁니다. 로컬 명령 서버는 처음 쓸 때 시작하고 10분 동안 쓰지 않으면 멈춥니다. 서버가 응답하지 않아도 에이전트 실행은 계속되며, 도구 결과는 신뢰하지 않는 데이터로 다룹니다.</p>
  {notice&&<p className="mcp-notice" role="status">{notice}</p>}
  <McpConnectorsPanel onNotice={setNotice}/>
  <McpApprovalCards quiet showRecent/>
  <McpProjectFiles/>
  {servers.isPending?<p role="status">MCP 서버 목록을 확인하는 중…</p>:servers.error?<p className="mcp-notice is-error" role="alert">MCP 서버 목록을 읽지 못했습니다. {errorText(servers.error)}</p>:<>
   {servers.data.items.length===0&&editing===null&&<p className="mcp-empty">등록된 MCP 서버가 없습니다.</p>}
   {servers.data.items.length>0&&<ul className="mcp-server-list">{servers.data.items.map(server=>editing===server.id?<li key={server.id} className="mcp-server is-editing"><ServerForm server={server} onDone={done}/></li>:<ServerCard key={server.id} server={server} onEdit={()=>{setNotice('');setEditing(server.id);}} onNotice={setNotice}/>)}</ul>}
   {editing==='new'?<ServerForm server={null} onDone={done}/>:editing===null&&<div className="mcp-actions"><button type="button" onClick={()=>{setNotice('');setEditing('new');}}>MCP 서버 추가</button></div>}
   {current===null&&editing!==null&&editing!=='new'&&<p className="mcp-notice is-error" role="alert">편집하던 서버를 찾을 수 없습니다.</p>}
  </>}
  <McpImports onNotice={setNotice}/>
 </section>;
}

/** The control-panel tile's live line: how many servers are on and connected. */
export function useMcpServersStatus():string{
 const query=useQuery(mcpServersQuery);
 if(query.isPending)return '상태 확인 중…';
 if(query.error||!query.data)return '상태 확인 실패';
 const items=query.data.items,on=items.filter(item=>item.enabled).length,failed=items.filter(item=>item.status.state==='error').length;
 return items.length?`켜짐 ${on}/${items.length}개`+(failed?` · 오류 ${failed}개`:''):'등록된 서버 없음';
}
