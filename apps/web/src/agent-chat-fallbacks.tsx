import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {canonicalCatalogModelId,selectorModelOptions,type CatalogConnection,type ProviderGroup} from '@agent-os/contracts/model-catalog';
import {maxFallbacks,NativeFailoverChain,type NativeFallbacks} from '@agent-os/contracts/native-failover';
import type {NativeConfig} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';

/*
 * The model failover chain of the agent settings (native-failover.ts on the server): automatic, off (only retries on the same
 * model), or up to three models in order. The automatic chain is shown as the server would use it now.
 */
type Mode='auto'|'off'|'custom';
const modeOf=(fallbacks:NativeFallbacks|undefined):Mode=>fallbacks===undefined?'auto':fallbacks.length?'custom':'off';

export function FallbacksField<C extends CatalogConnection>({config,groups,onChange}:{config:NativeConfig;groups:readonly ProviderGroup<C>[];onChange:(fallbacks:NativeFallbacks|undefined)=>void}){
 const [draft,setDraft]=useState<{index:number;key:string}>(),[editingCustom,setEditingCustom]=useState(false);
 const mode=editingCustom?'custom':modeOf(config.fallbacks),list=config.fallbacks??[];
 const preview=useQuery({queryKey:['native-agent','fallbacks',config.connectionId,config.model],queryFn:async()=>NativeFailoverChain.parse(await api('/api/native-agent/fallbacks')),retry:false,refetchOnWindowFocus:false});
 const setMode=(next:Mode)=>{
  setDraft(undefined);setEditingCustom(next==='custom');
  onChange(next==='auto'?undefined:next==='off'?[]:list.length?list:preview.data?.chain.slice(0,1).map(({connectionId,model})=>({connectionId,model}))??[]);
 };
 const groupOf=(connectionId:string)=>groups.find(group=>group.connections.some(item=>item.id===connectionId));
 const update=(index:number,group:ProviderGroup<C>|undefined,model:string)=>{
  const option=group?selectorModelOptions(group,list[index]?.connectionId,{explicitBilling:true}).find(item=>item.value===model):undefined;
  const next=list.slice();
  if(option)next[index]={connectionId:option.connectionId,model:option.model.id};else next.splice(index,1);
  onChange(next);
 };
 const rows=mode==='custom'?[...list,...list.length<maxFallbacks?[null]:[]]:[];
 return <fieldset className="chat-fallbacks">
  <legend>장애 시 모델 전환 (failover)</legend>
  <select aria-label="전환 방식" value={mode} onChange={event=>setMode(event.target.value as Mode)}>
   <option value="auto">자동 (같은 프로바이더의 다음 모델 → 다른 프로바이더의 같은 등급)</option>
   <option value="custom">직접 지정 (최대 {maxFallbacks}개)</option>
   <option value="off">끄기 (같은 모델로 재시도만)</option>
  </select>
  {rows.map((entry,index)=>{
   const group=draft?.index===index?groups.find(item=>item.key===draft.key):entry?groupOf(entry.connectionId):undefined;
   const options=group?selectorModelOptions(group,entry?.connectionId,{explicitBilling:true}):[];
   const pinned=group?.connections.find(item=>item.id===entry?.connectionId);
   const selected=options.find(option=>option.model.id===canonicalCatalogModelId(pinned?.models??[],entry?.model)&&option.accounts.some(account=>account.id===entry?.connectionId));
   return <div key={index} className="chat-fallback-row">
    <span>{index+1}.</span>
    <select aria-label={'전환 '+(index+1)+' 프로바이더'} value={group?.key??''} onChange={event=>{const next=groups.find(item=>item.key===event.target.value);if(next?.key==='google'){setDraft({index,key:next.key});}else{setDraft(undefined);update(index,next,next?.models[0]?.id??'');}}}>
     <option value="">{entry?'빼기':'추가…'}</option>
     {groups.map(item=><option key={item.key} value={item.key}>{item.label}</option>)}
    </select>
    <select aria-label={'전환 '+(index+1)+' 모델'} value={selected?.value??''} disabled={!group} onChange={event=>{update(index,group,event.target.value);setDraft(undefined);}}>
     <option value="">모델</option>
     {options.map(({model,value,transport})=><option key={value} value={value}>{model.name??model.id}{transport?' · '+transport:''}</option>)}
    </select>
   </div>;
  })}
  {mode==='auto'&&preview.data&&<p className="muted">지금 순서 (저장된 설정 기준): {[preview.data.model,...preview.data.chain].filter(item=>item!==null).map(item=>(item.name)+(item.open?' (잠시 건너뜀)':'')).join(' → ')||'전환할 다른 모델이 없습니다'}</p>}
  <p className="muted">모델 요청이 일시적 오류(Provider returned an error, 5xx, 과부하, 시간 초과)로 실패하면 같은 모델로 2번 다시 시도한 뒤 다음 모델로 넘어가고, 대화 기록은 그대로 이어집니다. 하위 에이전트는 각 프로바이더에서 자기 등급의 모델을 씁니다. 인증·요청 오류와 예산 한도는 전환하지 않습니다.</p>
 </fieldset>;
}
