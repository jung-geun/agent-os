import {useEffect,useId,useRef,useState,type FormEvent,type KeyboardEvent,type ReactNode} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {SecretInput,SecretStatus} from './secret-input.tsx';
import './remote-vm.css';
import {MacSegmented} from './mac-app/index.ts';
import {OpenStackTopology} from './openstack-topology.tsx';
import {errorText,when,monthDayTime} from './format.ts';

/*
 * 설정 → 원격 VM (apps/control/src/remote-vm*.ts): cloud accounts (AWS / GCP / OpenStack) → 연결 테스트 → VM 목록 → 만들기 마법사 → 연결.
 * Secrets are entered once (value or SecretRef) and only ever shown as 설정됨/없음. "연결" registers the VM as an AgentOS SSH host; the host
 * key is pinned from the cloud console when cloud-init printed it, otherwise the owner confirms the fingerprint shown here.
 */
type Provider='aws'|'gcp'|'openstack';
interface SecretState {set:boolean;ref:string|null}
interface AgentManage {enabled:boolean;maxVms:number;allowedSizes:string[];autoDeleteHours:number|null;allowFloatingIp?:boolean}
interface Credential {id:string;name:string;user:string;project:string;createdAt:string;expiresAt:string;state:'ok'|'soon'|'expired';leftovers:{name:string;expiresAt:string}[]}
interface Account {credential?:Credential|null;id:string;provider:Provider;label:string;createdAt:string;updatedAt:string;settings:Record<string,string>;secrets:Record<string,SecretState>;maxCreated:number;created:number;lastTest:{ok:boolean;at:string;detail:string}|null;agentManage?:AgentManage;agentCreated?:number}
interface Accounts {accounts:Account[];providers:{id:Provider;label:string}[];defaultMaxCreated:number;billingWarning:string}
interface Vm {id:string;name:string;state:string;rawState:string;publicIp:string|null;privateIp:string|null;size:string;location:string;image:string;launchedAt:string|null;managed:boolean;createdBy?:'owner'|'agent'|null;autoDeleteAt?:string|null;connected:{sshHostId:string;alias:string}|null;loginUser:string|null}
interface VmList {vms:Vm[];created:number;maxCreated:number}
interface Options {images:{id:string;name:string;description:string;defaultUser:string}[];sizes:{id:string;description:string}[];networks:{id:string;name:string}[];defaultDiskGb:number;notes:string[];billingWarning:string;loginUserNote:string}
type ConnectResult={state:'connected';host:{id:string;alias:string;fingerprint:string};pinnedFrom:'console'|'owner';user:string;address:string}|{state:'needs_confirmation';reason:string;user:string;address:string;keys:{type:string;fingerprint:string}[]};

const providerLabels:Record<Provider,string>={aws:'AWS EC2',gcp:'Google Cloud',openstack:'OpenStack'};
const secretLabels:Record<string,string>={accessKeyId:'액세스 키 ID',secretAccessKey:'비밀 액세스 키',sessionToken:'세션 토큰',serviceAccountKey:'서비스 계정 JSON 키',password:'비밀번호',applicationCredentialSecret:'애플리케이션 자격 증명 비밀값'};
const settingLabels:Record<string,string>={region:'리전',zone:'zone',project:'프로젝트',clientEmail:'서비스 계정',authUrl:'인증 URL',method:'인증 방식',username:'사용자',userDomainName:'사용자 도메인',userDomainId:'사용자 도메인 ID',projectName:'프로젝트',projectId:'프로젝트 ID',projectDomainName:'프로젝트 도메인',projectDomainId:'프로젝트 도메인 ID',applicationCredentialId:'애플리케이션 자격 증명 ID'};
const stateLabels:Record<string,string>={pending:'준비 중',running:'실행 중',stopping:'정지 중',stopped:'정지됨',rebooting:'재부팅 중',terminated:'삭제됨',error:'오류',unknown:'알 수 없음'};
const accountsKey=['remote-vm-accounts'];
export const remoteVmAccountsQuery=queryOptions({queryKey:accountsKey,queryFn:()=>api<Accounts>('/api/remote-vm/accounts'),retry:false,refetchOnWindowFocus:false});
const vmPath=(account:string,vm:string)=>'/api/remote-vm/accounts/'+account+'/vms/'+encodeURIComponent(vm);
const agentDefaults:AgentManage={enabled:false,maxVms:3,allowedSizes:[],autoDeleteHours:null,allowFloatingIp:true};
const aliasFor=(name:string)=>name.toLowerCase().replace(/[^a-z0-9_.-]+/g,'-').replace(/^[^a-z0-9]+/,'').slice(0,63)||'vm';

/** Runs one request at a time with busy/error state. */
function useAction(){
 const [busy,setBusy]=useState(false),[error,setError]=useState('');const lock=useRef(false);
 async function run<T>(work:()=>Promise<T>):Promise<T|undefined>{if(lock.current)return undefined;lock.current=true;setBusy(true);setError('');try{return await work();}catch(reason){setError(errorText(reason));return undefined;}finally{lock.current=false;setBusy(false);}}
 return {busy,error,setError,run};
}
function Field({label,children,hint}:{label:string;children:ReactNode;hint?:string}){return <label className="rvm-field"><span>{label}</span>{children}{hint&&<small className="muted">{hint}</small>}</label>;}

/* ---------- OpenStack 일회용 코드(OTP)와 애플리케이션 자격 증명 ---------- */
const codeOf=(reason:unknown)=>reason instanceof ApiError?reason.code:'';
const validCode=(value:string)=>/^\d{6,8}$/.test(value.replaceAll(/\s/g,''));
function CodeField({value,onChange,required,hint}:{value:string;onChange:(value:string)=>void;required?:boolean;hint?:string}){
 return <Field label={'일회용 코드 (OTP)'+(required?'':' (선택)')} hint={hint??'인증 앱에 지금 보이는 숫자입니다. 로그인에 한 번 쓰고 저장하지 않습니다.'}><input value={value} required={required} inputMode="numeric" autoComplete="one-time-code" maxLength={12} spellCheck={false} placeholder="123456" onChange={event=>onChange(event.target.value)}/></Field>;
}
function DaysField({value,onChange}:{value:string;onChange:(value:string)=>void}){
 return <Field label="자격 증명 유효 기간 (일)" hint="1~365일. 만료되면 새 코드로 갱신해야 합니다."><input type="number" min={1} max={365} required value={value} onChange={event=>onChange(event.target.value)}/></Field>;
}
/** First switch from a stored password, or renewal. Submitting is the owner's explicit consent to make the credential. */
function CredentialForm({account,onDone,onClose}:{account:Account;onDone:()=>void;onClose:()=>void}){
 const action=useAction(),id=useId(),renew=!!account.credential,[password,setPassword]=useState(''),[code,setCode]=useState(''),[days,setDays]=useState('30'),[needCode,setNeedCode]=useState(false);
 async function submit(event:FormEvent){
  event.preventDefault();
  const done=await action.run(async()=>{
   try{return await api<Account>('/api/remote-vm/accounts/'+account.id+'/credential',{...password?{password}:{},...code.trim()?{passcode:code}:{},days:Number(days)});}
   catch(reason){if(codeOf(reason)==='remote_vm_otp_required')setNeedCode(true);setCode('');throw reason;}
  });
  if(done){setPassword('');setCode('');onDone();}
 }
 return <form className="rvm-form rvm-sub" onSubmit={submit} autoComplete="off">
  <p className="muted">비밀번호와 코드로 한 번 로그인해 이 프로젝트에서만 쓰는 제한된 애플리케이션 자격 증명을 만들고 그것만 저장합니다.{renew?' 새것을 저장한 뒤 이전 자격 증명은 클라우드에서 지웁니다.':' 지금 저장된 비밀번호는 지웁니다.'}</p>
  <div className="rvm-field"><span>비밀번호</span><SecretInput id={id+'p'} label="비밀번호" value={password} required={renew} placeholder={renew?undefined:'비워 두면 저장된 비밀번호를 씁니다'} onChange={setPassword}/></div>
  <CodeField value={code} onChange={setCode} required={needCode}/>
  <DaysField value={days} onChange={setDays}/>
  <div className="rvm-actions"><button type="submit" disabled={action.busy||!!code.trim()&&!validCode(code)}>{action.busy?'만드는 중…':renew?'새 자격 증명으로 갱신':'자격 증명 만들고 바꾸기'}</button><button type="button" className="secondary" disabled={action.busy} onClick={onClose}>취소</button></div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </form>;
}
function CredentialStatus({item}:{item:Credential}){
 const until=when(item.expiresAt);
 return <>
  <p className="muted rvm-wrap">AgentOS가 만든 자격 증명 {item.name} · 사용자 {item.user} · 프로젝트 {item.project} · 만료 {until}</p>
  {item.state!=='ok'&&<p className={item.state==='expired'?'error':'rvm-warning'} role="alert">{item.state==='expired'?'자격 증명이 만료됐습니다. 갱신할 때까지 이 계정의 VM을 보거나 바꿀 수 없습니다.':'자격 증명이 곧 만료됩니다 ('+until+'). 미리 갱신하세요.'}</p>}
  {item.leftovers.length>0&&<p className="muted rvm-wrap">클라우드에서 아직 지우지 못한 이전 자격 증명: {item.leftovers.map(old=>old.name).join(', ')}. 다음 갱신이나 계정 제거 때 다시 지웁니다.</p>}
 </>;
}

/* ---------- 계정 추가 (프로바이더 탭) ---------- */
function AddAccount({onAdded,defaultMax}:{onAdded:(id:string)=>void;defaultMax:number}){
 const [provider,setProvider]=useState<Provider>('aws'),tabs:Provider[]=['aws','gcp','openstack'],baseId=useId();
 const [values,setValues]=useState<Record<string,string>>({}),[method,setMethod]=useState<'password'|'application_credential'>('password');
 const [needCode,setNeedCode]=useState(false),withCode=provider==='openstack'&&method==='password'&&(needCode||!!values.passcode?.trim());
 const action=useAction(),fileRef=useRef<HTMLInputElement>(null);
 const set=(key:string)=>(value:string)=>setValues(current=>({...current,[key]:value}));
 const text=(key:string,label:string,options:{placeholder?:string;required?:boolean;hint?:string}={})=><Field label={label} hint={options.hint}><input value={values[key]??''} required={options.required} placeholder={options.placeholder} autoComplete="off" spellCheck={false} onChange={event=>set(key)(event.target.value)}/></Field>;
 const secret=(key:string,options:{required?:boolean;placeholder?:string}={})=><div className="rvm-field"><span>{secretLabels[key]}</span><SecretInput id={baseId+key} label={secretLabels[key]!} value={values[key]??''} required={options.required} placeholder={options.placeholder} onChange={set(key)}/></div>;
 function keys(event:KeyboardEvent){const index=tabs.indexOf(provider);if(event.key==='ArrowRight'||event.key==='ArrowLeft'){event.preventDefault();setProvider(tabs[(index+(event.key==='ArrowRight'?1:tabs.length-1))%tabs.length]!);}}
 async function submit(event:FormEvent){
  event.preventDefault();
  const pick=(names:string[])=>Object.fromEntries(names.filter(name=>values[name]?.trim()).map(name=>[name,values[name]!.trim()]));
  const max=Number(values.maxCreated||defaultMax);
  const body=provider==='aws'?{provider,...pick(['label','region','accessKeyId','secretAccessKey','sessionToken'])}
   :provider==='gcp'?{provider,...pick(['label','project','zone','serviceAccountKey'])}
   :{provider,method,...pick(['label','authUrl','region',...method==='password'?['username','userDomainName','userDomainId','password','passcode','projectName','projectId','projectDomainName','projectDomainId']:['applicationCredentialId','applicationCredentialSecret']])};
  const added=await action.run(async()=>{
   try{return await api<Account>('/api/remote-vm/accounts',{...body,...withCode?{credentialDays:Number(values.days||30)}:{},maxCreated:max});}
   catch(reason){if(codeOf(reason)==='remote_vm_otp_required')setNeedCode(true);set('passcode')('');throw reason;}
  });
  if(added){setValues({});setNeedCode(false);onAdded(added.id);}
 }
 async function readKey(file:File|undefined){if(!file)return;if(file.size>32_000){action.setError('JSON 키 파일이 너무 큽니다.');return;}set('serviceAccountKey')((await file.text()).trim());if(fileRef.current)fileRef.current.value='';}
 return <section className="rvm-card" aria-labelledby={baseId+'h'}>
  <h3 id={baseId+'h'}>클라우드 계정 추가</h3>
  <div className="rvm-tabs" role="tablist" aria-label="클라우드 종류" onKeyDown={keys}>{tabs.map(item=><button key={item} type="button" role="tab" id={baseId+item} aria-selected={provider===item} aria-controls={baseId+'panel'} tabIndex={provider===item?0:-1} onClick={()=>{setProvider(item);action.setError('');}}>{providerLabels[item]}</button>)}</div>
  <form id={baseId+'panel'} role="tabpanel" aria-labelledby={baseId+provider} className="rvm-form" onSubmit={submit} autoComplete="off">
   {text('label','계정 이름',{required:true,placeholder:provider==='aws'?'aws-seoul':provider==='gcp'?'gcp-lab':'openstack-lab'})}
   {provider==='aws'&&<>
    {text('region','리전',{required:true,placeholder:'ap-northeast-2'})}
    {secret('accessKeyId',{required:true,placeholder:'AKIA…'})}{secret('secretAccessKey',{required:true})}{secret('sessionToken')}
    <p className="muted">IAM 사용자에게 EC2 인스턴스·보안 그룹·키 페어·이미지 조회와 콘솔 출력 권한만 주세요. 세션 토큰은 임시 자격 증명일 때만 넣습니다.</p>
   </>}
   {provider==='gcp'&&<>
    {text('zone','zone',{required:true,placeholder:'asia-northeast3-a'})}
    {text('project','프로젝트 ID (선택)',{placeholder:'키의 project_id를 씁니다'})}
    {secret('serviceAccountKey',{required:true,placeholder:'JSON 키 전체를 붙여 넣거나 파일을 고르세요'})}
    <div className="rvm-actions"><input ref={fileRef} type="file" accept="application/json,.json" aria-label="서비스 계정 JSON 키 파일" onChange={event=>void readKey(event.target.files?.[0])}/>{values.serviceAccountKey?.startsWith('{')&&<span className="muted">JSON 키를 넣었습니다 (화면에 표시하지 않음)</span>}</div>
    <p className="muted">서비스 계정에 Compute 인스턴스 관리자(compute.instanceAdmin.v1)와 방화벽 생성 권한이 필요합니다.</p>
   </>}
   {provider==='openstack'&&<>
    {text('authUrl','Keystone 인증 URL',{required:true,placeholder:'https://keystone.example.com:5000/v3',hint:'https:// 주소만 허용합니다.'})}
    {text('region','리전 (선택)',{placeholder:'RegionOne'})}
    <fieldset className="rvm-inline"><legend>인증 방식</legend>
     <label><input type="radio" name={baseId+'method'} checked={method==='password'} onChange={()=>setMethod('password')}/>비밀번호</label>
     <label><input type="radio" name={baseId+'method'} checked={method==='application_credential'} onChange={()=>setMethod('application_credential')}/>애플리케이션 자격 증명</label>
    </fieldset>
    {method==='password'?<>{text('username','사용자 이름',{required:true})}{text('userDomainName','사용자 도메인',{placeholder:'Default'})}{secret('password',{required:true})}{text('projectName','프로젝트 이름',{placeholder:'또는 아래 프로젝트 ID'})}{text('projectId','프로젝트 ID (선택)')}{text('projectDomainName','프로젝트 도메인',{placeholder:'Default'})}
      <details><summary>도메인을 ID로 지정</summary>{text('userDomainId','사용자 도메인 ID',{hint:'ID를 넣으면 이름 대신 씁니다.'})}{text('projectDomainId','프로젝트 도메인 ID')}</details>
      <CodeField value={values.passcode??''} onChange={set('passcode')} required={needCode} hint="OTP(다중 인증)를 켠 계정만 넣으세요. 로그인에 한 번 쓰고 저장하지 않습니다."/>
      {withCode&&<><DaysField value={values.days??'30'} onChange={set('days')}/><p className="muted">저장하면 비밀번호와 코드로 한 번 로그인해 이 프로젝트에서만 쓰는 제한된 애플리케이션 자격 증명을 만들고 그것만 저장합니다. 비밀번호와 코드는 저장하지 않습니다.</p></>}</>
     :<>{text('applicationCredentialId','애플리케이션 자격 증명 ID',{required:true})}{secret('applicationCredentialSecret',{required:true})}</>}
   </>}
   <Field label="AgentOS가 만들 수 있는 VM 수 상한" hint="이 계정에서 AgentOS가 만든 VM만 셉니다. 기존 VM은 세지 않습니다."><input type="number" min={1} max={50} value={values.maxCreated??String(defaultMax)} onChange={event=>set('maxCreated')(event.target.value)}/></Field>
   <div className="rvm-actions"><button type="submit" disabled={action.busy||!!values.passcode?.trim()&&!validCode(values.passcode)}>{action.busy?'저장 중…':withCode?'자격 증명 만들고 저장':'계정 저장'}</button></div>
   {action.error&&<p className="error" role="alert">{action.error}</p>}
   <p className="muted">비밀값은 AgentOS 비공개 저장소(0600)에만 저장하고 화면·로그·감사 기록에는 “설정됨”만 남깁니다. 참조(env·file·keychain·1Password)로 넣으면 참조만 저장합니다.</p>
  </form>
 </section>;
}

/* ---------- 계정 카드 ---------- */
function AccountCard({account,selected,onSelect,onChanged,onRemoved}:{account:Account;selected:boolean;onSelect:()=>void;onChanged:()=>void;onRemoved:(note:string)=>void}){
 const action=useAction(),[test,setTest]=useState<{ok:boolean;detail:string;ms:number}|null>(null),[removing,setRemoving]=useState(false),[confirm,setConfirm]=useState(''),[editing,setEditing]=useState(false);
 const [issuing,setIssuing]=useState(false),[password,setPassword]=useState(''),[code,setCode]=useState(''),id=useId();
 const canIssue=account.provider==='openstack'&&(!!account.credential||account.settings.method==='password');
 const result=test??account.lastTest;
 return <article className={'rvm-card rvm-account'+(selected?' selected':'')}>
  <header className="rvm-head"><div><h3>{account.label} <span className="rvm-badge">{providerLabels[account.provider]}</span></h3>
   <p className="muted rvm-wrap">{Object.entries(account.settings).filter(([key])=>key!=='method').map(([key,value])=>settingLabels[key]+' '+value).join(' · ')}</p></div></header>
  <p className="rvm-wrap">{Object.entries(account.secrets).filter(([,state])=>state.set||account.provider!=='openstack').map(([key,state])=><span key={key} className="rvm-secret">{secretLabels[key]}<SecretStatus set={state.set} refKind={state.ref}/></span>)}</p>
  <p className="muted">AgentOS가 만든 VM {account.created}/{account.maxCreated}대</p>
  {account.credential&&<CredentialStatus item={account.credential}/>}
  {result&&<p className={result.ok?'rvm-ok':'error'} role="status">{result.ok?'연결됨':'연결 실패'} · {result.detail}</p>}
  <div className="rvm-actions">
   <button type="button" disabled={action.busy} onClick={()=>void action.run(async()=>{const tested=await api<{ok:boolean;detail:string;ms:number;code?:string}>('/api/remote-vm/accounts/'+account.id+'/test',{});setTest(tested);if(canIssue&&['remote_vm_otp_required','remote_vm_credential_expired'].includes(tested.code??''))setIssuing(true);onChanged();})}>{action.busy?'확인 중…':'연결 테스트'}</button>
   <button type="button" className={selected?'':'secondary'} aria-pressed={selected} onClick={onSelect}>VM 목록</button>
   <button type="button" className="secondary" aria-expanded={editing} onClick={()=>setEditing(value=>!value)}>설정 수정…</button>
   {canIssue&&<button type="button" className="secondary" aria-expanded={issuing} onClick={()=>setIssuing(value=>!value)}>{account.credential?'자격 증명 갱신…':'애플리케이션 자격 증명으로 바꾸기…'}</button>}
   <button type="button" className="secondary" aria-expanded={removing} onClick={()=>setRemoving(value=>!value)}>계정 제거…</button>
  </div>
  <AgentManagePanel account={account} onChanged={onChanged}/>
  {issuing&&<CredentialForm account={account} onClose={()=>setIssuing(false)} onDone={()=>{setIssuing(false);setTest(null);onChanged();}}/>}
  {editing&&<EditAccount account={account} onDone={()=>{setEditing(false);onChanged();}}/>}
  {removing&&<div className="rvm-danger"><p>계정 연결과 저장된 비밀값만 지웁니다. 클라우드의 VM은 그대로 남고 계속 과금될 수 있습니다.</p>
   <Field label="계정 이름을 정확히 입력하세요"><input value={confirm} onChange={event=>setConfirm(event.target.value)} autoComplete="off" spellCheck={false}/></Field>
   {account.credential&&<><p>AgentOS가 만든 애플리케이션 자격 증명도 클라우드에서 지우려면 비밀번호와 새 코드를 넣으세요. 비워 두면 연결만 끊고, 자격 증명은 만료일까지 클라우드에 남습니다.</p>
    <div className="rvm-field"><span>비밀번호 (선택)</span><SecretInput id={id+'p'} label="비밀번호" value={password} onChange={setPassword}/></div>
    <CodeField value={code} onChange={setCode}/></>}
   <div className="rvm-actions"><button type="button" disabled={action.busy||confirm!==account.label||!!code.trim()&&(!password||!validCode(code))} onClick={()=>void action.run(async()=>{try{const removed=await api<{note:string}>('/api/remote-vm/accounts/'+account.id,{confirm,...password?{password,...code.trim()?{passcode:code}:{}}:{}},'DELETE');onRemoved(removed.note);onChanged();}catch(reason){setCode('');throw reason;}})}>{account.label} 제거</button><button type="button" className="secondary" onClick={()=>{setRemoving(false);setConfirm('');setPassword('');setCode('');}}>유지</button></div></div>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </article>;
}
/* ---------- 에이전트 VM 관리 (계정별 사전 동의) ---------- */
function AgentManagePanel({account,onChanged}:{account:Account;onChanged:()=>void}){
 const current=account.agentManage??agentDefaults,action=useAction(),id=useId();
 const [editing,setEditing]=useState(false);
 const [form,setForm]=useState({maxVms:String(current.maxVms),allowedSizes:current.allowedSizes.join(', '),autoDeleteHours:current.autoDeleteHours?String(current.autoDeleteHours):'',allowFloatingIp:current.allowFloatingIp!==false});
 const open=()=>{setForm({maxVms:String(current.maxVms),allowedSizes:current.allowedSizes.join(', '),autoDeleteHours:current.autoDeleteHours?String(current.autoDeleteHours):'',allowFloatingIp:current.allowFloatingIp!==false});setEditing(true);action.setError('');};
 const maxVms=Number(form.maxVms),hours=form.autoDeleteHours.trim()?Number(form.autoDeleteHours):null,sizes=form.allowedSizes.split(/[\s,]+/).map(item=>item.trim()).filter(Boolean);
 const valid=Number.isInteger(maxVms)&&maxVms>=1&&maxVms<=20&&(hours===null||Number.isInteger(hours)&&hours>=1&&hours<=720)&&sizes.every(item=>/^[A-Za-z0-9._-]{1,64}$/.test(item));
 const save=(agentManage:Partial<AgentManage>)=>action.run(async()=>{await api('/api/remote-vm/accounts/'+account.id,{agentManage},'PATCH');setEditing(false);onChanged();});
 const summary='최대 '+current.maxVms+'대 · 허용 크기 '+(current.allowedSizes.length?current.allowedSizes.join(', '):'전부')+' · 자동 삭제 '+(current.autoDeleteHours?current.autoDeleteHours+'시간 뒤':'안 함')+' · 플로팅 IP '+(current.allowFloatingIp===false?'금지':'허용');
 return <section className="rvm-agent" aria-labelledby={id+'h'}>
  <div className="rvm-agent-head">
   <h4 id={id+'h'}>에이전트 VM 관리</h4>
   <label className="rvm-switch"><input type="checkbox" role="switch" checked={current.enabled} disabled={action.busy} aria-describedby={id+'d'}
    onChange={event=>{if(event.target.checked)open();else void save({enabled:false});}}/><span>{current.enabled?'켜짐':'꺼짐'}</span></label>
  </div>
  <p id={id+'d'} className="muted rvm-wrap">{current.enabled?'에이전트가 이 계정에 VM을 만들고 지울 수 있습니다 · 에이전트 VM '+(account.agentCreated??0)+'/'+current.maxVms+'대 · '+summary:'꺼져 있으면 에이전트는 VM을 보거나 시작·정지만 하고, 만들거나 지우지 않습니다.'}</p>
  {current.enabled&&!editing&&<div className="rvm-actions"><button type="button" className="secondary" onClick={open}>제한 바꾸기…</button></div>}
  {editing&&<form className="rvm-form rvm-sub" onSubmit={event=>{event.preventDefault();if(valid)void save({enabled:true,maxVms,allowedSizes:sizes,autoDeleteHours:hours,allowFloatingIp:form.allowFloatingIp});}}>
   {!current.enabled&&<p className="rvm-warning" role="note"><strong>켜기 전에 확인하세요.</strong> 소유자나 관리자가 요청하면 에이전트가 이 계정({account.label})에 VM을 직접 만들고(이름 agent-…) 자기가 만든 VM을 지울 수 있습니다. VM마다 다시 묻지 않으며, 이 설정이 사전 동의입니다. 소유자가 만들거나 연결한 VM은 지우지 않습니다. 계정 전체 상한({account.maxCreated}대)도 그대로 적용됩니다.</p>}
   <Field label="에이전트가 만들 수 있는 VM 수 (1~20)"><input type="number" min={1} max={20} required value={form.maxVms} onChange={event=>setForm(value=>({...value,maxVms:event.target.value}))}/></Field>
   <Field label="허용 크기 (선택)" hint="쉼표로 구분. 비우면 모든 크기를 허용합니다. 예: t3.micro, e2-small, flavor ID"><input value={form.allowedSizes} spellCheck={false} autoComplete="off" onChange={event=>setForm(value=>({...value,allowedSizes:event.target.value}))}/></Field>
   <Field label="자동 삭제 (시간, 선택)" hint="만든 지 이 시간이 지난 에이전트 VM을 1시간마다 확인해 지웁니다 (1~720). 비우면 자동으로 지우지 않습니다."><input type="number" min={1} max={720} value={form.autoDeleteHours} placeholder="안 함" onChange={event=>setForm(value=>({...value,autoDeleteHours:event.target.value}))}/></Field>
   <label className="rvm-check"><input type="checkbox" checked={form.allowFloatingIp} onChange={event=>setForm(value=>({...value,allowFloatingIp:event.target.checked}))}/>에이전트가 자기 VM에 플로팅(외부) IP를 붙일 수 있음. 에이전트가 새로 할당한 IP는 VM을 지울 때 반납하고, 소유자가 붙인 IP는 남깁니다.</label>
   <div className="rvm-actions"><button type="submit" disabled={action.busy||!valid}>{action.busy?'저장 중…':current.enabled?'변경 저장':'에이전트 VM 관리 켜기'}</button><button type="button" className="secondary" disabled={action.busy} onClick={()=>setEditing(false)}>취소</button></div>
  </form>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </section>;
}
function EditAccount({account,onDone}:{account:Account;onDone:()=>void}){
 const action=useAction(),id=useId(),[values,setValues]=useState<Record<string,string>>({label:account.label,maxCreated:String(account.maxCreated),...account.provider==='aws'?{region:account.settings.region??''}:account.provider==='gcp'?{zone:account.settings.zone??''}:{}});
 const set=(key:string)=>(value:string)=>setValues(current=>({...current,[key]:value}));
 async function submit(event:FormEvent){
  event.preventDefault();
  const body:Record<string,unknown>={};for(const [key,value] of Object.entries(values))if(value.trim())body[key]=key==='maxCreated'?Number(value):value.trim();
  if(await action.run(()=>api('/api/remote-vm/accounts/'+account.id,body,'PATCH')))onDone();
 }
 return <form className="rvm-form rvm-sub" onSubmit={submit} autoComplete="off">
  <Field label="계정 이름"><input value={values.label??''} onChange={event=>set('label')(event.target.value)}/></Field>
  <Field label="VM 수 상한"><input type="number" min={1} max={50} value={values.maxCreated??''} onChange={event=>set('maxCreated')(event.target.value)}/></Field>
  {account.provider==='aws'&&<Field label="리전"><input value={values.region??''} onChange={event=>set('region')(event.target.value)}/></Field>}
  {account.provider==='gcp'&&<Field label="zone"><input value={values.zone??''} onChange={event=>set('zone')(event.target.value)}/></Field>}
  {Object.entries(account.secrets).filter(([key])=>account.credential?false:account.provider!=='openstack'||(account.settings.method==='application_credential')===(key==='applicationCredentialSecret')).map(([key,state])=><div key={key} className="rvm-field"><span>{secretLabels[key]} <SecretStatus set={state.set} refKind={state.ref}/></span><SecretInput id={id+key} label={secretLabels[key]!} value={values[key]??''} placeholder="비워 두면 그대로 둡니다" onChange={set(key)}/></div>)}
  <div className="rvm-actions"><button type="submit" disabled={action.busy}>{action.busy?'저장 중…':'변경 저장'}</button></div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </form>;
}

/* ---------- 만들기 마법사 ---------- */
const steps=['이미지','크기','네트워크·SSH','디스크·추가 설정','확인'] as const;
function CreateWizard({account,onCreated,onClose}:{account:Account;onCreated:()=>void;onClose:()=>void}){
 const options=useQuery({queryKey:['remote-vm-options',account.id],queryFn:()=>api<Options>('/api/remote-vm/accounts/'+account.id+'/options'),retry:false,refetchOnWindowFocus:false});
 const [step,setStep]=useState(0),action=useAction(),[ipNote,setIpNote]=useState('');
 const [form,setForm]=useState({name:'',environment:'test',purpose:'',removal:'',image:'',size:'',sshCidr:'',network:'',diskGb:'',userData:'',loginUser:''}),[agreed,setAgreed]=useState(false);
 const set=(key:keyof typeof form)=>(value:string)=>{setForm(current=>({...current,[key]:value}));setAgreed(false);};
 const [done,setDone]=useState<string>('');
 useEffect(()=>{void api<{cidr:string|null;source:string}>('/api/remote-vm/public-ip').then(result=>{if(result.cidr)setForm(current=>current.sshCidr?current:{...current,sshCidr:result.cidr!});setIpNote(result.cidr?'제안: '+result.cidr+' · '+result.source:result.source);}).catch(()=>setIpNote('공인 IP를 확인하지 못했습니다. 직접 입력하세요.'));},[]);
 if(options.error)return <div className="rvm-card"><p className="error" role="alert">만들기 선택지를 불러오지 못했습니다: {errorText(options.error)}</p><button type="button" className="secondary" onClick={onClose}>닫기</button></div>;
 if(!options.data)return <div className="rvm-card"><p role="status">이미지·크기 목록을 불러오는 중…</p></div>;
 const data=options.data,image=data.images.find(item=>item.id===form.image),size=data.sizes.find(item=>item.id===form.size);
 const user=form.loginUser||(account.provider==='gcp'?'agentos':image?.defaultUser??'ubuntu');
 const valid=[!!form.image,!!form.size,/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(form.sshCidr),true,/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(form.name)];
 async function create(){
  const body={name:form.name,environment:form.environment,...form.purpose?{purpose:form.purpose}:{},...form.removal?{removalAt:new Date(form.removal).toISOString()}:{},image:form.image,size:form.size,sshCidr:form.sshCidr,...form.network?{network:form.network}:{},...form.diskGb?{diskGb:Number(form.diskGb)}:{},...form.userData.trim()?{userData:form.userData}:{},loginUser:user,confirm:agreed};
  const result=await action.run(()=>api<{vm:Vm;next:string}>('/api/remote-vm/accounts/'+account.id+'/vms',body));
  if(result){setDone(result.vm.name+'('+result.vm.id+')을(를) 만들었습니다. '+result.next);onCreated();}
 }
 if(done)return <section className="rvm-card"><p className="rvm-ok" role="status">{done}</p><button type="button" onClick={onClose}>닫기</button></section>;
 return <section className="rvm-card rvm-wizard" aria-label="VM 만들기">
  <h3>{account.label}에 VM 만들기</h3>
  <ol className="rvm-steps">{steps.map((label,index)=><li key={label} aria-current={index===step?'step':undefined} className={index<step?'done':''}>{label}</li>)}</ol>
  {step===0&&<fieldset className="rvm-choices"><legend>공식 이미지</legend>{data.images.length?data.images.map(item=><label key={item.id}><input type="radio" name="rvm-image" checked={form.image===item.id} onChange={()=>set('image')(item.id)}/><span><strong>{item.name}</strong><small className="muted">{item.description} · 로그인 {item.defaultUser}</small></span></label>):<p className="muted">공식 이미지를 찾지 못했습니다. 이미지 ID를 직접 입력하세요.</p>}
   <Field label="또는 이미지 ID 직접 입력"><input value={data.images.some(item=>item.id===form.image)?'':form.image} placeholder={account.provider==='aws'?'ami-…':account.provider==='gcp'?'projects/…/global/images/…':'이미지 UUID'} onChange={event=>set('image')(event.target.value.trim())}/></Field></fieldset>}
  {step===1&&<fieldset className="rvm-choices"><legend>크기</legend>{data.sizes.map(item=><label key={item.id}><input type="radio" name="rvm-size" checked={form.size===item.id} onChange={()=>set('size')(item.id)}/><span><strong>{item.id}</strong><small className="muted">{item.description}</small></span></label>)}
   <Field label="또는 직접 입력"><input value={data.sizes.some(item=>item.id===form.size)?'':form.size} placeholder={account.provider==='aws'?'m7i.large':account.provider==='gcp'?'n2-standard-4':'flavor ID'} onChange={event=>set('size')(event.target.value.trim())}/></Field></fieldset>}
  {step===2&&<div className="rvm-form">
   <Field label="SSH(22) 허용 CIDR" hint={ipNote||'AgentOS 호스트의 공인 IP/32를 권장합니다. 0.0.0.0/0처럼 전체 공개는 허용하지 않습니다.'}><input value={form.sshCidr} required placeholder="203.0.113.7/32" onChange={event=>set('sshCidr')(event.target.value.trim())}/></Field>
   {account.provider==='aws'?<Field label="서브넷 ID (선택)" hint="비우면 기본 VPC의 기본 서브넷"><input value={form.network} placeholder="subnet-…" onChange={event=>set('network')(event.target.value.trim())}/></Field>
    :<Field label="네트워크"><select value={form.network} onChange={event=>set('network')(event.target.value)}><option value="">{account.provider==='gcp'?'default':'자동 (auto)'}</option>{data.networks.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}
   <ul className="rvm-notes">{data.notes.map(note=><li key={note} className="muted">{note}</li>)}</ul>
  </div>}
  {step===3&&<div className="rvm-form">
   <Field label="디스크 크기 (GB)" hint={account.provider==='openstack'?'비우면 flavor의 루트 디스크를 씁니다.':'기본 '+data.defaultDiskGb+'GB'}><input type="number" min={8} max={2048} value={form.diskGb} placeholder={account.provider==='openstack'?'':String(data.defaultDiskGb)} onChange={event=>set('diskGb')(event.target.value)}/></Field>
   <Field label="로그인 사용자" hint={data.loginUserNote}><input value={form.loginUser} placeholder={user} onChange={event=>set('loginUser')(event.target.value.trim())}/></Field>
   <Field label="cloud-init user-data (선택)" hint="비밀번호나 토큰을 넣지 마세요. 클라우드 메타데이터로 VM 안에서 읽을 수 있습니다."><textarea rows={5} value={form.userData} spellCheck={false} placeholder={'#cloud-config\npackages: [git]'} onChange={event=>set('userData')(event.target.value)}/></Field>
  </div>}
  {step===4&&<div className="rvm-form">
   <Field label="환경"><select value={form.environment} onChange={e=>set('environment')(e.target.value)}><option value="test">테스트 (tarsus- 접두사)</option><option value="production">운영</option></select></Field>
   <Field label="용도"><input value={form.purpose} maxLength={250} onChange={e=>set('purpose')(e.target.value)}/></Field>
   <Field label="제거 예정 시각 (현지 시간)"><input type="datetime-local" value={form.removal} onChange={e=>set('removal')(e.target.value)}/></Field>
   <Field label="VM 이름" hint="영문 소문자로 시작, 소문자·숫자·- (최대 63자)"><input value={form.name} required placeholder="agent-box-1" onChange={event=>set('name')(event.target.value.trim())}/></Field>
   <dl className="rvm-summary"><dt>이미지</dt><dd>{image?.name??form.image}</dd><dt>크기</dt><dd>{form.size}{size?' · '+size.description:''}</dd><dt>디스크</dt><dd>{form.diskGb?form.diskGb+'GB':account.provider==='openstack'?'flavor 기본':data.defaultDiskGb+'GB'}</dd><dt>SSH 허용</dt><dd>{form.sshCidr}</dd><dt>로그인</dt><dd>{user} · AgentOS 공개 키만 등록</dd><dt>계정 상한</dt><dd>{account.created}/{account.maxCreated}대 사용 중</dd></dl>
   <p className="rvm-warning" role="note"><strong>과금 안내.</strong> {data.billingWarning} 선택한 크기: <strong>{form.size||'(미선택)'}</strong>{size?' ('+size.description+')':''}.</p>
   <label className="rvm-check"><input type="checkbox" checked={agreed} onChange={event=>setAgreed(event.target.checked)}/>과금되는 것을 확인했고 이 크기로 VM을 만듭니다.</label>
  </div>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
  <div className="rvm-actions">
   {step>0&&<button type="button" className="secondary" disabled={action.busy} onClick={()=>setStep(step-1)}>이전</button>}
   {step<steps.length-1?<button type="button" disabled={!valid[step]} onClick={()=>setStep(step+1)}>다음</button>
    :<button type="button" disabled={action.busy||!agreed||!valid.every(Boolean)} onClick={()=>void create()}>{action.busy?'만드는 중…':'VM 만들기 (과금 시작)'}</button>}
   <button type="button" className="secondary" disabled={action.busy} onClick={onClose}>취소</button>
  </div>
 </section>;
}

/* ---------- 연결 ---------- */
function ConnectPanel({account,vm,onDone}:{account:Account;vm:Vm;onDone:()=>void}){
 const [alias,setAlias]=useState(aliasFor(vm.name)),[user,setUser]=useState(vm.loginUser??''),[address,setAddress]=useState(''),[auth,setAuth]=useState<'agentos-key'|'host-user'>(vm.managed?'agentos-key':'host-user');
 const [result,setResult]=useState<ConnectResult|null>(null),[fingerprint,setFingerprint]=useState(''),[confirmed,setConfirmed]=useState(false),[keyNote,setKeyNote]=useState('');
 const action=useAction();
 async function connect(confirmFingerprint?:string){
  const body={alias,...user?{user}:{},...address?{address}:{},auth,...confirmFingerprint?{confirmFingerprint}:{}};
  const value=await action.run(()=>api<ConnectResult>(vmPath(account.id,vm.id)+'/connect',body));
  if(value){setResult(value);setFingerprint('');setConfirmed(false);if(value.state==='connected')onDone();}
 }
 async function installKey(){const value=await action.run(()=>api<{user:string;fingerprint:string}>(vmPath(account.id,vm.id)+'/install-key',{user:user||'agentos'}));if(value){setKeyNote(value.user+' 사용자에게 AgentOS 공개 키('+value.fingerprint+')를 넣었습니다.');setAuth('agentos-key');}}
 if(result?.state==='connected')return <div className="rvm-sub"><p className="rvm-ok" role="status">SSH 서버 <code>{result.host.alias}</code>로 등록했습니다 · <code>{result.user}@{result.address}</code> · 호스트 키 <code className="rvm-wrap">{result.host.fingerprint}</code> ({result.pinnedFrom==='console'?'클라우드 콘솔 출력에서 확인해 고정':'소유자 확인으로 고정'}). 에이전트는 이 별칭으로 SSH 명령을 요청할 수 있고, 명령마다 소유자 승인이 필요합니다.</p></div>;
 return <form className="rvm-form rvm-sub" onSubmit={event=>{event.preventDefault();void connect();}} autoComplete="off">
  <p className="muted">VM을 AgentOS의 SSH 서버로 등록합니다. 호스트 키는 클라우드 콘솔 출력(cloud-init)에서 읽어 고정하고, 읽지 못하면 지문을 보여 드립니다.</p>
  <Field label="SSH 별칭"><input value={alias} required pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{0,62}" onChange={event=>setAlias(event.target.value)}/></Field>
  <Field label="로그인 사용자"><input value={user} placeholder="ubuntu" onChange={event=>setUser(event.target.value.trim())}/></Field>
  <Field label="주소 (선택)" hint={'비우면 '+(vm.publicIp??vm.privateIp??'IP 없음')}><input value={address} placeholder={vm.publicIp??vm.privateIp??''} onChange={event=>setAddress(event.target.value.trim())}/></Field>
  <fieldset className="rvm-inline"><legend>인증</legend>
   <label><input type="radio" checked={auth==='agentos-key'} onChange={()=>setAuth('agentos-key')}/>AgentOS 키{vm.managed?' (만들 때 등록함)':''}</label>
   <label><input type="radio" checked={auth==='host-user'} onChange={()=>setAuth('host-user')}/>호스트 사용자 키(ssh-agent)</label>
  </fieldset>
  {!vm.managed&&account.provider==='gcp'&&<div className="rvm-actions"><button type="button" className="secondary" disabled={action.busy} onClick={()=>void installKey()}>메타데이터에 AgentOS 키 넣기</button>{keyNote&&<span className="rvm-ok">{keyNote}</span>}</div>}
  {!vm.managed&&account.provider!=='gcp'&&auth==='agentos-key'&&<p className="muted">이 VM에는 AgentOS 키가 없을 수 있습니다. 등록 뒤 SSH 연결 화면의 “AgentOS 키 설치”로 넣거나 호스트 사용자 키로 연결하세요.</p>}
  {result?.state==='needs_confirmation'&&<fieldset className="rvm-choices"><legend>호스트 키 지문 확인</legend>
   <p className="muted">{result.reason}</p>
   {result.keys.map(item=><label key={item.fingerprint}><input type="radio" name="rvm-fp" checked={fingerprint===item.fingerprint} onChange={()=>{setFingerprint(item.fingerprint);setConfirmed(false);}}/><span>{item.type} <code className="rvm-wrap">{item.fingerprint}</code></span></label>)}
   <label className="rvm-check"><input type="checkbox" checked={confirmed} disabled={!fingerprint} onChange={event=>setConfirmed(event.target.checked)}/>선택한 지문이 VM 콘솔이나 VM 안의 <code>ssh-keygen -lf</code> 결과와 같음을 확인했습니다.</label>
   <div className="rvm-actions"><button type="button" disabled={action.busy||!fingerprint||!confirmed} onClick={()=>void connect(fingerprint)}>이 지문으로 고정하고 등록</button></div>
  </fieldset>}
  {result?.state!=='needs_confirmation'&&<div className="rvm-actions"><button type="submit" disabled={action.busy||!alias}>{action.busy?'확인 중…':'연결'}</button></div>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </form>;
}

/* ---------- VM 목록 ---------- */
/** 플로팅(외부) IP 연결·해제: 소유자가 붙인 IP는 VM을 지워도 반납하지 않고 남깁니다. */
function FloatingPanel({account,vm,onDone}:{account:Account;vm:Vm;onDone:()=>void}){
 const action=useAction(),[network,setNetwork]=useState(''),[release,setRelease]=useState(false),[note,setNote]=useState('');
 const send=(body:Record<string,unknown>)=>action.run(async()=>{
  const result=await api<{action:'attach'|'detach';address:string|null;already?:boolean;allocated?:boolean;released?:boolean}>(vmPath(account.id,vm.id)+'/floating-ip',body);
  setNote(result.action==='attach'?(result.already?'이미 외부 IP '+result.address+'가 있습니다.':'외부 IP '+result.address+'를 붙였습니다 ('+(result.allocated?'새로 할당했습니다. 쓰지 않을 때는 떼고 반납하세요':'놀고 있던 IP를 재사용')+').'):(result.address??'')+'를 뗐습니다'+(result.released?' (할당도 반납).':' (할당은 남아 있습니다).'));
  onDone();
 });
 return <div className="rvm-sub rvm-form">
  {vm.publicIp?<>
   <p>현재 외부 IP <code>{vm.publicIp}</code>{account.provider==='gcp'?' (임시 IP: 떼면 사라집니다)':''}</p>
   {account.provider!=='gcp'&&<label className="rvm-check"><input type="checkbox" checked={release} onChange={event=>setRelease(event.target.checked)}/>뗀 뒤 할당도 반납합니다 (되돌릴 수 없고, 같은 주소를 다시 받지 못할 수 있습니다)</label>}
   <div className="rvm-actions"><button type="button" disabled={action.busy} onClick={()=>void send({action:'detach',release})}>{action.busy?'처리 중…':'외부 IP 떼기'}</button></div>
   {vm.connected&&<p className="muted">이 VM은 SSH 서버로 등록되어 있습니다. 외부 IP로 등록했다면 떼면 닿지 않게 됩니다.</p>}
  </>:<>
   <p className="muted">{account.provider==='openstack'?'프로젝트에 할당만 되고 놀고 있는 플로팅 IP가 있으면 재사용하고, 없으면 외부 네트워크에서 새로 할당합니다(할당은 과금될 수 있음).':account.provider==='aws'?'Elastic IP를 새로 할당해 붙입니다(연결되지 않은 Elastic IP는 과금됩니다).':'외부 IP(임시)를 붙입니다.'} 여기서 붙인 IP는 VM을 지워도 반납하지 않고 남깁니다.</p>
   {account.provider==='openstack'&&<Field label="외부 네트워크 (선택)" hint="외부 네트워크가 여러 개이고 자동으로 고를 수 없을 때만 이름 또는 ID를 넣습니다."><input value={network} onChange={event=>setNetwork(event.target.value)} autoComplete="off" spellCheck={false}/></Field>}
   <div className="rvm-actions"><button type="button" disabled={action.busy||vm.state!=='running'} onClick={()=>void send({action:'attach',...network.trim()?{network:network.trim()}:{}})}>{action.busy?'붙이는 중…':'플로팅 IP 연결'}</button></div>
  </>}
  {note&&<p className="rvm-ok" role="status">{note}</p>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </div>;
}
/** AgentOS가 만든 VM의 SSH(22) 허용 CIDR 추가·교체 (그 VM의 AgentOS 보안 그룹/방화벽만). */
function SshAccessPanel({account,vm,onDone}:{account:Account;vm:Vm;onDone:()=>void}){
 const action=useAction(),[cidr,setCidr]=useState(''),[mode,setMode]=useState<'add'|'replace'>('add'),[note,setNote]=useState('');
 const valid=/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(cidr);
 return <form className="rvm-form rvm-sub" onSubmit={event=>{event.preventDefault();if(!valid)return;void action.run(async()=>{const result=await api<{before:string[];after:string[]}>(vmPath(account.id,vm.id)+'/ssh-access',{cidr,mode});setNote('이전: '+(result.before.join(', ')||'없음')+' → 지금: '+result.after.join(', '));onDone();});}} autoComplete="off">
  <p className="muted">{providerLabels[account.provider]}의 이 VM 보안 규칙에서 SSH(22)를 허용할 출발지입니다. 사내망·VPN·NAT를 거치면 공인 IP가 아니라 클라우드에 보이는 다른 주소일 수 있습니다. 0.0.0.0/0과 /8보다 넓은 범위는 허용하지 않습니다.</p>
  <Field label="허용 CIDR"><input value={cidr} required placeholder="198.51.100.50/32" onChange={event=>setCidr(event.target.value.trim())}/></Field>
  <fieldset className="rvm-inline"><legend>방식</legend>
   <label><input type="radio" checked={mode==='add'} onChange={()=>setMode('add')}/>추가 (기존 유지)</label>
   <label><input type="radio" checked={mode==='replace'} onChange={()=>setMode('replace')}/>교체 (이것만 허용)</label>
  </fieldset>
  <div className="rvm-actions"><button type="submit" disabled={action.busy||!valid}>{action.busy?'바꾸는 중…':mode==='add'?'CIDR 추가':'CIDR 교체'}</button></div>
  {note&&<p className="rvm-ok" role="status">{note}</p>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </form>;
}
function VmCard({account,vm,onChanged}:{account:Account;vm:Vm;onChanged:()=>void}){
 const action=useAction(),[panel,setPanel]=useState<'none'|'connect'|'floating'|'ssh'|'delete'>('none'),[confirm,setConfirm]=useState(''),[note,setNote]=useState('');
 const power=(kind:'start'|'stop'|'reboot')=>void action.run(async()=>{await api(vmPath(account.id,vm.id)+'/power',{action:kind});setNote(kind==='start'?'시작을 요청했습니다.':kind==='stop'?'정지를 요청했습니다.':'재부팅을 요청했습니다.');onChanged();});
 const gone=vm.state==='terminated';
 return <article className="rvm-vm">
  <header className="rvm-head"><div><h4>{vm.name} <span className={'rvm-state '+vm.state}>{stateLabels[vm.state]??vm.state}</span>{vm.createdBy==='agent'?<span className="rvm-badge agent">에이전트</span>:vm.managed&&<span className="rvm-badge">AgentOS</span>}{vm.connected&&<span className="rvm-badge on">SSH {vm.connected.alias}</span>}</h4>
   <p className="muted rvm-wrap"><code>{vm.id}</code> · {vm.size} · {vm.location}{vm.image?' · '+vm.image:''}</p>
   <p className="rvm-wrap">공인 {vm.publicIp??'-'} · 사설 {vm.privateIp??'-'}</p>
   {vm.autoDeleteAt&&<p className="muted rvm-wrap">에이전트가 만든 VM · {when(vm.autoDeleteAt,{empty:'',style:monthDayTime})} 이후 자동 삭제</p>}</div></header>
  {!gone&&<div className="rvm-actions">
   {vm.state==='stopped'?<button type="button" disabled={action.busy} onClick={()=>power('start')}>시작</button>:<button type="button" className="secondary" disabled={action.busy||vm.state!=='running'} onClick={()=>power('stop')}>정지</button>}
   <button type="button" className="secondary" disabled={action.busy||vm.state!=='running'} onClick={()=>power('reboot')}>재부팅</button>
   {!vm.connected&&<button type="button" disabled={vm.state!=='running'} aria-expanded={panel==='connect'} onClick={()=>setPanel(panel==='connect'?'none':'connect')}>연결…</button>}
   <button type="button" className="secondary" disabled={vm.state!=='running'} aria-expanded={panel==='floating'} onClick={()=>setPanel(panel==='floating'?'none':'floating')}>플로팅 IP…</button>
   {vm.managed&&<button type="button" className="secondary" aria-expanded={panel==='ssh'} onClick={()=>setPanel(panel==='ssh'?'none':'ssh')}>SSH 허용 CIDR…</button>}
   <button type="button" className="secondary rvm-danger-button" aria-expanded={panel==='delete'} onClick={()=>setPanel(panel==='delete'?'none':'delete')}>삭제…</button>
  </div>}
  {note&&<p className="muted" role="status">{note}</p>}
  {panel==='connect'&&<ConnectPanel account={account} vm={vm} onDone={onChanged}/>}
  {panel==='floating'&&<FloatingPanel account={account} vm={vm} onDone={onChanged}/>}
  {panel==='ssh'&&vm.managed&&<SshAccessPanel account={account} vm={vm} onDone={onChanged}/>}
  {panel==='delete'&&<div className="rvm-danger"><p><strong>VM과 디스크가 영구 삭제됩니다.</strong>{vm.managed?' AgentOS가 만든 보안 그룹/방화벽 규칙도 지웁니다.':''}{vm.createdBy==='agent'?' 에이전트가 할당한 플로팅 IP는 함께 반납하고, 소유자가 붙였거나 재사용한 IP는 남깁니다.':''}{vm.connected?' 연결된 SSH 서버 등록도 제거합니다.':''}</p>
   <Field label="VM 이름을 정확히 입력하세요"><input value={confirm} onChange={event=>setConfirm(event.target.value)} autoComplete="off" spellCheck={false}/></Field>
   <div className="rvm-actions"><button type="button" disabled={action.busy||confirm!==vm.name&&confirm!==vm.id} onClick={()=>void action.run(async()=>{await api(vmPath(account.id,vm.id),{confirm},'DELETE');setPanel('none');onChanged();})}>{action.busy?'삭제 중…':vm.name+' 삭제'}</button><button type="button" className="secondary" onClick={()=>{setPanel('none');setConfirm('');}}>취소</button></div></div>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </article>;
}
/** Agent-created VMs first (their own group), then the rest. */
function VmGroups({account,vms,onChanged}:{account:Account;vms:Vm[];onChanged:()=>void}){
 const agent=vms.filter(vm=>vm.createdBy==='agent'),other=vms.filter(vm=>vm.createdBy!=='agent');
 if(!agent.length)return <div className="rvm-vms">{other.map(vm=><VmCard key={vm.id} account={account} vm={vm} onChanged={onChanged}/>)}</div>;
 return <>
  <section className="rvm-vms" aria-label="에이전트가 만든 VM"><h4 className="rvm-group">에이전트가 만든 VM <span className="rvm-badge agent">{agent.length}</span></h4>{agent.map(vm=><VmCard key={vm.id} account={account} vm={vm} onChanged={onChanged}/>)}</section>
  {other.length>0&&<section className="rvm-vms" aria-label="다른 VM"><h4 className="rvm-group">다른 VM</h4>{other.map(vm=><VmCard key={vm.id} account={account} vm={vm} onChanged={onChanged}/>)}</section>}
 </>;
}
function VmPanel({account,onAccountsChanged}:{account:Account;onAccountsChanged:()=>void}){
 const key=['remote-vm-vms',account.id],cache=useQueryClient();
 const vms=useQuery({queryKey:key,queryFn:()=>api<VmList>('/api/remote-vm/accounts/'+account.id+'/vms'),retry:false,refetchOnWindowFocus:false});
 const [creating,setCreating]=useState(false),[view,setView]=useState<'vms'|'network'>('vms');
 const refresh=()=>{void cache.invalidateQueries({queryKey:key});onAccountsChanged();};
 const openstack=account.provider==='openstack',network=openstack&&view==='network';
 const views=openstack&&<MacSegmented label="보기" value={view} onChange={setView} options={[{value:'vms',label:'VM'},{value:'network',label:'네트워크 연결'}]}/>;
 return <section className="rvm-card" aria-labelledby={'rvm-vms-'+account.id}>
  {network?<><header className="rvm-head"><h3 id={'rvm-vms-'+account.id}>{account.label}의 네트워크 연결</h3><div className="rvm-actions">{views}</div></header><OpenStackTopology accountId={account.id}/></>:<>
  <header className="rvm-head"><h3 id={'rvm-vms-'+account.id}>{account.label}의 VM</h3>
   <div className="rvm-actions">{views}<button type="button" className="secondary" disabled={vms.isFetching} onClick={()=>void vms.refetch()}>{vms.isFetching?'조회 중…':'새로 고침'}</button><button type="button" aria-expanded={creating} disabled={account.created>=account.maxCreated} title={account.created>=account.maxCreated?'만들기 상한에 도달했습니다':undefined} onClick={()=>setCreating(value=>!value)}>VM 만들기…</button></div></header>
  {creating&&<CreateWizard account={account} onCreated={refresh} onClose={()=>setCreating(false)}/>}
  {vms.error?<div role="alert"><p className="error">VM 목록을 불러오지 못했습니다: {errorText(vms.error)}</p>{vms.error instanceof ApiError&&vms.error.code==='remote_vm_auth_failed'&&<p className="muted">계정의 비밀값이나 권한을 확인하고 연결 테스트를 다시 하세요.</p>}</div>
   :!vms.data?<p role="status">VM 목록을 불러오는 중…</p>
   :vms.data.vms.length?<VmGroups account={account} vms={vms.data.vms} onChanged={refresh}/>
   :<p className="muted">이 계정{account.provider==='aws'?'의 '+account.settings.region+' 리전':''}에 VM이 없습니다.</p>}
  </>}
 </section>;
}

/** 설정 → 원격 VM. */
export function RemoteVmSettings(){
 const cache=useQueryClient(),accounts=useQuery(remoteVmAccountsQuery),[selected,setSelected]=useState<string|null>(null),[adding,setAdding]=useState(false),[removedNote,setRemovedNote]=useState('');
 const refresh=()=>void cache.invalidateQueries({queryKey:accountsKey});
 if(accounts.error)return <div role="alert"><p className="error">원격 VM 설정을 불러오지 못했습니다: {errorText(accounts.error)}</p><button type="button" className="secondary" onClick={()=>void accounts.refetch()}>다시 조회</button></div>;
 if(!accounts.data)return <p role="status">원격 VM 설정을 확인하는 중…</p>;
 const list=accounts.data.accounts,current=list.find(item=>item.id===selected)??(list.length===1?list[0]:undefined);
 return <div className="rvm">
  <p className="muted">AWS·Google Cloud·OpenStack 계정을 연결해 VM을 보고, 만들고, AgentOS의 SSH 서버로 연결합니다. 에이전트는 목록 조회와 AgentOS가 만들거나 연결한 VM의 시작·정지를 할 수 있고, 계정 카드에서 “에이전트 VM 관리”를 켠 계정에서만 VM을 직접 만들고 자기가 만든 VM을 지울 수 있습니다.</p>
  <a href="/agent-settings/cloud-resources">클라우드 리소스 원장 열기</a>
  <p className="rvm-warning">{accounts.data.billingWarning}</p>
  {removedNote&&<p className="rvm-warning" role="status">{removedNote}</p>}
  {list.length>0&&<section aria-label="클라우드 계정" className="rvm-accounts">{list.map(account=><AccountCard key={account.id} account={account} selected={current?.id===account.id} onSelect={()=>setSelected(account.id)} onChanged={refresh} onRemoved={setRemovedNote}/>)}</section>}
  {current&&<VmPanel key={current.id} account={current} onAccountsChanged={refresh}/>}
  {list.length===0||adding?<AddAccount defaultMax={accounts.data.defaultMaxCreated} onAdded={id=>{setSelected(id);setAdding(false);refresh();}}/>
   :<div className="rvm-actions"><button type="button" className="secondary" onClick={()=>setAdding(true)}>클라우드 계정 추가…</button></div>}
 </div>;
}

const resourceStates:Record<string,string>={planned:'생성 계획',active:'활성',stopped:'정지',deleting:'삭제 확인 중',deleted:'삭제 확인',missing:'공급자에 없음',unknown:'확인 불가'};
const resourceKinds:Record<string,string>={instance:'인스턴스',volume:'볼륨',snapshot:'스냅샷',image:'이미지',network:'네트워크',subnet:'서브넷',router:'라우터',port:'포트',floating_ip:'공인 IP',security_group:'보안 그룹',key_pair:'키 쌍',load_balancer:'부하 분산기',bucket:'버킷',database:'데이터베이스',cluster:'클러스터',domain:'도메인',project:'프로젝트',user:'사용자',other:'기타'};
export function ResourceLedger(){
 const q=useQuery({queryKey:['cloud-resources'],queryFn:()=>api<{id:string;name:string;provider:string;account_id:string;source:string|null;provider_account:string|null;provider_id:string|null;account_user:string|null;domain_name:string|null;parent_id:string|null;region:string|null;purpose:string;requester:string;created_at:string;last_seen:string|null;removal_at:string|null;price_source:string|null;hourly_usd:number|null;project:string|null;state:string;environment:string;kind:string;flags:string[];dailyUsd:number|null;estimatedUsd:number|null;provisioned_here:number}[]>('/api/cloud-resources'),retry:false});
 const transfer=useAction(),[deleting,setDeleting]=useState<string|null>(null),[confirmation,setConfirmation]=useState('');
 const [limit,setLimit]=useState(50),[flagged,setFlagged]=useState(false),[cost,setCost]=useState('');
 const [filters,setFilters]=useState<Record<string,string>>({});const rows=q.data??[];
 const keys={provider:'공급자',project:'프로젝트',state:'상태',environment:'테스트/운영'} as const;
 const fields=Object.keys(keys) as (keyof typeof keys)[];
 const matched=rows.filter(r=>(!flagged||r.flags.length>0)&&(!cost||(cost==='known')===(r.hourly_usd!=null))&&fields.every(k=>!filters[k]||filters[k]===r[k]));
 const price=(n:number|null)=>n===null?'알 수 없음':'$'+n.toFixed(2);
 return <section className="rvm rvm-card resource-ledger" aria-label="클라우드 리소스 원장"><h3>클라우드 리소스 원장</h3>
 <div className="rvm-actions">{fields.map(k=><Field key={k} label={keys[k]}><select value={filters[k]??''} onChange={e=>setFilters({...filters,[k]:e.target.value})}><option value="">전체</option>{[...new Set(rows.map(r=>r[k]))].filter((v):v is string=>!!v).map(v=><option key={v} value={v}>{k==='state'?resourceStates[v]:k==='environment'?v==='test'?'테스트':'운영':v}</option>)}</select></Field>)}<Field label="가격"><select value={cost} onChange={e=>setCost(e.target.value)}><option value="">전체</option><option value="known">단가 있음</option><option value="unknown">단가 미확인</option></select></Field><label><input type="checkbox" checked={flagged} onChange={e=>setFlagged(e.target.checked)}/> 점검 대상만</label><button type="button" onClick={()=>void q.refetch()}>다시 조회</button></div>
 <div className="rvm-actions"><a href="/api/cloud-resources/export" download>원장 JSON 내보내기</a><Field label="원장 JSON 가져오기"><input type="file" accept="application/json,.json" disabled={transfer.busy} onChange={event=>{const file=event.target.files?.[0];event.target.value='';if(file)void transfer.run(async()=>{if(file.size>4*1024*1024)throw new Error('4 MiB 이하 파일을 선택하세요.');await api('/api/cloud-resources/import',JSON.parse(await file.text()));await q.refetch();});}}/></Field></div>
 {transfer.error&&<p role="alert">{transfer.error}</p>}
 {q.error?<p role="alert">원장을 불러오지 못했습니다.</p>:q.isLoading?<p>조회 중…</p>:!matched.length?<p>표시할 리소스가 없습니다.</p>:matched.slice(0,limit).map(r=><article key={r.id}><strong>{r.name}</strong> · {resourceKinds[r.kind]??r.kind} · {resourceStates[r.state]??r.state}<br/>{r.provider} / {r.account_id} / {r.project??'프로젝트 미지정'} · {r.environment==='test'?'테스트':'운영'}<br/>추정 누적 {price(r.estimatedUsd)} · 하루 {price(r.dailyUsd)}{r.flags.length>0&&<p className="rvm-warning">{r.flags.join(' · ')}</p>}
 <details><summary>원본·용도·제거 일정</summary><dl className="rvm-summary">{Object.entries({'원본':r.source,'공급자 계정':r.provider_account,'사용자':r.account_user,'도메인':r.domain_name,'리전':r.region,'공급자 ID':r.provider_id,'원장 ID':r.id,'상위 원장':r.parent_id,'용도':r.purpose,'요청자':r.requester,'생성':r.created_at,'마지막 확인':r.last_seen,'제거 예정':r.removal_at??'미정','시간당 단가':price(r.hourly_usd??null),'가격 근거':r.price_source}).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v??'알 수 없음'}</dd></div>)}</dl></details>
 {!!r.provisioned_here&&r.kind==='instance'&&['active','stopped'].includes(r.state)&&(deleting===r.id?<div className="rvm-danger"><strong>VM과 부팅 디스크가 영구 삭제됩니다.</strong><Field label="승인하려면 VM 이름 입력"><input autoComplete="off" value={confirmation} onChange={e=>setConfirmation(e.target.value)}/></Field><div className="rvm-actions"><button type="button" disabled={transfer.busy||confirmation!==r.name} onClick={()=>void transfer.run(async()=>{await api('/api/cloud-resources/'+r.id,{confirm:confirmation},'DELETE');setDeleting(null);await q.refetch();})}>삭제 승인</button><button type="button" onClick={()=>setDeleting(null)}>취소</button></div></div>:<button type="button" className="secondary" onClick={()=>{setDeleting(r.id);setConfirmation('');}}>VM 삭제…</button>)}</article>)}
 {matched.length>limit&&<button type="button" onClick={()=>setLimit(limit+50)}>다음 50건 보기</button>}
 </section>;
}
