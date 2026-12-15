import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isAbsolute} from 'node:path';
import {AppError} from '@agent-os/contracts';

const exec=promisify(execFile);
export interface LocalDockerEndpoint {context?:string;endpoint:string;socketPath:string}
/** Match Docker CLI selection without switching the user's current context. Never admit a remote daemon. */
export async function resolveLocalDockerEndpoint(context?:string):Promise<LocalDockerEndpoint>{
 const selected=context??(process.env.DOCKER_HOST?undefined:process.env.DOCKER_CONTEXT||undefined);
 if(selected&&!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(selected))throw new AppError('docker_unavailable','Invalid Docker context',503);
 let endpoint:string;
 try{
  if(!context&&process.env.DOCKER_HOST)endpoint=process.env.DOCKER_HOST;
  else{
   const args=[...(selected?['--context',selected]:[]),'context','inspect',...(selected?[selected]:[]),'--format','{"name":{{json .Name}},"host":{{json .Endpoints.docker.Host}}}'];
   const result=await exec('docker',args,{timeout:15_000,maxBuffer:65536});
   const value=JSON.parse(result.stdout) as {name:unknown;host:unknown};
   if(typeof value.host!=='string'||typeof value.name!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value.name)||(selected&&value.name!==selected))throw new Error('Invalid Docker context response');
   endpoint=value.host;
   context=value.name;
  }
  const url=new URL(endpoint),socketPath=endpoint.slice('unix://'.length);
  if(!endpoint.startsWith('unix:///')||url.protocol!=='unix:'||url.host||url.search||url.hash||!isAbsolute(socketPath)||decodeURIComponent(socketPath).includes('\0'))throw new Error('Not a local Unix socket');
  // Docker's Unix host parser takes the address verbatim, unlike URL.pathname.
  return {context:context??selected,endpoint:'unix://'+socketPath,socketPath};
 }catch{throw new AppError('docker_unavailable','Docker requires an available local Unix-socket context',503);}
}
