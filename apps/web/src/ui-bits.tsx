import {useState} from 'react';

/** The error (alert) and notice (status) lines a settings form shows under its actions; each only when non-empty. */
export function Messages({error,notice}:{error:string;notice:string}){
 return <>{error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}</>;
}

/** A 복사 button for a one-time value (token, URL), with the result read out next to it. */
export function Copy({text,label}:{text:string;label:string}){
 const [state,setState]=useState('');
 const copy=async()=>{try{await navigator.clipboard.writeText(text);setState('복사했습니다.');}catch{setState('복사하지 못했습니다. 직접 선택해서 복사하세요.');}};
 return <span className="api-token-copy"><button type="button" className="secondary" onClick={()=>void copy()} aria-label={label}>복사</button>{state&&<small role="status">{state}</small>}</span>;
}

/** Long names and usernames wrap instead of running out of their row. */
export const wrapAnywhere={overflowWrap:'anywhere',minWidth:0} as const;
