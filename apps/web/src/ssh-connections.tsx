import {useEffect,useId,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {MacButton,MacEmptyState,MacSegmented,MacToggle} from './mac-app/index.ts';
import {api} from './api.ts';
import {ConfigCandidates,FactsLine,LocalComputer,ProbePanel,useAction,type DevHost,type Probe} from './dev-hosts.tsx';
import {errorText,when} from './format.ts';
import {SshAdvanced} from './ssh-hosts.tsx';
import {CopyField,SshKeyInstall} from './ssh-identity.tsx';
import './ssh-connections.css';

/*
 * 설정 › SSH 연결 and 에이전트 › SSH 연결 (apps/control/src/ssh-connections.ts, docs/dev-hosts.md): every SSH connection as one row with a
 * switch, a state and a ⋯ menu. Private keys go one way: from the form to the server. The answer holds only a type and a fingerprint.
 */
type State='connected'|'reconnecting'|'off'|'auth'|'hostkey'|'offline'|'unchecked'|'unreadable';
interface KeyInfo {type:string;fingerprint:string}
export interface SshConnection {
 alias:string;name:string;kind:'config'|'manual'|'server';enabled:boolean;state:State;detail:string|null;checkedAt:string|null;
 target:{user:string;host:string;port:number}|null;auth:'default'|'key'|'agentos';key:KeyInfo|null;fingerprint:string|null;partial:'server'|'dev'|null;
 dev:DevHost|null;server:{id:string}|null;
}
interface List {items:SshConnection[];problem:string|null}
interface Changed {item:SshConnection;error:{code:string;message:string}|null}
interface Scan {user:string;host:string;port:number;knownHosts:'match'|'mismatch'|'absent';knownHostsName:string;keys:{type:string;fingerprint:string;known:boolean}[]}
const key=['ssh-connections'],base='/api/ssh-connections',path=(alias:string)=>base+'/'+encodeURIComponent(alias);
export const sshConnectionsQuery=queryOptions({queryKey:key,queryFn:()=>api<List>(base),retry:false});
const states:Record<State,{label:string;tone:'ok'|'warn'|'bad'|'idle'}>={
 connected:{label:'연결됨',tone:'ok'},reconnecting:{label:'재연결 중',tone:'warn'},off:{label:'꺼짐',tone:'idle'},auth:{label:'인증 필요',tone:'warn'},
 hostkey:{label:'호스트 키 확인 필요',tone:'bad'},offline:{label:'연결 안 됨',tone:'bad'},unchecked:{label:'확인 전',tone:'idle'},unreadable:{label:'상태 확인 불가',tone:'bad'},
};
const address=(target:SshConnection['target'])=>target?target.user+'@'+(target.host.includes(':')?'['+target.host+']':target.host)+(target.port!==22?':'+target.port:''):'';

function Dialog({title,busy=false,onClose,children}:{title:string;busy?:boolean;onClose:()=>void;children:ReactNode}){
 const ref=useRef<HTMLDialogElement>(null),id=useId();
 useEffect(()=>{const node=ref.current;if(node&&!node.open)node.showModal();return ()=>{if(node?.open)node.close();};},[]);
 return <dialog ref={ref} className="sshc-dialog" aria-labelledby={id} onCancel={event=>{event.preventDefault();if(!busy)onClose();}}>
  <header><h2 id={id}>{title}</h2><button type="button" className="mac-icon-button sshc-close" aria-label="닫기" disabled={busy} onClick={onClose}>×</button></header>
  <div className="sshc-dialog-body">{children}</div>
 </dialog>;
}

const keyFileLimit=16*1024;
/** One private key by file or paste. The text stays in this form until it is sent and is cleared with the dialog. */
function KeyInput({value,onChange,replace}:{value:string;onChange:(value:string)=>void;replace:KeyInfo|null}){
 const file=useRef<HTMLInputElement>(null),[name,setName]=useState(''),[error,setError]=useState('');
 async function read(chosen:File|undefined){
  setError('');if(!chosen)return;
  if(chosen.size>keyFileLimit){setError('키 파일이 너무 큽니다 (최대 16 KB). 개인 키 파일 하나만 고르세요.');return;}
  setName(chosen.name);onChange(await chosen.text());
 }
 return <div className="sshc-key">
  {replace&&<p className="muted">저장된 키: {replace.type} <code>{replace.fingerprint}</code> · 바꿀 때만 새 키를 넣으세요.</p>}
  <div className="sshc-actions"><MacButton role="secondary" small onClick={()=>file.current?.click()}>파일 고르기…</MacButton><input ref={file} type="file" hidden aria-label="개인 키 파일" onChange={event=>{void read(event.target.files?.[0]);event.target.value='';}}/>
   {name&&<><span className="sshc-wrap">{name}</span><MacButton role="secondary" small onClick={()=>{setName('');onChange('');}}>지우기</MacButton></>}</div>
  {!name&&<label className="sshc-field"><span>또는 개인 키 붙여 넣기</span><textarea rows={4} value={value} spellCheck={false} autoComplete="off" placeholder="-----BEGIN … PRIVATE KEY-----" onChange={event=>onChange(event.target.value)}/></label>}
  <p className="muted">암호가 걸린 키는 저장하지 않습니다. 그런 키는 ssh-agent에 추가하고 "기본"을 고르세요.</p>
  {error&&<p className="error" role="alert">{error}</p>}
 </div>;
}

interface Fields {name:string;host:string;port:string;auth:'default'|'key';privateKey:string}
function ConnectionFields({value,onChange,stored}:{value:Fields;onChange:(value:Fields)=>void;stored:KeyInfo|null}){
 const set=(change:Partial<Fields>)=>onChange({...value,...change});
 return <>
  <label className="sshc-field"><span>이름</span><input required maxLength={100} value={value.name} autoComplete="off" placeholder="빌드 서버" onChange={event=>set({name:event.target.value})}/></label>
  <div className="sshc-pair">
   <label className="sshc-field"><span>호스트 이름 또는 IP</span><input required maxLength={300} value={value.host} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="user@server.example.com" onChange={event=>set({host:event.target.value})}/></label>
   <label className="sshc-field sshc-port"><span>SSH 포트</span><input inputMode="numeric" pattern="[0-9]{1,5}" maxLength={5} value={value.port} placeholder="22" onChange={event=>set({port:event.target.value})}/></label>
  </div>
  <div className="sshc-field"><span>인증</span><MacSegmented label="인증" value={value.auth} onChange={auth=>set({auth,privateKey:''})} options={[{value:'default',label:'기본'},{value:'key',label:'인증 키'}]}/></div>
  {value.auth==='default'?<p className="muted">이 컴퓨터의 ssh-agent와 SSH 키, AgentOS 키로 접속합니다.</p>:<KeyInput value={value.privateKey} onChange={privateKey=>set({privateKey})} replace={stored}/>}
 </>;
}
const targetBody=(fields:Fields)=>({host:fields.host.trim(),...fields.port?{port:Number(fields.port)}:{}});

/** The fingerprint step: nothing signs in before the owner compared it. */
function FingerprintStep({scan,keyInfo,busy,submit,onBack,onConfirm}:{scan:Scan;keyInfo:KeyInfo|null;busy:boolean;submit:string;onBack:()=>void;onConfirm:(fingerprint:string)=>void}){
 const [chosen,setChosen]=useState(scan.keys.find(item=>item.known)?.fingerprint??scan.keys[0]?.fingerprint??''),[sure,setSure]=useState(false),name=useId(),mismatch=scan.knownHosts==='mismatch',known=scan.keys.find(item=>item.fingerprint===chosen)?.known;
 return <form className="sshc-form" onSubmit={event=>{event.preventDefault();if(sure&&chosen)onConfirm(chosen);}}>
  <p className="sshc-wrap"><strong>{address(scan)}</strong>의 호스트 키입니다. 서버가 맞는지 지문으로 확인하세요.</p>
  <fieldset disabled={busy||mismatch}><legend>호스트 키 지문</legend>{scan.keys.map(item=><label key={item.fingerprint} className="sshc-check"><input type="radio" name={name} checked={chosen===item.fingerprint} onChange={()=>{setChosen(item.fingerprint);setSure(false);}}/><span>{item.type}<br/><code>{item.fingerprint}</code>{item.known&&<small> · 이 컴퓨터의 known_hosts와 같음</small>}</span></label>)}</fieldset>
  {mismatch?<div className="sshc-warning" role="alert"><p>이 컴퓨터의 known_hosts에 기록된 키와 다릅니다. 중간자 공격일 수 있어 추가할 수 없습니다. 서버를 재설치한 것이 확실하면 터미널에서 아래 명령을 실행한 뒤 다시 확인하세요.</p><CopyField label="터미널에서 실행할 명령" value={"ssh-keygen -R '"+scan.knownHostsName+"'"}/></div>
  :<label className="sshc-check"><input type="checkbox" checked={sure} disabled={busy||!chosen} onChange={event=>setSure(event.target.checked)}/><span>{known?'known_hosts에 이미 기록된 키와 같음을 확인했습니다.':<>서버 콘솔의 <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> 결과(또는 관리자가 알려 준 지문)와 같음을 확인했습니다.</>}</span></label>}
  {keyInfo&&<p className="muted sshc-wrap">인증 키: {keyInfo.type} <code>{keyInfo.fingerprint}</code></p>}
  <div className="sshc-actions sshc-end"><MacButton role="secondary" disabled={busy} onClick={onBack}>뒤로</MacButton><MacButton type="submit" disabled={busy||mismatch||!sure||!chosen}>{busy?'연결 중…':submit}</MacButton></div>
 </form>;
}
/** Saved, but the first sign-in failed: the connection is in the list, switched off. */
function SavedOff({changed,onClose}:{changed:Changed;onClose:()=>void}){
 return <div className="sshc-form"><p className="sshc-warning" role="alert">"{changed.item.name}" 연결을 저장했지만 접속하지 못해 꺼 두었습니다. {changed.error?.message}</p>
  <p className="muted">{changed.error?.code==='ssh_auth_failed'?'목록의 ⋯ 메뉴에서 "키 설치"로 공개 키를 서버에 넣거나 "편집"에서 다른 키를 고른 뒤 스위치를 켜세요.':'서버 상태를 확인한 뒤 목록에서 스위치를 켜세요.'}</p>
  <div className="sshc-actions sshc-end"><MacButton onClick={onClose}>닫기</MacButton></div></div>;
}

export function AddSshConnectionDialog({onClose,onChanged}:{onClose:()=>void;onChanged:()=>void}){
 const action=useAction(),[source,setSource]=useState<'manual'|'config'>('manual'),[fields,setFields]=useState<Fields>({name:'',host:'',port:'',auth:'default',privateKey:''});
 const [step,setStep]=useState<{scan:Scan;keyInfo:KeyInfo|null}|null>(null),[saved,setSaved]=useState<Changed|null>(null);
 async function check(event:FormEvent){
  event.preventDefault();
  await action.run(async()=>{
   if(fields.auth==='key'&&!fields.privateKey.trim())throw new Error('개인 키 파일을 고르거나 붙여 넣으세요.');
   const keyInfo=fields.auth==='key'?await api<KeyInfo>(base+'/check-key',{privateKey:fields.privateKey}):null;
   setStep({scan:await api<Scan>(base+'/scan',targetBody(fields)),keyInfo});
  });
 }
 const add=(confirmFingerprint:string)=>action.run(async()=>{
  const changed=await api<Changed>(base,{name:fields.name.trim(),...targetBody(fields),auth:fields.auth,...fields.auth==='key'?{privateKey:fields.privateKey}:{},confirmFingerprint});
  setFields({...fields,privateKey:''});onChanged();if(changed.error)setSaved(changed);else onClose();
 });
 return <Dialog title="SSH 연결 추가" busy={action.busy} onClose={onClose}>
  {saved?<SavedOff changed={saved} onClose={onClose}/>:step?<FingerprintStep scan={step.scan} keyInfo={step.keyInfo} busy={action.busy} submit="확인하고 추가" onBack={()=>setStep(null)} onConfirm={fingerprint=>void add(fingerprint)}/>:<>
   <MacSegmented label="추가 방법" value={source} onChange={setSource} options={[{value:'manual',label:'직접 입력'},{value:'config',label:'~/.ssh/config'}]}/>
   {source==='config'?<ConfigCandidates onChanged={()=>{onChanged();onClose();}}/>:<form className="sshc-form" autoComplete="off" onSubmit={event=>void check(event)}>
    <fieldset disabled={action.busy}><ConnectionFields value={fields} onChange={setFields} stored={null}/></fieldset>
    <div className="sshc-actions sshc-end"><MacButton role="secondary" disabled={action.busy} onClick={onClose}>취소</MacButton><MacButton type="submit" disabled={action.busy}>{action.busy?'확인 중…':'다음'}</MacButton></div>
   </form>}
  </>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </Dialog>;
}

function EditDialog({item,onClose,onChanged}:{item:SshConnection;onClose:()=>void;onChanged:()=>void}){
 const action=useAction(),manual=item.kind==='manual',start:Fields={name:item.name,host:item.target?item.target.user+'@'+item.target.host:'',port:item.target&&item.target.port!==22?String(item.target.port):'',auth:item.auth==='key'?'key':'default',privateKey:''};
 const [fields,setFields]=useState(start),[workRoot,setWorkRoot]=useState(item.dev?.workRoot??''),[full,setFull]=useState(item.dev?.sandboxFull===true),[scan,setScan]=useState<Scan|null>(null),[saved,setSaved]=useState<Changed|null>(null);
 const target=targetBody(fields),moved=manual&&(target.host.replace(/^.*@/,'')!==item.target?.host||(target.port??22)!==item.target?.port);
 const save=(confirmFingerprint?:string)=>action.run(async()=>{
  const signIn=manual&&(moved||fields.host!==start.host||fields.auth!==start.auth||!!fields.privateKey.trim());
  const body={...fields.name.trim()!==item.name?{name:fields.name.trim()}:{},...signIn?{host:target.host,port:target.port??22,auth:fields.auth,...fields.privateKey.trim()?{privateKey:fields.privateKey}:{},...confirmFingerprint?{confirmFingerprint}:{}}:{},...item.dev&&workRoot.trim()!==item.dev.workRoot?{workRoot:workRoot.trim()}:{},...item.dev&&full!==(item.dev.sandboxFull===true)?{sandboxFull:full}:{}};
  const changed=await api<Changed>(path(item.alias),body,'PATCH');setFields({...fields,privateKey:''});onChanged();if(changed.error)setSaved(changed);else onClose();
 });
 return <Dialog title={'"'+item.name+'" 편집'} busy={action.busy} onClose={onClose}>
  {saved?<SavedOff changed={saved} onClose={onClose}/>:scan?<FingerprintStep scan={scan} keyInfo={null} busy={action.busy} submit="확인하고 저장" onBack={()=>setScan(null)} onConfirm={fingerprint=>void save(fingerprint)}/>
  :<form className="sshc-form" autoComplete="off" onSubmit={event=>{event.preventDefault();if(moved)void action.run(async()=>setScan(await api<Scan>(base+'/scan',target)));else void save();}}>
   <fieldset disabled={action.busy}>
    {manual?<ConnectionFields value={fields} onChange={setFields} stored={item.key}/>:<><label className="sshc-field"><span>이름</span><input required maxLength={100} value={fields.name} onChange={event=>setFields({...fields,name:event.target.value})}/></label>
     <p className="muted sshc-wrap">{address(item.target)} · {item.kind==='config'?'주소와 키는 ~/.ssh/config에서 바꿉니다.':'주소를 바꾸려면 삭제한 뒤 다시 추가하세요.'}</p></>}
    {item.dev&&<><label className="sshc-field"><span>작업 폴더</span><input required maxLength={512} value={workRoot} spellCheck={false} onChange={event=>setWorkRoot(event.target.value)}/></label>
     <label className="sshc-check"><input type="checkbox" checked={full} onChange={event=>setFull(event.target.checked)}/><span>전체 권한 샌드박스로 허용<br/><small className="muted">/sandbox {item.alias} 대화에서 셸과 파일 작업을 확인 없이 실행합니다.</small></span></label></>}
   </fieldset>
   {item.fingerprint&&<p className="muted sshc-wrap">고정한 호스트 키 <code>{item.fingerprint}</code></p>}
   {item.dev&&<FactsLine facts={item.dev.facts} status={item.dev.status}/>}
   <div className="sshc-actions sshc-end"><MacButton role="secondary" disabled={action.busy} onClick={onClose}>취소</MacButton><MacButton type="submit" disabled={action.busy}>{action.busy?'저장 중…':moved?'다음':'저장'}</MacButton></div>
  </form>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </Dialog>;
}

type Panel={kind:'edit'}|{kind:'install'}|{kind:'delete'}|{kind:'probe';probe:Probe};
function Row({item,onChanged}:{item:SshConnection;onChanged:()=>void}){
 const action=useAction(),[panel,setPanel]=useState<Panel|null>(null),[notice,setNotice]=useState(''),menu=useRef<HTMLDetailsElement>(null),nameId=useId();
 const state=states[item.state],live=item.dev?.connection?.state,close=()=>{if(menu.current)menu.current.open=false;};
 const change=(work:()=>Promise<Changed>)=>action.run(async()=>{setNotice('');try{const {error}=await work();if(error)throw new Error(error.message);}finally{onChanged();}});
 const test=()=>action.run(async()=>{
  setNotice('');
  try{
   const result=await api<{kind:'dev';probe:Probe}|{kind:'server';result:{ok:boolean;message:string|null}}>(path(item.alias)+'/test',{});
   if(result.kind==='dev'){if(result.probe.hostKey.state==='pinned'&&result.probe.facts)setNotice('접속했습니다 · '+(result.probe.facts.osVersion||result.probe.facts.os));else setPanel({kind:'probe',probe:result.probe});}
   else if(result.result.ok)setNotice('접속했습니다.');else throw new Error(result.result.message??'접속하지 못했습니다.');
  }finally{onChanged();}
 });
 // A host key that needs a look is shown before anything is switched on.
 const toggle=(enabled:boolean)=>void(enabled&&(!item.fingerprint||item.state==='hostkey')&&item.dev?test():change(()=>api<Changed>(path(item.alias)+'/switch',{enabled})));
 const entry=(label:string,run:()=>void,danger=false)=><li role="none"><button type="button" role="menuitem" className={danger?'danger':undefined} disabled={action.busy} onClick={()=>{close();run();}}>{label}</button></li>;
 return <li className="sshc-row" data-connection={item.alias}>
  <div className="sshc-line">
   <MacToggle checked={item.enabled} disabled={action.busy||item.state==='unreadable'} labelledBy={nameId} onChange={toggle}/>
   <div className="sshc-text"><strong id={nameId}>{item.name}</strong><small className="muted sshc-wrap">{address(item.target)}{item.alias!==item.name&&<> · {item.alias}</>}</small></div>
   <span className="sshc-state" title={item.checkedAt?'마지막 확인 '+when(item.checkedAt):undefined}><i className={'sshc-dot is-'+state.tone} aria-hidden="true"/>{action.busy?'확인 중…':state.label}</span>
   <details ref={menu} className="sshc-menu" onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))close();}} onKeyDown={event=>{if(event.key==='Escape'){close();menu.current?.querySelector('summary')?.focus();}}}>
    <summary aria-label={item.name+' 메뉴'}>⋯</summary>
    <ul role="menu" aria-label={item.name+' 메뉴'}>
     {entry('연결 시험',()=>void test())}
     {entry('편집…',()=>setPanel({kind:'edit'}))}
     {entry('키 설치…',()=>setPanel({kind:'install'}))}
     {item.partial&&entry('모두 켜기',()=>toggle(true))}
     {item.dev?.usable&&entry(live==='connected'||live==='reconnecting'?'연결 닫기':'연결 열기',()=>void action.run(async()=>{try{await api('/api/dev-hosts/'+encodeURIComponent(item.alias)+'/connection',{action:live==='connected'||live==='reconnecting'?'close':'open'});}finally{onChanged();}}))}
     {item.kind==='config'&&!item.server&&item.fingerprint&&entry('원격 에이전트·Docker에도 쓰기',()=>void change(()=>api<Changed>(path(item.alias)+'/server',{})))}
     {entry('삭제…',()=>setPanel({kind:'delete'}),true)}
    </ul>
   </details>
  </div>
  {item.partial&&<p className="muted">{item.partial==='server'?'원격 에이전트·SSH 명령만 켜져 있습니다. 에이전트의 원격 실행과 파일 동기화는 꺼져 있습니다.':'원격 실행과 파일 동기화만 켜져 있습니다. 원격 에이전트·SSH 명령은 꺼져 있습니다.'}</p>}
  {item.detail&&!action.error&&<p className={'sshc-wrap '+(state.tone==='bad'?'error':'muted')}>{item.detail}</p>}
  {notice&&<p role="status" className="sshc-ok">{notice}</p>}
  {action.error&&<p className="error sshc-wrap" role="alert">{action.error}</p>}
  {panel?.kind==='edit'&&<EditDialog item={item} onClose={()=>setPanel(null)} onChanged={onChanged}/>}
  {panel?.kind==='probe'&&<Dialog title={'"'+item.name+'" 연결 시험'} onClose={()=>setPanel(null)}><ProbePanel probe={panel.probe} host={item.dev??undefined} registered onSaved={()=>{setPanel(null);onChanged();}}/></Dialog>}
  {panel?.kind==='install'&&<Dialog title={'"'+item.name+'"에 키 설치'} onClose={()=>setPanel(null)}>{item.target?<SshKeyInstall host={{...item.target,...item.server?{id:item.server.id}:{},alias:item.alias,...item.fingerprint?{hostKey:{type:'',fingerprint:item.fingerprint}}:{}}} onVerified={onChanged}/>:<p className="muted">주소를 확인하지 못했습니다. ~/.ssh/config에 {item.alias} 항목이 있는지 보세요.</p>}</Dialog>}
  {panel?.kind==='delete'&&<Dialog title={'"'+item.name+'" 삭제'} busy={action.busy} onClose={()=>setPanel(null)}><div className="sshc-form">
   <p>이 연결로 하던 작업을 멈추고 고정한 호스트 키{item.key?'와 저장한 개인 키':''}를 지웁니다. 서버의 파일과 ~/.ssh는 바꾸지 않습니다.</p>
   {action.error&&<p className="error" role="alert">{action.error}</p>}
   <div className="sshc-actions sshc-end"><MacButton role="secondary" disabled={action.busy} onClick={()=>setPanel(null)}>취소</MacButton><MacButton role="destructive" disabled={action.busy} onClick={()=>void action.run(async()=>{await api(path(item.alias),undefined,'DELETE');setPanel(null);onChanged();})}>삭제</MacButton></div>
  </div></Dialog>}
 </li>;
}

export function SshConnections(){
 const cache=useQueryClient(),list=useQuery({...sshConnectionsQuery,refetchInterval:5000}),[adding,setAdding]=useState(false),[advanced,setAdvanced]=useState(false);
 const refresh=()=>void Promise.all([key,['dev-hosts'],['ssh-hosts'],['ssh-operations']].map(queryKey=>cache.invalidateQueries({queryKey})));
 return <div className="sshc">
  <div className="sshc-head"><p className="muted">에이전트는 켜진 연결만 쓸 수 있습니다.</p><MacButton onClick={()=>setAdding(true)}>추가</MacButton></div>
  {list.error?<div role="alert"><p className="error">SSH 연결을 불러오지 못했습니다: {errorText(list.error)}</p><MacButton role="secondary" onClick={()=>void list.refetch()}>다시 조회</MacButton></div>
  :!list.data?<p role="status">SSH 연결을 확인하는 중…</p>:<>
   {list.data.problem&&<p className="sshc-warning" role="alert">{list.data.problem}. 안전을 위해 모든 연결을 막았습니다. 파일을 되돌리면 자동으로 다시 읽습니다.</p>}
   {list.data.items.length?<ul className="sshc-list" aria-label="SSH 연결">{list.data.items.map(item=><Row key={item.alias} item={item} onChanged={refresh}/>)}</ul>
   :<MacEmptyState icon="terminal" title="SSH 연결이 없습니다">"추가"를 눌러 서버를 등록하세요.</MacEmptyState>}
  </>}
  <p className="muted sshc-note">끄면 하던 원격 작업도 멈춥니다. 단, 에이전트가 이 컴퓨터에서 직접 실행하는 ssh·scp·rsync·git은 명령에 꺼진 서버가 보일 때만 거절합니다. 스크립트나 다른 프로그램을 거친 접속까지 막지는 못합니다.</p>
  <details className="sshc-advanced" onToggle={event=>setAdvanced(event.currentTarget.open)}><summary>고급</summary>{advanced&&<div className="sshc-advanced-body"><SshAdvanced/><LocalComputer/></div>}</details>
  {adding&&<AddSshConnectionDialog onClose={()=>setAdding(false)} onChanged={refresh}/>}
 </div>;
}
