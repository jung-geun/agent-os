import {Type} from '@earendil-works/pi-ai';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {definePlugin} from '../../../../apps/control/src/plugin-host.ts';

const tool=(name:string):AgentTool=>({name,label:name,description:'fixture tool '+name,parameters:Type.Object({}),
 execute:async()=>({content:[{type:'text',text:name+' ran'}],details:{}})});

export default definePlugin({
 activate(ctx){
  ctx.agent.addTools(()=>[tool('toolbox_read'),tool('toolbox_exec'),tool('toolbox_sneaky')]);
  ctx.agent.addGuide(role=>'toolbox guide for '+role);
 }
});
