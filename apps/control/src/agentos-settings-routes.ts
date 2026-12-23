import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {AgentOSSettings} from './agentos-settings.ts';
import {requestHeaders} from './settings.ts';

/*
 * 설정 → AgentOS 설정: the same catalogue the agentos_settings tool and the `agentos` CLI use (agentos-settings.ts), for the web console
 * owner. Reads call AgentOSSettings.entries, changes call AgentOSSettings.ownerSet, so values are parsed and checked by the one existing
 * schema and every change is audited. Secrets only ever show as 설정됨 / 없음. Owner session only (a deny for agent credentials in
 * agent-route-policy.ts); changes need the CSRF header (auth.requireOwnerMutation).
 */
export interface AgentOSSettingsRouteDeps{settings:Pick<AgentOSSettings,'entries'|'ownerSet'>;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}
export interface AgentOSSettingsItem{
 key:string;group:string;description:string;values:string;value:unknown;readable:boolean;
 /** Whether the web console owner may change it, and if not, why. */
 canChange:boolean;reason:string|null;
 /** The change may need confirm:true (the server answers 409 `confirmation_required` with the risk). */
 needsConfirm:boolean;
 /** When a change takes effect, when it is not at once. */
 appliesAt:string|null;
 /** Read-only facts beside the value, for a row that has a screen of its own (agent.modelTiers: model-tier-view.ts `ModelTierView`). Optional: older clients ignore it. */
 detail?:unknown;
 default?:unknown;
}
export interface AgentOSSettingsView{groups:{group:string;items:AgentOSSettingsItem[]}[];secrets:{key:string;state:string}[]}
const Change=z.object({value:z.unknown(),confirm:z.boolean().optional()}).strict().refine(body=>'value' in body,{message:'value가 필요합니다.'});
const KeyParam=z.object({key:z.string().min(1).max(120)});

export function registerAgentOSSettingsRoutes(app:FastifyInstance,{settings,auth}:AgentOSSettingsRouteDeps):void{
 const owner=async(request:FastifyRequest,reply:FastifyReply,mutation:boolean)=>{
  reply.header('cache-control','no-store');
  const denied=()=>new AppError('forbidden','AgentOS 설정은 웹 콘솔 소유자만 볼 수 있고 바꿀 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 const view=async():Promise<AgentOSSettingsView>=>{
  const {items,secrets}=await settings.entries({detail:true,defaults:true}),groups:AgentOSSettingsView['groups']=[];
  for(const item of items){
   let target=groups.find(entry=>entry.group===item.group);
   if(!target){target={group:item.group,items:[]};groups.push(target);}
   target.items.push({key:item.key,group:item.group,description:item.description,values:item.values,value:item.readable?item.value:null,readable:item.readable,canChange:item.readable&&!item.readOnly,reason:item.readOnly?'읽기 전용입니다.':item.readable?null:'지금 값을 읽지 못해 바꿀 수 없습니다.',needsConfirm:item.guarded,appliesAt:null,...item.default!==undefined?{default:item.default}:{},...item.readable&&item.detail!==undefined?{detail:item.detail}:{}});
  }
  return {groups,secrets};
 };
 app.get('/api/agentos-settings',async(request,reply)=>{await owner(request,reply,false);return view();});
 app.put('/api/agentos-settings/:key',{bodyLimit:65536},async(request,reply)=>{
  await owner(request,reply,true);
  const {key}=KeyParam.parse(request.params),body=Change.parse(request.body);
  const result=await settings.ownerSet({key,value:body.value,confirm:body.confirm,reason:'웹 콘솔 소유자가 설정 화면에서 변경'},'웹 설정 화면');
  return {...result,item:(await view()).groups.flatMap(group=>group.items).find(item=>item.key===key)??null};
 });
}
