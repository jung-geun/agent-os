import { AppError } from '@agent-os/contracts';
import { AuthProcess, bounded, record } from './process.js';
import { nativeExecutable } from './environment.js';

type Pending={resolve:(value:unknown)=>void;reject:(error:Error)=>void};
/** Codex 0.166.0 app-server schema, generated from the pinned official binary. */
export class CodexAccountClient {
 private readonly process:AuthProcess;
 private readonly pending=new Map<number,Pending>();
 private counter=0;
 private buffer='';
 private failure:Error|undefined;
 private closing=false;
 onFailure:((error:Error)=>void)|undefined;
 onLoginCompleted:((value:Record<string,unknown>)=>void)|undefined;
 constructor(cwd:string,env:Record<string,string>){
  this.process=new AuthProcess(nativeExecutable.codex,['app-server','--stdio','-c','forced_login_method="chatgpt"','-c','analytics.enabled=false','-c','otel.exporter="none"'],cwd,env);
  this.process.onOutput(chunk=>this.consume(chunk),error=>this.fail(error));
  void this.process.done.then(()=>this.fail(new AppError('native_auth_unavailable','Codex account service ended. Start native login again.',503)));
 }
 async initialize():Promise<void>{await this.request('initialize',{clientInfo:{name:'agent_os',title:'Agent OS',version:'1.0.0'},capabilities:null});this.process.write(JSON.stringify({method:'initialized'})+'\n');}
 private consume(chunk:string):void{
  this.buffer+=chunk;if(Buffer.byteLength(this.buffer)>1024*1024){this.fail(new AppError('native_auth_failed','Codex account response exceeded its limit.',503));return;}
  let newline:number;
  while((newline=this.buffer.indexOf('\n'))>=0){const line=this.buffer.slice(0,newline);this.buffer=this.buffer.slice(newline+1);if(!line.trim())continue;let value:Record<string,unknown>|undefined;try{value=record(JSON.parse(line));}catch{this.fail(new AppError('native_auth_failed','Codex returned an invalid account response.',503));return;}if(!value)continue;
   if(typeof value.id==='number'){const pending=this.pending.get(value.id);if(!pending)continue;this.pending.delete(value.id);if(value.error)pending.reject(new AppError('native_auth_failed','Codex rejected the account request. Check login and sandbox network access.',503));else pending.resolve(value.result);}
   else if(value.method==='account/login/completed'){const params=record(value.params);if(params)this.onLoginCompleted?.(params);}
  }
 }
 private fail(error:Error):void{const first=!this.failure;this.failure=error;for(const pending of this.pending.values())pending.reject(error);this.pending.clear();if(first&&!this.closing)this.onFailure?.(error);}
 async request(method:string,params:unknown):Promise<unknown>{
  if(this.failure)throw this.failure;
  const id=++this.counter;const pending=Promise.withResolvers<unknown>();this.pending.set(id,pending);
  try{this.process.write(JSON.stringify({id,method,params})+'\n');return await bounded(pending.promise);}finally{this.pending.delete(id);}
 }
 async account():Promise<Record<string,unknown>|undefined>{const result=record(await this.request('account/read',{refreshToken:false}));if(!result||!('account'in result))throw new AppError('native_auth_failed','Codex account status was malformed.',503);if(result.account===null)return;const account=record(result.account);if(!account)throw new AppError('native_auth_failed','Codex account status was malformed.',503);return account;}
 async close():Promise<void>{this.closing=true;this.fail(new AppError('native_auth_cancelled','Native account operation closed.',409));await this.process.stop();}
}
