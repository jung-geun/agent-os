import type {FastifyInstance} from 'fastify';
import type {AuthService} from './auth.ts';
import type {LibraryMarketplaceService} from './library-marketplace.ts';
import {requestHeaders} from './settings.ts';

/** Owner-only library marketplace routes. Mutations require owner CSRF; the service also rejects delegated agent principals. */
export function registerLibraryMarketplaceRoutes(app:FastifyInstance,{marketplace,auth}:{marketplace:LibraryMarketplaceService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}):void{
 app.get('/api/library-marketplace/sources',async(request,reply)=>{reply.header('cache-control','no-store');return marketplace.listSources(await auth.ownerPrincipal(requestHeaders(request)));});
 app.post('/api/library-marketplace/sources',async(request,reply)=>{const result=await marketplace.addSource(await auth.requireOwnerMutation(requestHeaders(request)),request.body);reply.code(201);return result;});
 app.delete<{Params:{id:string}}>('/api/library-marketplace/sources/:id',async request=>marketplace.removeSource(await auth.requireOwnerMutation(requestHeaders(request)),request.params.id));
 app.post<{Params:{id:string}}>('/api/library-marketplace/sources/:id/sync',async request=>marketplace.sync(await auth.requireOwnerMutation(requestHeaders(request)),request.params.id,request.body??{}));
 app.post<{Params:{id:string}}>('/api/library-marketplace/sources/:id/check',async request=>marketplace.check(await auth.requireOwnerMutation(requestHeaders(request)),request.params.id,request.body??{}));
 app.get('/api/library-marketplace/items',async(request,reply)=>{reply.header('cache-control','no-store');return marketplace.items(await auth.ownerPrincipal(requestHeaders(request)),request.query);});
 app.post('/api/library-marketplace/install',async request=>marketplace.install(await auth.requireOwnerMutation(requestHeaders(request)),request.body));
 app.post<{Params:{id:string}}>('/api/library-marketplace/resources/:id/detach',async request=>marketplace.detach(await auth.requireOwnerMutation(requestHeaders(request)),request.params.id));
 app.get('/api/library-marketplace/resources',async(request,reply)=>{reply.header('cache-control','no-store');return marketplace.resources(await auth.ownerPrincipal(requestHeaders(request)),request.query);});
}
