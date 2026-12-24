import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {UpdateProgressFile,updatePlan,updateStageText,type UpdateActivity,type UpdateFinishState,type UpdateMode,type UpdateProgressView,type UpdateStage,type UpdateStageName,type UpdateStageState,type UpdateTrigger} from '@agent-os/contracts/update-progress';
import {redactSecretPatterns} from './secret-patterns.ts';
import {readDatabase,readUpdateStateFile} from './update-service.ts';

/*
 * Progress of `agentos update` (contracts/update-progress.ts): the recorder that writes <home>/update/progress.json and the view the
 * update screen, `agentos update status` and the TUI read.
 *
 *  - The recorder is told by the updater (scripts/agentos-cli/update.ts) and, for the download of update.auto=apply that happens in
 *    Control before the updater starts, by the update watcher (package-update.ts). It never throws and nothing reads it to decide
 *    anything: a full disk costs the progress display, not the update.
 *  - The view joins that file with what every version leaves behind — the update lock, operation.json, state.json `last` and the
 *    generations in the database — so an updater that writes no progress (an older release's) still shows as running and finished.
 *  - What leaves through the view carries no paths and no credentials (publicUpdateText).
 */

const progressPath=(home:string)=>join(home,'update','progress.json');
/** A writer is taken for gone when the file was not refreshed for this long and its process does not hold the update lock. */
export const progressStaleMs=30_000;
const heartbeatMs=5_000,downloadWriteMs=400;
/** Results older than this are history (state.json, the install record), not news. */
const recentMs=24*3_600_000;
/** `agentos update check` holds the update lock too, for a moment: a lock alone counts as an update only after this. */
const lockGraceMs=5_000;
/** Handed to the updater that update.auto=apply starts, so it goes on with the record of the download. */
export const progressIdVariable='AGENTOS_UPDATE_PROGRESS_ID';

export async function readProgressFile(home:string):Promise<UpdateProgressFile|null>{
 try{return UpdateProgressFile.parse(JSON.parse(await readFile(progressPath(home),'utf8')));}catch{return null;}
}

export interface ProgressStart {kind:'apply'|'rollback';trigger:UpdateTrigger;from:string|null;to:string|null;
 /** Go on with this record (its stages, its start) when it still is the one in the file. */
 adopt?:string|null|undefined}
export interface ProgressOptions {now?:()=>number;
 /** Told about every stage that starts and every change of the download (the CLI prints them). */
 onChange?:(file:UpdateProgressFile,change:'stage'|'download')=>void}

export class UpdateProgressRecorder {
 #file:UpdateProgressFile;#writing:Promise<void>=Promise.resolve();#beat:NodeJS.Timeout|undefined;#downloadWritten=0;#closed=false;
 private constructor(private readonly home:string,file:UpdateProgressFile,private readonly options:ProgressOptions){this.#file=file;}
 static async begin(home:string,start:ProgressStart,options:ProgressOptions={}):Promise<UpdateProgressRecorder>{
  const at=new Date((options.now??Date.now)()).toISOString(),previous=start.adopt?await readProgressFile(home):null;
  const file:UpdateProgressFile=previous&&previous.id===start.adopt&&previous.state==='running'?{...previous,pid:process.pid,updatedAt:at}
   :{format:1,id:randomUUID(),pid:process.pid,kind:start.kind,trigger:start.trigger,from:start.from,to:start.to,mode:null,state:'running',
    stages:updatePlan(null).map(name=>({name,state:'pending' as const,startedAt:null,endedAt:null})),download:null,waiting:false,restarted:null,reason:null,startedAt:at,updatedAt:at,finishedAt:null};
  const recorder=new UpdateProgressRecorder(home,file,options);
  recorder.#beat=setInterval(()=>{void recorder.#save();},heartbeatMs);recorder.#beat.unref();
  await recorder.#save();
  return recorder;
 }
 get id(){return this.#file.id;}
 get file():Readonly<UpdateProgressFile>{return this.#file;}
 get finished(){return this.#file.state!=='running';}
 /** Wait for the pending write before the service operation that this stage describes. */
 flush():Promise<void>{return this.#writing;}
 #now(){return (this.options.now??Date.now)();}
 #tell(change:'stage'|'download'){try{this.options.onChange?.(this.#file,change);}catch{/* who watches does not stop the update */}}
 #stamp(){return new Date(this.#now()).toISOString();}
 /** Writes the newest content, one write at a time, and never fails the update. */
 #save():Promise<void>{
  if(this.#closed)return this.#writing;
  this.#writing=this.#writing.then(async()=>{
   if(this.#closed)return;
   try{
    this.#file={...this.#file,updatedAt:this.#stamp()};
    await mkdir(join(this.home,'update'),{recursive:true,mode:0o700});
    const path=progressPath(this.home),temporary=path+'.'+process.pid+'.tmp';
    await writeFile(temporary,JSON.stringify(this.#file)+'\n',{mode:0o600});await rename(temporary,path);
   }catch{/* shown nowhere, but the update goes on */}
  });
  return this.#writing;
 }
 #stages(change:(stage:UpdateStage)=>UpdateStage){this.#file={...this.#file,stages:this.#file.stages.map(change)};}

 /** The version it goes to, once it is known. */
 target(to:string,from:string|null=this.#file.from){this.#file={...this.#file,to,from};void this.#save();}
 /** How it will switch: the stages after the preparation follow from it (and begin anew when the supervisor refused the first way). */
 plan(mode:UpdateMode|null){
  const prepared=updatePlan(null),known=this.#file.stages.filter(stage=>(prepared as readonly string[]).includes(stage.name));
  this.#file={...this.#file,mode,stages:[...known,...updatePlan(mode).slice(prepared.length).map(name=>({name,state:'pending' as const,startedAt:null,endedAt:null}))]};
  void this.#save();
 }
 /** `name` begins: what ran is done, what was passed over counts as skipped. Beginning the running stage again changes nothing. */
 stage(name:UpdateStageName){
  const at=this.#stamp(),index=this.#file.stages.findIndex(stage=>stage.name===name);
  if(this.finished||this.#file.stages[index]?.state==='active')return;
  if(index<0)this.#file={...this.#file,stages:[...this.#file.stages,{name,state:'pending',startedAt:null,endedAt:null}]};
  const place=index<0?this.#file.stages.length-1:index;
  this.#file={...this.#file,waiting:false,stages:this.#file.stages.map((stage,index)=>index===place?{...stage,state:'active',startedAt:at,endedAt:null}
   :stage.state==='active'?{...stage,state:'done',endedAt:at}:stage.state==='pending'&&index<place?{...stage,state:'skipped'}:stage)};
  void this.#save();this.#tell('stage');
 }
 /** Up to `name`, through every stage in between (seen from outside, some of them may have been too short to notice). Never back. */
 advance(name:UpdateStageName){
  const names=this.#file.stages.map(stage=>stage.name),place=names.indexOf(name),active=this.#file.stages.findIndex(stage=>stage.state==='active');
  if(place<=active)return;
  for(const between of names.slice(active+1,place+1))this.stage(between as UpdateStageName);
 }
 skip(name:UpdateStageName){this.#stages(stage=>stage.name===name&&stage.state!=='done'?{...stage,state:'skipped',endedAt:null}:stage);void this.#save();}
 /** Bytes so far; written a few times a second at most, whatever the size of the chunks. */
 download(received:number,total:number|null){
  this.#file={...this.#file,download:{received,total:total&&received<=total?total:null}};
  this.#tell('download');
  const now=this.#now();
  if(now-this.#downloadWritten>=downloadWriteMs||total!==null&&received>=total){this.#downloadWritten=now;void this.#save();}
 }
 waiting(waiting:boolean){this.#file={...this.#file,waiting};void this.#save();}
 /** The running stage failed; the next one (the way back) begins. */
 #settle(state:Extract<UpdateStageState,'done'|'failed'>){const at=this.#stamp();this.#stages(stage=>stage.state==='active'?{...stage,state,endedAt:at}:stage);}
 fail(){this.#settle('failed');void this.#save();}
 /** The end. `draining`: the older generation still finishes its runs, which the view follows from the database. `recovered`: the way back worked. */
 async finish(state:UpdateFinishState,reason:string|null=null,extra:{draining?:boolean;restarted?:boolean;recovered?:boolean}={}):Promise<void>{
  if(this.finished)return;
  const back=state==='rolled_back'&&extra.recovered&&this.#file.stages.some(stage=>stage.name==='rollback'&&stage.state==='active');
  this.#settle(state==='succeeded'||state==='deferred'||back?'done':'failed');
  const at=this.#stamp();
  this.#stages(stage=>stage.state!=='pending'?stage:state==='succeeded'&&stage.name==='drain'&&extra.draining?{...stage,state:'active',startedAt:at}:state==='succeeded'?{...stage,state:'skipped'}:stage);
  this.#file={...this.#file,state,waiting:false,reason:reason?.slice(0,2000)??null,restarted:state==='succeeded'?extra.restarted??true:null,finishedAt:at};
  await this.close();
 }
 /** Nothing was to be done after all (up to date, not confirmed): no trace. */
 async discard():Promise<void>{await this.close();await rm(progressPath(this.home),{force:true}).catch(()=>undefined);}
 /** Another process goes on with the record from here: written once more, then left alone (unless starting it fails). */
 async handOver():Promise<void>{if(this.#beat)clearInterval(this.#beat);await this.#save();}
 /** Nothing more is written. */
 async close():Promise<void>{if(this.#beat)clearInterval(this.#beat);await this.#save();this.#closed=true;}
}

// ---- what may leave this machine's files ----
/** Error text without this machine's paths, URL queries or credentials; the owner sees it in a browser, possibly far away. */
export function publicUpdateText(text:string,home:string):string{
 let out=redactSecretPatterns(text).text;
 for(const [path,name] of [[home,'<홈>'],[homedir(),'~']] as const)if(path.length>1)out=out.split(path.replace(/\/+$/,'')).join(name);
 return out.replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"')]*/g,'$1')
  // Absolute paths under the folders of a Mac or a Linux machine; an API path such as /health/ready stays.
  .replace(/(?<![\w.:/<>~-])\/(?:Users|home|private|var|tmp|opt|usr|etc|root|srv|run|mnt|Library|Applications|Volumes|System)\/(?:Application Support|[^\s'"():;,])+/g,'<경로>');
}

// ---- the view ----
const pidAlive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
interface GenerationRow {version:string;state:string;alive:boolean;runs:number;drainStartedAt:string|null;endedAt:string|null}
const generationRows=(home:string,now:number)=>readDatabase(home,db=>{
 const rows=db.prepare(`SELECT g.version,g.state,g.heartbeat_at,g.drain_started_at,g.ended_at,
  (SELECT count(*) FROM native_runs r WHERE r.owner_generation=g.id AND r.state IN ('queued','running')) AS runs
  FROM control_generations g WHERE g.drain_started_at IS NOT NULL ORDER BY g.started_at DESC LIMIT 8`).all() as Record<string,unknown>[];
 const text=(value:unknown)=>typeof value==='string'?value:null;
 return rows.map((row):GenerationRow=>({version:String(row.version),state:String(row.state),alive:now-Date.parse(String(row.heartbeat_at))<30_000,runs:Number(row.runs??0),drainStartedAt:text(row.drain_started_at),endedAt:text(row.ended_at)}));
});
const time=(value:string|null|undefined)=>{const at=Date.parse(value??'');return Number.isFinite(at)?at:0;};

/** What the update screen shows now. `running`: the version of the process that answers (null from the CLI). */
export async function updateProgressView(home:string,options:{running?:string|null;now?:()=>number}={}):Promise<UpdateProgressView>{
 const now=(options.now??Date.now)(),dir=join(home,'update');
 const json=(name:string)=>readFile(join(dir,name),'utf8').then(text=>JSON.parse(text) as Record<string,unknown>,()=>null).catch(()=>null);
 const [file,state,operation,check,lockText,lockAt,generations]=await Promise.all([readProgressFile(home),readUpdateStateFile(home),json('operation.json'),json('check.json'),
  readFile(join(dir,'update.lock'),'utf8').catch(()=>''),stat(join(dir,'update.lock')).then(info=>info.mtimeMs,()=>0),generationRows(home,now).catch(()=>null)]);
 const lockPid=Number(lockText),holder=lockPid>0&&pidAlive(lockPid)?lockPid:null;
 const clean=(text:string|null|undefined)=>text?publicUpdateText(text,home).slice(0,1200):null;
 const draining=generations?.find(row=>row.state==='draining'&&row.alive)??null;
 const startedHere=operation&&typeof operation.startedAt==='string'&&typeof operation.version==='string'?{kind:operation.kind==='rollback'?'rollback' as const:'apply' as const,version:operation.version,startedAt:operation.startedAt}:null;
 const last=state.last&&!['up_to_date','checked'].includes(state.last.outcome)?state.last:null;

 const blank={trigger:null,from:state.current,mode:null,detailed:false,stages:[],download:null,waiting:false,restarted:null,reason:null,finishedAt:null};
 let update:UpdateActivity|null=null;
 const live=file?.state==='running'&&(holder===file.pid||now-time(file.updatedAt)<progressStaleMs);
 const newestResult=last&&time(last.at)>time(file?.finishedAt??file?.startedAt)?last:null;
 if(file&&live)update={...file,detailed:true,reason:null};
 else if(holder&&holder!==file?.pid&&now-lockAt>=lockGraceMs){
  // An updater that writes no progress: an older release's, or one started before this version was installed.
  const known=startedHere&&time(startedHere.startedAt)>now-recentMs&&time(last?.at)<time(startedHere.startedAt)?startedHere:null;
  const automatic=!known&&typeof check?.applying==='string'&&time(check.at as string)>time(last?.at)?check.applying:null;
  update={...blank,id:'lock-'+holder+'-'+Math.round(lockAt),kind:known?.kind??'apply',trigger:known?'screen':automatic?'automatic':null,to:known?.version??automatic,state:'running',startedAt:new Date(known?time(known.startedAt):lockAt).toISOString()};
 }else if(startedHere&&now-time(startedHere.startedAt)<progressStaleMs&&time(last?.at)<time(startedHere.startedAt)&&time(file?.startedAt)<time(startedHere.startedAt)){
  // Chosen on the screen a moment ago; `agentos update` has not begun to write.
  update={...blank,id:'start-'+startedHere.startedAt,kind:startedHere.kind,trigger:'screen',to:startedHere.version,state:'running',startedAt:startedHere.startedAt};
 }else if(newestResult&&newestResult.to&&now-time(newestResult.at)<recentMs){
  // The result of an updater without progress, or one whose last write of it was lost.
  const same=file&&time(file.startedAt)<=time(newestResult.at)&&file.state==='running'&&file.to===newestResult.to?file:null;
  const outcome=newestResult.outcome==='rolled_back'?'rolled_back' as const:newestResult.outcome==='succeeded'?'succeeded' as const:'failed' as const;
  update={...blank,...same?{trigger:same.trigger,mode:same.mode,startedAt:same.startedAt}:{startedAt:null},id:same?.id??'result-'+newestResult.at,kind:same?.kind??(startedHere?.version===newestResult.to?startedHere.kind:'apply'),
   from:newestResult.from,to:newestResult.to,state:outcome,reason:clean(newestResult.error),finishedAt:newestResult.at};
 }else if(file&&now-time(file.finishedAt??file.updatedAt)<recentMs){
  update=file.state==='running'?{...file,detailed:true,state:'interrupted',waiting:false,reason:'업데이트 과정이 결과를 남기지 않고 끝났습니다. 터미널에서 agentos update status 로 지금 상태를 확인하세요.',finishedAt:file.updatedAt}
   :{...file,detailed:true,reason:clean(file.reason)};
 }
 // The updater ends when the switch is done; the older generation goes on without it.
 if(update?.state==='succeeded')update={...update,stages:update.stages.map(stage=>{
  if(stage.name!=='drain'||stage.state!=='active'||draining)return stage;
  const ended=generations?.find(row=>row.version===update!.from&&row.endedAt&&time(row.endedAt)>=time(stage.startedAt))?.endedAt??null;
  return {...stage,state:'done',endedAt:ended};
 })};
 if(update?.state==='interrupted')update={...update,stages:update.stages.map(stage=>stage.state==='active'?{...stage,state:'failed'}:stage)};
 const what=update?(update.to??'다른 버전')+(update.kind==='rollback'?'(으)로 되돌리기':' 설치'):'';
 return {format:1,now:new Date(now).toISOString(),running:options.running??null,
  update:update?activity(update):null,
  drain:draining?{version:draining.version,runs:draining.runs,since:draining.drainStartedAt}:null,
  blocked:update?.state==='running'?what+'가 진행 중입니다('+updateStageText(update)+'). 끝난 뒤에 고를 수 있습니다.'
   :draining?'이전 버전 '+draining.version+'이(가) 실행 중이던 작업'+(draining.runs?' '+draining.runs+'개를':'을')+' 마무리하고 있습니다. 끝나면 다시 고를 수 있습니다.':null};
}
/** Only the fields of the view: the file also holds the updater's pid. */
const activity=(value:UpdateActivity):UpdateActivity=>({id:value.id,kind:value.kind,trigger:value.trigger,from:value.from,to:value.to,mode:value.mode,state:value.state,detailed:value.detailed,
 stages:value.stages,download:value.download,waiting:value.waiting,restarted:value.restarted,reason:value.reason,startedAt:value.startedAt,finishedAt:value.finishedAt});

/** The view for the route: every open console asks for it, so answers within a second share one look at the files (until `forget`). */
export function cachedProgressView(home:string,running:()=>Promise<string|null>,now:()=>number=Date.now):(()=>Promise<UpdateProgressView>)&{forget():void}{
 let last:{at:number;view:Promise<UpdateProgressView>}|null=null;
 return Object.assign(()=>{
  if(last&&now()-last.at<1_000)return last.view;
  const view=running().then(version=>updateProgressView(home,{running:version,now}));
  last={at:now(),view};view.catch(()=>{last=null;});
  return view;
 },{forget:()=>{last=null;}});
}
