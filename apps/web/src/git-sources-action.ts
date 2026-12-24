import {useRef,useState} from 'react';
import {errorText} from './format.ts';

/** One request at a time from a form or card of 설정 › Git 소스, with its error to show. */
export function useAction(){
 const [busy,setBusy]=useState(false),[error,setError]=useState('');const lock=useRef(false);
 async function run<T>(work:()=>Promise<T>):Promise<T|undefined>{if(lock.current)return undefined;lock.current=true;setBusy(true);setError('');try{return await work();}catch(reason){setError(errorText(reason));return undefined;}finally{lock.current=false;setBusy(false);}}
 return {busy,error,run};
}
