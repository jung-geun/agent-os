import {AppError} from '@agent-os/contracts';
import {arenaKindLabel,arenaKinds,arenaLicense,arenaSource,type ArenaCandidate,type ArenaEdits,type ArenaProposal,type ArenaRule,type ArenaSettingsView} from '@agent-os/contracts/model-arena';
import {z} from 'zod';
import {discordClip,type DiscordBridge} from './discord-approvals.ts';
import {interactionUser,type Interaction} from './discord-ask.ts';
import {ephemeral,managersOnly,modalValue} from './discord-cards.ts';
import type {ModelArena} from './model-arena.ts';

const prefix='arena:';
const format=(row:ArenaRule|undefined)=>{
 const first:ArenaCandidate|null=row?.pin??row?.order[0]??null;
 if(!first)return '후보 없음';
 return `${discordClip(first.id,150)}${first.effort?' · '+first.effort:''}${row?.pin?' (고정)':''}\n${first.metrics.map(metric=>`${metric.name}: ${metric.score.toFixed(2)} [${metric.lower.toFixed(2)}, ${metric.upper.toFixed(2)}]`).join('\n')}\n작업당 ${first.cost==null?'비용 모름':'$'+first.cost.toFixed(3)}`;
};
export function arenaDiscordCard(view:Pick<ArenaSettingsView,'proposal'|'approved'>,settingsUrl?:string){
 const proposal=view.proposal;if(!proposal)return null;
 const fields=arenaKinds.map(kind=>({name:arenaKindLabel[kind],value:`이전: ${format(view.approved?.rules[kind])}\n제안: ${format(proposal.table.rules[kind])}`.slice(0,1024)}));
 const content='**작업별 모델 표 승인 요청**\n지금은 기록만 합니다. 순서나 고정을 바꾸려면 설정 › 모델 › 작업별 모델 표에서 승인하세요.';
 const buttons=[{type:2,style:3,label:'그대로 승인',custom_id:prefix+proposal.id+':approve'},{type:2,style:2,label:'순서·고정 편집',custom_id:prefix+proposal.id+':edit'},{type:2,style:4,label:'거절',custom_id:prefix+proposal.id+':refuse'},...settingsUrl?[{type:2,style:5,label:'설정에서 보기',url:settingsUrl}]:[]];
 return {content,embeds:[{description:`[LM Arena AI · Leaderboard Dataset](${arenaSource}) · [CC BY 4.0](${arenaLicense})`,fields}],components:[{type:1,components:buttons}],allowed_mentions:{parse:[]}};
}
/** The numbers in the modal are bound to the immutable proposal UUID, not to a later refresh. */
function modalEdits(proposal:ArenaProposal,interaction:Interaction):ArenaEdits{
 const edits:ArenaEdits={};
 const invalid=()=>new AppError('invalid_input','보여 준 후보 번호만 쓰세요. 순서는 모두 한 번씩 적고, 고정 해제는 고정=-로 적습니다.',422);
 for(const kind of arenaKinds){
  const value=modalValue(interaction,kind);if(!value)continue;
  const rule=proposal.table.rules[kind];
  const parsed=/^(?:([1-9]\d*(?:\s*,\s*[1-9]\d*)*))?\s*(?:;?\s*고정\s*=\s*([1-9]\d*|-))?$/.exec(value);
  if(!parsed||(!parsed[1]&&!parsed[2]))throw invalid();
  const find=(index:string)=>{const row=rule.order[Number(index)-1];if(!row)throw invalid();return {id:row.id,effort:row.effort};};
  const order=parsed[1]?parsed[1].split(',').map(index=>find(index.trim())):rule.order.map(({id,effort})=>({id,effort}));
  const pin=parsed[2]==='-'?null:parsed[2]?find(parsed[2]):rule.pin;
  edits[kind]={order,pin};
 }
 return edits;
}
export class DiscordModelArena {
 #bridge:DiscordBridge|undefined;
 constructor(private readonly arena:Pick<ModelArena,'view'|'decide'>,private readonly isManager:(id:string)=>boolean,private readonly settingsUrl?:string){}
 attach(bridge:DiscordBridge){this.#bridge=bridge;}
 handles(customId:string){return customId.startsWith(prefix);}
 async send(){
  const bridge=this.#bridge;
  if(!bridge?.available())return false;
  const body=arenaDiscordCard(await this.arena.view(),this.settingsUrl);if(!body)return false;
  let sent=false;
  for(const id of bridge.allowedUsers().filter(this.isManager).slice(0,5)){
   try{await bridge.send(await bridge.openDm(id),body);sent=true;}catch{/* The same proposal remains in Settings. */}
  }
  return sent;
 }
 async interact(interaction:Interaction){
  const bridge=this.#bridge;if(!bridge)return;
  const user=interactionUser(interaction);
  if(!user||!this.isManager(user)){await bridge.respond(interaction,ephemeral(managersOnly));return;}
  const parsed=z.tuple([z.literal('arena'),z.uuid(),z.enum(['approve','refuse','edit','modal','apply'])]).safeParse(interaction.data.custom_id.split(':'));
  if(!parsed.success){await bridge.respond(interaction,ephemeral('올바르지 않은 승인 요청입니다.'));return;}
  const [,id,decision]=parsed.data;
  const pending=async()=>{const {proposal}=await this.arena.view();return proposal?.id===id?proposal:null;};
  if(decision==='edit'||decision==='modal'){
   const proposal=await pending();
   if(!proposal){await bridge.respond(interaction,ephemeral('이미 처리됐거나 새 제안이 있습니다.'));return;}
   if(decision==='edit'){
    const fields=arenaKinds.map(kind=>{
     const lines=proposal.table.rules[kind].order.map((model,i)=>`${i+1}. ${discordClip(model.id,100)} · ${model.effort??'기본'}`);
     let value='';for(const line of lines){if(value.length+line.length>980){value+='…';break;}value+=line+'\n';}
     return {name:arenaKindLabel[kind],value:value||'후보 없음'};
    });
    await bridge.respond(interaction,{type:4,data:{...ephemeral('번호를 모두 적으면 순서가 바뀝니다. 예: `2,1; 고정=2`. 고정만 바꾸려면 `고정=2`, 해제는 `고정=-`. 빈칸은 그대로 둡니다.').data,embeds:[{fields}],components:[{type:1,components:[{type:2,style:3,label:'편집하고 승인하기',custom_id:prefix+id+':modal'}]}]}});
   }else{
    await bridge.respond(interaction,{type:9,data:{custom_id:prefix+id+':apply',title:'작업별 모델 표 승인',components:arenaKinds.map(kind=>({type:1,components:[{type:4,custom_id:kind,style:1,label:arenaKindLabel[kind],placeholder:'예: 2,1; 고정=2',required:false,max_length:3000}]}))}});
   }
   return;
  }
  await bridge.respond(interaction,{type:5,data:{flags:64}});
  const message=await (async()=>{
   if(decision==='apply'){
    const proposal=await pending();if(!proposal)return '이미 처리됐거나 새 제안이 있습니다.';
    return (await this.arena.decide(id,{decision:'approve',edits:modalEdits(proposal,interaction)},'manager')).message;
   }
   return (await this.arena.decide(id,{decision},'manager')).message;
  })().catch(error=>error instanceof AppError?error.message:'승인 요청을 처리하지 못했습니다.');
  await bridge.followup(interaction,{flags:64,content:message,allowed_mentions:{parse:[]}});
 }
}
