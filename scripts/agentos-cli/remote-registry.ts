import {stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {z} from 'zod';
import {PrivateStore} from '../../apps/control/src/config.ts';

/*
 * The servers `agentos remote` knows: <home>/private/remotes.json (0600, replaced in one rename). Names and addresses only; a password, a
 * key or a token has no field here. SSH itself keeps keys, agents and known hosts.
 */
const file='remotes.json';
const controls=/[\u0000-\u0020\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
export const RemoteName=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,'이름은 영문·숫자로 시작하고 영문·숫자·._- 만 쓸 수 있습니다 (64자까지).');
/**
 * `[user@]host` or an ssh_config alias. Passed to ssh as one argument after `--`; still refused when it could be read as an option (also as
 * the host part, which ssh hands to proxy commands) or holds anything a shell, ssh's % expansion or a terminal would act on.
 */
export const RemoteTarget=z.string().min(1).max(255).regex(/^[A-Za-z0-9._@:+[\]-]+$/,'대상은 [user@]host 또는 ssh 별칭이어야 합니다.').refine(value=>!value.startsWith('-')&&!/(?:^|@)(?:-|$)/.test(value)&&!value.startsWith('@'),'대상은 -로 시작할 수 없습니다.');
const LocalPath=z.string().min(2).max(1024).regex(/^\//).refine(value=>!/[\u0000-\u001f\u007f%"]/.test(value),'키 파일 경로에 제어 문자, % 나 따옴표를 쓸 수 없습니다.');
export const RemoteHome=z.string().min(2).max(1024).regex(/^(?:\/|~\/)[^\\]*$/,'원격 홈은 절대 경로나 ~/ 로 시작하는 경로여야 합니다.').refine(value=>!/[\u0000-\u001f\u007f-\u009f]/.test(value),'원격 홈 경로에 제어 문자를 쓸 수 없습니다.');
export const Remote=z.object({name:RemoteName,target:RemoteTarget,port:z.number().int().min(1).max(65535).nullable(),identity:LocalPath.nullable(),home:RemoteHome.nullable(),addedAt:z.string().max(40)}).strict();
export type Remote=z.infer<typeof Remote>;
const Registry=z.object({version:z.literal(1),remotes:z.array(Remote).max(200)}).strict().refine(value=>new Set(value.remotes.map(item=>item.name)).size===value.remotes.length);

/** A checked entry, with the reason in the owner's words when it is refused. */
export function checkedRemote(value:Omit<Remote,'addedAt'>&{addedAt?:string}):Remote{
 if(controls.test(value.target))throw new Error('대상에 공백이나 제어 문자를 쓸 수 없습니다.');
 const parsed=Remote.safeParse({...value,addedAt:value.addedAt??new Date().toISOString()});
 if(!parsed.success)throw new Error(parsed.error.issues[0]?.message??'등록 정보가 올바르지 않습니다.');
 return parsed.data;
}
/** The key file's absolute path; it must be there, and only its path is kept. */
export async function identityPath(value:string):Promise<string>{
 const path=resolve(value.replace(/^~(?=\/)/,homedir()));
 if(!await stat(path).then(info=>info.isFile(),()=>false))throw new Error('키 파일이 없습니다: '+path);
 return path;
}
export class RemoteRegistry{
 private readonly store:PrivateStore;
 constructor(home:string){this.store=new PrivateStore(join(home,'private'));}
 async list():Promise<Remote[]>{
  const text=await this.store.get(file);
  if(text===undefined)return [];
  let raw:unknown;
  try{raw=JSON.parse(text);}catch{raw=null;}
  const parsed=Registry.safeParse(raw);
  // Nothing is written over a file that cannot be read.
  if(!parsed.success)throw new Error('등록 파일(private/remotes.json)을 읽을 수 없습니다. 내용을 고치거나 파일을 옮긴 뒤 다시 하세요.');
  return parsed.data.remotes;
 }
 async get(name:string):Promise<Remote>{
  const found=(await this.list()).find(item=>item.name===name);
  if(!found)throw new Error('등록한 서버가 없습니다: '+JSON.stringify(name.slice(0,64))+' (agentos remote list)');
  return found;
 }
 private save(remotes:Remote[]){return this.store.setAtomic(file,JSON.stringify(Registry.parse({version:1,remotes:remotes.sort((a,b)=>a.name.localeCompare(b.name))}),null,1));}
 async free(name:string){if((await this.list()).some(item=>item.name===name))throw new Error('같은 이름이 이미 있습니다: '+name);}
 async add(remote:Remote){await this.free(remote.name);await this.save([...await this.list(),remote]);}
 async replace(name:string,remote:Remote){if(name!==remote.name)await this.free(remote.name);await this.get(name);await this.save((await this.list()).map(item=>item.name===name?remote:item));}
 async remove(name:string){await this.get(name);await this.save((await this.list()).filter(item=>item.name!==name));}
}
