// Stand-in for the development computers (dev-hosts-tool.ts) in the durable job tests: `exec host` runs its command in a local bash.
import type {NativeAgentService} from '../../apps/control/src/native-agent.ts';

export function fakeHosts(cwd:string):NativeAgentService['devHosts']{
 const exec={
  available:true,tools:()=>[],
  judge:(_tool:string,input:unknown)=>{const host=(input as {host?:string}|null)?.host;return host?{host}:undefined;},
  prepare:async(_host:string,input:{command:string})=>({file:'/bin/bash',args:['-c',input.command],env:{PATH:process.env.PATH??'/usr/bin:/bin'},cwd:'~/work',localCwd:cwd,signal:new AbortController().signal}),
  settle:async()=>null,
 };
 return {available:()=>true,selected:async()=>undefined,status:()=>'connected',forRun:()=>exec} as unknown as NativeAgentService['devHosts'];
}
