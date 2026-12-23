/**
 * The buttons under a Neon plan in Discord (neon-plans.ts, `/neon <목표>`): run it, or throw it away. They stand in a short message of
 * their own below the plan's text; each names the plan and the revision it was shown for, so a plan edited or replaced meanwhile is
 * refused. Who may press is decided by Control (the owner and managers), not here.
 */
export interface NeonCardAction {action:'run'|'discard';planId:string;revision:number}

const uuid='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',customId=new RegExp('^neon:(run|discard):('+uuid+'):(\\d{1,6})$');
const id=(action:NeonCardAction['action'],plan:{planId:string;revision:number})=>'neon:'+action+':'+plan.planId+':'+plan.revision;

export function neonButtons(plan:{planId:string;revision:number}):{content:string;components:Record<string,unknown>[]}{
 return {content:'-# 실행하면 이 대화의 모델이 평소 권한과 확인 절차로 진행합니다. 고치기: `/neon edit <번호> <할 일>`',components:[{type:1,components:[
  {type:2,style:3,label:'이 계획 실행',custom_id:id('run',plan)},
  {type:2,style:2,label:'버리기',custom_id:id('discard',plan)},
 ]}]};
}
export const isNeonButton=(value:string)=>value.startsWith('neon:');
export function readNeonButton(value:string):NeonCardAction|null{
 const match=customId.exec(value);
 return match?{action:match[1] as NeonCardAction['action'],planId:match[2]!,revision:Number(match[3])}:null;
}
