import {DevPipelinePage} from './dev-pipeline.tsx';
import {TaskPipelinePage} from './task-pipeline.tsx';
import {MeetPage} from './meet-page.tsx';
import type {ReactNode} from 'react';
import {Navigate,Route,Routes,useLocation} from 'react-router';
import {useQuery} from '@tanstack/react-query';
import {PluginAppView,pluginIsLive,pluginListQuery} from './plugin-apps.tsx';
import {pluginBackedApps} from './web-desktop-apps.ts';
import type {WebAppId} from './web-desktop-context.tsx';
import {ControlPanelHome,ControlPanelLayout} from './control-panel.tsx';
import {controlPanelDetails,controlPanelHomePaths,controlPanelRetiredPaths} from './control-panel-items.tsx';
import {AgentVaultPage} from './agent-vault.tsx';
import {AgentsPage,AgentPage} from './agents.tsx';
import {TaskPage} from './tasks.tsx';
import {MacosVmPage} from './macos-vm.tsx';
import {LibraryPage} from './library.tsx';
import {TaskManagerPage} from './task-manager.tsx';
import {UsageStatsPage} from './usage-stats.tsx';
import {ActivityPage} from './activity.tsx';
import {ProjectsPage} from './projects.tsx';
import {AutomationsPage} from './automation.tsx';
import {ToolsSkillsPage} from './tools-skills.tsx';
import {FileExplorerPage} from './file-explorer.tsx';
import {DiskExplorerPage} from './disk-explorer.tsx';
import {StudioLibraryPage} from './studio-library.tsx';
import {StudioViewerPage} from './studio-viewer.tsx';
import {DockerPage} from './docker.tsx';
import {ExternalAgentsPage} from './external-agents.tsx';
import {AgentScreenMonitor} from './agent-screen-monitor.tsx';
import {AgentChatPage} from './agent-chat.tsx';
import {ModelConnectionsPage} from './model-connections.tsx';
import {AgentRoutinesPage} from './agent-routines.tsx';
/** The retired 지식 and 메모리 windows open the matching Agent Vault tab, keeping a cited knowledge record (?id=). */
function LegacyVaultRoute({tab}:{tab:'knowledge'|'memory'}){
 const id=new URLSearchParams(useLocation().search).get('id'),query=new URLSearchParams({tab});
 if(tab==='knowledge'&&id)query.set('id',id);
 return <Navigate to={'/vault?'+query} replace/>;
}
/**
 * A built-in app a plugin serves (Docker, Agent Vault): the page exactly as before while its plugin is on (or the list is still loading
 * or failed to load); the plugin notice (off, failed, not available here) once the list says the plugin is not running.
 */
function PluginBackedRoute({app,children}:{app:WebAppId;children:ReactNode}){
 const plugin=pluginBackedApps[app],list=useQuery(pluginListQuery());
 const item=plugin?list.data?.items.find(entry=>entry.id===plugin):undefined;
 return item&&!pluginIsLive(item)?<PluginAppView appId={app}/>:<>{children}</>;
}
export function AppRoutes(){return <Routes>
 <Route path="/openclaw" element={<Navigate to="/external-agents" replace/>}/>
 <Route path="/workspace" element={<Navigate to="/external-agents" replace/>}/>
 <Route path="/macos-vm" element={<MacosVmPage/>}/>
 <Route path="/external-agents" element={<ExternalAgentsPage/>}/>
 <Route path="/agent-screen" element={<AgentScreenMonitor/>}/>
 <Route path="/task-console" element={<AgentChatPage/>}/>
 <Route path="/meet" element={<MeetPage/>}/>
 <Route path="/model-connections" element={<ModelConnectionsPage/>}/>
 <Route path="/agents/routines" element={<AgentRoutinesPage/>}/>
 <Route path="/agents" element={<AgentsPage/>}/><Route path="/agents/:id" element={<AgentPage/>}/>
 <Route path="/tasks" element={<TaskPipelinePage/>}/>
 <Route path="/dev-pipeline" element={<DevPipelinePage/>}/>
 <Route path="/tasks/:id" element={<TaskPage/>}/><Route path="/library" element={<LibraryPage/>}/>
 <Route path="/system/metrics" element={<TaskManagerPage/>}/><Route path="/docker" element={<PluginBackedRoute app="docker"><DockerPage/></PluginBackedRoute>}/>
 <Route path="/stats" element={<UsageStatsPage/>}/>
 <Route path="/activity" element={<ActivityPage/>}/>
 <Route path="/projects" element={<ProjectsPage/>}/>
 <Route path="/automations" element={<AutomationsPage/>}/>
 <Route path="/tools" element={<ToolsSkillsPage/>}/>
 <Route path="/files" element={<FileExplorerPage/>}/>
 <Route path="/disk" element={<DiskExplorerPage/>}/>
 <Route path="/studio" element={<StudioLibraryPage/>}/><Route path="/studio/:id" element={<StudioViewerPage/>}/>
 <Route element={<ControlPanelLayout/>}>
  {controlPanelHomePaths.map(path=><Route key={path} path={path} element={<ControlPanelHome/>}/>)}
  {Object.entries(controlPanelRetiredPaths).map(([path,to])=><Route key={path} path={path} element={<Navigate to={to} replace/>}/>)}
  {controlPanelDetails.map(({id,path,component:Detail})=><Route key={id} path={path} element={<Detail/>}/>)}
 </Route>
 <Route path="/vault" element={<PluginBackedRoute app="agent-vault"><AgentVaultPage/></PluginBackedRoute>}/>
 <Route path="/knowledge" element={<LegacyVaultRoute tab="knowledge"/>}/><Route path="/memory" element={<LegacyVaultRoute tab="memory"/>}/>
 <Route path="/" element={null}/>
 <Route path="*" element={<section><h1>화면을 찾을 수 없습니다</h1><p>앱 실행 메뉴에서 필요한 화면을 다시 여세요.</p></section>}/>
</Routes>;}
