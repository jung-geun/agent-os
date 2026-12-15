import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it,vi} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {KnowledgeGrantList,OwnerMemoryOverview,OwnerWikiOverview,WikiLint} from '@agent-os/contracts/memory-view';
import type {KnowledgeService} from '@agent-os/knowledge';
import {registerLocalMemoryRoutes} from '../../apps/control/src/memory-routes-local.ts';
import {registerKnowledgeRoutes} from '../../apps/control/src/knowledge-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {MemoryOverviewContents,WikiHealthContents,WikiIndexContents,WikiLinksContents,memoryExcerpt} from '../../apps/web/src/memory.tsx';

const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const revision='a'.repeat(64);
const counts={broken_link:0,orphan_relation:0,orphan_page:0,lineage:0,invalid_source:0,source_changed:0,stale_page:0};
const lint=(overrides:Partial<WikiLint>={})=>WikiLint.parse({generated_at:new Date().toISOString(),vault_state:'ready',reconciliation_generation:3,reconciliation_completed_at:null,counts,items:[],limit:1000,capped:false,stale_after_days:180,stale_unknown_count:0,...overrides});
const wiki=(overrides:Partial<OwnerWikiOverview>={})=>OwnerWikiOverview.parse({
 index:{format:'derived',materialized:false,generated_at:new Date().toISOString(),reconciliation_generation:3,page_count:1,relation_count:0,limit:2000,capped:false,categories:[{category:'concept',count:1,pages:[{id:randomUUID(),path:'AgentOS/records/x.md',title:'Release plan',category:'concept',summary:'Ship on Friday <img src=x onerror=alert(1)>',updated_at:null,links_out:0,links_in:2}]}]},
 lint:lint(),links:{items:[],limit:500,capped:false},proposals:{pending:2,promoting:0},...overrides});

describe('owner memory window: the Main memory as a wiki',()=>{
 it('shows literal plaintext excerpts and never a per-agent memory section',()=>{
  const shared=OwnerMemoryOverview.parse({source:'live',state:'ready',completeness:'complete',limit:1000,capped:false,total:1,excluded_count:0,unconfirmed_count:0,pending_operation_count:0,results:[{memory_id:'saved',text:'Prefer short replies.\n<script>doNotRun()</script>',revision,created_by:'owner:test'}]});
  const html=renderToStaticMarkup(createElement(MemoryOverviewContents,{shared,wiki:wiki()}));
  expect(html).toContain('Prefer short replies.');expect(html).toContain('&lt;script&gt;doNotRun()&lt;/script&gt;');expect(html).not.toContain('<script>');
  expect(html).toContain('Ship on Friday &lt;img');expect(html).not.toContain('<img');
  expect(html).toContain('위키 페이지 1개');expect(html).toContain('메인 검토를 기다리는 제안 2개');
  for(const removed of ['에이전트별 기억','날짜별','MEMORY.md','memory-private-heading'])expect(html).not.toContain(removed);
  for(const technical of ['Mem0','expected_revision','idempotency','upstream','<textarea'])expect(html).not.toContain(technical);
 });

 it('labels an unread wiki as unavailable rather than empty',()=>{
  const html=renderToStaticMarkup(createElement(MemoryOverviewContents,{}));
  expect(html).toContain('위키 기억은 아직 확인하지 못했습니다');expect(html).toContain('기억이 없다는 뜻은 아닙니다');expect(html).not.toContain('위키 페이지 0개');
 });

 it('clearly labels capped and offline shared memory as partial with unknown totals',()=>{
  const shared=OwnerMemoryOverview.parse({source:'cached',state:'unconfigured',completeness:'partial',limit:1000,capped:true,total:null,excluded_count:2,unconfirmed_count:1,pending_operation_count:3,results:[]});
  const html=renderToStaticMarkup(createElement(MemoryOverviewContents,{shared}));
  expect(html).toContain('전체 개수는 알 수 없습니다');expect(html).toContain('다음 목록은 제공되지 않습니다');
  expect(html).toContain('전체 목록이 아닙니다');expect(html).not.toContain('제외한 항목');expect(html).not.toContain('읽기 실패');
  expect(html).toContain('아직 확인하지 못한 요청이 3개');expect(html).not.toContain('전체 기억 0개');
 });

 it('reports provenance counts only for a live listing, never the unevaluated counts of an offline cached one',()=>{
  const cached=OwnerMemoryOverview.parse({source:'cached',state:'unavailable',completeness:'partial',limit:1000,capped:false,total:null,excluded_count:0,unconfirmed_count:0,pending_operation_count:0,results:[{memory_id:'kept',text:'Cached preference',revision,created_by:'owner:test'}]});
  const offline=renderToStaticMarkup(createElement(MemoryOverviewContents,{shared:cached}));
  expect(offline).toContain('전체 개수는 알 수 없습니다');expect(offline).not.toContain('0개');
  const live=OwnerMemoryOverview.parse({...cached,source:'live',state:'ready',excluded_count:2,unconfirmed_count:0});
  expect(renderToStaticMarkup(createElement(MemoryOverviewContents,{shared:live}))).toContain('제외한 항목 2개 · 읽기 실패 0개');
 });

 it('excludes expired memories from summaries while labeling their retained plaintext',()=>{
  const shared=OwnerMemoryOverview.parse({source:'live',state:'ready',completeness:'complete',limit:1000,capped:false,total:2,excluded_count:0,unconfirmed_count:0,pending_operation_count:0,results:[{memory_id:'expired',text:'Historical preference',revision,created_by:owner.id,expiration_date:'2000-01-01',expired:true},{memory_id:'unknown',text:'Unchecked expiry',revision,created_by:owner.id}]});
  const html=renderToStaticMarkup(createElement(MemoryOverviewContents,{shared}));
  expect(html.split('id="memory-shared-heading"')[0]).not.toContain('Historical preference');
  expect(html).toContain('만료된 기억 1개는 요약에서 제외했습니다');expect(html).toContain('만료 여부를 확인하지 못한 기억 1개');
  expect(html).toContain('<strong>만료된 기억</strong>');expect(html).toContain('<strong>만료 여부 확인 불가</strong>');expect(html).toContain('2000-01-01');
 });

 it('discloses derived index, partial health and unknown page age without inventing zeros',()=>{
  const view=wiki({index:{...wiki().index,capped:true,page_count:2500}});
  const index=renderToStaticMarkup(createElement(WikiIndexContents,{index:view.index}));
  expect(index).toContain('index.md 파일을 쓰거나 고치지 않습니다');expect(index).toContain('전체 2500개 중 일부');expect(index).toContain('수정 시각 확인 불가');
  const health=renderToStaticMarkup(createElement(WikiHealthContents,{lint:lint({capped:true,stale_unknown_count:4,counts:{...counts,broken_link:1},items:[{category:'broken_link',code:'missing_link',path:'notes/a.md',record_id:null,detail:'<b>missing</b>'}]})}));
  expect(health).toContain('아래 개수는 전체 개수가 아닙니다');expect(health).toContain('페이지 4개');expect(health).toContain('&lt;b&gt;missing&lt;/b&gt;');expect(health).not.toContain('<b>');
 });

 it('audits links read-only with expiry and revocation state',()=>{
  const at=new Date().toISOString(),base={agent_id:randomUUID(),agent_name:'Researcher',record_id:null,path_prefix:'Projects/',permissions:['read' as const],grantor:'main:owner:test',created_at:at,expires_at:at,revoked_by:null};
  const links=KnowledgeGrantList.parse({items:[{...base,id:randomUUID(),revoked_at:null,state:'expired'},{...base,id:randomUUID(),revoked_at:at,revoked_by:'owner:test',state:'revoked'}],limit:500,capped:false});
  const html=renderToStaticMarkup(createElement(WikiLinksContents,{links}));
  expect(html).toContain('만료됨');expect(html).toContain('해제됨');expect(html).toContain('메인 에이전트');expect(html).not.toContain('<button');expect(html).not.toContain('<form');
 });

 it('never invents words in extractive summaries and marks truncation',()=>{
  expect(memoryExcerpt('  exact\n stored   text ')).toBe('exact stored text');
  expect(memoryExcerpt('x'.repeat(200))).toBe('x'.repeat(180)+'…');
  expect(memoryExcerpt('')).toBe('');
 });
});

describe('owner memory routes',()=>{
 it('removes owner browsing of per-agent memory while keeping agent-side scratch routes owner-gated',async()=>{
  const list=vi.fn(async()=>[{id:randomUUID()}]),read=vi.fn(async()=>({path:'MEMORY.md',content:'private scratch',revision}));
  const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:true}));
  registerLocalMemoryRoutes(app,{auth:{ownerPrincipal:async()=>owner,requireOwnerMutation:async()=>owner},agents:{listForOwner:list,readLocalMemory:read,writeLocalMemory:vi.fn()}});
  try{
   for(const url of ['/api/memory/private-overview','/api/memory/agents'])expect((await app.inject({url})).statusCode).toBe(404);
   expect(list).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled();
   for(const path of ['/api/memory/private-overview','/api/memory/agents'])expect(agentRoutePolicy('GET',path)).toBeUndefined();
   expect(agentRoutePolicy('GET','/api/memory/wiki')).toBe('deny');
  }finally{await app.close();}
 });

 it('serves the wiki window only to the non-delegated owner and never reads per-agent scratch',async()=>{
  let principal:Principal|null=null;
  const overview=wiki(),ownerWiki=vi.fn(async()=>overview),read=vi.fn();
  const authenticate=async()=>{if(!principal)throw new AppError('unauthorized','Owner session required',401);return principal;};
  const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:true}));
  registerKnowledgeRoutes(app,{knowledge:{ownerWiki} as unknown as KnowledgeService,auth:{ownerPrincipal:authenticate,requireOwnerMutation:authenticate}});
  registerLocalMemoryRoutes(app,{auth:{ownerPrincipal:authenticate,requireOwnerMutation:authenticate},agents:{listForOwner:vi.fn(),readLocalMemory:read,writeLocalMemory:vi.fn()}});
  try{
   expect((await app.inject({url:'/api/memory/wiki'})).statusCode).toBe(401);
   for(const candidate of [{...owner,kind:'oauth' as const},{...owner,delegated:true as const}]){principal=candidate;expect((await app.inject({url:'/api/memory/wiki'})).statusCode).toBe(403);}
   expect(ownerWiki).not.toHaveBeenCalled();
   principal=owner;const response=await app.inject({url:'/api/memory/wiki'});
   expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');expect(OwnerWikiOverview.parse(response.json())).toEqual(overview);
   expect(read).not.toHaveBeenCalled();
  }finally{await app.close();}
 });
});
