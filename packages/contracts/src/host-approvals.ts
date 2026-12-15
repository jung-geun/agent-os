import {z} from 'zod';
/** Host bridge, delegated host requests and computer lifecycle admission; not arbitrary guest exec/input or an external daemon's own actions. */
export const HostOperationMode=z.enum(['manual','security','automatic']);
export type HostOperationMode=z.infer<typeof HostOperationMode>;
export const HostOperationPolicy=z.object({mode:HostOperationMode,revision:z.number().int().positive()});
export const HostOperationPolicyUpdate=HostOperationPolicy.strict();
export const HostApprovalDecision=z.object({decision:z.enum(['approve','scope','deny'])}).strict();
export const HOST_SCOPE_MINUTES=15;
/** Remote shell execution is approved per request in every mode, including automatic: never scope-eligible. */
export const NEVER_SCOPED_HOST_TOOLS:readonly string[]=['ssh_exec'];
export function hostScopeAllowed(mode:HostOperationMode,tool:string){return mode!=='manual'&&!NEVER_SCOPED_HOST_TOOLS.includes(tool)&&(tool==='browser_snapshot'||mode==='automatic'&&tool==='browser_navigate');}
export function shellScopeAllowed(method:string,path:string,body:unknown){
 return method==='POST'&&path==='/api/system/memory'&&z.object({action:z.literal('sync'),confirmation:z.literal('SYNC_MAC_HOST')}).strict().safeParse(body).success;
}
