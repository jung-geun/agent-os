import {findCatalogModel} from '@agent-os/contracts/model-catalog';
import {Connections} from './agent-chat-settings.tsx';
import {useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ProjectHarness,ProjectRunSettings,ProjectRunSettingsView} from '@agent-os/contracts/projects';
import {effortsOf,NativeStatus} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import {errorText} from './format.ts';

export function ProjectRunSettingsPanel({projectId}:{projectId:string}){
 const [open,setOpen]=useState(false),path='/api/projects/'+projectId+'/run-settings';
 const cache=useQueryClient(),key=['projects',projectId,'run-settings'];
 const query=useQuery({queryKey:key,enabled:open,retry:false,queryFn:async()=>ProjectRunSettingsView.parse(await api(path))});
 return <details className="project-run-panel" onToggle={event=>setOpen(event.currentTarget.open)}><summary>프로젝트 설정</summary>
  {open&&(query.data?<SettingsForm path={path} initial={query.data} onSaved={saved=>{
   cache.setQueryData(key,saved);
   void Promise.all([cache.invalidateQueries({queryKey:['projects'],exact:true}),cache.invalidateQueries({queryKey:['native-agent','sessions']}),cache.invalidateQueries({queryKey:['chat-start','harness']})]);
  }}/>:query.error?<p role="alert">{errorText(query.error)}</p>:<p role="status">불러오는 중…</p>)}
 </details>;
}
function SettingsForm({initial,path,onSaved}:{initial:ProjectRunSettingsView;path:string;onSaved:(saved:ProjectRunSettingsView)=>void}){
 const d=initial.defaults,[working,setWorking]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState(''),[kind,setKind]=useState(d.environment?.kind??''),
  [folder,setFolder]=useState(d.workDir??''),[repo,setRepo]=useState(d.repository??''),[allowed,setAllowed]=useState(d.allowedHarnesses??[]),[preferred,setPreferred]=useState<''|(typeof ProjectHarness.options)[number]>(d.preferredHarness??'');
 const [connectionId,setConnectionId]=useState(d.model?.connectionId??''),[modelId,setModelId]=useState(d.model?.model??''),[effort,setEffort]=useState(d.effort??'');
 const connections=useQuery({queryKey:['native-agent','connections'],queryFn:async()=>Connections.parse(await api('/api/model-connections')),retry:false});
 const config=useQuery({queryKey:['project-run-default-model'],queryFn:async()=>NativeStatus.parse(await api('/api/native-agent')).config,retry:false});
 const connection=connections.data?.items.find(item=>item.id===(connectionId.trim()||config.data?.connectionId));
 const spec=findCatalogModel(connection?.models??[],modelId.trim()||config.data?.model);
 const levels=spec?['auto',...effortsOf(spec)]:['auto'];
 const effortValue=levels.includes(effort)?effort:'';
 const remote=kind==='dev-host'||kind==='sandbox';
 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const data=new FormData(event.currentTarget),value=(key:string)=>String(data.get(key)??'').trim()||undefined;
  setWorking(true);setMessage('');setError('');
  try{
   const model=value('model'),connectionId=value('connection');
   const settings=ProjectRunSettings.parse({name:value('name'),defaults:{workDir:value('workDir'),repository:value('repository'),branch:value('branch'),environment:kind?{kind,...remote?{host:value('host')}:{} }:undefined,
    allowedHarnesses:!remote&&allowed.length?allowed:undefined,preferredHarness:remote?undefined:preferred||undefined,model:model||connectionId?{connectionId,model}:undefined,effort:effortValue||undefined,instructions:value('instructions'),shareInstructions:data.has('share')||undefined}});
   const saved=ProjectRunSettingsView.parse(await api(path,settings,'PUT'));
   setFolder(saved.defaults.workDir??'');setRepo(saved.defaults.repository??'');
   if(remote){setAllowed([]);setPreferred('');}
   onSaved(saved);setMessage('프로젝트 설정을 저장했습니다.');
  }catch(reason){setError(errorText(reason));}finally{setWorking(false);}
 }
 return <form className="project-run-settings" onSubmit={submit}>
  <label>프로젝트 이름<input name="name" defaultValue={initial.name} required maxLength={80}/></label>
  <label>실행 환경<select name="environment" value={kind} onChange={event=>setKind(event.target.value as typeof kind)}><option value="">기본값</option><option value="local">이 컴퓨터</option><option value="dev-host">개발 컴퓨터 (명령만)</option><option value="sandbox">샌드박스 (명령과 파일)</option></select></label>
  {remote&&<label>컴퓨터 별칭<input name="host" maxLength={63} defaultValue={d.environment&&'host' in d.environment?d.environment.host:''} required/></label>}
  <label>작업 폴더<input name="workDir" value={folder} onChange={event=>setFolder(event.target.value)} placeholder="절대 경로" maxLength={4096}/></label>
  {initial.suggestions.workDir&&!folder&&!remote&&<button type="button" onClick={()=>setFolder(initial.suggestions.workDir!)}>제안된 폴더 쓰기: {initial.suggestions.workDir}</button>}
  <label>저장소<input name="repository" maxLength={500} value={repo} onChange={event=>setRepo(event.target.value)}/></label>
  {initial.suggestions.repository&&!repo&&<button type="button" onClick={()=>setRepo(initial.suggestions.repository!)}>제안된 저장소 쓰기: {initial.suggestions.repository}</button>}
  <label>브랜치<input name="branch" maxLength={200} defaultValue={d.branch}/></label>
  {remote?<p>원격 실행에는 네이티브 하니스만 씁니다.</p>:<>
   <fieldset><legend>허용 하니스 (선택하지 않으면 모두 허용)</legend>{ProjectHarness.options.map(h=><label key={h}><input type="checkbox" value={h} checked={allowed.includes(h)} onChange={event=>{
    const next=event.target.checked?[...allowed,h]:allowed.filter(item=>item!==h);
    setAllowed(next);if(preferred&&next.length&&!next.includes(preferred))setPreferred('');
   }}/>{h}</label>)}</fieldset>
   <label>선호 하니스<select name="preferred" value={preferred} onChange={event=>setPreferred(event.target.value as typeof preferred)}><option value="">기본값</option>{ProjectHarness.options.filter(h=>!allowed.length||allowed.includes(h)).map(h=><option key={h}>{h}</option>)}</select></label>
  </>}
  <label>모델 연결 ID<input name="connection" value={connectionId} onChange={event=>setConnectionId(event.target.value)}/></label>
  <label>모델 ID<input name="model" value={modelId} onChange={event=>setModelId(event.target.value)}/></label>
  <label>추론 강도<select name="effort" value={effortValue} onChange={event=>setEffort(event.target.value)}><option value="">기본값</option>{levels.map(e=><option key={e}>{e}</option>)}</select></label>
  <label className="project-setting-check"><input type="checkbox" name="share" defaultChecked={d.shareInstructions}/>메신저 참여자와 이 지침 공유</label>
  <label>프로젝트 지침<textarea name="instructions" rows={4} maxLength={8192} defaultValue={d.instructions}/></label>
  {error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
  <button type="submit" disabled={working}>저장</button>
 </form>;
}
