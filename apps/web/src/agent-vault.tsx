import {useState,type SyntheticEvent} from 'react';
import {useIsFetching,useQueryClient,type Query} from '@tanstack/react-query';
import {useSearchParams} from 'react-router';
import {AGENT_VAULT_TABS,type AgentVaultTab} from '@agent-os/contracts/shared-desktop';
import {MacIconButton,MacSourceList,MacWindow} from './mac-app/index.ts';
import {DesktopIcon} from './desktop-icons.tsx';
import type {DesktopIconName} from './web-desktop-apps.ts';
import {MemoryVaultPanel} from './memory.tsx';
import {KnowledgeVaultPanel} from './knowledge.tsx';
import {VaultJournalPanel,VaultLinksPanel,VaultNotesPanel,VaultSearchPanel,VaultStatusPanel,useVaultStatus,type VaultScope,type VaultSelection} from './agent-vault-browser.tsx';
import {VaultGraphPanel} from './agent-vault-graph.tsx';
import {VaultUploadPanel} from './agent-vault-upload.tsx';
import {VaultDreamPanel} from './agent-vault-dream.tsx';
import {VaultEmbeddingPanel,VaultUpdatePanel,VaultWikiLintPanel} from './agent-vault-maintenance.tsx';
import './agent-vault.css';

type ShownTab=Exclude<AgentVaultTab,'memory'|'knowledge'>;
const tabs:readonly (readonly [ShownTab,string])[]=[['notes','노트(지식)'],['journal','작업 기록(저널)'],['search','검색'],['links','연결'],['graph','그래프'],['import','외부 Vault 가져오기'],['status','상태'],['legacy','이전 저장소']];
const tabIcons:Record<ShownTab,DesktopIconName>={notes:'document',journal:'list',search:'search',links:'link',graph:'agent-vault',import:'upload',status:'gauge',legacy:'folder'};
/** Every query a tab reads (the vault and the old stores): the header's one reload refreshes the whole window. */
const vaultQuery=(query:Query)=>{const head=query.queryKey[0];return typeof head==='string'&&(head==='agent-vault'||head==='knowledge'||head==='ontology'||head.startsWith('owner-memory'));};
export const vaultTab=(value:string|null):AgentVaultTab=>(AGENT_VAULT_TABS as readonly string[]).includes(value??'')?value as AgentVaultTab:'notes';
/** The tab shown for a route value: the retired 메모리/지식 routes open 이전 저장소. */
export const shownVaultTab=(tab:AgentVaultTab):ShownTab=>tab==='memory'||tab==='knowledge'?'legacy':tab;

/** The old stores, kept readable and manageable under one collapsed tab; each section loads only when it is opened. */
function LegacyStores({open,recordId}:{open:'memory'|'knowledge'|null;recordId:string|null}){
 const [expanded,setExpanded]=useState({memory:open==='memory',knowledge:open==='knowledge'});
 const toggle=(key:'memory'|'knowledge')=>(event:SyntheticEvent<HTMLDetailsElement>)=>{const next=event.currentTarget.open;setExpanded(value=>value[key]===next?value:{...value,[key]:next});};
 return <section aria-labelledby="vault-legacy-heading">
  <h2 id="vault-legacy-heading">이전 저장소</h2>
  <p className="muted">Agent Vault 이전에 쓰던 공유 기억(Mem0)과 Obsidian 온톨로지 지식입니다. 지우지 않았으며 그대로 읽고 관리할 수 있습니다. Agent Vault 스킬이 없으면 에이전트는 이 저장소를 계속 씁니다. 내용을 Agent Vault로 옮기려면 ‘상태’ 탭의 ‘이전 저장소 가져오기’를 쓰세요.</p>
  <details className="vault-legacy" open={expanded.memory} onToggle={toggle('memory')}>
   <summary>이전 공유 기억 (메인 에이전트 기억 · 위키)</summary>
   {expanded.memory&&<div className="vault-legacy-body"><MemoryVaultPanel/></div>}
  </details>
  <details className="vault-legacy" open={expanded.knowledge} onToggle={toggle('knowledge')}>
   <summary>이전 지식 (Obsidian 기록 · 온톨로지)</summary>
   {expanded.knowledge&&<div className="vault-legacy-body"><KnowledgeVaultPanel recordId={recordId}/></div>}
  </details>
 </section>;
}

/**
 * Agent Vault: the owner's agent-vault skill as the default memory and knowledge base of every agent, browsed here through the
 * skill's own MCP tools: notes and knowledge documents, the work journal, search, links, the knowledge graph, the import of an
 * external vault folder uploaded from this browser, status and the one-time import of the old stores. The retired 메모리 (/memory) and 지식 (/knowledge) windows arrive as ?tab=memory and ?tab=knowledge (with a cited ?id=
 * record) and open the old stores under 이전 저장소.
 */
export function AgentVaultPage(){
 const [params,setParams]=useSearchParams(),cache=useQueryClient(),fetching=useIsFetching({predicate:vaultQuery});
 const recordId=params.get('id'),routeTab=params.has('id')?'knowledge':vaultTab(params.get('tab')),tab=shownVaultTab(routeTab);
 const status=useVaultStatus();
 const [scope,setScope]=useState<VaultScope>({space:'project',project:'agentos-agent'});
 const [selection,setSelection]=useState<VaultSelection|null>(null);
 const select=(next:ShownTab)=>{if(next!==routeTab||recordId)setParams({tab:next});};
 const showLinks=(target:VaultSelection)=>{setSelection(target);setParams({tab:'links'});};
 const missing=status.data?.state==='missing';
 const shared={status:status.data,scope,setScope,selection,select:setSelection,onLinks:showLinks};
 const sidebar=<MacSourceList label="Agent Vault 영역" selected={tab} onSelect={value=>select(value as ShownTab)} tabs={{id:value=>'vault-tab-'+value,panel:value=>'vault-panel-'+value}}
  groups={[{id:'vault',items:tabs.map(([value,label])=>({id:value,label,icon:<DesktopIcon name={tabIcons[value]} size={16}/>}))}]}/>;
 return <MacWindow title="Agent Vault" subtitle={tabs.find(([value])=>value===tab)?.[1]} sidebar={sidebar} sidebarLabel="Agent Vault 보관함"
  toolbar={<MacIconButton icon="refresh" label="새로고침" disabled={fetching>0} onClick={()=>void cache.invalidateQueries({predicate:vaultQuery})}/>}>
  <p className="vault-summary">모든 에이전트가 기본으로 쓰는 기억·지식 저장소입니다. 소유자의 agent-vault 스킬을 통해 읽고 쓰며, 에이전트는 memory_search·memory_remember·vault_read 도구로 같은 내용을 봅니다.</p>
  {missing&&<p role="status" className="vault-banner">Agent Vault 스킬을 찾지 못해 에이전트가 이전 저장소를 쓰고 있습니다. ‘상태’ 탭의 ‘Agent Vault 업데이트’에서 최신 버전을 설치하면 기본 저장소가 됩니다. 이전 내용은 ‘이전 저장소’ 탭에 있습니다.</p>}
  {status.data?.state==='unavailable'&&<p role="alert" className="error">Agent Vault에 연결하지 못했습니다: {status.data.detail}</p>}
  <div role="tabpanel" id={'vault-panel-'+tab} aria-labelledby={'vault-tab-'+tab} className="vault-panel">
   {tab==='legacy'?<LegacyStores key={routeTab+(recordId??'')} open={routeTab==='memory'||routeTab==='knowledge'?routeTab:null} recordId={recordId}/>
    :tab==='status'?<><VaultStatusPanel status={status.data} error={status.error} pending={status.isPending}/><VaultUpdatePanel/>{!missing&&<><VaultEmbeddingPanel/><VaultWikiLintPanel/><VaultDreamPanel/></>}</>
    :missing?<p className="empty">Agent Vault가 설치되어 있지 않습니다. ‘이전 저장소’ 탭에서 이전 기억과 지식을 볼 수 있습니다.</p>
    :tab==='notes'?<VaultNotesPanel {...shared}/>
    :tab==='journal'?<VaultJournalPanel {...shared}/>
    :tab==='search'?<VaultSearchPanel {...shared}/>
    :tab==='graph'?<VaultGraphPanel onLinks={showLinks}/>
    :tab==='import'?<VaultUploadPanel available={status.data?.state==='ready'}/>
    :<VaultLinksPanel selection={selection} select={target=>{setSelection(target);setParams({tab:'notes'});}}/>}
  </div>
 </MacWindow>;
}
