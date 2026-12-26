import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {connect} from 'node:net';
import {Agent,request} from 'node:http';
import {inspectService} from './services.ts';
import {readGenerationsFile} from './control-generations.ts';
import {command} from './doctor.ts';
import type {AppConfig} from '../apps/control/src/config.ts';

async function password(label:string):Promise<string>{
 let value='';const previous=process.stdin.isRaw;
 process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write(label);
 const {promise,resolve,reject}=Promise.withResolvers<string>();
 const finish=(error?:Error)=>{process.stdin.off('data',data);error?reject(error):resolve(value);};
 const data=(chunk:Buffer)=>{for(const ch of chunk.toString()){if(ch==='\u0003'||ch==='\u0004'){finish(new Error('Cancelled'));return;}if(ch==='\r'||ch==='\n'){finish();return;}if(ch==='\u007f'||ch==='\b')value=Array.from(value).slice(0,-1).join('');else if(ch>=' ')value+=ch;}};
 process.stdin.on('data',data);
 try{return await promise;}finally{process.stdin.setRawMode(previous);process.stdin.pause();process.stdout.write('\n');}
}

/** Verify the connected server socket, not just the port; never reconnect after verification. */
export async function sendRecovery(config:AppConfig,credentials:({username:string}|{email:string}|{newUsername:string})&{password:string;secret:string}):Promise<void>{
 const {status}=await sendLocalProof(config,'/api/owner/recover',credentials,'recovery credentials');
 if(status!==200)throw new Error('Password recovery failed (HTTP '+status+'); verify the owner identity');
}

/**
 * POSTs a local-proof request (owner recovery, login-security recovery) to the verified running Control over a loopback socket that lsof
 * shows is owned by that Control process. Nothing is sent to any other listener on the port. Returns the HTTP status and body text.
 */
export async function sendLocalProof(config:AppConfig,path:'/api/owner/recover'|'/api/owner/recover-login',payload:unknown,what='recovery proof'):Promise<{status:number;body:string}>{
 const control=await inspectService(config,'control');
 if(!control)throw new Error('No verified running Control for this installation; no '+what+' sent');
 // With zero-downtime updates the supervisor's router owns controlPort, and the active Control listens on a port of its own.
 const active=(await readGenerationsFile(config.privateDir))?.active,port=active?.pid===control.pid?active.port:config.controlPort;
 const socket=connect({host:'127.0.0.1',port});
 const agent=new Agent({keepAlive:false}),connected=Promise.withResolvers<void>();
 let socketError:Error|undefined;
 socket.on('error',error=>{socketError=error;connected.reject(error);});
 socket.once('connect',()=>connected.resolve());
 const deadline=setTimeout(()=>socket.destroy(new Error('Recovery connection timed out')),15000);
 try{
  await connected.promise;
  const ownership=await command('/usr/sbin/lsof',['-nP','-a','-p',String(control.pid),'-iTCP:'+port,'-sTCP:ESTABLISHED','-Fpn'],{timeout:5000});
  const peer='n127.0.0.1:'+port+'->127.0.0.1:'+socket.localPort;
  const lines=ownership.stdout.trim().split('\n');
  const current=await inspectService(config,'control');
  if(ownership.code!==0||lines[0]!=='p'+control.pid||!lines.includes(peer)||!current||current.pid!==control.pid||current.started!==control.started||current.command!==control.command||socket.destroyed||socketError)throw new Error('Recovery connection is not owned by the verified Control; no '+what+' sent');
  agent.createConnection=()=>socket;
  const completed=Promise.withResolvers<{status:number;body:string}>();
  const origin='http://127.0.0.1:'+config.controlPort;
  const body=JSON.stringify(payload);
  const outgoing=request(origin+path,{method:'POST',agent,headers:{origin,'content-type':'application/json','content-length':Buffer.byteLength(body)}},response=>{
   const chunks:Buffer[]=[];let size=0;
   response.on('error',completed.reject);
   response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size<=65536)chunks.push(chunk);});
   response.once('end',()=>completed.resolve({status:response.statusCode??0,body:Buffer.concat(chunks).toString('utf8')}));
  });
  outgoing.on('error',completed.reject);outgoing.end(body);
  return await completed.promise;
 }finally{clearTimeout(deadline);agent.destroy();socket.destroy();}
}

/** The installation's 0600 recovery-secret (local host proof), read only by the account that owns the 0700 private directory. */
export async function readRecoveryProof(config:AppConfig):Promise<string>{
 const directory=await lstat(config.privateDir);
 if(!directory.isDirectory()||directory.isSymbolicLink()||directory.uid!==process.getuid?.()||(directory.mode&0o077)!==0)throw new Error('Run as the installation owner with its private 0700 directory');
 const file=await open(join(config.privateDir,'recovery-secret'),constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const stat=await file.stat();if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o777)!==0o600||stat.size>1024)throw new Error('Recovery proof must be an owner-owned 0600 regular file');return await file.readFile('utf8');}finally{await file.close();}
}

export async function resetPassword(config:AppConfig,scope:'password'|'account'='password'):Promise<void>{
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Password recovery requires an interactive terminal on the installation host');
 const secret=await readRecoveryProof(config);
 const input=createInterface({input:process.stdin,output:process.stdout});let identity:string,confirmation:string;
 try{identity=(await input.question(scope==='account'?'New owner username (3–30 letters, digits, _ or .): ':'Owner username or email: ')).trim();confirmation=await input.question(scope==='account'?'Keep all data; replace the login identity and revoke all owner sessions/OAuth grants. Type RESET to continue: ':'All owner sessions and OAuth grants will be revoked. Type RESET to continue: ');}finally{input.close();}
 if(confirmation!=='RESET')throw new Error('Cancelled; password unchanged');
 if(scope==='account'&&!/^[a-zA-Z0-9_.]{3,30}$/.test(identity))throw new Error('Username must contain 3–30 letters, digits, underscores or periods');
 const next=await password('New password (12–128 characters): ');
 if(next.length<12||next.length>128)throw new Error('Password must contain 12–128 characters');
 if(next!==await password('Confirm new password: '))throw new Error('Passwords do not match; password unchanged');
 await sendRecovery(config,{...scope==='account'?{newUsername:identity}:identity.includes('@')?{email:identity}:{username:identity},password:next,secret});
 console.log((scope==='account'?'Owner login identity and password configured; all existing data retained.':'Owner password reset.')+' All existing owner sessions and OAuth grants revoked. Sign in at '+config.origin+'/sign-in');
}
