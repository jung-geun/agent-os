import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {McpApprovalCards} from './mcp-approvals.tsx';
import {McpImports,McpProjectFiles} from './mcp-extras.tsx';
import {McpConnectorsPanel,type McpDialog} from './mcp-connectors.tsx';
import {GoogleClientBox} from './mcp-connector-modal.tsx';
import {ServerCard,ServerForm} from './mcp-server-parts.tsx';
import {mcpConnectorsQuery,mcpServersKey,mcpServersQuery} from './mcp-queries.ts';
import './mcp-servers.css';
import {errorText} from './format.ts';

/*
 * 도구·스킬 › MCP 서버: MCP servers whose tools the native agent gets (apps/control/src/mcp-servers.ts). The page is the 연결 panel
 * (mcp-connectors.tsx: 찾아보기 · 연결됨 · 관리, setup in dialogs); this file adds the 관리 tab: pending approvals, the server cards
 * (edit inline, test, on/off, per-tool policy), project .mcp.json files, imports and the Google OAuth client.
 * Values of environment variables and headers are write-only: the server only says a value is stored (설정됨).
 */

export {mcpServersKey,mcpServersQuery};

function ManageTab({open,notice,setNotice}:{open:(dialog:McpDialog)=>void;notice:(text:string)=>void;setNotice:(text:string)=>void}){
 const servers=useQuery(mcpServersQuery),connectors=useQuery(mcpConnectorsQuery);
 const [editing,setEditing]=useState<string|null>(null);
 const done=(text:string)=>{setEditing(null);setNotice(text);};
 return <div className="conn-manage">
  <McpApprovalCards quiet showRecent/>
  <McpProjectFiles/>
  <section className="conn-manage-servers" aria-labelledby="mcp-manage-servers-heading">
   <h3 id="mcp-manage-servers-heading">MCP 서버 목록</h3>
   {servers.isPending?<p role="status">MCP 서버 목록을 확인하는 중…</p>:servers.error?<p className="mcp-notice is-error" role="alert">MCP 서버 목록을 읽지 못했습니다. {errorText(servers.error)}</p>:<>
    {servers.data.items.length===0&&<p className="mcp-empty">등록된 MCP 서버가 없습니다.</p>}
    {servers.data.items.length>0&&<ul className="mcp-server-list">{servers.data.items.map(server=>editing===server.id?<li key={server.id} className="mcp-server is-editing"><ServerForm server={server} onDone={done}/></li>:<ServerCard key={server.id} server={server} onEdit={()=>{setNotice('');setEditing(server.id);}} onNotice={notice}/>)}</ul>}
    <div className="mcp-actions"><button type="button" onClick={()=>{setNotice('');open({kind:'add',transport:'stdio'});}}>MCP 서버 추가</button></div>
   </>}
  </section>
  <McpImports onNotice={notice}/>
  {connectors.data&&<GoogleClientBox google={connectors.data.google}/>}
 </div>;
}

export function McpServersSettings(){
 const [notice,setNotice]=useState('');
 return <section className="mcp-servers" aria-labelledby="mcp-servers-heading">
  <h2 id="mcp-servers-heading">MCP 서버</h2>
  <p>연결한 MCP 서버의 도구를 AgentOS 에이전트가 <code>mcp__서버__도구</code> 이름으로 씁니다. 서비스를 눌러 팝업에서 연결하고, 연결한 것은 “연결됨”에서 봅니다. 토큰·비밀번호는 AgentOS 비공개 저장소에만 저장되고 에이전트에게 보이지 않습니다.</p>
  {notice&&<p className="mcp-notice" role="status">{notice}</p>}
  <McpConnectorsPanel onNotice={setNotice} manage={open=><ManageTab open={open} notice={setNotice} setNotice={setNotice}/>}/>
 </section>;
}

/** The control-panel tile's live line: how many servers are on and connected. */
export function useMcpServersStatus():string{
 const query=useQuery(mcpServersQuery);
 if(query.isPending)return '상태 확인 중…';
 if(query.error||!query.data)return '상태 확인 실패';
 const items=query.data.items,on=items.filter(item=>item.enabled).length,failed=items.filter(item=>item.status.state==='error').length;
 return items.length?`켜짐 ${on}/${items.length}개`+(failed?` · 오류 ${failed}개`:''):'등록된 서버 없음';
}
