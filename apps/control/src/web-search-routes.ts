import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {answerProviders,disabledEngines,engineOrder,linkEngine,linkEngineStatus,linkLabels,linkOrder,readWebSearchConfig,searchProviders,updateWebSearchConfig,webSearchStatus,type SearchDeps,type SearchStore,type WebSearchConfig} from './native-web-search.ts';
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
  const available=await answerAvailability(config,keys??search?.keys??currentAnswerKeys()),using=answerCandidates(config,available);
  const engines=await linkEngineStatus(store,config,keys??search?.keys);
  const status=webSearchStatus(config);
  const preferred=engines.find(item=>item.id===config.provider);
  const ready=engines.find(item=>item.enabled&&item.state==='사용 가능');
  const backend=preferred?.enabled&&preferred.state==='사용 가능'?preferred.id:preferred&&!status.failover?null:ready?.id??null;
  return {...status,backend,engines,providers:searchProviders,answer:{
   backends:answerProviders.map(id=>({id,label:answerLabels[id],available:available[id],defaultModel:defaultAnswerModels[id],source:id==='perplexity'?'Perplexity API 키(아래 입력)':'API 키 연결',note:id==='perplexity'?'':'API 키 연결에서만 사용 가능 (구독 로그인으로는 쓸 수 없음)'})),
   autoOrder:answerOrder,using:using[0]??null}};
 };
 app.get('/api/native-agent/web-search',async(request,reply)=>{await owner(request);reply.header('cache-control','no-store');return view(await readWebSearchConfig(store));});
 app.put('/api/native-agent/web-search',async(request,reply)=>{await owner(request,true);reply.header('cache-control','no-store');return view(await updateWebSearchConfig(store,request.body));});
 /** 테스트 검색: one real search with the saved settings (no cache); returns a short summary, never keys. */
 app.post('/api/native-agent/web-search/test',async(request,reply)=>{
  await owner(request,true);reply.header('cache-control','no-store');
  const body=z.object({query:z.string().trim().min(1).max(200).default('오늘 서울 날씨'),mode:z.enum(['links','answer','deep']).default('links'),engine:z.enum([...linkOrder,...answerProviders.filter(id=>id!=='gemini')]).optional()}).strict().parse(request.body??{});
  const deps:SearchDeps={...search,...keys?{keys}:{},fresh:true},started=Date.now();
  try{
   if(body.mode==='answer'){
    const selected=body.engine===undefined?undefined:z.enum(answerProviders).parse(body.engine);
    const outcome=await webAnswer(store,body.query,5,deps,undefined,selected);
    return outcome.result?{ok:true,mode:'answer',backend:outcome.result.backend,label:answerLabels[outcome.result.backend],model:outcome.result.model,answer:outcome.result.answer.slice(0,1200),sources:outcome.result.sources.slice(0,6),notes:outcome.notes,ms:Date.now()-started}
     :{ok:true,mode:'answer',backend:outcome.links!.backend,label:'링크 검색(대체)',answer:'',sources:outcome.links!.results.slice(0,6).map(item=>({title:item.title,url:item.url})),notes:[...outcome.notes,...outcome.links!.notes],ms:Date.now()-started};
   }
   const selected=body.engine===undefined?undefined:linkEngine.parse(body.engine);
   const outcome=await webSearch(store,body.query,5,deps,undefined,{mode:body.mode,...selected?{engine:selected}:{}});
   return {ok:true,mode:body.mode,backend:outcome.backend,label:outcome.engines.map(id=>linkLabels[id]).join(', '),answer:'',sources:outcome.results.slice(0,6).map(({title,url,engines})=>({title,url,engines:engines?.map(id=>linkLabels[id])})),notes:outcome.notes,ms:Date.now()-started};
  }catch(error){
   return {ok:false,mode:body.mode,error:error instanceof AppError?error.message:'검색을 실행하지 못했습니다.',ms:Date.now()-started};
  }
 });
}

/** Non-secret settings for the agentos_settings catalogue. Keys stay in the owner web console. */
export function webSearchSettings(store:SearchStore){
 const row=<T>(field:'provider'|'order'|'disabled'|'failover',description:string,values:string,schema:z.ZodType<T>,fallback:T,who:'manager'|'owner'='owner')=>({
  key:'web.search.'+field,group:'웹 검색',description,values,who,
  read:async()=>(await readWebSearchConfig(store))[field]??fallback,
  parse:(input:unknown)=>{const parsed=schema.safeParse(input);if(!parsed.success)throw new AppError('invalid_input','허용 값: '+values,422);return parsed.data;},
  write:async(value:unknown)=>{await updateWebSearchConfig(store,{[field]:value});},
 });
 const provider=z.preprocess(input=>typeof input==='string'?input.trim().toLowerCase():input,z.enum(searchProviders));
 return [
  row('provider','웹 검색 백엔드. 링크 검색은 아래 순서를, 답변형 자동 검색은 Gemini → Perplexity → OpenAI → Claude 순서를 따릅니다.',searchProviders.join(' | '),provider,'auto','manager'),
  row('order','자동 링크 검색과 장애 전환에 쓸 엔진 순서입니다.',linkOrder.join(' → ')+' (엔진 6개의 순서 배열)',engineOrder,[...linkOrder]),
  row('disabled','링크 검색에서 끌 엔진 목록입니다.',linkOrder.join(' | ')+' (배열)',disabledEngines,[]),
  row('failover','링크 엔진을 직접 지정했을 때 실패하면 다른 엔진으로 넘어갑니다.', 'true | false',z.boolean(),true),
  {key:'web.search.status',group:'웹 검색',description:'링크 엔진별 사용 상태와 대기 종료 시각입니다.',values:'읽기 전용',who:'owner' as const,readOnly:true,
   read:async()=>await linkEngineStatus(store,await readWebSearchConfig(store)),
   parse:()=>{throw new AppError('forbidden','읽기 전용 설정입니다.',403);},
   write:async()=>{throw new AppError('forbidden','읽기 전용 설정입니다.',403);},
  },
 ];
}
export async function webSearchSecrets(store:SearchStore):Promise<{key:string;state:string}[]>{
 const status=webSearchStatus(await readWebSearchConfig(store));
 // A SecretRef key shows its kind only ("설정됨 · 참조: keychain"), never the reference's target or value.
 const shown=(state:string,ref:string|null)=>ref?state+' · 참조: '+ref:state;
 return [{key:'web.search.braveKey',state:shown(status.braveKey,status.refs.braveKey)},{key:'web.search.tavilyKey',state:shown(status.tavilyKey,status.refs.tavilyKey)},{key:'web.search.searxngUrl',state:status.searxngUrl},{key:'web.search.perplexityKey',state:shown(status.perplexityKey,status.refs.perplexityKey)},{key:'web.search.ollamaKey',state:shown(status.ollamaKey,status.refs.ollamaKey)}];
}
