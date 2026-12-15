import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

/*
 * TOTP (RFC 6238, https://www.rfc-editor.org/rfc/rfc6238) over HOTP (RFC 4226, https://www.rfc-editor.org/rfc/rfc4226): HMAC-SHA1,
 * 30-second steps, 6 digits, accepting the previous, current and next step (±1 window). The caller stores the last accepted step and
 * passes it back, so a code (or any older step) is never accepted twice. Secrets are 20 random bytes (160 bits, RFC 4226 §4
 * recommends at least 128) shown to the owner as RFC 4648 base32 in an otpauth:// URI (Key Uri Format, Google Authenticator wiki).
 */
export const totpPeriod=30,totpDigits=6,totpWindow=1;
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes:Uint8Array):string{
 let bits=0,value=0,out='';
 for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=alphabet[(value>>>(bits-5))&31];bits-=5;}}
 if(bits>0)out+=alphabet[(value<<(5-bits))&31];
 return out;
}
export function base32Decode(text:string):Buffer{
 const clean=text.toUpperCase().replace(/[\s=-]/g,'');let bits=0,value=0;const out:number[]=[];
 for(const char of clean){const index=alphabet.indexOf(char);if(index<0)throw new Error('Invalid base32');value=(value<<5)|index;bits+=5;if(bits>=8){out.push((value>>>(bits-8))&255);bits-=8;}}
 return Buffer.from(out);
}
export function generateTotpSecret():Buffer{return randomBytes(20);}

/** HOTP value for one counter (RFC 4226 §5.3 dynamic truncation). */
export function hotp(secret:Uint8Array,counter:number,digits=totpDigits,algorithm:'sha1'|'sha256'|'sha512'='sha1'):string{
 const message=Buffer.alloc(8);message.writeBigUInt64BE(BigInt(counter));
 const mac=createHmac(algorithm,secret).update(message).digest(),offset=mac[mac.length-1]!&0x0f;
 const binary=((mac[offset]!&0x7f)<<24)|(mac[offset+1]!<<16)|(mac[offset+2]!<<8)|mac[offset+3]!;
 return String(binary%10**digits).padStart(digits,'0');
}
export const totpStep=(nowMs:number,period=totpPeriod)=>Math.floor(nowMs/1000/period);
export function totp(secret:Uint8Array,nowMs:number,options:{digits?:number;period?:number;algorithm?:'sha1'|'sha256'|'sha512'}={}):string{
 return hotp(secret,totpStep(nowMs,options.period),options.digits??totpDigits,options.algorithm??'sha1');
}

/**
 * Checks a 6-digit code against steps now-1..now+1 and returns the matched step, or null. Steps at or below lastStep are never
 * accepted (replay protection: the same code, or an older one, cannot be used again after a success). Every candidate is compared,
 * in constant time, whatever matched earlier.
 */
export function verifyTotp(secret:Uint8Array,code:string,nowMs:number,lastStep:number):number|null{
 const digits=code.replace(/\s/g,'');
 if(!/^\d{6}$/.test(digits))return null;
 const current=totpStep(nowMs);let matched:number|null=null;
 for(let step=current-totpWindow;step<=current+totpWindow;step++){
  const ok=timingSafeEqual(Buffer.from(hotp(secret,step)),Buffer.from(digits));
  if(ok&&step>lastStep&&matched===null)matched=step;
 }
 return matched;
}

export function otpauthUri(secret:Uint8Array,account:string,issuer='AgentOS'):string{
 const label=encodeURIComponent(issuer)+':'+encodeURIComponent(account);
 return 'otpauth://totp/'+label+'?'+new URLSearchParams({secret:base32Encode(secret),issuer,algorithm:'SHA1',digits:String(totpDigits),period:String(totpPeriod)}).toString();
}

/** Backup codes: 10 one-time codes of 10 characters (≈50 bits each) from an unambiguous alphabet, shown as xxxxx-xxxxx. */
const codeAlphabet='abcdefghjkmnpqrstuvwxyz23456789';
export const backupCodeCount=10;
export function generateBackupCodes(count=backupCodeCount):string[]{
 const codes=new Set<string>();
 while(codes.size<count){
  let raw='';const bytes=randomBytes(20);
  for(const byte of bytes){if(byte>=248)continue;raw+=codeAlphabet[byte%codeAlphabet.length];if(raw.length===10)break;}
  if(raw.length===10)codes.add(raw.slice(0,5)+'-'+raw.slice(5));
 }
 return [...codes];
}
/** Lower-case, without separators or spaces; null when it cannot be a backup code. */
export function normalizeBackupCode(input:string):string|null{
 const value=input.toLowerCase().replace(/[\s-]/g,'');
 return /^[a-z0-9]{10}$/.test(value)?value:null;
}
