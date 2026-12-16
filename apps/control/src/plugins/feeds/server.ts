import {z} from 'zod';
import {definePlugin} from '../../plugin-host.ts';
import {FeedService} from '../../feeds.ts';
import {isLeaderProcess} from '../../control-generation.ts';
import type {AutomationAgent} from '../../automation.ts';
import type {GuardOptions} from '../../native-web-guard.ts';
import {feedsTool} from './tool.ts';

/*
 * feeds plugin (the 피드 app): RSS/Atom tracking, see feeds.ts. Control hands in `host-bridge:feeds`: the native agent (for summaries)
 * and the owner notification path (Discord channel/DMs, the same one automations use). Routes are owner-only; the optional chat tool
 * `feeds` (loaded with enable_tools) lets the agent add announce-only feeds.
 */
export const bridgeCapability='host-bridge:feeds';
export interface FeedsBridge {
 agent?:AutomationAgent|undefined;
 notify:(text:string)=>Promise<void>;
 /** Tests only: a guard that lets a local fixture server through. */
 guard?:GuardOptions|undefined;
 now?:(()=>number)|undefined;
}
const Id=z.object({id:z.uuid()});
const Items=z.object({feed:z.uuid().optional()});

export default definePlugin({
 async activate(ctx){
  const bridge=ctx.service<FeedsBridge>(bridgeCapability);
  const values={defaultIntervalMin:30,maxNewPerCheck:10};
  const refresh=async()=>{
   const interval=await ctx.settings.read('defaultIntervalMin'),most=await ctx.settings.read('maxNewPerCheck');
   if(typeof interval==='number')values.defaultIntervalMin=interval;
   if(typeof most==='number')values.maxNewPerCheck=most;
  };
  await refresh();
  ctx.settings.onChange('defaultIntervalMin',()=>{void refresh();});
  ctx.settings.onChange('maxNewPerCheck',()=>{void refresh();});
  const feeds=new FeedService({store:ctx.store,agent:bridge.agent,notify:bridge.notify,settings:()=>values,guard:bridge.guard,now:bridge.now,onError:error=>ctx.log.warn({error:error instanceof Error?error.message:String(error)},'피드 확인 중 문제가 있었습니다')});
  await feeds.start();
  ctx.onClose(()=>feeds.close());
  // Generation mode: feeds are checked by the leader generation only (control-generation.ts isLeaderProcess).
  ctx.timers.every(60_000,async()=>{if(isLeaderProcess())await feeds.checkDue();});

  ctx.routes.get('/list',async request=>{await ctx.owner(request);return {items:feeds.list(),defaults:{...values}};});
  ctx.routes.post('/list',{bodyLimit:16384},async(request,reply)=>{await ctx.owner(request,{mutation:true});return reply.code(201).send(await feeds.add(request.body,'owner'));});
  ctx.routes.patch('/list/:id',{bodyLimit:16384},async request=>{await ctx.owner(request,{mutation:true});return feeds.update(Id.parse(request.params).id,request.body);});
  ctx.routes.delete('/list/:id',async request=>{await ctx.owner(request,{mutation:true});return feeds.remove(Id.parse(request.params).id);});
  ctx.routes.post('/list/:id/check',{bodyLimit:1024},async request=>{await ctx.owner(request,{mutation:true});return feeds.check(Id.parse(request.params).id);});
  ctx.routes.get('/items',async request=>{await ctx.owner(request);return {items:feeds.items(Items.parse(request.query??{}).feed,100)};});

  ctx.agent.addTools(run=>run.role==='main'?[feedsTool(feeds,run)]:[]);
 }
});
