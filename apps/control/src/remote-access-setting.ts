import {AppError} from '@agent-os/contracts';
import {parsePublicOrigin} from '@agent-os/contracts/remote-access';

/** Reads and writes the stored public origin (config.json `publicUrl`); RemoteAccessService implements it. */
export interface PublicOriginStore {
 readPublicOrigin():Promise<string|null>;
 writePublicOrigin(value:string|null):Promise<void>;
}

/** Parses an owner's or agent's input for `remote.publicOrigin`: an https origin, or null for none. */
export function publicOriginValue(input:unknown):string|null{
 if(input===null||input==='null'||input==='none'||input==='없음'||(typeof input==='string'&&!input.trim()))return null;
 try{return parsePublicOrigin(input);}catch(error){throw new AppError('invalid_input',error instanceof Error?error.message:'공개 주소가 올바르지 않습니다.',422);}
}

/**
 * The `remote.publicOrigin` row of the agentos_settings catalogue (agentos-settings.ts). It is the same value the 원격 접속 page edits:
 * config.json `publicUrl`, the single origin Control signs in on and builds links, webhook URLs and Discord links from. A change takes
 * effect when Control restarts, and it can lock the owner out of the console (sign-in works only on that origin), so it needs confirm.
 * Only the web console owner may change it.
 */
export function remoteAccessSettingRows(store:PublicOriginStore){
 return [{
  key:'remote.publicOrigin',group:'원격 접속',
  description:'웹 콘솔의 공개 주소(https). 링크·웹훅 주소·Discord 링크에 쓰이고, 웹 콘솔 로그인은 이 주소에서만 됩니다. AgentOS Control을 다시 시작해야 적용됩니다.',
  values:'https://호스트[:포트] (경로 없이) 또는 null (공개 주소 없음: 이 Mac의 http://127.0.0.1:<포트>만)',who:'owner' as const,
  read:()=>store.readPublicOrigin(),
  parse:publicOriginValue,
  risk:(value:unknown,_actor:unknown,current:unknown)=>value===current?null:'공개 주소를 바꾸면 다음 재시작부터 웹 콘솔 로그인은 '+(typeof value==='string'?value:'이 Mac의 로컬 주소(http://127.0.0.1)')+'에서만 됩니다. 그 주소가 아직 이 Mac으로 연결되지 않았다면 밖에서 콘솔에 들어올 수 없게 됩니다.',
  write:async(value:unknown)=>{await store.writePublicOrigin(value as string|null);},
 }];
}
