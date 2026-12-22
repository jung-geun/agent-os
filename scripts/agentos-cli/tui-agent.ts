import {ui} from './tui-style.ts';
import type {NativeQuestion,NativeQueueMode} from '@agent-os/contracts/native-agent';
import {permissionModeInfo,PermissionMode} from '@agent-os/contracts/permission-mode';
import {permissionCardChoices,permissionChoice} from '@agent-os/contracts/tool-permissions';
import {activeRun,openAsks,pendingQuestion,type ChatAsk} from './chat-model.ts';
import {ChatSession,defaultSession} from './chat-session.ts';
import {ControlError} from './client.ts';
import {collectStatus} from './status.ts';
import {clip,painter,textWidth,type Tone} from './text.ts';
import type {AppContext,Rendered,Screen} from './tui-app.ts';
import {questionAnswer} from './tui-chat.ts';
import {editKey,emptyEditor,layoutEditor,type Editor,type Key} from './tui-input.ts';
import {applyPath,applySlash,atToken,localCommand,pathMatches,slashCatalog,slashMatches,type ReadDir,type SlashCommand} from './tui-slash.ts';
import {renderTranscript,todoRows,type Aside} from './tui-transcript.ts';
import {ComposerFeed,infoLine,statusBar,type ComposerFacts} from './tui-composer.ts';
import {renderStatus} from './views.ts';
import {updateCommand} from './tui-update.ts';

/*
 * The agent TUI (`agentos`, `agentos tui`; docs/tui.md): one conversation in the whole terminal, laid out as Claude Code and omp do —
 * the transcript on top (tool calls folded to one line, Ctrl+O unfolds; thinking on Ctrl+T), then the dock: what the agent works on
 * (spinner, time, todo list) or the card waiting for the owner (an ask_user question or a tool confirmation card, answered with the
 * keyboard), the status bar (providers · quota · context · the run's time and tokens), the multi-line input between two thin rules
 * (`❯`, `/` command and `@` file completion opening under it, ↑↓ history), the information line (session age · model and effort ·
 * git branch · work folder · mode · connection; both lines: tui-composer.ts) and one line of hints or notices.
 * Esc stops the work in progress (twice on an idle input clears it), Ctrl+P cycles the permission mode, Ctrl+C twice quits.
 * Data: the conversation's snapshot and SSE stream through the owner CLI routes (chat-session.ts), so the web console shows the same
 * conversation live; answers go through /api/cli/questions/answer (the same question queue as the web cards).
 */

const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const spinner=[ui('·'),ui('✢'),ui('✳'),ui('✶'),ui('✻'),ui('✽'),ui('✻'),ui('✶'),ui('✳'),ui('✢')];
/** Ctrl+P order, as Claude Code's (default → accept edits → plan); 전체 권한 only on purpose, with /mode full. */
export const modeCycle:readonly PermissionMode[]=['auto','manual','acceptEdits','plan'];
const modeArg=(mode:PermissionMode)=>mode==='acceptEdits'?'edits':mode;
/** The mode after `current` in the Ctrl+P cycle (from full, or an unknown mode, back to auto). */
export function nextMode(current:string|null|undefined):PermissionMode{
 const index=modeCycle.indexOf((current??'auto') as PermissionMode);
 return index<0?'auto':modeCycle[(index+1)%modeCycle.length]!;
}
export const agentKeys=[
 ui('Enter 보내기 · Shift+Enter/Ctrl+J/Alt+Enter 또는 줄 끝 \\ 줄바꿈 · ↑↓ 이전 입력 (여러 줄이면 줄 이동)'),
 ui('/ 명령 자동완성 (Tab/Enter 고르기) · @ 작업 폴더 파일 경로 완성'),
 ui('Esc 진행 중인 작업 멈추기 · 입력 중 Esc 두 번 입력 지우기 · Esc 목록 닫기'),
 ui('Ctrl+P 권한 모드 바꾸기 (자동 → 수동 → 편집 수락 → 계획)'),
 ui('Ctrl+O 도구 호출 펼치기/접기 · Ctrl+T 생각 보기 · Ctrl+R 대화 목록 · PgUp/PgDn 스크롤 · Ctrl+L 다시 그리기'),
 ui('질문·확인 카드: ↑↓ 고르기 · 숫자 바로 고르기 · Space 여러 개 표시 · Enter 답하기 · y 허용 · n 거절 · 직접 입력해도 됨'),
 ui('Ctrl+C 입력 지우기, 두 번 끝내기 · Ctrl+D (빈 입력) 끝내기'),
 ui('작업 중 보내기: Enter 기본 방식 · Alt+Enter 다른 방식 (지금 끼어들기 ↔ 끝난 뒤) · 줄 앞 >> 끝난 뒤'),
];

type Popup={kind:'slash';items:SlashCommand[];selected:number}|{kind:'path';items:string[];selected:number;token:{start:number;query:string}};
/** A card in the dock: an open question by askId, or the question the last run ended with (an older Control without askIds). */
interface Card {ask:ChatAsk|null;question:NativeQuestion;confirm:boolean}

export interface AgentOptions {
 session?:string|undefined;newSession?:boolean|undefined;
 /** The agent's work folder: `@` completion lists it, the information line names it when Control does not. */
 workspace:string;
 /** Where the web console is (/web, the setup outro). */
 webUrl?:(()=>Promise<string>)|undefined;
 /** Offer the setup wizard when Control is down or no model is connected (agentos tui; off for tests and `agentos chat`). */
 setup?:boolean|undefined;
 /** Handle idle Esc locally when chat is the default screen. */
 focus?:boolean|undefined;
 readDir?:ReadDir|undefined;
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
 private scroll=0;private opening=false;private problem:string|null=null;private sending=false;
 private popupClosedFor:string|null=null;private popupSelected=0;
 private cardKey='';private cardSelected=0;private marked=new Set<string>();
 private lastEscape=0;private lastInterrupt=0;
 private defaultModel:string|null=null;private setupOffered=false;
 private timer:NodeJS.Timeout|undefined;
 private lastHeight=24;private wasWorking=false;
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
 async close(){if(this.timer)clearInterval(this.timer);this.timer=undefined;this.feed.stop();await this.session?.close();}
 /** A change of the conversation: when its run has just ended, the lines around the input are read again (quota, context, git). */
 private sessionChanged(){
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
   if(!id){const latest=defaultSession((await client.sessions()).items);id=latest?latest.id:(await client.createSession()).id;}
   await this.switchTo(id);
  }catch(error){this.problem=errorText(error);}
  finally{this.opening=false;this.ctx.invalidate();}
 }
 async switchTo(id:string){
  const client=await this.ctx.client();
  await this.session?.close();
  const session=new ChatSession(client,id,()=>this.sessionChanged());
  this.session=session;this.scroll=0;this.problem=null;this.asides.length=0;this.wasWorking=false;
  this.feed.setSession(id);
  await session.load();
  session.start();
  // ↑ brings back what was asked in this conversation before, oldest first, then what this terminal sends.
  this.history=session.model.runs.filter(run=>run.parentRunId===null&&run.prompt&&!run.prompt.startsWith('질문: ')).map(run=>run.prompt).slice(-100);
  this.historyIndex=null;
  this.ctx.notify('대화 '+id.slice(0,8)+ui(' · 웹 콘솔에서도 같은 대화가 보입니다 · /resume 다른 대화'));
 }
 private async pick(resume=false){
  try{
   const client=await this.ctx.client(),model=this.session?.model;
   const items=(await client.sessions()).items.filter(item=>item.parentSessionId===null).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
   const last=model?[...model.runs].reverse().find(run=>run.parentRunId===null):undefined;
   const stopped=resume&&last&&['failed','interrupted','cancelled'].includes(last.state);
   const head=[...stopped?[{label:ui('▶ 이 대화의 멈춘 작업 이어서 진행'),detail:'/resume'}]:[],{label:'+ 새 대화'}];
   const choice=await this.ctx.modal.choose({title:resume?'이어 갈 대화':'대화 목록',items:[...head,...items.map(item=>({label:(item.id===this.session?.sessionId?ui('● '):'')+(item.title||'(제목 없음)')+(item.channel==='discord'?' [Discord]':''),detail:item.updatedAt.slice(5,16).replace('T',' ')+ui(' · ')+(item.lastState??'-')+ui(' · ')+item.preview.replace(/\s+/g,' ').slice(0,60)}))],selected:Math.max(0,items.findIndex(item=>item.id===this.session?.sessionId)+head.length)});
   if(choice===null)return;
   if(stopped&&choice===0){await client.resume(this.session!.sessionId);this.ctx.notify('멈춘 작업을 이어서 진행하도록 요청했습니다.');return;}
   const index=choice-head.length;
   await this.switchTo(index<0?(await client.createSession()).id:items[index]!.id);
  }catch(error){this.ctx.notify('대화 목록을 읽지 못했습니다: '+errorText(error),'error');}
 }

 /** The card waiting for the owner: the newest open ask (a confirmation card first), else the question the last run ended with. */
 card():Card|null{
  const model=this.session?.model;
  if(!model)return null;
  const asks=openAsks(model);
  const ask=asks.filter(item=>item.question.call||permissionCardChoices(item.question)).at(-1)??asks.at(-1)??null;
  let card:Card|null=null;
  if(ask)card={ask,question:ask.question,confirm:Boolean(ask.question.call||permissionCardChoices(ask.question))};
  else if(!activeRun(model)){const question=pendingQuestion(model);if(question)card={ask:null,question,confirm:false};}
  const key=card?(card.ask?.askId??'')+JSON.stringify(card.question):'';
  if(key!==this.cardKey){this.cardKey=key;this.cardSelected=0;this.marked=new Set();}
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
  this.historyIndex=null;this.setEditor(emptyEditor());this.scroll=0;
  const local=localCommand(trimmed);
  if(local&&await this.runLocal(local.name,local.args))return;
  if(!session){this.ctx.notify('대화가 아직 열리지 않았습니다.','warn');return;}
  this.sending=true;this.ctx.notify(ui('보내는 중…'),'accent');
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
   case 'exit':case 'quit':this.ctx.quit();return true;
   case 'new':{const client=await this.ctx.client();await this.switchTo((await client.createSession(args||undefined)).id);return true;}
   case 'resume':
    if(uuid.test(args)){await this.switchTo(args);return true;}
    if(args)return false;   // `/resume 메모`: Control continues the stopped work with the note.
    await this.pick(true);return true;
   case 'sessions':await this.pick();return true;
   case 'stop':await this.interrupt();return true;
   case 'status':{
    try{const status=await collectStatus(this.ctx.home,this.ctx.root,await this.ctx.client());this.aside('',undefined,renderStatus(status,{width:100,paint:painter(false)}));}
    catch(error){this.aside('상태를 읽지 못했습니다: '+errorText(error),'error');}
    return true;
   }
   case 'setup':case 'doctor':case 'settings':case 'logs':case 'home':this.ctx.go(name);return true;
   case 'update':
    try{await updateCommand(args,{home:this.ctx.home,modal:this.ctx.modal,aside:(text,tone)=>this.aside(text,tone)});}
    catch(error){this.aside('업데이트 정보를 읽지 못했습니다: '+errorText(error),'error');}
    return true;
   case 'thinking':this.showThinking=!this.showThinking;this.ctx.notify(this.showThinking?'생각을 보여 줍니다 (Ctrl+T 끄기).':'생각을 숨깁니다.');return true;
   case 'expand':this.expandTools=!this.expandTools;this.ctx.notify(this.expandTools?'도구 호출을 펼쳤습니다 (Ctrl+O 접기).':'도구 호출을 접었습니다.');return true;
   case 'web':{const web=await this.options.webUrl?.().catch(()=>null);this.aside(web?'웹 콘솔: '+web+'\n같은 대화가 채팅 목록에 있습니다 (대화 '+(this.session?.sessionId.slice(0,8)??'-')+').':'웹 콘솔 주소를 알 수 없습니다 (agentos status).');return true;}
   case 'git':{
    try{const {gitSourcesFlow}=await import('./tui-git.ts');const said=await gitSourcesFlow(this.ctx.modal,await this.ctx.client());if(said)this.aside(said);}
    catch(error){this.aside('Git 소스: '+errorText(error),'error');}
    return true;
   }
   case 'help':
    await this.ctx.modal.message({title:'단축키와 명령',body:[...agentKeys,'',...slashCatalog.map(command=>'/'+command.name+(command.args?' '+command.args:'')+ui(' — ')+command.description)]});
    return true;
   default:return false;
  }
 }
 /** Esc / /stop: stops the run in progress. */
 private async interrupt():Promise<boolean>{
  const run=this.session?activeRun(this.session.model):null;
  if(!run)return false;
  try{await (await this.ctx.client()).cancel(run.id);this.ctx.notify(ui('⏹ 작업을 멈추도록 요청했습니다.'),'warn');}
  catch(error){this.ctx.notify('멈추지 못했습니다: '+errorText(error),'error');}
  return true;
 }
 /** Ctrl+P: the next permission mode for this conversation (/mode as a side command, like the web chip). */
 async cycleMode(){
  const session=this.session;
  if(!session)return;
  const next=nextMode(session.model.mode);
  try{
   await (await this.ctx.client()).side('/mode '+modeArg(next),session.sessionId);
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

 async key(key:Key):Promise<boolean>{
  const focus=Boolean(this.options.focus),now=this.now();
  this.feed.typed();
  if(key.name==='ctrl'&&key.letter==='c'){
   // Ctrl+C clears what is typed; on an empty input it asks for a second press within 2 s, then quits (Claude Code, omp).
   if(this.editor.text){this.setEditor(emptyEditor());this.lastInterrupt=now;this.ctx.notify(ui('입력을 지웠습니다 · Ctrl+C 한 번 더 누르면 끝냅니다'));return true;}
   if(now-this.lastInterrupt<2000){this.ctx.quit();return true;}
   this.lastInterrupt=now;this.ctx.notify('Ctrl+C 한 번 더 누르면 끝냅니다 (진행 중인 작업은 Control에서 계속됩니다)','warn');return true;
  }
  if(key.name==='ctrl'&&key.letter==='d'){if(!this.editor.text){this.ctx.quit();return true;}return true;}
  if(key.name==='ctrl'&&key.letter==='l')return false;
  if(key.name==='ctrl'&&key.letter==='t'){this.showThinking=!this.showThinking;return true;}
  if(key.name==='ctrl'&&key.letter==='o'){this.expandTools=!this.expandTools;return true;}
  if(key.name==='ctrl'&&key.letter==='r'){void this.pick();return true;}
  if(key.name==='pageup'){this.scroll+=Math.max(3,this.lastHeight-10);return true;}
  if(key.name==='pagedown'){this.scroll=Math.max(0,this.scroll-Math.max(3,this.lastHeight-10));return true;}
  if((key.name==='up'||key.name==='down')&&key.ctrl){this.scroll=Math.max(0,this.scroll+(key.name==='up'?1:-1));return true;}
  if(key.name==='ctrl'&&key.letter==='p'){await this.cycleMode();return true;}
  if(key.name==='backtab')return false;
  const popup=this.popup();
  if(popup){
   if(key.name==='up'){this.popupSelected=(popup.selected+popup.items.length-1)%popup.items.length;return true;}
   if(key.name==='down'){this.popupSelected=(popup.selected+1)%popup.items.length;return true;}
   if(key.name==='tab'){this.choosePopup(popup);return true;}
   if(key.name==='escape'){this.popupClosedFor=this.editor.text;return true;}
   if(key.name==='enter'){if(this.choosePopup(popup)==='run')await this.submit(this.editor.text);return true;}
  }
  if(key.name==='tab')return false;
  if(key.name==='escape'){
   if(await this.interrupt())return true;
   if(this.editor.text){
    if(now-this.lastEscape<1000){this.setEditor(emptyEditor());this.lastEscape=0;this.ctx.notify('입력을 지웠습니다.');}
    else{this.lastEscape=now;this.ctx.notify('Esc 한 번 더 누르면 입력을 지웁니다');}
    return true;
   }
   if(this.scroll){this.scroll=0;return true;}
   return focus;
  }
  const card=this.card();
  if(card&&!this.editor.text){
   const options=this.cardOptions(card);
   if(key.name==='up'&&options.length){this.cardSelected=Math.max(0,this.cardSelected-1);return true;}
   if(key.name==='down'&&options.length){this.cardSelected=Math.min(options.length-1,this.cardSelected+1);return true;}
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
  const paint=this.ctx.paint;this.lastHeight=height;
  const session=this.session,model=session?.model??null,run=model?activeRun(model):null;
  const header=paint('bold',clip(model?.title||'새 대화',width-25))+paint('muted',model?'  /  '+model.sessionId.slice(0,8):'');
  const newest=model?[...model.runs].reverse().find(item=>item.parentRunId===null)??null:null;
  const facts:ComposerFacts={server:this.feed.status,run:newest?.status??null,working:Boolean(run),runStartedAt:run?.startedAt??null,context:model?.context??null,mode:model?.mode,defaultModel:this.defaultModel,workspace:this.options.workspace,home:process.env.HOME??null,connected:session?.connected??false,now:this.now()};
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
  if(!this.editor.text)input[0]=paint('accent',ui('❯ '))+paint('muted',clip(this.sending?ui('보내는 중…'):card?(card.confirm?ui('y 허용 · n 거절 · ↑↓ Enter 고르기 · 이유를 적으면 거절과 함께 전달'):ui('↑↓ Enter 고르기 · 직접 답을 입력해도 됩니다')):run?ui('작업 중에도 보낼 수 있습니다 (Enter 기본 방식 · Alt+Enter 다른 방식)'):ui('메시지를 입력하세요 · / 명령 · @ 파일'),width-3));
  const panel:string[]=[];
  if(card)panel.push(...this.renderCard(card,width));
  else if(run){
   const elapsed=run.startedAt?Math.max(0,Math.floor((this.now()-run.startedAt)/1000)):0;
   const frame=spinner[Math.floor(this.now()/160)%spinner.length]!;
   const doing=run.streaming.trim()?'답을 쓰는 중':run.items.at(-1)?.kind==='tool'&&(run.items.at(-1) as {state:string}).state==='running'?'도구 실행 중':run.state==='queued'?'대기 중':'생각 중';
   panel.push(paint('accent',frame+' '+doing+ui('…'))+paint('muted',' ('+(elapsed>=60?Math.floor(elapsed/60)+'분 ':'')+(elapsed%60)+ui('초 · Esc 멈추기)')));
  }
  if(model&&run)panel.push(...todoRows(model,width,paint));
  const rule=paint('muted',ui('─').repeat(width));
  // Keep the input and the two lines around it visible even under a tall card or completion list.
  const budget=Math.max(1,height-input.length-5-barRows.length),popupRoom=Math.min(popupRows.length,budget);
  const popupStart=Math.max(0,(popup?.selected??0)-popupRoom+1);
  const panelRoom=Math.max(0,budget-popupRoom),activeRow=panel.findIndex(row=>row.includes(ui('▶ ')));
  const panelStart=Math.max(0,activeRow-panelRoom+1),panelRows=panel.slice(panelStart,panelStart+panelRoom);
  // The completion list opens under the input, above the information line, so it never covers either.
  const dock=[...panelRows,...barRows,rule,...input,rule,...popupRows.slice(popupStart,popupStart+popupRoom),info];
  const bodyHeight=Math.max(1,height-1-dock.length);
  let body:string[];
  if(!session||!model){
   body=[this.problem?paint('error','대화를 열지 못했습니다: '+this.problem):this.opening?ui('대화를 여는 중…'):'대화가 없습니다.',...this.problem?['',paint('muted',ui('/setup 설정 마법사 · /doctor 점검 · /resume 대화 고르기'))]:[]];
  }else{
   const transcript=renderTranscript(model,{width,paint,showThinking:this.showThinking,expandTools:this.expandTools,now:this.now(),asides:this.asides});
   if(!transcript.length)transcript.push('',paint('muted',clip('  무엇을 도와드릴까요? 예: "이 저장소 구조를 설명해 줘"',width)));
   this.scroll=Math.max(0,Math.min(this.scroll,Math.max(0,transcript.length-bodyHeight)));
   const end=transcript.length-this.scroll;
   body=transcript.slice(Math.max(0,end-bodyHeight),end);
   if(this.scroll>0&&body.length)body[body.length-1]=paint('muted',clip(ui('↓ 아래에 ')+this.scroll+ui('줄 더 있습니다 (PgDn · Esc 맨 아래로)'),width));
  }
  const filler=Array<string>(Math.max(0,bodyHeight-body.length)).fill('');
  const lines=[header,...filler,...body.slice(0,bodyHeight),...dock];
  const cursorRow=1+bodyHeight+panelRows.length+barRows.length+1+(layout.cursorRow-first);
  return {lines,cursor:this.sending?null:{row:cursorRow,col:2+layout.cursorCol}};
 }
 private renderCard(card:Card,width:number):string[]{
  const paint=this.ctx.paint,inner=Math.max(10,width-4),out:string[]=[];
  const options=this.cardOptions(card);
  const title=card.confirm?ui('🛡 확인이 필요합니다'):'? 질문';
  out.push(paint('accent',ui('╭─ '))+paint('bold',title)+paint('accent',' '+ui('─').repeat(Math.max(0,width-textWidth(title)-5))));
  const side=(text:string)=>paint('accent',ui('│ '))+text;
  const question=card.question.question.replace(/^\[안전 확인 [0-9a-f]+\]\s*/,'');
  for(const row of question.split('\n').flatMap(line=>wrapPlain(line,inner)).slice(0,6))out.push(side(paint('bold',row)));
  if(card.question.call){
   out.push(side(paint('muted','도구: '+card.question.call.tool+(card.question.call.redacted?ui(' · 비밀값은 [가림]'):''))));
   for(const row of card.question.call.input.split('\n').slice(0,4))out.push(side(paint('muted',clip(row,inner))));
  }
  options.forEach((option,index)=>{
   const mark=card.question.kind==='multi'?(this.marked.has(option.label)?'[x] ':'[ ] '):'';
   const label=(index===this.cardSelected?ui('▶ '):'  ')+mark+(index+1)+'. '+option.label;
   const row=clip(label+(option.description?'  '+option.description:''),inner);
   out.push(side(index===this.cardSelected?paint('selected',row):row));
  });
  const help=card.confirm?ui('y 한 번 허용 · n 거절 · 숫자/↑↓+Enter · 중단은 작업 전체를 멈춥니다 · 항상 허용은 웹 카드에서'):(options.length?ui('↑↓ 고르기')+(card.question.kind==='multi'?ui(' · Space 표시'):'')+ui(' · Enter 답하기 · 직접 입력해도 됩니다'):'답을 입력하고 Enter');
  out.push(paint('accent',ui('╰ '))+paint('muted',clip(help,width-3)));
  return out;
 }
 hints(){return ui('Enter 보내기 · Tab 화면 · / 명령 · Esc 멈춤 · ? 도움말');}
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
