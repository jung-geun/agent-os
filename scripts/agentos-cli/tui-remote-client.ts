import {loopbackHostname,RemoteTuiIds,RemoteTuiToken,remoteTuiProjectsPath,SharedProjectHistory,SharedProjectList} from '@agent-os/contracts/remote-tui';
import type {z} from 'zod';

export function remoteTuiOrigin(input:string):string{
 const invalid=()=>new Error('원격 주소는 경로·계정 정보 없는 HTTPS 주소여야 합니다. 루프백에서만 HTTP를 쓸 수 있습니다.');
 if(!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(input))throw invalid();
 let url:URL;
 try{url=new URL(input);}catch{throw invalid();}
 if(url.protocol!=='https:'&&!(url.protocol==='http:'&&loopbackHostname(url.hostname)))throw invalid();
 return url.origin;
}

export class RemoteTuiError extends Error {constructor(readonly status:number,message:string){super(message);}}

/** This client cannot send mutations, attach local owner cookies, or follow a redirect carrying a device token. */
export class RemoteTuiClient {
 private readonly origin:string;
 private readonly token:string;
 constructor(origin:string,token:string,private readonly send:typeof fetch=fetch){
  this.origin=remoteTuiOrigin(origin);
  if(!RemoteTuiToken.safeParse(token).success)throw new Error('기기 토큰 형식을 확인하세요.');
  if(this.origin.startsWith('https:')&&process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw new Error('원격 TUI는 TLS 인증서 검사를 끈 상태에서 시작할 수 없습니다.');
  this.token=token;
 }
 private async get<T>(path:string,schema:z.ZodType<T>,signal?:AbortSignal):Promise<T>{
  const timeout=AbortSignal.timeout(15_000);
  let response:Response;
  try{
   response=await this.send(new URL(path,this.origin),{method:'GET',headers:{authorization:'Bearer '+this.token,accept:'application/json'},redirect:'error',credentials:'omit',cache:'no-store',signal:signal?AbortSignal.any([timeout,signal]):timeout});
  }catch{throw new RemoteTuiError(0,'원격 서버에 연결하지 못했습니다. 주소와 인증서를 확인하세요.');}
  if(response.status===401)throw new RemoteTuiError(401,'기기 토큰이 유효하지 않거나 폐기되었습니다.');
  if(response.status===404)throw new RemoteTuiError(404,'공유가 철회되었거나 대화를 찾을 수 없습니다.');
  if(!response.ok)throw new RemoteTuiError(response.status,'원격 읽기 요청을 처리하지 못했습니다 ('+response.status+').');
  const body=await response.json().catch(()=>null),parsed=schema.safeParse(body);
  if(!parsed.success)throw new RemoteTuiError(0,'원격 서버 응답 형식을 확인하지 못했습니다.');
  return parsed.data;
 }
 projects(signal?:AbortSignal){return this.get(remoteTuiProjectsPath,SharedProjectList,signal);}
 history(projectId:string,sessionId:string,signal?:AbortSignal){
  const ids=RemoteTuiIds.parse({projectId,sessionId});
  return this.get(remoteTuiProjectsPath+'/'+ids.projectId+'/shared/'+ids.sessionId,SharedProjectHistory,signal);
 }
}
