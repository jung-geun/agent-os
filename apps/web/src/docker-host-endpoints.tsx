import {useId,useState} from 'react';
import {MacButton,MacPopup} from './mac-app/index.ts';
import type {FormEvent} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {DockerEndpointList,DockerEndpointSummary,DockerEndpointTestResult,type DockerEndpointKind,type DockerEndpointRef,type DockerEndpointStage,type DockerSshAuth,type DockerTlsMaterial} from '@agent-os/contracts/docker-host';
import {api} from './api.ts';
import {dockerError,useDockerQuery} from './docker-query.ts';
import {FirstContact,type SshHost} from './ssh-hosts.tsx';
import {SshKeyInstall} from './ssh-identity.tsx';

export const endpointKindLabels:Record<DockerEndpointKind,string>={local:'AgentOS 로컬',unix:'Unix 소켓',context:'Docker 컨텍스트',tcp:'TCP',ssh:'SSH'};
export function EndpointBadge({endpoint}:{endpoint:Pick<DockerEndpointRef,'kind'>}){return <span className={'docker-endpoint-badge is-'+endpoint.kind}>{endpointKindLabels[endpoint.kind]}</span>;}

type AddKind=Exclude<DockerEndpointKind,'local'>;
const endpointsKey=['docker-host','endpoints'] as const;
const stageLabels:Record<DockerEndpointStage['id'],string>={ssh:'SSH 접속',docker:'원격 Docker',api:'Engine API'};
const stateMarks:Record<DockerEndpointStage['state'],string>={ok:'성공',failed:'실패',skipped:'건너뜀'};
export type EngineHealth='running'|'stale'|'error'|'connecting';
const healthLabels:Record<EngineHealth,string>={running:'엔진 실행 중',stale:'상태 확인 필요',error:'연결 끊김',connecting:'연결 중'};

/** Each diagnostic stage in order, so a failure points at SSH, the remote Docker CLI/daemon, or the API. */
export function StageList({result}:{result:DockerEndpointTestResult}){
 if(!result.stages.length)return result.ok?<span>Docker {result.version} · API {result.apiVersion??'확인 불가'} · {result.os??'OS 확인 불가'} / {result.architecture??'아키텍처 확인 불가'}</span>:<span className="docker-endpoint-error">{result.error}</span>;
 return <ol className="docker-stages">{result.stages.map(stage=><li key={stage.id} className={'is-'+stage.state}><span className="docker-stage-mark" aria-hidden="true"/><strong>{stageLabels[stage.id]} · {stateMarks[stage.state]}</strong><span>{stage.detail}</span></li>)}</ol>;
}
export function HealthDot({health}:{health:EngineHealth}){return <span className={'docker-health is-'+health}><span className="docker-health-dot" aria-hidden="true"/>{healthLabels[health]}</span>;}

function useEndpointChange(onChanged:(list:DockerEndpointList)=>Promise<void>){
 return useMutation({mutationKey:['docker-endpoint-change'],retry:false,mutationFn:async(endpointId:string)=>DockerEndpointList.parse(await api('/api/docker/host/endpoints/'+endpointId+'/select',{})),onSuccess:result=>onChanged(result)});
}
function useApplyList(onChanged:()=>Promise<void>){
 const client=useQueryClient();
 return async(result:DockerEndpointList)=>{await client.cancelQueries({queryKey:endpointsKey,exact:true});client.setQueryData(endpointsKey,result);await onChanged();};
}

/** Docker Desktop-style engine switcher: current engine, live health, quick switch and a shortcut to connection management. */
export function EngineBar({visible,busy,health,current,onChanged,onManage}:{visible:boolean;busy:boolean;health:EngineHealth;current:DockerEndpointRef|null;onChanged:()=>Promise<void>;onManage:()=>void}){
 const list=useDockerQuery<DockerEndpointList>(endpointsKey,'/api/docker/host/endpoints',visible,false,DockerEndpointList);
 const select=useEndpointChange(useApplyList(onChanged)),id=useId();
 const selectedId=list.data?.selectedId??current?.id??'local';
 return <div className="docker-engine-bar">
  <label htmlFor={id} className="docker-engine-picker"><span>엔진</span><MacPopup id={id} value={selectedId} disabled={!list.data||busy||select.isPending} onChange={value=>select.mutate(value)} options={(list.data?.endpoints??(current?[{...current,target:''}]:[])).map(endpoint=>({value:endpoint.id,label:endpoint.name+' · '+endpointKindLabels[endpoint.kind]}))}/></label>
  <HealthDot health={select.isPending?'connecting':health}/>
  {select.error&&<span className="docker-endpoint-error" role="alert">{dockerError(select.error)} 선택을 변경하지 않았습니다.</span>}
  <MacButton role="secondary" small onClick={onManage}>엔진 연결 관리</MacButton>
 </div>;
}
type Material={source:'path'|'pem';value:string};
const emptyMaterial=():Material=>({source:'path',value:''});
const materialInput=(material:Material):DockerTlsMaterial=>material.source==='pem'?{source:'pem',pem:material.value}:{source:'path',path:material.value.trim()};
const materialLabels={ca:'CA 인증서',cert:'클라이언트 인증서',key:'클라이언트 개인 키'} as const;

function MaterialField({name,material,disabled,form,onChange}:{name:keyof typeof materialLabels;material:Material;disabled:boolean;form:string;onChange:(value:Material)=>void}){
 const id=useId();
 return <fieldset className="docker-endpoint-material"><legend>{materialLabels[name]}</legend>
  <label htmlFor={id+'-source'}>제공 방식<select id={id+'-source'} value={material.source} disabled={disabled} onChange={event=>onChange({source:event.target.value as Material['source'],value:''})}><option value="path">호스트의 파일 경로</option><option value="pem">PEM 파일 업로드</option></select></label>
  {material.source==='path'?<label htmlFor={id+'-value'}>절대 경로<input id={id+'-value'} form={form} value={material.value} disabled={disabled} autoComplete="off" spellCheck={false} placeholder={'/Users/me/.docker/remote/'+(name==='ca'?'ca':name)+'.pem'} onChange={event=>onChange({...material,value:event.target.value})}/></label>
  // PEM content is read into memory only; it is never rendered back, just its size, and is dropped when sent.
  :<div className="docker-endpoint-pem"><label htmlFor={id+'-value'}>PEM 파일<input id={id+'-value'} type="file" accept=".pem,.crt,.cer,.key" disabled={disabled} onChange={event=>{const file=event.target.files?.[0];event.target.value='';if(file)void file.text().then(value=>onChange({source:'pem',value}));}}/></label><span className="docker-help">{material.value?`PEM 입력됨 · ${new Blob([material.value]).size}바이트 · 내용은 표시하지 않음`:'선택한 파일 없음'}</span>{material.value&&<MacButton role="secondary" disabled={disabled} onClick={()=>onChange({source:'pem',value:''})}>지우기</MacButton>}</div>}
 </fieldset>;
}

interface SshOverview {hosts:SshHost[];config:{aliases:{alias:string;registered:boolean}[]}}
function EndpointManager({list,busy,onChanged,onRegistered}:{list:DockerEndpointList;busy:boolean;onChanged:(list:DockerEndpointList)=>Promise<void>;onRegistered:()=>Promise<unknown>}){
 const id=useId(),formId=id+'-form';
 const [sshMode,setSshMode]=useState<'server'|'legacy'>('server'),[sshHostId,setSshHostId]=useState(''),[auth,setAuth]=useState<DockerSshAuth>('agentos-key'),[registering,setRegistering]=useState(false);
 const [kind,setKind]=useState<AddKind>('ssh'),[name,setName]=useState(''),[socketPath,setSocketPath]=useState(''),[context,setContext]=useState(''),[host,setHost]=useState(''),[port,setPort]=useState(''),[user,setUser]=useState('');
 const [tls,setTls]=useState(true),[plaintextApproved,setPlaintextApproved]=useState(false),[ca,setCa]=useState(emptyMaterial),[cert,setCert]=useState(emptyMaterial),[key,setKey]=useState(emptyMaterial);
 const [tests,setTests]=useState<Record<string,DockerEndpointTestResult>>({}),[notice,setNotice]=useState(''),[error,setError]=useState('');
 // Secret inputs are dropped from component state as soon as a request is sent.
 const clearSecrets=()=>{setCa(emptyMaterial());setCert(emptyMaterial());setKey(emptyMaterial());};
 const add=useMutation({mutationKey:['docker-endpoint-change'],retry:false,mutationFn:async(body:unknown)=>DockerEndpointSummary.parse(await api('/api/docker/host/endpoints',body)),
  onMutate:()=>{setError('');setNotice('');clearSecrets();},
  onSuccess:result=>{setNotice(`${result.name} 엔진을 등록했습니다. 연결을 단계별로 시험합니다.`);setName('');setSocketPath('');setContext('');setHost('');setPort('');setUser('');setPlaintextApproved(false);setSshHostId('');test.mutate(result.id);return onRegistered();},
  onError:value=>setError(dockerError(value))});
 const test=useMutation({retry:false,mutationFn:async(endpointId:string)=>DockerEndpointTestResult.parse(await api('/api/docker/host/endpoints/'+endpointId+'/test',{})),onMutate:()=>setError(''),onSuccess:result=>setTests(current=>({...current,[result.id]:result})),onError:value=>setError(dockerError(value))});
 const remove=useMutation({mutationKey:['docker-endpoint-change'],retry:false,mutationFn:async(endpointId:string)=>DockerEndpointList.parse(await api('/api/docker/host/endpoints/'+endpointId,undefined,'DELETE')),onMutate:()=>{setError('');setNotice('');},onSuccess:result=>{setNotice('엔진 등록을 삭제했습니다. 해당 엔진의 컨테이너와 데이터는 변경하지 않았습니다.');return onChanged(result);},onError:value=>setError(dockerError(value))});
 const select=useEndpointChange(onChanged);
 const ssh=useQuery({queryKey:['ssh-hosts'],queryFn:()=>api<SshOverview>('/api/ssh/hosts'),enabled:kind==='ssh'&&sshMode==='server',retry:false,refetchOnWindowFocus:false});
 const sshHost=ssh.data?.hosts.find(item=>item.id===sshHostId);
 const chooseHost=(value:string)=>{setSshHostId(value);const chosen=ssh.data?.hosts.find(item=>item.id===value);if(chosen&&!name){const suggested=chosen.alias.replace(/[^a-zA-Z0-9_.-]/g,'-').replace(/^[^a-zA-Z0-9]+/,'').slice(0,64);setName(suggested&&suggested!=='local'?suggested:'ssh-'+chosen.id.slice(0,8));}};
 const pending=busy||add.isPending||remove.isPending||select.isPending;
 function submit(event:FormEvent){
  event.preventDefault();if(pending)return;const portNumber=port.trim()?Number(port):null;
  const body=kind==='unix'?{kind,name,socketPath:socketPath.trim()}:kind==='context'?{kind,name,context:context.trim()}
   :kind==='tcp'?{kind,name,host:host.trim(),port:portNumber,tls:tls?{ca:materialInput(ca),cert:materialInput(cert),key:materialInput(key)}:null,allowPlaintextLoopback:!tls&&plaintextApproved}
   :sshMode==='server'?{kind,name,sshHostId,auth}
   :{kind,name,host:host.trim(),port:portNumber,user:user.trim()||null};
  if(kind==='ssh'&&sshMode==='server'&&!sshHostId){setError('연결할 SSH 서버를 선택하거나 새로 등록하세요.');return;}
  add.mutate(body);
 }
 return <div className="docker-endpoint-manager">
  <h3>등록된 엔진</h3>
  <div className="docker-table-scroll" tabIndex={0} role="region" aria-label="등록된 Docker 엔진"><table className="docker-host-table docker-endpoint-table"><thead><tr><th scope="col">이름 / 종류</th><th scope="col">연결 대상</th><th scope="col">연결 시험</th><th scope="col">작업</th></tr></thead><tbody>
   {list.endpoints.map(endpoint=>{const result=tests[endpoint.id];return <tr key={endpoint.id} data-selected={endpoint.selected}><td><strong>{endpoint.name}</strong> <EndpointBadge endpoint={endpoint}/>{endpoint.selected&&<span className="docker-cell-secondary">현재 선택됨</span>}</td><td><code>{endpoint.target}</code>{endpoint.kind==='tcp'&&<span className="docker-cell-secondary">{endpoint.tls?'상호 TLS · 키 자료는 표시하지 않음':'루프백 평문 · 명시 승인됨'}</span>}{endpoint.kind==='ssh'&&<span className="docker-cell-secondary">{endpoint.sshHostId?'고정 호스트 키 · '+(endpoint.auth==='agentos-key'?'AgentOS 키':'호스트 사용자 키'):'호스트 사용자 SSH 설정·known_hosts'}</span>}</td>
    <td>{result?<><StageList result={result}/><span className="docker-cell-secondary">{new Date(result.testedAt).toLocaleTimeString('ko-KR')} 시험</span></>:<span className="docker-cell-secondary">아직 시험하지 않음</span>}</td>
    <td><div className="docker-actions">{!endpoint.selected&&<MacButton role="secondary" disabled={pending} onClick={()=>select.mutate(endpoint.id)} aria-label={`${endpoint.name} 엔진 사용`}>사용</MacButton>}<MacButton role="secondary" disabled={test.isPending} onClick={()=>test.mutate(endpoint.id)}>{test.isPending&&test.variables===endpoint.id?'시험 중…':'연결 시험'}</MacButton>{!endpoint.isDefault&&<MacButton role="destructive" disabled={pending} onClick={()=>{if(window.confirm(`${endpoint.name} 엔진 등록을 삭제합니다. 저장된 TLS 자료도 함께 삭제되며, 원격 엔진의 컨테이너와 데이터는 변경하지 않습니다.`))remove.mutate(endpoint.id);}}>등록 삭제</MacButton>}</div></td></tr>;})}
  </tbody></table></div>
  {notice&&<p className="docker-notice is-information" role="status">{notice}</p>}{error&&<p className="docker-notice is-error" role="alert">{error}</p>}{select.error&&<p className="docker-notice is-error" role="alert">{dockerError(select.error)} 선택을 변경하지 않았습니다.</p>}
  {/* FirstContact below is its own <form>; forms cannot nest, so this form stays empty and its controls join it with the form attribute. */}
  <section className="docker-endpoint-form" aria-labelledby={id+'-title'}>
   <form id={formId} onSubmit={submit} hidden/>
   <h3 id={id+'-title'}>외부 엔진 추가</h3>
   <p className="docker-help">외부 엔진은 이 호스트 콘솔의 조회·수명 주기 작업·정리에만 쓰입니다. AgentOS 격리 컨테이너, 에이전트 컴퓨터와 화면 기능은 항상 로컬 엔진을 사용합니다.</p>
   <div className="docker-endpoint-fields">
    <label>이름<input form={formId} value={name} onChange={event=>setName(event.target.value)} disabled={pending} required pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]{0,63}" autoComplete="off" spellCheck={false} placeholder="build-server"/></label>
    <label>연결 종류<select value={kind} disabled={pending} onChange={event=>setKind(event.target.value as AddKind)}><option value="ssh">SSH (ssh://사용자@호스트)</option><option value="tcp">TCP + 상호 TLS</option><option value="unix">로컬 Unix 소켓 경로</option><option value="context">Docker 컨텍스트 이름</option></select></label>
    {kind==='unix'&&<label>소켓 절대 경로<input form={formId} value={socketPath} onChange={event=>setSocketPath(event.target.value)} disabled={pending} required autoComplete="off" spellCheck={false} placeholder="/Users/me/.colima/other/docker.sock"/></label>}
    {kind==='context'&&<label>컨텍스트 이름<input form={formId} value={context} onChange={event=>setContext(event.target.value)} disabled={pending} required autoComplete="off" spellCheck={false} placeholder="colima-build"/></label>}
    {(kind==='tcp'||kind==='ssh'&&sshMode==='legacy')&&<label>호스트<input form={formId} value={host} onChange={event=>setHost(event.target.value)} disabled={pending} required autoComplete="off" spellCheck={false} placeholder={kind==='ssh'?'build.example.internal':'10.0.0.5'}/></label>}
    {(kind==='tcp'||kind==='ssh'&&sshMode==='legacy')&&<label>포트{kind==='ssh'?' (선택)':''}<input form={formId} value={port} onChange={event=>setPort(event.target.value.replace(/\D/g,''))} disabled={pending} required={kind==='tcp'} inputMode="numeric" autoComplete="off" placeholder={kind==='ssh'?'22':'2376'}/></label>}
    {kind==='ssh'&&sshMode==='legacy'&&<label>사용자 (선택)<input form={formId} value={user} onChange={event=>setUser(event.target.value)} disabled={pending} autoComplete="off" spellCheck={false} placeholder="SSH 설정의 기본 사용자"/></label>}
   </div>
   {kind==='unix'&&<p className="docker-help">실제 경로가 호스트 사용자 소유의 Unix 소켓이어야 합니다. 연결할 때마다 다시 확인합니다.</p>}
   {kind==='context'&&<p className="docker-help">Unix 소켓을 가리키는 로컬 컨텍스트만 허용합니다. 원격 컨텍스트는 SSH 또는 TCP로 등록하세요.</p>}
   {kind==='ssh'&&<fieldset className="docker-ssh-mode" disabled={pending}><legend>SSH 연결 방식</legend>
    <label className="docker-endpoint-check"><input type="radio" name={id+'-ssh-mode'} checked={sshMode==='server'} onChange={()=>setSshMode('server')}/>등록된 SSH 서버 (권장 · 호스트 키 지문 고정 · AgentOS 키 사용 가능)</label>
    <label className="docker-endpoint-check"><input type="radio" name={id+'-ssh-mode'} checked={sshMode==='legacy'} onChange={()=>setSshMode('legacy')}/>호스트 사용자의 ~/.ssh 설정과 known_hosts 그대로 사용</label>
   </fieldset>}
   {kind==='ssh'&&sshMode==='server'&&<div className="docker-ssh-server">
    {ssh.error?<p className="docker-notice is-error" role="alert">SSH 서버 목록을 읽지 못했습니다. {dockerError(ssh.error)}</p>:!ssh.data?<p className="docker-help" role="status">SSH 서버 목록을 확인하는 중…</p>:<>
     <div className="docker-endpoint-fields">
      <label>SSH 서버<select value={sshHostId} disabled={pending} onChange={event=>chooseHost(event.target.value)}><option value="">{ssh.data.hosts.length?'선택하세요':'등록된 서버 없음 · 아래에서 등록'}</option>{ssh.data.hosts.map(item=><option key={item.id} value={item.id}>{item.label} · {item.user}@{item.host}:{item.port}</option>)}</select></label>
      <label>인증 키<select value={auth} disabled={pending} onChange={event=>setAuth(event.target.value as DockerSshAuth)}><option value="agentos-key">AgentOS SSH 키 (권장)</option><option value="host-user">호스트 사용자의 ssh-agent·키</option></select></label>
     </div>
     {sshHost&&<p className="docker-help">고정 호스트 키 {sshHost.hostKey.type} <code>{sshHost.hostKey.fingerprint}</code> · 이 키와 다르면 접속을 거부합니다.</p>}
     {sshHost&&auth==='agentos-key'&&<SshKeyInstall key={sshHost.id} host={sshHost}/>}
     <button type="button" className="docker-link-button" aria-expanded={registering} onClick={()=>setRegistering(value=>!value)}>{registering?'새 SSH 서버 등록 닫기':'새 SSH 서버 등록…'}</button>
     {registering&&<FirstContact choices={ssh.data.config.aliases} onDone={async alias=>{const fresh=await ssh.refetch();const created=fresh.data?.hosts.find(item=>item.alias===alias);if(created)chooseHost(created.id);setRegistering(false);}}/>}
    </>}
   </div>}
   {kind==='ssh'&&<p className="docker-help">원격에서 <code>docker system dial-stdio</code>를 실행합니다. 원격 사용자는 Docker 소켓 권한(docker 그룹 등)이 있어야 합니다. 비밀번호·패스프레이즈 입력, 에이전트·포트·X11 전달은 사용하지 않으며, 처음 보는 호스트 키는 자동으로 수락하지 않습니다.</p>}
   {kind==='tcp'&&<>
    <label className="docker-endpoint-check"><input type="checkbox" checked={tls} disabled={pending} onChange={event=>{setTls(event.target.checked);setPlaintextApproved(false);}}/>상호 TLS 사용 (CA로 서버 인증서를 검증하고 클라이언트 인증서를 제시)</label>
    {tls?<div className="docker-endpoint-materials"><MaterialField name="ca" material={ca} disabled={pending} form={formId} onChange={setCa}/><MaterialField name="cert" material={cert} disabled={pending} form={formId} onChange={setCert}/><MaterialField name="key" material={key} disabled={pending} form={formId} onChange={setKey}/><p className="docker-help">TLS 자료는 소유자 전용 비공개 저장소에만 보관하며 어떤 화면이나 API 응답에도 다시 표시하지 않습니다. 개인 키 파일은 그룹·다른 사용자 접근 권한이 없어야 합니다.</p></div>
    :<div className="docker-notice"><strong>평문 TCP는 위험합니다.</strong><p>Docker API 평문 연결은 엔진 전체 제어권을 노출합니다. 127.x 또는 ::1 루프백 주소에서만 허용하며 명시 승인이 필요합니다.</p><label className="docker-endpoint-check"><input type="checkbox" checked={plaintextApproved} disabled={pending} onChange={event=>setPlaintextApproved(event.target.checked)}/>루프백 평문 연결을 명시적으로 승인합니다</label></div>}
   </>}
   <div className="docker-actions"><MacButton role="primary" type="submit" form={formId} disabled={pending||!name||kind==='tcp'&&!tls&&!plaintextApproved||kind==='ssh'&&sshMode==='server'&&!sshHostId}>{add.isPending?'등록 확인 중…':'엔진 등록 후 연결 시험'}</MacButton></div>
  </section>
 </div>;
}

export function DockerEndpointSettings({visible,busy,onChanged}:{visible:boolean;busy:boolean;onChanged:()=>Promise<void>}){
 const list=useDockerQuery<DockerEndpointList>(endpointsKey,'/api/docker/host/endpoints',visible,false,DockerEndpointList),apply=useApplyList(onChanged);
 return <section className="docker-endpoint-settings" aria-label="Docker 엔진 연결">
  <p className="docker-help">이 콘솔이 조회·관리할 Docker 엔진을 고릅니다. 로컬 엔진 외에 Unix 소켓, Docker 컨텍스트, 상호 TLS TCP, SSH로 외부 서버의 엔진에 연결할 수 있습니다.</p>
  {list.error?<p className="docker-notice is-error" role="alert">엔진 목록을 읽지 못했습니다. {dockerError(list.error)}</p>:list.data?<EndpointManager list={list.data} busy={!visible||busy} onChanged={apply} onRegistered={()=>list.refetch()}/>:<p className="docker-help" role="status">등록된 엔진을 확인하는 중입니다.</p>}
 </section>;
}
