// Dependency-free: this module ships inside the standalone OpenClaw plugin.
const record=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
export type ControlFailure={outcome:'rejected'|'uncertain';error:{code:string;message:string;retryable:boolean;approvalId?:string}};
export function controlFailure(status?:number,result?:unknown,request?:{tool:string;input:unknown}):ControlFailure{
 const envelope=record(result)&&record(result.error)?result.error:undefined;
 const valid=envelope&&typeof envelope.code==='string'&&/^[a-z][a-z0-9_]{0,95}$/.test(envelope.code)&&typeof envelope.retryable==='boolean';
 const code=valid?envelope.code as string:undefined;
 const input=request?.input,action=record(input)?input.action:undefined;
 const readOnly=request?.tool==='agent_os_resources'&&action==='summary'||request?.tool==='agent_os_shell'&&action==='state'||request?.tool==='agent_os_screen'&&action==='screenshot'||request?.tool==='agent_os_macos_vm'&&['list','status','screenshot'].includes(String(action))||request?.tool==='agent_os_subagents'&&['list','status','wait'].includes(String(action));
 // Authority revocation and service_unavailable may race already-dispatched input.
 // Without server admission evidence, classify mutation refusals conservatively.
 const beforeDispatch=code!==undefined&&['screen_owner_approval_required','screen_source_conflict','screen_stale_frame','screen_out_of_bounds','unauthorized','no_shell_target','computer_owner_approval_required','computer_owner_approval_denied'].includes(code);
 const rejected=Boolean(valid&&status!==undefined&&status>=400&&status<600&&(readOnly||beforeDispatch));
 const provision=request?.tool==='agent_os_macos_vm'&&action==='provision';
 const approvalDetails=envelope&&record(envelope.details)?envelope.details:undefined;
 const approvalId=['computer_owner_approval_required','computer_owner_approval_denied'].includes(code??'')&&approvalDetails&&typeof approvalDetails.approvalId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(approvalDetails.approvalId)?approvalDetails.approvalId:undefined;
 const guidance=code==='computer_owner_approval_denied'?'The owner denied this exact computer request. No computer effect was dispatched. Do not retry or seek another route around the decision.':code==='computer_owner_approval_required'?'Owner approval is required. No computer effect was dispatched. Wait for the authenticated owner decision, then explicitly retry the exact same arguments while this source remains valid. Never poll or auto-retry; expiry, cancellation, source or policy changes require a new decision.':provision&&code==='capacity_exceeded'?'Actual host memory/disk/runtime capacity refused provisioning. Do not bypass admission or claim success. Inspect current computer status before any explicit retry.':undefined;
 return {outcome:rejected?'rejected':'uncertain',error:{code:code??'control_request_uncertain',retryable:valid?envelope.retryable as boolean:false,...approvalId?{approvalId}:{},message:guidance??(rejected?'AgentOS rejected the request. Resolve the reported refusal before considering another action; never automatically retry.':'AgentOS request outcome is uncertain. Inspect fresh state before considering another action; never automatically retry.')}};
}
export class ControlResponseError extends Error{
 constructor(readonly failure:ControlFailure){super(failure.error.message);this.name='ControlResponseError';}
}
export function controlErrorResult(failure:ControlFailure){
 return {isError:true,content:[{type:'text' as const,text:JSON.stringify(failure)}],details:failure};
}
