import type {CliSettingEntry,CliSettings} from '@agent-os/contracts/local-cli';
import {settingValue,logNames,type LogName} from './args.ts';
import {ControlError} from './client.ts';
import {runDoctor,type DoctorCheck,type DoctorReport} from './doctor.ts';
import {applyFix,autoFix,FixRefused,requiredWord} from './doctor-fix.ts';
import {followLog,formatLogLine,logPath,summarizeErrors,tailLines} from './logs.ts';
import {collectStatus,type StatusSnapshot} from './status.ts';
import {clip,pad,textWidth,wrap,type Tone} from './text.ts';
import {section,pointer,ui} from './tui-style.ts';
import type {AppContext,Rendered,Screen} from './tui-app.ts';
import {editKey,layoutEditor,type Editor,type Key} from './tui-input.ts';


/* The TUI's home, doctor, settings and logs screens (the chat screen is tui-chat.ts). */

const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
/** The rows of `lines` that fit `height`, scrolled so row `focus` is visible (offset kept between renders). */
export function viewport(lines:readonly string[],height:number,offset:number,focus?:number):{rows:string[];offset:number}{
 let start=Math.max(0,Math.min(offset,Math.max(0,lines.length-height)));
 if(focus!==undefined&&focus>=0){if(focus<start)start=focus;else if(focus>=start+height)start=focus-height+1;}
 return {rows:lines.slice(start,start+height),offset:start};
}

export class HomeScreen implements Screen {
 readonly id='home' as const;
 status:StatusSnapshot|null=null;
 private loading=false;private selected=0;private offset=0;private timer:NodeJS.Timeout|undefined;private error:string|null=null;
 private readonly actions:{label:string;run:()=>void|Promise<void>}[];
 private recent:{id:string;title:string}[]=[];
 constructor(private readonly ctx:AppContext,private readonly issues:()=>number|null=()=>null){
  this.actions=[
   {label:'점검',run:()=>ctx.go('doctor')},{label:'채팅',run:()=>ctx.go('chat')},{label:'설정',run:()=>ctx.go('settings')},{label:'로그',run:()=>ctx.go('logs')},
   {label:'서비스 시작',run:()=>this.service('start-services')},{label:'다시 시작',run:()=>this.service('restart-services')},{label:'새로고침',run:()=>this.refresh()},
  ];
 }
 enter(){
  void this.refresh();
  if(!this.timer){this.timer=setInterval(()=>{if(this.ctx.current()==='home')void this.refresh();},5000);this.timer.unref();}
 }
 close(){clearInterval(this.timer);}
 async refresh(){
  if(this.loading)return;
  this.loading=true;this.ctx.invalidate();
  try{const client=await this.ctx.client();
   this.status=await collectStatus(this.ctx.home,this.ctx.root,client);
   this.recent=this.status.health.ok?(await client.sessions().catch(()=>({items:[]}))).items.filter(x=>!x.parentSessionId).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).slice(0,3).map(x=>({id:x.id,title:x.title||'제목 없는 대화'})):[];this.error=null;}
  catch(error){this.error=errorText(error);}
  finally{this.loading=false;this.ctx.invalidate();}
 }
 private async service(kind:'start-services'|'restart-services'){
  const word=requiredWord(kind)??undefined;
  const ok=await this.ctx.modal.confirm({title:kind==='start-services'?'서비스 시작':'서비스 다시 시작',
   body:kind==='start-services'?[ui('agent-os up과 같습니다: 감독 프로세스와 gateway·host-bridge·Control을 시작하고 Control이 준비될 때까지 기다립니다 (최대 3분).')]:['agent-os down 후 up을 실행합니다. 진행 중인 격리 작업이 있으면 멈추지 않고 거절합니다.','실행 중인 대화는 끊겼다가 Control이 다시 뜬 뒤 이어서 처리됩니다.'],
   word,action:'시작'});
  if(!ok)return;
  this.ctx.notify(kind==='start-services'?ui('서비스를 시작하는 중… (최대 3분)'):ui('다시 시작하는 중…'),'accent');
  try{const result=await applyFix({kind},{home:this.ctx.home,root:this.ctx.root},{word});this.ctx.notify(ui('✅ ')+result.message,'ok');}
  catch(error){this.ctx.notify((error instanceof FixRefused?ui('⛔ '):ui('❌ '))+errorText(error),'error');}
  await this.refresh();
 }
 private get menu(){return [...this.recent.map(item=>({label:item.title,run:()=>this.ctx.go('chat',{session:item.id})})),...this.actions];}
 render(width:number,height:number):Rendered{
  const paint=this.ctx.paint,s=this.status,o=s?.overview,issues=this.issues();
  const body=[section('서비스 상태',width,paint)];
  const stat=(label:string,value:string,tone:Tone)=>'  '+paint(tone,ui('● '))+pad(label,12)+value;
  if(this.error)body.push(paint('error',this.error));
  if(!s)body.push(ui('  상태를 읽는 중…'));
  else{
   const rows=[stat('Control',s.health.ok?'응답 정상':'응답 없음',s.health.ok?'ok':'error')];
   for(const name of ['supervisor','host-bridge']){const service=s.services.find(v=>v.name===name);rows.push(stat(name,service?.running?'실행 중':'꺼짐',service?.running?'ok':'warn'));}
   const d=o?.discord,ready=o?.models.filter(m=>m.status==='configured').length;
   rows.push(stat('Discord',!o?'확인 못 함':!d?.enabled?'꺼짐':d.state==='ready'?'연결됨':d.state,d?.state==='error'?'error':d?.state==='ready'?'ok':'muted'),
    stat('모델 연결',o?ready+' / '+o.models.length:'확인 못 함',ready?'ok':'warn'),
    stat('업데이트',!o?'확인 못 함':o.upgrade.busy?'진행 중':o.upgrade.package?.last?.outcome??o.upgrade.releases?.latestTag??'기록 없음','info'));
   if(width>=90){for(let i=0;i<3;i++)body.push(pad(rows[i]!,Math.floor(width/2))+rows[i+3]!);}else body.push(...rows);
  }
  body.push('',section('최근 대화',width,paint));
  this.selected=Math.min(this.selected,this.menu.length-1);
  let focus=0;
  this.recent.forEach((item,i)=>{if(i===this.selected)focus=body.length;body.push(pointer(i===this.selected,paint)+clip(item.title,width-4));});
  if(!this.recent.length)body.push(paint('muted','  아직 대화가 없습니다.'));
  body.push('',section('다음 작업',width,paint),paint(issues?'error':'muted',issues?'  점검에 문제 '+issues+ui('건 — 점검에서 고치기 안내 확인'):issues===null?'  점검을 열어 설치 상태를 확인하세요.':'  마지막 점검에 문제가 없습니다.'));
  const actionIndex=this.selected-this.recent.length;
  const menu=this.actions.map((action,i)=>i===actionIndex?paint('selected',ui('›')+action.label):action.label);
  let line='  ';for(const [i,label] of menu.entries()){if(textWidth(line+label)>width){body.push(line);line='  ';}if(i===actionIndex)focus=body.length;line+=label+'   ';}body.push(line);
  const view=viewport(body,height,this.offset,focus);this.offset=view.offset;return {lines:view.rows};
 }
 key(key:Key){
  if(key.name==='left'||key.name==='up'){this.selected=Math.max(0,this.selected-1);return true;}
  if(key.name==='right'||key.name==='down'){this.selected=Math.min(this.menu.length-1,this.selected+1);return true;}
  if(key.name==='enter'){void this.menu[this.selected]?.run();return true;}
  if(key.name==='char'&&key.text==='r'){void this.refresh();return true;}
  return false;
 }
 hints(){return ui('↑↓ 작업 선택 · Enter 열기 · r 새로고침 · Tab 화면');}
}

export class DoctorScreen implements Screen {
 readonly id='doctor' as const;
 report:DoctorReport|null=null;
 /** p: only the checks that need attention (warn/error). */
 onlyProblems=false;
 private running=false;private selected=0;private offset=0;
 private collapsed=new Set<string>();
 private get entries(){
  const rows:(string|DoctorCheck)[]=[];let group='';
  for(const check of this.report?.checks??[]){
   if(this.onlyProblems&&check.state!=='error'&&check.state!=='warn')continue;
   if(check.group!==group){group=check.group;rows.push(group);}
   if(!this.collapsed.has(group))rows.push(check);
  }
  return rows;
 }
 constructor(private readonly ctx:AppContext,private readonly badge:(count:number)=>void=()=>{}){}
 enter(){if(!this.report&&!this.running)void this.run();}
 async run(){
  if(this.running)return;
  this.running=true;this.ctx.notify(ui('점검 중…'),'accent');
  try{this.report=await runDoctor({home:this.ctx.home,root:this.ctx.root,client:await this.ctx.client()});this.selected=Math.max(0,Math.min(this.selected,this.entries.length-1));this.badge(this.report.summary.error);this.ctx.notify('');}
  catch(error){this.ctx.notify('점검하지 못했습니다: '+errorText(error),'error');}
  finally{this.running=false;this.ctx.invalidate();}
 }
 private async fix(check:DoctorCheck){
  const fix=check.fix;
  if(!fix){await this.ctx.modal.message({title:check.title,body:[check.detail,'자동 고치기가 없는 항목입니다.']});return;}
  if(fix.kind==='open-log'){this.ctx.go('logs',{name:fix.target??'control'});return;}
  const word=requiredWord(fix.kind)??undefined;
  const ok=await this.ctx.modal.confirm({title:'고치기: '+fix.label,body:[check.title+': '+check.detail,'',fix.explain],word,action:'고치기'});
  if(!ok){this.ctx.notify('고치지 않았습니다.');return;}
  this.ctx.notify('고치는 중: '+fix.label+ui('…'),'accent');
  try{const result=await applyFix(fix,{home:this.ctx.home,root:this.ctx.root},{word});await this.ctx.modal.message({title:'결과',body:[(result.applied?ui('✅ '):'')+result.message]});}
  catch(error){await this.ctx.modal.message({title:error instanceof FixRefused?'하지 않았습니다':'실패',body:[(error instanceof FixRefused?ui('⛔ '):ui('❌ '))+errorText(error)]});}
  await this.run();
 }
 private async fixAllSafe(){
  const safe=this.report?.checks.filter(check=>check.fix?.safe&&!requiredWord(check.fix.kind))??[];
  if(!safe.length){this.ctx.notify('자동으로 고칠 안전한 문제가 없습니다.');return;}
  const ok=await this.ctx.modal.confirm({title:'안전한 고치기 모두 실행',body:safe.map(check=>'- '+check.fix!.label+' ('+check.title+'): '+check.fix!.explain),action:'모두 실행'});
  if(!ok)return;
  this.ctx.notify(ui('고치는 중…'),'accent');
  try{
   const outcome=await autoFix({home:this.ctx.home,root:this.ctx.root,client:await this.ctx.client()});
   this.report=outcome.after;this.badge(this.report.summary.error);
   await this.ctx.modal.message({title:'결과',body:[...outcome.results.map(result=>ui('✅ ')+result.message),...outcome.refused.map(item=>ui('⛔ ')+item.message),'','남은 문제 '+outcome.after.summary.error+'건']});
  }catch(error){this.ctx.notify(ui('❌ ')+errorText(error),'error');}
 }
 render(width:number,height:number):Rendered{
  if(!this.report)return {lines:[this.running?ui('점검 중… (몇 초 걸립니다)'):'r 을 눌러 점검하세요.']};
  const paint=this.ctx.paint,entries=this.entries,lines:string[]=[];
  const marks={ok:'+',warn:'!',error:'x',info:'i'},words={ok:'정상',warn:'주의',error:'문제',info:'참고'};
  const summary=(Object.keys(marks) as (keyof typeof marks)[]).map(k=>paint(k,marks[k]+' '+words[k]+' '+this.report!.summary[k])).join('   ');
  const nameWidth=Math.min(32,Math.floor(width/3)),prefix=7+nameWidth;
  let focus=0;
  entries.forEach((entry,index)=>{
   const active=index===this.selected,lead=pointer(active,paint);if(active)focus=lines.length;
   if(typeof entry==='string'){lines.push(lead+section((this.collapsed.has(entry)?ui('▸ '):ui('▾ '))+entry,width-2,paint));return;}
   const label=pad(clip(entry.title,nameWidth),nameWidth),detail=wrap(entry.detail,Math.max(4,width-prefix));
   lines.push(lead+paint(entry.state,marks[entry.state])+'  '+(active?paint('bold',label):label)+'  '+detail[0]);
   for(const row of detail.slice(1))lines.push(' '.repeat(prefix)+paint('muted',row));
  });
  if(!lines.length)lines.push('  주의하거나 고칠 문제가 없습니다.');
  const view=viewport(lines,height-2,this.offset,focus);this.offset=view.offset;
  return {lines:[summary,section(this.onlyProblems?'주의와 문제':'전체 항목',width,paint),...view.rows]};
 }
 key(key:Key){
  const entries=this.entries;
  if(['up','down','pageup','pagedown'].includes(key.name)){const step=key.name.startsWith('page')?8:1;this.selected=Math.max(0,Math.min(entries.length-1,this.selected+(['up','pageup'].includes(key.name)?-step:step)));return true;}
  if(key.name==='char'&&(key.text==='p'||key.text==='f')){this.onlyProblems=!this.onlyProblems;this.selected=0;this.offset=0;return true;}
  if(key.name==='enter'){const entry=entries[this.selected];if(typeof entry==='string'){if(this.collapsed.has(entry))this.collapsed.delete(entry);else this.collapsed.add(entry);}else if(entry)void this.fix(entry);return true;}
  if(key.name==='char'&&key.text==='r'){void this.run();return true;}
  if(key.name==='char'&&key.text==='a'){void this.fixAllSafe();return true;}
  return false;
 }
 hints(){return ui('↑↓ 이동 · Enter 접기/안내 · f 문제만 · r 점검 · a 고치기');}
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
