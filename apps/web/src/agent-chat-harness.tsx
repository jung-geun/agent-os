import {useCallback,useId,useMemo,useRef,useState,type KeyboardEvent,type ToggleEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ChatHarnessChoice,cliHarnessModels,cliHarnessNote,cliHarnessProblem,nativeChoice,type ChatHarnessId,type CliHarnessModel} from '@agent-os/contracts/chat-start';
import {cliAgentDefinitions,type CliAgentId} from '@agent-os/contracts/cli-agents';
import {api} from './api.ts';
import {messageOf} from './agent-chat-settings.tsx';
import {connectionsQuery,opening,placeAbove} from './agent-chat-status.tsx';
import {cliAgentsQuery} from './cli-agent-connect.tsx';
import {useWebDesktop} from './web-desktop-context.tsx';

/*
 * Who does the work of a conversation: AgentOS's own agent, or a vendor CLI agent that takes each message as one task. Chosen on the start
 * screen; a conversation that uses a CLI agent keeps the choice under its composer. Which CLI agents there are, whether they are installed and
 * signed in, is the list 설정 reads too (cli-agent-connect.tsx); one that cannot start is named with the reason and cannot be chosen.
 */
const choiceKey=(sessionId:string|null)=>['chat-start','harness',sessionId] as const;
const shortNames:Record<ChatHarnessId,string>={native:'AgentOS',antigravity:'Antigravity','muse-code':'Muse Code'};
const connectPath:Record<CliAgentId,string>={antigravity:'/model-connections?provider=google','muse-code':'/model-connections?provider=meta'};
interface HarnessItem {id:ChatHarnessId;label:string;detail:string;/** Why it cannot be chosen now. */problem:string|null;models:CliHarnessModel[];/** The model of the CLI's settings. */model:string|null}
const nativeItem:HarnessItem={id:'native',label:'AgentOS 에이전트',detail:'아래에서 고른 모델로 일합니다. 권한 모드와 확인 카드를 씁니다.',problem:null,models:[],model:null};

export interface HarnessState {
 items:HarnessItem[];choice:ChatHarnessChoice;current:HarnessItem;name:string;/** A CLI agent does the work. */cli:boolean;
 /** The CLI agents are still being checked. */checking:boolean;
 /** The conversation's stored choice is still being read: a message sent now could go to the wrong one. */pending:boolean;error:string;
 /** Whether this conversation shows the choice: it uses a CLI agent, or did while this window showed it. */shown:boolean;
 choose:(choice:ChatHarnessChoice)=>void;
 /** A new conversation got its id: the choice made for it stays with it. */adopt:(sessionId:string)=>void;
 /** Back to AgentOS for the next new conversation. */reset:()=>void;
}
export function useHarness(sessionId:string|null):HarnessState{
 const cache=useQueryClient(),[fresh,setFresh]=useState<ChatHarnessChoice>(nativeChoice),[error,setError]=useState(''),used=useRef(new Set<string>());
 const list=useQuery({...cliAgentsQuery,retry:false,refetchOnWindowFocus:false}),connections=useQuery(connectionsQuery).data?.items;
 const stored=useQuery({queryKey:choiceKey(sessionId),queryFn:async()=>ChatHarnessChoice.parse(await api('/api/chat-start/sessions/'+encodeURIComponent(sessionId!)+'/harness')),enabled:sessionId!==null,retry:false,refetchOnWindowFocus:false,staleTime:60_000});
 const items=useMemo(()=>[nativeItem,...(list.data?.items??[]).map((cli):HarnessItem=>({id:cli.id,label:cli.label,problem:cliHarnessProblem(cli),models:cliHarnessModels(cli.id,connections??[]),model:cli.settings.model,
  detail:['메시지를 작업 하나로 맡깁니다.',cliHarnessNote(cli)].filter(Boolean).join(' ')}))],[list.data,connections]);
 const choice=sessionId?stored.data??nativeChoice:fresh,cli=choice.harness!=='native';
 if(sessionId&&cli)used.current.add(sessionId);
 const save=useCallback((id:string,next:ChatHarnessChoice)=>{
  const before=cache.getQueryData(choiceKey(id));
  cache.setQueryData(choiceKey(id),next);
  void api('/api/chat-start/sessions/'+encodeURIComponent(id)+'/harness',next,'PUT').catch(reason=>{cache.setQueryData(choiceKey(id),before??nativeChoice);setError(messageOf(reason));});
 },[cache]);
 const current=items.find(item=>item.id===choice.harness)??{...nativeItem,id:choice.harness,label:choice.harness==='native'?nativeItem.label:cliAgentDefinitions[choice.harness].label,problem:list.isPending?null:'상태를 확인하지 못했습니다.'};
 return {items,choice,current,name:shortNames[choice.harness],cli,checking:list.isPending,pending:sessionId!==null&&stored.isPending,error,shown:sessionId!==null&&used.current.has(sessionId),
  choose:next=>{setError('');if(sessionId)save(sessionId,next);else setFresh(next);},
  adopt:id=>{if(fresh.harness!=='native'){used.current.add(id);save(id,fresh);}else cache.setQueryData(choiceKey(id),nativeChoice);setFresh(nativeChoice);},
  reset:()=>{setFresh(nativeChoice);setError('');}};
}

/** The choice in the composer's row: a button with a menu, and for a CLI agent the models it can be started with. */
export function HarnessPicker({state}:{state:HarnessState}){
 const base=useId(),menu=useRef<HTMLDivElement>(null),desktop=useWebDesktop(),[open,setOpen]=useState(false),{items,choice,current,name}=state;
 const choices=()=>[...menu.current?.querySelectorAll<HTMLButtonElement>('button:enabled')??[]];
 const onToggle=(event:ToggleEvent<HTMLElement>)=>{
  placeAbove(event,base+'button','left');
  const now=opening(event);setOpen(now);
  if(now)(menu.current?.querySelector<HTMLElement>('[aria-checked="true"]')??choices()[0])?.focus();
 };
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{
  const list=choices(),at=list.indexOf(document.activeElement as HTMLButtonElement);
  const to=event.key==='ArrowDown'?at+1:event.key==='ArrowUp'?at-1:event.key==='Home'?0:event.key==='End'?list.length-1:null;
  if(to===null||!list.length)return;
  event.preventDefault();list[(to+list.length)%list.length]?.focus();
 };
 const pick=(id:ChatHarnessId)=>{if(id!==choice.harness)state.choose({harness:id,model:null});menu.current?.hidePopover();};
 return <>
  <button type="button" id={base+'button'} className="chat-model-button chat-harness-button" popoverTarget={base+'menu'} aria-haspopup="menu" aria-expanded={open} aria-label={'일할 에이전트 '+current.label+(current.problem?' · '+current.problem:'')+' · 바꾸기'} title={open?undefined:'일할 에이전트: '+current.label}>
   {current.problem&&<span className="chat-model-warn" aria-hidden="true">!</span>}
   <span className="chat-model-name">{name}</span>
   <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
  </button>
  {state.cli&&<select className="chat-harness-model" aria-label={name+' 모델'} title={name+' 모델'} value={choice.model??''} onChange={event=>state.choose({harness:choice.harness,model:event.target.value||null})}>
   <option value="">{current.model??'CLI 기본 모델'}</option>
   {choice.model&&!current.models.some(item=>item.id===choice.model)&&<option value={choice.model}>{choice.model}</option>}
   {current.models.filter(item=>item.id!==current.model).map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
  </select>}
  {state.error&&<span role="alert" className="chat-controls-error" title={state.error}>{state.error}</span>}
  <div ref={menu} id={base+'menu'} popover="auto" role="menu" aria-label="일할 에이전트" className="chat-popover chat-harness-menu" onToggle={onToggle} onKeyDown={keys}>
   <header><strong>일할 에이전트</strong><span>이 대화에만 적용</span></header>
   <ul role="none">{items.map(item=><li key={item.id} role="none">
    <button type="button" role="menuitemradio" aria-checked={item.id===choice.harness} disabled={item.problem!==null} onClick={()=>pick(item.id)}>
     <span className="chat-harness-check" aria-hidden="true">{item.id===choice.harness?'✓':''}</span>
     <span className="chat-harness-text"><b>{item.label}</b><small>{item.problem??item.detail}</small></span>
    </button>
    {item.problem&&item.id!=='native'&&desktop&&<button type="button" role="menuitem" className="chat-popover-action" aria-label={item.label+' 연결 설정 열기'} onClick={()=>{menu.current?.hidePopover();desktop.openApp('model-connections',connectPath[item.id as CliAgentId]);}}>연결 설정 열기</button>}
   </li>)}</ul>
   {state.checking&&<p className="chat-muted" role="status">CLI 에이전트를 확인하는 중…</p>}
  </div>
 </>;
}
