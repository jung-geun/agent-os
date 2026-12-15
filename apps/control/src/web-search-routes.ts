import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {answerProviders,readWebSearchConfig,searchProviders,updateWebSearchConfig,webSearchStatus,type SearchDeps,type SearchStore,type WebSearchConfig} from './native-web-search.ts';
import {answerAvailability,answerCandidates,answerLabels,answerOrder,currentAnswerKeys,defaultAnswerModels,webAnswer,type AnswerKeys} from './native-web-answer.ts';
import {webSearch} from './native-web-search.ts';

/** Owner-only settings of the agent's web_search tool (keys live in the PrivateStore; they are never returned, only 설정됨/없음 and, for a SecretRef, its kind). */
export function registerWebSearchRoutes(app:FastifyInstance,{auth,store,keys,search}:{auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;store:SearchStore;keys?:AnswerKeys;/** Tests: vendor endpoints and a relaxed address check. */search?:SearchDeps}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 웹 검색 설정을 다룰 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 /** The status plus which answer backends the current connections allow (booleans and labels only, never a key). */
 const view=async(config:WebSearchConfig)=>{
  const available=await answerAvailability(config,keys??currentAnswerKeys()),using=answerCandidates(config,available);
  return {...webSearchStatus(config),providers:searchProviders,answer:{
   backends:answerProviders.map(id=>({id,label:answerLabels[id],available:available[id],defaultModel:defaultAnswerModels[id],source:id==='perplexity'?'Perplexity API 키(아래 입력)':'API 키 연결',note:id==='perplexity'?'':'API 키 연결에서만 사용 가능 (구독 로그인으로는 쓸 수 없음)'})),
   autoOrder:answerOrder,using:using[0]??null}};
 };
 app.get('/api/native-agent/web-search',async(request,reply)=>{await owner(request);reply.header('cache-control','no-store');return view(await readWebSearchConfig(store));});
 app.put('/api/native-agent/web-search',async(request,reply)=>{await owner(request,true);reply.header('cache-control','no-store');return view(await updateWebSearchConfig(store,request.body));});
 /** 테스트 검색: one real search with the saved settings (no cache); returns a short summary, never keys. */
 app.post('/api/native-agent/web-search/test',async(request,reply)=>{
  await owner(request,true);reply.header('cache-control','no-store');
  const body=z.object({query:z.string().trim().min(1).max(200).default('오늘 서울 날씨'),mode:z.enum(['links','answer']).default('links')}).strict().parse(request.body??{});
  const deps:SearchDeps={...search,...keys?{keys}:{},fresh:true},started=Date.now();
  try{
   if(body.mode==='answer'){
    const outcome=await webAnswer(store,body.query,5,deps);
    return outcome.result?{ok:true,mode:'answer',backend:outcome.result.backend,label:answerLabels[outcome.result.backend],model:outcome.result.model,answer:outcome.result.answer.slice(0,1200),sources:outcome.result.sources.slice(0,6),notes:outcome.notes,ms:Date.now()-started}
     :{ok:true,mode:'answer',backend:outcome.links!.backend,label:'링크 검색(대체)',answer:'',sources:outcome.links!.results.slice(0,6).map(item=>({title:item.title,url:item.url})),notes:outcome.notes,ms:Date.now()-started};
   }
   const outcome=await webSearch(store,body.query,5,deps);
   return {ok:true,mode:'links',backend:outcome.backend,label:outcome.backend,answer:'',sources:outcome.results.slice(0,6).map(item=>({title:item.title,url:item.url})),notes:outcome.note?[outcome.note]:[],ms:Date.now()-started};
  }catch(error){
   return {ok:false,mode:body.mode,error:error instanceof AppError?error.message:'검색을 실행하지 못했습니다.',ms:Date.now()-started};
  }
 });
}

/**
 * Rows for the agentos_settings catalogue (spread into its list). Only the non-secret choice of backend can be changed by the
 * agent; the keys themselves stay owner-only and show as 설정됨/없음 (see webSearchSecrets).
 */
export function webSearchSettings(store:SearchStore){
 return [{
  key:'web.search.provider',group:'웹 검색',description:'web_search 백엔드. auto는 링크 검색은 설정된 Brave → Tavily → SearXNG 순(없으면 DuckDuckGo HTML), 답변형(mode answer)은 연결된 Gemini → Perplexity → OpenAI → Claude 순. gemini|perplexity|openai|anthropic는 답변형 전용 선택입니다. API 키·SearXNG 주소는 웹 콘솔 소유자만 설정합니다.',
  values:searchProviders.join(' | '),who:'manager' as const,
  read:async()=>(await readWebSearchConfig(store)).provider,
  parse:(input:unknown)=>{const parsed=z.enum(searchProviders).safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw new AppError('invalid_input',searchProviders.join(', ')+' 중 하나여야 합니다.',422);return parsed.data;},
  write:async(value:unknown)=>{await updateWebSearchConfig(store,{provider:value});},
 }];
}
export async function webSearchSecrets(store:SearchStore):Promise<{key:string;state:string}[]>{
 const status=webSearchStatus(await readWebSearchConfig(store));
 // A SecretRef key shows its kind only ("설정됨 · 참조: keychain"), never the reference's target or value.
 const shown=(state:string,ref:string|null)=>ref?state+' · 참조: '+ref:state;
 return [{key:'web.search.braveKey',state:shown(status.braveKey,status.refs.braveKey)},{key:'web.search.tavilyKey',state:shown(status.tavilyKey,status.refs.tavilyKey)},{key:'web.search.searxngUrl',state:status.searxngUrl},{key:'web.search.perplexityKey',state:shown(status.perplexityKey,status.refs.perplexityKey)}];
}
