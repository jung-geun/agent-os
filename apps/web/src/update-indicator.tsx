import {useEffect,useState} from 'react';
import {updateSettingsPath} from './plugins/agent-update/status.ts';
import {indicatorOf,useUpdateWatch,useVersionChange} from './update-watch.ts';
import {reloadForVersion} from './web-version.ts';
import type {WebAppId} from './web-desktop-context.tsx';
import './update-indicator.css';

const seenKey='agentos:update-seen';
const readSeen=()=>{try{return window.sessionStorage.getItem(seenKey);}catch{return null;}};

/**
 * The menu bar's word on an update of AgentOS itself: where it is, then how it ended; a click opens 설정 › 업데이트. Absent when there is
 * nothing to say. It is mounted as long as the desktop is, so it is also what reloads the page — once — when another version answers.
 */
export function UpdateIndicator({openApp,enabled=true}:{openApp:(app:WebAppId,path?:string)=>void;enabled?:boolean}){
 const watch=useUpdateWatch({enabled}),changed=useVersionChange(watch.view),[seen,setSeen]=useState(readSeen);
 useEffect(()=>{if(changed)reloadForVersion(changed);},[changed]);
 const shown=indicatorOf(watch,seen);
 if(!shown)return null;
 const open=()=>{
  const update=watch.view?.update;
  if(update&&update.state!=='running'){try{window.sessionStorage.setItem(seenKey,update.id);}catch{/* storage blocked: it goes after ten minutes */}setSeen(update.id);}
  openApp('control-panel',updateSettingsPath);
 };
 return <button type="button" className="update-indicator" data-tone={shown.tone} onClick={open} aria-label={shown.name+' · 설정 › 업데이트 열기'} title={shown.name}>
  <i className="update-indicator-mark" data-measured={shown.percent!==null||undefined} style={shown.percent!==null?{'--update-part':shown.percent+'%'} as React.CSSProperties:undefined} aria-hidden="true"/>
  <span className="update-indicator-label" aria-hidden="true">{shown.label}</span>
 </button>;
}
