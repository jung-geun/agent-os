import {AppError} from '@agent-os/contracts';
import {remoteVmProviderLabels} from '@agent-os/contracts/remote-vm';
import {interactionUser,type Interaction} from './discord-ask.ts';
import {discordClip,invalidRequest,type DiscordBridge} from './discord-approvals.ts';
import {CardRecord,DiscordCards,cardColors,channelOf,ephemeral,managersOnly,modalValue} from './discord-cards.ts';
import {clip,oneLine} from './discord-live.ts';
import {preferredHostKey,type RemoteVmHostKeyView,type RemoteVmService} from './remote-vm.ts';

/**
 * SSH host key confirmations of agent VMs as Discord cards (remote-vm.ts: an agent's connect found no host key on the VM's console, so
 * the fingerprint the live server presents must be confirmed by a person). The card goes to the Discord conversation whose run created
 * or connected the VM, else to each Discord manager's DM: VM, account, address, every fingerprint (the one to pin marked), who asked,
 * when the VM is deleted automatically, "✅ 지문 확인·고정" and "❌ 거부".
 *
 * Confirming opens a form that asks for the first six characters of the fingerprint after "SHA256:" (read them off the VM's console or
 * `ssh-keygen -lf` inside the VM, which is the point), then runs RemoteVmService.confirmHostKey: the live server is scanned again and
 * the key is pinned only if it still presents it. Rejecting keeps the VM unregistered and refuses the agent's next try with those keys.
 * The card follows the request to its end (connected, also through the console or the web console; rejected; failed; expired; VM gone).
 */

const prefix='vmk:';
const CustomId=/^vmk:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(c|x|cm|xm)$/;
const stateFile='native-discord-vm-hostkeys.json';
export type VmHostKeySource=Pick<RemoteVmService,'hostKeyRequests'|'confirmHostKey'|'rejectHostKey'|'onChange'>;
/** The six characters the confirm form asks for: the start of the pinned key's fingerprint after "SHA256:". */
export const hostKeyCode=(request:Pick<RemoteVmHostKeyView,'keys'>)=>preferredHostKey(request.keys).fingerprint.replace(/^SHA256:/,'').slice(0,6);
const pendingNow=(request:RemoteVmHostKeyView)=>request.state==='pending'&&!request.vmDeleted;

function statusOf(request:RemoteVmHostKeyView,decided:CardRecord['decided']):{line:string;color:number}{
 if(request.state==='pending')return request.vmDeleted?{line:'🗑️ VM이 삭제되어 더 확인할 것이 없습니다',color:cardColors.neutral}:{line:'🔑 **VM 호스트 키 확인 요청**',color:cardColors.pending};
 switch(request.state){
  case 'connected':return {line:(decided?.action==='approve'?'✅ 확인됨':request.decidedBy==='web'?'✅ 웹에서 확인됨':request.decidedBy?'✅ 확인됨':'✅ 콘솔 출력으로 확인됨')+' · SSH 서버로 등록 ('+(request.alias??'?')+')',color:cardColors.good};
  case 'rejected':return {line:decided?.action==='reject'?'❌ 거부됨 · 등록하지 않았습니다':'❌ 거부됨',color:cardColors.neutral};
  case 'failed':return {line:'⚠️ 등록 실패',color:cardColors.bad};
  case 'expired':return {line:'⌛ 만료',color:cardColors.neutral};
 }
}

export function hostKeyMessage(request:RemoteVmHostKeyView,record:Pick<CardRecord,'decided'>){
 const {line,color}=statusOf(request,record.decided),pinned=preferredHostKey(request.keys).fingerprint;
 const keys=request.keys.map(key=>'`'+clip(key.type.replaceAll('`',''),40)+'` `'+clip(key.fingerprint.replaceAll('`',''),120)+'`'+(key.fingerprint===pinned?' ← 고정할 키':'')).join('\n');
 const fields:{name:string;value:string;inline?:boolean}[]=[
  {name:'VM',value:discordClip(request.vmName,100)+'\n'+discordClip(request.account,80)+' · '+remoteVmProviderLabels[request.provider],inline:true},
  {name:'접속',value:'`'+clip((request.user+'@'+request.address).replaceAll('`',''),200)+'`',inline:true},
  {name:'요청자',value:discordClip(oneLine(request.requester),200)+' (에이전트 연결)',inline:true},
  {name:'서버가 제시한 호스트 키',value:clip(keys,1024)},
 ];
 if(request.autoDeleteAt)fields.push({name:'자동 삭제',value:'<t:'+Math.floor(Date.parse(request.autoDeleteAt)/1000)+':R>',inline:true});
 if(pendingNow(request))fields.push({name:'만료',value:'<t:'+Math.floor(Date.parse(request.expiresAt)/1000)+':R>',inline:true});
 if(record.decided)fields.push({name:record.decided.action==='approve'?'확인한 사람':'거부한 사람',value:'<@'+record.decided.user+'>',inline:true});
 if(request.error)fields.push({name:'결과',value:discordClip(oneLine(request.error),1000)});
 const description=discordClip(request.reason,1800)+'\n\n클라우드 콘솔의 직렬 출력이나 VM 안의 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 결과와 위 지문이 같을 때만 확인하세요. 확인하면 AgentOS가 서버를 다시 스캔해 같은 키일 때만 고정합니다.';
 const embed={title:'🔑 '+clip(request.vmName+' 호스트 키 확인',240),description:clip(description,3000),color,fields,footer:{text:'#'+request.id.slice(0,8)+' · 원격 VM'},timestamp:request.createdAt};
 const id=(action:string)=>prefix+request.id+':'+action;
 const components=pendingNow(request)?[{type:1,components:[{type:2,style:3,label:'✅ 지문 확인·고정',custom_id:id('c')},{type:2,style:4,label:'❌ 거부',custom_id:id('x')}]}]:[];
 return {content:line,embeds:[embed],components,allowed_mentions:{parse:[]}};
}
export function hostKeyConfirmModal(request:RemoteVmHostKeyView){
 return {custom_id:prefix+request.id+':cm',title:'VM 호스트 키 확인',components:[{type:1,components:[{type:4,custom_id:'code',style:1,label:clip('지문 SHA256: 뒤 첫 6자 ('+hostKeyCode(request)+') 입력',45),min_length:6,max_length:6,required:true}]}]};
}
export function hostKeyRejectModal(request:RemoteVmHostKeyView){
 return {custom_id:prefix+request.id+':xm',title:'VM 호스트 키 거부',components:[{type:1,components:[{type:4,custom_id:'reason',style:2,label:'거부 사유 (선택)',required:false,max_length:500}]}]};
}

export interface DiscordVmHostKeyOptions {
 sessionChannel?:(sessionId:string)=>Promise<string|null>;
 isManager:(userId:string)=>boolean;
 intervalMs?:number;
 now?:()=>number;
 onError?:(error:unknown)=>void;
}

export class DiscordVmHostKeys {
 readonly cards:DiscordCards<RemoteVmHostKeyView>;
 #off:(()=>void)|undefined;
 #inflight=new Set<string>();
 constructor(store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>},readonly vms:VmHostKeySource,readonly options:DiscordVmHostKeyOptions){
  this.cards=new DiscordCards(store,stateFile,{
   list:()=>vms.hostKeyRequests(),
   id:request=>request.id,
   pending:pendingNow,
   origin:async request=>request.sessionId&&options.sessionChannel?channelOf(await options.sessionChannel(request.sessionId)):null,
   render:(request,record)=>hostKeyMessage(request,record),
  },{isManager:options.isManager,...options.intervalMs!==undefined?{intervalMs:options.intervalMs}:{},...options.now?{now:options.now}:{},...options.onError?{onError:options.onError}:{}});
 }
 attach(bridge:DiscordBridge){this.#off??=this.vms.onChange(()=>this.cards.poke());this.cards.attach(bridge);}
 async close(){this.#off?.();await this.cards.close();}
 handles(customId:string){return customId.startsWith(prefix);}
 sync(){return this.cards.sync();}

 async interact(interaction:Interaction,bridge=this.cards.bridge){
  if(!bridge)return;
  const respond=(body:Record<string,unknown>)=>bridge.respond(interaction,body);
  const user=interactionUser(interaction);
  if(!user||!this.options.isManager(user)){await respond(ephemeral(managersOnly));return;}
  const match=CustomId.exec(interaction.data.custom_id);
  if(!match){await respond(ephemeral(invalidRequest));return;}
  const [,id,action]=match as unknown as [string,string,string];
  const find=async()=>(await this.vms.hostKeyRequests().catch(()=>[] as RemoteVmHostKeyView[])).find(item=>item.id===id);
  const request=await find();
  if(!request){await respond(ephemeral(invalidRequest));return;}
  if(!pendingNow(request)||this.#inflight.has(id)){
   await respond(ephemeral(pendingNow(request)?'이미 처리 중입니다.':'이미 처리된 요청입니다('+statusOf(request,this.cards.record(id)?.decided??null).line.replace(/\*\*/g,'')+').'));
   void this.sync();
   return;
  }
  if(action==='c'){await respond({type:9,data:hostKeyConfirmModal(request)});return;}
  if(action==='x'){await respond({type:9,data:hostKeyRejectModal(request)});return;}
  if(action==='cm'&&modalValue(interaction,'code')!==hostKeyCode(request)){await respond(ephemeral('입력한 6자가 지문과 다릅니다(대소문자 구분). 확인하지 않았습니다. 지문을 다시 비교한 뒤 눌러 주세요.'));return;}
  this.#inflight.add(id);
  try{
   if(!(await find().then(item=>item&&pendingNow(item)))){await respond(ephemeral('이미 처리된 요청입니다.'));return;}
   await respond({type:6});
   const confirm=action==='cm',reason=modalValue(interaction,'reason');
   await this.cards.decided(id,{action:confirm?'approve':'reject',user,...!confirm&&reason?{reason:clip(reason,500)}:{}},interaction,false);
   try{
    if(confirm)await this.vms.confirmHostKey('discord:'+user,id,preferredHostKey(request.keys).fingerprint);
    else await this.vms.rejectHostKey('discord:'+user,id,reason||undefined);
   }catch(error){
    await this.cards.decided(id,null,interaction,false);
    const message=error instanceof AppError||error instanceof Error?error.message:String(error);
    await bridge.followup(interaction,{content:'⚠️ '+(confirm?'확인':'거부')+'하지 못했습니다: '+clip(oneLine(message),400),flags:64,allowed_mentions:{parse:[]}}).catch(failure=>this.cards.report(failure));
    // A failure that settled the request (key changed, VM gone) is shown on the card; a VM not answering yet keeps it waiting.
    void this.sync();
    return;
   }
   await this.cards.sync();
  }finally{this.#inflight.delete(id);}
 }
}
