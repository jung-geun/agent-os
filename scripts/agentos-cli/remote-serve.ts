import {remoteLimits,remoteMark,RemoteCloneRequest,RemoteInventory,type RemoteServeStatus} from '@agent-os/contracts/remote-clone';
import metadata from '../../package.json' with {type:'json'};
import {ControlClient,ControlError} from './client.ts';
import {agentCaller} from './remote-caller.ts';
import {redact} from './text.ts';

/*
 * `agentos remote-serve inspect|clone`: the other end of `agentos remote`, started over SSH by the receiving computer; not in the help.
 * It answers with a status line, then the inventory as JSON or the stream Control sealed for the receiver's one-time key. The owner token is
 * used against this computer's Control only, and no plain credential passes through this process.
 */
export interface ServeIo {write:(data:string|Buffer)=>Promise<void>;read:()=>Promise<string>;env?:NodeJS.ProcessEnv}
const processIo:ServeIo={
 write:data=>new Promise((done,fail)=>{process.stdout.write(data,error=>error?fail(error):done());}),
 read:async()=>{const chunks:Buffer[]=[];let size=0;for await(const chunk of process.stdin as AsyncIterable<Buffer>){size+=chunk.length;if(size>remoteLimits.request)throw new Error('요청이 너무 큽니다.');chunks.push(chunk);}return Buffer.concat(chunks).toString('utf8');},
};
export async function remoteServe(argv:readonly string[],home:string,io:ServeIo=processIo):Promise<number>{
 const status=(value:RemoteServeStatus)=>io.write(remoteMark+JSON.stringify(value)+'\n');
 try{
  if(agentCaller(io.env??process.env))throw new ControlError(403,'forbidden','에이전트는 쓸 수 없는 명령입니다.');
  if(argv.length!==1||argv[0]!=='inspect'&&argv[0]!=='clone')throw new ControlError(400,'invalid_input','알 수 없는 요청입니다.');
  const endpoint=(await ControlClient.forHome(home)).endpoint,client=new ControlClient(endpoint.port,endpoint.token,180_000,home);
  if(argv[0]==='inspect'){
   const inventory=await client.call('GET','/api/cli/remote/inventory',RemoteInventory);
   await status({ok:true});await io.write(JSON.stringify({...inventory,version:metadata.version}));
   return 0;
  }
  const text=await io.read();
  let raw:unknown;
  try{raw=JSON.parse(text);}catch{raw=null;}
  const request=RemoteCloneRequest.safeParse(raw);
  if(!request.success)throw new ControlError(422,'invalid_input','복제 요청의 형식이 맞지 않습니다. 두 쪽을 같은 버전으로 맞추세요.');
  const stream=await client.bytes('/api/cli/remote/export',request.data,remoteLimits.bytes+1024*1024);
  await status({ok:true});await io.write(stream);
  return 0;
 }catch(error){
  await status({ok:false,code:error instanceof ControlError?error.code:'failed',message:redact(error instanceof Error?error.message:String(error)).slice(0,900)}).catch(()=>undefined);
  return 1;
 }
}
