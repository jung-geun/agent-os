import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {decodeEntities} from './native-web-extract.ts';
import {guardedFetch,type GuardOptions} from './native-web-guard.ts';
import {isSecretRef,parseSecretRef,resolveSecret,secretRefKind} from './secret-ref.ts';

/*
 * web_search backends: Brave Search API, Tavily, a SearXNG instance, or (nothing configured) DuckDuckGo's HTML page parsed
 * without dependencies. The configuration is one private file (web-search.json in the PrivateStore); secrets are only ever
 * shown as 설정됨 / 없음. Identical queries are cached for 10 minutes. A key may be a SecretRef (env:, file:, keychain:, op://; see
 * secret-ref.ts): it is stored as written and resolved only when a request needs it; the status names only the reference kind.
 */
export const webSearchFile='web-search.json';
export const answerProviders=['gemini','perplexity','openai','anthropic'] as const;
export const searchProviders=['auto','brave','tavily','searxng','duckduckgo',...answerProviders] as const;
export const WebSearchConfig=z.object({
 provider:z.enum(searchProviders).default('auto'),
 braveKey:z.string().min(1).max(500).optional(),
 tavilyKey:z.string().min(1).max(500).optional(),
 searxngUrl:z.string().url().max(500).optional(),
 perplexityKey:z.string().min(1).max(500).optional(),
 /** Optional model overrides of the answer backends (the vendors rename models often). */
 geminiModel:z.string().min(1).max(100).optional(),perplexityModel:z.string().min(1).max(100).optional(),openaiModel:z.string().min(1).max(100).optional(),anthropicModel:z.string().min(1).max(100).optional(),
}).strict();
export type WebSearchConfig=z.infer<typeof WebSearchConfig>;
export interface SearchStore {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}

export async function readWebSearchConfig(store:SearchStore):Promise<WebSearchConfig>{
 const raw=await store.get(webSearchFile).catch(()=>undefined);
 if(!raw)return {provider:'auto'};
 try{const parsed=WebSearchConfig.safeParse(JSON.parse(raw));return parsed.success?parsed.data:{provider:'auto'};}catch{return {provider:'auto'};}
}
/** `null` clears a field. */
export const WebSearchPatch=z.object({
 provider:z.enum(searchProviders).optional(),
 braveKey:z.string().trim().min(1).max(500).nullable().optional(),
 tavilyKey:z.string().trim().min(1).max(500).nullable().optional(),
 searxngUrl:z.string().trim().url().max(500).refine(value=>/^https?:\/\//i.test(value),'http/https URL이어야 합니다').nullable().optional(),
 perplexityKey:z.string().trim().min(1).max(500).nullable().optional(),
 geminiModel:z.string().trim().min(1).max(100).nullable().optional(),perplexityModel:z.string().trim().min(1).max(100).nullable().optional(),openaiModel:z.string().trim().min(1).max(100).nullable().optional(),anthropicModel:z.string().trim().min(1).max(100).nullable().optional(),
}).strict();
export async function updateWebSearchConfig(store:SearchStore,input:unknown):Promise<WebSearchConfig>{
 const patch=WebSearchPatch.parse(input),next:Record<string,unknown>={...await readWebSearchConfig(store)};
 // A malformed reference is refused when saved (only its shape is checked here; it is resolved when a search needs it).
 for(const key of [patch.braveKey,patch.tavilyKey,patch.perplexityKey])if(isSecretRef(key))parseSecretRef(key);
 for(const [key,value] of Object.entries(patch)){if(value===null)delete next[key];else if(value!==undefined)next[key]=value;}
 const config=WebSearchConfig.parse(next);
 await store.set(webSearchFile,JSON.stringify(config));
 return config;
}
/** What may be shown: only whether each secret is set, and for a reference only its kind (env/file/keychain/op). */
export function webSearchStatus(config:WebSearchConfig){
 return {refs:{braveKey:secretRefKind(config.braveKey)??null,tavilyKey:secretRefKind(config.tavilyKey)??null,perplexityKey:secretRefKind(config.perplexityKey)??null},provider:config.provider,braveKey:config.braveKey?'설정됨':'없음',tavilyKey:config.tavilyKey?'설정됨':'없음',searxngUrl:config.searxngUrl?'설정됨':'없음',perplexityKey:config.perplexityKey?'설정됨':'없음',models:{gemini:config.geminiModel??null,perplexity:config.perplexityModel??null,openai:config.openaiModel??null,anthropic:config.anthropicModel??null},backend:chooseBackend(config)};
}
export type Backend='brave'|'tavily'|'searxng'|'duckduckgo';
export function chooseBackend(config:WebSearchConfig):Backend{
 const ready:Record<Backend,boolean>={brave:!!config.braveKey,tavily:!!config.tavilyKey,searxng:!!config.searxngUrl,duckduckgo:true};
 // An answer-style provider (gemini…) is not a link backend: link searches (and the fallback of answers) use the link order.
 if(config.provider in ready&&ready[config.provider as Backend])return config.provider as Backend;
 return (['brave','tavily','searxng'] as const).find(name=>ready[name])??'duckduckgo';
}

export interface SearchResult {title:string;url:string;snippet:string}
export interface SearchOutcome {backend:Backend;results:SearchResult[];note?:string}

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
 /** Test hooks: where each backend lives and how the guarded fetch is relaxed. */
 endpoints?:Partial<Record<'brave'|'tavily'|'duckduckgo'|'gemini'|'perplexity'|'openai'|'anthropic',string>>;
 guard?:GuardOptions;
 /** Answer backends: where the API keys of the model connections come from (tests inject them). */
 keys?:import('./native-web-answer.ts').AnswerKeys;
 /** Called with the tokens of an answer request (model.usage journaling is not wired yet). */
 onUsage?:(usage:{backend:string;model:string;inputTokens:number;outputTokens:number})=>void;
 /** The settings screen's test search: skip the 10-minute cache. */
 fresh?:boolean;
}
const cache=new Map<string,{at:number;outcome:SearchOutcome}>();
export const searchCacheMs=10*60_000;
export const clearSearchCache=()=>cache.clear();

async function json(url:string,options:GuardOptions,what:string):Promise<unknown>{
 const response=await guardedFetch(url,options);
 if(response.status===401||response.status===403)throw new AppError('forbidden',what+' API 키가 거부되었습니다 (HTTP '+response.status+'). 키를 확인하세요.',502);
 if(response.status===429)throw new AppError('rate_limited',what+' 요청 한도에 걸렸습니다 (HTTP 429). 잠시 후 다시 시도하세요.',429);
 if(response.status<200||response.status>=300)throw new AppError('service_unavailable',what+' 검색이 HTTP '+response.status+'로 실패했습니다.',502);
 try{return JSON.parse(response.body.toString('utf8'));}catch{throw new AppError('service_unavailable',what+' 응답을 읽지 못했습니다.',502);}
}
const Brave=z.object({web:z.object({results:z.array(z.object({title:z.string(),url:z.string(),description:z.string().optional()}).loose())}).loose().optional()}).loose();
const Tavily=z.object({results:z.array(z.object({title:z.string(),url:z.string(),content:z.string().optional()}).loose())}).loose();
const Searx=z.object({results:z.array(z.object({title:z.string().optional(),url:z.string(),content:z.string().optional()}).loose())}).loose();

/** A stored key, resolved when it is a SecretRef; a failure names the backend and the reason, never the value. */
async function keyFor(what:string,value:string):Promise<string>{
 try{return await resolveSecret(value);}
 catch(error){if(error instanceof AppError)throw new AppError(error.code,what+' API 키 '+error.message,error.status);throw error;}
}
async function run(backend:Backend,config:WebSearchConfig,query:string,count:number,deps:SearchDeps,signal:AbortSignal|undefined):Promise<SearchResult[]>{
 const guard:GuardOptions={...deps.guard,signal};
 if(backend==='brave'){
  const url=(deps.endpoints?.brave??'https://api.search.brave.com/res/v1/web/search')+'?'+new URLSearchParams({q:query,count:String(count)});
  const parsed=Brave.parse(await json(url,{...guard,headers:{'x-subscription-token':await keyFor('Brave',config.braveKey!),accept:'application/json'}},'Brave'));
  return (parsed.web?.results??[]).map(item=>({title:plain(item.title),url:item.url,snippet:plain(item.description??'')}));
 }
 if(backend==='tavily'){
  const tavilyKey=await keyFor('Tavily',config.tavilyKey!);
  const response=await guardedFetch(deps.endpoints?.tavily??'https://api.tavily.com/search',{...guard,method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+tavilyKey,accept:'application/json'},body:JSON.stringify({query,max_results:count})});
  if(response.status===401||response.status===403)throw new AppError('forbidden','Tavily API 키가 거부되었습니다 (HTTP '+response.status+').',502);
  if(response.status<200||response.status>=300)throw new AppError('service_unavailable','Tavily 검색이 HTTP '+response.status+'로 실패했습니다.',502);
  const parsed=Tavily.parse(JSON.parse(response.body.toString('utf8')));
  return parsed.results.map(item=>({title:plain(item.title),url:item.url,snippet:plain(item.content??'')}));
 }
 if(backend==='searxng'){
  const base=new URL(config.searxngUrl!);
  base.pathname=base.pathname.replace(/\/+$/,'')+'/search';
  base.search=new URLSearchParams({q:query,format:'json'}).toString();
  const parsed=Searx.parse(await json(base.href,{...guard,// A self-hosted SearXNG is usually on the LAN or this Mac: the owner configured that address.
   allowAddress:()=>true},'SearXNG'));
  return parsed.results.map(item=>({title:plain(item.title??item.url),url:item.url,snippet:plain(item.content??'')}));
 }
 const response=await guardedFetch((deps.endpoints?.duckduckgo??'https://html.duckduckgo.com/html/')+'?'+new URLSearchParams({q:query}),guard);
 if(response.status===202||response.status===403||response.status===429)throw new AppError('rate_limited','DuckDuckGo가 자동 검색을 일시적으로 막았습니다 (HTTP '+response.status+'). 잠시 후 다시 시도하거나 Brave/Tavily/SearXNG 키를 설정하세요.',429);
 if(response.status<200||response.status>=300)throw new AppError('service_unavailable','DuckDuckGo 검색이 HTTP '+response.status+'로 실패했습니다.',502);
 return parseDuckDuckGo(response.body.toString('utf8'));
}

export async function webSearch(store:SearchStore,query:string,count:number,deps:SearchDeps={},signal?:AbortSignal):Promise<SearchOutcome&{cached:boolean}>{
 const config=await readWebSearchConfig(store),backend=chooseBackend(config),key=backend+'\0'+count+'\0'+query.trim().toLowerCase();
 const hit=deps.fresh?undefined:cache.get(key);
 if(hit&&Date.now()-hit.at<searchCacheMs)return {...hit.outcome,cached:true};
 const results=(await run(backend,config,query,count,deps,signal))
  .filter(item=>/^https?:\/\//i.test(item.url)).slice(0,count).map(item=>({title:clip(item.title,200),url:item.url,snippet:clip(item.snippet,500)}));
 const outcome:SearchOutcome={backend,results,...backend==='duckduckgo'?{note:'검색 API가 설정되지 않아 DuckDuckGo HTML 검색을 사용했습니다 (결과 수·품질이 제한적일 수 있음).'}:{}};
 // Only a search that found something is worth remembering for ten minutes.
 if(results.length){cache.set(key,{at:Date.now(),outcome});if(cache.size>200)cache.delete(cache.keys().next().value!);}
 return {...outcome,cached:false};
}
