import {recoveryNoticeText} from './failure-recovery.ts';
import {deferredStore} from './automation-deferred.ts';
import type {FastifyInstance} from 'fastify';
import type {AuthService} from './auth.ts';
import {AutomationService,type AutomationOptions} from './automation.ts';
import {registerAutomationRoutes} from './automation-routes.ts';
import {registerWebhookInbox} from './automation-hooks.ts';
import {automationTools} from './automation-tools.ts';
import type {DiscordApprovals,DiscordBridge} from './discord-approvals.ts';
import type {NativeAgentService} from './native-agent.ts';
import type {UpgradeService} from './upgrade.ts';

/**
 * Wires the automation engine into Control (called from main.ts before Discord approvals are connected). Discord: the approvals
 * feature receives the bot's bridge when it is connected; it is captured here so a result line can go to the allowed users' DMs.
 */
export async function startAutomations({app,auth,store,liveRoot,agent,upgrade,approvals,publicUrl,reports,destinations,checkContext}:{app:FastifyInstance;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};liveRoot:string;agent:NativeAgentService;upgrade:Pick<UpgradeService,'list'>;approvals:DiscordApprovals;publicUrl?:string|undefined;reports?:AutomationOptions['reports'];destinations?:AutomationOptions['destinations'];checkContext?:AutomationOptions['checkContext']}){
 let bridge:DiscordBridge|undefined;
 const attach=approvals.attach.bind(approvals);
 approvals.attach=(value:DiscordBridge)=>{bridge=value;attach(value);};
 const notify=async(text:string,target?:{channelId?:string})=>{
  if(!bridge?.available())return;
  const body={content:text.slice(0,1900),allowed_mentions:{parse:[]}};
  if(target?.channelId){try{await bridge.send(target.channelId,body);return;}catch{/* falls back to the DMs */}}
  for(const user of bridge.allowedUsers().slice(0,3)){
   try{await bridge.send(await bridge.openDm(user),body);}catch{/* skipped silently */}
  }
 };
 agent.failureRecovery.notify=notice=>notify(recoveryNoticeText(notice));
 const automations=new AutomationService({store,recovery:agent.failureRecovery,deferredStore:deferredStore(agent.db),liveRoot,agent,agentWorkspace:agent.options.workspaceRoot,defaultAgentModel:async()=>(await agent.status()).config.model,notify,publicUrl,destinations,...checkContext?{checkContext}:{},reports,upgrades:()=>upgrade.list(),onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Automation engine reported a problem')});
 await automations.start();
 agent.automationApprovals=automations;
 // Per run (main runs only): the tool checks who the run works for before it sets a report route.
 const tools=agent.runTools;
 agent.automationInfo={nameOf:id=>automations.nameOf(id),sessionCrons:id=>automations.sessionCrons(id)};
 agent.runTools=run=>[...tools(run),...run.role==='main'?automationTools(automations,run,request=>agent.showAutomationApproval(request)):[]];
 registerAutomationRoutes(app,{automations,auth,agent});
 await registerWebhookInbox(app,automations);
 app.addHook('preClose',async()=>{await automations.close();});
 return automations;
}
