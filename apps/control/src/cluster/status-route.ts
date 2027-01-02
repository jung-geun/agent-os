import type {FastifyInstance} from 'fastify';
import type {AuthService} from '../auth.ts';
import {requestHeaders} from '../settings.ts';
import {clusterDir} from './membership.ts';
import {readClusterStatus} from './runtime.ts';

export function registerClusterStatus(app: FastifyInstance, auth: Pick<AuthService, 'ownerPrincipal'>, home: string) {
  app.get('/api/cluster/status', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    await auth.ownerPrincipal(requestHeaders(request));
    return readClusterStatus(clusterDir(home));
  });
}
