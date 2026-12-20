import {diffStatusLabel,type RepoDiffFile} from './agent-chat-repos-model.ts';

const letters:Record<string,string>={added:'A',modified:'M',deleted:'D',renamed:'R',untracked:'??',changed:'·'};
/** The repository browser and session panel use the same file rows. The session view folds directories independently. */
export function ChangeFiles({files,current,onPick,grouped=false}:{files:RepoDiffFile[];current:string|undefined;onPick:(path:string)=>void;grouped?:boolean}){
 const list=(rows:RepoDiffFile[])=><ul className="chat-changes-files" aria-label="바뀐 파일">{rows.map(file=><li key={file.path}>
  <button type="button" aria-current={file.path===current||undefined} title={file.path+' · '+diffStatusLabel(file.status)} onClick={()=>onPick(file.path)}>
   <span className="chat-changes-file" data-status={file.status}>{grouped&&<b className="chat-file-letter">{letters[file.status]??'·'}</b>}{grouped?file.path.split('/').pop():file.path}</span>
   <span className="chat-changes-stat">{file.binary?<em>바이너리</em>:<>{!grouped&&['added','untracked','deleted'].includes(file.status)&&<em>{diffStatusLabel(file.status).replace(/\(.*\)$/,'')}</em>}{file.added!==null&&<span className="chat-changes-add">+{file.added}</span>}{file.removed!==null&&<span className="chat-changes-del">−{file.removed}</span>}</>}</span>
  </button>
 </li>)}</ul>;
 if(!grouped)return list(files);
 const groups=new Map<string,RepoDiffFile[]>();
 for(const file of files){const dir=file.path.slice(0,file.path.lastIndexOf('/')+1);if(!groups.has(dir))groups.set(dir,[]);groups.get(dir)!.push(file);}
 return <>{[...groups].map(([dir,rows])=>dir?<details className="chat-file-folder" key={dir} open><summary>{dir} <small>{rows.length}</small></summary>{list(rows)}</details>:<div key="/">{list(rows)}</div>)}</>;
}
