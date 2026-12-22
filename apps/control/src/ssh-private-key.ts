import {createPrivateKey,randomUUID,type KeyObject} from 'node:crypto';
import {chmod,lstat,mkdir,open,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {sshFingerprint} from '../../host-bridge/src/ssh.ts';

/*
 * Private keys the owner gives one SSH connection (ssh-connections.ts, docs/dev-hosts.md). The text is checked here and written only to
 * `<private>/ssh-connection-keys/<id>` (0600, temporary file + rename). It never appears in a message, a log line, an event or an argv:
 * errors below are fixed sentences, and callers keep just the type and the fingerprint of the public half.
 */
export const PRIVATE_KEY_MAX=16*1024;
export interface SshKeyInfo {type:string;fingerprint:string}

const refuse=(message:string)=>new AppError('ssh_key_invalid',message,422);
const passphrase=()=>new AppError('ssh_key_passphrase','암호(패스프레이즈)가 걸린 키는 저장할 수 없습니다. AgentOS는 암호를 묻거나 저장하지 않습니다. 터미널에서 ssh-add로 이 키를 ssh-agent에 추가한 뒤 인증을 "기본"으로 고르세요.',422);
const unsupported=()=>refuse('지원하지 않는 키 종류입니다. ed25519, ECDSA(nistp256·384·521) 또는 RSA 개인 키를 쓰세요.');
const types=new Set(['ssh-ed25519','ecdsa-sha2-nistp256','ecdsa-sha2-nistp384','ecdsa-sha2-nistp521','ssh-rsa']);

class Reader{
 at=0;constructor(readonly data:Buffer){}
 uint(){if(this.at+4>this.data.length)throw new Error('short');const value=this.data.readUInt32BE(this.at);this.at+=4;return value;}
 bytes(){const size=this.uint();if(size>this.data.length-this.at)throw new Error('short');const value=this.data.subarray(this.at,this.at+size);this.at+=size;return value;}
}
const field=(value:Buffer|string)=>{const bytes=Buffer.from(value as string),size=Buffer.alloc(4);size.writeUInt32BE(bytes.length);return Buffer.concat([size,bytes]);};
const mpint=(value:Buffer)=>field(value[0]!&0x80?Buffer.concat([Buffer.from([0]),value]):value);

function openSsh(body:string):SshKeyInfo{
 const data=Buffer.from(body,'base64'),magic=Buffer.from('openssh-key-v1\0');
 try{
  if(!data.subarray(0,magic.length).equals(magic))throw new Error('magic');
  const outer=new Reader(data.subarray(magic.length)),cipher=outer.bytes().toString(),kdf=outer.bytes().toString();outer.bytes();
  if(cipher!=='none'||kdf!=='none')throw passphrase();
  if(outer.uint()!==1)throw new Error('count');
  const publicBlob=outer.bytes(),secret=new Reader(outer.bytes());
  const type=new Reader(publicBlob).bytes().toString();
  if(!types.has(type))throw unsupported();
  if(secret.uint()!==secret.uint()||secret.bytes().toString()!==type)throw new Error('check');
  return {type,fingerprint:sshFingerprint(publicBlob.toString('base64'))};
 }catch(error){if(error instanceof AppError)throw error;throw refuse('개인 키 파일이 손상되었거나 형식이 맞지 않습니다. 파일 전체를 다시 올리거나 붙여 넣으세요.');}
}
function pem(text:string):SshKeyInfo{
 let key:KeyObject;try{key=createPrivateKey(text);}catch{throw refuse('개인 키 파일이 손상되었거나 형식이 맞지 않습니다. 파일 전체를 다시 올리거나 붙여 넣으세요.');}
 const jwk=key.asymmetricKeyType==='rsa'||key.asymmetricKeyType==='ec'?key.export({format:'jwk'}):null,part=(value:string|undefined)=>Buffer.from(value??'','base64url');
 // ssh reads PKCS#8 only for RSA and ECDSA; an ed25519 key belongs in the OpenSSH format.
 if(!jwk)throw key.asymmetricKeyType==='ed25519'?refuse('ed25519 키는 OpenSSH 형식(BEGIN OPENSSH PRIVATE KEY)이어야 합니다.'):unsupported();
 let blob:Buffer,type:string;
 if(jwk.kty==='RSA'){type='ssh-rsa';blob=Buffer.concat([field(type),mpint(part(jwk.e)),mpint(part(jwk.n))]);}
 else{const curve=({'P-256':'nistp256','P-384':'nistp384','P-521':'nistp521'} as Record<string,string>)[jwk.crv??''];if(!curve)throw unsupported();type='ecdsa-sha2-'+curve;blob=Buffer.concat([field(type),field(curve),field(Buffer.concat([Buffer.from([4]),part(jwk.x),part(jwk.y)]))]);}
 return {type,fingerprint:sshFingerprint(blob.toString('base64'))};
}
/** Checks one pasted or uploaded private key; returns the text to store and what may be shown of it. */
export function parsePrivateKey(input:string):{text:string;info:SshKeyInfo}{
 if(Buffer.byteLength(input)>PRIVATE_KEY_MAX)throw refuse('키 파일이 너무 큽니다 (최대 16 KB). 개인 키 파일 하나만 올리세요.');
 const text=input.replace(/^\uFEFF/,'').replaceAll('\r\n','\n').trim();
 if(!text)throw refuse('개인 키를 올리거나 붙여 넣으세요.');
 if(/^PuTTY-User-Key-File-/.test(text))throw refuse('PuTTY(.ppk) 키는 쓸 수 없습니다. PuTTYgen에서 OpenSSH 형식으로 내보내세요.');
 if(/^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-\S+|sk-\S+) [A-Za-z0-9+/=]+/.test(text))throw refuse('공개 키(.pub)입니다. 짝이 되는 개인 키 파일을 올리세요.');
 const match=/^-----BEGIN ((?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY)-----\n([\s\S]+?)\n-----END \1-----$/.exec(text);
 if(!match||match[2]!.includes('-----'))throw refuse('개인 키 형식이 아닙니다. -----BEGIN … PRIVATE KEY----- 부터 -----END … PRIVATE KEY----- 까지 키 하나만 넣으세요.');
 if(match[1]==='ENCRYPTED PRIVATE KEY'||/^(Proc-Type:.*ENCRYPTED|DEK-Info:)/m.test(match[2]!))throw passphrase();
 if(match[1]==='DSA PRIVATE KEY')throw unsupported();
 if(!/^[A-Za-z0-9+/=\n]+$/.test(match[2]!))throw refuse('개인 키 형식이 아닙니다. 키 본문에 허용되지 않는 문자가 있습니다.');
 return {text:text+'\n',info:match[1]==='OPENSSH PRIVATE KEY'?openSsh(match[2]!.replaceAll('\n','')):pem(text+'\n')};
}

/** The private directory of connection keys. Paths are derived from a random id, never from input. */
export class SshKeyStore{
 constructor(private readonly privateDir:string){}
 private get dir(){return join(this.privateDir,'ssh-connection-keys');}
 private path(id:string){return join(this.dir,z.uuid().parse(id));}
 async write(text:string):Promise<string>{
  await mkdir(this.dir,{recursive:true,mode:0o700});await chmod(this.dir,0o700);
  const id=randomUUID(),path=this.path(id),temp=path+'.tmp',file=await open(temp,'wx',0o600);
  try{try{await file.writeFile(text);await file.sync();}finally{await file.close();}await rename(temp,path);}
  catch(error){await unlink(temp).catch(()=>{});throw error;}
  return id;
 }
 /** The file for `IdentityFile`, checked on every use. */
 async file(id:string):Promise<string>{
  const path=this.path(id),stat=await lstat(path).catch(()=>null);
  if(!stat?.isFile()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0)throw new AppError('ssh_key_missing','이 연결의 인증 키를 쓸 수 없습니다. 편집에서 키를 다시 넣으세요.',409);
  return path;
 }
 async remove(id:string){await unlink(this.path(id)).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}
}
