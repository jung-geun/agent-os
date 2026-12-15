import Fastify from 'fastify';
import type {FastifyInstance} from 'fastify';
import {get} from 'node:http';
import type {ClientRequest,IncomingMessage,ServerResponse} from 'node:http';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {afterEach,beforeEach,test,vi} from 'vitest';
import {hashPassword} from 'better-auth/crypto';
import {AppError} from '@agent-os/contracts';
import {appendEvent} from '@agent-os/db';
import {createAuth} from '../../apps/control/src/auth.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {registerOwnerEventRoutes} from '../../apps/control/src/owner-events.ts';
import {integrationFixture} from './fixtures.ts';
import type {IntegrationFixture} from './fixtures.ts';

let f:IntegrationFixture,app:FastifyInstance,auth:AuthService,base:string,cookie:string;
let pauseAfterFirst=false,pausedResponse:ServerResponse|undefined;
const clients:ClientRequest[]=[];

beforeEach(async()=>{
 f=await integrationFixture();pauseAfterFirst=false;pausedResponse=undefined;
 const password='Synthetic-event-owner-password-123!';
 await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)})`;
 auth=await createAuth(f.config,f.db);
 const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));
 assert.equal(login.status,200);cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
 app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
 app.addHook('onRequest',async(_request,reply)=>{
  if(!pauseAfterFirst)return;
  pausedResponse=reply.raw;const write=reply.raw.write.bind(reply.raw);
  // Real bytes are delivered; only drain timing is controlled to suspend a batch.
  vi.spyOn(reply.raw,'write').mockImplementation((chunk:string)=>{const accepted=write(chunk);return chunk.includes('queued-first-frame')?false:accepted;});
 });
 registerOwnerEventRoutes(app,{auth,db:f.db});base=await app.listen({host:'127.0.0.1',port:0});
});
afterEach(async()=>{for(const client of clients.splice(0))client.destroy();await app?.close();vi.restoreAllMocks();await f?.close();});

async function openEvents(){
 const connected=Promise.withResolvers<IncomingMessage>(),ended=Promise.withResolvers<void>();
 let text='';const waiting=new Map<string,PromiseWithResolvers<void>>();
 const client=get(base+'/api/events',{headers:{cookie}},response=>{
  response.setEncoding('utf8');response.on('data',(chunk:string)=>{text+=chunk;for(const [marker,waiter]of waiting)if(text.includes(marker)){waiting.delete(marker);waiter.resolve();}});
  response.on('error',()=>ended.resolve());response.once('end',()=>ended.resolve());response.once('close',()=>ended.resolve());connected.resolve(response);
 });
 clients.push(client);client.on('error',connected.reject);const response=await connected.promise;
 return {response,ended:ended.promise,get text(){return text;},until(marker:string){if(text.includes(marker))return Promise.resolve();const waiter=Promise.withResolvers<void>();waiting.set(marker,waiter);return waiter.promise;}};
}
async function recover(){
 const origin='http://127.0.0.1:'+f.config.controlPort;
 const response=await auth.handler(new Request(origin+'/api/owner/recover',{method:'POST',headers:{host:new URL(origin).host,origin,'content-type':'application/json'},body:JSON.stringify({newUsername:'Reset.Event.Owner',password:'Synthetic-new-event-password-123!',secret:await f.store.get('recovery-secret')})}),{remoteAddress:'127.0.0.1'});
 assert.equal(response.status,200);
}

test('an already-open owner stream closes after recovery without receiving later events',async()=>{
 await appendEvent(f.db.sql,{type:'test.event',payload:{marker:'visible-before-recovery'}});
 const stream=await openEvents();assert.equal(stream.response.statusCode,200);await stream.until('visible-before-recovery');
 await recover();await appendEvent(f.db.sql,{type:'test.event',payload:{marker:'private-after-recovery'}});
 const outcome=await Promise.race([stream.ended.then(()=>'closed'),stream.until('private-after-recovery').then(()=>'leaked'),delay(2500).then(()=>'timeout')]);
 assert.equal(outcome,'closed','A revoked session must not retain its existing event stream');assert.ok(!stream.text.includes('private-after-recovery'));
 const denied=await openEvents();assert.equal(denied.response.statusCode,401);
});

test('recovery during backpressure stops the remaining events from an already-fetched batch',async()=>{
 await appendEvent(f.db.sql,{type:'test.event',payload:{marker:'queued-first-frame'}});
 await appendEvent(f.db.sql,{type:'test.event',payload:{marker:'private-queued-second-frame'}});
 pauseAfterFirst=true;const stream=await openEvents();await stream.until('queued-first-frame');assert.ok(pausedResponse);
 await recover();pausedResponse.emit('drain');
 const outcome=await Promise.race([stream.ended.then(()=>'closed'),stream.until('private-queued-second-frame').then(()=>'leaked'),delay(2500).then(()=>'timeout')]);
 assert.equal(outcome,'closed');assert.ok(!stream.text.includes('private-queued-second-frame'));
});

test('an idle stream is closed on recovery rather than keeping a revoked session alive',async()=>{
 const stream=await openEvents();await stream.until(': keepalive');await recover();
 assert.equal(await Promise.race([stream.ended.then(()=>'closed'),delay(2500).then(()=>'timeout')]),'closed');
});


test('a stalled reader is revoked even when transport never drains',async()=>{
 await appendEvent(f.db.sql,{type:'test.event',payload:{marker:'queued-first-frame'}});
 pauseAfterFirst=true;const stream=await openEvents();await stream.until('queued-first-frame');await recover();
 assert.equal(await Promise.race([stream.ended.then(()=>'closed'),delay(2500).then(()=>'timeout')]),'closed');
});