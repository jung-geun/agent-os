/** A deadline that owns its timer until work settles, and also bounds adapters that ignore abort. */
export async function channelDeadline<T>(ms:number,parent:AbortSignal|undefined,work:(signal:AbortSignal)=>Promise<T>):Promise<T>{
 parent?.throwIfAborted();
 const controller=new AbortController();
 const onParent=()=>controller.abort(parent?.reason);
 parent?.addEventListener('abort',onParent,{once:true});
 const {signal}=controller;
 let onAbort!:()=>void;
 const stopped=new Promise<never>((_,reject)=>{
  onAbort=()=>reject(signal.reason);
  signal.addEventListener('abort',onAbort,{once:true});
 });
 const timer=setTimeout(()=>controller.abort(new DOMException('Chat delivery deadline exceeded','TimeoutError')),ms);
 timer.unref();
 try{return await Promise.race([stopped,Promise.resolve().then(()=>{signal.throwIfAborted();return work(signal);})]);}
 finally{clearTimeout(timer);parent?.removeEventListener('abort',onParent);signal.removeEventListener('abort',onAbort);}
}
