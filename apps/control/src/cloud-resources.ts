import {cloudBytes} from './remote-vm-common.ts';
import {redactSecretText} from './secret-patterns.ts';
import {AppError} from '@agent-os/contracts';
import {randomUUID} from 'node:crypto';
import type {Database} from '@agent-os/db';
import {z} from 'zod';

export const ResourceKind=z.enum(['instance','volume','snapshot','image','network','subnet','router','port','floating_ip','security_group','key_pair','load_balancer','bucket','database','cluster','domain','project','user','other']);
export type Kind=z.infer<typeof ResourceKind>;
export const safeLedgerText=(value:string)=>redactSecretText(value)===value&&!/[\x00-\x1f]/.test(value);
const field=z.string().trim().min(1).max(255).refine(safeLedgerText,'민감한 값은 원장에 기록할 수 없습니다');
export const ResourcePlan=z.object({provider:field,account:field,source:field.optional(),providerAccount:field.optional(),network:field.optional(),user:field.optional(),domain:field.optional(),project:field.optional(),region:field.optional(),kind:ResourceKind,subkind:field.optional(),name:field,purpose:field,environment:z.enum(['test','production']),parent:z.uuid().optional(),session:field.optional(),run:field.optional(),requester:field,removal:z.iso.datetime().optional()}).strict();
export type ResourcePlan=z.infer<typeof ResourcePlan>;
export const testName=(name:string)=>('tarsus-'+name.replace(/^tarsus-/,'' )).slice(0,63).replace(/-+$/,'');
export class CloudLedger {
 constructor(readonly db:Database){}
 async plan(input:ResourcePlan,provisionedHere=false){
  const p=ResourcePlan.parse(input),id=randomUUID(),at=new Date().toISOString();
  const description=cloudBytes(`AgentOS (Tarsus); ${p.environment==='test'?'for testing':'production'}; ledger=${id}; created=${at}; removal=${p.removal??'not planned'}; ${cloudBytes(p.purpose,70)}; ${p.name}`,255);
  await this.db.sql`INSERT INTO cloud_resources(id,provisioned_here,provider,account_id,source,provider_account,network_ref,account_user,domain_name,project,region,kind,subkind,name,description,purpose,environment,parent_id,session_id,run_id,requester,created_at,removal_at,state) VALUES(${id},${Number(provisionedHere)},${p.provider},${p.account},${p.source??null},${p.providerAccount??null},${p.network??null},${p.user??null},${p.domain??null},${p.project??null},${p.region??null},${p.kind},${p.subkind??null},${p.name},${description},${p.purpose},${p.environment},${p.parent??null},${p.session??null},${p.run??null},${p.requester},${at},${p.removal??null},'planned')`;
  return {id,name:p.name,description,tags:{ledger:id,creator:'AgentOS (Tarsus)',environment:p.environment,purpose:p.purpose,created:at,removal:p.removal??'not planned',classification:p.environment==='test'?'for testing':'production'},created:(providerId:string)=>this.created(id,providerId)};
 }
 async existing(p:ResourcePlan,providerId:string){const [row]=await this.db.sql`SELECT id,name,description FROM cloud_resources WHERE provider=${p.provider} AND account_id=${p.account} AND kind=${p.kind} AND provider_id=${field.parse(providerId)} AND COALESCE(source,'')=${p.source??''} AND COALESCE(provider_account,'')=${p.providerAccount??''} AND COALESCE(project,'')=${p.project??''} AND COALESCE(region,'')=${p.region??''} AND state NOT IN ('deleted','missing') LIMIT 1`;return row;}
 async created(id:string,providerId:string){
  field.parse(providerId);const sql=this.db.sql,[row]=await sql`UPDATE cloud_resources AS r SET provider_id=${providerId},state=CASE WHEN provider_id IS NULL THEN 'active' ELSE state END,last_seen=CASE WHEN provider_id IS NULL THEN ${new Date().toISOString()} ELSE last_seen END WHERE r.id=${id} AND r.state<>'deleted' AND (r.provider_id IS NULL OR r.provider_id=${providerId}) AND NOT EXISTS (SELECT 1 FROM cloud_resources e WHERE e.id<>r.id AND e.provider=r.provider AND e.account_id=r.account_id AND e.kind=r.kind AND e.provider_id=${providerId} AND e.source IS r.source AND e.provider_account IS r.provider_account AND e.project IS r.project AND e.region IS r.region AND e.state NOT IN ('deleted','missing')) RETURNING id`;
  if(!row)throw new AppError('revision_conflict','이미 연결되었거나 원장 식별자가 다릅니다',409);
 }
 list(){return this.db.sql`SELECT c.*,p.state AS parent_state FROM cloud_resources c LEFT JOIN cloud_resources p ON p.id=c.parent_id ORDER BY c.created_at DESC,c.id`;}
}
export type ResourceTicket=Awaited<ReturnType<CloudLedger['plan']>>;
export type PlanChild=(kind:Kind,name:string,options?:{parent?:string|undefined;subkind?:string|undefined;network?:string|undefined})=>Promise<ResourceTicket>;
