import {useEffect,useId,useRef,useState} from 'react';
import {MacButton} from './mac-app/index.ts';
import type {FormEvent} from 'react';
import {useMutation} from '@tanstack/react-query';
import {DockerPrunePreview,DockerPruneApplyResult,dockerPruneConfirmation,type DockerEndpointRef,type DockerPruneCandidate,type DockerPruneKind,type DockerPruneScope} from '@agent-os/contracts/docker-host';
import {ApiError,api} from './api.ts';
import {dockerError} from './docker-query.ts';
import {EndpointBadge} from './docker-host-endpoints.tsx';

const scopes:{id:DockerPruneScope;label:string;help:string}[]=[
 {id:'system',label:'시스템',help:'중지된 컨테이너, 사용하지 않는 네트워크, 태그 없는 이미지를 한 번에 정리합니다. 볼륨과 빌드 캐시는 명시적으로 포함할 때만 대상입니다.'},
 {id:'containers',label:'컨테이너',help:'중지된(created·exited·dead) 컨테이너만 대상입니다.'},
 {id:'images',label:'이미지',help:'기본은 태그 없는(dangling) 이미지입니다. 컨테이너가 참조하는 이미지는 제외합니다.'},
 {id:'networks',label:'네트워크',help:'컨테이너가 연결되지 않은 사용자 네트워크만 대상입니다. bridge·host·none은 제외합니다.'},
 {id:'volumes',label:'볼륨',help:'어떤 컨테이너도 마운트하지 않은 볼륨만 대상입니다. 볼륨 삭제는 데이터를 영구히 지웁니다.'},
 {id:'build-cache',label:'빌드 캐시',help:'사용 중이 아닌 BuildKit 캐시 레코드를 하나씩 ID로 삭제합니다.'},
];
const kinds:Record<DockerPruneKind,string>={container:'컨테이너',network:'네트워크',volume:'볼륨',image:'이미지','build-cache':'빌드 캐시'};
const outcomes={applied:'삭제됨',skipped:'건너뜀',uncertain:'불확실'} as const;
const format=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
const bytes=(value:number)=>value>=1024**3?format.format(value/1024**3)+' GiB':value>=1024**2?format.format(value/1024**2)+' MiB':format.format(value/1024)+' KiB';
const keyOf=(candidate:Pick<DockerPruneCandidate,'kind'|'id'>)=>candidate.kind+':'+candidate.id;

/** Preview → explicit per-item selection → typed confirmation → per-item results. Nothing is deleted without all four. */
export function DockerPrunePanel({endpoint,blocked,onApplied}:{endpoint:DockerEndpointRef;blocked:boolean;onApplied:()=>void}){
 const id=useId(),sending=useRef(false);
 const [scope,setScope]=useState<DockerPruneScope>('system'),[includeVolumes,setIncludeVolumes]=useState(false),[allImages,setAllImages]=useState(false),[includeBuildCache,setIncludeBuildCache]=useState(false);
 const [preview,setPreview]=useState<DockerPrunePreview|null>(null),[selection,setSelection]=useState<ReadonlySet<string>>(new Set()),[confirmation,setConfirmation]=useState(''),[result,setResult]=useState<DockerPruneApplyResult|null>(null),[error,setError]=useState('');
 // Any option or engine change invalidates the candidates the owner reviewed.
 useEffect(()=>{setPreview(null);setSelection(new Set());setConfirmation('');},[scope,includeVolumes,allImages,includeBuildCache,endpoint.id]);
 const volumesAllowed=scope==='system'||scope==='volumes',imagesAllowed=scope==='system'||scope==='images';
 const compute=useMutation({retry:false,
  mutationFn:async()=>DockerPrunePreview.parse(await api('/api/docker/host/prune/preview',{scope,includeVolumes:volumesAllowed&&includeVolumes,allImages:imagesAllowed&&allImages,includeBuildCache:scope==='system'&&includeBuildCache})),
  onMutate:()=>{setError('');setResult(null);setConfirmation('');},
  onSuccess:value=>{setPreview(value);setSelection(new Set(value.candidates.filter(candidate=>candidate.defaultSelected).map(keyOf)));},
  onError:value=>setError(dockerError(value)+' 미리보기를 만들지 못해 아무것도 삭제하지 않았습니다.')});
 const apply=useMutation({retry:false,
  mutationFn:async(input:{preview:DockerPrunePreview;items:DockerPruneCandidate[];confirmation:string})=>DockerPruneApplyResult.parse(await api('/api/docker/host/prune/apply',{digest:input.preview.digest,endpointId:input.preview.endpoint.id,items:input.items.map(({kind,id,identity})=>({kind,id,identity})),confirmation:input.confirmation})),
  onMutate:()=>setError(''),
  onSuccess:value=>{setResult(value);setPreview(null);setSelection(new Set());setConfirmation('');},
  onError:value=>setError(value instanceof ApiError&&value.status>=400&&value.status<500?dockerError(value)+' 아무것도 삭제하지 않았습니다. 필요하면 미리보기를 다시 만드세요.':'정리 응답을 확인하지 못했습니다. 일부 항목의 적용 여부가 불확실하며 자동 재전송하지 않았습니다. 새 미리보기로 실제 상태를 확인하세요.'),
  onSettled:()=>{sending.current=false;onApplied();}});
 const selected=preview?.candidates.filter(candidate=>selection.has(keyOf(candidate)))??[];
 const sized=selected.filter(candidate=>candidate.kind!=='network'),selectedBytes=sized.reduce((sum,candidate)=>sum+(candidate.sizeBytes??0),0),unknown=sized.filter(candidate=>candidate.sizeBytes===null).length;
 const volumeCandidates=preview?.candidates.filter(candidate=>candidate.kind==='volume')??[],selectedVolumes=selected.filter(candidate=>candidate.kind==='volume').length;
 const phrase=dockerPruneConfirmation(endpoint.name,selected.length,selectedVolumes),busy=blocked||compute.isPending||apply.isPending;
 const toggle=(candidate:DockerPruneCandidate)=>setSelection(current=>{const next=new Set(current),key=keyOf(candidate);if(next.has(key))next.delete(key);else next.add(key);return next;});
 function submit(event:FormEvent){event.preventDefault();if(!preview||busy||sending.current||!selected.length||confirmation!==phrase)return;sending.current=true;apply.mutate({preview,items:selected,confirmation});}
 return <section className="docker-prune" aria-labelledby={id+'-title'}>
  <header><h3 id={id+'-title'}>사용하지 않는 리소스 정리</h3><p className="docker-help">엔진의 일괄 prune API는 호출하지 않습니다. 같은 표본에서 후보를 계산하고, 선택한 항목만 다시 확인한 뒤 전체 ID로 하나씩 삭제합니다. 응답이 불확실하면 남은 항목을 시도하지 않고 자동 재시도하지 않습니다.</p></header>
  <p className={'docker-prune-target'+(endpoint.isDefault?'':' is-external')}>대상 엔진 <strong>{endpoint.name}</strong> <EndpointBadge endpoint={endpoint}/>{!endpoint.isDefault&&' · 외부 엔진입니다. 원격에는 AgentOS 라벨이 없을 수 있으니 목록을 직접 확인하세요.'}</p>
  <fieldset className="docker-prune-scope" disabled={busy}><legend>정리 범위</legend><div className="docker-tabs">{scopes.map(entry=><button key={entry.id} type="button" aria-pressed={scope===entry.id} onClick={()=>setScope(entry.id)}>{entry.label}</button>)}</div><p className="docker-help">{scopes.find(entry=>entry.id===scope)!.help}</p></fieldset>
  <div className="docker-prune-options">
   {volumesAllowed&&<label className="docker-prune-danger"><input type="checkbox" checked={includeVolumes} disabled={busy} onChange={event=>setIncludeVolumes(event.target.checked)}/><span><strong>볼륨 포함 (위험)</strong> 마운트되지 않은 볼륨을 후보에 넣습니다. 삭제된 볼륨 데이터는 복구할 수 없습니다. 볼륨은 기본 선택하지 않으며(Docker가 익명으로 표시했고 어떤 컨테이너도 참조하지 않는 볼륨만 예외), 선택한 볼륨 수가 확인 문구에 따로 들어갑니다.</span></label>}
   {imagesAllowed&&<label className="docker-prune-danger"><input type="checkbox" checked={allImages} disabled={busy} onChange={event=>setAllImages(event.target.checked)}/><span><strong>사용하지 않는 모든 이미지 (위험)</strong> 태그가 있어도 컨테이너가 참조하지 않으면 후보에 넣습니다. 다시 쓰려면 pull 또는 build가 필요합니다.</span></label>}
   {scope==='system'&&<label><input type="checkbox" checked={includeBuildCache} disabled={busy} onChange={event=>setIncludeBuildCache(event.target.checked)}/><span><strong>빌드 캐시 포함</strong> 사용 중이 아닌 빌드 캐시를 후보에 넣습니다.</span></label>}
  </div>
  <div className="docker-actions docker-prune-compute"><MacButton role="secondary" disabled={busy||scope==='volumes'&&!includeVolumes} onClick={()=>compute.mutate()}>{compute.isPending?'후보 계산 중…':preview?'미리보기 다시 계산':'미리보기 계산'}</MacButton></div>
  {scope==='volumes'&&!includeVolumes&&<p className="docker-help">볼륨 정리는 위의 ‘볼륨 포함’을 명시적으로 선택해야 계산할 수 있습니다.</p>}
  {error&&<p className="docker-notice is-error" role="alert">{error}</p>}
  {preview&&<>
   {preview.warnings.map(warning=><p key={warning} className="docker-notice" role="status">{warning}</p>)}
   <dl className="docker-summary docker-prune-summary"><div><dt>후보 / 선택</dt><dd>{preview.candidates.length}개 / {selected.length}개</dd></div><div><dt>선택 항목 예상 회수량</dt><dd className={preview.sizeReport==='complete'&&!unknown?'':'is-warning'}>{preview.sizeReport==='unavailable'?'엔진이 보고하지 않음':bytes(selectedBytes)+(unknown?` 이상 · ${unknown}개 크기 미보고`:'')}</dd><dd className="docker-disk-detail">공유 레이어는 제외한 추정치입니다. 실제 회수량은 엔진 상태에 따라 다를 수 있습니다.</dd></div><div><dt>표본 시각</dt><dd>{new Date(preview.sampledAt).toLocaleString('ko-KR')}</dd><dd className="docker-disk-detail">미리보기는 {new Date(preview.expiresAt).toLocaleTimeString('ko-KR')}까지 유효하며 한 번만 적용할 수 있습니다.</dd></div></dl>
   {!preview.candidates.length?<p className="docker-empty">정리할 후보가 없습니다.</p>:<>
    <div className="docker-actions docker-prune-bulk"><MacButton role="secondary" disabled={busy} onClick={()=>setSelection(new Set(preview.candidates.filter(candidate=>candidate.defaultSelected).map(keyOf)))}>기본 선택으로</MacButton>{volumeCandidates.length>0&&<MacButton role="destructive" disabled={busy} onClick={()=>setSelection(current=>new Set([...current,...volumeCandidates.map(keyOf)]))}>볼륨 {volumeCandidates.length}개 모두 선택</MacButton>}<MacButton role="secondary" disabled={busy} onClick={()=>setSelection(new Set())}>모두 해제</MacButton></div>
    <div className="docker-table-scroll" tabIndex={0} role="region" aria-label="정리 후보"><table className="docker-host-table docker-prune-table"><thead><tr><th scope="col"><span className="visually-hidden">선택</span></th><th scope="col">종류</th><th scope="col">이름 / ID</th><th scope="col">예상 크기</th><th scope="col">사유 / 주의</th></tr></thead><tbody>
     {preview.candidates.map(candidate=>{const key=keyOf(candidate),checked=selection.has(key),missing=candidate.dependsOn.filter(dependency=>!preview.candidates.some(item=>item.id===dependency&&selection.has(keyOf(item))));return <tr key={key} data-selected={checked}>
      <td><input type="checkbox" checked={checked} disabled={busy} onChange={()=>toggle(candidate)} aria-label={`${kinds[candidate.kind]} ${candidate.name} 선택`}/></td>
      <td>{kinds[candidate.kind]}</td>
      <td><code>{candidate.name}</code><code className="docker-cell-secondary">{candidate.id}</code></td>
      <td className="docker-numeric">{candidate.kind==='network'?'해당 없음':candidate.sizeBytes===null?'측정 불가':bytes(candidate.sizeBytes)}</td>
      <td>{candidate.reason}{candidate.foreign&&<span className="docker-cell-secondary docker-prune-warning">다른 프로젝트의 워크로드로 보여 기본 선택하지 않았습니다.</span>}{candidate.warning&&<span className="docker-cell-secondary docker-prune-warning">{candidate.warning}</span>}{checked&&missing.length>0&&<span className="docker-cell-secondary docker-prune-warning">이 항목을 쓰는 중지 컨테이너 {missing.length}개도 선택해야 삭제됩니다.</span>}</td>
     </tr>;})}
    </tbody></table></div>
    <form className="docker-prune-confirm" onSubmit={submit}>
     <label htmlFor={id+'-confirm'}>엔진 이름과 선택 개수를 확인하는 문구를 정확히 입력하세요: <code>{phrase}</code></label>
     <input id={id+'-confirm'} value={confirmation} onChange={event=>setConfirmation(event.target.value)} disabled={busy||!selected.length} autoComplete="off" spellCheck={false}/>
     <div className="docker-actions"><MacButton role="destructive" type="submit" disabled={busy||!selected.length||confirmation!==phrase}>{apply.isPending?'삭제하고 확인하는 중…':`선택한 ${selected.length}개 삭제`}</MacButton></div>
    </form>
   </>}
   {preview.excluded.length>0&&<details className="docker-prune-excluded"><summary>보호 대상이거나 사용 중이라 제외한 항목 {preview.excluded.length}개</summary><ul>{preview.excluded.map(item=><li key={item.kind+':'+item.id}>{kinds[item.kind]} <code>{item.name}</code> · {item.reason}</li>)}</ul></details>}
  </>}
  {result&&<section className="docker-prune-results" aria-label="정리 결과" role="status">
   <h4>정리 결과 · {result.endpoint.name}</h4>
   <p>{(['applied','skipped','uncertain'] as const).map(outcome=>`${outcomes[outcome]} ${result.results.filter(item=>item.outcome===outcome).length}개`).join(' · ')}</p>
   {!result.auditRecorded&&<p className="docker-notice is-error">감사 기록 저장에 실패했습니다. 아래 결과를 따로 보관하세요.</p>}
   {result.results.some(item=>item.outcome==='uncertain')&&<p className="docker-notice is-error">불확실한 항목이 있습니다. 자동으로 재시도하지 않았습니다. 새 미리보기로 실제 상태를 확인하세요.</p>}
   <ul>{result.results.map(item=><li key={item.kind+':'+item.id} className={'is-'+item.outcome}><strong>{outcomes[item.outcome]}</strong> {kinds[item.kind]} <code>{item.name}</code>{item.estimatedBytes!==null?' · 약 '+bytes(item.estimatedBytes):''}{item.reason?' · '+item.reason:''}</li>)}</ul>
  </section>}
 </section>;
}
