import Fastify from 'fastify';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {CliComposerStatus} from '@agent-os/contracts/cli-composer';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {ComposerStatusReader,parseAheadBehind,registerCliComposerRoutes,type CliComposerSource} from '../../apps/control/src/cli-composer-routes.ts';

const session='11111111-1111-4111-8111-111111111111',connectionId='22222222-2222-4222-8222-222222222222';
const now=Date.parse('2030-01-01T00:00:00Z'),email='owner@example.test';
const gitText='# branch.oid 0123456789abcdef0123456789abcdef01234567\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 aaaa aaaa a.txt\n? new.txt\n';
const connection={id:connectionId,label:email,providerId:'anthropic',methodId:'import-oauth',status:'configured',models:[{id:'claude-sonnet-5-6',name:'Claude Sonnet 5.6'}],
 account:{state:'ok',usage:{checkedAt:new Date(now).toISOString(),fiveHour:{usedPercent:40,resetsAt:now/1000+3600}}}};

function source(over:Record<string,unknown>={}){
 const agent={
  getSession:async(id:string)=>{if(id!==session)throw new AppError('not_found','no conversation',404);return {connectionId,model:'claude-sonnet-5-6',permissionMode:'ask',createdAt:new Date(now-60_000).toISOString()};},
  status:async()=>({config:{connectionId,model:'claude-sonnet-5-6',effort:'low',compactAt:null}}),
  lastSeq:async()=>1,
  sideCommand:async()=>({effort:{reasoning:true,effective:'low'}}),
  context:async()=>({contextWindow:1000,contextTokens:250,compaction:{thresholdTokens:800,auto:true},model:{id:'claude-sonnet-5-6',name:'Claude Sonnet 5.6'},workspace:{root:'/work/app',home:'/work',git:{root:'/work/app',branch:'main',detached:false}}}),
  sessionUsage:async()=>({entries:[{total:{cost:0.5},subscription:true}]}),
  ...over,
 };
 const git=vi.fn(async()=>({code:0,stdout:gitText,stderr:'',timedOut:false,truncated:false}));
 return {agent,git,value:{agent,models:{connections:async()=>({items:[connection]})},git,now:()=>now,limits:{pieceMs:200}} as unknown as CliComposerSource};
}

const apps:ReturnType<typeof Fastify>[]=[];
afterEach(async()=>{await Promise.all(apps.splice(0).map(app=>app.close()));});

describe('GET /api/cli/composer-status',()=>{
 it('is refused before anything is read when the CLI check fails, and is denied to agents',async()=>{
  const {value}=source(),read=vi.fn(value.agent.status),app=Fastify();apps.push(app);
  registerCliComposerRoutes(app,{...value,agent:{...value.agent,status:read} as never,local:()=>{throw new AppError('unauthorized','CLI token required',401);}});
  expect((await app.inject('/api/cli/composer-status')).statusCode).toBeGreaterThanOrEqual(400);
  expect(read).not.toHaveBeenCalled();
  expect(agentRoutePolicy('GET','/api/cli/composer-status')).toBe('deny');
 });
 it('gives provider, quota, context, model, git and session, and never the account e-mail',async()=>{
  const {value,git}=source(),app=Fastify();apps.push(app);
  registerCliComposerRoutes(app,{...value,local:()=>undefined});
  const response=await app.inject('/api/cli/composer-status?session='+session);
  expect(response.statusCode).toBe(200);
  expect(response.body).not.toContain(email);
  const status=CliComposerStatus.parse(response.json());
  expect(status.providers).toHaveLength(1);
  expect(status.providers![0]).toMatchObject({accounts:1,current:true});
  expect(status.quota?.windows[0]).toMatchObject({usedPercent:40});
  expect(status.context).toEqual({tokens:250,window:1000,compactAtTokens:800,auto:true});
  expect(status.model).toMatchObject({id:'claude-sonnet-5-6',effort:'low'});
  expect(status.git).toMatchObject({branch:'main',detached:false,ahead:2,behind:1});
  expect(status.git!.dirty).toBeGreaterThan(0);
  expect(status.mode).toBe('ask');
  // A second read right after shares the answer.
  await app.inject('/api/cli/composer-status?session='+session);
  expect(git).toHaveBeenCalledTimes(1);
  expect((await app.inject('/api/cli/composer-status?session=nope')).statusCode).toBeGreaterThanOrEqual(400);
 });
 it('leaves out a part that fails or is late instead of failing the answer',async()=>{
  const {value}=source({context:async()=>{throw new Error('broken');},sessionUsage:()=>new Promise(()=>undefined)});
  const status=await new ComposerStatusReader(value).read(session);
  expect(status.context).toBeUndefined();
  expect(status.git).toBeUndefined();
  expect(status.model).toMatchObject({id:'claude-sonnet-5-6'});
  expect(status.session).toMatchObject({cost:null});
  expect(status.providers).toHaveLength(1);
 });
 it('reads commits ahead and behind, or null without an upstream',()=>{
  expect(parseAheadBehind(gitText)).toEqual({ahead:2,behind:1});
  expect(parseAheadBehind('# branch.head main\n')).toBeNull();
 });
});
