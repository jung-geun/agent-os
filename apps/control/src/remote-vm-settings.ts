import {AppError,type Principal} from '@agent-os/contracts';
import {RemoteVmAgentManage,RemoteVmAgentManagePatch,remoteVmProviderLabels,type RemoteVmAgentManageView,type RemoteVmProvider} from '@agent-os/contracts/remote-vm';

/*
 * "에이전트 VM 관리" (agentManage) of each cloud account as agentos_settings rows: `remoteVm.<account id>.agentManage`. A Discord (Telegram,
 * Slack) manager can ask the agent to switch it on or off and change its limits, the same change the web console's account card makes
 * (RemoteVmService.setAgentManage, audited as remote_vm.agent_manage_changed and in the settings audit with who asked).
 * Switching it on, or loosening a limit while it is on, lets the agent create billed cloud resources: that needs confirm:true, which the
 * agent sends only after asking the requester with ask_user (agentos-settings.ts `risk`). Switching off or tightening needs nothing.
 */

export interface RemoteVmSettingsSource {
 agentManageAccounts():Promise<{id:string;label:string;provider:RemoteVmProvider;agentManage:RemoteVmAgentManageView;agentCreated:number}[]>;
 setAgentManage(owner:Principal,id:string,value:unknown):Promise<unknown>;
}
const invalid=(message:string)=>new AppError('invalid_input',message,422);
/** Settings changes run under this principal; the settings audit records the person who asked. */
const settingsPrincipal:Principal={id:'agentos-settings',kind:'owner',delegated:true,permissions:[],prefixes:[]};
const normalize=(value:RemoteVmAgentManageView):RemoteVmAgentManageView=>({enabled:value.enabled,maxVms:value.maxVms,allowedSizes:[...new Set(value.allowedSizes)],autoDeleteHours:value.autoDeleteHours??null,allowFloatingIp:value.allowFloatingIp});
const asJson=(input:unknown)=>{if(typeof input==='string'&&/^\s*[[{]/.test(input)){try{return JSON.parse(input) as unknown;}catch{throw invalid('JSON 값을 읽지 못했습니다.');}}return input;};
const words=(input:unknown)=>typeof input==='string'?input.trim().toLowerCase():input;

/** Why a change gives the agent more room to spend money (needs confirm), or null. */
export function agentManageRisk(next:RemoteVmAgentManageView,current:RemoteVmAgentManageView,label:string):string|null{
 if(!next.enabled)return null;
 const looser:string[]=[];
 if(!current.enabled)looser.push('켜기');
 else{
  if(next.maxVms>current.maxVms)looser.push('최대 VM '+current.maxVms+' → '+next.maxVms+'대');
  if(current.allowedSizes.length&&(!next.allowedSizes.length||next.allowedSizes.some(size=>!current.allowedSizes.includes(size))))looser.push('허용 크기 확대');
  if(next.allowFloatingIp&&!current.allowFloatingIp)looser.push('플로팅 IP 허용');
  if(current.autoDeleteHours!==null&&(next.autoDeleteHours===null||next.autoDeleteHours>current.autoDeleteHours))looser.push('자동 삭제 '+(next.autoDeleteHours===null?'끄기':current.autoDeleteHours+' → '+next.autoDeleteHours+'시간'));
 }
 if(!looser.length)return null;
 return '클라우드 계정 "'+label+'"에서 에이전트가 VM을 만들고 지울 수 있는 범위가 넓어집니다('+looser.join(', ')+'). 지금 값: 최대 '+next.maxVms+'대, 크기 '+(next.allowedSizes.length?next.allowedSizes.join(', '):'전부')+', 자동 삭제 '+(next.autoDeleteHours?next.autoDeleteHours+'시간 뒤':'없음')+'. 클라우드 VM은 만드는 순간부터 크기·디스크·공인 IP·트래픽에 따라 과금됩니다.';
}

/** One row per cloud account. `value` is a patch ({"enabled":true,"maxVms":2,…}), merged onto the current value; true/false is {"enabled":…}. */
export async function remoteVmSettingRows(source:RemoteVmSettingsSource){
 let accounts:Awaited<ReturnType<RemoteVmSettingsSource['agentManageAccounts']>>;
 try{accounts=await source.agentManageAccounts();}catch{return [];}
 return accounts.map(account=>{
  const current=async()=>normalize((await source.agentManageAccounts()).find(item=>item.id===account.id)?.agentManage??account.agentManage);
  return {
   key:'remoteVm.'+account.id+'.agentManage',group:'원격 VM',
   description:'클라우드 계정 "'+account.label+'" ('+remoteVmProviderLabels[account.provider]+')의 에이전트 VM 관리: 켜면 에이전트가 remote_vm 도구로 이 계정에 VM을 만들고(이름 agent-…) 연결하고 지울 수 있습니다. 지금 에이전트 VM '+account.agentCreated+'대. 켜기나 한도 완화는 과금 위험이라 confirm:true가 필요합니다.',
   values:'바꿀 항목만 담은 객체 {"enabled":true|false,"maxVms":1~20,"allowedSizes":["크기 id",…] (빈 배열 = 전부),"autoDeleteHours":1~720|null,"allowFloatingIp":true|false} 또는 true/false (켜기/끄기)',
   who:'manager' as const,
   read:current,
   parse:async(input:unknown)=>{
    const raw=asJson(input),word=words(raw);
    const patch=typeof raw==='boolean'?{enabled:raw}:word==='true'||word==='on'||word==='켜기'?{enabled:true}:word==='false'||word==='off'||word==='끄기'?{enabled:false}:raw;
    const parsed=RemoteVmAgentManagePatch.safeParse(patch);
    if(!parsed.success)throw invalid('에이전트 VM 관리 값이 올바르지 않습니다: '+parsed.error.issues.map(issue=>(issue.path.join('.')||'값')+': '+issue.message).join('; '));
    const merged=RemoteVmAgentManage.safeParse({...await current(),...parsed.data});
    if(!merged.success)throw invalid('에이전트 VM 관리 값이 올바르지 않습니다.');
    return normalize({enabled:merged.data.enabled,maxVms:merged.data.maxVms,allowedSizes:merged.data.allowedSizes??[],autoDeleteHours:merged.data.autoDeleteHours??null,allowFloatingIp:merged.data.allowFloatingIp??true});
   },
   risk:(value:unknown,_actor:unknown,old:unknown)=>agentManageRisk(value as RemoteVmAgentManageView,old as RemoteVmAgentManageView,account.label),
   write:async(value:unknown)=>{await source.setAgentManage(settingsPrincipal,account.id,value);},
  };
 });
}
