import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ResourcePlan,safeLedgerText,testName} from './cloud-resources.ts';
import {resourceView} from './cloud-resource-monitor.ts';
import {requesterLabel,wasManager,type NativeRunContext} from './native-requester.ts';
import type {RemoteVmService} from './remote-vm.ts';
const id=z.uuid(),registration=ResourcePlan.omit({session:true,run:true,requester:true});
const schema=z.discriminatedUnion('action',[
 z.object({action:z.literal('list')}).strict(),z.object({action:z.literal('check')}).strict(),
 z.object({action:z.literal('register'),resource:registration,providerId:z.string().min(1).max(255).optional()}).strict(),
 z.object({action:z.literal('update'),id,providerId:z.string().min(1).max(255).optional(),removal:z.iso.datetime().optional(),usage:z.object({at:z.iso.datetime(),source:z.string().min(1).max(255).refine(safeLedgerText)}).strict().optional(),notes:z.string().max(500).refine(safeLedgerText).optional(),price:z.object({hourlyUsd:z.number().nonnegative(),source:z.string().trim().min(1).max(255).refine(safeLedgerText)}).strict().optional()}).strict(),
 z.object({action:z.literal('mark_deleted'),id}).strict(),
]);
export function cloudResourceTool(service:RemoteVmService,run:NativeRunContext):AgentTool{
 return {name:'cloud_resources',label:'cloud_resources',description:'Track external resources. Register before create; update cost and removal; check inventory; mark_deleted verifies absence, never deletes externally.',executionMode:'sequential',replay:'never',parameters:Type.Object({action:Type.String({enum:['list','register','update','check','mark_deleted']}),id:Type.Optional(Type.String()),resource:Type.Optional(Type.Object({provider:Type.String(),account:Type.String(),kind:Type.String(),name:Type.String(),purpose:Type.String(),environment:Type.String({enum:['test','production']})},{additionalProperties:true,description:'Optional source, providerAccount, domain, project, region, user, network, parent, removal (ISO UTC). No secrets.'})),providerId:Type.Optional(Type.String()),removal:Type.Optional(Type.String()),price:Type.Optional(Type.Object({hourlyUsd:Type.Number(),source:Type.String()})),usage:Type.Optional(Type.Object({at:Type.String(),source:Type.String()})),notes:Type.Optional(Type.String())}),execute:async(_id,args)=>{
  const guard=()=>{const a=run.authority();if(!wasManager(a.requester)||a.taintedBy!==undefined||run.runRole&&!['owner','manager'].includes(run.runRole()))throw new AppError('forbidden','소유자와 관리자의 실행에서만 쓰는 원장입니다',403);};guard();
  const input=schema.parse(args),ledger=service.ledger,sql=ledger.db.sql;
  if(input.action==='register'||input.action==='update'){await service.checkLedgerInput(input);guard();}
  let result:unknown;
  if(input.action==='register'){
   const p={...input.resource,...input.resource.environment==='test'&&!input.providerId?{name:testName(input.resource.name)}:{},session:run.sessionId,run:run.runId,requester:requesterLabel(run.authority().requester)};
   const known=input.providerId?await ledger.existing(p,input.providerId):undefined;
   if(known)result={...known,alreadyRegistered:true};else{const t=await ledger.plan(p);if(input.providerId)await t.created(input.providerId);result={id:t.id,name:t.name,description:t.description,tags:t.tags};}
  }else if(input.action==='update'){
   if(input.providerId)await ledger.created(input.id,input.providerId);
   const [row]=await sql`UPDATE cloud_resources SET last_used_at=COALESCE(${input.usage?.at??null},last_used_at),usage_source=COALESCE(${input.usage?.source??null},usage_source),removal_at=COALESCE(${input.removal??null},removal_at),notes=COALESCE(${input.notes??null},notes),hourly_usd=COALESCE(${input.price?.hourlyUsd??null},hourly_usd),price_source=COALESCE(${input.price?.source??null},price_source) WHERE id=${input.id} RETURNING id`;if(!row)throw new AppError('not_found','원장 항목 없음',404);result=row;
  }else if(input.action==='mark_deleted'){
   const [row]=await sql`UPDATE cloud_resources SET delete_requested=1 WHERE id=${input.id} RETURNING id`;if(!row)throw new AppError('not_found','원장 항목 없음',404);await service.monitorResources();result=(await sql`SELECT id,state FROM cloud_resources WHERE id=${input.id}`)[0];
  }else{if(input.action==='check')await service.monitorResources();result=(await ledger.list()).map(r=>resourceView(r));}
  guard();return {content:[{type:'text',text:JSON.stringify(result)}],details:null};
 }};
}
