/**
 * Runs a synchronous step over command output. One that holds the event loop for 3 s or more is named in a process warning, so a stall
 * can be told from a crash. `operation` is a fixed name from the code: never pass output, a command or an error text.
 */
export const slowStepMs=3000;
export function timedStep<T>(operation:string,run:()=>T):T{
 const start=performance.now();
 try{return run();}
 finally{
  const ms=Math.round(performance.now()-start);
  if(ms>=slowStepMs)process.emitWarning('Slow synchronous output step: '+operation+' ('+ms+' ms)',{code:'AGENTOS_SLOW_OUTPUT'});
 }
}
