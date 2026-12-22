import type {CliSettingEntry,CliSettings} from '@agent-os/contracts/local-cli';
import {settingValue,logNames,type LogName} from './args.ts';
import {ControlError} from './client.ts';
import {followLog,formatLogLine,logPath,summarizeErrors,tailLines} from './logs.ts';
import {clip,pad,textWidth,wrap} from './text.ts';
import {section,pointer,ui} from './tui-style.ts';
import type {AppContext,Rendered,Screen} from './tui-app.ts';
import {editKey,layoutEditor,type Editor,type Key} from './tui-input.ts';


/* The settings screen of the TUI (/settings) and the log viewer of `agentos logs` (the conversation is tui-agent.ts). */

const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
/** The rows of `lines` that fit `height`, scrolled so row `focus` is visible (offset kept between renders). */
export function viewport(lines:readonly string[],height:number,offset:number,focus?:number):{rows:string[];offset:number}{
 let start=Math.max(0,Math.min(offset,Math.max(0,lines.length-height)));
 if(focus!==undefined&&focus>=0){if(focus<start)start=focus;else if(focus>=start+height)start=focus-height+1;}
 return {rows:lines.slice(start,start+height),offset:start};
}

function settingLabel(item:CliSettingEntry){
 const v=item.value;if(!item.readable)return '읽지 못함';if(v==null)return '지정 안 됨';
 if(typeof v==='boolean')return v?'켜짐':'꺼짐';
 if(typeof v==='object')return (Array.isArray(v)?ui('[…] '):ui('{…} '))+Object.keys(v).length+'개 항목';
 if(item.key==='agent.compactAt'&&typeof v==='number')return Math.round(v*100)+'%';
 if(typeof v==='number')return v.toLocaleString('ko-KR')+(/kb$/i.test(item.key)?' KiB':/mb$/i.test(item.key)?' MiB':/hours$/i.test(item.key)?'시간':/turns$/i.test(item.key)?'턴':/Ms$/i.test(item.key)?' ms':/Seconds$/i.test(item.key)?'초':/Minutes$/i.test(item.key)?'분':/port$/i.test(item.key)?' (포트)':/max|count|limit/i.test(item.key)?'개':'');
 return String(v)||'빈 문자열';
}
// Only treat a complete list of literal alternatives as an enum. Prose, examples and JSON still use the editor.
function choices(item:CliSettingEntry){return typeof item.value==='string'&&/^\s*[\w-]+(?:\s*\|\s*[\w-]+)+\s*$/.test(item.values)?item.values.split('|').map(v=>v.trim()):[];}
export class SettingsScreen implements Screen {
 readonly id='settings' as const;
 data:CliSettings|null=null;
 private problem:string|null=null;private loading=false;private selected=0;private offset=0;
 constructor(private readonly ctx:AppContext){}
 enter(){void this.load();}
 async load(){
  if(this.loading)return;
  this.loading=true;this.ctx.invalidate();
  try{const data=await (await this.ctx.client()).settings();this.data={items:data.items,secrets:data.secrets};this.problem=null;this.selected=Math.min(this.selected,Math.max(0,data.items.length-1));}
  catch(error){this.problem=errorText(error);}
  finally{this.loading=false;this.ctx.invalidate();}
 }
 private query='';private field:'search'|'value'|null=null;private editor:Editor={text:'',cursor:0};private saving=false;
 private get items(){return (this.data?.items??[]).filter(item=>item.key.toLowerCase().includes(this.query.toLowerCase()));}
 capturesText(){return this.field!==null;}
 private start(field:'search'|'value',text:string){this.field=field;this.editor={text,cursor:text.length};}
 private async save(item:CliSettingEntry,value:unknown){
  if(this.saving)return;this.saving=true;
  try{const client=await this.ctx.client();try{this.ctx.notify((await client.setSetting(item.key,value)).message,'ok');}
  catch(error){
   if(error instanceof ControlError&&error.code==='confirmation_required'){
    const ok=await this.ctx.modal.confirm({title:'확인이 필요한 변경',body:[error.message],word:'확인',action:'바꾸기'});
    if(!ok){this.ctx.notify('바꾸지 않았습니다.');return;}
    try{this.ctx.notify((await client.setSetting(item.key,value,{confirm:true})).message,'ok');}
    catch(retry){await this.ctx.modal.message({title:'바꾸지 못했습니다',body:[errorText(retry)]});}
   }else await this.ctx.modal.message({title:'바꾸지 못했습니다',body:[errorText(error)]});
  }
  await this.load();}catch(error){this.ctx.notify(errorText(error),'error');}finally{this.saving=false;this.ctx.invalidate();}
 }
 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint;
  if(this.problem)return {lines:[paint('error','설정을 읽지 못했습니다: '+this.problem),'r 다시 읽기']};
  if(!this.data)return {lines:[ui('설정을 읽는 중…')]};
  const items=this.items,item=items[this.selected],lines:string[]=[];
  let group='',focus=0;
  const keyRoom=Math.min(44,Math.floor(width*.48));
  items.forEach((it,i)=>{
   if(it.group!==group){group=it.group;lines.push(section(group,width,paint));}
   const active=i===this.selected;if(active)focus=lines.length;
   const badge=(it.guarded?' [확인]':'')+(it.who==='owner'?' [소유자]':'');
   lines.push(pointer(active,paint)+(active?paint('bold',pad(it.key,keyRoom)):pad(it.key,keyRoom))+'  '+paint(typeof it.value==='boolean'&&it.value?'ok':'accent',clip(settingLabel(it),width-keyRoom-4-textWidth(badge)))+paint('warn',badge));
  });
  const secrets=this.data.secrets.filter(it=>it.key.toLowerCase().includes(this.query.toLowerCase()));
  if(secrets.length){lines.push(section('비밀 값 / 읽기 전용',width,paint));for(const secret of secrets){const index=items.length+secrets.indexOf(secret);if(index===this.selected)focus=lines.length;lines.push(pointer(index===this.selected,paint)+pad(secret.key,keyRoom)+'  '+secret.state);}}
  if(!lines.length)lines.push('일치하는 키가 없습니다.');
  const lead=this.field==='search'?'/ ':ui('› ');
  const detail=[section(item?item.key:'설정 안내',width,paint),...wrap(item?.description??'비밀 값은 표시하거나 편집하지 않습니다.',width).slice(0,2).map(v=>paint('muted',v))];
  let cursor;
  if(this.field){
   const layout=layoutEditor(this.editor,width-3),room=Math.max(1,Math.min(4,height-7)),from=Math.max(0,layout.cursorRow-room+1);
   detail.push(...layout.rows.slice(from,from+room).map((row,i)=>(i?'  ':lead)+row));
   cursor={col:2+layout.cursorCol,row:height-Math.min(room,layout.rows.length-from)+layout.cursorRow-from};
  }else if(item)detail.push(paint('muted',clip('허용: '+item.values,width)));
  const room=Math.max(1,height-1-detail.length),view=viewport(lines,room,this.offset,focus);this.offset=view.offset;
  const head=paint('muted',clip((this.query?'검색 / '+this.query:'설정 목록')+'   '+(items.length+secrets.length)+'개',width));
  return {lines:[head,...view.rows,...Array<string>(room-view.rows.length).fill(''),...detail],cursor};
 }
 key(key:Key){
  const items=this.items,item=items[this.selected];
  if(this.field){
   if(key.name==='escape'||key.name==='enter'){
    const field=this.field;this.field=null;
    if(field==='value'&&item&&key.name==='enter')void this.save(item,settingValue(this.editor.text));
    if(field==='search'&&key.name==='escape')this.query='';return true;
   }
   this.editor=editKey(this.editor,key)??this.editor;
   if(this.field==='search'){this.query=this.editor.text;this.selected=0;this.offset=0;}
   return true;
  }
  if(key.name==='char'&&key.text==='/'){this.start('search',this.query);return true;}
  const count=items.length+(this.data?.secrets.filter(it=>it.key.toLowerCase().includes(this.query.toLowerCase())).length??0);
  const step=key.name==='up'?-1:key.name==='down'?1:key.name==='pageup'?-8:key.name==='pagedown'?8:0;
  if(step){this.selected=Math.max(0,Math.min(count-1,this.selected+step));return true;}
  if(item?.readable&&!this.saving){
   if(key.name==='char'&&key.text===' '&&typeof item.value==='boolean'){void this.save(item,!item.value);return true;}
   if(key.name==='left'||key.name==='right'){const opts=choices(item);if(opts.length){const i=opts.indexOf(String(item.value));void this.save(item,opts[(i+(key.name==='left'?opts.length-1:1))%opts.length]);}return true;}
   if(key.name==='enter'){this.start('value',typeof item.value==='string'?item.value:JSON.stringify(item.value)??'');return true;}
  }
  if(key.name==='char'&&key.text==='r'){void this.load();return true;}
  return false;
 }
 hints(){return this.field?ui('Enter 적용 · Esc 취소 · Ctrl+U 줄 지우기'):ui('/ 검색 · Space 토글 · ←→ 선택 · Enter 편집 · r 갱신');}
}

export class LogsScreen implements Screen {
 readonly id='logs' as const;
 name:LogName='control';
 raw:string[]=[];
 private level:'전체'|'경고 이상'|'오류'='전체';
 private offset=0;private follow=true;private errors=false;private watcher:AbortController|null=null;
 constructor(private readonly ctx:AppContext){}
 enter(options?:Record<string,unknown>){
  const name=options?.name;
  if(typeof name==='string'&&(logNames as readonly string[]).includes(name))this.name=name as LogName;
  void this.load();
 }
 async load(){
  this.watcher?.abort();
  const watcher=new AbortController();this.watcher=watcher;
  const path=logPath(this.ctx.home,this.name),raw=await tailLines(path,1000).catch(()=>[]);
  if(watcher.signal.aborted)return;
  this.raw=raw;this.offset=0;this.ctx.invalidate();
  void followLog(path,lines=>{if(watcher.signal.aborted)return;this.raw.push(...lines);if(this.raw.length>5000)this.raw.splice(0,this.raw.length-5000);if(!this.follow)this.offset+=lines.filter(line=>this.matches(formatLogLine(line))).length;this.ctx.invalidate();},watcher.signal).catch(()=>undefined);

 }
 close(){this.watcher?.abort();}
 private matches(line:string){const level=/^(?:\d\d:\d\d:\d\d )?(FATAL|ERROR|WARN(?:ING)?)\b/i.exec(line)?.[1];return this.level==='전체'||Boolean(level&&(this.level==='경고 이상'||!/warn/i.test(level)));}
 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint,head=[section(this.name+'  /  '+(this.follow?'따라가는 중':'멈춤'),width,paint),paint('muted','레벨: '+this.level+(this.errors?'   최근 오류 요약':''))];
  if(this.errors){const summary=summarizeErrors(this.raw.slice(-200));return {lines:[...head,'오류 '+summary.errors+'   경고 '+summary.warnings,...summary.kinds.filter(k=>this.level!=='오류'||k.level==='error').slice(0,height-3).map(k=>paint(k.level,clip(k.count+'x  '+k.signature,width)))]};}
  const room=Math.max(1,height-head.length);
  const filtered=this.level==='전체'?this.raw:this.raw.filter(line=>this.matches(formatLogLine(line)));
  this.offset=Math.min(this.offset,Math.max(0,filtered.length-room));
  const end=filtered.length-this.offset;
  const rows=filtered.slice(Math.max(0,end-room),end).map(raw=>{
   const text=clip(formatLogLine(raw),width),parts=/^(?:(\d\d:\d\d:\d\d) )?(FATAL|ERROR|WARN|INFO|DEBUG)\s*(.*)$/i.exec(text);
   if(!parts)return text;
   const [,time,level,msg]=parts,tone=/fatal|error/i.test(level!)?'error':/^warn$/i.test(level!)?'warn':'info';
   return (time?paint('muted',time+' '):'')+paint(tone,level!)+' '+msg;
  });
  return {lines:[...head,...rows.length?rows:[paint('muted','표시할 로그가 없습니다.')]]};
 }
 key(key:Key){
  const page=10;
  if(key.name==='char'&&key.text==='/'){this.level=this.level==='전체'?'경고 이상':this.level==='경고 이상'?'오류':'전체';this.offset=0;return true;}
  if(key.name==='left'||key.name==='right'){const index=logNames.indexOf(this.name),next=(index+(key.name==='left'?logNames.length-1:1))%logNames.length;this.name=logNames[next]!;void this.load();return true;}
  if(key.name==='up'){this.offset++;this.follow=false;return true;}
  if(key.name==='down'){this.offset=Math.max(0,this.offset-1);if(!this.offset)this.follow=true;return true;}
  if(key.name==='pageup'){this.offset+=page;this.follow=false;return true;}
  if(key.name==='pagedown'){this.offset=Math.max(0,this.offset-page);if(!this.offset)this.follow=true;return true;}
  if(key.name==='end'){this.offset=0;this.follow=true;return true;}
  if(key.name==='char'&&key.text==='e'){this.errors=!this.errors;return true;}
  if(key.name==='char'&&key.text==='f'){this.follow=!this.follow;if(this.follow)this.offset=0;return true;}
  return false;
 }
 hints(){return ui('←→ 로그 · / 레벨 · f 따라가기 · ↑↓ 스크롤 · e 요약');}
}
