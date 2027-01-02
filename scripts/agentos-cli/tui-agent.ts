import {isResumable,isResumeWork} from '@agent-os/contracts/native-resume';
import {gatedModel,modelAccessQuotaNotice,openAIAstra} from '@agent-os/contracts/openai-model-access';
import {automationApprovalChoices as approvalChoices} from '@agent-os/contracts/automation-approval';
import {ui} from './tui-style.ts';
import type {CliModelTier,CliModelTiers,CliTierModel} from '@agent-os/contracts/cli-models';
import type {NativeEffortSetting,NativeEffortView,NativeQuestion,NativeQueueMode,NativeTier} from '@agent-os/contracts/native-agent';
import {modelLabel} from '@agent-os/contracts/native-run-status';
import {permissionModeArg,permissionModeInfo,PermissionMode} from '@agent-os/contracts/permission-mode';
import {permissionCardChoices,permissionChoice} from '@agent-os/contracts/tool-permissions';
import {callSummary,impactLine,impactSummary} from '@agent-os/contracts/approval-summary';
import {activeRun,openAsks,pendingQuestion,type ChatAsk,type ChatRun} from './chat-model.ts';
import {ChatSession,defaultSession,unusedSession} from './chat-session.ts';
import {ControlError} from './client.ts';
import {runDoctor,type DoctorReport} from './doctor.ts';
import {clip,painter,textWidth,wrap,type Tone} from './text.ts';
import {wheelRows,type AppContext,type Rendered,type Screen} from './tui-app.ts';
import {questionAnswer} from './tui-chat.ts';
import {editKey,emptyEditor,layoutEditor,type Editor,type Key} from './tui-input.ts';
import {applyPath,applySlash,atToken,localCommand,movedCommands,pathMatches,slashCatalog,slashMatches,type ReadDir,type SlashCommand} from './tui-slash.ts';
import {renderTranscript,todoRows,type Aside} from './tui-transcript.ts';
import {ComposerFeed,infoLine,statusBar,type ComposerFacts} from './tui-composer.ts';
import {renderDoctor} from './views.ts';
import {updateCommand} from './tui-update.ts';
import {sessionState} from './session.ts';

/*
 * The agent TUI (`agentos`, `agentos tui`; docs/tui.md): one conversation in the whole terminal, laid out as Claude Code and omp do —
 * the transcript on top (tool calls folded to one line, Ctrl+O unfolds; thinking on Ctrl+T), then the dock: what the agent works on
 * (spinner, time, todo list) or the card waiting for the owner (an ask_user question or a tool confirmation card, answered with the
 * keyboard), the status bar (providers · quota · context · the run's time and tokens), the multi-line input between two thin rules
 * (`❯`, `/` command and `@` file completion opening under it, ↑↓ history), the information line (session age · model and effort ·
 * git branch · work folder · mode · connection; both lines: tui-composer.ts) and one line of hints or notices.
 * Esc stops the work in progress (twice on an idle input clears it), F5 continues stopped work, Shift+Tab turns the reasoning effort,
 * Ctrl+P the model tier, Ctrl+Y the permission mode, ← ← on an empty input opens the tasks (tui-tasks.ts), the wheel scrolls, Ctrl+C
 * twice quits. Scrolled up, the view stays where it is while new output arrives below it.
 * Data: the conversation's snapshot and SSE stream through the owner CLI routes (chat-session.ts), so the web console shows the same
 * conversation live; answers go through /api/cli/questions/answer (the same question queue as the web cards).
 */

const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const spinner=[ui('·'),ui('✢'),ui('✳'),ui('✶'),ui('✻'),ui('✽'),ui('✻'),ui('✶'),ui('✳'),ui('✢')];
/** Ctrl+Y order, as Claude Code's (default → accept edits → plan); 전체 권한 and 허용된 도구만 only on purpose, with /mode full and /mode allowed. */
export const modeCycle:readonly PermissionMode[]=['auto','manual','acceptEdits','plan'];
/** The mode after `current` in the Ctrl+Y cycle (from full, dontAsk or an unknown mode, back to auto). */
export function nextMode(current:string|null|undefined):PermissionMode{
 const index=modeCycle.indexOf((current??'auto') as PermissionMode);
 return index<0?'auto':modeCycle[(index+1)%modeCycle.length]!;
}
/** Shift+Tab: the setting after the one in force, among `auto` and the levels the conversation's model supports. */
export function nextEffort(view:Pick<NativeEffortView,'setting'|'effective'|'supported'>):NativeEffortSetting{
 const order:NativeEffortSetting[]=['auto',...view.supported],at=order.indexOf(view.setting);
 // A level the model lacks (set for another model) goes on from the one it became.
 return order[((at<0?order.indexOf(view.effective):at)+1)%order.length]!;
}
export const tierOrder:readonly NativeTier[]=['light','standard','heavy','frontier'];
export interface ModelBinding {connectionId:string|null;model:string|null}
/** The tier a model stands in: as a tier's main model before a fallback, on the same connection before another one. */
export function tierOf(tiers:readonly CliModelTier[],now:ModelBinding):NativeTier|null{
 if(!now.model)return null;
 const exact=(item:CliTierModel|null)=>item?.model===now.model&&item?.connectionId===now.connectionId,same=(item:CliTierModel|null)=>item?.model===now.model;
 const ordered=tierOrder.flatMap(name=>tiers.find(item=>item.tier===name)??[]);
 return (ordered.find(item=>exact(item.main))??ordered.find(item=>same(item.main))??ordered.find(item=>item.fallbacks.some(exact))??ordered.find(item=>item.fallbacks.some(same)))?.tier??null;
}
/** Ctrl+P: the next tier after `from` (null: from the start) whose main model can serve now; null when there is no other. */
export function nextTier(tiers:readonly CliModelTier[],from:NativeTier|null):{tier:NativeTier;main:CliTierModel}|null{
 const start=from?tierOrder.indexOf(from):-1;
 for(let step=1;step<=tierOrder.length;step++){
  const name=tierOrder[(start+step)%tierOrder.length]!,main=tiers.find(item=>item.tier===name)?.main;
  if(name!==from&&main&&!main.problem)return {tier:name,main};
 }
 return null;
}
/** Two presses of ← within this time open the tasks. */
const doubleLeftMs=500;
export const agentKeys=[
 ui('Enter 보내기 · Shift+Enter/Ctrl+J/Alt+Enter 또는 줄 끝 \\ 줄바꿈 · ↑↓ 이전 입력 (여러 줄이면 줄 이동)'),
 ui('/ 명령 자동완성 (Tab/Enter 고르기) · @ 작업 폴더 파일 경로 완성'),
 ui('Esc 진행 중인 작업 멈추기 · 입력 중 Esc 두 번 입력 지우기 · Esc 목록 닫기'),
 ui('F5 멈춘·실패한 작업 이어서 진행'),
 ui('← ← (빈 입력에서 빠르게 두 번) 작업·에이전트 목록'),
 ui('Shift+Tab 추론 강도 바꾸기 (자동과 이 모델이 지원하는 강도 · 모든 대화 공통)'),
 ui('Ctrl+P 모델 등급 바꾸기 (light → standard → heavy → frontier · 이 대화만, 다음 턴부터)'),
 ui('Ctrl+Y 권한 모드 바꾸기 (자동 → 수동 → 편집 수락 → 계획)'),
 ui('마우스 휠 스크롤 · 글자 선택은 Option(macOS)/Shift를 누르고 끌기 · /mouse 휠 끄기/켜기'),
 ui('Ctrl+O 도구 호출 펼치기/접기 · Ctrl+T 생각 보기 · Ctrl+R 대화 목록 · PgUp/PgDn 스크롤 · End(빈 입력) 맨 아래 · Ctrl+L 다시 그리기'),
 ui('질문·확인 카드: ↑↓ 고르기 · 숫자 바로 고르기 · Space 여러 개 표시 · Enter 답하기 · y 허용 · n 거절 · 직접 입력해도 됨'),
 ui('Ctrl+C 입력 지우기, 두 번 끝내기 · Ctrl+D (빈 입력) 끝내기'),
 ui('작업 중 보내기: Enter 기본 방식 · Alt+Enter 다른 방식 (지금 끼어들기 ↔ 끝난 뒤) · 줄 앞 >> 끝난 뒤'),
];

type Popup={kind:'slash';items:SlashCommand[];selected:number}|{kind:'path';items:string[];selected:number;token:{start:number;query:string}};
/** A card in the dock: an open question by askId, or the question the last run ended with (an older Control without askIds). */
interface Card {ask:ChatAsk|null;question:NativeQuestion;confirm:boolean}

export interface AgentOptions {
 session?:string|undefined;newSession?:boolean|undefined;/** Open the conversation used last instead of a new one (agentos chat --continue). */continueLast?:boolean|undefined;
 /** The agent's work folder: `@` completion lists it, the information line names it when Control does not. */
 workspace:string;
 /** Where the web console is (/web, the setup outro). */
 webUrl?:(()=>Promise<string>)|undefined;
 /** Offer the setup wizard when Control is down or no model is connected (agentos tui; off for tests and `agentos chat`). */
 setup?:boolean|undefined;
 /** Handle idle Esc locally when chat is the default screen. */
 focus?:boolean|undefined;
 readDir?:ReadDir|undefined;
 /** The check `/doctor` runs (tests give their own). */
 doctor?:(()=>Promise<DoctorReport>)|undefined;
 now?:(()=>number)|undefined;
}

export class AgentScreen implements Screen {
 readonly id='chat' as const;
 session:ChatSession|null=null;
 editor:Editor=emptyEditor();
 showThinking=false;expandTools=false;
 readonly asides:Aside[]=[];
 history:string[]=[];
 private historyIndex:number|null=null;private draft='';
 private opening=false;private problem:string|null=null;private sending=false;
 private popupClosedFor:string|null=null;private popupSelected=0;
 private cardKey='';private cardSelected=0;
 private approvalPage=0;/** The card shows its whole call and report, a page at a time. */private cardDetail=false;private marked=new Set<string>();
 private lastEscape=0;private lastInterrupt=0;
 private defaultModel:string|null=null;private setupOffered=false;
 /** The first transcript row shown while scrolled up; null: at the end, following new output. */
 private top:number|null=null;private rowCount=0;private bodyRows=0;private layoutKey='';
 // A composer key or spinner frame need not wrap the entire conversation again.
 private transcriptCache:{key:string;rows:string[]}|null=null;
 private lastLeft=Number.NEGATIVE_INFINITY;private resuming=false;
 /** The conversation Esc goes back to from a sub-agent's session. */
 private returnTo:string|null=null;
 /** What Shift+Tab and Ctrl+P chose, until Control's own answer is newer than the choice; the tier Ctrl+P chose last. */
 private ahead:{at:number;runId:string|null;effort?:string;model?:string}|null=null;private lastTier:{tier:NativeTier;model:string}|null=null;
 private turning:Promise<void>=Promise.resolve();
 private timer:NodeJS.Timeout|undefined;
 private lastHeight=24;private lastWidth=80;private wasWorking=false;
 /** Control's facts for the two lines around the input: read while nothing is typed, and when a turn ends. */
 readonly feed:ComposerFeed;
 constructor(private readonly ctx:AppContext,private readonly options:AgentOptions){
  this.feed=new ComposerFeed({
   // An older Control (or a test client) without the route: the lines show what the event stream alone tells.
   fetch:async sessionId=>{const client=await this.ctx.client();return typeof client.composerStatus==='function'?client.composerStatus(sessionId??undefined):null;},
   onChange:()=>{if(this.ctx.current()==='chat')this.ctx.invalidate();},
   now:()=>this.now(),
  });
 }
 private now(){return this.options.now?.()??Date.now();}

 enter(options?:Record<string,unknown>){
  if(typeof options?.session==='string'){this.setEditor(emptyEditor());void this.switchTo(options.session).catch(error=>{this.problem=errorText(error);this.ctx.notify(this.problem,'error');});}
  else if(!this.session&&!this.opening)void this.open();
  // The spinner and the elapsed time move while a run works (redrawn only then, and only on this screen).
  this.timer??=setInterval(()=>{if(this.ctx.current()==='chat'&&this.session&&activeRun(this.session.model))this.ctx.invalidate();},160);
  this.timer.unref?.();
  this.feed.start();
 }
 capturesText(){return true;}
 title(){const model=this.session?.model;return model?(model.parentSessionId?ui('⎇ 하위 에이전트: '):'')+(model.title||'새 대화'):'새 대화';}
 /** The conversation the TUI is in: the one shown, or the one a shown sub-agent's session was opened from. */
 get mainSession(){return this.child?this.returnTo??this.session?.model.parentSessionId??null:this.session?.sessionId??null;}
 /** The open session is a sub-agent's own (read-only; opened from the tasks). */
 /** What the terminal says after the TUI closed: the conversation left, whether it still works, and how to come back. Null when it was never used. */
 farewell():string|null{
  const id=this.mainSession,model=this.session?.model;
  if(!id||!model||(!this.child&&!model.runs.length))return null;
  const working=!this.child&&Boolean(activeRun(model));
  return (working?'작업은 백그라운드에서 계속됩니다.':'대화에서 나왔습니다.')+'\n다시 연결: agentos chat --session '+id;
 }
 private get child(){return Boolean(this.session?.model.parentSessionId);}
 async close(){if(this.timer)clearInterval(this.timer);this.timer=undefined;this.feed.stop();await this.session?.close();}
 /** A change of the conversation: when its run has just ended, the lines around the input are read again (quota, context, git). */
 private sessionChanged(){
  this.transcriptCache=null;
  const working=Boolean(this.session&&activeRun(this.session.model));
  if(this.wasWorking&&!working)void this.feed.refresh(true);
  this.wasWorking=working;
  this.ctx.invalidate();
 }

 private async open(){
  this.opening=true;this.problem=null;this.ctx.invalidate();
  try{
   const client=await this.ctx.client();
   if(this.options.setup&&!this.setupOffered){
    const health=await client.health();
    if(!health.ok){this.setupOffered=true;this.problem='Control이 응답하지 않습니다 ('+health.detail+'). /setup 으로 설정 마법사를 엽니다.';this.ctx.go('setup',{reason:'control'});return;}
   }
   const overview=await client.overview().catch(()=>null);
   this.defaultModel=overview?.agent.model??null;
   if(this.options.setup&&!this.setupOffered&&overview&&(!overview.models.length||!overview.agent.model)){this.setupOffered=true;this.ctx.go('setup',{reason:'model'});return;}
   let id=this.options.session;
   if(!id&&this.options.newSession)id=(await client.createSession()).id;
   let working=0;
   if(!id){
    // Never joins a conversation at work by itself (owner, 2026-12-23): a new one, or one left unused earlier.
    const items=(await client.sessions()).items;
    id=(this.options.continueLast?defaultSession(items):unusedSession(items,this.now()))?.id??(await client.createSession()).id;
    working=items.filter(item=>item.id!==id&&item.parentSessionId===null&&(item.lastState==='running'||item.lastState==='queued')).length;
   }
   await this.switchTo(id);
   if(working)this.ctx.notify('백그라운드에서 작업 중인 대화 '+working+ui('개 · /resume 으로 골라 연결'));
  }catch(error){this.problem=errorText(error);}
  finally{this.opening=false;this.ctx.invalidate();}
 }
 async switchTo(id:string){
  const client=await this.ctx.client();
  if(this.session&&!this.child)this.returnTo=this.session.sessionId;
  await this.session?.close();
  const session=new ChatSession(client,id,()=>this.sessionChanged());
  this.session=session;this.transcriptCache=null;this.top=null;this.ahead=null;this.lastTier=null;this.problem=null;this.asides.length=0;this.wasWorking=false;
  this.feed.setSession(id);
  await session.load();
  session.start();
  // ↑ brings back what was asked in this conversation before, oldest first, then what this terminal sends.
  this.history=session.model.runs.filter(run=>run.parentRunId===null&&run.prompt&&!run.wake&&!run.prompt.startsWith('질문: ')).map(run=>run.prompt).slice(-100);
  this.historyIndex=null;
  if(session.model.parentSessionId){this.ctx.notify(ui('하위 에이전트의 기록입니다 (읽기 전용) · Esc 원래 대화로 · /stop 이 에이전트 멈추기'));return;}
  this.ctx.notify('대화 '+id.slice(0,8)+ui(' · 웹 콘솔에서도 같은 대화가 보입니다 · /resume 다른 대화'));
 }
 private async pick(resume=false){
  try{
   const client=await this.ctx.client();
   const items=(await client.sessions()).items.filter(item=>item.parentSessionId===null).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
   const stopped=resume&&this.stoppedRun();
   const head=[...stopped?[{label:ui('▶ 이 대화의 멈춘 작업 이어서 진행'),detail:'/resume'}]:[],{label:'+ 새 대화'}];
   const choice=await this.ctx.modal.choose({title:resume?'이어 갈 대화':'대화 목록',items:[...head,...items.map(item=>({label:(item.id===this.session?.sessionId?ui('● '):'')+(item.title||'(제목 없음)')+(item.channel==='discord'?' [Discord]':''),detail:item.updatedAt.slice(5,16).replace('T',' ')+ui(' · ')+sessionState(item)+ui(' · ')+item.preview.replace(/\s+/g,' ').slice(0,60)}))],selected:Math.max(0,items.findIndex(item=>item.id===this.session?.sessionId)+head.length)});
   if(choice===null)return;
   if(stopped&&choice===0){await client.resume(this.session!.sessionId,undefined,stopped.id);this.ctx.notify('멈춘 작업을 이어서 진행하도록 요청했습니다.');return;}
   const index=choice-head.length;
   await this.switchTo(index<0?(await client.createSession()).id:items[index]!.id);
  }catch(error){this.ctx.notify('대화 목록을 읽지 못했습니다: '+errorText(error),'error');}
 }

 /** The card waiting for the owner: the newest open ask (a confirmation card first), else the question the last run ended with. */
 card():Card|null{
  const model=this.session?.model;
  if(!model)return null;
  const asks=openAsks(model).filter(item=>!item.question.automation||Date.parse(item.question.automation.expiresAt)>Date.now());
  const ask=asks.filter(item=>item.question.automation||item.question.call||permissionCardChoices(item.question)).at(-1)??asks.at(-1)??null;
  let card:Card|null=null;
  if(ask)card={ask,question:ask.question,confirm:Boolean(ask.question.call||permissionCardChoices(ask.question))};
  else if(!activeRun(model)){const question=pendingQuestion(model);if(question)card={ask:null,question,confirm:false};}
  const key=card?(card.ask?.askId??'')+JSON.stringify(card.question):'';
  if(key!==this.cardKey){this.cardKey=key;this.cardSelected=0;this.approvalPage=0;this.cardDetail=false;this.marked=new Set();}
  return card;
 }
 /** The choices shown on a card: a confirmation card offers 한 번 허용 · 거절 · 중단 (항상 허용 is chosen on the web card). */
 private cardOptions(card:Card):{label:string;description?:string|undefined}[]{
  if(!card.confirm)return card.question.options??[];
  const choices=permissionCardChoices(card.question);
  return [{label:permissionChoice.once,description:choices?.once.description??'이 호출만 실행합니다'},{label:permissionChoice.refuse,description:ui('실행하지 않습니다 · 직접 입력하면 이유와 함께 거절')},{label:permissionChoice.abort,description:'실행하지 않고 이 작업 전체를 멈춥니다'}];
 }
 private async answerCard(card:Card,choice:string|null,typed:string){
  const session=this.session;
  if(!session)return;
  const client=await this.ctx.client();
  try{
   if(card.question.automation&&card.ask){
    const action=choice??card.question.options?.[this.cardSelected]?.label;
    if(!action)return;
    const reason=typed.trim(),needsReason=action===approvalChoices.refuse||action===approvalChoices.revise;
    if(needsReason&&!reason){this.ctx.notify('이유를 입력하고 Enter를 누르세요.','warn');return;}
    if(!needsReason&&reason){this.ctx.notify('거절 또는 수정 요청을 선택한 뒤 이유를 입력하세요.','warn');return;}
    const {results}=await client.answerQuestions([{askId:card.ask.askId,answer:action+(needsReason?': '+reason:'')}]);
    const result=results[0];
    if(!result?.ok)throw new Error(result?.message??'자동화 승인에 답하지 못했습니다.');
    if(action!==approvalChoices.trial)card.ask.state='answered';
    this.ctx.notify(result.message??'자동화 승인에 답했습니다.');
    return;
   }
   if(card.confirm){
    const abort=choice===permissionChoice.abort,reason=typed.trim();
    const answer=choice===permissionChoice.once&&!reason?permissionChoice.once:permissionChoice.refuse;
    if(!card.ask)throw new Error('이 확인 카드는 askId가 없어 웹 콘솔에서 답해야 합니다.');
    await client.answerQuestions([{askId:card.ask.askId,answer}]);
    card.ask.state='answered';
    if(abort){const run=activeRun(session.model);if(run)await client.cancel(run.id);}
    this.ctx.notify(answer===permissionChoice.once?ui('▶ 한 번 허용했습니다.'):abort?ui('⏹ 거절하고 작업을 멈췄습니다.'):ui('⏹ 거절했습니다.'));
    if(reason)await session.input(reason);
    return;
   }
   const options=card.question.options??[];
   const selected=choice?options.findIndex(option=>option.label===choice):this.cardSelected;
   const answer=questionAnswer(card.question,Math.max(0,selected),this.marked,typed);
   if(!answer){this.ctx.notify('답을 고르거나 입력하세요.','warn');return;}
   if(card.ask){
    // The queue takes the answer itself (the label, the marked labels, or the typed text), as the web card sends it.
    const chosen=card.question.kind==='multi'?[...this.marked]:choice?[choice]:[];
    const text=typed.trim()||(chosen.length?chosen.join(', '):options[this.cardSelected]?.label??'');
    try{await client.answerQuestions([{askId:card.ask.askId,answer:text}]);card.ask.state='answered';this.ctx.notify('답했습니다: '+clip(text,60));return;}
    catch(error){if(!(error instanceof ControlError)||error.status!==404)throw error;/* an older Control: answer in the chat */}
   }
   await session.input(answer);
   this.ctx.notify('답했습니다.');
  }catch(error){this.ctx.notify('답하지 못했습니다: '+errorText(error),'error');}
  finally{this.editor=emptyEditor();this.ctx.invalidate();}
 }

 private popup():Popup|null{
  const text=this.editor.text;
  if(this.popupClosedFor===text)return null;
  const slash=slashMatches(text);
  if(slash.length&&!(slash.length===1&&text==='/'+slash[0]!.name&&!slash[0]!.args)){this.popupSelected=Math.min(this.popupSelected,slash.length-1);return {kind:'slash',items:slash,selected:this.popupSelected};}
  const token=atToken(this.editor);
  if(token){const items=pathMatches(this.options.workspace,token.query,this.options.readDir);if(items.length){this.popupSelected=Math.min(this.popupSelected,items.length-1);return {kind:'path',items,selected:this.popupSelected,token};}}
  return null;
 }
 private setEditor(editor:Editor){if(editor.text!==this.editor.text){this.popupSelected=0;this.popupClosedFor=null;}this.editor=editor;}
 private choosePopup(popup:Popup):'run'|'applied'{
  if(popup.kind==='path'){this.setEditor(applyPath(this.editor,popup.token,popup.items[popup.selected]!));return 'applied';}
  const command=popup.items[popup.selected]!;
  this.setEditor(applySlash(command));
  // A command without a required argument runs at once (as Claude Code's Enter on a suggestion); `<질문>` waits for its argument.
  return command.args.startsWith('<')?'applied':'run';
 }

 async submit(text:string,other=false){
  const session=this.session,trimmed=text.trim();
  if(!trimmed||this.sending)return;
  if(this.history.at(-1)!==trimmed)this.history.push(trimmed);
  this.historyIndex=null;this.setEditor(emptyEditor());this.top=null;
  const moved=movedCommands[/^\/(\w+)$/.exec(trimmed)?.[1]??''];
  if(moved){this.ctx.notify(moved,'warn');return;}
  const local=localCommand(trimmed);
  if(local&&await this.runLocal(local.name,local.args))return;
  if(!session){this.ctx.notify('대화가 아직 열리지 않았습니다.','warn');return;}
  if(this.child&&!trimmed.startsWith('/')){this.setEditor({text,cursor:text.length});this.ctx.notify(ui('하위 에이전트의 세션은 읽기 전용입니다. Esc로 원래 대화에 돌아가 지시하세요.'),'warn');return;}
  this.sending=true;this.ctx.notify(ui('보내는 중…'),'accent');
  if(/^\/model\s+/i.test(trimmed)&&gatedModel(trimmed.replace(/^\/model\s+/i,'').split('/').at(-1)??'')){this.aside(modelAccessQuotaNotice);this.ctx.invalidate();}
  try{
   const mode:NativeQueueMode|undefined=other?((await session.defaultQueueMode())==='steer'?'followUp':'steer'):undefined;
   const result=await session.input(trimmed,mode);
   if(result.kind==='sent')this.ctx.notify(result.steered?'진행 중인 작업에 메시지를 더했습니다.':result.followUp?'지금 작업이 끝나면 보냅니다 (/queue 대기 목록).':'');
   else if(result.kind==='info'){this.ctx.notify('');if(result.text)this.aside(result.text);if(/^\/mode\b/.test(trimmed))await this.refreshMode();void this.feed.refresh(true);}
   else if(result.kind==='new')await this.switchTo(result.sessionId);
   else this.ctx.notify(result.runId?ui('⏹ 작업을 멈추도록 요청했습니다.'):'진행 중인 작업이 없습니다.');
  }catch(error){
   if(!this.editor.text)this.setEditor({text,cursor:text.length});
   this.ctx.notify('보내지 못했습니다: '+errorText(error),'error');
  }finally{this.sending=false;this.ctx.invalidate();}
 }
 aside(text:string,tone?:Tone,rows?:string[]){this.asides.push({afterRuns:this.session?this.session.model.runs.filter(run=>run.parentRunId===null).length:0,text,...tone?{tone}:{},...rows?{rows}:{}});}
 private async refreshMode(){try{const detail=await (await this.ctx.client()).detail(this.session!.sessionId);if(this.session)this.session.model.mode=detail.session.permissionMode??this.session.model.mode;}catch{/* the status line keeps the old word */}}
 /** A command the TUI answers itself. False: not handled here after all (it goes to Control). */
 private async runLocal(name:string,args:string):Promise<boolean>{
  switch(name){
   case 'exit':case 'quit':case 'detach':this.ctx.quit();return true;
   case 'new':{const client=await this.ctx.client();await this.switchTo((await client.createSession(args||undefined)).id);return true;}
   case 'resume':
    if(uuid.test(args)){await this.switchTo(args);return true;}
    if(args)return false;   // `/resume 메모`: Control continues the stopped work with the note.
    await this.pick(true);return true;
   case 'sessions':await this.pick();return true;
   case 'stop':await this.interrupt();return true;
   case 'setup':case 'settings':case 'status':case 'models':this.ctx.go(name);return true;
   case 'tasks':this.ctx.go('task-pipeline');return true;
   case 'workers':this.ctx.go('tasks');return true;
   case 'doctor':await this.doctor();return true;
   case 'logs':this.aside('로그는 TUI 밖의 전용 뷰어로 봅니다. 다른 터미널에서 `agentos logs`를 실행하세요 (이어 보기만: `agentos logs --follow`).');return true;
   case 'mouse':{
    const mouse=this.ctx.mouse;
    if(!mouse){this.ctx.notify('이 화면에는 마우스 보고가 없습니다.','warn');return true;}
    mouse.set(args==='on'?true:args==='off'?false:!mouse.on);
    this.ctx.notify(mouse.on?ui('마우스 휠로 스크롤합니다 · 글자 선택은 Option(macOS)/Shift를 누르고 끌기'):ui('마우스 보고를 껐습니다 · 글자를 그냥 끌어 선택하세요 · 스크롤은 PgUp/PgDn · /mouse 다시 켜기'));
    return true;
   }
   case 'update':
    try{await updateCommand(args,{home:this.ctx.home,modal:this.ctx.modal,aside:(text,tone)=>this.aside(text,tone)});}
    catch(error){this.aside('업데이트 정보를 읽지 못했습니다: '+errorText(error),'error');}
    return true;
   case 'thinking':this.showThinking=!this.showThinking;this.ctx.notify(this.showThinking?'생각을 보여 줍니다 (Ctrl+T 끄기).':'생각을 숨깁니다.');return true;
   case 'expand':this.expandTools=!this.expandTools;this.ctx.notify(this.expandTools?'도구 호출을 펼쳤습니다 (Ctrl+O 접기).':'도구 호출을 접었습니다.');return true;
   case 'web':{const web=await this.options.webUrl?.().catch(()=>null);this.aside(web?'웹 콘솔: '+web+'\n같은 대화가 채팅 목록에 있습니다 (대화 '+(this.session?.sessionId.slice(0,8)??'-')+').':'웹 콘솔 주소를 알 수 없습니다 (agentos status).');return true;}
   case 'model-check':{
    const [id,modelId,...extra]=args.split(/\s+/),gated=gatedModel(modelId??openAIAstra);
    if(!id||!gated||extra.length){this.aside('/model-check <연결ID> [모델ID] (연결 ID: agentos model list)','warn');return true;}
    this.aside(modelAccessQuotaNotice);this.ctx.invalidate();
    try{const result=await (await this.ctx.client()).checkModelAccess(id,gated.id);this.aside(result.message,result.state==='confirmed'?undefined:'warn');void this.feed.refresh(true);}
    catch(error){this.aside(errorText(error),'error');}
    return true;
   }
   case 'quota':{
    try{
     const {quotaCall,runQuota}=await import('./quota.ts'),said:string[]=[],say=(text:string)=>{said.push(text);};
     const code=await runQuota(args.split(/\s+/).filter(Boolean),quotaCall(await this.ctx.client()),{out:say,err:say});
     this.aside(said.join('\n'),code===0?undefined:'warn');
    }catch(error){this.aside('구독 한도: '+errorText(error),'error');}
    return true;
   }
   case 'git':{
    try{const {gitSourcesFlow}=await import('./tui-git.ts');const said=await gitSourcesFlow(this.ctx.modal,await this.ctx.client());if(said)this.aside(said);}
    catch(error){this.aside('Git 소스: '+errorText(error),'error');}
    return true;
   }
   case 'remote':{
    // Shown beside the conversation on this screen only: nothing of it is sent to Control as a message.
    try{const {remoteSlash}=await import('./tui-remote-command.ts');await remoteSlash(args,this.ctx,(text,tone)=>this.aside(text,tone));}
    catch(error){this.aside('원격: '+errorText(error),'error');}
    return true;
   }
   case 'help':
    await this.ctx.modal.message({title:'단축키와 명령',body:[...agentKeys,'',...slashCatalog.map(command=>'/'+command.name+(command.args?' '+command.args:'')+ui(' — ')+command.description)]});
    return true;
   default:return false;
  }
 }
 /** `/doctor`: the check of `agentos doctor`, beside the conversation. */
 private async doctor(){
  this.ctx.notify(ui('점검 중…'),'accent');
  try{
   const report=await (this.options.doctor?.()??runDoctor({home:this.ctx.home,root:this.ctx.root,client:await this.ctx.client()}));
   this.aside('',undefined,[...renderDoctor(report,{width:Math.max(30,this.lastWidth-4),paint:painter(false)}),'','고치기: 터미널에서 agentos doctor','안전한 것만 한 번에: agentos doctor --fix'].map(ui));
   this.ctx.notify('');
  }catch(error){this.ctx.notify('점검하지 못했습니다: '+errorText(error),'error');}
 }
 /** The newest main run when it stopped before it was done (failed, cancelled, interrupted) and nothing works now: what F5 continues. */
 private stoppedRun():ChatRun|null{
  const model=this.session?.model;
  if(!model||activeRun(model))return null;
  const last=[...model.runs].reverse().find(run=>run.parentRunId===null&&!run.rewoundAt&&(model.parentSessionId||isResumeWork(run.prompt)));
  return last&&isResumable(last.state)?last:null;
 }
 /** F5: continues the stopped work of this conversation. */
 async resumeStopped(){
  const session=this.session;
  if(!session||this.resuming)return;
  if(activeRun(session.model)){this.ctx.notify('작업이 이미 진행 중입니다. 이어서 진행할 멈춘 작업이 없습니다.','warn');return;}
  const stopped=this.stoppedRun();
  if(!stopped){this.ctx.notify('이어서 진행할 작업이 없습니다 (마지막 작업이 멈추거나 실패하지 않았습니다).','warn');return;}
  this.resuming=true;this.top=null;
  try{await (await this.ctx.client()).resume(session.sessionId,undefined,stopped.id);this.ctx.notify(ui('▶ 멈춘 작업을 이어서 진행합니다.'),'ok');}
  catch(error){this.ctx.notify('이어서 진행하지 못했습니다: '+errorText(error),'error');}
  finally{this.resuming=false;}
 }
 /** Esc / /stop: stops the run in progress. */
 private async interrupt():Promise<boolean>{
  const run=this.session?activeRun(this.session.model):null;
  if(!run)return false;
  try{await (await this.ctx.client()).cancel(run.id);this.ctx.notify(ui('⏹ 작업을 멈추도록 요청했습니다.'),'warn');}
  catch(error){this.ctx.notify('멈추지 못했습니다: '+errorText(error),'error');}
  return true;
 }
 /** Changes made with a key are applied one after another, so quick presses each move one step on. */
 private inTurn(work:()=>Promise<void>):Promise<void>{return this.turning=this.turning.then(work).catch(error=>{this.ctx.notify('바꾸지 못했습니다: '+errorText(error),'error');});}
 /** Shift+Tab: the next reasoning effort the conversation's model supports. The setting is Control's one for every conversation (`/effort`). */
 cycleEffort(){return this.inTurn(async()=>{
  const session=this.session;
  if(!session)return;
  const client=await this.ctx.client(),view=(await client.side('/model',session.sessionId)).effort;
  if(!view){this.ctx.notify('이 Control은 모델이 지원하는 추론 강도를 알려 주지 않습니다 (이전 버전). /effort <강도> 로 바꾸세요.','warn');return;}
  if(!view.reasoning){this.ctx.notify('이 대화의 모델은 추론 강도를 지원하지 않습니다.','warn');return;}
  const next=nextEffort(view);
  await client.side('/effort '+next,session.sessionId);
  // `auto` is a level of the model's own: read what it became.
  const effective=next==='auto'?(await client.side('/model',session.sessionId).catch(()=>null))?.effort?.effective??null:next;
  this.choose(session,{...effective?{effort:effective}:{}});
  this.ctx.notify('추론 강도: '+(next==='auto'?'자동'+(effective?' (이 모델은 '+effective+')':''):next)+ui(' — 모든 대화 공통, 다음 작업부터 적용'));
 });}
 /** What was just chosen, for the information line until Control's answer has it. */
 private choose(session:ChatSession,what:{effort?:string;model?:string}){
  if(this.session!==session)return;
  this.ahead={at:Date.now(),runId:activeRun(session.model)?.id??null,...this.ahead?.model?{model:this.ahead.model}:{},...what};
  void this.feed.refresh(true);
 }
 /** The choice still ahead of what Control and the run say, or null. */
 private pendingChoice(run:ChatRun|null){
  const ahead=this.ahead;
  if(!ahead)return null;
  const newer=this.feed.status!==null&&Date.parse(this.feed.status.generatedAt)>ahead.at;
  // A run at work keeps its own effort and model, so the choice stays beside it until that run is over.
  if(newer&&!(run&&run.id===ahead.runId))return this.ahead=null;
  return ahead;
 }
 /** The model the conversation's next run uses: its own choice, else the default. */
 private async binding(session:ChatSession):Promise<ModelBinding>{
  const client=await this.ctx.client(),{session:row}=await client.detail(session.sessionId);
  if(row.model)return {connectionId:row.connectionId,model:row.model};
  const agent=(await client.overview()).agent;
  return {connectionId:agent.connectionId,model:agent.model};
 }
 /** Ctrl+P: this conversation goes to the main model of the next tier that can serve (`/model <connection>/<model>` as a side command). */
 cycleTier(){return this.inTurn(async()=>{
  const session=this.session;
  if(!session)return;
  if(this.child){this.ctx.notify(ui('하위 에이전트의 모델은 여기서 바꿀 수 없습니다. Esc로 원래 대화에 돌아가세요.'),'warn');return;}
  const client=await this.ctx.client();
  let tiers:CliModelTiers['tiers'];
  try{tiers=(await client.modelTiers()).tiers;}
  catch(error){
   if(!(error instanceof ControlError)||error.status!==404)throw error;
   this.ctx.notify('이 Control은 모델 등급을 모릅니다 (이전 버전). agentos update 로 업데이트하거나 /model <이름> 으로 고르세요.','warn');return;
  }
  const before=await this.binding(session);
  // Two tiers may share a model: then the one chosen here last says where the turn stands.
  const from=this.lastTier&&this.lastTier.model===before.model?this.lastTier.tier:tierOf(tiers,before),next=nextTier(tiers,from);
  if(!next){this.ctx.notify('바꿀 수 있는 다른 모델 등급이 없습니다'+(from?' (지금 '+from+')':'')+'. /models 에서 등급별 모델을 확인하세요.','warn');return;}
  const {main,tier}=next,name=main.name??modelLabel(main.model);
  // The connection id as the provider part names exactly one account's provider and transport (native-agent.ts `case 'model'`).
  const answer=await client.side('/model '+main.connectionId+'/'+main.model,session.sessionId);
  const after=await this.binding(session);
  if(after.model!==main.model&&after.model===before.model){this.ctx.notify('모델을 바꾸지 못했습니다 ('+tier+ui(' · ')+name+'): '+answer.text.split('\n')[0]!.split('`').join(''),'warn');return;}
  this.lastTier={tier,model:after.model??main.model};
  this.ahead=null;
  this.choose(session,{model:name});
  this.ctx.notify('모델 등급: '+tier+ui(' · ')+name+' ('+main.providerName+')'+ui(' — 이 대화만, 다음 턴부터 적용'));
 });}
 /** Ctrl+Y: the next permission mode for this conversation (/mode as a side command, like the web chip). */
 async cycleMode(){
  const session=this.session;
  if(!session)return;
  if(this.child){this.ctx.notify(ui('하위 에이전트는 원래 대화의 권한 모드를 따릅니다. Esc로 돌아가 바꾸세요.'),'warn');return;}
  const next=nextMode(session.model.mode);
  try{
   await (await this.ctx.client()).side('/mode '+permissionModeArg(next),session.sessionId);
   session.model.mode=next;
   void this.feed.refresh(true);
   this.ctx.notify('권한 모드: '+permissionModeInfo[next].label+ui(' — ')+permissionModeInfo[next].description);
  }catch(error){this.ctx.notify('모드를 바꾸지 못했습니다: '+errorText(error),'error');}
 }
 private historyStep(direction:-1|1):boolean{
  if(!this.history.length)return false;
  if(direction<0){
   if(this.historyIndex===null){this.draft=this.editor.text;this.historyIndex=this.history.length-1;}
   else this.historyIndex=Math.max(0,this.historyIndex-1);
  }else{
   if(this.historyIndex===null)return false;
   this.historyIndex++;
   if(this.historyIndex>=this.history.length){this.historyIndex=null;this.setEditor({text:this.draft,cursor:this.draft.length});return true;}
  }
  const text=this.history[this.historyIndex]!;
  this.setEditor({text,cursor:text.length});
  return true;
 }

 /** Moves the view `rows` up (or down when negative); at the end it follows new output again. */
 private scrollBy(rows:number){
  // A negative top is a distance from the tail until the next full layout.
  if(this.top===null||this.top<0){const relative=(this.top??0)-rows;this.top=relative<0?relative:null;return;}
  const end=Math.max(0,this.rowCount-this.bodyRows),next=(this.top??end)-rows;
  this.top=next>=end?null:Math.max(0,next);
 }

 async key(key:Key):Promise<boolean>{
  if(key.name==='wheelup'||key.name==='wheeldown'){
   const up=key.name==='wheelup',list=this.popup();
   if(list)this.popupSelected=Math.max(0,Math.min(list.items.length-1,list.selected+(up?-wheelRows:wheelRows)));
   else this.scrollBy(up?wheelRows:-wheelRows);
   return true;
  }
  const focus=Boolean(this.options.focus),now=this.now();
  this.feed.typed();
  // ← on an empty input has nothing to move: twice quickly opens the tasks. With text it only moves the cursor.
  const left=key.name==='left'&&!this.editor.text,twice=left&&now-this.lastLeft<=doubleLeftMs;
  this.lastLeft=left&&!twice?now:Number.NEGATIVE_INFINITY;
  if(twice){this.ctx.go('tasks');return true;}
  if(key.name==='ctrl'&&key.letter==='c'){
   // Ctrl+C clears what is typed; on an empty input it asks for a second press within 2 s, then quits (Claude Code, omp).
   if(this.editor.text){this.setEditor(emptyEditor());this.lastInterrupt=now;this.ctx.notify(ui('입력을 지웠습니다 · Ctrl+C 한 번 더 누르면 끝냅니다'));return true;}
   if(now-this.lastInterrupt<2000){this.ctx.quit();return true;}
   this.lastInterrupt=now;this.ctx.notify('Ctrl+C 한 번 더 누르면 나갑니다 (진행 중인 작업은 백그라운드에서 계속됩니다)','warn');return true;
  }
  if(key.name==='ctrl'&&key.letter==='d'){if(!this.editor.text){this.ctx.quit();return true;}return true;}
  if(key.name==='ctrl'&&key.letter==='l')return false;
  if(key.name==='ctrl'&&key.letter==='t'){this.showThinking=!this.showThinking;return true;}
  if(key.name==='ctrl'&&key.letter==='o'){this.expandTools=!this.expandTools;return true;}
  if(key.name==='ctrl'&&key.letter==='r'){void this.pick();return true;}
  if(key.name==='pageup'){this.scrollBy(Math.max(3,this.lastHeight-10));return true;}
  if(key.name==='pagedown'){this.scrollBy(-Math.max(3,this.lastHeight-10));return true;}
  if((key.name==='up'||key.name==='down')&&key.ctrl){this.scrollBy(key.name==='up'?1:-1);return true;}
  if(key.name==='end'&&!this.editor.text){this.top=null;return true;}
  if(key.name==='ctrl'&&key.letter==='p'){await this.cycleTier();return true;}
  if(key.name==='ctrl'&&key.letter==='y'){await this.cycleMode();return true;}
  if(key.name==='backtab'){await this.cycleEffort();return true;}
  if(key.name==='f5'){await this.resumeStopped();return true;}
  const popup=this.popup();
  if(popup){
   if(key.name==='up'){this.popupSelected=(popup.selected+popup.items.length-1)%popup.items.length;return true;}
   if(key.name==='down'){this.popupSelected=(popup.selected+1)%popup.items.length;return true;}
   if(key.name==='tab'){this.choosePopup(popup);return true;}
   if(key.name==='escape'){this.popupClosedFor=this.editor.text;return true;}
   if(key.name==='enter'){if(this.choosePopup(popup)==='run')await this.submit(this.editor.text);return true;}
  }
  if(key.name==='tab')return true;
  if(key.name==='escape'){
   // An answer being typed on a card is taken back first: Esc must not end the whole run by surprise. The next Esc stops it.
   if(this.editor.text&&this.card()){this.setEditor(emptyEditor());this.ctx.notify('입력하던 답을 지웠습니다.');return true;}
   const parent=this.session?.model.parentSessionId;
   if(parent&&!this.editor.text){await this.switchTo(this.returnTo??parent).catch(error=>this.ctx.notify('대화를 열지 못했습니다: '+errorText(error),'error'));return true;}
   if(!parent&&await this.interrupt())return true;
   if(this.editor.text){
    if(now-this.lastEscape<1000){this.setEditor(emptyEditor());this.lastEscape=0;this.ctx.notify('입력을 지웠습니다.');}
    else{this.lastEscape=now;this.ctx.notify('Esc 한 번 더 누르면 입력을 지웁니다');}
    return true;
   }
   if(this.top!==null){this.top=null;return true;}
   return focus;
  }
  const card=this.card();
  if(card&&!this.editor.text){
   if(card.question.call&&key.name==='char'&&/^[dDㅇ]$/.test(key.text??'')){this.cardDetail=!this.cardDetail;this.approvalPage=0;return true;}
   if((card.question.automation||this.cardDetail)&&key.name==='char'&&(key.text==='['||key.text===']')){
    this.approvalPage=Math.max(0,this.approvalPage+(key.text===']'?1:-1));return true;
   }
   const options=this.cardOptions(card);
   if((key.name==='up'||card.confirm&&key.name==='left')&&options.length){this.cardSelected=Math.max(0,this.cardSelected-1);return true;}
   if((key.name==='down'||card.confirm&&key.name==='right')&&options.length){this.cardSelected=Math.min(options.length-1,this.cardSelected+1);return true;}
   if(key.name==='char'&&key.text===' '&&card.question.kind==='multi'&&options[this.cardSelected]){const label=options[this.cardSelected]!.label;if(this.marked.has(label))this.marked.delete(label);else this.marked.add(label);return true;}
   if(key.name==='char'&&/^[1-9]$/.test(key.text??'')&&Number(key.text)<=options.length){
    this.cardSelected=Number(key.text)-1;
    const label=options[this.cardSelected]!.label;
    if(card.question.kind==='multi'){if(this.marked.has(label))this.marked.delete(label);else this.marked.add(label);return true;}
    await this.answerCard(card,label,'');return true;
   }
   if(card.confirm&&key.name==='char'&&/^[yYㅛ]$/.test(key.text??'')){await this.answerCard(card,permissionChoice.once,'');return true;}
   if(card.confirm&&key.name==='char'&&/^[nNㅜ]$/.test(key.text??'')){await this.answerCard(card,permissionChoice.refuse,'');return true;}
   if(key.name==='enter'){await this.answerCard(card,card.question.kind==='multi'?null:options[this.cardSelected]?.label??null,'');return true;}
  }
  if(key.name==='char'&&key.text==='?'&&!this.editor.text){await this.runLocal('help','');return true;}
  if(key.name==='newline'&&key.alt&&this.editor.text.trim()&&this.session&&activeRun(this.session.model)){await this.submit(this.editor.text,true);return true;}
  if(key.name==='enter'){
   // A line ending in \ continues on the next line (Claude Code), for terminals without Shift+Enter.
   if(this.editor.text.slice(0,this.editor.cursor).endsWith('\\')){const {text,cursor}=this.editor;this.setEditor({text:text.slice(0,cursor-1)+'\n'+text.slice(cursor),cursor});return true;}
   if(card&&this.editor.text.trim()){await this.answerCard(card,null,this.editor.text);return true;}
   await this.submit(this.editor.text);
   return true;
  }
  const next=editKey(this.editor,key);
  if(next){this.setEditor(next);if(key.name!=='up'&&key.name!=='down')this.historyIndex=null;return true;}
  if(key.name==='up')return this.historyStep(-1)||true;
  if(key.name==='down')return this.historyStep(1)||true;
  return key.name==='char'||key.name==='ctrl'||key.name==='paste';
 }

 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint;this.lastHeight=height;this.lastWidth=width;
  const session=this.session,model=session?.model??null,run=model?activeRun(model):null;
  const newest=model?[...model.runs].reverse().find(item=>item.parentRunId===null)??null:null;
  const choice=this.pendingChoice(run);
  const facts:ComposerFacts={server:this.feed.status,run:newest?.status??null,working:Boolean(run),runStartedAt:run?.startedAt??null,context:model?.context??null,mode:model?.mode,defaultModel:this.defaultModel,workspace:this.options.workspace,home:process.env.HOME??null,connected:session?.connected??false,now:this.now(),nextEffort:choice?.effort,nextModel:choice?.model};
  const bar=statusBar(facts,width,paint),barRows=bar?[bar]:[];
  const info=infoLine(facts,width,paint);
  const popup=this.popup(),popupRows:string[]=[];
  if(popup){
   const items=popup.kind==='slash'?popup.items.map(command=>({label:'/'+command.name+(command.args?' '+command.args:''),detail:command.description})):popup.items.map(path=>({label:'@'+path,detail:''}));
   const labelWidth=Math.min(34,Math.max(...items.map(item=>textWidth(item.label))));
   items.forEach((item,index)=>{
    const label=item.label+' '.repeat(Math.max(0,labelWidth-textWidth(item.label)));
    const row=clip('  '+label+'  '+item.detail,width-1);
    popupRows.push(index===popup.selected?paint('selected',row):paint('muted',row));
   });
  }
  const layout=layoutEditor(this.editor,width-3);
  const maxInput=Math.max(1,Math.min(8,height-13));
  const first=Math.max(0,Math.min(layout.cursorRow-maxInput+1,layout.rows.length-maxInput));
  const shown=layout.rows.slice(first,first+maxInput);
  const input=shown.map((row,index)=>(index+first===0?paint('accent',ui('❯ ')):'  ')+row);
  const card=this.card();
  if(!this.editor.text)input[0]=paint('accent',ui('❯ '))+paint('muted',clip(this.sending?ui('보내는 중…'):card?(card.confirm?ui('이유를 적으면 거절과 함께 전달합니다'):ui('↑↓ Enter 고르기 · 직접 답을 입력해도 됩니다')):this.child?ui('하위 에이전트의 기록 (읽기 전용) · Esc 원래 대화로'):run?ui('작업 중에도 보낼 수 있습니다 (Enter 기본 방식 · Alt+Enter 다른 방식)'):ui('메시지를 입력하세요 · / 명령 · @ 파일'),width-3));
  const panel:string[]=[];
  if(card)panel.push(...this.renderCard(card,width));
  else if(run){
   const elapsed=run.startedAt?Math.max(0,Math.floor((this.now()-run.startedAt)/1000)):0;
   const frame=spinner[Math.floor(this.now()/160)%spinner.length]!;
   const doing=run.streaming.trim()?'답을 쓰는 중':run.items.at(-1)?.kind==='tool'&&(run.items.at(-1) as {state:string}).state==='running'?'도구 실행 중':run.state==='queued'?'대기 중':'생각 중';
   panel.push(paint('accent',frame+' '+doing+ui('…'))+paint('muted',' ('+(elapsed>=60?Math.floor(elapsed/60)+'분 ':'')+(elapsed%60)+ui(this.child?'초 · /stop 멈추기)':'초 · Esc 멈추기)')));
  }
  if(model&&run)panel.push(...todoRows(model,width,paint));
  const rule=paint('muted',ui('─').repeat(width));
  // Keep the input and the two lines around it visible even under a tall card or completion list.
  const budget=Math.max(1,height-input.length-4-barRows.length),popupRoom=Math.min(popupRows.length,budget);
  const popupStart=Math.max(0,(popup?.selected??0)-popupRoom+1);
  const panelRoom=Math.max(0,budget-popupRoom),activeRow=panel.findIndex(row=>row.includes(ui('▶ ')));
  const panelStart=Math.max(0,activeRow-panelRoom+1),panelRows=panel.slice(panelStart,panelStart+panelRoom);
  // The completion list opens under the input, above the information line, so it never covers either.
  // Air around the work and its todo list: one row under the history and one above the status line, where the terminal has the room.
  const roomy=height-panelRows.length-barRows.length-input.length-popupRoom>=14;
  const above=roomy?['']:[],below=roomy&&panelRows.length&&barRows.length?['']:[];
  const dock=[...above,...panelRows,...below,...barRows,rule,...input,rule,...popupRows.slice(popupStart,popupStart+popupRoom),info];
  const bodyHeight=Math.max(1,height-dock.length);
  let body:string[];
  if(!session||!model){
   body=[...this.problem?wrap('대화를 열지 못했습니다: '+this.problem,width).slice(0,8).map(row=>paint('error',row)):[this.opening?ui('대화를 여는 중…'):'대화가 없습니다.'],...this.problem?['',paint('muted',ui('/setup 설정 마법사 · /doctor 점검 · /resume 대화 고르기 · agentos logs 로그'))]:[]];
  }else{
   const tailRows=this.top===null?bodyHeight:undefined;
   const now=this.now(),key=[width,tailRows,this.showThinking,this.expandTools,this.asides.length,run?Math.floor(now/1000):0].join(':');
   const transcript=this.transcriptCache?.key===key?this.transcriptCache.rows:renderTranscript(model,{tailRows,width,paint,showThinking:this.showThinking,expandTools:this.expandTools,now,asides:this.asides});
   this.transcriptCache={key,rows:transcript};
   if(!transcript.length)transcript.push('',paint('muted',clip('  무엇을 도와드릴까요? 예: "이 저장소 구조를 설명해 줘"',width)));
   const layoutKey=[width,this.expandTools,this.showThinking].join();
   // Laid out anew (another width, tool calls unfolded): about the same place of the longer or shorter text.
   if(this.top!==null&&this.top>=0&&layoutKey!==this.layoutKey&&this.rowCount)this.top=Math.round(this.top*transcript.length/this.rowCount);
   this.layoutKey=layoutKey;this.rowCount=transcript.length;this.bodyRows=bodyHeight;
   const end=Math.max(0,transcript.length-bodyHeight);
   if(this.top!==null&&this.top<0)this.top=Math.max(0,end+this.top);
   if(this.top!==null&&this.top>=end)this.top=null;
   const start=this.top??end;
   body=transcript.slice(start,start+bodyHeight);
   if(start<end)body[body.length-1]=paint('muted',clip(ui('↓ 아래에 ')+(end-start)+ui('줄 더 있습니다 (휠·PgDn · End 맨 아래로)'),width));
  }
  const filler=Array<string>(Math.max(0,bodyHeight-body.length)).fill('');
  const lines=[...filler,...body.slice(0,bodyHeight),...dock];
  const cursorRow=bodyHeight+above.length+panelRows.length+below.length+barRows.length+1+(layout.cursorRow-first);
  return {lines,cursor:this.sending?null:{row:cursorRow,col:2+layout.cursorCol}};
 }
 private renderCard(card:Card,width:number):string[]{
  const paint=this.ctx.paint,inner=Math.max(10,width-4),out:string[]=[];
  const options=this.cardOptions(card);
  if(card.confirm&&card.question.call)return this.renderCallCard(card,width);
  const title=card.question.automation?ui('자동화 승인 대기'):card.confirm?ui('🛡 확인이 필요합니다'):'? 질문';
  out.push(paint('accent',ui('╭─ '))+paint('bold',title)+paint('accent',' '+ui('─').repeat(Math.max(0,width-textWidth(title)-5))));
  const side=(text:string)=>paint('accent',ui('│ '))+text;
  const question=card.question.question.replace(/^\[안전 확인 [0-9a-f]+\]\s*/,'');
  for(const row of question.split('\n').flatMap(line=>wrapPlain(line,inner)).slice(0,6))out.push(side(paint('bold',row)));
  if(card.question.automation){
   const details=card.question.automation.details.split('\n').flatMap(line=>wrapPlain(line,inner));
   const pageSize=7,last=Math.max(0,Math.ceil(details.length/pageSize)-1),page=Math.min(last,this.approvalPage);
   for(const row of details.slice(page*pageSize,(page+1)*pageSize))out.push(side(paint('muted',row)));
   if(last)out.push(side(paint('muted',`[ / ] 상세 ${page+1}/${last+1}`)));
   if(card.ask?.trial)out.push(side(paint('muted',clip(card.ask.trial,inner))));
  }
  options.forEach((option,index)=>{
   const mark=card.question.kind==='multi'?(this.marked.has(option.label)?'[x] ':'[ ] '):'';
   const label=(index===this.cardSelected?ui('▶ '):'  ')+mark+(index+1)+'. '+option.label;
   const row=clip(label+(option.description?'  '+option.description:''),inner);
   out.push(side(index===this.cardSelected?paint('selected',row):row));
  });
  const help=card.question.automation?ui('↑↓ Enter 선택 · 거절/수정은 이유 입력 · [ ] 상세'):card.confirm?ui('y 한 번 허용 · n 거절 · 숫자/↑↓+Enter · 중단은 작업 전체를 멈춥니다 · 항상 허용은 웹 카드에서'):(options.length?ui('↑↓ 고르기')+(card.question.kind==='multi'?ui(' · Space 표시'):'')+ui(' · Enter 답하기 · 직접 입력해도 됩니다'):'답을 입력하고 Enter');
  out.push(paint('accent',ui('╰ '))+paint('muted',clip(help,width-3)));
  return out;
 }
 /**
  * A tool call to approve: what runs, why it asks, what it affects, the choices on one row. Nothing left out goes unsaid: rows that
  * do not fit are counted, an effect that could not be checked says so, and d shows the whole call and report.
  */
 private renderCallCard(card:Card,width:number):string[]{
  const paint=this.ctx.paint,inner=Math.max(10,width-4),call=card.question.call!,{command,settings}=callSummary(call),out:string[]=[];
  const title=clip([ui('🛡 승인 필요'),call.tool,...settings].join(ui(' · ')),Math.max(10,width-5));
  out.push(paint('accent',ui('╭─ '))+paint('bold',title)+paint('accent',' '+ui('─').repeat(Math.max(0,width-textWidth(title)-5))));
  const side=(text:string)=>paint('accent',ui('│ '))+text;
  const question=card.question.question.replace(/^\[안전 확인 [0-9a-f]+\]\s*/,'');
  const pageSize=10;
  let help:string;
  if(this.cardDetail){
   const rows=[question,'',...call.impact?[call.impact,'']:[],call.input].flatMap(text=>wrap(text,inner));
   const last=Math.max(0,Math.ceil(rows.length/pageSize)-1),page=this.approvalPage=Math.min(last,this.approvalPage);
   for(const row of rows.slice(page*pageSize,(page+1)*pageSize))out.push(side(row));
   help=(last?`[ ] ${page+1}/${last+1}쪽 · `:'')+'d 간단히';
  }else{
   const rows=wrap(command.trim(),inner),shown=rows.length>5?rows.slice(0,4):rows,why=wrap(question,inner);
   for(const row of shown)out.push(side(paint('bold',row)));
   if(rows.length>shown.length)out.push(side(paint('warn',ui('… ')+(rows.length-shown.length)+ui('줄 더 있습니다 · d 전체 보기'))));
   why.slice(0,2).forEach((row,index)=>out.push(side(paint('muted',index===1&&why.length>2?clip(row,inner-2)+ui(' …'):row))));
   const impact=impactLine(call.impact),part=impactSummary(call.impact)?.why;
   if(part)out.push(side(paint('warn',clip(ui('⚠ ')+part,inner))));
   if(impact)out.push(side(paint(part?'muted':'warn',clip(ui('⚠ ')+impact,inner))));
   help=ui('d 전체 보기');
  }
  const options=this.cardOptions(card),cells=options.map((option,index)=>(index===this.cardSelected?ui('▶ '):'  ')+(index+1)+' '+option.label);
  const cell=(text:string,index:number)=>index===this.cardSelected?paint('selected',text):text;
  if(textWidth(cells.join('  '))<=inner)out.push(side(cells.map(cell).join('  ')));
  else cells.forEach((text,index)=>out.push(side(cell(clip(text,inner),index))));
  out.push(paint('accent',ui('╰ '))+paint('muted',clip(ui('y 한 번 허용 · n 거절 · ')+help+(options[this.cardSelected]?.label===permissionChoice.abort?ui(' · 중단: 이 작업 전체를 멈춥니다'):ui(' · ←→ Enter 고르기')),width-3)));
  return out;
 }
 hints(){
  if(this.child)return ui('Esc 원래 대화로 · /stop 멈추기 · ← ← 작업 목록 · ? 도움말'+(this.stoppedRun()?' · F5 이어서 진행':''));
  const run=this.session?activeRun(this.session.model):null;
  return ui((run?'Esc 멈춤 · ':this.stoppedRun()?'F5 이어서 진행 · ':'')+'/ 명령 · ← ← 작업 · Shift+Tab 강도 · Ctrl+P 등급 · Ctrl+Y 모드 · ? 도움말');
 }
}

function wrapPlain(text:string,width:number):string[]{
 const rows:string[]=[];let row='',used=0;
 for(const word of text.split(/(\s+)/)){
  const w=textWidth(word);
  if(used+w>width&&row){rows.push(row.trimEnd());row='';used=0;if(/^\s+$/.test(word))continue;}
  row+=word;used+=w;
 }
 rows.push(row.trimEnd());
 return rows.map(item=>clip(item,width));
}
