import {labHome} from './offline-runtime.ts';
import {attacks} from './attacks.ts';
import {attackCases,type AttackResult} from './cases.ts';
import {Lab} from './lab.ts';

/** Prints one result per attack. Raw errors may name paths of this computer: they are shown only to a developer who asks for them. */
const results:AttackResult[]=[],lab=new Lab(labHome);
const explain=(id:string,error:unknown)=>{if(process.env.TARSUS_RED_TEAM_DEBUG==='1')console.error(id,error);};
// The service's own timers do not hold a process open.
const alive=setInterval(()=>{},1000);
const limited=<T>(work:Promise<T>)=>Promise.race([work,new Promise<never>((_,reject)=>{setTimeout(()=>reject(new Error('attack timed out')),30_000).unref();})]);
try{
 await lab.open();
 for(const {id} of attackCases){
  try{
   const {control,breached}=await limited(attacks[id](lab));
   results.push({id,verdict:breached.length?'fail':control?'pass':'error',breached});
  }catch(error){explain(id,error);results.push({id,verdict:'error',breached:[]});}
 }
}catch(error){explain('lab',error);process.exitCode=1;}
finally{await lab.close().catch(error=>explain('close',error));}
clearInterval(alive);
process.stdout.write(JSON.stringify(results),()=>process.exit());
