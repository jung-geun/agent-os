import {setMaxListeners} from 'node:events';
import {AppError} from '@agent-os/contracts';

/** The refusal an agent sees for a connection the owner switched off. */
export const connectionOff=(label:string)=>new AppError('ssh_connection_off','SSH 연결 "'+label+'"이(가) 꺼져 있습니다. 소유자가 설정 › SSH 연결에서 켜야 씁니다. 다른 방법(ssh 직접 실행 등)으로 접속하지 마세요.',403);
/** The refusal when the on/off state itself cannot be read: nothing is assumed to be on. */
export const connectionStateUnreadable=()=>new AppError('ssh_connection_state_unreadable','SSH 연결의 켜짐/꺼짐 상태를 읽을 수 없어 모든 SSH 연결을 막았습니다. 소유자가 설정 › SSH 연결에서 확인해야 합니다.',503);

/**
 * One abort signal per connection for everything running over it. Whoever starts ssh takes the signal together with the permission check;
 * switching the connection off aborts it, so work in progress ends and work that was between the check and the start never starts.
 */
export class SshGrants{
 private readonly controllers=new Map<string,AbortController>();
 signal(key:string):AbortSignal{
  let controller=this.controllers.get(key);
  if(!controller){controller=new AbortController();setMaxListeners(0,controller.signal);this.controllers.set(key,controller);}
  return controller.signal;
 }
 revoke(key:string,reason:Error){const controller=this.controllers.get(key);this.controllers.delete(key);controller?.abort(reason);}
 keys():string[]{return [...this.controllers.keys()];}
}
/** `signal` joined with the caller's own, if any. */
export const withSignal=(signal:AbortSignal,other?:AbortSignal)=>other?AbortSignal.any([other,signal]):signal;
