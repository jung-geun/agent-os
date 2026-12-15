import type {FastifyInstance} from 'fastify';
import {definePlugin} from '../../plugin-host.ts';
import type {AuthService} from '../../auth.ts';
import type {DockerProxyService} from '../../docker-proxy.ts';
import type {DockerHostService} from '../../docker-host.ts';
import {registerDockerRoutes} from '../../docker-routes.ts';
import {registerDockerHostRoutes} from '../../docker-host-routes.ts';

/*
 * Docker plugin (docs/plugins.md §8.1, legacy wrapper): the Docker Desktop app and its routes exactly as before. The services stay in
 * core (the proxy is also the sandbox gateway of old Docker agents); the plugin only mounts the owner routes onto them.
 * Control passes the capability service `docker` = DockerPluginService at PluginHost construction (integration, see report).
 */
export interface DockerPluginService {
 /** The tenant proxy (`/api/docker`, `/api/docker/action`); it stays alive when the plugin is off. */
 proxy:DockerProxyService;
 /** Builds the host console service (engines, endpoints, prune). Called once per activation. */
 createHost():DockerHostService;
}

/*
 * The plugin host already ran the owner check of every route (404 off, 403 agent credential or delegated owner, CSRF for changes),
 * so the legacy registrars receive an `auth` that only vouches for that check.
 */
const checkedByHost={
 ownerPrincipal:async()=>({kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]}),
 requireOwnerMutation:async()=>({kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]})
} as unknown as AuthService;

export default definePlugin({
 activate(ctx){
  const docker=ctx.service<DockerPluginService>('docker');
  const app=ctx.routes as unknown as FastifyInstance;
  registerDockerRoutes(app,{docker:docker.proxy,auth:checkedByHost});
  registerDockerHostRoutes(app,{docker:docker.createHost(),auth:checkedByHost});
 }
});
