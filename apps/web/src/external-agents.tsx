import {useId,type KeyboardEvent} from 'react';
import {useSearchParams} from 'react-router';
import {Shell} from './shell.tsx';
import {useWebDesktop} from './web-desktop-context.tsx';
import './external-agents.css';
import {SshHostsPanel} from './ssh-hosts.tsx';
import {RemoteAgentsPanel} from './remote-agents.tsx';
import {AgentMigrationPanel} from './agent-migration.tsx';

/*
 * 에이전트 window: 원격 에이전트 (default; OpenClaw · Hermes · AgentOS on SSH servers, remote-agents.tsx) · 마이그레이션
 * (agent-migration.tsx) · SSH 서버 (ssh-hosts.tsx). The former 호스트 에이전트 / 설정 tabs were removed with the host runtime feature.
 * Old links: ?tab=host|config fall back to 원격 에이전트; ?connection=… (a direct-address registration) opens 원격 에이전트, where the
 * legacy "직접 주소 연결 (구형)" fold lists it.
 */
type Tab='remote'|'migration'|'ssh';
const tabs:readonly Tab[]=['remote','migration','ssh'];
const tabLabels:Record<Tab,string>={remote:'원격 에이전트',migration:'마이그레이션',ssh:'SSH 서버'};

function AgentTabs(){
 const [params,setParams]=useSearchParams(),requested=params.get('tab');
 const tab:Tab=requested==='migration'||requested==='ssh'?requested:'remote';
 const tabId=useId();
 function selectTab(next:Tab){const nextParams=new URLSearchParams(params);nextParams.delete('connection');nextParams.delete('session');if(next==='remote')nextParams.delete('tab');else nextParams.set('tab',next);setParams(nextParams,{replace:true});}
 function tabKeys(event:KeyboardEvent<HTMLDivElement>){
  if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();
  const index=tabs.indexOf(tab),next=event.key==='Home'?tabs[0]!:event.key==='End'?tabs[tabs.length-1]!:tabs[(index+(event.key==='ArrowRight'?1:tabs.length-1))%tabs.length]!;
  selectTab(next);event.currentTarget.querySelector<HTMLButtonElement>('[data-tab="'+next+'"]')?.focus();
 }
 return <div className="external-agents">
  <div className="external-tabs" role="tablist" aria-label="에이전트 관리" onKeyDown={tabKeys}>
   {tabs.map(value=><button key={value} type="button" id={tabId+'-'+value} data-tab={value} role="tab" aria-controls={tabId+'-panel-'+value} aria-selected={tab===value} tabIndex={tab===value?0:-1} data-active={tab===value} onClick={()=>selectTab(value)}>{tabLabels[value]}</button>)}
  </div>
  <div role="tabpanel" id={tabId+'-panel-'+tab} aria-labelledby={tabId+'-'+tab} tabIndex={0}>
   {tab==='remote'?<RemoteAgentsPanel/>:tab==='migration'?<AgentMigrationPanel/>:<SshHostsPanel/>}
  </div>
 </div>;
}
export function ExternalAgentsPage(){
 const desktop=useWebDesktop();
 if(desktop?.agent)return <Shell title="에이전트"><p role="status">원격 에이전트는 소유자 화면에서만 관리합니다.</p></Shell>;
 return <Shell title="에이전트"><AgentTabs/></Shell>;
}
