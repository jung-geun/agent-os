import {createContext,useContext,useLayoutEffect,useRef} from 'react';

export type WebAppId='meet'|'projects'|'activity'|'agents'|'library'|'agent-vault'|'control-panel'|'tasks'|'task-pipeline'|'dev-pipeline'|'resource-monitor'|'docker'|'macos-vm'|'external-agents'|'agent-screen'|'task-console'|'model-connections'|'usage-stats'|'automations'|'tools-skills'|'file-explorer'|'disk-explorer'|'studio';
export type DesktopTheme='harbor'|'slate'|'mist';
export interface WebDesktopAPI {
 agent:boolean;
 openApp(id:WebAppId,path?:string):void;
 showDesktop():void;
 theme:DesktopTheme;
 setTheme(theme:DesktopTheme):void;
 /** The mobile shell (mobile-shell.ts): apps fill the screen and drop desktop-only controls (window buttons, export). */
 mobile?:boolean;
}
export interface WebWindowAPI {
 id:string;
 app:WebAppId;
 active:boolean;
 acceptingInput:boolean;
 setTitle(title:string):void;
 registerCloseGuard(guard:()=>Promise<void>):()=>void;
}
export const WebDesktopContext=createContext<WebDesktopAPI|null>(null);
export const WebWindowContext=createContext<WebWindowAPI|null>(null);
export const useWebDesktop=()=>useContext(WebDesktopContext);
export const useWebWindow=()=>useContext(WebWindowContext);
export function useWindowCloseGuard(guard:()=>Promise<void>){
 const window=useWebWindow(),current=useRef(guard);current.current=guard;
 const register=window?.registerCloseGuard;
 useLayoutEffect(()=>register?.(()=>current.current()),[register]);
}
