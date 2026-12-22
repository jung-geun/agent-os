import {describe,expect,it} from 'vitest';
import {safeSharedPath} from '@agent-os/contracts/shared-desktop';
import {agentGroupsOf,agentPlaceOfKey,agentTabOfKey,agentTabs,catalogueTabOf,catalogueTabs,matchesWords,matchingTabs,onAgentPage,settingKeyDestination} from '../../apps/web/src/settings-tabs.ts';
import {settingsCatalogue} from './settings-catalogue-fixtures.ts';

// The tabs of 설정 › 에이전트 and 설정 › 고급 설정 as data (apps/web/src/settings-tabs.ts).
const catalogue=settingsCatalogue({connectionId:'00000000-0000-4000-8000-0000000000fa',model:'fake-model'});
const rows=catalogue.groups.flatMap(group=>group.items);

describe('settings tabs',()=>{
 it('puts every agent key of the catalogue on exactly one tab of 설정 › 에이전트, and never the 모델 등급 keys',()=>{
  for(const row of rows.filter(entry=>onAgentPage(entry.key))){
   const tab=agentTabOfKey(row.key);
   expect(agentTabs.map(entry=>entry.id),row.key).toContain(tab);
  }
  for(const key of ['agent.modelTiers','agent.modelTierEfforts','agent.modelEscalation','agent.backgroundModel'])expect(agentTabOfKey(key),key).toBeNull();
  // An unnamed new key is not lost: it lands under 고급 › 그 밖의 설정; terminal keys under 도구.
  expect(agentPlaceOfKey('agent.experimentalReplay')).toEqual({tab:'advanced',title:'그 밖의 설정'});
  expect(agentPlaceOfKey('terminal.somethingNew')?.tab).toBe('tools');
  expect(agentTabOfKey('discord.enabled')).toBeNull();
  // The groups of each tab hold each shown key once.
  const shown=agentTabs.flatMap(tab=>agentGroupsOf(tab.id,rows).flatMap(group=>group.items.map(item=>item.key)));
  expect(new Set(shown).size).toBe(shown.length);
  expect(shown).toContain('agent.resetPassExpiryMinutes');
  expect(agentPlaceOfKey('agent.resetPassExpiryMinutes')).toEqual({tab:'failover',title:'한도 초기화권'});
 });
 it('sorts catalogue groups into the 고급 설정 tabs, with unknown groups under 기타',()=>{
  expect(catalogueTabOf('Discord','discord.enabled')).toBe('messengers');
  expect(catalogueTabOf('안전(guest·인젝션·유출)','safety.guestTools')).toBe('security');
  expect(catalogueTabOf('새 묶음','webSearch.x')).toBe('other');
  expect(catalogueTabOf('새 묶음','remoteVm.x')).toBe('network');
  expect(catalogueTabOf('실험','labs.newThing')).toBe('other');
  expect(new Set(catalogueTabs.map(tab=>tab.id)).size).toBe(catalogueTabs.length);
 });
 it('sends a setting key to the page and tab that edits it, on a route the shared desktop keeps',()=>{
  expect(settingKeyDestination('agent.fast','에이전트')).toEqual({path:'/agent-settings/agent#agent.fast',where:'에이전트 › 모델·추론'});
  expect(settingKeyDestination('agent.modelTiers','에이전트')).toEqual({path:'/agent-settings/model-tiers',where:'모델 등급'});
  expect(settingKeyDestination('discord.enabled','Discord')).toEqual({path:'/agent-settings/agentos-settings#discord.enabled',where:'고급 설정 › 메신저'});
  // The fragment is the tab, never stored: the saved route is the plain page.
  for(const key of ['agent.fast','discord.enabled']){
   const path=settingKeyDestination(key,'Discord').path.split('#')[0]!;
   expect(safeSharedPath(path,'control-panel')).toBe(path);
  }
 });
 it('finds tabs by their words and matches every word of a search',()=>{
  expect(matchesWords('자동 압축 compact','압축 COMPACT')).toBe(true);
  expect(matchesWords('자동 압축','압축 failover')).toBe(false);
  expect(matchingTabs('')).toEqual([]);
  expect(matchingTabs('압축').map(tab=>tab.path)).toContain('/agent-settings/agent#context');
  expect(matchingTabs('discord').map(tab=>tab.path)).toContain('/agent-settings/agentos-settings#messengers');
 });
});
