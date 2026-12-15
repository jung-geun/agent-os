import {useState,type FormEvent} from 'react';
import {useQuery,queryOptions} from '@tanstack/react-query';
import {Link} from 'react-router';
import {api} from './api.ts';
import {settingsQuery,useSettingsMutation} from './settings.tsx';
import {MacGroup,MacRow} from './mac-app/index.ts';
import './agent-settings.css';
interface Provider{id:string;name:string;provider:string;endpoint:string;state:string;revision:number}
export const providersQuery=queryOptions({queryKey:['providers'],queryFn:()=>api<{items:Provider[]}>('/api/providers')});

interface ModelDraft{key:string;id:string;name:string;contextWindow:string;maxTokens:string;reasoning:boolean}
const newModel=():ModelDraft=>({key:crypto.randomUUID(),id:'',name:'',contextWindow:'',maxTokens:'',reasoning:false});
const limitFields=[['maxRuns','동시 제품 run',1,32],['maxSandboxes','활성 / provisioning sandbox',1,32],['cpu','agent CPU',1,32],['memoryMiB','agent 메모리 MiB',512,65536],['maxDepth','위임 깊이',1,10],['maxChildren','root당 child 생성',1,100]] as const;
export function AgentSubscriptionSettings(){
 return <section aria-labelledby="subscription-settings-heading"><h2 id="subscription-settings-heading">Pi 중앙 인증 · 구독과 모델</h2><p>서브 에이전트는 메인 에이전트가 필요할 때 만들고 Pi로 실행하며, 지원 공급자의 중앙 구독 OAuth 또는 API 인증을 재사용합니다. ChatGPT Plus는 OpenAI API 키가 아니며 Claude 구독도 Anthropic API 요금을 대신하지 않습니다. 공급자와 인증 방식의 지원 여부를 확인하세요.</p><p><Link to="/agent-settings/model-connections">모델 연결</Link>에서 "구독 로그인" 탭을 선택해 인증하면 메인 에이전트가 만드는 서브 에이전트가 그 연결과 모델을 사용할 수 있습니다. 원본 파일과 비밀값은 각 sandbox로 복사하지 않습니다.</p><p>기존 Claude / Codex 에이전트·프로필·대화·workspace는 그대로 보존합니다. native 실행을 새로 시작하거나 기존 세션을 Pi로 이어 실행하지 않습니다. 기존 기록은 <Link to="/agents">서브 에이전트 목록</Link>에서 확인할 수 있습니다.</p><p className="muted">지원되지 않는 구독 인증은 명시적으로 실패하며 유료 API로 자동 전환하지 않습니다. 화면 열기는 로그인·sandbox·추론을 시작하지 않고, 모델 목록 확인은 실제 추론 성공을 뜻하지 않습니다.</p></section>;
}

export function AgentProviderSettings(){
 const settings=useQuery(settingsQuery);
 const providers=useQuery(providersQuery);
 const [providerKind,setProviderKind]=useState('openai');
 const [models,setModels]=useState<ModelDraft[]>(()=>[newModel()]);
 const {run,error,notice,busy}=useSettingsMutation();
 function providerSubmit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const form=event.currentTarget,data=new FormData(form);
  void run(async()=>{try{await api('/api/providers',{provider:data.get('provider'),apiKey:data.get('apiKey')});form.reset();}finally{const key=form.elements.namedItem('apiKey');if(key instanceof HTMLInputElement)key.value='';}},'공급자 키와 실제 모델 목록을 검증했습니다. 에이전트에서 사용할 모델을 선택하세요.');
 }
 function compatibleSubmit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const form=event.currentTarget,data=new FormData(form);
  const input={name:String(data.get('name')).trim(),endpoint:String(data.get('endpoint')).trim(),apiKey:String(data.get('apiKey')),models:models.map(model=>({id:model.id.trim(),...(model.name.trim()?{name:model.name.trim()}:{}),contextWindow:Number(model.contextWindow),maxTokens:Number(model.maxTokens),reasoning:model.reasoning}))};
  void run(async()=>{try{await api('/api/providers/compatible',input);form.reset();setModels([newModel()]);}finally{const key=form.elements.namedItem('apiKey');if(key instanceof HTMLInputElement)key.value='';}},'호환 endpoint와 모델 목록을 검증하여 등록했습니다. 에이전트에서 사용할 모델을 선택하세요.');
 }
 function updateModel(key:string,patch:Partial<ModelDraft>){setModels(current=>current.map(model=>model.key===key?{...model,...patch}:model));}
 return <>
  <section aria-labelledby="provider-settings-heading"><h2 id="provider-settings-heading">지식 · 메모리 공급자</h2><p>아래 키는 지식 검색과 공유 메모리 서비스에만 사용합니다. 에이전트 모델 연결과는 별도로 관리합니다.</p></section>
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {settings.isPending?<p role="status">설정 확인 중…</p>:settings.error?<p role="alert" className="error">{settings.error.message}</p>:settings.data&&<>
   <section aria-labelledby="providers-heading"><h2 id="providers-heading">지식 · 메모리 공급자 API 키 (에이전트 모델 연결 아님)</h2>
    <p>지식 검색과 공유 메모리 서비스용 API 키입니다. 이 키는 서브 에이전트의 중앙 모델 연결로 등록되지 않습니다. 에이전트 모델은 <Link to="/agent-settings/model-connections">모델 연결</Link> 화면에서 API 키 또는 구독 로그인으로 연결하세요. 키는 이 Mac의 private 저장소에 보관하고 다시 표시하지 않습니다. 구독 로그인 파일은 가져오지 않습니다.</p>
    <dl className="facts"><dt>OpenAI 키</dt><dd>{settings.data.credentials.openai?'저장됨 (비공개)':'미설정'}</dd><dt>Anthropic 키</dt><dd>{settings.data.credentials.anthropic?'저장됨 (비공개)':'미설정'}</dd><dt>Mem0 인증</dt><dd>{settings.data.credentials.mem0?'설정됨 (비공개)':'미설정'}</dd></dl>
    <h3>지식 · 메모리 키 저장</h3>
    <form onSubmit={providerSubmit} className="settings-form">
     <label>공급자<select name="provider" value={providerKind} onChange={event=>setProviderKind(event.target.value)} disabled={busy}><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option></select></label>
     <label>API 키<input name="apiKey" type="password" autoComplete="off" required minLength={12} maxLength={4096} disabled={busy}/></label>
     <label className="settings-check" key={providerKind}><input type="checkbox" required disabled={busy}/>{providerKind==='openai'?'OpenAI로 모델 입력뿐 아니라 지식 검색의 질의·vault 청크 임베딩(text-embedding-3-small), 공유 Mem0 기억 추출(gpt-5-mini)·임베딩 내용을 외부 전송하며 API 사용 비용이 발생할 수 있음을 이해하고 연결합니다.':'Anthropic으로 모델 입력·선택한 문맥을 외부 전송하며 별도 API 사용 비용이 발생할 수 있음을 이해하고 연결합니다.'}</label>
     <button disabled={busy} type="submit">키 검증 후 연결</button>
    </form>
    <h3>OpenAI-compatible endpoint 등록</h3>
    <p id="compatible-help">소유자가 신뢰하는 공개 HTTPS API base URL과 실제 제공되는 모델을 등록하세요. 예: <code>https://provider.example/v1</code>. 모델 ID와 한도는 해당 공급자의 명세를 사용합니다. 등록 검증은 endpoint의 <code>/models</code> 목록을 확인하며 private 주소나 redirect는 허용하지 않습니다.</p>
    <form onSubmit={compatibleSubmit} aria-describedby="compatible-help" className="settings-compatible">
     <div className="settings-fields"><label>공급자 고유 이름<input name="name" required pattern="[a-z][a-z0-9_-]{0,63}" maxLength={64} autoCapitalize="none" autoCorrect="off" disabled={busy}/><small>영문 소문자로 시작. 소문자·숫자·_·-만 사용합니다. 동일 이름은 새 revision으로 갱신됩니다.</small></label>
      <label>API base URL<input name="endpoint" type="url" required autoCapitalize="none" autoCorrect="off" disabled={busy}/></label>
      <label>Endpoint API 키<input name="apiKey" type="password" required minLength={12} maxLength={4096} autoComplete="off" disabled={busy}/></label></div>
     {models.map((model,index)=><fieldset key={model.key} disabled={busy}><legend>모델 {index+1}</legend><div className="settings-fields">
      <label>모델 ID<input required value={model.id} onChange={event=>updateModel(model.key,{id:event.target.value})} autoCapitalize="none" autoCorrect="off"/></label>
      <label>표시 이름 (선택)<input value={model.name} onChange={event=>updateModel(model.key,{name:event.target.value})}/></label>
      <label>Context window (tokens)<input type="number" min={1} step={1} required value={model.contextWindow} onChange={event=>updateModel(model.key,{contextWindow:event.target.value})}/></label>
      <label>최대 출력 (tokens)<input type="number" min={1} step={1} required value={model.maxTokens} onChange={event=>updateModel(model.key,{maxTokens:event.target.value})}/></label>
     </div><label className="settings-check"><input type="checkbox" checked={model.reasoning} onChange={event=>updateModel(model.key,{reasoning:event.target.checked})}/>Reasoning 지원</label>
      <button type="button" className="secondary" disabled={busy||models.length===1} onClick={()=>setModels(current=>current.filter(item=>item.key!==model.key))} aria-label={`모델 ${index+1} 제거`}>모델 제거</button>
     </fieldset>)}
     <button type="button" className="secondary" disabled={busy||models.length>=100} onClick={()=>setModels(current=>[...current,newModel()])}>모델 추가</button>
     <label className="settings-check"><input type="checkbox" required disabled={busy}/>입력한 endpoint 운영자에게 API 키와 모델 입력·문맥을 전송하며 해당 공급자의 API 비용이 발생할 수 있음을 이해합니다. 이 연결은 OpenAI 임베딩·Mem0용 키를 대체하지 않습니다.</label>
     <button disabled={busy} type="submit">Endpoint 검증 후 등록</button>
    </form>
    {providers.isPending?<p role="status">공급자 목록 확인 중…</p>:providers.error?<p role="alert" className="error">{providers.error.message}</p>:<><div className="table-scroll"><table className="table-stack"><caption>등록된 공급자와 실행 상태</caption><thead><tr><th scope="col">공급자</th><th scope="col">endpoint</th><th scope="col">상태</th><th scope="col">관리</th></tr></thead><tbody>{providers.data?.items.map(provider=><tr key={provider.id}><td className="cell-wide"><strong className="cell-title">{provider.name}</strong><small className="cell-source">{provider.provider} · revision {provider.revision}</small><code title={provider.id}>{provider.id}</code></td><td data-label="endpoint"><code>{provider.endpoint}</code></td><td className="nowrap" data-label="상태">{provider.state}</td><td data-label="관리"><button className="secondary" disabled={busy||provider.state==='disabled'} onClick={()=>void run(()=>api('/api/providers/'+provider.id+'/disable',{}),'공급자 사용을 중지했습니다.')} aria-label={`${provider.name} 사용 중지`}>사용 중지</button></td></tr>)}</tbody></table></div>{providers.data?.items.length===0&&<p className="empty">아직 공급자가 없습니다. 키를 연결하면 에이전트에서 모델을 선택할 수 있습니다.</p>}</>}
    <p><Link to="/agents">서브 에이전트별 하네스·모델 / 인증 설정 열기</Link> — 연결한 공급자의 실제 모델을 사용할 서브 에이전트에서 선택하세요.</p>
   </section>
  </>}
 </>;
}

export function AgentExecutionSettings(){
 const settings=useQuery(settingsQuery);
 const {run,error,notice,busy}=useSettingsMutation();
 function limitsSubmit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const data=new FormData(event.currentTarget);
  void run(()=>api('/api/settings/limits',Object.fromEntries(limitFields.map(([key])=>[key,Number(data.get(key))])),'PUT'));
 }
 return <>
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {settings.isPending?<p role="status">설정 확인 중…</p>:settings.error?<p role="alert" className="error">{settings.error.message}</p>:settings.data&&<>
   <section aria-labelledby="limits-heading" className="mac-pane"><h2 id="limits-heading">서브 에이전트 실행 한도</h2><p>이 한도는 격리된 Linux / OpenShell 서브 에이전트에 적용됩니다. 호스트 에이전트의 모델·채널·실행 설정은 각 원본 시스템에서 관리합니다.</p>
    <form key={JSON.stringify(settings.data.limits)} onSubmit={limitsSubmit} className="mac-limit-form">
     <MacGroup title="한도" footer="대기 중인 child/승인은 부모의 제품 harness 슬롯을 유지합니다. 이미 예약된 용량보다 낮출 수 없습니다.">
      {limitFields.map(([key,label,min,max])=><MacRow key={key} label={label} labelId={'limit-'+key} description={min+'–'+max}><input className="mac-field" aria-labelledby={'limit-'+key} type="number" name={key} min={min} max={max} step={1} required disabled={busy} defaultValue={settings.data!.limits[key]}/></MacRow>)}
     </MacGroup>
     <div className="mac-form-actions"><button disabled={busy} type="submit">한도 저장</button></div>
    </form>
   </section>
  </>}
 </>;
}
