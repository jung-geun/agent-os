import {permissionModeInfo,type PermissionMode} from '@agent-os/contracts/permission-mode';
import type {CliOverview} from '@agent-os/contracts/local-cli';
import {clip,textWidth} from './text.ts';
import type {AppContext,Rendered,Screen} from './tui-app.ts';
import {editKey,emptyEditor,type Editor,type Key} from './tui-input.ts';

/*
 * The setup wizard of the agent TUI (docs/tui.md), for the first minutes after an install, before the web console is open: as omp's
 * setup (brand, step strip, title, key hints; Esc skips a step, Ctrl+C leaves) it walks through
 *   1 Control      — is it running? (`agentos up` from here when not)
 *   2 AI 프로바이더 — an existing connection, an API key typed here (stored exactly as `agentos model add`: the provider worker's
 *                    importCredential, never shown or logged), or the web console's sign-in for OAuth/subscription logins
 *   3 기본 모델     — agent.defaultModel through the owner CLI settings route, and agent.enabled on (as the web setup does)
 *   4 작업 폴더·권한 — where the agent works, and agent.permissionMode
 *   5 메신저(선택)  — the Discord state and where to connect it (the bot token is a secret: the web console's 설정 → 메신저)
 *   6 끝           — the web console's address; Enter opens the conversation.
 * Everything goes through injectable deps (SetupDeps), so the whole flow runs in tests against a fake Control.
 */

export interface SetupDeps {
 health():Promise<{ok:boolean;detail:string}>;
 /** `agentos up`: starts Control and waits until it answers. */
 startControl():Promise<void>;
 overview():Promise<CliOverview>;
 /** Stores an API key connection (model-connect.ts connectKey) and lists its models. */
 connectKey(provider:string,key:string):Promise<{connectionId:string;label:string;models:string[]}>;
 models(connectionId:string):Promise<string[]>;
 setSetting(key:string,value:unknown):Promise<string>;
 webUrl():Promise<string>;
 workspace:string;
}

/** API-key providers offered first (ids of the provider catalog); others: `agentos model add --provider <id>` or the web console. */
export const keyProviders:readonly {id:string;label:string}[]=[
 {id:'anthropic',label:'Anthropic (Claude) API 키'},
 {id:'openai',label:'OpenAI API 키'},
 {id:'google',label:'Google Gemini API 키'},
 {id:'openrouter',label:'OpenRouter API 키'},
 {id:'xai',label:'xAI (Grok) API 키'},
 {id:'deepseek',label:'DeepSeek API 키'},
 {id:'mistral',label:'Mistral API 키'},
];
export const setupSteps=['Control','AI 프로바이더','기본 모델','작업 폴더·권한','메신저','끝'] as const;
type Step=0|1|2|3|4|5;
interface Item {label:string;detail?:string;run:()=>Promise<void>|void}
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
const modes:readonly PermissionMode[]=['auto','manual','acceptEdits','plan'];

export class SetupScreen implements Screen {
 readonly id='setup' as const;
 step:Step=0;
 selected=0;
 /** The API key being typed (shown as dots), and for which provider; null when no key field is open. */
 keyFor:{id:string;label:string}|null=null;
 editor:Editor=emptyEditor();
 busy:string|null=null;
 lines:string[]=[];
 problem:string|null=null;
 overview:CliOverview|null=null;
 connection:{connectionId:string;label:string;models:string[]}|null=null;
 chosen:{model?:string;mode?:string}={};
 private items:Item[]=[];
 private offset=0;
 private reason:string|null=null;
 constructor(private readonly ctx:AppContext,private readonly deps:SetupDeps){}

 enter(options?:Record<string,unknown>){
  this.reason=typeof options?.reason==='string'?options.reason:null;
  this.step=0;this.chosen={};this.connection=null;this.keyFor=null;
  void this.show(0);
 }
 capturesText(){return true;}

 private async work(text:string,task:()=>Promise<void>){
  this.busy=text;this.problem=null;this.ctx.invalidate();
  try{await task();}catch(error){this.problem=errorText(error);}
  finally{this.busy=null;this.ctx.invalidate();}
 }
 /** Builds the step's text and choices (and reads what it needs). */
 async show(step:Step){
  this.step=step;this.selected=0;this.offset=0;this.items=[];this.lines=[];this.problem=null;this.keyFor=null;this.editor=emptyEditor();
  const next=(to:Step)=>()=>this.show(to);
  switch(step){
   case 0:
    await this.work('Control 상태를 확인하는 중…',async()=>{
     const health=await this.deps.health();
     if(health.ok){if(this.reason==='control')this.reason=null;this.overview=await this.deps.overview().catch(()=>null);this.lines=['✓ Control이 실행 중입니다.'];this.items=[{label:'다음',run:next(1)}];return;}
     this.lines=['Control이 응답하지 않습니다 ('+health.detail+').','에이전트와 대화하려면 Control이 실행 중이어야 합니다.'];
     this.items=[
      {label:'Control 시작 (agentos up)',detail:'준비까지 최대 3분',run:()=>this.work('Control을 시작하는 중… (최대 3분)',async()=>{await this.startAndWait();await this.show(0);})},
      {label:'건너뛰기',detail:'나중에 agentos up',run:next(1)},
     ];
    });
    return;
   case 1:
    await this.work('모델 연결을 읽는 중…',async()=>{
     this.overview=await this.deps.overview().catch(()=>this.overview);
     const existing=this.overview?.models??[];
     this.lines=existing.length?['연결된 AI 프로바이더 '+existing.length+'개가 있습니다. 하나를 고르거나 새로 연결하세요.']:['아직 연결된 AI 프로바이더가 없습니다. API 키로 연결하거나, 구독 로그인(OAuth)은 웹 콘솔에서 하세요.'];
     this.items=[
      ...existing.map(item=>({label:'기존 연결: '+item.label,detail:item.providerId+' · 모델 '+item.models+'개 · '+item.status,run:()=>this.work('모델 목록을 읽는 중…',async()=>{this.connection={connectionId:item.id,label:item.label,models:await this.deps.models(item.id)};await this.show(2);})})),
      ...keyProviders.map(provider=>({label:provider.label,detail:provider.id,run:()=>{this.keyFor=provider;this.editor=emptyEditor();this.problem=null;}})),
      {label:'구독 로그인 (Claude Pro/Max · ChatGPT · Copilot 등 OAuth)',detail:'웹 콘솔에서',run:async()=>{
       const url=await this.deps.webUrl().catch(()=>'(agentos status 로 확인)');
       this.lines=['구독 로그인은 브라우저가 필요합니다. 이 주소를 여세요:','  '+url+'  → 설정 → 모델 연결','로그인을 마친 뒤 여기서 Enter를 누르면 연결 목록을 다시 읽습니다.'];
       this.items=[{label:'다시 읽기',run:next(1)},{label:'건너뛰기',run:next(3)}];this.selected=0;
      }},
      {label:'건너뛰기',detail:'나중에 /setup 또는 웹 콘솔',run:next(3)},
     ];
    });
    return;
   case 2:{
    const connection=this.connection;
    if(!connection){await this.show(3);return;}
    const current=this.overview?.agent.connectionId===connection.connectionId?this.overview.agent.model:null;
    this.lines=[connection.label+'의 모델 '+connection.models.length+'개 · 에이전트가 기본으로 쓸 모델을 고르세요.'+(current?' (지금: '+current+')':'')];
    if(!connection.models.length)this.lines.push('모델 목록이 비어 있습니다. 키나 연결 상태를 확인하세요 (agentos doctor).');
    this.items=[
     ...connection.models.map(model=>({label:model,...model===current?{detail:'지금 기본'}:{},run:()=>this.work('기본 모델을 저장하는 중…',async()=>{
      const message=await this.deps.setSetting('agent.defaultModel',{connectionId:connection.connectionId,model});
      // A fresh install starts with the agent off; choosing its model switches it on (as `agentos model add --default` and the web setup).
      await this.deps.setSetting('agent.enabled',true).catch(()=>'');
      this.chosen.model=model;this.ctx.notify('✓ '+message);await this.show(3);
     })})),
     {label:'건너뛰기',run:next(3)},
    ];
    this.selected=Math.max(0,connection.models.indexOf(current??''));
    return;
   }
   case 3:
    this.lines=['작업 폴더: '+this.deps.workspace,'에이전트는 이 폴더에서 파일을 읽고 고칩니다 (호스트 범위는 웹 콘솔 설정 → 에이전트).','','도구 실행 권한 모드를 고르세요 (대화마다 Shift+Tab 으로 바꿀 수 있습니다):'];
    this.items=[
     ...modes.map(mode=>({label:permissionModeInfo[mode].label+' ('+mode+')',detail:permissionModeInfo[mode].description,run:()=>this.work('저장하는 중…',async()=>{this.ctx.notify('✓ '+await this.deps.setSetting('agent.permissionMode',mode));this.chosen.mode=mode;await this.show(4);})})),
     {label:'그대로 두기',run:next(4)},
    ];
    return;
   case 4:{
    const discord=this.overview?.discord??null;
    this.lines=[
     discord?'Discord: '+(discord.enabled?'켜짐':'꺼짐')+' · 봇 토큰 '+(discord.tokenSet?'설정됨':'없음')+(discord.botName?' · '+discord.botName:'')+(discord.state?' · '+discord.state:''):'메신저(Discord·Telegram·Slack)는 선택입니다.',
     '봇 토큰은 비밀값이라 웹 콘솔 설정 → 메신저에서 넣습니다 (이 터미널에 남지 않게).',
     '연결하면 메신저에서도 같은 에이전트와 대화할 수 있고, 지금 대화도 웹·메신저에서 이어집니다.',
    ];
    this.items=[{label:'다음',run:next(5)}];
    return;
   }
   case 5:{
    const url=await this.deps.webUrl().catch(()=>null);
    this.lines=[
     '설정을 마쳤습니다.',
     ...this.chosen.model?['기본 모델: '+this.chosen.model]:[],
     ...this.chosen.mode?['권한 모드: '+this.chosen.mode]:[],
     '웹 콘솔: '+(url??'(agentos status 로 확인)'),
     '이 터미널의 대화는 웹 콘솔 채팅 목록에도 그대로 보입니다.',
    ];
    this.items=[{label:'대화 시작',run:()=>this.ctx.go('chat')},{label:'처음부터 다시',run:next(0)}];
    return;
   }
  }
 }

 /**
  * `agentos up`, but the wizard goes on as soon as Control answers: up() also waits for services the conversation does not need (the
  * gateway without Docker waits out its whole timeout, neo 2026-12-20), so it keeps running in the background then. Its failure before
  * Control answers is the step's error.
  */
 async startAndWait(pollMs=1500,limitMs=200_000){
  let settled=false,failure:unknown=null;
  this.deps.startControl().then(()=>{settled=true;},error=>{settled=true;failure=error;});
  const until=Date.now()+limitMs;
  for(;;){
   if(failure)throw failure;
   if((await this.deps.health().catch(()=>({ok:false,detail:''}))).ok)return;
   if(settled)return;
   if(Date.now()>until)throw new Error('Control이 3분 안에 응답하지 않았습니다. agentos status · agentos logs 로 확인하세요.');
   await new Promise(resolve=>setTimeout(resolve,pollMs));
  }
 }
 private async submitKey(){
  const provider=this.keyFor,key=this.editor.text.trim();
  if(!provider)return;
  if(!key){this.problem='키를 입력하세요 (Esc 취소).';return;}
  this.editor=emptyEditor();
  await this.work(provider.label+' 연결을 확인하는 중…',async()=>{
   try{this.connection=await this.deps.connectKey(provider.id,key);}
   catch(error){throw new Error(errorText(error).split(key).join('[가림]'));}
   this.keyFor=null;
   this.ctx.notify('✓ '+this.connection.label+' 연결 · 모델 '+this.connection.models.length+'개');
   await this.show(2);
  });
 }

 async key(key:Key):Promise<boolean>{
  if(this.busy)return key.name!=='ctrl'||key.letter!=='c'?true:(this.ctx.go('chat'),true);
  if(key.name==='ctrl'&&key.letter==='c'){this.ctx.go('chat');return true;}
  if(this.keyFor){
   if(key.name==='escape'){this.keyFor=null;this.editor=emptyEditor();this.problem=null;return true;}
   if(key.name==='enter'){await this.submitKey();return true;}
   const next=editKey(this.editor,key.name==='newline'?{name:'unknown'}:key);
   if(next)this.editor=next;
   return true;
  }
  if(key.name==='escape'){if(this.step<5)await this.show((this.step+1) as Step);else this.ctx.go('chat');return true;}
  if(key.name==='up'){this.selected=Math.max(0,this.selected-1);return true;}
  if(key.name==='down'){this.selected=Math.min(Math.max(0,this.items.length-1),this.selected+1);return true;}
  if(key.name==='char'&&/^[1-9]$/.test(key.text??'')&&Number(key.text)<=this.items.length){this.selected=Number(key.text)-1;await this.items[this.selected]!.run();return true;}
  if(key.name==='enter'&&this.items[this.selected]){await this.items[this.selected]!.run();return true;}
  return true;
 }

 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint,out:string[]=[];
  out.push(paint('accent','✻ ')+paint('bold','AgentOS 설정 마법사')+paint('muted',this.reason==='control'?' · Control이 응답하지 않아 열었습니다':this.reason==='model'?' · 연결된 모델이 없어 열었습니다':''));
  out.push(setupSteps.map((name,index)=>{const label=(index+1)+' '+name;return index===this.step?paint('inverse',' '+label+' '):index<this.step?paint('muted','✓'+label):paint('muted',' '+label);}).join(paint('muted',' ─ ')));
  out.push('');
  out.push(paint('bold',setupSteps[this.step]));
  for(const line of this.lines)out.push(clip('  '+line,width-1));
  out.push('');
  let cursor:Rendered['cursor']=null;
  if(this.keyFor){
   out.push(clip('  '+this.keyFor.label+'를 붙여 넣고 Enter (화면에는 •로만 보이고 어디에도 기록되지 않습니다):',width-1));
   const dots='•'.repeat(Math.min(this.editor.text.length,Math.max(1,width-8)));
   out.push(paint('accent','  › ')+dots);
   cursor={row:out.length-1,col:4+Math.min(this.editor.cursor,width-8)};
  }else if(!this.busy){
   const room=Math.max(3,height-out.length-4);
   if(this.selected<this.offset)this.offset=this.selected;
   if(this.selected>=this.offset+room)this.offset=this.selected-room+1;
   const labelWidth=Math.min(40,Math.max(0,...this.items.map(item=>textWidth(item.label)))+4);
   this.items.slice(this.offset,this.offset+room).forEach((item,index)=>{
    const at=this.offset+index,mark=at===this.selected?'▶ ':'  ',label=(at+1)+'. '+item.label;
    const row=clip(mark+label+' '.repeat(Math.max(1,labelWidth-textWidth(label)))+(item.detail?paint('muted',item.detail):''),width-1);
    out.push(at===this.selected?paint('accent',row):row);
   });
   if(this.items.length>room)out.push(paint('muted','  … '+this.items.length+'개 중 '+(this.offset+1)+'–'+Math.min(this.items.length,this.offset+room)));
  }
  if(this.busy)out.push(paint('accent','  ✻ '+this.busy));
  if(this.problem)out.push(paint('error',clip('  ✗ '+this.problem,width-1)));
  const body=out.slice(0,height-2);
  while(body.length<height-2)body.push('');
  const notice=this.ctx.notice();
  body.push(notice?.text?(notice.tone?paint(notice.tone,clip(notice.text,width-1)):clip(notice.text,width-1)):'');
  body.push(paint('muted',clip(this.hints(),width-1)));
  return {lines:body,cursor};
 }
 hints(){return this.keyFor?'Enter 연결 · Esc 취소 · Ctrl+C 마법사 나가기':'↑↓ 고르기 · Enter 선택 · 숫자 바로 고르기 · Esc 이 단계 건너뛰기 · Ctrl+C 마법사 나가기';}
}
