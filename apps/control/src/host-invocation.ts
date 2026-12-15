import {AppError} from '@agent-os/contracts';
import type {Sql} from '@agent-os/db';

/** Host-minted SDK context, not ownership of a daemon or its process lifecycle. */
export type TrustedMainInvocation={requestId:string;sessionKey:string;sessionId:string;nativeExecutionRunId:string;toolCallId:string};
/** Historical durable revocations continue to fence reused native execution identities. */
export async function assertMainInvocationAdmission(sql:Sql,invocation:TrustedMainInvocation):Promise<void>{
 const [fence]=await sql`SELECT 1 FROM main_session_admission_fences WHERE session_key=${invocation.sessionKey} AND session_id=${invocation.sessionId} UNION ALL SELECT 1 FROM main_execution_fences WHERE native_session_key=${invocation.sessionKey} AND native_session_id=${invocation.sessionId} AND native_execution_run_id=${invocation.nativeExecutionRunId} LIMIT 1`;
 if(fence)throw new AppError('main_execution_cancelled','Host execution admission is fenced',409);
}
