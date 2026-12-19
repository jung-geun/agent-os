import {useState} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {McpImportList,McpOAuthStart,McpProjectFile,McpProjectList,McpServerView,mcpImportSourceLabels,mcpOAuthStateLabels,mcpProjectStateLabels,mcpTransportLabels,type McpImportCandidate} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';
import {errorText,when,shortDateTime} from './format.ts';
import {refreshMcp} from './mcp-queries.ts';

/*
 * The parts of 설정 → MCP 서버 beside the server list (apps/control/src/mcp-servers.ts routes):
 *  - OAuth login of a remote server (status, 로그인 / 다시 로그인 / 로그아웃),
 *  - project `.mcp.json` files waiting for the owner's approval of their exact content,
 *  - servers Claude Code and Codex already know, offered for import.
 */


type RemoteServer=Extract<McpServerView,{transport:'http'|'sse'}>;
/** Starts the OAuth login of a remote server: opens the authorization page in a new window (the connector modal's main button uses it too). */
export function useMcpOAuthLogin(server:RemoteServer|null,onNotice:(text:string)=>void){
 return useMutation({retry:false,mutationFn:async()=>{if(!server)throw new Error('로그인할 서버가 없습니다.');return McpOAuthStart.parse(await api('/api/mcp-servers/'+server.id+'/oauth/start',{origin:window.location.origin}));},
  onSuccess:started=>{window.open(started.authorizationUrl,'_blank','noopener');onNotice((server?.name??'')+': 새 창에서 로그인을 마치면 이 화면에 반영됩니다 (10분 안에).');}});
}
/** `showLogin` false: only the state and 로그아웃 (the login button is the dialog's main button). */
export function McpOAuthControls({server,onNotice,showLogin=true}:{server:RemoteServer;onNotice:(text:string)=>void;showLogin?:boolean}){
 const client=useQueryClient();
 const status=server.auth??{state:'needs-login' as const,expiresAt:null,loggedInAt:null,detail:null};
 const start=useMcpOAuthLogin(server,onNotice);
 const logout=useMutation({retry:false,mutationFn:async()=>McpServerView.parse(await api('/api/mcp-servers/'+server.id+'/oauth',undefined,'DELETE')),onSuccess:async()=>{onNotice(server.name+'에서 로그아웃했습니다.');await refreshMcp(client);}});
 const busy=start.isPending||logout.isPending;
 return <div className="mcp-oauth" role="group" aria-label={server.name+' OAuth'}>
  <span className={'mcp-oauth-state is-'+status.state}>OAuth: {mcpOAuthStateLabels[status.state]}</span>
  {status.expiresAt&&<small> · 만료 {when(status.expiresAt,{empty:'',style:shortDateTime,keepRaw:false})}</small>}
  {status.detail&&<small> · {status.detail}</small>}
  {showLogin&&<button type="button" disabled={busy} onClick={()=>start.mutate()}>{start.isPending?'여는 중…':status.state==='logged-in'?'다시 로그인':'OAuth 로그인'}</button>}
  {status.state!=='needs-login'&&<button type="button" className="secondary" disabled={busy} onClick={()=>logout.mutate()}>로그아웃</button>}
  {(start.error||logout.error)&&<p className="mcp-notice is-error" role="alert">{errorText(start.error??logout.error)}</p>}
 </div>;
}

const projectKey=['mcp-project-servers'] as const;
function ProjectFile({file}:{file:McpProjectFile}){
 const client=useQueryClient();
 const [perCall,setPerCall]=useState(true);
 const decide=useMutation({retry:false,mutationFn:async(decision:'approve'|'deny'|'forget')=>McpProjectFile.parse(await api('/api/mcp/project-servers/decision',{path:file.path,hash:file.hash,decision,...decision==='approve'?{requireApproval:perCall}:{}})),
  onSettled:async()=>{await client.invalidateQueries({queryKey:projectKey});}});
 const waiting=file.state==='pending'||file.state==='changed';
 return <li className={'mcp-project is-'+file.state}>
  <p><code>{file.path}</code> <span className="mcp-project-state">{mcpProjectStateLabels[file.state]}</span>{file.decidedAt&&<small> · {when(file.decidedAt,{empty:'',style:shortDateTime,keepRaw:false})}{file.state==='approved'&&file.requireApproval?' · 호출마다 승인':''}</small>}</p>
  {file.problem&&<p className="mcp-notice is-error">{file.problem}</p>}
  <ul className="mcp-project-servers">{file.servers.map(server=><li key={server.name}><strong>{server.name}</strong> <span>{mcpTransportLabels[server.transport]}</span> <code>{server.target}</code>
   {server.env.length>0&&<small> · 환경 변수 {server.env.join(', ')}</small>}{server.headers.length>0&&<small> · 헤더 {server.headers.join(', ')}</small>}{server.problem&&<small className="is-error"> · {server.problem}</small>}</li>)}</ul>
  <small>내용 해시 {file.hash.slice(0,12)}… · 파일이 바뀌면 다시 승인해야 합니다.</small>
  <div className="mcp-actions">
   {waiting&&<label className="mcp-check"><input type="checkbox" checked={perCall} onChange={event=>setPerCall(event.target.checked)}/>도구 호출마다 승인</label>}
   {file.state!=='approved'&&<button type="button" disabled={decide.isPending||file.state==='invalid'} onClick={()=>decide.mutate('approve')}>이 내용 승인</button>}
   {file.state!=='denied'&&<button type="button" className="secondary" disabled={decide.isPending} onClick={()=>decide.mutate('deny')}>{file.state==='approved'?'승인 취소':'거절'}</button>}
   <button type="button" className="secondary" disabled={decide.isPending} onClick={()=>decide.mutate('forget')}>목록에서 지우기</button>
  </div>
  {decide.error&&<p className="mcp-notice is-error" role="alert">{errorText(decide.error)}</p>}
 </li>;
}
export function McpProjectFiles(){
 const files=useQuery({queryKey:projectKey,queryFn:async()=>McpProjectList.parse(await api('/api/mcp/project-servers')),refetchInterval:30_000});
 if(!files.data?.items.length)return null;
 const waiting=files.data.items.filter(item=>item.state==='pending'||item.state==='changed').length;
 return <section className="mcp-projects" aria-labelledby="mcp-projects-heading">
  <h3 id="mcp-projects-heading">프로젝트 .mcp.json{waiting?' · 승인 대기 '+waiting+'개':''}</h3>
  <p className="mcp-help">에이전트가 일하는 폴더의 <code>.mcp.json</code>(Claude Code 프로젝트 형식)입니다. 승인한 내용 그대로일 때만 그 서버들을 실행하고, 파일이 바뀌면 다시 승인을 기다립니다. <code>${'{VAR}'}</code>는 서버가 받는 최소 환경 값으로만 채웁니다.</p>
  <ul className="mcp-project-list">{files.data.items.map(file=><ProjectFile key={file.path+file.hash} file={file}/>)}</ul>
 </section>;
}

const importsKey=['mcp-imports'] as const;
function ImportRow({item,onNotice}:{item:McpImportCandidate;onNotice:(text:string)=>void}){
 const client=useQueryClient();
 const run=useMutation({retry:false,mutationFn:async()=>McpServerView.parse(await api('/api/mcp-servers/imports',{key:item.key,enabled:false,requireApproval:true})),
  onSuccess:async saved=>{onNotice(saved.name+' 서버를 꺼진 상태(승인 필요)로 가져왔습니다. 연결 테스트 후 켜세요.');await refreshMcp(client);await client.invalidateQueries({queryKey:importsKey});}});
 return <li className="mcp-import">
  <p><strong>{item.name}</strong> <span>{mcpImportSourceLabels[item.source]}{item.scope?' · '+item.scope:''}</span> <span>{mcpTransportLabels[item.transport]}</span> <code>{item.target}</code></p>
  {(item.env.length>0||item.headers.length>0)&&<small>{item.env.length?'환경 변수 '+item.env.join(', '):''}{item.headers.length?' 헤더 '+item.headers.join(', '):''} (값은 화면에 보이지 않고 비공개로 옮깁니다)</small>}
  {item.notes.map(note=><small key={note}> · {note}</small>)}
  {item.problem&&<p className="mcp-notice is-error">{item.problem}</p>}
  <div className="mcp-actions"><button type="button" className="secondary" disabled={run.isPending||item.exists||!!item.problem&&!item.target} onClick={()=>run.mutate()}>{item.exists?'같은 이름이 이미 있음':run.isPending?'가져오는 중…':'가져오기'}</button></div>
  {run.error&&<p className="mcp-notice is-error" role="alert">{errorText(run.error)}</p>}
 </li>;
}
/** `startOpen`: look at once (the 설정 파일에서 가져오기 dialog) instead of behind a 찾아보기 button. */
export function McpImports({onNotice,startOpen=false,headingId='mcp-imports-heading'}:{onNotice:(text:string)=>void;startOpen?:boolean;headingId?:string}){
 const [open,setOpen]=useState(startOpen);
 const found=useQuery({queryKey:importsKey,queryFn:async()=>McpImportList.parse(await api('/api/mcp-servers/imports')),enabled:open});
 return <section className="mcp-imports" aria-labelledby={headingId}>
  <h3 id={headingId}>다른 도구에서 가져오기</h3>
  <p className="mcp-help">Claude Code(<code>~/.claude.json</code>)와 Codex(<code>~/.codex/config.toml</code>)에 등록된 MCP 서버를 찾습니다. 가져온 서버는 꺼진 상태·승인 필요로 등록됩니다.</p>
  {!open?<div className="mcp-actions"><button type="button" className="secondary" onClick={()=>setOpen(true)}>찾아보기</button></div>
   :found.isPending?<p role="status">찾는 중…</p>:found.error?<p className="mcp-notice is-error" role="alert">{errorText(found.error)}</p>:<>
    {found.data.warnings.map(text=><p key={text} className="mcp-notice is-error">{text}</p>)}
    {found.data.items.length===0?<p className="mcp-empty">가져올 서버가 없습니다.</p>:<ul className="mcp-import-list">{found.data.items.map(item=><ImportRow key={item.key} item={item} onNotice={onNotice}/>)}</ul>}
   </>}
 </section>;
}
