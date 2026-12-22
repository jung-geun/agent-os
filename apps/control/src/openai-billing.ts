const origin='https://api.openai.com';
const paths={usage:'/v1/organization/usage/completions',costs:'/v1/organization/costs'} as const;
export type OpenAiBillingKind=keyof typeof paths;
export type BillingRange={startTime:number;endTime:number;projectId?:string};
export const openAiBillingLimits={rangeSeconds:31*86400,timeoutMs:10_000,pages:8,pageBytes:256*1024,buckets:64,rows:256,cursorChars:1024} as const;
const pageSize=7;

type BillingReadCode='billing_upstream_rejected'|'billing_upstream_busy'|'billing_upstream_failed'|'billing_timeout'|'billing_invalid_response'|'billing_limit_exceeded';
export class BillingReadError extends Error {
 readonly code:BillingReadCode;
 constructor(code:BillingReadCode){super(code);this.code=code;}
}
const invalid=():never=>{throw new BillingReadError('billing_invalid_response');};
const limit=():never=>{throw new BillingReadError('billing_limit_exceeded');};
const record=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:invalid();
const count=(v:unknown):number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:invalid();
const finite=(v:unknown):number=>typeof v==='number'&&Number.isFinite(v)?v:invalid();
const array=(v:unknown):unknown[]=>Array.isArray(v)?v:invalid();

function usageRow(row:Record<string,unknown>){
 if(row.object!=='organization.usage.completions.result')invalid();
 return {inputTokens:count(row.input_tokens),outputTokens:count(row.output_tokens),modelRequests:count(row.num_model_requests)};
}
function costRow(row:Record<string,unknown>){
 if(row.object!=='organization.costs.result')invalid();
 const amount=record(row.amount);
 const currency=typeof amount.currency==='string'&&/^[a-z]{3}$/.test(amount.currency)?amount.currency:invalid();
 return {amount:{value:finite(amount.value),currency}};
}

async function pageJson(response:Response):Promise<unknown>{
 const body=response.body??invalid();
 const reader=body.getReader();
 const decoder=new TextDecoder('utf-8',{fatal:true});
 let bytes=0,text='',done=false;
 try{
  if(Number(response.headers.get('content-length'))>openAiBillingLimits.pageBytes)limit();
  for(;;){
   const chunk=await reader.read();
   if(chunk.done){done=true;break;}
   bytes+=chunk.value.byteLength;
   if(bytes>openAiBillingLimits.pageBytes)limit();
   text+=decoder.decode(chunk.value,{stream:true});
  }
  return JSON.parse(text+decoder.decode()) as unknown;
 }catch(error){
  if(error instanceof BillingReadError)throw error;
  return invalid();
 }finally{
  if(!done)void reader.cancel().catch(()=>{});
  reader.releaseLock();
 }
}

/** Fetch only official admin reporting endpoints. Never return provider errors, cursors, or arbitrary provider fields. */
export async function readOpenAiBilling(kind:OpenAiBillingKind,range:BillingRange,adminKey:string,fetcher:typeof fetch=fetch,signal=AbortSignal.timeout(openAiBillingLimits.timeoutMs)){
 const url=new URL(paths[kind],origin);
 url.searchParams.set('start_time',String(range.startTime));
 url.searchParams.set('end_time',String(range.endTime));
 url.searchParams.set('bucket_width','1d');
 url.searchParams.set('limit',String(pageSize));
 const scope=range.projectId?{kind:'project' as const,projectId:range.projectId}:{kind:'organization' as const};
 if(scope.kind==='project'){
  // OpenAI's official SDK serializes array query parameters in bracket form.
  url.searchParams.set('project_ids[]',scope.projectId);
  url.searchParams.set('group_by[]','project_id');
 }
 const seen=new Set<string>();
 const buckets:Array<{startTime:number;endTime:number;results:Array<ReturnType<typeof usageRow>|ReturnType<typeof costRow>>}>=[];
 let rows=0;
 try{
  for(let page=0;page<openAiBillingLimits.pages;page++){
   signal.throwIfAborted();
   const response=await fetcher(url.href,{method:'GET',headers:{accept:'application/json',authorization:'Bearer '+adminKey},redirect:'error',cache:'no-store',signal});
   if(!response.ok||response.redirected){
    if(response.body)void response.body.cancel().catch(()=>{});
    if(response.status===401||response.status===403)throw new BillingReadError('billing_upstream_rejected');
    if(response.status===429)throw new BillingReadError('billing_upstream_busy');
    throw new BillingReadError('billing_upstream_failed');
   }
   const value=record(await pageJson(response));
   signal.throwIfAborted();
   if(value.object!=='page'||typeof value.has_more!=='boolean')invalid();
   for(const item of array(value.data)){
    if(buckets.length>=openAiBillingLimits.buckets)limit();
    const bucket=record(item),startTime=count(bucket.start_time),endTime=count(bucket.end_time);
    if(bucket.object!=='bucket'||endTime<=startTime)invalid();
    const results=array(bucket.results).map(item=>{
     if(++rows>openAiBillingLimits.rows)limit();
     const row=record(item);
     if(scope.kind==='project'&&row.project_id!==scope.projectId)invalid();
     return kind==='usage'?usageRow(row):costRow(row);
    });
    buckets.push({startTime,endTime,results});
   }
   if(!value.has_more){
    if(value.next_page!==null)invalid();
    return {provider:'openai' as const,kind:kind==='usage'?'completions_usage' as const:'costs' as const,scope,range:{startTime:range.startTime,endTime:range.endTime},bucketWidth:'1d' as const,buckets};
   }
   const cursor=value.next_page;
   if(typeof cursor!=='string'||!cursor.trim()||cursor.length>openAiBillingLimits.cursorChars||/[\u0000-\u001f\u007f]/.test(cursor)||cursor.includes(adminKey)||seen.has(cursor))return invalid();
   seen.add(cursor);
   url.searchParams.set('page',cursor);
  }
  return limit();
 }catch(error){
  if(signal.aborted)throw new BillingReadError('billing_timeout');
  if(error instanceof BillingReadError)throw error;
  throw new BillingReadError('billing_upstream_failed');
 }
}
