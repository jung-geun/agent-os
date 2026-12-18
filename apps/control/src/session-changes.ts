import {lstat,readFile} from 'node:fs/promises';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import type {Database} from '@agent-os/db';
import {collectDiff,repoTop,type ReviewFile} from './review-diff.ts';
import {unifiedDiff} from './source-dev.ts';
import {execNote} from './native-branch.ts';

/*
 * The changes panel of a conversation (web "변경 사항", `/diff`): the files its agents changed with write_file/edit_file, each as a
 * unified diff from the checkpoint taken before the first change (native-branch.ts) to what the file holds now, and beside it the
 * git diff of the repository (working tree against HEAD, untracked files included). Read only; bounded per file and in total.
 */

export const changesLimits={fileBytes:1024*1024,fileDiffBytes:64*1024,totalBytes:512*1024,files:200,events:2000} as const;
export type ChangeStatus='added'|'modified'|'deleted'|'unchanged'|'unknown'|'skipped';
export interface ChangedFileDiff{path:string;display:string;status:ChangeStatus;added:number;removed:number;diff:string;truncated:boolean;note?:string;runs:number}
export interface SessionChanges{
 agent:{files:ChangedFileDiff[];note:string;truncated:boolean};
 git:{repo:string|null;label:string;files:ReviewFile[];added:number;removed:number;patch:string;truncated:boolean;error?:string};
}
const skipNotes:Record<string,string>={outside:'작업 폴더 밖이라 이전 내용을 저장하지 않았습니다',limit:'체크포인트 상한을 넘어 이전 내용을 저장하지 않았습니다',not_file:'일반 파일이 아닙니다',too_big:'파일이 커서 이전 내용을 저장하지 않았습니다',binary:'바이너리 파일입니다',error:'이전 내용을 저장하지 못했습니다'};
const parse=(raw:unknown):Record<string,unknown>=>{if(typeof raw==='string'){try{return JSON.parse(raw) as Record<string,unknown>;}catch{return {};}}return (raw??{}) as Record<string,unknown>;};

/** Every file the conversation's agents changed, with its diff; `root` is the work folder, `repo` the repository for the git part. */
export async function sessionChanges(db:Database,sessionId:string,options:{root:string;repo?:string|undefined}):Promise<SessionChanges>{
 const root=options.root;
 const display=(path:string)=>path.startsWith(root+sep)?relative(root,path):path;
 // Checkpoints of runs still on the conversation's visible branch (a rewound run's changes are not this branch's).
 const rows=await db.sql`SELECT c.path,c.state,c.skip_reason,c.before_hash,c.before_content,c.run_id FROM native_checkpoints c JOIN native_runs r ON r.id=c.run_id WHERE c.session_id=${sessionId} AND r.rewound_at IS NULL ORDER BY c.created_at,c.rowid`;
 const byPath=new Map<string,{before:string|null;tracked:boolean;skip:string|null;runs:Set<string>}>();
 for(const row of rows){
  const path=String(row.path),known=byPath.get(path);
  if(known){known.runs.add(String(row.run_id));if(!known.tracked&&row.state==='tracked'){known.tracked=true;known.before=row.before_hash===null?null:String(row.before_content??'');known.skip=null;}continue;}
  byPath.set(path,{before:row.state==='tracked'&&row.before_hash!==null?String(row.before_content??''):null,tracked:row.state==='tracked',skip:row.state==='skipped'?String(row.skip_reason??'error'):null,runs:new Set([String(row.run_id)])});
 }
 // Files sub-agents changed outside the checkpoints (a worktree, another folder): listed without an earlier version.
 const events=await db.sql`SELECT e.payload FROM native_events e JOIN native_sessions s ON s.id=e.session_id WHERE (s.parent_session_id=${sessionId} OR s.id=${sessionId}) AND e.type='tool.start' ORDER BY e.seq DESC LIMIT ${changesLimits.events}`;
 const extra=new Set<string>();
 for(const row of events){
  const payload=parse(row.payload),input=parse(payload.input);
  if(payload.name!=='write_file'&&payload.name!=='edit_file'||typeof input.path!=='string'||!input.path.trim())continue;
  const path=isAbsolute(input.path)?resolve(input.path):resolve(root,input.path);
  if(!byPath.has(path))extra.add(path);
 }
 const files:ChangedFileDiff[]=[];let budget:number=changesLimits.totalBytes,cutList=false;
 const all=[...byPath.entries(),...[...extra].map(path=>[path,null] as const)];
 if(all.length>changesLimits.files)cutList=true;
 for(const [path,entry] of all.slice(0,changesLimits.files)){
  const base={path,display:display(path),runs:entry?.runs.size??0};
  if(!entry){files.push({...base,status:'unknown',added:0,removed:0,diff:'',truncated:false,note:'하위 에이전트 등이 바꾼 파일: 이전 내용 기록이 없습니다 (아래 git diff 참고)'});continue;}
  let now:string|null=null,note:string|undefined;
  try{
   const info=await lstat(path);
   if(!info.isFile())note='일반 파일이 아닙니다';
   else if(info.size>changesLimits.fileBytes)note='파일이 커서('+Math.round(info.size/1024)+'KB) diff를 만들지 않았습니다';
   else{const data=await readFile(path);if(data.includes(0))note='바이너리 파일입니다';else now=data.toString('utf8');}
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')note='읽지 못했습니다';}
  if(!entry.tracked){files.push({...base,status:'skipped',added:0,removed:0,diff:'',truncated:false,note:skipNotes[entry.skip??'error']??skipNotes.error});continue;}
  if(note){files.push({...base,status:'modified',added:0,removed:0,diff:'',truncated:false,note});continue;}
  const missing=now===null;
  if(missing&&entry.before===null){files.push({...base,status:'unchanged',added:0,removed:0,diff:'',truncated:false,note:'만들었다가 지금은 없습니다'});continue;}
  const status:ChangeStatus=entry.before===null?'added':missing?'deleted':entry.before===now?'unchanged':'modified';
  if(status==='unchanged'){files.push({...base,status,added:0,removed:0,diff:'',truncated:false});continue;}
  const cap=Math.max(0,Math.min(changesLimits.fileDiffBytes,budget));
  const diff=unifiedDiff(entry.before??'',now??'',base.display,cap);
  budget-=diff.text.length;
  files.push({...base,status,added:diff.added,removed:diff.removed,diff:diff.text,truncated:diff.truncated,...cap===0?{note:'전체 diff 상한을 넘어 내용은 생략했습니다'}:{}});
 }
 // The git part: the repository asked for, else the work folder's, else that of the first changed file.
 let repo=options.repo?await repoTop(options.repo):await repoTop(root);
 for(const file of files){if(repo)break;repo=await repoTop(dirname(file.path)).catch(()=>null);}
 let git:SessionChanges['git']={repo:null,label:'',files:[],added:0,removed:0,patch:'',truncated:false,error:'git 저장소가 아닙니다'};
 if(repo){
  const collected=await collectDiff({kind:'worktree',words:[],paths:[],cross:false,focus:''},repo).catch((error:unknown)=>({ok:false as const,text:error instanceof Error?error.message:String(error)}));
  git=collected.ok?{repo:collected.diff.repo,label:collected.diff.label,files:collected.diff.files,added:collected.diff.added,removed:collected.diff.removed,patch:collected.diff.patch,truncated:collected.diff.truncated}:{...git,repo,error:collected.text};
 }
 return {agent:{files,note:execNote,truncated:cutList},git};
}

/** `/diff`: the same as text (no patches): what the agents changed and the repository's diff stat. */
export function changesText(changes:SessionChanges):string{
 const label:Record<ChangeStatus,string>={added:'새 파일',modified:'수정',deleted:'삭제',unchanged:'변화 없음',unknown:'기록 없음',skipped:'기록 안 됨'};
 const lines=['**이 대화에서 에이전트가 바꾼 파일** ('+changes.agent.files.length+'개)'];
 for(const file of changes.agent.files.slice(0,30))lines.push('- `'+file.display+'` · '+label[file.status]+(file.added||file.removed?' (+'+file.added+' −'+file.removed+')':'')+(file.note?' · '+file.note:''));
 if(changes.agent.files.length>30)lines.push('- … 외 '+(changes.agent.files.length-30)+'개');
 if(!changes.agent.files.length)lines.push('- (없음)');
 lines.push('','**git** '+(changes.git.repo?'`'+changes.git.repo+'` · '+changes.git.label:'')+(changes.git.error?' — '+changes.git.error:' · 파일 '+changes.git.files.length+'개 (+'+changes.git.added+' −'+changes.git.removed+')'));
 for(const file of changes.git.files.slice(0,30))lines.push('- `'+file.path+'`'+(file.binary?' (바이너리)':' (+'+file.added+' −'+file.removed+')'));
 lines.push('','※ '+changes.agent.note,'웹에서는 세션 정보 → 변경 사항 → **diff 보기**로 내용을 봅니다. 검토는 `/review`.');
 return lines.join('\n');
}
