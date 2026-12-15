import type {ServerResponse} from 'node:http';
import type {FastifyInstance, FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {
  SHARED_DESKTOP_MAX_BODY,
  SHARED_DESKTOP_MAX_PRESENCE_BODY,
  redactSharedDesktopForScreen,
  type SharedDesktopSnapshot,
} from '@agent-os/contracts/shared-desktop';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {SharedDesktopEventName, SharedDesktopIdentity, SharedDesktopService} from './shared-desktop.ts';

/** A stream whose client stops reading beyond this backlog is dropped and must reconnect. */
const MAX_STREAM_BACKLOG = 256 * 1024;
/** Owner sessions are re-validated on this cadence; logout/expiry stops delivery. */
const OWNER_RECHECK_MS = 5_000;
const HEARTBEAT_MS = 15_000;

type SharedAuth = Pick<AuthService, 'ownerPrincipal' | 'requireOwnerMutation'>;

/**
 * Owner sessions (owner+CSRF for writes) or agent screen principals. Agent
 * principals are projected as owner-shaped resource principals elsewhere,
 * so they are classified first and never receive owner kind here.
 */
async function sharedIdentity(request: FastifyRequest, auth: SharedAuth, mutation: boolean): Promise<SharedDesktopIdentity> {
  const agent = currentAgentAuthority();
  if (agent) {
    if (agent.purpose !== 'screen') throw new AppError('forbidden', 'Only the owner or an agent screen can use the shared display', 403);
    return {kind: 'screen', id: 'agent:' + agent.actor.kind + ':' + agent.actor.id};
  }
  const headers = requestHeaders(request);
  const principal = await (mutation ? auth.requireOwnerMutation(headers) : auth.ownerPrincipal(headers));
  return {kind: 'owner', id: principal.id};
}

function visible(snapshot: SharedDesktopSnapshot, identity: SharedDesktopIdentity): SharedDesktopSnapshot {
  return identity.kind === 'owner' ? snapshot : {revision: snapshot.revision, document: redactSharedDesktopForScreen(snapshot.document)};
}

export function registerSharedDesktopRoutes(
  app: FastifyInstance,
  {shared, auth, ownerRecheckMs = OWNER_RECHECK_MS}: {shared: SharedDesktopService; auth: SharedAuth; ownerRecheckMs?: number},
) {
  const streams = new Set<ServerResponse>();
  app.get('/api/shared-desktop', async (request, reply) => {
    const identity = await sharedIdentity(request, auth, false);
    reply.header('cache-control', 'no-store');
    return visible(await shared.load(), identity);
  });
  app.get('/api/shared-desktop/events', async (request, reply) => {
    const identity = await sharedIdentity(request, auth, false);
    const {clientId} = z.object({clientId: z.uuid()}).strict().parse(request.query);
    const headers = requestHeaders(request);
    const stream = reply.raw;
    let closed = false;
    let leave = () => {};
    const disconnect = () => {
      if (!stream.destroyed) stream.destroy();
    };
    stream.once('close', () => {
      closed = true;
      leave();
      streams.delete(stream);
    });
    const write = (event: string, data: unknown) => {
      if (closed) return;
      if (stream.writableLength > MAX_STREAM_BACKLOG) throw new Error('Shared desktop stream is not draining');
      stream.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    };
    // Join before loading so no committed revision can fall between the
    // initial snapshot and live delivery; events wait until headers exist.
    const pending: [string, unknown][] = [];
    let ready = false;
    const send = (event: SharedDesktopEventName, data: unknown) => {
      const payload = event === 'snapshot' ? visible(data as SharedDesktopSnapshot, identity) : data;
      if (ready) write(event, payload);
      else if (pending.length < 64) pending.push([event, payload]);
      else throw new Error('Shared desktop stream did not start');
    };
    leave = shared.join(clientId, identity, send, disconnect);
    let initial: SharedDesktopSnapshot;
    try {
      initial = visible(await shared.load(), identity);
    } catch (error) {
      leave();
      throw error;
    }
    if (closed) return;
    reply.hijack();
    stream.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no'});
    streams.add(stream);
    write('snapshot', initial);
    ready = true;
    for (const [event, payload] of pending.splice(0)) write(event, payload);
    const heartbeat = setInterval(() => {
      try {
        write('ping', {});
      } catch {
        disconnect();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();
    let checking = false;
    const recheck =
      identity.kind === 'owner'
        ? setInterval(() => {
            if (checking || closed) return;
            checking = true;
            // A cookie authenticated at connect time is not authority for later deliveries.
            void auth
              .ownerPrincipal(headers)
              .catch(disconnect)
              .finally(() => {
                checking = false;
              });
          }, ownerRecheckMs)
        : undefined;
    recheck?.unref();
    stream.once('close', () => {
      clearInterval(heartbeat);
      clearInterval(recheck);
    });
  });
  app.post('/api/shared-desktop/operations', {bodyLimit: SHARED_DESKTOP_MAX_BODY}, async (request, reply) => {
    const identity = await sharedIdentity(request, auth, true);
    reply.header('cache-control', 'no-store');
    return visible(await shared.applyOperations(identity, request.body), identity);
  });
  app.post('/api/shared-desktop/presence', {bodyLimit: SHARED_DESKTOP_MAX_PRESENCE_BODY}, async (request, reply) => {
    const identity = await sharedIdentity(request, auth, true);
    reply.header('cache-control', 'no-store');
    return {peers: shared.setPresence(identity, request.body)};
  });
  app.addHook('preClose', async () => {
    await shared.close();
    for (const stream of streams) stream.destroy();
    streams.clear();
  });
}
