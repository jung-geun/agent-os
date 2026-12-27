import {useId} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ChatRecommendations,type ChatRecommendation} from '@agent-os/contracts/chat-start';
import {api} from './api.ts';
import {relativeTime} from './agent-chat-model.ts';
import './agent-chat-start.css';

/*
 * The start screen of an empty chat: a heading, the composer (the same element as in a running conversation, placed here by CSS) and what
 * the owner could begin with. Nothing on this screen sends or starts anything by itself.
 */
export const StartHead=()=><div className="chat-start-head"><h2>무엇을 도와드릴까요?</h2></div>;

/**
 * The draft after a recommendation is pressed: it replaces the one an earlier press put there (`filled`), never the owner's own words, which
 * stay in front of it.
 */
export function withRecommendation(draft:string,filled:string,text:string):string{
 if(!draft.trim()||draft===filled)return text;
 return draft.includes(text)?draft:draft.trimEnd()+'\n\n'+text;
}

const sourceLabels:Record<ChatRecommendation['source'],string>={question:'질문',graph:'작업 그래프',run:'멈춘 작업',todo:'할 일'};
const recommendKey=['chat-start','recommendations'] as const;
/** What the server picked from the owner's unfinished web chats (chat-recommendations.ts), read when the start screen opens. Titles come from tasks and are shown as text only. */
export function Recommendations({nowMs,onOpen,onDraft}:{nowMs:number;onOpen:(sessionId:string)=>void;onDraft:(text:string)=>void}){
 const cache=useQueryClient(),title=useId();
 const items=useQuery({queryKey:recommendKey,queryFn:async()=>ChatRecommendations.parse(await api('/api/chat-start/recommendations')),retry:false,refetchOnWindowFocus:false,refetchOnMount:'always',staleTime:0}).data?.items;
 if(!items?.length)return null;
 const dismiss=async(id:string)=>{
  cache.setQueryData<ChatRecommendations>(recommendKey,before=>before&&{items:before.items.filter(item=>item.id!==id)});
  await api('/api/chat-start/recommendations/dismiss',{id}).catch(()=>undefined);
  await cache.invalidateQueries({queryKey:recommendKey});
 };
 return <section className="chat-recommend" aria-labelledby={title}>
  <h2 id={title}>이어서 할 일</h2>
  <ul>{items.map(({id,source,title:name,why,at,sessionId,draft})=><li key={id} data-source={source}>
   <button type="button" className="chat-recommend-card" title={name} onClick={()=>draft===null?onOpen(sessionId):onDraft(draft)}>
    <strong>{name}</strong>
    <small>{sourceLabels[source]} · {relativeTime(at,nowMs)} · {why}</small>
    <span>{draft===null?'대화 열기':'입력창에 넣기'}</span>
   </button>
   <div className="chat-recommend-more">
    {draft!==null&&<button type="button" className="chat-link-button" aria-label={'대화 열기: '+name} onClick={()=>onOpen(sessionId)}>대화 열기</button>}
    <button type="button" className="chat-recommend-dismiss" aria-label={'추천에서 빼기: '+name} title="추천에서 빼기" onClick={()=>void dismiss(id)}>✕</button>
   </div>
  </li>)}</ul>
 </section>;
}
