import type {NativeModelUsage} from '@agent-os/contracts/native-stats';
import {readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {guardedFetch,parseWebUrl} from './native-web-guard.ts';
import {resolveSecret} from './secret-ref.ts';
import {answerProviders,checkSearchResponse,readWebSearchConfig,untilAbort,webSearch,type SearchDeps,type SearchOutcome,type SearchResult,type SearchStore,type WebSearchConfig} from './native-web-search.ts';

/*
 * "Answer-style" web search: a model with the vendor's own search tool returns a short synthesized answer plus numbered sources.
 *
 * Official APIs (checked 2026-12; models are overridable in the web-search config because vendors rename them often):
 *  - Gemini   POST /v1beta/models/{model}:generateContent with tools:[{google_search:{}}]; sources in
 *             candidates[0].groundingMetadata.groundingChunks[].web{uri,title}.  https://ai.google.dev/gemini-api/docs/google-search
 *  - Perplexity Sonar  POST /chat/completions (OpenAI-compatible), model "sonar"; sources in search_results[] / citations[].
 *             https://docs.perplexity.ai/docs/agent-api/migrate-from-sonar/overview (Sonar sync requests keep working, being moved to the Agent API)
 *  - OpenAI   POST /v1/responses with tools:[{type:"web_search"}]; output[].content[].annotations[type=url_citation].
 *             https://developers.openai.com/api/docs/guides/tools-web-search
 *  - Anthropic POST /v1/messages with tools:[{type:"web_search_20250305",name:"web_search"}] (basic version; 20260209/20260318 add
 *             dynamic filtering which needs code execution); text blocks carry citations[type=web_search_result_location].
 *             https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
 *
 * Credentials: only an inline API key (or API-key environment value) of a configured model connection, plus Perplexity's own key in the
 * web-search config. Subscription OAuth/token credentials (ChatGPT/Codex, Claude Max, Gemini CLI) are never used: these are billed API
 * products and no vendor documents accepting subscription tokens there. Requests go through guardedFetch (public hosts only; the vendors
 * are public, so nothing needs the loopback exception outside tests). Errors never include response bodies or keys.
 */
export type AnswerBackend=typeof answerProviders[number];
/** The order `auto` tries answer backends in. */
export const answerOrder:readonly AnswerBackend[]=['gemini','perplexity','openai','anthropic'];
export const answerLabels:Record<AnswerBackend,string>={gemini:'Gemini(Google 검색 그라운딩)',perplexity:'Perplexity Sonar',openai:'OpenAI 웹 검색',anthropic:'Claude 웹 검색'};
export const defaultAnswerModels:Record<AnswerBackend,string>={gemini:'gemini-3.8-flash',perplexity:'sonar',openai:'gpt-6-luna',anthropic:'claude-haiku-5-5'};
const defaultBases:Record<AnswerBackend,string>={gemini:'https://generativelanguage.googleapis.com',perplexity:'https://api.perplexity.ai',openai:'https://api.openai.com',anthropic:'https://api.anthropic.com'};

export interface AnswerKeys {ollama?():Promise<string|undefined>;gemini():Promise<string|undefined>;openai():Promise<string|undefined>;anthropic():Promise<string|undefined>}
/** API keys of configured model connections (never OAuth/subscription tokens). */
export function connectionAnswerKeys(privateRoot:string):AnswerKeys{
 const providers={ollama:['ollama-cloud'],gemini:['google'],openai:['openai'],anthropic:['anthropic']} as const;
 const variables={ollama:['OLLAMA_API_KEY'],gemini:['GEMINI_API_KEY','GOOGLE_API_KEY'],openai:['OPENAI_API_KEY'],anthropic:['ANTHROPIC_API_KEY']} as const;
 const Row=z.object({providerId:z.string(),status:z.string(),environment:z.record(z.string(),z.string()).default({}),profiles:z.array(z.object({credential:z.object({type:z.string(),key:z.string().optional()}).loose()}).loose()).default([])}).loose();
 const find=async(kind:keyof typeof providers)=>{
  let names:string[]=[];
  try{names=await readdir(privateRoot);}catch{return undefined;}
  for(const name of names.sort()){
   try{
    const row=Row.parse(JSON.parse(await readFile(join(privateRoot,name,'connection.json'),'utf8')));
    if(row.status!=='configured'||!(providers[kind] as readonly string[]).includes(row.providerId))continue;
    for(const profile of row.profiles)if(profile.credential.type==='api_key'&&profile.credential.key?.trim())return profile.credential.key.trim();
    for(const variable of variables[kind]){const value=row.environment[variable]?.trim();if(value)return value;}
   }catch{/* not a connection directory */}
  }
  return undefined;
 };
 return {ollama:()=>find('ollama'),gemini:()=>find('gemini'),openai:()=>find('openai'),anthropic:()=>find('anthropic')};
}
let defaultKeys:AnswerKeys|undefined;
/** main.ts registers where the model connections live; tools and routes use it unless a test passes keys. */
export const setAnswerKeys=(keys:AnswerKeys|undefined)=>{defaultKeys=keys;};
export const currentAnswerKeys=()=>defaultKeys;

/** Which answer backends have a credential right now (booleans only; the keys stay here). */
export async function answerAvailability(config:WebSearchConfig,keys:AnswerKeys|undefined):Promise<Record<AnswerBackend,boolean>>{
 const has=async(read:(()=>Promise<string|undefined>)|undefined)=>!!(await read?.().catch(()=>undefined));
 return {gemini:await has(keys?.gemini),perplexity:!!config.perplexityKey,openai:await has(keys?.openai),anthropic:await has(keys?.anthropic)};
}
/** The answer backends tried for this config, in order: the chosen one, or every available one in the `auto` order. */
export function answerCandidates(config:WebSearchConfig,available:Record<AnswerBackend,boolean>):AnswerBackend[]{
 if(config.provider==='auto')return answerOrder.filter(name=>available[name]);
 return (answerProviders as readonly string[]).includes(config.provider)&&available[config.provider as AnswerBackend]?[config.provider as AnswerBackend]:[];
}

export interface AnswerSource {title:string;url:string}
export interface AnswerUsage {inputTokens:number;outputTokens:number}
export interface AnswerResult {backend:AnswerBackend;model:string;answer:string;sources:AnswerSource[];usage?:AnswerUsage}
export interface AnswerOutcome {mode:'answer';result?:AnswerResult;/** Link results when no answer could be had. */links?:SearchOutcome&{cached:boolean};notes:string[];cached:boolean}

const clip=(value:string,max:number)=>{const chars=Array.from(value);return chars.length>max?chars.slice(0,max-1).join('')+'…':value;};
const instruction='Answer the question concisely (at most about 8 sentences) in the language of the question, using current web search results. Do not invent sources.';
const num=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:0;
const Obj=z.record(z.string(),z.unknown());
const arr=(value:unknown):unknown[]=>Array.isArray(value)?value:[];
const obj=(value:unknown):Record<string,unknown>=>{const parsed=Obj.safeParse(value);return parsed.success?parsed.data:{};};
const str=(value:unknown)=>typeof value==='string'?value:'';
function addSource(list:AnswerSource[],url:unknown,title:unknown){
 const link=str(url);
 if(!/^https?:\/\//i.test(link)||link.length>2048||list.some(item=>item.url===link))return;
 try{const parsed=parseWebUrl(link);list.push({url:link,title:clip(str(title)||parsed.hostname,200)});}catch{/* invalid source */}
}

export const parseGemini=(body:unknown):Omit<AnswerResult,'backend'|'model'>=>{
 const candidate=obj(arr(obj(body).candidates)[0]),sources:AnswerSource[]=[];
 const answer=arr(obj(candidate.content).parts).map(part=>str(obj(part).text)).join('').trim();
 for(const chunk of arr(obj(candidate.groundingMetadata).groundingChunks)){const web=obj(obj(chunk).web);addSource(sources,web.uri,web.title);}
 const usage=obj(obj(body).usageMetadata);
 return {answer,sources,usage:{inputTokens:num(usage.promptTokenCount),outputTokens:num(usage.candidatesTokenCount)}};
};
export const parsePerplexity=(body:unknown):Omit<AnswerResult,'backend'|'model'>=>{
 const root=obj(body),sources:AnswerSource[]=[];
 const answer=str(obj(obj(arr(root.choices)[0]).message).content).trim();
 for(const item of arr(root.search_results))addSource(sources,obj(item).url,obj(item).title);
 for(const item of arr(root.citations))addSource(sources,typeof item==='string'?item:obj(item).url,'');
 const usage=obj(root.usage);
 return {answer,sources,usage:{inputTokens:num(usage.prompt_tokens),outputTokens:num(usage.completion_tokens)}};
};
export const parseOpenAI=(body:unknown):Omit<AnswerResult,'backend'|'model'>=>{
 const root=obj(body),sources:AnswerSource[]=[],texts:string[]=[];
 for(const item of arr(root.output)){
  if(obj(item).type!=='message')continue;
  for(const part of arr(obj(item).content)){
   const block=obj(part);if(block.type!=='output_text')continue;
   texts.push(str(block.text));
   for(const note of arr(block.annotations))if(obj(note).type==='url_citation')addSource(sources,obj(note).url,obj(note).title);
  }
 }
 const usage=obj(root.usage);
 return {answer:texts.join('').trim(),sources,usage:{inputTokens:num(usage.input_tokens),outputTokens:num(usage.output_tokens)}};
};
export const parseAnthropic=(body:unknown):Omit<AnswerResult,'backend'|'model'>=>{
 const root=obj(body),sources:AnswerSource[]=[],texts:string[]=[],found:AnswerSource[]=[];
 // Text before the search ("I'll search for…") is narration: the answer is what follows the last search result.
 const blocks=arr(root.content),lastResult=blocks.map(item=>obj(item).type).lastIndexOf('web_search_tool_result');
 for(const item of blocks.slice(lastResult+1===0?0:lastResult+1)){
  const block=obj(item);
  if(block.type==='text'){
   texts.push(str(block.text));
   for(const note of arr(block.citations))if(obj(note).type==='web_search_result_location')addSource(sources,obj(note).url,obj(note).title);
  }
 }
 for(const item of blocks){const block=obj(item);if(block.type==='web_search_tool_result')for(const hit of arr(block.content))addSource(found,obj(hit).url,obj(hit).title);}
 // Cited pages first; the other pages the search returned follow.
 for(const item of found)addSource(sources,item.url,item.title);
 const usage=obj(root.usage);
 return {answer:texts.join('').trim(),sources,usage:{inputTokens:num(usage.input_tokens),outputTokens:num(usage.output_tokens)}};
};

function modelOf(config:WebSearchConfig,backend:AnswerBackend){return config[(backend+'Model') as 'geminiModel']??defaultAnswerModels[backend];}

function geminiRequest(config:WebSearchConfig,key:string,query:string,deps:SearchDeps,signal:AbortSignal|undefined){
 const model=modelOf(config,'gemini'),base=(deps.endpoints?.gemini??defaultBases.gemini).replace(/\/+$/,'');
 return guardedFetch(base+'/v1beta/models/'+encodeURIComponent(model)+':generateContent',{
  ...deps.guard,signal,timeoutMs:60_000,maxRedirects:0,method:'POST',maxBytes:2*1024*1024,
  headers:{'content-type':'application/json',accept:'application/json','x-goog-api-key':key},
  body:JSON.stringify({contents:[{role:'user',parts:[{text:instruction+'\n\nQuestion: '+query}]}],tools:[{google_search:{}}]}),
 });
}

export async function geminiLinks(config:WebSearchConfig,key:string,query:string,count:number,deps:SearchDeps,signal:AbortSignal):Promise<SearchResult[]>{
 const model=modelOf(config,'gemini'),response=await geminiRequest(config,key,query,deps,signal);
 checkSearchResponse(response);
 const body:unknown=JSON.parse(response.body.toString('utf8'));
 const {usage}=parseGemini(body);
 deps.onUsage?.({backend:'gemini',model,inputTokens:usage?.inputTokens??0,outputTokens:usage?.outputTokens??0});
 const metadata=obj(obj(arr(obj(body).candidates)[0]).groundingMetadata),chunks=arr(metadata.groundingChunks);
 const excerpts=new Map<number,string[]>();
 for(const raw of arr(metadata.groundingSupports)){
  const support=obj(raw),text=str(obj(support.segment).text).trim();
  if(!text)continue;
  for(const index of arr(support.groundingChunkIndices)){
   if(typeof index!=='number'||!Number.isInteger(index)||index<0||index>=chunks.length)continue;
   const parts=excerpts.get(index)??[];
   if(parts.length<5&&!parts.includes(text)){parts.push(text);excerpts.set(index,parts);}
  }
 }
 const results:SearchResult[]=[];
 for(const [index,chunk] of chunks.entries()){
  const web=obj(obj(chunk).web),source:AnswerSource[]=[];
  addSource(source,web.uri,web.title);
  const item=source[0];if(!item)continue;
  if(results.some(result=>result.url===item.url))continue;
  results.push({...item,snippet:(excerpts.get(index)??[]).join(' ')});
  if(results.length>=count)break;
 }
 // Resolve only Google grounding wrappers, not arbitrary citations. Never carry the API headers or body.
 const bounded=AbortSignal.any([signal,AbortSignal.timeout(1500)]);
 const {allowAddress,validateAddress,resolveHost,ca}=deps.guard??{};
 await Promise.all(results.filter(item=>{
  const url=new URL(item.url);
  return url.protocol==='https:'&&url.hostname==='vertexaisearch.cloud.google.com'&&url.pathname.startsWith('/grounding-api-redirect/');
 }).slice(0,5).map(async item=>{
  try{
   const resolved=await untilAbort(bounded,()=>guardedFetch(item.url,{
    ...allowAddress?{allowAddress}:{},...validateAddress?{validateAddress}:{},...resolveHost?{resolveHost}:{},...ca?{ca}:{},
    signal:bounded,timeoutMs:1500,maxRedirects:3,maxBytes:1024,
   }));
   if(resolved.redirects&&resolved.status>=200&&resolved.status<300&&resolved.url.length<=2048)item.url=resolved.url;
  }catch{/* Keep the original URL and title if the redirect cannot be resolved safely. */}
 }));
 signal.throwIfAborted();
 return results;
}

function otherAnswerRequest(backend:Exclude<AnswerBackend,'gemini'>,model:string,key:string,query:string,deps:SearchDeps,signal:AbortSignal|undefined){
 const base=(deps.endpoints?.[backend]??defaultBases[backend]).replace(/\/+$/,'');
 const json={'content-type':'application/json',accept:'application/json'};
 let path:string,headers:Record<string,string>,body:unknown;
 if(backend==='perplexity'){
  path='/chat/completions';headers={...json,authorization:'Bearer '+key};
  body={model,messages:[{role:'system',content:instruction},{role:'user',content:query}]};
 }else if(backend==='openai'){
  path='/v1/responses';headers={...json,authorization:'Bearer '+key};
  body={model,tools:[{type:'web_search'}],input:instruction+'\n\nQuestion: '+query};
 }else{
  path='/v1/messages';headers={...json,'x-api-key':key,'anthropic-version':'2023-06-01'};
  body={model,max_tokens:1024,tools:[{type:'web_search_20250305',name:'web_search',max_uses:3}],messages:[{role:'user',content:instruction+'\n\nQuestion: '+query}]};
 }
 return guardedFetch(base+path,{...deps.guard,signal,timeoutMs:60_000,maxRedirects:0,method:'POST',maxBytes:2*1024*1024,headers,body:JSON.stringify(body)});
}

async function call(backend:AnswerBackend,config:WebSearchConfig,key:string,query:string,deps:SearchDeps,signal:AbortSignal|undefined):Promise<AnswerResult>{
 const model=modelOf(config,backend),label=answerLabels[backend];
 const response=backend==='gemini'?await geminiRequest(config,key,query,deps,signal):await otherAnswerRequest(backend,model,key,query,deps,signal);
 if(response.status===401||response.status===403)throw new AppError('forbidden',label+' API 키가 거부되었거나 이 키로는 웹 검색을 쓸 수 없습니다 (HTTP '+response.status+').',502);
 if(response.status===429)throw new AppError('rate_limited',label+' 요청 한도에 걸렸습니다 (HTTP 429).',429);
 if(response.status<200||response.status>=300)throw new AppError('service_unavailable',label+' 요청이 HTTP '+response.status+'로 실패했습니다.',502);
 let parsed:unknown;
 try{parsed=JSON.parse(response.body.toString('utf8'));}catch{throw new AppError('service_unavailable',label+' 응답을 읽지 못했습니다.',502);}
 const part=(backend==='gemini'?parseGemini:backend==='perplexity'?parsePerplexity:backend==='openai'?parseOpenAI:parseAnthropic)(parsed);
 if(!part.answer)throw new AppError('service_unavailable',label+'가 답변을 돌려주지 않았습니다.',502);
 return {backend,model,...part,answer:clip(part.answer,6000),sources:part.sources.slice(0,12)};
}

const usageProviders:Record<string,string>={gemini:'google',perplexity:'perplexity',openai:'openai',anthropic:'anthropic'};
/** The usage record of one model-backed search. Its price stays unknown: the provider's search fee is not in the token counts. */
export function searchUsage(usage:{backend:string;model:string;inputTokens:number;outputTokens:number}):NativeModelUsage{
 const label=answerLabels[usage.backend as AnswerBackend]??usage.backend;
 return {source:'search',connectionId:'web-search:'+usage.backend,connectionLabel:label,provider:usageProviders[usage.backend]??usage.backend,model:usage.model,
  input:usage.inputTokens,output:usage.outputTokens,cacheRead:0,cacheWrite:0,cost:0,costSource:'none',stopReason:'stop'};
}

const answers=new Map<string,{at:number;result:AnswerResult}>();
export const clearAnswerCache=()=>answers.clear();
const cacheMs=10*60_000;

/**
 * mode "answer": the first answer backend that works. A failing backend is noted (never with its body or key) and the next one is tried;
 * with none left the normal link search answers instead, so the tool always returns something useful.
 */
export async function webAnswer(store:SearchStore,query:string,count:number,deps:SearchDeps={},signal?:AbortSignal,engine?:AnswerBackend):Promise<AnswerOutcome>{
 const config=await readWebSearchConfig(store),keys=deps.keys??currentAnswerKeys();
 const available=await answerAvailability(config,keys),candidates=engine?(available[engine]?[engine]:[]):answerCandidates(config,available),notes:string[]=[];
 if(!engine&&!candidates.length)notes.push(config.provider==='auto'||(answerProviders as readonly string[]).includes(config.provider)?'사용할 수 있는 답변형 백엔드가 없어 링크 검색을 했습니다 (API 키 연결 또는 Perplexity 키 필요).':'검색 백엔드가 '+config.provider+'(으)로 지정되어 링크 검색을 했습니다.');
 for(const backend of candidates){
  const cacheKey=backend+'\0'+modelOf(config,backend)+'\0'+query.trim().toLowerCase(),hit=deps.fresh?undefined:answers.get(cacheKey);
  if(hit&&Date.now()-hit.at<cacheMs)return {mode:'answer',result:hit.result,notes,cached:true};
  try{
   // A stored key or connection key may be a SecretRef (secret-ref.ts); a failure to resolve it is noted like any backend failure.
   const raw=backend==='perplexity'?config.perplexityKey:await keys?.[backend]();
   if(!raw)continue;
   const key=await resolveSecret(raw);
   const result=await call(backend,config,key,query,deps,signal);
   answers.set(cacheKey,{at:Date.now(),result});if(answers.size>100)answers.delete(answers.keys().next().value!);
   deps.onUsage?.({backend,model:result.model,inputTokens:result.usage?.inputTokens??0,outputTokens:result.usage?.outputTokens??0});
   return {mode:'answer',result,notes,cached:false};
  }catch(error){
   if(signal?.aborted)throw error;
   notes.push(answerLabels[backend]+' 실패: '+(error instanceof AppError?error.message:'요청을 보내지 못했습니다.'));
  }
 }
 if(engine)throw new AppError('service_unavailable',notes.join(' · ')||answerLabels[engine]+': 키 없음',502);
 const links=await webSearch(store,query,count,deps,signal);
 if(candidates.length)notes.push('링크 검색으로 대신했습니다.');
 return {mode:'answer',links,notes,cached:false};
}
