import {useEffect,useId,useLayoutEffect,useRef,useState} from 'react';
import type {FormEvent,ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {DockerContainerCreateInput,DockerJob,DockerJobList,DockerManageResult,dockerCreateWarnings,type DockerHostOverview,type DockerMountInput,type DockerPortMapping} from '@agent-os/contracts/docker-host';
import {ApiError,api} from './api.ts';
import {dockerAuthError,dockerError} from './docker-query.ts';
import {MacButton,MacIconButton} from './mac-app/index.ts';
import type {DesktopIconName} from './web-desktop-apps.ts';

/* Shared pieces of the Docker console: icons, a modal shell, confirmation, create/pull/tag/rename/connect forms, a context menu and the job tray. */

const paths:Record<string,string>={
 play:'M5 3.5v9l7.5-4.5z',stop:'M4 4h8v8H4z',restart:'M12.5 6.5A4.8 4.8 0 1 0 13 10M13 3v3.6H9.4',pause:'M5 3.5h2v9H5zM9 3.5h2v9H9z',
 trash:'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v4M9 7v4',more:'M3.5 8h.01M8 8h.01M12.5 8h.01',plus:'M8 3v10M3 8h10',refresh:'M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3',
 lock:'M5 7V5.2a3 3 0 0 1 6 0V7M4 7h8v6H4z',download:'M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10',tag:'M2.5 2.5h5l6 6-5 5-6-6zM5.2 5.2h.01',kill:'M4 4l8 8M12 4l-8 8',search:'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.6 10.6 14 14',
 update:'M8 2.5v6M5 5.5l3-3 3 3M3 10.5v3h10v-3',
};
export function Icon({name}:{name:keyof typeof paths|string}){
 const filled=name==='play'||name==='stop'||name==='pause';
 return <svg className="docker-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d={paths[name]??''} fill={filled?'currentColor':'none'} stroke={filled?'none':'currentColor'} strokeWidth={name==='more'?2.6:1.5} strokeLinecap="round" strokeLinejoin="round"/></svg>;
}
const macIcons:Record<string,DesktopIconName>={play:'play',stop:'stop',restart:'restart',pause:'pause',trash:'trash',more:'more',plus:'plus',refresh:'refresh',download:'download',kill:'close',search:'search',lock:'lock',tag:'tag'};
export function IconButton({icon,label,onClick,disabled,danger,title}:{icon:string;label:string;onClick:(event:React.MouseEvent<HTMLButtonElement>)=>void;disabled?:boolean;danger?:boolean;title?:string}){
 return <MacIconButton icon={macIcons[icon]??'more'} label={label} title={title??label} className={danger?'is-danger':undefined} disabled={disabled} onClick={event=>{event.stopPropagation();onClick(event);}}/>;
}
export const errorText=(error:unknown)=>error instanceof ApiError&&error.status>=400&&error.status<500?dockerError(error):error instanceof ApiError?dockerError(error)+' 적용 여부가 불확실하면 새로 고쳐 확인하세요. 자동으로 다시 보내지 않았습니다.':'요청 응답을 확인하지 못했습니다. 적용 여부가 불확실하며 자동으로 다시 보내지 않았습니다.';

/** Modal sheet: focus moves in, Escape cancels unless busy, focus returns to the control that opened it. */
export function Sheet({title,description,busy,wide,onClose,onSubmit,children,footer}:{title:string;description?:ReactNode;busy:boolean;wide?:boolean;onClose:()=>void;onSubmit:(event:FormEvent)=>void;children:ReactNode;footer:ReactNode}){
 const dialog=useRef<HTMLDialogElement>(null),id=useId();
 useEffect(()=>{const previous=document.activeElement,element=dialog.current;element?.showModal();return()=>{element?.close();if(previous instanceof HTMLElement&&previous.isConnected&&!previous.matches(':disabled'))previous.focus();};},[]);
 return <dialog ref={dialog} className={'docker-confirm docker-sheet'+(wide?' is-wide':'')} aria-labelledby={id+'-title'} aria-describedby={description?id+'-description':undefined} onCancel={event=>{event.preventDefault();if(!busy)onClose();}}>
  <form onSubmit={event=>{event.preventDefault();if(!busy)onSubmit(event);}}><h2 id={id+'-title'}>{title}</h2>{description&&<div id={id+'-description'} className="docker-sheet-description">{description}</div>}
   {children}<div className="docker-actions docker-sheet-footer">{footer}</div></form>
 </dialog>;
}

export interface ConfirmSpec {
 title:string;description:ReactNode;facts?:[string,ReactNode][];confirmLabel:string;danger?:boolean;
 /** Name the owner must type; always, or only while an option marked `typeToConfirm` is ticked. */
 typeName?:string;typeAlways?:boolean;
 options?:{id:string;label:string;hint?:string;typeToConfirm?:boolean}[];
 run:(options:Record<string,boolean>)=>Promise<string>;
}
export function ConfirmSheet({spec,onClose,onDone}:{spec:ConfirmSpec;onClose:()=>void;onDone:(message:string)=>void}){
 const [options,setOptions]=useState<Record<string,boolean>>({}),[typed,setTyped]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),id=useId();
 const needsName=!!spec.typeName&&(spec.typeAlways||spec.options?.some(option=>option.typeToConfirm&&options[option.id]));
 const ready=!busy&&(!needsName||typed===spec.typeName);
 async function submit(){if(!ready)return;setBusy(true);setError('');try{onDone(await spec.run(options));}catch(caught){setError(errorText(caught));setBusy(false);}}
 return <Sheet title={spec.title} description={spec.description} busy={busy} onClose={onClose} onSubmit={()=>void submit()} footer={<><MacButton role="secondary" onClick={onClose} disabled={busy}>취소</MacButton><MacButton role={spec.danger?"destructive":"primary"} type="submit" disabled={!ready}>{busy?'요청 중…':spec.confirmLabel}</MacButton></>}>
  {spec.facts&&<dl className="docker-facts">{spec.facts.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
  {spec.options?.map(option=><label key={option.id} className="docker-check"><input type="checkbox" checked={!!options[option.id]} disabled={busy} onChange={event=>setOptions({...options,[option.id]:event.target.checked})}/><span><strong>{option.label}</strong>{option.hint&&<span className="docker-help">{option.hint}</span>}</span></label>)}
  {needsName&&<><label htmlFor={id+'-name'}>확인을 위해 이름을 정확히 입력하세요: <code>{spec.typeName}</code></label><input id={id+'-name'} autoFocus autoComplete="off" spellCheck={false} value={typed} onChange={event=>setTyped(event.target.value)} disabled={busy}/></>}
  {error&&<p className="docker-notice is-error" role="alert">{error}</p>}
  <p className="docker-help">대상이 확인한 뒤 바뀌었거나 보호 대상이면 서버가 거절합니다. 응답이 불확실해도 자동으로 다시 보내지 않습니다.</p>
 </Sheet>;
}

/** Single text field sheet (rename, tag, pull, new volume) with server-side validation messages shown inline. */
export function FieldSheet({title,description,label,initial,placeholder,confirmLabel,extra,onClose,run,onDone}:{title:string;description?:ReactNode;label:string;initial?:string;placeholder?:string;confirmLabel:string;extra?:ReactNode;onClose:()=>void;run:(value:string)=>Promise<string>;onDone:(message:string)=>void}){
 const [value,setValue]=useState(initial??''),[busy,setBusy]=useState(false),[error,setError]=useState(''),id=useId();
 async function submit(){if(!value.trim()||busy)return;setBusy(true);setError('');try{onDone(await run(value.trim()));}catch(caught){setError(errorText(caught));setBusy(false);}}
 return <Sheet title={title} description={description} busy={busy} onClose={onClose} onSubmit={()=>void submit()} footer={<><MacButton role="secondary" onClick={onClose} disabled={busy}>취소</MacButton><MacButton role="primary" type="submit" disabled={busy||!value.trim()}>{busy?'요청 중…':confirmLabel}</MacButton></>}>
  <label htmlFor={id}>{label}</label><input id={id} autoFocus autoComplete="off" spellCheck={false} value={value} placeholder={placeholder} disabled={busy} onChange={event=>setValue(event.target.value)}/>
  {extra}{error&&<p className="docker-notice is-error" role="alert">{error}</p>}
 </Sheet>;
}

export function NetworkSheet({endpointId,onClose,onDone}:{endpointId:string;onClose:()=>void;onDone:(message:string)=>void}){
 const [form,setForm]=useState({name:'',driver:'bridge',subnet:'',gateway:'',internal:false,attachable:false}),[busy,setBusy]=useState(false),[error,setError]=useState(''),id=useId();
 async function submit(){
  if(busy)return;setBusy(true);setError('');
  try{const result=DockerManageResult.parse(await api('/api/docker/host/networks',{endpointId,name:form.name.trim(),driver:form.driver,subnet:form.subnet.trim()||null,gateway:form.gateway.trim()||null,internal:form.internal,attachable:form.attachable}));onDone(result.message);}
  catch(caught){setError(errorText(caught));setBusy(false);}
 }
 return <Sheet title="새 네트워크" busy={busy} onClose={onClose} onSubmit={()=>void submit()} footer={<><MacButton role="secondary" onClick={onClose} disabled={busy}>취소</MacButton><MacButton role="primary" type="submit" disabled={busy||!form.name.trim()}>{busy?'만드는 중…':'만들기'}</MacButton></>}>
  <div className="docker-form-grid">
   <label htmlFor={id+'-name'}>이름<input id={id+'-name'} autoFocus value={form.name} onChange={event=>setForm({...form,name:event.target.value})} placeholder="backend" autoComplete="off" spellCheck={false}/></label>
   <label htmlFor={id+'-driver'}>드라이버<select id={id+'-driver'} value={form.driver} onChange={event=>setForm({...form,driver:event.target.value})}><option value="bridge">bridge</option><option value="overlay">overlay (Swarm 필요)</option><option value="macvlan">macvlan</option><option value="ipvlan">ipvlan</option></select></label>
   <label htmlFor={id+'-subnet'}>서브넷 (선택)<input id={id+'-subnet'} value={form.subnet} onChange={event=>setForm({...form,subnet:event.target.value})} placeholder="172.30.0.0/16" autoComplete="off" spellCheck={false}/></label>
   <label htmlFor={id+'-gateway'}>게이트웨이 (선택)<input id={id+'-gateway'} value={form.gateway} onChange={event=>setForm({...form,gateway:event.target.value})} placeholder="172.30.0.1" autoComplete="off" spellCheck={false}/></label>
  </div>
  <label className="docker-check"><input type="checkbox" checked={form.internal} onChange={event=>setForm({...form,internal:event.target.checked})}/><span><strong>내부 전용</strong><span className="docker-help">외부 인터넷으로 나가지 못합니다.</span></span></label>
  <label className="docker-check"><input type="checkbox" checked={form.attachable} onChange={event=>setForm({...form,attachable:event.target.checked})}/><span><strong>수동 연결 허용 (attachable)</strong><span className="docker-help">overlay에서 개별 컨테이너를 붙일 수 있게 합니다.</span></span></label>
  {error&&<p className="docker-notice is-error" role="alert">{error}</p>}
 </Sheet>;
}

/** Shell-like split of one command line into argv; quotes group, backslash escapes. The server receives an argument array. */
export function splitCommand(value:string):string[]|null{
 const out:string[]=[];let current='',quote:string|null=null,started=false;
 for(let index=0;index<value.length;index++){
  const char=value[index]!;
  if(quote){if(char===quote)quote=null;else if(char==='\\'&&quote==='"'&&index+1<value.length)current+=value[++index];else current+=char;continue;}
  if(char==='"'||char==="'"){quote=char;started=true;continue;}
  if(char==='\\'&&index+1<value.length){current+=value[++index];started=true;continue;}
  if(/\s/.test(char)){if(started){out.push(current);current='';started=false;}continue;}
  current+=char;started=true;
 }
 if(quote)return null;if(started)out.push(current);return out;
}
const lines=(value:string)=>value.split('\n').map(line=>line.trim()).filter(line=>line&&!line.startsWith('#'));
type PortRow={hostIp:string;hostPort:string;containerPort:string;protocol:'tcp'|'udp'|'sctp'};
type MountRow={type:'volume'|'bind'|'tmpfs';source:string;target:string;readOnly:boolean};

/** New container: the common fields first, the rest folded under 고급. Risky host mounts must be acknowledged, as the server enforces. */
export function ContainerSheet({overview,initialImage,onClose,onStarted}:{overview:DockerHostOverview;initialImage?:string;onClose:()=>void;onStarted:(job:DockerJob)=>void}){
 const id=useId(),[busy,setBusy]=useState(false),[error,setError]=useState(''),[acknowledged,setAcknowledged]=useState(false);
 const [image,setImage]=useState(initialImage??''),[name,setName]=useState(''),[env,setEnv]=useState(''),[start,setStart]=useState(true);
 const [ports,setPorts]=useState<PortRow[]>([]),[mounts,setMounts]=useState<MountRow[]>([]);
 const [command,setCommand]=useState(''),[network,setNetwork]=useState(''),[restart,setRestart]=useState<'no'|'always'|'unless-stopped'|'on-failure'>('no'),[retries,setRetries]=useState('3'),[cpus,setCpus]=useState(''),[memory,setMemory]=useState(''),[labels,setLabels]=useState(''),[workingDir,setWorkingDir]=useState(''),[tty,setTty]=useState(false);
 const argv=splitCommand(command);
 const input={endpointId:overview.endpoint.id,image:image.trim(),name:name.trim()||null,command:argv??[],env:lines(env),
  ports:ports.filter(port=>port.containerPort.trim()).map((port):DockerPortMapping=>({containerPort:Number(port.containerPort),protocol:port.protocol,hostPort:port.hostPort.trim()?Number(port.hostPort):null,hostIp:port.hostIp.trim()||null})),
  mounts:mounts.filter(mount=>mount.target.trim()).map((mount):DockerMountInput=>mount.type==='tmpfs'?{type:'tmpfs',target:mount.target.trim()}:mount.type==='bind'?{type:'bind',source:mount.source.trim(),target:mount.target.trim(),readOnly:mount.readOnly}:{type:'volume',source:mount.source.trim()||null,target:mount.target.trim(),readOnly:mount.readOnly}),
  network:network||null,restart,maxRetries:Number(retries)||0,cpus:cpus.trim()?Number(cpus):null,memoryBytes:memory.trim()?Math.round(Number(memory)*1024*1024):null,
  labels:Object.fromEntries(lines(labels).map(line=>{const index=line.indexOf('=');return index<0?[line,'']:[line.slice(0,index),line.slice(index+1)];})),workingDir:workingDir.trim()||null,tty,start,acknowledgeRisks:acknowledged};
 const parsed=DockerContainerCreateInput.safeParse(input),warnings=dockerCreateWarnings(input);
 const issue=argv===null?'명령의 따옴표가 닫히지 않았습니다.':!parsed.success&&image.trim()?(()=>{const first=parsed.error.issues[0]!;return `${first.path.join('.')}: ${first.message}`;})():'';
 async function submit(){
  if(busy||!parsed.success||(warnings.length&&!acknowledged))return;setBusy(true);setError('');
  try{onStarted(DockerJob.parse(await api('/api/docker/host/containers',parsed.data)));}catch(caught){setError(errorText(caught));setBusy(false);}
 }
 const imageOptions=[...new Set(overview.resources.images?.flatMap(entry=>entry.tags)??[])].sort();
 return <Sheet wide title="새 컨테이너" description={<p>대상 엔진 <strong>{overview.endpoint.name}</strong>. 이미지가 없으면 먼저 받은 뒤 만듭니다.</p>} busy={busy} onClose={onClose} onSubmit={()=>void submit()}
  footer={<><MacButton role="secondary" onClick={onClose} disabled={busy}>취소</MacButton><MacButton role="primary" type="submit" disabled={busy||!parsed.success||(warnings.length>0&&!acknowledged)}>{busy?'요청 중…':start?'만들고 시작':'만들기'}</MacButton></>}>
  <div className="docker-form-grid">
   <label htmlFor={id+'-image'}>이미지<input id={id+'-image'} autoFocus list={id+'-images'} value={image} onChange={event=>setImage(event.target.value)} placeholder="nginx:1.27" autoComplete="off" spellCheck={false}/></label>
   <datalist id={id+'-images'}>{imageOptions.map(tag=><option key={tag} value={tag}/>)}</datalist>
   <label htmlFor={id+'-name'}>이름 (선택)<input id={id+'-name'} value={name} onChange={event=>setName(event.target.value)} placeholder="web" autoComplete="off" spellCheck={false}/></label>
  </div>
  <fieldset className="docker-rows"><legend>포트 매핑</legend>
   {ports.map((port,index)=><div className="docker-row-fields" key={index}>
    <input aria-label={`포트 ${index+1} 호스트 IP`} placeholder="호스트 IP (모두)" value={port.hostIp} onChange={event=>setPorts(ports.map((entry,at)=>at===index?{...entry,hostIp:event.target.value}:entry))}/>
    <input aria-label={`포트 ${index+1} 호스트 포트`} inputMode="numeric" placeholder="호스트 포트 (자동)" value={port.hostPort} onChange={event=>setPorts(ports.map((entry,at)=>at===index?{...entry,hostPort:event.target.value}:entry))}/>
    <input aria-label={`포트 ${index+1} 컨테이너 포트`} inputMode="numeric" placeholder="컨테이너 포트" value={port.containerPort} onChange={event=>setPorts(ports.map((entry,at)=>at===index?{...entry,containerPort:event.target.value}:entry))}/>
    <select aria-label={`포트 ${index+1} 프로토콜`} value={port.protocol} onChange={event=>setPorts(ports.map((entry,at)=>at===index?{...entry,protocol:event.target.value as PortRow['protocol']}:entry))}><option>tcp</option><option>udp</option><option>sctp</option></select>
    <IconButton icon="trash" label={`포트 ${index+1} 삭제`} onClick={()=>setPorts(ports.filter((_,at)=>at!==index))}/>
   </div>)}
   <MacButton role="secondary" small className="docker-add-row" onClick={()=>setPorts([...ports,{hostIp:'127.0.0.1',hostPort:'',containerPort:'',protocol:'tcp'}])}><Icon name="plus"/>포트 추가</MacButton>
  </fieldset>
  <fieldset className="docker-rows"><legend>볼륨 · 마운트</legend>
   {mounts.map((mount,index)=><div className="docker-row-fields" key={index}>
    <select aria-label={`마운트 ${index+1} 유형`} value={mount.type} onChange={event=>setMounts(mounts.map((entry,at)=>at===index?{...entry,type:event.target.value as MountRow['type']}:entry))}><option value="volume">볼륨</option><option value="bind">호스트 경로</option><option value="tmpfs">tmpfs</option></select>
    {mount.type!=='tmpfs'?<input aria-label={`마운트 ${index+1} 원본`} list={mount.type==='volume'?id+'-volumes':undefined} placeholder={mount.type==='volume'?'볼륨 이름 (비우면 익명)':'/Users/me/project'} value={mount.source} onChange={event=>setMounts(mounts.map((entry,at)=>at===index?{...entry,source:event.target.value}:entry))}/>:<span className="docker-help">메모리 임시 파일 시스템</span>}
    <input aria-label={`마운트 ${index+1} 컨테이너 경로`} placeholder="/data" value={mount.target} onChange={event=>setMounts(mounts.map((entry,at)=>at===index?{...entry,target:event.target.value}:entry))}/>
    {mount.type!=='tmpfs'?<label className="docker-check is-inline"><input type="checkbox" checked={mount.readOnly} onChange={event=>setMounts(mounts.map((entry,at)=>at===index?{...entry,readOnly:event.target.checked}:entry))}/>읽기 전용</label>:<span/>}
    <IconButton icon="trash" label={`마운트 ${index+1} 삭제`} onClick={()=>setMounts(mounts.filter((_,at)=>at!==index))}/>
   </div>)}
   <datalist id={id+'-volumes'}>{overview.resources.volumes?.map(volume=><option key={volume.name} value={volume.name}/>)}</datalist>
   <MacButton role="secondary" small className="docker-add-row" onClick={()=>setMounts([...mounts,{type:'volume',source:'',target:'',readOnly:false}])}><Icon name="plus"/>마운트 추가</MacButton>
  </fieldset>
  <label htmlFor={id+'-env'}>환경 변수 (한 줄에 KEY=value)</label><textarea id={id+'-env'} rows={3} value={env} onChange={event=>setEnv(event.target.value)} placeholder={'TZ=Asia/Seoul\nLOG_LEVEL=info'} spellCheck={false}/>
  <details className="docker-advanced"><summary>고급 설정</summary>
   <div className="docker-form-grid">
    <label htmlFor={id+'-command'}>명령 (이미지 기본값을 대신함)<input id={id+'-command'} value={command} onChange={event=>setCommand(event.target.value)} placeholder={'node server.js --port 3000'} autoComplete="off" spellCheck={false}/></label>
    <label htmlFor={id+'-workdir'}>작업 디렉터리<input id={id+'-workdir'} value={workingDir} onChange={event=>setWorkingDir(event.target.value)} placeholder="/app" autoComplete="off" spellCheck={false}/></label>
    <label htmlFor={id+'-network'}>네트워크<select id={id+'-network'} value={network} onChange={event=>setNetwork(event.target.value)}><option value="">기본 (bridge)</option>{overview.resources.networks?.filter(entry=>!entry.protectedReason||entry.name==='bridge'||entry.name==='host'||entry.name==='none').map(entry=><option key={entry.id} value={entry.name}>{entry.name} · {entry.driver}</option>)}</select></label>
    <label htmlFor={id+'-restart'}>재시작 정책<select id={id+'-restart'} value={restart} onChange={event=>setRestart(event.target.value as typeof restart)}><option value="no">재시작 안 함</option><option value="unless-stopped">직접 중지할 때까지</option><option value="always">항상</option><option value="on-failure">실패할 때만</option></select></label>
    {restart==='on-failure'&&<label htmlFor={id+'-retries'}>최대 재시도<input id={id+'-retries'} inputMode="numeric" value={retries} onChange={event=>setRetries(event.target.value)}/></label>}
    <label htmlFor={id+'-cpus'}>CPU 제한 (코어)<input id={id+'-cpus'} inputMode="decimal" value={cpus} onChange={event=>setCpus(event.target.value)} placeholder="제한 없음"/></label>
    <label htmlFor={id+'-memory'}>메모리 제한 (MiB)<input id={id+'-memory'} inputMode="numeric" value={memory} onChange={event=>setMemory(event.target.value)} placeholder="제한 없음"/></label>
   </div>
   <label htmlFor={id+'-labels'}>라벨 (한 줄에 key=value)</label><textarea id={id+'-labels'} rows={2} value={labels} onChange={event=>setLabels(event.target.value)} spellCheck={false}/>
   <label className="docker-check"><input type="checkbox" checked={tty} onChange={event=>setTty(event.target.checked)}/><span><strong>TTY 할당</strong></span></label>
  </details>
  <label className="docker-check"><input type="checkbox" checked={start} onChange={event=>setStart(event.target.checked)}/><span><strong>만든 뒤 바로 시작</strong></span></label>
  {warnings.length>0&&<div className="docker-notice is-warning" role="alert"><strong>위험한 설정</strong><ul>{warnings.map(warning=><li key={warning}>{warning}</li>)}</ul><label className="docker-check"><input type="checkbox" checked={acknowledged} onChange={event=>setAcknowledged(event.target.checked)}/><span>위험을 이해했고 이대로 만듭니다.</span></label></div>}
  {issue&&<p className="docker-field-issue" role="status">{issue}</p>}
  {error&&<p className="docker-notice is-error" role="alert">{error}</p>}
 </Sheet>;
}

export interface MenuItem {label:string;icon?:string;danger?:boolean;disabled?:boolean;title?:string;onSelect:()=>void}
/** Context menu (right click or the ⋯ button): arrow keys move, Escape or a click outside closes. */
export function ContextMenu({x,y,label,items,onClose}:{x:number;y:number;label:string;items:(MenuItem|'separator')[];onClose:()=>void}){
 const menu=useRef<HTMLMenuElement>(null),close=useRef(onClose);close.current=onClose;
 // Mounted once per opening: inventory polling re-renders must not move focus back to the first item.
 useEffect(()=>{
  const element=menu.current,previous=document.activeElement;element?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  const dismiss=()=>close.current(),away=(event:Event)=>{if(!element?.contains(event.target as Node))dismiss();};
  document.addEventListener('pointerdown',away,true);window.addEventListener('blur',dismiss);window.addEventListener('resize',dismiss);
  return()=>{document.removeEventListener('pointerdown',away,true);window.removeEventListener('blur',dismiss);window.removeEventListener('resize',dismiss);if(previous instanceof HTMLElement&&previous.isConnected&&element?.contains(document.activeElement))previous.focus();};
 },[]);
 const style={left:Math.max(8,Math.min(x,window.innerWidth-236)),top:Math.max(8,Math.min(y,window.innerHeight-items.length*34-16))};
 // A kit window's content pane contains layout, so `fixed` is relative to the pane: shift the menu back to the viewport coordinates.
 useLayoutEffect(()=>{const element=menu.current;if(!element)return;const rect=element.getBoundingClientRect(),dx=rect.left-style.left,dy=rect.top-style.top;if(Math.abs(dx)>.5||Math.abs(dy)>.5){element.style.left=style.left-dx+'px';element.style.top=style.top-dy+'px';}},[style.left,style.top]);
 return <menu ref={menu} className="docker-menu" role="menu" aria-label={label} style={style} onKeyDown={event=>{
  const buttons=[...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[])],index=buttons.indexOf(document.activeElement as HTMLButtonElement);
  if(event.key==='Escape'){event.preventDefault();onClose();}
  else if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();buttons[(index+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length]?.focus();}
 }}>{items.map((item,index)=>item==='separator'?<hr key={'s'+index}/>:<button key={item.label} type="button" role="menuitem" className={item.danger?'is-danger':undefined} disabled={item.disabled} title={item.title} onClick={()=>{onClose();item.onSelect();}}>{item.icon?<Icon name={item.icon}/>:<span className="docker-icon"/>}<span>{item.label}</span></button>)}</menu>;
}

const jobKinds:Record<DockerJob['kind'],string>={pull:'이미지 받기',create:'컨테이너 만들기',recreate:'컨테이너 갱신'};
/** Recent pull/create/update jobs with live progress; finished jobs refresh the inventory once. */
export function JobTray({visible,onFinished}:{visible:boolean;onFinished:()=>void}){
 const query=useQuery({queryKey:['docker-host','jobs'],queryFn:async()=>DockerJobList.parse(await api('/api/docker/host/jobs')),enabled:query=>visible&&!dockerAuthError(query.state.error),retry:false,refetchOnWindowFocus:false,
  refetchInterval:query=>visible&&query.state.data?.jobs.some(job=>job.state==='running')?1000:visible?10_000:false});
 const seen=useRef(new Map<string,string>());
 useEffect(()=>{let finished=false;for(const job of query.data?.jobs??[]){const before=seen.current.get(job.id);if(before==='running'&&job.state!=='running')finished=true;seen.current.set(job.id,job.state);}if(finished)onFinished();},[query.data,onFinished]);
 const jobs=query.data?.jobs.slice(0,4)??[];
 if(!jobs.length)return null;
 return <section className="docker-jobs" aria-label="Docker 작업"><h3>작업</h3><ul>{jobs.map(job=><li key={job.id} className={'is-'+job.state}>
  <div className="docker-job-head"><strong>{jobKinds[job.kind]}</strong><span>{job.state==='running'?'진행 중':job.state==='succeeded'?'완료':'실패'}</span></div>
  <code>{job.target}</code>
  {job.state==='running'&&<progress max={100} value={job.progress?.percent??undefined} aria-label={jobKinds[job.kind]+' 진행률'}/>}
  {job.state==='running'?<span className="docker-help">{job.steps.find(step=>step.state==='running')?.label??'준비 중'}{job.progress?.percent!=null?` · ${job.progress.percent}%`:''}</span>:job.message&&<span className="docker-help">{job.message}</span>}
  {job.warnings.map(warning=><span key={warning} className="docker-help is-warning">{warning}</span>)}
 </li>)}</ul></section>;
}
