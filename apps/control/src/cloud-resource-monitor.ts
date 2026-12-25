import {createHash} from 'node:crypto';
import type {Row,Sql} from '@agent-os/db';
import {AppError} from '@agent-os/contracts';
import {CloudLedger,safeLedgerText} from './cloud-resources.ts';
import {discoveryDates,type CloudDriver,type CloudVm,type DiscoveryDates} from './remote-vm-common.ts';

type Scope={id:string;provider:string;settings:Record<string,string>};
export async function inspectInstances(ledger:CloudLedger,scope:Scope,connect:()=>Promise<Pick<CloudDriver,'get'|'list'|'inspectChild'|'resourceScope'|'discoverChildren'|'inventory'|'containsSecret'|'plannedInstance'>>){
 const sql=ledger.db.sql,rows=await sql`SELECT * FROM cloud_resources WHERE account_id=${scope.id} AND provider=${scope.provider} AND kind='instance' AND state<>'deleted' ORDER BY last_checked_at,created_at,id LIMIT 256`;
 let complete=false,inventory:CloudVm[]=[],driver:Pick<CloudDriver,'get'|'list'|'inspectChild'|'resourceScope'|'discoverChildren'|'inventory'|'containsSecret'|'plannedInstance'>|undefined;
 let identity:import('./remote-vm-common.ts').ProviderScope|undefined;
 try{const d=await connect();identity=await d.resourceScope?.();driver=d;}catch{/* No authenticated scope. */}
 if(!driver){await sql`UPDATE cloud_resources SET state='unknown',unattached=NULL,last_checked_at=${new Date().toISOString()} WHERE provider=${scope.provider} AND account_id=${scope.id} AND state<>'deleted'`;return;}
 try{if(driver.inventory){const result=await driver.inventory(true);inventory=result.vms;complete=result.complete;}else inventory=await driver.list();}catch{/* Listing VMs can be forbidden even when an exact resource read is authorized. */}
 const project=identity?.project??scope.settings.projectId??scope.settings.projectName??scope.settings.project,region=identity?.region??scope.settings.zone??scope.settings.region;
 const inScope=(row:Row)=>(!row.source||row.source===identity?.source)&&(!row.provider_account||row.provider_account===identity?.providerAccount)&&(!row.project||row.project===project)&&(!row.region||row.region===region)&&(!row.domain_name||row.domain_name===identity?.domain)&&(!row.account_user||row.account_user===identity?.user);
 const publicValue=(v:string)=>v.length>0&&v.length<=255&&safeLedgerText(v)&&!driver?.containsSecret?.(v);
 const markerCounts=(values:(string|undefined)[])=>{const counts=new Map<string,number>();for(const v of values)if(v)counts.set(v,(counts.get(v)??0)+1);return counts;};
 const seen=new Set<string>(),byId=new Map(inventory.map(vm=>[vm.id,vm])),counts=markerCounts(inventory.map(v=>v.tags.ledger));
 const byMarker=new Map(inventory.filter(vm=>vm.tags.ledger&&counts.get(vm.tags.ledger)===1).map(vm=>[vm.tags.ledger,vm]));
 // Never replace a binding. A foreground create may finish while the monitor is waiting on the network.
 const bind=async(row:Row,id:string)=>{if(row.provider_id)return row.provider_id===id;try{await ledger.created(row.id,id);return true;}catch(e){if(e instanceof AppError&&e.status===409)return false;throw e;}};
 const discovered=async(kind:import('./cloud-resources.ts').Kind,id:string,name:string,marker:string|undefined,unique:boolean,isTest:boolean,subkind?:string,dates:DiscoveryDates={})=>{
  if(!publicValue(id)||!publicValue(name))return;
  const candidates=await sql`SELECT * FROM cloud_resources WHERE provider=${scope.provider} AND account_id=${scope.id} AND kind=${kind} AND (id=${marker??null} OR provider_id=${id}) AND state<>'deleted'`;
  const scoped=candidates.filter(inScope);if(scoped.some(r=>r.provider_id===id))return;
  // A different login can see the same scoped ID; do not duplicate an ambiguous binding.
  if(candidates.some(r=>r.provider_id===id&&(r.source??'')===(identity?.source??'')&&(r.project??'')===(project??'')&&(r.region??'')===(region??'')&&(r.provider_account??'')===(identity?.providerAccount??'')))return;
  const plan=scoped.find(r=>r.id===marker&&!r.provider_id&&(!r.subkind||r.subkind===subkind));
  if(plan&&unique){await bind(plan,id);return;}
  await ledger.db.tx(async tx=>{const t=await ledger.plan({provider:scope.provider,account:scope.id,project,region,...identity,kind,subkind,name,environment:isTest?'test':'production',purpose:dates.purpose&&publicValue(dates.purpose)?dates.purpose:'Discovered AgentOS resource',removal:dates.removal,requester:'resource-monitor'});
  await t.created(id);await tx`UPDATE cloud_resources SET notes='미등록 리소스 발견',created_at=COALESCE(${dates.created&&Date.parse(dates.created)<=Date.now()?dates.created:null},created_at) WHERE id=${t.id}`;});
 };
 for(const row of rows){
  let vm:CloudVm|undefined,absent=false;
  if(driver&&inScope(row)){
   vm=row.provider_id?byId.get(row.provider_id):byMarker.get(row.id);
   if(!vm&&!row.provider_id&&!counts.has(row.id)&&Date.now()-Date.parse(row.created_at)>15*60_000){
    if(complete)absent=true;else if(driver.plannedInstance)try{const result=await driver.plannedInstance(row.name,row.id);absent=result===null;if(result&&result.tags.ledger===row.id)vm=result;}catch{/* inconclusive */}
   }
   if(!vm&&row.provider_id)try{vm=await driver.get(row.provider_id);}catch(e){absent=e instanceof AppError&&(e.code==='not_found'||(e.details as {cloudCode?:string}|undefined)?.cloudCode==='InvalidInstanceID.NotFound');}
  }
  if(vm&&(!publicValue(vm.id)||row.provider_id&&row.provider_id!==vm.id))vm=undefined;
  if(vm&&row.provisioned_here&&vm.tags.ledger!==row.id)vm=undefined; // Names can be reused; ownership metadata was changed.
  if(vm&&!await bind(row,vm.id))vm=undefined;
  if(vm)seen.add(vm.id);
  const state=absent||vm?.state==='terminated'?(row.delete_requested&&row.provider_id?'deleted':'missing'):!vm||vm.state==='unknown'||vm.state==='error'?'unknown':row.delete_requested?'deleting':vm.state==='stopped'?'stopped':'active';
  await sql`UPDATE cloud_resources SET state=${state},last_checked_at=${new Date().toISOString()},last_seen=${vm?new Date().toISOString():row.last_seen} WHERE id=${row.id} AND provider_id IS ${vm?.id??row.provider_id} AND state=${vm&&!row.provider_id?'active':row.state} AND delete_requested=${row.delete_requested}`;
 }
 for(const vm of inventory){
  if(seen.has(vm.id)||vm.state==='terminated')continue;
  if(vm.tags.agentos!=='managed'&&vm.tags.creator!=='AgentOS (Tarsus)'&&vm.tags.creator!=='agentos-tarsus')continue;
  await discovered('instance',vm.id,vm.name,vm.tags.ledger,counts.get(vm.tags.ledger??'')===1,vm.tags.environment==='test'||vm.name.startsWith('tarsus-'),undefined,discoveryDates({...vm.tags,created:vm.tags.created??vm.launchedAt??''}));

 }
 const children=await sql`SELECT c.*,p.provider_id AS parent_provider_id FROM cloud_resources c LEFT JOIN cloud_resources p ON p.id=c.parent_id WHERE c.account_id=${scope.id} AND c.provider=${scope.provider} AND c.kind<>'instance' AND c.state<>'deleted' ORDER BY c.last_checked_at,c.created_at,c.id LIMIT 256`;
 for(const row of children){
  let observation;
  if(driver?.inspectChild&&inScope(row))try{observation=await driver.inspectChild({kind:row.kind,subkind:row.subkind??undefined,providerId:row.provider_id,name:row.name,ledgerId:row.id,parentProviderId:row.parent_provider_id});}catch{/* Inaccessible does not mean gone. */}
  if(observation&&(!publicValue(observation.id)||row.provider_id&&observation.id!==row.provider_id))observation=undefined;
  if(observation&&!await bind(row,observation.id))observation=undefined;
  const state=observation===null?(row.delete_requested&&row.provider_id?'deleted':!row.provider_id&&Date.now()-Date.parse(row.created_at)<15*60_000?'planned':'missing'):!observation?'unknown':row.delete_requested?'deleting':observation.stopped?'stopped':'active';
  await sql`UPDATE cloud_resources SET state=${state},last_checked_at=${new Date().toISOString()},unattached=${observation?.unattached==null?null:Number(observation.unattached)},last_seen=${observation?new Date().toISOString():row.last_seen} WHERE id=${row.id} AND provider_id IS ${observation?.id??row.provider_id} AND state=${observation&&!row.provider_id?'active':row.state} AND delete_requested=${row.delete_requested}`;
 }

 if(driver?.discoverChildren){
  const items=await driver.discoverChildren().catch(()=>[]),markers=markerCounts(items.map(i=>i.ledger));
  for(const item of items)await discovered(item.kind,item.id,item.name,item.ledger,markers.get(item.ledger??'')===1,item.test,item.subkind,item);
 }

}
export function resourceView(row:Row,now=Date.now()){
 const flags:string[]=[];
 if(row.state!=='deleted'){
  if(row.state==='missing')flags.push('공급자에서 사라짐');if(row.state==='unknown')flags.push('확인 불가');
  if(row.environment==='test'&&!row.name.startsWith('tarsus-'))flags.push('테스트 이름에 tarsus- 접두사 없음');
  if(row.unattached)flags.push(row.kind==='volume'?'연결되지 않은 볼륨':row.kind==='port'?'연결되지 않은 포트':'연결되지 않은 주소');
  if(row.parent_state==='deleted'&&['active','deleting','stopped'].includes(row.state))flags.push('상위 자원 삭제 후 남은 리소스');
  if(row.state==='planned')flags.push('생성 확인 대기');if(row.notes==='미등록 리소스 발견')flags.push(row.notes);
  if(row.removal_at&&Date.parse(row.removal_at)<=now)flags.push('제거 예정 시각 지남');
  if(!row.removal_at&&row.environment==='test')flags.push('테스트 제거 일정 없음');
  if(row.kind==='instance'&&row.state==='active'&&row.usage_source&&row.last_used_at&&now-Date.parse(row.last_used_at)>=7*86400_000)flags.push('마지막으로 확인된 사용이 7일 이상 전 ('+row.usage_source+')');
  if(row.state==='stopped')flags.push(row.hourly_usd>0?'정지 중에도 과금':'정지 중 · 디스크/IP 요금 확인');
 }
 const hours=Math.max(0,((row.state==='deleted'||row.state==='missing'?Date.parse(row.last_seen??row.created_at):now)-Date.parse(row.created_at))/3600000);
 return {...row,flags,estimatedUsd:row.hourly_usd==null?null:hours*row.hourly_usd,dailyUsd:row.state==='deleted'?0:row.hourly_usd==null?null:row.hourly_usd*24};
}
export interface DigestSummary {count:number;unknownPrices:number;estimatedUsd:number;dailyUsd:number}
export async function digest(ledger:CloudLedger,notify:(text:string)=>Promise<void>,record?:(sql:Sql,summary:DigestSummary)=>Promise<void>){
 const rows=(await ledger.list()).map(r=>({r,v:resourceView(r)})).filter(({v})=>v.flags.length);
 const key=createHash('sha256').update(JSON.stringify(rows.map(({r,v})=>[r.id,r.provider_id,r.state,r.removal_at,r.hourly_usd,r.price_source,v.flags]))).digest('hex');
 const summary=rows.reduce<DigestSummary>((a,{v})=>({count:a.count+1,unknownPrices:a.unknownPrices+Number(v.dailyUsd===null),estimatedUsd:a.estimatedUsd+(v.estimatedUsd??0),dailyUsd:a.dailyUsd+(v.dailyUsd??0)}),{count:0,unknownPrices:0,estimatedUsd:0,dailyUsd:0});
 const pending=await ledger.db.tx(async sql=>{
  const [prior]=await sql`SELECT fingerprint,delivered FROM cloud_resource_digest WHERE id=1`;
  if(prior?.fingerprint===key)return !prior.delivered;
  const send=!!rows.length||!!prior;
  await sql`INSERT INTO cloud_resource_digest(id,fingerprint,delivered) VALUES(1,${key},${send?0:1}) ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint,delivered=excluded.delivered`;
  if(send)await record?.(sql,summary);return send;
 });if(!pending)return;
 const price=(v:number|null)=>v===null?'알 수 없음':'$'+v.toFixed(2);
 const lines=rows.map(({r,v})=>`${r.provider}/${r.project??r.account_id} ${r.kind} ${r.name}: ${v.flags.join(', ')} · 추정 누적 ${price(v.estimatedUsd)} / 일 ${price(v.dailyUsd)}`);
 const message=`클라우드 리소스 점검: ${summary.count}건 · 가격 확인분 추정 누적 ${price(summary.estimatedUsd)} / 일 ${price(summary.dailyUsd)} · 가격 알 수 없음 ${summary.unknownPrices}건`;
 await notify((message+'\n'+lines.join('\n')).slice(0,1740)+(lines.join('\n').length+message.length>1740?'\n… 전체 내역: 설정 → 클라우드 리소스 원장':''));
 await ledger.db.sql`UPDATE cloud_resource_digest SET delivered=1 WHERE id=1 AND fingerprint=${key}`;
}
