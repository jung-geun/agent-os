import {useState} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import type {PluginListItem,PluginRuntimeState} from '@agent-os/contracts/plugin';
import {api} from './api.ts';
import {pluginListQuery,pluginsQueryKey} from './plugin-apps.tsx';
import {MacAppIcon,MacGroup,MacToggle} from './mac-app/index.ts';
import './plugins-panel.css';

/* 설정 앱의 "플러그인" 화면: GET /api/plugins 목록과 켜기/끄기(POST /api/plugins/:id/enable|disable). */
export const pluginStateLabels:Record<PluginRuntimeState,string>={active:'켜짐',inactive:'꺼짐',failed:'실패',blocked:'차단됨'};
export function pluginKindLabel(item:Pick<PluginListItem,'source'|'dev'>):string{return item.dev?'dev':item.source==='first-party'?'1st-party':'3rd-party';}
export function pluginToggleAction(item:Pick<PluginListItem,'enabled'>):'enable'|'disable'{return item.enabled?'disable':'enable';}
const message=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

export function PluginsPanel(){
 const client=useQueryClient();
 const list=useQuery(pluginListQuery());
 const [notice,setNotice]=useState('');
 const toggle=useMutation({
  mutationFn:(item:PluginListItem)=>api<unknown>('/api/plugins/'+encodeURIComponent(item.id)+'/'+pluginToggleAction(item),{}),
  onSuccess:(_value,item)=>{setNotice(item.name+' 플러그인을 '+(item.enabled?'껐습니다.':'켰습니다.'));void client.invalidateQueries({queryKey:pluginsQueryKey});}
 });
 const items=list.data?.items??[];
 return <section className="plugins-panel mac-pane" aria-labelledby="plugins-heading">
  <h2 id="plugins-heading">플러그인</h2>
  <p className="muted">플러그인은 앱·도구·설정을 더하는 확장입니다. 끄면 해당 앱과 도구가 바로 사라집니다.</p>
  {list.data?.devMode.active&&<p className="plugins-dev">개발 모드가 켜져 있습니다{list.data.devMode.reasons.length?': '+list.data.devMode.reasons.join(', '):''}.</p>}
  {notice&&<p className="plugins-notice" role="status">{notice}</p>}
  {toggle.error&&<p className="error" role="alert">{message(toggle.error)}</p>}
  {list.error&&<p className="error" role="alert">{message(list.error)}</p>}
  {list.isLoading&&<p className="muted">불러오는 중…</p>}
  {list.data&&!items.length&&<p className="muted">설치된 플러그인이 없습니다.</p>}
  {items.length>0&&<MacGroup title={'설치된 플러그인 '+items.length+'개'}>{items.map(item=><div key={item.id} className="mac-row plugin-card" data-state={item.state}>
   <MacAppIcon icon={item.apps.length?'launcher':'wrench'} tone={item.state==='active'?'indigo':item.state==='inactive'?'gray':'orange'} size={28}/>
   <span className="mac-row-text">
    <span className="plugin-head"><span className="mac-row-label plugin-name" id={'plugin-'+item.id}>{item.name}</span><span className="plugin-version">v{item.version}</span>
     <span className={'plugin-badge plugin-kind-'+pluginKindLabel(item).replace(/[^a-z]/g,'')}>{pluginKindLabel(item)}</span>
     <span className={'plugin-badge plugin-state-'+item.state}>{pluginStateLabels[item.state]}</span></span>
    {item.description&&<span className="mac-row-description plugin-description">{item.description}</span>}
    {item.error&&<span className="mac-row-description plugin-reason" role="note">{item.state==='blocked'?'차단 사유: ':'오류: '}{item.error}</span>}
    {item.apps.length>0&&<span className="mac-row-description plugin-meta">앱: {item.apps.map(app=>app.title).join(', ')}</span>}
    {item.capabilities.length>0&&<details className="plugin-caps"><summary>권한 {item.capabilities.length}개</summary><ul>{item.capabilities.map(cap=><li key={cap}><code>{cap}</code></li>)}</ul></details>}
   </span>
   <span className="mac-row-control"><MacToggle checked={item.enabled} labelledBy={'plugin-'+item.id} disabled={toggle.isPending&&toggle.variables?.id===item.id} onChange={()=>{setNotice('');toggle.mutate(item);}}/></span>
  </div>)}</MacGroup>}
 </section>;
}
