import {useEffect,useId,useState,type FormEvent} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {McpConnectorCheck,McpConnectorConnected,McpConnectorFinish,McpConnectorList,gogServices,mcpConnectorAuthLabels,mcpConnectorById,mcpConnectorKindLabels,mcpConnectorRequirementLabels,
 mcpConnectorStateLabels,mcpConnectors,mcpOAuthCallbackPath,type McpConnectorDefinition,type McpConnectorField,type McpConnectorRequirement,type McpConnectorValues,type McpConnectorVariant,type McpConnectorView} from '@agent-os/contracts/mcp-connectors';
import {McpServerList,mcpOAuthStateLabels} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';
import {errorText,when,shortDateTime} from './format.ts';
import {McpOAuthControls} from './mcp-extras.tsx';

/*
 * 설정 › 도구·스킬 › MCP 서버, top: the connector catalog (apps/control/src/mcp-connectors.ts). A card per service with its state;
 * "연결" opens the steps: 방식 → 입력·필요 조건 → 저장 → (OAuth) 로그인 → 연결 시험. What it saves is an ordinary MCP server
 * (listed and edited below like any other). The Google OAuth client box takes the owner's own client for Google's servers;
 * its secret is sent once and never shown again.
 */

const connectorsKey=['mcp-connectors'] as const;
/** The server list's query (mcp-servers.tsx), repeated here so the two files do not import each other. */
const serversKey=['mcp-servers'] as const;
const serversQuery={queryKey:serversKey,queryFn:async()=>McpServerList.parse(await api('/api/mcp-servers')),refetchInterval:15_000};
export const mcpConnectorsQuery={queryKey:connectorsKey,queryFn:async()=>McpConnectorList.parse(await api('/api/mcp-connectors')),refetchInterval:15_000};

const googleVariants=mcpConnectors.flatMap(item=>item.variants.filter(variant=>variant.auth==='oauth-google').map(variant=>({connector:item,variant})));
const googleApis=[...new Set(googleVariants.flatMap(item=>item.variant.googleApis??[]))];

function CopyField({label,value}:{label:string;value:string}){
 const id=useId(),[copied,setCopied]=useState('');
 const copy=async()=>{try{await navigator.clipboard.writeText(value);setCopied('복사했습니다.');}catch{setCopied('복사하지 못했습니다. 직접 선택해 복사하세요.');}};
 return <div className="mcp-copy">
  <label htmlFor={id}>{label}</label>
  <div className="mcp-copy-row"><input id={id} readOnly value={value} spellCheck={false} onFocus={event=>event.target.select()}/><button type="button" className="secondary" onClick={()=>void copy()}>복사</button></div>
  {copied&&<small role="status">{copied}</small>}
 </div>;
}

function GoogleClientBox({google}:{google:McpConnectorList['google']}){
 const client=useQueryClient(),id=useId();
 const [open,setOpen]=useState(false),[clientId,setClientId]=useState(''),[secret,setSecret]=useState('');
 const save=useMutation({retry:false,mutationFn:async()=>api('/api/mcp-connectors/google-client',{clientId:clientId.trim(),...secret.trim()?{clientSecret:secret.trim()}:{}},'PUT'),
  onSuccess:async()=>{setSecret('');setClientId('');setOpen(false);await client.invalidateQueries({queryKey:connectorsKey});}});
 const remove=useMutation({retry:false,mutationFn:async()=>api('/api/mcp-connectors/google-client',undefined,'DELETE'),onSuccess:async()=>{await client.invalidateQueries({queryKey:connectorsKey});}});
 const ready=google.configured&&google.hasSecret,busy=save.isPending||remove.isPending;
 const submit=(event:FormEvent)=>{event.preventDefault();if(!busy)save.mutate();};
 return <section className="mcp-google" aria-labelledby={id+'-title'}>
  <div className="mcp-google-head">
   <h4 id={id+'-title'}>Google OAuth 클라이언트</h4>
   <span className={'mcp-connector-state is-'+(ready?'connected':'not-connected')}>{ready?'설정됨':'없음'}</span>
   {google.updatedAt&&<small>{when(google.updatedAt,{empty:'',style:shortDateTime,keepRaw:false})}</small>}
   <button type="button" className="secondary" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>{open?'닫기':ready?'바꾸기':'설정'}</button>
   {ready&&!open&&<button type="button" className="secondary" disabled={busy} onClick={()=>remove.mutate()}>삭제</button>}
  </div>
  <p className="mcp-help">Google 캘린더(공식)·BigQuery·Compute Engine·Google Home 서버는 Google 로그인에 소유자의 OAuth 클라이언트가 필요합니다(Google은 자동 등록을 지원하지 않습니다). 한 번 넣으면 이 서버들이 같이 씁니다.</p>
  {open&&<form className="mcp-google-form" onSubmit={submit}>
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

/** The steps of one connector: choose a variant, fill and check, save, log in (OAuth), test. */
function ConnectorSetup({definition,view,google,onClose,onNotice}:{definition:McpConnectorDefinition;view:McpConnectorView;google:McpConnectorList['google'];onClose:()=>void;onNotice:(text:string)=>void}){
 const client=useQueryClient(),id=useId();
 const firstVariant=definition.variants.find(item=>item.recommended)??definition.variants[0]!;
 const [variantId,setVariantId]=useState(firstVariant.id);
 const variant=definition.variants.find(item=>item.id===variantId)??firstVariant;
 const [values,setValues]=useState<McpConnectorValues>(()=>initialValues(variant));
 const [name,setName]=useState(variant.defaultName);
 const [savedId,setSavedId]=useState<string|null>(null);
 const servers=useQuery({...serversQuery,enabled:savedId!==null});
 const saved=savedId?servers.data?.items.find(item=>item.id===savedId)??null:null;
 const check=useMutation({retry:false,mutationFn:async()=>McpConnectorCheck.parse(await api('/api/mcp-connectors/'+definition.id+'/check',{variant:variant.id,values}))});
 const connect=useMutation({retry:false,mutationFn:async()=>McpConnectorConnected.parse(await api('/api/mcp-connectors/'+definition.id+'/connect',{variant:variant.id,values,...name.trim()?{name:name.trim()}:{}})),
  onSuccess:async result=>{setSavedId(result.server.id);onNotice(result.server.name+' 서버를 추가했습니다.'+(result.login?' 로그인한 뒤 연결 시험을 누르세요.':' 연결 시험을 누르세요.'));await client.invalidateQueries({queryKey:serversKey});await client.invalidateQueries({queryKey:connectorsKey});}});
 const finish=useMutation({retry:false,mutationFn:async(serverId:string)=>McpConnectorFinish.parse(await api('/api/mcp-connectors/servers/'+serverId+'/finish',{})),
  onSuccess:async()=>{await client.invalidateQueries({queryKey:serversKey});await client.invalidateQueries({queryKey:connectorsKey});}});
 const pick=(next:McpConnectorVariant)=>{setVariantId(next.id);setValues(initialValues(next));setName(next.defaultName);check.reset();connect.reset();};
 // The check runs once when a variant is picked (it fills the gog account list), and again on demand.
 useEffect(()=>{if(!savedId)check.mutate();},[variant.id]);
 const login=variant.auth==='oauth-dcr'||variant.auth==='oauth-google';
 const loggedIn=saved&&saved.transport!=='stdio'&&saved.auth?.state==='logged-in';
 const current=!savedId?(check.data?1:0):login&&!loggedIn?3:4;
 const busy=check.isPending||connect.isPending;
 const missingGoogle=variant.auth==='oauth-google'&&!(google.configured&&google.hasSecret);
 const submit=(event:FormEvent)=>{event.preventDefault();if(!busy&&!savedId)connect.mutate();};
 const set=(key:string)=>(value:McpConnectorValues[string])=>setValues(current=>({...current,[key]:value}));
 return <div className="mcp-connector-setup" role="region" aria-labelledby={id+'-title'}>
  <div className="mcp-setup-head"><h4 id={id+'-title'}>{definition.title} 연결</h4><button type="button" className="secondary" onClick={onClose}>{savedId?'닫기':'취소'}</button></div>
  <Steps current={current} login={login}/>
  {!savedId&&<form className="mcp-setup-form" onSubmit={submit}>
   {definition.variants.length>1&&<fieldset className="mcp-variants"><legend>연결 방식</legend>
    {definition.variants.map(item=>{const missing=view.variants.find(entry=>entry.id===item.id)?.missing??[];
     return <label key={item.id} className={'mcp-variant'+(item.id===variant.id?' is-selected':'')}>
      <input type="radio" name={id+'-variant'} checked={item.id===variant.id} disabled={busy} onChange={()=>pick(item)}/>
      <span><strong>{item.title}</strong>{item.recommended&&<span className="mcp-tag">권장</span>}<span className="mcp-variant-meta">{mcpConnectorKindLabels[item.kind]} · {mcpConnectorAuthLabels[item.auth]}{missing.length?' · 필요: '+missing.map(need=>mcpConnectorRequirementLabels[need as McpConnectorRequirement]??need).join(', '):''}</span>
       <span className="mcp-variant-description">{item.description}</span></span>
     </label>;})}
   </fieldset>}
   {definition.variants.length===1&&<p className="mcp-help">{variant.description} ({mcpConnectorKindLabels[variant.kind]} · {mcpConnectorAuthLabels[variant.auth]})</p>}
   <ul className="mcp-setup-notes">{variant.setup.map(line=><li key={line}>{line}</li>)}{variant.url&&<li>서버 주소: <code>{variant.url}</code></li>}{variant.scopes&&<li>요청 권한: <code>{(values.allowWrite===true&&variant.writeScopes?variant.writeScopes:variant.scopes).map(scope=>scope.replace('https://www.googleapis.com/auth/','')).join(', ')}</code></li>}</ul>
   {missingGoogle&&<p className="mcp-notice is-error" role="alert">먼저 위의 “Google OAuth 클라이언트”를 설정하세요.</p>}
   <div className="mcp-fields">
    <div className="mcp-field"><label htmlFor={id+'-name'}>서버 이름</label><input id={id+'-name'} value={name} required disabled={busy} pattern="[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,23}" autoComplete="off" spellCheck={false} aria-describedby={id+'-name-help'} onChange={event=>setName(event.target.value)}/><small id={id+'-name-help'}>도구 이름: mcp__{name||'이름'}__도구</small></div>
    {variant.fields.map(field=><FieldInput key={variant.id+field.key} field={field} value={values[field.key]} onChange={set(field.key)} accounts={check.data?.accounts??null} disabled={busy}/>)}
   </div>
   {check.data&&<Requirements check={check.data}/>}
   {check.data?.preview&&<details className="mcp-preview"><summary>노출될 도구 미리 보기 ({check.data.preview.tools.length}개)</summary>
    <p className="mcp-help"><code>{check.data.preview.command}</code></p>
    {check.data.preview.error?<p className="mcp-notice is-error">{check.data.preview.error}</p>:<ul className="mcp-tool-list">{check.data.preview.tools.map(tool=><li key={tool.name}><code>{tool.name}</code>{tool.risk&&<span className="mcp-tool-off">{tool.risk==='read'?'읽기':'쓰기 · 승인 필요'}</span>}{tool.description&&<span className="mcp-tool-description">{tool.description}</span>}</li>)}</ul>}
   </details>}
   {(check.error||connect.error)&&<p className="mcp-notice is-error" role="alert">{errorText(check.error??connect.error)}</p>}
   <div className="mcp-actions">
    <button type="button" className="secondary" disabled={busy} onClick={()=>check.mutate()}>{check.isPending?'확인 중…':'필요 조건 확인'}</button>
    <button type="submit" disabled={busy||missingGoogle}>{connect.isPending?'저장 중…':'저장'}</button>
   </div>
   <small className="mcp-help">저장하면 일반 MCP 서버로 추가되고(아래 목록에서 편집·삭제), 도구 호출은 기본으로 승인이 필요합니다. 연결 시험 뒤 서버가 읽기 전용이라고 표시한 도구만 자동 허용으로 바뀝니다.</small>
  </form>}
  {savedId&&<div className="mcp-setup-after">
   {!saved?<p role="status">저장한 서버를 불러오는 중…</p>:<>
    <p>서버 <strong>{saved.name}</strong>을(를) 저장했습니다.</p>
    {saved.transport!=='stdio'&&saved.oauth&&<McpOAuthControls server={saved} onNotice={onNotice}/>}
    {login&&!loggedIn&&<p className="mcp-help">새 창에서 로그인을 마치면 이 화면이 15초 안에 바뀝니다. 그다음 연결 시험을 누르세요.</p>}
    <div className="mcp-actions"><button type="button" disabled={finish.isPending} onClick={()=>finish.mutate(saved.id)}>{finish.isPending?'연결 시험 중…':'연결 시험'}</button></div>
    {finish.error&&<p className="mcp-notice is-error" role="alert">{errorText(finish.error)}</p>}
    {finish.data&&(finish.data.test.ok
     ?<div className="mcp-test" role="status"><p>연결 성공 · {finish.data.test.server?finish.data.test.server.name+' '+finish.data.test.server.version+' · ':''}도구 {finish.data.test.tools.length}개 · 읽기 전용 {finish.data.test.tools.filter(tool=>tool.policy==='allow').length}개는 자동 허용, 나머지는 승인 필요</p></div>
     :<p className="mcp-notice is-error" role="alert">연결 실패: {finish.data.test.error}</p>)}
   </>}
  </div>}
 </div>;
}

function ConnectorCard({definition,view,onOpen,open}:{definition:McpConnectorDefinition;view:McpConnectorView;onOpen:()=>void;open:boolean}){
 const titleId=useId();
 return <li className={'mcp-connector is-'+view.state+(open?' is-open':'')} aria-labelledby={titleId}>
  <span className="mcp-connector-icon" aria-hidden="true">{definition.icon}</span>
  <div className="mcp-connector-body">
   <h4 id={titleId}>{definition.title}</h4>
   <p>{definition.description}</p>
   <span className={'mcp-connector-state is-'+view.state}>{mcpConnectorStateLabels[view.state]}</span>
   {view.servers.length>0&&<ul className="mcp-connector-servers" aria-label="만든 서버">{view.servers.map(server=><li key={server.id}><code>{server.name}</code>{server.auth&&server.auth!=='logged-in'?' · '+mcpOAuthStateLabels[server.auth]:''}{!server.enabled?' · 꺼짐':''}</li>)}</ul>}
  </div>
  <button type="button" className={view.servers.length?'secondary':''} aria-expanded={open} onClick={onOpen}>{view.servers.length?'하나 더 연결':'연결'}</button>
 </li>;
}

export function McpConnectorsPanel({onNotice}:{onNotice:(text:string)=>void}){
 const connectors=useQuery(mcpConnectorsQuery);
 const [open,setOpen]=useState<string|null>(null);
 if(connectors.isPending)return <section className="mcp-connectors" aria-label="커넥터"><p role="status">커넥터 목록을 확인하는 중…</p></section>;
 if(connectors.error)return <section className="mcp-connectors" aria-label="커넥터"><p className="mcp-notice is-error" role="alert">커넥터 목록을 읽지 못했습니다. {errorText(connectors.error)}</p></section>;
 const items=connectors.data.items.flatMap(view=>{const definition=mcpConnectorById(view.id);return definition?[{definition,view}]:[];});
 const current=items.find(item=>item.definition.id===open);
 return <section className="mcp-connectors" aria-labelledby="mcp-connectors-heading">
  <h3 id="mcp-connectors-heading">커넥터</h3>
  <p className="mcp-help">자주 쓰는 서비스를 몇 번 눌러 연결합니다. 만든 서버는 아래 목록에 일반 MCP 서버로 나타납니다. 토큰·비밀번호는 AgentOS 비공개 저장소에만 저장되고 에이전트에게 보이지 않습니다.</p>
  <ul className="mcp-connector-list">{items.map(({definition,view})=><ConnectorCard key={definition.id} definition={definition} view={view} open={open===definition.id} onOpen={()=>setOpen(value=>value===definition.id?null:definition.id)}/>)}</ul>
  {current&&<ConnectorSetup key={current.definition.id} definition={current.definition} view={current.view} google={connectors.data.google} onClose={()=>setOpen(null)} onNotice={onNotice}/>}
  <GoogleClientBox google={connectors.data.google}/>
 </section>;
}
