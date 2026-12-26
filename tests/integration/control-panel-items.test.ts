import {describe,expect,it} from 'vitest';
import {safeSharedPath} from '@agent-os/contracts/shared-desktop';
import {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {readFileSync} from 'node:fs';
import {controlPanelAreas,controlPanelCrossLinks,controlPanelSections,controlPanelRetiredPaths,controlPanelDetails,controlPanelGroups,controlPanelHomePaths,controlPanelItemForPath,controlPanelItems,controlPanelLinkedDetails} from '../../apps/web/src/control-panel-items.tsx';
import {applicationForPath} from '../../apps/web/src/web-desktop-apps.ts';
import {metricTabIssues,metricTabs,tabKeyTarget} from '../../apps/web/src/system-metrics-tabs.ts';

// Prior settings routes and the dedicated model-connection route remain reachable from the tile registry. A setting that moved to its
// own app (AI 프로바이더 → /model-connections) keeps its old route as a detail that points to the app.
const previouslyReachable:Record<string,string>={
 '/agent-settings/model-connections':'model-connections','/agent-settings/execution':'execution','/macos-vm':'macos-vm',
 '/settings#environment-heading':'environment','/settings#vault-heading':'vault','/settings#mcp-heading':'mcp','/settings#owner-account-heading':'account','/settings#host-settings-title':'host-tools',
 '/appearance':'appearance',
};

describe('control panel registry',()=>{
 it('lists a setting that has its own app once, as a link to that app (no second copy inside 설정)',()=>{
  for(const [id,path] of [['model-connections','/model-connections'],['tools-skills','/tools']] as const){
   const item=controlPanelItems.find(entry=>entry.id===id)!;
   expect(item.path).toBe(path);expect(item.component).toBeUndefined();
  }
  expect(controlPanelItems.some(item=>item.id==='mcp-servers')).toBe(false);
  for(const path of ['/agent-settings/model-connections','/agent-settings/mcp-servers'])expect(controlPanelLinkedDetails.some(item=>item.path===path),path).toBe(true);
 });
 it('keeps every previously reachable setting on a tile and keeps old routes stable',()=>{
  for(const [legacy,id] of Object.entries(previouslyReachable)){
   const item=controlPanelItems.find(entry=>entry.id===id);
   expect(item,legacy).toBeDefined();
   if(!legacy.includes('#'))expect(item!.path===legacy||controlPanelItemForPath(legacy)!==undefined&&applicationForPath(item!.path)!==null,legacy).toBe(true);
  }
 });
 it('redirects retired items to the home or their replacement and never lists them',()=>{
  for(const [path,to] of Object.entries(controlPanelRetiredPaths)){
   expect(controlPanelItems.some(item=>item.path===path),path).toBe(false);
   expect(controlPanelItemForPath(path)).toBeUndefined();
   expect(applicationForPath(path)).toBe('control-panel');
   expect(controlPanelDetails.some(item=>item.path===to)||controlPanelHomePaths.includes(to as never),to).toBe(true);
  }
  expect(Object.keys(controlPanelRetiredPaths).sort()).toEqual(['/agent-settings/channels','/agent-settings/openclaw','/agent-settings/providers','/agent-settings/subscriptions','/agent-settings/upgrades']);
 });
 it('every control-panel path launched from elsewhere in the UI opens a real detail, not a redirect to the tile grid',()=>{
  // Regression: the source-patch notification launched /agent-settings/source-dev, which had been retired, so the patch review was unreachable.
  const sources=['notification-center.tsx','menubar-panels.tsx','agents.tsx','desktop-applications.tsx'].map(name=>readFileSync(new URL('../../apps/web/src/'+name,import.meta.url),'utf8')).join('\n');
  const launched=[...sources.matchAll(/(?:launch|app)\('control-panel','([^'?#]+)/g)].map(match=>match[1]!);
  expect(launched).toContain('/agent-settings/source-dev');
  for(const path of launched){
   expect(controlPanelRetiredPaths[path],path).toBeUndefined();
   expect(controlPanelItemForPath(path)!==undefined||controlPanelHomePaths.includes(path as never),path).toBe(true);
  }
  for(const item of controlPanelLinkedDetails)expect(controlPanelItems.some(tile=>tile.id===item.id||tile.path===item.path),item.id).toBe(false);
 });
 it('gathers the settings that left the agent chat in 설정: 에이전트, 메신저 연결, 업데이트 (owner, 2026-12-19)',()=>{
  // Each is a detail of its own inside the settings window, so the spotlight (desktop-applications.tsx settingsDestinations) lists it too.
  for(const [id,path] of [['agent','/agent-settings/agent'],['messengers','/agent-settings/messengers'],['update','/agent-settings/update']] as const){
   const item=controlPanelItems.find(entry=>entry.id===id);
   expect(item?.path,id).toBe(path);expect(item?.component,id).toBeDefined();
   expect(applicationForPath(path)).toBe('control-panel');
   expect(controlPanelItemForPath(path)).toBe(item);
  }
  // Updating and upgrading are one screen: the old route still opens it, and its item covers both.
  expect(controlPanelRetiredPaths['/agent-settings/upgrades']).toBe('/agent-settings/update');
  for(const word of ['새 버전 확인','되돌리기','자동 업데이트','제안 승인'])expect(controlPanelItems.find(entry=>entry.id==='update')!.summary,word).toContain(word);
  const agent=controlPanelItems.find(entry=>entry.id==='agent')!;
  for(const word of ['기본 모델','추론 강도','작업 폴더 제한','빠른 모드','자동 압축','권한 모드','대기열','하위 에이전트 모델','음성'])expect(agent.summary,word).toContain(word);
  // The chat keeps no copy: its side panel imports none of these screens and has no settings view.
  const chat=['agent-chat-panel.tsx','agent-chat.tsx'].map(name=>readFileSync(new URL('../../apps/web/src/'+name,import.meta.url),'utf8')).join('\n');
  for(const gone of ['MessengerSettings','SettingsPanel','StatusStrip','VoicePanel','UpgradePanel','DiscordPanel','TelegramPanel',"'settings'"])expect(chat,gone).not.toContain(gone);
  expect(chat).toContain("agentSettingsPath='/agent-settings/agent'");
 });
 it('has the 모델 등급 table as an item of its own next to AI 프로바이더 (owner, 2026-12-20)',()=>{
  const item=controlPanelItems.find(entry=>entry.id==='model-tiers');
  expect(item).toMatchObject({title:'모델 등급',group:'에이전트',section:'모델',path:'/agent-settings/model-tiers'});
  expect(item?.component).toBeDefined();
  expect(controlPanelItems.findIndex(entry=>entry.id==='model-tiers')).toBe(controlPanelItems.findIndex(entry=>entry.id==='model-connections')+1);
  for(const word of ['light','frontier','프로바이더','시작 effort','사다리','난이도'])expect(item!.summary,word).toContain(word);
  // 설정 › 에이전트 links to it instead of repeating its rows as JSON editors.
  const agent=readFileSync(new URL('../../apps/web/src/agent-global-settings.tsx',import.meta.url),'utf8');
  const tabs=readFileSync(new URL('../../apps/web/src/settings-tabs.ts',import.meta.url),'utf8');
  expect(agent).toContain('to={modelTiersPath}');
  expect(tabs).toContain("modelTiersPath='/agent-settings/model-tiers'");
  for(const key of ['agent.modelTiers','agent.modelTierEfforts','agent.modelEscalation','agent.backgroundModel'])expect(tabs,key).toContain("'"+key+"'");
 });
 it('has CLI 계정 in the agent area, under the providers and model tiers',()=>{
  expect(controlPanelItems.find(entry=>entry.id==='cli-accounts')).toMatchObject({title:'CLI 계정',group:'에이전트',section:'모델',path:'/agent-settings/cli-accounts'});
  expect(controlPanelSections('에이전트')[0]!.items.map(item=>item.id)).toEqual(['model-connections','model-tiers','model-arena','cli-accounts']);
  expect(controlPanelItemForPath('/agent-settings/model-arena')).toMatchObject({id:'model-arena',section:'모델'});
 });
 it('splits 설정 into two areas: 에이전트 (models, providers, the agent, tools) and AgentOS (the system around it) (owner, 2026-12-20)',()=>{
  expect([...controlPanelGroups]).toEqual(['에이전트','AgentOS']);
  const area=(id:string)=>controlPanelItems.find(item=>item.id===id)?.group;
  for(const id of ['model-connections','model-tiers','agent','subagents','tools-skills','tool-permissions','web-search'])expect(area(id),id).toBe('에이전트');
  for(const id of ['update','plugins','agentos-settings','account','login-security','appearance','vault','remote-access','messengers','hooks','dev-hosts','git-sources','environment','metrics'])expect(area(id),id).toBe('AgentOS');
  // Models and providers come first in the agent area.
  expect(controlPanelSections('에이전트')[0]).toMatchObject({section:'모델'});
  expect(controlPanelSections('에이전트')[0]!.items.map(item=>item.id).slice(0,2)).toEqual(['model-connections','model-tiers']);
  // Every item sits under a caption of its own area, and every caption that has items is drawn (nothing falls out of the sidebar).
  for(const item of [...controlPanelItems,...controlPanelLinkedDetails])expect(controlPanelAreas[item.group].sections,item.id).toContain(item.section);
  const drawn=controlPanelGroups.flatMap(group=>controlPanelSections(group).flatMap(entry=>entry.items.map(item=>item.id)));
  expect(drawn.sort()).toEqual(controlPanelItems.map(item=>item.id).sort());
  // A cross-listed item names the other area and is listed there as a link only.
  for(const item of controlPanelItems.filter(entry=>entry.alsoIn))expect(item.alsoIn,item.id).not.toBe(item.group);
  for(const group of controlPanelGroups)for(const item of controlPanelCrossLinks(group))expect(item.group,item.id).not.toBe(group);
  expect(controlPanelCrossLinks('에이전트').map(item=>item.id)).toEqual(expect.arrayContaining(['agentos-settings','git-sources']));
  expect(controlPanelItemForPath('/agent-settings/git-sources')?.id).toBe('git-sources');
 });
 it('has unique tiles in known, non-empty groups',()=>{
  expect(new Set(controlPanelItems.map(item=>item.id)).size).toBe(controlPanelItems.length);
  expect(new Set(controlPanelItems.map(item=>item.path)).size).toBe(controlPanelItems.length);
  for(const item of controlPanelItems)expect(controlPanelGroups).toContain(item.group);
  for(const group of controlPanelGroups)expect(controlPanelItems.some(item=>item.group===group),group).toBe(true);
 });
 it('opens every detail inside the control-panel window on a route the shared desktop persists',()=>{
  for(const item of controlPanelDetails){
   expect(safeSharedPath(item.path,'control-panel'),item.path).toBe(item.path);
   expect(applicationForPath(item.path),item.path).toBe('control-panel');
   expect(controlPanelItemForPath(item.path)).toBe(item);
  }
  for(const path of controlPanelHomePaths){
   expect(safeSharedPath(path,'control-panel')).toBe(path);
   expect(applicationForPath(path)).toBe('control-panel');
   expect(controlPanelItemForPath(path)).toBeUndefined();
  }
 });
 it('sends tiles without a detail view to another registered app',()=>{
  for(const item of controlPanelItems.filter(entry=>!entry.component)){
   const app=applicationForPath(item.path);
   expect(app,item.path).not.toBeNull();
   expect(app).not.toBe('control-panel');
  }
 });
});

describe('resource monitor category tabs',()=>{
 it('assigns every measurable-unavailable issue and process view to exactly one tab',()=>{
  expect(new Set(metricTabs.map(tab=>tab.key)).size).toBe(metricTabs.length);
  for(const issue of SystemMetrics.shape.issues.element.options)expect(metricTabs.filter(tab=>(tab.issues as readonly string[]).includes(issue)).length,issue).toBe(1);
  expect(metricTabs.flatMap(tab=>tab.issues).length).toBe(SystemMetrics.shape.issues.element.options.length);
  for(const category of ['cpu','memory','disk','network'])expect(metricTabs.filter(tab=>tab.process===category).length,category).toBe(1);
 });
 it('flags a tab only for its own reported issues',()=>{
  const sensors=metricTabs.find(tab=>tab.key==='sensors')!;
  expect(metricTabIssues(sensors,['host_power_unavailable','compute_unavailable'])).toEqual(['host_power_unavailable']);
  expect(metricTabIssues(sensors,[])).toEqual([]);
 });
 it('wraps arrow-key selection and ignores unrelated keys',()=>{
  const count=metricTabs.length;
  expect(tabKeyTarget('ArrowRight',count-1,count)).toBe(0);
  expect(tabKeyTarget('ArrowLeft',0,count)).toBe(count-1);
  expect(tabKeyTarget('Home',3,count)).toBe(0);
  expect(tabKeyTarget('End',0,count)).toBe(count-1);
  expect(tabKeyTarget('Enter',2,count)).toBeNull();
 });
});
