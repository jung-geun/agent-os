// Dependency-free smoke suite: node --test tests/integration/openai-billing.node.test.mts
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openAiBillingLimits,readOpenAiBilling} from '../../apps/control/src/openai-billing.ts';

const key='sk-admin-mock';
const range={startTime:1730419200,endTime:1730592000};
const usage={object:'organization.usage.completions.result',input_tokens:1200,output_tokens:300,num_model_requests:5};
const cost={object:'organization.costs.result',amount:{value:-0.054,currency:'usd'}};
const page=(results:unknown[]=[],cursor:string|null=null,start=range.startTime)=>Response.json({object:'page',has_more:cursor!==null,next_page:cursor,data:[{object:'bucket',start_time:start,end_time:start+86400,results}]});

test('organization usage follows cursors on the fixed origin and returns only selected numeric data',async()=>{
 const seen: URL[]=[];
 const result=await readOpenAiBilling('usage',range,key,async(input,options)=>{
  const url=new URL(String(input));seen.push(url);
  assert.equal(url.origin,'https://api.openai.com');assert.equal(url.pathname,'/v1/organization/usage/completions');
  assert.equal(url.searchParams.get('start_time'),String(range.startTime));assert.equal(url.searchParams.get('end_time'),String(range.endTime));
  assert.equal(url.searchParams.get('bucket_width'),'1d');assert.equal(url.searchParams.get('limit'),'7');
  assert.equal(url.searchParams.has('project_ids[]'),false);
  assert.equal(options?.redirect,'error');assert.equal(options?.method,'GET');assert.equal(new Headers(options?.headers).get('authorization'),'Bearer '+key);
  return seen.length===1?page([{...usage,api_key_id:key}], 'page_a+=') :page([usage],null,range.startTime+86400);
 });
 assert.deepEqual(seen.map(url=>url.searchParams.get('page')),[null,'page_a+=']);
 assert.equal(result.kind,'completions_usage');assert.deepEqual(result.scope,{kind:'organization'});
 assert.equal(result.buckets.length,2);
 assert.deepEqual(result.buckets[0]?.results,[{inputTokens:1200,outputTokens:300,modelRequests:5}]);
});

test('project costs retain signed amounts and currency, not key IDs or other provider fields',async()=>{
 const filters={...range,projectId:'proj_example'};
 const result=await readOpenAiBilling('costs',filters,key,async input=>{
  const url=new URL(String(input));
  assert.equal(url.pathname,'/v1/organization/costs');assert.equal(url.searchParams.get('project_ids[]'),filters.projectId);
  assert.equal(url.searchParams.get('group_by[]'),'project_id');assert.equal(url.searchParams.has('api_key_ids[]'),false);
  return page([{...cost,project_id:filters.projectId,line_item:key},{...cost,project_id:filters.projectId,amount:{value:1,currency:'eur'}}]);
 });
 assert.equal(result.kind,'costs');assert.deepEqual(result.scope,{kind:'project',projectId:filters.projectId});
 assert.deepEqual(result.buckets[0]?.results,[{amount:{value:-0.054,currency:'usd'}},{amount:{value:1,currency:'eur'}}]);
 await assert.rejects(readOpenAiBilling('costs',filters,key,async()=>page([cost])),{code:'billing_invalid_response'});
});

test('rejects repeated cursors, missing money, and cap overflow without returning partial data',async()=>{
 let calls=0;
 await assert.rejects(readOpenAiBilling('usage',range,key,async()=>page([usage],`page_${++calls}`)),{code:'billing_limit_exceeded'});
 assert.equal(calls,openAiBillingLimits.pages);
 await assert.rejects(readOpenAiBilling('usage',range,key,async()=>page([usage],'page_repeat')),{code:'billing_invalid_response'});
 await assert.rejects(readOpenAiBilling('usage',range,key,async()=>page([usage],key)),{code:'billing_invalid_response'});
 await assert.rejects(readOpenAiBilling('costs',range,key,async()=>page([{object:cost.object}])),{code:'billing_invalid_response'});
 await assert.rejects(readOpenAiBilling('usage',range,key,async()=>page(Array(openAiBillingLimits.rows+1).fill(usage))),{code:'billing_limit_exceeded'});
 const payload=new Uint8Array(openAiBillingLimits.pageBytes+1);
 await assert.rejects(readOpenAiBilling('usage',range,key,async()=>new Response(new ReadableStream({start(ctrl){ctrl.enqueue(payload);ctrl.close();}}))),{code:'billing_limit_exceeded'});
});

test('redacts provider failures, rejects redirect responses, and applies one deadline across pages and body',async()=>{
 for(const [status,code] of [[403,'billing_upstream_rejected'],[429,'billing_upstream_busy'],[302,'billing_upstream_failed']] as const){
  await assert.rejects(readOpenAiBilling('costs',range,key,async()=>new Response(key,{status,headers:{location:'https://elsewhere.invalid/'}})),{message:code,code});
 }
 await assert.rejects(readOpenAiBilling('usage',range,key,async()=>{throw new Error(key);}),{message:'billing_upstream_failed'});
 const controller=new AbortController();let calls=0;
 await assert.rejects(readOpenAiBilling('usage',range,key,async(_input,options)=>{
  assert.equal(options?.signal,controller.signal);
  if(++calls===1)return page([usage],'next');
  return new Response(new ReadableStream({start(stream){queueMicrotask(()=>{controller.abort();stream.error(new Error(key));});}}));
 },controller.signal),{message:'billing_timeout'});
 assert.equal(calls,2);
});
