import {describe,expect,it} from 'vitest';
import {buildRunFlow} from '../../apps/web/src/run-flow-model.ts';
import type {EventRecord,RunRecord,ToolRecord} from '../../apps/web/src/agent-ui.tsx';

let seq=0;
function event(type:string,payload:Record<string,unknown>,at='2026-11-15T00:00:00.000Z'):EventRecord{return {seq:String(++seq),type,payload,created_at:at};}
const state=(value:string,at?:string)=>event('run.state',{state:value},at);
function flow(runState:string,events:EventRecord[],extra:{tools?:ToolRecord[];children?:RunRecord[];complete?:boolean}={}){return buildRunFlow({runState,input:{text:'로그 정리해줘'},events,tools:extra.tools??[],children:extra.children??[],complete:extra.complete??true});}
function toolRecord(callId:string,state:string,extra:Partial<ToolRecord>={}):ToolRecord{return {id:'t-'+callId,name:'bash',location:'sandbox',state,native_helper:false,input:{command:'make'},result:null,started_at:'2026-11-15T00:00:01.000Z',completed_at:null,native_call_id:callId,...extra};}

describe('run flow derived from recorded events',()=>{
 it('places each tool on the lane where it actually ran and never marks an unfinished tool as success',()=>{
  const tools=[{id:'t1',name:'read_file',location:'host',state:'succeeded',native_helper:false,input:{},result:{},started_at:'',completed_at:null,native_call_id:'call-host'}] as ToolRecord[];
  const result=flow('interrupted',[state('queued'),state('running'),
   event('tool.start',{toolCallId:'call-host',name:'read_file',input:{path:'/etc/hosts'}}),event('tool.result',{toolCallId:'call-host',name:'read_file',result:{ok:true}}),
   event('tool.start',{toolCallId:'call-sbx',name:'bash',input:{command:'make test'}}),
   state('interrupted')],{tools});
  const host=result.nodes.find(node=>node.id==='tool:call-host')!,sandbox=result.nodes.find(node=>node.id==='tool:call-sbx')!;
  expect(host.lane).toBe('host');expect(host.state).toBe('done');
  expect(sandbox.lane).toBe('sandbox');expect(sandbox.state).toBe('unknown');
  expect(result.nodes.at(-1)).toMatchObject({kind:'result',state:'failed'});
  expect(result.lanes).toEqual(['control','agent','sandbox','host']);
 });

 it('keeps the newest step active while the run is live and finishes everything on success',()=>{
  const live=flow('running',[state('queued'),state('provisioning'),state('running')]);
  expect(live.nodes.map(node=>node.state)).toEqual(['done','done','active']);
  const done=flow('succeeded',[state('queued'),state('running'),event('message.delta',{text:'정리'}),event('message.delta',{text:' 완료'}),state('succeeded')]);
  expect(done.nodes.filter(node=>node.state==='active'||node.state==='waiting')).toEqual([]);
  expect(done.nodes.filter(node=>node.kind==='message')).toHaveLength(1);
 });

 it('routes owner approval through the owner lane and keeps a denied approval a failure',()=>{
  const result=flow('failed',[state('queued'),state('running'),state('waiting_approval'),event('host.approval_resolved',{approval_id:'a',decision:'deny'}),state('failed')]);
  expect(result.nodes.filter(node=>node.lane==='owner').map(node=>node.state)).toEqual(['failed','failed']);
  expect(result.edges.find(edge=>edge.to===result.nodes.find(node=>node.title==='소유자 승인 대기')!.id)?.label).toBe('승인 요청');
 });

 it('treats a resolved approval wait as finished only when the run succeeded',()=>{
  const events=[state('queued'),state('running'),state('waiting_approval'),event('host.approval_resolved',{approval_id:'a',decision:'approve'})];
  expect(flow('succeeded',[...events,state('succeeded')]).nodes.map(node=>node.state)).toEqual(['done','done','done','done','done']);
  expect(flow('cancelled',[...events,state('cancelled')]).nodes.find(node=>node.title==='소유자 승인 대기')?.state).toBe('failed');
 });

 it('hangs native helper work off its parent tool without breaking the main chain',()=>{
  const result=flow('succeeded',[state('queued'),state('running'),
   event('tool.start',{toolCallId:'p',name:'agent_task'}),event('tool.start',{toolCallId:'h',name:'grep',parentToolUseId:'p'}),event('tool.result',{toolCallId:'h',name:'grep'}),event('tool.result',{toolCallId:'p',name:'agent_task'}),
   event('message.final',{text:'끝'}),state('succeeded')]);
  expect(result.edges).toContainEqual({from:'tool:p',to:'tool:h',label:'보조 작업'});
  const message=result.nodes.find(node=>node.kind==='message')!;
  expect(result.edges.find(edge=>edge.to===message.id)).toMatchObject({from:'tool:p',label:'결과 반환'});
 });

 it('inserts a delegated child run at its acceptance time',()=>{
  const child={id:'c1',agent_id:'a',session_id:'s',parent_run_id:'r',root_run_id:'r',retry_of:null,accepted_seq:'2',state:'succeeded',input:{text:'조사'},result:null,error:null,created_at:'2026-11-15T00:00:05.000Z',started_at:null,completed_at:null} as RunRecord;
  const result=flow('succeeded',[state('queued','2026-11-15T00:00:00.000Z'),state('running','2026-11-15T00:00:02.000Z'),state('waiting_child','2026-11-15T00:00:08.000Z'),state('succeeded','2026-11-15T00:00:10.000Z')],{children:[child]});
  expect(result.nodes.map(node=>node.title)).toEqual(['지시 접수','에이전트 실행','하위 작업 위임','하위 작업 대기','결과 기록']);
  expect(result.nodes[2]).toMatchObject({href:'/tasks/c1',state:'done'});
 });

 it('takes tool state from tool_calls when stored events are truncated, not from the missing tool.result',()=>{
  // 처음 100개 이벤트만 불러온 상황: 종료된 실행인데 뒤쪽 tool.result와 run.state 종료 이벤트가 없다.
  const head=[state('queued'),state('running')];
  for(let index=0;index<98;index++)head.push(event('message.delta',{text:'x'}));
  const toolStartSeq=head.length+1;
  head.push(event('tool.start',{toolCallId:'late',name:'bash',input:{command:'make test'}}));
  expect(head).toHaveLength(101);
  const result=flow('succeeded',head,{complete:false,tools:[toolRecord('native:late','succeeded',{event_seq:String(toolStartSeq)}),toolRecord('native:beyond','succeeded',{event_seq:'500',name:'grep'})]});
  expect(result.nodes.find(node=>node.id==='tool:late')?.state).toBe('done');
  // 이벤트 목록에 아예 없는 도구도 기록으로 표시하고, 종료 상태는 실행 상태로 보강한다.
  expect(result.nodes.find(node=>node.id==='tool:beyond')).toMatchObject({state:'done',title:'grep'});
  expect(result.nodes.filter(node=>node.state==='failed')).toEqual([]);
  expect(result.nodes.at(-1)).toMatchObject({kind:'result',state:'done'});
  expect(result.partial).toBe(true);
 });

 it('shows platform tool failures that append no tool.result as failed, and interrupted ones as unknown',()=>{
  const events=[state('queued'),state('running'),event('tool.start',{toolCallId:'p1',name:'bash'}),event('tool.start',{toolCallId:'p2',name:'bash'}),state('failed')];
  const result=flow('failed',events,{tools:[toolRecord('p1','failed'),toolRecord('p2','interrupted')]});
  expect(result.nodes.find(node=>node.id==='tool:p1')?.state).toBe('failed');
  expect(result.nodes.find(node=>node.id==='tool:p2')?.state).toBe('unknown');
  const live=flow('running',[state('queued'),state('running'),event('tool.start',{toolCallId:'p3',name:'bash'})],{tools:[toolRecord('p3','running')]});
  expect(live.nodes.find(node=>node.id==='tool:p3')?.state).toBe('active');
  expect(live.partial).toBe(false);
 });

 it('does not let a stale running tool_calls row undo a tool.result that already arrived',()=>{
  const events=[state('queued'),state('running'),event('tool.start',{toolCallId:'s1',name:'bash'}),event('tool.result',{toolCallId:'s1',name:'bash',result:{ok:true}}),event('tool.start',{toolCallId:'s2',name:'bash'})];
  const result=flow('running',events,{tools:[toolRecord('s1','running'),toolRecord('s2','succeeded')]});
  expect(result.nodes.find(node=>node.id==='tool:s1')?.state).toBe('done');
  // 이벤트가 아직 진행 중으로 보는 도구는 더 새로운 기록이 끝났다고 하면 따른다.
  expect(result.nodes.find(node=>node.id==='tool:s2')?.state).toBe('done');
 });
});
