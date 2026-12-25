import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {CloudLedger,ResourceKind,safeLedgerText} from './cloud-resources.ts';
const tag=z.string().min(1).max(255).refine(safeLedgerText),stamp=z.iso.datetime();
const item=z.object({id:z.uuid(),provider:tag,account_id:tag,source:tag.nullable().default(null),provider_account:tag.nullable().default(null),network_ref:tag.nullable().default(null),account_user:tag.nullable(),domain_name:tag.nullable(),project:tag.nullable(),region:tag.nullable(),kind:ResourceKind,subkind:tag.nullable().default(null),provider_id:tag.nullable(),name:tag,description:tag,purpose:tag,environment:z.enum(['test','production']),parent_id:z.uuid().nullable(),session_id:tag.nullable(),run_id:tag.nullable(),requester:tag,created_at:stamp,removal_at:stamp.nullable(),state:z.enum(['planned','active','stopped','deleting','deleted','missing','unknown']),last_seen:stamp.nullable(),last_used_at:stamp.nullable().default(null),usage_source:tag.nullable().default(null),hourly_usd:z.number().nonnegative().nullable(),price_source:tag.nullable(),notes:z.string().max(500).refine(safeLedgerText).nullable()}).strict();
const transfer=z.object({version:z.literal(1),resources:z.array(item).max(5000)}).strict();
export async function exportResources(ledger:CloudLedger){return {version:1,resources:(await ledger.list()).map(row=>item.parse(Object.fromEntries(Object.keys(item.shape).map(k=>[k,row[k]]))))};}
/** Imports record identity and scope only; cannot grant management rights or attest deletion. All or nothing. */
export async function importResources(ledger:CloudLedger,value:unknown){
 const {resources}=transfer.parse(value);return ledger.db.tx(async sql=>{
  let inserted=0;const parents:{id:string;parent:string}[]=[];
  for(const r of resources){
   const [prior]=await sql`SELECT provider,account_id,kind,provider_id,source,project,region,provider_account FROM cloud_resources WHERE id=${r.id}`;
   if(prior){if(prior.provider!==r.provider||prior.account_id!==r.account_id||prior.kind!==r.kind||prior.provider_id!==r.provider_id||prior.source!==r.source||prior.project!==r.project||prior.region!==r.region||prior.provider_account!==r.provider_account)throw new AppError('revision_conflict','기존 원장 식별자와 충돌합니다',409);continue;}
   const existing=r.provider_id&&await sql`SELECT id FROM cloud_resources WHERE provider=${r.provider} AND account_id=${r.account_id} AND kind=${r.kind} AND provider_id=${r.provider_id} AND COALESCE(project,'')=${r.project??''} AND COALESCE(region,'')=${r.region??''} AND COALESCE(source,'')=${r.source??''} AND COALESCE(provider_account,'')=${r.provider_account??''}`;
   if(existing?.length)throw new AppError('revision_conflict','같은 공급자 리소스가 등록되어 있습니다',409);
   await sql`INSERT INTO cloud_resources(id,provider,account_id,source,provider_account,network_ref,account_user,domain_name,project,region,kind,subkind,provider_id,name,description,purpose,environment,session_id,run_id,requester,created_at,removal_at,state,last_seen,last_used_at,usage_source,hourly_usd,price_source,notes) VALUES(${r.id},${r.provider},${r.account_id},${r.source},${r.provider_account},${r.network_ref},${r.account_user},${r.domain_name},${r.project},${r.region},${r.kind},${r.subkind},${r.provider_id},${r.name},${r.description},${r.purpose},${r.environment},${r.session_id},${r.run_id},${r.requester},${r.created_at},${r.removal_at},'unknown',${r.last_seen},${r.last_used_at},${r.usage_source},${r.hourly_usd},${r.price_source},${r.notes})`;
   inserted++;if(r.parent_id)parents.push({id:r.id,parent:r.parent_id});
  }
  const links=new Map(parents.map(p=>[p.id,p.parent]));const checked=new Set<string>();
  for(const {id} of parents){const seen=new Set<string>();let next:string|undefined=id;while(next&&!checked.has(next)){if(seen.has(next))throw new AppError('invalid_input','상위 리소스가 순환합니다',422);seen.add(next);next=links.get(next);}for(const v of seen)checked.add(v);}
  for(const {id,parent} of parents){if(id===parent)throw new AppError('invalid_input','자기 자신은 상위 리소스가 될 수 없습니다',422);await sql`UPDATE cloud_resources SET parent_id=${parent} WHERE id=${id}`;}
  return {inserted,skipped:resources.length-inserted};
 });
}
