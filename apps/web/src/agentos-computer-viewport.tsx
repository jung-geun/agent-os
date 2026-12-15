import {useEffect} from 'react';
import type {ScreenViewerInput} from '@agent-os/contracts/shell-screen';
import {api,ApiError} from './api.ts';

const viewerPath='/api/shell/screen/viewer';

/** Publishes owner presentation size only; never starts a computer or requests agent authority. */
export function AgentOSComputerViewport({owner}:{owner:boolean}){
 useEffect(()=>{
  if(!owner)return;
  // Each mounted lease has its own UUID, including StrictMode setup/cleanup and cloned tabs.
  const clientId=crypto.randomUUID();
  let disposed=false,pageHidden=false,authFailed=false,running=false,dirty=false,csrf:string|null=null;
  let resizeTimer:number|undefined;
  let removal:Promise<void>|undefined;
  const visible=()=>!disposed&&!pageHidden&&document.visibilityState==='visible';
  const report=():ScreenViewerInput=>({clientId,width:Math.max(320,Math.min(3840,Math.round(window.innerWidth))),height:Math.max(240,Math.min(2160,Math.round(window.innerHeight))),visible:true,focused:document.hasFocus()});
  async function send(method:'POST'|'DELETE',body:ScreenViewerInput|{clientId:string}){
   if(!csrf||authFailed)return;
   const response=await fetch(viewerPath,{method,credentials:'same-origin',headers:{'content-type':'application/json','x-agent-os-csrf':csrf},body:JSON.stringify(body),keepalive:method==='DELETE'});
   if(response.status===401||response.status===403)authFailed=true;
   // No frame/image or CSRF value belongs in browser storage, URLs, logs, or notifications.
   await response.body?.cancel();
  }
  async function flush(){
   if(running||authFailed)return;
   running=true;
   try{
    do{
     dirty=false;
     if(!csrf){
      if(!visible())break;
      // A real owner session is required even if this component is mounted in the wrong desktop.
      const session=await api<{csrfToken:string|null}>('/api/owner/session');
      if(!session.csrfToken){authFailed=true;break;}
      csrf=session.csrfToken;
     }
     if(removal)await removal;
     await send(visible()?'POST':'DELETE',visible()?report():{clientId});
    }while(dirty&&!authFailed);
   }catch(reason){
    if(reason instanceof ApiError&&[401,403].includes(reason.status))authFailed=true;
    // Reporting is advisory. A later heartbeat retries transport failures; the server lease expires in 30s.
   }finally{running=false;}
  }
  function publish(){
   if(!visible())return;
   dirty=true;void flush();
  }
  function detach(){
   clearTimeout(resizeTimer);
   // Send immediately on unload, then join any in-flight POST with a final removal when it settles.
   if(running)dirty=true;
   if(csrf&&!authFailed)removal=Promise.all([removal,send('DELETE',{clientId}).catch(()=>{})]).then(()=>{});
  }
  const visibility=()=>{if(visible())publish();else detach();};
  const focus=()=>publish();
  const resize=()=>{clearTimeout(resizeTimer);if(visible())resizeTimer=window.setTimeout(publish,150);};
  const pagehide=()=>{pageHidden=true;detach();};
  const pageshow=()=>{pageHidden=false;publish();};
  const heartbeat=window.setInterval(publish,10000);
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('focus',focus);window.addEventListener('blur',focus);
  window.addEventListener('resize',resize);
  window.addEventListener('pagehide',pagehide);window.addEventListener('pageshow',pageshow);
  publish();
  return()=>{
   disposed=true;clearInterval(heartbeat);detach();
   document.removeEventListener('visibilitychange',visibility);
   window.removeEventListener('focus',focus);window.removeEventListener('blur',focus);
   window.removeEventListener('resize',resize);
   window.removeEventListener('pagehide',pagehide);window.removeEventListener('pageshow',pageshow);
  };
 },[owner]);
 return null;
}
