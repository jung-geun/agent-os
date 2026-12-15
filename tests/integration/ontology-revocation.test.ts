import {randomUUID} from 'node:crypto';
import {createServer,type Server} from 'node:http';
import {once} from 'node:events';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {KnowledgeService} from '@agent-os/knowledge';
import {AppError} from '@agent-os/contracts';
import {ExternalAgentService} from '../../apps/control/src/external-agents.ts';
import {OntologySources} from '../../apps/control/src/ontology-sources.ts';
import {OntologyService} from '../../apps/control/src/ontology-service.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

const definition=(name:string)=>({name,label:name,description:'Synthetic source authority regression',domain:[],range:[],inverse:null,cardinality:'many',state:'active'});

describe('ontology cleanup failure cannot retain model source authority',()=>{
 let f:IntegrationFixture,server:Server,external:ExternalAgentService,knowledge:KnowledgeService,sources:OntologySources,ontology:OntologyService;
 const release=()=>gate?.resolve();let gate:ReturnType<typeof Promise.withResolvers<void>>|undefined;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{
  release();await ontology?.close();await external?.close();await knowledge?.stop();vi.useRealTimers();
  if(server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  await f?.close();
 },60000);
 it('rejects late model output from live disabled registry even when database cleanup failed',async()=>{
  const token='synthetic-authority-regression-only';
  server=createServer((req,res)=>{
   res.setHeader('content-type','application/json');
   if(req.headers.authorization!=='Bearer '+token){res.statusCode=401;res.end('{}');return;}
   if(req.url==='/v1/capabilities')res.end(JSON.stringify({platform:'hermes-agent',features:{session_resources:true}}));
   else if(req.url==='/health/detailed')res.end(JSON.stringify({status:'ok'}));
   else if(req.url?.includes('/messages?'))res.end(JSON.stringify({data:[{id:'native-message',role:'assistant',content:'Synthetic source statement; independent success has not been verified.'}],has_more:false}));
   else{res.statusCode=404;res.end('{}');}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();if(!address||typeof address==='string')throw new Error('Synthetic native endpoint unavailable');
  external=new ExternalAgentService(f.store,{invalidateEvidence:async()=>{throw new AppError('ontology_unavailable','Synthetic ontology cleanup unavailable',503);}});
  const connection=await external.save(f.owner,{name:'Synthetic native source',type:'hermes',endpoint:'http://127.0.0.1:'+address.port,token});await external.check(f.owner,connection.id,true);const reader=external.ontologyReader();
  knowledge=new KnowledgeService(f.db,{vault:f.config.vault,ontologySourceCurrent:async source=>{try{const current=await reader.describe(source.native_id);return current.enabled&&current.incarnation===source.incarnation;}catch{return false;}}});await knowledge.start();await knowledge.registerManagedFolders(f.owner);await knowledge.stop();
  const provider=randomUUID(),model='synthetic-source-authority';
  sources=new OntologySources(f.db,{external:reader,validateModelSelection:async(id,selected)=>{if(id!==provider||selected!==model)throw new AppError('model_unavailable','Synthetic selection mismatch',422);}});
  const entered=Promise.withResolvers<void>();gate=Promise.withResolvers<void>();
  ontology=new OntologyService(f.db,{knowledge,sources,modelExtract:async input=>{entered.resolve();await gate!.promise;await input.assertCurrent();return {claims:[],model_identity:'synthetic-transport',prompt_sha256:'a'.repeat(64)};}});
  await ontology.publishVocabulary({expected_version:0,types:[definition('observation')],relations:[{...definition('observed'),domain:['observation'],range:['string']}],idempotency_key:randomUUID()},f.owner);
  // Freeze only periodic wakeups: this proves the live guard, not a compensating cleanup tick.
  vi.useFakeTimers({toFake:['setInterval','clearInterval']});await ontology.resume();
  const source=await ontology.registerSource({kind:'external',native_id:connection.id,label:'Synthetic metadata source'},f.owner);
  await ontology.configureSource(source.id,{expected_revision:0,state:'active',scope:{agent_ids:[],session_ids:['session-one'],evidence_kinds:['external_message']},destination_prefix:'AgentOS/records/',content_retention_days:1,external_model_allowed:true,provider_binding_id:provider,model_id:model,audience:'owner'},f.owner);
  const collecting=ontology.collect(source.id,f.owner);await Promise.race([entered.promise,collecting.then(()=>{throw new Error('Synthetic model request was not admitted');})]);
  await expect(external.disconnect(f.owner,connection.id)).rejects.toMatchObject({code:'source_cleanup_pending'});
  expect(await reader.describe(connection.id)).toMatchObject({enabled:false});
  const [grant]=await f.db.sql`SELECT state FROM ontology_collection_grants WHERE source_id=${source.id}`;expect(grant!.state).toBe('active');
  gate.resolve();await collecting;
  const jobs=await f.db.sql`SELECT state FROM ontology_jobs`;expect(jobs.map(row=>row.state)).toEqual(['cancelled']);
  expect(await f.db.sql`SELECT id FROM ontology_candidates`).toHaveLength(0);
 });
});
