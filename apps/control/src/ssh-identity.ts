import {lstat,mkdir,chmod,readFile,rm} from 'node:fs/promises';
import {hostname} from 'node:os';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {SSH_KEYGEN,runProcess,sshEnvironment,sshFingerprint} from '../../host-bridge/src/ssh.ts';

export interface SshIdentityStatus {publicKey:string;fingerprint:string;type:'ssh-ed25519';comment:string;publicKeyPath:string;createdAt:string}
const PUBLIC=/^ssh-ed25519 ([A-Za-z0-9+/]{68}) ([A-Za-z0-9@._-]{1,128})\n?$/;

/**
 * AgentOS's OWN ed25519 SSH identity, kept in the 0700 private directory. It is created only on an explicit owner action and never
 * overwritten silently. Only the public key line, its fingerprint and the public key file path are ever returned; the private key never leaves disk.
 */
export class AgentSshIdentity {
 private chain:Promise<unknown>=Promise.resolve();
 constructor(readonly privateDir:string,private readonly run:typeof runProcess=runProcess){}
 private get dir(){return join(this.privateDir,'ssh-identity');}
 private get key(){return join(this.dir,'id_ed25519');}
 private serial<T>(work:()=>Promise<T>):Promise<T>{const next=this.chain.then(work,work);this.chain=next.catch(()=>{});return next;}
 /** Owner-only regular files; the private key must not be group/world accessible. */
 private async checked(path:string,secret:boolean){
  const stat=await lstat(path);
  if(!stat.isFile()||stat.uid!==process.getuid?.())throw new AppError('forbidden','AgentOS SSH key files must be regular files owned by the host user',403);
  if(secret&&(stat.mode&0o077)!==0)throw new AppError('forbidden','The AgentOS SSH private key must not be group or world accessible',403);
  return stat;
 }
 async status():Promise<SshIdentityStatus|null>{
  const exists=async(path:string)=>lstat(path).then(()=>true,(error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return false;throw error;});
  const [hasKey,hasPublic]=await Promise.all([exists(this.key),exists(this.key+'.pub')]);
  if(!hasKey&&!hasPublic)return null;
  // Half a key pair is never "absent": regenerating here could destroy a key already trusted by remote servers.
  if(!hasKey||!hasPublic)throw new AppError('ssh_identity_invalid','AgentOS SSH 키 쌍의 한쪽 파일이 없습니다. 기존 키를 복구하거나 ‘키 다시 만들기’로 명시적으로 교체하세요.',409);
  const created=(await this.checked(this.key,true)).mtime;await this.checked(this.key+'.pub',false);const text=await readFile(this.key+'.pub','utf8');
  const match=PUBLIC.exec(text);if(!match)throw new AppError('ssh_identity_invalid','AgentOS SSH public key file is not a single ed25519 key line',500);
  return {publicKey:'ssh-ed25519 '+match[1]+' '+match[2],fingerprint:sshFingerprint(match[1]!),type:'ssh-ed25519',comment:match[2]!,publicKeyPath:this.key+'.pub',createdAt:created.toISOString()};
 }
 /** Absolute path of the private key for `IdentityFile`, re-validated on every use. */
 async identityFile():Promise<string>{
  if(!(await this.status()))throw new AppError('ssh_identity_missing','AgentOS SSH 키가 아직 없습니다. 엔진 연결 화면에서 키를 먼저 만드세요.',409);
  return this.key;
 }
 /** Creates the key pair if absent; an existing key is returned unchanged. */
 async ensure():Promise<{identity:SshIdentityStatus;created:boolean}>{return this.serial(async()=>{const existing=await this.status();return existing?{identity:existing,created:false}:{identity:await this.generate(),created:true};});}
 /** Explicit replacement: every remote authorized_keys entry of the previous key stops working. */
 async regenerate():Promise<SshIdentityStatus>{return this.serial(async()=>{await rm(this.key,{force:true});await rm(this.key+'.pub',{force:true});return this.generate();});}
 private async generate():Promise<SshIdentityStatus>{
  await mkdir(this.dir,{recursive:true,mode:0o700});await chmod(this.dir,0o700);
  const label=hostname().toLowerCase().replace(/[^a-z0-9.-]/g,'').slice(0,64)||'host';
  const result=await this.run(SSH_KEYGEN,['-q','-t','ed25519','-N','','-C','agent-os@'+label,'-f',this.key],{env:sshEnvironment(false),timeoutMs:15000,maxOutput:4096});
  if(result.code!==0){await rm(this.key,{force:true});await rm(this.key+'.pub',{force:true});throw new AppError('ssh_identity_failed','ssh-keygen으로 AgentOS SSH 키를 만들지 못했습니다',503);}
  await chmod(this.key,0o600);
  const status=await this.status();if(!status)throw new AppError('ssh_identity_failed','생성한 AgentOS SSH 키를 확인하지 못했습니다',503);
  return status;
 }
}

/** Idempotent remote install script: argv[1] is the public key line, never interpolated into the script text. */
export const AUTHORIZE_SCRIPT='umask 077; mkdir -p "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 700 "$HOME/.ssh" && chmod 600 "$HOME/.ssh/authorized_keys" && { [ ! -s "$HOME/.ssh/authorized_keys" ] || [ -z "$(tail -c1 "$HOME/.ssh/authorized_keys")" ] || echo >> "$HOME/.ssh/authorized_keys"; } && { grep -qxF "$1" "$HOME/.ssh/authorized_keys" || printf \'%s\\n\' "$1" >> "$HOME/.ssh/authorized_keys"; } && echo agentos-key-installed';
