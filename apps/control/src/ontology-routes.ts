import {z} from 'zod';
import type {FastifyInstance} from 'fastify';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import type {OntologyService} from './ontology-service.ts';

const Id=z.object({id:z.uuid()}).strict();
const Empty=z.object({}).strict();
/** Never use agent-shaped owner projections: every route resolves the actual owner session. */
export function registerOntologyRoutes(app:FastifyInstance,{ontology,auth}:{ontology:OntologyService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 app.register(async routes=>{
  routes.addHook('onRequest',async(_request,reply)=>{reply.header('cache-control','no-store');});
  routes.get('/status',async request=>ontology.status(await auth.ownerPrincipal(requestHeaders(request))));
  routes.get('/sources',async request=>ontology.listSources(await auth.ownerPrincipal(requestHeaders(request))));
  routes.post('/sources',async request=>ontology.registerSource(request.body,await auth.requireOwnerMutation(requestHeaders(request))));
  routes.put('/sources/:id/collection',async request=>ontology.configureSource(Id.parse(request.params).id,request.body,await auth.requireOwnerMutation(requestHeaders(request))));
  routes.get('/sources/:id/coverage',async request=>ontology.coverage(Id.parse(request.params).id,await auth.ownerPrincipal(requestHeaders(request))));
  routes.post('/sources/:id/collect',async request=>{const p=await auth.requireOwnerMutation(requestHeaders(request));Empty.parse(request.body);return ontology.collect(Id.parse(request.params).id,p);});
  routes.get('/candidates',async request=>ontology.candidates(request.query,await auth.ownerPrincipal(requestHeaders(request))));
  routes.get('/candidates/:id',async request=>ontology.candidate(Id.parse(request.params).id,await auth.ownerPrincipal(requestHeaders(request))));
  routes.post('/candidates',async request=>ontology.propose(request.body,await auth.requireOwnerMutation(requestHeaders(request))));
  routes.post('/candidates/:id/review',async request=>ontology.review(Id.parse(request.params).id,request.body,await auth.requireOwnerMutation(requestHeaders(request))));
  routes.post('/candidates/:id/retract',async request=>ontology.retract(Id.parse(request.params).id,request.body,await auth.requireOwnerMutation(requestHeaders(request))));
  routes.get('/vocabulary',async request=>ontology.vocabulary(await auth.ownerPrincipal(requestHeaders(request))));
  routes.post('/vocabulary',async request=>ontology.publishVocabulary(request.body,await auth.requireOwnerMutation(requestHeaders(request))));
  routes.post('/rebuild',async request=>{const p=await auth.requireOwnerMutation(requestHeaders(request));Empty.parse(request.body);return ontology.rebuild(p);});
 },{prefix:'/api/ontology'});
}
