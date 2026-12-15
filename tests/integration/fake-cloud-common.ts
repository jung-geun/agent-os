import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';

/** A loopback HTTP server for a fake cloud; handlers see the raw request and body. */
export interface FakeServer {url:string;close():Promise<void>}
export type FakeHandler=(request:IncomingMessage,body:string,response:ServerResponse)=>void|Promise<void>;
export async function startFake(handler:FakeHandler):Promise<FakeServer>{
 const server=createServer((request,response)=>{
  const chunks:Buffer[]=[];
  request.on('data',chunk=>chunks.push(chunk));
  request.on('end',()=>{Promise.resolve(handler(request,Buffer.concat(chunks).toString('utf8'),response)).catch(error=>{response.statusCode=500;response.end(String(error instanceof Error?error.message:error));});});
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const {port}=server.address() as AddressInfo;
 return {url:'http://127.0.0.1:'+port,close:()=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());})};
}
export function sendJson(response:ServerResponse,status:number,value:unknown,headers:Record<string,string>={}){response.writeHead(status,{'content-type':'application/json',...headers});response.end(JSON.stringify(value));}

/** Console text as cloud-init's keys-to-console module prints it, with a provider-style prefix on every line. */
export function cloudInitConsole(prefix:string,keys:{type:string;key:string;fingerprint:string}[],noise=true){
 const label:Record<string,string>={'ssh-ed25519':'ED25519','ecdsa-sha2-nistp256':'ECDSA','ssh-rsa':'RSA'};
 const lines=[
  ...noise?['[    0.000000] Linux version 6.8.0-1012-aws','[   12.345678] cloud-init[812]: Cloud-init v. 24.1 running \'modules:final\'']:[],
  '-----BEGIN SSH HOST KEY FINGERPRINTS-----',
  ...keys.map(key=>'256 '+key.fingerprint+' root@vm ('+label[key.type]+')'),
  '-----END SSH HOST KEY FINGERPRINTS-----',
  '-----BEGIN SSH HOST KEY KEYS-----',
  ...keys.map(key=>key.type+' '+key.key+' root@vm'),
  '-----END SSH HOST KEY KEYS-----',
  ...noise?['[   20.000000] cloud-init[812]: Cloud-init v. 24.1 finished']:[],
 ];
 return lines.map(line=>prefix+line).join('\r\n')+'\r\n';
}
