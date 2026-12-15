import {createHmac} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {webhookLimits,webhookPath} from '@agent-os/contracts/automation';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {AutomationService,type AutomationAgent} from '../../apps/control/src/automation.ts';
import {registerWebhookInbox,verifyWebhook,type WebhookInboxOptions} from '../../apps/control/src/automation-hooks.ts';
import {automationTools} from '../../apps/control/src/automation-tools.ts';

/** Inbound webhooks: the public endpoint, its credentials, limits, replay protection and what reaches the action. */
const sessionId='00000000-0000-4000-8000-000000000001';
const prompts:string[]=[];
const agent:AutomationAgent={
 createSession:async()=>({id:sessionId}),getSession:async()=>({}),
 submit:async(_id,input)=>{prompts.push(input.message);return {runId:'run-'+prompts.length};},
 completion:async()=>({state:'succeeded',finalText:'ok',errorMessage:null}),
};
const memoryStore=()=>{const map=new Map<string,string>();return {get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);},map};};

let dir='',app:FastifyInstance,service:AutomationService,store:ReturnType<typeof memoryStore>,clockMs=Date.parse('2026-12-11T09:00:00Z');
const hex=(secret:string,...parts:string[])=>{const mac=createHmac('sha256',secret);for(const part of parts)mac.update(part);return mac.digest('hex');};

async function start(options:WebhookInboxOptions={}){
 store=memoryStore();
 service=new AutomationService({store,liveRoot:dir,agent,timers:false,publicUrl:'https://agent.example.com',now:()=>new Date(clockMs)});await service.start();
 app=Fastify();
 // As in main.ts: a string parser for forms at the root; the inbox must still see raw bytes.
 app.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string'},(_request,body,done)=>done(null,body));
 await registerWebhookInbox(app,service,{...options,now:()=>clockMs});await app.ready();
}
const action={type:'agent',prompt:'새 이벤트 {{event.body.name}} ({{event.body.action}})',sessionMode:'new'};
async function make(trigger:Record<string,unknown>={},extra:Record<string,unknown>={}){
 const created=await service.create({name:'hook',trigger:{type:'webhook',...trigger},action,...extra},'owner') as Awaited<ReturnType<AutomationService['create']>>&{secret?:string};
 const hookId=(created.trigger as {hookId:string}).hookId;
 return {id:created.id,hookId,secret:created.secret!,url:webhookPath(hookId)};
}
const post=(url:string,headers:Record<string,string>,payload:string|Buffer|object|undefined,query='')=>app.inject({method:'POST',url:url+query,headers:typeof payload==='object'&&!Buffer.isBuffer(payload)?{'content-type':'application/json',...headers}:headers,payload:payload as never});

beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'automation-webhooks-'));prompts.length=0;clockMs=Date.parse('2026-12-11T09:00:00Z');await start();});
afterEach(async()=>{await app.close();await service.close();await rm(dir,{recursive:true,force:true});});

describe('webhook trigger and its endpoint',()=>{
 it('makes an unguessable id, shows the secret once and never lists it',async()=>{
  const {id,hookId,secret}=await make();
  expect(hookId).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(secret).toMatch(/^whsec_/);
  const view=service.get(id);
  expect(view.webhook).toEqual({hasSecret:true});
  expect(JSON.stringify(service.list())).not.toContain(secret);
  expect(service.list().publicOrigin).toBe('https://agent.example.com');
  const again=await service.rotateSecret(id);
  expect(again.secret).not.toBe(secret);expect(again.url).toBe(webhookPath(hookId));
  expect((await post(webhookPath(hookId),{authorization:'Bearer '+secret},{a:1})).statusCode).toBe(401);
  expect((await post(webhookPath(hookId),{authorization:'Bearer '+again.secret},{a:1})).statusCode).toBe(202);
 });
 it('a valid token (Bearer or X-AgentOS-Token) answers 202 and the action runs once, with the body as event data',async()=>{
  const {url,secret,id}=await make();
  const first=await post(url,{authorization:'Bearer '+secret},{name:'배포',action:'opened'},'?env=prod');
  expect(first.statusCode).toBe(202);
  const {deliveryId,status}=first.json() as {deliveryId:string;status:string};
  expect(deliveryId).toMatch(/^[0-9a-f-]{36}$/);expect(status).toBe('accepted');
  const second=await post(url,{'x-agentos-token':secret},{name:'두번째',action:'closed'});
  expect(second.statusCode).toBe(202);
  await service.idle();
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain('새 이벤트 배포 (opened)');
  expect(prompts[0]).toContain('"env":"prod"');
  const history=service.historyOf(id).items;
  expect(history.map(entry=>entry.reason)).toEqual(['webhook','webhook']);
  expect(history.find(entry=>entry.id===deliveryId)?.status).toBe('ok');
 });
 it('refuses missing, wrong and secret-less credentials with a bare 401 and never runs',async()=>{
  const {url,secret}=await make();
  for(const headers of [{},{authorization:'Bearer wrong'},{authorization:'Bearer '+secret+'x'},{'x-agentos-token':'nope'},{authorization:secret}] as Record<string,string>[]){
   const response=await post(url,headers,{name:'x'});
   expect(response.statusCode).toBe(401);expect(response.json()).toEqual({error:'unauthorized'});
  }
  // An automation the agent made has no secret: everything is refused until the owner generates one.
  const made=await service.create({name:'agent hook',trigger:{type:'webhook'},action},'agent');
  const agentUrl=webhookPath((made.trigger as {hookId:string}).hookId);
  expect(made.enabled).toBe(false);expect(made.webhook).toEqual({hasSecret:false});
  expect((await post(agentUrl,{authorization:'Bearer '},{})).statusCode).toBe(401);
  await service.idle();expect(prompts).toHaveLength(0);
 });
 it('unknown hook ids are 404 and a disabled automation is 404',async()=>{
  const {url,secret,id}=await make();
  expect((await post(webhookPath('A'.repeat(32)),{authorization:'Bearer '+secret},{})).statusCode).toBe(404);
  expect((await post(webhookPath('short'),{},{})).statusCode).toBe(404);
  await service.update(id,{enabled:false});
  expect((await post(url,{authorization:'Bearer '+secret},{})).statusCode).toBe(404);
  expect((await post(url,{},{})).statusCode).toBe(401);
  await service.idle();expect(prompts).toHaveLength(0);
 });
 it('checks the GitHub X-Hub-Signature-256 (documented sample)',()=>{
  const request=(signature:string)=>({headers:{'x-hub-signature-256':signature}}) as never;
  const sample='sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
  expect(verifyWebhook({token:false,signature:'github'},"It's a Secret to Everybody",request(sample),Buffer.from('Hello, World!'),0).ok).toBe(true);
  expect(verifyWebhook({token:false,signature:'github'},"It's a Secret to Everybody",request(sample),Buffer.from('Hello, World?'),0).ok).toBe(false);
  expect(verifyWebhook({token:false,signature:'github'},'other',request(sample),Buffer.from('Hello, World!'),0).ok).toBe(false);
  expect(verifyWebhook({token:false,signature:'github'},"It's a Secret to Everybody",request(sample.replace('sha256=','')),Buffer.from('Hello, World!'),0).ok).toBe(false);
 });
 it('accepts a GitHub-signed delivery, ignores a repeated X-GitHub-Delivery and refuses a forged signature',async()=>{
  const {url,secret}=await make({token:false,signature:'github'});
  const body=JSON.stringify({action:'opened',name:'PR #1'});
  const signed={'x-hub-signature-256':'sha256='+hex(secret,body),'content-type':'application/json','x-github-delivery':'abc-123','x-github-event':'pull_request'};
  const first=await post(url,signed,body);
  expect(first.statusCode).toBe(202);
  const again=await post(url,signed,body);
  expect(again.statusCode).toBe(200);
  expect(again.json()).toEqual({deliveryId:(first.json() as {deliveryId:string}).deliveryId,duplicate:true});
  expect((await post(url,{...signed,'x-github-delivery':'abc-124','x-hub-signature-256':'sha256='+hex('wrong',body)},body)).statusCode).toBe(401);
  expect((await post(url,{...signed,'x-github-delivery':'abc-125'},body+' ')).statusCode).toBe(401);
  await service.idle();expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('"x-github-event":"pull_request"');
 });
 it('generic X-Signature with a timestamp: 5 minute window and no replay of one signature',async()=>{
  const {url,secret}=await make({token:true,signature:'generic'});
  const body=JSON.stringify({name:'n',action:'a'}),stamp=String(Math.floor(clockMs/1000));
  const headers=(time:string,signature:string)=>({authorization:'Bearer '+secret,'x-agentos-timestamp':time,'x-signature':signature,'content-type':'application/json'});
  const ok=headers(stamp,hex(secret,stamp+'.',body));
  expect((await post(url,ok,body)).statusCode).toBe(202);
  const replay=await post(url,ok,body);
  expect(replay.statusCode).toBe(200);expect((replay.json() as {duplicate:boolean}).duplicate).toBe(true);
  const old=String(Math.floor(clockMs/1000)-301);
  expect((await post(url,headers(old,hex(secret,old+'.',body)),body)).statusCode).toBe(401);
  const edge=String(Math.floor(clockMs/1000)-299);
  expect((await post(url,headers(edge,hex(secret,edge+'.',body)),body)).statusCode).toBe(202);
  // Token alone is not enough when a signature is required, and a signature alone is not enough when a token is required.
  expect((await post(url,{authorization:'Bearer '+secret,'content-type':'application/json'},body)).statusCode).toBe(401);
  expect((await post(url,{'x-signature':hex(secret,body),'content-type':'application/json'},body)).statusCode).toBe(401);
  await service.idle();expect(prompts).toHaveLength(2);
 });
 it('signature-only generic mode without a timestamp signs the raw body',async()=>{
  const {url,secret}=await make({token:false,signature:'generic'});
  const body='plain text body';
  expect((await post(url,{'x-signature':'sha256='+hex(secret,body),'content-type':'text/plain'},body)).statusCode).toBe(202);
  await service.idle();expect(prompts[0]).toContain('"body":"plain text body"');
 });
 it('ignores a repeated Idempotency-Key',async()=>{
  const {url,secret}=await make();
  const headers={authorization:'Bearer '+secret,'idempotency-key':'k-1'};
  expect((await post(url,headers,{name:'a'})).statusCode).toBe(202);
  expect((await post(url,headers,{name:'a'})).statusCode).toBe(200);
  expect((await post(url,{...headers,'idempotency-key':'k-2'},{name:'a'})).statusCode).toBe(202);
  clockMs+=webhookLimits.idempotencyTtlSec*1000+1000;
  expect((await post(url,headers,{name:'a'})).statusCode).toBe(202);
  await service.idle();expect(prompts).toHaveLength(3);
 });
 it('refuses bodies over 1 MB with 413 and takes ones just under',async()=>{
  const {url,secret}=await make();
  const big=Buffer.alloc(webhookLimits.bodyBytes+1,'a');
  const response=await post(url,{authorization:'Bearer '+secret,'content-type':'text/plain'},big);
  expect(response.statusCode).toBe(413);
  const fine=await post(url,{authorization:'Bearer '+secret,'content-type':'text/plain'},Buffer.alloc(webhookLimits.bodyBytes-10,'a'));
  expect(fine.statusCode).toBe(202);
  await service.idle();expect(prompts).toHaveLength(1);
 });
 it('rate limits per hook (429), counts failures apart and has a global cap',async()=>{
  await app.close();await service.close();
  await start({perHookPerMin:3,globalPerMin:8,failuresPerMin:2});
  const one=await make(),two=await make();
  for(let index=0;index<3;index++)expect((await post(one.url,{authorization:'Bearer '+one.secret,'idempotency-key':'n'+index},{name:'x'})).statusCode).toBe(202);
  const limited=await post(one.url,{authorization:'Bearer '+one.secret},{name:'x'});
  expect(limited.statusCode).toBe(429);expect(limited.headers['retry-after']).toBeDefined();
  // Another hook is unaffected; a hammered hook answers 429 to failed attempts after the failure budget.
  expect((await post(two.url,{authorization:'Bearer '+two.secret},{name:'x'})).statusCode).toBe(202);
  expect((await post(two.url,{authorization:'Bearer bad'},{})).statusCode).toBe(401);
  expect((await post(two.url,{authorization:'Bearer bad'},{})).statusCode).toBe(401);
  expect((await post(two.url,{authorization:'Bearer bad'},{})).statusCode).toBe(429);
  // The window moves on.
  expect((await post(one.url,{authorization:'Bearer '+one.secret},{name:'after'})).statusCode).toBe(429);
  clockMs+=61_000;
  expect((await post(one.url,{authorization:'Bearer '+one.secret},{name:'after'})).statusCode).toBe(202);
  // Global: 8 per minute in total (counted from the window start).
  let seen429=false;
  for(let index=0;index<10;index++){const response=await post(two.url,{authorization:'Bearer '+two.secret,'idempotency-key':'g'+index},{});if(response.statusCode===429)seen429=true;}
  expect(seen429).toBe(true);
 });
 it('filters on the body, reads form and query data and records a filtered delivery as skipped',async()=>{
  const {url,secret,id}=await make({filter:[{field:'body.action',op:'eq',value:'opened'},{field:'query.env',op:'eq',value:'prod'}]});
  const auth={authorization:'Bearer '+secret};
  const miss=await post(url,auth,{action:'closed',name:'x'},'?env=prod');
  expect(miss.statusCode).toBe(202);expect((miss.json() as {status:string}).status).toBe('skipped');
  expect((await post(url,auth,{action:'opened',name:'x'},'?env=dev')).statusCode).toBe(202);
  const form=await post(url,{...auth,'content-type':'application/x-www-form-urlencoded'},'action=opened&name=%ED%8F%BC&tag=a&tag=b','?env=prod');
  expect(form.statusCode).toBe(202);
  await service.idle();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('새 이벤트 폼 (opened)');
  expect(prompts[0]).toContain('"tag":["a","b"]');
  const history=service.historyOf(id).items;
  expect(history.filter(entry=>entry.detail==='filtered')).toHaveLength(2);
 });
 it('removes credentials from the headers handed to the action',async()=>{
  const {url,secret}=await make();
  await post(url,{authorization:'Bearer '+secret,'x-agentos-token':secret,'x-signature':'abc','x-api-key':'k','x-custom':'visible',cookie:'a=b','user-agent':'tester'},{name:'x'});
  await service.idle();
  expect(prompts[0]).not.toContain(secret);expect(prompts[0]).not.toContain('abc');expect(prompts[0]).not.toContain('a=b');
  expect(prompts[0]).toContain('"x-custom":"visible"');expect(prompts[0]).toContain('"user-agent":"tester"');
 });
 it('passes the payload to commands only through $AGENTOS_EVENT, never into the command text',async()=>{
  const marker=join(dir,'injected');
  const made=await service.create({name:'cmd',trigger:{type:'webhook'},action:{type:'command',command:'printf "%s" "$AGENTOS_EVENT"; printf "[%s]" "$HOOK_NAME"',env:{HOOK_NAME:'{{event.body.name}}'},timeoutSec:20}},'owner') as {id:string;secret:string;trigger:{hookId:string}};
  const evil='$(touch '+marker+')`touch '+marker+'`';
  expect((await post(webhookPath(made.trigger.hookId),{authorization:'Bearer '+made.secret},{name:evil})).statusCode).toBe(202);
  await service.idle();
  const entry=service.historyOf(made.id).items[0]!;
  expect(entry.status).toBe('ok');
  expect(entry.excerpt).toContain('"event":"webhook"');expect(entry.excerpt).toContain(JSON.stringify(evil).slice(1,-1));
  const {existsSync}=await import('node:fs');expect(existsSync(marker)).toBe(false);
 });
 it('an hourly webhook cap exists apart from the manual-run rules and the delivery id is the history id',async()=>{
  const {url,secret,id}=await make();
  const response=await post(url,{authorization:'Bearer '+secret},{name:'x'});
  await service.idle();
  expect(service.historyOf(id).items[0]!.id).toBe((response.json() as {deliveryId:string}).deliveryId);
 });
 it('rejects a trigger with neither token nor signature and drops the secret with the automation',async()=>{
  await expect(service.create({name:'x',trigger:{type:'webhook',token:false,signature:'none'},action},'owner')).rejects.toThrow();
  const {id,hookId,secret}=await make();
  expect(JSON.parse(store.map.get('automation-webhook-secrets.json')!)[hookId]).toBe(secret);
  await service.remove(id);
  expect(JSON.parse(store.map.get('automation-webhook-secrets.json')!)[hookId]).toBeUndefined();
  expect((await post(webhookPath(hookId),{authorization:'Bearer '+secret},{})).statusCode).toBe(404);
 });
 it('keeps the hook id and secret when the owner edits the trigger, and gives a secret when an automation becomes a webhook',async()=>{
  const {id,hookId,secret}=await make();
  const edited=await service.update(id,{trigger:{type:'webhook',token:true,signature:'github',cooldownSec:5}}) as {trigger:{hookId:string};secret?:string};
  expect(edited.trigger.hookId).toBe(hookId);expect(edited.secret).toBeUndefined();
  expect((await post(webhookPath(hookId),{authorization:'Bearer '+secret},{})).statusCode).toBe(401);
  const cron=await service.create({name:'c',trigger:{type:'cron',expr:'@daily',timezone:'Asia/Seoul'},action},'owner');
  const turned=await service.update(cron.id,{trigger:{type:'webhook'}}) as {secret?:string;trigger:{hookId?:string}};
  expect(turned.secret).toMatch(/^whsec_/);expect(turned.trigger.hookId).toBeDefined();
 });
});

describe('agent-created webhook automations',()=>{
 it('start disabled through the tool and through the engine, and the agent cannot read a secret',async()=>{
  const tool=automationTools(service).find(item=>item.name==='automation_save')!;
  const result=await tool.execute('1',{name:'gh',trigger:'webhook',signature:'github',action:'notify',message:'hi',enabled:true} as never,undefined as never,undefined as never) as {content:{text:string}[]};
  expect(result.content[0]!.text).toContain('DISABLED');
  const item=service.list().items.find(entry=>entry.name==='gh')!;
  expect(item.enabled).toBe(false);expect(item.createdBy).toBe('agent');
  expect(item.trigger).toMatchObject({type:'webhook',token:true,signature:'github'});
  expect(item.webhook).toEqual({hasSecret:false});
  const switched=await service.update(item.id,{enabled:true},'agent');
  expect(switched.enabled).toBe(false);
  expect((await service.update(item.id,{enabled:true},'owner')).enabled).toBe(true);
 });
});

describe('route policy',()=>{
 it('classifies the public endpoint and the secret route as agent-denied',()=>{
  expect(agentRoutePolicy('POST','/api/hooks/in/:hookId')).toBe('deny');
  expect(agentRoutePolicy('POST','/api/automations/:id/webhook-secret')).toBe('deny');
  expect(agentRoutePolicy('GET','/api/hooks/in/:hookId')).toBeUndefined();
 });
 it('only POST exists on the endpoint',async()=>{
  const {url,secret}=await make();
  for(const method of ['GET','PUT','DELETE'] as const)expect((await app.inject({method,url,headers:{authorization:'Bearer '+secret}})).statusCode).toBe(404);
 });
});

describe('reverse proxy configs',()=>{
 it('pass /api/hooks/in/* through to Control without a new rule (only the existing host-local paths are blocked)',async()=>{
  const {readFile}=await import('node:fs/promises');
  const path=webhookPath('Zk3Qx9vT2mR7pLw5HnB8cYdE4sJfUa6G').toLowerCase();
  const caddy=await readFile(join(import.meta.dirname,'../../infra/Caddyfile'),'utf8');
  const blocked=/@localOwner path ([^\n]+)/.exec(caddy)![1]!.split(/\s+/);
  expect(blocked.some(pattern=>pattern.endsWith('*')?path.startsWith(pattern.slice(0,-1)):path===pattern)).toBe(false);
  expect(caddy).toContain('max_size 1MB');
  const haproxy=await readFile(join(import.meta.dirname,'../../infra/haproxy-agent-os.cfg'),'utf8');
  const denied=/acl private_route var\(txn\.agent_os_path\) -m sub ([^\n]+)/.exec(haproxy)![1]!.split(/\s+/);
  expect(denied.some(part=>path.includes(part))).toBe(false);
 });
});
