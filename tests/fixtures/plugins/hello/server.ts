import {definePlugin} from '../../../../apps/control/src/plugin-host.ts';
import {fixtureEvents} from '../_events.ts';

/** Probes the capabilities hello did not declare: each access must throw. */
function denied(probes:Record<string,()=>unknown>):string[]{
 return Object.entries(probes).flatMap(([name,probe])=>{try{probe();return [];}catch(error){return [name+':'+(error as {code?:string}).code];}});
}

export default definePlugin({
 async activate(ctx){
  fixtureEvents().push('hello:activate');
  ctx.routes.get('/greet',async()=>{
   const visits=Number(await ctx.store.get('visits')??'0')+1;
   await ctx.store.set('visits',String(visits));
   return {message:String(await ctx.settings.read('greeting')),visits,dataDir:ctx.dataDir,denied:denied({secrets:()=>ctx.secrets,agent:()=>ctx.agent,docker:()=>ctx.service('docker')})};
  });
  ctx.onClose(()=>{fixtureEvents().push('hello:close');});
 },
 deactivate(){fixtureEvents().push('hello:deactivate');}
});
