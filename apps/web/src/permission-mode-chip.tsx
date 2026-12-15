import {useId,useRef,useState,type KeyboardEvent,type ToggleEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import {PermissionMode,permissionModeInfo,permissionModes,type PermissionMode as Mode} from '@agent-os/contracts/permission-mode';
import {api} from './api.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import './permission-mode-chip.css';

/*
 * The tool permission mode of a conversation (packages/contracts/src/permission-mode.ts) as a small chip under the composer ("자동");
 * a click opens a popover: "권한 모드", the four modes with their description, a check on the one in use and the digit (1-4) that
 * picks it while the popover is open, and a link to the safety settings. Before the first message (no session) it changes the
 * owner's default for new conversations (agent.permissionMode). The composer places it (agent-chat-status.tsx `modeSlot`).
 */

const ModeView=z.object({mode:PermissionMode,own:z.boolean().optional()});
const settingsPath='/agent-settings/agentos-settings';

/** Places the popover above the chip, left-aligned to it, kept inside the window (top layer: the chat's clipping never cuts it). */
function placeAbove(event:ToggleEvent<HTMLElement>,buttonId:string){
 const button=document.getElementById(buttonId);
 if(event.newState!=='open'||!button)return;
 const box=button.getBoundingClientRect(),el=event.currentTarget;
 el.style.left=Math.max(8,Math.min(box.left,innerWidth-el.offsetWidth-8))+'px';
 el.style.bottom=(innerHeight-box.top+8)+'px';
}

/** The list inside the popover (also rendered on its own by tests). */
export function PermissionModeMenu({current,own,isDefault,saving=false,error='',onPick,onOpenSettings}:{current:Mode|null;own?:boolean;/** No conversation yet: the choice is the default for new conversations. */isDefault:boolean;saving?:boolean;error?:string;onPick:(mode:Mode)=>void;onOpenSettings:(()=>void)|null}){
 return <>
  <header><strong>권한 모드</strong><span>{isDefault?'새 대화의 기본값':own===false?'기본값을 따르는 중':'이 대화'}</span></header>
  <ul className="perm-mode-list" role="menu" aria-label="권한 모드">
   {permissionModes.map(mode=>{
    const info=permissionModeInfo[mode],checked=mode===current;
    return <li key={mode} role="none"><button type="button" role="menuitemradio" aria-checked={checked} data-mode={mode} disabled={saving} onClick={()=>onPick(mode)}>
     <span className="perm-mode-check" aria-hidden="true">{checked?'✓':''}</span>
     <span className="perm-mode-text"><span className="perm-mode-label">{info.label}</span><small>{info.description}</small></span>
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

export function PermissionModeChip({sessionId}:{sessionId:string|null}){
 const cache=useQueryClient(),desktop=useWebDesktop(),base=useId(),menu=useRef<HTMLDivElement>(null);
 const [saving,setSaving]=useState(false),[error,setError]=useState('');
 const view=useQuery({queryKey:['native-agent','permission-mode',sessionId],queryFn:async()=>ModeView.parse(await api(sessionId?'/api/native-agent/sessions/'+sessionId+'/permission-mode':'/api/native-agent/permission-mode')),retry:false,refetchOnWindowFocus:false});
 const current=view.data?.mode??null,info=current?permissionModeInfo[current]:null;
 async function pick(mode:Mode){
  if(saving)return;
  setSaving(true);setError('');
  try{
   if(sessionId)await api('/api/native-agent/sessions/'+sessionId+'/permission-mode',{mode},'PUT');
   else await api('/api/agentos-settings/agent.permissionMode',{value:mode},'PUT');
   cache.setQueryData(['native-agent','permission-mode',sessionId],{mode,own:true});
   await cache.invalidateQueries({queryKey:['native-agent']});
   menu.current?.hidePopover();
  }catch(reason){setError(reason instanceof Error?reason.message:'권한 모드를 바꾸지 못했습니다.');}
  finally{setSaving(false);}
 }
 const onKey=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.altKey||event.ctrlKey||event.metaKey)return;
  const mode=permissionModes.find(item=>permissionModeInfo[item].shortcut===event.key);
  if(mode){event.preventDefault();void pick(mode);}
 };
 const openSettings=desktop?()=>{menu.current?.hidePopover();desktop.openApp('control-panel',settingsPath);}:null;
 return <>
  <button type="button" id={base+'chip'} className="perm-mode-chip" data-mode={current??undefined} popoverTarget={base+'menu'} aria-haspopup="menu" disabled={!view.data}
   aria-label={'권한 모드 '+(info?.label??'불러오는 중')+' · 바꾸기'} title={info?info.label+' — '+info.description+(sessionId?'':' (새 대화의 기본값)'):'권한 모드'}>
   <span>{info?.label??'권한'}</span>
   <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
  </button>
  <div ref={menu} id={base+'menu'} popover="auto" className="chat-popover perm-mode-menu" aria-label="권한 모드" onKeyDown={onKey}
   onToggle={event=>{placeAbove(event,base+'chip');if(event.newState==='open'){setError('');(menu.current?.querySelector('button[aria-checked="true"]') as HTMLButtonElement|null)?.focus();}}}>
   <PermissionModeMenu current={current} own={view.data?.own} isDefault={!sessionId} saving={saving} error={error} onPick={mode=>void pick(mode)} onOpenSettings={openSettings}/>
  </div>
 </>;
}
