import {useCallback,useMemo,useRef,useState} from 'react';

/* Undo and redo of the artifact editors: whole values that share their unchanged parts. */
export interface History<T> {past:readonly T[];now:T;future:readonly T[];/** What the last change was; the next one with the same tag joins it. */tag:string|null}
const steps=200;
export const historyOf=<T,>(now:T,past:readonly T[]=[]):History<T>=>({past,now,future:[],tag:null});
export function changed<T>(history:History<T>,next:T,tag:string|null=null):History<T>{
 if(next===history.now)return history;
 return {past:tag !== null&&tag===history.tag?history.past:[...history.past,history.now].slice(-steps),now:next,future:[],tag};
}
export const undone=<T,>(history:History<T>):History<T>=>history.past.length?{past:history.past.slice(0,-1),now:history.past.at(-1)!,future:[history.now,...history.future],tag:null}:history;
export const redone=<T,>(history:History<T>):History<T>=>history.future.length?{past:[...history.past,history.now],now:history.future[0]!,future:history.future.slice(1),tag:null}:history;

export type Change<T>=(next:T|((now:T)=>T),tag?:string)=>void;
/** The value is also readable at once (`latest`), for a save right after a field gave up its text. */
export function useHistory<T>(first:()=>History<T>){
 const [history,setHistory]=useState(first),latest=useRef(history);
 const put=useCallback((next:History<T>)=>{latest.current=next;setHistory(next);},[]);
 const change=useCallback<Change<T>>((next,tag)=>put(changed(latest.current,typeof next==='function'?(next as (now:T)=>T)(latest.current.now):next,tag??null)),[put]);
 const undo=useCallback(()=>put(undone(latest.current)),[put]),redo=useCallback(()=>put(redone(latest.current)),[put]);
 return useMemo(()=>({history,latest,change,undo,redo}),[history,change,undo,redo]);
}
