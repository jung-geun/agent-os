import {HostOperationMode} from '@agent-os/contracts/host-approvals';
import {rowInvalid,type SettingRow} from './settings-rows-common.ts';

/*
 * macOS 호스트 작업 사전 승인 정책 (host-approval-policy.ts, 웹 `PUT /api/host/approval-policy`) as the row `host.approvalPolicy`:
 * manual (매번 승인) | security (보안 관련만 승인) | automatic (15분 범위 승인 허용). Widening it removes a human check, so it is the
 * console owner's alone and needs confirm:true; tightening needs nothing. Changing the mode revokes the open automatic scopes (the service).
 */
export interface HostPolicySource{get():Promise<{mode:string;revision:number}>;set(mode:HostOperationMode,revision:number):Promise<unknown>}
const rank:Record<HostOperationMode,number>={manual:0,security:1,automatic:2};
export function hostPolicySettingRows(source:HostPolicySource):SettingRow[]{
 return [{
  key:'host.approvalPolicy',group:'호스트',
  description:'이 Mac의 호스트 작업(브리지·셸 등)에 대한 사전 승인 정책. manual은 매번 승인, security는 보안 관련 작업만 승인, automatic은 승인한 범위를 15분간 다시 묻지 않습니다. 바로 적용.',
  values:HostOperationMode.options.join(' | '),who:'owner' as const,
  read:async()=>(await source.get()).mode,
  parse:(input:unknown)=>{const parsed=HostOperationMode.safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw rowInvalid(HostOperationMode.options.join(', ')+' 중 하나여야 합니다.');return parsed.data;},
  risk:(value:unknown,_actor:unknown,current:unknown)=>rank[value as HostOperationMode]>(rank[current as HostOperationMode]??0)?'호스트 작업의 사람 승인이 줄어듭니다('+String(current)+' → '+String(value)+'). 에이전트가 이 Mac에서 승인 없이 할 수 있는 일이 늘어납니다.':null,
  write:async(value:unknown)=>{await source.set(value as HostOperationMode,(await source.get()).revision);},
 }];
}
