import {useEffect,useId,useLayoutEffect,useState,type FormEvent,type ReactNode} from 'react';
import {useMutation,useQueryClient} from '@tanstack/react-query';
import {McpServerView,McpTestResult,McpToolPolicy,mcpLimits,mcpStateLabels,mcpToolPolicyLabels,mcpTransportLabels,type McpServerInput,type McpTransport} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';
import {McpOAuthControls,useMcpOAuthLogin} from './mcp-extras.tsx';
import {refreshMcp} from './mcp-queries.ts';
import {McpAlwaysLoadSwitch} from './mcp-always-load.tsx';
import {serverConnState,serverConnStateLabels} from './mcp-connector-meta.ts';
import {errorText,splitList,when,shortDateTime} from './format.ts';

/*
 * The parts of an MCP server on 도구·스킬 › MCP 서버 (moved out of mcp-servers.tsx so the connector dialogs reuse them):
 * the add/edit form (secret values are write-only: the server only says a value is stored, an empty field keeps it), the connection
 * test with per-tool policies, the server card of the 관리 tab, and ServerManage — a configured server inside a dialog.
 */

export interface SecretRow {key:string;name:string;value:string;stored:boolean}
export interface Draft {
 name:string;label:string;transport:McpTransport;command:string;args:string;cwd:string;url:string;
 secrets:SecretRow[];allow:string;deny:string;timeoutSeconds:string;requireApproval:boolean;mainOnly:boolean;enabled:boolean;toolPolicies:Record<string,McpToolPolicy>;oauth:boolean;
}
let rowKey=0;
const newRow=(name='',stored=false):SecretRow=>({key:'row-'+(++rowKey),name,value:'',stored});
export const emptyDraft=():Draft=>({name:'',label:'',transport:'stdio',command:'',args:'',cwd:'',url:'',secrets:[],allow:'',deny:'',timeoutSeconds:String(mcpLimits.defaultTimeoutMs/1000),requireApproval:false,mainOnly:false,enabled:true,toolPolicies:{},oauth:false});
export function draftOf(server:McpServerView):Draft{
 return {name:server.name,label:server.label??'',transport:server.transport,command:server.transport==='stdio'?server.command:'',args:server.transport==='stdio'?server.args.join('\n'):'',cwd:server.transport==='stdio'?server.cwd??'':'',url:server.transport==='stdio'?'':server.url,
  secrets:(server.transport==='stdio'?server.env:server.headers).map(entry=>newRow(entry.name,true)),allow:server.tools.allow.join(', '),deny:server.tools.deny.join(', '),timeoutSeconds:String(Math.round(server.timeoutMs/1000)),
  requireApproval:server.requireApproval,mainOnly:server.mainOnly,enabled:server.enabled,toolPolicies:server.toolPolicies,oauth:server.transport!=='stdio'&&server.oauth===true};
}
export function inputOf(draft:Draft):McpServerInput{
 const secrets=draft.secrets.filter(row=>row.name.trim()).map(row=>row.value?{name:row.name.trim(),value:row.value}:{name:row.name.trim()});
 const common={name:draft.name.trim(),...draft.label.trim()?{label:draft.label.trim()}:{},enabled:draft.enabled,tools:{allow:splitList(draft.allow),deny:splitList(draft.deny)},requireApproval:draft.requireApproval,toolPolicies:draft.toolPolicies,mainOnly:draft.mainOnly,timeoutMs:Math.round(Number(draft.timeoutSeconds||'60')*1000)};
 if(draft.transport==='stdio')return {...common,transport:'stdio',command:draft.command.trim(),args:draft.args.split('\n').map(line=>line.trim()).filter(Boolean),...draft.cwd.trim()?{cwd:draft.cwd.trim()}:{},env:secrets};
 return {...common,transport:draft.transport,url:draft.url.trim(),headers:secrets,oauth:draft.oauth};
}

export function StatusBadge({server}:{server:McpServerView}){
 const state=server.status.state;
 return <span className={'mcp-status is-'+state}><span className="mcp-status-dot" aria-hidden="true"/>{mcpStateLabels[state]}</span>;
}

export function SecretRows({draft,setDraft,disabled}:{draft:Draft;setDraft:(change:(draft:Draft)=>Draft)=>void;disabled:boolean}){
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

/**
 * Add or edit a server. `layout` modal: the fields scroll in the dialog's pane and the buttons sit in its footer (ui-modal.tsx);
 * `onDirty` tells the dialog whether something was typed (closing then asks first).
 */
export function ServerForm({server,onDone,layout='inline',initialTransport='stdio',onDirty,titleId}:{server:McpServerView|null;onDone:(notice:string)=>void;layout?:'inline'|'modal';initialTransport?:McpTransport;onDirty?:(dirty:boolean)=>void;titleId?:string}){
 const client=useQueryClient(),ownId=useId(),id=titleId??ownId;
 const [initial]=useState<Draft>(()=>server?draftOf(server):{...emptyDraft(),transport:initialTransport});
 const [draft,setDraftState]=useState<Draft>(initial);
 const dirty=JSON.stringify(draft)!==JSON.stringify(initial);
 useLayoutEffect(()=>{onDirty?.(dirty);},[dirty]);
 const setDraft=(change:(draft:Draft)=>Draft)=>setDraftState(change);
 const save=useMutation({retry:false,mutationFn:async(body:McpServerInput)=>McpServerView.parse(server?await api('/api/mcp-servers/'+server.id,body,'PUT'):await api('/api/mcp-servers',body)),
  onSuccess:async saved=>{onDirty?.(false);await refreshMcp(client);onDone(saved.name+(server?' 설정을 저장했습니다.':' 서버를 추가했습니다. 연결 테스트로 도구 목록을 확인하세요.'));}});
 const stdio=draft.transport==='stdio',busy=save.isPending;
 const submit=(event:FormEvent)=>{event.preventDefault();if(!busy)save.mutate(inputOf(draft));};
 const field=<K extends keyof Draft>(key:K)=>(value:Draft[K])=>setDraftState(current=>({...current,[key]:value}));
 const modal=layout==='modal';
 const fields=<>
  {!modal&&<h3 id={id+'-title'}>{server?server.name+' 편집':'새 MCP 서버'}</h3>}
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
    <label className="mcp-check mcp-wide"><input type="checkbox" checked={draft.oauth} disabled={busy} onChange={event=>field('oauth')(event.target.checked)}/>OAuth 로그인 사용 (저장한 뒤 “OAuth 로그인”으로 로그인합니다. 토큰은 비공개 저장소에만 저장됩니다)</label></>}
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
   {server&&<McpAlwaysLoadSwitch serverId={server.id} disabled={busy}/>}
  </div>
  {save.error&&<p className="mcp-notice is-error" role="alert">{errorText(save.error)}</p>}
 </>;
 const submitButton=<button type="submit" disabled={busy}>{busy?'저장 중…':server?'저장':'추가'}</button>,cancel=<button type="button" className="secondary" disabled={busy} onClick={()=>onDone('')}>취소</button>;
 if(modal)return <form className="mcp-form conn-pane" onSubmit={submit} aria-labelledby={id+'-title'}>
  <div className="conn-pane-body">{fields}</div>
  <div className="conn-pane-footer"><span className="conn-footer-start"/>{cancel}{submitButton}</div>
 </form>;
 return <form className="mcp-form" onSubmit={submit} aria-labelledby={id+'-title'}>
  {fields}
  <div className="mcp-actions">{submitButton}{cancel}</div>
 </form>;
}

const defaultPolicyOf=(server:McpServerView):McpToolPolicy=>server.requireApproval?'approval':'allow';

/** The tools the last connection test listed, each with its policy: 서버 기본값, 허용, 승인 필요 or 차단 (blocked tools never reach the agent). */
export function ToolPolicies({server,result,onSaved}:{server:McpServerView;result:McpTestResult;onSaved:(notice:string)=>void}){
 const client=useQueryClient(),id=useId();
 const [policies,setPolicies]=useState<Record<string,McpToolPolicy>>(server.toolPolicies);
 const save=useMutation({retry:false,mutationFn:async()=>McpServerView.parse(await api('/api/mcp-servers/'+server.id,{...inputOf(draftOf(server)),toolPolicies:policies},'PUT')),
  onSuccess:async saved=>{await refreshMcp(client);onSaved(saved.name+' 도구별 정책을 저장했습니다.');}});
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

export function TestResult({result,server,onSaved}:{result:McpTestResult;server:McpServerView;onSaved:(notice:string)=>void}){
 if(!result.ok)return <p className="mcp-notice is-error" role="alert">연결 실패: {result.error}</p>;
 const offered=result.tools.filter(tool=>tool.agentName).length;
 return <div className="mcp-test" role="status">
  <p>연결 성공 · {result.server?result.server.name+' '+result.server.version+' · ':''}도구 {result.tools.length}개 중 {offered}개를 에이전트에게 제공 · {(result.elapsedMs/1000).toFixed(1)}초</p>
  {result.tools.length>0&&<ul className="mcp-tool-list">{result.tools.map(tool=><li key={tool.name}><code>{tool.name}</code>{tool.agentName?<span className="mcp-tool-agent">→ <code>{tool.agentName}</code>{tool.policy==='approval'?' · 승인 필요':''}</span>:<span className="mcp-tool-off">{tool.policy==='block'?'차단됨':'제외됨'}</span>}{tool.description&&<span className="mcp-tool-description">{tool.description}</span>}</li>)}</ul>}
  {result.tools.length>0&&<ToolPolicies key={JSON.stringify(server.toolPolicies)+server.requireApproval} server={server} result={result} onSaved={onSaved}/>}
 </div>;
}

export function ServerCard({server,onEdit,onNotice}:{server:McpServerView;onEdit:()=>void;onNotice:(text:string)=>void}){
 const client=useQueryClient(),titleId=useId();
 const [tested,setTested]=useState<McpTestResult|null>(null),[confirming,setConfirming]=useState(false);
 // The connector cards (mcp-connectors.tsx) show these servers' state too.
 const refresh=()=>refreshMcp(client);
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
  <ServerProblem server={server}/>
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


/** Why a server does not answer, when it last did, and whether AgentOS tries again by itself. */
export function ServerProblem({server}:{server:McpServerView}){
 const {state,detail,failure,lastSuccessAt}=server.status;
 if(state!=='error'||!detail)return null;
 return <p className="mcp-notice is-error">{detail} <small>마지막 성공: {lastSuccessAt?when(lastSuccessAt,{empty:'',style:shortDateTime,keepRaw:false}):'없음'}{failure?.retryAt?' · 자동으로 다시 시도합니다':''}</small></p>;
}
/** 다시 시도 of a broken server where its row has no connection test: a test that succeeds puts the server back to work at once. */
export function RetryButton({server,name}:{server:McpServerView;name:string}){
 const client=useQueryClient();
 const retry=useMutation({retry:false,mutationFn:async()=>McpTestResult.parse(await api('/api/mcp-servers/'+server.id+'/test',{})),onSettled:()=>refreshMcp(client)});
 return <button type="button" className="secondary mac-small" disabled={retry.isPending} aria-label={name+' 다시 시도'} onClick={()=>retry.mutate()}>{retry.isPending?'시도 중…':'다시 시도'}</button>;
}
/** The state dot and word of a configured server (연결됨 · 로그인 필요 · 오류 · 꺼짐 …), on the 연결됨 tab and in the dialogs. */
export function ConnStateChip({server}:{server:McpServerView}){
 const state=serverConnState(server);
 return <span className={'conn-state is-'+state}><span className="conn-state-dot" aria-hidden="true"/>{serverConnStateLabels[state]}</span>;
}
/** "도구 25개 · 시험 12월 19일 18:12": what the last listing found. */
export const serverToolsText=(server:McpServerView)=>server.status.toolCount===null?'도구 확인 전':'도구 '+server.status.toolCount+'개';
export const serverCheckedText=(server:McpServerView)=>server.status.checkedAt?'마지막 시험 '+when(server.status.checkedAt,{empty:'',style:shortDateTime,keepRaw:false}):'아직 시험 안 함';

/**
 * A configured server inside a dialog: its state, on/off, OAuth, the tools with their policies (after a connection test), edit and
 * 끊기 (delete, asked once more). The dialog's footer carries the main action: 로그인 while a login is missing, else 연결 시험.
 */
export function ServerManage({server,onNotice,onRemoved,onDirty,children}:{server:McpServerView;onNotice:(text:string)=>void;onRemoved:()=>void;onDirty?:(dirty:boolean)=>void;children?:ReactNode}){
 const client=useQueryClient(),id=useId();
 const [editing,setEditing]=useState(false),[tested,setTested]=useState<McpTestResult|null>(null),[confirming,setConfirming]=useState(false);
 const toggle=useMutation({retry:false,mutationFn:async(enabled:boolean)=>McpServerView.parse(await api('/api/mcp-servers/'+server.id,{enabled},'PATCH')),onSuccess:async saved=>{onNotice(saved.name+(saved.enabled?' 서버를 켰습니다.':' 서버를 껐습니다.'));await refreshMcp(client);}});
 const test=useMutation({retry:false,mutationFn:async()=>McpTestResult.parse(await api('/api/mcp-servers/'+server.id+'/test',{})),onSuccess:async result=>{setTested(result);await refreshMcp(client);}});
 const remove=useMutation({retry:false,mutationFn:async()=>api('/api/mcp-servers/'+server.id,undefined,'DELETE'),onSuccess:async()=>{onNotice(server.name+' 연결을 끊었습니다 (서버 설정을 삭제했습니다).');await refreshMcp(client);onRemoved();}});
 const remote=server.transport==='stdio'?null:server;
 const oauth=remote&&remote.oauth?remote:null;
 const login=useMcpOAuthLogin(oauth,onNotice);
 const needsLogin=!!oauth&&oauth.auth?.state!=='logged-in';
 const busy=toggle.isPending||test.isPending||remove.isPending||login.isPending;
 const [switched,setSwitched]=useState<boolean|null>(null),enabled=switched??server.enabled;
 if(editing)return <ServerForm server={server} layout="modal" titleId={id+'-edit'} onDirty={onDirty} onDone={text=>{setEditing(false);onDirty?.(false);if(text)onNotice(text);}}/>;
 const target=server.transport==='stdio'?[server.command,...server.args].join(' '):server.url;
 const offered=tested?.ok?tested.tools.filter(tool=>tool.agentName).length:0;
 return <div className="conn-pane">
  <div className="conn-pane-body">
   <section className="conn-section" aria-labelledby={id+'-state'}>
    <h4 id={id+'-state'}>연결 상태</h4>
    <div className="conn-status-line"><ConnStateChip server={server}/><span>{serverToolsText(server)}</span><span>{serverCheckedText(server)}</span>{server.status.server&&<span>{server.status.server.name} {server.status.server.version}</span>}</div>
    <ServerProblem server={server}/>
    <p className="mcp-target"><span>{mcpTransportLabels[server.transport]}</span> <code>{target}</code></p>
    <p className="mcp-help">도구 이름: <code>mcp__{server.name}__도구</code>{server.requireApproval?' · 서버 기본값 승인 필요':''}{server.mainOnly?' · 메인 에이전트 전용':''}</p>
    <label className="mcp-switch"><input type="checkbox" role="switch" checked={enabled} disabled={busy} aria-label={server.name+' 사용'} onChange={event=>{const next=event.target.checked;setSwitched(next);toggle.mutate(next,{onSettled:()=>setSwitched(null)});}}/><span>{enabled?'사용 중 (에이전트에게 도구 제공)':'꺼짐 (에이전트에게 주지 않음)'}</span></label>
    {oauth&&<McpOAuthControls server={oauth} onNotice={onNotice} showLogin={false}/>}
   </section>
   {children}
   <section className="conn-section" aria-labelledby={id+'-tools'}>
    <h4 id={id+'-tools'}>도구와 정책</h4>
    {!tested?<p className="mcp-help">“연결 시험”을 누르면 서버에서 도구 목록을 받아 도구마다 허용·승인 필요·차단을 고를 수 있습니다.</p>
     :!tested.ok?<p className="mcp-notice is-error" role="alert">연결 실패: {tested.error}</p>
     :<div className="mcp-test" role="status"><p>연결 성공 · {tested.server?tested.server.name+' '+tested.server.version+' · ':''}도구 {tested.tools.length}개 중 {offered}개를 에이전트에게 제공 · {(tested.elapsedMs/1000).toFixed(1)}초</p>
      {tested.tools.length>0&&<ToolPolicies key={JSON.stringify(server.toolPolicies)+server.requireApproval} server={server} result={tested} onSaved={text=>{onNotice(text);void test.mutateAsync().catch(()=>undefined);}}/>}</div>}
   </section>
   {(toggle.error||test.error||remove.error||login.error)&&<p className="mcp-notice is-error" role="alert">{errorText(toggle.error??test.error??remove.error??login.error)}</p>}
  </div>
  <div className="conn-pane-footer">
   <span className="conn-footer-start">{confirming?<><button type="button" className="danger" disabled={busy} onClick={()=>remove.mutate()}>{remove.isPending?'끊는 중…':'끊기 확인'}</button><button type="button" className="secondary" disabled={busy} onClick={()=>setConfirming(false)}>취소</button></>
    :<button type="button" className="danger" disabled={busy} onClick={()=>setConfirming(true)}>연결 끊기</button>}</span>
   <button type="button" className="secondary" disabled={busy} onClick={()=>setEditing(true)}>편집</button>
   {oauth&&!needsLogin&&<button type="button" className="secondary" disabled={busy} onClick={()=>login.mutate()}>다시 로그인</button>}
   {needsLogin?<button type="button" disabled={busy} onClick={()=>login.mutate()}>{login.isPending?'여는 중…':'로그인'}</button>
    :<button type="button" disabled={busy} onClick={()=>test.mutate()}>{test.isPending?'연결 시험 중…':'연결 시험'}</button>}
  </div>
 </div>;
}
