import {AppError} from '@agent-os/contracts';
import {diskScanUnavailable,type DiskScanFailure} from './disk-scan-native.ts';

type Reader={get(key:string):Promise<string|undefined>};
type Store=Reader&{set(key:string,value:string):Promise<void>};
const key='impl.diskScan',file='impl-disk-scan';
// Keep the same on-disk values: the outgoing generation still understands both.
export const readDiskScanImpl=async(store:Reader)=>(await store.get(file))==='ts'?'ts' as const:'rust' as const;
const failures:Record<DiskScanFailure,string>={missing:'실행 파일 없음','not-executable':'실행 권한 또는 형식 오류',launch:'프로세스 시작 실패',crashed:'비정상 종료',timeout:'응답 시간 초과',malformed:'스캔 응답이 잘못되었거나 불완전함'};
export class DiskScanDiagnostics{
 private lastFailure:DiskScanFailure|null=null;
 private warned=false;
 constructor(private readonly warn?:(message:string)=>void){}
 fallback=(reason:DiskScanFailure)=>{
  this.lastFailure=reason;
  if(!this.warned){this.warned=true;this.warn?.('Rust 디스크 스캐너 → TS: '+failures[reason]);}
 };
 success=()=>{this.lastFailure=null;};
 async status(store:Reader,binary?:string){
  const configured=await readDiskScanImpl(store);
  const reason=configured==='rust'?diskScanUnavailable(binary)??this.lastFailure:null;
  return {configured,warning:reason!==null,summary:configured==='ts'?'TS 사용 (저장한 설정)':reason?'Rust → TS: '+failures[reason]:'Rust 사용 가능'};
 }
}
export function diskScanSetting(store:Store,diagnostics=new DiskScanDiagnostics()){
 const parse=(input:unknown)=>{if(input!=='ts'&&input!=='rust')throw new AppError('invalid_input','ts 또는 rust여야 합니다.',422);return input;};
 return {key,group:'디스크 탐색기',who:'owner' as const,ownerClientOnly:true,description:'다음 새 스캔에 사용할 구현. Rust가 실패하면 해당 스캔만 TS를 사용합니다.',values:'ts | rust (기본 rust)',
  defaultValue:()=> 'rust',read:()=>readDiskScanImpl(store),detail:async()=>(await diagnostics.status(store)).summary,parse,write:(value:unknown)=>store.set(file,parse(value))};
}
