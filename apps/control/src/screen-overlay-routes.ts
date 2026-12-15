import type {FastifyInstance} from 'fastify';
import {AppError} from '@agent-os/contracts';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {ScreenOverlay} from './screen-overlay.ts';

/** Owner-only (deny-listed for every agent principal in agent-route-policy.ts): a person used a viewer, so the agent should pause. */
export function registerScreenOverlayRoutes(app: FastifyInstance, {overlay, auth}: {overlay: ScreenOverlay; auth: Pick<AuthService, 'requireOwnerMutation'>}) {
  app.post('/api/screen-overlay/human-input', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (currentAgentAuthority()) throw new AppError('forbidden', 'A real owner session is required', 403);
    await auth.requireOwnerMutation(requestHeaders(request));
    return overlay.humanInput(request.body);
  });
}
