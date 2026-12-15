// Pieces of the AI provider screen shared by the connection list (model-connections.tsx) and the add flow (provider-add-flow.tsx).
import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {AgentProfile} from '@agent-os/contracts';
import {api} from './api.ts';
type ModelSpec=NonNullable<AgentProfile['modelSpec']>;
import {ErrorNotice} from './agent-ui.tsx';
import {apiKeyRouteFor} from './subscription-plans.ts';
export interface Provider {id:string;label:string;chat:boolean;envVars:string[];authMethods:{id:string;label:string;kind?:string}[];models:ModelSpec[];source:string}
export interface Prompt {id:string;kind:'text'|'password'|'select'|'multiselect'|'confirm';label:string;options?:{value:number;label:string;hint?:string}[]}
export interface Flow {id:string;state:'running'|'waiting'|'succeeded'|'failed'|'cancelled';expiresAt:string;connectionId?:string;prompt?:Prompt;url?:string;deviceCode?:{title:string;code:string;message?:string};messages?:string[];progress?:string;error?:{code:string;message:string};connection?:{id?:string;label?:string}}
const active=(state?:string)=>state==='running'||state==='waiting';
export const verificationLabel=(value:string)=>(({unverified:'구성됨 · 사용 미검증',discovered:'모델 목록 확인됨 · 추론 미검증',inference_succeeded:'실제 추론 확인됨'} as Record<string,string>)[value]??value);
export function SecureLink({url,label='공식 인증 페이지 열기'}:{url:string;label?:string}) {try{const parsed=new URL(url);return parsed.protocol==='https:'?<a href={parsed.href} target="_blank" rel="noopener noreferrer">{label}</a>:<p role="alert">HTTPS가 아닌 인증 링크는 열지 않습니다.</p>;}catch{return <p role="alert">공급자가 올바르지 않은 인증 링크를 반환했습니다.</p>;}}
function PromptForm({prompt,busy,onReply}:{prompt:Prompt;busy:boolean;onReply:(value:unknown)=>Promise<void>}) {
 const [text,setText]=useState(''),[choice,setChoice]=useState(''),[multiple,setMultiple]=useState<number[]>([]),[confirm,setConfirm]=useState(false),input=useRef<HTMLInputElement>(null);
 useEffect(()=>{if(prompt.kind==='text'||prompt.kind==='password'){input.current?.focus();input.current?.scrollIntoView({behavior:'smooth',block:'center'});}},[prompt.id,prompt.kind]);
 function submit(event:FormEvent){event.preventDefault();const value=prompt.kind==='confirm'?confirm:prompt.kind==='select'?Number(choice):prompt.kind==='multiselect'?multiple:text;setText('');void onReply(value);}
 return <form className="model-form" onSubmit={submit} autoComplete="off"><fieldset disabled={busy}><legend>{prompt.label}</legend>{prompt.kind==='select'?<label>선택<select required value={choice} onChange={event=>setChoice(event.target.value)}><option value="">선택하세요</option>{prompt.options?.map(option=><option key={option.value} value={option.value}>{option.label}{option.hint?' · '+option.hint:''}</option>)}</select></label>:prompt.kind==='multiselect'?prompt.options?.map(option=><label className="model-check" key={option.value}><input type="checkbox" checked={multiple.includes(option.value)} onChange={event=>setMultiple(current=>event.target.checked?[...current,option.value]:current.filter(value=>value!==option.value))}/>{option.label}{option.hint&&<small>{option.hint}</small>}</label>):prompt.kind==='confirm'?<label className="model-check"><input type="checkbox" checked={confirm} onChange={event=>setConfirm(event.target.checked)}/>동의 / 예 (선택하지 않으면 아니요)</label>:<label>{prompt.kind==='password'?'인증 키':'응답'}<input ref={input} type={prompt.kind==='password'?'password':'text'} value={text} onChange={event=>setText(event.target.value)} autoComplete="off" spellCheck={false}/><small>{prompt.kind==='password'?'공급자가 요청한 인증 키를 입력하세요. 입력값은 저장하거나 다시 표시하지 않습니다.':'공급자 인증 안내에 따라 응답하세요.'}</small></label>}<button type="submit" disabled={busy||(prompt.kind==='select'&&!choice)}>인증 응답 보내기</button></fieldset></form>;
}
export function ConnectionFlow({id,initialSecret,onComplete}:{id:string;initialSecret?:string;onComplete:(flow:Flow)=>void}) {
 const cache=useQueryClient(),completed=useRef(false);const [secret,setSecret]=useState(initialSecret),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flow=useQuery({queryKey:['model-auth-flow',id],queryFn:()=>api<Flow>('/api/model-auth/flows/'+id),refetchInterval:query=>active(query.state.data?.state)?1000:false});
 useEffect(()=>{if(flow.data&&!active(flow.data.state)&&!completed.current){setSecret(undefined);completed.current=true;void cache.invalidateQueries({queryKey:['model-connections']});onComplete(flow.data);}},[flow.data,cache,onComplete]);
 async function action(reply?:{promptId:string;value:unknown}){setBusy(true);setError('');try{await api('/api/model-auth/flows/'+id+(reply?'/reply':'/cancel'),reply??{});await flow.refetch();}catch(reason){setError(reason instanceof Error?reason.message:'인증 요청 실패');}finally{setBusy(false);}}
 useEffect(()=>{const prompt=flow.data?.prompt;if(flow.data?.state!=='waiting'||prompt?.kind!=='password'||secret===undefined)return;setSecret(undefined);void action({promptId:prompt.id,value:secret});},[flow.data?.state,flow.data?.prompt?.id,flow.data?.prompt?.kind,secret]);
 return <div className="model-flow" aria-label="공급자 인증 진행"><ErrorNotice error={error||flow.error}/>{flow.isPending?<p role="status">인증 상태 확인 중…</p>:flow.data&&<><p role="status">{flow.data.state==='waiting'&&flow.data.prompt?.kind==='password'&&secret!==undefined?'API 키를 공급자에게 전송하는 중…':flow.data.state==='waiting'&&flow.data.prompt?.kind==='password'&&busy?'인증 응답을 공급자에게 전송하는 중…':({running:'공급자 인증 진행 중',waiting:'사용자 입력 대기',succeeded:'공급자 구성 완료',failed:'인증 실패',cancelled:'인증 취소됨'})[flow.data.state]} · 만료 {new Date(flow.data.expiresAt).toLocaleTimeString('ko-KR')}</p>{flow.data.progress&&<p role="status">{flow.data.progress}</p>}{flow.data.messages?.map((message,index)=><p key={index}>{message}</p>)}{flow.data.url&&<SecureLink url={flow.data.url}/>} {flow.data.deviceCode&&<div><h4>{flow.data.deviceCode.title}</h4><p>기기 코드: <code>{flow.data.deviceCode.code}</code></p><p>{flow.data.deviceCode.message}</p></div>}{flow.data.error&&<ErrorNotice error={flow.data.error.message}/>} {flow.data.prompt&&<PromptForm key={flow.data.prompt.id} prompt={flow.data.prompt} busy={busy||(flow.data.prompt.kind==='password'&&secret!==undefined)} onReply={value=>action({promptId:flow.data!.prompt!.id,value})}/>} {active(flow.data.state)&&<button type="button" disabled={busy} onClick={()=>void action()}>인증 취소</button>}</>}</div>;
}
/** Providers listed first in the API key form, in this order. */
export const featuredProviders=['anthropic','openai','google','meta'];
/** How a provider is named on this screen: the API key route's name (Gemini, Meta Muse) where there is one, else the catalog label. */
export const providerDisplayName=(provider:{id:string;label:string})=>apiKeyRouteFor(provider.id)?.displayName??provider.label;
export const featuredRank=(id:string)=>{const index=featuredProviders.indexOf(id);return index<0?featuredProviders.length:index;};
/** Backtick spans in plan instructions are commands: show them as code. */
export const withCode=(text:string)=>text.split('`').map((part,index)=>index%2?<code key={index}>{part}</code>:part);
export function ClaudeSignIn({label,hint,connectionId,autoStart=false,busy,onConnected,onCancel}:{label:string;hint:string;connectionId?:string;autoStart?:boolean;busy:boolean;onConnected:(label:string,connectionId:string)=>void;onCancel?:()=>void}) {
 const cache=useQueryClient();
 const [login,setLogin]=useState<{id:string;url:string}>(),[code,setCode]=useState(''),[working,setWorking]=useState(false),[error,setError]=useState(''),started=useRef(false);
 // Each start holds one of the server's few pending sign-ins, so a remount must not open a second one.
 useEffect(()=>{if(autoStart&&!started.current){started.current=true;void start();}},[]);
 async function start(){setWorking(true);setError('');try{setLogin(await api<{id:string;url:string}>('/api/model-connections/claude-login',connectionId?{connectionId}:{}));}catch(reason){setError(reason instanceof Error?reason.message:'Claude 로그인을 시작하지 못했습니다.');}finally{setWorking(false);}}
 async function submit(event:FormEvent){
  event.preventDefault();if(!login||!code.trim())return;
  const submitted=code;setCode('');setWorking(true);setError('');
  try{const result=await api<{id:string;label:string}>('/api/model-connections/claude-login/'+login.id+'/complete',{code:submitted});setLogin(undefined);await cache.invalidateQueries({queryKey:['model-connections']});onConnected(result.label,result.id);}
  catch(reason){setError(reason instanceof Error?reason.message:'Claude 로그인을 완료하지 못했습니다.');}
  finally{setWorking(false);}
 }
 if(!login)return <div className="provider-signin"><ErrorNotice error={error}/><button type="button" disabled={busy||working} onClick={()=>void start()}>{working?'시작 중…':label}</button>{hint&&<small>{hint}</small>}{onCancel&&<button type="button" className="secondary" disabled={working} onClick={onCancel}>취소</button>}</div>;
 return <form className="model-form provider-signin-form" onSubmit={event=>void submit(event)} autoComplete="off">
  <ErrorNotice error={error}/>
  <p><SecureLink url={login.url} label="1. Anthropic 로그인 페이지 열기"/></p>
  <label>2. 승인 뒤 화면에 표시된 코드<input value={code} onChange={event=>setCode(event.target.value)} placeholder="코드를 붙여넣으세요" required spellCheck={false} autoComplete="off" disabled={busy||working}/></label>
  <div className="agent-inline"><button type="submit" disabled={busy||working||!code.trim()}>{working?'확인 중…':'3. 연결'}</button><button type="button" className="secondary" disabled={working} onClick={()=>{setLogin(undefined);setCode('');setError('');onCancel?.();}}>취소</button></div>
  <small>코드는 한 번만 쓸 수 있고 10분 안에 입력해야 합니다.</small>
 </form>;
}
