import {z} from 'zod';

export const ollamaUsageRanges=['24h','7d','30d'] as const;
export type OllamaUsageRange=typeof ollamaUsageRanges[number];
export const ollamaReportingLimits={timeoutMs:10_000,responseBytes:256*1024} as const;
export class OllamaReportError extends Error {
 constructor(readonly code:'rejected'|'busy'|'failed'|'timeout'|'invalid_response'|'limit_exceeded'){super(code);}
}

const utc=z.string().max(40).datetime();
const count=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usd=z.number().finite();
const window=z.object({from:utc,until:utc});
const usageSchema=window.extend({range:z.enum(ollamaUsageRanges),scope:z.literal('self'),totals:z.object({
 request_count:count,usage_usd:usd.optional(),input_tokens:count.optional(),cached_input_tokens:count.optional(),output_tokens:count.optional(),
})});
const limit=z.object({remaining_percent:z.number().min(0).max(100),resets_at:utc});
const balanceSchema=z.object({included:z.union([
 z.object({balance_usd:usd,allowance_usd:usd,period:window}),
 z.object({session:limit,weekly:limit}),
]),purchased:z.object({balance_usd:usd})});

async function boundedJson(response:Response):Promise<unknown>{
 const reader=response.body?.getReader();
 if(!reader)throw new OllamaReportError('invalid_response');
 let size=0,text='',done=false;
 const decoder=new TextDecoder('utf-8',{fatal:true});
 try{
  if(Number(response.headers.get('content-length'))>ollamaReportingLimits.responseBytes)throw new OllamaReportError('limit_exceeded');
  for(;;){
   const chunk=await reader.read();
   if(chunk.done){done=true;break;}
   size+=chunk.value.byteLength;
   if(size>ollamaReportingLimits.responseBytes)throw new OllamaReportError('limit_exceeded');
   text+=decoder.decode(chunk.value,{stream:true});
  }
  return JSON.parse(text+decoder.decode()) as unknown;
 }catch(error){
  if(error instanceof OllamaReportError)throw error;
  throw new OllamaReportError('invalid_response');
 }finally{
  if(!done)void reader.cancel().catch(()=>{});
  reader.releaseLock();
 }
}

async function getReport<T>(url:string,key:string,schema:z.ZodType<T>,fetcher:typeof fetch){
 const signal=AbortSignal.timeout(ollamaReportingLimits.timeoutMs);
 try{
  const response=await fetcher(url,{method:'GET',headers:{accept:'application/json',authorization:'Bearer '+key},redirect:'error',cache:'no-store',signal});
  if(!response.ok||response.redirected){
   void response.body?.cancel().catch(()=>{});
   throw new OllamaReportError(response.status===401||response.status===403?'rejected':response.status===429?'busy':'failed');
  }
  const data=schema.safeParse(await boundedJson(response));
  signal.throwIfAborted();
  if(!data.success)throw new OllamaReportError('invalid_response');
  return data.data;
 }catch(error){
  if(signal.aborted)throw new OllamaReportError('timeout');
  if(error instanceof OllamaReportError)throw error;
  throw new OllamaReportError('failed');
 }
}

// Official cloud-only endpoints; do not consult inference connection settings.
export async function readOllamaCloudUsage(range:OllamaUsageRange,key:string,fetcher:typeof fetch=fetch){
 if(!ollamaUsageRanges.includes(range))throw new OllamaReportError('failed');
 const usage=await getReport(`https://ollama.com/api/usage?range=${range}&scope=self`,key,usageSchema,fetcher);
 if(usage.range!==range||Date.parse(usage.until)<Date.parse(usage.from))throw new OllamaReportError('invalid_response');
 return {provider:'ollama' as const,...usage};
}
export async function readOllamaCloudBalance(key:string,fetcher:typeof fetch=fetch){
 const balance=await getReport('https://ollama.com/api/balance',key,balanceSchema,fetcher);
 return {provider:'ollama' as const,scope:'account_or_shared_team' as const,...balance};
}
