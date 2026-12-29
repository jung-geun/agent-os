import {useRef} from 'react';
import {Navigate,useLocation,useNavigate,useNavigationType} from 'react-router';
import {useOwnerGate} from '../shell.tsx';
import {MacIconButton} from './controls.tsx';
import {MacWindowFrame,type MacWindowFrameProps} from './window-frame.tsx';
import './mac-app.css';

/** Back/forward of one window (its own in-window history, like a macOS toolbar's ‹ ›). */
export interface MacNavigation{canBack:boolean;canForward:boolean;back():void;forward():void}
/**
 * The window's own history from react-router: every PUSH adds an entry after the current one, REPLACE swaps it, POP moves to an
 * entry already seen. Use it in a component that stays mounted while the window navigates (a layout route).
 */
export function useMacHistory():MacNavigation{
 const location=useLocation(),type=useNavigationType(),navigate=useNavigate();
 const stack=useRef<{keys:string[];index:number;seen:string}>({keys:[location.key],index:0,seen:location.key});
 const state=stack.current;
 if(state.seen!==location.key){
  if(type==='POP'){const index=state.keys.indexOf(location.key);if(index>=0)state.index=index;else{state.keys=[location.key];state.index=0;}}
  else if(type==='REPLACE')state.keys[state.index]=location.key;
  else{state.keys=[...state.keys.slice(0,state.index+1),location.key];state.index=state.keys.length-1;}
  state.seen=location.key;
 }
 return {canBack:state.index>0,canForward:state.index<state.keys.length-1,back:()=>void navigate(-1),forward:()=>void navigate(1)};
}

export function MacHistoryButtons({navigation}:{navigation:MacNavigation}){
 return <div className="mac-toolbar-nav">
  <MacIconButton icon="back" label="뒤로" disabled={!navigation.canBack} onClick={navigation.back}/>
  <MacIconButton icon="chevron" label="앞으로" disabled={!navigation.canForward} onClick={navigation.forward}/>
 </div>;
}

export interface MacWindowProps extends Omit<MacWindowFrameProps,'navigation'>{
 /** Override the title of the enclosing desktop window. */
 windowTitle?:string;
 navigation?:MacNavigation|null;
}

/** The console's owner-gated macOS-style window. */
export function MacWindow({title,windowTitle,navigation,children,...frame}:MacWindowProps){
 const {signedOut,gate}=useOwnerGate(windowTitle??title);
 if(signedOut)return <Navigate to="/sign-in" replace/>;
 return <MacWindowFrame {...frame} title={title} navigation={navigation&&<MacHistoryButtons navigation={navigation}/>}>{gate(children)}</MacWindowFrame>;
}
