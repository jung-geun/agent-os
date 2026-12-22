import {useId} from 'react';
import {useSearchParams} from 'react-router';
import {Shell} from './shell.tsx';
import {MacSourceList,MacWindow} from './mac-app/index.ts';
import {DesktopIcon} from './desktop-icons.tsx';
import type {DesktopIconName} from './web-desktop-apps.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import './external-agents.css';
import {SshConnections} from './ssh-connections.tsx';
import {RemoteAgentsPanel} from './remote-agents.tsx';
import {AgentMigrationPanel} from './agent-migration.tsx';

/*
 * 에이전트 window: 원격 에이전트 (default; OpenClaw · Hermes · AgentOS on SSH servers, remote-agents.tsx) · 마이그레이션
 * (agent-migration.tsx) · SSH 연결 (ssh-connections.tsx). The former 호스트 에이전트 / 설정 tabs were removed with the host runtime feature.
 * Old links: ?tab=host|config fall back to 원격 에이전트; ?connection=… (a direct-address registration) opens 원격 에이전트, where the
 * legacy "직접 주소 연결 (구형)" fold lists it.
 */
type Tab='remote'|'migration'|'ssh';
const tabs:readonly Tab[]=['remote','migration','ssh'];
const tabLabels:Record<Tab,string>={remote:'원격 에이전트',migration:'마이그레이션',ssh:'SSH 연결'};
const tabIcons:Record<Tab,DesktopIconName>={remote:'external-agents',migration:'download',ssh:'terminal'};

function AgentTabs(){
 const [params,setParams]=useSearchParams(),requested=params.get('tab');
 const tab:Tab=requested==='migration'||requested==='ssh'?requested:'remote';
 const tabId=useId();
 function selectTab(next:Tab){const nextParams=new URLSearchParams(params);nextParams.delete('connection');nextParams.delete('session');if(next==='remote')nextParams.delete('tab');else nextParams.set('tab',next);setParams(nextParams,{replace:true});}
 const sidebar=<MacSourceList label="에이전트 관리" selected={tab} onSelect={value=>selectTab(value as Tab)} tabs={{id:value=>tabId+'-'+value,panel:value=>tabId+'-panel-'+value}}
  groups={[{id:'agents',items:tabs.map(value=>({id:value,label:tabLabels[value],icon:<DesktopIcon name={tabIcons[value]} size={16}/>}))}]}/>;
 return <MacWindow title="에이전트" subtitle={tabLabels[tab]} sidebar={sidebar} sidebarLabel="에이전트 사이드바"><div className="external-agents">
  <div role="tabpanel" id={tabId+'-panel-'+tab} aria-labelledby={tabId+'-'+tab} tabIndex={0}>
   {tab==='remote'?<RemoteAgentsPanel/>:tab==='migration'?<AgentMigrationPanel/>:<SshConnections/>}
  </div>
 </div></MacWindow>;
}
export function ExternalAgentsPage(){
 const desktop=useWebDesktop();
 if(desktop?.agent)return <Shell title="에이전트"><p role="status">원격 에이전트는 소유자 화면에서만 관리합니다.</p></Shell>;
 return <AgentTabs/>;
}
