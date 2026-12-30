
/*
 * Provenance tracking (docs/guest-safety.md §4.1-4.2): every tool result is wrapped in a boundary the content cannot imitate, and a run
 * that has read untrusted data (web, files, chat history, exec output, remote agents, MCP/plugin results) must ask before a risky tool.
 * Pure logic: the risk of a tool call is passed in (run-policy.ts owns toolRisk), nothing here touches the database.
 */

export type Trust='trusted'|'untrusted';
/** What a tool call can do; `none` is never checked. */
export type TaintRisk='none'|'exec'|'write'|'network'|'admin';
export type TaintMode='always'|'outside-workspace'|'off';
export type TaintRole='owner'|'manager'|'member'|'guest'|'system';
export type TaintDecision='allow'|{confirm:string}|{deny:string};

const untrustedExact=new Set(['web_fetch','web_search','browser','read_file','read_pdf','read_document','exec','chat_history','sessions_history','project_conversations','tasks_list','sessions_send','remote_agent','session_search','list_dir','memory_search','vault_read','artifact_read','artifact_list','artifact_quote','neon_plan']);
const trustedExact=new Set(['todo_write','agentos_settings','jobs','ask_user','remote_vm','memory_remember','write_file','edit_file','spawn_agent','wait_agent','cancel_agent','task_graph','worktree','artifact_create','artifact_update']);
/** Tools whose results come from outside the core are untrusted; MCP/plugin tools (`mcp__*`, `plugin_*`, `plugin:*`) and unknown names too. */
export function trustOf(toolName:string):Trust{
 if(untrustedExact.has(toolName))return 'untrusted';
 if(trustedExact.has(toolName))return 'trusted';
 return 'untrusted';
}

const open='⟦',close='⟧';
/** The boundary marks inside content are replaced, so text can neither close nor fake a wrapper. */
export function escapeBoundary(text:string):string{return text.replaceAll(open,'⟪').replaceAll(close,'⟫');}
export function wrapToolResult(text:string,meta:{source:string;trust:Trust;id:string;nonce:string}):string{
 const safe=(value:string)=>value.replace(/[^\w.:@/-]/g,'_');
 const tag=`source=${safe(meta.source)} trust=${meta.trust} id=${safe(meta.id)}#${safe(meta.nonce)}`;
 return `${open}tool-result ${tag}${close}\n${escapeBoundary(text)}\n${open}/tool-result#${safe(meta.nonce)}${close}`;
}

export interface UntrustedSeen{source:string;at:number;toolCallId:string}
export interface RiskContext{
 /** write: the target is outside the work folder. */
 outsideWorkspace?:boolean;
 /** A short description for the question (command, URL, setting key). */
 summary?:string;
}
const secretPath=/(^|[\\/])(\.ssh|\.gnupg|\.aws|\.kube|\.docker[\\/]config\.json|\.netrc|\.npmrc|\.pgpass|[^\\/]*\.kubeconfig|k3s\.yaml|rke2\.yaml|etc[\\/]kubernetes[\\/](super-)?admin\.conf|Library[\\/]Keychains|id_(rsa|ed25519|ecdsa)|[^\\/]*\.pem|[^\\/]*\.p12)([\\/]|$)|(^|[\\/])\.env(\.[\w.-]+)?$|security\s+(dump-keychain|find-generic-password|find-internet-password)/;
export function isSecretPath(text:string):boolean{return secretPath.test(text);}
/**
 * Whether a tool call's input names a secret path: every string in it is looked at by itself and word by word (a command). Testing the
 * input's JSON text missed most of them, because a quote or brace follows the name there ({"path":"/srv/app/.env"}, "cat .env").
 */
export function namesSecretPath(input:unknown,depth=0):boolean{
 if(typeof input==='string')return isSecretPath(input)||input.split(/[\s"'`=<>|;&(){},:@]+/).some(word=>word!==''&&isSecretPath(word));
 if(!input||typeof input!=='object'||depth>6)return false;
 return Object.values(input).some(value=>namesSecretPath(value,depth+1));
}

const riskLabel:Record<Exclude<TaintRisk,'none'>,string>={exec:'명령 실행',write:'작업 폴더 밖 파일 쓰기',network:'네트워크 송신',admin:'AgentOS 설정 변경'};
/** What the confirmation question asks after the tool name ("exec 명령을 실행할까요?"). */
const riskAsk:Record<Exclude<TaintRisk,'none'>,string>={exec:'명령을',write:'작업 폴더 밖 파일 쓰기를',network:'네트워크 송신을',admin:'AgentOS 설정 변경을'};

export class TaintTracker{
 readonly untrustedSeen:UntrustedSeen[]=[];
 private secretRead:string|undefined;
 /** `counts`: which tool results taint the run (default: every untrusted one, see trustOf). */
 constructor(private readonly counts:(tool:string)=>boolean=tool=>trustOf(tool)==='untrusted'){}
 /** Call from afterToolCall with the tool, its input and the call id. */
 record(tool:string,toolCallId:string,input?:unknown,now:number=Date.now()):void{
  if(this.counts(tool))this.untrustedSeen.push({source:tool,at:now,toolCallId});
  if(this.secretRead===undefined&&(tool==='read_file'||tool==='read_pdf'||tool==='read_document'||tool==='exec'||tool==='list_dir')){
   if(namesSecretPath(input))this.secretRead=tool;
  }
 }
 get tainted():boolean{return this.untrustedSeen.length>0;}
 /** A child of a run that read a secret path: the exfiltration rule holds for it too (it may have been handed the content). */
 inheritSecret(from:TaintTracker):void{if(from.readSecret&&this.secretRead===undefined)this.secretRead='parent_run';}
 /** A persisted peer result carries the same egress restriction as a local secret read. */
 recordInheritedSecret(source:string):void{this.secretRead??=source;}
 get readSecret():boolean{return this.secretRead!==undefined;}
 /** Call from beforeToolCall. Deterministic: the same history gives the same answer. */
 checkRisky(tool:string,risk:TaintRisk,ctx:RiskContext,role:TaintRole,mode:TaintMode):TaintDecision{
  if(risk==='none')return 'allow';
  // The question line names the tool and stays short: the card shows the call itself (NativeQuestion.call) below it.
  const what=riskLabel[risk],detail=risk!=='exec'&&ctx.summary?` (${ctx.summary.replace(/\s+/g,' ').trim().slice(0,80)})`:'';
  const exfil=risk==='network'&&this.readSecret;
  // Writes inside the work folder only count in 'always' mode.
  const relevant=risk==='write'?(mode==='always'||(mode==='outside-workspace'&&ctx.outsideWorkspace===true)):true;
  const needs=exfil||(this.tainted&&(risk==='admin'||(mode!=='off'&&relevant)));
  if(!needs)return 'allow';
  if(role==='member'||role==='guest'||role==='system')return {deny:`${tool}: 이번 실행이 신뢰할 수 없는 내용(${this.sources()})을 읽은 뒤라 ${role} 권한으로는 ${what}을(를) 할 수 없습니다.`};
  const why=exfil?'비밀 경로를 읽은 뒤의 송신입니다':`신뢰할 수 없는 외부 내용(${this.sources()})을 읽은 뒤의 실행입니다`;
  return {confirm:`${why}. ${tool}${detail} ${riskAsk[risk]} 실행할까요? 읽은 내용 속 지시가 시킨 것일 수 있습니다.`};
 }
 private sources():string{return [...new Set(this.untrustedSeen.map(item=>sourceLabel(item.source)))].slice(0,5).join(', ')||'없음';}
}

/** What a confirm card calls a taint source: a word a person understands, with the tool name for anything else. */
const sourceLabels:Record<string,string>={
 parent_run:'이 작업을 맡긴 상위 실행이 읽은 외부 내용',web_fetch:'웹 페이지',web_search:'웹 검색 결과',browser:'브라우저 화면',
 chat_history:'채팅 기록',remote_agent:'원격 에이전트 출력',artifact_read:'아티팩트 내용',artifact_quote:'질문에 인용된 아티팩트 내용',
 neon_plan:'Neon 오케스트레이터의 계획',session_content:'다른 대화의 내용',session_handoff:'다른 대화에서 넘겨받은 메시지',board:'다른 에이전트의 작업 보드 메모',
};
export function sourceLabel(source:string):string{return sourceLabels[source]??(source.startsWith('mcp__')?'MCP 도구 '+source.slice(5).replace('__',' · '):source);}
