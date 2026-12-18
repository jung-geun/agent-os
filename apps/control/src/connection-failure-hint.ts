import {connectionFailureHint,connectionKindOf} from '@agent-os/contracts/model-connection-guide';

/*
 * The second line of a failed run's message in chats and Discord (native-agent.ts): which connection failed (its name and kind) and
 * where it is fixed, e.g. "연결: OpenAI 개인 키 (API 키) · 크레딧·쿼터 부족 — 이 연결은 API 키(종량제)입니다 … · 고치는 곳: …".
 * Only for failures the owner fixes on the connection (billing, sign-in, a missing model); null otherwise and whenever the
 * connection list cannot be read, so a run's failure text never fails itself.
 */
export async function connectionHintFor(models:{connections():Promise<{items:readonly unknown[]}>},code:string|null|undefined,context:{providerId?:string|undefined;connectionId?:string|undefined;label?:string|undefined}):Promise<string|null>{
 try{
  const items=context.connectionId?(await models.connections()).items as readonly {id?:unknown;methodId?:unknown;plan?:unknown;label?:unknown}[]:[];
  const connection=items.find(item=>item.id===context.connectionId);
  const kind=connection&&typeof connection.methodId==='string'?connectionKindOf({methodId:connection.methodId,plan:connection.plan}):undefined;
  const label=context.label??(typeof connection?.label==='string'?connection.label:undefined);
  return connectionFailureHint(code,{providerId:context.providerId,kind,label});
 }catch{return null;}
}
