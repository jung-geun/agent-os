import {PrivateStore,type AppConfig} from '../../apps/control/src/config.ts';
import {StorageHistoryEntry,StoragePreview,StorageWorktrees} from '@agent-os/contracts/storage-clean';
import type {CliCommand} from './args.ts';

const size=(bytes:number)=>`${(bytes/1024**3).toFixed(2)} GiB`;
/** The git worktrees per repository: counts, what had to stay and why, and what git alone made. */
export function worktreeLines({limit,repos}:StorageWorktrees):string[]{
 return repos.length?['작업 폴더(git 워크트리) · 저장소마다 '+limit+'개까지 남겨 둠',...repos.flatMap(row=>[
  `${row.repo} · 사용 중 ${row.busy} · 비어 있음 ${row.free} · 남김 ${row.kept.length} · 직접 만든 것 ${row.unmanaged.length}`,
  ...row.kept.map(item=>`  남김 · ${item.path} — ${item.why}${item.files.length?' '+item.files.slice(0,5).join(', ')+(item.files.length>5?' …':''):''}`),
  ...row.unmanaged.map(item=>`  직접 만든 것 · ${item.path}${item.branch?' ('+item.branch+')':''}`),
 ])]:[];
}
export async function cleanCommand(command:Extract<CliCommand,{kind:'clean'}>,config:Pick<AppConfig,'privateDir'|'origin'|'controlPort'>,io:{out:(text:string)=>void}){
 const token=await new PrivateStore(config.privateDir).get('maintenance-token');
 if(!token)throw new Error('로컬 Control이 준비되지 않았습니다. agentos up 뒤 다시 시도하세요.');
 async function post(path:string,body:unknown){
  const response=await fetch(`http://127.0.0.1:${config.controlPort}/api/operator/storage/${path}`,{
   method:'POST',redirect:'error',signal:AbortSignal.timeout(30*60_000),
   headers:{authorization:'Bearer '+token,host:new URL(config.origin).host,'content-type':'application/json'},body:JSON.stringify(body),
  });
  const value=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(value?.error?.message??`Control 응답 ${response.status}`);
  return value;
 }
 // An older Control does not have it.
 const worktrees=await post('worktrees',{}).then(value=>StorageWorktrees.parse(value),()=>null);
 const preview=StoragePreview.parse(await post('preview',command.areas?{areas:command.areas}:{}));
 if(!command.json){
  io.out(`${command.dryRun?'미리보기 · 삭제하지 않음':'정리 대상'} ${preview.items.length}건, 추정 상한 ${size(preview.freeable)} · 현재 여유 ${size(preview.space.free)}`);
  for(const item of [...preview.items,...preview.refused])io.out(`${item.class} · ${item.area} · ${item.class==='C'?'보호':size(item.bytes)} · ${item.label} — ${item.reason}`);
  for(const text of worktrees?worktreeLines(worktrees):[])io.out(text);
  io.out('APFS 복제본·스냅샷 때문에 추정치만큼 실제 여유 공간이 늘지 않을 수 있습니다.');
 }
 const entry=command.dryRun||!preview.items.length?null:StorageHistoryEntry.parse(await post('apply',{previewId:preview.id,ids:preview.items.slice(0,1000).map(item=>item.id)}));
 if(command.json)io.out(JSON.stringify({preview,entry,...worktrees?{worktrees}:{}},null,2));
 else if(entry){
  io.out(`여유 공간 ${size(entry.freeBefore)} → ${size(entry.freeAfter)} (변화 ${size(entry.freed)})${entry.cancelled?' · 취소됨':''}`);
  for(const item of entry.items)io.out(`${item.status} · ${item.label}${item.reason?' — '+item.reason:''}`);
  if(preview.items.length>entry.items.length&&!entry.cancelled)io.out('나머지 항목은 다시 미리보기한 뒤 정리하세요.');
 }
 return entry?.cancelled||entry?.items.some(item=>item.status==='failed'||item.status==='pending')?1:0;
}
