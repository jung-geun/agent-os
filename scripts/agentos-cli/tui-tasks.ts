import type {CliTask} from '@agent-os/contracts/cli-models';
import {ControlError} from './client.ts';
import {clip,pad,textWidth,type Tone} from './text.ts';
import {span} from './tui-composer.ts';
import type {AppContext,Rendered,Screen} from './tui-app.ts';
import type {Key} from './tui-input.ts';
import {viewport} from './tui-screens.ts';
import {pointer,section,ui} from './tui-style.ts';

/*
 * The panel the agent TUI opens with ← ← (or /tasks): the sub-agents and background jobs of every conversation of this AgentOS, working
 * ones first, then what ended lately; in both the open conversation's own first. Read from GET /api/cli/tasks every two seconds while it
 * is open. A running job shows what it waits for and the last line of its output. Enter opens an agent's session in the conversation view or
 * shows a job's facts, x stops a working agent or job after a confirmation.
 */

const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
const states:Record<CliTask['state'],{word:string;tone:Tone;mark:string}>={running:{word:'작업 중',tone:'accent',mark:'●'},blocked:{word:'질문 대기',tone:'warn',mark:'●'},queued:{word:'대기',tone:'muted',mark:'○'},
 succeeded:{word:'완료',tone:'ok',mark:'✓'},failed:{word:'실패',tone:'error',mark:'✗'},cancelled:{word:'취소됨',tone:'muted',mark:'⏹'}};
const open=(task:CliTask)=>task.state==='running'||task.state==='queued'||task.state==='blocked';
/** Under a running job: why it does not go on, else the last line it printed. */
export function taskNote(task:CliTask):string{
 if(!open(task))return '';
 const last=task.output?.split('\n').filter(line=>line.trim()).at(-1)?.trim()??'';
 return task.waitsFor?'대기: '+task.waitsFor:last;
}
const kindWord=(task:CliTask)=>task.kind==='agent'?'에이전트':'작업';
/** Working first, then ended; the open conversation's before the others'; otherwise as Control sent them (newest first). */
export function orderTasks(items:readonly CliTask[],sessionId:string|null):CliTask[]{
 return items.map((item,index)=>({item,index})).sort((a,b)=>Number(open(b.item))-Number(open(a.item))||Number(b.item.sessionId===sessionId)-Number(a.item.sessionId===sessionId)||a.index-b.index).map(({item})=>item);
}

export interface TasksOptions {
 /** The conversation the TUI shows. */
 session:()=>string|null;
 /** Opens a sub-agent's session in the conversation view. */
 openAgent:(task:CliTask)=>void;
 now?:(()=>number)|undefined;intervalMs?:number|undefined;
}
export class TasksScreen implements Screen {
 readonly id='tasks' as const;
 items:CliTask[]|null=null;
 private problem:string|null=null;private loading=false;private again=false;private selectedId:string|null=null;private offset=0;
 private timer:NodeJS.Timeout|undefined;
 constructor(private readonly ctx:AppContext,private readonly options:TasksOptions){}
 private now(){return this.options.now?.()??Date.now();}
 enter(){
  this.selectedId=null;this.offset=0;
  void this.load();
  this.timer??=setInterval(()=>{if(this.ctx.current()==='tasks')void this.load();else this.close();},this.options.intervalMs??2000);
  this.timer.unref?.();
 }
 close(){clearInterval(this.timer);this.timer=undefined;}
 async load(){
  if(this.loading){this.again=true;return;}
  this.loading=true;
  const session=this.options.session();
  try{this.items=orderTasks((await (await this.ctx.client()).tasks(session??undefined)).items,session);this.problem=null;}
  catch(error){this.problem=error instanceof ControlError&&error.status===404?'이 Control은 작업 목록을 모릅니다 (이전 버전). agentos update 로 업데이트한 뒤 다시 여세요.':'작업 목록을 읽지 못했습니다: '+errorText(error);}
  finally{this.loading=false;this.ctx.invalidate();if(this.again){this.again=false;void this.load();}}
 }
 /** The row chosen, kept on its item while the list changes under it. */
 private get index(){const found=(this.items??[]).findIndex(item=>item.id===this.selectedId);return Math.max(0,found);}
 private get current(){return this.items?.[this.index];}
 private times(task:CliTask){
  const start=task.startedAt?Date.parse(task.startedAt):NaN,end=task.finishedAt?Date.parse(task.finishedAt):NaN;
  if(open(task))return Number.isFinite(start)?span(this.now()-start):'';
  return Number.isFinite(end)?span(this.now()-end)+' 전':'';
 }
 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint,items=this.items;
  if(!items)return {lines:[this.problem?paint('error',clip(this.problem,width)):ui('작업 목록을 읽는 중…')]};
  const lines:string[]=[],session=this.options.session();
  if(this.problem)lines.push(paint('error',clip(this.problem,width)));
  const selected=this.index,working=items.filter(open).length;
  let focus=0;
  items.forEach((task,index)=>{
   if(index===0&&working)lines.push(section('진행 중 '+working,width,paint));
   if(index===working){if(working)lines.push('');lines.push(section('최근 끝남 '+(items.length-working),width,paint));}
   if(index===selected)focus=lines.length;
   const state=states[task.state],head=paint(state.tone,ui(state.mark)+' '+pad(state.word,9))+' '+paint('muted',pad(kindWord(task),8))+' ';
   // What gives way on a narrow terminal: the conversation's name, then the model; the time stays.
   const facts=[this.times(task),task.model&&width>=80?clip(task.model,24):'',width>=90?(task.sessionId===session?'이 대화':clip(task.sessionTitle,24)):''].filter(Boolean).join(ui(' · '));
   const room=Math.max(8,width-2-textWidth(head)-(facts?textWidth(facts)+2:0));
   lines.push(pointer(index===selected,paint)+head+(index===selected?paint('selected',clip(task.title,room)):clip(task.title,room))+' '.repeat(Math.max(0,room-textWidth(clip(task.title,room))))+(facts?'  '+paint('muted',facts):''));
   const note=taskNote(task);
   if(note)lines.push('    '+paint(task.waitsFor?'warn':'muted',clip(note,Math.max(8,width-4))));
  });
  if(!items.length)lines.push(paint('muted','하위 에이전트나 백그라운드 작업이 없습니다 (최근 24시간).'));
  const view=viewport(lines,height,this.offset,focus);
  // The first item brings its section title into view.
  this.offset=focus<=2?0:view.offset;
  return {lines:lines.slice(this.offset,this.offset+height)};
 }
 private async detail(task:CliTask){
  const time=(value:string|null)=>value?new Date(value).toLocaleString('ko-KR'):'-';
  await this.ctx.modal.message({title:'백그라운드 작업',body:[task.title,'','상태: '+states[task.state].word,'대화: '+task.sessionTitle,...task.detail?['종류: '+task.detail]:[],'시작: '+time(task.startedAt),...open(task)?['경과: '+this.times(task)]:['끝남: '+time(task.finishedAt)],...task.waitsFor?['대기: '+task.waitsFor]:[],'',...task.output?['출력 끝부분:',...task.output.split('\n').slice(-12)]:[open(task)?'아직 출력이 없습니다.':'끝난 작업의 출력은 대화에서 에이전트가 읽습니다.']]});
 }
 private async stop(task:CliTask){
  if(!open(task)){this.ctx.notify('이미 끝난 항목입니다.','warn');return;}
  if(task.id.startsWith('terminal:')){this.ctx.notify('터미널은 여기서 멈추지 않습니다. '+(task.detail??'')+' 로 붙어서 끝내세요.','warn');return;}
  const job=/^job:([0-9a-f-]{36}):(j-[0-9a-f]{6})$/.exec(task.id);
  if(job){
   if(!await this.ctx.modal.confirm({title:'백그라운드 작업 멈추기',body:[task.title,'대화: '+task.sessionTitle],action:'멈추기'}))return;
   try{const {stopped}=await (await this.ctx.client()).stopJob(task.sessionId,job[1]!,job[2]!);this.ctx.notify(stopped?ui('⏹ 백그라운드 작업을 멈췄습니다.'):'이미 끝난 작업입니다.','warn');}
   catch(error){this.ctx.notify('멈추지 못했습니다: '+errorText(error),'error');}
   await this.load();return;
  }
  if(task.kind!=='agent'||!task.runId){this.ctx.notify('이 항목은 여기서 멈출 수 없습니다. 대화를 멈추면(Esc) 함께 끝납니다.','warn');return;}
  const ok=await this.ctx.modal.confirm({title:'에이전트 멈추기',body:[task.title,'대화: '+task.sessionTitle,'','진행 중인 작업을 멈춥니다. 지금까지 바꾼 파일은 그대로 남습니다.'],action:'멈추기'});
  if(!ok)return;
  try{await (await this.ctx.client()).cancel(task.runId);this.ctx.notify(ui('⏹ 에이전트를 멈추도록 요청했습니다.'),'warn');}
  catch(error){this.ctx.notify('멈추지 못했습니다: '+errorText(error),'error');}
  await this.load();
 }
 key(key:Key):boolean{
  const items=this.items??[],task=this.current;
  const step=key.name==='up'?-1:key.name==='down'?1:key.name==='pageup'?-10:key.name==='pagedown'?10:key.name==='home'?-items.length:key.name==='end'?items.length:0;
  if(step){this.selectedId=items[Math.max(0,Math.min(items.length-1,this.index+step))]?.id??null;return true;}
  if(key.name==='right'){this.ctx.go('chat');return true;}
  if(key.name==='enter'){if(task?.kind==='agent')this.options.openAgent(task);else if(task)void this.detail(task);return true;}
  if(key.name==='char'&&/^[xXㅌ]$/.test(key.text??'')){if(task)void this.stop(task);return true;}
  if(key.name==='char'&&/^[rRㄱ]$/.test(key.text??'')){void this.load();return true;}
  return false;
 }
 hints(){return ui('↑↓ 고르기 · Enter 열기 · x 멈추기 · r 새로고침 · Esc/→ 대화로');}
}
