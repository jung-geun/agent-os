import type {CliModelTierChange,CliModelTiers,CliTierModel} from '@agent-os/contracts/cli-models';
import type {AppContext,Rendered,Screen} from './tui-app.ts';
import type {Key} from './tui-input.ts';
import {clip,graphemes,pad} from './text.ts';
import {ui} from './tui-style.ts';

const columns=['주 모델','대체 모델','시작 effort'];
const levels=['low','medium','high'] as const;
const step=(n:number,delta:number,size:number)=>(n+delta+size)%size;
const choice=({connectionId,model}:CliTierModel)=>({connectionId,model});
const label=(model:CliTierModel|null)=>model?model.model:'없음';
interface Picker {query:string;index:number;field:number}

export class ModelsScreen implements Screen {
 readonly id='models' as const;
 private data:CliModelTiers|null=null;
 private row=0;
 private column=0;
 private fallback=0;
 private picker:Picker|null=null;
 private busy=false;
 private result='목록 읽는 중…';
 private readonly refreshProgress=new Map<string,string>();
 constructor(private readonly ctx:AppContext){}
 enter(){this.load();}
 capturesText(){return this.picker!==null;}
 private get tier(){return this.data?.tiers[this.row];}
 private provider(){return this.matches()[this.picker?.index??-1]?.provider??(this.column===1?this.tier?.fallbacks[this.fallback]?.provider:undefined)??this.tier?.main?.provider??this.data?.providers[this.row]?.key;}
 private matches(){
  const query=this.picker?.query.trim().toLowerCase().split(/\s+/u).filter(Boolean)??[];
  return this.data?.providers.flatMap(p=>p.models.filter(m=>query.every(word=>(p.name+' '+m.model+' '+(m.name??'')).toLowerCase().includes(word))))??[];
 }
 private changed(){this.ctx.invalidate();}
 private load(){
  if(this.busy)return;
  this.busy=true;this.result='목록 읽는 중…';this.changed();
  void this.ctx.client().then(client=>client.modelTiers()).then(data=>{this.data=data;this.result='모델 목록을 읽었습니다.';},()=>{this.result='모델 목록을 읽지 못했습니다. r로 다시 시도하세요.';}).finally(()=>{this.busy=false;this.changed();});
 }
 private save(change:CliModelTierChange,select=this.fallback){
  if(this.busy||!this.tier)return;
  const tier=this.tier.tier;this.busy=true;this.result='저장 중…';this.changed();
  void this.ctx.client().then(client=>client.setModelTier(tier,change)).then(data=>{
   this.data=data;this.picker=null;this.fallback=Math.min(select,this.tier?.fallbacks.length??0);this.result='저장했습니다.';
  },()=>{this.result='저장하지 못했습니다. 화면의 설정은 변경하지 않았습니다.';}).finally(()=>{this.busy=false;this.changed();});
 }
 private refresh(all:boolean){
  if(!this.data){this.load();return;}
  const keys=this.data.providers.filter(p=>p.refreshable&&(all||p.key===this.provider())).map(p=>p.key);
  if(!keys.length){this.result='갱신할 프로바이더가 없습니다.';return;}
  this.busy=true;this.result='프로바이더 갱신 중…';this.refreshProgress.clear();for(const key of keys)this.refreshProgress.set(key,'대기 중');
  void (async()=>{
   try{
    const client=await this.ctx.client();
    for(const key of keys){
     this.refreshProgress.set(key,'읽는 중…');this.changed();
     try{this.data=await client.refreshProvider(key);const p=this.data.providers.find(p=>p.key===key);this.refreshProgress.set(key,p?.problem??'완료');}
     catch{this.refreshProgress.set(key,'갱신 실패');}
     this.changed();
    }
    this.result='프로바이더 갱신 종료';
   }catch{this.result='Control 연결 실패';for(const key of keys)this.refreshProgress.set(key,'갱신 실패');}
   finally{this.busy=false;this.changed();}
  })();
 }
 key(key:Key):boolean{
  if(key.name==='escape'){if(this.picker)this.picker=null;else this.ctx.go('chat');return true;}
  const picker=this.picker,tier=this.tier;
  if(picker){
   const list=this.matches();
   if(key.name==='up'||key.name==='down'||key.name==='pageup'||key.name==='pagedown')picker.index=Math.max(0,Math.min(list.length-1,picker.index+({up:-1,down:1,pageup:-8,pagedown:8}[key.name])));
   else if(key.name==='backspace'){picker.query=[...graphemes(picker.query)].slice(0,-1).join('');picker.index=0;}
   else if(key.name==='char'||key.name==='paste'){picker.query=(picker.query+(key.text??'').replace(/[\x00-\x1f\x7f]/gu,' ')).slice(0,160);picker.index=0;}
   else if(key.name==='enter'&&tier&&list[picker.index]&&!this.busy){
    const picked=list[picker.index]!;
    if(picked.problem?.startsWith('Antigravity CLI')){this.result=picked.problem;return true;}
    if(picker.field===0){const fallbacks=tier.fallbacks.filter(m=>m.connectionId!==picked.connectionId||m.model!==picked.model);this.save({main:choice(picked),fallbacks:fallbacks.map(choice)});}
    else{const fallbacks=tier.fallbacks.map(choice);if(picker.field-1===fallbacks.length&&fallbacks.length>=11){this.result='대체 모델은 최대 11개입니다.';return true;}fallbacks[picker.field-1]=choice(picked);this.save({fallbacks});}
   }else if(key.name==='ctrl'&&key.letter==='r'){if(!this.busy)this.refresh(false);}
   else if(key.name==='ctrl'||key.name==='unknown')return false;
   return true;
  }
  if(key.name==='char'&&(key.text==='r'||key.text==='R')){if(!this.busy)this.refresh(key.text==='R');return true;}
  if(!this.data||!tier)return false;
  if(key.name==='up'||key.name==='down'){this.row=step(this.row,key.name==='up'?-1:1,this.data.tiers.length);this.fallback=0;return true;}
  if(key.name==='left'||key.name==='right'){this.column=step(this.column,key.name==='left'?-1:1,columns.length);return true;}
  if(key.name==='char'&&key.text==='a'){this.save({main:null});return true;}
  if(key.name==='enter'){
   if(this.column===2)this.save({effort:levels[(levels.indexOf(tier.effort as typeof levels[number])+1)%levels.length]!});
   else this.picker={query:'',index:0,field:this.column===0?0:this.fallback+1};
   return true;
  }
  if(this.column===1){
   const list=tier.fallbacks.map(choice);
   if(key.name==='tab'||key.name==='backtab'){this.fallback=step(this.fallback,key.name==='tab'?1:-1,list.length+1);return true;}
   if(key.name==='delete'||key.name==='backspace'||key.name==='char'&&key.text==='d'){if(this.fallback<list.length){list.splice(this.fallback,1);this.save({fallbacks:list});}return true;}
   if(key.name==='char'&&(key.text==='['||key.text===']')&&this.fallback<list.length){
    const next=this.fallback+(key.text==='['?-1:1);
    if(next>=0&&next<list.length){[list[next],list[this.fallback]]=[list[this.fallback]!,list[next]!];this.save({fallbacks:list},next);}
    return true;
   }
  }
  return false;
 }
 render(width:number,height:number):Rendered{
  const lines=[this.ctx.paint('bold','모델 등급')];
  const push=(text:string,selected=false)=>lines.push(selected?this.ctx.paint('inverse',clip(ui(text),width)):clip(ui(text),width));
  if(this.picker){
   push('검색: '+this.picker.query);push(this.result);
   const list=this.matches(),selected=list[this.picker.index];
   if(selected){push((selected.billing==='api'?'API 키 (유료)':'구독/포함')+' · effort '+(selected.efforts.join(', ')||'정보 없음'));push(selected.problem??'사용 가능');}
   else push('일치하는 모델 없음');
   let provider='',offset=Math.max(0,this.picker.index-Math.floor(Math.max(0,height-lines.length-2)/2));
   for(let i=offset;i<list.length&&lines.length<height;i++){
    const model=list[i]!;
    if(provider!==model.provider){provider=model.provider;push('['+model.providerName+']');}
    if(lines.length<height)push((i===this.picker.index?'› ':'  ')+(model.billing==='api'?'[API] ':'[포함] ')+model.model+(model.problem?' !':''),i===this.picker.index);
   }
  }else{
   const tier=this.tier;
   push(columns.map((col,index)=>index===this.column?'['+col+']':col).join(' · '));
   for(const [i,item] of (this.data?.tiers??[]).entries()){
    const modelWidth=Math.max(8,Math.floor((width-26)*0.52)),fallbackWidth=Math.max(7,width-26-modelWidth);
    const main=(item.auto?'(자동) ':'')+label(item.main),fallbacks=item.fallbacks.map(m=>m.model).join(' → ')||'없음';
    push((i===this.row?'› ':'  ')+item.tier.padEnd(8)+' '+pad(main,modelWidth)+' │ '+pad(fallbacks,fallbackWidth)+' │ '+item.effort+(item.effort!==item.defaultEffort?'*':''),i===this.row);
   }
   push(this.result);
   if(tier){
    push('주: '+label(tier.main)+(tier.main?.problem?' · '+tier.main.problem:''));
    if(this.column===1){
     const room=Math.max(2,Math.min(5,height-lines.length-2)),from=Math.max(0,this.fallback-room+1);
     [...tier.fallbacks.map((model,i)=>`${i+1}. ${label(model)}${model.problem?' !':''}`),'+ 대체 모델 추가'].slice(from,from+room).forEach((s,i)=>push(s,from+i===this.fallback));
    }else push('대체: '+(tier.fallbacks.map(m=>m.model).join(' → ')||'없음')+' · 기본 '+tier.defaultEffort);
   }
   const providers=this.data?.providers??[];
   const visible=this.refreshProgress.size?providers.filter(p=>this.refreshProgress.has(p.key)):providers.filter(p=>p.key===this.provider());
   for(const p of visible.slice(0,Math.max(0,height-lines.length)))push(p.name+' · '+(this.refreshProgress.get(p.key)??p.problem??'목록')+' · '+(p.refreshedAt?.slice(0,16).replace('T',' ')??'갱신 기록 없음'));
  }
  return {lines:lines.slice(0,height)};
 }
 hints(){return ui(this.picker?'검색 · ↑↓ 선택 · Enter 저장 · Ctrl+R 목록 갱신 · Esc':this.column===1?'↑↓ 등급 · ←→ 열 · Tab 대체 · Enter · d 삭제 · [ ] 순서':'↑↓ 등급 · ←→ 열 · Enter · a 자동 · r/R 갱신 · Esc');}
}
