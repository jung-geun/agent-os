import {randomUUID} from 'node:crypto';
import {NativeResumeAccepted} from '@agent-os/contracts/native-resume';
import {PipelinePage,TaskFilters,taskQuery,taskStatusLabels,type PipelineTask} from '@agent-os/contracts/native-task-pipeline';
import type {AppContext,Screen} from './tui-app.ts';
import type {Key} from './tui-input.ts';
import {clip} from './text.ts';
import {pointer,ui} from './tui-style.ts';

export const pipelineStatuses=[{value:'open',label:'미완료'},{value:'all',label:'전체'},...Object.entries(taskStatusLabels).map(([value,label])=>({value,label}))];
export class TaskPipelineScreen implements Screen{
 readonly id='task-pipeline';
 private filters=TaskFilters.parse({});
 private page:PipelinePage|null=null;
 private offset=0;
 private selected=0;
 private serial=0;
 private problem='';
 private loading=false;
 constructor(private readonly ctx:AppContext){}
 enter(){void this.load(0);}
 hints(){return ui('↑↓ 이동 · / 검색 · s 상태 · PgUp/PgDn 페이지 · Enter 대화 · c 재개 · r 새로고침 · Esc 닫기');}
 private async load(offset:number){
  const serial=++this.serial;
  this.problem='';this.loading=true;this.page=null;this.ctx.invalidate();
  try{
   const page=await (await this.ctx.client()).call('GET','/api/cli/task-pipeline?'+taskQuery(this.filters,offset),PipelinePage);
   if(serial!==this.serial)return;
   this.page=page;this.offset=offset;this.selected=0;
  }catch(error){if(serial===this.serial)this.problem=error instanceof Error?error.message:String(error);}
  finally{if(serial===this.serial){this.loading=false;this.ctx.invalidate();}}
 }
 private current():PipelineTask|undefined{return this.page?.items[this.selected];}
 render(width:number,height:number){
  const {paint}=this.ctx,lines=[paint('accent',clip(ui('작업 목록 · '+pipelineStatuses.find(choice=>choice.value===this.filters.status)!.label+(this.filters.q?' · 검색: ':'')+this.filters.q),width))];
  const items=this.page?.items??[],current=this.current();
  if(this.problem&&current)lines.push(clip(this.problem,width));
  if(!current){lines.push(clip(this.problem||ui(this.loading?'작업 목록을 읽는 중…':'조건에 맞는 작업이 없습니다.'),width));return {lines};}
  const visible=Math.max(1,height-6),start=Math.max(0,Math.min(this.selected-Math.floor(visible/2),items.length-visible));
  for(let i=start;i<Math.min(start+visible,items.length);i++){
   const item=items[i]!;
   lines.push(pointer(i===this.selected,paint)+clip(ui(`[${taskStatusLabels[item.status]}] ${item.project??'프로젝트 없음'} · ${item.title}`),Math.max(1,width-2)));
  }
  for(const line of [current.conversation+' · '+current.updatedAt+(current.branch?' · '+current.branch:''),current.origin,current.reason,current.nextStep,current.ledgerId&&'TODO ID: '+current.ledgerId])if(line)lines.push(clip(ui(line),width));
  return {lines:lines.slice(0,height)};
 }
 async key(key:Key){
  const char=key.name==='char'?key.text:'';
  if(char==='/'){
   const q=await this.ctx.modal.prompt({title:'작업 검색',body:['제목, 요청, 프로젝트, 사유 또는 브랜치를 검색합니다.'],initial:this.filters.q});
   if(q!==null){this.filters=TaskFilters.parse({...this.filters,q:q.slice(0,200)});await this.load(0);}
   return true;
  }
  if(char==='s'){
   const selected=await this.ctx.modal.choose({title:'작업 상태',items:pipelineStatuses,selected:pipelineStatuses.findIndex(choice=>choice.value===this.filters.status)});
   if(selected!==null&&pipelineStatuses[selected]){this.filters=TaskFilters.parse({...this.filters,status:pipelineStatuses[selected].value});await this.load(0);}
   return true;
  }
  if(char==='r'){await this.load(this.offset);return true;}
  if(key.name==='pageup'&&this.offset>0){await this.load(Math.max(0,this.offset-40));return true;}
  if(key.name==='pagedown'&&this.page?.nextOffset!=null){await this.load(this.page.nextOffset);return true;}
  if(key.name==='up'||key.name==='down'){
   this.selected=Math.max(0,Math.min((this.page?.items.length??0)-1,this.selected+(key.name==='up'?-1:1)));return true;
  }
  const item=this.current();
  if(char==='c'&&item?.canContinue){
   try{
    await (await this.ctx.client()).call('POST','/api/cli/task-pipeline/continue',NativeResumeAccepted,{id:item.id,runId:item.runId,idempotencyKey:randomUUID()});
    await this.load(this.offset);
   }catch(error){this.problem=error instanceof Error?error.message:String(error);}
   return true;
  }
  if(key.name==='enter'&&item){this.ctx.go('chat',{session:item.rootSessionId});return true;}
  return false;
 }
}
