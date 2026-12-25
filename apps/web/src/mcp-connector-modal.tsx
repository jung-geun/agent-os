import {useEffect,useId,useLayoutEffect,useRef,useState,type FormEvent,type KeyboardEvent} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {McpConnectorCheck,McpConnectorConnected,McpConnectorFinish,McpWorkspaceConnected,workspaceSetupUrl,gogServices,mcpConnectorAuthLabels,mcpConnectorKindLabels,mcpConnectorRequirementLabels,mcpConnectors,mcpOAuthCallbackPath,
 type McpConnectorField,type McpConnectorList,type McpConnectorRequirement,type McpConnectorValues,type McpConnectorVariant} from '@agent-os/contracts/mcp-connectors';
import {mcpTransportLabels,type McpServerView,type McpTransport} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';
import {errorText,when,shortDateTime} from './format.ts';
import {McpOAuthControls,McpImports,McpProjectFiles,useMcpOAuthLogin} from './mcp-extras.tsx';
import {mcpConnectorsKey,mcpServersQuery,refreshMcp} from './mcp-queries.ts';
import {connectorCapabilities,serverOriginLabels,variantLogsIn,type ConnectorEntry,type ConnectorType,type ServerOrigin} from './mcp-connector-meta.ts';
import {ConnectorIcon,type ConnectorIconId} from './mcp-connector-icons.tsx';
import {ServerForm,ServerManage} from './mcp-server-parts.tsx';
import {UiModal} from './ui-modal.tsx';

/*
 * The dialogs of 도구·스킬 › MCP 서버 (Notion's 연결 settings, owner 2026-12-19: "설정을 진행할때 팝업으로 설정할 수 있게 해"):
 *  - ConnectorModal: a service card. Left, the service and its connection types (catalog variants; Google Workspace also lists
 *    Google 캘린더's official server). Right, for a type without a server: 개요 (what it does, what it needs) → 연결 opens the steps
 *    (입력·확인 → 저장 → 로그인 → 연결 시험) in the dialog; for a type with a server: that server (ServerManage).
 *  - ServerModal: a server added by hand or imported. AddServerModal: the hand-written form. ImportModal: .mcp.json, Claude, Codex.
 * Every dialog is a UiModal (ui-modal.tsx): over the app window, Esc and × close, closing with typed input asks first.
 */

const unsavedQuestion='입력한 내용이 저장되지 않았습니다. 닫을까요?';
const googleVariants=mcpConnectors.flatMap(item=>item.variants.filter(variant=>variant.auth==='oauth-google'));
const googleApis=[...new Set(googleVariants.flatMap(variant=>variant.googleApis??[]))];

function CopyField({label,value}:{label:string;value:string}){
 const id=useId(),[copied,setCopied]=useState('');
 const copy=async()=>{try{await navigator.clipboard.writeText(value);setCopied('복사했습니다.');}catch{setCopied('복사하지 못했습니다. 직접 선택해 복사하세요.');}};
 return <div className="mcp-copy">
  <label htmlFor={id}>{label}</label>
  <div className="mcp-copy-row"><input id={id} readOnly value={value} spellCheck={false} onFocus={event=>event.target.select()}/><button type="button" className="secondary" onClick={()=>void copy()}>복사</button></div>
  {copied&&<small role="status">{copied}</small>}
 </div>;
}

/** The owner's Google OAuth client for Google's remote servers: its secret is sent once and never shown again. */
export function GoogleClientBox({google,startOpen=false}:{google:McpConnectorList['google'];startOpen?:boolean}){
 const client=useQueryClient(),id=useId();
 const [open,setOpen]=useState(startOpen),[clientId,setClientId]=useState(''),[secret,setSecret]=useState('');
 const save=useMutation({retry:false,mutationFn:async()=>api('/api/mcp-connectors/google-client',{clientId:clientId.trim(),...secret.trim()?{clientSecret:secret.trim()}:{}},'PUT'),
  onSuccess:async()=>{setSecret('');setClientId('');setOpen(false);await client.invalidateQueries({queryKey:mcpConnectorsKey});}});
 const remove=useMutation({retry:false,mutationFn:async()=>api('/api/mcp-connectors/google-client',undefined,'DELETE'),onSuccess:async()=>{await client.invalidateQueries({queryKey:mcpConnectorsKey});}});
 const ready=google.configured&&google.hasSecret,busy=save.isPending||remove.isPending;
 const submit=(event:FormEvent)=>{event.preventDefault();event.stopPropagation();if(!busy)save.mutate();};
 return <section className="mcp-google" aria-labelledby={id+'-title'}>
  <div className="mcp-google-head">
   <h4 id={id+'-title'}>Google OAuth 클라이언트</h4>
   <span className={'mcp-connector-state is-'+(ready?'connected':'not-connected')}>{ready?'설정됨':'없음'}</span>
   {google.updatedAt&&<small>{when(google.updatedAt,{empty:'',style:shortDateTime,keepRaw:false})}</small>}
   <button type="button" className="secondary" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>{open?'닫기':ready?'바꾸기':'설정'}</button>
   {ready&&!open&&<button type="button" className="secondary" disabled={busy} onClick={()=>remove.mutate()}>삭제</button>}
  </div>
  <p className="mcp-help">Google Workspace·AdSense·BigQuery·Compute Engine·Google Home 서버는 Google 로그인에 소유자의 OAuth 클라이언트가 필요합니다(Google은 자동 등록을 지원하지 않습니다). 한 번 넣으면 이 서버들이 같이 씁니다.</p>
  {open&&<form className="mcp-google-form" onSubmit={submit}>
   <p><a href={workspaceSetupUrl} target="_blank" rel="noreferrer">Google Workspace 개인용 빠른 설정</a></p>
   <ol className="mcp-google-steps">
    <li>Google Cloud 콘솔 › API 및 서비스 › 사용자 인증 정보에서 <strong>OAuth 클라이언트 ID</strong>(애플리케이션 유형: 웹 애플리케이션)를 만듭니다.</li>
    <li>승인된 리디렉션 URI에 아래 주소를 넣습니다. AgentOS를 여는 주소가 여러 개면 각각 넣으세요.<CopyField label="리디렉션 URI" value={window.location.origin+mcpOAuthCallbackPath}/></li>
    <li>같은 프로젝트에서 쓸 API를 사용 설정합니다: {googleApis.join(', ')}. OAuth 동의 화면이 “테스트”이면 본인 계정을 테스트 사용자로 추가하세요.</li>
    <li>만든 클라이언트의 ID와 보안 비밀번호를 넣습니다. 보안 비밀번호는 비공개 저장소에만 저장되고 다시 보이지 않습니다.</li>
   </ol>
   <div className="mcp-fields">
    <label>클라이언트 ID<input value={clientId} required disabled={busy} autoComplete="off" spellCheck={false} placeholder="123456789-abc.apps.googleusercontent.com" onChange={event=>setClientId(event.target.value)}/></label>
    <label>클라이언트 보안 비밀번호<input type="password" value={secret} required={!google.hasSecret} disabled={busy} autoComplete="new-password" spellCheck={false} placeholder={google.hasSecret?'같은 클라이언트면 비워 두면 유지':'GOCSPX-…'} onChange={event=>setSecret(event.target.value)}/></label>
   </div>
   {(save.error||remove.error)&&<p className="mcp-notice is-error" role="alert">{errorText(save.error??remove.error)}</p>}
   <div className="mcp-actions"><button type="submit" disabled={busy}>{save.isPending?'저장 중…':'저장'}</button></div>
  </form>}
  {remove.error&&!open&&<p className="mcp-notice is-error" role="alert">{errorText(remove.error)}</p>}
 </section>;
}

const initialValues=(variant:McpConnectorVariant):McpConnectorValues=>{
 const values:McpConnectorValues={};
 for(const field of variant.fields)if(field.default!==undefined)values[field.key]=Array.isArray(field.default)?[...field.default]:field.default as string|boolean;
 return values;
};

function FieldInput({field,value,onChange,accounts,disabled}:{field:McpConnectorField;value:McpConnectorValues[string]|undefined;onChange:(value:McpConnectorValues[string])=>void;accounts:McpConnectorCheck['accounts'];disabled:boolean}){
 const id=useId(),help=field.help?<small id={id+'-help'}>{field.help}</small>:null,described=field.help?id+'-help':undefined;
 if(field.kind==='check')return <div className="mcp-field mcp-wide"><label className="mcp-check"><input type="checkbox" checked={value===true} disabled={disabled} aria-describedby={described} onChange={event=>onChange(event.target.checked)}/>{field.label}</label>{help}</div>;
 if(field.kind==='services'){
  const chosen=Array.isArray(value)?value:[];
  return <fieldset className="mcp-services mcp-wide" aria-describedby={described}><legend>{field.label}</legend>
   <div className="mcp-service-list">{gogServices.map(service=><label key={service.id} className="mcp-check"><input type="checkbox" checked={chosen.includes(service.id)} disabled={disabled} onChange={event=>onChange(event.target.checked?[...chosen,service.id]:chosen.filter(item=>item!==service.id))}/>{service.label}</label>)}</div>
   {help}
  </fieldset>;
 }
 if(field.kind==='account'&&accounts?.length)return <div className="mcp-field"><label htmlFor={id}>{field.label}</label>
  <select id={id} value={typeof value==='string'?value:''} required={field.required} disabled={disabled} aria-describedby={described} onChange={event=>onChange(event.target.value)}>
   <option value="">계정 고르기</option>
   {accounts.map(account=><option key={account.email} value={account.email}>{account.email}{account.services.length?' ('+account.services.join(', ')+')':''}</option>)}
  </select>{help}</div>;
 return <div className={'mcp-field'+(field.kind==='url'?' mcp-wide':'')}><label htmlFor={id}>{field.label}</label>
  <input id={id} type={field.kind==='secret'?'password':field.kind==='url'?'url':field.kind==='account'?'email':'text'} value={typeof value==='string'?value:''} required={field.required} disabled={disabled}
   autoComplete={field.kind==='secret'?'new-password':'off'} spellCheck={false} placeholder={field.kind==='account'?'필요 조건 확인을 누르면 목록이 나옵니다':field.placeholder} aria-describedby={described} onChange={event=>onChange(event.target.value)}/>{help}</div>;
}

const steps=['방식','입력·확인','저장','로그인','연결 시험'] as const;
function Steps({current,login}:{current:number;login:boolean}){
 const shown=steps.filter(step=>login||step!=='로그인');
 const at=login||current<3?current:current-1;
 return <ol className="mcp-steps" aria-label="연결 단계">{shown.map((step,index)=><li key={step} className={index<at?'is-done':index===at?'is-current':''} aria-current={index===at?'step':undefined}>{index+1}. {step}</li>)}</ol>;
}

function Requirements({check}:{check:McpConnectorCheck}){
 return <ul className="mcp-requirements" aria-label="필요 조건">{check.requirements.map(item=><li key={item.id} className={item.ok?'is-ok':'is-missing'}>
  <span className="mcp-requirement-mark" aria-hidden="true">{item.ok?'✓':'!'}</span>
  <span><strong>{item.label}</strong> {item.ok?'준비됨':'없음'}{item.detail&&<small> · {item.detail}</small>}{item.help&&<span className="mcp-requirement-help">{item.help}</span>}</span>
 </li>)}</ul>;
}

const typeMeta=(variant:McpConnectorVariant)=>mcpConnectorKindLabels[variant.kind]+' · '+mcpConnectorAuthLabels[variant.auth];

/** The steps of one connection type inside the dialog: fill and check, save, log in (OAuth), test. */
function ConnectorSetup({type,google,onBack,onDone,onNotice,onDirty}:{type:ConnectorType;google:McpConnectorList['google'];onBack:()=>void;onDone:(serverId:string)=>void;onNotice:(text:string)=>void;onDirty:(dirty:boolean)=>void}){
 const client=useQueryClient(),id=useId();
 const {source:definition,variant}=type;
 const [values,setValues]=useState<McpConnectorValues>(()=>initialValues(variant));
 const [name,setName]=useState(variant.defaultName);
 const [savedId,setSavedId]=useState<string|null>(null);
 const servers=useQuery({...mcpServersQuery,enabled:savedId!==null});
 const saved=savedId?servers.data?.items.find(item=>item.id===savedId)??null:null;
 const check=useMutation({retry:false,mutationFn:async()=>McpConnectorCheck.parse(await api('/api/mcp-connectors/'+definition.id+'/check',{variant:variant.id,values}))});
 const connect=useMutation({retry:false,mutationFn:async()=>McpConnectorConnected.parse(await api('/api/mcp-connectors/'+definition.id+'/connect',{variant:variant.id,values,...name.trim()?{name:name.trim()}:{}})),
  onSuccess:async result=>{setSavedId(result.server.id);onNotice(result.server.name+' 서버를 추가했습니다.'+(result.login?' 로그인한 뒤 연결 시험을 누르세요.':' 연결 시험을 누르세요.'));await refreshMcp(client);}});
 const finish=useMutation({retry:false,mutationFn:async(serverId:string)=>McpConnectorFinish.parse(await api('/api/mcp-connectors/servers/'+serverId+'/finish',{})),onSuccess:async()=>{await refreshMcp(client);}});
 const remote=saved&&saved.transport!=='stdio'?saved:null;
 const login=useMcpOAuthLogin(remote,onNotice);
 // The check runs once when the steps open (it fills the gog account list), and again on demand.
 useEffect(()=>{check.mutate();},[]);
 const dirty=!savedId&&(JSON.stringify(values)!==JSON.stringify(initialValues(variant))||name!==variant.defaultName);
 // Before the next event (a fast click on the background must already ask): a layout effect, not a passive one.
 useLayoutEffect(()=>{onDirty(dirty);},[dirty]);
 const logsIn=variantLogsIn(variant);
 const loggedIn=remote?.auth?.state==='logged-in';
 const current=!savedId?(check.data?1:0):logsIn&&!loggedIn?3:4;
 const busy=check.isPending||connect.isPending;
 const missingGoogle=variant.auth==='oauth-google'&&!(google.configured&&google.hasSecret);
 const submit=(event:FormEvent)=>{event.preventDefault();if(!busy&&!savedId&&!missingGoogle)connect.mutate();};
 const set=(key:string)=>(value:McpConnectorValues[string])=>setValues(currentValues=>({...currentValues,[key]:value}));
 const formId=id+'-form';
 if(savedId)return <div className="conn-pane">
  <div className="conn-pane-body mcp-connector-setup">
   <Steps current={current} login={logsIn}/>
   {!saved?<p role="status">저장한 서버를 불러오는 중…</p>:<>
    <p>서버 <strong>{saved.name}</strong>을(를) 저장했습니다. 도구 이름은 <code>mcp__{saved.name}__도구</code>입니다.</p>
    {remote?.oauth&&<McpOAuthControls server={remote} onNotice={onNotice} showLogin={false}/>}
    {logsIn&&!loggedIn&&!finish.data?.test.ok&&<p className="mcp-help">아래 “로그인”을 누르면 새 창에서 로그인합니다. 마치면 이 화면이 15초 안에 바뀝니다. 그다음 연결 시험을 누르세요.</p>}
    {finish.error&&<p className="mcp-notice is-error" role="alert">{errorText(finish.error)}</p>}
    {login.error&&<p className="mcp-notice is-error" role="alert">{errorText(login.error)}</p>}
    {finish.data&&(finish.data.test.ok
     ?<div className="mcp-test" role="status"><p>연결 성공 · {finish.data.test.server?finish.data.test.server.name+' '+finish.data.test.server.version+' · ':''}도구 {finish.data.test.tools.length}개 · 읽기 전용 {finish.data.test.tools.filter(tool=>tool.policy==='allow').length}개는 자동 허용, 나머지는 승인 필요</p></div>
     :<p className="mcp-notice is-error" role="alert">연결 실패: {finish.data.test.error}</p>)}
   </>}
  </div>
  <div className="conn-pane-footer">
   <span className="conn-footer-start"/>
   {/* A passing test ends the steps even before the login state comes back (the test itself went through the login). */}
   {finish.data?.test.ok?<><button type="button" className="secondary" disabled={finish.isPending} onClick={()=>finish.mutate(savedId)}>다시 시험</button><button type="button" onClick={()=>onDone(savedId)}>완료</button></>
    :saved&&logsIn&&!loggedIn?<><button type="button" className="secondary" disabled={finish.isPending} onClick={()=>finish.mutate(saved.id)}>{finish.isPending?'연결 시험 중…':'연결 시험'}</button>
     <button type="button" disabled={login.isPending} onClick={()=>login.mutate()}>{login.isPending?'여는 중…':'로그인'}</button></>
    :<><button type="button" className="secondary" onClick={()=>onDone(savedId)}>나중에</button><button type="button" disabled={!saved||finish.isPending} onClick={()=>finish.mutate(savedId)}>{finish.isPending?'연결 시험 중…':'연결 시험'}</button></>}
  </div>
 </div>;
 return <div className="conn-pane">
  <div className="conn-pane-body mcp-connector-setup">
   <Steps current={current} login={logsIn}/>
   <ul className="mcp-setup-notes">{variant.setup.map(line=><li key={line}>{line}</li>)}{variant.url&&<li>서버 주소: <code>{variant.url}</code></li>}{variant.scopes&&<li>요청 권한: <code>{(values.allowWrite===true&&variant.writeScopes?variant.writeScopes:variant.scopes).map(scope=>scope.replace('https://www.googleapis.com/auth/','')).join(', ')}</code></li>}</ul>
   {missingGoogle&&<><p className="mcp-notice is-error" role="alert">먼저 아래 “Google OAuth 클라이언트”를 설정하세요.</p><GoogleClientBox google={google} startOpen/></>}
   <form id={formId} className="mcp-setup-form" onSubmit={submit}>
    <div className="mcp-fields">
     <div className="mcp-field"><label htmlFor={id+'-name'}>서버 이름</label><input id={id+'-name'} value={name} required disabled={busy} pattern="[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,23}" autoComplete="off" spellCheck={false} aria-describedby={id+'-name-help'} onChange={event=>setName(event.target.value)}/><small id={id+'-name-help'}>도구 이름: mcp__{name||'이름'}__도구</small></div>
     {variant.fields.map(field=><FieldInput key={variant.id+field.key} field={field} value={values[field.key]} onChange={set(field.key)} accounts={check.data?.accounts??null} disabled={busy}/>)}
    </div>
   </form>
   {check.isPending&&!check.data&&<p role="status" className="mcp-help">필요 조건을 확인하는 중…</p>}
   {check.data&&<Requirements check={check.data}/>}
   {check.data?.preview&&<details className="mcp-preview"><summary>노출될 도구 미리 보기 ({check.data.preview.tools.length}개)</summary>
    <p className="mcp-help"><code>{check.data.preview.command}</code></p>
    {check.data.preview.error?<p className="mcp-notice is-error">{check.data.preview.error}</p>:<ul className="mcp-tool-list">{check.data.preview.tools.map(tool=><li key={tool.name}><code>{tool.name}</code>{tool.risk&&<span className="mcp-tool-off">{tool.risk==='read'?'읽기':'쓰기 · 승인 필요'}</span>}{tool.description&&<span className="mcp-tool-description">{tool.description}</span>}</li>)}</ul>}
   </details>}
   {(check.error||connect.error)&&<p className="mcp-notice is-error" role="alert">{errorText(check.error??connect.error)}</p>}
   <small className="mcp-help">저장하면 일반 MCP 서버로 추가되고(관리 탭에서도 편집·삭제), 도구 호출은 기본으로 승인이 필요합니다. 연결 시험 뒤 서버가 읽기 전용이라고 표시한 도구만 자동 허용으로 바뀝니다.</small>
  </div>
  <div className="conn-pane-footer">
   <span className="conn-footer-start"><button type="button" className="secondary" disabled={busy} onClick={onBack}>뒤로</button></span>
   <button type="button" className="secondary" disabled={busy} onClick={()=>check.mutate()}>{check.isPending?'확인 중…':'필요 조건 확인'}</button>
   <button type="submit" form={formId} disabled={busy||missingGoogle}>{connect.isPending?'저장 중…':'저장'}</button>
  </div>
 </div>;
}

/** 개요 of a connection type without a server: what it does and needs, a picture of the connection, and 연결. */
function TypeOverview({type,entry,headingId,onConnect}:{type:ConnectorType;entry:ConnectorEntry;headingId:string;onConnect:()=>void}){
 const {variant}=type;
 const capabilities=connectorCapabilities[type.source.id]??[];
 return <div className="conn-pane">
  <div className="conn-pane-body">
   <header className="conn-type-head">
    <h3 id={headingId}>{type.title}{variant.recommended&&<span className="mcp-tag">권장</span>}</h3>
    <p className="conn-type-meta">{variant.kind==='builtin'?'AgentOS 내장':'AgentOS 제공'} · {typeMeta(variant)}</p>
   </header>
   <div className="conn-preview" aria-hidden="true">
    <span className="conn-preview-node"><span className="conn-preview-agentos">A</span><small>AgentOS</small></span>
    <span className="conn-preview-link"><small>{variant.kind==='remote'?(variant.url?new URL(variant.url).host:'원격 서버'):variant.kind==='stdio'?'이 Mac의 로컬 명령':'AgentOS 안에서 실행'}</small></span>
    <span className="conn-preview-node"><ConnectorIcon id={entry.definition.id as ConnectorIconId} size={44}/><small>{type.source.title}</small></span>
   </div>
   <p>{variant.description}</p>
   {capabilities.length>0&&<section className="conn-section" aria-label="할 수 있는 것"><h4>할 수 있는 것</h4>
    <ul className="conn-checklist">{capabilities.map(line=><li key={line}><span className="conn-check-mark" aria-hidden="true">✓</span>{line}</li>)}</ul></section>}
   <section className="conn-section" aria-label="준비물"><h4>준비물</h4>
    {variant.requirements.length===0?<p className="mcp-help">따로 준비할 것이 없습니다.</p>
     :<ul className="conn-needs">{variant.requirements.map(need=>{const missing=type.missing.includes(need);
      return <li key={need} className={missing?'is-missing':'is-ok'}><span className="mcp-requirement-mark" aria-hidden="true">{missing?'!':'✓'}</span>{mcpConnectorRequirementLabels[need as McpConnectorRequirement]??need}<small>{missing?'필요':'준비됨 (간단 확인)'}</small></li>;})}</ul>}
    {variant.googleApis&&<p className="mcp-help">Google Cloud 프로젝트에서 켤 API: {variant.googleApis.join(', ')}</p>}
    <ul className="mcp-setup-notes">{variant.setup.map(line=><li key={line}>{line.startsWith('gcloud auth ')?<code className="conn-command">{line}</code>:line}</li>)}</ul>{variant.docs&&<p><a href={variant.docs.url} target="_blank" rel="noreferrer">{variant.docs.label}</a></p>}
   </section>
  </div>
  <div className="conn-pane-footer"><span className="conn-footer-start"/><button type="button" onClick={onConnect}>연결</button></div>
 </div>;
}

function WorkspaceSetup({entry,google,onPick}:{entry:ConnectorEntry;google:McpConnectorList['google'];onPick:(key:string,serverId?:string)=>void}){
 const client=useQueryClient();
 const [products,setProducts]=useState<Record<string,boolean>>({});
 const variants=entry.definition.variants;
 const ready=google.configured&&google.hasSecret;
 const ids=Object.keys(products);
 const connect=useMutation({retry:false,mutationFn:async()=>McpWorkspaceConnected.parse(await api('/api/mcp-connectors/google-workspace/connect-products',{products:ids.map(variant=>({variant,allowWrite:products[variant]}))})),onSuccess:()=>refreshMcp(client)});
 return <div className="conn-pane"><div className="conn-pane-body">
  <h3>Workspace 제품 선택</h3>
  <p>제품마다 서버가 하나씩 만들어집니다. 필요한 제품만 골라 저장한 뒤 각 서버에 로그인하세요.</p>
  <p><a href={workspaceSetupUrl} target="_blank" rel="noreferrer">Google 개인용 빠른 설정</a>에서 웹 클라이언트를 만들거나, 기존 클라이언트에서 “AI 기반 에이전트에 이 클라이언트 사용”을 선택하세요.</p>
  <CopyField label="리디렉션 URI" value={window.location.origin+mcpOAuthCallbackPath}/>
  {!ready&&<GoogleClientBox google={google} startOpen/>}
  {connect.data?<ul className="mcp-setup-notes">{connect.data.connections.map(({server})=>{
   const ref=entry.servers.find(ref=>ref.server.id===server.id);
   return <li key={server.id}><button type="button" className="secondary" disabled={!ref} onClick={()=>onPick('google-workspace/'+ref?.server.variant,server.id)}>{server.name} · {ref?.server.auth==='logged-in'?'관리':'로그인 필요'}</button></li>;
  })}</ul>:<fieldset className="mcp-workspace-products" disabled={connect.isPending}><legend>제품 (기본 읽기 전용)</legend>
   {variants.map(variant=><div key={variant.id}>
    <label><input type="checkbox" checked={Object.hasOwn(products,variant.id)} onChange={event=>{const checked=event.target.checked;setProducts(prev=>{const next={...prev};if(checked)next[variant.id]=false;else delete next[variant.id];return next;});}}/> {variant.title}</label>
    {Object.hasOwn(products,variant.id)&&variant.writeScopes&&<label><input type="checkbox" checked={products[variant.id]===true} onChange={event=>setProducts(prev=>({...prev,[variant.id]:event.target.checked}))}/> {variant.title} 쓰기 허용</label>}
    <small>{variant.description}</small>
   </div>)}
  </fieldset>}
  {connect.error&&<p role="alert" className="mcp-notice is-error">{errorText(connect.error)}</p>}
 </div>{!connect.data&&<div className="conn-pane-footer"><span className="conn-footer-start"/><button type="button" disabled={!ready||!ids.length||connect.isPending} onClick={()=>connect.mutate()}>선택한 제품 저장</button></div>}</div>;
}

/** Vertical tabs: the arrow keys move between them (WAI-ARIA tabs pattern). */
function moveTab(event:KeyboardEvent<HTMLElement>){
 if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
 const tabs=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')],at=tabs.indexOf(document.activeElement as HTMLButtonElement);if(at<0)return;
 event.preventDefault();
 const next=event.key==='Home'?0:event.key==='End'?tabs.length-1:(at+(event.key==='ArrowDown'?1:-1)+tabs.length)%tabs.length;
 tabs[next]!.focus();tabs[next]!.click();
}

/** A service card's dialog. `initialServerId` opens on that server (관리 on the 연결됨 tab). */
export function ConnectorModal({entry,google,initialServerId,onClose}:{entry:ConnectorEntry;google:McpConnectorList['google'];initialServerId?:string|null;onClose:()=>void}){
 const id=useId();
 const servers=useQuery(mcpServersQuery);
 const typeOf=(ref:ConnectorEntry['servers'][number])=>ref.source.id+'/'+ref.server.variant;
 const [typeKey,setTypeKey]=useState(()=>{
  const ref=entry.servers.find(item=>item.server.id===initialServerId)??entry.servers.find(item=>item.server.state==='connected')??entry.servers[0];
  return ref?typeOf(ref):(entry.types.find(type=>type.variant.recommended)??entry.types[0])?.key??'';
 });
 const [workspace,setWorkspace]=useState(entry.definition.id==='google-workspace'&&entry.servers.length===0);
 const [setup,setSetup]=useState(false),[serverId,setServerId]=useState<string|null>(initialServerId??null);
 const [dirty,setDirty]=useState(false),[notice,setNotice]=useState('');
 const type=entry.types.find(item=>item.key===typeKey)??entry.types[0];
 const typeServers=entry.servers.filter(ref=>typeOf(ref)===type?.key);
 const current=typeServers.find(ref=>ref.server.id===serverId)??typeServers[0];
 const view=current?servers.data?.items.find(item=>item.id===current.server.id):undefined;
 const usedTypes=entry.types.filter(item=>entry.servers.some(ref=>typeOf(ref)===item.key)).length;
 const connected=entry.state==='connected';
 const pick=(key:string,chosenId?:string)=>{setWorkspace(false);setTypeKey(key);setSetup(false);setServerId(chosenId??null);setDirty(false);setNotice('');};
 const panelHeading=id+'-panel-title';
 return <UiModal labelledBy={id+'-title'} onClose={onClose} confirmClose={dirty?unsavedQuestion:null} className="conn-modal">
  <div className="conn-modal-grid">
   <aside className="conn-modal-side">
    <div className="conn-modal-service">
     <ConnectorIcon id={entry.definition.id as ConnectorIconId} connected={connected} size={48}/>
     <h2 id={id+'-title'}>{entry.definition.title}</h2>
     <p className="conn-source">AgentOS 제공</p>
     <p className="conn-modal-count">{entry.types.length}개 유형 중 {usedTypes}개 연결됨</p>
    </div>
    <p className="conn-modal-description">{entry.definition.description}</p>
    {entry.definition.id==='google-workspace'&&<button type="button" className="secondary" onClick={()=>{setWorkspace(true);setSetup(false);}}>Workspace 제품 선택</button>}
    <div className={'conn-type-list'+(entry.definition.id==='google-workspace'?' workspace-types':'')} role="tablist" aria-orientation="vertical" aria-label="연결 방식" onKeyDown={moveTab}>
     {entry.types.map(item=>{const used=entry.servers.filter(ref=>typeOf(ref)===item.key);const selected=item.key===type?.key;
      return <button key={item.key} type="button" role="tab" id={id+'-tab-'+item.key} aria-selected={!workspace&&selected} aria-controls={id+'-panel'} tabIndex={selected?0:-1}
       className={'conn-type'+(selected?' is-selected':'')} onClick={()=>pick(item.key)}>
       <span className="conn-type-title">{item.title}</span>
       <span className="conn-type-sub">{used.length?(used.some(ref=>ref.server.auth==='needs-login'||ref.server.auth==='expired')?'로그인 필요':used.length>1?'연결됨 '+used.length+'개':'연결됨'):item.variant.recommended?'권장 · '+typeMeta(item.variant):typeMeta(item.variant)}</span>
      </button>;})}
    </div>
   </aside>
   <div className="conn-modal-main" role="tabpanel" id={id+'-panel'} aria-labelledby={type?id+'-tab-'+type.key:undefined}>
    {notice&&<p className="mcp-notice conn-modal-notice" role="status">{notice}</p>}
    {workspace?<WorkspaceSetup entry={entry} google={google} onPick={pick}/>:!type?<p className="mcp-help">이 컴퓨터에서 쓸 수 있는 연결 방식이 없습니다.</p>
     :setup?<ConnectorSetup key={type.key} type={type} google={google} onNotice={setNotice} onDirty={setDirty} onBack={()=>{setSetup(false);setDirty(false);}} onDone={saved=>{setSetup(false);setDirty(false);setServerId(saved);}}/>
     :current?<>
      <header className="conn-type-head conn-type-head-manage">
       <h3 id={panelHeading}>{type.title}</h3>
       <p className="conn-type-meta">{typeMeta(type.variant)}</p>
       {typeServers.length>1&&<label className="conn-server-pick">서버<select value={current.server.id} onChange={event=>{setServerId(event.target.value);setNotice('');}}>{typeServers.map(ref=><option key={ref.server.id} value={ref.server.id}>{ref.server.name}</option>)}</select></label>}
       <button type="button" className="secondary mac-small conn-more" onClick={()=>{setSetup(true);setNotice('');}}>같은 방식으로 하나 더</button>
      </header>
      {view?<ServerManage key={view.id} server={view} onNotice={setNotice} onDirty={setDirty} onRemoved={()=>setServerId(null)}/>:<p role="status" className="conn-loading">서버 상태를 불러오는 중…</p>}
     </>
     :<TypeOverview key={type.key} type={type} entry={entry} headingId={panelHeading} onConnect={()=>{setSetup(true);setNotice('');}}/>}
   </div>
  </div>
 </UiModal>;
}

const originIcon=(server:McpServerView,origin:ServerOrigin):ConnectorIconId=>origin==='imported'?'custom-import':server.transport==='stdio'?'custom-stdio':'custom-remote';
/** A server added by hand or imported: the same management as a connector's server. */
export function ServerModal({server,origin,onClose}:{server:McpServerView;origin:ServerOrigin;onClose:()=>void}){
 const id=useId(),[notice,setNotice]=useState(''),[dirty,setDirty]=useState(false);
 return <UiModal labelledBy={id+'-title'} onClose={onClose} confirmClose={dirty?unsavedQuestion:null} className="conn-modal">
  <div className="conn-modal-grid">
   <aside className="conn-modal-side">
    <div className="conn-modal-service">
     <ConnectorIcon id={originIcon(server,origin)} connected={server.enabled&&server.status.state!=='error'} size={48}/>
     <h2 id={id+'-title'}>{server.label||server.name}</h2>
     <p className="conn-source">{serverOriginLabels[origin]}</p>
     <p className="conn-modal-count">{mcpTransportLabels[server.transport]}</p>
    </div>
    <p className="conn-modal-description">서버 이름 <code>{server.name}</code></p>
   </aside>
   <div className="conn-modal-main">
    {notice&&<p className="mcp-notice conn-modal-notice" role="status">{notice}</p>}
    <ServerManage server={server} onNotice={setNotice} onDirty={setDirty} onRemoved={onClose}/>
   </div>
  </div>
 </UiModal>;
}

/** 원격 MCP 서버(URL) or 로컬 명령(stdio) by hand. */
export function AddServerModal({transport,onClose}:{transport:McpTransport;onClose:(notice:string)=>void}){
 const id=useId(),[dirty,setDirty]=useState(false);
 const remote=transport!=='stdio';
 return <UiModal labelledBy={id+'-title'} onClose={()=>onClose('')} confirmClose={dirty?unsavedQuestion:null} size="md" className="conn-simple">
  <header className="conn-simple-head">
   <ConnectorIcon id={remote?'custom-remote':'custom-stdio'} size={40}/>
   <div><h2 id={id+'-title'}>{remote?'원격 MCP 서버 추가':'로컬 명령 서버 추가'}</h2>
    <p className="mcp-help">{remote?'MCP 서버 주소(Streamable HTTP 또는 SSE)를 넣습니다. 토큰은 주소가 아니라 헤더에 넣거나 OAuth 로그인을 켜세요.':'이 Mac에서 실행할 MCP 서버 명령(stdio)을 넣습니다. 처음 쓸 때 시작하고 10분 동안 쓰지 않으면 멈춥니다.'}</p></div>
  </header>
  <ServerForm server={null} layout="modal" titleId={id} initialTransport={transport} onDirty={setDirty} onDone={onClose}/>
 </UiModal>;
}

/** 설정 파일에서 가져오기: Claude Code·Codex servers and project .mcp.json files. */
export function ImportModal({onClose}:{onClose:(notice:string)=>void}){
 const id=useId(),[notice,setNotice]=useState(''),done=useRef('');
 return <UiModal labelledBy={id+'-title'} onClose={()=>onClose(done.current)} size="md" className="conn-simple">
  <header className="conn-simple-head">
   <ConnectorIcon id="custom-import" size={40}/>
   <div><h2 id={id+'-title'}>설정 파일에서 가져오기</h2><p className="mcp-help">다른 도구에 이미 등록한 MCP 서버를 가져오거나, 프로젝트 폴더의 <code>.mcp.json</code>을 승인합니다.</p></div>
  </header>
  <div className="conn-pane">
   <div className="conn-pane-body">
    {notice&&<p className="mcp-notice" role="status">{notice}</p>}
    <McpImports startOpen headingId={id+'-imports'} onNotice={text=>{done.current=text;setNotice(text);}}/>
    <McpProjectFiles/>
   </div>
   <div className="conn-pane-footer"><span className="conn-footer-start"/><button type="button" className="secondary" onClick={()=>onClose(done.current)}>닫기</button></div>
  </div>
 </UiModal>;
}
