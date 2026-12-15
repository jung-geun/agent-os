import type {EventRecord,RunRecord,ToolRecord} from './agent-ui.tsx';

/** 실행 주체. 도구가 실제로 돈 위치(`tool_calls.location`)와 승인 주체를 그대로 구분한다. */
export type FlowLane='control'|'agent'|'sandbox'|'host'|'remote'|'owner';
export type FlowState='waiting'|'active'|'done'|'failed'|'unknown';
export type FlowKind='phase'|'message'|'tool'|'helper'|'operation'|'approval'|'child'|'artifact'|'result';
export interface FlowNode {id:string;lane:FlowLane;kind:FlowKind;title:string;detail:string;state:FlowState;at:string|null;seq:string|null;href?:string;parent?:string}
export interface FlowEdge {from:string;to:string;label:string}
export interface RunFlow {nodes:FlowNode[];edges:FlowEdge[];lanes:FlowLane[];/** 이벤트 목록을 끝까지 불러오지 못했으면 true. */partial:boolean}
/** `tools`는 페이지네이션되지 않은 tool_calls이며 도구 상태의 기준이다. `events`가 일부면 `complete`를 false로 넘긴다. */
export interface RunFlowInput {runState:string;input:unknown;events:EventRecord[];tools:ToolRecord[];children:RunRecord[];complete:boolean}

export const laneOrder:readonly FlowLane[]=['control','agent','sandbox','host','remote','owner'];
export const laneText:Record<FlowLane,{title:string;role:string}>={
 control:{title:'Control',role:'접수·스케줄·기록'},
 agent:{title:'에이전트',role:'모델 판단·응답'},
 sandbox:{title:'격리 sandbox',role:'도구 실제 실행'},
 host:{title:'macOS 호스트',role:'승인된 호스트 작업'},
 remote:{title:'원격',role:'외부 호스트 도구'},
 owner:{title:'소유자',role:'승인 결정'},
};
const terminalStates=new Set(['succeeded','failed','cancelled','interrupted']);
const stateText:Record<string,string>={succeeded:'성공',failed:'실패',cancelled:'취소됨',interrupted:'중단됨'};
const inputKeys=['command','cmd','path','url','query','text','prompt','message'];

function text(value:unknown):string|null{return typeof value==='string'&&value.trim()?value.trim():null;}
function record(value:unknown):Record<string,unknown>|null{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;}
/** 한 줄 요약. 숨은 추론이나 비밀이 아니라 이벤트 payload에 이미 기록된 값만 줄여서 쓴다. */
export function brief(value:unknown,limit=120):string{
 const direct=text(value);
 let result=direct??'';
 if(!direct){
  const object=record(value);
  if(object){
   for(const key of inputKeys){const found=text(object[key]);if(found){result=found;break;}}
   if(!result){const keys=Object.keys(object);result=keys.length?keys.slice(0,4).join(', '):'';}
  }
 }
 result=result.replace(/\s+/g,' ');
 return result.length>limit?result.slice(0,limit-1)+'…':result;
}
function compareSeq(a:EventRecord,b:EventRecord){const left=BigInt(a.seq),right=BigInt(b.seq);return left<right?-1:left>right?1:0;}
function timeOf(value:string|null|undefined){if(!value)return null;const time=Date.parse(value);return Number.isNaN(time)?null:time;}
function locationLane(location:string):FlowLane{return location==='host'?'host':location==='remote'?'remote':'sandbox';}
/** 실행 중이면 active, 중단은 외부 효과가 불명확하므로 실패가 아니라 unknown이다. */
function recordState(state:string):FlowState{return state==='running'?'active':state==='succeeded'?'done':state==='failed'?'failed':'unknown';}

export function buildRunFlow({runState,input,events,tools,children,complete}:RunFlowInput):RunFlow{
 const terminal=terminalStates.has(runState);
 const records=new Map<string,ToolRecord>();
 for(const tool of tools){if(typeof tool.native_call_id==='string')records.set(tool.native_call_id.replace(/^native:/,''),tool);}
 const toolLane={get:(callId:string)=>{const found=records.get(callId);return found?locationLane(found.location):undefined;}};
 const ordered=Array.from(new Map(events.map(event=>[String(event.seq),event])).values()).sort(compareSeq);
 const nodes:FlowNode[]=[];const byId=new Map<string,FlowNode>();
 let openMessage=null as FlowNode|null,lastPhase=null as FlowNode|null,messages=0;
 const add=(node:FlowNode)=>{
  if(node.kind!=='message'&&openMessage){openMessage.state='done';openMessage.title='응답 작성';openMessage=null;}
  nodes.push(node);byId.set(node.id,node);return node;
 };
 const stamp=(event:EventRecord)=>({at:event.created_at??event.timestamp??null,seq:String(event.seq)});
 for(const event of ordered){
  const payload=event.payload;const base=stamp(event);
  if(event.type==='run.state'){
   const state=text(payload.state);if(!state)continue;
   const node=((): FlowNode|null=>{
    switch(state){
     case 'queued':return {id:'phase:queued',lane:'control',kind:'phase',title:'지시 접수',detail:brief(input)||'FIFO 큐에 접수했습니다.',state:'done',...base};
     case 'provisioning':return {id:'phase:provisioning:'+base.seq,lane:'control',kind:'phase',title:'실행 환경 준비',detail:'sandbox와 모델 연결을 준비합니다.',state:'done',...base};
     case 'running':return lastPhase?.title==='에이전트 실행'?null:{id:'phase:running:'+base.seq,lane:'agent',kind:'phase',title:'에이전트 실행',detail:'모델이 지시를 읽고 도구를 고릅니다.',state:'done',...base};
     case 'waiting_child':return {id:'phase:waiting_child:'+base.seq,lane:'agent',kind:'phase',title:'하위 작업 대기',detail:'하위 에이전트 작업이 끝나기를 기다립니다.',state:'waiting',...base};
     case 'waiting_approval':return {id:'phase:waiting_approval:'+base.seq,lane:'owner',kind:'approval',title:'소유자 승인 대기',detail:'승인 전에는 호스트 작업이 실행되지 않습니다.',state:'waiting',...base};
     case 'cancelling':return {id:'phase:cancelling:'+base.seq,lane:'control',kind:'phase',title:'취소 요청',detail:'runner와 호스트 작업의 종료 확인을 기다립니다.',state:'waiting',...base};
     default:
      if(!terminalStates.has(state))return null;
      return {id:'phase:'+state,lane:'control',kind:'result',title:'결과 기록',detail:(stateText[state]??state)+(brief(payload.error)?' · '+brief(payload.error):''),state:state==='succeeded'?'done':'failed',...base};
    }
   })();
   if(node){add(node);if(node.kind==='phase'||node.kind==='approval')lastPhase=node;}
   continue;
  }
  if(event.type==='run.dispatch.error'){add({id:'dispatch:'+base.seq,lane:'control',kind:'phase',title:'실행 시작 실패',detail:brief(record(payload.error)?.message??payload.error)||'실행 환경을 시작하지 못했습니다.',state:'failed',...base});continue;}
  if(event.type==='message.delta'){
   const delta=typeof payload.text==='string'?payload.text:'';
   if(!openMessage){openMessage=add({id:'message:'+(++messages),lane:'agent',kind:'message',title:'응답 작성 중',detail:'',state:'active',...base});}
   openMessage.detail=brief((openMessage.detail+delta).slice(-160),120);continue;
  }
  if(event.type==='message.final'||event.type==='message.interim'){
   const detail=brief(payload.text??payload.content);
   if(openMessage){openMessage.state='done';openMessage.title='응답 작성';if(detail)openMessage.detail=detail;openMessage=null;}
   else add({id:'message:'+(++messages),lane:'agent',kind:'message',title:'응답 작성',detail,state:'done',...base});
   continue;
  }
  if(event.type==='tool.start'||event.type==='tool.result'){
   const callId=text(payload.toolCallId)??text(payload.requestId);const name=text(payload.name)??'도구';
   const key=callId?'tool:'+callId:'tool:seq:'+base.seq;
   const failed=payload.isError===true||Boolean(record(payload.result)?.error);
   if(event.type==='tool.start'){
    const parentId=text(payload.parentToolUseId);
    if(!byId.has(key))add({id:key,lane:(callId&&toolLane.get(callId))||'sandbox',kind:parentId?'helper':'tool',title:name,detail:brief(payload.input),state:'active',...base,...(parentId?{parent:'tool:'+parentId}:{})});
    continue;
   }
   const existing=byId.get(key);
   if(existing){existing.state=failed?'failed':'done';const result=brief(payload.result??payload.content);if(result)existing.detail=existing.detail?existing.detail+' → '+result:result;}
   else add({id:key,lane:(callId&&toolLane.get(callId))||'sandbox',kind:'tool',title:name,detail:brief(payload.result??payload.content),state:failed?'failed':'done',...base});
   continue;
  }
  if(event.type==='host.started'){
   const op=text(payload.operation_id)??base.seq;
   add({id:'op:'+op,lane:'host',kind:'operation',title:'호스트 작업 '+(text(payload.tool_id)??''),detail:text(payload.resource_id)?'자원 '+brief(payload.resource_id,40):'승인된 범위에서 실행합니다.',state:'active',...base});continue;
  }
  if(event.type==='host.result'){
   const op=text(payload.operation_id)??base.seq;const state=text(payload.state)??'';const ok=state==='succeeded';
   const detail=(ok?'성공':state==='uncertain'?'결과 불확실':state==='cancelled'?'취소됨':state==='interrupted'?'중단됨':'실패')+(brief(payload.error)?' · '+brief(payload.error):'');
   const existing=byId.get('op:'+op);
   if(existing){existing.state=ok?'done':'failed';existing.detail=detail;}
   else add({id:'op:'+op,lane:'host',kind:'operation',title:'호스트 작업',detail,state:ok?'done':'failed',...base});
   continue;
  }
  if(event.type==='host.approval_resolved'){
   const approved=payload.decision!=='deny';
   add({id:'approval:'+base.seq,lane:'owner',kind:'approval',title:approved?'소유자 승인':'소유자 거절',detail:approved?'승인된 범위에서만 실행합니다.':'호스트 작업을 실행하지 않습니다.',state:approved?'done':'failed',...base});continue;
  }
  if(event.type==='native.helper'){
   add({id:'helper:'+base.seq,lane:'sandbox',kind:'helper',title:'보조 작업',detail:brief(payload),state:'done',...base});continue;
  }
  if(event.type==='artifact'){
   add({id:'artifact:'+base.seq,lane:'sandbox',kind:'artifact',title:'산출물',detail:brief(payload.name??payload.path??payload.mediaType??payload),state:'done',...base});continue;
  }
 }
 // 하위 작업은 이벤트에 이름이 없으므로 접수 시각으로 부모 흐름 안에 끼워 넣는다.
 for(const child of [...children].sort((a,b)=>(timeOf(a.created_at)??0)-(timeOf(b.created_at)??0))){
  const created=timeOf(child.created_at);
  const node:FlowNode={id:'child:'+child.id,lane:'agent',kind:'child',title:'하위 작업 위임',detail:brief(child.input)||child.id,state:terminalStates.has(child.state)?(child.state==='succeeded'?'done':'failed'):'active',at:child.created_at,seq:null,href:'/tasks/'+child.id};
  let index=nodes.length;
  if(created!==null){const found=nodes.findIndex(item=>{const time=timeOf(item.at);return time!==null&&time>created;});if(found>=0)index=found;}
  if(index===nodes.length&&nodes.at(-1)?.kind==='result')index--;
  nodes.splice(index,0,node);byId.set(node.id,node);
 }
 // 도구 상태의 기준은 tool_calls다. 이벤트 목록은 일부만 불러왔거나 플랫폼 도구 실패처럼 tool.result 없이 끝날 수 있다.
 const authoritative=new Set<FlowNode>();
 for(const [callId,rec] of records){
  const id='tool:'+callId,state=recordState(rec.state),found=byId.get(id);
  // tool_calls는 작업 조회 주기만큼 늦을 수 있다. 이벤트가 이미 끝낸 도구를 낡은 running 기록이 되돌리지 않게 한다.
  if(found){if(state!=='active'||found.state==='active')found.state=state;authoritative.add(found);continue;}
  const seq=rec.event_seq===undefined?null:String(rec.event_seq),result=brief(rec.result);
  const node:FlowNode={id,lane:locationLane(rec.location),kind:rec.native_helper?'helper':'tool',title:rec.name,detail:brief(rec.input)+(result?' → '+result:''),state,at:rec.started_at,seq};
  let index=nodes.length;
  if(seq!==null){const at=BigInt(seq);const next=nodes.findIndex(item=>item.seq!==null&&BigInt(item.seq)>at);if(next>=0)index=next;}
  if(index===nodes.length&&nodes.at(-1)?.kind==='result')index--;
  nodes.splice(index,0,node);byId.set(id,node);authoritative.add(node);
 }
 // 끝난 실행에서 기록이 없는 도구·호스트 작업은 성공도 실패도 아닌 미확인으로 둔다.
 for(const node of nodes){
  if(authoritative.has(node))continue;
  const unresolved=node.kind==='tool'||node.kind==='helper'||node.kind==='operation';
  if(node.state==='active'&&terminal)node.state=unresolved?'unknown':runState==='succeeded'?'done':'failed';
  if(node.state==='waiting'&&terminal)node.state=runState==='succeeded'?'done':'failed';
 }
 if(terminal&&!nodes.some(node=>node.kind==='result'))nodes.push({id:'phase:'+runState,lane:'control',kind:'result',title:'결과 기록',detail:stateText[runState]??runState,state:runState==='succeeded'?'done':'failed',at:null,seq:null});
 if(!terminal){
  const last=nodes.at(-1);
  if(last&&last.state==='done'&&(last.kind==='phase'||last.kind==='message'))last.state='active';
 }
 const edges:FlowEdge[]=[];let previous:FlowNode|null=null;
 for(const node of nodes){
  if(node.kind==='helper'){
   const parent=(node.parent&&byId.get(node.parent))||previous;
   if(parent)edges.push({from:parent.id,to:node.id,label:'보조 작업'});
   continue;
  }
  if(previous)edges.push({from:previous.id,to:node.id,label:edgeLabel(previous,node)});
  previous=node;
 }
 const used=new Set(nodes.map(node=>node.lane));
 return {nodes,edges,lanes:laneOrder.filter(lane=>lane==='control'||lane==='agent'||used.has(lane)),partial:!complete};
}
function edgeLabel(from:FlowNode,to:FlowNode):string{
 if(to.kind==='result')return '기록';
 if(to.kind==='approval')return to.id.startsWith('phase:waiting_approval')?'승인 요청':'결정 전달';
 if((from.kind==='tool'||from.kind==='operation'||from.kind==='child')&&to.kind!=='tool'&&to.kind!=='operation')return '결과 반환';
 switch(to.kind){
  case 'tool':return '도구 호출';
  case 'operation':return '호스트 실행';
  case 'message':return '응답';
  case 'child':return '위임';
  case 'artifact':return '산출물';
  default:return '';
 }
}
