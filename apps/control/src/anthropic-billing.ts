const origin='https://api.anthropic.com';
const paths={usage:'/v1/organizations/usage_report/messages',costs:'/v1/organizations/cost_report'} as const;
export type AnthropicBillingKind=keyof typeof paths;
export type BillingRange={startTime:number;endTime:number};
export const anthropicBillingLimits={rangeSeconds:31*86400,timeoutMs:10_000,pages:8,pageBytes:256*1024,buckets:64,rows:256,cursorChars:1024} as const;
type Code='billing_upstream_rejected'|'billing_upstream_busy'|'billing_upstream_failed'|'billing_timeout'|'billing_invalid_response'|'billing_limit_exceeded';
export class BillingReadError extends Error {readonly code:Code; constructor(code:Code){super(code);this.code=code;}}
const invalid=():never=>{throw new BillingReadError('billing_invalid_response');};
const limit=():never=>{throw new BillingReadError('billing_limit_exceeded');};
const record=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:invalid();
const array=(v:unknown):unknown[]=>Array.isArray(v)?v:invalid();
const count=(v:unknown):number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:invalid();
const date=(v:unknown):string=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(v)&&Number.isFinite(Date.parse(v))?v:invalid();
function usageRow(r:Record<string,unknown>){const c=record(r.cache_creation);return {uncachedInputTokens:count(r.uncached_input_tokens),cacheReadInputTokens:count(r.cache_read_input_tokens),cacheCreation5mInputTokens:count(c.ephemeral_5m_input_tokens),cacheCreation1hInputTokens:count(c.ephemeral_1h_input_tokens),outputTokens:count(r.output_tokens)};}
function costRow(r:Record<string,unknown>){if(r.currency!=='USD'||typeof r.amount!=='string'||!/^\-?\d{1,18}(?:\.\d{1,12})?$/.test(r.amount))return invalid();return {amountCents:r.amount,currency:'USD' as const};}
async function pageJson(response:Response):Promise<unknown>{
 const body=response.body??invalid(),reader=body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0,text='',done=false;
 try{if(Number(response.headers.get('content-length'))>anthropicBillingLimits.pageBytes)limit();for(;;){const chunk=await reader.read();if(chunk.done){done=true;break;}bytes+=chunk.value.byteLength;if(bytes>anthropicBillingLimits.pageBytes)limit();text+=decoder.decode(chunk.value,{stream:true});}return JSON.parse(text+decoder.decode()) as unknown;}
 catch(e){if(e instanceof BillingReadError)throw e;return invalid();}finally{if(!done)void reader.cancel().catch(()=>{});reader.releaseLock();}
}
/** Official legacy Console organization report; never return upstream fields, cursors or errors. */
export async function readAnthropicBilling(kind:AnthropicBillingKind,range:BillingRange,adminKey:string,fetcher:typeof fetch=fetch,signal=AbortSignal.timeout(anthropicBillingLimits.timeoutMs)){
 const url=new URL(paths[kind],origin);url.searchParams.set('starting_at',new Date(range.startTime*1000).toISOString());url.searchParams.set('ending_at',new Date(range.endTime*1000).toISOString());url.searchParams.set('bucket_width','1d');url.searchParams.set('limit','7');
 const seen=new Set<string>();const buckets:Array<{startTime:string;endTime:string;results:Array<ReturnType<typeof usageRow>|ReturnType<typeof costRow>>}>=[];let rows=0;
 try{for(let page=0;page<anthropicBillingLimits.pages;page++){
  signal.throwIfAborted();const response=await fetcher(url.href,{method:'GET',headers:{accept:'application/json','x-api-key':adminKey,'anthropic-version':'2023-06-01'},redirect:'error',cache:'no-store',signal});
  if(!response.ok||response.redirected){if(response.body)void response.body.cancel().catch(()=>{});if(response.status===401||response.status===403)throw new BillingReadError('billing_upstream_rejected');if(response.status===429)throw new BillingReadError('billing_upstream_busy');throw new BillingReadError('billing_upstream_failed');}
  const value=record(await pageJson(response));signal.throwIfAborted();if(typeof value.has_more!=='boolean')invalid();
  for(const item of array(value.data)){if(buckets.length>=anthropicBillingLimits.buckets)limit();const b=record(item),startTime=date(b.starting_at),endTime=date(b.ending_at);if(Date.parse(endTime)<=Date.parse(startTime))invalid();const results=array(b.results).map(item=>{if(++rows>anthropicBillingLimits.rows)limit();return kind==='usage'?usageRow(record(item)):costRow(record(item));});buckets.push({startTime,endTime,results});}
  if(!value.has_more){if(value.next_page!==null)invalid();return {provider:'anthropic' as const,kind:kind==='usage'?'messages_usage' as const:'costs' as const,scope:{kind:'organization' as const},range,bucketWidth:'1d' as const,buckets};}
  const cursor=value.next_page;if(typeof cursor!=='string'||!cursor.trim()||cursor.length>anthropicBillingLimits.cursorChars||/[\u0000-\u001f\u007f]/.test(cursor)||cursor.includes(adminKey)||seen.has(cursor))return invalid();seen.add(cursor);url.searchParams.set('page',cursor);
 }return limit();}catch(e){if(signal.aborted)throw new BillingReadError('billing_timeout');if(e instanceof BillingReadError)throw e;throw new BillingReadError('billing_upstream_failed');}
}
