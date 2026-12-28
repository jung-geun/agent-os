import {trackOverlay} from './overlay-placement.ts';
import {useEffect,useLayoutEffect,useId,useRef,useState,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api} from './api.ts';
import {DesktopIcon} from './desktop-icons.tsx';
import './desktop-account-menu.css';

type OwnerProfile={user:{id:string;name:string;email:string|null;username?:string|null;displayUsername?:string|null};session:{expiresAt:string}};
export interface DesktopAccountMenuProps {
 openSettings:()=>void;
 openSystem:()=>void;
 beginLogout:()=>Promise<()=>void>;
 /**
  * Mobile shell: the notification center moves into this menu. The button carries the badge, the popover takes the notification
  * panel's element id (so a toast or approval link opens it here) and shows the panel above the account actions.
  */
 notifications?:{badge:number;label:string;panel:ReactNode;popoverId:string};
}

export function DesktopAccountMenu({openSettings,openSystem,beginLogout,notifications}:DesktopAccountMenuProps){
 const ownId=useId(),id=notifications?.popoverId??ownId,heading=ownId+'-heading',notice=ownId+'-notice',badge=notifications?.badge??0;
 const trigger=useRef<HTMLButtonElement>(null),popover=useRef<HTMLDivElement>(null),firstAction=useRef<HTMLButtonElement>(null),errorNotice=useRef<HTMLParagraphElement>(null),inFlight=useRef(false);
 const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useLayoutEffect(()=>{
  const panel=popover.current,button=trigger.current;if(!open||!panel||!button)return;
  return trackOverlay(panel,button,{onHidden:()=>{if(panel.matches(':popover-open'))panel.hidePopover();}});
 },[open]);
 const profile=useQuery({queryKey:['owner-profile'],queryFn:()=>api<OwnerProfile>('/api/owner/profile'),enabled:open,retry:false,refetchOnWindowFocus:false,gcTime:0});
 useEffect(()=>{if(error){const node=popover.current;if(node&&!node.matches(':popover-open'))node.showPopover();errorNotice.current?.focus({preventScroll:true});}},[error]);
 function launch(action:()=>void){if(inFlight.current)return;popover.current?.hidePopover();action();}
 async function signOut(){
  if(inFlight.current)return;
  inFlight.current=true;setBusy(true);setError('');
  let rollback:(()=>void)|undefined;
  let signingOut=false;
  try{
   rollback=await beginLogout();
   signingOut=true;
   await api('/api/auth/sign-out',{});
  }catch(cause){
   rollback?.();
   const detail=cause instanceof Error?cause.message:'서버 또는 연결 상태를 확인하세요.';
   setError((signingOut?'로그아웃 완료를 확인하지 못했습니다. 로그인 상태를 확인한 뒤 다시 시도하세요. ':'연결 종료를 확인하지 못해 로그아웃하지 않았습니다. ')+detail);
   inFlight.current=false;setBusy(false);return;
  }
  window.location.replace('/sign-in');
 }
 const account=profile.error?undefined:profile.data;
 const expiresAt=account?new Date(account.session.expiresAt):null;
 const validExpiration=expiresAt!==null&&Number.isFinite(expiresAt.getTime());
 return <>
  <button ref={trigger} type="button" className="desktop-account-trigger" popoverTarget={id} aria-label={notifications?'소유자 계정과 알림 · '+notifications.label:'소유자 계정 메뉴'} aria-haspopup="dialog" aria-expanded={open} title={notifications?'계정 · 알림 · 설정 · 로그아웃':'소유자 계정 · 설정 · 로그아웃'} data-notifications={notifications?'':undefined}><DesktopIcon name="user" size={18}/><span>계정</span>{badge>0&&<span className="notification-badge desktop-account-badge" aria-hidden="true">{badge>99?'99+':badge}</span>}</button>
  <div ref={popover} id={id} className="desktop-account-popover" popover="auto" role="dialog" aria-labelledby={heading} aria-describedby={notice} aria-busy={busy} data-notifications={notifications?'':undefined} onToggle={event=>{const visible=event.newState==='open';setOpen(visible);if(visible)(notifications?popover.current:firstAction.current)?.focus({preventScroll:true});}} tabIndex={notifications?-1:undefined}>
   <header className="desktop-account-identity"><span className="desktop-account-avatar"><DesktopIcon name="user" size={24}/></span><div><h2 id={heading}>{account?.user.name||'소유자 계정'}</h2>{(account?.user.displayUsername||account?.user.username||account?.user.email)&&<p>{account.user.displayUsername||account.user.username||account.user.email}</p>}</div></header>
   {profile.isFetching&&!account&&<p className="desktop-account-detail" role="status">계정 정보 확인 중…</p>}
   {profile.error&&<div className="desktop-account-profile-error" role="alert"><p>현재 계정 정보를 확인하지 못했습니다. {profile.error.message}</p><button type="button" disabled={profile.isFetching||busy} onClick={()=>void profile.refetch()}>계정 정보 다시 확인</button></div>}
   {notifications&&<section className="notification-center desktop-account-notifications" aria-label="알림 센터">{notifications.panel}</section>}
   {account&&<dl className="desktop-account-session"><div><dt>현재 로그인 만료</dt><dd>{validExpiration?<time dateTime={account.session.expiresAt}>{expiresAt.toLocaleString('ko-KR',{dateStyle:'medium',timeStyle:'short'})}</time>:'서버 만료 시각 확인 필요'}</dd></div></dl>}
   <div className="desktop-account-actions"><button ref={firstAction} type="button" disabled={busy} onClick={()=>launch(openSettings)}><DesktopIcon name="user" size={18}/><span>계정 설정</span></button><button type="button" disabled={busy} onClick={()=>launch(openSystem)}><DesktopIcon name="control-panel" size={18}/><span>설정</span></button></div>
   <p id={notice} className="desktop-account-detail">로그아웃해도 이미 수락된 작업은 계속됩니다. 이 브라우저의 화면 연결과 마이크는 종료를 확인한 뒤 로그아웃합니다.</p>
   {error&&<p ref={errorNotice} className="desktop-account-error" role="alert" tabIndex={-1}>{error}</p>}
   {busy&&<p className="desktop-account-detail" role="status">연결과 마이크 종료 확인 후 로그아웃 중…</p>}
   <button type="button" className="desktop-account-signout" disabled={busy} onClick={()=>void signOut()}>{busy?'로그아웃 처리 중…':'로그아웃'}</button>
  </div>
 </>;
}
