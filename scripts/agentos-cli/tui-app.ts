import metadata from '../../package.json' with {type:'json'};
import {fitLine} from './tui-terminal.ts';
import {ui} from './tui-style.ts';
import type {ControlClient} from './client.ts';
import {clip,pad,textWidth,wrap,type Paint,type Tone} from './text.ts';
import {editKey,emptyEditor,layoutEditor,type Editor,type Key} from './tui-input.ts';

/*
 * The TUI shell without the terminal: the tab bar, the screen area, the footer and the modal dialogs (confirm, typed confirmation,
 * text prompt, list choice, message). App.frame() returns the rows to draw for a size and App.handle() takes one key, so the whole
 * shell runs in tests with fake screens and no TTY.
 */

/** `setup`: the setup wizard (tui-setup.ts), opened by the agent TUI or /setup; not a tab. */
export type ScreenId='home'|'doctor'|'chat'|'settings'|'logs'|'setup';
export const screenOrder:readonly ScreenId[]=['home','doctor','chat','settings','logs'];
export const screenLabels:Record<ScreenId,string>={home:'홈',doctor:'점검',chat:'채팅',settings:'설정',logs:'로그',setup:'설정 마법사'};
export interface Cursor {row:number;col:number}
export interface Rendered {lines:string[];cursor?:Cursor|null|undefined}
export interface Screen {
 readonly id:ScreenId;
 render(width:number,height:number):Rendered;
 /** True when the key was used. Keys a screen leaves go to the shell (Tab, q, ?, 1-5, Esc). */
 key(key:Key):boolean|Promise<boolean>;
 hints():string;
 /** While true, printable keys belong to the screen's text field (q, ? and digits are not shortcuts then). */
 capturesText?():boolean;
 enter?(options?:Record<string,unknown>):void;
 close?():Promise<void>|void;
}
export interface Modals {
 confirm(options:{title:string;body:string[];word?:string|undefined;action?:string}):Promise<boolean>;
 /** `secret`: what is typed is drawn as dots (a token for 설정 › Git 소스 never lands in the terminal's scrollback). */
 prompt(options:{title:string;body:string[];initial?:string;secret?:boolean}):Promise<string|null>;
 choose(options:{title:string;body?:string[];items:{label:string;detail?:string}[];selected?:number}):Promise<number|null>;
 message(options:{title:string;body:string[]}):Promise<void>;
}
export interface AppContext {
 home:string;root:string;paint:Paint;
 client():Promise<ControlClient>;
 invalidate():void;
 notify(text:string,tone?:Tone):void;
 go(id:ScreenId,options?:Record<string,unknown>):void;
 /** The screen being shown (timers refresh only their own screen). */
 current():ScreenId;
 modal:Modals;
 /** The shell's notice (a full-screen screen draws it in its own dock). */
 notice():{text:string;tone?:Tone|undefined}|null;
 /** Ends the TUI. */
 quit():void;
}

type Modal=
 |{kind:'confirm';title:string;body:string[];word?:string|undefined;action:string;editor:Editor;resolve:(value:boolean)=>void;error?:string}
 |{kind:'prompt';title:string;body:string[];editor:Editor;secret?:boolean;resolve:(value:string|null)=>void}
 |{kind:'choose';title:string;body:string[];items:{label:string;detail?:string}[];selected:number;offset:number;resolve:(value:number|null)=>void}
 |{kind:'message';title:string;body:string[];offset:number;resolve:()=>void};

export const helpText=[
 ui('전체: Tab/Shift+Tab 또는 1~5 화면 전환 · Esc/q 대화로 · ? 도움말 · Ctrl+C 바로 끝내기 · Ctrl+L 다시 그리기'),
 ui('목록: ↑↓ 이동 · PgUp/PgDn 페이지 · Enter 실행/열기'),
 ui('홈: ←→ 빠른 작업 고르기 · Enter 실행 · r 새로고침'),
 ui('점검: ↑↓ 항목 · Enter 접기/고치기(설명을 보고 확인한 뒤 실행) · a 안전한 고치기 모두 · f 문제만 보기 · r 다시 점검'),
 ui('채팅: Enter 보내기 · Ctrl+J/Shift+Enter 줄바꿈 · PgUp/PgDn 기록 스크롤 · Ctrl+T 생각 보기 · Ctrl+O 도구 상세 · Ctrl+R 대화 고르기'),
 ui('      /new 새 대화 · /resume [메모] 이어서 · /stop 멈추기 · /help 명령 목록 · 질문이 오면 ↑↓ 선택, Space 표시, Enter 답하기'),
 ui('      작업 중: Enter 기본 방식(설정 agent.queueMode) · Alt+Enter 다른 방식 · 줄 앞 >> 또는 /later 끝난 뒤 · /now 지금 · /queue 대기 목록 (clear, cancel <번호>)'),
 ui('설정: / 검색 · Space 토글 · ←→ 선택 · Enter 값 바꾸기 (검증은 Control이 함, 위험한 값은 "확인" 입력 필요) · r 새로고침'),
 ui('로그: ←→ 로그 고르기 · ↑↓/PgUp/PgDn 스크롤 · End 맨 아래(따라가기) · e 오류 요약 · f 따라가기 · / 레벨'),
];

export class App implements Modals {
 connection:boolean|null=null;
 issues:number|null=null;
 current:ScreenId;
 notice:{text:string;tone?:Tone|undefined}|null=null;
 private modalState:Modal|null=null;
 private readonly finished=Promise.withResolvers<void>();
 done=false;
 /**
  * `focus`: screens with their own text/key handling (the conversation and setup wizard). On them
  * the screen gets every key first, Ctrl+C included (it asks for a second press); Esc and q on the other screens come back to `home`
  * of the focus layout (the agent screen) instead of the admin home.
  */
 constructor(readonly screens:Map<ScreenId,Screen>,start:ScreenId,readonly paint:Paint,private readonly invalidate:()=>void=()=>{},private readonly focus:{screens:ReadonlySet<ScreenId>;home:ScreenId}|null=null){this.current=start;}
 get focused(){return Boolean(this.focus?.screens.has(this.current));}
 get exited(){return this.finished.promise;}
 get modalOpen(){return this.modalState!==null;}
 quit(){if(this.done)return;this.done=true;this.finished.resolve();}
 notify(text:string,tone?:Tone){this.notice=text?{text,tone}:null;this.invalidate();}
 go(id:ScreenId,options?:Record<string,unknown>){if(this.current!==id)this.notice=null;this.current=id;this.screens.get(id)?.enter?.(options);this.invalidate();}

 confirm(options:{title:string;body:string[];word?:string|undefined;action?:string}){
  const {promise,resolve}=Promise.withResolvers<boolean>();
  this.open({kind:'confirm',title:options.title,body:options.body,word:options.word,action:options.action??'실행',editor:emptyEditor(),resolve});
  return promise;
 }
 prompt(options:{title:string;body:string[];initial?:string;secret?:boolean}){
  const {promise,resolve}=Promise.withResolvers<string|null>();
  const text=options.initial??'';
  this.open({kind:'prompt',title:options.title,body:options.body,editor:{text,cursor:text.length},...options.secret?{secret:true}:{},resolve});
  return promise;
 }
 choose(options:{title:string;body?:string[];items:{label:string;detail?:string}[];selected?:number}){
  const {promise,resolve}=Promise.withResolvers<number|null>();
  this.open({kind:'choose',title:options.title,body:options.body??[],items:options.items,selected:Math.min(options.selected??0,Math.max(0,options.items.length-1)),offset:0,resolve});
  return promise;
 }
 message(options:{title:string;body:string[]}){
  const {promise,resolve}=Promise.withResolvers<void>();
  this.open({kind:'message',title:options.title,body:options.body,offset:0,resolve});
  return promise;
 }
 private open(modal:Modal){
  // A dialog replaces an older one, which is answered "no" / cancelled.
  this.closeModal();
  this.modalState=modal;this.invalidate();
 }
 private closeModal(){
  const modal=this.modalState;
  if(!modal)return;
  this.modalState=null;
  if(modal.kind==='confirm')modal.resolve(false);else if(modal.kind==='prompt')modal.resolve(null);else if(modal.kind==='choose')modal.resolve(null);else modal.resolve();
 }

 /** One key. Ctrl+C always quits; a dialog gets keys before the screen, the screen before the shell. */
 async handle(key:Key):Promise<void>{
  if(key.name==='ctrl'&&key.letter==='c'&&(!this.focused||this.modalState)){if(this.modalState&&this.focused){this.closeModal();this.invalidate();return;}this.quit();return;}
  if(this.modalState){this.modalKey(this.modalState,key);this.invalidate();return;}
  const screen=this.screens.get(this.current);
  if(screen&&await screen.key(key)){this.invalidate();return;}
  if(key.name==='ctrl'&&key.letter==='c'){this.quit();return;}
  if(this.focus&&!this.focused&&(key.name==='escape'||(key.name==='char'&&key.text==='q'&&!(screen?.capturesText?.()??false)))){this.go(this.focus.home);return;}
  if(this.current==='setup')return;
  const typing=screen?.capturesText?.()??false;
  const index=screenOrder.indexOf(this.current);
  if(key.name==='tab'){this.go(screenOrder[(index+1)%screenOrder.length]!);return;}
  if(key.name==='backtab'){this.go(screenOrder[(index+screenOrder.length-1)%screenOrder.length]!);return;}
  if(key.name==='escape'&&this.current!=='home'){this.go('home');return;}
  if(typing||key.name!=='char')return;
  if(key.text==='q'){this.quit();return;}
  if(key.text==='?'){void this.message({title:'도움말',body:helpText});return;}
  const digit=Number(key.text);
  if(Number.isInteger(digit)&&digit>=1&&digit<=screenOrder.length)this.go(screenOrder[digit-1]!);
 }
 private modalKey(modal:Modal,key:Key){
  const finish=(work:()=>void)=>{this.modalState=null;work();};
  switch(modal.kind){
   case 'message':
    if(key.name==='up'||key.name==='pageup'){modal.offset=Math.max(0,modal.offset-(key.name==='up'?1:10));return;}
    if(key.name==='down'||key.name==='pagedown'){modal.offset+=key.name==='down'?1:10;return;}
    if(key.name==='enter'||key.name==='escape'||key.name==='char')finish(()=>modal.resolve());
    return;
   case 'choose':
    if(key.name==='up')modal.selected=Math.max(0,modal.selected-1);
    else if(key.name==='down')modal.selected=Math.min(modal.items.length-1,modal.selected+1);
    else if(key.name==='pageup')modal.selected=Math.max(0,modal.selected-10);
    else if(key.name==='pagedown')modal.selected=Math.min(modal.items.length-1,modal.selected+10);
    else if(key.name==='enter'&&modal.items.length)finish(()=>modal.resolve(modal.selected));
    else if(key.name==='escape'||(key.name==='char'&&key.text==='q'))finish(()=>modal.resolve(null));
    return;
   case 'prompt':
    if(key.name==='enter'){finish(()=>modal.resolve(modal.editor.text));return;}
    if(key.name==='escape'){finish(()=>modal.resolve(null));return;}
    modal.editor=editKey(modal.editor,key.name==='newline'?{name:'char',text:' '}:key)??modal.editor;
    return;
   case 'confirm':
    if(key.name==='escape'){finish(()=>modal.resolve(false));return;}
    if(modal.word){
     if(key.name==='enter'){
      if(modal.editor.text.trim()===modal.word)finish(()=>modal.resolve(true));
      else{modal.error='"'+modal.word+'"를 정확히 입력해야 합니다. 그만두려면 Esc.';modal.editor=emptyEditor();}
      return;
     }
     modal.editor=editKey(modal.editor,key)??modal.editor;
     return;
    }
    if(key.name==='enter'||(key.name==='char'&&/^[yYㅛ]$/.test(key.text??'')))finish(()=>modal.resolve(true));
    else if(key.name==='char'&&/^[nNqㅜ]$/.test(key.text??''))finish(()=>modal.resolve(false));
    return;
  }
 }

 /** The rows to draw for a terminal of `columns`×`rows`, and where the cursor goes (null: hidden). */
 frame(columns:number,rows:number):{lines:string[];cursor:Cursor|null}{
  const paint=this.paint,width=Math.max(20,columns),bodyHeight=Math.max(1,rows-3-(this.notice&&!this.modalState?1:0));
  const connect=this.connection===null?'확인 중':this.connection?'연결됨':'오프라인';
  const header=paint('bold','AgentOS')+paint('muted','  v'+metadata.version+'  /  ')+paint('accent',screenLabels[this.current])+'  '+paint(this.connection===null?'muted':this.connection?'ok':'warn',ui('● ')+'Control '+connect);
  const tabs=screenOrder.map((id,index)=>{
   const label=(index+1)+(width<70?'':' '+screenLabels[id])+(id==='doctor'&&this.issues?paint('error',' !'+this.issues):'');
   return id===this.current?paint('selected',ui('›')+label):' '+label;
  }).join('   ');
  const top=tabs+'  '+paint('muted',ui('─').repeat(Math.max(0,width-textWidth(tabs)-2)));
  const screen=this.screens.get(this.current);
  const rendered=screen?.render(width,bodyHeight)??{lines:[]};
  const body=rendered.lines.slice(0,bodyHeight);
  while(body.length<bodyHeight)body.push('');
  let cursor:Cursor|null=rendered.cursor?{row:rendered.cursor.row+2,col:rendered.cursor.col}:null;
  if(this.modalState){const overlay=this.renderModal(this.modalState,width,bodyHeight);for(const [index,line] of overlay.lines.entries())body[overlay.top+index]=line;cursor=overlay.cursor?{row:overlay.cursor.row+2,col:overlay.cursor.col}:null;}
  const hint=this.modalState?this.modalHints(this.modalState):(screen?.hints()??'')+(this.focus?'':ui(' · ? 도움말 · q 끝내기'));
  const notices=this.notice&&!this.modalState?[paint(this.notice.tone??'muted',clip(this.notice.text,width))]:[];
  return {lines:[header,top,...body,...notices,paint('muted',clip(ui(hint),width))].map(line=>fitLine(line,width)),cursor:cursor&&cursor.row<rows-1?cursor:null};
 }
 private modalHints(modal:Modal){
  switch(modal.kind){
   case 'message':return ui('Enter/Esc 닫기 · ↑↓ 스크롤');
   case 'choose':return ui('↑↓ 고르기 · Enter 선택 · Esc 취소');
   case 'prompt':return ui('Enter 확인 · Esc 취소');
   case 'confirm':return modal.word?'"'+modal.word+ui('" 입력 후 Enter · Esc 취소'):'y/Enter '+modal.action+ui(' · n/Esc 취소');
  }
 }
 private renderModal(modal:Modal,width:number,height:number):{lines:string[];top:number;cursor:Cursor|null}{
  const paint=this.paint,boxWidth=Math.min(width-2,78),inner=boxWidth-4,left=Math.max(0,Math.floor((width-boxWidth)/2));
  const content:string[]=[];
  let cursorLine:{index:number;col:number}|null=null;
  for(const line of modal.body)content.push(...wrap(line,inner));
  if(modal.kind==='choose'){
   if(content.length)content.push('');
   const room=Math.max(3,height-6-content.length);
   if(modal.selected<modal.offset)modal.offset=modal.selected;
   if(modal.selected>=modal.offset+room)modal.offset=modal.selected-room+1;
   modal.items.slice(modal.offset,modal.offset+room).forEach((item,index)=>{
    const text=clip((modal.offset+index===modal.selected?ui('▶ '):'  ')+item.label+(item.detail?ui(' — ')+item.detail:''),inner);
    content.push(modal.offset+index===modal.selected?paint('inverse',pad(text,inner)):text);
   });
  }
  if(modal.kind==='prompt'||(modal.kind==='confirm'&&modal.word)){
   content.push('');
   if(modal.kind==='confirm'){content.push('확인하려면 "'+modal.word+'"를 입력하세요:');if(modal.error)content.push(paint('error',clip(modal.error,inner)));}
   const masked=modal.kind==='prompt'&&modal.secret?{text:'•'.repeat([...modal.editor.text].length),cursor:[...modal.editor.text.slice(0,modal.editor.cursor)].length}:modal.editor;
   const layout=layoutEditor(masked,inner-2);
   const shown=layout.rows.slice(-5),first=layout.rows.length-shown.length;
   shown.forEach((row,index)=>content.push((index===0&&first===0?ui('› '):'  ')+row));
   cursorLine={index:content.length-shown.length+(layout.cursorRow-first),col:2+layout.cursorCol};
  }
  if(modal.kind==='confirm'&&!modal.word){content.push('');content.push(paint('bold','[y] '+modal.action+'   [n] 취소'));}
  let lines=content;
  if(modal.kind==='message'){const room=Math.max(1,height-4);modal.offset=Math.min(modal.offset,Math.max(0,content.length-room));lines=content.slice(modal.offset,modal.offset+room);if(cursorLine)cursorLine=null;}
  const maxContent=Math.max(1,height-2);
  if(lines.length>maxContent){
   const drop=lines.length-maxContent;
   lines=lines.slice(drop);
   if(cursorLine)cursorLine={...cursorLine,index:cursorLine.index-drop};
  }
  const title=' '+clip(modal.title,inner-2)+' ';
  const border=(text:string)=>' '.repeat(left)+paint('accent',text);
  const out=[border(ui('┌')+title+ui('─').repeat(Math.max(0,boxWidth-2-textWidth(title)))+ui('┐'))];
  for(const line of lines)out.push(' '.repeat(left)+paint('accent',ui('│'))+' '+pad(line,inner)+' '+paint('accent',ui('│')));
  out.push(border(ui('└')+ui('─').repeat(boxWidth-2)+ui('┘')));
  const top=Math.max(0,Math.floor((height-out.length)/2));
  return {lines:out,top,cursor:cursorLine?{row:top+1+cursorLine.index,col:left+2+cursorLine.col}:null};
 }
}
