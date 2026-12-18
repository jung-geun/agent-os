import type {NativeQuestion,NativeQueueMode} from '@agent-os/contracts/native-agent';
import {activeRun,answerText,pendingQuestion,renderChat} from './chat-model.ts';
import {ChatSession,defaultSession} from './chat-session.ts';
import {clip} from './text.ts';
import {helpText,type AppContext,type Rendered,type Screen} from './tui-app.ts';
import {editKey,emptyEditor,layoutEditor,type Editor,type Key} from './tui-input.ts';

/*
 * The TUI chat screen: a conversation streamed live (text, tool lines, sub-agents, todo list, thinking on Ctrl+T), a multi-line input
 * (Enter sends, Ctrl+J or Shift+Enter adds a line), history scrolling, the agent's ask_user question with selectable options, and the
 * chat commands /new, /resume, /stop, /sessions (Ctrl+O) plus Control's side commands (/help, /usage, /model…).
 */

const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
const maxInputRows=5;

/** The answer the owner gives to a question: the highlighted or marked options plus any typed text. */
export function questionAnswer(question:NativeQuestion,selected:number,marked:ReadonlySet<string>,typed:string):string|null{
 const options=question.options??[];
 if(question.kind==='text'||!options.length)return typed.trim()?answerText(question,[],typed):null;
 if(question.kind==='multi'){const chosen=[...marked];if(!chosen.length&&!typed.trim()&&options[selected])chosen.push(options[selected]!.label);return chosen.length||typed.trim()?answerText(question,chosen,typed):null;}
 if(typed.trim())return answerText(question,[],typed);
 return options[selected]?answerText(question,[options[selected]!.label],''):null;
}

export class ChatScreen implements Screen {
 readonly id='chat' as const;
 session:ChatSession|null=null;
 editor:Editor=emptyEditor();
 showThinking=false;
 private scroll=0;private opening=false;private problem:string|null=null;private sending=false;
 private questionKey='';private questionSelected=0;private marked=new Set<string>();
 constructor(private readonly ctx:AppContext,private readonly initial:{session?:string|undefined;newSession?:boolean|undefined}={}){}

 enter(){if(!this.session&&!this.opening)void this.open();}
 capturesText(){return true;}
 async close(){await this.session?.close();}

 private async open(){
  this.opening=true;this.problem=null;this.ctx.invalidate();
  try{
   const client=await this.ctx.client();
   let id=this.initial.session;
   if(!id&&this.initial.newSession)id=(await client.createSession()).id;
   if(!id){
    const items=(await client.sessions()).items;
    const latest=defaultSession(items);
    if(latest)id=latest.id;
    else id=(await client.createSession()).id;
   }
   await this.switchTo(id);
  }catch(error){this.problem=errorText(error);}
  finally{this.opening=false;this.ctx.invalidate();}
 }
 async switchTo(id:string){
  const client=await this.ctx.client();
  await this.session?.close();
  const session=new ChatSession(client,id,()=>this.ctx.invalidate());
  this.session=session;this.scroll=0;this.problem=null;
  await session.load();
  session.start();
  this.ctx.notify('대화 '+id.slice(0,8)+' 을(를) 열었습니다. Ctrl+O 로 다른 대화를 고를 수 있습니다.');
 }
 /** Ctrl+O, /sessions: the conversation list (newest first) and "새 대화". */
 async pick(){
  try{
   const client=await this.ctx.client();
   const items=(await client.sessions()).items.filter(item=>item.parentSessionId===null).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
   const choice=await this.ctx.modal.choose({title:'대화 고르기',items:[{label:'+ 새 대화'},...items.map(item=>({label:(item.title||'(제목 없음)')+(item.channel==='discord'?' [Discord]':''),detail:item.updatedAt.slice(5,16).replace('T',' ')+' · '+(item.lastState??'-')+' · '+item.preview.replace(/\s+/g,' ').slice(0,60)}))],selected:Math.max(0,items.findIndex(item=>item.id===this.session?.sessionId)+1)});
   if(choice===null)return;
   await this.switchTo(choice===0?(await client.createSession()).id:items[choice-1]!.id);
  }catch(error){this.ctx.notify('대화 목록을 읽지 못했습니다: '+errorText(error),'error');}
 }

 private question():NativeQuestion|null{
  const model=this.session?.model;
  if(!model||activeRun(model))return null;
  const question=pendingQuestion(model);
  const key=question?JSON.stringify(question)+model.runs.at(-1)?.id:'';
  if(key!==this.questionKey){this.questionKey=key;this.questionSelected=0;this.marked=new Set();}
  return question;
 }
 private async submit(text:string,other=false){
  const session=this.session;
  if(!session||this.sending||!text.trim())return;
  if(text.trim()==='/sessions'){this.editor=emptyEditor();await this.pick();return;}
  this.sending=true;this.editor=emptyEditor();this.scroll=0;this.ctx.notify('보내는 중…','accent');
  try{
   // Alt+Enter while a run works: the other delivery than agent.queueMode (끝난 뒤 보내기 ↔ 지금 끼어들기).
   const mode:NativeQueueMode|undefined=other?((await session.defaultQueueMode())==='steer'?'followUp':'steer'):undefined;
   const result=await session.input(text,mode);
   if(result.kind==='sent')this.ctx.notify(result.steered?'진행 중인 작업에 메시지를 더했습니다.':result.followUp?'지금 작업이 끝나면 보냅니다. /queue 로 대기 목록을 보고 /queue cancel <번호> 로 취소합니다.':'');
   else if(result.kind==='info'){this.ctx.notify('');if(result.text)await this.ctx.modal.message({title:'응답',body:result.text.split('\n')});}
   else if(result.kind==='new')await this.switchTo(result.sessionId);
   else this.ctx.notify(result.runId?'작업을 멈추도록 요청했습니다.':'진행 중인 작업이 없습니다.');
  }catch(error){
   // Nothing typed is lost: the text goes back into the field.
   if(!this.editor.text)this.editor={text,cursor:text.length};
   this.ctx.notify('보내지 못했습니다: '+errorText(error),'error');
  }finally{this.sending=false;this.ctx.invalidate();}
 }

 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint;
  if(!this.session)return {lines:[this.problem?paint('error','대화를 열지 못했습니다: '+this.problem):'대화를 여는 중…',...this.problem?['','Control 상태는 점검 화면(2)에서 확인하세요. Ctrl+O 대화 고르기']:[]]};
  const model=this.session.model,run=activeRun(model);
  const header=paint('bold',clip('💬 '+(model.title||'(제목 없음)'),Math.max(10,width-40)))+paint('muted',' · '+model.sessionId.slice(0,8)+' · '+(this.session.connected?'연결됨':'재연결 중…')+(model.context?' · 컨텍스트 '+Math.round(model.context.tokens/model.context.window*100)+'%':'')+(this.showThinking?' · 생각 보기':''));
  const layout=layoutEditor(this.editor,width-2);
  const first=Math.max(0,Math.min(layout.cursorRow,layout.rows.length-maxInputRows));
  const shown=layout.rows.slice(first,first+maxInputRows);
  const input=shown.map((row,index)=>(index+first===0?paint('accent','› '):'  ')+row);
  if(!this.editor.text)input[0]=paint('accent','› ')+paint('muted',this.sending?'보내는 중…':'메시지를 입력하세요 (Enter 보내기 · Ctrl+J 줄바꿈 · /new /resume /stop)');
  const panel:string[]=[];
  const question=this.question();
  if(question){
   panel.push(paint('accent','❓ '+question.question));
   (question.options??[]).forEach((option,index)=>{
    const mark=question.kind==='multi'?(this.marked.has(option.label)?'[x]':'[ ]'):index===this.questionSelected?'(●)':'( )';
    const line=clip((index===this.questionSelected?'▶ ':'  ')+mark+' '+(index+1)+'. '+option.label+(option.description?' — '+option.description:''),width);
    panel.push(index===this.questionSelected?paint('inverse',line):line);
   });
   panel.push(paint('muted',clip(question.options?.length?'↑↓ 고르기'+(question.kind==='multi'?' · Space 표시':'')+' · Enter 답하기 · 직접 입력해도 됩니다':'답을 입력하고 Enter',width)));
  }else if(run)panel.push(paint('accent','⏳ '+(run.state==='queued'?'대기 중':'작업 중')+'… (/stop 멈추기 · Alt+Enter 다른 방식으로 보내기 · >> 끝난 뒤 · /queue 대기 목록)'));
  const conversationHeight=Math.max(1,height-1-panel.length-1-input.length);
  const conversation=renderChat(model,{width,showThinking:this.showThinking,paint});
  this.scroll=Math.max(0,Math.min(this.scroll,Math.max(0,conversation.length-conversationHeight)));
  const end=conversation.length-this.scroll;
  const visible=conversation.slice(Math.max(0,end-conversationHeight),end);
  const filler=Array<string>(Math.max(0,conversationHeight-visible.length)).fill('');
  if(this.scroll>0&&visible.length)visible[visible.length-1]=paint('muted',clip('↓ 아래에 '+this.scroll+'줄 더 있음 (PgDn)',width));
  const lines=[header,...filler,...visible,...panel,paint('muted','─'.repeat(width)),...input];
  const cursorRow=1+conversationHeight+panel.length+1+(layout.cursorRow-first);
  return {lines,cursor:{row:cursorRow,col:2+layout.cursorCol}};
 }

 async key(key:Key):Promise<boolean>{
  if(key.name==='tab'||key.name==='backtab'||key.name==='escape')return false;
  if(key.name==='ctrl'&&key.letter==='t'){this.showThinking=!this.showThinking;return true;}
  if(key.name==='ctrl'&&key.letter==='o'){void this.pick();return true;}
  if(key.name==='ctrl'&&key.letter==='l')return false;
  if(key.name==='pageup'){this.scroll+=10;return true;}
  if(key.name==='pagedown'){this.scroll=Math.max(0,this.scroll-10);return true;}
  if((key.name==='up'||key.name==='down')&&key.ctrl){this.scroll=Math.max(0,this.scroll+(key.name==='up'?1:-1));return true;}
  const question=this.question();
  if(question&&!this.editor.text){
   const options=question.options??[];
   if(key.name==='up'&&options.length){this.questionSelected=Math.max(0,this.questionSelected-1);return true;}
   if(key.name==='down'&&options.length){this.questionSelected=Math.min(options.length-1,this.questionSelected+1);return true;}
   if(key.name==='char'&&key.text===' '&&question.kind==='multi'&&options[this.questionSelected]){const label=options[this.questionSelected]!.label;if(this.marked.has(label))this.marked.delete(label);else this.marked.add(label);return true;}
   if(key.name==='char'&&/^[1-8]$/.test(key.text??'')&&Number(key.text)<=options.length){this.questionSelected=Number(key.text)-1;if(question.kind==='multi'){const label=options[this.questionSelected]!.label;if(this.marked.has(label))this.marked.delete(label);else this.marked.add(label);}return true;}
  }
  if(key.name==='char'&&key.text==='?'&&!this.editor.text){void this.ctx.modal.message({title:'도움말',body:helpText});return true;}
  // Alt+Enter while the conversation works: send the other way (끝난 뒤 ↔ 지금); otherwise it adds a line, as before.
  if(key.name==='newline'&&key.alt&&this.editor.text.trim()&&this.session&&activeRun(this.session.model)){void this.submit(this.editor.text,true);return true;}
  if(key.name==='enter'){
   if(question){const answer=questionAnswer(question,this.questionSelected,this.marked,this.editor.text);if(answer){void this.submit(answer);return true;}}
   void this.submit(this.editor.text);
   return true;
  }
  const next=editKey(this.editor,key);
  if(next){this.editor=next;return true;}
  if(key.name==='up'){this.scroll++;return true;}
  if(key.name==='down'){this.scroll=Math.max(0,this.scroll-1);return true;}
  return key.name==='char'||key.name==='ctrl';
 }
 hints(){return 'Enter 보내기 · Ctrl+J 줄바꿈 · PgUp/PgDn 기록 · Ctrl+T 생각 · Ctrl+O 대화 고르기 · Tab 화면 전환';}
}
