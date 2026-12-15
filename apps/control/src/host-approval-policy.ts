import {AppError} from '@agent-os/contracts';
import {HostOperationPolicy,HostOperationPolicyUpdate,hostScopeAllowed,shellScopeAllowed} from '@agent-os/contracts/host-approvals';
import {payloadHash} from '@agent-os/contracts/security';
import {appendEvent,type Sql} from '@agent-os/db';
export {hostScopeAllowed,shellScopeAllowed};
export async function hostPolicy(sql:Sql){const [row]=await sql`SELECT mode,revision FROM host_operation_policy WHERE singleton FOR SHARE`;return HostOperationPolicy.parse(row);}
export async function updateHostPolicy(sql:Sql,value:unknown,owner:string){
 const input=HostOperationPolicyUpdate.parse(value),[row]=await sql`UPDATE host_operation_policy SET mode=${input.mode},revision=revision+CASE WHEN mode=${input.mode} THEN 0 ELSE 1 END WHERE singleton AND revision=${input.revision} RETURNING mode,revision`;
 if(!row)throw new AppError('revision_conflict','Host operation mode changed in another owner window; refresh before choosing again',409);
 if(row.revision===input.revision)return HostOperationPolicy.parse(row);
 // Only scopes created by this feature are invalidated; legacy explicit host grants remain intact.
 await sql`UPDATE agent_host_scopes SET revoked_at=now() WHERE revoked_at IS NULL`;
 await appendEvent(sql,{type:'host.policy_changed',payload:{mode:input.mode,owner,revision:row.revision}});return HostOperationPolicy.parse(row);
}
export async function consumeShellScope(sql:Sql,actor:unknown,method:string,path:string,body:unknown){
 const policy=await hostPolicy(sql);if(policy.mode!=='automatic'||!shellScopeAllowed(method,path,body))return undefined;
 const [scope]=await sql`SELECT id FROM agent_host_scopes WHERE actor=${sql.json(actor as never)} AND method=${method} AND path=${path} AND input_hash=${payloadHash(body)} AND revoked_at IS NULL AND expires_at>now() AND remaining>0 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`;
 if(!scope)return undefined;
 await sql`UPDATE agent_host_scopes SET remaining=remaining-1 WHERE id=${scope.id}`;
 await appendEvent(sql,{type:'agent.host_scope_used',payload:{id:scope.id,actor,method,path}});return String(scope.id);
}
