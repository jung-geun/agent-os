import {useEffect,useMemo,useRef,useState} from 'react';
import {projectImportExclusionWords,projectImportProblemWords,projectImportQuota,type ProjectImportOptions,type ProjectImportResult} from '@agent-os/contracts/project-import';
import {formatBytes} from './fs-explorer-shared.tsx';
import {messageOf} from './agent-chat-settings.tsx';
import {PickedFileChanged,ProjectFolderUpload,UploadCancelled,UploadConflict,findPrivateKeys,pickedFolder,previewImport,uploadLost,type PickedFolder,type UploadProgress} from './project-import.ts';
import './folder-tools.css';

const files=(count:number)=>'파일 '+count.toLocaleString('ko-KR')+'개';

/** "폴더 올리기": the browser's own folder dialog. Nothing is sent by picking. */
export function PickFolderButton({onPicked,onEmpty,disabled=false}:{onPicked:(folder:PickedFolder)=>void;onEmpty:()=>void;disabled?:boolean}){
 const input=useRef<HTMLInputElement>(null);
 return <><button type="button" disabled={disabled} onClick={()=>input.current?.click()}>폴더 올리기</button>
  <input ref={input} type="file" multiple hidden aria-label="올릴 폴더" {...{webkitdirectory:''}} onChange={event=>{
   const folder=pickedFolder(event.target.files??[]);
   event.target.value='';
   if(folder)onPicked(folder);else onEmpty();
  }}/></>;
}

type Step={at:'review'}|{at:'running';progress:UploadProgress|null;cancelling?:boolean}|{at:'conflict';message:string}|{at:'failed';message:string;again:'resume'|'restart'|null};
const phaseWords={starting:'준비하는 중…',sending:'올리는 중…',finishing:'마무리하는 중…'} as const;

/**
 * What a picked folder would send, then its upload: progress, cancel, the choice when files are already there, and going on after a
 * lost connection. Leaving the screen cancels an unfinished upload.
 */
export function FolderUpload({picked,name,projectId,action,onBusy,onDone,onBack}:{picked:PickedFolder;/** Of the new folder. */name:string;projectId?:string;action:string;
 onBusy:(busy:boolean)=>void;onDone:(result:ProjectImportResult)=>void;/** Another folder, or none; a text says what was given up. */onBack:(notice?:string)=>void}){
 const [options,setOptions]=useState<ProjectImportOptions>({includeDependencies:false,includeBuild:false}),[keys,setKeys]=useState<ReadonlySet<File>|null>(null);
 const [dropRefused,setDropRefused]=useState(false),[step,setStep]=useState<Step>({at:'review'}),upload=useRef<ProjectFolderUpload|null>(null);
 // Private keys under innocent names are found here, before anything is sent; the server looks again at every file.
 useEffect(()=>{
  let stopped=false;
  const all=previewImport(picked,{includeDependencies:false,includeBuild:false}).send;
  void findPrivateKeys(all,()=>stopped).then(found=>{if(!stopped)setKeys(found);});
  return ()=>{stopped=true;};
 },[picked]);
 useEffect(()=>()=>{void upload.current?.cancel().catch(()=>undefined);upload.current=null;},[]);
 const preview=useMemo(()=>previewImport(picked,options,keys??new Set()),[picked,options,keys]);
 const has=(reason:'dependency'|'build')=>preview.leftOut.some(group=>group.reason===reason);
 const left=preview.leftOut.reduce((sum,group)=>sum+group.files,0);

 async function run(choice?:'skip'|'overwrite',fresh=false){
  const current=!fresh&&upload.current||new ProjectFolderUpload(preview,name,{projectId,onProgress:progress=>setStep(before=>before.at==='running'?{...before,progress}:before)});
  upload.current=current;
  setStep({at:'running',progress:null});onBusy(true);
  try{const result=await current.go(choice);upload.current=null;onBusy(false);onDone(result);}
  catch(error){
   if(error instanceof UploadCancelled)return;
   onBusy(false);
   if(error instanceof UploadConflict)setStep({at:'conflict',message:error.message});
   else setStep({at:'failed',message:messageOf(error),again:error instanceof PickedFileChanged?null:uploadLost(error)?'restart':'resume'});
  }
 }
 async function cancel(){
  setStep(before=>before.at==='running'?{...before,cancelling:true}:before);
  try{await upload.current?.cancel();upload.current=null;onBack('올리기를 취소했습니다. 올리던 파일은 지웠습니다.');}
  // It ends by itself on the server when nothing more arrives.
  catch{upload.current=null;onBack('올리기를 멈췄습니다. 올리던 파일은 잠시 뒤 자동으로 지워집니다.');}
  finally{onBusy(false);}
 }

 if(step.at==='running'){
  const progress=step.progress,phase=progress?.phase??'starting';
  return <div className="folder-upload">
   <p role="status">{step.cancelling?'취소하는 중…':progress?.retrying?'연결이 끊겨 다시 시도하는 중…':phaseWords[phase]}</p>
   <progress aria-label="올린 양" max={Math.max(1,preview.bytes)} value={phase==='finishing'?Math.max(1,preview.bytes):progress?.bytes??0}/>
   <p className="session-dialog-note">{files(progress?.files??0)+' / '+preview.send.length.toLocaleString('ko-KR')+'개 · '+formatBytes(progress?.bytes??0)+' / '+formatBytes(preview.bytes)}</p>
   <div className="session-dialog-actions"><button type="button" disabled={step.cancelling||phase==='finishing'} onClick={()=>void cancel()}>취소</button></div>
  </div>;
 }
 if(step.at==='conflict')return <div className="folder-upload">
  <p role="alert">{step.message}</p>
  <p className="session-dialog-note">같은 파일을 어떻게 할까요? 바꾸면 이전 내용은 남지 않습니다.</p>
  <div className="session-dialog-actions"><button type="button" onClick={()=>void cancel()}>취소</button><button type="button" onClick={()=>void run('overwrite')}>새 파일로 바꾸기</button><button type="button" onClick={()=>void run('skip')}>기존 파일 두기</button></div>
 </div>;
 if(step.at==='failed')return <div className="folder-upload">
  <p className="session-menu-error" role="alert">{step.message}</p>
  <div className="session-dialog-actions"><button type="button" onClick={()=>void cancel()}>취소</button>
   {step.again&&<button type="button" onClick={()=>void run(undefined,step.again==='restart')}>{step.again==='restart'?'처음부터 다시 올리기':'이어서 올리기'}</button>}</div>
 </div>;
 return <div className="folder-upload">
  <p><strong>{picked.name||'고른 폴더'}</strong> · {files(preview.send.length)} · {formatBytes(preview.bytes)}</p>
  {left>0&&<details><summary>빼고 올리는 {files(left)}</summary><ul>{preview.leftOut.map(group=><li key={group.reason}>{projectImportExclusionWords[group.reason]} {group.files.toLocaleString('ko-KR')}개
   <small>{group.roots.slice(0,5).join(', ')}{group.roots.length>5?' 외 '+(group.roots.length-5)+'곳':''}</small></li>)}</ul></details>}
  {(has('dependency')||options.includeDependencies)&&<label className="folder-check"><input type="checkbox" checked={options.includeDependencies} onChange={event=>setOptions({...options,includeDependencies:event.target.checked})}/>설치된 의존성도 올리기</label>}
  {(has('build')||options.includeBuild)&&<label className="folder-check"><input type="checkbox" checked={options.includeBuild} onChange={event=>setOptions({...options,includeBuild:event.target.checked})}/>빌드 결과도 올리기</label>}
  {preview.refused.length>0&&<><p className="session-menu-error">올릴 수 없는 {files(preview.refused.length)}: {preview.refused[0]!.path} ({projectImportProblemWords[preview.refused[0]!.problem]})</p>
   <label className="folder-check"><input type="checkbox" checked={dropRefused} onChange={event=>setDropRefused(event.target.checked)}/>이 파일은 빼고 올리기</label></>}
  {preview.over&&<p className="session-menu-error" role="alert">한 번에 {files(projectImportQuota.maxFiles)}, {formatBytes(projectImportQuota.maxTotalBytes)}까지 올릴 수 있습니다.</p>}
  {!preview.send.length&&<p className="session-menu-error" role="alert">올릴 파일이 없습니다.</p>}
  <div className="session-dialog-actions"><button type="button" onClick={()=>onBack()}>다른 폴더</button>
   <button type="button" disabled={!keys||!name||!preview.send.length||preview.over||preview.refused.length>0&&!dropRefused} onClick={()=>void run()}>{keys?action:'확인 중…'}</button></div>
 </div>;
}
