import {refreshChoice} from './composer-refresh.ts';
import {useEffect,useId,useRef,useState,type KeyboardEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import {fullAccessDefaultHours,fullAccessDurations,fullAccessLeft,fullAccessUntilText,PermissionMode,permissionModeInfo,permissionModes,type PermissionMode as Mode} from '@agent-os/contracts/permission-mode';
import {api} from './api.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {opening,placeAbove} from './agent-chat-status.tsx';
import './permission-mode-chip.css';

/** Conversation events after which the mode is read again: a run that ran `/mode` or `/preset`, approved a plan, or met full access. */
export const modeEvents:ReadonlySet<string>=new Set(['run.started','run.finished','run.question','safety.taint_confirm']);

/*
 * The tool permission mode of a conversation (packages/contracts/src/permission-mode.ts) as a small chip under the composer ("자동");
 * a click opens a popover: "권한 모드", the modes with their description, a check on the one in use and the digit (1-6) that
 * picks it while the popover is open, and a link to the safety settings. Before the first message (no session) it changes the
 * owner's default for new conversations (agent.permissionMode). The composer places it (agent-chat-status.tsx `modeSlot`).
 * 전체 권한 (full) is orange: picking it opens a confirmation dialog (what it lets through, how long: 4h … 무기한, 12 hours by default),
 * and the chip then says "⚠ 전체 권한 · 7시간 59분" until it ends.
 */

const ModeView=z.object({mode:PermissionMode,own:z.boolean().optional(),until:z.string().nullable().optional()});
const defaultDuration=fullAccessDurations.find(item=>item.value===fullAccessDefaultHours+'h')?.value??'12h';

/** The chip's words: the mode's label, for full with a warning sign and what is left of it. */
export function chipLabel(mode:Mode|null,until:string|null|undefined,now=Date.now()):string{
 if(!mode)return '권한';
 if(mode!=='full')return permissionModeInfo[mode].label;
 const left=until===undefined?'':fullAccessLeft(until,now);
 return '⚠ 전체 권한'+(left?' · '+left:'');
}

/**
 * The confirmation before 전체 권한 (also rendered on its own by tests): what it lets through, what it still asks, and for a conversation
 * how long it lasts; for the default of new conversations a warning that it has no end there.
 */
export function FullAccessConfirm({isDefault,duration,saving=false,error='',onDuration,onConfirm,onCancel}:{isDefault:boolean;duration:string;saving?:boolean;error?:string;onDuration:(value:string)=>void;onConfirm:()=>void;onCancel:()=>void}){
 const titleId=useId();
 return <form method="dialog" className="perm-full-form" aria-labelledby={titleId} onSubmit={event=>{event.preventDefault();onConfirm();}}>
  <h2 id={titleId}><span aria-hidden="true">⚠ </span>전체 권한 켜기</h2>
  <p>{isDefault?'새 대화 전부가':'이 대화와 하위 에이전트가'} <strong>확인이 필요한 도구 호출까지 묻지 않고</strong> 실행합니다. 자동 승인한 호출은 기록에 남습니다.</p>
  <ul className="perm-full-notes">
   <li>삭제·덮어쓰기 가능성이 있는 호출은 한 번씩 확인합니다.</li>
   {!isDefault&&<li>열려 있는 도구 확인 카드도 닫고 같은 기준으로 바로 처리합니다.</li>}
   <li>게스트·멤버의 메시지가 섞인 작업에는 적용되지 않습니다(자동 모드로 판단).</li>
   <li>거부 규칙, 훅의 거부, 보호된 AgentOS 상태, 비밀값 전송은 계속 막습니다.</li>
   <li>게시·배포·설정 변경처럼 되돌리기 어려운 작업도 묻지 않고 실행할 수 있습니다.</li>
  </ul>
  {isDefault
   ?<p className="perm-full-warn" role="note">기본값으로 켜면 기한이 없습니다. 밤새 돌릴 대화에서만 켜는 것을 권장합니다.</p>
   :<fieldset className="perm-full-durations"><legend>기간 — 끝나면 자동 모드로 돌아갑니다</legend>
    {fullAccessDurations.map(item=><label key={item.value}><input type="radio" name="perm-full-duration" value={item.value} checked={duration===item.value} disabled={saving} onChange={()=>onDuration(item.value)}/><span>{item.label}</span></label>)}
   </fieldset>}
  {error&&<p role="alert" className="perm-mode-error">{error}</p>}
  <footer>
   <button type="button" className="secondary" disabled={saving} onClick={onCancel}>취소</button>
   <button type="submit" className="perm-full-confirm" disabled={saving}>{saving?'켜는 중…':'전체 권한 켜기'}</button>
  </footer>
 </form>;
}
const settingsPath='/agent-settings/agentos-settings';

/** The list inside the popover (also rendered on its own by tests). */
export function PermissionModeMenu({current,own,isDefault,until,saving=false,error='',onPick,onOpenSettings}:{current:Mode|null;own?:boolean;/** No conversation yet: the choice is the default for new conversations. */isDefault:boolean;/** The end of the conversation's 전체 권한 (null = none). */until?:string|null|undefined;saving?:boolean;error?:string;onPick:(mode:Mode)=>void;onOpenSettings:(()=>void)|null}){
 return <>
  <header><strong>권한 모드</strong><span>{isDefault?'새 대화의 기본값':own===false?'기본값을 따르는 중':'이 대화'}</span></header>
  <ul className="perm-mode-list" role="menu" aria-label="권한 모드">
   {permissionModes.map(mode=>{
    const info=permissionModeInfo[mode],checked=mode===current;
    return <li key={mode} role="none"><button type="button" role="menuitemradio" aria-checked={checked} data-mode={mode} disabled={saving} onClick={()=>onPick(mode)}>
     <span className="perm-mode-check" aria-hidden="true">{checked?'✓':''}</span>
     <span className="perm-mode-text"><span className="perm-mode-label">{mode==='full'?<><span aria-hidden="true">⚠ </span>{info.label}</>:info.label}</span><small>{info.description}{mode==='full'&&checked&&until!==undefined?' · '+fullAccessUntilText(until):''}</small></span>
     <kbd aria-label={'단축키 '+info.shortcut}>{info.shortcut}</kbd>
    </button></li>;
   })}
  </ul>
  {error&&<p role="alert" className="perm-mode-error">{error}</p>}
  <footer>
   <button type="button" className="chat-popover-action perm-mode-settings" disabled={!onOpenSettings} onClick={()=>onOpenSettings?.()}>안전 설정 열기</button>
   <small>하위 에이전트도 이 모드를 따릅니다 · /mode</small>
  </footer>
 </>;
}

/** The mode a conversation's runs use now (null: the default of a new one); one query for the chip and the 진행 상황 panel. */
export function usePermissionMode(sessionId:string|null){
 return useQuery({queryKey:['native-agent','permission-mode',sessionId],queryFn:async()=>ModeView.parse(await api(sessionId?'/api/native-agent/sessions/'+sessionId+'/permission-mode':'/api/native-agent/permission-mode')),retry:false,refetchOnWindowFocus:false,
  // A change made elsewhere with no event in this window (another window, the full-access expiry, a channel conversation not open here).
  refetchInterval:30_000});
}
export function PermissionModeChip({sessionId}:{sessionId:string|null}){
 const cache=useQueryClient(),desktop=useWebDesktop(),base=useId(),menu=useRef<HTMLDivElement>(null);
 const dialog=useRef<HTMLDialogElement>(null);
 const [saving,setSaving]=useState(false),[error,setError]=useState(''),[open,setOpen]=useState(false),[duration,setDuration]=useState<string>(defaultDuration),[now,setNow]=useState(()=>Date.now());
 const view=usePermissionMode(sessionId);
 const [pending,setPending]=useState<{session:string|null;mode:Mode}|null>(null);
 const current=(pending?.session===sessionId?pending.mode:null)??view.data?.mode??null,info=current?permissionModeInfo[current]:null,until=pending?.session===sessionId?undefined:view.data?.until;
 // What is left of 전체 권한, a minute at a time; once it ended the server says the conversation is back in auto.
 const timed=current==='full'&&typeof until==='string';
 useEffect(()=>{
  if(!timed)return;
  const timer=setInterval(()=>{const at=Date.now();setNow(at);if(Date.parse(until)<=at)void refreshChoice(cache,'mode',sessionId);},30_000);
  return ()=>clearInterval(timer);
 },[timed,until,cache,sessionId]);
 async function pick(mode:Mode,chosen?:string){
  if(saving)return;
  // 전체 권한 is switched on only through its confirmation dialog.
  if(mode==='full'&&chosen===undefined){setError('');setDuration(defaultDuration);menu.current?.hidePopover();dialog.current?.showModal();return;}
  setSaving(true);setError('');setPending({session:sessionId,mode});
  try{
   if(sessionId)await api('/api/native-agent/sessions/'+sessionId+'/permission-mode',mode==='full'&&chosen?{mode,duration:chosen}:{mode},'PUT');
   else await api('/api/agentos-settings/agent.permissionMode',{value:mode,...mode==='full'?{confirm:true}:{}},'PUT');
   cache.setQueryData(['native-agent','permission-mode',sessionId],{mode,own:true});
   menu.current?.hidePopover();
   if(dialog.current?.open)dialog.current.close();
   await refreshChoice(cache,'mode',sessionId);
  }catch(reason){setError(reason instanceof Error?reason.message:'권한 모드를 바꾸지 못했습니다.');}
  finally{setPending(null);setSaving(false);}
 }
 const onKey=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.altKey||event.ctrlKey||event.metaKey)return;
  const mode=permissionModes.find(item=>permissionModeInfo[item].shortcut===event.key);
  if(mode){event.preventDefault();void pick(mode);}
 };
 const openSettings=desktop?()=>{menu.current?.hidePopover();desktop.openApp('control-panel',settingsPath);}:null;
 return <>
  <button type="button" id={base+'chip'} className="perm-mode-chip" data-mode={current??undefined} popoverTarget={base+'menu'} aria-haspopup="menu" aria-expanded={open} disabled={!view.data}
   aria-label={'권한 모드 '+(current==='full'?chipLabel(current,until,now).replace(/^⚠ /,''):info?.label??'불러오는 중')+' · 바꾸기'} title={open?undefined:info?info.label+' — '+info.description+(current==='full'&&until!==undefined?' · '+fullAccessUntilText(until):'')+(sessionId?'':' (새 대화의 기본값)'):'권한 모드'}>
   <span>{chipLabel(current,until,now)}</span>
   <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
  </button>
  <div ref={menu} id={base+'menu'} popover="auto" className="chat-popover perm-mode-menu" aria-label="권한 모드" onKeyDown={onKey}
   onToggle={event=>{placeAbove(event,base+'chip','left');setOpen(opening(event));if(opening(event)){setError('');(menu.current?.querySelector('button[aria-checked="true"]') as HTMLButtonElement|null)?.focus();}}}>
   <PermissionModeMenu current={current} own={view.data?.own} isDefault={!sessionId} until={until} saving={saving} error={error} onPick={mode=>void pick(mode)} onOpenSettings={openSettings}/>
  </div>
  <dialog ref={dialog} className="perm-full-dialog" aria-label="전체 권한 켜기" onCancel={()=>setError('')}>
   <FullAccessConfirm isDefault={!sessionId} duration={duration} saving={saving} error={error} onDuration={setDuration} onConfirm={()=>void pick('full',sessionId?duration:'forever')} onCancel={()=>{setError('');dialog.current?.close();}}/>
  </dialog>
 </>;
}
