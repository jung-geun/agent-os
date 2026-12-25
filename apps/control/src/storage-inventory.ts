import {execFile} from 'node:child_process';
import {lstat,realpath} from 'node:fs/promises';
import {join,relative,sep} from 'node:path';
import type {StorageUsage} from '@agent-os/contracts/storage-clean';

const day=86_400_000;
export const defaultBudgetBytes=(volume:number)=>Math.floor(Math.min(volume/10,25*1024**3));
const policies:Record<string,string>={
 s:'대화 종료 후 임시 보존 기간이 지난 미사용 폴더를 정리',
 deps:'공유 패키지 저장소 · 패키지 관리자가 관리',
 worktrees:'완료된 작업의 의존성·빌드와 안전한 Git 워크트리를 정리',
 'native-workspace':'대화·프로젝트 작업물 보호 · 오래된 도구 출력만 정리',
 'native-agent':'대화, 작업·첨부 및 음성 상태 · 각각의 보존 정책',
 releases:'현재·롤백·실행 중인 버전 보호, 나머지는 릴리스 정리',
 update:'업데이트 상태와 잠금 보호',
 'update/cache':'최신 다운로드와 진행 중인 설치를 제외하고 정리',
 browser:'브라우저 프로필 보호',
 'browser/tmp':'임시 보존 기간이 지난 미사용 파일을 정리',
 artifacts:'소유자 산출물 · 자동 삭제 안 함',
 library:'소유자 라이브러리·볼트 · 자동 삭제 안 함',
 private:'비공개 설정과 상태 · 자동 삭제 안 함',
 'storage-clean':'정리 설정·이력 · 최근 이력과 복원 대상 유지',
};
const selectedChildren=['browser/tmp','update/cache'];

/** Read-only physical-block upper bound, one device, hard links counted once. Timeout/partial results never become a budget signal. */
export async function measureStorageHome(home:string,now:number,signal?:AbortSignal):Promise<StorageUsage>{
 home=await realpath(home);
 const text=await new Promise<string>((done,fail)=>execFile('/usr/bin/nice',['-n','12','du','-P','-x','-k','-d','2',home],{
  timeout:180_000,maxBuffer:2*1024*1024,signal,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},
 },(error,out)=>error?fail(error):done(out)));
 const sizes=new Map<string,number>();
 for(const line of text.replace(/\n$/,'').split('\n')){
  const match=/^(\d+)\t(\/.*)$/.exec(line);if(!match)throw new Error('Unexpected du output');
  const rel=relative(home,match[2]!);
  if(rel==='..'||rel.startsWith('..'+sep)||sizes.has(rel))throw new Error('Unexpected du path');
  sizes.set(rel,Number(match[1])*1024);
 }
 const used=sizes.get('');if(used===undefined||!Number.isSafeInteger(used))throw new Error('Missing storage total');
 const areas:StorageUsage['areas']=[];
 for(const [name,total] of sizes){
  if(!name||name.includes(sep)&&!selectedChildren.includes(name))continue;
  const info=await lstat(join(home,name)).catch(()=>null);
  if(!info?.isDirectory()||await realpath(join(home,name)).catch(()=>null)!==join(home,name))continue;
  const children=selectedChildren.filter(child=>child.startsWith(name+sep));
  const bytes=Math.max(0,total-children.reduce((sum,child)=>sum+(sizes.get(child)??0),0));
  areas.push({name,bytes,ageDays:Math.max(0,Math.floor((now-info.mtimeMs)/day)),policy:policies[name]??'소유 서비스에서 보존 · 이 정리기는 삭제 안 함'});
 }
 const other=used-areas.reduce((sum,area)=>sum+area.bytes,0);
 if(other>0)areas.push({name:'홈의 기타 파일',bytes:other,ageDays:null,policy:'개별 서비스·소유자가 관리 · 자동 삭제 안 함'});
 return {at:now,used,areas:areas.sort((a,b)=>b.bytes-a.bytes)};
}
