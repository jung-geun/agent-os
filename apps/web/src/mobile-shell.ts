import {useEffect,useState} from 'react';

/**
 * The one breakpoint of the mobile shell: tablets and phones (viewport at most 1024 CSS px wide) get the mobile layout, wider
 * screens the desktop. The mobile shell has no window frames (one app fills the screen between the top bar and a tab bar of the
 * open apps), a quiet top bar (no shared-screen chip, clock or bell: notifications live in the account button) and no export in
 * the chat. Stylesheets never repeat this number: they key on `.web-desktop[data-shell="mobile"]`, which `useMobileShell` drives.
 * The older width tiers in responsive-shell.css (1099/719 px) only shape the desktop shell between 1025 and 1099 px and the
 * contents of app windows.
 */
export const mobileShellMaxWidth=1024;
export const mobileShellQuery=`(max-width:${mobileShellMaxWidth}px)`;
export function isMobileShell(width:number){return width<=mobileShellMaxWidth;}
export type ShellKind='mobile'|'desktop';

/** Whether this viewport uses the mobile shell, following rotation and window resizes. */
export function useMobileShell(){
 const [mobile,setMobile]=useState(()=>typeof window!=='undefined'&&typeof window.matchMedia==='function'&&window.matchMedia(mobileShellQuery).matches);
 useEffect(()=>{
  if(typeof window.matchMedia!=='function')return;
  const media=window.matchMedia(mobileShellQuery),update=()=>setMobile(media.matches);
  update();media.addEventListener('change',update);return()=>media.removeEventListener('change',update);
 },[]);
 return mobile;
}
