import {AppError} from '@agent-os/contracts';
import {z} from 'zod';

export const geminiMaximumBytesBilled=1024**3;
const responseByteLimit=64*1024;
const rowLimit=32;
const deadlineMs=10_000;
const dayMs=86_400_000;

// Conservative subset of fully qualified BigQuery table IDs: no decorators,
// wildcards, whitespace, quoting, domain-scoped projects or Unicode.
export const geminiBillingTarget=z.object({
 view:z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]\.[A-Za-z_][A-Za-z0-9_]{0,127}\.[A-Za-z_][A-Za-z0-9_]{0,127}$/),
 location:z.string().max(40).regex(/^(?:US|EU|[a-z]+-[a-z]+[1-9][0-9]*)$/),
}).strict();
export const geminiBillingRange=z.object({days:z.union([z.literal(1),z.literal(7),z.literal(30)])}).strict();
export const isGoogleAccessToken=(value:string)=>/^ya29\.[A-Za-z0-9._~-]{1,4091}$/.test(value)&&!/[\r\n]/.test(value);

const invalidResponse=()=>new AppError('billing_invalid_response','BigQuery returned an unexpected billing response.',502);
const responseLimit=()=>new AppError('billing_limit_exceeded','BigQuery billing response exceeds the read limits. Try a shorter date range.',502);
const incomplete=()=>new AppError('billing_incomplete','BigQuery did not return a complete report within the query limits; no partial results are shown.',502);

async function readResponse(response:Response):Promise<unknown>{
 if(!response.body)throw invalidResponse();
 const reader=response.body.getReader();
 const decoder=new TextDecoder('utf-8',{fatal:true});
 let text='',bytes=0,done=false;
 try{
  while(!done){
   const chunk=await reader.read();
   if(chunk.done){done=true;break;}
   bytes+=chunk.value.byteLength;
   if(bytes>responseByteLimit)throw responseLimit();
   text+=decoder.decode(chunk.value,{stream:true});
  }
  return JSON.parse(text+decoder.decode());
 }catch(error){
  if(error instanceof AppError)throw error;
  throw invalidResponse();
 }finally{
  if(!done)void reader.cancel().catch(()=>{});
  reader.releaseLock();
 }
}

const cell=z.object({v:z.string()});
const result=z.object({
 jobComplete:z.boolean(),
 errors:z.array(z.unknown()).optional(),
 totalRows:z.string().regex(/^\d{1,20}$/).optional(),
 pageToken:z.string().optional(),
 rows:z.array(z.object({f:z.tuple([cell,cell,cell,cell])})).max(rowLimit).default([]),
});
function amount(value:string){
 if(!/^-?\d{1,30}(?:\.\d{1,9})?$/.test(value))throw invalidResponse();
 return Number(value);
}

export async function readGeminiBilling(
 target:z.input<typeof geminiBillingTarget>, days:number, accessToken:string, fetcher:typeof fetch=fetch, now=new Date(),
){
 const parsed=geminiBillingTarget.safeParse(target);
 if(!parsed.success||!geminiBillingRange.safeParse({days}).success)throw new AppError('invalid_input','Invalid BigQuery view, location or date range.',422);
 if(!isGoogleAccessToken(accessToken))throw new AppError('billing_secret_unavailable','Provide a short-lived Google OAuth access token via SecretRef. Automatic refresh and inference API keys are not supported.',422);
 const {view,location}=parsed.data;
 const endMs=Math.floor(now.getTime()/dayMs)*dayMs;
 const date=(ms:number)=>new Date(ms).toISOString().slice(0,10);
 const endDate=date(endMs),startDate=date(endMs-days*dayMs);
 const [project]=view.split('.');
 // The owner supplies a Gemini-scoped authorized view with Cloud Billing export columns.
 // A correlated subquery keeps each line item's cost from being multiplied by its credits.
 const query=`WITH totals AS (
  SELECT currency, SUM(CAST(cost AS NUMERIC)) AS gross_cost,
   SUM(COALESCE((SELECT SUM(CAST(credit.amount AS NUMERIC)) FROM UNNEST(credits) AS credit), NUMERIC '0')) AS applied_credits
  FROM \`${view}\`
  WHERE usage_start_time >= TIMESTAMP(@startDate) AND usage_start_time < TIMESTAMP(@endDate)
  GROUP BY currency
 )
 SELECT currency, gross_cost, applied_credits, gross_cost + applied_credits AS net_cost
 FROM totals ORDER BY currency`;
 const signal=AbortSignal.timeout(deadlineMs);
 try{
  const response=await fetcher(`https://bigquery.googleapis.com/bigquery/v2/projects/${project}/queries`,{
   method:'POST',redirect:'error',signal,
   headers:{authorization:`Bearer ${accessToken}`,'content-type':'application/json'},
   body:JSON.stringify({query,location,useLegacySql:false,parameterMode:'NAMED',
    queryParameters:[['startDate',startDate],['endDate',endDate]].map(([name,value])=>({name,parameterType:{type:'DATE'},parameterValue:{value}})),
    maximumBytesBilled:String(geminiMaximumBytesBilled),maxResults:rowLimit,timeoutMs:8_000,jobTimeoutMs:String(deadlineMs),
   }),
  });
  if(!response.ok){
   void response.body?.cancel().catch(()=>{});
   if(response.status===401||response.status===403)throw new AppError('billing_upstream_rejected','BigQuery rejected the query. Check the token expiry and permissions and authorized view access. Tokens are not refreshed automatically.',502);
   throw new AppError('billing_upstream_failed','BigQuery could not run the billing query. Check the view, location and maximum bytes billed.',502);
  }
  const parsedResult=result.safeParse(await readResponse(response));
  signal.throwIfAborted();
  if(!parsedResult.success)throw invalidResponse();
  const data=parsedResult.data;
  if(!data.jobComplete||data.pageToken)throw incomplete();
  if(data.errors?.length||typeof data.totalRows!=='string')throw invalidResponse();
  const count=Number(data.totalRows);
  if(count>rowLimit)throw responseLimit();
  if(count!==data.rows.length)throw incomplete();
  const seen=new Set<string>();
  const rows=data.rows.map(({f:[code,gross,credits,net]})=>{
   const currency=code.v;
   if(!/^[A-Z]{3}$/.test(currency)||currency.length!==3||seen.has(currency))throw invalidResponse();
   seen.add(currency);
   return {currency,grossCost:amount(gross.v),appliedCredits:amount(credits.v),netCost:amount(net.v)};
  });
  return {startDate,endDate,maximumBytesBilled:geminiMaximumBytesBilled,rows};
 }catch(error){
  if(signal.aborted)throw new AppError('billing_timeout','BigQuery billing query timed out; no partial results are shown.',504);
  if(error instanceof AppError)throw error;
  throw new AppError('billing_upstream_failed','Could not read BigQuery billing data.',502);
 }
}
