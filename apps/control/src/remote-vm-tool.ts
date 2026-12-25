import {cloudResourceTool} from './cloud-resource-tool.ts';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {RemoteVmToolInput,type RemoteVmAgentConnectResult,type RemoteVmView} from '@agent-os/contracts/remote-vm';
import {requesterLabel,wasManager,type NativeRunContext} from './native-requester.ts';
import type {RemoteVmAgentActor,RemoteVmAgentContext,RemoteVmService} from './remote-vm.ts';

/*
 * The agent's remote_vm tool.
 *  - list / status / options: read (every run, sub-agents included).
 *  - start / stop: main runs only, VMs AgentOS created or connected.
 *  - create / connect / delete: main runs only, only in accounts where the owner switched "에이전트 VM 관리" (agentManage) on, and only
 *    for a run the owner (web console) or a channel manager asked for with no one else's message steered into it (same rule as
 *    activity-tool.ts / agentos-settings). delete only touches VMs the agent created (remote-vm.ts checks the local record).
 * Wiring (main.ts): installRemoteVm(nativeAgent,remoteVms) after installAgentOSSettings (which replaces runTools), instead of the older
 * extraMainTools line; without a run context (that older wiring) create/connect/delete are refused.
 */

export const remoteVmDescription='The owner\'s cloud VMs (AWS EC2, Google Compute Engine, OpenStack). Read: list {account?} (state, IPs, size, creator; [에이전트] = you), status {vm}, options {account?} (images, sizes, networks, default SSH CIDR, your limits). start/stop {vm}: VMs AgentOS created or connected. '
 +'Main agent only, when the owner or a channel manager asked in this conversation: create {name (tests: tarsus-), environment? (default test), removalAt?, image, size, diskGb?, network?, sshCidr? (default this host\'s IP/32), userData?, floatingIp?, reason}; then AgentOS registers it as an SSH host (connected / needs_confirmation: a person confirms the host key on a card / booting: retry with connect). attach_floating_ip / detach_floating_ip {vm, release?}; ssh_access {vm, cidr, mode add|replace} (never 0.0.0.0/0 or wider than /8); delete {vm}: only VMs you created. '
 +'These need 에이전트 VM 관리 on for the account (setting remoteVm.<account id>.agentManage); if it is off, ask the owner, and switch it on only when a manager explicitly asked (confirm:true after warning about cost). Respect the owner\'s limits and delete VMs you no longer need. Commands on a VM go through its SSH alias and need the owner\'s approval.';

const line=(vm:RemoteVmView)=>vm.id+'  '+vm.name+'  '+vm.state+(vm.rawState&&vm.rawState.toLowerCase()!==vm.state?' ('+vm.rawState+')':'')+'  '+(vm.publicIp??'-')+' / '+(vm.privateIp??'-')+'  '+vm.size+'  '+vm.location
 +(vm.createdBy==='agent'?'  [에이전트]':vm.managed?'  [AgentOS가 만듦]':'')+(vm.autoDeleteAt?'  자동 삭제 '+vm.autoDeleteAt:'')+(vm.connected?'  ssh:'+vm.connected.alias:'');
const text=(value:string)=>({content:[{type:'text' as const,text:value}],details:null});
const refused=(message:string)=>new AppError('forbidden',message,403);
const need=(value:string|undefined,name:string,hint:string)=>{if(!value)throw new AppError('invalid_input',name+'을(를) 주세요. '+hint,422);return value;};

export function connectionText(result:RemoteVmAgentConnectResult|{state:'failed';reason:string}){
 if(result.state==='connected')return result.already?'SSH 호스트로 이미 등록되어 있습니다: 별칭 '+result.host.alias:'SSH 호스트로 등록했습니다: 별칭 '+result.host.alias+' ('+result.user+'@'+result.address+', 호스트 키 '+result.host.fingerprint+', 콘솔 출력으로 확인해 고정). SSH 도구에서 이 별칭을 쓰세요 (명령마다 소유자 승인 필요).';
 if(result.state==='needs_confirmation')return '호스트 키 지문 확인이 필요합니다: '+result.reason+' 서버가 제시한 지문: '+result.keys.map(key=>key.type+' '+key.fingerprint).join(', ')+'. 지문을 직접 고정할 수 없습니다. 소유자나 Discord 관리자에게 Discord 확인 카드(또는 웹 콘솔 설정 → 원격 VM → 연결)에서 지문을 확인해 달라고 하세요. 확인되면 SSH 호스트로 등록되고, 그 전에 콘솔 출력에 키가 나타나면 connect로 다시 시도해도 됩니다.';
 if(result.state==='booting')return '아직 부팅 중입니다: '+result.reason;
 return '연결 시도 실패: '+result.reason;
}

/** The tool for one run (run undefined: the older wiring without run context; create/connect/floating IP/ssh_access/delete are refused). */
export function remoteVmTool(service:RemoteVmService,actor:RemoteVmAgentActor={kind:'main',id:'native-main'},run?:NativeRunContext):AgentTool{
 /** Main run asked by a manager, untainted: the context create/connect/delete run under. */
 const authorized=(what:string):RemoteVmAgentContext=>{
  if(!run)throw refused('이 도구 연결에는 실행 정보가 없어 VM '+what+'을(를) 할 수 없습니다 (installRemoteVm으로 연결해야 함). 소유자에게 웹 콘솔에서 해 달라고 하세요.');
  if(run.role!=='main')throw refused('VM '+what+'은(는) 메인 에이전트만 할 수 있습니다. 하위 에이전트는 list/status/options만 씁니다.');
  const {requester,taintedBy}=run.authority();
  if(!wasManager(requester))throw refused('VM '+what+'은(는) 소유자나 관리자가 요청한 실행에서만 할 수 있습니다 (요청자: '+requesterLabel(requester)+').');
  if(taintedBy!==undefined)throw refused('이 실행에 다른 사람('+requesterLabel(taintedBy)+')의 메시지가 들어와 VM '+what+'을(를) 하지 않습니다.');
  return {actor,sessionId:run.sessionId,runId:run.runId,requester:requesterLabel(requester)};
 };
 return {
  name:'remote_vm',label:'remote_vm',description:remoteVmDescription,executionMode:'sequential',replay:'never',
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(RemoteVmToolInput,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();
   const input=RemoteVmToolInput.parse(args);
   if(input.action==='list'){
    const accounts=await service.agentList(input.account);
    if(!accounts.length)return text('연결된 클라우드 계정이 없습니다. 소유자가 웹 콘솔(설정 → 원격 VM)에서 계정을 추가해야 합니다.');
    return text(accounts.map(item=>'# '+item.account+' ('+item.provider+')\n'+(item.error?'오류: '+item.error:item.vms!.length?item.vms!.map(line).join('\n'):'(VM 없음)')).join('\n\n'));
   }
   if(input.action==='options'){
    const result=await service.agentOptions(input.account),manage=result.agentManage;
    const head='# '+result.account+' ('+result.provider+')\n에이전트 VM 관리: '+(manage.enabled?'켜짐':'꺼짐')+' · 에이전트 VM '+result.agentCreated+'/'+manage.maxVms+'대 · AgentOS 전체 '+result.created+'/'+result.maxCreated+'대'
     +' · 허용 크기: '+(manage.allowedSizes.length?manage.allowedSizes.join(', '):'전부')+' · 자동 삭제: '+(manage.autoDeleteHours?manage.autoDeleteHours+'시간 뒤':'없음');
    if(!result.enabled)return text(head+'\n이 계정에서는 VM을 만들거나 지울 수 없습니다. 필요하면 소유자나 Discord 관리자에게 켜 달라고 요청하세요 (관리자가 요청한 실행이면 agentos_settings remoteVm.<계정 id>.agentManage, 켜기는 ask_user로 확인 후 confirm:true; 웹 콘솔 설정 → 원격 VM → 계정 카드에서도 됩니다).');
    return text([head,
     '기본 SSH 허용 CIDR: '+(result.defaultSshCidrs.length?result.defaultSshCidrs.join(', '):'(확인 못 함: create에 sshCidr를 직접 주세요)')+(result.sshNote?'\n'+result.sshNote:'')+'\n플로팅 IP 연결: '+(manage.allowFloatingIp?'허용 (create의 floatingIp:true 또는 attach_floating_ip)':'꺼짐 (소유자·관리자가 agentManage의 allowFloatingIp를 켜야 함)'),
     '기본 디스크: '+result.defaultDiskGb+'GB · '+result.loginUserNote,
     '## 이미지 (image)',...result.images.map(item=>item.id+'  '+item.name+'  '+item.description+'  로그인 '+item.defaultUser),
     '## 크기 (size)',...result.sizes.map(item=>item.id+'  '+item.description),
     ...result.networks.length?['## 네트워크 (network)',...result.networks.map(item=>item.id+'  '+item.name)]:[],
     '## 참고',...result.notes.map(note=>'- '+note)].join('\n'));
   }
   if(input.action==='create'){
    const ctx=authorized('만들기');
    const result=await service.agentCreate(ctx,{account:input.account,environment:input.environment,removalAt:input.removalAt,name:need(input.name,'name','예: agent-build-1'),image:need(input.image,'image','options로 볼 수 있습니다'),size:need(input.size,'size','options로 볼 수 있습니다'),
     reason:need(input.reason,'reason','누가 무엇 때문에 요청했는지 적으세요'),diskGb:input.diskGb,network:input.network,sshCidr:input.sshCidr,userData:input.userData,floatingIp:input.floatingIp,floatingNetwork:input.floatingNetwork});
    return text(result.account+' ('+result.provider+')에 VM을 만들었습니다.\n'+line(result.vm)+'\n원장: '+JSON.stringify(result.tracked)+'\n에이전트 VM '+result.agentCreated+'/'+result.maxVms+'대'+(result.autoDeleteHours?' · '+result.autoDeleteHours+'시간 뒤 자동 삭제':'')+'\nSSH 허용 CIDR: '+result.sshCidrs.join(', ')+(result.sshNote?'\n'+result.sshNote:'')+(result.floatingNote?'\n'+result.floatingNote:'')+'\n'+connectionText(result.connection)+'\n다 쓰면 delete로 지우세요.');
   }
   const vm=need(input.vm,'vm(ID 또는 이름)','action "list"로 볼 수 있습니다.');
   if(input.action==='status'){const result=await service.agentStatus(input.account,vm);return text(result.account+' ('+result.provider+')\n'+line(result.vm)+(result.vm.loginUser?'\n로그인 사용자: '+result.vm.loginUser:''));}
   if(input.action==='connect'){const result=await service.agentConnect(authorized('연결'),input.account,vm);return text(result.account+': '+result.vm+' ('+result.id+')\n'+connectionText(result.connection));}
   if(input.action==='attach_floating_ip'){
    const result=await service.agentFloatingIp(authorized('플로팅 IP 연결'),input.account,vm,{action:'attach',network:input.floatingNetwork});
    if(result.action!=='attach')throw new AppError('invalid_input','플로팅 IP 연결 결과를 확인하지 못했습니다',502);
    return text(result.account+': '+result.vm+' ('+result.id+') '+(result.already?'에는 이미 외부 IP '+result.address+'가 있습니다.':'에 외부 IP '+result.address+'를 붙였습니다 ('+(result.allocated?'새로 할당'+(result.tracked?': VM을 삭제할 때 반납합니다':''):'프로젝트의 놀던 IP를 재사용: 삭제해도 반납하지 않고 남깁니다')+'). 이제 connect로 SSH 호스트를 등록하세요.')+(result.receipt?'\n원장: '+JSON.stringify(result.receipt):''));
   }
   if(input.action==='detach_floating_ip'){
    const result=await service.agentFloatingIp(authorized('플로팅 IP 해제'),input.account,vm,{action:'detach',release:input.release});
    return text(result.account+': '+result.vm+' ('+result.id+')에서 외부 IP '+(result.address??'')+'를 뗐습니다'+(result.released?' (할당도 반납)':input.release?' (AgentOS가 할당한 IP가 아니라서 반납하지 않고 남겼습니다)':' (할당은 그대로 남아 있습니다. 반납하려면 release:true)')+'. SSH 호스트로 등록돼 있었다면 그 주소로는 더 닿지 않습니다.\n원장: '+JSON.stringify(result.receipt));
   }
   if(input.action==='ssh_access'){
    const result=await service.agentSshAccess(authorized('SSH 허용 CIDR 변경'),input.account,vm,{cidr:need(input.cidr,'cidr','예: 198.51.100.50/32'),mode:input.mode??'add'});
    return text(result.account+': '+result.vm+' ('+result.id+') SSH(22) 허용 CIDR '+(result.mode==='replace'?'교체':'추가')+' 완료.\n이전: '+(result.before.join(', ')||'(없음)')+'\n지금: '+result.after.join(', ')+'\n원장: '+JSON.stringify(result.tracked));
   }
   if(input.action==='delete'){const result=await service.agentDelete(authorized('삭제'),input.account,vm);return text(result.account+': '+result.vm+' ('+result.vmId+')'+(result.deleted?'를 삭제했습니다':' 삭제를 요청했습니다. 아직 공급자에서 확인되지 않았습니다')+(result.sshHostRemoved?' (SSH 호스트 등록도 제거)':'')+'.'+(result.floating.released.length?' 에이전트가 할당한 플로팅 IP '+result.floating.released.join(', ')+'를 반납했습니다.':'')+(result.floating.warnings.length?' 주의: '+result.floating.warnings.join(' '):'')+'\n원장: '+JSON.stringify(result.tracked));}
   if(run&&run.role!=='main')throw refused('VM 시작·정지는 메인 에이전트만 할 수 있습니다.');
   if(input.action!=='start'&&input.action!=='stop')throw new AppError('invalid_input','알 수 없는 action입니다',422);
   const result=await service.agentPower(actor,input.account,vm,input.action);
   return text(result.account+': '+result.vm+' ('+result.id+') '+(input.action==='start'?'시작':'정지')+' 요청을 보냈습니다 (이전 상태 '+result.previousState+'). 상태가 바뀌는 데 잠시 걸립니다.\n원장: '+JSON.stringify(result.tracked));
  },
 };
}

/** Gives every run the remote_vm tool built for that run (sub-agents read only), and the ledger of external resources to every run that
 * works for the owner or a manager: what a chat message or a sub-agent creates has to be recorded too. Call after installAgentOSSettings, which replaces runTools. */
export function installRemoteVm(agent:{runTools:(run:NativeRunContext)=>AgentTool[]},service:RemoteVmService){
 const tools=agent.runTools;
 agent.runTools=run=>[...tools(run),remoteVmTool(service,run.role==='main'?{kind:'main',id:'native-main'}:{kind:run.role,id:'native-'+run.role+':'+run.runId},run),...wasManager(run.authority().requester)?[cloudResourceTool(service,run)]:[]];
}
