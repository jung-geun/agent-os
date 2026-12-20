import {AppError} from '@agent-os/contracts';

type Store={get(key:string):Promise<string|undefined>;set(key:string,value:string):Promise<void>};
const key='impl.diskScan',file='impl-disk-scan';
export const readDiskScanImpl=async(store:Store)=>(await store.get(file))==='rust'?'rust' as const:'ts' as const;
export function diskScanSetting(store:Store){
 const parse=(input:unknown)=>{if(input!=='ts'&&input!=='rust')throw new AppError('invalid_input','ts 또는 rust여야 합니다.',422);return input;};
 return {key,group:'디스크 탐색기',who:'owner' as const,ownerClientOnly:true,description:'다음 새 스캔에 사용할 구현. Rust 바이너리가 없거나 실패하면 TS를 사용합니다.',values:'ts | rust (기본 ts)',
  read:()=>readDiskScanImpl(store),parse,write:(value:unknown)=>store.set(file,parse(value))};
}
