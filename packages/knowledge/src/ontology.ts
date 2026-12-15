import { AppError, KnowledgeReplacement, OntologyClaim, OntologyDefinition, OntologyPublication, OntologyScope, OntologyVocabularyPublication, type Principal, type SourceRef } from '@agent-os/contracts';
import { payloadHash } from '@agent-os/contracts/security';
import type { Sql } from '@agent-os/db';
import { canonical, hash, parseSource, readSource } from './source.ts';
import { z } from 'zod';

export type OntologySourceIdentity={id:string;kind:string;native_id:string;incarnation:string};
export type OntologySourceCurrent=(source:OntologySourceIdentity)=>Promise<boolean>;
type Row=Record<string,unknown>;
type Replacement=z.infer<typeof KnowledgeReplacement>;
const Vocabulary=z.object({types:z.array(OntologyDefinition),relations:z.array(OntologyDefinition)});
type Vocabulary=z.infer<typeof Vocabulary>;
const deny=(message:string):never=>{throw new AppError('ontology_authority','Ontology evidence or publication authority is no longer valid: '+message,409);};
const prefixContains=(prefix:string,path:string)=>path===prefix.replace(/\/$/,'')||path.startsWith(prefix.replace(/\/$/,'')+'/');
export function ontologyGrantHash(grant:Row):string{return payloadHash({source_id:grant.source_id,revision:Number(grant.revision),scope:grant.scope,destination_prefix:grant.destination_prefix,content_retention_days:Number(grant.content_retention_days),external_model_allowed:grant.external_model_allowed,provider_binding_id:grant.provider_binding_id,model_id:grant.model_id??null,audience:grant.audience});}
export function ontologyScopeHash(grants:Row[]):string{return payloadHash([...new Map(grants.map(g=>[String(g.source_id),g])).values()].sort((a,b)=>String(a.source_id).localeCompare(String(b.source_id))).map(g=>({source_id:g.source_id,revision:Number(g.revision),policy_hash:ontologyGrantHash(g)})));}

async function currentOwner(sql:Sql,principal:Principal):Promise<boolean>{
 if(principal.kind!=='owner'||principal.delegated)return false;
 const [owner]=await sql`SELECT user_id FROM owner_settings WHERE singleton FOR SHARE`;
 return Boolean(owner?.user_id&&principal.id==='owner:'+owner.user_id);
}

/** Locks are source -> grant -> observation -> candidate -> caller's vault lock. */
async function evidence(sql:Sql,binding:OntologyPublication,principal:Principal|undefined,path:string,lock:boolean,current?:OntologySourceCurrent,retiring=false):Promise<Row[]>{
 const ids=[...new Set(binding.evidence.map(ref=>ref.observation_id))];
 const initial=await sql`SELECT DISTINCT source_id FROM ontology_observations WHERE id IN ${sql(ids)} ORDER BY source_id`;
 const grants:Row[]=[];
 for(const item of initial){
  const sources=lock?await sql`SELECT * FROM ontology_sources WHERE id=${item.source_id} FOR SHARE`:await sql`SELECT * FROM ontology_sources WHERE id=${item.source_id}`;
  const source=sources[0];if(!source)deny('source missing');
  const [owner]=await sql`SELECT user_id FROM owner_settings WHERE singleton`;
  if(!retiring&&(!owner?.user_id||source!.owner_id!=='owner:'+owner.user_id))deny('source owner changed');
  const rows=lock?await sql`SELECT * FROM ontology_collection_grants WHERE source_id=${source!.id} FOR SHARE`:await sql`SELECT * FROM ontology_collection_grants WHERE source_id=${source!.id}`;
  const grant=rows[0];if(!grant)deny('grant missing');
  if(!retiring){
   if(grant!.state!=='active')deny('grant inactive');
   if(['external','control'].includes(String(source!.kind))&&(!current||!await current(source as OntologySourceIdentity)))deny('source endpoint changed');
   const scope=OntologyScope.safeParse(grant!.scope);if(!scope.success)deny('unknown scope');
   if(principal&&(principal.kind!=='owner'||principal.delegated)){
    // Scoped audience serves only an actual current Pi execution, and only inside pages Main linked to it.
    if(principal.kind!=='agent'||principal.delegated||grant!.audience!=='scoped'||!prefixContains(String(grant!.destination_prefix),path)||!principal.prefixes.some(p=>p===''||prefixContains(p,path)))deny('owner-only audience');
    if(scope.data!.agent_ids.length&&!scope.data!.agent_ids.includes(principal.agentId??''))deny('agent outside scope');
    if(scope.data!.session_ids.length&&!scope.data!.session_ids.includes(principal.sessionId??''))deny('session outside scope');
   }
  }
  grants.push({...grant,source_incarnation:source!.incarnation,source_kind:source!.kind,native_id:source!.native_id});
 }
 for(const ref of binding.evidence){
  const rows=lock?await sql`SELECT * FROM ontology_observations WHERE id=${ref.observation_id} FOR SHARE`:await sql`SELECT * FROM ontology_observations WHERE id=${ref.observation_id}`;
  const observation=rows[0];if(!observation)deny('observation missing');
  const grant=grants.find(g=>g.id===observation!.grant_id&&g.source_id===observation!.source_id);if(!grant)deny('source binding missing');
  if(ref.normalized_sha256!==observation!.normalized_sha256||ref.locator!==(observation!.metadata as Row)?.locator)deny('evidence identity mismatch');
  const links=await sql`SELECT * FROM ontology_evidence_links WHERE candidate_id=${binding.candidate_id} AND observation_id=${ref.observation_id} AND start_byte=${ref.start_byte} AND end_byte=${ref.end_byte} AND span_sha256=${ref.span_sha256} AND normalized_sha256=${ref.normalized_sha256} AND locator=${ref.locator}`;
  if(links.length!==1)deny('candidate span binding missing');
  if(retiring)continue;
  const scope=OntologyScope.parse(grant!.scope),metadata=observation!.metadata as Row;
  if(observation!.state!=='available'||typeof observation!.content!=='string'||Number(observation!.grant_revision)!==Number(grant!.revision)||observation!.source_incarnation!==grant!.source_incarnation||(observation!.expires_at!==null&&new Date(String(observation!.expires_at)).getTime()<=Date.now()))deny('evidence expired or withdrawn');
  if(!scope.evidence_kinds.includes(observation!.kind as never)||(scope.agent_ids.length&&!scope.agent_ids.includes(String(metadata.agent_id??'')))||(scope.session_ids.length&&!scope.session_ids.includes(String(metadata.session_id??''))))deny('observation outside current scope');
  const supported:Record<string,string[]>={pi:['pi_message','pi_tool','artifact'],external:['external_message'],control:['control_activity'],knowledge:['knowledge']};
  if(!supported[String(grant!.source_kind)]?.includes(String(observation!.kind)))deny('evidence kind does not belong to source');
  if(grant!.source_kind==='knowledge'){
   if(typeof metadata.knowledge_record_id!=='string'||typeof metadata.knowledge_revision!=='string'||typeof metadata.knowledge_path!=='string')deny('knowledge evidence locator missing');
   const [node]=await sql`SELECT n.path,n.source_revision,v.root_path FROM knowledge_nodes n JOIN knowledge_vaults v ON v.id=n.vault_id JOIN knowledge_heads h ON h.vault_id=n.vault_id AND h.root_id=n.chain_root_id WHERE n.vault_id::text=${String(grant!.native_id)} AND n.record_id=${String(metadata.knowledge_record_id)} AND n.path=${String(metadata.knowledge_path)} AND n.source_revision=${String(metadata.knowledge_revision)} AND n.present=true AND h.current_record_id=n.record_id AND h.state='ready' AND h.pending_operation_id IS NULL`;
   if(!node||hash(await readSource(String(node.root_path),String(node.path)))!==metadata.knowledge_revision)deny('knowledge evidence is no longer authoritative');
  }
  const bytes=Buffer.from(observation!.content as string,'utf8');
  if(hash(bytes)!==ref.normalized_sha256||ref.end_byte>bytes.length||hash(bytes.subarray(ref.start_byte,ref.end_byte))!==ref.span_sha256)deny('evidence digest mismatch');
  // Boundaries must delimit UTF-8 bytes rather than partial code points.
  if(Buffer.from(bytes.subarray(ref.start_byte,ref.end_byte).toString('utf8')).compare(bytes.subarray(ref.start_byte,ref.end_byte))!==0)deny('invalid UTF-8 span');
 }
 if(!retiring&&ontologyScopeHash(grants)!==binding.scope_policy_hash)deny('source policy changed');
 return grants;
}

async function approvedVocabulary(sql:Sql,version:number,lock=false):Promise<Vocabulary>{
 const rows=lock?await sql`SELECT * FROM ontology_dictionary_versions WHERE version=${version} FOR SHARE`:await sql`SELECT * FROM ontology_dictionary_versions WHERE version=${version}`;
 const dictionary=rows[0];if(!dictionary?.manifest_record_id||!dictionary.manifest_revision)deny('approved vocabulary missing');
 const [manifest]=await sql`SELECT n.id,n.vault_id,n.path,n.source_revision,v.root_path FROM knowledge_nodes n JOIN knowledge_vaults v ON v.id=n.vault_id JOIN knowledge_heads h ON h.vault_id=n.vault_id AND h.root_id=n.chain_root_id WHERE n.record_id=${dictionary!.manifest_record_id} AND n.source_revision=${dictionary!.manifest_revision} AND n.present=true AND h.current_record_id=n.record_id AND h.state='ready' AND h.pending_operation_id IS NULL`;
 if(!manifest)deny('vocabulary manifest not current');
 const bytes=await readSource(String(manifest!.root_path),String(manifest!.path));if(hash(bytes)!==manifest!.source_revision)deny('vocabulary manifest bytes changed');
 const source=parseSource(String(manifest!.path),bytes,String(manifest!.vault_id)),binding=OntologyVocabularyPublication.parse(JSON.parse(z.string().parse(source.properties.aos_ontology_vocabulary))),vocabulary=Vocabulary.parse(dictionary!.manifest);
 const [journal]=await sql`SELECT payload FROM knowledge_operations WHERE record_id=${dictionary!.manifest_record_id} AND source_revision=${dictionary!.manifest_revision} AND publish_state='recorded' AND principal_id=${dictionary!.approved_by}`;
 const publication=z.object({replacement:z.object({ontology_vocabulary:OntologyVocabularyPublication})}).safeParse(journal?.payload);
 if(!publication.success||canonical(publication.data.replacement.ontology_vocabulary)!==canonical(binding)||binding.version!==version||canonical(binding.types)!==canonical(vocabulary.types)||canonical(binding.relations)!==canonical(vocabulary.relations)||binding.schema_hash!==dictionary!.schema_hash||dictionary!.schema_hash!==payloadHash(vocabulary))deny('dictionary projection differs from approved manifest');
 return vocabulary;
}

export async function validateOntologyPublication(sql:Sql,replacement:Replacement,principal:Principal,path:string,current?:OntologySourceCurrent):Promise<OntologyPublication|undefined>{
 const refs=replacement.source_refs??[],binding=replacement.ontology;
 if((binding||replacement.kind==='knowledge'&&replacement.ontology_vocabulary)&&!await currentOwner(sql,principal))throw new AppError('forbidden','Current owner authority is required for ontology publication',403);
 if(replacement.kind==='knowledge'&&replacement.ontology_vocabulary){
  if(principal.kind!=='owner')throw new AppError('forbidden','Only the owner can publish ontology vocabulary',403);
  const vocabulary=OntologyVocabularyPublication.parse(replacement.ontology_vocabulary);
  const manifest=z.object({format:z.literal('agentos-ontology-vocabulary'),version:z.number(),types:z.unknown(),relations:z.unknown(),approved_by:z.string()}).parse(JSON.parse(replacement.body));
  if(binding||refs.length||replacement.title!=='AgentOS ontology vocabulary v'+vocabulary.version||manifest.version!==vocabulary.version||manifest.approved_by!==principal.id||canonical(manifest.types)!==canonical(vocabulary.types)||canonical(manifest.relations)!==canonical(vocabulary.relations)||vocabulary.schema_hash!==payloadHash({types:vocabulary.types,relations:vocabulary.relations}))deny('vocabulary binding differs from owner-approved manifest');
  return;
 }
 if(replacement.kind==='knowledge'&&replacement.title.startsWith('AgentOS ontology vocabulary v')&&replacement.body.includes('agentos-ontology-vocabulary'))deny('vocabulary requires complete server policy metadata');
 if(!binding){
  if(refs.some(ref=>ref.kind==='evidence'))deny('evidence requires an ontology binding');
  const referenced=refs.filter(ref=>ref.kind==='knowledge').map(ref=>ref.id);if(replacement.kind==='relation')referenced.push(replacement.source_id,replacement.target_id);
  for(const id of referenced){
   const [source]=await sql`SELECT vault_id,record_id,path,source_revision,properties,source_refs,predecessor_id,title,body FROM knowledge_nodes WHERE record_id=${id} AND present=true`;
   const uuid=z.uuid().safeParse(id),journals=uuid.success?await sql`SELECT id FROM knowledge_operations WHERE record_id=${uuid.data} AND (payload->'replacement'->'ontology' IS NOT NULL OR payload->'replacement'->'ontology_vocabulary' IS NOT NULL)`:[],journal=journals[0];
   if(journal||source&&(await ontologyRestriction(sql,source as PolicyNode)).restricted)deny('derived knowledge must retain its reviewed ontology policy');
  }
  return;
 }
 if(principal.kind!=='owner')throw new AppError('forbidden','Only the owner can publish ontology-bound knowledge',403);
 const retiring=binding.claim_state==='retracted';if(!retiring&&binding.claim_state!=='accepted')deny('only reviewed accepted claims may publish');
 if(canonical(refs)!==canonical(binding.evidence))deny('structured sources differ from evidence');
 await evidence(sql,binding,principal,path,true,current,retiring);
 const [candidate]=await sql`SELECT * FROM ontology_candidates WHERE id=${binding.candidate_id} FOR SHARE`;
 if(!candidate)deny('candidate missing');
 for(const ref of binding.evidence){const links=await sql`SELECT observation_id FROM ontology_evidence_links WHERE candidate_id=${binding.candidate_id} AND observation_id=${ref.observation_id} AND start_byte=${ref.start_byte} AND end_byte=${ref.end_byte} AND span_sha256=${ref.span_sha256} AND normalized_sha256=${ref.normalized_sha256} AND locator=${ref.locator} FOR SHARE`;if(links.length!==1)deny('candidate span binding changed');}
 const claim=OntologyClaim.parse(candidate!.claim);
 if(candidate!.scope_policy_hash!==binding.scope_policy_hash||claim.dictionary_version!==binding.dictionary_version||canonical(claim.evidence)!==canonical(binding.evidence)||candidate!.evidence_digest!==payloadHash(claim.evidence))deny('candidate binding changed');
 const events=await sql`SELECT id FROM ontology_review_events WHERE candidate_id=${binding.candidate_id} AND candidate_revision=${candidate!.revision} AND actor=${principal.id} AND decision=${retiring?'retract':'accept'}`;
 if(!events.length)deny('committed owner review missing');
 if(!retiring&&!['review_required','proposed','disputed','accepted'].includes(String(candidate!.state)))deny('candidate no longer publishable');
 if(retiring)return binding;
 const vocabulary=await approvedVocabulary(sql,binding.dictionary_version,true);
 if(!vocabulary.types.some(type=>type.name===claim.type&&type.state==='active')||!vocabulary.relations.some(relation=>relation.name===claim.predicate&&relation.state==='active'))deny('claim uses an unknown or retired dictionary definition');
 if(claim.valid_until&&Date.parse(claim.valid_until)<=Date.now())deny('claim validity expired');
 if(!retiring){
  if(replacement.kind==='knowledge'&&(replacement.title!==claim.title||replacement.type!==claim.type||replacement.body!==claim.body))deny('claim text differs from review');
  if(replacement.kind==='relation'&&(!('entity_id' in claim.object)||replacement.source_id!==claim.subject_id||replacement.target_id!==claim.object.entity_id||replacement.relation!==claim.predicate||replacement.evidence!==claim.body))deny('relation differs from review');
 }
 return binding;
}

type PolicyNode={vault_id:string;record_id:string;path:string;source_revision:string;properties:Record<string,unknown>;source_refs:SourceRef[];predecessor_id?:string|null;title?:string;body?:string};
async function endpointsCurrent(sql:Sql,node:PolicyNode):Promise<boolean>{
 if(node.properties.aos_kind!=='relation')return true;
 for(const side of ['source','target']){const [endpoint]=await sql`SELECT n.id FROM knowledge_nodes n JOIN knowledge_heads h ON h.vault_id=n.vault_id AND h.root_id=n.chain_root_id WHERE n.record_id=${String(node.properties['aos_'+side])} AND n.source_revision=${String(node.properties['aos_'+side+'_revision'])} AND n.present=true AND h.current_record_id=n.record_id AND h.state='ready' AND h.pending_operation_id IS NULL`;if(!endpoint)return false;}
 return true;
}
export type OntologyRestriction={restricted:boolean;binding?:OntologyPublication;authentic:boolean};

/** A retrieval-pass snapshot of immutable provenance identities, never source/grant authority. */
export async function loadOntologyRestrictions(sql:Sql,vaultId:string,nodes:PolicyNode[]):Promise<Map<string,OntologyRestriction>>{
 const Journal=z.object({record_id:z.uuid(),path:z.string(),source_revision:z.string().nullable(),ontology:z.unknown()});
 const journals=z.array(Journal).parse(await sql`SELECT record_id,path,source_revision,payload->'replacement'->'ontology' AS ontology FROM knowledge_operations WHERE vault_id=${vaultId} AND (payload->'replacement'->'ontology' IS NOT NULL OR payload->'replacement'->'ontology_vocabulary' IS NOT NULL OR (payload->'replacement'->>'title' LIKE 'AgentOS ontology vocabulary v%' AND payload->'replacement'->>'body' LIKE '%agentos-ontology-vocabulary%')) ORDER BY created_at DESC`);
 const uuid=z.uuid(),identities=new Set<string>(),reverse=new Map<string,string[]>();
 for(const node of nodes){
  const refs=node.source_refs.filter(ref=>ref.kind==='knowledge').map(ref=>ref.id);if(node.predecessor_id)refs.push(node.predecessor_id);if(node.properties.aos_kind==='relation')refs.push(String(node.properties.aos_source),String(node.properties.aos_target));
  identities.add(node.record_id);for(const ref of refs)identities.add(ref);
  for(const ref of refs){const dependents=reverse.get(ref);if(dependents)dependents.push(node.record_id);else reverse.set(ref,[node.record_id]);}
 }
 const ids=[...identities].filter(id=>uuid.safeParse(id).success);
 const candidates=await sql`SELECT record_id FROM ontology_candidates WHERE record_id IN ${sql(ids)}`;
 const dictionaries=await sql`SELECT manifest_record_id FROM ontology_dictionary_versions WHERE manifest_record_id IN ${sql(ids)}`;
 const byRecord=new Map<string,typeof journals>(),byPath=new Map<string,typeof journals>(),restricted=new Set<string>();
 for(const journal of journals){const records=byRecord.get(journal.record_id),paths=byPath.get(journal.path);if(records)records.push(journal);else byRecord.set(journal.record_id,[journal]);if(paths)paths.push(journal);else byPath.set(journal.path,[journal]);restricted.add(journal.record_id);}
 for(const row of candidates)restricted.add(String(row.record_id));for(const row of dictionaries)restricted.add(String(row.manifest_record_id));
 for(const node of nodes)if(byPath.has(node.path)||node.properties.aos_ontology!==undefined||node.properties.aos_ontology_vocabulary!==undefined||node.properties.aos_evidence!==undefined||node.source_refs.some(ref=>ref.kind==='evidence')||Boolean((node.title??node.properties.aos_title??'').toString().startsWith('AgentOS ontology vocabulary v')&&node.body?.includes('agentos-ontology-vocabulary')))restricted.add(node.record_id);
 const pending=[...restricted];for(let i=0;i<pending.length;i++)for(const id of reverse.get(pending[i]!)??[])if(!restricted.has(id)){restricted.add(id);pending.push(id);}
 const result=new Map<string,OntologyRestriction>();
 for(const node of nodes){
  if(node.vault_id!==vaultId)throw new AppError('invalid_input','Ontology snapshot cannot mix vaults');
  if(!restricted.has(node.record_id)){result.set(node.path,{restricted:false,authentic:false});continue;}
  const records=byRecord.get(node.record_id)??[],paths=byPath.get(node.path)??[],journal=records.find(row=>row.path===node.path&&row.source_revision===node.source_revision),policyJournal=journal??records[0]??paths[0];
  const binding=OntologyPublication.safeParse(policyJournal?.ontology),fromMetadata=OntologyPublication.safeParse(typeof node.properties.aos_ontology==='string'?JSON.parse(node.properties.aos_ontology):undefined);
  result.set(node.path,{restricted:true,binding:binding.success?binding.data:undefined,authentic:Boolean(journal)&&binding.success&&fromMetadata.success&&canonical(binding.data)===canonical(fromMetadata.data)&&canonical(node.source_refs)===canonical(binding.data.evidence)});
 }
 return result;
}
export async function ontologyRestriction(sql:Sql,node:PolicyNode,visited=new Set<string>()):Promise<OntologyRestriction>{
 if(visited.has(node.record_id))return {restricted:false,authentic:false};visited=new Set(visited).add(node.record_id);
 const uuid=z.uuid().safeParse(node.record_id),ids=uuid.success?[uuid.data]:[];
 const rows=await sql`SELECT record_id,path,source_revision,payload FROM knowledge_operations WHERE vault_id=${node.vault_id} AND (record_id IN ${sql(ids)} OR path=${node.path}) AND (payload->'replacement'->'ontology' IS NOT NULL OR payload->'replacement'->'ontology_vocabulary' IS NOT NULL OR (payload->'replacement'->>'title' LIKE 'AgentOS ontology vocabulary v%' AND payload->'replacement'->>'body' LIKE '%agentos-ontology-vocabulary%')) ORDER BY created_at DESC`;
 const candidates=uuid.success?await sql`SELECT id FROM ontology_candidates WHERE record_id=${uuid.data}`:[];
 const dictionaries=uuid.success?await sql`SELECT version FROM ontology_dictionary_versions WHERE manifest_record_id=${uuid.data}`:[];
 const fromMetadata=OntologyPublication.safeParse(typeof node.properties.aos_ontology==='string'?JSON.parse(node.properties.aos_ontology):undefined);
 let restricted=rows.length>0||candidates.length>0||dictionaries.length>0||node.properties.aos_ontology!==undefined||node.properties.aos_ontology_vocabulary!==undefined||node.properties.aos_evidence!==undefined||node.source_refs.some(ref=>ref.kind==='evidence')||Boolean((node.title??node.properties.aos_title??'').toString().startsWith('AgentOS ontology vocabulary v')&&node.body?.includes('agentos-ontology-vocabulary'));
 if(!restricted){
  const dependencies=node.source_refs.filter(ref=>ref.kind==='knowledge').map(ref=>ref.id);if(node.properties.aos_kind==='relation')dependencies.push(String(node.properties.aos_source),String(node.properties.aos_target));if(node.predecessor_id)dependencies.push(node.predecessor_id);
  for(const id of dependencies){const [dependency]=await sql`SELECT vault_id,record_id,path,source_revision,properties,source_refs,predecessor_id,title,body FROM knowledge_nodes WHERE vault_id=${node.vault_id} AND record_id=${id} AND present=true`;const identity=z.uuid().safeParse(id),journals=identity.success?await sql`SELECT id FROM knowledge_operations WHERE vault_id=${node.vault_id} AND record_id=${identity.data} AND (payload->'replacement'->'ontology' IS NOT NULL OR payload->'replacement'->'ontology_vocabulary' IS NOT NULL)`:[];if(journals.length||dependency&&(await ontologyRestriction(sql,dependency as PolicyNode,visited)).restricted){restricted=true;break;}}
 }
 const journal=rows.find(row=>row.record_id===node.record_id&&row.path===node.path&&row.source_revision===node.source_revision);
 const policyJournal=journal??rows.find(row=>row.record_id===node.record_id)??rows[0];
 const payload=z.object({replacement:z.object({ontology:OntologyPublication.optional()}).passthrough()}).safeParse(policyJournal?.payload);
 const binding=OntologyPublication.safeParse(payload.success?payload.data.replacement.ontology:undefined);
 return {restricted,binding:binding.success?binding.data:undefined,authentic:Boolean(journal)&&binding.success&&fromMetadata.success&&canonical(binding.data)===canonical(fromMetadata.data)&&canonical(node.source_refs)===canonical(binding.data.evidence)};
}
export async function ontologyReadable(sql:Sql,node:PolicyNode,principal:Principal,current?:OntologySourceCurrent,known?:OntologyRestriction):Promise<boolean>{
 const restriction=known??await ontologyRestriction(sql,node);
 if(!restriction.restricted)return true;if(principal.kind==='owner')return currentOwner(sql,principal);
 if(!restriction.authentic||!restriction.binding||restriction.binding.claim_state!=='accepted')return false;
 try{
  await evidence(sql,restriction.binding,principal,node.path,false,current);
  await approvedVocabulary(sql,restriction.binding.dictionary_version);
  const [candidate]=await sql`SELECT state,record_id,record_revision,claim FROM ontology_candidates WHERE id=${restriction.binding.candidate_id}`;
  if(!candidate||candidate.state!=='accepted'||candidate.record_id!==node.record_id||candidate.record_revision!==node.source_revision)return false;
  if(!await endpointsCurrent(sql,node))return false;
  const claim=OntologyClaim.parse(candidate.claim);if(claim.valid_from&&Date.parse(claim.valid_from)>Date.now()||claim.valid_until&&Date.parse(claim.valid_until)<=Date.now())return false;
  return true;
 }catch{return false;}
}

/** Owner can inspect invalid publications, but they must never project as verified edges. */
export async function ontologyVerified(sql:Sql,node:PolicyNode,current?:OntologySourceCurrent,known?:OntologyRestriction):Promise<boolean>{
 try{
  const restriction=known??await ontologyRestriction(sql,node);if(!restriction.restricted)return true;
  if(!restriction.authentic||restriction.binding?.claim_state!=='accepted')return false;
  await evidence(sql,restriction.binding,undefined,node.path,false,current);
  await approvedVocabulary(sql,restriction.binding.dictionary_version);
  const [candidate]=await sql`SELECT state,record_id,record_revision,claim FROM ontology_candidates WHERE id=${restriction.binding.candidate_id}`;
  if(!candidate||candidate.state!=='accepted'||candidate.record_id!==node.record_id||candidate.record_revision!==node.source_revision)return false;
  if(!await endpointsCurrent(sql,node))return false;
  const claim=OntologyClaim.parse(candidate.claim);
  return (!claim.valid_from||Date.parse(claim.valid_from)<=Date.now())&&(!claim.valid_until||Date.parse(claim.valid_until)>Date.now());
 }catch{return false;}
}
