import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {decodeEntities} from './native-web-extract.ts';
import {guardedFetch,parseWebUrl,type GuardedResponse,type GuardOptions} from './native-web-guard.ts';
import {currentAnswerKeys,geminiLinks} from './native-web-answer.ts';
import {isSecretRef,parseSecretRef,resolveSecret,secretRefKind} from './secret-ref.ts';

export const webSearchFile='web-search.json';
export const webSearchLinksFile='web-search-links.json';
export const answerProviders=['gemini','perplexity','openai','anthropic'] as const;
// v0.1.48 reads this file with a strict schema. Do not add fields or provider values to it.
const legacyProviders=['auto','brave','tavily','searxng','duckduckgo',...answerProviders] as const;
export const searchProviders=[...legacyProviders,'ollama'] as const;
export const linkOrder=['brave','tavily','ollama','searxng','gemini','duckduckgo'] as const;
export type Backend=typeof linkOrder[number];
export const linkEngine=z.enum(linkOrder);
export const linkLabels:Record<Backend,string>={brave:'Brave Search',tavily:'Tavily',ollama:'Ollama Cloud',searxng:'SearXNG',gemini:'Google 검색(Gemini)',duckduckgo:'DuckDuckGo(HTML)'};
export const engineOrder=z.array(linkEngine).length(linkOrder.length).refine(items=>new Set(items).size===linkOrder.length,'검색 엔진을 하나씩 모두 지정하세요.');
export const disabledEngines=z.array(linkEngine).max(linkOrder.length).refine(items=>new Set(items).size===items.length,'검색 엔진이 중복되었습니다.');
const linkSettings=z.object({provider:z.literal('ollama').optional(),ollamaKey:z.string().min(1).max(500).optional(),order:engineOrder.optional(),disabled:disabledEngines.optional(),failover:z.boolean().optional()}).strict();
const LegacyConfig=z.object({
 provider:z.enum(legacyProviders).default('auto'),
 braveKey:z.string().min(1).max(500).optional(),
 tavilyKey:z.string().min(1).max(500).optional(),
 searxngUrl:z.string().url().max(500).optional(),
 perplexityKey:z.string().min(1).max(500).optional(),
 /** Optional model overrides of the answer backends (the vendors rename models often). */
 geminiModel:z.string().min(1).max(100).optional(),perplexityModel:z.string().min(1).max(100).optional(),openaiModel:z.string().min(1).max(100).optional(),anthropicModel:z.string().min(1).max(100).optional(),
}).strict();
export type WebSearchConfig=Omit<z.infer<typeof LegacyConfig>,'provider'>&Omit<z.infer<typeof linkSettings>,'provider'>&{provider:typeof searchProviders[number]};
export interface SearchStore {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}

async function readConfig<T>(store:SearchStore,file:string,schema:z.ZodType<T>,fallback:T):Promise<T>{
 try{const raw=await store.get(file);if(raw)return schema.parse(JSON.parse(raw));}catch{/* missing or invalid configuration */}
 return fallback;
}
export async function readWebSearchConfig(store:SearchStore):Promise<WebSearchConfig>{
 const [legacy,links]=await Promise.all([readConfig(store,webSearchFile,LegacyConfig,{provider:'auto'}),readConfig(store,webSearchLinksFile,linkSettings,{})]);
 return {...legacy,...links};
}
/** `null` clears a field. */
export const WebSearchPatch=z.object({
 provider:z.enum(searchProviders).optional(),
 ollamaKey:z.string().trim().min(1).max(500).nullable().optional(),
 order:engineOrder.optional(),disabled:disabledEngines.optional(),failover:z.boolean().optional(),
 braveKey:z.string().trim().min(1).max(500).nullable().optional(),
 tavilyKey:z.string().trim().min(1).max(500).nullable().optional(),
 searxngUrl:z.string().trim().url().max(500).refine(value=>/^https?:\/\//i.test(value),'http/https URL이어야 합니다').nullable().optional(),
 perplexityKey:z.string().trim().min(1).max(500).nullable().optional(),
 geminiModel:z.string().trim().min(1).max(100).nullable().optional(),perplexityModel:z.string().trim().min(1).max(100).nullable().optional(),openaiModel:z.string().trim().min(1).max(100).nullable().optional(),anthropicModel:z.string().trim().min(1).max(100).nullable().optional(),
}).strict();
// UI and catalogue writes share a store; serialize read-modify-write operations.
const writes=new WeakMap<SearchStore,Promise<WebSearchConfig>>();
export async function updateWebSearchConfig(store:SearchStore,input:unknown):Promise<WebSearchConfig>{
 const patch=WebSearchPatch.parse(input);
 for(const key of [patch.braveKey,patch.tavilyKey,patch.perplexityKey,patch.ollamaKey])if(isSecretRef(key))parseSecretRef(key);
 const saved=(writes.get(store)?.catch(()=>undefined)??Promise.resolve()).then(async()=>{
  const [legacy,links]=await Promise.all([readConfig(store,webSearchFile,LegacyConfig,{provider:'auto'}),readConfig(store,webSearchLinksFile,linkSettings,{})]);
  const nextLegacy:Record<string,unknown>={...legacy},nextLinks:Record<string,unknown>={...links};
  for(const [key,value] of Object.entries(patch)){
   if(value===undefined)continue;
   if(key==='provider'){
    if(value==='ollama')nextLinks.provider=value;
    else{nextLegacy.provider=value;delete nextLinks.provider;}
   }else{
    const file=key in linkSettings.shape?nextLinks:nextLegacy;
    if(value===null)delete file[key];else file[key]=value;
   }
  }
  const oldFile=LegacyConfig.parse(nextLegacy),newFile=linkSettings.parse(nextLinks);
  if(JSON.stringify(oldFile)!==JSON.stringify(legacy))await store.set(webSearchFile,JSON.stringify(oldFile));
  if(JSON.stringify(newFile)!==JSON.stringify(links))await store.set(webSearchLinksFile,JSON.stringify(newFile));
  return {...oldFile,...newFile};
 });
 writes.set(store,saved);
 try{return await saved;}finally{if(writes.get(store)===saved)writes.delete(store);}
}
export function webSearchStatus(config:WebSearchConfig){
 return {refs:{braveKey:secretRefKind(config.braveKey)??null,tavilyKey:secretRefKind(config.tavilyKey)??null,perplexityKey:secretRefKind(config.perplexityKey)??null,ollamaKey:secretRefKind(config.ollamaKey)??null},provider:config.provider,braveKey:config.braveKey?'설정됨':'없음',tavilyKey:config.tavilyKey?'설정됨':'없음',searxngUrl:config.searxngUrl?'설정됨':'없음',perplexityKey:config.perplexityKey?'설정됨':'없음',ollamaKey:config.ollamaKey?'설정됨':'없음',models:{gemini:config.geminiModel??null,perplexity:config.perplexityModel??null,openai:config.openaiModel??null,anthropic:config.anthropicModel??null},order:config.order??linkOrder,disabled:config.disabled??[],failover:config.failover??true,backend:chooseBackend(config)};
}
export function chooseBackend(config:WebSearchConfig):Backend|undefined{
 return candidates(config).find(id=>!config.disabled?.includes(id)&&(id==='duckduckgo'||!!storedKey(config,id)));
}

export interface SearchResult {title:string;url:string;snippet:string;engines?:Backend[]}
export interface SearchOutcome {backend:Backend;engines:Backend[];results:SearchResult[];notes:string[]}

const clip=(value:string,max:number)=>{const chars=Array.from(value);return chars.length>max?chars.slice(0,max-1).join('')+'…':value;};
const plain=(html:string)=>decodeEntities(html.replace(/<[^>]*>/g,'')).replace(/\s+/g,' ').trim();

/** DuckDuckGo's HTML result page: `result__a` links (wrapped in /l/?uddg=) with `result__snippet` blocks. */
export function parseDuckDuckGo(html:string):SearchResult[]{
 const results:SearchResult[]=[];
 const anchors=[...html.matchAll(/<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)];
 for(const [index,match] of anchors.entries()){
  const tag=match[0].slice(0,match[0].indexOf('>')+1),href=/href\s*=\s*"([^"]*)"/i.exec(tag)?.[1];
  if(!href)continue;
  let url:URL;
  try{url=new URL(decodeEntities(href),'https://duckduckgo.com');}catch{continue;}
  const wrapped=url.pathname==='/l/'?url.searchParams.get('uddg'):null;
  if(wrapped){try{url=new URL(wrapped);}catch{continue;}}
  if(url.protocol!=='http:'&&url.protocol!=='https:')continue;
  // Ads go through y.js with ad_provider; they are not results.
  if(url.hostname.endsWith('duckduckgo.com')&&(url.pathname==='/y.js'||url.searchParams.has('ad_provider')))continue;
  const from=(match.index??0)+match[0].length,to=anchors[index+1]?.index??html.length;
  const snippet=/class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div|span)>/i.exec(html.slice(from,to))?.[1];
  results.push({title:plain(match[1]!),url:url.href,snippet:snippet?plain(snippet):''});
 }
 return results;
}

export interface SearchDeps {
 /** Test endpoints and a relaxed guarded address check for local fixtures. */
 endpoints?:Partial<Record<Backend|'perplexity'|'openai'|'anthropic',string>>;
 guard?:GuardOptions;
 keys?:import('./native-web-answer.ts').AnswerKeys;
 onUsage?:(usage:{backend:string;model:string;inputTokens:number;outputTokens:number})=>void;
 fresh?:boolean;
}
export type LinkMode='links'|'deep';
interface LinkOptions {mode?:LinkMode;/** Owner's settings test: exactly this engine, no cache or fallback. */engine?:Backend}
export const searchCacheMs=10*60_000;
const defaultRestMs=5*60_000;
const attemptMs=8_000,totalMs=25_000;
type Rest={reason:string;until:number|null};
interface Runtime {identity:string;rest:Map<Backend,Rest>;cache:Map<string,{at:number;outcome:SearchOutcome}>}
let runtimes=new WeakMap<SearchStore,Runtime>();
export const clearSearchCache=()=>{runtimes=new WeakMap();};
const storedKey=(config:WebSearchConfig,id:Backend)=>id==='brave'?config.braveKey:id==='tavily'?config.tavilyKey:id==='ollama'?config.ollamaKey:id==='searxng'?config.searxngUrl:undefined;
async function linkKeys(config:WebSearchConfig,keys=currentAnswerKeys()){
 const read=(fn:(()=>Promise<string|undefined>)|undefined)=>Promise.resolve().then(()=>fn?.()).catch(()=>undefined);
 const [gemini,ollama]=await Promise.all([read(keys?.gemini),config.ollamaKey?undefined:read(keys?.ollama)]);
 return {brave:config.braveKey,tavily:config.tavilyKey,searxng:config.searxngUrl,ollama:config.ollamaKey??ollama,gemini,duckduckgo:'public'};
}
function runtimeFor(store:SearchStore,config:WebSearchConfig,keys:Awaited<ReturnType<typeof linkKeys>>){
 // Keep configuration identity only in process memory; never put credentials into returned status or cache keys.
 const identity=JSON.stringify([config,keys]);
 const previous=runtimes.get(store);
 if(previous?.identity===identity)return previous;
 const runtime:Runtime={identity,rest:new Map(),cache:new Map()};
 if(previous)for(const [id,rest] of previous.rest)if(rest.until!==null&&rest.until>Date.now())runtime.rest.set(id,rest);
 runtimes.set(store,runtime);return runtime;
}
function resting(runtime:Runtime,id:Backend){
 const rest=runtime.rest.get(id);
 if(rest&&rest.until!==null&&rest.until<=Date.now()){runtime.rest.delete(id);return undefined;}
 return rest;
}
export async function linkEngineStatus(store:SearchStore,config:WebSearchConfig,reader?:SearchDeps['keys']){
 const keys=await linkKeys(config,reader),runtime=runtimeFor(store,config,keys);
 return (config.order??linkOrder).map(id=>{
  const rest=resting(runtime,id);
  return {id,label:linkLabels[id],enabled:!config.disabled?.includes(id),state:!keys[id]?'키 없음':rest?'쉬는 중':'사용 가능',until:rest?.until??null,reason:rest?.reason??null};
 });
}
function candidates(config:WebSearchConfig,engine?:Backend):readonly Backend[]{
 if(engine)return [engine];
 const ordered=config.order??linkOrder;
 const selected=linkEngine.safeParse(config.provider);
 if(!selected.success)return ordered;
 return config.failover===false?[selected.data]:[selected.data,...ordered.filter(id=>id!==selected.data)];
}
class SearchHttpError extends Error{
 constructor(readonly status:number,readonly retryAfter?:string){super('HTTP '+status);}
}
export function checkSearchResponse(response:GuardedResponse){
 if(response.status===202||response.status<200||response.status>=300)throw new SearchHttpError(response.status,response.headers['retry-after']);
}
function retryAt(header:string|undefined){
 const now=Date.now(),value=header?.trim();
 if(value&&/^\d+$/.test(value)){
  const at=now+Number(value)*1000;
  if(at<=8.64e15)return at;
 }
 if(value&&!/^\d+$/.test(value)){const at=Date.parse(value);if(Number.isFinite(at))return Math.max(now,at);}
 return now+defaultRestMs;
}
async function json(url:string,options:GuardOptions):Promise<unknown>{
 const response=await guardedFetch(url,options);
 checkSearchResponse(response);
 return JSON.parse(response.body.toString('utf8'));
}
const Brave=z.object({web:z.object({results:z.array(z.object({title:z.string(),url:z.string(),description:z.string().optional()}).loose())}).loose().optional()}).loose();
const ResultList=z.object({results:z.array(z.object({title:z.string().optional(),url:z.string(),content:z.string().optional()}).loose())}).loose();
async function run(backend:Backend,config:WebSearchConfig,raw:string,query:string,count:number,deps:SearchDeps,signal:AbortSignal):Promise<SearchResult[]>{
 // The guard follows redirects without stripping headers. Key-bearing API requests must not follow them.
 const guard:GuardOptions={...deps.guard,signal,maxRedirects:0};
 if(backend==='gemini')return geminiLinks(config,await resolveSecret(raw),query,count,deps,signal);
 if(backend==='brave'){
  const url=(deps.endpoints?.brave??'https://api.search.brave.com/res/v1/web/search')+'?'+new URLSearchParams({q:query,count:String(count)});
  const parsed=Brave.parse(await json(url,{...guard,headers:{'x-subscription-token':await resolveSecret(raw),accept:'application/json'}}));
  return (parsed.web?.results??[]).map(item=>({title:plain(item.title),url:item.url,snippet:plain(item.description??'')}));
 }
 if(backend==='tavily'||backend==='ollama'){
  const url=deps.endpoints?.[backend]??(backend==='ollama'?'https://ollama.com/api/web_search':'https://api.tavily.com/search');
  const key=await resolveSecret(raw);
  const parsed=ResultList.parse(await json(url,{...guard,method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+key,accept:'application/json'},body:JSON.stringify({query,max_results:backend==='ollama'?Math.min(10,Math.max(1,count)):count})}));
  return parsed.results.map(item=>({title:plain(item.title??item.url),url:item.url,snippet:plain(item.content??'')}));
 }
 if(backend==='searxng'){
  const base=new URL(raw);
  base.pathname=base.pathname.replace(/\/+$/,'')+'/search';
  base.search=new URLSearchParams({q:query,format:'json'}).toString();
  // Only the owner's configured instance can use a private address, never its redirects.
  const parsed=ResultList.parse(await json(base.href,{...guard,allowAddress:()=>true}));
  return parsed.results.map(item=>({title:plain(item.title??item.url),url:item.url,snippet:plain(item.content??'')}));
 }
 const response=await guardedFetch((deps.endpoints?.duckduckgo??'https://html.duckduckgo.com/html/')+'?'+new URLSearchParams({q:query}),{...deps.guard,signal});
 checkSearchResponse(response);
 return parseDuckDuckGo(response.body.toString('utf8'));
}

/** Also bound DNS, store reads and secret resolution, which may not support cancellation themselves. */
export function untilAbort<T>(signal:AbortSignal,work:()=>Promise<T>):Promise<T>{
 return new Promise((resolve,reject)=>{
  if(signal.aborted){reject(signal.reason);return;}
  const abort=()=>reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  Promise.resolve().then(()=>{signal.throwIfAborted();return work();}).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
 });
}
function normalUrl(raw:string){
 try{
  const url=parseWebUrl(raw);
  url.hash='';url.pathname=url.pathname.replace(/\/+$/,'')||'/';
  for(const key of [...url.searchParams.keys()])if(/^utm_/i.test(key)||['gclid','fbclid'].includes(key))url.searchParams.delete(key);
  url.searchParams.sort();
  return url.href;
 }catch{return undefined;}
}
function searchFailure(notes:string[]){return new AppError('service_unavailable','웹 검색에 실패했습니다. '+notes.join(' · ')+' 검색어를 바꾸거나 다른 모드로 다시 시도하세요.',502);}

export async function webSearch(store:SearchStore,query:string,count:number,deps:SearchDeps={},signal?:AbortSignal,{mode='links',engine}:LinkOptions={}):Promise<SearchOutcome&{cached:boolean}>{
 const deadline=AbortSignal.timeout(totalMs),overall=signal?AbortSignal.any([signal,deadline]):deadline;
 let config:WebSearchConfig,keys:Awaited<ReturnType<typeof linkKeys>>;
 try{
  config=await untilAbort(overall,()=>readWebSearchConfig(store));
  keys=await untilAbort(overall,()=>linkKeys(config,deps.keys));
 }catch(error){if(signal?.aborted)throw error;throw searchFailure(['검색 설정 확인 시간 초과']);}
 const runtime=runtimeFor(store,config,keys),ordered=candidates(config,engine);
 const eligible=ordered.filter(id=>keys[id]&&!config.disabled?.includes(id)&&!resting(runtime,id));
 const cacheKey=JSON.stringify([mode,mode==='deep'?eligible.slice(0,3):eligible,count,query.trim().toLowerCase()]);
 const hit=deps.fresh||engine?undefined:runtime.cache.get(cacheKey);
 if(hit&&Date.now()-hit.at<searchCacheMs)return {...hit.outcome,cached:true};
 const notes=new Map<Backend,string>();
 const attempt=async(id:Backend)=>{
  const raw=keys[id];
  if(!raw)return [];
  const bounded=AbortSignal.any([overall,AbortSignal.timeout(Math.min(deps.guard?.timeoutMs??attemptMs,attemptMs))]);
  try{
   const items=await untilAbort(bounded,async()=> (await run(id,config,raw,query,count,deps,bounded))
    .filter(item=>item.url.length<=2048&&normalUrl(item.url)).slice(0,count)
    .map(item=>({title:clip(item.title,200),url:item.url,snippet:clip(item.snippet,500)})));
   if(!items.length)notes.set(id,'결과 없음');
   return items;
  }catch(error){
   signal?.throwIfAborted();
   let reason='요청 또는 응답 처리 실패';
   if(error instanceof SearchHttpError){
    const {status}=error;
    reason=status===401&&id!=='duckduckgo'&&id!=='searxng'?'키 거부 (HTTP 401)':`HTTP ${status}`;
    if(status===401&&id!=='duckduckgo'&&id!=='searxng')runtime.rest.set(id,{reason,until:null});
    if(status===202||status===403||status===429){
     reason=(status===429?'요청 한도':'일시 차단')+` (HTTP ${status})`;
     runtime.rest.set(id,{reason,until:retryAt(error.retryAfter)});
    }
   }else if(bounded.aborted||error instanceof AppError&&error.code==='timeout')reason='시간 초과';
   else if(error instanceof AppError&&error.code==='secret_ref_unresolved')reason='API 키 '+error.message;
   notes.set(id,reason);return [];
  }
 };
 const ready=(id:Backend)=>{
  if(config.disabled?.includes(id)&&!engine){notes.set(id,'꺼짐');return false;}
  if(!keys[id]){notes.set(id,id==='searxng'?'주소 없음':'키 없음');return false;}
  const rest=resting(runtime,id);
  if(rest&&!engine){notes.set(id,`쉬는 중: ${rest.reason} (${rest.until===null?'설정 변경까지':new Date(rest.until).toISOString()+'까지'})`);return false;}
  if(overall.aborted){signal?.throwIfAborted();notes.set(id,'전체 시간 초과');return false;}
  return true;
 };
 const found=new Map<Backend,SearchResult[]>();
 if(mode==='deep'){
  const batch:Backend[]=[];
  for(const id of ordered)if(ready(id)&&batch.length<3)batch.push(id);
  const results=await Promise.all(batch.map(attempt));
  batch.forEach((id,i)=>{if(results[i]?.length)found.set(id,results[i]!);});
 }else for(const id of ordered){
  if(!ready(id))continue;
  const results=await attempt(id);
  if(results.length){found.set(id,results);break;}
 }
 signal?.throwIfAborted();
 const summary=ordered.flatMap(id=>notes.has(id)?[linkLabels[id]+': '+notes.get(id)]:[]);
 const engines=[...found.keys()],backend=engines[0];
 if(!backend)throw searchFailure(summary);
 let results=found.get(backend)!;
 if(mode==='deep'){
  const merged=new Map<string,SearchResult>();
  for(let i=0;i<count;i++)for(const [id,items] of found){
   const item=items[i];if(!item)continue;
   const key=normalUrl(item.url)!;
   const previous=merged.get(key);
   if(previous){if(!previous.engines!.includes(id))previous.engines!.push(id);}
   else merged.set(key,{...item,engines:[id]});
  }
  results=[...merged.values()].slice(0,count);
 }
 const outcome:SearchOutcome={backend,engines,results,notes:summary};
 if(!engine){runtime.cache.set(cacheKey,{at:Date.now(),outcome});if(runtime.cache.size>200)runtime.cache.delete(runtime.cache.keys().next().value!);}
 return {...outcome,cached:false};
}
