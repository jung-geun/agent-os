import type {CliComposerStatus} from '@agent-os/contracts/cli-composer';
import {compactTokens,modelLabel,statusModelName,type RunStatus} from '@agent-os/contracts/native-run-status';
import {PermissionMode,permissionModeInfo} from '@agent-os/contracts/permission-mode';
import {clip,textWidth,type Paint,type Tone} from './text.ts';
import {fitLine} from './tui-terminal.ts';

/*
 * The two lines around the agent TUI's input (tui-agent.ts), laid out as omp's status line does (docs/tui.md "입력창 주변"):
 *   status bar (above)   ◈ Claude Max 20x · 5h 63% (3h 27m) · 7d 92% (1d 12h) · ▦ ██░░░░ 37.9%/1M · ◷ 1m 12s · 턴 4 · 토큰 38.4k
 *   ─────────────────────────────────────────────
 *   ❯ the input
 *   ─────────────────────────────────────────────
 *   information line     ⠶ 2d 20h · ◑ Opus 5.5 medium · ⎇ dev *2 ?1 ↑1 · 📁 ~/code/afterglow · 모드 자동 · ● 연결됨
 * statusBar() and infoLine() are pure: facts in, one row out. A fact that is not known is left out (no placeholder, no error text),
 * and a narrow terminal gives pieces up in a fixed order. Colour is only an accent (painter(false) gives plain text), and
 * AGENTOS_TUI_ASCII=1 replaces every glyph. ComposerFeed reads Control's GET /api/cli/composer-status for the facts the event
 * stream does not carry (providers, quota, git, compaction threshold); a Control without that route (404) leaves those out: every 5 s while nothing is being typed, and when a turn ends.
 */

const ascii=()=>process.env.AGENTOS_TUI_ASCII==='1';
/** A glyph, or its plain replacement under AGENTOS_TUI_ASCII=1. */
const glyph=(symbol:string,plain='')=>ascii()?plain:symbol;
/** A glyph before a word: with its space, or nothing when the plain replacement is empty. */
const icon=(symbol:string,plain='')=>{const value=glyph(symbol,plain);return value?value+' ':'';};
const separator=()=>' '+glyph('·','.')+' ';

type Part=readonly [tone:Tone|null,text:string];
/** One piece of a line in the forms it can shrink to, widest first; an empty form is the piece left out. */
interface Piece {key:string;forms:Part[][]}
const joined=(groups:Part[][]):Part[]=>groups.filter(group=>group.length).flatMap((group,index)=>index?[['muted',separator()] as Part,...group]:group);
const widthOf=(parts:readonly Part[])=>parts.reduce((sum,[,text])=>sum+textWidth(text),0);

/** The pieces on one row of `width` columns: `plan` names, in order, which piece goes to which narrower form until the row fits. */
function fit(pieces:readonly (Piece|null)[],plan:readonly (readonly [string,number])[],width:number,paint:Paint):string{
 const present=pieces.filter((piece):piece is Piece=>piece!==null),level=new Map<string,number>();
 const shown=()=>present.map(piece=>piece.forms[Math.min(level.get(piece.key)??0,piece.forms.length-1)]!).filter(form=>form.length);
 const total=(forms:Part[][])=>1+forms.reduce((sum,form)=>sum+widthOf(form),0)+textWidth(separator())*Math.max(0,forms.length-1);
 for(const [key,to] of plan){
  if(total(shown())<=width)break;
  level.set(key,Math.max(level.get(key)??0,to));
 }
 const forms=shown();
 if(!forms.length)return '';
 const line=' '+joined(forms).map(([tone,text])=>tone?paint(tone,text):text).join('');
 return textWidth(line)>width?fitLine(line,width):line;
}

/** "45s", "12m", "3h 27m", "1d 12h": a span in at most two units. */
export function span(ms:number):string{
 const seconds=Math.max(0,Math.floor(ms/1000));
 if(seconds<60)return seconds+'s';
 const minutes=Math.floor(seconds/60);
 if(minutes<60)return minutes+'m';
 const hours=Math.floor(minutes/60);
 if(hours<24)return hours+'h'+(minutes%60?' '+(minutes%60)+'m':'');
 return Math.floor(hours/24)+'d'+(hours%24?' '+(hours%24)+'h':'');
}
/** A run's time so far, to the second while it is short: "8s", "1m 12s", then as span(). */
const runSpan=(ms:number)=>{const seconds=Math.max(0,Math.floor(ms/1000));return seconds<3600&&seconds>=60?Math.floor(seconds/60)+'m '+(seconds%60)+'s':span(ms);};
/** "37.9%", "25%": one decimal unless it is zero. */
const percent=(value:number)=>String(Math.round(Math.max(0,Math.min(100,value))*10)/10)+'%';
/** How a quota window reads: red from 90% used, yellow from 70%. */
export const quotaTone=(usedPercent:number):Tone=>usedPercent>=90?'error':usedPercent>=70?'warn':'ok';

/** The work folder as the information line shows it: under the home directory "~/…", and its middle left out when it is long. */
export function displayFolder(root:string,home:string|null|undefined,max=40):string{
 let shown=root.length>1?root.replace(/\/+$/,''):root;
 const base=home&&home.length>1?home.replace(/\/+$/,''):home;
 if(base&&(shown===base||shown.startsWith(base+'/')))shown='~'+shown.slice(base.length);
 if(textWidth(shown)<=max)return shown;
 const parts=shown.split('/'),gap=glyph('…','...');
 if(parts.length>3){
  const two=parts[0]+'/'+gap+'/'+parts.slice(-2).join('/');
  if(textWidth(two)<=max)return two;
  const one=parts[0]+'/'+gap+'/'+parts.at(-1);
  if(textWidth(one)<=max)return one;
 }
 return clip(parts.at(-1)||shown,max);
}

export interface ComposerFacts {
 /** Control's answer (GET /api/cli/composer-status); null: none yet, an older Control, or Control is away. */
 server:CliComposerStatus|null;
 /** The newest main run's status from the event stream (model, effort, turns, tokens, mode), whether it works now and since when. */
 run:RunStatus|null;working:boolean;runStartedAt:number|null;
 /** The context from the stream's newest run.usage: fresher than Control's report while a run works. */
 context:{tokens:number;window:number}|null;
 /** The effort (Shift+Tab) or model (Ctrl+P) chosen in this terminal, until Control's own answer has it: shown at once. */
 nextEffort?:string|null|undefined;nextModel?:string|null|undefined;
 /** The conversation's permission mode (Ctrl+Y changes it) and the agent's default model, as this terminal knows them. */
 mode:string|null|undefined;defaultModel:string|null|undefined;
 /** The work folder and the home directory this terminal knows, for when Control did not say. */
 workspace:string;home?:string|null|undefined;
 connected:boolean;now:number;
}

function providerPiece(facts:ComposerFacts):Piece|null{
 const providers=facts.server?.providers;
 if(!providers?.length)return null;
 const ordered=[...providers].sort((a,b)=>Number(b.current)-Number(a.current));
 const label=(item:(typeof ordered)[number])=>item.name+(item.plan?' '+item.plan:item.accounts>1?' '+glyph('×','x')+item.accounts:!item.subscription&&!/api/i.test(item.name)?' API':'');
 const first=ordered[0]!,others=ordered.slice(1),mark:Part=['muted',icon('◈')];
 const head:Part=[first.current?'accent':null,label(first)];
 const more=(count:number):Part[]=>count>0?[['muted',' +'+count]]:[];
 const listed=others.slice(0,2);
 return {key:'provider',forms:[
  [mark,head,...listed.flatMap(item=>[['muted',separator()+label(item)] as Part]),...more(others.length-listed.length)],
  [mark,head,...more(others.length)],
  [mark,[first.current?'accent':null,first.name]],
  [],
 ]};
}
function quotaPiece(facts:ComposerFacts):Piece|null{
 const quota=facts.server?.quota;
 if(!quota)return null;
 if(!quota.subscription){
  if(quota.cost24h===null||quota.cost24h===undefined)return null;
  const form:Part[]=[['muted','24h '],[null,'$'+quota.cost24h.toFixed(2)]];
  return {key:'quota',forms:[form,form,form,[]]};
 }
 if(!quota.windows.length)return null;
 const one=(window:(typeof quota.windows)[number],reset:boolean):Part[]=>{
  const left=window.resetsAt!==null&&window.resetsAt*1000>facts.now?span(window.resetsAt*1000-facts.now):'';
  return [['muted',window.label+' '],[quotaTone(window.usedPercent),Math.round(window.usedPercent)+'%'],...reset&&left?[['muted',' ('+left+')'] as Part]:[]];
 };
 const fullest=[...quota.windows].sort((a,b)=>b.usedPercent-a.usedPercent)[0]!;
 return {key:'quota',forms:[joined(quota.windows.map(window=>one(window,true))),joined(quota.windows.map(window=>one(window,false))),one(fullest,false),[]]};
}
/** The context in use, with the facts the pieces need: tokens, window, and how near automatic compaction is. */
export function contextState(facts:Pick<ComposerFacts,'server'|'context'>):{tokens:number;window:number;ratio:number;near:boolean;tone:Tone}|null{
 const server=facts.server?.context??null,local=facts.context&&facts.context.window>0?facts.context:null;
 const window=local?.window??server?.window??0;
 if(window<=0)return null;
 const tokens=local?local.tokens:server?.tokens??0,ratio=Math.min(1,tokens/window);
 // Where automatic compaction starts, scaled to the window in use; 0 when it is off or Control did not say.
 const limit=server&&server.auto&&server.window>0&&server.compactAtTokens>0?server.compactAtTokens/server.window*window:0;
 const near=limit>0&&tokens>=limit*0.9;
 const tone:Tone=limit>0?(tokens>=limit?'error':near?'warn':'accent'):ratio>=0.9?'error':ratio>=0.7?'warn':'accent';
 return {tokens,window,ratio,near,tone};
}
function contextPiece(facts:ComposerFacts):Piece|null{
 const state=contextState(facts);
 if(!state)return null;
 const cells=6,filled=state.tokens>0?Math.max(1,Math.round(state.ratio*cells)):0;
 const bar=glyph('█','#').repeat(filled)+glyph('░','-').repeat(cells-filled);
 const calm=state.tone==='accent',text:Tone|null=calm?null:state.tone;
 const usage=percent(state.ratio*100)+'/'+compactTokens(state.window);
 const warning=glyph('⚠','!');
 return {key:'context',forms:[
  [[state.tone,icon('▦','ctx')+bar+' '],[text,usage],...state.near?[[state.tone,' '+warning+' 압축 임박'] as Part]:[]],
  [[state.tone,icon('▦','ctx')],[text,usage],...state.near?[[state.tone,' '+warning+' 압축 임박'] as Part]:[]],
  [[state.tone,icon('▦','ctx')],[text,Math.round(state.ratio*100)+'%/'+compactTokens(state.window)+(state.near?' '+warning:'')]],
  [[text??'muted',Math.round(state.ratio*100)+'%'+(state.near?warning:'')]],
 ]};
}
function runPieces(facts:ComposerFacts):(Piece|null)[]{
 const elapsed:Piece|null=facts.working&&facts.runStartedAt!==null?{key:'elapsed',forms:[[['accent',icon('◷','진행')+runSpan(facts.now-facts.runStartedAt)]],[]]}:null;
 const turns=facts.run?.turns??0,tokens=facts.run?.tokens??0,session=facts.server?.session;
 // What the conversation cost is shown for requests billed per use only (a subscription's list price is not what the owner pays).
 const cost=session?.billed&&session.cost?'$'+session.cost.toFixed(2):'';
 const wide=[turns>0?'턴 '+turns:'',tokens>0?'토큰 '+compactTokens(tokens):'',cost].filter(Boolean);
 const narrow=[tokens>0?compactTokens(tokens):'',cost].filter(Boolean);
 const usage:Piece|null=wide.length?{key:'usage',forms:[[['muted',wide.join(separator())]],narrow.length?[['muted',narrow.join(' ')]]:[],[]]}:null;
 return [elapsed,usage];
}

/**
 * The status bar above the input: connected providers (the one in use first) · quota of the account in use (5h and 7d used, time to
 * the reset; an API key: what the last 24 hours cost) · context in use of the window · while a run works its time, turns and tokens.
 * '' when nothing is known.
 */
export function statusBar(facts:ComposerFacts,width:number,paint:Paint):string{
 return fit([providerPiece(facts),quotaPiece(facts),contextPiece(facts),...runPieces(facts)],
  [['provider',1],['context',1],['usage',1],['quota',1],['provider',2],['context',2],['elapsed',1],['usage',2],['quota',2],['provider',3],['context',3],['quota',3]],width,paint);
}

const effortGlyphs:Record<string,string>={none:'○',off:'○',minimal:'○',low:'◔',medium:'◑',high:'◕',xhigh:'●',max:'●'};
const effortTones:Record<string,Tone>={none:'muted',off:'muted',minimal:'muted',low:'muted',medium:'info',high:'accent',xhigh:'warn',max:'warn'};
const modeTones:Record<PermissionMode,Tone>={auto:'ok',manual:'info',acceptEdits:'accent',plan:'warn',full:'error',dontAsk:'info'};

/** The model and effort the line names: the working run's own, else what the conversation's next run uses, else the last run's. */
export function modelNow(facts:Pick<ComposerFacts,'server'|'run'|'working'|'defaultModel'|'nextEffort'|'nextModel'>):{name:string;effort:string|null;replaced?:string|null}|null{
 const now=modelInUse(facts);
 // A working run keeps what it started with (what comes next is named beside it, modelPiece); an idle conversation has the choice already.
 if(facts.working&&facts.run)return now;
 if(facts.nextModel)return {name:facts.nextModel,effort:facts.nextEffort??null};
 return now&&facts.nextEffort?{...now,effort:facts.nextEffort}:now;
}
function modelInUse(facts:Pick<ComposerFacts,'server'|'run'|'working'|'defaultModel'>):{name:string;effort:string|null;replaced?:string|null}|null{
 const run=facts.run,ran=run?statusModelName(run):null,next=facts.server?.model;
 if(facts.working&&ran)return {name:ran,effort:run!.effort,replaced:run!.replaced};
 if(next)return {name:next.name??modelLabel(next.id),effort:next.effort??null,replaced:next.id===run?.model?run.replaced:null};
 if(ran)return {name:ran,effort:run!.effort,replaced:run!.replaced};
 return facts.defaultModel?{name:modelLabel(facts.defaultModel),effort:null}:null;
}
function modelPiece(facts:ComposerFacts):Piece|null{
 const model=modelNow(facts);
 if(!model)return null;
 const effort=model.effort,mark:Part[]=effort?[[effortTones[effort]??'info',icon(effortGlyphs[effort]??'◐')]]:[];
 // A model standing in for the chosen one, and one chosen while the run works (used from its next turn): never dropped silently.
 const warning=glyph('⚠','!'),pending=facts.working&&facts.run?.pending&&facts.run.pending.model!==facts.run.model?facts.run.pending.name:facts.working&&facts.nextModel&&facts.nextModel!==model.name?facts.nextModel:null;
 const raised=facts.working&&facts.nextEffort&&facts.nextEffort!==effort?glyph('→','>')+facts.nextEffort:'';
 const stand:Part[]=model.replaced?[['warn',' ('+warning+' '+clip(model.replaced,24)+' 대신)']]:[];
 const short:Part[]=model.replaced?[['warn',' '+warning]]:[];
 const later:Part[]=pending?[['info',' '+glyph('→','>')+' 다음 턴: '+clip(pending,24)]]:[];
 return {key:'model',forms:[
  [...mark,[null,clip(model.name,32)],...stand,...effort||raised?[['muted',' '+(effort??'')+raised] as Part]:[],...later],
  [...mark,[null,clip(model.name,32)],...short,...later],
  [...mark,[null,clip(model.name,14)],...short],
 ]};
}
/** The sandbox the newest run works in, and whether it is still connected. */
function sandboxPiece(facts:ComposerFacts):Piece|null{
 const sandbox=facts.run?.sandbox;
 if(!sandbox)return null;
 const tone:Tone=sandbox.state==='연결됨'?'muted':'warn',mark=icon('🖥','sandbox');
 return {key:'sandbox',forms:[[[tone,mark+clip(sandbox.alias,24)+' ('+sandbox.state+')']],[[tone,mark+clip(sandbox.alias,12)]]]};
}
function gitPiece(facts:ComposerFacts):Piece|null{
 const git=facts.server?.git;
 if(!git||!git.branch)return null;
 const dirty=git.dirty??0,untracked=git.untracked??0,ahead=git.ahead??0,behind=git.behind??0;
 const tone:Tone=dirty+untracked>0?'warn':'ok',mark=glyph('⎇ ','git:');
 const name=(max:number)=>{const text=clip(git.branch,max);return git.detached?'('+text+')':text;};
 return {key:'git',forms:[
  [[tone,mark+name(32)],...dirty?[['warn',' *'+dirty] as Part]:[],...untracked?[['warn',' ?'+untracked] as Part]:[],...ahead?[['info',' '+glyph('↑','^')+ahead] as Part]:[],...behind?[['info',' '+glyph('↓','v')+behind] as Part]:[]],
  [[tone,mark+name(24)],...dirty+untracked?[['warn',' *'+(dirty+untracked)] as Part]:[],...ahead||behind?[['info',' '+(ahead?glyph('↑','^'):'')+(behind?glyph('↓','v'):'')] as Part]:[]],
  [[tone,mark+name(14)+(dirty+untracked?'*':'')]],
  [],
 ]};
}
function folderPiece(facts:ComposerFacts):Piece|null{
 const place=facts.server?.workspace,root=place?.root||facts.workspace;
 if(!root)return null;
 const home=place?place.home:facts.home,mark=icon('📁');
 const base=root.split('/').filter(Boolean).at(-1)??root;
 return {key:'folder',forms:[[[null,mark+displayFolder(root,home,40)]],[[null,mark+clip(base,24)]],[]]};
}
function modePiece(facts:ComposerFacts):Piece|null{
 // The conversation's own mode is what the next run uses (Ctrl+Y changes it); a working run keeps the one it started with.
 const value=facts.working&&facts.run?.mode?facts.run.mode:facts.mode??facts.server?.mode??facts.run?.mode;
 const parsed=PermissionMode.safeParse(value);
 if(!parsed.success)return null;
 const label=(parsed.data==='full'?glyph('⚠ ','! '):'')+permissionModeInfo[parsed.data].label,tone=modeTones[parsed.data];
 return {key:'mode',forms:[[['muted','모드 '],[tone,label]],[[tone,label]]]};
}
function sessionPiece(facts:ComposerFacts):Piece|null{
 const opened=facts.server?.session?Date.parse(facts.server.session.createdAt):NaN;
 if(!Number.isFinite(opened)||opened>facts.now)return null;
 const age=facts.now-opened;
 return {key:'session',forms:[[['muted',icon('⠶','세션')+(age<60_000?'<1m':span(age))]],[]]};
}
function connectionPiece(facts:ComposerFacts):Piece{
 const tone:Tone=facts.connected?'ok':'warn',dot=facts.connected?glyph('●','*'):glyph('○','o');
 return {key:'connection',forms:[[[tone,dot],[null,facts.connected?' 연결됨':' 재연결 중'+glyph('…','~')]],[[tone,dot]]]};
}

/**
 * The information line under the input: how long the conversation has been open · model and effort (the value in use, nothing
 * about raising it) · git branch with changed (*N), untracked (?N) files and commits ahead/behind (↑N ↓N) · work folder · permission
 * mode · connection. A narrow terminal gives up the folder first, then the session's age, then the branch.
 */
export function infoLine(facts:ComposerFacts,width:number,paint:Paint):string{
 return fit([sessionPiece(facts),modelPiece(facts),sandboxPiece(facts),gitPiece(facts),folderPiece(facts),modePiece(facts),connectionPiece(facts)],
  [['folder',1],['folder',2],['session',1],['connection',1],['sandbox',1],['git',1],['mode',1],['git',2],['model',1],['git',3],['model',2]],width,paint);
}

export interface ComposerFeedDeps {
 /** Control's answer for a conversation (null: no conversation yet); null when this Control has no such route. */
 fetch:(sessionId:string|null)=>Promise<CliComposerStatus|null>;
 /** Something the two lines show has changed. */
 onChange:()=>void;
 now?:(()=>number)|undefined;
 /** How often to read while idle (5 s), and how long after a key the owner still counts as typing (1.5 s). */
 intervalMs?:number|undefined;typingMs?:number|undefined;
}
/**
 * Keeps `status` current without getting in the way of typing: a read every `intervalMs` unless a key was pressed in the last
 * `typingMs`, and a forced one when a turn ends or the conversation changes. A failed read keeps the last answer (three in a row
 * drop it); nothing is ever reported as an error. onChange fires only when the answer differs, so the terminal's line diff rewrites
 * just the rows that changed.
 */
export class ComposerFeed {
 status:CliComposerStatus|null=null;
 private session:string|null=null;private key='';
 private timer:NodeJS.Timeout|undefined;
 private busy=false;private again=false;private failures=0;
 private lastReadAt=Number.NEGATIVE_INFINITY;private lastKeyAt=Number.NEGATIVE_INFINITY;private pausedUntil=0;private minute=-1;
 constructor(private readonly deps:ComposerFeedDeps){}
 private now(){return this.deps.now?.()??Date.now();}
 private get intervalMs(){return this.deps.intervalMs??5000;}
 /** A key was pressed: reads wait until the owner pauses. */
 typed(){this.lastKeyAt=this.now();}
 get typing(){return this.now()-this.lastKeyAt<(this.deps.typingMs??1500);}
 start(){
  if(this.timer)return;
  this.timer=setInterval(()=>this.poll(),1000);this.timer.unref?.();
  void this.refresh(true);
 }
 stop(){if(this.timer)clearInterval(this.timer);this.timer=undefined;}
 /** The conversation shown: its facts replace the previous conversation's (the providers stay until the new answer arrives). */
 setSession(sessionId:string|null){
  if(sessionId===this.session)return;
  this.session=sessionId;
  if(this.status){const {providers}=this.status;this.status={generatedAt:this.status.generatedAt,...providers?{providers}:{}};this.key='';}
  void this.refresh(true);
 }
 /** One tick of the timer: redraws when the minute changes (the spans move on), reads when a read is due and nothing is typed. */
 poll():Promise<void>{
  const now=this.now(),minute=Math.floor(now/60_000);
  if(minute!==this.minute){const first=this.minute<0;this.minute=minute;if(!first)this.deps.onChange();}
  if(now<this.pausedUntil||now-this.lastReadAt<this.intervalMs)return Promise.resolve();
  return this.refresh();
 }
 /** Reads now. `force`: also while typing (a turn ended, the mode or the model changed, another conversation was opened). */
 async refresh(force=false):Promise<void>{
  if(this.busy){this.again||=force;return;}
  if(!force&&this.typing)return;
  this.busy=true;this.lastReadAt=this.now();
  const session=this.session;
  try{
   const value=await this.deps.fetch(session);
   if(session!==this.session)return;
   this.failures=0;
   // A Control without the route: nothing to show from it; ask again in a minute (it may have been updated).
   if(value===null)this.pausedUntil=this.now()+60_000;
   this.apply(value);
  }catch(error){
   if(session!==this.session)return;
   if((error as {status?:unknown}|null)?.status===404){this.pausedUntil=this.now()+60_000;this.apply(null);}
   else if(++this.failures>=3)this.apply(null);
  }finally{
   this.busy=false;
   if(this.again){this.again=false;void this.refresh(true);}
  }
 }
 private apply(value:CliComposerStatus|null){
  const key=value?JSON.stringify({...value,generatedAt:''}):'';
  if(key===this.key&&(value===null)===(this.status===null))return;
  this.key=key;this.status=value;this.deps.onChange();
 }
}
